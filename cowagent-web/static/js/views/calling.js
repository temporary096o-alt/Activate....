/* AI Phone Calling Console View
   Connects to /api/calling/* and /ws/calling/control for real PSTN outbound & inbound calling. */

let _callingSnapshot = null;
let _callingDraftCall = null;
let _callingControlWs = null;
let _callingCurrentTab = 'dialer';

function _callingEsc(v) {
    return typeof escapeHtml === 'function'
        ? escapeHtml(String(v == null ? '' : v))
        : String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function _callingToast(msg, kind) {
    const el = document.getElementById('calling-toast');
    if (!el) return;
    el.className = 'rounded-lg px-3.5 py-2.5 text-xs sm:text-sm font-medium border ' + (
        kind === 'error'
            ? 'bg-red-50 text-red-800 border-red-300 dark:bg-red-950/40 dark:text-red-200 dark:border-red-800'
            : kind === 'warn'
                ? 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-950/40 dark:text-amber-200 dark:border-amber-800'
                : 'bg-emerald-50 text-emerald-800 border-emerald-300 dark:bg-emerald-950/40 dark:text-emerald-200 dark:border-emerald-800'
    );
    el.textContent = msg;
    el.classList.remove('hidden');
}

function _callingFmtTime(ts) {
    if (!ts) return '—';
    try { return new Date(ts * 1000).toLocaleString(); } catch (_) { return String(ts); }
}

function _callingStatusBadge(status) {
    const s = String(status || 'draft');
    const map = {
        connected: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200',
        ringing: 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200',
        initiating: 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200',
        awaiting_authorization: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
        completed: 'bg-slate-200 text-slate-800 dark:bg-slate-800 dark:text-slate-200',
        failed: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
        busy: 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-200',
        no_answer: 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-200',
        voicemail: 'bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-200',
        cancelled: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
    };
    const cls = map[s] || map.completed;
    return `<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold whitespace-nowrap ${cls}">${_callingEsc(s.replace(/_/g, ' '))}</span>`;
}

function switchCallingTab(tab) {
    const allowed = ['dialer', 'history', 'contacts', 'workflows', 'provider'];
    _callingCurrentTab = allowed.includes(tab) ? tab : 'dialer';
    document.querySelectorAll('.calling-tab-btn').forEach(btn => {
        const active = btn.dataset.tab === _callingCurrentTab;
        btn.classList.toggle('border-primary-500', active);
        btn.classList.toggle('text-primary-600', active);
        btn.classList.toggle('dark:text-primary-400', active);
        btn.classList.toggle('border-transparent', !active);
        btn.classList.toggle('text-slate-600', !active);
        btn.classList.toggle('dark:text-slate-400', !active);
    });
    document.querySelectorAll('.calling-panel').forEach(panel => {
        panel.classList.toggle('hidden', panel.id !== 'calling-panel-' + _callingCurrentTab);
    });
    if (typeof routeNoteTab === 'function' && currentView === 'calling') {
        routeNoteTab('calling', _callingCurrentTab);
    }
}

function _connectCallingWs() {
    if (_callingControlWs && (_callingControlWs.readyState === 0 || _callingControlWs.readyState === 1)) return;
    try {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        _callingControlWs = new WebSocket(proto + '//' + location.host + '/ws/calling/control');
        _callingControlWs.onmessage = (ev) => {
            try {
                const msg = JSON.parse(ev.data);
                if (msg.event === 'call:updated' || msg.event === 'call:transcript') {
                    loadCallingView(false);
                }
            } catch (_) { /* ignore malformed frame */ }
        };
        _callingControlWs.onclose = () => { _callingControlWs = null; };
    } catch (_) { /* graceful polling/refresh fallback */ }
}

async function loadCallingView(showFeedback) {
    try {
        const res = await fetch('/api/calling/status');
        const data = await res.json();
        if (data.status !== 'success') throw new Error(data.message || 'Failed to load calling status');
        _callingSnapshot = data;
        _renderCallingAll();
        _connectCallingWs();
        if (showFeedback) _callingToast('Calling status refreshed.', 'ok');
    } catch (err) {
        _callingToast('Unable to load calling data: ' + (err.message || err), 'error');
    }
}

function _renderCallingAll() {
    if (!_callingSnapshot) return;
    const cfg = _callingSnapshot.provider_config || {};
    const usage = _callingSnapshot.usage || {};

    const badge = document.getElementById('calling-provider-badge');
    const badgeText = document.getElementById('calling-provider-badge-text');
    const banner = document.getElementById('calling-setup-banner');
    const bannerText = document.getElementById('calling-setup-banner-text');

    if (badge && badgeText) {
        if (cfg.configured) {
            badge.className = 'inline-flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200 whitespace-nowrap';
            badgeText.textContent = `${cfg.provider.toUpperCase()} Ready`;
        } else {
            badge.className = 'inline-flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200 whitespace-nowrap';
            badgeText.textContent = `${String(cfg.provider || 'plivo').toUpperCase()} Not Configured`;
        }
    }
    if (banner && bannerText) {
        banner.classList.toggle('hidden', Boolean(cfg.configured));
        if (!cfg.configured) {
            const miss = (cfg.missing_fields || []).join(', ');
            bannerText.textContent = miss
                ? `Missing fields for ${cfg.provider}: ${miss}. Add encrypted credentials & a public HTTPS webhook URL to place real calls.`
                : 'Configure a carrier provider and public HTTPS webhook URL to place real phone calls.';
        }
    }

    const spentEl = document.getElementById('calling-spent-today');
    const budgetEl = document.getElementById('calling-budget-today');
    if (spentEl) spentEl.textContent = '$' + Number(usage.spent_today_usd || 0).toFixed(2);
    if (budgetEl) budgetEl.textContent = '$' + Number(usage.daily_budget_usd || 0).toFixed(2);

    // Populate workflow & voice selects
    const wfSel = document.getElementById('calling-workflow');
    if (wfSel) {
        const prev = wfSel.value;
        wfSel.innerHTML = '<option value="">Auto (general)</option>' +
            (_callingSnapshot.workflows || []).map(w => `<option value="${_callingEsc(w.id)}">${_callingEsc(w.name)}</option>`).join('');
        if (prev) wfSel.value = prev;
    }
    const voiceSel = document.getElementById('calling-voice');
    if (voiceSel) {
        const prev = voiceSel.value || cfg.voice || 'Zephyr';
        voiceSel.innerHTML = (_callingSnapshot.voices || []).map(v => `<option value="${_callingEsc(v.id)}">${_callingEsc(v.label)}</option>`).join('');
        voiceSel.value = prev;
    }

    _renderDraftCard();
    _renderActiveCalls();
    renderCallingHistory();
    renderCallingContacts();
    _renderWorkflows();
    _renderProviderConfig();
}

function useCallingExample(text) {
    const el = document.getElementById('calling-instruction');
    if (el) { el.value = text; el.focus(); }
}

async function prepareCallDraftFromForm() {
    const instruction = (document.getElementById('calling-instruction')?.value || '').trim();
    const recipient = (document.getElementById('calling-recipient')?.value || '').trim();
    const phone = (document.getElementById('calling-phone')?.value || '').trim();
    const workflow_id = document.getElementById('calling-workflow')?.value || undefined;
    const language = document.getElementById('calling-language')?.value || 'hinglish';
    const voice = document.getElementById('calling-voice')?.value || 'Zephyr';
    const recording_consent = Boolean(document.getElementById('calling-recording-consent')?.checked);

    if (!instruction) {
        _callingToast('Enter who to call and what CowAgent should discuss.', 'warn');
        return;
    }
    const ambBox = document.getElementById('calling-ambiguous-box');
    if (ambBox) ambBox.classList.add('hidden');

    const btn = document.getElementById('calling-prepare-btn');
    if (btn) btn.disabled = true;
    try {
        const res = await fetch('/api/calling/prepare', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_instruction: instruction, recipient_name: recipient || undefined, phone: phone || undefined, workflow_id, language, voice, recording_consent }),
        });
        const data = await res.json();
        if (res.status === 409 && Array.isArray(data.ambiguous)) {
            const list = document.getElementById('calling-ambiguous-list');
            if (list && ambBox) {
                list.innerHTML = data.ambiguous.map(c =>
                    `<button type="button" onclick="selectAmbiguousContact('${_callingEsc(c.name)}','${_callingEsc(c.phone)}')" class="w-full text-left px-3 py-2 rounded-lg bg-white dark:bg-slate-800 border border-amber-300 dark:border-amber-700 hover:border-primary-500 text-xs flex justify-between items-center cursor-pointer">
                        <span class="font-medium text-slate-900 dark:text-slate-100">${_callingEsc(c.name)}</span>
                        <span class="font-mono text-slate-600 dark:text-slate-300">${_callingEsc(c.phone)}</span>
                    </button>`
                ).join('');
                ambBox.classList.remove('hidden');
            }
            _callingToast(data.message || 'Multiple matching contacts found.', 'warn');
            return;
        }
        if (data.status !== 'success') throw new Error(data.message || 'Failed to prepare call draft');
        _callingDraftCall = data.call;
        _callingToast('Call plan ready. Review disclosure & details, then authorize to dial.', 'ok');
        await loadCallingView(false);
    } catch (err) {
        _callingToast(err.message || String(err), 'error');
    } finally {
        if (btn) btn.disabled = false;
    }
}

