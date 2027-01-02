/* Developer OS Studio: Self-Evolution, Plugins, Memory Search, Multi-Agent Teams */
let _osActiveTab = 'evolution';
let _evoEnabled = true;
let _teamRoles = [];
let _teamSelectedRoles = new Set(['role-research', 'role-coding', 'role-terminal', 'role-security']);

function _stEsc(v) {
    return String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function loadOsStudioView(tab) {
    osSwitchTab(tab || _osActiveTab || 'evolution');
}

function osSwitchTab(tab) {
    _osActiveTab = tab || 'evolution';
    document.querySelectorAll('.os-panel').forEach(p => p.classList.add('hidden'));
    const target = document.getElementById('os-panel-' + _osActiveTab);
    if (target) target.classList.remove('hidden');
    document.querySelectorAll('.os-tab-btn').forEach(b => {
        const active = b.dataset.osTab === _osActiveTab;
        b.className = active
            ? 'os-tab-btn px-3 py-1.5 rounded-lg text-xs font-medium bg-primary-600 text-white cursor-pointer'
            : 'os-tab-btn px-3 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer';
    });
    if (_osActiveTab === 'evolution') evoLoad();
    if (_osActiveTab === 'plugins') pluginsLoad();
    if (_osActiveTab === 'memory') osLoadMemoryIndexStatus();
    if (_osActiveTab === 'teams') teamsLoad();
    if (_osActiveTab === 'computer') computerLoad();
}

// --- Self-Evolution ---
async function evoLoad() {
    const res = await fetch('/api/evolution/state');
    const data = await res.json();
    if (!res.ok) return;
    _evoEnabled = Boolean(data.enabled);
    const tbtn = document.getElementById('evo-toggle-btn');
    if (tbtn) tbtn.textContent = _evoEnabled ? 'Enabled' : 'Paused';

    const listEl = document.getElementById('evo-proposals');
    const props = data.proposals || [];
    if (listEl) {
        if (!props.length) {
            listEl.innerHTML = '<div class="p-4 rounded-xl bg-panel border border-slate-200 dark:border-slate-800 text-xs text-slate-500">No proposals yet. Click "Run Reflection" to inspect runtime logs and memory for improvement suggestions.</div>';
        } else {
            listEl.innerHTML = props.map(p => {
                const badge = p.status === 'approved' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : p.status === 'rejected' ? 'bg-slate-500/15 text-slate-600 dark:text-slate-400'
                    : p.status === 'rolled_back' ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                    : 'bg-primary-500/15 text-primary-700 dark:text-primary-300';
                return `<div class="p-4 rounded-xl bg-panel border border-slate-200 dark:border-slate-800 space-y-2">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="font-semibold text-xs text-slate-900 dark:text-slate-100">v${_stEsc(p.version)} · ${_stEsc(p.title)}</div>
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-medium ${badge}">${_stEsc(p.status)}</span>
                    </div>
                    <p class="text-xs text-slate-600 dark:text-slate-300">${_stEsc(p.rationale)}</p>
                    <p class="text-[11px] font-mono p-2 rounded-lg bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-300">${_stEsc(p.proposedChange)}</p>
                    <div class="flex items-center gap-2 pt-1">
                        ${p.status === 'pending' ? `
                            <button type="button" onclick="evoDecide('${_stEsc(p.id)}','approve')" class="text-[11px] px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer">Approve</button>
                            <button type="button" onclick="evoDecide('${_stEsc(p.id)}','reject')" class="text-[11px] px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">Reject</button>
                        ` : ''}
                        ${p.status === 'approved' ? `
                            <button type="button" onclick="evoDecide('${_stEsc(p.id)}','rollback')" class="text-[11px] px-2.5 py-1 rounded border border-amber-400 text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30 cursor-pointer">Rollback</button>
                        ` : ''}
                    </div>
                </div>`;
            }).join('');
        }
    }

    const logEl = document.getElementById('evo-logs');
    if (logEl) {
        const logs = data.logs || [];
        logEl.innerHTML = logs.length
            ? logs.slice(0, 15).map(l => `<li>${_stEsc(new Date(l.at).toLocaleTimeString())} · ${_stEsc(l.message)}</li>`).join('')
            : '<li class="text-slate-400">No reflection runs recorded yet.</li>';
    }
}

async function evoToggle() {
    await fetch('/api/evolution/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !_evoEnabled }),
    });
    await evoLoad();
}

