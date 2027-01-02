import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import {
  assertManualActivation,
  generateWithFirebaseGemini,
  isolatedAppNameForConfig,
} from './client.ts';
import {
  classifyFirebaseGeminiError,
  FirebaseGeminiManualGuardError,
  FirebaseGeminiUnsupportedCapabilityError,
  mapErrorToVerificationStatus,
} from './errors.ts';
import {
  FIREBASE_GEMINI_MODELS,
  listFirebaseGeminiModels,
  resolveFirebaseGeminiModel,
} from './models.ts';
import { createInitialFirebaseGeminiQuota, recordFirebaseGeminiUsage } from './quota.ts';
import {
  loadFirebaseGeminiState,
  resolveEffectiveFirebaseWebConfig,
  sanitizeSettingsPatch,
  saveFirebaseGeminiState,
  validateCustomFirebaseConfigInput,
} from './config.ts';
import { createFirebaseGeminiRouter } from './server-routes.ts';
import { createInitialStore } from '../../server/store.ts';

const REQUIRED_MODELS = [
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-nano-banana-3',
  'gemini-nano-banana-2.1',
  'gemini-3.1-flash-image',
  'gemini-3.1-flash-lite-image',
  'gemini-3-pro-image',
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-4-live',
  'gemini-3.8-live',
];

const DUMMY_CONFIG = {
  projectId: 'test-project-id',
  appId: '1:123456:web:abcdef',
  apiKey: 'AIzaSyTestKeyValueForUnitTestsOnly000000',
};

test('complete model catalogue includes every required model ID with zero silent remapping', () => {
  const ids = FIREBASE_GEMINI_MODELS.map((m) => m.id);
  for (const requiredId of REQUIRED_MODELS) {
    assert.ok(ids.includes(requiredId), `missing required model ID: ${requiredId}`);
    const resolved = resolveFirebaseGeminiModel(requiredId);
    assert.equal(resolved.id, requiredId, `model ${requiredId} must resolve to exact ID without remapping`);
  }

  // Unknown model ID must throw instead of silently mapping to gemini-2.5-flash
  assert.throws(() => resolveFirebaseGeminiModel('nonexistent-model-xyz'), /Unsupported Firebase Gemini Backup model ID/);

  // Non-chat models must NOT appear in ordinary chat selector
  const chatModels = listFirebaseGeminiModels({ chatOnly: true }).map((m) => m.id);
  assert.ok(!chatModels.includes('gemini-nano-banana-3'));
  assert.ok(!chatModels.includes('gemini-3.8-flash-tts'));
  assert.ok(!chatModels.includes('gemini-4-live'));
  assert.ok(chatModels.includes('gemini-3.8-flash'));

  // Deprecated/legacy models must NOT be the default
  const def = resolveFirebaseGeminiModel();
  assert.notEqual(def.id, 'gemini-2.5-flash');
  assert.equal(def.deprecated ?? false, false);
});

test('capability validation rejects unsupported execution modes before network calls', async () => {
  // Calling chat on image model must fail with unsupported_capability
  await assert.rejects(
    () => generateWithFirebaseGemini(DUMMY_CONFIG, {
      prompt: 'hi',
      model: 'gemini-nano-banana-3',
      mode: 'chat',
      manualActivation: true,
    }),
    FirebaseGeminiUnsupportedCapabilityError,
  );

  // Calling image on text-only model must fail
  await assert.rejects(
    () => generateWithFirebaseGemini(DUMMY_CONFIG, {
      prompt: 'draw a cat',
      model: 'gemini-3.8-flash',
      mode: 'image',
      manualActivation: true,
    }),
    FirebaseGeminiUnsupportedCapabilityError,
  );

  // Calling TTS on Live model must fail
  await assert.rejects(
    () => generateWithFirebaseGemini(DUMMY_CONFIG, {
      prompt: 'speak',
      model: 'gemini-4-live',
      mode: 'tts',
      manualActivation: true,
    }),
    FirebaseGeminiUnsupportedCapabilityError,
  );
});

