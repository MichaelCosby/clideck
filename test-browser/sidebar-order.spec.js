const test = require('node:test');
const assert = require('node:assert/strict');
const { closeBrowser, openApp, waitFor } = require('./harness');

test.after(closeBrowser);

// A project with three shell sessions, created through the engine so the sidebar shows them as they arrive.
async function projectWithSessions(app, sessionSort) {
  const { server, work, page } = app;
  server.broadcastConfig(server.configStore.update({
    sessionSort,
    projects: [
      { id: 'p1', name: 'Alpha', path: work, color: '', collapsed: false },
      { id: 'p2', name: 'Beta', path: work, color: '', collapsed: false },
    ],
  }));
  const ids = {};
  for (const name of ['one', 'two', 'three']) ids[name] = server.createSession({ provider: 'shell', cwd: work, name, projectId: 'p1' }).id;
  await page.locator('.row:has-text("three")').waitFor();
  return ids;
}

const rowOrder = (page, projectId) => page.evaluate((pid) => [...document.querySelectorAll(
  `.project.is-project[data-project-id="${pid}"] > .rows > .row[data-id]`)].map((row) => row.textContent.match(/one|two|three/)?.[0]), projectId);

// A real pointer drag: press on the row, travel in steps (past the 5px threshold), release over the target point.
async function drag(page, fromSelector, to) {
  const from = await page.locator(fromSelector).boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
}

test('"As you drag them": a row dropped above another stays there, and the order is saved', async (t) => {
  const app = await openApp(t);
  const ids = await projectWithSessions(app, 'manual');
  const { page, server } = app;
  assert.deepEqual(await rowOrder(page, 'p1'), ['one', 'two', 'three']);

  const one = await page.locator('.row:has-text("one")').boundingBox();
  await drag(page, '.row:has-text("three")', { x: one.x + one.width / 2, y: one.y + 3 });
  await waitFor(async () => (await rowOrder(page, 'p1')).join() === 'three,one,two', 'the dropped row moving to the top');

  const saved = server.configStore.get().projects.find((p) => p.id === 'p1').sessionOrder;
  assert.deepEqual(saved, [ids.three, ids.one, ids.two], 'the engine saved the new order');
  assert.equal(await page.locator('.session-drop-line').count(), 0, 'the drop line is gone after the drop');
  app.assertNoErrors();
});

test('"By status": a drag inside the project does not reorder, and a drop on another project moves the session', async (t) => {
  const app = await openApp(t);
  await projectWithSessions(app, 'status');
  const { page, server } = app;
  const before = await rowOrder(page, 'p1');

  const first = await page.locator('.project.is-project[data-project-id="p1"] > .rows > .row').first().boundingBox();
  await drag(page, `.row:has-text("${before[2]}")`, { x: first.x + first.width / 2, y: first.y + 3 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await rowOrder(page, 'p1'), before, 'status order is unchanged by a drag');
  assert.equal(server.configStore.get().projects.find((p) => p.id === 'p1').sessionOrder, undefined, 'nothing saved');

  const beta = await page.locator('.project.is-project[data-project-id="p2"] > .group-head').boundingBox();
  await drag(page, '.row:has-text("two")', { x: beta.x + beta.width / 2, y: beta.y + beta.height / 2 });
  await waitFor(async () => (await rowOrder(page, 'p2')).includes('two'), 'the session moving to Beta');
  app.assertNoErrors();
});
