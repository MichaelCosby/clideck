const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { AgentSession } = require('../src/session');
const { getProvider } = require('../src/providers');
const { SessionPersistence } = require('../src/persistence');
const { createSessionDelivery } = require('../src/session-delivery');

function session(t, options = {}) {
  const value = new AgentSession({ provider: getProvider('claude-code'), promptSubmitDelay: () => 1, submitRetryMs: 5, ...options });
  value.terminal = { write() {}, kill: () => value.handleExit(0, null) };
  value.changes = [];
  value.on('unused', (unused) => value.changes.push(unused));
  t.after(() => value.handleExit(0, null));
  return value;
}

test('a session is unused until its first message, and again after /clear', (t) => {
  const fresh = session(t);
  assert.equal(fresh.unused, true);
  fresh.handleHook('session-start', { source: 'startup' });
  assert.equal(fresh.unused, true);
  fresh.handleHook('start', { prompt: 'hello' });
  assert.equal(fresh.unused, false);
  fresh.handleHook('stop', { last_assistant_message: 'hi' });
  fresh.handleHook('session-start', { source: 'clear' });
  assert.equal(fresh.unused, true);
  fresh.handleHook('session-start', { source: 'resume' });
  assert.equal(fresh.unused, false);
  assert.deepEqual(fresh.changes, [false, true, false]);
});

test('a message CliDeck sends marks the session used as soon as it is submitted', async (t) => {
  const fresh = session(t);
  fresh.handleHook('session-start', { source: 'startup' });
  fresh.status = 'idle';
  assert(fresh.sendPrompt('hello'));
  assert.equal(fresh.unused, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fresh.unused, false);
});

test('a resumed session is used, unless it was saved as unused', (t) => {
  assert.equal(session(t, { providerOptions: { resumeHandle: 'native' } }).unused, false);
  assert.equal(session(t, { providerOptions: { resumeHandle: 'native' }, unused: true }).unused, true);
});

test('unused survives an engine restart', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-unused-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const first = new SessionPersistence({ dataDir });
  for (const id of ['unused', 'used']) first.register({ id, provider: { id: 'claude-code' }, cwd: dataDir, cols: 80, rows: 24, unused: true });
  first.update('used', { unused: false }, true);
  first.close();
  const second = new SessionPersistence({ dataDir });
  assert.equal(second.get('unused').unused, true);
  assert.equal(second.get('used').unused, undefined);
  second.close();
});

test('a wake-up that opens an unused session accepts its new conversation', async (t) => {
  const entry = { id: 'one', provider: 'claude-code', resumeHandle: 'old', unused: true };
  const live = session(t);
  const sessions = new Map();
  const server = {
    persistence: { get: () => entry }, sessions, askCoordinator: { isActive: () => false },
    startsFresh: () => true,
    resumeSession() { sessions.set('one', live); return live; },
  };
  const pending = {};
  const deliver = () => createSessionDelivery(server)({ sessionId: 'one', resumeSession: true, pending }, {
    commit() {}, checkpoint: (patch) => Object.assign(pending, patch), signal: new AbortController().signal, message: 'wake up' });
  assert.equal((await deliver()).state, 'waiting');
  entry.resumeHandle = 'new';
  live.handleHook('session-start', { source: 'startup' });
  live.status = 'idle';
  assert.equal((await deliver()).state, 'sent');
});