function selectAmbiguousContact(name, phone) {
    const r = document.getElementById('calling-recipient');
    const p = document.getElementById('calling-phone');
    if (r) r.value = name;
    if (p) p.value = phone;
    document.getElementById('calling-ambiguous-box')?.classList.add('hidden');
    prepareCallDraftFromForm();
}

function _renderDraftCard() {
    const card = document.getElementById('calling-draft-card');
    if (!card) return;
    if (!_callingDraftCall || _callingDraftCall.status !== 'awaiting_authorization') {
        card.classList.add('hidden');
        return;
    }
    const c = _callingDraftCall;
    const p = c.plan || {};
    card.classList.remove('hidden');
    card.innerHTML = `
        <div class="flex items-start justify-between gap-2">
            <div>
                <div class="text-xs font-semibold uppercase tracking-wide text-primary-600 dark:text-primary-400">Authorization Required</div>
                <div class="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5">${_callingEsc(c.recipient_name)} <span class="font-mono font-normal text-xs text-slate-500">${_callingEsc(c.recipient_phone)}</span></div>
            </div>
            ${_callingStatusBadge(c.status)}
        </div>
        <div class="text-xs text-slate-700 dark:text-slate-300 space-y-1.5">
            <div><strong>Objective:</strong> ${_callingEsc(p.objective || c.user_instruction)}</div>
            <div class="p-2 rounded bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                <strong>Mandatory AI Disclosure:</strong> "${_callingEsc(p.opening_disclosure || '')}"
            </div>
            <div><strong>Questions:</strong> ${((p.required_questions || []).map(q => _callingEsc(q)).join(' · ')) || '—'}</div>
            <div><strong>Est. cost:</strong> $${Number(c.estimated_cost_usd || 0).toFixed(3)} · Max ${Math.round((c.max_duration_sec || 300) / 60)} min · ${_callingEsc(c.language)} / ${_callingEsc(c.voice)}</div>
        </div>
        <div class="flex items-center justify-end gap-2 pt-1">
            <button type="button" onclick="cancelCallingDraft('${_callingEsc(c.id)}')" class="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">Cancel</button>
            <button type="button" onclick="authorizeAndDial('${_callingEsc(c.id)}')" class="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer">
                <i class="fas fa-phone-volume mr-1"></i>Authorize &amp; Place Real Call
            </button>
        </div>
    `;
}

