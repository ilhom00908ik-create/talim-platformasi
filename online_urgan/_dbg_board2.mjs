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
const cookies = await ctx.cookies();
const client = await ctx.newCDPSession(page);
await client.send('Network.enable');
const results = [];
client.on('Network.loadingFailed', (e) => results.push({ failed: e.errorText, type: e.type }));
client.on('Network.responseReceived', (e) => {
  if (e.response.url.indexOf('/static/') >= 0) results.push({ url: e.response.url, status: e.response.status, mime: e.response.mimeType, headers: e.response.headers });
});
await page.goto('http://127.0.0.1:8011/online-urgat/live/2/join/', { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
console.log(JSON.stringify({ results, cookies: cookies.map((c) => c.name) }, null, 2));
await browser.close();
