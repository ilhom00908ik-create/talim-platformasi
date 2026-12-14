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
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
await page.goto('http://127.0.0.1:8011/online-urgat/login/');
await page.locator('input[name="username"]').fill('qa_board_t');
await page.locator('input[name="password"]').fill('QaBoard!2345');
await Promise.all([page.waitForNavigation(), page.locator('form button[type="submit"]').first().click()]);
const cookies = await ctx.cookies();
const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
for (const path of ['/static/live_room_board.js?v=28', '/static/live_room.js?v=28']) {
  const res = await ctx.request.get('http://127.0.0.1:8011' + path, { headers: { cookie: cookieHeader } });
  const body = await res.text();
  console.log(path, res.status(), 'len', body.length, 'head', JSON.stringify(body.slice(0, 80)), 'tail', JSON.stringify(body.slice(-40)));
}
await browser.close();