async function authorizeAndDial(callId) {
    try {
        const res = await fetch('/api/calling/calls/' + encodeURIComponent(callId) + '/authorize-dial', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ authorized: true }),
        });
        const data = await res.json();
        if (data.status !== 'success') {
            _callingToast(data.message || 'Call could not be initiated.', 'error');
        } else {
            _callingToast('Outbound call initiated via ' + (data.call?.provider || 'provider') + '.', 'ok');
            _callingDraftCall = null;
        }
        await loadCallingView(false);
    } catch (err) {
        _callingToast(err.message || String(err), 'error');
    }
}

async function cancelCallingDraft(callId) {
    await endActiveCall(callId);
    _callingDraftCall = null;
}

function _renderActiveCalls() {
    const list = document.getElementById('calling-active-list');
    const countEl = document.getElementById('calling-active-count');
    if (!list) return;
    const calls = (_callingSnapshot?.active_calls || []);
    if (countEl) countEl.textContent = `${calls.length} active`;
    if (!calls.length) {
        list.innerHTML = `<div class="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-6 text-center text-xs text-slate-500 dark:text-slate-400">No active calls right now. Prepare a call plan above to review and authorize.</div>`;
        return;
    }
    list.innerHTML = calls.map(c => `
        <div class="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-3">
            <div class="flex flex-wrap items-start justify-between gap-2">
                <div>
                    <div class="flex items-center gap-2 flex-wrap">
                        <span class="text-sm font-bold text-slate-900 dark:text-slate-100">${_callingEsc(c.recipient_name)}</span>
                        <span class="font-mono text-xs text-slate-500">${_callingEsc(c.recipient_phone)}</span>
                        ${_callingStatusBadge(c.status)}
                    </div>
                    <div class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${_callingEsc(c.plan?.objective || c.user_instruction)}</div>
                </div>
                <div class="flex items-center gap-1.5 flex-wrap">
                    <button type="button" onclick="sendCallControl('${_callingEsc(c.id)}','${c.muted ? 'unmute' : 'mute'}')" class="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-600 text-xs cursor-pointer ${c.muted ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200' : 'text-slate-700 dark:text-slate-200'}">
                        <i class="fas ${c.muted ? 'fa-microphone-slash' : 'fa-microphone'} mr-1"></i>${c.muted ? 'Unmute' : 'Mute'}
                    </button>
                    <button type="button" onclick="interruptCallAi('${_callingEsc(c.id)}')" class="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-600 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
                        <i class="fas fa-hand mr-1"></i>Interrupt AI
                    </button>
                    <button type="button" onclick="endActiveCall('${_callingEsc(c.id)}')" class="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-medium cursor-pointer">
                        <i class="fas fa-phone-slash mr-1"></i>End
                    </button>
                </div>
            </div>
            <div class="flex flex-col sm:flex-row gap-2">
                <input id="steer-${_callingEsc(c.id)}" type="text" placeholder="Send live instruction to AI mid-call (e.g. 'Ask about delivery tomorrow')" class="flex-1 min-w-0 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100">
                <button type="button" onclick="sendLiveCallInstruction('${_callingEsc(c.id)}')" class="px-3 py-1.5 rounded-lg bg-primary-600 hover:bg-primary-700 text-white text-xs font-medium cursor-pointer whitespace-nowrap">Send Steering</button>
                <div class="flex gap-1">
                    <input id="dtmf-${_callingEsc(c.id)}" type="text" maxlength="6" placeholder="DTMF" class="w-16 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100">
                    <button type="button" onclick="sendCallDtmf('${_callingEsc(c.id)}')" class="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">Tone</button>
                </div>
            </div>
            ${(c.transcript || []).length ? `
            <div class="rounded-lg bg-slate-50 dark:bg-slate-800/70 p-2.5 max-h-40 overflow-y-auto space-y-1 text-xs">
                ${c.transcript.slice(-12).map(t => `<div><strong class="uppercase text-[10px] ${t.speaker === 'ai' ? 'text-primary-600' : t.speaker === 'recipient' ? 'text-emerald-600' : 'text-amber-600'}">${_callingEsc(t.speaker)}:</strong> <span class="text-slate-700 dark:text-slate-200">${_callingEsc(t.text)}</span></div>`).join('')}
            </div>` : ''}
        </div>
    `).join('');
}