async function evoReflect() {
    const res = await fetch('/api/evolution/reflect', { method: 'POST' });
    const data = await res.json();
    const msg = document.getElementById('evo-message');
    if (msg) {
        msg.textContent = data.message || data.error || 'Reflection completed.';
        msg.classList.remove('hidden');
    }
    await evoLoad();
}

async function evoDecide(id, action) {
    await fetch(`/api/evolution/proposals/${encodeURIComponent(id)}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
    });
    await evoLoad();
}

// --- Plugins ---
async function pluginsLoad() {
    const res = await fetch('/api/plugins');
    const data = await res.json();
    const listEl = document.getElementById('plugins-list');
    if (!listEl) return;
    const plugins = data.plugins || [];
    listEl.innerHTML = plugins.map(p => `
        <div class="p-4 rounded-xl bg-panel border border-slate-200 dark:border-slate-800 space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <div class="text-xs font-semibold text-slate-900 dark:text-slate-100">${_stEsc(p.name)} <span class="font-mono text-[10px] text-slate-400">v${_stEsc(p.version)}</span></div>
                    <div class="text-[11px] text-slate-500">${_stEsc(p.description)}</div>
                </div>
                <div class="flex items-center gap-1.5">
                    <button type="button" onclick="pluginToggle('${_stEsc(p.id)}', ${p.enabled ? 'false' : 'true'})" class="text-[11px] px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 cursor-pointer">${p.enabled ? 'Disable' : 'Enable'}</button>
                    <button type="button" onclick="pluginRun('${_stEsc(p.id)}')" ${p.enabled ? '' : 'disabled'} class="text-[11px] px-2.5 py-1 rounded bg-primary-600 hover:bg-primary-700 text-white cursor-pointer disabled:opacity-40">Run</button>
                    ${p.kind !== 'builtin' ? `<button type="button" onclick="pluginDelete('${_stEsc(p.id)}')" class="text-[11px] px-2 py-1 rounded border border-red-300 text-red-600 cursor-pointer">Remove</button>` : ''}
                </div>
            </div>
            <div class="text-[10px] font-mono text-slate-400">permissions: ${_stEsc((p.permissions || []).join(', '))} · runs: ${_stEsc(p.runCount)} · status: ${_stEsc(p.lastStatus)}</div>
        </div>
    `).join('');
}

async function pluginToggle(id, enabled) {
    await fetch(`/api/plugins/${encodeURIComponent(id)}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
    });
    await pluginsLoad();
}

async function pluginDelete(id) {
    await fetch(`/api/plugins/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await pluginsLoad();
}

async function pluginRun(id) {
    const args = id === 'json_formatter'
        ? { input: '{"status":"ok","engine":"cowagent-os"}' }
        : id === 'http_head_check'
        ? { url: 'https://example.com' }
        : {};
    const outEl = document.getElementById('pl-output');
    if (outEl) outEl.textContent = `Executing ${id}…`;
    const res = await fetch(`/api/plugins/${encodeURIComponent(id)}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ args }),
    });
    const data = await res.json();
    if (outEl) outEl.textContent = JSON.stringify(data, null, 2);
    await pluginsLoad();
}

async function pluginRegister(e) {
    if (e && e.preventDefault) e.preventDefault();
    const name = document.getElementById('pl-name').value.trim();
    const url = document.getElementById('pl-url').value.trim();
    const description = document.getElementById('pl-desc').value.trim();
    const statusEl = document.getElementById('pl-status');
    const res = await fetch('/api/plugins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, url, description }),
    });
    const data = await res.json();
    if (statusEl) statusEl.textContent = data.ok ? `Registered "${name}"` : (data.error || 'Failed to register plugin.');
    if (data.ok) {
        document.getElementById('pl-name').value = '';
        document.getElementById('pl-url').value = '';
        document.getElementById('pl-desc').value = '';
        await pluginsLoad();
    }
}

