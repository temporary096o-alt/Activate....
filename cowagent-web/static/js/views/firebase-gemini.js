/* Isolated Firebase Gemini (Firebase AI Logic) Provider View
   Completely separate from CowAgent's existing AI providers, models, and routing.
   Connects strictly to /api/firebase-gemini/*. */

let _fbgSnapshot = null;
let _fbgCurrentTab = 'models';
let _fbgStreamController = null;
let _fbgBackupFlagCache = false;
let _fbgBackupFlagFetched = false;

function _fbgEsc(v) {
    return typeof escapeHtml === 'function'
        ? escapeHtml(String(v == null ? '' : v))
        : String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
}

function _fbgFmtNum(n) {
    const v = Number(n || 0);
    return Number.isFinite(v) ? v.toLocaleString() : '0';
}

function _fbgToast(msg, kind) {
    const el = document.getElementById('fbg-toast');
    if (!el) return;
    const cls = kind === 'error'
        ? 'bg-red-50 text-red-800 border-red-300 dark:bg-red-950/40 dark:text-red-200 dark:border-red-800'
        : kind === 'warn'
            ? 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-950/40 dark:text-amber-200 dark:border-amber-800'
            : 'bg-emerald-50 text-emerald-800 border-emerald-300 dark:bg-emerald-950/40 dark:text-emerald-200 dark:border-emerald-800';
    el.className = 'rounded-lg px-3.5 py-2.5 text-xs sm:text-sm font-medium border ' + cls;
    el.textContent = msg;
    el.classList.remove('hidden');
}

function _fbgConnBadgeMeta(status) {
    const map = {
        ready: {
            label: 'Connected',
            cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200',
        },
        service_disabled: {
            label: 'API Disabled (403)',
            cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
        },
        quota_exhausted: {
            label: 'Quota Exhausted',
            cls: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
        },
        not_configured: {
            label: 'Not Configured',
            cls: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
        },
        error: {
            label: 'Error',
            cls: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
        },
        untested: {
            label: 'Untested',
            cls: 'bg-slate-100 text-slate-700 dark:bg-white/10 dark:text-slate-300',
        },
    };
    return map[status] || map.untested;
}

function _fbgFreeTierBadge(status) {
    if (status === 'free') {
        return '<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200 whitespace-nowrap">Free Tier</span>';
    }
    if (status === 'preview') {
        return '<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200 whitespace-nowrap">Preview</span>';
    }
    return '<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300 whitespace-nowrap">Paid Only</span>';
}

