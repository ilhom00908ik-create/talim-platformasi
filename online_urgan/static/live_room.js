/* ==========================================================================
   Jonli dars xonasi — WebSocket signaling + WebRTC mesh + UI mantiq
   --------------------------------------------------------------------------
   Holat:
     users  — xonadagi qatnashchilar (o'zim + boshqalar)
     peers  — har bir masofaviy qatnashchi uchun RTCPeerConnection
     meters — har bir foydalanuvchi uchun AudioContext analizatori (yashil bar)

   Ko'rinish:
     • Ekran uzatilmasa  -> qora fonda qatnashchilar to'ri (grid)
     • Ekran uzatilsa    -> katta ekran + ustoz PiP + pastda qatnashchilar strip
   ========================================================================== */
(function () {
    'use strict';

    // Diagnostika: skript haqiqatan yuklanib, bajarilyaptini aniqlash uchun.
    // Brauzer konsolida `window.__liveRoomLoaded` ni ko'rish mumkin.
    window.__liveRoomLoaded = true;

    /* -------------------------------------------------- konfiguratsiya */
    const configNode = document.getElementById('liveRoomConfig');
    let CFG = {};
    try {
        CFG = JSON.parse((configNode && configNode.textContent) || '{}');
    } catch (error) {
        console.error('[live-room] config parse failed', error);
    }

    const me = {
        id: Number(CFG.userId || 0),
        name: CFG.userName || 'Foydalanuvchi',
        role: CFG.role === 'teacher' ? 'teacher' : 'student',
    };
    const teacherId = CFG.teacherId ? Math.floor(Number(CFG.teacherId)) : null;
    // MUHIM: haqiqiy rol serverdagi `lesson.teacher_id` bilan aniqlanadi.
    // Ilgari faqat `CFG.role` ga tayanilardi; rol noto'g'ri kelsa ustoz
    // "o'quvchi" bo'lib qolardi (ekran uzatish / mute tugmalari yashirin).
    const isTeacher = (teacherId !== null && me.id === teacherId) || CFG.isTeacher === true;
    me.role = isTeacher ? 'teacher' : 'student';
    const wsPath = CFG.wsPath || ('/ws/live/' + Number(CFG.lessonId || 0) + '/');
    const homeUrl = CFG.homeUrl || '/';
    const dashboardUrl = CFG.dashboardUrl || '/';

    // `max-bundle` Chromium'ning ba'zi qurilmalarida (Chromebook/Android WebView
    // kabi) `setLocalDescription()` da "no BUNDLE group" xatosini beradi, shundan
    // keyin pc `stable` holatida qolib, offer umuman yuborilmaydi (qora oyna).
    // `balanced` ham audio+video uchun bitta BUNDLE guruhini yaratadi va barcha
    // brauzerlarda barqaror ishlaydi.
    const rtcConfig = {
        iceServers: Array.isArray(CFG.iceServers) && CFG.iceServers.length
            ? CFG.iceServers
            : [{ urls: 'stun:stun.l.google.com:19302' }],
        bundlePolicy: 'balanced',
        iceCandidatePoolSize: 0,
    };

    /* ------------------------------------------------- yuklama rejimi (lite) */
    // Telefonlar/tarmoq sekin bo'lganda: past resolution, kam fps, kam bitrate.
    // Maqsad — CPU/RAM/trafikni kamaytirish va qotishlarni oldini olish.
    const IS_MOBILE = (() => {
        const ua = navigator.userAgent || '';
        if (/Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(ua)) return true;
        const cores = navigator.hardwareConcurrency || 8;
        const mem = navigator.deviceMemory || 8;
        return window.matchMedia('(max-width: 768px)').matches && (cores <= 4 || mem <= 4);
    })();
    const QUALITY = Object.assign(
        {
            mobile: { width: 640, height: 360, frameRate: 15, maxBitrate: 250000 },
            default: { width: 854, height: 480, frameRate: 24, maxBitrate: 400000 },
            screenMaxBitrate: 1200000,
            screenFrameRate: 15,
        },
        CFG.mediaQuality || {},
    );
    const videoQuality = IS_MOBILE ? QUALITY.mobile : QUALITY.default;
    // UI yangilanishlari uchun kadr chastotasi (audio meter uchun)
    const METER_INTERVAL_MS = IS_MOBILE ? 200 : 120;
    const LEVEL_STEP = 4; // sezilarli o'zgarish chegarasi (%)

    /* --------------------------------------------------------------- DOM */
    const $ = (id) => document.getElementById(id);
    const ui = {
        app: $('roomApp'),
        stage: $('stageView'),
        boardLayer: $('boardLayer'),
        grid: $('videoGrid'),
        screenLayer: $('screenLayer'),
        screenVideo: $('screenVideo'),
        screenEmpty: $('screenEmpty'),
        screenChip: $('screenChip'),
        screenChipText: $('screenChipText'),
        hint: $('stageHint'),
        hintText: $('stageHintText'),
        strip: $('stageStrip'),
        stripList: $('stripList'),
        pip: $('pipWindow'),
        pipVideo: $('pipVideo'),
        pipPlaceholder: $('pipPlaceholder'),
        pipPhoto: $('pipPhoto'),
        pipInitials: $('pipInitials'),
        pipName: $('pipName'),
        pipMic: $('pipMic'),
        pipMeter: $('pipMeter'),
        speakingChip: $('speakingChip'),
        speakingName: $('speakingName'),
        peopleList: $('peopleList'),
        peopleCount: $('peopleCount'),
        countNum: $('participantCountNum'),
        chat: $('chatMessages'),
        chatForm: $('chatForm'),
        chatInput: $('chatInput'),
        toggleBoardBtn: $('toggleBoardBtn'),
        backToPanelBtn: $('backToPanelBtn'),
        panelBtn: $('headerPanelBtn'),
        micBtn: $('toggleMicBtn'),
        micIcon: $('micBtnIcon'),
        micText: $('micBtnText'),
        myLevel: $('myLevel'),
        camBtn: $('toggleCamBtn'),
        camText: $('camBtnText'),
        shareBtn: $('shareScreenBtn'),
        shareText: $('shareScreenText'),
        raiseHandBtn: $('raiseHandBtn'),
        muteAllBtn: $('muteAllBtn'),
        muteAllText: $('muteAllText'),
        fullscreenBtn: $('toggleFullscreenBtn'),
        leaveBtn: $('leaveRoomBtn'),
        networkPingEl: $('networkPing'),
        peopleToggle: $('togglePeopleBtn'),
        side: $('roomSide'),
        badge: $('liveBadge'),
        badgeText: $('liveBadgeText'),
        timerValue: $('timerValue'),
        copyBtn: $('copyRoomLink'),
        stageShareBtn: $('stageShareBtn'),
        toasts: $('toastStack'),
        mediaBanner: $('mediaBanner'),
        mediaBannerText: $('mediaBannerText'),
        mediaRetryBtn: $('mediaRetryBtn'),
        audioHint: $('audioHint'),
        audioHintBtn: $('audioHintBtn'),
        audioLayer: $('remoteAudioLayer'),
    };

    const remoteAudioEls = new Map(); // userId -> HTMLAudioElement
    let audioUnlocked = false;

    const ICON = {
        micOn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/></svg>',
        micOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="3" y1="3" x2="21" y2="21"/></svg>',
        max: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>',
        min: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14h6v6"/><path d="M20 10h-6V4"/><path d="M14 10l7-7"/><path d="M3 21l7-7"/></svg>',
        kick: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>',
        screenStop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/><line x1="3" y1="3" x2="21" y2="21"/></svg>',
    };

    /* ------------------------------------------------------------- holat */
    const users = new Map();
    const peers = new Map();
    const meters = new Map();
    const pendingCandidates = new Map();
    const negotiateBusy = new Set();
    const speakingTimers = new Map();

    let socket = null;
    let joined = false;
    let leaving = false;
    let reconnectAttempts = 0;
    let reconnectTimer = 0;

    // WebSocket heartbeat (ping/pong) — ulanishni yashirin tekshiradi
    let lastPong = Date.now();
    let pingTimer = 0;
    const PING_INTERVAL = 5000;   // 5 s har bir 5 soniyada ping yuboriladi
    const PONG_TIMEOUT = 15000;   // 15 s pong yo'q bo'lsa — ulanish qotgan deb hisobladi

    // Chat "yozilmoqda" indikatori
    let typingTimer = 0;
    const TYPING_TIMEOUT = 3000;  // 3 s so'ng "yozilmoqda" o'chiradi

    // Tarmoq sifati (ping ms)
    let lastPingTime = 0;
    let networkPingMs = null;

    let localStream = null;
    let localAudio = null;
    let localVideo = null;
    let micOn = true;
    let camOn = true;
    let mutedByHost = false;

    let screenStream = null;
    let screenOwnerId = null;
    let maximizedId = null;
    let reportedSpeaking = false;
    let lastSentMicState = null;   // takroriy `mic-state` yubormaslik uchun
    let lastSentCamState = null;   // takroriy `cam-state` yubormaslik uchun

    // Masofaviy ovoz: har bir peer uchun alohida <audio> element. `video`
    // elementlar (grid/PiP) `muted` bo'lgani uchun ovozni ULAB berolmaydi,
    // shu sababli audio alohida yuritiladi. Brauzer `play()` va'dasini
    // rad etsa (autoplay siyosati), `audioUnlocked` false bo'lib qoladi va
    // ekranda "Ovozni yoqish" tugmasi chiqadi — foydalanuvchi bosganda
    // barcha elementlar qayta `play()` qilinadi.
    let mediaRequest = null;      // getUM'ni ikki marta chaqirmaslik uchun
    let mediaBlocked = false;     // ruxsat berilmagan / kamera-mikrofon yo'q

    const audioCtxRef = { ctx: null };

    // Diagnostika oynasi (brauzer konsoli / e2e testlar uchun).
    // Diqqat: diagnostika sabab xona mantiqi ishlamay qolmasligi uchun u
    // alohida `try/catch` ichida; ilova kodi undan qat'i nazar davom etadi.
    // Diqqat: `Object.assign` getterlarni EMAS, chaqirilgan QIYMATINI ko'chiradi —
    // natijada `__liveRoom.socket` har doim `null` bo'lib qolardi. Shuning uchun
    // `defineProperties` ishlatamiz (getter/setter saqlanadi).
    const diagWindow = (window.__liveRoom = window.__liveRoom || {});
    try {
        Object.defineProperties(diagWindow, {
            config: { get: () => CFG, enumerable: true },
            socket: { get: () => socket, enumerable: true },
            peers: { get: () => peers, enumerable: true },
            users: { get: () => users, enumerable: true },
            localStream: { get: () => localStream, enumerable: true },
            screenOwnerId: { get: () => screenOwnerId, enumerable: true },
            remoteAudioEls: { get: () => remoteAudioEls, enumerable: true },
            audioUnlocked: { get: () => audioUnlocked, enumerable: true },
        });
        // Diagnostika: masofaviy ovoz holatini konsoldan ko'rish
        diagWindow.audioDiagnostics = () => [...remoteAudioEls.entries()].map(([id, el]) => ({
            userId: id,
            paused: el.paused,
            muted: el.muted,
            readyState: el.readyState,
            currentTime: Number(el.currentTime.toFixed(2)),
            tracks: el.srcObject ? el.srcObject.getAudioTracks().map((t) => t.readyState) : [],
        }));
    } catch (error) { /* diagnostika xonani to'xtatmasin */ }

    // Brauzer konsolidan protokol tekshirish: __liveRoom.diag().sdp
    diagWindow.diag = () => {
        const peer = peers.values().next().value;
        let lines = [];
        try {
            lines = (peer.pc.localDescription ? peer.pc.localDescription.sdp : '').split('\n')
                .filter((line) => /^m=|^a=sendrecv|^a=recvonly|^a=sendonly|^a=inactive|^a=mid/.test(line));
        } catch (error) { lines = ['sdp error: ' + error.message]; }
        return {
            role: me.role,
            socket: socket ? socket.readyState : null,
            users: [...users.values()].map((u) => u.id + ':' + u.role + ':' + u.name),
            peer: peer ? {
                id: peer.id,
                state: peer.pc.connectionState,
                signaling: peer.pc.signalingState,
                senders: peer.pc.getTransceivers().map((t) => (t.sender.track ? t.sender.track.kind : '-') + '/' + t.direction),
                receivers: peer.pc.getTransceivers().map((t) => (t.receiver.track ? t.receiver.track.kind : '-')),
                remoteStream: peer.remoteStream.getTracks().map((t) => t.kind + ':' + t.readyState),
                remoteScreen: peer.remoteScreenTrack ? peer.remoteScreenTrack.readyState : null,
                sdp: lines,
            } : null,
            screenOwnerId: screenOwnerId,
            me: me.id,
        };
    };

    /* ------------------------------------------------------ yordamchilar */
    const esc = (value) => String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    function initials(name) {
        return String(name || '?').trim().split(/\s+/).slice(0, 2)
            .map((part) => part.charAt(0).toUpperCase()).join('') || '?';
    }

    function shortName(name) {
        const parts = String(name || '').trim().split(/\s+/);
        if (parts.length < 2) return parts[0] || '?';
        return parts[0] + ' ' + (parts[1].charAt(0) || '').toUpperCase() + '.';
    }

    const isHostUser = (id) =>
        (teacherId != null && Math.floor(Number(id)) === teacherId) || (me.id && Math.floor(Number(id)) === me.id && isTeacher);
    const isSelf = (id) => Number(id) === me.id;

    function toast(message, kind) {
        if (!ui.toasts) return;
        const last = ui.toasts.lastElementChild;
        if (last && last.textContent === message) return;
        const node = document.createElement('div');
        node.className = 'toast' + (kind ? ' toast--' + kind : '');
        node.textContent = message;
        ui.toasts.appendChild(node);
        while (ui.toasts.children.length > 3) ui.toasts.firstElementChild.remove();
        setTimeout(() => node.remove(), 4200);
    }

    function wsSend(payload) {
        try {
            if (!socket || typeof socket.readyState !== 'number') return false;
            if (socket.readyState !== WebSocket.OPEN) return false;
            if (!payload || typeof payload !== 'object') return false;
            socket.send(JSON.stringify(payload));
            return true;
        } catch (error) {
            console.warn('[live-room] ws send failed', error);
            return false;
        }
    }
    // Interaktiv doska va boshqa modullarga WS yuboruvchi funksiya ochiq versiyasi.
    window.__liveRoomWsSend = wsSend;

    const sendSignal = (type, extra) => wsSend(Object.assign({ type: type }, extra || {}));

    function upsertUser(id, data) {
        id = Number(id);
        if (!id) return null;
        let user = users.get(id);
        if (!user) {
            user = {
                id: id,
                name: (data && data.name) || ('Qatnashchi ' + id),
                role: isHostUser(id) ? 'teacher' : ((data && data.role) || 'student'),
                micMuted: false,
                speaking: false,
                noCam: false,
                level: 0,
                hasVideo: false,
            };
            users.set(id, user);
        }
        if (data) {
            if (data.name) user.name = data.name;
            if (data.role) user.role = data.role;
            if (isHostUser(id)) user.role = 'teacher';
            if (typeof data.mic_muted === 'boolean') user.micMuted = data.mic_muted;
            if (typeof data.no_cam === 'boolean') user.noCam = data.no_cam;
            if (typeof data.speaking === 'boolean') user.speaking = data.speaking;
        }
        return user;
    }

    function sortedUsers() {
        return [...users.values()].sort((a, b) => {
            const ah = isHostUser(a.id) ? 0 : 1;
            const bh = isHostUser(b.id) ? 0 : 1;
            if (ah !== bh) return ah - bh;
            if (a.id === me.id) return -1;
            if (b.id === me.id) return 1;
            return a.name.localeCompare(b.name, 'uz');
        });
    }

    function streamFor(id) {
        if (Number(id) === me.id) return localStream;
        const entry = peers.get(Number(id));
        return entry ? entry.remoteStream : null;
    }

    function hasLiveVideo(id) {
        const stream = streamFor(id);
        if (!stream) return false;
        const track = stream.getVideoTracks()[0];
        return Boolean(track && track.readyState === 'live');
    }

    /* ==================================================================
       WEBSOCKET
       ================================================================== */
    // Yopilayotgan ulanishlar: ularning close/message hodisalari yangi ulanish
    // holatini buzmasligi uchun WeakSet'da saqlanadi.
    const retiredSockets = new WeakSet();

    function connect() {
        if (leaving) return;
        const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
        try {
            // `socket` — eski ulanishni yopib, yangisini ochish (qayta ulanishda
            // eski handler'lar tirik qolib, xabarlar ikki marta ishlanmasin).
            detachSocket();
            socket = new WebSocket(proto + '://' + window.location.host + wsPath);
        } catch (error) {
            console.error('[live-room] socket create failed', error);
            setTimeout(connect, 2500);
            return;
        }

        const ws = socket;

        ws.addEventListener('open', async () => {
            if (isStale(ws)) return;
            reconnectAttempts = 0;
            // Qayta ulanishda eski holat (mic/cam) serverga yangitdan yuborilishi
            // kerak — `lastSent*` keshlarini tozalaymiz.
            lastSentMicState = null;
            lastSentCamState = null;
            reportedSpeaking = false;
            // Lokal mikrofon/kamerani avval ochamiz, shu holda `join` yuborilganda
            // WebRTC peerlar uchun lokal tracklar allaqad tayyor bo'ladi va video
            // sahna bo'sh qolar emas.
            await startLocalMedia();
            wsSend({ type: 'join' });
            // Heartbeat ping — har 5 soniyada
            clearInterval(pingTimer);
            pingTimer = setInterval(() => {
                if (!socket || socket.readyState !== WebSocket.OPEN) return;
                lastPingTime = Date.now();
                socket.send(JSON.stringify({ type: 'ping', ts: lastPingTime }));
                // Pong kutilyapti — agar PONG_TIMEOUT ichida kelmasa, ulanishni yopamiz
                if (Date.now() - lastPong > PONG_TIMEOUT) {
                    toast('Server bilan ulanish yo‘qoladi. Qayta ulanmoqda…', 'warn');
                    connect();
                }
            }, PING_INTERVAL);
        });

        ws.addEventListener('close', (event) => {
            if (isStale(ws)) return;
            joined = false;
            if (leaving) return;
            clearInterval(pingTimer);
            // 1008 = server ruxsat bermadi (login yo'q yoki darsga huquq yo'q).
            if (event && event.code === 1008) {
                toast(CFG.userId ? 'Bu darsga ulanishga ruxsat yo‘q.' : 'Avval tizimga kiring.', 'error');
                showMediaBanner('Jonli darsga ulanish uchun tizimga qayta kiring.', true);
                return;
            }
            reconnectAttempts += 1;
            // Yuklama: uzun muddat (10 urinishdan keyin 30 s) — server va
            // brauzerni behuda reconnect bilan band qilmaymiz.
            if (reconnectAttempts > 10) {
                toast('Ulanish tiklanmadi. Sahifani yangilang.', 'error');
                return;
            }
            const delay = Math.min(30000, 1500 * reconnectAttempts);
            toast('Ulanish uzildi, qayta ulanmoqda…', 'warn');
            clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(connect, delay);
        });

        ws.addEventListener('error', (event) => {
            console.warn('[live-room] WS error', event);
            toast('Ulanishda xato yuz berdi. Qayta urinmoqda…', 'warn');
        });

        ws.addEventListener('message', (event) => {
            if (isStale(ws)) return;
            let data;
            try { data = JSON.parse(event.data); } catch (error) { return; }
            if (data && data.type) {
                // Sinxron ishlash MUHIM: xabarlar tartibi saqlanadi (offer -> answer)
                // va har bir xabar uchun alohida Promise/`then` yaratilmaydi
                // (xotira va GC yuklamasi past). Xato bo'lsa konsolga yoziladi.
                try {
                    onMessage(data);
                } catch (error) {
                    console.error('[live-room]', data.type, error);
                }
            }
        });
    }

    function detachSocket() {
        if (!socket) return;
        const old = socket;
        socket = null;
        try {
            // Handler'lar `addEventListener` bilan qo'shilgan — `onxxx = null`
            // ularni olib tashlamaydi. Shuning uchun yopilayotgan ulanishni
            // "nafaqaga chiqqan" deb belgilaymiz va uning hodisalarini e'tiborsiz qoldiramiz.
            retiredSockets.add(old);
            if (old.readyState === WebSocket.OPEN || old.readyState === WebSocket.CONNECTING) old.close();
        } catch (error) { /* noop */ }
    }

    function isStale(ws) {
        return retiredSockets.has(ws) || ws !== socket;
    }

    function onMessage(msg) {
        switch (msg.type) {
            case 'room-state': return onRoomState(msg);
            case 'presence': return onPresence(msg);
            case 'chat-message': return addChat(msg.sender, msg.message, msg.sender_id === me.id ? 'me' : '', msg.role, msg.time);
            case 'mic-state': return onRemoteMicState(msg.sender_id, !!msg.muted);
            case 'cam-state': return onRemoteCamState(msg.sender_id, !!msg.enabled);
            case 'speaking': return onRemoteSpeaking(msg.sender_id, !!msg.speaking);
            case 'raise_hand': return onRaiseHand(msg);
            case 'typing': return onRemoteTyping(msg);
            case 'mute_user':
            case 'unmute_user':
            case 'mute_all':
            case 'unmute_all': return onMuteCommand(msg);
            case 'kick_user': return onKick(msg);
            case 'screen-share-start': return onScreenStart(msg);
            case 'screen-share-stop': return onScreenStop(msg);
            case 'ping': {
                // Server ping yuborgan — javob sifatida pong qaytaramiz
                if (socket && socket.readyState === WebSocket.OPEN) {
                    socket.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
                }
                return;
            }
            case 'pong': {
                // Serverdan pong keldi — ulanish faolladi, ping hisoblaymiz
                lastPong = Date.now();
                if (msg.ts) networkPingMs = Date.now() - msg.ts;
                updateNetworkIndicator();
                return;
            }
            case 'whiteboard-draw':
            case 'whiteboard-clear': return window.__liveRoomOnWhiteboardDraw?.(msg);
            case 'lesson-ended':
                if (ui.badgeText) ui.badgeText.textContent = 'Yakunlandi';
                if (ui.badge) ui.badge.classList.remove('pill--live');
                return addChat('Tizim', msg.message || 'Dars yakunlandi.', 'system');
            case 'webrtc-offer':
            case 'webrtc-answer':
            case 'webrtc-candidate': return onSignal(msg);
            default: return undefined;
        }
    }

    function mergeParticipant(p) {
        if (!p) return;
        const id = Number(p.id);
        if (!id) return;
        upsertUser(id, {
            name: p.name,
            role: p.role,
            mic_muted: typeof p.mic_muted === 'boolean' ? p.mic_muted : false,
            no_cam: typeof p.no_cam === 'boolean' ? p.no_cam : false,
            speaking: typeof p.speaking === 'boolean' ? p.speaking : false,
        });
    }

    function onRoomState(msg) {
        const first = !joined;
        joined = true;

        if (msg.mic_muted_by_host) {
            mutedByHost = true;
            micOn = false;
            applyMicState();
        }

        upsertUser(me.id, { name: msg.user_name || me.name, role: msg.role || me.role });

        // Serverdan kelgan ro'yxat — xonaning yagona haqiqati
        const present = new Set([me.id]);
        (msg.participants || []).forEach((p) => {
            const id = Number(p.id);
            if (!id) return;
            present.add(id);
            mergeParticipant(p);
            if (id !== me.id && p.mic_muted) stopMeter(id);
        });

        // Ro'yxatda yo'q bo'lganlarni olib tashlaymiz (qayta ulanishda eskilar qolmasin)
        [...users.keys()].forEach((id) => {
            if (!present.has(id)) {
                users.delete(id);
                destroyPeer(id);
                if (screenOwnerId === id) screenOwnerId = null;
                if (maximizedId === id) maximizedId = null;
            }
        });

        // Chat tarixi faqat BIR MARTA chiziladi. `first` bayrog'i ishonchsiz
        // (ikki `room-state` ketma-ket kelishi mumkin) — shuning uchun har bir
        // xabarni alohida kalit bilan belgilaymiz.
        if (!window.__chatSeen) window.__chatSeen = new Set();
        (msg.chat_history || []).forEach((item) => {
            const key = [item.sender_id, item.message].join('\u0001');
            if (window.__chatSeen.has(key)) return;
            window.__chatSeen.add(key);
            addChat(item.sender, item.message, item.sender_id === me.id ? 'me' : '');
        });

        // Server `null` qaytarsa ekran uzatish tugagan — aks holda qayta
        // ulanishdan keyin o'quvchi kameralari grid'da hech qachon
        // ko'rinmasdi (`screenOwnerId` eski qiymatda qolib ketardi).
        if (msg.screen_owner_id) {
            screenOwnerId = Number(msg.screen_owner_id);
        } else if (!screenStream) {
            screenOwnerId = null;
        }

        if (msg.started_at) {
            startLessonTimer(msg.started_at);
        }

        refreshAll();

        if (first) {
            present.forEach((id) => {
                if (id !== me.id) connectPeer(id, me.id < id);
            });
        } else {
            // Qayta ulanish: barcha peerlarni tozalab, yangidan quramiz
            [...peers.keys()].forEach(destroyPeer);
            present.forEach((id) => {
                if (id !== me.id) connectPeer(id, me.id < id);
            });
        }

        sendMicState();
        if (localVideo) sendCamState();
    }

    function onPresence(msg) {
        const id = Number(msg.sender_id);
        if (!id || id === me.id) return;

        if (msg.left) {
            users.delete(id);
            destroyPeer(id);
            if (screenOwnerId === id) { screenOwnerId = null; }
            if (maximizedId === id) maximizedId = null;
            refreshAll();
            return;
        }

        upsertUser(id, {
            name: msg.name || msg.sender,
            role: msg.role,
            mic_muted: typeof msg.mic_muted === 'boolean' ? msg.mic_muted : undefined,
            no_cam: typeof msg.no_cam === 'boolean' ? msg.no_cam : undefined,
        });
        refreshAll();

        // Kim kimdan oldin kirganidan qat'i nazar — faqat bitta tomon offer yuboradi
        connectPeer(id, me.id < id);
    }

    function sendMicState() {
        const muted = !micOn || mutedByHost;
        // Takroriy xabar yubormaymiz (server yuklamasini kamaytiradi)
        if (muted === lastSentMicState) return;
        lastSentMicState = muted;
        sendSignal('mic-state', { muted: muted });
    }

    function sendCamState() {
        if (camOn === lastSentCamState) return;
        lastSentCamState = camOn;
        sendSignal('cam-state', { enabled: camOn });
    }

    /* ==================================================================
       WEBRTC
       ================================================================== */
    function isScreenLabel(label) {
        return /(screen|window|display|monitor|tab|screenshare)/i.test(label || '');
    }

    function newPeer(id) {
        if (typeof RTCPeerConnection !== 'function') {
            showMediaBanner('Brauzer WebRTC (jonli video) ni qo‘llab-quvvatlamaydi. Chrome yoki Firefox’dan foydalaning.', true);
            return null;
        }
        const pc = new RTCPeerConnection(rtcConfig);
        const entry = {
            id: id,
            pc: pc,
            polite: me.id > id,
            makingOffer: false,
            ignoreOffer: false,
            pendingNegotiation: false,
            remoteStream: new MediaStream(),
            remoteScreenTrack: null,
            screenStreamId: null,
            screenTrackId: null,
            senders: { audio: null, video: null, screen: null, screenAudio: null },
            reconnectTimer: 0,
            closed: false,
        };
        peers.set(id, entry);

        pc.onicecandidate = (event) => {
            if (!event.candidate) return;
            sendSignal('webrtc-candidate', { target_user_id: id, candidate: event.candidate.toJSON() });
        };

        pc.onnegotiationneeded = () => {
            negotiate(entry).catch((error) => console.warn('[live-room] negotiate', error));
        };

        pc.onsignalingstatechange = () => {
            if (pc.signalingState === 'stable' && entry.pendingNegotiation) {
                entry.pendingNegotiation = false;
                negotiate(entry).catch((error) => console.warn('[live-room] negotiate', error));
            }
        };

        pc.ontrack = (event) => {
            const track = event.track;
            const streams = event.streams || [];
            const streamId = streams[0] ? streams[0].id : '';

            // Ekran trekini aniqlash:
            let isScreen = false;
            if (track.kind === 'video') {
                if (isScreenLabel(track.label)) {
                    isScreen = true;
                } else if (screenOwnerId === id) {
                    if (entry.screenStreamId && streamId === entry.screenStreamId) {
                        isScreen = true;
                    } else if (entry.screenTrackId && track.id === entry.screenTrackId) {
                        isScreen = true;
                    } else if (entry.remoteStream.getVideoTracks().length > 0) {
                        isScreen = true;
                    } else {
                        const user = users.get(id);
                        if (user && user.noCam) {
                            isScreen = true;
                        } else if (streams[0] && !streams[0].getAudioTracks().length && entry.remoteStream.getAudioTracks().length > 0) {
                            isScreen = true;
                        }
                    }
                }
            }

            if (isScreen) {
                entry.remoteScreenTrack = track;
                attachRemoteScreen(entry, track);
                refreshAll();
                return;
            }

            if (!entry.remoteStream.getTracks().some((item) => item.id === track.id)) {
                entry.remoteStream.addTrack(track);
            }

            if (track.kind === 'video') {
                track.onunmute = () => { markHasVideo(id); refreshMediaTiles(); };
                track.onended = () => {
                    entry.remoteStream.removeTrack(track);
                    markHasVideo(id);
                    refreshMediaTiles();
                };
                markHasVideo(id);
                refreshMediaTiles();
            }

            if (track.kind === 'audio') {
                attachRemoteAudio(entry, track);
                const user = users.get(id);
                if (!user || !user.micMuted) startRemoteMeter(id, true);
            }

            upsertUser(id, null);
            refreshAll();
        };

        // Ulanish tiklash: `failed`/`disconnected` yoki `connecting` da uzoq
        // qolib ketish (ICE o'zaro almashmagan) — ICE restart va yangi offer.
        const recover = (delay) => {
            clearTimeout(entry.reconnectTimer);
            entry.reconnectTimer = setTimeout(() => {
                if (entry.closed) return;
                if (pc.connectionState === 'connected' || pc.connectionState === 'closed') return;
                try { pc.restartIce(); } catch (error) { /* ignore */ }
                const renew = () => {
                    if (entry.closed) return;
                    if (pc.signalingState === 'stable') negotiate(entry).catch(() => {});
                    else setTimeout(renew, 250);
                };
                renew();
            }, delay);
        };

        pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'connected') {
                clearTimeout(entry.reconnectTimer);
                return;
            }
            if (entry.closed) return;
            if (pc.connectionState === 'failed') recover(300);
            else if (pc.connectionState === 'disconnected') recover(1500);
        };

        entry.reconnectTimer = setTimeout(() => {
            if (entry.closed) return;
            if (pc.connectionState === 'connecting' || pc.connectionState === 'new') recover(0);
        }, 6000);

        if (localStream) addLocalTracks(entry);
        return entry;
    }

    // Ekran egasi ustoz bo'lsa (yoki noma'lum bo'lsa) — ustoz ekranini ko'rsatamiz
    function isTeacherTrackOwner(id) {
        return isHostUser(id);
    }

    function markHasVideo(id) {
        id = Number(id);
        if (isSelf(id)) {
            const own = users.get(id);
            if (own) {
                own.hasVideo = Boolean(localVideo && camOn);
                own.noCam = !camOn;
            }
            return;
        }
        const entry = peers.get(id);
        const user = users.get(id);
        if (!user) return;
        const stream = entry ? entry.remoteStream : null;
        const live = Boolean(stream && stream.getVideoTracks().some((t) => t.readyState === 'live' && !isScreenLabel(t.label)));
        user.hasVideo = live;
        if (!live) user.noCam = true;
    }

    function pcHasTracks(entry) {
        return entry.pc.getSenders().some((sender) => !!sender.track);
    }

    function connectPeer(id, startNegotiation) {
        id = Number(id);
        if (!id || id === me.id) return peers.get(id);
        let entry = peers.get(id);
        if (!entry) entry = newPeer(id);
        if (!entry) return null;
        if (localStream) addLocalTracks(entry);
        if (startNegotiation) {
            negotiate(entry).catch(() => {});
        }
        return entry;
    }

    // `bundlePolicy: 'max-bundle'` bilan `setLocalDescription()` ba'zi Chromium
    // versiyalarida "no BUNDLE group" xatosini beradi (implicit offer yaratilganda).
    // Sabab: transceiver'larga `mid` berilmagan. Biz transceiver'larni O'ZIMIZ
    // yaratamiz va `mid` shu yerda belgilanadi — shunda BUNDLE guruhi kafolatlangan.
    function ensureTransceiver(entry, kind) {
        const pc = entry.pc;
        const existing = pc.getTransceivers().find((t) => (t.receiver.track || {}).kind === kind
            || (t.sender.track || {}).kind === kind || t.mid === kind);
        if (existing) return existing;
        const transceiver = pc.addTransceiver(kind, { direction: 'sendrecv' });
        try { transceiver.mid = kind; } catch (error) { /* mid read-only bo'lsa e'tiborsiz */ }
        return transceiver;
    }

    function addLocalTracks(entry) {
        if (!entry || !entry.pc || entry.closed) return;
        const pc = entry.pc;

        if (localAudio && localAudio.readyState === 'live') {
            const current = entry.senders.audio;
            if (current && current.track && current.track !== localAudio) {
                try {
                    current.replaceTrack(localAudio);
                } catch (e) {
                    try { pc.removeTrack(current); } catch (err) {}
                    entry.senders.audio = pc.addTrack(localAudio, localStream);
                }
            } else if (!current || !pc.getSenders().includes(current)) {
                try {
                    const transceiver = ensureTransceiver(entry, 'audio');
                    if (transceiver.sender && typeof transceiver.sender.replaceTrack === 'function') {
                        transceiver.sender.replaceTrack(localAudio);
                        entry.senders.audio = transceiver.sender;
                    } else {
                        entry.senders.audio = pc.addTrack(localAudio, localStream);
                    }
                } catch (e) {
                    try { entry.senders.audio = pc.addTrack(localAudio, localStream); } catch (err) {}
                }
            }
            if (entry.senders.audio) tuneAudioSender(entry.senders.audio);
        }

        if (localVideo && localVideo.readyState === 'live') {
            const current = entry.senders.video;
            if (current && current.track && current.track !== localVideo) {
                try {
                    current.replaceTrack(localVideo);
                } catch (e) {
                    try { pc.removeTrack(current); } catch (err) {}
                    entry.senders.video = pc.addTrack(localVideo, localStream);
                }
            } else if (!current || !pc.getSenders().includes(current)) {
                try {
                    const transceiver = ensureTransceiver(entry, 'video');
                    if (transceiver.sender && typeof transceiver.sender.replaceTrack === 'function') {
                        transceiver.sender.replaceTrack(localVideo);
                        entry.senders.video = transceiver.sender;
                    } else {
                        entry.senders.video = pc.addTrack(localVideo, localStream);
                    }
                } catch (e) {
                    try { entry.senders.video = pc.addTrack(localVideo, localStream); } catch (err) {}
                }
            }
            if (entry.senders.video) tuneVideoSender(entry.senders.video, videoQuality);
        }

        if (screenStream && screenOwnerId === me.id) {
            const screenTrack = screenStream.getVideoTracks()[0];
            const screenAudio = screenStream.getAudioTracks()[0] || null;
            if (screenTrack && screenTrack.readyState === 'live') {
                const current = entry.senders.screen;
                if (current && current.track && current.track !== screenTrack) {
                    try { current.replaceTrack(screenTrack); } catch (e) {}
                } else if (!current || !pc.getSenders().includes(current)) {
                    try {
                        const transceiver = pc.addTransceiver(screenTrack, {
                            direction: 'sendonly',
                            streams: [screenStream],
                        });
                        entry.senders.screen = transceiver.sender;
                    } catch (e) {
                        try { entry.senders.screen = pc.addTrack(screenTrack, screenStream); } catch (err) {}
                    }
                }
                if (entry.senders.screen) tuneSender(entry.senders.screen, QUALITY.screenMaxBitrate, 'maintain-resolution');
            }
            if (screenAudio && screenAudio.readyState === 'live') {
                const currentAudio = entry.senders.screenAudio;
                if (currentAudio && currentAudio.track && currentAudio.track !== screenAudio) {
                    try { currentAudio.replaceTrack(screenAudio); } catch (e) {}
                } else if (!currentAudio || !pc.getSenders().includes(currentAudio)) {
                    try {
                        const transceiver = pc.addTransceiver(screenAudio, {
                            direction: 'sendonly',
                            streams: [screenStream],
                        });
                        entry.senders.screenAudio = transceiver.sender;
                    } catch (e) {
                        try { entry.senders.screenAudio = pc.addTrack(screenAudio, screenStream); } catch (err) {}
                    }
                }
                if (entry.senders.screenAudio) tuneAudioSender(entry.senders.screenAudio);
            }
        }
    }

    /* --------------------------------------------------- bitrate cheklovlari */
    // WebRTC'ning standart holatida video bitrate ochiq qoldiriladi va sekin
    // tarmoqda buferlash/qotishga sabab bo'ladi. `sender.setParameters()` bilan
    // pastki chegara qo'yamiz — trafik ham, kodlash yuklamasi ham kamayadi.
    function tuneSender(sender, maxBitrate, degradation) {
        if (!sender || typeof sender.getParameters !== 'function') return;
        let params;
        try {
            params = sender.getParameters();
        } catch (error) {
            return;
        }
        if (!params) return;
        if (!params.encodings || !params.encodings.length) {
            // `replaceTrack` dan keyin encodings bo'sh bo'ladi — qo'lda yaratamiz.
            params.encodings = [{}];
        }
        params.encodings.forEach((encoding) => {
            encoding.maxBitrate = maxBitrate;
        });
        if (degradation) params.degradationPreference = degradation;
        try {
            const result = sender.setParameters(params);
            if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch (error) { /* eski brauzerlar */ }
    }

    function tuneAudioSender(sender) {
        // Ovoz: ~24-32 kbps yetarli (Opus + DTX kanal jimligini siqadi)
        tuneSender(sender, 32000);
    }

    function tuneVideoSender(sender, quality) {
        // `maintain-resolution` — kadr tashlab yubormaydi, sifatni pasaytiradi
        // (qotish o'rniga yumshoqroq rasm — telefonda qulay).
        tuneSender(sender, quality.maxBitrate, 'maintain-resolution');
    }

    async function negotiate(entry) {
        if (!entry || entry.closed) return;
        const pc = entry.pc;
        if (pc.signalingState !== 'stable' || entry.makingOffer || negotiateBusy.has(entry.id)) {
            entry.pendingNegotiation = true;
            return;
        }
        negotiateBusy.add(entry.id);
        entry.makingOffer = true;
        try {
            const offer = await pc.createOffer();
            if (pc.signalingState !== 'stable') return;
            await pc.setLocalDescription(offer);
            if (entry.senders.video) tuneVideoSender(entry.senders.video, videoQuality);
            if (entry.senders.audio) tuneAudioSender(entry.senders.audio);
            if (entry.senders.screen) tuneSender(entry.senders.screen, QUALITY.screenMaxBitrate, 'maintain-resolution');
            sendSignal('webrtc-offer', { target_user_id: entry.id, offer: pc.localDescription });
        } catch (error) {
            console.warn('[live-room] negotiate offer error', error);
        } finally {
            entry.makingOffer = false;
            negotiateBusy.delete(entry.id);
        }
    }

    async function onSignal(msg) {
        const id = Number(msg.sender_id);
        if (!id || id === me.id) return;
        let entry = peers.get(id);
        if (!entry) entry = newPeer(id);
        if (!entry) return;
        const pc = entry.pc;

        if (msg.type === 'webrtc-offer' && msg.offer) {
            const offerCollision = entry.makingOffer || pc.signalingState !== 'stable';
            entry.ignoreOffer = !entry.polite && offerCollision;
            if (entry.ignoreOffer) {
                console.warn('[live-room] offer collision ignored for impolite peer', id);
                return;
            }
            try {
                if (offerCollision) {
                    await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
                }
                await pc.setRemoteDescription(new RTCSessionDescription(msg.offer));
                await flushCandidates(id);
                if (!localStream) await startLocalMedia();
                if (localStream) addLocalTracks(entry);
                const answer = await pc.createAnswer();
                await pc.setLocalDescription(answer);
                if (entry.senders.video) tuneVideoSender(entry.senders.video, videoQuality);
                if (entry.senders.audio) tuneAudioSender(entry.senders.audio);
                sendSignal('webrtc-answer', { target_user_id: id, answer: pc.localDescription });
            } catch (error) {
                console.error('[live-room] onOffer error', error);
            }
            return;
        }

        if (msg.type === 'webrtc-answer' && msg.answer) {
            try {
                if (pc.signalingState === 'have-local-offer') {
                    await pc.setRemoteDescription(new RTCSessionDescription(msg.answer));
                    await flushCandidates(id);
                }
            } catch (error) {
                console.error('[live-room] onAnswer error', error);
            }
            return;
        }

        if (msg.type === 'webrtc-candidate' && msg.candidate) {
            const candidate = new RTCIceCandidate(msg.candidate);
            if (!pc.remoteDescription || !pc.remoteDescription.type) {
                const list = pendingCandidates.get(id) || [];
                list.push(candidate);
                pendingCandidates.set(id, list);
                return;
            }
            try {
                await pc.addIceCandidate(candidate);
            } catch (error) {
                if (!entry.ignoreOffer) console.warn('[live-room] ICE candidate error', error);
            }
        }
    }

    async function flushCandidates(id) {
        const list = pendingCandidates.get(id);
        const entry = peers.get(id);
        if (!list || !entry) return;
        pendingCandidates.delete(id);
        for (const candidate of list) {
            try { await entry.pc.addIceCandidate(candidate); } catch (error) { /* ignore */ }
        }
    }

    function destroyPeer(id) {
        id = Number(id);
        const entry = peers.get(id);
        if (!entry) return;
        try {
            entry.pc.onicecandidate = null;
            entry.pc.onnegotiationneeded = null;
            entry.pc.ontrack = null;
            entry.pc.onconnectionstatechange = null;
            // Xotira sizib chiqmasligi uchun: masofaviy track'larni to'xtatamiz
            // (receiver'larni bo'shatamiz) va bitimni yopamiz.
            if (entry.remoteScreenTrack) {
                entry.remoteScreenTrack.onmute = null;
                entry.remoteScreenTrack.onunmute = null;
                entry.remoteScreenTrack.onended = null;
                entry.remoteScreenTrack = null;
            }
            entry.remoteStream.getTracks().forEach((track) => {
                track.onmute = null;
                track.onunmute = null;
                track.onended = null;
                try { track.stop(); } catch (error) { /* noop */ }
            });
            entry.remoteStream.getTracks().forEach((track) => {
                try { entry.remoteStream.removeTrack(track); } catch (error) { /* noop */ }
            });
            entry.pc.getSenders().forEach((sender) => {
                if (sender.track) {
                    try { sender.replaceTrack(null); } catch (error) { /* noop */ }
                }
            });
            entry.pc.close();
        } catch (error) { /* ignore */ }
        entry.closed = true;
        if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
        peers.delete(id);
        removeRemoteAudio(id);
        stopMeter(id);
        pendingCandidates.delete(id);
        negotiateBusy.delete(id);
        clearSpeakingTimer(id);
    }

    /* ------------------------------------------------------------------
       MASOFAVIY OVOZ (remoteStream -> <audio>)
       ------------------------------------------------------------------ */
    function ensureAudioLayer() {
        if (ui.audioLayer) return ui.audioLayer;
        const layer = document.createElement('div');
        layer.id = 'remoteAudioLayer';
        layer.className = 'remote-audio-layer';
        layer.setAttribute('aria-hidden', 'true');
        document.body.appendChild(layer);
        ui.audioLayer = layer;
        return layer;
    }

    function remoteAudioEl(id) {
        id = Number(id);
        let el = remoteAudioEls.get(id);
        if (el) return el;
        el = document.createElement('audio');
        el.autoplay = true;                 // atribut sifatida ham yozamiz
        el.setAttribute('autoplay', '');
        el.setAttribute('playsinline', '');
        el.playsInline = true;
        el.preload = 'auto';
        el.dataset.userId = String(id);
        el.muted = false;
        el.volume = 1;
        // Element DOM'da bo'lishi kerak: ba'zi brauzerlar (Safari/iOS)
        // ajratilgan elementdagi oqimni ijro etmaydi.
        ensureAudioLayer().appendChild(el);
        remoteAudioEls.set(id, el);
        return el;
    }

    function playAudioEl(el) {
        if (!el) return Promise.resolve(false);
        el.muted = false;
        try {
            const result = el.play();
            if (result && typeof result.then === 'function') {
                return result.then(() => {
                    markAudioUnlocked();
                    return true;
                }).catch((error) => {
                    console.warn('[live-room] audio autoplay blocked', error && error.message);
                    showAudioHint();
                    return false;
                });
            }
            markAudioUnlocked();
            return Promise.resolve(true);
        } catch (error) {
            showAudioHint();
            return Promise.resolve(false);
        }
    }

    function attachRemoteAudio(entry, track) {
        const el = remoteAudioEl(entry.id);

        // Element allaqachon peer'ning to'liq stream'i bilan bog'langan bo'lsa
        // uni almashtirmaymiz: yangi audio track o'sha stream ICHIDA paydo
        // bo'ladi va brauzer uni o'zi ijro etadi. Aks holda (birinchi audio
        // track, yoki srcObject bo'sh) — bog'laymiz. `attachRemoteAudio`
        // faqat audio track kelganda chaqiriladi, shuning uchun bu yerda
        // `remoteStream` doim kamida shu track'ni o'z ichiga oladi.
        if (el.srcObject !== entry.remoteStream) {
            el.srcObject = entry.remoteStream;
        }

        track.onunmute = () => { playAudioEl(el); };
        track.onended = () => {
            // Track tugasa element bo'shatiladi — keyingi ulanishda yangi
            // track kelganda yana bog'lanadi.
            if (el.srcObject && el.srcObject.getTracks().indexOf(track) !== -1
                && track.readyState === 'ended') {
                try { el.srcObject.removeTrack(track); } catch (error) { /* noop */ }
                if (!el.srcObject.getTracks().length) el.srcObject = null;
            }
        };

        playAudioEl(el);
    }

    function removeRemoteAudio(id) {
        id = Number(id);
        const el = remoteAudioEls.get(id);
        if (!el) return;
        try { el.pause(); } catch (error) { /* noop */ }
        el.srcObject = null;
        if (el.parentNode) el.parentNode.removeChild(el);
        remoteAudioEls.delete(id);
        updateAudioHint();
    }

    function markAudioUnlocked() {
        if (audioUnlocked) return;
        audioUnlocked = true;
        updateAudioHint();
    }

    function showAudioHint() {
        audioUnlocked = false;
        updateAudioHint();
    }

    // Ovozni yoqish tugmasi faqat HAQIQATAN masofaviy ovoz kutilyotgan
    // bo'lsa ko'rinadi (aks holda tugma tengi keraksiz bezovta qiladi).
    function updateAudioHint() {
        if (!ui.audioHint) return;
        let waiting = false;
        remoteAudioEls.forEach((el) => {
            const stream = el.srcObject;
            const hasAudio = Boolean(stream && stream.getAudioTracks().some((t) => t.readyState === 'live'));
            if (hasAudio && (el.paused || audioUnlocked === false)) waiting = true;
        });
        ui.audioHint.hidden = !waiting;
    }

    // Brauzer autoplay siyosatini chetlab o'tish: foydalanuvchining birinchi
    // bosishi/tugmasi bilan barcha audio elementlarni ishga tushiramiz.
    function unlockAudio() {
        let pending = 0;
        remoteAudioEls.forEach((el) => {
            if (!el.srcObject) return;
            const stream = el.srcObject;
            if (!stream.getAudioTracks().some((t) => t.readyState === 'live')) return;
            pending += 1;
            playAudioEl(el);
        });
        updateAudioHint();
        if (!pending) {
            audioUnlocked = true;
            updateAudioHint();
        }
        return pending;
    }

    /* ------------------------------------------------------------------
       LOKAL MEDIA
       ------------------------------------------------------------------ */
    /* Ruxsat/uskuna muammosi banneri. `sticky` — qayta urinish tugmasi doim
       ko'rinib turadi; xato sababi matnda yoziladi. */
    /* Ruxsat/uskuna muammosi banneri. `sticky` — qayta urinish tugmasi doim
       ko'rinib turadi; xato sababi matnda yoziladi. */
    function applyTrackConstraints(stream) {
        stream.getVideoTracks().forEach((track) => {
            if (typeof track.applyConstraints !== 'function') return;
            const constraints = {
                width: { ideal: videoQuality.width },
                height: { ideal: videoQuality.height },
                frameRate: { ideal: videoQuality.frameRate, max: videoQuality.frameRate + 6 },
            };
            try {
                const result = track.applyConstraints(constraints);
                if (result && typeof result.catch === 'function') result.catch(() => {});
            } catch (error) { /* eski brauzerlar */ }
        });
    }

    function showMediaBanner(text, sticky) {
        if (!ui.mediaBanner) return;
        if (ui.mediaBannerText && text) ui.mediaBannerText.textContent = text;
        ui.mediaBanner.hidden = false;
        if (!sticky) mediaBlocked = false;
    }

    function hideMediaBanner() {
        if (!ui.mediaBanner) return;
        ui.mediaBanner.hidden = true;
        mediaBlocked = false;
    }

    // getUserMedia xatolarini o'zbekcha, aniq tushuntirish bilan qaytaradi
    function mediaErrorText(error) {
        const name = (error && error.name) || '';
        if (name === 'NotAllowedError' || name === 'SecurityError') {
            return 'Kamera va mikrofon ruxsati berilmadi. Manzil satridagi qulf belgisini bosib, ruxsat bering va qayta urinib ko‘ring.';
        }
        if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
            return 'Kamera yoki mikrofon topilmadi. Qurilmani ulab, qayta urinib ko‘ring.';
        }
        if (name === 'NotReadableError' || name === 'TrackStartError') {
            return 'Kamera boshqa dasturda band. Uni yopib, qayta urinib ko‘ring.';
        }
        return 'Kamera/mikrofonni ochib bo‘lmadi: ' + (error && error.message ? error.message : 'noma’lum xato');
    }



    async function startLocalMedia() {
        if (localStream) return localStream;
        // Bir vaqtda bir necha marta chaqirilsa (init + webrtc-offer + tugma)
        // brauzer bir xil so'rovni takroran ko'rsatmaydi: bitta va'da ulashamiz.
        if (mediaRequest) return mediaRequest;

        mediaRequest = (async () => {
            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
                showMediaBanner('Brauzer kamera/mikrofonni qo‘llab-quvvatlamaydi yoki sahifa HTTPS orqali ochilmagan (localhost bundan mustasno).', true);
                toast('Brauzer kamera/mikrofonni qo‘llab-quvvatlamaydi.', 'error');
                return null;
            }

            const audioConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
            // Yuklama rejimi: 1280x720 (720p) o'rniga 360p/480p + 15/24 fps.
            // Telefonlarda bu CPU'ni ~70%, trafikni ~4x kamaytiradi.
            const videoConstraints = {
                facingMode: 'user',
                width: { ideal: videoQuality.width },
                height: { ideal: videoQuality.height },
                frameRate: { ideal: videoQuality.frameRate, max: videoQuality.frameRate + 6 },
            };
            let stream = null;

            try {
                stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: audioConstraints });
            } catch (videoError) {
                if (!stream && videoError && videoError.name === 'TypeError') {
                    // Ba'zi eski brauzerlar cheklovlar obyektini tushunmaydi.
                    try {
                        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: audioConstraints });
                    } catch (error) { stream = null; }
                }
                if (!stream && videoError && videoError.name === 'OverconstrainedError') {
                    // Kamera so'ralgan o'lchamni qo'llamasin — standart o'lcham bilan.
                    try {
                        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: audioConstraints });
                    } catch (error) { stream = null; }
                }
                if (!stream) {
                    // Kamerasiz ham darsga kirish muhim: mikrofon bilan davom etamiz
                    try {
                        stream = await navigator.mediaDevices.getUserMedia({ video: false, audio: audioConstraints });
                        camOn = false;
                        toast('Kamera ochilmadi — faqat mikrofon bilan davom etamiz.', 'warn');
                        hideMediaBanner();
                    } catch (audioError) {
                        console.error('[live-room] media denied', audioError);
                        mediaBlocked = true;
                        showMediaBanner(mediaErrorText(audioError), true);
                        toast('Kamera va mikrofon ruxsati berilmadi.', 'error');
                        return null;
                    }
                }
            }

            // Tracklar tayyor: kamera/ovoz yuklamasini sotuvchi tomonda ham
            // cheklaymiz (brauzer real ravishda past FPS/rezolyutsiya yuboradi).
            applyTrackConstraints(stream);

            localStream = stream;
            return stream;
        })();

        try {
            await mediaRequest;
        } finally {
            mediaRequest = null;
        }

        if (!localStream) {
            updateMicButton();
            updateCamButton();
            return null;
        }

        localAudio = localStream.getAudioTracks()[0] || null;
        localVideo = localStream.getVideoTracks()[0] || null;
        if (localAudio) localAudio.enabled = micOn && !mutedByHost;
        if (localVideo) localVideo.enabled = camOn;

        const own = upsertUser(me.id, { name: me.name, role: me.role });
        own.micMuted = !micOn || mutedByHost;
        own.noCam = !camOn;
        own.hasVideo = Boolean(localVideo && camOn);

        updateMicButton();
        updateCamButton();
        refreshAll();
        peers.forEach((entry) => addLocalTracks(entry));
        peers.forEach((entry) => {
            if (pcHasTracks(entry)) {
                negotiate(entry).catch(() => {});
            }
        });

        if (localAudio && !own.micMuted) startMeter(me.id, localStream);
        sendMicState();
        sendCamState();
        return localStream;
    }

    function applyMicState() {
        if (localAudio) localAudio.enabled = micOn && !mutedByHost;
    }

    async function toggleMic() {
        if (mutedByHost) {
            toast('Mikrofon ustoz tomonidan o‘chirilgan.', 'warn');
            return;
        }
        micOn = !micOn;

        if (micOn && !localAudio) {
            try {
                await startLocalMedia();
            } catch (e) { /* ignore */ }
        }

        applyMicState();
        sendMicState();

        const own = upsertUser(me.id, null);
        if (own) own.micMuted = !micOn;

        if (micOn && localStream && localAudio) {
            startMeter(me.id, localStream);
        } else {
            stopMeter(me.id);
        }

        updateMicButton();
        renderPeople();
        refreshMediaTiles();
        toast(micOn ? 'Mikrofon yoqildi.' : 'Mikrofon o‘chirildi.');
    }

    function updateMicButton() {
        if (!ui.micBtn) return;
        const on = micOn && !mutedByHost;
        if (ui.micText) ui.micText.textContent = on ? 'Mikrofon' : 'Mikrofon o‘chiq';
        if (ui.micIcon) ui.micIcon.innerHTML = on ? ICON.micOn : ICON.micOff;
        ui.micBtn.classList.toggle('ctrl-btn--on', on);
        ui.micBtn.classList.toggle('ctrl-btn--muted', !on);
        ui.micBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
        ui.micBtn.title = on ? 'Mikrofonni o‘chirish' : 'Mikrofonni yoqish';
    }

    async function toggleCamera() {
        camOn = !camOn;
        if (camOn) {
            if (!localVideo || localVideo.readyState === 'ended') {
                try {
                    const videoConstraints = {
                        facingMode: 'user',
                        width: { ideal: videoQuality.width },
                        height: { ideal: videoQuality.height },
                        frameRate: { ideal: videoQuality.frameRate, max: videoQuality.frameRate + 6 },
                    };
                    const stream = await navigator.mediaDevices.getUserMedia({
                        video: videoConstraints,
                        audio: false,
                    });
                    const newVideo = stream.getVideoTracks()[0];
                    if (newVideo) {
                        applyTrackConstraints(stream);
                        if (localStream) {
                            localStream.getVideoTracks().forEach((t) => {
                                try { localStream.removeTrack(t); t.stop(); } catch (e) {}
                            });
                            localStream.addTrack(newVideo);
                        } else {
                            localStream = stream;
                        }
                        localVideo = newVideo;
                    }
                } catch (e) {
                    console.warn('[live-room] getUserMedia camera error', e);
                    camOn = false;
                    toast('Kamerani yoqib bo‘lmadi.', 'warn');
                    updateCamButton();
                    return;
                }
            }
            if (localVideo) localVideo.enabled = true;
            peers.forEach((entry) => {
                if (entry.senders.video) {
                    try { entry.senders.video.replaceTrack(localVideo); } catch (e) { addLocalTracks(entry); }
                } else {
                    addLocalTracks(entry);
                }
            });
        } else {
            if (localVideo) localVideo.enabled = false;
            peers.forEach((entry) => {
                if (entry.senders.video) {
                    try { entry.senders.video.replaceTrack(null); } catch (e) {}
                }
            });
        }

        const own = upsertUser(me.id, null);
        if (own) {
            own.noCam = !camOn;
            own.hasVideo = camOn && Boolean(localVideo);
        }
        sendCamState();
        updateCamButton();
        refreshAll();
        toast(camOn ? 'Kamera yoqildi.' : 'Kamera o‘chirildi.');
    }

    function updateCamButton() {
        if (!ui.camBtn) return;
        if (ui.camText) ui.camText.textContent = camOn ? 'Kamera' : 'Kamera o‘chiq';
        ui.camBtn.classList.toggle('ctrl-btn--on', camOn);
        ui.camBtn.classList.toggle('ctrl-btn--muted', !camOn);
        ui.camBtn.setAttribute('aria-pressed', camOn ? 'true' : 'false');
    }

    /* ------------------------------------------------------------------
       MUTE / KAMERA / GAPIRISH — masofaviy holat
       ------------------------------------------------------------------ */
    function onRemoteMicState(senderId, muted) {
        const user = users.get(Number(senderId));
        if (!user) return;
        // Takroriy xabar: holat o'zgarmagan bo'lsa DOM'ni qayta chizmaymiz.
        if (user.micMuted === muted) return;
        user.micMuted = muted;
        if (muted) {
            stopMeter(user.id);
            setSpeaking(user.id, false);
        } else {
            startRemoteMeter(user.id, true);
        }
        renderPeople();
        refreshMediaTiles();
    }

    function onRemoteCamState(senderId, enabled) {
        const user = users.get(Number(senderId));
        if (!user) return;
        if (user.noCam === !enabled) return;
        user.noCam = !enabled;
        renderPeople();
        refreshMediaTiles();
    }

    function onRemoteSpeaking(senderId, speaking) {
        const id = Number(senderId);
        if (!users.has(id)) return;
        setSpeaking(id, speaking);
    }

    function onMuteCommand(msg) {
        const target = msg.target_user_id == null ? null : Number(msg.target_user_id);
        const muted = msg.muted != null ? !!msg.muted
            : (msg.type === 'mute_all' || msg.type === 'mute_user');

        if (msg.type === 'mute_all' || msg.type === 'unmute_all') {
            users.forEach((user) => {
                if (user.id !== me.id && !isHostUser(user.id)) {
                    user.micMuted = muted;
                    if (muted) stopMeter(user.id);
                }
            });
            if (isTeacher && ui.muteAllBtn) {
                ui.muteAllBtn.dataset.muted = muted ? '1' : '0';
                updateMuteAllButton();
            }
            if (!isTeacher) applyHostMute(muted);
        } else if (target != null) {
            const user = users.get(target);
            if (user) {
                user.micMuted = muted;
                if (muted) stopMeter(target);
            }
            if (target === me.id) applyHostMute(muted);
        }

        if (msg.message) addChat(msg.sender || 'Ustoz', msg.message, 'system');
        renderPeople();
        refreshMediaTiles();
    }

    function applyHostMute(muted) {
        mutedByHost = muted;
        // Ustoz "yoqish" buyrug'i bersa, foydalanuvchining o'z tanlovi qayta tiklanadi
        if (!muted) micOn = true;

        applyMicState();
        sendMicState();
        updateMicButton();

        const own = users.get(me.id);
        if (own) own.micMuted = muted || !micOn;

        if (muted) {
            stopMeter(me.id);
        } else if (localAudio) {
            startMeter(me.id, localStream);
        }

        toast(muted ? 'Ustoz mikrofonni o‘chirdi.' : 'Ustoz mikrofonni yoqdi.', muted ? 'warn' : '');
        renderPeople();
        refreshMediaTiles();
    }

    function onKick(msg) {
        if (Number(msg.target_user_id) !== me.id) return;
        leaving = true;
        toast('Ustoz sizni darsdan chiqardi.', 'error');
        teardown();
        setTimeout(() => { window.location.href = homeUrl; }, 1400);
    }

    /* ------------------------------------------------------------------
       AUDIO METER — yashil daraja ko'rsatkichi
       ------------------------------------------------------------------ */
    function audioContext() {
        if (!audioCtxRef.ctx) {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return null;
            audioCtxRef.ctx = new Ctx();
            const resume = () => {
                if (audioCtxRef.ctx && audioCtxRef.ctx.state === 'suspended') {
                    audioCtxRef.ctx.resume().catch(() => {});
                }
            };
            document.addEventListener('click', resume);
            document.addEventListener('touchstart', resume, { passive: true });
        }
        if (audioCtxRef.ctx.state === 'suspended') audioCtxRef.ctx.resume().catch(() => {});
        return audioCtxRef.ctx;
    }

    function startMeter(userId, stream) {
        userId = Number(userId);
        stopMeter(userId);
        if (!stream) return;
        const audioTrack = stream.getAudioTracks()[0];
        if (!audioTrack || audioTrack.readyState === 'ended') return;

        const ctx = audioContext();
        if (!ctx) return;

        try {
            // Yuklama: `fftSize` kichraytirildi (512 -> 256), analiz kamroq
            // namunalar ustida ishlaydi.
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.5;
            const source = ctx.createMediaStreamSource(stream);
            source.connect(analyser);

            const buffer = new Uint8Array(analyser.frequencyBinCount);
            const entry = {
                analyser: analyser,
                buffer: buffer,
                timer: 0,
                level: 0,
                lastLevel: -1,
                source: source,
                userId: userId,
            };
            meters.set(userId, entry);

            let lastSpeaking = false;

            // MUHIM: avval `requestAnimationFrame` bilan har kadrda (~60 fps)
            // o'lchanardi — bu telefonda CPU'ni behuda yoqib, qotishlar keltirib chiqarardi. Endi `setInterval` (mobil: 200 ms, desktop: 120 ms) va
            // UI faqat qiymat sezilarli o'zgarganda (>= LEVEL_STEP) yangilanadi.
            const tick = () => {
                if (meters.get(userId) !== entry) return;
                if (document.hidden) return; // fon tabda hisoblash yo'q

                analyser.getByteFrequencyData(buffer);
                let sum = 0;
                for (let i = 0; i < buffer.length; i += 1) sum += buffer[i] * buffer[i];
                const rms = Math.sqrt(sum / buffer.length) / 255;
                const level = Math.max(0, Math.min(100, Math.round(Math.pow(rms, 0.55) * 200)));
                entry.level = level;

                const user = users.get(userId);
                const muted = user ? user.micMuted : false;
                // Sust shovqin ham "gapiradi" deb ko'rinmasligi uchun chegara
                const speaking = !muted && level > 18;
                if (user) user.level = level;

                // Faqat sezilarli farq bo'lsa DOM'ga yozamiz (layout thrash yo'q)
                if (Math.abs(level - entry.lastLevel) >= LEVEL_STEP || (level === 0 && entry.lastLevel !== 0)) {
                    entry.lastLevel = level;
                    paintMeter(userId, muted ? 0 : level);
                }

                if (speaking !== lastSpeaking) {
                    lastSpeaking = speaking;
                    setSpeaking(userId, speaking);
                    // O'z holatimiz o'zgarganda serverga darhol xabar beramiz
                    // (faqat o'zgarish bo'lganda — takroriy trafik yo'q).
                    if (isSelf(userId) && speaking !== reportedSpeaking) {
                        reportedSpeaking = speaking;
                        sendSignal('speaking', { speaking: speaking });
                    }
                }
            };

            entry.timer = setInterval(tick, METER_INTERVAL_MS);
        } catch (error) {
            console.warn('[live-room] meter error', error);
        }
    }

    function startRemoteMeter(userId, retry) {
        const id = Number(userId);
        const entry = peers.get(id);
        if (!entry) return;
        const user = users.get(id);
        if (user && user.micMuted) return;
        if (meters.has(id)) return;
        const audioTrack = entry.remoteStream.getAudioTracks()[0];
        if (!audioTrack || audioTrack.readyState === 'ended') {
            if (retry) setTimeout(() => { if (peers.has(id)) startRemoteMeter(id, false); }, 900);
            return;
        }
        startMeter(id, entry.remoteStream);
    }

    function stopMeter(userId) {
        userId = Number(userId);
        const entry = meters.get(userId);
        if (entry) {
            clearInterval(entry.timer);
            try { entry.source.disconnect(); } catch (error) { /* noop */ }
            try { entry.analyser.disconnect(); } catch (error) { /* noop */ }
            meters.delete(userId);
        }
        const user = users.get(userId);
        if (user) user.level = 0;
        paintMeter(userId, 0);
        setSpeaking(userId, false);
    }

    function paintMeter(userId, level) {
        const width = Math.max(0, Math.min(100, level || 0)) + '%';
        const user = users.get(Number(userId));
        if (user && !user.speaking && level) user.level = level;
        document.querySelectorAll('[data-meter-for="' + userId + '"]').forEach((bar) => {
            bar.style.width = width;
        });
        if (isSelf(userId) && ui.myLevel) ui.myLevel.style.width = width;
    }

    function setSpeaking(userId, speaking) {
        userId = Number(userId);
        const user = users.get(userId);
        if (!user) return;
        if (user.micMuted && speaking) speaking = false;
        const changed = user.speaking !== speaking;
        user.speaking = speaking;

        if (isSelf(userId)) {
            reportedSpeaking = speaking;
            if (ui.micBtn) ui.micBtn.classList.toggle('is-speaking', speaking);
        }

        if (!changed) return;
        paintSpeaking(userId, speaking);
        renderSpeakingChip();
        scheduleSpeakingReset(userId, speaking);
        refreshLiveIndicators();
    }

    function scheduleSpeakingReset(userId, speaking) {
        clearSpeakingTimer(userId);
        if (!speaking) return;
        // "Gapiradi" signali kelmagani holda ham indikator abadiy yonib qolmasin
        if (meters.has(userId)) return;
        speakingTimers.set(userId, setTimeout(() => {
            const user = users.get(userId);
            if (user && user.speaking) {
                user.speaking = false;
                paintSpeaking(userId, false);
                renderSpeakingChip();
            }
        }, 4000));
    }

    function clearSpeakingTimer(userId) {
        const timer = speakingTimers.get(Number(userId));
        if (timer) clearTimeout(timer);
        speakingTimers.delete(Number(userId));
    }

    function paintSpeaking(userId, speaking) {
        userId = Number(userId);

        if (ui.peopleList) {
            const row = ui.peopleList.querySelector('.people-row[data-user-id="' + userId + '"]');
            if (row) row.classList.toggle('is-speaking', speaking);
        }

        [ui.grid, ui.stripList].forEach((container) => {
            if (!container) return;
            const tile = container.querySelector('.tile[data-user-id="' + userId + '"]');
            if (tile) tile.classList.toggle('is-speaking', speaking);
        });

        if ((isHostUser(userId) || (isTeacher && isSelf(userId))) && ui.pip) {
            ui.pip.classList.toggle('is-speaking', speaking);
        }
        renderSpeakingChip();
    }

    function renderSpeakingChip() {
        if (!ui.speakingChip) return;
        const speaker = sortedUsers().find((user) => user.speaking);
        if (!speaker) {
            ui.speakingChip.hidden = true;
            return;
        }
        ui.speakingChip.hidden = false;
        if (ui.speakingName) ui.speakingName.textContent = speaker.name;
    }

    /* ------------------------------------------------------------------
       RENDER — qatnashchilar paneli
       ------------------------------------------------------------------ */
    function micBadge(user) {
        if (!user) return '';
        return '<span class="mic-badge' + (user.micMuted ? ' is-muted' : '') + '">'
            + (user.micMuted ? ICON.micOff : ICON.micOn) + '</span>';
    }

    // Yon paneldagi qatorni joyida yangilash (butun ro'yxatni qayta chizmaslik)
    // — ovoz darajasi barining uzluksiz harakati uchun kerak.
    function syncPeopleRows() {
        if (!ui.peopleList) return;
        sortedUsers().forEach((user) => {
            const row = ui.peopleList.querySelector('.people-row[data-user-id="' + user.id + '"]');
            if (!row) return;
            row.classList.toggle('is-speaking', Boolean(user.speaking));
            const micSlot = row.querySelector('[data-user-mic]');
            if (micSlot) micSlot.innerHTML = micBadge(user);
            const bar = row.querySelector('[data-meter-for="' + user.id + '"]');
            if (bar) bar.style.width = (user.micMuted ? 0 : (user.level || 0)) + '%';
        });
    }

    function renderPeople() {
        if (!ui.peopleList) return;
        const list = sortedUsers();
        if (ui.peopleCount) ui.peopleCount.textContent = String(list.length);
        if (ui.countNum) ui.countNum.textContent = String(list.length);
        ui.peopleList.innerHTML = '';

        if (!list.length) {
            ui.peopleList.innerHTML = '<div class="people-empty">Hozircha hech kim yo‘q</div>';
            return;
        }

        list.forEach((user) => {
            const row = document.createElement('div');
            row.className = 'people-row'
                + (isSelf(user.id) ? ' is-me' : '')
                + (user.speaking ? ' is-speaking' : '');
            row.dataset.userId = String(user.id);

            const roleTag = isHostUser(user.id)
                ? '<span class="tag tag--host">Ustoz</span>'
                : (isSelf(user.id) ? '<span class="tag">Siz</span>' : '')
                + (user.raisedHand ? ' <span class="tag tag--hand">✋ Qo‘l</span>' : '');

            const showMicToggle = isTeacher && !isSelf(user.id) && !isHostUser(user.id);
            const showKick = isTeacher && !isSelf(user.id) && !isHostUser(user.id);
            const micBtn = showMicToggle
                ? '<button type="button" class="tile-btn ' + (user.micMuted ? 'is-muted' : 'is-on')
                + '" data-action="mute" data-user="' + user.id + '" title="'
                + (user.micMuted ? 'Mikrofonni yoqish' : 'Mikrofonni o‘chirish') + '">'
                + (user.micMuted ? ICON.micOff : ICON.micOn) + '</button>'
                : '';
            const kickBtn = showKick
                ? '<button type="button" class="tile-btn" data-action="kick" data-user="' + user.id
                + '" title="Darsdan chiqarish">' + ICON.kick + '</button>'
                : '';

            row.innerHTML =
                '<div class="people-avatar">' + esc(initials(user.name)) + '</div>'
                + '<div class="people-info">'
                + '<div class="people-name">'
                + '<span class="people-mic" data-user-mic="' + user.id + '">' + micBadge(user) + '</span>'
                + '<span class="people-name-text" title="' + esc(user.name) + '">' + esc(user.name) + '</span>'
                + roleTag + '</div>'
                + '<div class="people-sub"><div class="meter"><div class="meter__fill" data-meter-for="'
                + user.id + '"></div></div></div>'
                + '</div>'
                + '<div class="people-actions">' + micBtn + kickBtn + '</div>';

            ui.peopleList.appendChild(row);
            paintMeter(user.id, user.micMuted ? 0 : user.level || 0);
        });
    }

    /* ------------------------------------------------------------------
       RENDER — video to'r (grid)
       ------------------------------------------------------------------ */
    function updateTileVideoState(tile, video, placeholder, user, stream) {
        const hasLiveVideoTrack = Boolean(stream) && !user.noCam && stream.getVideoTracks().some((t) => t.readyState === 'live');

        if (hasLiveVideoTrack) {
            if (video.srcObject !== stream) {
                video.srcObject = stream;
            }
            video.classList.remove('is-hidden');
            placeholder.hidden = true;
            placeholder.style.display = 'none';
            tile.classList.add('has-video');
            if (video.paused) {
                video.play().catch(() => {});
            }
        } else {
            video.classList.add('is-hidden');
            placeholder.hidden = false;
            placeholder.style.removeProperty('display');
            tile.classList.remove('has-video');
        }
    }

    function updateTile(tile, user, options) {
        options = options || {};
        tile.className = 'tile'
            + (isSelf(user.id) ? ' is-me' : '')
            + (user.speaking ? ' is-speaking' : '')
            + (user.micMuted ? ' is-muted' : '')
            + (maximizedId === user.id ? ' is-maximized' : '')
            + (user.hasVideo ? ' has-video' : '');
        tile.dataset.userId = String(user.id);

        const video = tile.querySelector('video');
        const placeholder = tile.querySelector('.tile__placeholder');
        const nameEl = tile.querySelector('.tile__name');
        const micSlot = tile.querySelector('.tile__label .mic-badge');
        const maxBtn = tile.querySelector('[data-maximize]');

        if (nameEl) nameEl.textContent = options.short ? shortName(user.name) : user.name;
        if (micSlot) {
            micSlot.className = 'mic-badge' + (user.micMuted ? ' is-muted' : (user.speaking ? ' is-live' : ''));
            micSlot.innerHTML = user.micMuted ? ICON.micOff : ICON.micOn;
        }
        if (maxBtn) {
            maxBtn.title = maximizedId === user.id ? 'Kichraytirish' : 'Kattalashtirish';
            maxBtn.innerHTML = maximizedId === user.id ? ICON.min : ICON.max;
        }

        const stream = streamFor(user.id);
        if (video && placeholder) {
            updateTileVideoState(tile, video, placeholder, user, stream);
        }

        paintMeter(user.id, user.micMuted ? 0 : (user.level || 0));
    }

    function buildTile(user, options) {
        options = options || {};
        const tile = document.createElement('div');
        tile.className = 'tile'
            + (isSelf(user.id) ? ' is-me' : '')
            + (user.speaking ? ' is-speaking' : '')
            + (user.micMuted ? ' is-muted' : '')
            + (maximizedId === user.id ? ' is-maximized' : '');
        tile.dataset.userId = String(user.id);

        const video = document.createElement('video');
        video.autoplay = true;
        video.playsInline = true;
        video.muted = true;
        if (isSelf(user.id)) video.classList.add('is-mirrored');

        const placeholder = document.createElement('div');
        placeholder.className = 'tile__placeholder';
        placeholder.innerHTML = '<span>' + esc(initials(user.name)) + '</span>';

        const label = document.createElement('div');
        label.className = 'tile__label';
        label.innerHTML = micBadge(user)
            + '<span class="tile__name">' + esc(options.short ? shortName(user.name) : user.name) + '</span>'
            + (isHostUser(user.id) ? '<span class="tile__role">Ustoz</span>' : (isSelf(user.id) ? '<span class="tile__role">Siz</span>' : ''))
            + (user.raisedHand ? '<span class="tile__hand">✋</span>' : '');

        const meter = document.createElement('div');
        meter.className = 'meter tile__meter';
        meter.innerHTML = '<div class="meter__fill" data-meter-for="' + user.id + '"></div>';

        tile.appendChild(video);
        tile.appendChild(placeholder);
        tile.appendChild(label);
        tile.appendChild(meter);

        const toolbar = document.createElement('div');
        toolbar.className = 'tile__toolbar';
        const maxBtn = document.createElement('button');
        maxBtn.type = 'button';
        maxBtn.className = 'tile-btn';
        maxBtn.dataset.maximize = String(user.id);
        maxBtn.title = maximizedId === user.id ? 'Kichraytirish' : 'Kattalashtirish';
        maxBtn.innerHTML = maximizedId === user.id ? ICON.min : ICON.max;
        toolbar.appendChild(maxBtn);
        tile.appendChild(toolbar);

        const stream = streamFor(user.id);
        updateTileVideoState(tile, video, placeholder, user, stream);

        tile.addEventListener('dblclick', (event) => {
            if (event.target.closest('button')) return;
            toggleMaximize(user.id);
        });
        maxBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            toggleMaximize(user.id);
        });

        paintMeter(user.id, user.micMuted ? 0 : (user.level || 0));
        return tile;
    }

    function computeColumns(count) {
        const stage = ui.stage;
        if (!stage || count <= 1) return 1;
        const width = stage.clientWidth || 1;
        const height = stage.clientHeight || 1;
        const pipWidth = stage.classList.contains('pip-open') && ui.pip && !ui.pip.hidden
            ? ui.pip.getBoundingClientRect().width + 20
            : 0;
        const usableRatio = Math.max(0.35, (width - pipWidth) / Math.max(1, height));
        const ratio = usableRatio;
        let cols = Math.ceil(Math.sqrt(count * ratio));
        const maxCols = width > 1100 ? 5 : 4;
        cols = Math.max(1, Math.min(maxCols, cols));
        const rows = Math.ceil(count / cols);
        if (rows * cols - count >= cols && cols > 1) cols -= 1;
        return Math.max(1, cols);
    }

    function renderGrid() {
        if (!ui.grid) return;
        if (screenOwnerId !== null) {
            ui.grid.innerHTML = '';
            ui.grid.classList.remove('is-single', 'is-lone');
            ui.grid.style.setProperty('--cols', '1');
            if (ui.hint) {
                ui.hint.hidden = true;
                ui.hint.style.setProperty('display', 'none', 'important');
            }
            // Doska ochiq bo'lsa ekran rejimi klassini qaytarmaymiz — aks holda
            // u CSS'da doskani yashirib qo'yadi.
            setScreenMode(true);
            return;
        }

        setScreenMode(false);

        // Barcha qatnashchilar (ustoz va o'quvchilar) ekran uzatilmagan paytda GRID da ko'rinadi!
        const list = sortedUsers();
        ui.grid.classList.toggle('is-single', Boolean(maximizedId));
        ui.grid.classList.toggle('is-lone', list.length === 1);
        ui.grid.style.setProperty('--cols', String(computeColumns(list.length)));

        const currentTileMap = new Map();
        ui.grid.querySelectorAll('.tile[data-user-id]').forEach((tile) => {
            currentTileMap.set(Number(tile.dataset.userId), tile);
        });
        const activeIds = new Set(list.map((u) => u.id));

        currentTileMap.forEach((tile, uid) => {
            if (!activeIds.has(uid)) tile.remove();
        });

        list.forEach((user) => {
            let tile = currentTileMap.get(user.id);
            if (tile) {
                updateTile(tile, user, { short: list.length > 4 });
            } else {
                tile = buildTile(user, { short: list.length > 4 });
                ui.grid.appendChild(tile);
            }
        });

        if (ui.hint) {
            const hideHint = (screenOwnerId !== null) || (list.length > 0);
            ui.hint.hidden = hideHint;
            if (hideHint) {
                ui.hint.style.setProperty('display', 'none', 'important');
            } else {
                ui.hint.style.removeProperty('display');
            }
            const solo = isTeacher && list.length === 0 && screenOwnerId === null;
            ui.hint.classList.toggle('is-teacher-solo', solo);
            if (ui.stageShareBtn) ui.stageShareBtn.hidden = !solo;
            if (!ui.hint.hidden && ui.hintText) {
                ui.hintText.textContent = isTeacher
                    ? (localVideo && camOn
                        ? 'Qatnashchilar kirishini kuting — ular shu yerda to‘r (grid) shaklida chiqadi.'
                        : 'Kamerangiz o‘chirilgan. Uni yoqish uchun pastdagi "Kamera" tugmasini bosing.')
                    : (CFG.isLive
                        ? 'Ustoz darsni boshladi. Qatnashchilar shu yerda to‘r shaklida chiqadi.'
                        : 'Dars boshlanishini kuting. Ustoz darsga kirgach, qatnashchilar shu yerda chiqadi.');
            }
        }
        setScreenMode(screenOwnerId !== null);
    }

    /* Ekran rejimi klassini boshqarish.
       Interaktiv doska (board-mode) faqat JS klasslashiga bog'liq bo'lsa,
       grid/hint yangilanishi uni bekor qilib "doska ochilmaydi" muammosini
       keltirib chiqarardi. Doska ochiq bo'lganda ko'rinishni saqlaymiz —
       doska yopilganda `__liveRoomRefreshStage` orqali qayta qo'llanadi. */
    function setScreenMode(active) {
        if (!ui.stage) return;
        ui.stage.classList.toggle('screen-mode', !!active);
        if (active && ui.hint && ui.stage.classList.contains('board-mode')) {
            ui.hint.hidden = true;
            ui.hint.style.setProperty('display', 'none', 'important');
        }
    }

    // Board moduli doska yopilganda sahna ko'rinishini tiklash uchun chaqiradi
    window.__liveRoomRefreshStage = function () {
        try { refreshMediaTiles(); } catch (error) { /* noop */ }
        try { renderScreen(); } catch (error) { /* noop */ }
    };

    // Board ochiq / yopiq ekanini boshqa modullar ham bilishi uchun
    window.__liveRoomBoardActive = function () {
        return Boolean(ui.stage && ui.stage.classList.contains('board-mode'));
    };

    function renderStrip() {
        if (!ui.stripList || !ui.strip) return;
        const list = sortedUsers().filter((user) => screenOwnerId === null || user.id !== screenOwnerId);
        ui.strip.hidden = screenOwnerId === null || list.length === 0;

        const currentTileMap = new Map();
        ui.stripList.querySelectorAll('.tile[data-user-id]').forEach((tile) => {
            currentTileMap.set(Number(tile.dataset.userId), tile);
        });
        const activeIds = new Set(list.map((u) => u.id));

        currentTileMap.forEach((tile, uid) => {
            if (!activeIds.has(uid)) tile.remove();
        });

        list.forEach((user) => {
            let tile = currentTileMap.get(user.id);
            if (tile) {
                updateTile(tile, user, { short: true });
            } else {
                tile = buildTile(user, { short: true });
                tile.addEventListener('click', (event) => {
                    if (event.target.closest('button')) return;
                    toggleMaximize(user.id);
                });
                ui.stripList.appendChild(tile);
            }
        });
    }

    function refreshMediaTiles() {
        renderGrid();
        renderStrip();
        renderPip();
    }

    /* ------------------------------------------------------------------
       PiP — ustoz oynachasi
       ------------------------------------------------------------------ */
    function renderPip() {
        if (!ui.pip) return;

        // Agar ekran uzatilmayotgan bo'lsa, ustoz allaqachon grid kartasida ko'rinadi.
        // PiP faqat ekran uzatilayotganda burchakda chiqadi!
        if (screenOwnerId === null) {
            ui.pip.hidden = true;
            if (ui.stage) ui.stage.classList.remove('pip-open');
            if (ui.pipVideo && ui.pipVideo.srcObject) ui.pipVideo.srcObject = null;
            return;
        }

        const own = users.get(me.id);
        const host = isTeacher ? own : (teacherId != null ? users.get(teacherId) : null);
        const show = Boolean(host);
        ui.pip.hidden = !show;
        if (ui.stage) ui.stage.classList.toggle('pip-open', show);

        if (!show) {
            if (ui.pipVideo && ui.pipVideo.srcObject) ui.pipVideo.srcObject = null;
            return;
        }

        if (ui.pipName) ui.pipName.textContent = host.name + (isTeacher ? ' (Siz)' : '');
        if (ui.pipInitials) ui.pipInitials.textContent = initials(host.name);
        if (ui.pipMic) {
            ui.pipMic.innerHTML = host.micMuted ? ICON.micOff : ICON.micOn;
            ui.pipMic.classList.toggle('is-muted', Boolean(host.micMuted));
            ui.pipMic.classList.toggle('is-live', Boolean(host.speaking) && !host.micMuted);
        }
        ui.pip.classList.toggle('is-speaking', Boolean(host.speaking));
        ui.pip.classList.toggle('is-maximized', maximizedId === host.id);

        const stream = streamFor(host.id);
        const hasVideo = Boolean(stream) && stream.getVideoTracks().some((t) => t.readyState === 'live') && !host.noCam;
        const muted = Boolean(host.micMuted);

        if (ui.pipVideo) {
            if (hasVideo) {
                if (ui.pipVideo.srcObject !== stream) {
                    ui.pipVideo.srcObject = stream;
                }
                ui.pipVideo.classList.remove('is-hidden');
                if (ui.pipPlaceholder) {
                    ui.pipPlaceholder.hidden = true;
                    ui.pipPlaceholder.style.display = 'none';
                }
                if (ui.pip) ui.pip.classList.add('has-video');
                ui.pipVideo.muted = true;
                if (ui.pipVideo.paused) {
                    ui.pipVideo.play().catch(() => {});
                }
            } else {
                ui.pipVideo.classList.add('is-hidden');
                if (ui.pipPlaceholder) {
                    ui.pipPlaceholder.hidden = hasPhoto;
                    if (!hasPhoto) ui.pipPlaceholder.style.removeProperty('display');
                }
                if (ui.pip) ui.pip.classList.remove('has-video');
            }
        }

        const hasPhoto = !hasVideo && !muted && Boolean(CFG.teacherPhoto) && !isTeacher;
        if (ui.pipPhoto) {
            if (hasPhoto) {
                ui.pipPhoto.src = CFG.teacherPhoto;
                ui.pipPhoto.hidden = false;
            } else {
                ui.pipPhoto.hidden = true;
            }
        }

        paintMeter(host.id, muted ? 0 : (host.level || 0));
    }

    /* ------------------------------------------------------------------
       EKRAN UZATISH
       ------------------------------------------------------------------ */
    function remoteScreenEntry() {
        if (screenOwnerId === null) return null;
        return peers.get(screenOwnerId) || null;
    }

    function attachRemoteScreen(entry, track) {
        if (!track || track.readyState === 'ended') return;
        entry.remoteScreenTrack = track;
        track.onmute = renderScreen;
        track.onunmute = renderScreen;
        track.onended = () => {
            if (entry.remoteScreenTrack === track) entry.remoteScreenTrack = null;
            renderScreen();
        };
        renderScreen();
        [200, 600, 1500].forEach((delay) => setTimeout(renderScreen, delay));
    }

    function renderScreen() {
        if (!ui.stage) return;
        const active = screenOwnerId !== null || Boolean(screenStream);
        setScreenMode(active);

        // Doska ochiq bo'lsa ekran video qatlami CSS orqali yashirilgan —
        // unga stream bog'lashni keyinga qoldiramiz (keraksiz `play()` va
        // qora oyna oldini oladi).

        if (ui.screenChip) ui.screenChip.hidden = !active;
        if (ui.shareBtn) ui.shareBtn.hidden = false;
        if (active && ui.screenChipText) {
            const owner = users.get(screenOwnerId);
            ui.screenChipText.textContent = owner
                ? (owner.name + ' ekrani')
                : 'Ekran uzatilmoqda';
        }

        if (ui.shareText) {
            ui.shareText.textContent = screenStream ? 'Uzatishni to‘xtatish' : 'Ekranni uzatish';
        }
        if (ui.shareBtn) ui.shareBtn.classList.toggle('ctrl-btn--muted', Boolean(screenStream));

        if (active && window.__liveRoomBoardActive && window.__liveRoomBoardActive()) {
            return;
        }

        if (!active) {
            if (ui.screenVideo && ui.screenVideo.srcObject) {
                ui.screenVideo.srcObject = null;
            }
            if (ui.screenEmpty) ui.screenEmpty.hidden = true;
            if (ui.screenLayer) {
                ui.screenLayer.hidden = true;
                ui.screenLayer.setAttribute('aria-hidden', 'true');
            }
            if (ui.hint) {
                ui.hint.style.removeProperty('display');
            }
            renderGrid();
            renderPip();
            return;
        }

        if (ui.screenLayer) {
            ui.screenLayer.hidden = false;
            ui.screenLayer.setAttribute('aria-hidden', 'false');
        }
        if (ui.hint) {
            ui.hint.hidden = true;
            ui.hint.style.setProperty('display', 'none', 'important');
        }

        let stream = null;
        if (screenOwnerId === me.id && screenStream) {
            stream = screenStream;
        } else {
            const entry = remoteScreenEntry();
            if (entry && entry.remoteScreenTrack && entry.remoteScreenTrack.readyState !== 'ended') {
                stream = new MediaStream([entry.remoteScreenTrack]);
            }
        }

        if (ui.screenVideo) {
            if (stream) {
                if (ui.screenVideo.srcObject !== stream) {
                    ui.screenVideo.srcObject = stream;
                }
                const isMyScreen = (screenOwnerId === me.id);
                ui.screenVideo.muted = isMyScreen;
                if (!isMyScreen) {
                    ui.screenVideo.volume = 1.0;
                }
                if (ui.screenVideo.paused) {
                    ui.screenVideo.play().catch(() => {});
                }
            } else {
                ui.screenVideo.srcObject = null;
            }
        }

        if (ui.screenEmpty) {
            ui.screenEmpty.hidden = Boolean(stream);
            ui.screenEmpty.textContent = stream ? '' : 'Ekran yuklanmoqda…';
        }

        renderStrip();
        renderPip();
    }

    async function toggleShareScreen() {
        if (screenStream) {
            stopShareScreen();
            return;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
            toast('Brauzer ekran uzatishni qo‘llab-quvvatlamaydi.', 'error');
            return;
        }

        let display;
        try {
            display = await navigator.mediaDevices.getDisplayMedia({
                video: {
                    frameRate: { ideal: QUALITY.screenFrameRate, max: QUALITY.screenFrameRate + 5 },
                    width: { ideal: 1280 },
                    height: { ideal: 720 },
                },
                audio: true,
            });
        } catch (error) {
            try {
                display = await navigator.mediaDevices.getDisplayMedia({
                    video: {
                        frameRate: { ideal: QUALITY.screenFrameRate, max: QUALITY.screenFrameRate + 5 },
                        width: { ideal: 1280 },
                        height: { ideal: 720 },
                    },
                    audio: false,
                });
            } catch (fallbackError) {
                toast('Ekran uzatish bekor qilindi.', 'warn');
                return;
            }
        }

        const track = display.getVideoTracks()[0];
        const screenAudioTrack = display.getAudioTracks()[0] || null;
        if (!track) return;

        screenStream = display;
        screenOwnerId = me.id;
        track.onended = () => { stopShareScreen(); };

        peers.forEach((entry) => {
            if (entry.senders.screen) {
                try {
                    entry.senders.screen.replaceTrack(track);
                    tuneSender(entry.senders.screen, QUALITY.screenMaxBitrate, 'maintain-resolution');
                } catch (error) {
                    addLocalTracks(entry);
                }
            } else {
                addLocalTracks(entry);
            }

            if (screenAudioTrack) {
                if (entry.senders.screenAudio) {
                    try {
                        entry.senders.screenAudio.replaceTrack(screenAudioTrack);
                        tuneAudioSender(entry.senders.screenAudio);
                    } catch (e) {}
                } else {
                    try {
                        const transceiver = entry.pc.addTransceiver(screenAudioTrack, {
                            direction: 'sendonly',
                            streams: [display],
                        });
                        entry.senders.screenAudio = transceiver.sender;
                        tuneAudioSender(entry.senders.screenAudio);
                    } catch (e) {
                        try { entry.senders.screenAudio = entry.pc.addTrack(screenAudioTrack, display); } catch (err) {}
                    }
                }
            }
        });

        sendSignal('screen-share-start', {
            screen_owner_id: me.id,
            stream_id: display.id,
            track_id: track.id,
        });
        refreshAll();
        addChat('Tizim', (isTeacher ? 'Ustoz' : me.name) + ' ekran uzatishni boshladi.', 'system');
    }

    function stopShareScreen() {
        if (!screenStream) {
            if (screenOwnerId === me.id) screenOwnerId = null;
            refreshAll();
            return;
        }

        peers.forEach((entry) => {
            if (entry.senders.screen) {
                try {
                    entry.senders.screen.replaceTrack(null);
                } catch (error) { /* noop */ }
            }
            if (entry.senders.screenAudio) {
                try {
                    entry.senders.screenAudio.replaceTrack(null);
                } catch (error) { /* noop */ }
            }
        });
        screenStream.getTracks().forEach((track) => {
            track.onended = null;
            try { track.stop(); } catch (e) {}
        });
        screenStream = null;
        screenOwnerId = null;

        sendSignal('screen-share-stop', { screen_owner_id: me.id });
        refreshAll();
        addChat('Tizim', 'Ekran uzatish to‘xtatildi.', 'system');
    }

    function onScreenStart(msg) {
        screenOwnerId = Number(msg.screen_owner_id || msg.sender_id);
        const entry = peers.get(screenOwnerId);
        if (entry) {
            if (msg.stream_id) entry.screenStreamId = msg.stream_id;
            if (msg.track_id) entry.screenTrackId = msg.track_id;
        }
        if (msg.message) addChat('Tizim', msg.message, 'system');
        refreshAll();
        [400, 1000, 2500].forEach((delay) => setTimeout(renderScreen, delay));
    }

    function onScreenStop(msg) {
        const owner = Number(msg.screen_owner_id || msg.sender_id);
        if (screenOwnerId === null || owner === screenOwnerId) {
            const entry = peers.get(screenOwnerId);
            if (entry) {
                entry.remoteScreenTrack = null;
                entry.screenStreamId = null;
                entry.screenTrackId = null;
            }
            screenOwnerId = null;
        }
        if (ui.screenVideo) ui.screenVideo.srcObject = null;
        if (msg.message) addChat('Tizim', msg.message, 'system');
        refreshAll();
    }

    /* ------------------------------------------------------------------
       HAVOLA ULASHISH
       ------------------------------------------------------------------ */
    async function copyRoomLink() {
        const url = window.location.href;
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(url);
                return true;
            }
        } catch (e) { /* fallback below */ }
        try {
            const tmp = document.createElement('textarea');
            tmp.value = url;
            tmp.setAttribute('readonly', '');
            tmp.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
            document.body.appendChild(tmp);
            tmp.select();
            const ok = document.execCommand && document.execCommand('copy');
            tmp.remove();
            if (ok) return true;
        } catch (error) { /* prompt below */ }
        window.prompt('Havolani nusxalang:', url);
        return true;
    }

    // Ustoz o'quvchilarni chaqirishi uchun: tizim ulashish (telefon) yoki nusxalash
    async function shareRoomLink() {
        const url = window.location.href;
        if (navigator.share) {
            try {
                await navigator.share({
                    title: (CFG.lessonTitle || 'Jonli dars'),
                    text: 'Jonli darsga qo‘shiling:',
                    url: url,
                });
                return true;
            } catch (error) {
                if (error && error.name === 'AbortError') return true;
            }
        }
        return copyRoomLink();
    }

    /* ------------------------------------------------------------------
       Kattalashtirish
       ------------------------------------------------------------------ */
    function toggleMaximize(id) {
        id = Number(id);
        maximizedId = maximizedId === id ? null : id;
        refreshMediaTiles();
    }

    /* ------------------------------------------------------------------
       CHAT
       ------------------------------------------------------------------ */
    function addChat(sender, message, kind, role, time) {
        if (!ui.chat || message == null || message === '') return;
        const item = document.createElement('div');
        item.className = 'chat-item' + (kind ? ' chat-item--' + kind : '');
        const label = kind === 'me' ? 'Siz' : (sender || 'Tizim');
        const roleHtml = role ? '<span class="chat-role chat-role--' + esc(role) + '">' + esc(role) + '</span>' : '';
        const timeHtml = time ? '<span class="chat-time">' + esc(time) + '</span>' : '';
        item.innerHTML = '<div class="chat-item__meta">' + roleHtml + ' ' + esc(label) + timeHtml + '</div>'
            + '<div class="chat-item__body">' + esc(message) + '</div>';
        ui.chat.appendChild(item);
        while (ui.chat.children.length > 150) ui.chat.firstElementChild.remove();
        ui.chat.scrollTop = ui.chat.scrollHeight;
    }

    function submitChat(event) {
        if (event) event.preventDefault();
        const text = (ui.chatInput.value || '').trim();
        if (!text) return;
        const sent = sendSignal('chat-message', { message: text });
        const now = new Date();
        const timeStr = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
        addChat(me.name, text, 'me', me.role === 'teacher' ? 'Ustoz' : 'Talaba', timeStr);
        ui.chatInput.value = '';
        stopTyping();
        if (!sent) {
            toast('Xabar lokal saqlandi (ulanish tiklanmoqda).', 'warn');
        }
    }

    function startTyping() {
        clearTimeout(typingTimer);
        typingTimer = setTimeout(stopTyping, TYPING_TIMEOUT);
        if (socket && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'typing', user_id: me.id, user_name: me.name, role: me.role }));
        }
        showTypingIndicator(me.name, me.role);
    }

    function stopTyping() {
        clearTimeout(typingTimer);
        hideTypingIndicator();
    }

    function showTypingIndicator(name, role) {
        const el = document.getElementById('typingIndicator');
        if (!el) return;
        const roleLabel = role === 'teacher' ? 'Ustoz' : 'Talaba';
        el.textContent = name + ' (' + roleLabel + ') yozmoqda…';
        el.hidden = false;
        el.className = 'typing-indicator typing-indicator--show';
    }

    function hideTypingIndicator() {
        const el = document.getElementById('typingIndicator');
        if (!el) return;
        el.hidden = true;
        el.className = 'typing-indicator';
    }

    function onRaiseHand(msg) {
        const id = Number(msg.sender_id);
        if (!id || id === me.id) return;
        const user = users.get(id);
        if (!user) return;
        user.raisedHand = Boolean(msg.raised);
        renderPeople();
        refreshMediaTiles();
        if (msg.raised) toast((msg.sender || 'Qatnashchi') + ' qo‘l qo‘yardi.');
    }

    function toggleRaiseHand() {
        const user = users.get(me.id);
        const raised = !Boolean(user && user.raisedHand);
        if (user) user.raisedHand = raised;
        sendSignal('raise_hand', { raised: raised });
        if (ui.raiseHandBtn) {
            ui.raiseHandBtn.classList.toggle('ctrl-btn--on', raised);
            ui.raiseHandBtn.setAttribute('aria-pressed', raised ? 'true' : 'false');
        }
        renderPeople();
        refreshMediaTiles();
        toast(raised ? 'Qo‘l qo‘yildi — o‘qituvchi ko‘radi.' : 'Qo‘l yechildi.');
    }

    function onRemoteTyping(msg) {
        const id = Number(msg.user_id);
        if (!id || id === me.id) return;
        const user = users.get(id);
        if (!user) return;
        showTypingIndicator(msg.user_name || 'Foydalanuvchi', msg.role);
        clearTimeout(typingTimer);
        typingTimer = setTimeout(hideTypingIndicator, TYPING_TIMEOUT);
    }

    /* ------------------------------------------------------------------
       UMUMIY YANGILASH
       ------------------------------------------------------------------ */
    function refreshAll() {
        renderPeople();
        renderGrid();
        renderScreen();
        renderStrip();
        renderPip();
        updateMicButton();
        updateMuteAllButton();
    }

    /*
       Jonli indikatorlar (ovoz darajasi, "gapiradi" holati) uchun yengil
       yangilanish: DOM qayta qurilmaydi, faqat mavjud qatorlar holati
       o'zgaradi.
    */
    function refreshLiveIndicators() {
        syncPeopleRows();
        document.querySelectorAll('.tile[data-user-id]').forEach((tile) => {
            const user = users.get(Number(tile.dataset.userId));
            if (!user) return;
            tile.classList.toggle('is-speaking', Boolean(user.speaking));
            tile.classList.toggle('is-muted', Boolean(user.micMuted));
        });
        renderPip();
    }

    function updateMuteAllButton() {
        if (!ui.muteAllBtn) return;
        const muted = ui.muteAllBtn.dataset.muted === '1';
        if (ui.muteAllText) ui.muteAllText.textContent = muted ? 'Hammasini yoqish' : 'Hammasini o‘chirish';
        ui.muteAllBtn.classList.toggle('ctrl-btn--muted', muted);
    }

    /* ------------------------------------------------------------------
       TARMOQ SIFATI (ping ms)
       ------------------------------------------------------------------ */
    function updateNetworkIndicator() {
        if (!ui.networkPingEl) return;
        if (networkPingMs == null) {
            ui.networkPingEl.textContent = '— ms';
            ui.networkPingEl.className = 'network-ping network-ping--unknown';
            return;
        }
        let klass = 'network-ping--good';
        let color = '#22c55e';
        if (networkPingMs > 200) { klass = 'network-ping--warn'; color = '#f59e0b'; }
        if (networkPingMs > 500) { klass = 'network-ping--bad'; color = '#f43f5e'; }
        ui.networkPingEl.textContent = networkPingMs + ' ms';
        ui.networkPingEl.className = 'network-ping ' + klass;
        ui.networkPingEl.style.setProperty('--ping-color', color);
    }

    /* ------------------------------------------------------------------
       KLAVIATURA QISQA YO‘LLARI
       M — mikrofon, C — kamera, E — ekran, B — doska, Q — chiqish,
       H — qo‘l qo‘yish/yechtirish
       ------------------------------------------------------------------ */
    function onKeyDown(event) {
        const target = event.target;
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
        const key = event.key.toLowerCase();
        switch (key) {
            case 'm': event.preventDefault(); toggleMic(); break;
            case 'c': event.preventDefault(); toggleCamera(); break;
            case 'e': event.preventDefault(); toggleShareScreen(); break;
            case 'b': event.preventDefault(); if (ui.toggleBoardBtn) ui.toggleBoardBtn.click(); break;
            case 'q': event.preventDefault(); if (ui.leaveBtn) ui.leaveBtn.click(); break;
            case 'h': event.preventDefault(); if (ui.raiseHandBtn) ui.raiseHandBtn.click(); break;
        }
    }

    /* ------------------------------------------------------------------
       HODISALAR
       ------------------------------------------------------------------ */
    function onPeopleAction(event) {
        const btn = event.target.closest('[data-action]');
        if (!btn) return;
        const targetId = Number(btn.dataset.user);
        const action = btn.dataset.action;
        const user = users.get(targetId);
        if (!user) return;

        if (action === 'mute') {
            const turnOn = user.micMuted;
            // Optimistik yangilash — keyin server holati tasdiqlaydi
            user.micMuted = !turnOn;
            sendSignal(turnOn ? 'unmute_user' : 'mute_user', { target_user_id: targetId });
            renderPeople();
            refreshMediaTiles();
        } else if (action === 'kick') {
            sendSignal('kick_user', { target_user_id: targetId });
        }
    }

    function setSideVisible(visible) {
        if (!ui.side) return;
        ui.side.classList.toggle('is-collapsed', !visible);
        if (ui.app) ui.app.classList.toggle('side-collapsed', !visible);
        if (ui.peopleToggle) {
            ui.peopleToggle.classList.toggle('ctrl-btn--on', visible);
            ui.peopleToggle.setAttribute('aria-expanded', visible ? 'true' : 'false');
        }
        setTimeout(() => { renderGrid(); renderStrip(); }, 220);
    }

    function bindEvents() {
        // Sidebar tablar (Jonli Chat / Qatnashchilar) almashinuvi
        document.querySelectorAll('.tab-btn[data-tab]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const tab = btn.dataset.tab;
                document.querySelectorAll('.tab-btn[data-tab]').forEach((b) => {
                    const active = b === btn;
                    b.classList.toggle('tab-btn--active', active);
                    b.setAttribute('aria-selected', active ? 'true' : 'false');
                });
                const chatPanel = document.getElementById('panelChat');
                const peoplePanel = document.getElementById('panelPeople');
                if (chatPanel && peoplePanel) {
                    chatPanel.classList.toggle('tab-panel--active', tab === 'chat');
                    peoplePanel.classList.toggle('tab-panel--active', tab === 'people');
                }
                if (tab === 'people') {
                    renderPeople();
                }
            });
        });

        // Panelga qaytish va Panel tugmalari
        const goToPanel = () => {
            leaving = true;
            teardown();
            window.location.href = isTeacher ? (dashboardUrl || '/online-urgat/dashboard/') : (homeUrl || '/dashboard/');
        };
        if (ui.backToPanelBtn) ui.backToPanelBtn.addEventListener('click', goToPanel);
        const headerPanel = $('headerPanelBtn');
        if (headerPanel) headerPanel.addEventListener('click', (e) => {
            e.preventDefault();
            goToPanel();
        });

        if (ui.toggleBoardBtn) {
            // MUHIM: `live_room_board.js` ham shu tugmaga o'z handler'ini
            // qo'shadi. Ikkala handler ham ishlasa, ular bir-birini bekor
            // qilib, doska ochilmasdi (double toggle). Shuning uchun doska
            // moduli yuklangan bo'lsa — tugma to'liq unga tegishli.
            ui.toggleBoardBtn.addEventListener('click', () => {
                if (window.__whiteboardOwnsButton) return;
                try {
                    if (typeof window.__toggleWhiteboard === 'function') {
                        window.__toggleWhiteboard();
                    } else {
                        toast('Interaktiv doska yuklanmadi. Sahifani yangilang.', 'warn');
                    }
                } catch (error) {
                    console.warn('[live-room] board toggle', error);
                    toast('Doskani ochib bo‘lmadi.', 'error');
                }
            });
        }

        if (ui.micBtn) ui.micBtn.addEventListener('click', toggleMic);
        if (ui.camBtn) ui.camBtn.addEventListener('click', toggleCamera);
        if (ui.shareBtn) ui.shareBtn.addEventListener('click', toggleShareScreen);
        if (ui.raiseHandBtn) ui.raiseHandBtn.addEventListener('click', toggleRaiseHand);

        if (ui.mediaRetryBtn) {
            ui.mediaRetryBtn.addEventListener('click', async () => {
                ui.mediaRetryBtn.disabled = true;
                try {
                    micOn = true;
                    camOn = true;
                    await startLocalMedia();
                    if (localStream) hideMediaBanner();
                    updateMicButton();
                    updateCamButton();
                } finally {
                    ui.mediaRetryBtn.disabled = false;
                }
            });
        }

        if (ui.muteAllBtn) {
            ui.muteAllBtn.addEventListener('click', () => {
                const isCurrentlyMuted = ui.muteAllBtn.dataset.muted === '1';
                const nextMuted = !isCurrentlyMuted;
                ui.muteAllBtn.dataset.muted = nextMuted ? '1' : '0';
                updateMuteAllButton();
                users.forEach((user) => {
                    if (user.id !== me.id && !isHostUser(user.id)) {
                        user.micMuted = nextMuted;
                        if (nextMuted) stopMeter(user.id);
                    }
                });
                renderPeople();
                refreshMediaTiles();
                sendSignal(nextMuted ? 'mute_all' : 'unmute_all');
                toast(nextMuted ? 'Hamma mikrofonlar o‘chirildi.' : 'Hamma mikrofonlar yoqildi.');
            });
        }

        if (ui.peopleList) ui.peopleList.addEventListener('click', onPeopleAction);

        if (ui.chatForm) ui.chatForm.addEventListener('submit', submitChat);
        if (ui.chatInput) {
            ui.chatInput.addEventListener('input', startTyping);
            ui.chatInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    submitChat(e);
                }
            });
        }

        if (ui.leaveBtn) {
            ui.leaveBtn.addEventListener('click', () => {
                leaving = true;
                sendSignal('leave');
                teardown();
                window.location.href = isTeacher ? dashboardUrl : homeUrl;
            });
        }

        if (ui.fullscreenBtn) {
            ui.fullscreenBtn.addEventListener('click', async () => {
                try {
                    const isFull = !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement);
                    if (isFull) {
                        if (document.exitFullscreen) await document.exitFullscreen();
                        else if (document.webkitExitFullscreen) await document.webkitExitFullscreen();
                        else if (document.mozCancelFullScreen) await document.mozCancelFullScreen();
                        else if (document.msExitFullscreen) await document.msExitFullscreen();
                    } else {
                        const target = ui.app || document.documentElement;
                        if (target.requestFullscreen) await target.requestFullscreen();
                        else if (target.webkitRequestFullscreen) await target.webkitRequestFullscreen();
                        else if (target.mozRequestFullScreen) await target.mozRequestFullScreen();
                        else if (target.msRequestFullscreen) await target.msRequestFullscreen();
                    }
                } catch (error) {
                    console.warn('[live-room] fullscreen', error);
                    toast('To\'liq ekran qo\'llanilmadi.', 'warn');
                }
                setTimeout(() => { refreshAll(); }, 250);
            });
        }

        const onFsChange = () => {
            const isFull = !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement);
            if (ui.app) ui.app.classList.toggle('is-fullscreen', isFull);
            if (ui.stage) ui.stage.classList.toggle('is-fullscreen', isFull);
            refreshAll();
        };
        document.addEventListener('fullscreenchange', onFsChange);
        document.addEventListener('webkitfullscreenchange', onFsChange);
        document.addEventListener('mozfullscreenchange', onFsChange);
        document.addEventListener('MSFullscreenChange', onFsChange);

        if (ui.copyBtn) {
            ui.copyBtn.addEventListener('click', async () => {
                const ok = await copyRoomLink();
                toast(ok ? 'Dars havolasi nusxalandi!' : 'Havola nusxalanmadi — qo‘lda nusxalang.',
                    ok ? 'ok' : 'warn');
            });
        }

        // Klaviatura qisqa yo'llari
        window.addEventListener('keydown', onKeyDown);

        // Ustoz yolg'iz bo'lganda — "Havolani o'quvchilarga yuborish"
        if (ui.stageShareBtn) {
            ui.stageShareBtn.addEventListener('click', async () => {
                const ok = await shareRoomLink();
                toast(ok ? 'Dars havolasi nusxalandi — o‘quvchilarga yuboring.' : 'Havolani nusxalang: ' + window.location.href);
            });
        }

        if (ui.peopleToggle) {
            ui.peopleToggle.addEventListener('click', () => {
                setSideVisible(ui.side.classList.contains('is-collapsed'));
            });
        }

        if (ui.pip) {
            const btn = ui.pip.querySelector('[data-pip-max]');
            if (btn) {
                btn.addEventListener('click', (event) => {
                    event.stopPropagation();
                    if (teacherId != null) toggleMaximize(teacherId);
                });
            }
        }

        window.addEventListener('beforeunload', () => { leaving = true; teardown(); });
        document.addEventListener('visibilitychange', () => {
            // Tab qayta faollashganda ro'yxat holatini sinxronlaymiz
            if (!document.hidden && joined) sendSignal('roster-sync');
        });

        const unlock = () => {
            [ui.screenVideo, ui.pipVideo].forEach((video) => {
                if (video && video.srcObject) video.play().catch(() => {});
            });
            document.querySelectorAll('.tile video').forEach((video) => {
                if (video.srcObject) video.play().catch(() => {});
            });
            if (audioCtxRef.ctx && audioCtxRef.ctx.state === 'suspended') audioCtxRef.ctx.resume().catch(() => {});
            // Masofaviy ovoz ham shu harakat bilan ochiladi (autoplay bloki)
            unlockAudio();
        };
        document.addEventListener('click', unlock);
        document.addEventListener('touchstart', unlock, { passive: true });

        // Aniq "Ovozni yoqish" tugmasi — avtomatik unlock ishlamagan holat uchun
        if (ui.audioHintBtn) {
            ui.audioHintBtn.addEventListener('click', (event) => {
                event.stopPropagation();
                audioUnlocked = true;
                unlockAudio();
                audioUnlocked = true;
                updateAudioHint();
                toast('Ovoz yoqildi.');
            });
        }

        let resizeTimer = 0;
        window.addEventListener('resize', () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => { renderGrid(); renderStrip(); }, 180);
        });
    }

    function teardown() {
        if (leaving && !localStream && !screenStream && !peers.size && !meters.size) {
            // Allaqachon tozalangan — takroriy ish qilmaymiz.
            return;
        }
        leaving = true;

        // 1) WebSocket: qolgan handler'larni ajratib, uzilishni yuboramiz.
        if (socket && socket.readyState === WebSocket.OPEN) {
            try { socket.send(JSON.stringify({ type: 'leave' })); } catch (error) { /* noop */ }
        }
        detachSocket();

        // 2) Lokal media tracklari (kamera/mikrofon LED o'chadi, RAM bo'shaydi)
        if (localStream) {
            localStream.getTracks().forEach((track) => {
                track.onended = null;
                track.onmute = null;
                track.onunmute = null;
                try { track.stop(); } catch (error) { /* noop */ }
            });
            localStream = null;
            localAudio = null;
            localVideo = null;
        }

        // 3) Ekran uzatish oqimi
        if (screenStream) {
            screenStream.getTracks().forEach((track) => { track.onended = null; track.stop(); });
            screenStream = null;
        }

        // 4) Peer ulanishlari (RTCPeerConnection.close + track.stop)
        [...peers.keys()].forEach(destroyPeer);

        // 5) Audio meter'lar (interval + analyser/source)
        [...meters.keys()].forEach(stopMeter);

        // 6) Masofaviy <audio> elementlari
        [...remoteAudioEls.keys()].forEach(removeRemoteAudio);

        // 7) Speaking timer'lari
        [...speakingTimers.keys()].forEach(clearSpeakingTimer);

        // 8) AudioContext'ni butunlay yopamiz (OS audio qurilmasini bo'shatadi)
        if (audioCtxRef.ctx) {
            try {
                if (audioCtxRef.ctx.state !== 'closed') audioCtxRef.ctx.close();
            } catch (error) { /* noop */ }
            audioCtxRef.ctx = null;
        }

        // 9) DOM tozalash — video elementlar srcObject'ni bo'shatish
        [ui.screenVideo, ui.pipVideo].forEach((video) => {
            if (video && video.srcObject) {
                try { video.pause(); } catch (error) { /* noop */ }
                video.srcObject = null;
            }
        });
        document.querySelectorAll('.tile video').forEach((video) => {
            if (video.srcObject) {
                try { video.pause(); } catch (error) { /* noop */ }
                video.srcObject = null;
            }
        });

        users.clear();
        pendingCandidates.clear();
        negotiateBusy.clear();
    }

    /* ------------------------------------------------------------------
       DARS TAYMERI
       ------------------------------------------------------------------ */
    function formatHMS(seconds) {
        seconds = Math.max(0, Math.floor(seconds || 0));
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = seconds % 60;
        return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
    }

    let lessonTimer = null;
    let roomStartTime = null;
    function startLessonTimer(serverStartedAt) {
        if (lessonTimer) {
            clearInterval(lessonTimer);
            lessonTimer = null;
        }
        if (!ui.timerValue) return;

        let startTime = null;
        const timeVal = serverStartedAt || CFG.startedAt;
        if (timeVal) {
            const parsed = new Date(timeVal).getTime();
            if (!isNaN(parsed) && parsed > 0 && parsed <= Date.now() + 5000) {
                startTime = parsed;
            }
        }
        if (!startTime) {
            if (!roomStartTime) roomStartTime = Date.now();
            startTime = roomStartTime;
        }

        const tick = () => {
            const elapsed = Math.max(0, Math.floor((Date.now() - startTime) / 1000));
            ui.timerValue.textContent = formatHMS(elapsed);
        };
        tick();
        lessonTimer = setInterval(tick, 1000);
    }

    /* ------------------------------------------------------------------
       INIT
       ------------------------------------------------------------------ */
    async function init() {
        window.__lrInitCalled = true;
        if (!me.id || !Number(CFG.lessonId)) {
            toast('Dars ma’lumotlari topilmadi.', 'error');
            return;
        }

        const own = upsertUser(me.id, { name: me.name, role: me.role });
        own.micMuted = !micOn || mutedByHost;
        if (teacherId && teacherId !== me.id) upsertUser(teacherId, { name: CFG.teacherName, role: 'teacher' });

        if (ui.shareBtn) ui.shareBtn.hidden = false;
        if (isTeacher) {
            if (ui.muteAllBtn) ui.muteAllBtn.hidden = false;
            if (ui.badgeText) ui.badgeText.textContent = 'Jonli';
            if (ui.hintText) {
                ui.hintText.textContent = 'Kamera va mikrofon ruxsatini bering. Qatnashchilar kirgach, ular shu qora fonga to‘ri (grid) shaklida chiqadi.';
            }
        } else {
            if (ui.muteAllBtn) ui.muteAllBtn.hidden = true;
            if (ui.badgeText) ui.badgeText.textContent = CFG.isLive ? 'Jonli' : 'Kutilyapti';
        }

        updateMicButton();
        updateCamButton();
        updateMuteAllButton();
        bindEvents();
        refreshAll();

        connect();
        startLessonTimer();

        // Kamera/mikrofon ijozatini sahifa ochilishi bilan so'raymiz. Ruxsat
        // berilmasa banner chiqadi va "Ruxsat berish" tugmasi bilan qayta
        // urinish mumkin (brauzerlar ruxsatsiz getUM'ni jim bloklaydi).
        try {
            await startLocalMedia();
        } catch (error) {
            console.warn('[live-room] local media', error);
        }
        if (!localStream) {
            showMediaBanner(
                window.isSecureContext === false
                    ? 'Kamera/mikrofon faqat HTTPS (yoki localhost) da ishlaydi.'
                    : 'Kamera va mikrofon ruxsati berilmagan — "Ruxsat berish"ni bosing.',
                true,
            );
        }

        // Ustoz ham pudratchi, ham mijoz: 1.5 s ichida hech kim kirmasa,
        // ro'yxatni qayta sinxronlaymiz (qora fon abadiy "kutish" bo'lib
        // qolmasligi uchun).
        setTimeout(() => {
            if (!users.size || users.size === 1) refreshAll();
        }, 1500);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
