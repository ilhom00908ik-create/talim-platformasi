/* Interaktiv doska E2E: ustoz + o'quvchi, haqiqiy WebSocket kanali orqali sinxron.
   node _pw_board.mjs            (server 127.0.0.1:8011 da ishlab turishi kerak) */
import { createRequire } from 'module';
import fs from 'fs';

const require = createRequire(import.meta.url);

function loadPlaywright() {
  const candidates = [];
  // CodeGPT kengaytmasidagi patchright (versiyasi o'zgarishi mumkin)
  const extRoot = 'c:/Users/ilhom/.vscode/extensions';
  try {
    for (const dir of fs.readdirSync(extRoot)) {
      if (!dir.startsWith('danielsanmedium.dscodegpt-')) continue;
      candidates.push(`${extRoot}/${dir}/standalone/node_modules/patchright`);
      candidates.push(`${extRoot}/${dir}/standalone/node_modules/playwright`);
    }
  } catch (e) { /* noop */ }
  candidates.push('patchright', 'playwright');
  for (const id of candidates) {
    try { return require(id); } catch (e) { /* next */ }
  }
  return null;
}

const pw = loadPlaywright();
if (!pw) { console.log('NO_PLAYWRIGHT'); process.exit(2); }

const BASE = 'http://127.0.0.1:8011';
const LESSON = process.env.LESSON_ID || '2';
const LESSON_URL = `${BASE}/online-urgat/live/${LESSON}/join/`;

function findBrowser() {
  const roots = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ];
  return roots.find((p) => fs.existsSync(p)) || undefined;
}

const browser = await pw.chromium.launch({
  headless: true,
  executablePath: findBrowser(),
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
  ],
});

const desktop = await browser.newContext({ viewport: { width: 1440, height: 860 }, permissions: ['camera', 'microphone'] });
const phone = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  permissions: ['camera', 'microphone'],
});

const report = { console: [], failed: [], checks: [] };
const check = (name, ok, extra) => report.checks.push({ name, ok: Boolean(ok), ...(extra || {}) });

function attach(page, label) {
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') report.console.push(`[${label}:${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => report.console.push(`[${label}:pageerror] ${e.message}`));
  page.on('requestfailed', (r) => report.failed.push(`[${label}] ${r.url()} :: ${r.failure()?.errorText}`));
  page.on('response', (r) => { if (r.status() >= 400) report.failed.push(`[${label}] ${r.status()} ${r.url()}`); });
}

async function login(page, username, password) {
  await page.goto(`${BASE}/online-urgat/login/`, { waitUntil: 'domcontentloaded' });
  await page.locator('input[name="username"]').first().fill(username);
  await page.locator('input[name="password"]').first().fill(password);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    page.locator('form button[type="submit"], form input[type="submit"]').first().click(),
  ]);
}

// Canvas ustidagi qatlam holati + doska diagnostikasi + canvaddagi bo'yalgan piksellar
const boardSnapshot = (page) => page.evaluate(() => {
  const stage = document.getElementById('stageView');
  const canvas = document.getElementById('whiteboard');
  const layer = document.getElementById('boardLayer');
  const hint = document.getElementById('stageHint');
  const dock = document.getElementById('stageDock');
  const empty = document.getElementById('boardEmpty');
  const cs = (el) => (el ? getComputedStyle(el) : null);
  const rect = layer ? layer.getBoundingClientRect() : null;
  let painted = null;
  let topAtCenter = null;
  try {
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const data = ctx.getImageData(0, 0, w, h).data;
    let count = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 8) count += 1;
    painted = count;
    // Rejim tekshiruvi: doska markazidagi eng ustki element canvas ekanini ko'rish
    const r = canvas.getBoundingClientRect();
    const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    topAtCenter = el ? (el.id || el.tagName + '.' + el.className) : null;
  } catch (e) {
    painted = 'ERR:' + e.message;
  }
  return {
    open: window.__whiteboardState ? window.__whiteboardState() : null,
    layerHidden: layer ? layer.hidden : null,
    layerDisplay: cs(layer)?.display,
    boardMode: stage ? stage.classList.contains('board-mode') : null,
    screenMode: stage ? stage.classList.contains('screen-mode') : null,
    hintDisplay: cs(hint)?.display,
    hintHidden: hint ? hint.hidden : null,
    dockDisplay: cs(dock)?.display,
    emptyDisplay: cs(empty)?.display + ' / ' + (empty ? empty.getAttribute('aria-hidden') : '-'),
    canvasBox: canvas ? {
      cssW: Math.round(canvas.getBoundingClientRect().width),
      cssH: Math.round(canvas.getBoundingClientRect().height),
      pxW: canvas.width,
      pxH: canvas.height,
      dpr: window.devicePixelRatio,
    } : null,
    painted,
    topAtCenter,
    layerRect: rect ? { w: Math.round(rect.width), h: Math.round(rect.height) } : null,
  };
});