test('provider identity and manual-only guard block automatic invocation', () => {
  assert.throws(() => assertManualActivation(false), FirebaseGeminiManualGuardError);
  assert.throws(() => assertManualActivation(undefined), FirebaseGeminiManualGuardError);
  assert.doesNotThrow(() => assertManualActivation(true));
});

test('strict isolation: existing store config and fallback chain are untouched', () => {
  const store = createInitialStore();
  assert.notEqual(store.config.model, 'firebase-gemini-backup');
  assert.ok(!JSON.stringify(store.config).includes('firebase-gemini-backup'));

  // Verify existing server/gemini.ts does NOT import Firebase Gemini Backup
  const geminiSrc = fs.readFileSync(path.resolve('server/gemini.ts'), 'utf8');
  assert.ok(!geminiSrc.includes('firebase-gemini'));
  assert.ok(!geminiSrc.includes('firebase/ai'));
});

test('error classifier distinguishes 403 ACCESS_DENIED, API key restrictions, App Check, billing, and quota errors', () => {
  const svcDenied = classifyFirebaseGeminiError({
    status: 403,
    message: 'Permission denied on the service.',
    details: [{ reason: 'ACCESS_DENIED', metadata: { service: 'firebasevertexai.googleapis.com' } }],
  });
  assert.equal(svcDenied.code, 'service_permission_denied');
  assert.equal(svcDenied.isRateLimit, false, '403 must NOT be misclassified as quota/rate limit');
  assert.equal(mapErrorToVerificationStatus(svcDenied), 'request_failed');

  const keyBlocked = classifyFirebaseGeminiError({
    status: 403,
    message: 'Requests to this API are blocked.',
    details: [{ reason: 'API_KEY_SERVICE_BLOCKED', metadata: { service: 'firebasevertexai.googleapis.com' } }],
  });
  assert.equal(keyBlocked.code, 'api_key_restricted');

  const acEnforce = classifyFirebaseGeminiError({
    status: 403,
    message: 'To access this model, you must enforce Firebase App Check.',
  });
  assert.equal(acEnforce.code, 'app_check_required');
  assert.equal(mapErrorToVerificationStatus(acEnforce), 'requires_app_check');

  const acMissing = classifyFirebaseGeminiError(new Error('App Check token is missing.'));
  assert.equal(acMissing.code, 'app_check_missing');
  assert.equal(mapErrorToVerificationStatus(acMissing), 'requires_app_check');

  const acReplay = classifyFirebaseGeminiError(new Error('App Check replay protection: token already used.'));
  assert.equal(acReplay.code, 'app_check_replay_protection');
  assert.equal(mapErrorToVerificationStatus(acReplay), 'requires_app_check');

  const billing = classifyFirebaseGeminiError(new Error('This model requires Blaze billing.'));
  assert.equal(billing.code, 'billing_required');
  assert.equal(mapErrorToVerificationStatus(billing), 'requires_billing');

  const quota = classifyFirebaseGeminiError({
    status: 429,
    message: 'You exceeded your current quota, please check your plan and billing details.',
  });
  assert.equal(quota.code, 'quota_exceeded');
  assert.equal(quota.isRateLimit, true);

  const notFound = classifyFirebaseGeminiError({ status: 404, message: 'model not found' });
  assert.equal(notFound.code, 'model_unavailable');
  assert.equal(mapErrorToVerificationStatus(notFound), 'unavailable');
});

test('quota tracker stays independent and never fabricates remaining quota', () => {
  let quota = createInitialFirebaseGeminiQuota();
  assert.equal(quota.remainingQuota, null);
  assert.equal(quota.remainingQuotaStatus, 'not_exposed');

  quota = recordFirebaseGeminiUsage(quota, {
    model: 'gemini-3.8-flash',
    category: 'general',
    source: 'model_test',
    status: 'ok',
    httpStatus: 200,
    promptTokens: 12,
    outputTokens: 8,
    durationMs: 240,
  });
  assert.equal(quota.requestsUsed, 1);
  assert.equal(quota.successfulRequests, 1);
  assert.equal(quota.totalTokens, 20);
  assert.equal(quota.lastSuccessModel, 'gemini-3.8-flash');
  assert.equal(quota.remainingQuota, null);
});