function _fbgTestBadge(status, latencyMs) {
    const map = {
        working: ['Working' + (latencyMs ? ' (' + latencyMs + 'ms)' : ''), 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'],
        service_disabled: ['API Disabled (403)', 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200'],
        quota_exhausted: ['Quota Exhausted', 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200'],
        paid_required: ['Paid Only (Blocked)', 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'],
        unavailable: ['Unavailable', 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-200'],
        error: ['Error', 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200'],
        untested: ['Untested', 'bg-slate-100 text-slate-600 dark:bg-white/10 dark:text-slate-300'],
    };
    const pair = map[status] || map.untested;
    return '<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium whitespace-nowrap ' + pair[1] + '">' + _fbgEsc(pair[0]) + '</span>';
}

function switchFirebaseGeminiTab(tab) {
    const allowed = ['models', 'chat', 'settings'];
    _fbgCurrentTab = allowed.includes(tab) ? tab : 'models';
    document.querySelectorAll('.fbg-tab-btn').forEach(function (btn) {
        const active = btn.dataset.tab === _fbgCurrentTab;
        btn.classList.toggle('border-primary-500', active);
        btn.classList.toggle('text-primary-600', active);
        btn.classList.toggle('dark:text-primary-400', active);
        btn.classList.toggle('border-transparent', !active);
        btn.classList.toggle('text-slate-600', !active);
        btn.classList.toggle('dark:text-slate-400', !active);
    });
    document.querySelectorAll('.fbg-panel').forEach(function (panel) {
        panel.classList.toggle('hidden', panel.id !== 'fbg-panel-' + _fbgCurrentTab);
    });
    if (typeof routeNoteTab === 'function' && currentView === 'firebase-gemini') {
        routeNoteTab('firebase-gemini', _fbgCurrentTab);
    }
}

async function loadFirebaseGeminiView(showFeedback) {
    try {
        const res = await fetch('/api/firebase-gemini/status', { cache: 'no-store' });
        const data = await res.json();
        if (data.status !== 'success') throw new Error(data.message || 'Failed to load Firebase Gemini status');
        _fbgSnapshot = data;
        _fbgBackupFlagCache = data.useAsBackup === true;
        _fbgBackupFlagFetched = true;
        _renderFirebaseGeminiAll();
        if (showFeedback) _fbgToast('Firebase Gemini status refreshed.', 'ok');
    } catch (err) {
        _fbgToast('Unable to load Firebase Gemini provider: ' + (err.message || err), 'error');
    }
}

function _renderFirebaseGeminiAll() {
    if (!_fbgSnapshot) return;
    const s = _fbgSnapshot;
    const conn = s.connection || {};
    const q = s.quota || {};
    const models = Array.isArray(s.models) ? s.models : [];

    // Connection badge
    const badge = document.getElementById('fbg-conn-badge');
    const badgeText = document.getElementById('fbg-conn-badge-text');
    if (badge && badgeText) {
        const meta = _fbgConnBadgeMeta(conn.status);
        badge.className = 'inline-flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded whitespace-nowrap ' + meta.cls;
        badgeText.textContent = meta.label;
    }

    // Alert banner (honest status when API disabled or quota exhausted)
    const banner = document.getElementById('fbg-alert-banner');
    const alertIcon = document.getElementById('fbg-alert-icon');
    const alertTitle = document.getElementById('fbg-alert-title');
    const alertBody = document.getElementById('fbg-alert-body');
    const alertActions = document.getElementById('fbg-alert-actions');
    if (banner && alertTitle && alertBody && alertActions) {
        if (conn.status === 'service_disabled') {
            banner.className = 'rounded-xl border px-4 py-3 text-xs sm:text-sm bg-amber-50 border-amber-300 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-100';
            if (alertIcon) alertIcon.className = 'fas fa-triangle-exclamation mt-0.5 flex-shrink-0 text-amber-600 dark:text-amber-400';
            alertTitle.textContent = 'Firebase AI Logic API is not enabled on this project yet (HTTP 403)';
            alertBody.textContent = conn.message || 'Enable Firebase AI Logic (Gemini Developer API, Spark no-cost tier) in the Firebase Console, then click Refresh & Test Free Models.';
            const consoleUrl = s.project && s.project.consoleAiLogicUrl;
            const actions = [];
            if (consoleUrl) {
                actions.push('<a href="' + _fbgEsc(consoleUrl) + '" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600 hover:bg-amber-700 text-white"><i class="fas fa-arrow-up-right-from-square text-[10px]"></i>Enable in Firebase Console</a>');
            }
            actions.push('<button type="button" onclick="switchFirebaseGeminiTab(\'settings\')" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white/80 dark:bg-white/10 border border-amber-400/60 text-amber-900 dark:text-amber-100 hover:bg-white cursor-pointer"><i class="fas fa-file-import text-[10px]"></i>Import Another Spark Config JSON</button>');
            alertActions.innerHTML = actions.join('');
            banner.classList.remove('hidden');
        } else if (q.quotaExhausted || conn.status === 'quota_exhausted') {
            banner.className = 'rounded-xl border px-4 py-3 text-xs sm:text-sm bg-red-50 border-red-300 text-red-900 dark:bg-red-950/40 dark:border-red-800 dark:text-red-100';
            if (alertIcon) alertIcon.className = 'fas fa-ban mt-0.5 flex-shrink-0 text-red-600 dark:text-red-400';
            alertTitle.textContent = 'Firebase Gemini free-tier quota limit reached — requests stopped';
            alertBody.textContent = q.quotaMessage || 'Quota resets automatically (daily limits reset midnight Pacific).';
            alertActions.innerHTML = '<button type="button" onclick="resetFirebaseQuota()" class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600 hover:bg-red-700 text-white cursor-pointer">Reset Soft Counter</button>';
            banner.classList.remove('hidden');
        } else if (!s.configured) {
            banner.className = 'rounded-xl border px-4 py-3 text-xs sm:text-sm bg-slate-100 border-slate-300 text-slate-800 dark:bg-slate-800/70 dark:border-slate-700 dark:text-slate-100';
            alertTitle.textContent = 'Firebase configuration not found';
            alertBody.textContent = conn.message || 'Add firebase-applet-config.json to connect Firebase AI Logic.';
            alertActions.innerHTML = '';
            banner.classList.remove('hidden');
        } else {
            banner.classList.add('hidden');
        }
    }

    // Backup toggle
    const toggle = document.getElementById('fbg-backup-toggle');
    if (toggle) toggle.checked = s.useAsBackup === true;

    // Model selector
    const modelSel = document.getElementById('fbg-model-select');
    const selectedDef = models.find(function (m) { return m.id === s.selectedModel; }) || models[0];
    if (modelSel) {
        modelSel.innerHTML = models.map(function (m) {
            const label = m.displayName + ' (' + m.id + ')' + (m.selectable ? '' : ' [Paid Only - Locked]');
            return '<option value="' + _fbgEsc(m.id) + '"' + (m.id === s.selectedModel ? ' selected' : '') + (m.selectable ? '' : ' disabled') + '>' + _fbgEsc(label) + '</option>';
        }).join('');
    }

    // Thinking level selector
    const thinkSel = document.getElementById('fbg-thinking-select');
    if (thinkSel && selectedDef) {
        const levels = selectedDef.supportedThinkingLevels && selectedDef.supportedThinkingLevels.length
            ? selectedDef.supportedThinkingLevels
            : ['low'];
        thinkSel.innerHTML = levels.map(function (lvl) {
            return '<option value="' + _fbgEsc(lvl) + '"' + (lvl === s.thinkingLevel ? ' selected' : '') + '>' + _fbgEsc(lvl.charAt(0).toUpperCase() + lvl.slice(1)) + '</option>';
        }).join('');
        thinkSel.disabled = !(selectedDef.supportedThinkingLevels && selectedDef.supportedThinkingLevels.length);
    }

    // Response Mode pills (Fast / Balanced / Deep mapped to this model's valid levels)
    const modeLevels = _fbgResolveModeLevels(selectedDef);
    const activeMode = _fbgDetectActiveMode(s.thinkingLevel, modeLevels);
    document.querySelectorAll('.fbg-mode-btn').forEach(function (btn) {
        const mode = btn.dataset.mode;
        const targetLevel = modeLevels[mode];
        const isActive = mode === activeMode;
        const supported = Boolean(selectedDef && selectedDef.supportedThinkingLevels && selectedDef.supportedThinkingLevels.length && targetLevel);
        btn.disabled = !supported;
        btn.classList.toggle('bg-primary-500', isActive && supported);
        btn.classList.toggle('text-white', isActive && supported);
        btn.classList.toggle('border-primary-500', isActive && supported);
        btn.classList.toggle('border-slate-200', !(isActive && supported));
        btn.classList.toggle('dark:border-white/15', !(isActive && supported));
        btn.classList.toggle('text-slate-600', !(isActive && supported));
        btn.classList.toggle('dark:text-slate-300', !(isActive && supported));
        btn.classList.toggle('opacity-50', !supported);
        btn.classList.toggle('cursor-not-allowed', !supported);
        btn.title = supported ? ('Set thinking level to ' + targetLevel) : 'Thinking level not configurable on this model';
    });
    const modeHintEl = document.getElementById('fbg-mode-hint');
    if (modeHintEl) {
        if (selectedDef && selectedDef.supportedThinkingLevels && selectedDef.supportedThinkingLevels.length) {
            modeHintEl.textContent = 'Thinking: ' + (s.thinkingLevel || modeLevels.balanced) + ' · Fastest on lite models';
        } else {
            modeHintEl.textContent = 'Default model speed';
        }
    }

    const noteEl = document.getElementById('fbg-selected-model-note');
    if (noteEl && selectedDef) noteEl.textContent = selectedDef.notes || '';

    const chatActiveLabel = document.getElementById('fbg-chat-active-label');
    if (chatActiveLabel) {
        chatActiveLabel.textContent = 'Model: ' + (s.selectedModel || '—') + ' · Thinking: ' + (s.thinkingLevel || 'default') + ' · Isolated Firebase AI Logic stream';
    }

    // Quota card
    const cap = Math.max(1, Number(s.dailyRequestCap || 100));
    const used = Number(q.requestsToday || 0);
    const pct = Math.min(100, Math.round((used / cap) * 100));
    const elUsed = document.getElementById('fbg-quota-used');
    const elCapLabel = document.getElementById('fbg-quota-cap-label');
    const elBar = document.getElementById('fbg-quota-bar');
    const elTag = document.getElementById('fbg-quota-status-tag');
    const elTokIn = document.getElementById('fbg-tokens-in');
    const elTokOut = document.getElementById('fbg-tokens-out');
    const elTotal = document.getElementById('fbg-quota-total-label');
    if (elUsed) elUsed.textContent = _fbgFmtNum(used);
    if (elCapLabel) elCapLabel.textContent = '/ ' + _fbgFmtNum(cap) + ' req today';
    if (elBar) {
        elBar.style.width = pct + '%';
        elBar.className = 'h-full transition-all duration-200 ' + (q.quotaExhausted || pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-primary-500');
    }
    if (elTag) {
        if (q.quotaExhausted) {
            elTag.textContent = 'STOPPED';
            elTag.className = 'text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300';
        } else {
            elTag.textContent = 'OK';
            elTag.className = 'text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300';
        }
    }
    if (elTokIn) elTokIn.textContent = _fbgFmtNum(q.inputTokensToday);
    if (elTokOut) elTokOut.textContent = _fbgFmtNum(q.outputTokensToday);
    if (elTotal) elTotal.textContent = 'Total: ' + _fbgFmtNum(q.requestsTotal) + ' req · Resets midnight PT';

    // Models table
    const tbody = document.getElementById('fbg-models-tbody');
    const summaryEl = document.getElementById('fbg-models-summary');
    const workingCount = models.filter(function (m) { return m.testStatus === 'working'; }).length;
    const testedCount = models.filter(function (m) { return m.testStatus && m.testStatus !== 'untested'; }).length;
    if (summaryEl) summaryEl.textContent = workingCount + ' working / ' + testedCount + ' tested';

    if (tbody) {
        tbody.innerHTML = models.map(function (m) {
            const isSelected = m.id === s.selectedModel;
            const errHint = m.test && m.test.errorMessage
                ? '<div class="text-[11px] text-slate-500 dark:text-slate-400 mt-1 max-w-md break-words">' + _fbgEsc(m.test.errorMessage.slice(0, 180)) + '</div>'
                : (m.notes ? '<div class="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5 max-w-md">' + _fbgEsc(m.notes) + '</div>' : '');
            const usageTxt = (m.usage && m.usage.requests)
                ? _fbgFmtNum(m.usage.requests) + ' req · ' + _fbgFmtNum((m.usage.inputTokens || 0) + (m.usage.outputTokens || 0)) + ' tok'
                : '0 req';
            const selectBtn = m.selectable
                ? (isSelected
                    ? '<span class="inline-flex items-center px-2.5 py-1 rounded text-[11px] font-semibold bg-primary-500 text-white whitespace-nowrap">Active in Main Chat</span>'
                    : '<button type="button" onclick="saveFirebaseSelectedModel(\'' + _fbgEsc(m.id) + '\')" class="px-2.5 py-1 rounded text-[11px] font-medium border border-slate-200 dark:border-white/15 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/5 cursor-pointer whitespace-nowrap">Use in Main Chat</button>')
                : '<span class="text-[11px] text-slate-400">Locked</span>';
            const testBtn = m.selectable
                ? '<button type="button" onclick="testSingleFirebaseGeminiModel(\'' + _fbgEsc(m.id) + '\')" class="px-2.5 py-1 rounded text-[11px] font-medium border border-slate-200 dark:border-white/15 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/5 cursor-pointer">Test</button>'
                : '';

            return '<tr class="' + (isSelected ? 'bg-primary-50/40 dark:bg-primary-900/10' : '') + '">'
                + '<td class="px-4 py-3 align-top">'
                +   '<div class="font-semibold text-slate-800 dark:text-slate-100">' + _fbgEsc(m.displayName) + '</div>'
                +   '<div class="font-mono text-[11px] text-slate-500 dark:text-slate-400">' + _fbgEsc(m.id) + '</div>'
                +   errHint
                + '</td>'
                + '<td class="px-4 py-3 align-top">' + _fbgFreeTierBadge(m.freeTierStatus) + '</td>'
                + '<td class="px-4 py-3 align-top">' + _fbgTestBadge(m.testStatus, m.test && m.test.latencyMs) + '</td>'
                + '<td class="px-4 py-3 align-top font-mono text-[11px] text-slate-600 dark:text-slate-300 whitespace-nowrap">' + _fbgEsc(usageTxt) + '</td>'
                + '<td class="px-4 py-3 align-top text-right"><div class="inline-flex items-center gap-1.5">' + testBtn + selectBtn + '</div></td>'
                + '</tr>';
        }).join('');
    }

    // Settings panel
    const proj = s.project;
    const pIdEl = document.getElementById('fbg-cfg-project-id');
    const authEl = document.getElementById('fbg-cfg-auth-domain');
    const appEl = document.getElementById('fbg-cfg-app-id');
    const linkWrap = document.getElementById('fbg-console-link-wrap');
    const linkEl = document.getElementById('fbg-console-link');
    const srcBadge = document.getElementById('fbg-cfg-source-badge');
    const resetBtn = document.getElementById('fbg-btn-reset-cfg');
    const isOverride = s.configSource === 'override';
    if (srcBadge) {
        srcBadge.textContent = isOverride ? 'Imported Override' : (s.configured ? 'Default Project' : 'Missing');
        srcBadge.className = 'inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide ' +
            (isOverride
                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
                : 'bg-slate-100 text-slate-700 dark:bg-white/10 dark:text-slate-300');
    }
    if (resetBtn) resetBtn.classList.toggle('hidden', !isOverride);
    if (pIdEl) pIdEl.textContent = proj ? proj.projectId : '—';
    if (authEl) authEl.textContent = proj ? (proj.authDomain || '—') : '—';
    if (appEl) appEl.textContent = proj ? (proj.appIdMasked || '—') : '—';
    if (linkWrap && linkEl) {
        if (proj && proj.consoleAiLogicUrl) {
            linkEl.href = proj.consoleAiLogicUrl;
            linkWrap.classList.remove('hidden');
        } else {
            linkWrap.classList.add('hidden');
        }
    }
    const capInput = document.getElementById('fbg-daily-cap');
    const sysInput = document.getElementById('fbg-system-instruction');
    if (capInput && document.activeElement !== capInput) capInput.value = String(s.dailyRequestCap || 100);
    if (sysInput && document.activeElement !== sysInput) sysInput.value = String(s.systemInstruction || '');

    // Errors list
    const errList = document.getElementById('fbg-errors-list');
    if (errList) {
        const errs = Array.isArray(s.recentErrors) ? s.recentErrors : [];
        if (!errs.length) {
            errList.innerHTML = '<p class="opacity-75">No errors recorded.</p>';
        } else {
            errList.innerHTML = errs.map(function (e) {
                const when = e.timestamp ? new Date(e.timestamp).toLocaleString() : '—';
                return '<div class="rounded-lg border border-slate-200 dark:border-white/10 px-3 py-2 bg-slate-50/70 dark:bg-white/[0.02]">'
                    + '<div class="flex items-center justify-between gap-2 text-[11px] mb-0.5">'
                    +   '<span class="font-mono font-semibold text-slate-700 dark:text-slate-200">' + _fbgEsc(e.modelId) + ' · ' + _fbgEsc(e.kind) + (e.httpStatus ? ' (' + e.httpStatus + ')' : '') + '</span>'
                    +   '<span class="opacity-70">' + _fbgEsc(when) + '</span>'
                    + '</div>'
                    + '<div class="text-slate-600 dark:text-slate-300 break-words">' + _fbgEsc(e.message) + '</div>'
                    + '</div>';
            }).join('');
        }
    }

    _renderFirebaseChatHistory();
}

function _renderFirebaseChatHistory() {
    const box = document.getElementById('fbg-chat-messages');
    if (!box || !_fbgSnapshot) return;
    const msgs = Array.isArray(_fbgSnapshot.chatHistory) ? _fbgSnapshot.chatHistory : [];
    if (!msgs.length) {
        box.innerHTML = '<div class="h-full flex flex-col items-center justify-center text-center text-slate-400 dark:text-slate-500 text-xs px-6">'
            + '<i class="fas fa-fire text-2xl text-amber-400/70 mb-2"></i>'
            + '<div class="font-medium text-slate-600 dark:text-slate-300">Isolated Backup Chat Ready</div>'
            + '<div class="mt-1 max-w-sm">Messages sent here go exclusively through Firebase AI Logic using free-tier eligible models. Your primary CowAgent chat and providers are never affected.</div>'
            + '</div>';
        return;
    }
    box.innerHTML = msgs.map(function (m) {
        const isUser = m.role === 'user';
        const usageMeta = (!isUser && m.usage)
            ? ' · ' + _fbgFmtNum((m.usage.inputTokens || 0) + (m.usage.outputTokens || 0)) + ' tok'
            : '';
        return '<div class="flex ' + (isUser ? 'justify-end' : 'justify-start') + '">'
            + '<div class="max-w-[82%] rounded-xl px-3.5 py-2.5 text-sm '
            +   (isUser
                ? 'bg-primary-500 text-white'
                : 'bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100')
            + '">'
            +   '<div class="whitespace-pre-wrap break-words">' + _fbgEsc(m.content) + '</div>'
            +   '<div class="text-[10px] mt-1 opacity-70 font-mono">' + _fbgEsc(m.modelId || '') + _fbgEsc(usageMeta) + '</div>'
            + '</div>'
            + '</div>';
    }).join('');
    box.scrollTop = box.scrollHeight;
}

async function _saveFirebaseSettings(patch, toastMsg) {
    try {
        const res = await fetch('/api/firebase-gemini/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
        });
        const data = await res.json();
        if (!res.ok || data.status !== 'success') throw new Error(data.message || 'Failed to update settings');
        _fbgSnapshot = data;
        _fbgBackupFlagCache = data.useAsBackup === true;
        _fbgBackupFlagFetched = true;
        _renderFirebaseGeminiAll();
        if (toastMsg) _fbgToast(toastMsg, 'ok');
    } catch (err) {
        _fbgToast(err.message || String(err), 'error');
        _renderFirebaseGeminiAll();
    }
}

function saveFirebaseBackupToggle(enabled) {
    _saveFirebaseSettings(
        { useAsBackup: Boolean(enabled) },
        enabled
            ? 'Backup mode ON: CowAgent will show a manual link here when an existing provider exhausts its quota. Auto-switching remains disabled.'
            : 'Backup mode OFF: Firebase Gemini will only run when you open it manually.',
    );
}

async function saveFirebaseSelectedModel(modelId) {
    let mainChatSynced = false;
    if (typeof sessionId !== 'undefined' && sessionId) {
        try {
            const res = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ provider: 'firebase-gemini', model: modelId }),
            });
            const data = await res.json();
            if (res.ok && data.status === 'success') {
                mainChatSynced = true;
                if (typeof refreshSessionSettings === 'function') {
                    refreshSessionSettings();
                }
            } else {
                _fbgToast(data.message || 'Unable to select Firebase Gemini model in Main Chat.', 'error');
                return;
            }
        } catch (err) {
            _fbgToast('Failed to update Main Chat model: ' + (err.message || err), 'error');
            return;
        }
    }
    await _saveFirebaseSettings(
        { selectedModel: modelId },
        mainChatSynced
            ? 'Selected "' + modelId + '" in Main Chat. Click "Open Main Chat →" to use it.'
            : 'Selected Firebase Gemini model: ' + modelId,
    );
}

function saveFirebaseThinkingLevel(level) {
    _saveFirebaseSettings({ thinkingLevel: level }, 'Updated thinking level to ' + level);
}

function _fbgResolveModeLevels(modelDef) {
    const levels = (modelDef && Array.isArray(modelDef.supportedThinkingLevels) && modelDef.supportedThinkingLevels.length)
        ? modelDef.supportedThinkingLevels
        : [];
    if (!levels.length) return { fast: null, balanced: null, deep: null };
    return {
        fast: levels[0],
        balanced: levels.includes('medium') ? 'medium' : levels[Math.floor((levels.length - 1) / 2)],
        deep: levels[levels.length - 1],
    };
}

function _fbgDetectActiveMode(currentLevel, modeLevels) {
    if (!currentLevel || !modeLevels) return '';
    if (currentLevel === modeLevels.fast) return 'fast';
    if (currentLevel === modeLevels.deep) return 'deep';
    if (currentLevel === modeLevels.balanced) return 'balanced';
    return '';
}

function setFirebaseResponseMode(mode) {
    if (!_fbgSnapshot) return;
    const models = Array.isArray(_fbgSnapshot.models) ? _fbgSnapshot.models : [];
    const selectedDef = models.find(function (m) { return m.id === _fbgSnapshot.selectedModel; }) || models[0];
    const modeLevels = _fbgResolveModeLevels(selectedDef);
    const targetLevel = modeLevels[mode];
    if (!targetLevel) {
        _fbgToast('This model uses a fixed thinking configuration.', 'warn');
        return;
    }
    const label = mode.charAt(0).toUpperCase() + mode.slice(1);
    _saveFirebaseSettings({ thinkingLevel: targetLevel }, 'Response mode set to ' + label + ' (' + targetLevel + ').');
}

function saveFirebaseAdvancedSettings() {
    const capEl = document.getElementById('fbg-daily-cap');
    const sysEl = document.getElementById('fbg-system-instruction');
    _saveFirebaseSettings(
        {
            dailyRequestCap: capEl ? Number(capEl.value) : 100,
            systemInstruction: sysEl ? sysEl.value : '',
        },
        'Firebase Gemini settings saved.',
    );
}

async function reloadFirebaseGeminiConfig() {
    try {
        const res = await fetch('/api/firebase-gemini/config/reload', { method: 'POST' });
        const data = await res.json();
        if (data.status !== 'success') throw new Error(data.message || 'Reload failed');
        _fbgSnapshot = data;
        _renderFirebaseGeminiAll();
        _fbgToast('Reloaded active Firebase config.', 'ok');
    } catch (err) {
        _fbgToast(err.message || String(err), 'error');
    }
}

async function importFirebaseConfigFile(input) {
    const file = input && input.files && input.files[0];
    if (!file) return;
    try {
        const text = await file.text();
        const res = await fetch('/api/firebase-gemini/config/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ configJson: text }),
        });
        const data = await res.json();
        if (!res.ok || data.status !== 'success') throw new Error(data.message || 'Import failed');
        _fbgSnapshot = data;
        _renderFirebaseGeminiAll();
        _fbgToast('Imported Spark Firebase config for "' + ((data.project && data.project.projectId) || 'project') + '". Click "Test Free Models" to verify.', 'ok');
    } catch (err) {
        _fbgToast(err.message || String(err), 'error');
    } finally {
        input.value = '';
    }
}

async function resetFirebaseConfigToDefault() {
    try {
        const res = await fetch('/api/firebase-gemini/config/reset', { method: 'POST' });
        const data = await res.json();
        if (!res.ok || data.status !== 'success') throw new Error(data.message || 'Reset failed');
        _fbgSnapshot = data;
        _renderFirebaseGeminiAll();
        _fbgToast('Reverted to default firebase-applet-config.json.', 'ok');
    } catch (err) {
        _fbgToast(err.message || String(err), 'error');
    }
}

async function resetFirebaseQuota() {
    try {
        const res = await fetch('/api/firebase-gemini/quota/reset', { method: 'POST' });
        const data = await res.json();
        if (data.status !== 'success') throw new Error(data.message || 'Reset failed');
        _fbgSnapshot = data;
        _renderFirebaseGeminiAll();
        _fbgToast('Firebase Gemini soft quota counter reset.', 'ok');
    } catch (err) {
        _fbgToast(err.message || String(err), 'error');
    }
}

async function testSingleFirebaseGeminiModel(modelId) {
    _fbgToast('Testing ' + modelId + ' via Firebase AI Logic...', 'warn');
    try {
        const res = await fetch('/api/firebase-gemini/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ modelId: modelId }),
        });
        const data = await res.json();
        if (data.snapshot) {
            _fbgSnapshot = data.snapshot;
            _renderFirebaseGeminiAll();
        }
        if (data.result && data.result.status === 'working') {
            _fbgToast(modelId + ' responded OK in ' + (data.result.latencyMs || 0) + 'ms.', 'ok');
        } else {
            _fbgToast(modelId + ': ' + ((data.result && data.result.errorMessage) || 'Test failed'), 'error');
        }
    } catch (err) {
        _fbgToast('Test failed: ' + (err.message || err), 'error');
    }
}

