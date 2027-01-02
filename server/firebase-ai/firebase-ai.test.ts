import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FIREBASE_AI_MODELS,
  DEFAULT_FIREBASE_MODEL_ID,
  isFirebaseModelFreeEligible,
  normalizeFirebaseThinkingLevel,
} from './registry.ts';
import { classifyFirebaseAiError, FirebaseAiLogicService } from './service.ts';

function makeTempFiles() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-ai-test-'));
  const configPath = path.join(dir, 'firebase-applet-config.json');
  const statePath = path.join(dir, 'firebase-gemini-state.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      projectId: 'test-spark-project',
      appId: '1:123456:web:abcdef',
      apiKey: 'fake-test-key',
      authDomain: 'test-spark-project.firebaseapp.com',
    }),
  );
  return { dir, configPath, statePath };
}

test('registry excludes deprecated models, marks paid-only models, and validates thinking levels', () => {
  const ids = FIREBASE_AI_MODELS.map((m) => m.id);
  for (const deprecated of ['gemini-1.5-flash', 'gemini-1.5-pro', 'gemini-2.0-flash', 'gemini-pro']) {
    assert.ok(!ids.includes(deprecated), `Deprecated model ${deprecated} must not be present`);
  }
  assert.ok(ids.includes('gemini-helium'));
  assert.ok(ids.includes('gemini-4-hydrogen'));
  assert.ok(ids.includes('gemini-3.5-flash-lite'));
  assert.ok(ids.includes('gemini-3.8-flash'));

  assert.equal(isFirebaseModelFreeEligible('gemini-helium'), true);
  assert.equal(isFirebaseModelFreeEligible('gemini-4-hydrogen'), true);
  assert.equal(isFirebaseModelFreeEligible('gemini-3.5-flash-lite'), true);
  assert.equal(isFirebaseModelFreeEligible('gemini-4-neon'), false);
  assert.equal(isFirebaseModelFreeEligible('gemini-4-carbon'), false);
  assert.equal(isFirebaseModelFreeEligible('gemini-nano-banana-3'), false);

  // Firebase AI Logic does not support xhigh; gemini-4-hydrogen rejects minimal
  assert.equal(normalizeFirebaseThinkingLevel('gemini-helium', 'minimal'), 'minimal');
  assert.equal(normalizeFirebaseThinkingLevel('gemini-helium', 'xhigh'), 'minimal');
  assert.equal(normalizeFirebaseThinkingLevel('gemini-4-hydrogen', 'minimal'), 'low');
});

test('error classifier detects service_disabled, quota_exhausted, paid_required, and unavailable', () => {
  const disabled = classifyFirebaseAiError(
    new Error('Error fetching from https://firebasevertexai.googleapis.com/v1beta/projects/p/models/m:generateContent: [403 Forbidden] Permission denied on the service. ACCESS_DENIED'),
    'my-proj',
  );
  assert.equal(disabled.kind, 'service_disabled');
  assert.equal(disabled.httpStatus, 403);
  assert.ok(disabled.consoleUrl?.includes('my-proj/ailogic'));

  const quota = classifyFirebaseAiError(new Error('[429 Too Many Requests] RESOURCE_EXHAUSTED quota exceeded'), 'my-proj');
  assert.equal(quota.kind, 'quota_exhausted');
  assert.equal(quota.httpStatus, 429);

  const paid = classifyFirebaseAiError(new Error('[429] Quota limit: 0 for this model — billing required'), 'my-proj');
  assert.equal(paid.kind, 'paid_required');

  const missing = classifyFirebaseAiError(new Error('[404 Not Found] model is not found'), 'my-proj');
  assert.equal(missing.kind, 'unavailable');

  const appCheck = classifyFirebaseAiError(
    new Error('[401 Unauthorized] Firebase App Check token is invalid.'),
    'my-proj',
  );
  assert.equal(appCheck.kind, 'error');
  assert.equal(appCheck.httpStatus, 401);
  assert.ok(appCheck.consoleUrl?.includes('my-proj/appcheck/products'));
  assert.ok(appCheck.message.includes('Unenforce'));
});

