const test = require('node:test');
const assert = require('node:assert/strict');
const { writeFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { assertMenuClickable, closeBrowser, openApp, waitFor } = require('./harness');

test.after(closeBrowser);

async function start(app, name, label = 'shell') {
  const { page, work } = app;
  await page.click('#new-btn');
  await page.locator('.pv-form').waitFor();
  await page.selectOption('.pv-project-select', '__none__');
  await page.fill('.pv-path-input', work);
  await page.fill('.pv-name-input', name);
  await page.locator('.pv-opt', { hasText: label }).first().click();
  await page.locator(`.row.active:has-text("${name}")`).waitFor();
  await waitFor(() => app.server.persistence.list().some((entry) => entry.name === name && app.server.sessions.has(entry.id)), name);
  return app.server.persistence.list().find((entry) => entry.name === name).id;
}
async function show(app, id, file) {
  app.server.publishContent(id, await app.server.contentStore.addFile(id, app.work, join(app.work, file)), true);
}
// The avatar, not the name: the middle of a name can be its hover icon.
const openRow = async (app, name) => {
  await app.page.locator(`.row:has-text("${name}") .avatar`).click();
  await app.page.locator(`.row.active:has-text("${name}")`).waitFor();
};
const tab = (app, name) => app.page.locator('.cd-tab', { hasText: name });

test('previews keep their place across tabs and sessions, and the terminal keeps its size', async (t) => {
  const app = await openApp(t);
  const { page, server } = app;
  writeFileSync(join(app.work, 'long.md'), Array.from({ length: 400 }, (_, i) => `Line ${i}\n`).join('\n'));
  writeFileSync(join(app.work, 'page.html'), `<body>${'<p>row</p>'.repeat(400)}</body>`);
  const one = await start(app, 'reader-one');
  await start(app, 'reader-two');
  await openRow(app, 'reader-one');
  const size = () => { const { cols, rows } = server.sessions.get(one); return `${cols}x${rows}`; };
  await show(app, one, 'long.md');
  await tab(app, 'Terminal').click();
  await page.waitForTimeout(400);
  const before = size();   // with the tab strip in place
  await tab(app, 'long.md').click();
  await page.locator('#pane-body', { hasText: 'Line 399' }).waitFor();
  const scroller = () => page.evaluate(() => {
    const el = [...document.querySelectorAll('#pane-body *')].filter((n) => n.scrollHeight > n.clientHeight + 200 && /auto|scroll/.test(getComputedStyle(n).overflowY) && n.textContent.includes('Line 399')).at(-1);
    window.__scroller ||= el;
    return { top: window.__scroller.scrollTop, connected: window.__scroller.isConnected };
  });
  await scroller();
  await page.evaluate(() => { window.__scroller.scrollTop = 1500; });

  await tab(app, 'Terminal').click();
  // Parked: out of sight, out of the way of the mouse, and out of reach of Tab.
  assert.equal(await page.evaluate(() => {
    const parked = [...document.querySelectorAll('#pane-body > *')].find((n) => n.contains(window.__scroller));
    const box = document.getElementById('pane-body').getBoundingClientRect();
    return parked.inert && !parked.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  }), true);
  await tab(app, 'long.md').click();
  assert.equal((await scroller()).top, 1500, 'after another tab');

  await openRow(app, 'reader-two');
  await page.locator('.xterm').click();
  await page.keyboard.type('echo TYPED_$((20+22))\n');
  await waitFor(async () => (await page.locator('.xterm-rows').innerText()).includes('TYPED_42'), 'typing in the other session');
  await openRow(app, 'reader-one');
  await page.waitForTimeout(300);
  assert.equal(size(), before, 'the terminal comes back at the size it had');
  await tab(app, 'long.md').click();
  assert.deepEqual(await scroller(), { top: 1500, connected: true }, 'after another session');

  // An HTML preview is not reloaded either: its frame is the same one.
  await show(app, one, 'page.html');
  await tab(app, 'page.html').click();
  await page.locator('#pane-body iframe').waitFor();
  await page.evaluate(() => { window.__frame = document.querySelector('#pane-body iframe'); window.__loads = 0; window.__frame.addEventListener('load', () => window.__loads++); });
  await page.waitForTimeout(500);
  const loads = await page.evaluate(() => window.__loads);
  await openRow(app, 'reader-two'); await openRow(app, 'reader-one');
  await tab(app, 'page.html').click();
  await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(() => [window.__frame.isConnected, window.__loads]), [true, loads]);
  await tab(app, 'page.html').locator('.cd-tab-x').click();
  assert.equal(await page.evaluate(() => window.__frame.isConnected), false, 'closing a tab still unloads it');
  app.assertNoErrors();
});

