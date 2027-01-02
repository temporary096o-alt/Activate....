/* Developer OS: Persistent Terminal & Confined Workspace File Manager */
let _termSessions = [];
let _termActiveId = '';
let _termPollTimer = null;
let _termPendingApprovalCmd = '';
let _fsCwd = '';
let _fsActiveFile = '';
let _termSplitOpen = true;

function _osEsc(v) {
    return String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function loadTerminalView() {
    await Promise.all([termRefreshInfo(), termRefreshSessions(), fsLoadDir(_fsCwd)]);
    if (!_termPollTimer) {
        _termPollTimer = setInterval(() => {
            if (typeof currentView !== 'undefined' && currentView === 'terminal' && _termActiveId) {
                termPollActiveOutput();
            }
        }, 1600);
    }
}

async function termRefreshInfo() {
    try {
        const res = await fetch('/api/terminal/info');
        const data = await res.json();
        if (!res.ok || data.status !== 'success') return;
        const sel = document.getElementById('term-shell-select');
        if (sel) {
            sel.innerHTML = (data.shells || [])
                .map(s => `<option value="${_osEsc(s.id)}">${_osEsc(s.label)} (${_osEsc(s.path)})</option>`)
                .join('');
        }
        const cwdEl = document.getElementById('term-cwd-label');
        if (cwdEl && !_termActiveId) {
            cwdEl.textContent = `${data.platform}/${data.arch} · ${data.node_version} · ${data.workspace_root}`;
        }
    } catch (_) { /* ignore */ }
}

async function termRefreshSessions() {
    try {
        const res = await fetch('/api/terminal/sessions');
        const data = await res.json();
        if (!res.ok || data.status !== 'success') return;
        _termSessions = data.sessions || [];
        if (!_termActiveId || !_termSessions.some(s => s.id === _termActiveId)) {
            _termActiveId = _termSessions[0] ? _termSessions[0].id : '';
        }
        termRenderTabs();
        if (_termActiveId) await termPollActiveOutput();
    } catch (_) { /* ignore */ }
}

function termRenderTabs() {
    const el = document.getElementById('term-tabs');
    if (!el) return;
    el.innerHTML = _termSessions.map(s => {
        const active = s.id === _termActiveId;
        const cls = active
            ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border-slate-300 dark:border-slate-600'
            : 'text-slate-600 dark:text-slate-400 border-transparent hover:bg-white/60 dark:hover:bg-slate-800/60';
        const dot = s.running ? '<span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span>' : '<span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>';
        return `<button type="button" role="tab" aria-selected="${active}" onclick="termSelectSession('${_osEsc(s.id)}')" class="flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-medium whitespace-nowrap cursor-pointer ${cls}">${dot}${_osEsc(s.title)}</button>`;
    }).join('');
}

async function termSelectSession(id) {
    _termActiveId = id;
    termRenderTabs();
    await termPollActiveOutput();
}

async function termCreateSession() {
    const sel = document.getElementById('term-shell-select');
    const shell = sel ? sel.value : '';
    const res = await fetch('/api/terminal/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shell }),
    });
    const data = await res.json();
    if (res.ok && data.session) {
        _termActiveId = data.session.id;
        await termRefreshSessions();
    }
}

async function termPollActiveOutput() {
    if (!_termActiveId) return;
    try {
        const res = await fetch(`/api/terminal/sessions/${encodeURIComponent(_termActiveId)}/output`);
        if (!res.ok) return;
        const data = await res.json();
        const outEl = document.getElementById('term-output');
        if (outEl) {
            const atBottom = outEl.scrollHeight - outEl.scrollTop - outEl.clientHeight < 60;
            outEl.textContent = data.output || '';
            if (atBottom) outEl.scrollTop = outEl.scrollHeight;
        }
        const statusEl = document.getElementById('term-status-line');
        if (statusEl) {
            const exitTxt = data.lastExitCode === null || data.lastExitCode === undefined ? '' : ` · last exit ${data.lastExitCode}`;
            statusEl.textContent = `${data.running ? 'Running' : 'Idle'} · ${data.shellPath}${exitTxt}`;
        }
        const cwdEl = document.getElementById('term-cwd-label');
        if (cwdEl && data.cwd) cwdEl.textContent = data.cwd;
    } catch (_) { /* ignore */ }
}

