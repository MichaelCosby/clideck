const test = require('node:test');
const assert = require('node:assert/strict');
const { AgentSession } = require('../src/session');
const { getProvider } = require('../src/providers');
const { AskCoordinator, availableAskSession } = require('../src/ask');

// Measured against a real Claude session: a /compact pasted by CliDeck gets no UserPromptSubmit or Stop hook,
// only SessionStart(source: compact) about ten seconds later, then Claude's idle notice a minute after that.
function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const session = new AgentSession({ provider: getProvider('claude-code'), promptSubmitDelay: () => 25, submitRetryMs: 75 });
  session.terminal = { write() {}, kill: () => session.handleExit(0, null) };
  session.status = 'idle';
  session.sessionStarted = true;
  t.after(() => session.handleExit(0, null));
  const entry = { id: session.id, provider: 'claude-code' };
  const free = () => availableAskSession(entry, new Map([[session.id, session]]), new AskCoordinator(() => {})).session === session;
  return { session, free };
}

test('a /compact CliDeck sent ends its turn at the compaction hook', t => {
  const { session, free } = fixture(t);
  assert(session.sendPrompt('/compact keep the API decisions'));
  t.mock.timers.tick(200);
  assert(session.turnOpen); assert(!free(), 'busy while compacting');
  session.handleHook('session-start', { source: 'compact' });
  assert(!session.turnOpen); assert.equal(session.status, 'idle'); assert(free(), 'free once the compaction is done');
});

test('a compaction during an ordinary turn leaves that turn open', t => {
  const { session } = fixture(t);
  assert(session.sendPrompt('refactor the parser'));
  t.mock.timers.tick(200);
  session.handleHook('start', { hook_event_name: 'UserPromptSubmit' });
  session.handleHook('session-start', { source: 'compact' });
  assert(session.turnOpen); assert.equal(session.status, 'working');
});