/* Chizish: sichqoncha bilan egri chiziq + bitta nuqta */
async function drawWithMouse(page) {
  const box = await page.locator('#whiteboard').boundingBox();
  if (!box) throw new Error('canvas bounding box null');
  const x0 = box.x + box.width * 0.2;
  const y0 = box.y + box.height * 0.3;
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let i = 1; i <= 18; i++) {
    await page.mouse.move(x0 + i * (box.width * 0.03), y0 + Math.sin(i / 2) * 40);
  }
  await page.mouse.up();
  // bitta bosish -> nuqta
  await page.mouse.click(box.x + box.width * 0.7, box.y + box.height * 0.6);
}

/* Chuqur nusxa: shoxli id'dan keyingi barcha chiziqlar */
const strokeCount = (page) => page.evaluate(() => window.__whiteboardState().strokes);

// =====================================================================
// 1) USTOZ — doska ochilishi
// =====================================================================
const T = await desktop.newPage();
attach(T, 'teacher');
await login(T, 'qa_board_t', 'QaBoard!2345');
await T.goto(LESSON_URL, { waitUntil: 'domcontentloaded' });
await T.waitForTimeout(3000);

const beforeOpen = await boardSnapshot(T);
const pageInfo = await T.evaluate(() => ({ url: location.href, title: document.title, hasBoardBtn: !!document.getElementById('toggleBoardBtn'), hasCanvas: !!document.getElementById('whiteboard'), hasConfig: !!document.getElementById('liveRoomConfig'), bodyText: document.body.innerText.slice(0, 160) }));
check('doska dastlab yopiq', beforeOpen.layerHidden === true || beforeOpen.layerDisplay === 'none', { ...beforeOpen, pageInfo });
if (!pageInfo.hasCanvas) {
  console.log(JSON.stringify({ fatal: 'whiteboard canvas yo\'q', pageInfo, console: report.console, failed: report.failed }, null, 2));
  await browser.close();
  process.exit(1);
}

await T.click('#toggleBoardBtn');
await T.waitForTimeout(600);
const opened = await boardSnapshot(T);
if (!opened.canvasBox || opened.canvasBox.cssW < 10) {
  const domInfo = await T.evaluate(() => {
    const c = document.getElementById('whiteboard');
    const l = document.getElementById('boardLayer');
    const chain = [];
    let el = c;
    while (el && chain.length < 8) {
      const s = getComputedStyle(el);
      chain.push(`${el.id || el.tagName}.${el.className} display=${s.display} pos=${s.position} w=${el.clientWidth} h=${el.clientHeight} hidden=${el.hidden}`);
      el = el.parentElement;
    }
    return { chain, stageClass: document.getElementById('stageView').className };
  });
  console.log(JSON.stringify({ fatal: 'canvas ochilgach o\'lchamsiz', opened, domInfo, console: report.console }, null, 2));
  await browser.close();
  process.exit(1);
}
check('Doska tugmasi doskani ochadi', opened.boardMode === true && opened.layerHidden === false && opened.layerDisplay !== 'none', {
  boardMode: opened.boardMode, layerHidden: opened.layerHidden, layerDisplay: opened.layerDisplay,
});
check('placeholder/kutish canvas ustini yopmaydi', opened.hintDisplay === 'none' && opened.dockDisplay === 'none', {
  hint: opened.hintDisplay, dock: opened.dockDisplay, top: opened.topAtCenter,
});
check('canvas o\'lchami sahnaga mos', opened.canvasBox && opened.canvasBox.cssW > 300 && opened.canvasBox.pxW === Math.round(opened.canvasBox.cssW * opened.canvasBox.dpr), opened.canvasBox);
check('canvas ustidagi eng ustki element — canvas', String(opened.topAtCenter).startsWith('whiteboard') || String(opened.topAtCenter).startsWith('CANVAS') || String(opened.topAtCenter).includes('canvas'), { top: opened.topAtCenter });
await T.screenshot({ path: 'qa_board_1_open.png' });

