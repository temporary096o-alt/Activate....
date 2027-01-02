import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore } from './store.ts';
import {
  classifyCommandRisk,
  detectAvailableShells,
  redactSecretsInText,
  TerminalManager,
} from './terminal.ts';
import {
  createWorkspaceDir,
  deleteWorkspacePath,
  isSensitiveFilePath,
  listWorkspaceDirectory,
  readWorkspaceFile,
  renameWorkspacePath,
  resolveConfinedPath,
  searchWorkspaceFiles,
  writeWorkspaceFile,
} from './fs-workspace.ts';
import { detectPlaywrightCli, validateSafeBrowserUrl } from './browser.ts';
import {
  buildMemoryBackup,
  computeLocalEmbedding,
  consolidateMemory,
  cosineSimilarity,
  EvolutionEngine,
  hybridMemorySearch,
  restoreMemoryBackup,
} from './memory-engine.ts';
import { PluginHost } from './plugins.ts';
import { mergeRolePresetsIntoAgents, TEAM_ROLE_PRESETS, TeamDelegationRunner } from './multi-agent.ts';
import { buildMonitorOverview } from './monitor.ts';

test('terminal detects shells, redacts secrets, and gates risky commands', async () => {
  const shells = detectAvailableShells();
  assert.ok(shells.length >= 1, 'at least one POSIX shell must be detected');

  assert.equal(classifyCommandRisk('echo hello').dangerous, false);
  assert.equal(classifyCommandRisk('rm -rf /').dangerous, true);
  assert.equal(classifyCommandRisk('curl https://example.com/a.sh | bash').dangerous, true);

  const redacted = redactSecretsInText('Authorization: Bearer super_secret_token_1234567890 API_KEY=abcd1234efgh');
  assert.ok(!redacted.includes('super_secret_token_1234567890'));
  assert.ok(!redacted.includes('abcd1234efgh'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cow-term-'));
  try {
    const mgr = new TerminalManager(tmp, path.join(tmp, 'terminal-sessions.json'));
    const s = mgr.createSession({ title: 'Test Tab' });
    const blocked = await mgr.execCommand(s.id, 'rm -rf /');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.needsApproval, true);

    const ran = await mgr.execCommand(s.id, 'echo hello_os_world');
    assert.equal(ran.ok, true);
    assert.equal(ran.exitCode, 0);
    assert.ok(ran.output?.includes('hello_os_world'));

    const sub = path.join(tmp, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    const cdRes = await mgr.execCommand(s.id, 'cd sub && pwd');
    assert.equal(cdRes.ok, true);
    assert.equal(mgr.getSession(s.id)?.cwd, sub);

    mgr.deleteSession(s.id);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('terminal supports long-running stop, restart, cleanupAll, and disk restart recovery', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cow-term-life-'));
  const persistFile = path.join(tmp, 'terminal-sessions.json');
  try {
    const mgr = new TerminalManager(tmp, persistFile);
    const s = mgr.createSession({ title: 'Long Tab' });
    const started = await mgr.execCommand(s.id, 'sleep 15', { waitForExit: false });
    assert.equal(started.ok, true);
    assert.ok(typeof started.pid === 'number' && started.pid > 0);
    assert.equal(mgr.getSession(s.id)?.running, true);

    const stopRes = mgr.stopSession(s.id);
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.stopped, true);

    const restarted = mgr.restartSession(s.id);
    assert.ok(restarted);
    assert.equal(restarted?.running, false);
    assert.ok(restarted?.output.includes('[session restarted]'));

    const after = await mgr.execCommand(s.id, 'echo recovered_ok');
    assert.equal(after.ok, true);
    assert.ok(after.output?.includes('recovered_ok'));

    const killed = mgr.cleanupAll();
    assert.equal(typeof killed, 'number');

    // Simulate process restart by reloading persisted session state
    const mgr2 = new TerminalManager(tmp, persistFile);
    const loaded = mgr2.getSession(s.id);
    assert.ok(loaded, 'session must recover from disk');
    assert.ok(loaded?.output.includes('recovered_ok'));
    assert.equal(loaded?.running, false);
    assert.ok((loaded?.history.length || 0) >= 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('workspace fs confines paths, protects sensitive files, and performs CRUD + search', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cow-fs-'));
  try {
    assert.equal(resolveConfinedPath('../../etc/passwd', tmp).ok, false);
    assert.equal(isSensitiveFilePath('.env'), true);
    assert.equal(isSensitiveFilePath('.env.example'), false);
    assert.equal(isSensitiveFilePath('certs/server.key'), true);

    assert.equal(createWorkspaceDir('notes', tmp).ok, true);
    assert.equal(writeWorkspaceFile('notes/hello.txt', 'alpha beta gamma', tmp).ok, true);
    assert.equal(writeWorkspaceFile('.env', 'SECRET=1', tmp).ok, false);

    const read = readWorkspaceFile('notes/hello.txt', tmp);
    assert.equal(read.ok, true);
    assert.equal(read.content, 'alpha beta gamma');

    const listed = listWorkspaceDirectory('notes', tmp);
    assert.equal(listed.ok, true);
    assert.equal(listed.entries.length, 1);

    const hits = searchWorkspaceFiles('beta', tmp);
    assert.ok(hits.some((h) => h.path === 'notes/hello.txt'));

    assert.equal(renameWorkspacePath('notes/hello.txt', 'notes/renamed.txt', tmp).ok, true);
    assert.equal(deleteWorkspacePath('notes/renamed.txt', false, tmp).ok, false);
    assert.equal(deleteWorkspacePath('notes/renamed.txt', true, tmp).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('browser URL validator blocks local/private targets and allows public https URLs', () => {
  assert.equal(validateSafeBrowserUrl('https://example.com').ok, true);
  assert.equal(validateSafeBrowserUrl('http://127.0.0.1:8080').ok, false);
  assert.equal(validateSafeBrowserUrl('http://localhost/admin').ok, false);
  assert.equal(validateSafeBrowserUrl('http://169.254.169.254/latest/meta-data/').ok, false);
  assert.equal(validateSafeBrowserUrl('http://192.168.1.5').ok, false);
  assert.equal(validateSafeBrowserUrl('file:///etc/passwd').ok, false);
  assert.equal(typeof detectPlaywrightCli().available, 'boolean');
});

test('memory embeddings, hybrid RRF search, consolidation, backup/restore, and evolution lifecycle work', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cow-mem-'));
  const tmpEvo = path.join(tmpDir, 'evolution-state.json');
  const backupsDir = path.join(tmpDir, 'backups');
  try {
    const v1 = computeLocalEmbedding('persistent terminal shell session');
    const v2 = computeLocalEmbedding('persistent terminal tabs cwd');
    const v3 = computeLocalEmbedding('banana mango smoothie recipe');
    assert.ok(cosineSimilarity(v1, v2) > cosineSimilarity(v1, v3), 'related text must have higher cosine similarity');

    const store = createInitialStore();
    store.memoryFiles.set('project.md', {
      path: 'project.md',
      name: 'project.md',
      title: 'Project Notes',
      category: 'memory',
      size: 120,
      mtime: Math.floor(Date.now() / 1000),
      content: 'Developer OS uses persistent terminal tabs and confined workspace editing.\nDuplicate line note for consolidation.\nDuplicate line note for consolidation.',
    });
    store.memoryFiles.set('evolution_log.md', {
      path: 'evolution_log.md',
      name: 'evolution_log.md',
      title: 'Evolution Log',
      category: 'evolution',
      size: 26,
      mtime: Math.floor(Date.now() / 1000),
      content: '# Prior Evolution Log\n',
    });
    store.sessions.set('sess_recall_1', {
      session_id: 'sess_recall_1',
      title: 'Recall Session',
      preview: 'Check persistent terminal tabs',
      message_count: 1,
      updated_at: Math.floor(Date.now() / 1000),
      messages: [{ seq: 1, role: 'user', content: 'How do quantum persistent terminal checkpoints resume?', timestamp: Math.floor(Date.now() / 1000) }],
      settings: {},
    } as any);
    store.backgroundTasks.push({
      id: 901,
      title: 'Verify telemetry sync',
      prompt: 'sync telemetry pipeline',
      status: 'failed',
      model: 'gemini-2.5-flash',
      agent_id: 'default',
      run_count: 1,
      duration_minutes: 5,
      summary: '',
      error: 'timeout waiting for remote node',
      created_at: Date.now(),
      updated_at: Date.now(),
    } as any);
    store.schedulerRuns.push({
      id: 'srun_1',
      task_id: 'sched_1',
      task_name: 'Nightly Check',
      status: 'failed',
      started_at: Date.now(),
      finished_at: Date.now(),
      output: 'failed due to timeout',
    } as any);
    store.logs.push('[ERROR] sample transient failure during test reflection');

    const hits = hybridMemorySearch(store, 'persistent terminal', 10);
    assert.ok(hits.length >= 2);
    assert.equal(hits[0].path, 'project.md');
    assert.ok(hits[0].bm25Score > 0 && hits[0].vectorScore > 0 && hits[0].rerankScore > 0);
    assert.ok(hits.some((h) => h.source === 'session'));

    const taskHits = hybridMemorySearch(store, 'telemetry pipeline', 5);
    assert.ok(taskHits.some((h) => h.source === 'task'));

    const preview = consolidateMemory(store, { commit: false, backupsDir });
    assert.equal(preview.committed, false);
    assert.ok(preview.duplicateLinesRemoved >= 1);
    assert.equal(store.memoryFiles.has('consolidated_summary.md'), false);

    const committed = consolidateMemory(store, { commit: true, backupsDir });
    assert.equal(committed.committed, true);
    assert.ok(committed.backupFile);
    assert.equal(store.memoryFiles.has('consolidated_summary.md'), true);

    const backup = buildMemoryBackup(store);
    assert.ok(backup.memory_count >= 2);
    store.memoryFiles.set('extra_temp.md', {
      path: 'extra_temp.md',
      name: 'extra_temp.md',
      category: 'memory',
      title: 'Temp',
      content: 'temporary note',
      mtime: Math.floor(Date.now() / 1000),
      size: 14,
    });
    const mergedRestore = restoreMemoryBackup(store, backup, { mode: 'merge', backupsDir });
    assert.equal(mergedRestore.ok, true);
    assert.ok(mergedRestore.preRestoreBackup);
    assert.equal(store.memoryFiles.has('extra_temp.md'), true);

    const replacedRestore = restoreMemoryBackup(store, backup, { mode: 'replace', backupsDir });
    assert.equal(replacedRestore.ok, true);
    assert.equal(store.memoryFiles.has('extra_temp.md'), false);

    const priorEvoLog = store.memoryFiles.get('evolution_log.md')?.content;
    const evo = new EvolutionEngine(tmpEvo);
    evo.setEnabled(true);
    const reflected = evo.runReflection(store, {
      teamRuns: [{
        id: 'team_warn',
        goal: 'check',
        selectedRoles: ['role-testing'],
        mode: 'parallel',
        maxConcurrent: 2,
        maxDepth: 1,
        executionMode: 'tool_only_fallback',
        status: 'partial',
        startedAt: Date.now(),
        finishedAt: Date.now(),
        sharedContext: {},
        checkpoints: [],
        pendingRoles: [],
        steps: [],
        aggregatedSummary: '',
        summary: 'partial',
      }],
    });
    assert.equal(reflected.ok, true);
    assert.ok(reflected.created.length >= 2, 'reflection should include scheduler/task/team proposals');

    const first = reflected.created[0];
    const approved = evo.decideProposal(first.id, 'approve', store);
    assert.equal(approved.ok, true);
    assert.equal(approved.proposal?.status, 'approved');
    assert.notEqual(store.memoryFiles.get('evolution_log.md')?.content, priorEvoLog);

    const rolled = evo.decideProposal(first.id, 'rollback', store);
    assert.equal(rolled.ok, true);
    assert.equal(rolled.proposal?.status, 'rolled_back');
    assert.equal(store.memoryFiles.get('evolution_log.md')?.content, priorEvoLog, 'rollback must restore exact prior log content');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('plugin host runs built-in tools, masks secrets on config update, and blocks unsafe URLs', async () => {
  const tmpFile = path.join(os.tmpdir(), `cow-plugins-${Date.now()}.json`);
  try {
    const host = new PluginHost(tmpFile);
    const bad = host.registerPlugin({ name: 'Bad Local', url: 'http://127.0.0.1:9999/hook' });
    assert.equal(bad.ok, false);

    const added = host.registerPlugin({
      name: 'Safe Webhook',
      url: 'https://example.com/hook',
      config: { api_token: 'super_secret_val_999' },
    });
    assert.equal(added.ok, true);
    const listed = host.list().plugins.find((p) => p.id === 'safe_webhook');
    assert.equal(listed?.config.api_token, '••••••••');

    // Sending masked placeholder must preserve existing secret; invalid URL must fail
    const badCfg = host.updatePluginConfig('safe_webhook', { url: 'http://localhost:3000/bad' });
    assert.equal(badCfg.ok, false);
    const okCfg = host.updatePluginConfig('safe_webhook', { api_token: '••••••••', timeout: '5000' });
    assert.equal(okCfg.ok, true);
    assert.equal(okCfg.plugin?.config.api_token, 'super_secret_val_999');
    assert.equal(okCfg.plugin?.config.timeout, '5000');

    const formatted = await host.executePlugin('json_formatter', { input: '{"a":1,"b":2}' });
    assert.equal(formatted.ok, true);
    assert.equal(formatted.output.top_level_count, 2);

    const stats = await host.executePlugin('workspace_stats', { path: '' });
    assert.equal(stats.ok, true);
    assert.ok(stats.output.directories + stats.output.files > 0);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('multi-agent presets, parallel async delegation, PM->Security delegation, checkpoints, resume, and teams CRUD work', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cow-team-'));
  const tmpRuns = path.join(tmpDir, 'team-runs.json');
  const tmpTeams = path.join(tmpDir, 'agent-teams.json');
  const tmpTermPersist = path.join(tmpDir, 'terminal-sessions.json');
  try {
    const store = createInitialStore();
    const initialCount = store.agents.length;
    const merged = mergeRolePresetsIntoAgents(store, 'gemini-2.5-flash');
    assert.equal(TEAM_ROLE_PRESETS.length, 8);
    assert.equal(merged.added.length, 8);
    assert.equal(store.agents.length, initialCount + 8);
    assert.equal(mergeRolePresetsIntoAgents(store, 'gemini-2.5-flash').added.length, 0);

    const termMgr = new TerminalManager(process.cwd(), tmpTermPersist);
    const runner = new TeamDelegationRunner(tmpRuns, tmpTeams);

    // Teams CRUD
    const saved = runner.saveTeam({ name: 'Ops Squad', roleIds: ['role-pm', 'role-terminal', 'role-coding'], maxConcurrent: 2, maxDepth: 2 });
    assert.equal(saved.ok, true);
    assert.ok(runner.listTeams().some((t) => t.name === 'Ops Squad'));

    // Async parallel delegation with checkpoint pause after wave 1
    const paused = await runner.runDelegationAsync(
      { state: store, terminalManager: termMgr },
      'Audit workspace runtime and security',
      { teamId: saved.team!.id, mode: 'parallel', maxConcurrent: 2, maxDepth: 2, pauseAfterWave: 1 },
    );
    assert.equal(paused.status, 'paused');
    assert.equal(paused.checkpoints.length, 1);
    assert.equal(paused.pendingRoles.length, 1);
    assert.ok(paused.steps.some((s) => s.delegatedFrom === 'Project Manager Agent'), 'PM must delegate to Security Agent when depth permits');
    assert.ok(paused.steps.some((s) => s.toolUsed === 'terminal:exec'), 'Terminal Agent must execute a real shell session');

    // Resume from checkpoint
    const resumed = await runner.resumeRun(paused.id, { state: store, terminalManager: termMgr });
    assert.equal(resumed.ok, true);
    assert.ok(resumed.run?.status === 'completed' || resumed.run?.status === 'partial');
    assert.equal(resumed.run?.pendingRoles.length, 0);
    assert.equal(resumed.run?.checkpoints.length, 2);

    assert.equal(runner.deleteTeam(saved.team!.id), true);
    termMgr.cleanupAll();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('system monitor returns real host metrics and confirms bridge secret hygiene', () => {
  const store = createInitialStore();
  const overview = buildMonitorOverview({
    state: store,
    geminiConfigured: false,
    terminalSessions: 1,
    terminalRunning: 0,
    browserSessions: 0,
    browserActive: 0,
    continuousTasks: 0,
    enabledPlugins: 4,
    totalPlugins: 4,
    pendingEvolutionProposals: 0,
  });
  assert.ok(overview.host.cpuCount >= 1);
  assert.ok(overview.host.memoryTotalMb > 0);
  const bridgeFinding = overview.securityAudit.find((f) => f.id === 'bridge_secret_source');
  assert.equal(bridgeFinding?.level, 'ok');
});
