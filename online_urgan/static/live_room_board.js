/* ==========================================================================
   Interaktiv doska (HTML5 Canvas) — real vaqtda WebSocket orqali sinxron
   ==========================================================================
   Vositalar: qalam, marker, o'chirgich, matn, rang tanlash, qalinlik, tozalash.
   Barcha chizmalar xona ichidagi barcha qatnashchilarga real vaqtda ko'rinadi.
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
    const boardEmpty = document.getElementById('boardEmpty');
    const boardTools = boardLayer
        ? boardLayer.querySelectorAll('.board-btn[data-tool]')
        : [];

    if (!canvas || !boardBtn) return;

    const ctx = canvas.getContext('2d');

    function sendWs(payload) {
        if (typeof window.__liveRoomWsSend === 'function') {
            try {
                window.__liveRoomWsSend(payload);
            } catch (err) {
                console.warn('[whiteboard] ws send error', err);
            }
        }
    }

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

    function updateBoardEmpty() {
        if (!boardEmpty) return;
        const hasContent = strokes.length > 0 || drawing;
        boardEmpty.style.display = hasContent ? 'none' : 'block';
    }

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
        if (stage && canvas) {
            const w = Math.max(1, stage.clientWidth);
            const h = Math.max(1, stage.clientHeight);
            if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w;
                canvas.height = h;
            }
        }
        redrawAll();
    }

    function setStyle(stroke) {
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        const t = Math.max(1, Number(stroke.thickness || 4));

        if (stroke.tool === 'eraser') {
            ctx.lineWidth = t * 3.5;
            ctx.strokeStyle = '#10141d';
            ctx.fillStyle = '#10141d';
            ctx.globalCompositeOperation = 'destination-out';
            ctx.globalAlpha = 1.0;
        } else if (stroke.tool === 'marker') {
            ctx.lineWidth = t * 2.5;
            ctx.strokeStyle = stroke.color || '#22d3ee';
            ctx.fillStyle = stroke.color || '#22d3ee';
            ctx.globalCompositeOperation = 'source-over';
            ctx.globalAlpha = 0.45;
        } else {
            // pen
            ctx.lineWidth = t;
            ctx.strokeStyle = stroke.color || '#22d3ee';
            ctx.fillStyle = stroke.color || '#22d3ee';
            ctx.globalCompositeOperation = 'source-over';
            ctx.globalAlpha = 1.0;
        }
    }

    function drawDot(p, stroke) {
        setStyle(stroke);
        const a = denorm(p);
        const r = Math.max(1, Number(stroke.thickness || 4) / 2);
        ctx.beginPath();
        ctx.arc(a.x, a.y, r, 0, Math.PI * 2);
        ctx.fill();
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
        ctx.globalAlpha = 1.0;
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillText(stroke.text, b.x, b.y);
    }

    function redrawAll() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        for (const s of strokes) {
            const pts = s.points || [];
            if (pts.length === 1 && s.tool !== 'text') {
                drawDot(pts[0], s);
            } else {
                for (let i = 1; i < pts.length; i++) {
                    drawSegment(pts[i - 1], pts[i], s);
                }
            }
            if (s.tool === 'text' && pts.length) drawText(s);
        }
        updateBoardEmpty();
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
        updateBoardEmpty();
        sendWs({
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

    function startStroke(x, y) {
        const p = norm(x, y);
        drawing = true;
        lastPoint = p;
        buffer = [p];
        lastSend = performance.now();
        const stroke = createStroke('wb-' + Date.now() + '-' + Math.random().toString(36).slice(2), p);
        strokes.push(stroke);
        window.__wbCurrentStroke = stroke;
        updateBoardEmpty();

        if (tool === 'text') {
            const text = prompt('Matn kiriting:');
            if (text == null || !text.trim()) {
                drawing = false;
                window.__wbCurrentStroke = null;
                strokes.pop();
                updateBoardEmpty();
                return null;
            }
            stroke.text = text;
            stroke.points = [p];
            drawText(stroke);
            addLocalStroke(stroke);
            drawing = false;
            window.__wbCurrentStroke = null;
        } else {
            drawDot(p, stroke);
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

        if (performance.now() - lastSend >= SEND_INTERVAL) {
            const chunk = buffer.splice(0);
            sendWs({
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
        if (cur && buffer.length) {
            sendWs({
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
        updateBoardEmpty();
    }

    function clearBoard() {
        strokes.length = 0;
        pendingRemote.clear();
        window.__wbCurrentStroke = null;
        drawing = false;
        buffer = [];
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        updateBoardEmpty();
        sendWs({ type: 'whiteboard-clear' });
    }

    window.__liveRoomOnWhiteboardDraw = function (msg) {
        if (!msg) return;
        if (msg.type === 'whiteboard-clear') {
            strokes.length = 0;
            pendingRemote.clear();
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            updateBoardEmpty();
            return;
        }
        if (!msg.stroke) return;
        const s = msg.stroke;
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
        for (let i = start; i < pts.length; i++) {
            drawSegment(pts[i - 1], pts[i], existing);
        }
        if (s.text && s.tool === 'text' && pts.length) {
            drawText(existing);
        }
        if (s.end) pendingRemote.delete(id);
        updateBoardEmpty();
    };

    function setBoard(enable) {
        boardOn = enable;
        if (boardLayer) {
            boardLayer.hidden = !enable;
            boardLayer.style.display = enable ? 'flex' : 'none';
        }
        const stageEl = document.querySelector('.stage') || stage;
        if (stageEl) {
            stageEl.classList.toggle('board-mode', enable);
        }
        if (enable) {
            boardBtn.classList.add('board-btn--active');
            boardBtn.classList.add('ctrl-btn--on');
            boardBtn.setAttribute('aria-pressed', 'true');
            resize();
        } else {
            boardBtn.classList.remove('board-btn--active');
            boardBtn.classList.remove('ctrl-btn--on');
            boardBtn.setAttribute('aria-pressed', 'false');
        }
        updateBoardEmpty();
        setTimeout(function () {
            resize();
            window.dispatchEvent(new Event('resize'));
        }, 120);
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
    if (boardClear) {
        boardClear.addEventListener('click', clearBoard);
    }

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
    window.__toggleWhiteboard = setBoard;

    // Initial setup
    updateBoardEmpty();
    resize();
})();
