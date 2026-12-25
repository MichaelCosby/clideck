const test = require('node:test');
const assert = require('node:assert/strict');
const { closeBrowser, openApp, waitFor } = require('./harness');

test.after(closeBrowser);

// CliDeck opened over plain http at another address, where browsers withhold the clipboard API.
async function start(t, config = {}) {
  const app = await openApp(t, { host: 'clideck.test', config: { allowedHosts: ['clideck.test'], ...config } });
  const { page, work } = app;
  assert.equal(await page.evaluate(() => isSecureContext || Boolean(navigator.clipboard)), false);
  page.setDefaultTimeout(6000);
  await page.click('#new-btn');
  await page.locator('.pv-form').waitFor();
  await page.selectOption('.pv-project-select', '__none__');
  await page.fill('.pv-path-input', work);
  await page.fill('.pv-name-input', 'clip');
  await page.locator('.pv-opt', { hasText: 'shell' }).first().click();
  await page.locator('.row.active:has-text("clip")').waitFor();
  const text = async () => (await page.locator('.xterm-rows').innerText());
  await page.locator('.xterm').click();
  const run = async (command, expected) => { await page.keyboard.type(`${command}\n`); await waitFor(async () => (await text()).includes(expected), expected); };
  // What is really on the clipboard: paste it into a plain field.
  const clipboard = async () => {
    await page.evaluate(() => { const el = document.createElement('textarea'); el.id = 'probe'; el.style.cssText = 'position:fixed;top:0;left:0;z-index:99999'; document.body.append(el); el.focus(); });
    await page.keyboard.press('Control+V');
    return page.evaluate(() => { const el = document.getElementById('probe'); const { value } = el; el.remove(); return value; });
  };
  const selectWord = async (word) => {
    const box = await page.evaluate((w) => {
      const row = [...document.querySelectorAll('.xterm-rows > div')].filter((r) => r.textContent.trim() === w).at(-1).getBoundingClientRect();
      return { x: row.left + 20, y: row.top + row.height / 2 };
    }, word);
    await page.mouse.dblclick(box.x, box.y);
  };
  const focused = () => page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
  return { ...app, run, clipboard, selectWord, focused };
}

test('over plain http, Ctrl+C on a selection and the Copy menu item reach the clipboard', async (t) => {
  const app = await start(t);
  const { page, run, clipboard, selectWord, focused } = app;
  await run('echo ALPHA$((1+1))', 'ALPHA2');
  await selectWord('ALPHA2');
  await page.keyboard.press('Control+C');
  assert.equal(await focused(), true, 'the terminal keeps the keyboard');
  assert.equal(await clipboard(), 'ALPHA2');

  await page.locator('.xterm').click();
  await run('echo BRAVO$((1+2))', 'BRAVO3');
  await selectWord('BRAVO3');
  await page.mouse.click(400, 300, { button: 'right' });
  await page.locator('.menu').getByText('Copy', { exact: true }).click();
  assert.equal(await clipboard(), 'BRAVO3');
  app.assertNoErrors();
});

test('over plain http, a program copies right after a key press; later the user is told it was blocked', async (t) => {
  const app = await start(t);
  const { page, run, clipboard, focused } = app;
  await run(`printf '\\033]52;c;%s\\007' "$(printf CHARLIE | base64)"; echo SENT$((2+2))`, 'SENT4');
  assert.equal(await focused(), true);
  assert.equal(await clipboard(), 'CHARLIE');
  assert.equal(await page.locator('.toaster', { hasText: 'Not copied' }).count(), 0);

  await page.locator('.xterm').click();
  // Playwright's own page checks count as user activity, so its absence is simulated.
  await page.evaluate(() => Object.defineProperty(navigator, 'userActivation', { value: { isActive: false } }));
  await run(`printf '\\033]52;c;%s\\007' "$(printf DELTA | base64)"; echo LATE$((2+3))`, 'LATE5');
  await page.locator('.toaster', { hasText: 'plain http' }).waitFor();
  assert.equal(await clipboard(), 'CHARLIE');
  app.assertNoErrors();
});

test('over plain http, copy on select copies, and the Paste menu item names the keys that work', async (t) => {
  const app = await start(t, { copyOnSelectProviders: ['shell'] });
  const { page, run, clipboard, selectWord, focused } = app;
  await run('echo ECHO$((3+3))', 'ECHO6');
  await selectWord('ECHO6');
  await page.waitForTimeout(400);
  assert.equal(await focused(), true);
  assert.equal(await clipboard(), 'ECHO6');
  await page.mouse.click(400, 300, { button: 'right' });
  await page.locator('.menu').getByText('Paste', { exact: true }).click();
  await page.locator('.toaster', { hasText: 'press Ctrl+Shift+V' }).waitFor();
  app.assertNoErrors();
});
