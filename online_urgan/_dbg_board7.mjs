import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const extRoot = 'c:/Users/ilhom/.vscode/extensions';
const pw = (() => {
  for (const dir of require('fs').readdirSync(extRoot)) {
    if (dir.startsWith('danielsanmedium.dscodegpt-')) {
      try { return require(`${extRoot}/${dir}/standalone/node_modules/patchright`); } catch (e) { /* next */ }
    }
  }
  return require('patchright');
})();
const browser = await pw.chromium.launch({ headless: true, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
const ctx = await browser.newContext();
const page = await ctx.newPage();
await page.goto('http://127.0.0.1:8011/online-urgat/login/');
await page.locator('input[name="username"]').fill('qa_board_t');
await page.locator('input[name="password"]').fill('QaBoard!2345');
await Promise.all([page.waitForNavigation(), page.locator('form button[type="submit"]').first().click()]);
await page.route('**/static/live_room_board.js*', async (route) => {
  const res = await route.fetch();
  const body = await res.text();
  const patched = body
    .replace("if (!canvas || !boardBtn) return;", "window.__dbgStep = 'canvas:' + !!canvas + ' btn:' + !!boardBtn;\n    if (!canvas || !boardBtn) return;")
    .replace("if (!ctx) return;", "window.__dbgStep = 'ctx'; if (!ctx) return;")
    .replace("    try {\n        bind();", "    try {\n        window.__dbgStep = 'bind';\n        bind();");
  console.log('patched', patched.length, patched.includes('__dbgStep'));
  await route.fulfill({ response: res, body: patched });
});
await page.goto('http://127.0.0.1:8011/online-urgat/live/2/join/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
console.log(await page.evaluate(() => ({
  step: window.__dbgStep,
  owns: window.__whiteboardOwnsButton,
  toggle: typeof window.__toggleWhiteboard,
  liveRoom: typeof window.__liveRoom,
})));
await browser.close();