async function sendCallControl(callId, action) {
    await fetch('/api/calling/calls/' + encodeURIComponent(callId) + '/control', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
    });
    await loadCallingView(false);
}

async function interruptCallAi(callId) {
    await fetch('/api/calling/calls/' + encodeURIComponent(callId) + '/interrupt', { method: 'POST' });
    _callingToast('AI speech interruption signal sent.', 'ok');
}

async function sendLiveCallInstruction(callId) {
    const input = document.getElementById('steer-' + callId);
    const instruction = (input?.value || '').trim();
    if (!instruction) return;
    const res = await fetch('/api/calling/calls/' + encodeURIComponent(callId) + '/instruct', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instruction }),
    });
    const data = await res.json();
    if (input) input.value = '';
    _callingToast(data.delivered_live ? 'Instruction delivered to live AI call.' : 'Instruction logged (no live media bridge attached yet).', 'ok');
    await loadCallingView(false);
}

async function sendCallDtmf(callId) {
    const input = document.getElementById('dtmf-' + callId);
    const digits = (input?.value || '').trim();
    if (!digits) return;
    const res = await fetch('/api/calling/calls/' + encodeURIComponent(callId) + '/dtmf', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ digits }),
    });
    const data = await res.json();
    if (data.status !== 'success') _callingToast(data.message || 'DTMF failed', 'warn');
    else _callingToast('DTMF tone sent: ' + digits, 'ok');
    if (input) input.value = '';
}

