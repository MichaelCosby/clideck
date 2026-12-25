const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, readFileSync, writeFileSync } = require('fs');
const { execFile } = require('child_process');
const { tmpdir } = require('os');
const { join } = require('path');
const { AgentSession } = require('../src/session');
const { getProvider } = require('../src/providers');
const { HeadlessServer } = require('../src/server');
const { Tells } = require('../src/tells');

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-tell-'));
  const server = new HeadlessServer({ port: 0, dataDir });
  t.after(async () => { await server.close(); rmSync(dataDir, { recursive: true, force: true }); });
  await server.listen();
  const url = server.address().httpUrl;
  const sender = claude(t, 'sender'), peer = claude(t, 'peer');
  for (const session of [sender, peer]) { server.persistence.register(session); server.sessions.set(session.id, session); }
  const tell = (...args) => new Promise((resolve) => execFile(process.execPath, [join(__dirname, '../bin/clideck.js'), 'tell', ...args],
    { env: { ...process.env, CLIDECK_SESSION_ID: 'sender', CLIDECK_URL: url } }, (error, out, err) => resolve({ code: error?.code || 0, out, err })).stdin.end());
  return { server, sender, peer, tell, url, dataDir };
}
const pasted = (session, text) => session.writes.filter((data) => data.includes(text)).length;

test('tell delivers to an idle or a working target without waiting for an answer', async (t) => {
  const { server, peer, tell } = await fixture(t);
  assert.deepEqual(await tell('peer', 'Build is green.'), { code: 0, out: 'delivered\n', err: '' });
  assert.match(peer.writes.find((data) => data.includes('Build is green.')), /\[CliDeck message from \S*sender; no reply expected\]/);
  peer.handleHook('start', { prompt: 'x' });
  assert.equal(peer.status, 'working');
  await settle();
  assert.equal((await tell('peer', 'Also deployed.')).out, 'delivered\n');
  assert.equal(pasted(peer, 'Also deployed.'), 1);
  assert.equal(server.tells.rows.length, 0);
  assert.equal(server.tells.takeReceipts('sender').length, 0, 'the command already said so');
});

test('a message is queued while the user types, sent in order once free, and noted with the sender\'s next turn', async (t) => {
  const { server, sender, peer, tell, url, dataDir } = await fixture(t);
  peer.writeInput('half a thought', { fromUser: true });
  const first = await tell('peer', 'First.');
  assert.match(first.out, /^queued: You’re typing/);
  assert.match((await tell('peer', 'Second.')).out, /^queued: /);
  assert.equal(pasted(peer, 'First.'), 0);
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'tells.json'), 'utf8')).rows.length, 2);

  peer.isUserTyping = () => false;
  server.tells.sessionReady('peer');
  await settle(200);
  const order = peer.writes.filter((data) => /First|Second/.test(data)).map((data) => data.match(/First|Second/)[0]);
  assert.deepEqual(order, ['First', 'Second']);
  assert.equal(pasted(sender, 'CliDeck'), 0, 'the sender is not woken');

  const hook = () => new Promise((resolve) => execFile(process.execPath, [join(__dirname, '../src/claude-hook.js'), new URL(url).port, 'sender', 'start', url],
    (error, out) => resolve(out)).stdin.end(JSON.stringify({ prompt: 'next' })));
  const note = await hook();
  assert.match(note, /delivery note; nothing to do/);
  assert.match(note, /"First\."[\s\S]*"Second\."/);
  assert.equal(await hook(), '', 'only once');
});

test('a queued message waits for a plugin\'s turn, and the sender is woken when it cannot be delivered', async (t) => {
  const { server, sender, peer, tell } = await fixture(t);
  peer.handleHook('start', { prompt: 'x' });
  peer.replyOwner = { origin: 'plugin:telegram', requestId: 'r1' };
  assert.match((await tell('peer', 'FYI.')).out, /plugin request/);
  assert.equal(peer.replyOwner?.requestId, 'r1', 'the phone still gets its reply');
  server.removeSessionState('peer');
  await server.agentErrors.tick(); await settle();
  const notice = sender.writes.find((data) => data.includes('not delivered'));
  assert.match(notice, /The session was deleted/);
  assert.match(notice, /"FYI\."/);
});