async function testAllFirebaseGeminiModels() {
    const btn = document.getElementById('fbg-btn-test-all');
    if (btn) btn.disabled = true;
    _fbgToast('Probing all free-tier eligible Firebase AI Logic models...', 'warn');
    try {
        const res = await fetch('/api/firebase-gemini/test-all', { method: 'POST' });
        const data = await res.json();
        if (data.snapshot) {
            _fbgSnapshot = data.snapshot;
            _renderFirebaseGeminiAll();
        }
        const results = Array.isArray(data.results) ? data.results : [];
        const okCount = results.filter(function (r) { return r.status === 'working'; }).length;
        _fbgToast('Probe finished: ' + okCount + '/' + results.length + ' eligible models working.', okCount > 0 ? 'ok' : 'warn');
    } catch (err) {
        _fbgToast('Batch test failed: ' + (err.message || err), 'error');
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function clearFirebaseGeminiChat() {
    try {
        const res = await fetch('/api/firebase-gemini/chat/clear', { method: 'POST' });
        const data = await res.json();
        if (data.status === 'success') {
            _fbgSnapshot = data;
            _renderFirebaseGeminiAll();
            _fbgToast('Backup chat history cleared.', 'ok');
        }
    } catch (err) {
        _fbgToast(err.message || String(err), 'error');
    }
}

function stopFirebaseGeminiStream() {
    if (_fbgStreamController) {
        _fbgStreamController.abort();
        _fbgStreamController = null;
    }
}

async function sendFirebaseGeminiChat() {
    const input = document.getElementById('fbg-chat-input');
    const errBox = document.getElementById('fbg-chat-error');
    const sendBtn = document.getElementById('fbg-chat-send-btn');
    const stopBtn = document.getElementById('fbg-chat-stop-btn');
    const box = document.getElementById('fbg-chat-messages');
    if (!input || !box) return;

    const prompt = input.value.trim();
    if (!prompt) return;

    if (errBox) { errBox.textContent = ''; errBox.classList.add('hidden'); }
    input.value = '';
    if (sendBtn) sendBtn.classList.add('hidden');
    if (stopBtn) stopBtn.classList.remove('hidden');

    // Render optimistic user message + streaming assistant bubble
    if (box.querySelector('.fa-fire')) box.innerHTML = '';
    const userEl = document.createElement('div');
    userEl.className = 'flex justify-end';
    userEl.innerHTML = '<div class="max-w-[82%] rounded-xl px-3.5 py-2.5 text-sm bg-primary-500 text-white"><div class="whitespace-pre-wrap break-words">' + _fbgEsc(prompt) + '</div></div>';
    box.appendChild(userEl);

    const botWrap = document.createElement('div');
    botWrap.className = 'flex justify-start';
    const botBubble = document.createElement('div');
    botBubble.className = 'max-w-[82%] rounded-xl px-3.5 py-2.5 text-sm bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100';
    const botText = document.createElement('div');
    botText.className = 'whitespace-pre-wrap break-words';
    botText.textContent = '…';
    const botMeta = document.createElement('div');
    botMeta.className = 'text-[10px] mt-1 opacity-70 font-mono';
    botMeta.textContent = (_fbgSnapshot && _fbgSnapshot.selectedModel) || '';
    botBubble.appendChild(botText);
    botBubble.appendChild(botMeta);
    botWrap.appendChild(botBubble);
    box.appendChild(botWrap);
    box.scrollTop = box.scrollHeight;

    let acc = '';
    _fbgStreamController = new AbortController();

    try {
        const res = await fetch('/api/firebase-gemini/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: _fbgStreamController.signal,
            body: JSON.stringify({
                prompt: prompt,
                modelId: _fbgSnapshot ? _fbgSnapshot.selectedModel : undefined,
                thinkingLevel: _fbgSnapshot ? _fbgSnapshot.thinkingLevel : undefined,
                stream: true,
            }),
        });

        if (!res.ok || !res.body) {
            const errJson = await res.json().catch(function () { return {}; });
            throw new Error(errJson.message || ('Request failed with HTTP ' + res.status));
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
            const step = await reader.read();
            if (step.done) break;
            buffer += decoder.decode(step.value, { stream: true });
            const parts = buffer.split('\n\n');
            buffer = parts.pop() || '';
            for (const rawEvent of parts) {
                const line = rawEvent.trim();
                if (!line.startsWith('data:')) continue;
                const payload = line.slice(5).trim();
                if (!payload) continue;
                let ev;
                try { ev = JSON.parse(payload); } catch (_) { continue; }
                if (ev.type === 'delta' && ev.text) {
                    acc += ev.text;
                    botText.textContent = acc;
                    box.scrollTop = box.scrollHeight;
                } else if (ev.type === 'done') {
                    if (ev.snapshot) {
                        _fbgSnapshot = ev.snapshot;
                        _renderFirebaseGeminiAll();
                    }
                } else if (ev.type === 'error') {
                    if (ev.snapshot) {
                        _fbgSnapshot = ev.snapshot;
                        _renderFirebaseGeminiAll();
                    }
                    throw new Error(ev.message || 'Firebase AI Logic request failed.');
                }
            }
        }
    } catch (err) {
        if (err && err.name === 'AbortError') {
            botMeta.textContent += ' · stopped';
        } else {
            botWrap.remove();
            if (errBox) {
                errBox.textContent = err.message || String(err);
                errBox.classList.remove('hidden');
            }
        }
    } finally {
        _fbgStreamController = null;
        if (sendBtn) sendBtn.classList.remove('hidden');
        if (stopBtn) stopBtn.classList.add('hidden');
    }
}

/* Completely passive helper called ONLY after an existing provider already failed.
   - Never auto-switches providers.
   - Never sends any request to Firebase AI Logic.
   - Only displays a manual link if the user explicitly enabled "Use Firebase Gemini as Backup". */
window.maybeOfferFirebaseGeminiBackup = async function (errMsg) {
    const text = String(errMsg || '').toLowerCase();
    const isQuotaError = text.includes('quota') || text.includes('429') || text.includes('resource_exhausted') || text.includes('rate limit') || text.includes('exhausted');
    if (!isQuotaError) return;

    if (!_fbgBackupFlagFetched) {
        try {
            const res = await fetch('/api/firebase-gemini/status', { cache: 'no-store' });
            const data = await res.json();
            if (data.status === 'success') {
                _fbgBackupFlagCache = data.useAsBackup === true;
                _fbgBackupFlagFetched = true;
            }
        } catch (_) {
            return;
        }
    }
    if (!_fbgBackupFlagCache) return;

    const container = document.getElementById('messages');
    if (!container) return;
    const card = document.createElement('div');
    card.className = 'my-2 mx-auto max-w-2xl rounded-lg border border-amber-300 dark:border-amber-700/70 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-100 flex items-center justify-between gap-3';
    card.innerHTML = '<span><i class="fas fa-fire text-amber-500 mr-1.5"></i>Provider quota reached. Your manual backup provider (<strong>Firebase Gemini</strong>) is available — no automatic switch was made.</span>'
        + '<button type="button" class="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-700 text-white font-medium whitespace-nowrap cursor-pointer">Open Backup &rarr;</button>';
    const btn = card.querySelector('button');
    if (btn) btn.addEventListener('click', function () {
        if (typeof navigateTo === 'function') navigateTo('firebase-gemini', 'chat');
    });
    container.appendChild(card);
    container.scrollTop = container.scrollHeight;
};