async function endActiveCall(callId) {
    const res = await fetch('/api/calling/calls/' + encodeURIComponent(callId) + '/end', { method: 'POST' });
    const data = await res.json();
    if (data.status === 'success') _callingToast('Call ended and summary report generated.', 'ok');
    await loadCallingView(false);
}

function renderCallingHistory() {
    const list = document.getElementById('calling-history-list');
    if (!list) return;
    const q = (document.getElementById('calling-history-filter')?.value || '').trim().toLowerCase();
    const calls = (_callingSnapshot?.calls || []).filter(c => {
        if (!q) return true;
        return [c.recipient_name, c.recipient_phone, c.status, c.user_instruction].some(x => String(x || '').toLowerCase().includes(q));
    });
    if (!calls.length) {
        list.innerHTML = `<div class="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-6 text-center text-xs text-slate-500 dark:text-slate-400">No call records yet.</div>`;
        return;
    }
    list.innerHTML = calls.map(c => {
        const rep = c.summary_report;
        return `
        <div class="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-sm font-semibold text-slate-900 dark:text-slate-100">${_callingEsc(c.recipient_name)}</span>
                    <span class="font-mono text-xs text-slate-500">${_callingEsc(c.recipient_phone)}</span>
                    ${_callingStatusBadge(c.status)}
                    <span class="text-[11px] text-slate-500">${_callingEsc(c.provider)} · ${_callingEsc(c.duration_sec || 0)}s</span>
                </div>
                <div class="flex items-center gap-2 text-xs text-slate-500">
                    <span>${_callingEsc(_callingFmtTime(c.created_at))}</span>
                    ${c.transcript && c.transcript.length ? `<button type="button" onclick="deleteCallTranscript('${_callingEsc(c.id)}')" class="text-red-600 hover:underline cursor-pointer">Delete Transcript</button>` : ''}
                </div>
            </div>
            <div class="text-xs text-slate-700 dark:text-slate-300">${_callingEsc(c.user_instruction)}</div>
            ${c.error ? `<div class="text-xs text-red-600 dark:text-red-400">${_callingEsc(c.error)}</div>` : ''}
            ${rep ? `
            <div class="rounded-lg bg-slate-50 dark:bg-slate-800/70 p-3 text-xs space-y-1">
                <div><strong>Outcome:</strong> ${_callingEsc(rep.outcome)} — ${_callingEsc(rep.summary)}</div>
                ${(rep.next_steps || []).length ? `<div><strong>Next steps:</strong> ${rep.next_steps.map(s => _callingEsc(s)).join('; ')}</div>` : ''}
            </div>` : ''}
        </div>`;
    }).join('');
}

async function deleteCallTranscript(callId) {
    const res = await fetch('/api/calling/calls/' + encodeURIComponent(callId) + '/transcript', { method: 'DELETE' });
    if (res.ok) {
        _callingToast('Transcript deleted.', 'ok');
        await loadCallingView(false);
    }
}

