/* ==========================================================================
   Interaktiv doska (HTML5 Canvas) — real vaqtda WebSocket orqali sinxron
   ==========================================================================
   Vositalar: qalam, marker, o'chirgich, matn, rang tanlash, qalinlik, tozalash.
   Barcha chizmalar xona ichidagi barcha qatnashchilarga ko'rinadi.
   ========================================================================== */
(function () {
    'use strict';

    const boardLayer = document.getElementById('boardLayer');
    const canvas = document.getElementById('whiteboard');
    const stage = document.getElementById('stageView');
    const boardBtn = document.getElementById('toggleBoardBtn');
    const boardClear = document.getElementById('boardClear');
    const boardColor = document.getElementById('boardColor');
    const boardThickness = document.getElementById('boardThickness');
    const boardTools = boardLayer
        ? boardLayer.querySelectorAll('.board-btn[data-tool]')
        : [];

    if (!canvas || !boardBtn || !boardClear) return;

    const ctx = canvas.getContext('2d');
    const wsSend = window.__liveRoomWsSend;

    let boardOn = false;
    let tool = 'pen';
    let color = '#22d3ee';
    let thickness = 4;
    let drawing = false;
    let lastPoint = null;
    let buffer = [];
    let lastSend = 0;
    const strokes = [];
    const pendingRemote = new Map();
    const SEND_INTERVAL = 30;

    function norm(x, y) {
        const rect = canvas.getBoundingClientRect();
        return {
            x: rect.width ? (x - rect.left) / rect.width : 0,
            y: rect.height ? (y - rect.top) / rect.height : 0,
        };
    }
    function denorm(p) {
        const rect = canvas.getBoundingClientRect();
        return { x: p.x * rect.width, y: p.y * rect.height };
    }

    function resize() {
        if (stage) {
            canvas.width = Math.max(1, stage.clientWidth);
            canvas.height = Math.max(1, stage.clientHeight);
        }
        redrawAll();
    }

    function setStyle(stroke) {
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = Number(stroke.thickness || 4);
        ctx.strokeStyle = stroke.color || '#22d3ee';
        ctx.fillStyle = stroke.color || '#22d3ee';
        ctx.globalCompositeOperation = stroke.tool === 'eraser' ? 'destination-out' : 'source-over';
    }

    function drawSegment(p0, p1, stroke) {
        setStyle(stroke);
        const a = denorm(p0);
        const b = denorm(p1);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
    }

    function drawText(stroke) {
        if (!stroke.text) return;
        setStyle(stroke);
        const b = denorm(stroke.points[stroke.points.length - 1]);
        ctx.font =
            Math.max(14, Number(stroke.thickness || 4) * 4) +
            'px Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
        ctx.textBaseline = 'middle';
        ctx.fillText(stroke.text, b.x, b.y);
        ctx.globalCompositeOperation = 'source-over';
    }

    function redrawAll() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        for (const s of strokes) {
            const pts = s.points || [];
            for (let i = 1; i < pts.length; i++) drawSegment(pts[i - 1], pts[i], s);
            if (s.tool === 'text' && pts.length) drawText(s);
        }
    }

    function createStroke(id, p) {
        return {
            id: id,
            tool: tool,
            color: color,
            thickness: Number(thickness),
            points: [p],
            text: tool === 'text' ? null : undefined,
        };
    }
    function addLocalStroke(stroke) {
        strokes.push(stroke);
        if (wsSend) {
            wsSend({
                type: 'whiteboard-draw',
                stroke: {
                    id: stroke.id,
                    tool: stroke.tool,
                    color: stroke.color,
                    thickness: stroke.thickness,
                    points: stroke.points,
                    text: stroke.text,
                },
            });
        }
    }

    function startStroke(x, y) {
        const p = norm(x, y);
        drawing = true;
        lastPoint = p;
        buffer = [p];
        lastSend = performance.now();
        const stroke =
            createStroke('wb-' + Date.now() + '-' + Math.random().toString(36).slice(2), p);
        strokes.push(stroke);
        window.__wbCurrentStroke = stroke;
        if (tool === 'text') {
            const text = prompt('Matn kiriting:');
            if (text == null) {
                drawing = false;
                window.__wbCurrentStroke = null;
                strokes.pop();
                return;
            }
            stroke.text = text;
            stroke.points = [p];
            drawText(stroke);
            addLocalStroke(stroke);
            drawing = false;
            window.__wbCurrentStroke = null;
        }
        return stroke;
    }

    function addPoint(x, y) {
        if (!drawing || !window.__wbCurrentStroke) return;
        const p = norm(x, y);
        const cur = window.__wbCurrentStroke;
        cur.points.push(p);
        buffer.push(p);
        drawSegment(lastPoint, p, cur);
        lastPoint = p;
        if (performance.now() - lastSend >= SEND_INTERVAL && wsSend) {
            const chunk = buffer.splice(0);
            wsSend({
                type: 'whiteboard-draw',
                stroke: {
                    id: cur.id,
                    tool: cur.tool,
                    color: cur.color,
                    thickness: cur.thickness,
                    points: chunk,
                    partial: true,
                },
            });
            lastSend = performance.now();
        }
    }

    function endStroke() {
        if (!drawing) return;
        drawing = false;
        const cur = window.__wbCurrentStroke;
        if (buffer.length && wsSend) {
            wsSend({
                type: 'whiteboard-draw',
                stroke: {
                    id: cur.id,
                    tool: cur.tool,
                    color: cur.color,
                    thickness: cur.thickness,
                    points: buffer,
                    end: true,
                },
            });
            buffer = [];
        }
        window.__wbCurrentStroke = null;
    }

    function clearBoard() {
        strokes.length = 0;
        pendingRemote.clear();
        window.__wbCurrentStroke = null;
        drawing = false;
        buffer = [];
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (wsSend) wsSend({ type: 'whiteboard-clear' });
    }

    window.__liveRoomOnWhiteboardDraw = function (msg) {
        if (!msg || !msg.stroke) return;
        const s = msg.stroke;
        if (msg.type === 'whiteboard-clear') {
            clearBoard();
            return;
        }
        const id = s.id;
        let existing = pendingRemote.get(id);
        if (!existing) {
            existing = {
                id: id,
                tool: s.tool || 'pen',
                color: s.color || '#22d3ee',
                thickness: s.thickness || 4,
                points: [],
                text: s.text,
            };
            strokes.push(existing);
            pendingRemote.set(id, existing);
        }
        existing.points.push(...(s.points || []));
        const pts = existing.points;
        const start = Math.max(1, pts.length - (s.points || []).length);
        for (let i = start; i < pts.length; i++) drawSegment(pts[i - 1], pts[i], existing);
        if (s.text && s.tool === 'text' && pts.length) drawText(existing);
        if (s.end) pendingRemote.delete(id);
    };

    function setBoard(enable) {
        boardOn = enable;
        boardLayer.hidden = !enable;
        document.querySelector('.stage').classList.toggle('board-mode', enable);
        if (enable) {
            boardBtn.classList.add('board-btn--active');
            resize();
        } else {
            boardBtn.classList.remove('board-btn--active');
        }
        setTimeout(function () {
            window.dispatchEvent(new Event('resize'));
        }, 220);
    }

    boardBtn.addEventListener('click', function () {
        setBoard(!boardOn);
    });

    boardTools.forEach(function (btn) {
        btn.addEventListener('click', function () {
            boardTools.forEach(function (b) {
                b.classList.remove('board-btn--active');
            });
            btn.classList.add('board-btn--active');
            tool = btn.dataset.tool || 'pen';
        });
    });

    if (boardColor) {
        boardColor.addEventListener('input', function (e) {
            color = e.target.value;
        });
    }
    if (boardThickness) {
        boardThickness.addEventListener('input', function (e) {
            thickness = e.target.value;
        });
    }
    boardClear.addEventListener('click', clearBoard);

    canvas.addEventListener(
        'pointerdown',
        function (e) {
            if (!boardOn) return;
            canvas.setPointerCapture(e.pointerId);
            startStroke(e.clientX, e.clientY);
        },
        { passive: false },
    );
    canvas.addEventListener(
        'pointermove',
        function (e) {
            if (!boardOn || !drawing) return;
            addPoint(e.clientX, e.clientY);
        },
        { passive: false },
    );
    canvas.addEventListener('pointerup', endStroke);
    canvas.addEventListener('pointercancel', endStroke);
    canvas.addEventListener('pointerleave', endStroke);
    window.addEventListener('resize', resize);
    resize();
})();

