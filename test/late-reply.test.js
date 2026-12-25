const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { AgentSession } = require('../src/session');
const { getProvider } = require('../src/providers');
const { HeadlessServer } = require('../src/server');

function claude(t, name) {
  const session = new AgentSession({ id: name, name, provider: getProvider('claude-code'), cwd: tmpdir(), projectId: null, promptSubmitDelay: () => 1, submitRetryMs: 5 });
  session.writes = [];
  session.terminal = { write: (data) => session.writes.push(data), kill: () => session.handleExit(0, null), resize() {} };
  session.handleHook('session-start', { source: 'startup' });
  session.status = 'idle';
  t.after(() => session.handleExit(0, null));
  return session;
}

async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-late-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  t.after(async () => { await server.close(); rmSync(dataDir, { recursive: true, force: true }); });
  await server.listen();
  const asker = claude(t, 'asker'), peer = claude(t, 'peer');
  for (const session of [asker, peer]) { server.persistence.register(session); server.sessions.set(session.id, session); }
  const ask = async (text, timeoutMs) => {
    const response = await fetch(`${server.address().httpUrl}/api/session/ask`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callerSessionId: 'asker', target: 'peer', text, timeoutMs }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { server, asker, peer, ask };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
const pasted = (session) => session.writes.filter((data) => data.includes('late reply')).length;

test('a reply that comes after the ask timed out is typed into the asking session', async (t) => {
  const { server, asker, peer, ask } = await fixture(t);
  const timedOut = await ask('Is the export done?', 30);
  assert.equal(timedOut.status, 504);
  assert.equal(timedOut.body.lateReply, true);
  peer.handleHook('start', { prompt: 'Is the export done?' });
  peer.handleHook('stop', { last_assistant_message: 'Yes, 412 rows.' });
  await server.agentErrors.tick(); await settle();
  assert.equal(pasted(asker), 1);
  const text = asker.writes.find((data) => data.includes('late reply'));
  assert.match(text, /Do not resend it/);
  assert.match(text, /You asked: "Is the export done\?"/);
  assert.match(text, /Yes, 412 rows\./);
  assert.equal(server.agentErrors.records.size, 0, 'forgotten once delivered');
});

test('an interrupted ask reports no reply, and never forwards the next unrelated one', async (t) => {
  const { server, asker, peer, ask } = await fixture(t);
  await ask('Slow question', 30);
  peer.handleHook('start', { prompt: 'Slow question' });
  peer.status = 'working';
  peer.writeInput('\x1b');
  peer.handleHook('start', { prompt: 'Something the user typed' });
  peer.handleHook('stop', { last_assistant_message: 'Private answer.' });
  await server.agentErrors.tick(); await settle();
  assert.equal(server.agentErrors.records.size, 0);
  assert.equal(pasted(asker), 0);

  const waiting = ask('Another', 5000);
  await settle();
  peer.handleHook('start', { prompt: 'Another' });
  peer.handleHook('stop', { last_assistant_message: '' });
  const result = await waiting;
  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'no_reply');
});

test('Claude\'s idle notice after an answered turn is not reported as a lost one', async (t) => {
  const { peer } = await fixture(t);
  let lost = 0;
  peer.on('turn-without-reply', () => lost++);
  peer.handleHook('start', { prompt: 'x' });
  peer.handleHook('stop', { last_assistant_message: 'done' });
  peer.handleHook('idle', {});
  assert.equal(lost, 0);
});
