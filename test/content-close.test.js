const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const WebSocket = require('ws');
const { HeadlessServer } = require('../src/server');
const { ContentStore } = require('../src/content-store');

const SESSION_ID = 'content-session';

test('only preview tabs consume the preview limit and closing them releases every slot', () => {
  const content = new ContentStore({ maxPerSession: 2 });
  const annotation = content.store(SESSION_ID, { name: 'annotation.png', source: 'file', kind: 'image' }, false);
  const first = content.addPayload(SESSION_ID, 'one', 'text', 'one.txt');
  const second = content.addPayload(SESSION_ID, 'two', 'text', 'two.txt');
  assert.throws(() => content.addPayload(SESSION_ID, 'three', 'text', 'three.txt'), /2 open preview tabs/);
  const updated = content.addPayload(SESSION_ID, 'updated', 'text', 'one.txt');
  assert.equal(updated.replaces, first.contentId);
  content.remove(SESSION_ID, updated.contentId);
  content.remove(SESSION_ID, second.contentId);
  assert.deepEqual(content.metadata(SESSION_ID), {});
  assert.ok(content.get(annotation.contentId));
  content.addPayload(SESSION_ID, 'three', 'text', 'three.txt');
  content.addPayload(SESSION_ID, 'four', 'text', 'four.txt');
  content.store(SESSION_ID, { name: 'another.png', source: 'file', kind: 'image' }, false);
  assert.throws(() => content.store(SESSION_ID, { name: 'third.png' }, false), /pending image annotations/);
});

function fakeSocket(messages = []) {
  return {
    readyState: WebSocket.OPEN,
    send(raw) { messages.push(JSON.parse(raw)); },
    close() {},
  };
}

function closeControl(contentId) {
  return Buffer.from(JSON.stringify({
    type: 'content.close',
    sessionId: SESSION_ID,
    contentId,
  }));
}