async function termSubmitCommand(e, approved) {
    if (e && e.preventDefault) e.preventDefault();
    if (!_termActiveId) await termCreateSession();
    const input = document.getElementById('term-cmd-input');
    const command = approved ? _termPendingApprovalCmd : (input ? input.value.trim() : '');
    if (!command) return;
    const btn = document.getElementById('term-run-btn');
    if (btn) btn.disabled = true;
    try {
        const res = await fetch(`/api/terminal/sessions/${encodeURIComponent(_termActiveId)}/exec`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ command, approved: Boolean(approved), waitForExit: true }),
        });
        const data = await res.json();
        if (res.status === 409 && data.needsApproval) {
            _termPendingApprovalCmd = command;
            document.getElementById('term-approval-reason').textContent = data.approvalReason || 'Sensitive command requires approval.';
            document.getElementById('term-approval-cmd').textContent = command;
            document.getElementById('term-approval-modal').classList.remove('hidden');
            return;
        }
        if (input && !approved) input.value = '';
        await termPollActiveOutput();
    } finally {
        if (btn) btn.disabled = false;
    }
}

function termCloseApproval() {
    _termPendingApprovalCmd = '';
    document.getElementById('term-approval-modal').classList.add('hidden');
}

async function termConfirmApproved() {
    const cmd = _termPendingApprovalCmd;
    document.getElementById('term-approval-modal').classList.add('hidden');
    if (!cmd) return;
    await termSubmitCommand(null, true);
    _termPendingApprovalCmd = '';
}

async function termStopActive() {
    if (!_termActiveId) return;
    await fetch(`/api/terminal/sessions/${encodeURIComponent(_termActiveId)}/stop`, { method: 'POST' });
    await termPollActiveOutput();
}

async function termRestartActive() {
    if (!_termActiveId) return;
    const statusEl = document.getElementById('term-status-line');
    if (statusEl) statusEl.textContent = 'Restarting session…';
    await fetch(`/api/terminal/sessions/${encodeURIComponent(_termActiveId)}/restart`, { method: 'POST' });
    await termPollActiveOutput();
}

async function termClearActive() {
    if (!_termActiveId) return;
    await fetch(`/api/terminal/sessions/${encodeURIComponent(_termActiveId)}/clear`, { method: 'POST' });
    await termPollActiveOutput();
}

async function termDeleteActive() {
    if (!_termActiveId || _termSessions.length <= 1) return;
    await fetch(`/api/terminal/sessions/${encodeURIComponent(_termActiveId)}`, { method: 'DELETE' });
    _termActiveId = '';
    await termRefreshSessions();
}

function termToggleSplit() {
    _termSplitOpen = !_termSplitOpen;
    const pane = document.getElementById('term-files-pane');
    const btn = document.getElementById('term-split-btn');
    if (pane) pane.classList.toggle('hidden', !_termSplitOpen);
    if (btn) btn.setAttribute('aria-pressed', _termSplitOpen ? 'true' : 'false');
}

function termOpenHistory() {
    document.getElementById('term-history-modal').classList.remove('hidden');
    termLoadHistory();
}

