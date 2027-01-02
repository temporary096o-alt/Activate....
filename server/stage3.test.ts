import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore, type CowAgentStoreState } from './store.ts';
import {
  TeamDelegationRunner,
  type AgentLlmRunner,
  type SubagentToolContext,
} from './multi-agent.ts';
import {
  getEmbeddingIndexStatus,
  hybridMemorySearchAsync,
  rebuildSemanticIndex,
  type SemanticEmbeddingProvider,
} from './memory-engine.ts';
import {
  ComputerControlManager,
  type ComputerControlAdapter,
  type ComputerRuntimeCapabilities,
} from './computer.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSubagentCtx(store: CowAgentStoreState, llmRunner?: AgentLlmRunner): SubagentToolContext {
  return {
    state: store,
    preferredModel: 'mock-primary-model',
    llmRunner,
    inspectMcp: () => ({ total: 1, ready: 1, tools: 3, offlineNames: [] }),
  };
}

test('multi-agent AI execution runs planner, per-agent prompts, dynamic DELEGATE, and final review', async () => {
  const tmpDir = makeTmpDir('cowagent-s3-team-');
  try {
    const store = createInitialStore();
    const runner = new TeamDelegationRunner(
      path.join(tmpDir, 'team-runs.json'),
      path.join(tmpDir, 'teams.json'),
    );

    const calls: Array<{ systemPrompt: string; userPrompt: string }> = [];
    const llmRunner: AgentLlmRunner = async ({ systemPrompt, userPrompt, model }) => {
      calls.push({ systemPrompt, userPrompt });
      if (systemPrompt.includes('Multi-Agent Coordinator')) {
        return {
          text: JSON.stringify([
            { roleId: 'role-research', task: 'Inspect memory and docs coverage' },
            { roleId: 'role-coding', task: 'Review workspace code hygiene' },
          ]),
          modelUsed: model || 'mock-primary-model',
          providerUsed: 'mock',
        };
      }
      if (systemPrompt.includes('Final Reviewer')) {
        return {
          text: 'Verified review: research & coding completed; security follow-up cleared.',
          modelUsed: model || 'mock-primary-model',
          providerUsed: 'mock',
        };
      }
      if (userPrompt.includes('role-research') || systemPrompt.toLowerCase().includes('research')) {
        return {
          text: 'Memory coverage looks healthy.\nDELEGATE: role-security | verify auth posture',
          modelUsed: model || 'mock-primary-model',
          providerUsed: 'mock',
        };
      }
      return {
        text: 'Completed specialist analysis.',
        modelUsed: model || 'mock-primary-model',
        providerUsed: 'mock',
      };
    };

    const run = await runner.runDelegationAsync(
      makeSubagentCtx(store, llmRunner),
      'Audit release readiness',
      { roleIds: ['role-research', 'role-coding'], mode: 'parallel', maxConcurrent: 2, maxDepth: 2 },
    );

    assert.equal(run.executionMode, 'ai_model');
    assert.ok(run.status === 'completed' || run.status === 'partial', `unexpected status: ${run.status}`);
    assert.equal(run.plan?.length, 2);
    assert.ok(run.aiReview && run.aiReview.includes('Verified review'));
    assert.ok(run.steps.some((s) => s.roleId === 'role-research' && s.aiUsed));
    assert.ok(run.steps.some((s) => s.roleId === 'role-security' && s.depth === 1 && s.delegatedFrom), 'DELEGATE signal should spawn depth-1 security step');
    assert.ok(calls.length >= 5, `expected planner + 2 roles + delegated security + reviewer calls, got ${calls.length}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('multi-agent falls back honestly to tool_only_fallback when model fails, and supports pause/resume/cancel', async () => {
  const tmpDir = makeTmpDir('cowagent-s3-team-fb-');
  try {
    const store = createInitialStore();
    const runner = new TeamDelegationRunner(
      path.join(tmpDir, 'team-runs.json'),
      path.join(tmpDir, 'teams.json'),
    );

    const failingLlm: AgentLlmRunner = async () => {
      throw new Error('upstream 503');
    };

    const fbRun = await runner.runDelegationAsync(
      makeSubagentCtx(store, failingLlm),
      'Check status without model',
      { roleIds: ['role-research', 'role-security'], mode: 'sequential', maxDepth: 1 },
    );
    assert.equal(fbRun.executionMode, 'tool_only_fallback');
    assert.ok(fbRun.steps.every((s) => !s.aiUsed));
    assert.ok(fbRun.steps.some((s) => Boolean(s.aiError)));

    // Pause after wave 1 then resume to completion
    const paused = await runner.runDelegationAsync(
      makeSubagentCtx(store, undefined),
      'Checkpointed run',
      { roleIds: ['role-research', 'role-coding', 'role-security'], mode: 'sequential', pauseAfterWave: 1, maxDepth: 1 },
    );
    assert.equal(paused.status, 'paused');
    assert.equal(paused.pendingRoles.length, 2);

    const pausedAgain = runner.pauseRun(paused.id);
    assert.equal(pausedAgain.ok, true);

    const cancelled = runner.cancelRun(paused.id);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.run?.status, 'cancelled');
    assert.equal(cancelled.run?.pendingRoles.length, 0);

    // Pause after wave 1 + resume to complete
    const paused2 = await runner.runDelegationAsync(
      makeSubagentCtx(store, undefined),
      'Resumable run',
      { roleIds: ['role-research', 'role-security'], mode: 'sequential', pauseAfterWave: 1, maxDepth: 1 },
    );
    assert.equal(paused2.status, 'paused');
    const resumed = await runner.resumeRun(paused2.id, makeSubagentCtx(store, undefined));
    assert.equal(resumed.ok, true);
    assert.ok(resumed.run?.status === 'completed' || resumed.run?.status === 'partial', `unexpected status: ${resumed.run?.status}`);
    assert.equal(resumed.run?.pendingRoles.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('semantic memory indexing caches vectors, ranks cosine matches, and falls back offline on failure', async () => {
  const tmpDir = makeTmpDir('cowagent-s3-mem-');
  const indexPath = path.join(tmpDir, 'memory-embeddings.json');
  try {
    const store = createInitialStore();
    store.memoryFiles.clear();
    store.knowledgeDocs.clear();
    store.sessions.clear();
    store.backgroundTasks = [];
    const nowSec = Math.floor(Date.now() / 1000);
    store.memoryFiles.set('alpha_note.md', {
      path: 'alpha_note.md',
      name: 'alpha_note.md',
      category: 'memory',
      title: 'Alpha Note',
      content: 'Orbital telemetry protocol and satellite launch checklist.',
      mtime: nowSec,
    } as any);
    store.memoryFiles.set('beta_note.md', {
      path: 'beta_note.md',
      name: 'beta_note.md',
      category: 'memory',
      title: 'Beta Note',
      content: 'Kitchen recipes for sourdough bread and olive focaccia.',
      mtime: nowSec,
    } as any);

    let embedCalls = 0;
    const provider: SemanticEmbeddingProvider = {
      model: 'mock-embed-v1',
      embed: async (text: string) => {
        embedCalls += 1;
        const lower = text.toLowerCase();
        // Deliberately assign semantic similarity even without literal keyword overlap ("spacecraft" <-> "orbital")
        if (lower.includes('orbital') || lower.includes('satellite') || lower.includes('spacecraft')) {
          return [0.99, 0.01, 0.0];
        }
        if (lower.includes('sourdough') || lower.includes('bread') || lower.includes('baking')) {
          return [0.0, 0.99, 0.01];
        }
        return [0.0, 0.0, 1.0];
      },
    };

    const idx1 = await rebuildSemanticIndex(store, provider, { indexPath, maxNewChunks: 50 });
    assert.equal(idx1.ok, true);
    assert.equal(idx1.mode, 'semantic_gemini');
    assert.ok(idx1.indexedNew >= 2);
    const firstCalls = embedCalls;

    // Second run should reuse cached chunk vectors
    const idx2 = await rebuildSemanticIndex(store, provider, { indexPath, maxNewChunks: 50 });
    assert.equal(idx2.indexedNew, 0);
    assert.ok(idx2.skipped >= 2);
    assert.equal(embedCalls, firstCalls);

    const status = getEmbeddingIndexStatus(store, { semanticConfigured: true, model: 'mock-embed-v1', indexPath });
    assert.equal(status.mode, 'semantic_gemini');
    assert.ok(status.cachedVectors >= 2);

    const semRes = await hybridMemorySearchAsync(store, 'spacecraft', { limit: 5, provider, indexPath });
    assert.equal(semRes.embeddingMode, 'semantic_gemini');
    assert.equal(semRes.hits[0]?.path, 'alpha_note.md');

    // Failing provider must fall back transparently to offline 96d mode
    const brokenProvider: SemanticEmbeddingProvider = {
      model: 'mock-embed-v1',
      embed: async () => {
        throw new Error('rate limited');
      },
    };
    const fbRes = await hybridMemorySearchAsync(store, 'sourdough', { limit: 5, provider: brokenProvider, indexPath });
    assert.equal(fbRes.embeddingMode, 'offline_fallback');
    assert.ok(fbRes.fallbackReason && fbRes.fallbackReason.includes('rate limited'));
    assert.ok(fbRes.hits.some((h) => h.path === 'beta_note.md'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ComputerControlManager gates mutating actions behind approval and redacts secrets in activity log', async () => {
  const tmpDir = makeTmpDir('cowagent-s3-comp-');
  const activityPath = path.join(tmpDir, 'computer-activity.json');
  try {
    // Real host adapter check on this headless Linux container must be honest
    const hostMgr = new ComputerControlManager({ activityPath });
    const hostStatus = hostMgr.getStatus();
    assert.ok(Array.isArray(hostStatus.availableAdapters) && hostStatus.availableAdapters.length === 3);
    if (os.platform() === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      assert.equal(hostStatus.available, false);
      assert.ok(hostStatus.missingRequirements.length > 0);
    }

    const fakeCaps: ComputerRuntimeCapabilities = {
      adapterId: 'linux-x11',
      platform: 'linux',
      arch: process.arch,
      available: true,
      displayAvailable: true,
      binariesFound: ['xdotool'],
      supportedActions: ['status', 'click', 'type'],
      missingRequirements: [],
      setupInstructions: [],
      approvalRequiredForInput: true,
    };
    const fakeAdapter: ComputerControlAdapter = {
      id: 'linux-x11',
      getCapabilities: () => fakeCaps,
      execute: async (action) => ({
        ok: true,
        action,
        adapterId: 'linux-x11',
        output: 'Authorization: Bearer super_secret_desktop_token_9876543210 API_KEY=abcd9876efgh',
        durationMs: 2,
      }),
    };

    const mockMgr = new ComputerControlManager({ adapter: fakeAdapter, activityPath: path.join(tmpDir, 'mock-act.json') });
    const blocked = await mockMgr.execute('click', { x: 10, y: 20 }, { approved: false });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'approval_required');
    assert.equal(blocked.requiresApproval, true);

    const allowed = await mockMgr.execute('click', { x: 10, y: 20 }, { approved: true });
    assert.equal(allowed.ok, true);

    const activity = mockMgr.getActivity(10);
    assert.equal(activity.length, 2);
    assert.equal(activity[1].status, 'blocked');
    assert.equal(activity[0].status, 'ok');
    assert.ok(!activity[0].detail.includes('super_secret_desktop_token_9876543210'));
    assert.ok(!activity[0].detail.includes('abcd9876efgh'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('multi-agent and memory modules remain completely isolated from Firebase Gemini Backup', () => {
  const multiAgentSrc = fs.readFileSync(path.resolve('server/multi-agent.ts'), 'utf8');
  const memorySrc = fs.readFileSync(path.resolve('server/memory-engine.ts'), 'utf8');
  const computerSrc = fs.readFileSync(path.resolve('server/computer.ts'), 'utf8');
  assert.ok(!multiAgentSrc.includes('firebase-gemini'));
  assert.ok(!memorySrc.includes('firebase-gemini'));
  assert.ok(!computerSrc.includes('firebase-gemini'));
});
