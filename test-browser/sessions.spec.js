const test = require('node:test');
const assert = require('node:assert/strict');
const { assertMenuClickable, closeBrowser, openApp, waitFor } = require('./harness');

test.after(closeBrowser);

// Start a session from the "+" picker the way a person does, then use it.
async function startShell(app, name) {
  const { page, work } = app;
  await page.click('#new-btn');
  await page.locator('.pv-form').waitFor();
  await page.selectOption('.pv-project-select', '__none__');
  await page.fill('.pv-path-input', work);
  await page.fill('.pv-name-input', name);
  await page.locator('.pv-opt', { hasText: 'shell' }).first().click();
  await page.locator(`.row:has-text("${name}")`).waitFor();
  await page.locator('.xterm').waitFor();
}

test('a shell session started from the + picker runs what you type', async (t) => {
  const app = await openApp(t);
  await startShell(app, 'typing');
  await app.page.locator('.xterm').click();
  await app.page.keyboard.type('echo READY_$((20+22))\n');
  await waitFor(async () => (await app.page.locator('.xterm-rows').innerText()).includes('READY_42'), 'the echo');
  app.assertNoErrors();
});

test('the session menu opens from the row and its items can be clicked', async (t) => {
  const app = await openApp(t);
  await startShell(app, 'menus');
  const row = app.page.locator('.row:has-text("menus")');
  await row.hover();
  await row.locator('.r-menu-btn').click();
  await app.page.locator('.menu').waitFor();
  await assertMenuClickable(app.page);
  const items = await app.page.locator('.menu [role=menuitem]').allInnerTexts();
  assert.ok(items.some((text) => /Rename/.test(text)), `Rename is offered (${items.join(', ')})`);
  app.assertNoErrors();
});

test('right-clicking the terminal gives a text menu that can be clicked', async (t) => {
  const app = await openApp(t);
  await startShell(app, 'termmenu');
  await app.page.locator('.xterm').click({ button: 'right' });
  await app.page.locator('.menu').waitFor();
  await assertMenuClickable(app.page);
  const items = await app.page.locator('.menu [role=menuitem]').allInnerTexts();
  assert.ok(items.some((text) => /Paste/.test(text)), `Paste is offered (${items.join(', ')})`);
  app.assertNoErrors();
});

test('the open session can be pinned and unpinned from the menu in its header', async (t) => {
  const app = await openApp(t);
  await startShell(app, 'headerpin');
  const { page, server } = app;
  const row = page.locator('.row:has-text("headerpin")');
  const id = await row.getAttribute('data-id');
  for (const [label, pins] of [['Pin to top', [id]], ['Unpin', []]]) {
    await page.click('#plugin-actions');
    await page.locator('.menu').waitFor();
    await assertMenuClickable(page);
    await page.locator('.menu [role=menuitem]', { hasText: label }).click();
    await waitFor(() => (server.configStore.get().pinnedSessions || []).join() === pins.join(), `${label} to be saved`);
    await waitFor(async () => (await row.getAttribute('class')).split(' ').includes('pinned') === pins.length > 0, `the row to follow ${label}`);
  }
  app.assertNoErrors();
});

test('Stop session ends the process and keeps the row, ready to resume', async (t) => {
  const app = await openApp(t);
  await startShell(app, 'stopme');
  const { page, server } = app;
  const id = await page.locator('.row:has-text("stopme")').getAttribute('data-id');
  const stop = page.locator('.menu [role=menuitem]', { hasText: 'Stop session' });
  await waitFor(() => server.sessions.get(id)?.status === 'idle', 'the shell to settle');
  await waitFor(async () => (await page.locator('#th-chip').innerText()).includes('idle'), 'the page to show it');
  // Mid-turn it asks first, and Cancel leaves the session running.
  const working = (on) => page.evaluate(([sid, state]) => import('/js/store.js').then(({ store }) => { store.sessions.get(sid).status = state; }), [id, on ? 'working' : 'idle']);
  await working(true);
  await page.click('#plugin-actions');
  await stop.click();
  await page.locator('.menu', { hasText: "Stop while it's working?" }).waitFor();
  await page.locator('.menu [role=menuitem]', { hasText: 'Cancel' }).click();
  await stop.waitFor();
  assert.equal(server.sessions.has(id), true);
  await page.keyboard.press('Escape');
  await working(false);
  await page.click('#plugin-actions');
  await stop.click();
  await waitFor(() => !server.sessions.has(id), 'the process to end');
  await waitFor(async () => /asleep/.test(await page.locator('#th-chip').innerText()), 'the header to show it stopped');
  assert.equal(await page.locator('.row:has-text("stopme")').count(), 1);
  await page.click('#plugin-actions');
  await stop.waitFor();
  assert.equal(await stop.isDisabled(), true, 'a stopped session cannot be stopped again');
  app.assertNoErrors();
});
