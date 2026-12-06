const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { HeadlessServer } = require('../src/server');

test('the memory report counts what the engine holds, without names or output', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-memory-test-'));
  mkdirSync(join(dataDir, 'bundled'));
  const server = new HeadlessServer({ dataDir, port: 0, bundledPluginsDir: join(dataDir, 'bundled') });
  t.after(async () => { await server.close(); rmSync(dataDir, { recursive: true, force: true }); });
  await server.listen();
  server.persistence.register({ id: 'mem-1', provider: { id: 'claude-code' }, name: 'Secret name', cwd: '/secret/path', cols: 80, rows: 24 });
  server.persistence.appendHistory('mem-1', 'secret output');

  const response = await fetch(`http://127.0.0.1:${server.port}/api/debug/memory`);
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.ok(report.processMB.rss > 0 && report.processMB.heapUsed > 0);
  assert.equal(report.counts.historyTailsInMemory, 1);
  assert.equal(report.counts.browserSockets, 0);
  const text = JSON.stringify(report);
  for (const hidden of ['Secret name', '/secret/path', 'secret output']) assert.ok(!text.includes(hidden), hidden);

  const foreign = await fetch(`http://127.0.0.1:${server.port}/api/debug/memory`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
});