test('service defaults backup OFF, blocks paid models, enforces daily quota cap, and tracks streaming usage', async () => {
  const { dir, configPath, statePath } = makeTempFiles();
  try {
    const svc = new FirebaseAiLogicService({
      configPath,
      statePath,
      customRunner: {
        generate: async ({ modelId, stream, onChunk }) => {
          if (stream) {
            onChunk?.('Hello ');
            onChunk?.(`from ${modelId}`);
          }
          return { text: `Hello from ${modelId}`, inputTokens: 12, outputTokens: 8 };
        },
      },
    });

    const initial = svc.getStatus();
    assert.equal(initial.useAsBackup, false);
    assert.equal(initial.freeOnlyMode, true);
    assert.equal(initial.selectedModel, DEFAULT_FIREBASE_MODEL_ID);
    assert.ok(initial.models.every((m) => m.testStatus === 'untested'));

    // Paid-only model must be blocked in settings and chat
    assert.throws(() => svc.updateSettings({ selectedModel: 'gemini-4-neon' }), /billing/);
    await assert.rejects(() => svc.chat({ prompt: 'hi', modelId: 'gemini-4-carbon' }), /billing/);

    // Backup toggle persists independently
    svc.updateSettings({ useAsBackup: true, dailyRequestCap: 2, selectedModel: 'gemini-helium' });
    assert.equal(svc.getStatus().useAsBackup, true);
    assert.equal(svc.getStatus().selectedModel, 'gemini-helium');

    // Streaming works and tracks isolated tokens
    const chunks: string[] = [];
    const res1 = await svc.chat({
      prompt: 'test stream',
      stream: true,
      onChunk: (d) => chunks.push(d),
    });
    assert.equal(chunks.join(''), 'Hello from gemini-helium');
    assert.equal(res1.usage.inputTokens, 12);
    assert.equal(res1.usage.outputTokens, 8);
    assert.equal(svc.getStatus().quota.requestsToday, 1);

    // Second request hits cap of 2 and sets quotaExhausted
    await svc.chat({ prompt: 'second', stream: false });
    assert.equal(svc.getStatus().quota.quotaExhausted, true);

    // Third request is immediately stopped
    await assert.rejects(() => svc.chat({ prompt: 'third' }), /safety cap|quota/i);

    // Reset restores counter cleanly
    svc.resetQuotaCounter();
    assert.equal(svc.getStatus().quota.requestsToday, 0);
    assert.equal(svc.getStatus().quota.quotaExhausted, false);

    // Verify persistence stayed strictly in statePath
    assert.ok(fs.existsSync(statePath));
    const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(persisted.useAsBackup, true);
    assert.equal(persisted.selectedModel, 'gemini-helium');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config override import/reset and Main Chat model list exclude paid-only models', async () => {
  const { dir, configPath, statePath } = makeTempFiles();
  try {
    const svc = new FirebaseAiLogicService({ configPath, statePath });
    assert.equal(svc.getStatus().configSource, 'default');
    assert.equal(svc.getStatus().project?.projectId, 'test-spark-project');

    const selectable = svc.getSelectableMainChatModels().map((m) => m.id);
    assert.ok(selectable.includes('gemini-helium'));
    assert.ok(selectable.includes('gemini-4-hydrogen'));
    assert.ok(selectable.includes('gemini-3.5-flash-lite'));
    assert.ok(!selectable.includes('gemini-4-neon'));
    assert.ok(!selectable.includes('gemini-4-carbon'));

    // Reject malformed or incomplete JSON
    await assert.rejects(() => svc.importConfigJson('{bad json'), /Invalid JSON/);
    await assert.rejects(() => svc.importConfigJson({ projectId: 'only-id' }), /missing required fields/);

    // Valid import writes override without mutating default configPath
    const next = await svc.importConfigJson(
      JSON.stringify({
        projectId: 'my-enabled-spark-proj',
        appId: '1:999:web:xyz',
        apiKey: 'fake-override-key',
      }),
    );
    assert.equal(next.configSource, 'override');
    assert.equal(next.project?.projectId, 'my-enabled-spark-proj');
    const orig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(orig.projectId, 'test-spark-project');

    // Valid import from Firebase Console JS snippet format (unquoted keys)
    const fromSnippet = await svc.importConfigJson(`
      const firebaseConfig = {
        apiKey: "fake-snippet-key",
        authDomain: "snippet-proj.firebaseapp.com",
        projectId: "snippet-proj",
        appId: "1:555:web:snip123"
      };
    `);
    assert.equal(fromSnippet.configSource, 'override');
    assert.equal(fromSnippet.project?.projectId, 'snippet-proj');

    // Reset reverts cleanly to default
    const reverted = await svc.resetConfigToDefault();
    assert.equal(reverted.configSource, 'default');
    assert.equal(reverted.project?.projectId, 'test-spark-project');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit Main Chat history stays isolated and transient 503 retries once on same model', async () => {
  const { dir, configPath, statePath } = makeTempFiles();
  try {
    let calls = 0;
    let seenHistoryLen = -1;
    const svc = new FirebaseAiLogicService({
      configPath,
      statePath,
      customRunner: {
        generate: async ({ history }) => {
          calls += 1;
          seenHistoryLen = history.length;
          if (calls === 1) {
            throw Object.assign(new Error('[503 Service Unavailable] temporarily overloaded'), {
              customErrorData: { status: 503 },
            });
          }
          return { text: 'Recovered reply', inputTokens: 10, outputTokens: 5 };
        },
      },
    });

    const res = await svc.chat({
      prompt: 'follow up question',
      modelId: 'gemini-3.5-flash-lite',
      history: [
        { role: 'user', content: 'first user turn' },
        { role: 'model', content: 'first assistant turn' },
      ],
      persistHistory: false,
      stream: false,
    });
    assert.equal(calls, 2);
    assert.equal(seenHistoryLen, 2);
    assert.equal(res.reply, 'Recovered reply');
    assert.equal(svc.getStatus().chatHistory.length, 0);

    // Malformed history (leading model, consecutive users, trailing user) must normalize cleanly
    let seenRoles: string[] = [];
    const svc2 = new FirebaseAiLogicService({
      configPath,
      statePath,
      customRunner: {
        generate: async ({ history }) => {
          seenRoles = history.map((h) => h.role);
          return { text: 'OK', inputTokens: 4, outputTokens: 1 };
        },
      },
    });
    await svc2.chat({
      prompt: 'latest user turn',
      modelId: 'gemini-3.5-flash-lite',
      history: [
        { role: 'model', content: 'orphan model' },
        { role: 'user', content: 'u1' },
        { role: 'user', content: 'u2' },
        { role: 'model', content: 'm1' },
        { role: 'user', content: 'trailing unanswered user' },
      ],
      persistHistory: false,
      stream: false,
    });
    assert.deepEqual(seenRoles, ['user', 'model']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


