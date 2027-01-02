/* Developer OS: System Monitor & Safety Hygiene View */
function _monEsc(v) {
    return String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function _monFmtUptime(sec) {
    const s = Math.max(0, Number(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
}

async function loadMonitorView() {
    try {
        const res = await fetch('/api/monitor/overview');
        const data = await res.json();
        if (!res.ok) return;

        const updated = document.getElementById('mon-updated');
        if (updated) updated.textContent = `Updated ${new Date(data.timestamp).toLocaleTimeString()} · ${data.host.platform}/${data.host.arch}`;

        const cards = document.getElementById('mon-host-cards');
        if (cards) {
            cards.innerHTML = [
                { label: 'Memory Used', value: `${data.host.memoryUsedPct}%`, sub: `${data.host.memoryTotalMb - data.host.memoryFreeMb} / ${data.host.memoryTotalMb} MB` },
                { label: 'Node Process', value: `${data.host.processRssMb} MB`, sub: `Heap ${data.host.processHeapUsedMb} MB · ${data.host.nodeVersion}` },
                { label: 'CPU Cores / Load', value: `${data.host.cpuCount} cores`, sub: `load ${data.host.loadAvg.join(', ')}` },
                { label: 'Server Uptime', value: _monFmtUptime(data.host.processUptimeSec), sub: `Host ${_monFmtUptime(data.host.uptimeSec)}` },
            ].map(c => `
                <div class="p-4 rounded-xl bg-panel border border-slate-200 dark:border-slate-800">
                    <div class="text-[11px] text-slate-500">${_monEsc(c.label)}</div>
                    <div class="text-lg font-semibold text-slate-900 dark:text-slate-100 mt-0.5">${_monEsc(c.value)}</div>
                    <div class="text-[11px] font-mono text-slate-400 mt-0.5">${_monEsc(c.sub)}</div>
                </div>
            `).join('');
        }

        const rtEl = document.getElementById('mon-runtimes');
        if (rtEl) {
            const shells = (data.runtimes.shells || []).map(s => `${s.label} (${s.path})`).join(', ') || 'none';
            rtEl.innerHTML = [
                ['Shells', shells],
                ['playwright-cli', data.runtimes.playwrightCli.available ? `Ready (${data.runtimes.playwrightCli.path})` : 'Not installed'],
                ['Git', data.runtimes.gitAvailable ? 'Available' : 'Not found'],
                ['Python 3', data.runtimes.pythonAvailable ? 'Available' : 'Not found'],
            ].map(([k, v]) => `<div class="flex justify-between gap-3 border-b border-slate-100 dark:border-slate-800/70 pb-1.5"><span class="text-slate-500">${_monEsc(k)}</span><span class="font-mono text-right text-slate-800 dark:text-slate-200">${_monEsc(v)}</span></div>`).join('');
        }

        const svcEl = document.getElementById('mon-services');
        if (svcEl) {
            const r = data.activeResources;
            const s = data.services;
            svcEl.innerHTML = [
                ['Terminal sessions', `${r.terminalSessions} (${r.terminalRunning} running)`],
                ['Browser sessions', `${r.browserSessions} (${r.browserActive} active)`],
                ['Plugins enabled', `${r.enabledPlugins} / ${r.totalPlugins}`],
                ['MCP servers ready', `${s.mcpReady} / ${s.mcpTotal}`],
                ['Gemini configured', s.geminiConfigured ? 'Yes' : 'No'],
                ['Agents / Scheduled jobs', `${s.agentCount} / ${r.scheduledJobs}`],
                ['Memory / Knowledge docs', `${s.memoryFileCount} / ${s.knowledgeDocCount}`],
                ['Pending evolution proposals', `${r.pendingEvolutionProposals}`],
            ].map(([k, v]) => `<div class="flex justify-between gap-3 border-b border-slate-100 dark:border-slate-800/70 pb-1.5"><span class="text-slate-500">${_monEsc(k)}</span><span class="font-mono text-slate-800 dark:text-slate-200">${_monEsc(v)}</span></div>`).join('');
        }

        const auditEl = document.getElementById('mon-audit');
        if (auditEl) {
            auditEl.innerHTML = (data.securityAudit || []).map(item => `
                <div class="p-3 rounded-lg border ${item.level === 'ok' ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-amber-500/40 bg-amber-500/5'} flex items-start gap-2.5">
                    <i class="fas ${item.level === 'ok' ? 'fa-circle-check text-emerald-500' : 'fa-circle-exclamation text-amber-500'} text-xs mt-0.5" aria-hidden="true"></i>
                    <div class="text-xs">
                        <div class="font-semibold text-slate-900 dark:text-slate-100">${_monEsc(item.area)}</div>
                        <div class="text-slate-600 dark:text-slate-300">${_monEsc(item.message)}</div>
                    </div>
                </div>
            `).join('');
        }
    } catch (_) { /* ignore */ }
}