// =====================================================================
// 2) USTOZ — qalam bilan chizish (sichqoncha) + nuqta
// =====================================================================
await drawWithMouse(T);
await T.waitForTimeout(500);
const drawn = await boardSnapshot(T);
report.debug = { afterOpen: opened, drawn, probe: await T.evaluate(() => ({ fs: !!window.__whiteboardState, keys: Object.keys(window).filter((k) => k.indexOf('whiteboard') >= 0 || k.indexOf('Whiteboard') >= 0) })) };
if (!drawn.open) {
  console.log(JSON.stringify({ fatal: 'chizishdan keyin holat yo\'q', debug: report.debug, console: report.console }, null, 2));
  await browser.close();
  process.exit(1);
}
check('sichqoncha bilan chizildi', drawn.painted > 500 && drawn.open.strokes >= 2, { painted: drawn.painted, strokes: drawn.open.strokes });
check('bitta bosishda nuqta qoldi (2 chiziq)', drawn.open.strokes === 2, { strokes: drawn.open.strokes });
check('chizilgach placeholder yashirilgan', drawn.emptyDisplay.startsWith('none') && drawn.emptyDisplay.endsWith('true'), { empty: drawn.emptyDisplay });
await T.screenshot({ path: 'qa_board_2_drawn.png' });

// =====================================================================
// 3) ASBOBLAR
// =====================================================================
const tools = [];
for (const name of ['marker', 'eraser', 'text', 'pen']) {
  await T.click(`.board-btn[data-tool="${name}"]`);
  const info = await T.evaluate(() => ({
    state: window.__whiteboardState().tool,
    active: [...document.querySelectorAll('.board-btn[data-tool]')]
      .filter((b) => b.classList.contains('board-btn--active')).map((b) => b.dataset.tool),
  }));
  tools.push({ name, ...info });
}
check('qalam/marker/o\'chirgich/matn tanlanadi va faol ko\'rinadi',
  tools.every((t) => t.state === t.name && t.active.length === 1 && t.active[0] === t.name), { tools });

// rang + qalinlik
await T.evaluate(() => {
  const c = document.getElementById('boardColor');
  c.value = '#ff3366';
  c.dispatchEvent(new Event('input', { bubbles: true }));
  const t = document.getElementById('boardThickness');
  t.value = '10';
  t.dispatchEvent(new Event('input', { bubbles: true }));
});
const styling = await T.evaluate(() => ({ color: window.__whiteboardState().color, thickness: window.__whiteboardState().thickness }));
check('rang va qalinlik qo\'llanadi', styling.color === '#ff3366' && Number(styling.thickness) === 10, styling);