async function termLoadHistory() {
    const q = (document.getElementById('term-history-search')?.value || '').trim();
    const res = await fetch(`/api/terminal/history?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    const list = document.getElementById('term-history-list');
    if (!list) return;
    const items = data.history || [];
    if (!items.length) {
        list.innerHTML = '<p class="text-slate-500">No command history matches yet.</p>';
        return;
    }
    list.innerHTML = items.map(h => `
        <div class="p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 flex items-center justify-between gap-2">
            <div class="min-w-0">
                <div class="text-slate-900 dark:text-slate-100 truncate">$ ${_osEsc(h.command)}</div>
                <div class="text-[10px] text-slate-500">${_osEsc(h.sessionTitle)} · exit ${_osEsc(h.exitCode)} · ${_osEsc(h.durationMs)}ms</div>
            </div>
            <button type="button" data-cmd="${_osEsc(h.command)}" onclick="termReuseHistory(this.dataset.cmd)" class="text-[11px] px-2 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800 cursor-pointer flex-shrink-0">Use</button>
        </div>
    `).join('');
}

function termReuseHistory(cmd) {
    const input = document.getElementById('term-cmd-input');
    if (input) input.value = cmd || '';
    document.getElementById('term-history-modal').classList.add('hidden');
    input?.focus();
}

// --- Workspace Files ---
async function fsLoadDir(relDir) {
    _fsCwd = relDir || '';
    const label = document.getElementById('fs-path-label');
    if (label) label.textContent = _fsCwd ? '/' + _fsCwd : '/';
    const res = await fetch(`/api/fs/list?path=${encodeURIComponent(_fsCwd)}`);
    const data = await res.json();
    const listEl = document.getElementById('fs-list');
    if (!listEl) return;
    if (!res.ok || !data.ok) {
        listEl.innerHTML = `<div class="p-3 text-xs text-red-500">${_osEsc(data.error || 'Failed to list directory')}</div>`;
        return;
    }
    const entries = data.entries || [];
    if (!entries.length) {
        listEl.innerHTML = '<div class="p-3 text-xs text-slate-400">Empty directory</div>';
        return;
    }
    listEl.innerHTML = entries.map(e => {
        const icon = e.type === 'dir' ? 'fa-folder text-amber-500' : (e.sensitive ? 'fa-lock text-slate-400' : 'fa-file-lines text-slate-400');
        const meta = e.type === 'dir' ? 'folder' : `${Math.max(1, Math.round(e.size / 1024))} KB`;
        const click = e.type === 'dir'
            ? `fsLoadDir(this.dataset.path)`
            : `fsOpenFile(this.dataset.path)`;
        return `<button type="button" data-path="${_osEsc(e.path)}" onclick="${click}" class="w-full px-3 py-2 flex items-center justify-between gap-2 text-left text-xs hover:bg-slate-100 dark:hover:bg-slate-800/70 cursor-pointer">
            <span class="flex items-center gap-2 min-w-0"><i class="fas ${icon} w-4 text-center flex-shrink-0" aria-hidden="true"></i><span class="truncate font-mono">${_osEsc(e.name)}</span></span>
            <span class="text-[10px] text-slate-400 flex-shrink-0">${e.sensitive ? 'protected' : _osEsc(meta)}</span>
        </button>`;
    }).join('');
}

function fsReload() {
    fsLoadDir(_fsCwd);
}

function fsNavigateUp() {
    if (!_fsCwd) return;
    const parts = _fsCwd.split('/').filter(Boolean);
    parts.pop();
    fsLoadDir(parts.join('/'));
}

async function fsOpenFile(relPath) {
    const res = await fetch(`/api/fs/read?path=${encodeURIComponent(relPath)}`);
    const data = await res.json();
    const title = document.getElementById('fs-editor-title');
    const editor = document.getElementById('fs-editor');
    const saveBtn = document.getElementById('fs-save-btn');
    const delBtn = document.getElementById('fs-del-btn');
    if (!res.ok || !data.ok) {
        if (title) title.textContent = data.error || 'Unable to open file';
        if (editor) editor.value = '';
        if (saveBtn) saveBtn.disabled = true;
        if (delBtn) delBtn.disabled = true;
        _fsActiveFile = '';
        return;
    }
    _fsActiveFile = data.path;
    if (title) title.textContent = data.path;
    if (editor) editor.value = data.content || '';
    if (saveBtn) saveBtn.disabled = false;
    if (delBtn) delBtn.disabled = false;
}

async function fsSaveFile() {
    if (!_fsActiveFile) return;
    const content = document.getElementById('fs-editor')?.value ?? '';
    const res = await fetch('/api/fs/write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: _fsActiveFile, content }),
    });
    const data = await res.json();
    const title = document.getElementById('fs-editor-title');
    if (title) title.textContent = data.ok ? `Saved ${_fsActiveFile}` : (data.error || 'Save failed');
    fsLoadDir(_fsCwd);
}

async function fsDeleteActive() {
    if (!_fsActiveFile) return;
    const target = _fsActiveFile;
    const proceed = typeof showConfirm === 'function'
        ? await showConfirm({ title: 'Delete workspace file?', message: `Delete "${target}" permanently?` })
        : true;
    if (!proceed) return;
    const res = await fetch('/api/fs/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: target, confirmed: true }),
    });
    const data = await res.json();
    if (data.ok) {
        _fsActiveFile = '';
        document.getElementById('fs-editor').value = '';
        document.getElementById('fs-editor-title').textContent = `Deleted ${target}`;
        document.getElementById('fs-save-btn').disabled = true;
        document.getElementById('fs-del-btn').disabled = true;
        fsLoadDir(_fsCwd);
    }
}

let _fsCreateKind = 'file';

function fsPromptNewFile() {
    _fsCreateKind = 'file';
    const bar = document.getElementById('fs-create-bar');
    const input = document.getElementById('fs-create-input');
    const btn = document.getElementById('fs-create-submit');
    if (btn) btn.textContent = 'New file';
    if (input) { input.value = ''; input.placeholder = 'notes/example.txt'; }
    if (bar) bar.classList.remove('hidden');
    input?.focus();
}

function fsPromptNewDir() {
    _fsCreateKind = 'dir';
    const bar = document.getElementById('fs-create-bar');
    const input = document.getElementById('fs-create-input');
    const btn = document.getElementById('fs-create-submit');
    if (btn) btn.textContent = 'New folder';
    if (input) { input.value = ''; input.placeholder = 'subfolder'; }
    if (bar) bar.classList.remove('hidden');
    input?.focus();
}

function fsCancelCreate() {
    document.getElementById('fs-create-bar')?.classList.add('hidden');
}

async function fsSubmitCreate(e) {
    if (e && e.preventDefault) e.preventDefault();
    const input = document.getElementById('fs-create-input');
    const raw = (input?.value || '').trim();
    if (!raw) return;
    const rel = _fsCwd ? `${_fsCwd}/${raw}` : raw;
    fsCancelCreate();
    if (_fsCreateKind === 'dir') {
        await fetch('/api/fs/mkdir', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: rel }),
        });
        await fsLoadDir(_fsCwd);
    } else {
        const res = await fetch('/api/fs/write', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: rel, content: '' }),
        });
        const data = await res.json();
        if (data.ok) {
            await fsLoadDir(_fsCwd);
            await fsOpenFile(data.path);
        }
    }
}

async function fsSearch(e) {
    if (e && e.preventDefault) e.preventDefault();
    const q = (document.getElementById('fs-search-input')?.value || '').trim();
    if (!q) return fsLoadDir(_fsCwd);
    const res = await fetch(`/api/fs/search?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    const listEl = document.getElementById('fs-list');
    if (!listEl) return;
    const hits = data.results || [];
    if (!hits.length) {
        listEl.innerHTML = '<div class="p-3 text-xs text-slate-400">No matches found</div>';
        return;
    }
    listEl.innerHTML = hits.map(h => `
        <button type="button" data-path="${_osEsc(h.path)}" onclick="fsOpenFile(this.dataset.path)" class="w-full px-3 py-2 text-left text-xs hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
            <div class="font-mono text-primary-600 dark:text-primary-400 truncate">${_osEsc(h.path)}${h.line ? `:${h.line}` : ''}</div>
            ${h.preview ? `<div class="text-[10px] text-slate-500 truncate">${_osEsc(h.preview)}</div>` : ''}
        </button>
    `).join('');
}
