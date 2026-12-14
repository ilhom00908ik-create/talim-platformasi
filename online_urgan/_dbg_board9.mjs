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
await page.route('**/online-urgat/live/2/join/', async (route) => {
  const res = await route.fetch();
  let body = await res.text();
  // Har bir script tag'idan keyin diagnostika qo'shamiz
  body = body.replace(/(<\/script>)/g, '</script><script>window.__tags=(window.__tags||0)+1;</script>');
  body = body.replace('</body>', '<script>window.__endReached=true;</script></body>');
  await route.fulfill({ response: res, body });
});
await page.goto('http://127.0.0.1:8011/online-urgat/live/2/join/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
const info = await page.evaluate(() => ({
  tags: window.__tags,
  end: window.__endReached,
  ls: typeof window.__liveRoom,
  cfg: typeof window.__liveRoomConfig,
  scriptCount: document.querySelectorAll('script').length,
  scriptSrcs: [...document.querySelectorAll('script[src]')].map((s) => s.src),
  bodyLen: document.body.innerHTML.length,
}));
console.log(JSON.stringify(info, null, 2));
await browser.close();
