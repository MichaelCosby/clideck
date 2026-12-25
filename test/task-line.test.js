const test = require('node:test');
const assert = require('node:assert/strict');
const { AgentSession } = require('../src/session');
const { getProvider } = require('../src/providers');
const { listSessionAgents } = require('../src/session-agents');
const { formatAgents } = require('../src/cli');
const { taskPreview } = require('../src/task-preview');

function fixture(t, provider = 'claude-code') {
  const session = new AgentSession({ id: 'one', name: 'Builder', provider: getProvider(provider), promptSubmitDelay: () => 1, submitRetryMs: 5 });
  session.terminal = { write() {}, kill: () => session.handleExit(0, null) };
  session.handleHook('session-start', { source: 'startup' });
  t.after(() => session.handleExit(0, null));
  const entry = { id: 'one', name: 'Builder', provider, cwd: '/tmp', lastFinal: 'Earlier answer' };
  const row = () => listSessionAgents([entry], new Map([['one', session]]), { isActive: () => false }, { entry })[0];
  return { session, row };
}

test('a busy agent shows its current task on one line, and only while the turn lasts', (t) => {
  const { session, row } = fixture(t);
  assert.equal(row().previewIsCurrentTask, undefined);
  assert.equal(row().lastPreview, 'Earlier answer');
  session.handleHook('start', { prompt: 'Fix the parser\nand add tests' });
  assert.equal(row().lastPreview, 'Fix the parser');
  assert.match(formatAgents([row()]), /^Builder \| working self · Fix the parser \| claude-code \| ask=/m);
  session.handleHook('menu', { tool_name: 'TaskCreate', tool_input: { subject: 'Write tests', activeForm: 'Writing tests' } });
  assert.equal(row().lastPreview, 'Writing tests');
  session.handleHook('menu', { agent_id: 'sub', tool_name: 'TaskCreate', tool_input: { subject: 'Sub-agent work' } });
  session.handleHook('menu', { tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(row().lastPreview, 'Writing tests');
  session.handleHook('stop', { last_assistant_message: 'Done.' });
  assert.equal(row().previewIsCurrentTask, undefined);
  assert.doesNotMatch(formatAgents([row()]), /Writing tests|Fix the parser/);
});

test('what Claude writes updates the task, but its tool progress line does not', (t) => {
  const { session } = fixture(t);
  session.handleHook('start', { prompt: 'Fix the parser' });
  const draw = (text) => { session.screen.write(`\x1b[2J\x1b[H● ${text}\r\n`); session.analyzeScreen(); };
  draw('Running 1 shell command · 2s…');
  assert.equal(session.currentTask, 'Fix the parser');
  draw('The parser drops trailing commas.');
  assert.equal(session.currentTask, 'The parser drops trailing commas.');
});

test('an interrupted turn leaves no task behind, and a sub-agent notice is not one', (t) => {
  const { session, row } = fixture(t);
  session.handleHook('start', { prompt: 'Long job' });
  session.writeInput('\x1b');
  assert.equal(session.currentTask, '');
  session.handleHook('start', { prompt: '<task-notification>…</task-notification>' });
  assert.equal(row().previewIsCurrentTask, undefined);
  assert.equal(row().lastPreview, 'Earlier answer', 'the usual preview stays when no task is known');
});

test('Codex progress messages become the task', (t) => {
  const { session } = fixture(t, 'codex');
  session.handleCodexTurn({ type: 'task_started', turn_id: 'a' });
  const item = (phase, text) => ({ type: 'item_completed', turn_id: 'a', item: { type: 'AgentMessage', phase, content: [{ type: 'text', text }] } });
  session.handleCodexTurn(item('commentary', 'Reading the config'));
  assert.equal(session.currentTask, 'Reading the config');
  session.handleCodexTurn(item('final', 'All done'));
  assert.equal(session.currentTask, 'Reading the config');
});

test('the task line is short, single-line, and drops the ask header', () => {
  assert.equal(taskPreview('[CliDeck ask from @app/lead]\n\nReview the diff\nplease'), 'Review the diff');
  const long = taskPreview('é'.repeat(200));
  assert(Buffer.byteLength(long) <= 96); assert(long.endsWith('…')); assert.doesNotMatch(long, /\uFFFD/);
});
