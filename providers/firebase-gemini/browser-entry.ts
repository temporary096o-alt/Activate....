/**
 * Browser bundle entry for the classic-script CowAgent console.
 * Compiled via esbuild to cowagent-web/static/js/vendor/firebase-gemini-backup.js
 * Exposes `window.FirebaseGeminiBackup` using the official `firebase/ai` SDK.
 */
import { checkFirebaseAppCheckToken, generateWithFirebaseGemini } from './client.ts';
import { classifyFirebaseGeminiError, mapErrorToVerificationStatus } from './errors.ts';
import { listFirebaseGeminiModels, resolveFirebaseGeminiModel } from './models.ts';
import {
  FIREBASE_GEMINI_PROVIDER_ID,
  FIREBASE_GEMINI_PROVIDER_NAME,
  FIREBASE_GEMINI_SELECTOR_LABEL,
  type FirebaseGeminiClassifiedError,
  type FirebaseGeminiGenerateInput,
  type FirebaseGeminiGenerateResult,
  type FirebaseGeminiMediaInput,
  type FirebaseGeminiProviderSettings,
  type FirebaseGeminiUsageEvent,
  type FirebaseWebConfig,
} from './types.ts';

interface ClientConfigResponse {
  status: 'success';
  firebaseConfig: FirebaseWebConfig;
  settings: FirebaseGeminiProviderSettings;
}

async function fetchClientConfig(): Promise<ClientConfigResponse> {
  const res = await fetch('/api/providers/firebase-gemini/client-config', { credentials: 'same-origin' });
  const data = await res.json();
  if (!res.ok || data.status !== 'success') {
    throw classifyFirebaseGeminiError(new Error(data?.message || 'Failed to load Firebase Gemini config.'));
  }
  return data;
}