// --- Memory Search, Consolidation & Backup/Restore ---
async function osMemorySearch(e) {
    if (e && e.preventDefault) e.preventDefault();
    const q = (document.getElementById('os-mem-query')?.value || '').trim();
    if (!q) return;
    const statusEl = document.getElementById('os-mem-status');
    const res = await fetch(`/api/memory/search?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    const box = document.getElementById('os-mem-results');
    if (!box) return;
    const hits = data.hits || [];
    if (statusEl) {
        const modeTxt = data.embeddingMode === 'semantic_gemini' ? `semantic (${data.embeddingModel})` : 'offline fallback';
        statusEl.textContent = `${hits.length} hybrid hit(s) for "${q}" · ${modeTxt}.`;
    }
    if (!hits.length) {
        box.innerHTML = '<div class="p-4 rounded-xl bg-panel border border-slate-200 dark:border-slate-800 text-xs text-slate-500">No matching memory, knowledge, session, or task chunks found.</div>';
        return;
    }
    box.innerHTML = hits.map(h => `
        <div class="p-4 rounded-xl bg-panel border border-slate-200 dark:border-slate-800 space-y-1.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs font-semibold text-slate-900 dark:text-slate-100">${_stEsc(h.title || h.path)}</span>
                <span class="text-[10px] font-mono text-primary-600 dark:text-primary-400">${_stEsc(h.source)} · score ${_stEsc(h.score)} · bm25 ${_stEsc(h.bm25Score ?? 0)} · vec ${_stEsc(h.vectorScore ?? 0)} · rerank ${_stEsc(h.rerankScore ?? 0)}</span>
            </div>
            <div class="text-[11px] font-mono text-slate-400">${_stEsc(h.path)}</div>
            <p class="text-xs text-slate-600 dark:text-slate-300 whitespace-pre-wrap">${_stEsc(h.snippet)}</p>
        </div>
    `).join('');
}

async function osLoadMemoryIndexStatus() {
    try {
        const res = await fetch('/api/memory/index-status');
        const data = await res.json();
        const badge = document.getElementById('os-mem-index-badge');
        if (badge && res.ok) {
            badge.textContent = `Index: ${data.mode === 'semantic_gemini' ? data.model : 'offline fallback'} (${data.cachedVectors}/${data.totalChunks} chunks)`;
        }
    } catch (_) { /* ignore */ }
}

async function osReindexSemanticMemory() {
    const statusEl = document.getElementById('os-mem-status');
    if (statusEl) statusEl.textContent = 'Indexing chunks…';
    try {
        const res = await fetch('/api/memory/reindex', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const data = await res.json();
        if (statusEl) {
            statusEl.textContent = data.mode === 'semantic_gemini'
                ? `Indexed ${data.indexedNew} new chunk(s) (${data.cachedTotal} total cached, ${data.model}).`
                : 'No semantic embedding provider configured — offline fallback remains active.';
        }
        await osLoadMemoryIndexStatus();
    } catch (_) {
        if (statusEl) statusEl.textContent = 'Reindex failed; offline fallback remains active.';
    }
}

async function osConsolidateMemory(commit) {
    const statusEl = document.getElementById('os-mem-status');
    const box = document.getElementById('os-mem-results');
    if (statusEl) statusEl.textContent = commit ? 'Committing consolidation…' : 'Previewing consolidation…';
    const res = await fetch('/api/memory/consolidate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commit: Boolean(commit) }),
    });
    const data = await res.json();
    if (!res.ok) {
        if (statusEl) statusEl.textContent = data.error || 'Consolidation failed.';
        return;
    }
    if (statusEl) {
        statusEl.textContent = data.committed
            ? `Saved ${data.targetPath} (${data.duplicateLinesRemoved} duplicates removed${data.backupFile ? `, backup ${data.backupFile}` : ''}).`
            : `Preview ready: ${data.fileCount} files, ${data.sessionCount} sessions, ${data.duplicateLinesRemoved} duplicate lines.`;
    }
    if (box) {
        box.innerHTML = `<div class="p-4 rounded-xl bg-panel border border-slate-200 dark:border-slate-800 space-y-2">
            <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-semibold text-slate-900 dark:text-slate-100">${data.committed ? 'Committed Summary' : 'Consolidation Preview'} · ${_stEsc(data.targetPath)}</span>
                <span class="text-[10px] font-mono text-slate-500">${_stEsc(data.duplicateLinesRemoved)} duplicates removed</span>
            </div>
            <pre class="p-3 rounded-lg bg-slate-950 text-emerald-300 font-mono text-xs overflow-auto max-h-72 whitespace-pre-wrap">${_stEsc(data.summaryPreview || '')}</pre>
        </div>`;
    }
}

async function osDownloadMemoryBackup() {
    const res = await fetch('/api/memory/backup');
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'cowagent-memory-backup.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

async function osRestoreMemoryFile(e) {
    const file = e && e.target && e.target.files ? e.target.files[0] : null;
    if (!file) return;
    const statusEl = document.getElementById('os-mem-status');
    try {
        const text = await file.text();
        const backup = JSON.parse(text);
        const res = await fetch('/api/memory/restore', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'merge', backup }),
        });
        const data = await res.json();
        if (statusEl) {
            statusEl.textContent = res.ok && data.ok
                ? `Restored ${data.restoredMemories} memory file(s) & ${data.restoredKnowledge} knowledge doc(s)${data.preRestoreBackup ? ` (backup: ${data.preRestoreBackup})` : ''}.`
                : (data.error || 'Restore failed.');
        }
    } catch (err) {
        if (statusEl) statusEl.textContent = `Invalid backup JSON: ${err?.message || err}`;
    } finally {
        e.target.value = '';
    }
}

// --- Multi-Agent Teams ---
let _teamSaved = [];

async function teamsLoad() {
    const res = await fetch('/api/teams/roles');
    const data = await res.json();
    if (!res.ok) return;
    _teamRoles = data.roles || [];
    _teamSaved = data.teams || [];

    const grid = document.getElementById('team-roles-grid');
    if (grid) {
        grid.innerHTML = _teamRoles.map(r => {
            const selected = _teamSelectedRoles.has(r.id);
            return `<button type="button" onclick="teamToggleRole('${_stEsc(r.id)}')" class="p-3 rounded-xl border text-left transition cursor-pointer ${selected ? 'border-primary-500 bg-primary-500/10' : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/50'}">
                <div class="flex items-center justify-between gap-2 mb-1">
                    <i class="fas ${_stEsc(r.icon)} text-xs" style="color:${_stEsc(r.color)}" aria-hidden="true"></i>
                    <span class="text-[10px] font-mono text-slate-400">${r.installed ? 'installed' : 'preset'}</span>
                </div>
                <div class="text-xs font-semibold text-slate-900 dark:text-slate-100">${_stEsc(r.name)}</div>
                <div class="text-[11px] text-slate-500 mt-0.5 line-clamp-2">${_stEsc(r.description)}</div>
            </button>`;
        }).join('');
    }

    const savedEl = document.getElementById('team-saved-list');
    if (savedEl) {
        savedEl.innerHTML = _teamSaved.map(t => `
            <div class="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1 text-[11px]">
                <button type="button" onclick="teamApplyPreset('${_stEsc(t.id)}')" class="font-medium text-slate-700 dark:text-slate-200 hover:text-primary-600 cursor-pointer" title="${_stEsc(t.description || '')}">${_stEsc(t.name)} <span class="font-mono text-[10px] text-slate-400">(${_stEsc((t.roleIds || []).length)})</span></button>
                ${String(t.id).startsWith('teamdef_') ? `<button type="button" onclick="teamDeletePreset('${_stEsc(t.id)}')" aria-label="Delete team" class="text-slate-400 hover:text-red-500 cursor-pointer pl-1">×</button>` : ''}
            </div>
        `).join('');
    }

    const runsEl = document.getElementById('team-runs-list');
    if (runsEl) {
        const runs = data.runs || [];
        runsEl.innerHTML = runs.length ? runs.map(run => {
            const waveCount = Array.isArray(run.checkpoints) ? run.checkpoints.length : 0;
            const statusCls = run.status === 'completed' ? 'text-emerald-600 dark:text-emerald-400'
                : run.status === 'paused' ? 'text-amber-600 dark:text-amber-400'
                : run.status === 'failed' ? 'text-red-600 dark:text-red-400'
                : 'text-slate-500';
            return `
            <div class="p-4 rounded-xl bg-panel border border-slate-200 dark:border-slate-800 space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <span class="text-xs font-semibold text-slate-900 dark:text-slate-100">${_stEsc(run.goal)}</span>
                    <div class="flex items-center gap-2">
                        <span class="text-[10px] font-mono ${statusCls}">${_stEsc(run.status)} · ${_stEsc(run.executionMode || 'tool_only_fallback')} · ${waveCount} wave(s)</span>
                        ${run.status === 'running' ? `<button type="button" onclick="teamPauseRun('${_stEsc(run.id)}')" class="text-[11px] px-2.5 py-1 rounded border border-amber-400 text-amber-700 dark:text-amber-300 cursor-pointer">Pause</button>` : ''}
                        ${run.status === 'paused' ? `<button type="button" onclick="teamResumeRun('${_stEsc(run.id)}')" class="text-[11px] px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-700 text-white cursor-pointer">Resume</button>` : ''}
                        ${run.status === 'running' || run.status === 'paused' ? `<button type="button" onclick="teamCancelRun('${_stEsc(run.id)}')" class="text-[11px] px-2.5 py-1 rounded border border-red-400 text-red-600 dark:text-red-400 cursor-pointer">Cancel</button>` : ''}
                    </div>
                </div>
                <div class="text-[11px] text-slate-500">${_stEsc(run.summary || '')}</div>
                ${run.aiReview ? `<div class="p-2.5 rounded-lg border border-primary-500/30 bg-primary-500/5 text-xs text-slate-700 dark:text-slate-200 whitespace-pre-wrap"><strong class="text-[10px] uppercase tracking-wider text-primary-600 dark:text-primary-400 block mb-0.5">AI Reviewer Synthesis</strong>${_stEsc(run.aiReview)}</div>` : ''}
                <div class="space-y-1.5">
                    ${(run.steps || []).map(st => `<div class="text-[11px] font-mono p-2 rounded-lg bg-slate-50 dark:bg-slate-900 space-y-1">
                        <div class="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
                            <span><strong class="text-slate-700 dark:text-slate-200">${_stEsc(st.roleName)}</strong>${st.delegatedFrom ? ` via ${_stEsc(st.delegatedFrom)}` : ''}</span>
                            <span>${_stEsc(st.toolUsed || 'analysis')} · ${st.aiUsed ? `ai:${_stEsc(st.modelUsed || 'model')}` : 'tool-only'} · ${_stEsc(st.status)} · ${_stEsc(st.durationMs ?? 0)}ms</span>
                        </div>
                        <div class="text-slate-700 dark:text-slate-300 whitespace-pre-wrap">${_stEsc(st.output)}</div>
                        ${st.aiAnalysis ? `<div class="text-primary-700 dark:text-primary-300 font-sans text-[11px] whitespace-pre-wrap border-t border-slate-200 dark:border-slate-800 pt-1">${_stEsc(st.aiAnalysis)}</div>` : ''}
                    </div>`).join('')}
                </div>
            </div>`;
        }).join('') : '<div class="p-4 rounded-xl bg-panel border border-slate-200 dark:border-slate-800 text-xs text-slate-500">No delegation runs yet.</div>';
    }
}

function teamToggleRole(id) {
    if (_teamSelectedRoles.has(id)) _teamSelectedRoles.delete(id);
    else _teamSelectedRoles.add(id);
    teamsLoad();
}

function teamApplyPreset(teamId) {
    const t = _teamSaved.find(x => x.id === teamId);
    if (!t) return;
    _teamSelectedRoles = new Set(t.roleIds || []);
    teamsLoad();
}

function teamSavePreset() {
    const bar = document.getElementById('team-save-bar');
    const input = document.getElementById('team-save-name');
    if (bar) bar.classList.remove('hidden');
    if (input) { input.value = ''; input.focus(); }
}

async function teamConfirmSavePreset() {
    const input = document.getElementById('team-save-name');
    const name = (input?.value || '').trim();
    if (!name) return;
    const roleIds = Array.from(_teamSelectedRoles);
    if (!roleIds.length) return;
    await fetch('/api/teams', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, roleIds, maxConcurrent: 3, maxDepth: 2 }),
    });
    document.getElementById('team-save-bar')?.classList.add('hidden');
    await teamsLoad();
}

async function teamDeletePreset(id) {
    await fetch(`/api/teams/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await teamsLoad();
}

async function teamInstallRoles() {
    await fetch('/api/teams/roles/install', { method: 'POST' });
    await teamsLoad();
    if (typeof loadAgentCatalog === 'function') loadAgentCatalog();
}

async function teamDelegate(e) {
    if (e && e.preventDefault) e.preventDefault();
    const goalInput = document.getElementById('team-goal-input');
    const goal = (goalInput?.value || '').trim();
    if (!goal) return;
    const mode = document.getElementById('team-mode-select')?.value === 'sequential' ? 'sequential' : 'parallel';
    const roleIds = Array.from(_teamSelectedRoles);
    const btn = document.getElementById('team-run-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Running…'; }
    try {
        await fetch('/api/teams/delegate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ goal, roleIds, mode }),
        });
        if (goalInput) goalInput.value = '';
        await teamsLoad();
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Run Team'; }
    }
}

