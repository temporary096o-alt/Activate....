/**
 * Isolated Express Router for Firebase Gemini Backup (/api/providers/firebase-gemini/*).
 * Never imports server/gemini.ts, server/bridge.ts, or server/store.ts.
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFirebaseGeminiStatus,
  DEFAULT_FIREBASE_CONFIG_PATH,
  DEFAULT_STATE_FILE_PATH,
  firebaseConfigsMatch,
  loadFirebaseGeminiState,
  resolveEffectiveFirebaseWebConfig,
  sanitizeSettingsPatch,
  saveFirebaseGeminiState,
  validateCustomFirebaseConfigInput,
} from './config.ts';
import { probeFirebaseGeminiModel, runFirebaseGeminiDiagnostics } from './diagnostics.ts';
import { classifyFirebaseGeminiError, FirebaseGeminiManualGuardError } from './errors.ts';
import {
  findFirebaseGeminiModel,
  listFirebaseGeminiModels,
  resolveFirebaseGeminiModel,
  VERIFICATION_STATUS_LABELS,
} from './models.ts';
import { createInitialFirebaseGeminiQuota, recordFirebaseGeminiUsage } from './quota.ts';
import {
  FIREBASE_GEMINI_PROVIDER_ID,
  FIREBASE_GEMINI_SELECTOR_LABEL,
  type FirebaseGeminiModelCategory,
  type FirebaseGeminiModelVerification,
  type FirebaseGeminiVerificationStatus,
} from './types.ts';

export interface FirebaseGeminiRouterOptions {
  stateFilePath?: string;
  configPath?: string;
  onPersistChatTurn?: (payload: {
    sessionId: string;
    agentId?: string;
    userMessage: string;
    assistantMessage: string;
    model: string;
  }) => { userSeq: number; botSeq: number } | null;
}

const VALID_VERIFICATION_STATUSES = new Set<FirebaseGeminiVerificationStatus>([
  'available_tested',
  'available_untested',
  'requires_app_check',
  'requires_billing',
  'unsupported_provider',
  'unavailable',
  'request_failed',
]);

export function createFirebaseGeminiRouter(options: FirebaseGeminiRouterOptions = {}) {
  const router = express.Router();
  const stateFilePath = options.stateFilePath || DEFAULT_STATE_FILE_PATH;
  const configPath = options.configPath || DEFAULT_FIREBASE_CONFIG_PATH;

  router.get('/status', (_req, res) => {
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    res.json({
      status: 'success',
      ...buildFirebaseGeminiStatus(state, configPath),
    });
  });

  // Public web config for the browser Firebase AI Logic SDK (no Gemini API key!).
  router.get('/client-config', (_req, res) => {
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    const { config, source, isCustom } = resolveEffectiveFirebaseWebConfig(state, configPath);
    if (!config) {
      return res.status(404).json({
        status: 'error',
        code: 'invalid_config',
        message: 'Firebase web config is missing or incomplete. Configure a custom Spark project or check firebase-applet-config.json.',
        source,
      });
    }
    res.json({
      status: 'success',
      providerId: FIREBASE_GEMINI_PROVIDER_ID,
      selectorLabel: FIREBASE_GEMINI_SELECTOR_LABEL,
      manualOnly: true,
      autoFallbackAllowed: false,
      configSource: source,
      customFirebaseConfigActive: isCustom,
      firebaseConfig: {
        projectId: config.projectId,
        appId: config.appId,
        apiKey: config.apiKey,
        authDomain: config.authDomain,
        storageBucket: config.storageBucket,
        messagingSenderId: config.messagingSenderId,
        measurementId: config.measurementId,
        recaptchaSiteKey: state.settings.recaptchaSiteKey || config.recaptchaSiteKey || '',
      },
      settings: state.settings,
      activeModel: resolveFirebaseGeminiModel(state.settings.selectedModel),
    });
  });

  router.get('/models', (req, res) => {
    const category = typeof req.query.category === 'string' && req.query.category.trim()
      ? (req.query.category.trim() as FirebaseGeminiModelCategory)
      : undefined;
    const chatOnly = req.query.chatOnly === 'true' || req.query.chatOnly === '1';
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    res.json({
      status: 'success',
      providerId: FIREBASE_GEMINI_PROVIDER_ID,
      selectorLabel: FIREBASE_GEMINI_SELECTOR_LABEL,
      models: listFirebaseGeminiModels({ category, chatOnly }),
      verifications: state.modelVerifications,
    });
  });

  router.get('/quota', (_req, res) => {
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    res.json({
      status: 'success',
      providerId: FIREBASE_GEMINI_PROVIDER_ID,
      quota: state.quota,
    });
  });

  router.get('/diagnostics', (_req, res) => {
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    res.json({
      status: 'success',
      diagnostics: state.lastDiagnostics,
    });
  });

  router.post('/diagnostics/refresh', async (req, res) => {
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    const { config, source } = resolveEffectiveFirebaseWebConfig(state, configPath);
    const siteKey = state.settings.recaptchaSiteKey || config?.recaptchaSiteKey || '';
    const probeModelId = typeof req.body?.probeModelId === 'string' ? req.body.probeModelId.trim() : state.settings.selectedModel;

    const report = await runFirebaseGeminiDiagnostics(config, {
      configSource: source,
      appCheckMode: state.settings.appCheckMode,
      appCheckSiteKeyConfigured: Boolean(siteKey),
      probeModelId,
    });

    const updated = { ...state, lastDiagnostics: report };
    saveFirebaseGeminiState(updated, stateFilePath);
    res.json({
      status: 'success',
      diagnostics: report,
    });
  });

  // Real minimal server-side probe for a single exact model ID (manual-only!).
  router.post('/test-model', async (req, res) => {
    if (req.body?.manualActivation !== true) {
      const classified = classifyFirebaseGeminiError(new FirebaseGeminiManualGuardError());
      return res.status(403).json({ status: 'blocked', ...classified });
    }
    const modelId = String(req.body?.modelId || '').trim();
    const modelDef = findFirebaseGeminiModel(modelId);
    if (!modelDef) {
      return res.status(400).json({
        status: 'error',
        code: 'model_unavailable',
        message: `Unknown Firebase Gemini Backup model ID: "${modelId}". No silent remapping performed.`,
      });
    }

    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    const { config, source } = resolveEffectiveFirebaseWebConfig(state, configPath);
    if (!config) {
      return res.status(400).json({
        status: 'error',
        code: 'invalid_config',
        message: `Firebase web config is missing or incomplete (${source}).`,
      });
    }

    const { verification, promptTokens, outputTokens, totalTokens } = await probeFirebaseGeminiModel(config, modelDef.id);
    const isOk = verification.status === 'available_tested';
    const isSkippedLive = verification.errorReason === 'LIVE_WEBSOCKET_BROWSER_ONLY';

    const nextVerifications = {
      ...state.modelVerifications,
      [modelDef.id]: verification,
    };

    const nextQuota = isSkippedLive
      ? state.quota
      : recordFirebaseGeminiUsage(state.quota, {
          model: modelDef.id,
          category: modelDef.category,
          source: 'model_test',
          status: isOk ? 'ok' : 'error',
          httpStatus: verification.httpStatus ?? null,
          promptTokens,
          outputTokens,
          totalTokens,
          durationMs: verification.latencyMs,
          errorCode: isOk ? null : (verification.errorCode || 'unknown'),
          errorMessage: isOk ? null : (verification.errorMessage || 'Model test failed'),
          isRateLimit: verification.errorCode === 'rate_limited' || verification.errorCode === 'quota_exceeded',
        });

    const updated = {
      ...state,
      modelVerifications: nextVerifications,
      quota: nextQuota,
    };
    saveFirebaseGeminiState(updated, stateFilePath);

    res.json({
      status: isOk || isSkippedLive ? 'success' : 'error',
      verification,
      quota: updated.quota,
    });
  });

  // Probes all models (manual-only!) in bounded parallel batches and saves real status & latency.
  router.post('/probe-all', async (req, res) => {
    if (req.body?.manualActivation !== true) {
      const classified = classifyFirebaseGeminiError(new FirebaseGeminiManualGuardError());
      return res.status(403).json({ status: 'blocked', ...classified });
    }
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    const { config, source } = resolveEffectiveFirebaseWebConfig(state, configPath);
    if (!config) {
      return res.status(400).json({
        status: 'error',
        code: 'invalid_config',
        message: `Firebase web config is missing or incomplete (${source}).`,
      });
    }

    const models = listFirebaseGeminiModels();
    const results: Array<{
      modelId: string;
      verification: FirebaseGeminiModelVerification;
      promptTokens: number | null;
      outputTokens: number | null;
      totalTokens: number | null;
    }> = [];

    const CONCURRENCY = 2;
    for (let i = 0; i < models.length; i += CONCURRENCY) {
      const batch = models.slice(i, i + CONCURRENCY);
      const settled = await Promise.all(
        batch.map(async (m) => {
          const out = await probeFirebaseGeminiModel(config, m.id);
          return { model: m, ...out };
        }),
      );
      for (const item of settled) {
        results.push({ modelId: item.model.id, ...item });
      }
    }

    const latest = loadFirebaseGeminiState(stateFilePath, configPath);
    const nextVerifications = { ...latest.modelVerifications };
    let nextQuota = latest.quota;

    for (const item of results) {
      nextVerifications[item.modelId] = item.verification;
      if (item.verification.errorReason === 'LIVE_WEBSOCKET_BROWSER_ONLY') continue;
      const modelDef = findFirebaseGeminiModel(item.modelId);
      const isOk = item.verification.status === 'available_tested';
      nextQuota = recordFirebaseGeminiUsage(nextQuota, {
        model: item.modelId,
        category: modelDef?.category || 'general',
        source: 'model_test',
        status: isOk ? 'ok' : 'error',
        httpStatus: item.verification.httpStatus ?? null,
        promptTokens: item.promptTokens,
        outputTokens: item.outputTokens,
        totalTokens: item.totalTokens,
        durationMs: item.verification.latencyMs,
        errorCode: isOk ? null : (item.verification.errorCode || 'unknown'),
        errorMessage: isOk ? null : (item.verification.errorMessage || 'Model test failed'),
        isRateLimit: item.verification.errorCode === 'rate_limited' || item.verification.errorCode === 'quota_exceeded',
      });
    }

    const updated = { ...latest, modelVerifications: nextVerifications, quota: nextQuota };
    saveFirebaseGeminiState(updated, stateFilePath);
    res.json({
      status: 'success',
      summary: {
        total: results.length,
        working: results.filter((r) => r.verification.status === 'available_tested').length,
        requiresAppCheck: results.filter((r) => r.verification.status === 'requires_app_check').length,
        unavailable: results.filter((r) => r.verification.status === 'unavailable').length,
        failed: results.filter((r) => r.verification.status === 'request_failed').length,
      },
      verifications: nextVerifications,
      quota: updated.quota,
    });
  });

  // Safe attachment reader strictly for manually triggered Firebase Gemini Backup chat turns.
  // Only reads files inside the app's data/ or uploads/ folders.
  router.post('/read-attachment', (req, res) => {
    const rawPath = String(req.body?.file_path || '').trim();
    if (!rawPath) {
      return res.status(400).json({ status: 'error', message: 'file_path is required.' });
    }
    const cwd = process.cwd();
    const resolved = path.resolve(cwd, rawPath.replace(/^\/+/, ''));
    const allowedRoots = [path.resolve(cwd, 'data'), path.resolve(cwd, 'uploads')];
    const inAllowedRoot = allowedRoots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
    const isSelf = path.resolve(rawPath) === resolved && allowedRoots.some((root) => resolved.startsWith(root + path.sep));
    const candidate = fs.existsSync(resolved) ? resolved : (fs.existsSync(path.resolve(rawPath)) ? path.resolve(rawPath) : '');
    const candidateOk = candidate && allowedRoots.some((root) => candidate.startsWith(root + path.sep));

    if ((!inAllowedRoot && !isSelf) || !candidateOk || !fs.existsSync(candidate)) {
      return res.status(404).json({ status: 'error', message: 'Attachment file not found inside allowed workspace uploads.' });
    }
    const stat = fs.statSync(candidate);
    if (!stat.isFile() || stat.size > 12 * 1024 * 1024) {
      return res.status(400).json({ status: 'error', message: 'Attachment is missing or exceeds 12 MB limit.' });
    }

    const ext = path.extname(candidate).toLowerCase();
    const MIME_BY_EXT: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.pdf': 'application/pdf',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.m4a': 'audio/mp4',
      '.webm': 'audio/webm',
      '.txt': 'text/plain',
      '.md': 'text/markdown',
      '.json': 'application/json',
      '.csv': 'text/csv',
      '.js': 'text/javascript',
      '.ts': 'text/typescript',
      '.py': 'text/x-python',
    };
    const mimeType = String(req.body?.mime_type || MIME_BY_EXT[ext] || 'application/octet-stream');
    const buf = fs.readFileSync(candidate);
    res.json({
      status: 'success',
      mimeType,
      data: buf.toString('base64'),
      bytes: buf.length,
    });
  });

  // Records a real verification result reported by the browser SDK after executing an exact model.
  router.post('/models/:modelId/verify', (req, res) => {
    const modelId = String(req.params.modelId || '').trim();
    if (!findFirebaseGeminiModel(modelId)) {
      return res.status(400).json({ status: 'error', message: `Unknown model ID: ${modelId}` });
    }
    const body = req.body || {};
    const statusRaw = String(body.status || 'request_failed') as FirebaseGeminiVerificationStatus;
    const status = VALID_VERIFICATION_STATUSES.has(statusRaw) ? statusRaw : 'request_failed';

    const verification: FirebaseGeminiModelVerification = {
      modelId,
      status,
      statusLabel: VERIFICATION_STATUS_LABELS[status],
      testedAt: new Date().toISOString(),
      latencyMs: Math.max(0, Math.floor(Number(body.latencyMs || 0))),
      httpStatus: typeof body.httpStatus === 'number' ? body.httpStatus : null,
      errorCode: body.errorCode || null,
      errorReason: body.errorReason ? String(body.errorReason).slice(0, 120) : null,
      errorMessage: body.errorMessage ? String(body.errorMessage).slice(0, 400) : null,
      actionHint: body.actionHint ? String(body.actionHint).slice(0, 400) : null,
      responsePreview: body.responsePreview ? String(body.responsePreview).slice(0, 200) : null,
      source: 'browser_sdk',
    };

    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    const updated = {
      ...state,
      modelVerifications: {
        ...state.modelVerifications,
        [modelId]: verification,
      },
    };
    saveFirebaseGeminiState(updated, stateFilePath);
    res.json({ status: 'success', verification });
  });

  router.post('/config', (req, res) => {
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    try {
      const nextSettings = sanitizeSettingsPatch(state.settings, (req.body || {}) as Record<string, unknown>);
      const updated = { ...state, settings: nextSettings };
      saveFirebaseGeminiState(updated, stateFilePath);
      res.json({
        status: 'success',
        ...buildFirebaseGeminiStatus(updated, configPath),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        code: 'model_unavailable',
        message: err?.message || 'Invalid settings update.',
      });
    }
  });

  // Save a separate custom Firebase Web Config strictly for Firebase Gemini Backup.
  // Never modifies firebase-applet-config.json, Firestore, or existing providers.
  router.post('/custom-firebase-config', (req, res) => {
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    try {
      const prevEffective = resolveEffectiveFirebaseWebConfig(state, configPath).config;
      const customConfig = validateCustomFirebaseConfigInput(
        (req.body || {}) as Record<string, unknown>,
        state.customFirebaseConfig,
      );
      const changedProject = !firebaseConfigsMatch(prevEffective, customConfig);
      const updated = {
        ...state,
        customFirebaseConfig: customConfig,
        ...(changedProject ? { modelVerifications: {}, lastDiagnostics: null } : {}),
      };
      saveFirebaseGeminiState(updated, stateFilePath);
      res.json({
        status: 'success',
        changedProject,
        ...buildFirebaseGeminiStatus(updated, configPath),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        code: 'invalid_config',
        message: err?.message || 'Invalid custom Firebase configuration.',
      });
    }
  });

  const handleClearCustomConfig = (_req: express.Request, res: express.Response) => {
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    const prevEffective = resolveEffectiveFirebaseWebConfig(state, configPath).config;
    const clearedState = { ...state, customFirebaseConfig: null };
    const nextEffective = resolveEffectiveFirebaseWebConfig(clearedState, configPath).config;
    const changedProject = !firebaseConfigsMatch(prevEffective, nextEffective);
    const updated = {
      ...clearedState,
      ...(changedProject ? { modelVerifications: {}, lastDiagnostics: null } : {}),
    };
    saveFirebaseGeminiState(updated, stateFilePath);
    res.json({
      status: 'success',
      changedProject,
      ...buildFirebaseGeminiStatus(updated, configPath),
    });
  };

  router.delete('/custom-firebase-config', handleClearCustomConfig);
  router.post('/custom-firebase-config/clear', handleClearCustomConfig);

  router.post('/usage/record', (req, res) => {
    const body = req.body || {};
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    const modelDef = findFirebaseGeminiModel(String(body.model || ''));
    const nextQuota = recordFirebaseGeminiUsage(state.quota, {
      model: String(body.model || state.settings.selectedModel),
      category: modelDef?.category || 'general',
      source: body.source || 'chat',
      status: body.status === 'ok' ? 'ok' : 'error',
      httpStatus: typeof body.httpStatus === 'number' ? body.httpStatus : null,
      promptTokens: typeof body.promptTokens === 'number' ? body.promptTokens : null,
      outputTokens: typeof body.outputTokens === 'number' ? body.outputTokens : null,
      totalTokens: typeof body.totalTokens === 'number' ? body.totalTokens : null,
      durationMs: typeof body.durationMs === 'number' ? body.durationMs : 0,
      errorCode: body.errorCode || null,
      errorMessage: body.errorMessage ? String(body.errorMessage) : null,
      isRateLimit: Boolean(body.isRateLimit),
    });
    const updated = { ...state, quota: nextQuota };
    saveFirebaseGeminiState(updated, stateFilePath);
    res.json({
      status: 'success',
      quota: updated.quota,
    });
  });

  router.post('/quota/reset', (_req, res) => {
    const state = loadFirebaseGeminiState(stateFilePath, configPath);
    const updated = { ...state, quota: createInitialFirebaseGeminiQuota() };
    saveFirebaseGeminiState(updated, stateFilePath);
    res.json({
      status: 'success',
      quota: updated.quota,
    });
  });

  // Verifies manual-only guard behavior without calling Firebase.
  router.post('/guard-check', (req, res) => {
    const manualActivation = req.body?.manualActivation;
    if (manualActivation !== true) {
      const classified = classifyFirebaseGeminiError(new FirebaseGeminiManualGuardError());
      return res.status(403).json({ status: 'blocked', ...classified });
    }
    res.json({
      status: 'allowed',
      providerId: FIREBASE_GEMINI_PROVIDER_ID,
      manualOnly: true,
      autoFallbackAllowed: false,
    });
  });

  // Optional turn persistence hook for manual chat turns rendered client-side.
  router.post('/persist-turn', (req, res) => {
    if (!options.onPersistChatTurn) {
      return res.json({ status: 'skipped', reason: 'no_persist_hook' });
    }
    const body = req.body || {};
    const sessionId = String(body.session_id || '').trim();
    const userMessage = String(body.user_message || '').trim();
    const assistantMessage = String(body.assistant_message || '');
    const model = String(body.model || '').trim();
    if (!sessionId || !userMessage) {
      return res.status(400).json({ status: 'error', message: 'session_id and user_message are required.' });
    }
    const saved = options.onPersistChatTurn({
      sessionId,
      agentId: body.agent_id ? String(body.agent_id) : undefined,
      userMessage,
      assistantMessage,
      model,
    });
    res.json({ status: 'success', saved });
  });

  return router;
}
