/* ==========================================================================
   Interaktiv doska (HTML5 Canvas) — real vaqtda WebSocket orqali sinxron
   ==========================================================================
   Vositalar: qalam, marker, o'chirgich, matn, rang tanlash, qalinlik, tozalash.
   Barcha chizmalar xona ichidagi barcha qatnashchilarga real vaqtda ko'rinadi.

   Muhim texnik yechimlar:
   • Chiziqlar NISBIY (0..1) koordinatalarda saqlanadi — qurilmalarning turli
     ekran o'lchamlari va `resize` da rasm buzilmaydi (faqat qayta chiziladi).
   • Canvas piksel o'lchami = CSS o'lcham × devicePixelRatio; kontekst shu
     nisbatda `scale()` qilinadi (telefonda chiziqlar xira/siniq bo'lmaydi).
   • Chizish faqat Pointer Events orqali (sichqoncha, barmoq, planshet qalam).
     `touch-action: none` + har bir koordinata uchun `preventDefault` —
     telefonda sahifa siljib ketmaydi.
   • Hech qanday global (window ustidagi) elementga tayanmaymiz: `null` bo'lsa
     ham skript yiqilmaydi, WS holati esa try/catch bilan tekshiriladi.
   ========================================================================== */
(function () {
    'use strict';
    window.__boardScriptEntry = true;

    const boardLayer = document.getElementById('boardLayer');
    const canvas = document.getElementById('whiteboard');
    const stage = document.getElementById('stageView');
    const boardBtn = document.getElementById('toggleBoardBtn');
    const boardClear = document.getElementById('boardClear');
    const boardColor = document.getElementById('boardColor');
    const boardThickness = document.getElementById('boardThickness');
    const boardEmpty = document.getElementById('boardEmpty');
    const boardTools = boardLayer
        ? Array.prototype.slice.call(boardLayer.querySelectorAll('.board-btn[data-tool]'))
        : [];

    if (!canvas || !boardBtn) return;

    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    if (!ctx) return;

    const DEFAULTS = {
        pen: '#22d3ee',
        marker: '#fbbf24',
        thickness: 4,
    };
    const SEND_INTERVAL = 30;      // ms — chizish paytida WS paketlar zichligi
    const TOOL_CURSOR = {
        pen: 'crosshair',
        marker: 'crosshair',
        eraser: 'cell',
        text: 'text',
    };

    let boardOn = false;
    let tool = 'pen';
    let color = DEFAULTS.pen;
    let thickness = DEFAULTS.thickness;

    let drawing = false;
    let currentStroke = null;      // lokal ochilgan chiziq (pointerdown -> pointerup)
    let lastPoint = null;
    let buffer = [];
    let lastSend = 0;
    let activePointerId = null;

    const strokes = [];            // barcha chiziqlar (lokal + masofaviy)
    const strokeIndex = new Map(); // id -> stroke
    const pendingRemote = new Set(); // hali `end` kelmagan masofaviy id'lar

    let cw = 1;                    // CSS o'lcham (px)
    let ch = 1;
    let dpr = 1;

    /* ------------------------------------------------------------ yordamchi */
    function warn() {
        if (window.console && typeof console.warn === 'function') {
            console.warn.apply(console, ['[whiteboard]'].concat([].slice.call(arguments)));
        }
    }

    function sendWs(payload) {
        try {
            if (typeof window.__liveRoomWsSend === 'function') {
                return window.__liveRoomWsSend(payload) !== false;
            }
        } catch (err) {
            warn('ws send error', err);
        }
        return false;
    }

    function safeText(value) {
        // Serverdan keladigan matnni cheklaymiz — memory va xavfsizlik uchun
        return String(value == null ? '' : value).slice(0, 500);
    }

    function safePoint(p) {
        if (!p || typeof p !== 'object') return null;
        let x;
        let y;
        if (Array.isArray(p)) {
            x = p[0];
            y = p[1];
        } else {
            x = p.x;
            y = p.y;
        }
        x = Number(x);
        y = Number(y);
        if (!isFinite(x) || !isFinite(y)) return null;
        return { x: Math.max(-0.5, Math.min(1.5, x)), y: Math.max(-0.5, Math.min(1.5, y)) };
    }

    function strokePoints(stroke) {
        if (!Array.isArray(stroke.points)) stroke.points = [];
        return stroke.points;
    }

    /* ------------------------------------------------------- o'lcham / resize */
    function measure() {
        const rect = canvas.getBoundingClientRect();
        let width = rect.width;
        let height = rect.height;
        // Zaxira: canvas hali layout'ga qo'shilmagan bo'lsa — sahnadan olamiz
        if (!width || !height) {
            const host = boardLayer || stage;
            if (host) {
                width = host.clientWidth;
                height = host.clientHeight;
            }
        }
        cw = Math.max(1, Math.round(width || 1));
        ch = Math.max(1, Math.round(height || 1));
        const rawDpr = Number(window.devicePixelRatio);
        dpr = isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;
    }

    function resize() {
        try {
            measure();
            const pixelWidth = Math.max(1, Math.round(cw * dpr));
            const pixelHeight = Math.max(1, Math.round(ch * dpr));
            if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
            if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
            // width/height ni o'zgartirish kontekst holatini tiklaydi — qayta scale
            if (typeof ctx.setTransform === 'function') {
                ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            } else {
                ctx.scale(dpr, dpr);
            }
        } catch (err) {
            warn('resize error', err);
        }
        redrawAll();
    }

    /* -------------------------------------------------------------- chizish */
    function setStyle(stroke) {
        const t = Math.max(1, Number(stroke.thickness) || DEFAULTS.thickness);
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';

        if (stroke.tool === 'eraser') {
            ctx.lineWidth = t * 3.5;
            ctx.strokeStyle = '#10141d';
            ctx.fillStyle = '#10141d';
            ctx.globalCompositeOperation = 'destination-out';
        } else if (stroke.tool === 'marker') {
            ctx.lineWidth = t * 2.5;
            ctx.strokeStyle = stroke.color || DEFAULTS.marker;
            ctx.fillStyle = stroke.color || DEFAULTS.marker;
            ctx.globalAlpha = 0.42;
        } else {
            ctx.lineWidth = t;
            ctx.strokeStyle = stroke.color || DEFAULTS.pen;
            ctx.fillStyle = stroke.color || DEFAULTS.pen;
            ctx.globalAlpha = 1;
        }
    }

    function absPoint(p) {
        return { x: p.x * cw, y: p.y * ch };
    }

    function drawDot(p, stroke) {
        if (!p) return;
        setStyle(stroke);
        const a = absPoint(p);
        const t = Math.max(1, Number(stroke.thickness) || DEFAULTS.thickness);
        const r = Math.max(0.75, (stroke.tool === 'eraser' ? t * 1.75 : t / 2));
        ctx.beginPath();
        ctx.arc(a.x, a.y, r, 0, Math.PI * 2);
        ctx.fill();
    }

    function drawSegment(p0, p1, stroke) {
        if (!p0 || !p1) return;
        setStyle(stroke);
        const a = absPoint(p0);
        const b = absPoint(p1);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
    }

    function drawText(stroke) {
        const pts = strokePoints(stroke);
        if (!stroke.text || !pts.length) return;
        setStyle(stroke);
        const b = absPoint(pts[pts.length - 1]);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.font = Math.max(14, (Number(stroke.thickness) || DEFAULTS.thickness) * 4) +
            'px Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
        ctx.textBaseline = 'middle';
        ctx.fillText(safeText(stroke.text), b.x, b.y);
    }

    function drawStroke(stroke, full) {
        const pts = strokePoints(stroke);
        if (!pts.length) return;
        if (stroke.tool === 'text') {
            drawText(stroke);
            return;
        }
        if (full || pts.length === 1) drawDot(pts[0], stroke);
        if (pts.length > 1) {
            const from = full ? 1 : pts.length - 1;
            for (let i = Math.max(1, from); i < pts.length; i++) {
                drawSegment(pts[i - 1], pts[i], stroke);
            }
        }
    }

    function redrawAll() {
        try {
            ctx.save();
            ctx.globalAlpha = 1;
            ctx.globalCompositeOperation = 'source-over';
            ctx.clearRect(0, 0, cw, ch);
            ctx.restore();
        } catch (err) {
            warn('clear error', err);
        }
        for (let i = 0; i < strokes.length; i++) {
            try {
                drawStroke(strokes[i], true);
            } catch (err) {
                warn('draw error', err);
            }
        }
        // Qayta chizgandan keyin kontekst holatini "toza" holatga qaytaramiz
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        updateBoardEmpty();
    }

    function updateBoardEmpty() {
        const hasContent = strokes.length > 0 || drawing;
        if (boardEmpty) {
            // Daslka ochilganda placeholder qisman yoki to'liq canvas ustini
            // yopmasligi uchun ochiq rejimda ham ko'rinmas holatda saqlaymiz.
            const visible = !boardOn ? false : false;
            boardEmpty.style.display = visible ? 'flex' : 'none';
            boardEmpty.setAttribute('aria-hidden', 'true');
        }
        canvas.classList.toggle('is-empty', !hasContent);
    }

    /* ------------------------------------------------------------ nuqta olish */
    function localPoint(event) {
        const rect = canvas.getBoundingClientRect();
        const width = rect.width || cw;
        const height = rect.height || ch;
        const x = (event.clientX - rect.left) / width;
        const y = (event.clientY - rect.top) / height;
        return {
            x: Math.max(0, Math.min(1, x)),
            y: Math.max(0, Math.min(1, y)),
        };
    }

    /* ------------------------------------------------------- chiziq hayoti */
    function createStroke(p) {
        return {
            id: 'wb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
            tool: tool,
            color: tool === 'eraser' ? null : color,
            thickness: Number(thickness) || DEFAULTS.thickness,
            points: [p],
            text: tool === 'text' ? '' : undefined,
        };
    }

    function strokePayload(stroke, extra) {
        const payload = {
            id: stroke.id,
            tool: stroke.tool,
            color: stroke.color,
            thickness: stroke.thickness,
            points: stroke.points,
        };
        if (stroke.tool === 'text') payload.text = stroke.text;
        return Object.assign(payload, extra || {});
    }

    function startStroke(event) {
        if (!boardOn) return;

        // Ikkinchi barmoq / sichqoncha bilan boshlangan chiziqni e'tiborsiz qoldiramiz
        if (drawing) return;

        const p = localPoint(event);
        const stroke = createStroke(p);

        if (tool === 'text') {
            let text = null;
            try {
                text = window.prompt('Doskaga matn kiriting:', '');
            } catch (err) {
                text = null;
            }
            if (text == null || !String(text).trim()) return;
            stroke.text = safeText(String(text).trim());
            strokes.push(stroke);
            strokeIndex.set(stroke.id, stroke);
            drawText(stroke);
            updateBoardEmpty();
            sendWs({ type: 'whiteboard-draw', stroke: strokePayload(stroke, { end: true }) });
            return;
        }

        drawing = true;
        currentStroke = stroke;
        lastPoint = p;
        buffer = [p];
        lastSend = performance.now();

        strokes.push(stroke);
        strokeIndex.set(stroke.id, stroke);
        drawDot(p, stroke);           // bitta bosishda ham nuqta qoladi
        updateBoardEmpty();
    }

    function addPoint(event) {
        if (!drawing || !currentStroke) return;
        const point = localPoint(event);
        const prev = lastPoint || point;
        const dx = point.x - prev.x;
        const dy = point.y - prev.y;
        // Juda kichik siljishlarni tashlab yuboramiz (paket hajmi va CPU uchun)
        if (Math.abs(dx) < 0.0004 && Math.abs(dy) < 0.0004) return;

        currentStroke.points.push(point);
        buffer.push(point);
        drawSegment(prev, point, currentStroke);
        lastPoint = point;

        const now = performance.now();
        if (now - lastSend >= SEND_INTERVAL && buffer.length > 1) {
            const chunk = buffer.splice(0);
            if (chunk.length) {
                sendWs({
                    type: 'whiteboard-draw',
                    stroke: strokePayload(currentStroke, { points: chunk, partial: true }),
                });
            }
            lastSend = now;
        }
    }

    function endStroke() {
        if (!drawing) return;
        drawing = false;
        const stroke = currentStroke;
        currentStroke = null;
        lastPoint = null;
        activePointerId = null;

        if (stroke) {
            // Yuborilmagan oxirgi nuqtalar + `end: true` — masofaviy tomonda
            // chiziq yopilib, xotira bo'shatiladi.
            const tail = buffer.splice(0);
            sendWs({
                type: 'whiteboard-draw',
                stroke: strokePayload(stroke, { points: tail, end: true }),
            });
        }
        buffer = [];
        updateBoardEmpty();
    }

    function cancelStroke() {
        if (!drawing) return;
        // `pointercancel` (masalan, brauzer imo-ishorani tortib oldi) —
        // chiziqni yakunlab, ekranda qolganini saqlaymiz.
        endStroke();
    }

    function clearBoard(notify) {
        strokes.length = 0;
        strokeIndex.clear();
        pendingRemote.clear();
        drawing = false;
        currentStroke = null;
        buffer = [];
        lastPoint = null;
        activePointerId = null;
        try {
            ctx.save();
            ctx.globalAlpha = 1;
            ctx.globalCompositeOperation = 'source-over';
            ctx.clearRect(0, 0, cw, ch);
            ctx.restore();
        } catch (err) {
            warn('clear error', err);
        }
        updateBoardEmpty();
        if (notify !== false) sendWs({ type: 'whiteboard-clear' });
    }

    /* -------------------------------------------------- masofaviy chizmalar */
    function remoteStroke(msg) {
        const s = msg.stroke;
        if (!s || typeof s !== 'object') return;

        const id = String(s.id || '');
        if (!id) return;

        let stroke = strokeIndex.get(id);
        if (!stroke) {
            stroke = {
                id: id,
                tool: s.tool === 'marker' || s.tool === 'eraser' || s.tool === 'text' ? s.tool : 'pen',
                color: s.color || DEFAULTS.pen,
                thickness: Math.max(1, Number(s.thickness) || DEFAULTS.thickness),
                points: [],
                text: s.tool === 'text' ? safeText(s.text) : undefined,
            };
            strokes.push(stroke);
            strokeIndex.set(id, stroke);
        }

        const incoming = [];
        (Array.isArray(s.points) ? s.points : []).forEach((raw) => {
            const p = safePoint(raw);
            if (p) incoming.push(p);
        });

        const pts = strokePoints(stroke);
        const before = pts.length;
        incoming.forEach((p) => pts.push(p));

        try {
            if (stroke.tool === 'text') {
                drawText(stroke);
            } else if (before === 0 && pts.length) {
                drawDot(pts[0], stroke);
                for (let i = 1; i < pts.length; i++) drawSegment(pts[i - 1], pts[i], stroke);
            } else {
                for (let i = Math.max(1, before); i < pts.length; i++) {
                    drawSegment(pts[i - 1], pts[i], stroke);
                }
            }
        } catch (err) {
            warn('remote draw error', err);
        }

        if (s.end) {
            pendingRemote.delete(id);
        } else {
            pendingRemote.add(id);
        }
        updateBoardEmpty();
    }

    // live_room.js `whiteboard-draw` / `whiteboard-clear` xabarlarini shu yerga beradi
    window.__liveRoomOnWhiteboardDraw = function (msg) {
        try {
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'whiteboard-clear') {
                clearBoard(false);
                return;
            }
            remoteStroke(msg);
        } catch (err) {
            warn('message error', err);
        }
    };

    /* --------------------------------------------------------- doska holati */
    function setBoard(enable) {
        const next = Boolean(enable);
        boardOn = next;

        if (!next && drawing) endStroke();

        if (boardLayer) {
            boardLayer.hidden = !next;
            boardLayer.style.display = next ? 'flex' : 'none';
            boardLayer.setAttribute('aria-hidden', next ? 'false' : 'true');
        }
        const stageEl = stage || document.querySelector('.stage');
        if (stageEl) {
            stageEl.classList.toggle('board-mode', next);
        }

        if (next) {
            boardBtn.classList.add('ctrl-btn--on');
            boardBtn.setAttribute('aria-pressed', 'true');
            boardBtn.title = 'Doskani yopish';
            // Doska ochilganda kutish/placeholder qatlamlari canvas ustini
            // yopmasligi shart — qo'shimcha kafolat (CSS'ga qo'shimcha).
            hideStageOverlays();
            // Layout tugagach o'lchamni aniqlaymiz (hidden holatda o'lcham 0)
            requestFrame(function () {
                resize();
                requestFrame(resize);
            });
            setTimeout(resize, 120);
            setTimeout(resize, 320);
        } else {
            boardBtn.classList.remove('ctrl-btn--on');
            boardBtn.setAttribute('aria-pressed', 'false');
            boardBtn.title = 'Interaktiv doska';
            if (typeof window.__liveRoomRefreshStage === 'function') {
                try { window.__liveRoomRefreshStage(); } catch (err) { warn(err); }
            }
        }
        updateBoardEmpty();
    }

    function hideStageOverlays() {
        const hint = document.getElementById('stageHint');
        if (hint) {
            hint.style.setProperty('display', 'none', 'important');
        }
        const dock = document.getElementById('stageDock');
        if (dock) dock.style.setProperty('display', 'none', 'important');
        const screen = document.getElementById('screenLayer');
        if (screen && !screen.hidden) {
            // Ekran uzatish davom etmoqda — uni faqat ko'rinmas qilamiz
            screen.style.setProperty('display', 'none', 'important');
        }
    }

    function requestFrame(fn) {
        if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(function () { try { fn(); } catch (err) { warn(err); } });
        } else {
            setTimeout(fn, 16);
        }
    }

    function toggleBoard() {
        setBoard(!boardOn);
    }

    /* ------------------------------------------------------------ asboblar */
    function selectTool(nextTool) {
        const allowed = ['pen', 'marker', 'eraser', 'text'];
        tool = allowed.indexOf(nextTool) === -1 ? 'pen' : nextTool;

        boardTools.forEach(function (b) {
            const active = b.getAttribute('data-tool') === tool;
            b.classList.toggle('board-btn--active', active);
            b.setAttribute('aria-pressed', active ? 'true' : 'false');
        });

        canvas.style.cursor = TOOL_CURSOR[tool] || TOOL_CURSOR.pen;
    }

    /* ------------------------------------------------------------ hodisalar */
    function onPointerDown(event) {
        if (!boardOn) return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        if (activePointerId !== null && event.pointerId !== activePointerId) return;

        try {
            if (event.cancelable) event.preventDefault();
        } catch (err) { /* noop */ }

        activePointerId = event.pointerId;
        try {
            if (typeof canvas.setPointerCapture === 'function') {
                canvas.setPointerCapture(event.pointerId);
            }
        } catch (err) { /* ba'zi brauzerlar capture'ni rad etadi */ }

        startStroke(event);
    }

    function onPointerMove(event) {
        if (!boardOn || !drawing) return;
        if (activePointerId !== null && event.pointerId !== activePointerId) return;
        try {
            if (event.cancelable) event.preventDefault();
        } catch (err) { /* noop */ }

        // Tez chizishda yo'qolgan oraliq nuqtalarni ham hisobga olamiz
        // (`getCoalescedEvents`) — chiziq silliq bo'ladi, telefonda ham.
        let events = [event];
        try {
            if (typeof event.getCoalescedEvents === 'function') {
                const list = event.getCoalescedEvents();
                if (list && list.length) events = list;
            }
        } catch (err) { /* noop */ }
        for (let i = 0; i < events.length && drawing; i++) {
            addPoint(events[i]);
        }
    }

    function onPointerUp(event) {
        if (event && activePointerId !== null && event.pointerId !== activePointerId) return;
        releaseCapture(event);
        endStroke();
    }

    function onPointerCancel(event) {
        if (event && activePointerId !== null && event.pointerId !== activePointerId) return;
        releaseCapture(event);
        cancelStroke();
    }

    function releaseCapture(event) {
        try {
            if (event && typeof canvas.releasePointerCapture === 'function' && canvas.hasPointerCapture &&
                canvas.hasPointerCapture(event.pointerId)) {
                canvas.releasePointerCapture(event.pointerId);
            }
        } catch (err) { /* noop */ }
        activePointerId = null;
    }

    function bind() {
        // Tugma endi faqat shu modulga tegishli (live_room.js ikkinchi
        // handler qo'shib, double-toggle muammosini keltirib chiqarmasin).
        window.__whiteboardOwnsButton = true;

        boardBtn.addEventListener('click', function (event) {
            event.preventDefault();
            toggleBoard();
        });

        boardTools.forEach(function (btn) {
            btn.addEventListener('click', function (event) {
                event.preventDefault();
                selectTool(btn.getAttribute('data-tool'));
            });
        });

        if (boardColor) {
            boardColor.addEventListener('input', function (e) {
                color = (e.target && e.target.value) || DEFAULTS.pen;
            });
            boardColor.addEventListener('change', function (e) {
                color = (e.target && e.target.value) || DEFAULTS.pen;
            });
        }

        if (boardThickness) {
            const applyThickness = function (e) {
                const value = Number(e.target && e.target.value);
                if (isFinite(value) && value > 0) thickness = value;
            };
            boardThickness.addEventListener('input', applyThickness);
            boardThickness.addEventListener('change', applyThickness);
        }

        if (boardClear) {
            boardClear.addEventListener('click', function (event) {
                event.preventDefault();
                clearBoard(true);
            });
        }

        // Pointer Events — sichqoncha + barmoq + qalam uchun yagona yo'l
        canvas.addEventListener('pointerdown', onPointerDown, { passive: false });
        canvas.addEventListener('pointermove', onPointerMove, { passive: false });
        canvas.addEventListener('pointerup', onPointerUp, { passive: false });
        canvas.addEventListener('pointercancel', onPointerCancel, { passive: false });
        canvas.addEventListener('lostpointercapture', function () { if (drawing) endStroke(); });
        // Canvas'dan tashqariga chiqib ketib qo'yilgan qo'l (faqat sichqoncha)
        canvas.addEventListener('pointerleave', function (event) {
            if (event.pointerType === 'mouse' && drawing) endStroke();
        });

        // Telefon: siljish/zoom doska ustida ishlamasin
        canvas.addEventListener('touchstart', function (e) {
            if (e.cancelable) e.preventDefault();
        }, { passive: false });
        canvas.addEventListener('touchmove', function (e) {
            if (e.cancelable) e.preventDefault();
        }, { passive: false });
        canvas.addEventListener('gesturestart', function (e) {
            if (e.cancelable) e.preventDefault();
        }, { passive: false });
        canvas.addEventListener('contextmenu', function (e) {
            if (boardOn) e.preventDefault();
        });

        // `double tap zoom` bo'lmasin (iOS Safari)
        canvas.style.touchAction = 'none';
        canvas.style.webkitUserSelect = 'none';
        canvas.style.userSelect = 'none';

        const onResize = function () {
            if (boardOn) resize();
        };
        window.addEventListener('resize', onResize);
        window.addEventListener('orientationchange', onResize);
        document.addEventListener('fullscreenchange', onResize);

        // Sahna o'lchami CSS/maket o'zgarishi bilan ham (panel yopilishi)
        if (typeof window.ResizeObserver === 'function') {
            try {
                const host = boardLayer || stage;
                if (host) {
                    const observer = new window.ResizeObserver(function () {
                        if (boardOn) resize();
                    });
                    observer.observe(host);
                }
            } catch (err) { /* noop */ }
        }
    }

    /* --------------------------------------------------------------- start */
    window.__toggleWhiteboard = setBoard;
    window.__whiteboardIsOpen = function () { return boardOn; };
    window.__whiteboardSelectTool = selectTool;
    window.__whiteboardClear = function () { clearBoard(true); };
    // Diagnostika (e2e / konsol): chiziqlar soni va canvas o'lchami
    window.__whiteboardState = function () {
        return {
            open: boardOn,
            tool: tool,
            color: color,
            thickness: thickness,
            strokes: strokes.length,
            width: cw,
            height: ch,
            dpr: dpr,
            pixelWidth: canvas.width,
            pixelHeight: canvas.height,
        };
    };

    window.__boardScriptStarted = true;

    try {
        bind();
        selectTool(tool);
        updateBoardEmpty();
        // Doska yopiq bo'lsa o'lchamni keyin (ochilganda) aniqlaymiz; lekin
        // qayta chizish uchun bitta o'lchov baribir kerak.
        measure();
    } catch (err) {
        warn('init error', err);
    }
})();