test('a tall video fits the pane with its controls, and stops when you leave the session', async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const one = await start(app, 'movie');
  await start(app, 'elsewhere');
  await openRow(app, 'movie');
  // No codec needed: the element is given a tall video's size.
  writeFileSync(join(app.work, 'tall.webm'), Buffer.from('1a45dfa3', 'hex'));
  await show(app, one, 'tall.webm');
  await tab(app, 'tall.webm').click();
  const fits = await page.evaluate(() => {
    const pane = document.getElementById('pane-body');
    const video = document.createElement('video'); video.className = 'ct-video'; video.controls = true;
    video.setAttribute('width', '600'); video.setAttribute('height', '3000');
    const box = document.createElement('div'); box.className = 'cd-media'; box.append(video); pane.append(box);
    for (const n of pane.children) if (n !== box) n.hidden = true;
    const v = video.getBoundingClientRect(), p = pane.getBoundingClientRect();
    box.remove();
    return v.height > 100 && v.top >= p.top && v.bottom <= p.bottom + 1;
  });
  assert.equal(fits, true);
  await openRow(app, 'elsewhere'); await openRow(app, 'movie');
  const live = await page.evaluate(() => {
    const video = document.querySelector('#pane-body video'); if (!video) return 'no video';
    window.__paused = 0; video.pause = () => { window.__paused++; }; return 'ok';
  });
  assert.equal(live, 'ok');
  await openRow(app, 'elsewhere');
  assert(await page.evaluate(() => window.__paused) > 0);
});

test('a project name has the whole row until its buttons are wanted, and they appear where they were', async (t) => {
  const app = await openApp(t);
  const { page, server, work } = app;
  server.broadcastConfig(server.configStore.update({ projects: [{ id: 'p1', name: 'A project with quite a long descriptive name', path: work, color: '', collapsed: false }] }));
  server.createSession({ provider: 'shell', cwd: work, name: 'worker', projectId: 'p1' });
  const head = page.locator('.group-head').first();
  await head.waitFor();
  await page.mouse.move(900, 600);
  const width = () => head.locator('.group-name').evaluate((n) => n.getBoundingClientRect().width);
  const wide = await width();
  await head.hover();
  await page.waitForTimeout(200);
  const narrow = await width();
  assert(wide > narrow + 40, `${wide} vs ${narrow}`);
  await head.locator('.g-actions button[aria-haspopup]').first().click();
  await page.locator('.menu').waitFor();
  await assertMenuClickable(page);
  assert.match(await page.locator('.menu').innerText(), /Restart all active/);
  app.assertNoErrors();
});

test('conversation history: go to the beginning, and Escape closes the download menu before the dialog', async (t) => {
  const app = await openApp(t);
  const { page, server } = app;
  const id = await start(app, 'talker');
  for (let i = 0; i < 260; i++) server.transcriptStore.append(id, i % 2 ? 'agent' : 'user', `Message number ${i}.`);
  await openRow(app, 'talker');
  await page.click('#th-history');
  await page.locator('.hist-turn', { hasText: 'Message number 259.' }).waitFor();
  assert.equal(await page.locator('.hist-turn', { hasText: 'Message number 0.' }).count(), 0);
  await page.click('.hist-beginning');
  const first = page.locator('.hist-turn', { hasText: 'Message number 0.' });
  await first.waitFor();
  await waitFor(() => page.locator('.hist-list').evaluate((n) => n.scrollTop === 0), 'the top');
  assert.equal(await page.locator('.hist-turn').count(), 260);

  const download = page.locator('[aria-label="Download conversation"]');
  await download.click();
  await page.locator('.menu').waitFor();
  await assertMenuClickable(page);
  await page.keyboard.press('Escape');
  await waitFor(async () => await page.locator('.menu').count() === 0, 'the menu to close');
  assert.equal(await page.locator('.hist-list').count(), 1, 'the dialog stays');
  await download.click(); await page.locator('.menu').waitFor();
  await download.click();
  await waitFor(async () => await page.locator('.menu').count() === 0, 'the second click to close it');
  await page.keyboard.press('Escape');
  await waitFor(async () => await page.locator('.hist-list').count() === 0, 'the dialog to close');
  app.assertNoErrors();
});