// =====================================================================
// 4) RESIZE — rasm buzilmaydi
// =====================================================================
const beforeResize = await boardSnapshot(T);
await T.setViewportSize({ width: 1080, height: 700 });
await T.waitForTimeout(700);
const afterResize = await boardSnapshot(T);
const ratioOk = Math.abs((afterResize.canvasBox.pxW / afterResize.canvasBox.dpr) - afterResize.canvasBox.cssW) <= 1;
check('resize: canvas piksel o\'lchami yangilandi', afterResize.canvasBox.cssW < beforeResize.canvasBox.cssW && afterResize.canvasBox.pxW !== beforeResize.canvasBox.pxW && ratioOk, { before: beforeResize.canvasBox, after: afterResize.canvasBox });
check('resize: chizma saqlanib qoldi (qayta chizildi)', afterResize.painted > 300 && afterResize.open.strokes === beforeResize.open.strokes, { painted: afterResize.painted, strokes: afterResize.open.strokes });
check('resize: doska ochiq qoldi', afterResize.boardMode === true);
await T.screenshot({ path: 'qa_board_3_resized.png' });
await T.setViewportSize({ width: 1440, height: 860 });
await T.waitForTimeout(400);

// =====================================================================
// 5) O'QUVCHI — sinxron qabul
// =====================================================================
const S = await desktop.newPage();
attach(S, 'student');
await login(S, 'qa_board_s', 'QaBoard!2345');
await S.goto(LESSON_URL, { waitUntil: 'domcontentloaded' });
await S.waitForTimeout(3500);
await S.click('#toggleBoardBtn');
await S.waitForTimeout(700);
const sOpened = await boardSnapshot(S);
check('o\'quvchida doska ochildi va sinxron chizmalar bor', sOpened.boardMode === true && sOpened.open.strokes >= 2 && sOpened.painted > 300, {
  strokes: sOpened.open.strokes, painted: sOpened.painted,
});
await S.screenshot({ path: 'qa_board_4_student_sync.png' });

// =====================================================================
// 6) O'QUVCHI chizadi -> ustozda ko'rinadi
// =====================================================================
const tStrokesBefore = await strokeCount(T);
const sStrokesBefore = await strokeCount(S);
await drawWithMouse(S);
await S.waitForTimeout(800);
const tAfterStudent = await boardSnapshot(T);
check('o\'quvchi chizganda ustozda ham chiziladi', tAfterStudent.open.strokes > tStrokesBefore, { before: tStrokesBefore, after: tAfterStudent.open.strokes });
check('ustozda ikkala chiziq (egri + nuqta) keladi', tAfterStudent.open.strokes >= tStrokesBefore + 2, { after: tAfterStudent.open.strokes });

// =====================================================================
// 7) TOZALASH — hammada
// =====================================================================
await S.click('#boardClear');
await S.waitForTimeout(800);
const tCleared = await boardSnapshot(T);
const sCleared = await boardSnapshot(S);
check('tozalash hammada bajariladi', tCleared.open.strokes === 0 && sCleared.open.strokes === 0 && tCleared.painted === 0, {
  teacher: tCleared.open.strokes, student: sCleared.open.strokes, painted: tCleared.painted,
});

// =====================================================================
// 8) DOKAN TELEFON — barmoq bilan chizish (touch)
// =====================================================================
const P = await phone.newPage();
attach(P, 'phone');
await login(P, 'qa_board_s', 'QaBoard!2345');
await P.goto(LESSON_URL, { waitUntil: 'domcontentloaded' });
await P.waitForTimeout(3500);
await P.click('#toggleBoardBtn');
await P.waitForTimeout(800);
const pOpened = await boardSnapshot(P);
check('telefonda doska ochildi', pOpened.boardMode === true && pOpened.hintDisplay === 'none', { mode: pOpened.boardMode, hint: pOpened.hintDisplay, box: pOpened.canvasBox });