function renderCallingContacts() {
    const list = document.getElementById('calling-contacts-list');
    const blockedEl = document.getElementById('calling-blocked-list');
    if (list) {
        const q = (document.getElementById('contact-search')?.value || '').trim().toLowerCase();
        const contacts = (_callingSnapshot?.contacts || []).filter(c => !q || c.name.toLowerCase().includes(q) || c.phone.includes(q));
        list.innerHTML = contacts.length ? contacts.map(c => `
            <div class="flex items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs">
                <div class="min-w-0">
                    <div class="font-semibold text-slate-900 dark:text-slate-100 truncate">${_callingEsc(c.name)} ${c.do_not_call ? '<span class="text-red-600 ml-1">[DNC]</span>' : ''}</div>
                    <div class="font-mono text-slate-500">${_callingEsc(c.phone)} ${c.company ? '· ' + _callingEsc(c.company) : ''}</div>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                    <button type="button" onclick="prefillCallFromContact('${_callingEsc(c.name)}','${_callingEsc(c.phone)}')" class="text-primary-600 hover:underline cursor-pointer">Call</button>
                    <button type="button" onclick="deleteCallingContact('${_callingEsc(c.id)}')" class="text-red-600 hover:underline cursor-pointer">Delete</button>
                </div>
            </div>
        `).join('') : '<div class="text-xs text-slate-500 py-3 text-center">No saved contacts yet.</div>';
    }
    if (blockedEl) {
        const blocked = _callingSnapshot?.blocked_numbers || [];
        blockedEl.innerHTML = blocked.length ? blocked.map(phone => `
            <div class="flex items-center justify-between rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 px-3 py-1.5 text-xs">
                <span class="font-mono text-red-800 dark:text-red-200">${_callingEsc(phone)}</span>
                <button type="button" onclick="unblockNumber('${_callingEsc(phone)}')" class="text-red-700 dark:text-red-300 hover:underline cursor-pointer">Unblock</button>
            </div>
        `).join('') : '<div class="text-xs text-slate-500">No blocked numbers.</div>';
    }
}

function prefillCallFromContact(name, phone) {
    document.getElementById('calling-recipient').value = name;
    document.getElementById('calling-phone').value = phone;
    switchCallingTab('dialer');
}

async function saveCallingContact() {
    const name = (document.getElementById('contact-name')?.value || '').trim();
    const phone = (document.getElementById('contact-phone')?.value || '').trim();
    const company = (document.getElementById('contact-company')?.value || '').trim();
    const do_not_call = Boolean(document.getElementById('contact-dnc')?.checked);
    const res = await fetch('/api/calling/contacts', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, phone, company, do_not_call }),
    });
    const data = await res.json();
    if (data.status !== 'success') return _callingToast(data.message || 'Failed to save contact', 'error');
    document.getElementById('contact-name').value = '';
    document.getElementById('contact-phone').value = '';
    document.getElementById('contact-company').value = '';
    document.getElementById('contact-dnc').checked = false;
    _callingToast('Contact saved.', 'ok');
    await loadCallingView(false);
}

async function deleteCallingContact(id) {
    await fetch('/api/calling/contacts/' + encodeURIComponent(id), { method: 'DELETE' });
    await loadCallingView(false);
}

async function addBlockedNumber() {
    const phone = (document.getElementById('dnc-phone-input')?.value || '').trim();
    if (!phone) return;
    const res = await fetch('/api/calling/blocked', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone, block: true }),
    });
    const data = await res.json();
    if (data.status !== 'success') return _callingToast(data.message || 'Invalid phone number', 'error');
    document.getElementById('dnc-phone-input').value = '';
    _callingToast('Number added to Do Not Call list.', 'ok');
    await loadCallingView(false);
}

async function unblockNumber(phone) {
    await fetch('/api/calling/blocked', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone, block: false }),
    });
    await loadCallingView(false);
}