test('content.close persists real removal and broadcasts existing or absent ids', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-next-content-close-'));
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  const requesterMessages = [];
  const peerMessages = [];
  const requester = fakeSocket(requesterMessages);
  const peer = fakeSocket(peerMessages);
  let present = true;
  const persisted = [];
  server.contentStore = {
    remove(sessionId, contentId) {
      if (sessionId !== SESSION_ID || contentId !== 'document' || !present) return false;
      present = false;
      return true;
    },
  };
  server.persistAssets = (sessionId) => persisted.push(sessionId);
  server.clients.add(requester);
  server.clients.add(peer);

  try {
    await server.listen();
    server.handleControl(requester, closeControl('document'));
    server.handleControl(requester, closeControl('document'));

    const expected = [
      { type: 'content.closed', sessionId: SESSION_ID, contentId: 'document' },
      { type: 'content.closed', sessionId: SESSION_ID, contentId: 'document' },
    ];
    assert.deepEqual(persisted, [SESSION_ID]);
    assert.deepEqual(requesterMessages, expected);
    assert.deepEqual(peerMessages, expected);
  } finally {
    server.clients.clear();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('content.close suppresses a stale replay before content.show is sent', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-next-content-close-race-'));
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  const messages = [];
  const socket = fakeSocket(messages);
  let releaseReplay;
  let present = true;
  const replayReady = new Promise((resolve) => { releaseReplay = resolve; });
  server.contentStore = {
    replay: () => replayReady,
    get(contentId) {
      if (contentId === 'kept') return { sessionId: SESSION_ID };
      return present && contentId === 'closed' ? { sessionId: SESSION_ID } : null;
    },
    remove(sessionId, contentId) {
      if (sessionId !== SESSION_ID || contentId !== 'closed' || !present) return false;
      present = false;
      return true;
    },
  };
  server.persistAssets = () => {};
  server.clients.add(socket);

  try {
    await server.listen();
    const replay = server.replayContent(socket, SESSION_ID);
    server.handleControl(socket, closeControl('closed'));
    releaseReplay({
      changed: false,
      events: [
        { sessionId: SESSION_ID, contentId: 'closed', kind: 'markdown' },
        { sessionId: SESSION_ID, contentId: 'kept', kind: 'markdown' },
      ],
    });
    await replay;

    assert.deepEqual(messages, [
      { type: 'content.closed', sessionId: SESSION_ID, contentId: 'closed' },
      {
        type: 'content.show',
        sessionId: SESSION_ID,
        contentId: 'kept',
        kind: 'markdown',
        replay: true,
      },
    ]);
  } finally {
    server.clients.clear();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('files with the same name in different folders open as separate preview tabs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clideck-same-name-'));
  try {
    const { mkdirSync, writeFileSync } = require('fs');
    for (const dir of ['a', 'b']) {
      mkdirSync(join(root, dir));
      writeFileSync(join(root, dir, 'README.md'), `# ${dir}\n`);
    }
    const content = new ContentStore({ maxPerSession: 4 });
    const first = await content.addOpenFile(SESSION_ID, join(root, 'a', 'README.md'));
    const second = await content.addFile(SESSION_ID, root, join(root, 'b', 'README.md'));
    assert.equal(second.replaces, undefined);
    assert.equal(Object.keys(content.metadata(SESSION_ID)).length, 2);
    const again = await content.addOpenFile(SESSION_ID, join(root, 'a', 'README.md'));
    assert.equal(again.replaces, first.contentId);
    const restored = new ContentStore({ maxPerSession: 4 });
    restored.restoreSession(SESSION_ID, root, content.metadata(SESSION_ID));
    assert.equal(Object.keys(restored.metadata(SESSION_ID)).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('copies of files from outside the folder keep their own tabs, survive a restart, and are deleted when closed', async (t) => {
  const { Readable } = require('stream');
  const { existsSync, readFileSync, readdirSync } = require('fs');
  const { SessionPersistence } = require('../src/persistence');
  const dataDir = mkdtempSync(join(tmpdir(), 'clideck-snapshot-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const registry = new SessionPersistence({ dataDir });
  registry.register({ id: SESSION_ID, provider: { id: 'shell' }, cwd: '/anywhere', cols: 80, rows: 24 });
  const add = (store, path, text) => store.addStream(SESSION_ID, path, undefined, Readable.from([Buffer.from(text)]));
  const content = new ContentStore({ dataDir });
  const first = await add(content, '/elsewhere/a/README.md', '# a');
  const second = await add(content, '/elsewhere/b/README.md', '# b');
  assert.equal(second.replaces, undefined);
  const again = await add(content, '/elsewhere/a/README.md', '# a2');
  assert.equal(again.replaces, first.contentId);

  registry.setAssets(SESSION_ID, content.metadata(SESSION_ID));
  registry.close();
  const reopened = new SessionPersistence({ dataDir });
  const saved = reopened.get(SESSION_ID).assets;
  reopened.close();
  const restored = new ContentStore({ dataDir });
  restored.restoreSession(SESSION_ID, '/anywhere', saved);
  const { events } = await restored.replay(SESSION_ID);
  assert.deepEqual(events.map((event) => event.sourcePath).sort(), ['/elsewhere/a/README.md', '/elsewhere/b/README.md']);
  const { path } = await restored.getServable(again.contentId);
  assert.equal(readFileSync(path, 'utf8'), '# a2');
  restored.remove(SESSION_ID, again.contentId);
  assert.equal(existsSync(path), false);
  assert.equal((await add(restored, '/elsewhere/b/README.md', '# b2')).replaces, second.contentId);

  const broken = Readable.from((async function* fail() { yield Buffer.from('half'); throw new Error('connection lost'); })());
  await assert.rejects(restored.addStream(SESSION_ID, '/elsewhere/c.md', undefined, broken), /connection lost/);
  assert.equal(readdirSync(join(dataDir, 'assets', SESSION_ID)).length, 1, 'nothing left of a failed copy');
});
