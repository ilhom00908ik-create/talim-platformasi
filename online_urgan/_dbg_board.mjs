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
const page = await browser.newPage();
page.on('console', (m) => console.log('CONSOLE', m.type(), m.text()));
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
await page.goto('http://127.0.0.1:8011/online-urgat/login/');
await page.locator('input[name="username"]').fill('qa_board_t');
await page.locator('input[name="password"]').fill('QaBoard!2345');
await Promise.all([page.waitForNavigation(), page.locator('form button[type="submit"]').first().click()]);
await page.goto('http://127.0.0.1:8011/online-urgat/live/2/join/');
await page.waitForTimeout(3000);
console.log(await page.evaluate(() => ({
  liveRoom: typeof window.__liveRoom,
  loaded: window.__liveRoomLoaded,
  initCalled: window.__lrInitCalled,
  boardScript: typeof window.__toggleWhiteboard,
  owns: window.__whiteboardOwnsButton,
  scripts: [...document.querySelectorAll('script[src]')].map((s) => s.src),
})));
await page.click('#toggleBoardBtn');
await page.waitForTimeout(500);
console.log(await page.evaluate(() => ({
  boardMode: document.getElementById('stageView').className,
  layerHidden: document.getElementById('boardLayer').hidden,
  fs: typeof window.__whiteboardState,
})));
await browser.close();