test('isolated v2 config persists independently without altering firebase-applet-config.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbg-cfg-'));
  const statePath = path.join(tmpDir, 'firebase-gemini-state.json');
  const origCfg = fs.readFileSync(path.resolve('firebase-applet-config.json'), 'utf8');
  try {
    const initial = loadFirebaseGeminiState(statePath);
    assert.equal(initial.version, 2);
    const updatedSettings = sanitizeSettingsPatch(initial.settings, {
      selectedModel: 'gemini-4-hydrogen',
      speedProfile: 'fast',
      temperature: 0.4,
      enableCodeExecution: true,
      enableGoogleSearch: true,
      enableUrlContext: true,
      appCheckMode: 'debug_dev',
      ttsVoiceName: 'Puck',
    });
    assert.equal(updatedSettings.selectedModel, 'gemini-4-hydrogen');
    assert.equal(updatedSettings.speedProfile, 'fast');
    assert.equal(updatedSettings.temperature, 0.4);
    assert.equal(updatedSettings.enableCodeExecution, true);
    assert.equal(updatedSettings.enableGoogleSearch, true);
    assert.equal(updatedSettings.enableUrlContext, true);
    assert.equal(updatedSettings.appCheckMode, 'debug_dev');
    assert.equal(updatedSettings.debugTokenEnabled, true);
    assert.throws(() => sanitizeSettingsPatch(initial.settings, { selectedModel: 'fake-model-999' }));

    saveFirebaseGeminiState({ ...initial, settings: updatedSettings }, statePath);
    const reloaded = loadFirebaseGeminiState(statePath);
    assert.equal(reloaded.settings.selectedModel, 'gemini-4-hydrogen');
    assert.equal(reloaded.settings.speedProfile, 'fast');
    assert.equal(reloaded.settings.temperature, 0.4);
    assert.equal(reloaded.settings.enableGoogleSearch, true);
    assert.equal(reloaded.settings.ttsVoiceName, 'Puck');
    assert.equal(fs.readFileSync(path.resolve('firebase-applet-config.json'), 'utf8'), origCfg);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('custom Firebase project override stays isolated, validates inputs, switches app name, and clears stale diagnostics', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbg-custom-'));
  const statePath = path.join(tmpDir, 'firebase-gemini-state.json');
  const origCfg = fs.readFileSync(path.resolve('firebase-applet-config.json'), 'utf8');

  const app = express();
  app.use(express.json());
  app.use('/api/providers/firebase-gemini', createFirebaseGeminiRouter({ stateFilePath: statePath }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api/providers/firebase-gemini`;

  try {
    // Reject invalid projectId/appId/apiKey
    assert.throws(() => validateCustomFirebaseConfigInput({ projectId: 'bad', appId: 'invalid', apiKey: 'short' }));

    // Seed stale diagnostics & verification on default project
    const initial = loadFirebaseGeminiState(statePath);
    saveFirebaseGeminiState({
      ...initial,
      lastDiagnostics: {
        checkedAt: new Date().toISOString(),
        projectId: 'single-citron-ptpdm',
        appIdConfigured: true,
        apiKeyPrefix: 'AIzaSyXX...',
        configSource: 'firebase-applet-config.json',
        appCheckMode: 'disabled',
        appCheckSiteKeyConfigured: false,
        overallStatus: 'action_required',
        rootCauseSummary: '403 on Starter Tier',
        checks: [],
        remediationSteps: [],
      },
      modelVerifications: {
        'gemini-3.8-flash': {
          modelId: 'gemini-3.8-flash',
          status: 'request_failed',
          statusLabel: 'Request failed',
          testedAt: new Date().toISOString(),
          latencyMs: 120,
          httpStatus: 403,
          source: 'server_probe',
        },
      },
    }, statePath);

    // Save custom Spark project via POST /custom-firebase-config
    const saveRes = await fetch(`${baseUrl}/custom-firebase-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: 'my-spark-project-99',
        appId: '1:987654321:web:abcdef123456',
        apiKey: 'AIzaSyCustomSparkTestKeyValue987654321',
        authDomain: 'my-spark-project-99.firebaseapp.com',
      }),
    });
    const saved = await saveRes.json();
    assert.equal(saveRes.status, 200);
    assert.equal(saved.status, 'success');
    assert.equal(saved.changedProject, true);
    assert.equal(saved.customFirebaseConfigActive, true);
    assert.equal(saved.firebaseProjectId, 'my-spark-project-99');
    assert.equal(saved.configSource, 'custom-backup-config');
    assert.equal(saved.customFirebaseConfig.apiKeyPrefix, 'AIzaSyCu…');
    assert.equal('apiKey' in saved.customFirebaseConfig, false, 'status summary must not expose raw apiKey');
    assert.equal(saved.lastDiagnostics, null, 'stale diagnostics must clear on project switch');
    assert.deepEqual(saved.modelVerifications, {}, 'stale model verifications must clear on project switch');

    // Update optional field with blank apiKey -> preserves existing saved key for same projectId
    const updRes = await fetch(`${baseUrl}/custom-firebase-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: 'my-spark-project-99',
        appId: '1:987654321:web:abcdef123456',
        apiKey: '',
        storageBucket: 'my-spark-project-99.firebasestorage.app',
      }),
    });
    const updated = await updRes.json();
    assert.equal(updRes.status, 200);
    assert.equal(updated.changedProject, false);
    assert.equal(updated.customFirebaseConfig.storageBucket, 'my-spark-project-99.firebasestorage.app');

    // /client-config serves effective custom project
    const clientRes = await fetch(`${baseUrl}/client-config`);
    const clientData = await clientRes.json();
    assert.equal(clientRes.status, 200);
    assert.equal(clientData.customFirebaseConfigActive, true);
    assert.equal(clientData.firebaseConfig.projectId, 'my-spark-project-99');
    assert.equal(clientData.firebaseConfig.apiKey, 'AIzaSyCustomSparkTestKeyValue987654321');

    // Effective config helper & distinct isolated FirebaseApp name
    const reloaded = loadFirebaseGeminiState(statePath);
    const effective = resolveEffectiveFirebaseWebConfig(reloaded);
    assert.equal(effective.isCustom, true);
    assert.equal(effective.source, 'custom-backup-config');
    assert.notEqual(isolatedAppNameForConfig(DUMMY_CONFIG), isolatedAppNameForConfig(effective.config!));

    // DELETE reverts cleanly back to firebase-applet-config.json
    const clearRes = await fetch(`${baseUrl}/custom-firebase-config`, { method: 'DELETE' });
    const cleared = await clearRes.json();
    assert.equal(clearRes.status, 200);
    assert.equal(cleared.customFirebaseConfigActive, false);
    assert.equal(cleared.configSource, 'firebase-applet-config.json');

    // Path-traversal outside data/uploads must be rejected by /read-attachment
    const traversalRes = await fetch(`${baseUrl}/read-attachment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: '../firebase-applet-config.json' }),
    });
    assert.equal(traversalRes.status, 404);

    // /probe-all must enforce manual-only guard
    const guardProbeRes = await fetch(`${baseUrl}/probe-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manualActivation: false }),
    });
    assert.equal(guardProbeRes.status, 403);

    // Root firebase-applet-config.json must be byte-for-byte untouched
    assert.equal(fs.readFileSync(path.resolve('firebase-applet-config.json'), 'utf8'), origCfg);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