async function teamResumeRun(id) {
    await fetch(`/api/teams/runs/${encodeURIComponent(id)}/resume`, { method: 'POST' });
    await teamsLoad();
}

async function teamPauseRun(id) {
    await fetch(`/api/teams/runs/${encodeURIComponent(id)}/pause`, { method: 'POST' });
    await teamsLoad();
}

async function teamCancelRun(id) {
    await fetch(`/api/teams/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    await teamsLoad();
}

// --- Computer Control Adapter ---
async function computerLoad() {
    try {
        const [stRes, actRes] = await Promise.all([
            fetch('/api/computer/status'),
            fetch('/api/computer/activity'),
        ]);
        const st = await stRes.json();
        const act = await actRes.json();
        const grid = document.getElementById('comp-status-grid');
        if (grid && stRes.ok) {
            grid.innerHTML = [
                ['Active Adapter', st.adapterId || 'unsupported'],
                ['Host Platform', `${st.platform}/${st.arch}`],
                ['Desktop Control', st.available ? 'Ready' : 'Unavailable (headless)'],
            ].map(([k, v]) => `<div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div class="text-[10px] text-slate-500">${_stEsc(k)}</div><div class="font-mono font-semibold text-slate-800 dark:text-slate-100 mt-0.5">${_stEsc(v)}</div></div>`).join('');
        }
        const missEl = document.getElementById('comp-missing');
        if (missEl && stRes.ok) {
            const miss = st.missingRequirements || [];
            missEl.innerHTML = miss.length
                ? miss.map(m => `<div class="p-2 rounded-lg border border-amber-500/30 bg-amber-500/5 text-amber-800 dark:text-amber-300 text-[11px]">Missing: ${_stEsc(m)}</div>`).join('')
                : '<div class="text-emerald-600 dark:text-emerald-400 text-[11px]">All host desktop requirements detected.</div>';
        }
        const setupEl = document.getElementById('comp-setup');
        if (setupEl && stRes.ok) {
            setupEl.innerHTML = '<div class="font-semibold text-slate-800 dark:text-slate-200 mb-1">Host Setup Requirements</div>'
                + (st.setupInstructions || []).map(line => `<div class="text-[11px] text-slate-600 dark:text-slate-300">• ${_stEsc(line)}</div>`).join('');
        }
        const actEl = document.getElementById('comp-activity');
        if (actEl && actRes.ok) {
            const items = act.activity || [];
            actEl.innerHTML = items.length
                ? items.slice(0, 15).map(e => `<div class="flex justify-between gap-2 border-b border-slate-100 dark:border-slate-800/60 py-1 font-mono text-[11px]"><span>${_stEsc(e.action)} (${_stEsc(e.status)})</span><span class="truncate text-slate-500">${_stEsc(e.detail)}</span></div>`).join('')
                : '<div class="text-slate-400">No desktop actions logged yet.</div>';
        }
    } catch (_) { /* ignore */ }
}