function _renderWorkflows() {
    const grid = document.getElementById('calling-workflows-grid');
    if (!grid) return;
    grid.innerHTML = (_callingSnapshot?.workflows || []).map(w => `
        <div class="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-2">
            <div class="flex items-start justify-between gap-2">
                <div class="text-sm font-semibold text-slate-900 dark:text-slate-100">${_callingEsc(w.name)}</div>
                <span class="text-[11px] uppercase px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">${_callingEsc(w.category)}</span>
            </div>
            <p class="text-xs text-slate-600 dark:text-slate-400">${_callingEsc(w.description)}</p>
            <div class="text-[11px] text-slate-500">Language: ${_callingEsc(w.default_language)} · Max ${Math.round((w.max_duration_sec || 300) / 60)} min</div>
            <button type="button" onclick="useWorkflowInDialer('${_callingEsc(w.id)}')" class="text-xs text-primary-600 hover:underline font-medium cursor-pointer">Use in Dialer</button>
        </div>
    `).join('');
}

function useWorkflowInDialer(id) {
    const wf = (_callingSnapshot?.workflows || []).find(w => w.id === id);
    if (wf) {
        const sel = document.getElementById('calling-workflow');
        if (sel) sel.value = wf.id;
        const lang = document.getElementById('calling-language');
        if (lang && wf.default_language) lang.value = wf.default_language;
        const ins = document.getElementById('calling-instruction');
        if (ins && !ins.value.trim()) ins.value = wf.objective_template;
    }
    switchCallingTab('dialer');
}

async function saveCallingWorkflow() {
    const name = (document.getElementById('wf-name')?.value || '').trim();
    const category = document.getElementById('wf-category')?.value || 'business';
    const default_language = document.getElementById('wf-lang')?.value || 'hinglish';
    const objective_template = (document.getElementById('wf-objective')?.value || '').trim();
    const required_questions = (document.getElementById('wf-questions')?.value || '').trim();
    const res = await fetch('/api/calling/workflows', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, category, default_language, objective_template, required_questions }),
    });
    const data = await res.json();
    if (data.status !== 'success') return _callingToast(data.message || 'Failed to save workflow', 'error');
    document.getElementById('wf-name').value = '';
    document.getElementById('wf-objective').value = '';
    document.getElementById('wf-questions').value = '';
    _callingToast('Workflow saved.', 'ok');
    await loadCallingView(false);
}

function toggleProviderFields() {
    const p = document.getElementById('cfg-provider')?.value || 'plivo';
    ['plivo', 'twilio', 'telnyx', 'sip_custom'].forEach(id => {
        document.getElementById('cfg-fields-' + id)?.classList.toggle('hidden', id !== p);
    });
}