test('the last reply says how long ago it was once it is six hours old', async (t) => {
  const app = await openApp(t);
  const { page, server } = app;
  const id = await start(app, 'sleeper');
  const at = async (hours) => {
    const session = server.sessions.get(id); session.lastAgentAt = Date.now() - hours * 3600_000 - 5000;
    server.broadcast(session.snapshot());
    await page.waitForTimeout(150);
    return { text: await page.locator('#th-last-value').innerText(), label: await page.locator('#th-last').getAttribute('aria-label') };
  };
  assert.match((await at(5)).text, /^\d+:\d\d/);
  const old = await at(7);
  assert.equal(old.text, '7 hours ago');
  assert.match(old.label, /\d{4}/, 'the exact date and time stay available');
  assert.equal((await at(49)).text, '2 days ago');
  assert.equal(await page.locator('#th-last').evaluate((n) => n.classList.contains('cold')), false, 'no warning colour for age alone');
  app.assertNoErrors();
});

test('typing // and a name without its spaces finds the prompt', async (t) => {
  const app = await openApp(t, { config: { prompts: [
    { id: 'a', name: 'Other', text: 'nothing' }, { id: 'b', name: 'last message', text: 'Summarise the last message' }] } });
  const { page } = app;
  await start(app, 'typist');
  await page.locator('.xterm').click();
  await page.keyboard.type('//lastm', { delay: 40 });
  const name = page.locator('.pl-ac-name', { hasText: 'last message' });
  await name.waitFor();
  assert.equal(await name.locator('mark').innerText(), 'last m');
  app.assertNoErrors();
});

test('Restart all active restarts idle agents and leaves one with unsent text alone', async (t) => {
  const app = await openApp(t, { config: { commands: [{ id: 'cat', label: 'Echo agent', icon: 'terminal', command: 'sh -c "echo ready; cat"', enabled: true, isAgent: true, canResume: true, env: {}, resumeCommand: 'cat', sessionIdPattern: null }] } });
  const { page, server } = app;
  const idle = await start(app, 'idle-agent', 'Echo agent');
  const drafting = await start(app, 'drafting-agent', 'Echo agent');
  const shell = await start(app, 'plain-shell');
  await openRow(app, 'drafting-agent');
  await page.locator('.xterm').click();
  await page.keyboard.type('half a thought');
  await waitFor(() => server.sessions.get(drafting).hasUnsentInput(), 'the draft');
  await waitFor(() => [idle, drafting].every((id) => server.sessions.get(id).status === 'idle'), 'both idle', 15000);
  const pid = (id) => server.sessions.get(id)?.terminal?.pid;
  const before = [idle, drafting, shell].map(pid);
  const head = page.locator('.group-head').first();
  await head.hover();
  await head.locator('.g-actions button[aria-haspopup]').first().click();
  await page.locator('.menu >> text=Restart all active').click();
  await page.locator('.menu', { hasText: 'Restart 2 active agents?' }).locator('text=/^Restart$/').click();
  await page.locator('.toaster', { hasText: '1 / 2 restarted · 1 skipped' }).waitFor({ timeout: 15000 });
  await waitFor(() => pid(idle) && pid(idle) !== before[0], 'the idle agent to restart', 10000);
  assert.deepEqual([pid(drafting), pid(shell)], before.slice(1));
  app.assertNoErrors();
});