test('a sender that cannot receive messages is not promised a failure notice', async (t) => {
  const { server, peer, tell } = await fixture(t);
  peer.writeInput('draft', { fromUser: true });
  assert.match((await tell('peer', 'One.')).out, /you will be told if it cannot/);
  server.persistence.update('sender', { provider: 'shell' });
  assert.match((await tell('peer', 'Two.')).out, /you will not be told if it fails/);
  server.sessions.delete('peer');
  await server.tells.pump('peer');
  assert.equal(server.tells.rows[0].reason, 'The session is stopped.');
  server.removeSessionState('peer');
  assert.equal(server.agentErrors.records.size, 0, 'no notice is queued for a shell');
});

test('stopped, unknown and unsupported targets are refused at once', async (t) => {
  const { server, tell } = await fixture(t);
  server.persistence.register({ id: 'stopped', name: 'stopped', provider: { id: 'claude-code' }, cwd: tmpdir(), projectId: null });
  server.persistence.register({ id: 'term', name: 'term', provider: { id: 'shell' }, cwd: tmpdir(), projectId: null });
  for (const [target, why] of [['stopped', /stopped/], ['nobody', /No matching/], ['term', /does not support/], ['sender', /No matching/]]) {
    const result = await tell(target, 'Hi');
    assert.notEqual(result.code, 0);
    assert.match(result.err, why);
  }
  assert.equal(server.tells.rows.length, 0);
});

test('the queue survives a restart, never repeats a delivery cut short, and gives up after its longest wait', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-tells-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let clock = 1000, sent = 0, free = false;
  const failed = [], done = [];
  const make = () => new Tells({ dataDir, now: () => clock, maxWaitMs: 5000, retryMs: 60_000,
    deliver: async (row, { commit }) => { if (!free) return { state: 'waiting', message: 'busy' }; commit(); sent++; return { state: 'sent', message: 'ok' }; },
    onFailed: (row, reason) => failed.push([row.preview, reason]), onDelivered: (row, state) => done.push([row.preview, state]) });
  const message = (preview, sessionId = 'a') => ({ sessionId, fromId: 's', to: sessionId, message: preview, preview });
  let tells = make(); tells.start();
  assert.deepEqual(await tells.submit(message('kept')), { state: 'queued', message: 'busy' });
  await tells.submit(message('late', 'b'));
  await tells.close();

  const path = join(dataDir, 'tells.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  saved.rows.unshift({ ...saved.rows[0], id: 'cut', preview: 'cut', pending: { phase: 'delivering' } });
  writeFileSync(path, JSON.stringify(saved));
  free = true;
  tells = make(); tells.started = true;
  await tells.pump('a');
  assert.equal(sent, 1);
  assert.match(failed[0].join(), /^cut,.*may or may not have arrived/);
  assert.deepEqual(done.at(-1), ['kept', 'delivered']);
  assert.match(tells.takeReceipts('s')[0], /"kept"/);

  clock += 5000; free = false;
  await tells.pump('b');
  assert.match(failed[1].join(), /^late,It was not delivered in/);
  assert.equal(tells.rows.length, 0);
  await tells.close();
});

test('an unreadable queue file is kept, and new messages are refused rather than lost', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-tells-bad-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeFileSync(join(dataDir, 'tells.json'), 'not json');
  const tells = new Tells({ dataDir, deliver: async () => ({ state: 'sent' }) });
  tells.start();
  await assert.rejects(tells.submit({ sessionId: 'a', fromId: 's', to: 'a', message: 'x', preview: 'x' }), /Nothing was sent/);
  assert.equal(readFileSync(join(dataDir, 'tells.json'), 'utf8'), 'not json');
  await tells.close();
});