function _renderProviderConfig() {
    const cfg = _callingSnapshot?.provider_config || {};
    const rows = _callingSnapshot?.provider_comparison || [];
    const tbody = document.getElementById('calling-comparison-body');
    if (tbody) {
        tbody.innerHTML = rows.map(r => `
            <tr class="${r.provider === cfg.provider ? 'bg-primary-50/50 dark:bg-primary-950/20' : ''}">
                <td class="px-3 py-2 font-semibold whitespace-nowrap">${_callingEsc(r.name)}</td>
                <td class="px-3 py-2">${_callingEsc(r.india_outbound_per_min)}</td>
                <td class="px-3 py-2">${_callingEsc(r.media_stream_per_min)}</td>
                <td class="px-3 py-2">${_callingEsc(r.india_support)}</td>
                <td class="px-3 py-2 text-[11px] text-slate-600 dark:text-slate-400">${_callingEsc(r.number_and_kyc)}</td>
            </tr>
        `).join('');
    }
    const cardsEl = document.getElementById('calling-comparison-cards');
    if (cardsEl) {
        cardsEl.innerHTML = rows.map(r => `
            <div class="p-3.5 space-y-1.5 ${r.provider === cfg.provider ? 'bg-primary-50/50 dark:bg-primary-950/20' : ''}">
                <div class="font-semibold text-slate-900 dark:text-slate-100">${_callingEsc(r.name)}</div>
                <div class="text-slate-700 dark:text-slate-300"><strong>India Outbound:</strong> ${_callingEsc(r.india_outbound_per_min)}</div>
                <div class="text-slate-700 dark:text-slate-300"><strong>WS Media Stream:</strong> ${_callingEsc(r.media_stream_per_min)}</div>
                <div class="text-slate-600 dark:text-slate-400"><strong>Support:</strong> ${_callingEsc(r.india_support)}</div>
                <div class="text-[11px] text-slate-500 dark:text-slate-400"><strong>KYC:</strong> ${_callingEsc(r.number_and_kyc)}</div>
            </div>
        `).join('');
    }

    const setVal = (id, v) => { const el = document.getElementById(id); if (el && !el.matches(':focus')) el.value = v == null ? '' : v; };
    setVal('cfg-provider', cfg.provider || 'plivo');
    setVal('cfg-from-number', cfg.from_number || '');
    setVal('cfg-webhook-base', cfg.public_webhook_base_url || '');
    setVal('cfg-max-duration', cfg.max_call_duration_sec || 300);
    setVal('cfg-daily-budget', cfg.daily_budget_usd || 5);
    setVal('cfg-max-concurrent', cfg.max_simultaneous_calls || 1);
    setVal('cfg-retention', cfg.transcript_retention_days || 30);
    const inb = document.getElementById('cfg-inbound-enabled');
    if (inb) inb.checked = Boolean(cfg.inbound_enabled);
    const rec = document.getElementById('cfg-recording-default');
    if (rec) rec.checked = Boolean(cfg.recording_enabled_default);
    const status = document.getElementById('calling-creds-status');
    if (status) {
        status.textContent = cfg.configured ? 'Encrypted credentials configured' : 'Missing: ' + (cfg.missing_fields || []).join(', ');
    }
    toggleProviderFields();

    const auditEl = document.getElementById('calling-audit-list');
    if (auditEl) {
        const logs = _callingSnapshot?.audit_logs || [];
        auditEl.innerHTML = logs.length ? logs.slice(0, 30).map(a => `
            <div class="px-2.5 py-1.5 rounded bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                <span class="text-slate-400">[${_callingEsc(_callingFmtTime(a.timestamp))}]</span>
                <strong class="ml-1">${_callingEsc(a.event)}</strong>
                <span class="ml-1">${_callingEsc(a.detail)}</span>
            </div>
        `).join('') : '<div class="text-slate-500">No audit events recorded yet.</div>';
    }
}

async function saveCallingProviderConfig() {
    const payload = {
        provider: document.getElementById('cfg-provider')?.value,
        from_number: document.getElementById('cfg-from-number')?.value.trim(),
        public_webhook_base_url: document.getElementById('cfg-webhook-base')?.value.trim(),
        max_call_duration_sec: Number(document.getElementById('cfg-max-duration')?.value || 300),
        daily_budget_usd: Number(document.getElementById('cfg-daily-budget')?.value || 5),
        max_simultaneous_calls: Number(document.getElementById('cfg-max-concurrent')?.value || 1),
        transcript_retention_days: Number(document.getElementById('cfg-retention')?.value || 30),
        inbound_enabled: Boolean(document.getElementById('cfg-inbound-enabled')?.checked),
        recording_enabled_default: Boolean(document.getElementById('cfg-recording-default')?.checked),
    };
    const opt = (id, key) => {
        const v = (document.getElementById(id)?.value || '').trim();
        if (v) payload[key] = v;
    };
    opt('cfg-plivo-auth-id', 'plivo_auth_id');
    opt('cfg-plivo-auth-token', 'plivo_auth_token');
    opt('cfg-twilio-sid', 'twilio_account_sid');
    opt('cfg-twilio-token', 'twilio_auth_token');
    opt('cfg-telnyx-key', 'telnyx_api_key');
    opt('cfg-telnyx-conn', 'telnyx_connection_id');
    opt('cfg-sip-url', 'custom_sip_bridge_url');
    opt('cfg-sip-token', 'custom_sip_auth_token');
    opt('cfg-webhook-secret', 'webhook_secret');

    const res = await fetch('/api/calling/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (data.status !== 'success') return _callingToast(data.message || 'Failed to save config', 'error');
    ['cfg-plivo-auth-token', 'cfg-twilio-token', 'cfg-telnyx-key', 'cfg-sip-token', 'cfg-webhook-secret'].forEach(id => {
        const el = document.getElementById(id); if (el) el.value = '';
    });
    _callingToast('Encrypted provider configuration saved.', 'ok');
    await loadCallingView(false);
}