// Sensor hodisalar orqali barmoq bilan chizish (pointerType: touch)
await P.evaluate(() => {
  const canvas = document.getElementById('whiteboard');
  const r = canvas.getBoundingClientRect();
  const fire = (type, x, y) => {
    const ev = new PointerEvent(type, {
      pointerId: 7, pointerType: 'touch', isPrimary: true, bubbles: true, cancelable: true,
      clientX: r.left + x, clientY: r.top + y, buttons: type === 'pointerup' ? 0 : 1,
    });
    canvas.dispatchEvent(ev);
  };
  const w = r.width; const h = r.height;
  fire('pointerdown', w * 0.2, h * 0.3);
  for (let i = 1; i <= 12; i++) fire('pointermove', w * 0.2 + i * w * 0.04, h * 0.3 + i * 4);
  fire('pointerup', w * 0.68, h * 0.55);
});
await P.waitForTimeout(600);
const pDrawn = await boardSnapshot(P);
check('telefonda (touch) chizildi', pDrawn.painted > 50 && pDrawn.open.strokes >= 1, { painted: pDrawn.painted, strokes: pDrawn.open.strokes });

// touch-action + scroll yo'qligi
const touchStyle = await P.evaluate(() => {
  const c = document.getElementById('whiteboard');
  const s = getComputedStyle(c);
  return { touchAction: s.touchAction, overflow: getComputedStyle(document.body).overflow, dpr: window.devicePixelRatio, px: [c.width, c.height], css: [Math.round(c.getBoundingClientRect().width), Math.round(c.getBoundingClientRect().height)] };
});
check('touch-action: none, DPR hisobga olinadi', touchStyle.touchAction === 'none' && touchStyle.px[0] === Math.round(touchStyle.css[0] * touchStyle.dpr), touchStyle);
await P.screenshot({ path: 'qa_board_5_phone.png' });

// telefonda chizilgan chiziq ustozda ko'rinadi
await T.waitForTimeout(800);
const tPhone = await boardSnapshot(T);
check('telefonda chizilgan ustozda ko\'rinadi', tPhone.open.strokes >= 1, { strokes: tPhone.open.strokes });

// =====================================================================
// 9) Doskani yopish -> video grid/hint qaytadi
// =====================================================================
await T.click('#toggleBoardBtn');
await T.waitForTimeout(600);
const closed = await boardSnapshot(T);
check('doska yopilganda video sahna qaytadi', closed.boardMode === false && (closed.layerHidden === true || closed.layerDisplay === 'none') && closed.hintDisplay !== 'none', {
  mode: closed.boardMode, layer: closed.layerDisplay, hint: closed.hintDisplay,
});
await T.screenshot({ path: 'qa_board_6_closed.png' });

// =====================================================================
// 10) Xavfsizlik: null element / WS yopiq holat
// =====================================================================
const resilience = await T.evaluate(() => {
  const out = {};
  try {
    window.__liveRoomOnWhiteboardDraw(null);
    window.__liveRoomOnWhiteboardDraw(undefined);
    window.__liveRoomOnWhiteboardDraw({});
    window.__liveRoomOnWhiteboardDraw({ stroke: { id: 'x', points: null } });
    window.__liveRoomOnWhiteboardDraw({ stroke: { id: 'y', points: [{ x: 'a', y: null }, { x: NaN, y: 2 }] } });
    out.badPayloadSafe = true;
  } catch (e) { out.badPayloadSafe = 'ERR ' + e.message; }
  const s = window.__liveRoom && window.__liveRoom.socket;
  out.socketPresent = Boolean(s);
  out.socketState = s ? s.readyState : null;
  try {
    // WS yopiq bo'lsa ham chizish yiqilmaydi
    if (s && s.readyState === 1) { /* ochiq — tegmadik */ }
    out.ok = true;
  } catch (e) { out.ok = 'ERR ' + e.message; }
  return out;
});
check('buzuq xabarlar skriptni yiqitmaydi', resilience.badPayloadSafe === true, resilience);

report.console = report.console.slice(0, 40);
report.failed = [...new Set(report.failed)].slice(0, 20);
const failedChecks = report.checks.filter((c) => !c.ok);
console.log(JSON.stringify({
  passed: report.checks.length - failedChecks.length,
  total: report.checks.length,
  failedChecks,
  checks: report.checks.map((c) => `${c.ok ? 'OK  ' : 'FAIL'} ${c.name}`),
  console: report.console,
  failed: report.failed,
}, null, 2));

await browser.close();