async function recordUsage(payload: Record<string, unknown>): Promise<void> {
  try {
    await fetch('/api/providers/firebase-gemini/usage/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    });
  } catch {
    // Non-fatal: quota log sync failure must not trigger any fallback.
  }
}

async function recordModelVerification(modelId: string, payload: Record<string, unknown>): Promise<void> {
  try {
    await fetch(`/api/providers/firebase-gemini/models/${encodeURIComponent(modelId)}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    });
  } catch {
    // Non-fatal.
  }
}

async function persistChatTurn(payload: {
  session_id: string;
  agent_id?: string;
  user_message: string;
  assistant_message: string;
  model: string;
}): Promise<void> {
  try {
    await fetch('/api/providers/firebase-gemini/persist-turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    });
  } catch {
    // Non-fatal.
  }
}

export interface RunManualPromptOptions {
  prompt: string;
  history?: Array<{ role: 'user' | 'model'; text: string }>;
  media?: FirebaseGeminiMediaInput[];
  model?: string;
  mode?: FirebaseGeminiGenerateInput['mode'];
  voiceName?: string;
  aspectRatio?: string;
  speedProfile?: FirebaseGeminiGenerateInput['speedProfile'];
  temperature?: number;
  enableCodeExecution?: boolean;
  enableGoogleSearch?: boolean;
  enableUrlContext?: boolean;
  systemInstruction?: string;
  stream?: boolean;
  source?: FirebaseGeminiUsageEvent['source'];
  sessionId?: string;
  agentId?: string;
  manualActivation: true;
  signal?: AbortSignal;
  recordVerification?: boolean;
  onChunk?: (delta: string, accumulated: string) => void;
}

async function runManualPrompt(options: RunManualPromptOptions): Promise<FirebaseGeminiGenerateResult> {
  if (options?.manualActivation !== true) {
    throw classifyFirebaseGeminiError(new Error('manual_activation_required'));
  }

  const startedAt = Date.now();
  const cfg = await fetchClientConfig();
  const source: FirebaseGeminiUsageEvent['source'] = options.source || 'manual_test';

  if (!cfg.settings.enabled) {
    const err = classifyFirebaseGeminiError(new Error('provider_disabled'));
    await recordUsage({
      model: options.model || cfg.settings.selectedModel,
      source,
      status: 'error',
      durationMs: Date.now() - startedAt,
      errorCode: err.code,
      errorMessage: err.message,
      isRateLimit: false,
    });
    throw err;
  }

  // Strictly resolve exact requested model ID — never silently remap to another model!
  let modelDef;
  try {
    modelDef = resolveFirebaseGeminiModel(options.model || cfg.settings.selectedModel);
  } catch (err) {
    const classified = classifyFirebaseGeminiError(err);
    throw classified;
  }

  try {
    const result = await generateWithFirebaseGemini(
      cfg.firebaseConfig,
      {
        prompt: options.prompt,
        history: options.history,
        media: options.media,
        model: modelDef.id,
        mode: options.mode,
        voiceName: options.voiceName || cfg.settings.ttsVoiceName,
        aspectRatio: options.aspectRatio,
        speedProfile: options.speedProfile ?? cfg.settings.speedProfile ?? 'fast',
        temperature: options.temperature ?? cfg.settings.temperature,
        enableCodeExecution: options.enableCodeExecution ?? cfg.settings.enableCodeExecution,
        enableGoogleSearch: options.enableGoogleSearch ?? cfg.settings.enableGoogleSearch,
        enableUrlContext: options.enableUrlContext ?? cfg.settings.enableUrlContext,
        systemInstruction: options.systemInstruction ?? cfg.settings.systemInstruction,
        stream: options.stream ?? cfg.settings.streamingEnabled,
        manualActivation: true,
        source,
        signal: options.signal,
      },
      {
        appCheckEnabled: cfg.settings.appCheckEnabled,
        appCheckMode: cfg.settings.appCheckMode,
        recaptchaSiteKey: cfg.settings.recaptchaSiteKey || cfg.firebaseConfig.recaptchaSiteKey || '',
        debugTokenEnabled: cfg.settings.debugTokenEnabled,
        onChunk: options.onChunk,
      },
    );

    await recordUsage({
      model: result.model,
      source,
      status: 'ok',
      httpStatus: 200,
      promptTokens: result.usage.promptTokens,
      outputTokens: result.usage.outputTokens,
      totalTokens: result.usage.totalTokens,
      durationMs: result.durationMs,
    });

    if (options.recordVerification !== false) {
      await recordModelVerification(result.model, {
        status: 'available_tested',
        latencyMs: result.durationMs,
        httpStatus: 200,
        responsePreview: result.liveConnected
          ? 'Live WebSocket session connected'
          : result.images?.length
            ? `Generated ${result.images.length} image(s)`
            : result.audio
              ? `Generated audio (${result.audio.mimeType})`
              : (result.text || '').slice(0, 140),
      });
    }

    if (source === 'chat' && options.sessionId) {
      await persistChatTurn({
        session_id: options.sessionId,
        agent_id: options.agentId,
        user_message: options.prompt,
        assistant_message: result.text,
        model: result.model,
      });
    }

    return result;
  } catch (rawErr) {
    const classified: FirebaseGeminiClassifiedError = classifyFirebaseGeminiError(rawErr);
    const durationMs = Date.now() - startedAt;
    await recordUsage({
      model: modelDef.id,
      source,
      status: 'error',
      httpStatus: classified.httpStatus ?? null,
      durationMs,
      errorCode: classified.code,
      errorMessage: classified.message,
      isRateLimit: classified.isRateLimit,
    });

    if (options.recordVerification !== false) {
      await recordModelVerification(modelDef.id, {
        status: mapErrorToVerificationStatus(classified),
        latencyMs: durationMs,
        httpStatus: classified.httpStatus ?? null,
        errorCode: classified.code,
        errorReason: classified.reason || null,
        errorMessage: classified.message,
        actionHint: classified.actionHint,
      });
    }

    throw classified;
  }
}

async function checkAppCheck() {
  const cfg = await fetchClientConfig();
  return checkFirebaseAppCheckToken(cfg.firebaseConfig, {
    appCheckEnabled: cfg.settings.appCheckEnabled,
    appCheckMode: cfg.settings.appCheckMode,
    recaptchaSiteKey: cfg.settings.recaptchaSiteKey || cfg.firebaseConfig.recaptchaSiteKey || '',
    debugTokenEnabled: cfg.settings.debugTokenEnabled,
  });
}

async function runModelTest(modelId: string, onChunk?: (delta: string, acc: string) => void) {
  const modelDef = resolveFirebaseGeminiModel(modelId);
  if (modelDef.category === 'image') {
    return runManualPrompt({
      model: modelDef.id,
      mode: 'image',
      prompt: 'A minimal flat blue circle on a clean white background.',
      source: 'image_test',
      stream: false,
      manualActivation: true,
      recordVerification: true,
    });
  }
  if (modelDef.category === 'tts') {
    return runManualPrompt({
      model: modelDef.id,
      mode: 'tts',
      prompt: 'Firebase Gemini Backup text-to-speech test.',
      source: 'tts_test',
      stream: false,
      manualActivation: true,
      recordVerification: true,
    });
  }
  if (modelDef.category === 'live') {
    return runManualPrompt({
      model: modelDef.id,
      mode: 'live',
      prompt: 'ping',
      source: 'live_test',
      stream: true,
      manualActivation: true,
      recordVerification: true,
    });
  }
  return runManualPrompt({
    model: modelDef.id,
    mode: 'chat',
    prompt: 'Reply in five words confirming this exact model is responding.',
    source: 'model_test',
    stream: modelDef.supportsStreaming,
    manualActivation: true,
    recordVerification: true,
    onChunk,
  });
}

async function probeAllModels() {
  const res = await fetch('/api/providers/firebase-gemini/probe-all', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ manualActivation: true }),
  });
  const data = await res.json();
  if (!res.ok || data.status !== 'success') {
    throw classifyFirebaseGeminiError(new Error(data?.message || 'Batch probe failed.'));
  }
  return data;
}

async function readAttachment(filePath: string, mimeType?: string): Promise<FirebaseGeminiMediaInput | null> {
  try {
    const res = await fetch('/api/providers/firebase-gemini/read-attachment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ file_path: filePath, mime_type: mimeType }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.status === 'success' && data.mimeType && data.data) {
      return { mimeType: data.mimeType, data: data.data };
    }
    return null;
  } catch {
    return null;
  }
}

const api = {
  providerId: FIREBASE_GEMINI_PROVIDER_ID,
  providerName: FIREBASE_GEMINI_PROVIDER_NAME,
  selectorLabel: FIREBASE_GEMINI_SELECTOR_LABEL,
  manualOnly: true,
  autoFallbackAllowed: false,
  listModels: listFirebaseGeminiModels,
  classifyError: classifyFirebaseGeminiError,
  checkAppCheck,
  runManualPrompt,
  runModelTest,
  probeAllModels,
  readAttachment,
};

if (typeof window !== 'undefined') {
  (window as any).FirebaseGeminiBackup = api;
}

export default api;
