/* Developer OS: Headless Browser Automation View (playwright-cli) */
let _brSessions = [];
let _brActiveId = '';

function _brEsc(v) {
    return String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

async function loadBrowserView() {
    try {
        const res = await fetch('/api/browser/status');
        const data = await res.json();
        if (!res.ok) return;
        const rt = document.getElementById('br-runtime-label');
        if (rt) {
            rt.textContent = data.runtime_available
                ? `Runtime ready: ${data.runtime_name} (${data.runtime_path})`
                : 'playwright-cli runtime is not available on this host.';
        }
        _brSessions = data.sessions || [];
        if (!_brActiveId && _brSessions.length) _brActiveId = _brSessions[0].id;
        brRenderSessions();
    } catch (_) { /* ignore */ }
}

function brRenderSessions() {
    const sel = document.getElementById('br-session-select');
    if (sel) {
        if (!_brSessions.length) {
            sel.innerHTML = '<option value="">No session yet</option>';
        } else {
            sel.innerHTML = _brSessions
                .map(s => `<option value="${_brEsc(s.id)}" ${s.id === _brActiveId ? 'selected' : ''}>${_brEsc(s.id)} (${_brEsc(s.status)})</option>`)
                .join('');
        }
    }
    const active = _brSessions.find(s => s.id === _brActiveId);
    const urlEl = document.getElementById('br-current-url');
    const histEl = document.getElementById('br-history-list');
    if (urlEl) urlEl.textContent = active?.currentUrl || '';
    if (histEl) {
        const hist = active?.history || [];
        histEl.innerHTML = hist.length
            ? hist.slice().reverse().map(u => `<li class="truncate" title="${_brEsc(u)}">${_brEsc(u)}</li>`).join('')
            : '<li class="text-slate-400">No visited pages yet.</li>';
    }
    brUpdateScreenshot(active?.lastScreenshot || '');
}

function brUpdateScreenshot(file) {
    const wrap = document.getElementById('br-shot-wrap');
    const img = document.getElementById('br-shot-img');
    if (!wrap || !img) return;
    if (file) {
        img.src = `/api/browser/screenshots/${encodeURIComponent(file)}?t=${Date.now()}`;
        wrap.classList.remove('hidden');
    } else {
        img.removeAttribute('src');
        wrap.classList.add('hidden');
    }
}

function brSelectSession(id) {
    _brActiveId = id;
    brRenderSessions();
    const active = _brSessions.find(s => s.id === id);
    const out = document.getElementById('br-output');
    if (out && active?.lastSnapshot) out.textContent = active.lastSnapshot;
    brUpdateScreenshot(active?.lastScreenshot || '');
}

async function brCreateSession() {
    const res = await fetch('/api/browser/sessions', { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.session) {
        _brActiveId = data.session.id;
        await loadBrowserView();
        const st = document.getElementById('br-status-text');
        if (st) st.textContent = `Session ${data.session.id} ready.`;
    }
}

async function brOpenUrl(e) {
    if (e && e.preventDefault) e.preventDefault();
    const url = (document.getElementById('br-url-input')?.value || '').trim();
    if (!url) return;
    if (!_brActiveId) await brCreateSession();
    const active = _brSessions.find(s => s.id === _brActiveId);
    const act = active && active.status === 'active' ? 'goto' : 'open';
    await brAction(act, { url });
}

async function brAction(action, extra) {
    if (!_brActiveId) {
        if (action === 'close') return;
        await brCreateSession();
    }
    const statusEl = document.getElementById('br-status-text');
    const outEl = document.getElementById('br-output');
    if (statusEl) statusEl.textContent = `Running ${action}…`;
    try {
        const res = await fetch(`/api/browser/sessions/${encodeURIComponent(_brActiveId)}/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(Object.assign({ action }, extra || {})),
        });
        const data = await res.json();
        if (outEl) outEl.textContent = data.output || data.error || 'Action completed.';
        if (statusEl) statusEl.textContent = data.ok ? `Completed: ${action}` : (data.error || `Failed: ${action}`);
        await loadBrowserView();
    } catch (err) {
        if (statusEl) statusEl.textContent = 'Request failed';
        if (outEl) outEl.textContent = String(err?.message || err);
    }
}

function brFind() {
    const text = (document.getElementById('br-find-text')?.value || '').trim();
    if (text) brAction('find', { text });
}

function brClickRef() {
    const target = (document.getElementById('br-target-ref')?.value || '').trim();
    if (target) brAction('click', { target });
}

function brFillRef() {
    const target = (document.getElementById('br-target-ref')?.value || '').trim();
    const text = document.getElementById('br-fill-text')?.value ?? '';
    if (target) brAction('fill', { target, text });
}
