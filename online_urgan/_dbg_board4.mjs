// Brauzerdagi haqiqiy xatoni ushlash: inline xato ushlagich boshqa sahifada bo'ladi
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
page.on('pageerror', (e) => console.log('PAGEERROR', e.message, e.stack?.split('\n').slice(0, 3).join(' | ')));
await page.goto('http://127.0.0.1:8011/online-urgat/login/');
await page.locator('input[name="username"]').fill('qa_board_t');
await page.locator('input[name="password"]').fill('QaBoard!2345');
await Promise.all([page.waitForNavigation(), page.locator('form button[type="submit"]').first().click()]);

// Resurslarni kuzatish: layni o'zgartirilgan variantini yuklash
await page.goto('http://127.0.0.1:8011/online-urgat/live/2/join/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);
const html = await page.content();
console.log('html len', html.length, 'board script tag', /live_room_board\.js\?v=28/.test(html));
const st = await page.evaluate(() => ({
  liveRoom: typeof window.__liveRoom,
  board: typeof window.__toggleWhiteboard,
  owns: window.__whiteboardOwnsButton,
  doc: document.readyState,
}));
console.log(st);
// to'g'ridan-to'g'ri eval: skript matnini olib Function sifatida sinash
const errs = await page.evaluate(async () => {
  const res = await fetch('/static/live_room_board.js?v=29');
  const txt = await res.text();
  const out = { status: res.status, len: txt.length };
  try {
    // eslint-disable-next-line no-new-func
    new Function(txt);
    out.parses = true;
  } catch (e) {
    out.parses = e.message;
  }
  const liveRes = await fetch('/static/live_room.js?v=32');
  const liveTxt = await liveRes.text();
  try { new Function(liveTxt); out.liveParses = true; } catch (e) { out.liveParses = e.message; }
  return out;
});
console.log(errs);
await browser.close();
