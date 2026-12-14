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
page.on('console', (m) => console.log('CONSOLE', m.type(), m.text()));
await page.goto('http://127.0.0.1:8011/online-urgat/login/');
await page.locator('input[name="username"]').fill('qa_board_t');
await page.locator('input[name="password"]').fill('QaBoard!2345');
await Promise.all([page.waitForNavigation(), page.locator('form button[type="submit"]').first().click()]);
await page.goto('http://127.0.0.1:8011/online-urgat/live/2/join/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1500);
const info = await page.evaluate(async () => {
  const el = document.getElementById('liveRoomConfig');
  const out = { cfg: el ? el.textContent.slice(0, 300) : null };
  try {
    const r = await fetch(location.href);
    out.fetchStatus = r.status;
  } catch (e) { out.fetchErr = e.message; }
  // script yuklashni qo'lda sinash
  const txt = await (await fetch('/static/live_room_board.js?v=32')).text();
  const fake = document.createElement('div');
  out.probe = typeof window.__whiteboardOwnsButton;
  return out;
});
console.log(JSON.stringify(info, null, 2));
// Endi skriptni sahifada qo'lda ishga tushirish
const res = await page.evaluate(async () => {
  const txt = await (await fetch('/static/live_room_board.js?v=32')).text();
  const s = document.createElement('script');
  s.textContent = txt;
  document.body.appendChild(s);
  const liveTxt = await (await fetch('/static/live_room.js?v=32')).text();
  const live = document.createElement('script'); live.textContent = liveTxt; document.body.appendChild(live);
  return { board: typeof window.__toggleWhiteboard, owns: window.__whiteboardOwnsButton };
});
console.log(res);
await browser.close();
