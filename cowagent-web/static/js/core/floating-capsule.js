// =========================================================================
// Floating Capsule (Permission Gate + Settings + Curved Arc Menu Widget)
// =========================================================================
// - Settings stay synced with localStorage AND /api/sync/preferences
// - Global system-wide floating over other Android apps requires the native
//   CowAgent Companion app (SYSTEM_ALERT_WINDOW). This module opens the
//   Companion permission flow via cowagent://capsule/permissions deep link
//   and provides the full draggable capsule + curved arc menu inside the PWA.
// =========================================================================

(function () {
    const STORAGE_KEY = 'cow_floating_capsule_v1';
    const DEFAULT_SHORTCUTS = ['ask_screen', 'voice', 'ask', 'tasks', 'hide'];
    const ALL_SHORTCUTS = [
        { key: 'ask_screen', label: 'Ask about this screen', icon: 'fa-camera', primary: true },
        { key: 'voice', label: 'Talk', icon: 'fa-microphone', primary: false },
        { key: 'ask', label: 'Type', icon: 'fa-keyboard', primary: false },
        { key: 'tasks', label: 'Saved tasks', icon: 'fa-star', primary: false },
        { key: 'hide', label: 'Hide', icon: 'fa-eye-slash', primary: false },
        { key: 'speed', label: 'Speed mode', icon: 'fa-bolt', primary: false },
        { key: 'models', label: 'Switch model', icon: 'fa-layer-group', primary: false },
        { key: 'mcp', label: 'Reconnect MCP', icon: 'fa-rotate', primary: false },
        { key: 'history', label: 'History', icon: 'fa-clock-rotate-left', primary: false },
    ];

    const DEFAULT_CFG = {
        enabled: false,
        permission_ack: false,
        always_visible: true,
        idle_opacity: 0.40,
        card_size: 1.0,
        auto_hide_edge: false,
        hide_in_fullscreen: true,
        quick_settings_enabled: true,
        default_assistant_hint: false,
        shortcuts: DEFAULT_SHORTCUTS.slice(),
        last_x_ratio: 0.0,
        last_y_ratio: 0.28,
    };

    let capsuleCfg = loadLocalConfig();
    let isArcOpen = false;
    let isDragging = false;
    let dragMoved = false;
    let isEdgeIdle = false;
    let edgeIdleTimer = null;
    let syncPushTimer = null;
    let micPermState = 'prompt';

    function loadLocalConfig() {
        try {
            const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
            if (!raw || typeof raw !== 'object') return Object.assign({}, DEFAULT_CFG);
            return normalizeCfg(Object.assign({}, DEFAULT_CFG, raw));
        } catch (_e) {
            return Object.assign({}, DEFAULT_CFG);
        }
    }

    function normalizeCfg(raw) {
        const sc = Array.isArray(raw.shortcuts) && raw.shortcuts.length
            ? raw.shortcuts.map(normalizeShortcutKey).filter((k, i, a) => ALL_SHORTCUTS.some(s => s.key === k) && a.indexOf(k) === i).slice(0, 6)
            : DEFAULT_SHORTCUTS.slice();
        return {
            enabled: Boolean(raw.enabled),
            permission_ack: Boolean(raw.permission_ack),
            always_visible: raw.always_visible !== false,
            idle_opacity: clamp(Number(raw.idle_opacity), 0.25, 1.0, 0.40),
            card_size: clamp(Number(raw.card_size), 0.75, 1.35, 1.0),
            auto_hide_edge: Boolean(raw.auto_hide_edge),
            hide_in_fullscreen: raw.hide_in_fullscreen !== false,
            quick_settings_enabled: raw.quick_settings_enabled !== false,
            default_assistant_hint: Boolean(raw.default_assistant_hint),
            shortcuts: sc.length ? sc : DEFAULT_SHORTCUTS.slice(),
            last_x_ratio: clamp(Number(raw.last_x_ratio), 0.0, 1.0, 0.0),
            last_y_ratio: clamp(Number(raw.last_y_ratio), 0.08, 0.90, 0.28),
        };
    }

    function normalizeShortcutKey(k) {
        const v = String(k || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
        if (v === 'talk') return 'voice';
        if (v === 'type') return 'ask';
        if (v === 'saved_tasks' || v === 'saved') return 'tasks';
        if (v === 'screen' || v === 'ask_about_screen') return 'ask_screen';
        return v;
    }

    function clamp(val, min, max, fallback) {
        if (!Number.isFinite(val)) return fallback;
        return Math.max(min, Math.min(max, val));
    }

    function cardSizeLabel(size) {
        if (size < 0.90) return 'Compact';
        if (size <= 1.12) return 'Standard';
        return 'Large';
    }

    function saveLocalConfig() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(capsuleCfg));
        } catch (_e) { /* storage full/blocked */ }
    }

    function pushPrefsToServer(patch) {
        clearTimeout(syncPushTimer);
        syncPushTimer = setTimeout(() => {
            fetch('/api/sync/preferences', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ capsule_settings: patch }),
            }).catch(() => {});
        }, 180);
    }

    function hydrateFromServer() {
        fetch('/api/sync/state')
            .then(r => (r.ok ? r.json() : null))
            .then(data => {
                if (!data || !data.capsule_settings) return;
                const remote = data.capsule_settings;
                // Keep local in-app visibility & permission ack controlled by this device
                capsuleCfg = normalizeCfg(Object.assign({}, capsuleCfg, remote, {
                    enabled: capsuleCfg.enabled,
                    permission_ack: capsuleCfg.permission_ack,
                }));
                saveLocalConfig();
                syncModalControls();
                renderFloatingCapsule();
            })
            .catch(() => {});
    }

    function injectStyles() {
        if (document.getElementById('fc-runtime-styles')) return;
        const style = document.createElement('style');
        style.id = 'fc-runtime-styles';
        style.textContent = `
            .fc-slider {
                -webkit-appearance: none;
                appearance: none;
                height: 16px;
                border-radius: 999px;
                background: #2D2C3A;
                outline: none;
            }
            .fc-slider::-webkit-slider-thumb {
                -webkit-appearance: none;
                appearance: none;
                width: 6px;
                height: 28px;
                border-radius: 999px;
                background: #FFFFFF;
                cursor: pointer;
                box-shadow: 0 0 0 2px #0B0D10;
            }
            .fc-slider::-moz-range-thumb {
                width: 6px;
                height: 28px;
                border-radius: 999px;
                background: #FFFFFF;
                border: 2px solid #0B0D10;
                cursor: pointer;
            }
            .fc-switch {
                position: relative;
                width: 46px;
                height: 26px;
                border-radius: 999px;
                background: #3A3D45;
                transition: background-color 0.2s ease;
                flex-shrink: 0;
            }
            .fc-switch::after {
                content: '';
                position: absolute;
                top: 3px;
                left: 3px;
                width: 20px;
                height: 20px;
                border-radius: 999px;
                background: #FFFFFF;
                transition: transform 0.2s ease;
                box-shadow: 0 1px 3px rgba(0,0,0,0.35);
            }
            .fc-switch.on {
                background: #FFFFFF;
            }
            .fc-switch.on::after {
                background: #0B0D10;
                transform: translateX(20px);
            }
            #fc-floating-root {
                position: fixed;
                z-index: 105;
                user-select: none;
                touch-action: none;
                transition: opacity 0.22s ease, transform 0.22s ease;
            }
            #fc-floating-pill {
                width: 50px;
                height: 36px;
                border-radius: 999px;
                background: rgba(20, 22, 26, 0.94);
                border: 1px solid rgba(255, 255, 255, 0.14);
                box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
                display: flex;
                align-items: center;
                justify-content: center;
                cursor: grab;
                transition: transform 0.18s ease, box-shadow 0.18s ease;
            }
            #fc-floating-pill:active {
                cursor: grabbing;
                transform: scale(0.95);
            }
            #fc-arc-backdrop {
                position: fixed;
                inset: 0;
                z-index: 104;
                background: rgba(0, 0, 0, 0.18);
                backdrop-filter: blur(1px);
            }
            .fc-arc-item {
                position: fixed;
                z-index: 106;
                display: flex;
                align-items: center;
                gap: 10px;
                pointer-events: auto;
                cursor: pointer;
                transition: transform 0.22s cubic-bezier(0.22, 1.25, 0.36, 1), opacity 0.18s ease;
            }
            .fc-arc-circle {
                width: 44px;
                height: 44px;
                border-radius: 999px;
                display: flex;
                align-items: center;
                justify-content: center;
                color: #FFFFFF;
                box-shadow: 0 6px 18px rgba(0, 0, 0, 0.42);
                border: 1px solid rgba(255, 255, 255, 0.12);
                flex-shrink: 0;
                font-size: 16px;
            }
            .fc-arc-label {
                background: rgba(22, 24, 28, 0.95);
                color: #FFFFFF;
                font-size: 12px;
                font-weight: 500;
                padding: 5px 11px;
                border-radius: 999px;
                white-space: nowrap;
                box-shadow: 0 4px 14px rgba(0, 0, 0, 0.36);
                border: 1px solid rgba(255, 255, 255, 0.1);
            }
        `;
        document.head.appendChild(style);
    }

    function eyesSvg() {
        return `<svg width="24" height="14" viewBox="0 0 24 14" fill="none" aria-hidden="true">
            <rect x="2" y="1.5" width="7.5" height="11" rx="3.75" fill="#FFFFFF"/>
            <rect x="14.5" y="1.5" width="7.5" height="11" rx="3.75" fill="#FFFFFF"/>
            <circle cx="6.2" cy="7.2" r="1.6" fill="#14161A"/>
            <circle cx="18.7" cy="7.2" r="1.6" fill="#14161A"/>
        </svg>`;
    }

    function toast(msg) {
        if (typeof showToast === 'function') {
            showToast(msg);
            return;
        }
        const el = document.getElementById('fc-global-status');
        if (el) {
            el.textContent = msg;
            el.classList.remove('hidden');
        }
    }

    function setGlobalStatus(msg) {
        const el = document.getElementById('fc-global-status');
        if (!el) return;
        if (!msg) {
            el.classList.add('hidden');
            return;
        }
        el.textContent = msg;
        el.classList.remove('hidden');
    }

    function syncHeaderButtonState() {
        const btn = document.getElementById('fc-header-btn');
        if (!btn) return;
        if (capsuleCfg.enabled) {
            btn.classList.add('text-blue-500', 'dark:text-blue-400', 'bg-blue-500/10');
            btn.classList.remove('text-slate-500', 'dark:text-slate-400');
        } else {
            btn.classList.remove('text-blue-500', 'dark:text-blue-400', 'bg-blue-500/10');
            btn.classList.add('text-slate-500', 'dark:text-slate-400');
        }
    }

    function refreshPermissionUI() {
        // Notification permission
        const notifSub = document.getElementById('fc-perm-notif-sub');
        const notifBtn = document.getElementById('fc-perm-notif-btn');
        if (notifSub && notifBtn) {
            if (!('Notification' in window)) {
                notifSub.textContent = 'Not supported in this browser';
                notifBtn.textContent = 'N/A';
                notifBtn.disabled = true;
            } else {
                const p = Notification.permission;
                if (p === 'granted') {
                    notifSub.textContent = 'Granted';
                    notifBtn.textContent = 'Granted';
                    notifBtn.className = 'shrink-0 px-2.5 py-1.5 rounded-lg bg-emerald-500/20 text-emerald-300 text-[11px] font-medium';
                } else if (p === 'denied') {
                    notifSub.textContent = 'Blocked — enable in browser Settings';
                    notifBtn.textContent = 'Blocked';
                    notifBtn.className = 'shrink-0 px-2.5 py-1.5 rounded-lg bg-red-500/20 text-red-300 text-[11px] font-medium cursor-pointer';
                } else {
                    notifSub.textContent = 'Needed for task & capsule alerts';
                    notifBtn.textContent = 'Allow';
                    notifBtn.className = 'shrink-0 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-slate-100 text-[11px] font-medium cursor-pointer';
                }
            }
        }

        // Microphone permission
        const micSub = document.getElementById('fc-perm-mic-sub');
        const micBtn = document.getElementById('fc-perm-mic-btn');
        if (micSub && micBtn) {
            if (navigator.permissions && typeof navigator.permissions.query === 'function') {
                navigator.permissions.query({ name: 'microphone' }).then(res => {
                    micPermState = res.state;
                    applyMicBadge(micSub, micBtn, res.state);
                }).catch(() => applyMicBadge(micSub, micBtn, micPermState));
            } else {
                applyMicBadge(micSub, micBtn, micPermState);
            }
        }

        const inAppBtn = document.getElementById('fc-enable-inapp-btn');
        if (inAppBtn) {
            inAppBtn.textContent = capsuleCfg.enabled ? 'Hide In-App Capsule' : 'Enable In-App Capsule';
        }
    }

    function applyMicBadge(sub, btn, state) {
        if (state === 'granted') {
            sub.textContent = 'Granted for Talk voice shortcut';
            btn.textContent = 'Granted';
            btn.className = 'shrink-0 px-2.5 py-1.5 rounded-lg bg-emerald-500/20 text-emerald-300 text-[11px] font-medium';
        } else if (state === 'denied') {
            sub.textContent = 'Blocked — allow in browser Settings';
            btn.textContent = 'Blocked';
            btn.className = 'shrink-0 px-2.5 py-1.5 rounded-lg bg-red-500/20 text-red-300 text-[11px] font-medium';
        } else {
            sub.textContent = 'Optional for voice prompts';
            btn.textContent = 'Allow';
            btn.className = 'shrink-0 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-slate-100 text-[11px] font-medium cursor-pointer';
        }
    }

    function syncModalControls() {
        const alwaysDot = document.getElementById('fc-always-dot');
        if (alwaysDot) alwaysDot.style.opacity = capsuleCfg.always_visible ? '1' : '0';

        const opSlider = document.getElementById('fc-opacity-slider');
        const opLabel = document.getElementById('fc-opacity-label');
        if (opSlider) opSlider.value = String(capsuleCfg.idle_opacity);
        if (opLabel) opLabel.textContent = `${Math.round(capsuleCfg.idle_opacity * 100)}%`;

        const szSlider = document.getElementById('fc-size-slider');
        const szLabel = document.getElementById('fc-size-label');
        if (szSlider) szSlider.value = String(capsuleCfg.card_size);
        if (szLabel) szLabel.textContent = cardSizeLabel(capsuleCfg.card_size);

        setSwitch('fc-toggle-autohide', 'fc-switch-autohide', capsuleCfg.auto_hide_edge);
        setSwitch('fc-toggle-fullscreen', 'fc-switch-fullscreen', capsuleCfg.hide_in_fullscreen);
        setSwitch('fc-toggle-qs', 'fc-switch-qs', capsuleCfg.quick_settings_enabled);

        const scList = document.getElementById('fc-shortcuts-list');
        if (scList) {
            scList.innerHTML = ALL_SHORTCUTS.map(item => {
                const active = capsuleCfg.shortcuts.includes(item.key);
                const cls = active
                    ? 'bg-blue-500 text-white border-blue-500'
                    : 'bg-white/[0.04] text-slate-300 border-white/10 hover:bg-white/[0.08]';
                return `<button type="button" onclick="toggleCapsuleShortcutOption('${item.key}')"
                    class="px-2.5 py-1 rounded-full border text-[11px] font-medium cursor-pointer transition-colors ${cls}">
                    <i class="fas ${item.icon} mr-1 text-[10px]"></i>${item.label}
                </button>`;
            }).join('');
        }

        refreshPermissionUI();
        syncHeaderButtonState();
    }

    function setSwitch(inputId, visualId, checked) {
        const inp = document.getElementById(inputId);
        const vis = document.getElementById(visualId);
        if (inp) inp.checked = Boolean(checked);
        if (vis) vis.classList.toggle('on', Boolean(checked));
    }

    // ---- Modal Controls -----------------------------------------------------

    window.openFloatingCapsuleModal = function () {
        injectStyles();
        const modal = document.getElementById('floating-capsule-modal');
        if (!modal) return;
        syncModalControls();
        modal.classList.remove('hidden');
    };

    window.closeFloatingCapsuleModal = function () {
        const modal = document.getElementById('floating-capsule-modal');
        if (modal) modal.classList.add('hidden');
    };

    window.toggleCapsuleShortcutsDrawer = function () {
        const drawer = document.getElementById('fc-shortcuts-drawer');
        const chev = document.getElementById('fc-shortcuts-chevron');
        if (!drawer) return;
        const open = drawer.classList.toggle('hidden') === false;
        if (chev) chev.style.transform = open ? 'rotate(90deg)' : '';
    };

    window.openGlobalOverlayPermission = function () {
        capsuleCfg.permission_ack = true;
        saveLocalConfig();
        const isAndroid = /Android/i.test(navigator.userAgent || '');
        const deepLink = 'cowagent://capsule/permissions';
        setGlobalStatus(
            isAndroid
                ? 'Opening CowAgent Companion permission screen. Once you turn ON "Display over other apps" in Android Settings and return, the global capsule starts automatically over every screen. If the app is not installed yet, download the Companion source ZIP below and build it in Android Studio.'
                : 'Global floating over the home screen & other apps requires the Android Companion app (SYSTEM_ALERT_WINDOW). Browsers cannot draw outside the app window. Download the Companion source ZIP below for Android, or use the In-App Capsule right now.',
        );
        if (isAndroid) {
            try {
                window.location.href = deepLink;
            } catch (_e) { /* ignored */ }
        }
    };

    window.downloadCompanionSourceZip = function (btn) {
        const origHtml = btn ? btn.innerHTML : '';
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1 text-[10px]"></i>Preparing ZIP...';
        }
        setGlobalStatus('Preparing android-companion source ZIP...');
        fetch('/api/companion/download', { cache: 'no-store' })
            .then(async (res) => {
                if (!res.ok) {
                    const txt = await res.text().catch(() => '');
                    throw new Error(`HTTP ${res.status}${txt ? `: ${txt.slice(0, 120)}` : ''}`);
                }
                const blob = await res.blob();
                if (!blob || blob.size < 1000) {
                    throw new Error('Downloaded archive was empty.');
                }
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = 'cowagent-android-companion.zip';
                a.rel = 'noopener';
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 15000);
                setGlobalStatus(`Download started (${Math.round(blob.size / 1024)} KB). Extract cowagent-android-companion.zip and open android-companion/ in Android Studio.`);
            })
            .catch((err) => {
                setGlobalStatus(`Download failed (${err && err.message ? err.message : 'network error'}). Try opening /api/companion/download directly in Chrome.`);
            })
            .finally(() => {
                if (btn) {
                    btn.disabled = false;
                    btn.innerHTML = origHtml;
                }
            });
    };

    window.openAssistantDeepLink = function () {
        const isAndroid = /Android/i.test(navigator.userAgent || '');
        if (isAndroid) {
            setGlobalStatus('Opening Default Digital Assistant settings via CowAgent Companion...');
            try {
                window.location.href = 'cowagent://capsule/assistant';
            } catch (_e) { /* ignored */ }
        } else {
            setGlobalStatus('On Android, open Settings → Apps → Default apps → Digital assistant app and select CowAgent Companion.');
        }
    };

    window.requestCapsuleNotifPermission = function () {
        if (!('Notification' in window)) return;
        Notification.requestPermission()
            .then(() => refreshPermissionUI())
            .catch(() => refreshPermissionUI());
    };

    window.requestCapsuleMicPermission = function () {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            setGlobalStatus('Microphone API is unavailable in this browser.');
            return;
        }
        navigator.mediaDevices.getUserMedia({ audio: true })
            .then(stream => {
                stream.getTracks().forEach(t => t.stop());
                micPermState = 'granted';
                refreshPermissionUI();
            })
            .catch(() => {
                micPermState = 'denied';
                refreshPermissionUI();
            });
    };

    window.toggleInAppCapsuleFromModal = function () {
        capsuleCfg.enabled = !capsuleCfg.enabled;
        capsuleCfg.permission_ack = true;
        saveLocalConfig();
        pushPrefsToServer({ enabled: capsuleCfg.enabled });
        isArcOpen = false;
        closeArcMenu();
        renderFloatingCapsule();
        syncModalControls();
        if (capsuleCfg.enabled) {
            window.closeFloatingCapsuleModal();
            toast('Floating capsule enabled inside CowAgent.');
        } else {
            toast('Floating capsule hidden.');
        }
    };

    window.toggleCapsuleSetting = function (key) {
        const next = !capsuleCfg[key];
        capsuleCfg[key] = next;
        saveLocalConfig();
        pushPrefsToServer({ [key]: next });
        syncModalControls();
        renderFloatingCapsule();
    };

    window.setCapsuleBool = function (key, value) {
        capsuleCfg[key] = Boolean(value);
        saveLocalConfig();
        pushPrefsToServer({ [key]: Boolean(value) });
        isEdgeIdle = false;
        syncModalControls();
        renderFloatingCapsule();
    };

    window.previewCapsuleOpacity = function (val) {
        const n = clamp(Number(val), 0.25, 1.0, 0.40);
        const lbl = document.getElementById('fc-opacity-label');
        if (lbl) lbl.textContent = `${Math.round(n * 100)}%`;
        const root = document.getElementById('fc-floating-root');
        if (root && !isArcOpen) root.style.opacity = String(n);
    };

    window.previewCapsuleSize = function (val) {
        const n = clamp(Number(val), 0.75, 1.35, 1.0);
        const lbl = document.getElementById('fc-size-label');
        if (lbl) lbl.textContent = cardSizeLabel(n);
        const pill = document.getElementById('fc-floating-pill');
        if (pill) pill.style.transform = `scale(${n})`;
    };

    window.setCapsuleNumeric = function (key, val) {
        capsuleCfg = normalizeCfg(Object.assign({}, capsuleCfg, { [key]: val }));
        saveLocalConfig();
        pushPrefsToServer({ [key]: capsuleCfg[key] });
        syncModalControls();
        renderFloatingCapsule();
    };

    window.toggleCapsuleShortcutOption = function (key) {
        const norm = normalizeShortcutKey(key);
        const next = capsuleCfg.shortcuts.slice();
        const idx = next.indexOf(norm);
        if (idx >= 0) {
            if (next.length > 1) next.splice(idx, 1);
        } else {
            if (next.length >= 6) next.shift();
            next.push(norm);
        }
        capsuleCfg.shortcuts = next;
        saveLocalConfig();
        pushPrefsToServer({ shortcuts: next });
        syncModalControls();
    };

    window.resetFloatingCapsulePosition = function () {
        capsuleCfg.last_x_ratio = 0.0;
        capsuleCfg.last_y_ratio = 0.28;
        capsuleCfg.auto_hide_edge = false;
        saveLocalConfig();
        pushPrefsToServer({ last_x_ratio: 0.0, last_y_ratio: 0.28, auto_hide_edge: false });
        isEdgeIdle = false;
        renderFloatingCapsule();
        syncModalControls();
        toast('Capsule position restored.');
    };

    // ---- Floating Capsule Pill + Curved Vertical Arc Menu -------------------

    function isDockedLeft() {
        return capsuleCfg.last_x_ratio <= 0.5;
    }

    function computePillPosition() {
        const vw = window.innerWidth || 390;
        const vh = window.innerHeight || 844;
        const pillW = Math.round(50 * capsuleCfg.card_size);
        const pillH = Math.round(36 * capsuleCfg.card_size);
        const edgeMargin = 8;
        const leftDocked = isDockedLeft();
        let x = leftDocked ? edgeMargin : vw - pillW - edgeMargin;
        if (capsuleCfg.auto_hide_edge && isEdgeIdle && !isArcOpen && !isDragging) {
            x = leftDocked ? -Math.round(pillW * 0.45) : vw - Math.round(pillW * 0.55);
        }
        const y = Math.round(clamp(capsuleCfg.last_y_ratio * vh, 64, vh - pillH - 24, vh * 0.28));
        return { x, y, vw, vh, pillW, pillH, leftDocked };
    }

    function scheduleEdgeAutoHide() {
        clearTimeout(edgeIdleTimer);
        if (!capsuleCfg.auto_hide_edge || isArcOpen || isDragging) return;
        edgeIdleTimer = setTimeout(() => {
            if (!isArcOpen && !isDragging && capsuleCfg.auto_hide_edge) {
                isEdgeIdle = true;
                applyPillStyle();
            }
        }, 2600);
    }

    function applyPillStyle() {
        const root = document.getElementById('fc-floating-root');
        const pill = document.getElementById('fc-floating-pill');
        if (!root || !pill) return;
        const pos = computePillPosition();
        root.style.left = `${pos.x}px`;
        root.style.top = `${pos.y}px`;
        root.style.opacity = isArcOpen || isDragging ? '1' : String(capsuleCfg.idle_opacity);
        pill.style.transform = `scale(${capsuleCfg.card_size})`;
    }

    function renderFloatingCapsule() {
        injectStyles();
        syncHeaderButtonState();
        const existing = document.getElementById('fc-floating-root');
        const fullscreenHidden = capsuleCfg.hide_in_fullscreen && Boolean(document.fullscreenElement);
        if (!capsuleCfg.enabled || fullscreenHidden) {
            closeArcMenu();
            if (existing) existing.remove();
            return;
        }

        let root = existing;
        if (!root) {
            root = document.createElement('div');
            root.id = 'fc-floating-root';
            const pill = document.createElement('button');
            pill.id = 'fc-floating-pill';
            pill.type = 'button';
            pill.setAttribute('aria-label', 'CowAgent floating capsule');
            pill.innerHTML = eyesSvg();
            root.appendChild(pill);
            document.body.appendChild(root);
            attachDragAndTapHandlers(pill, root);
        }

        applyPillStyle();
        scheduleEdgeAutoHide();
    }

    function attachDragAndTapHandlers(pill, root) {
        let startX = 0;
        let startY = 0;
        let origLeft = 0;
        let origTop = 0;

        pill.addEventListener('pointerdown', (e) => {
            isDragging = true;
            dragMoved = false;
            isEdgeIdle = false;
            clearTimeout(edgeIdleTimer);
            startX = e.clientX;
            startY = e.clientY;
            const rect = root.getBoundingClientRect();
            origLeft = rect.left;
            origTop = rect.top;
            root.style.opacity = '1';
            root.style.transition = 'none';
            pill.setPointerCapture(e.pointerId);
        });

        pill.addEventListener('pointermove', (e) => {
            if (!isDragging) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (Math.hypot(dx, dy) > 6) {
                dragMoved = true;
                if (isArcOpen) closeArcMenu();
            }
            const vw = window.innerWidth || 390;
            const vh = window.innerHeight || 844;
            const nextX = clamp(origLeft + dx, 0, vw - 50, 8);
            const nextY = clamp(origTop + dy, 58, vh - 56, 200);
            root.style.left = `${nextX}px`;
            root.style.top = `${nextY}px`;
        });

        const endDrag = (e) => {
            if (!isDragging) return;
            isDragging = false;
            root.style.transition = 'opacity 0.22s ease, left 0.22s ease, top 0.22s ease';
            try { pill.releasePointerCapture(e.pointerId); } catch (_err) { /* ignore */ }

            if (dragMoved) {
                const rect = root.getBoundingClientRect();
                const vw = window.innerWidth || 390;
                const vh = window.innerHeight || 844;
                const dockLeft = rect.left + rect.width / 2 < vw / 2;
                capsuleCfg.last_x_ratio = dockLeft ? 0.0 : 1.0;
                capsuleCfg.last_y_ratio = Number(clamp((rect.top + rect.height / 2) / vh, 0.10, 0.88, 0.28).toFixed(3));
                saveLocalConfig();
                pushPrefsToServer({
                    last_x_ratio: capsuleCfg.last_x_ratio,
                    last_y_ratio: capsuleCfg.last_y_ratio,
                });
                applyPillStyle();
                scheduleEdgeAutoHide();
            } else {
                toggleArcMenu();
            }
        };

        pill.addEventListener('pointerup', endDrag);
        pill.addEventListener('pointercancel', endDrag);
    }

    function toggleArcMenu() {
        if (isArcOpen) closeArcMenu();
        else openArcMenu();
    }

    function closeArcMenu() {
        isArcOpen = false;
        const backdrop = document.getElementById('fc-arc-backdrop');
        if (backdrop) backdrop.remove();
        document.querySelectorAll('.fc-arc-item').forEach(el => el.remove());
        applyPillStyle();
        scheduleEdgeAutoHide();
    }

    function openArcMenu() {
        closeArcMenu();
        isArcOpen = true;
        isEdgeIdle = false;
        clearTimeout(edgeIdleTimer);
        applyPillStyle();

        const pos = computePillPosition();
        const centerY = pos.y + pos.pillH / 2;
        const backdrop = document.createElement('div');
        backdrop.id = 'fc-arc-backdrop';
        backdrop.onclick = closeArcMenu;
        document.body.appendChild(backdrop);

        const activeItems = capsuleCfg.shortcuts
            .map(key => ALL_SHORTCUTS.find(s => s.key === key))
            .filter(Boolean)
            .slice(0, 6);
        const items = activeItems.length ? activeItems : ALL_SHORTCUTS.slice(0, 5);
        const count = items.length;
        const radius = Math.min(138, Math.max(108, Math.round(pos.vw * 0.30)));
        const startDeg = -76;
        const endDeg = 76;

        items.forEach((item, idx) => {
            const frac = count > 1 ? idx / (count - 1) : 0.5;
            const deg = startDeg + (endDeg - startDeg) * frac;
            const rad = (deg * Math.PI) / 180;
            const dx = Math.cos(rad) * radius;
            const dy = Math.sin(rad) * radius;

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'fc-arc-item';
            const circleBg = item.primary ? '#3B82F6' : 'rgba(22, 24, 28, 0.96)';
            const labelHtml = `<span class="fc-arc-label">${item.label}</span>`;
            const circleHtml = `<span class="fc-arc-circle" style="background:${circleBg}"><i class="fas ${item.icon}"></i></span>`;
            btn.innerHTML = pos.leftDocked ? (circleHtml + labelHtml) : (labelHtml + circleHtml);

            // Position relative to docked edge pill
            const targetY = clamp(centerY + dy - 22, 62, pos.vh - 58, centerY);
            if (pos.leftDocked) {
                const targetX = clamp(pos.x + pos.pillW + dx * 0.72 - 12, 54, pos.vw - 180, 96);
                btn.style.left = `${Math.round(targetX)}px`;
            } else {
                const rightOffset = clamp((pos.vw - pos.x) + dx * 0.72 - 12, 54, pos.vw - 180, 96);
                btn.style.right = `${Math.round(rightOffset)}px`;
            }
            btn.style.top = `${Math.round(targetY)}px`;
            btn.style.opacity = '0';
            btn.style.transform = `translateX(${pos.leftDocked ? -18 : 18}px) scale(0.86)`;
            btn.onclick = (e) => {
                e.stopPropagation();
                closeArcMenu();
                handleArcAction(item.key);
            };
            document.body.appendChild(btn);

            requestAnimationFrame(() => {
                btn.style.opacity = '1';
                btn.style.transform = 'translateX(0) scale(1)';
            });
        });
    }

    function handleArcAction(key) {
        switch (key) {
            case 'ask_screen':
                if (typeof navigateTo === 'function') navigateTo('chat');
                setTimeout(() => {
                    const input = document.getElementById('msg-input') || document.getElementById('chat-input');
                    if (input) {
                        input.value = input.value || 'What is on this screen? ';
                        input.focus();
                    }
                }, 120);
                break;
            case 'voice':
                if (typeof navigateTo === 'function') navigateTo('chat');
                setTimeout(() => {
                    const micBtn = document.getElementById('mic-btn');
                    if (micBtn) {
                        micBtn.click();
                    } else {
                        const input = document.getElementById('chat-input') || document.getElementById('msg-input');
                        if (input) input.focus();
                    }
                }, 140);
                break;
            case 'ask':
                if (typeof navigateTo === 'function') navigateTo('chat');
                setTimeout(() => {
                    const input = document.getElementById('msg-input') || document.getElementById('chat-input');
                    if (input) input.focus();
                }, 120);
                break;
            case 'tasks':
                if (typeof navigateTo === 'function') navigateTo('tasks');
                break;
            case 'hide':
                capsuleCfg.enabled = false;
                saveLocalConfig();
                pushPrefsToServer({ enabled: false });
                renderFloatingCapsule();
                syncModalControls();
                toast('Capsule hidden. Tap the capsule icon in the header or menu to restore.');
                break;
            case 'models':
                if (typeof navigateTo === 'function') navigateTo('config');
                break;
            case 'mcp':
                fetch('/api/mcp/reconnect', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{}',
                }).then(() => toast('MCP reconnect triggered.')).catch(() => {});
                break;
            case 'speed':
                window.openFloatingCapsuleModal();
                break;
            case 'history':
                if (typeof toggleSessionPanel === 'function') toggleSessionPanel();
                break;
            default:
                window.openFloatingCapsuleModal();
        }
    }

    // ---- Boot ---------------------------------------------------------------

    function init() {
        injectStyles();
        syncModalControls();
        renderFloatingCapsule();
        hydrateFromServer();

        window.addEventListener('resize', () => {
            if (isArcOpen) openArcMenu();
            else applyPillStyle();
        });
        document.addEventListener('fullscreenchange', () => {
            renderFloatingCapsule();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
