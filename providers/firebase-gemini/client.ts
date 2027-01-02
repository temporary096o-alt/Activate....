/**
 * Official Firebase AI Logic client (firebase/app + firebase/app-check + firebase/ai).
 * Uses GoogleAIBackend (Gemini Developer API) with a dedicated named FirebaseApp instance
 * so it NEVER collides with any existing Firebase app or provider.
 *
 * STRICT RULES:
 * 1. Manual-only: refuses execution unless `manualActivation === true`.
 * 2. No silent model remapping: executes the exact requested model ID.
 * 3. Capability validation: rejects mismatched capabilities before network calls.
 * 4. Proper App Check: supports production reCAPTCHA Enterprise/v3 AND dev/preview debug token
 *    mode (never ships hardcoded debug tokens; never pretends App Check is active if unset).
 */
import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  getToken as getAppCheckToken,
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
  ReCaptchaV3Provider,
  type AppCheck,
} from 'firebase/app-check';
import {
  getAI,
  getGenerativeModel,
  getLiveGenerativeModel,
  GoogleAIBackend,
  ResponseModality,
  ThinkingLevel,
  type AI,
  type Part,
  type Tool,
} from 'firebase/ai';
import {
  classifyFirebaseGeminiError,
  FirebaseGeminiManualGuardError,
  FirebaseGeminiUnsupportedCapabilityError,
} from './errors.ts';
import { modelHasCapability, resolveFirebaseGeminiModel } from './models.ts';
import {
  FIREBASE_GEMINI_APP_NAME,
  type FirebaseGeminiAppCheckMode,
  type FirebaseGeminiGeneratedAudio,
  type FirebaseGeminiGeneratedImage,
  type FirebaseGeminiGenerateInput,
  type FirebaseGeminiGenerateResult,
  type FirebaseGeminiGroundingSource,
  type FirebaseGeminiSpeedProfile,
  type FirebaseGeminiUsageMetadata,
  type FirebaseWebConfig,
} from './types.ts';

let cachedApp: FirebaseApp | null = null;
let cachedAppCheck: AppCheck | null = null;
let cachedAI: AI | null = null;
let cachedSignature = '';

function isDevOrPreviewHost(): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  const host = (window.location.hostname || '').toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.run.app') ||
    host.endsWith('.web.app') && host.includes('--')
  );
}

function configSignature(
  config: FirebaseWebConfig,
  mode: FirebaseGeminiAppCheckMode,
  siteKey: string,
  debugToken: boolean,
): string {
  return JSON.stringify({
    projectId: config.projectId,
    appId: config.appId,
    apiKey: config.apiKey,
    mode,
    siteKey: siteKey || '',
    debugToken: Boolean(debugToken),
  });
}

function extractUsage(usageMetadata: any): FirebaseGeminiUsageMetadata {
  if (!usageMetadata || typeof usageMetadata !== 'object') {
    return { promptTokens: null, outputTokens: null, totalTokens: null };
  }
  const p = typeof usageMetadata.promptTokenCount === 'number' ? usageMetadata.promptTokenCount : null;
  const o = typeof usageMetadata.candidatesTokenCount === 'number' ? usageMetadata.candidatesTokenCount : null;
  const t = typeof usageMetadata.totalTokenCount === 'number' ? usageMetadata.totalTokenCount : null;
  return { promptTokens: p, outputTokens: o, totalTokens: t };
}

function buildThinkingConfigForModel(modelId: string, speedProfile: FirebaseGeminiSpeedProfile = 'fast') {
  if (modelId === 'gemini-3.8-flash') {
    if (speedProfile === 'fast') return { thinkingBudget: 0 };
    if (speedProfile === 'balanced') return { thinkingLevel: ThinkingLevel.LOW };
    return { thinkingLevel: ThinkingLevel.HIGH };
  }
  if (modelId === 'gemini-helium' || modelId.startsWith('gemini-4-')) {
    if (speedProfile === 'fast') return { thinkingLevel: ThinkingLevel.LOW };
    if (speedProfile === 'balanced') return { thinkingLevel: ThinkingLevel.MEDIUM };
    return { thinkingLevel: ThinkingLevel.HIGH };
  }
  return undefined;
}

function buildChatTools(input: FirebaseGeminiGenerateInput): Tool[] {
  const tools: Tool[] = [];
  if (input.enableCodeExecution) tools.push({ codeExecution: {} });
  if (input.enableGoogleSearch) tools.push({ googleSearch: {} });
  if (input.enableUrlContext) tools.push({ urlContext: {} });
  return tools;
}

function extractGroundingSources(response: any): FirebaseGeminiGroundingSource[] {
  const sources: FirebaseGeminiGroundingSource[] = [];
  const seen = new Set<string>();
  const cand = response?.candidates?.[0];
  const chunks = cand?.groundingMetadata?.groundingChunks;
  if (Array.isArray(chunks)) {
    for (const ch of chunks) {
      const uri = ch?.web?.uri;
      if (typeof uri === 'string' && uri.startsWith('http') && !seen.has(uri)) {
        seen.add(uri);
        sources.push({ title: String(ch.web.title || uri), uri });
      }
    }
  }
  const urlMeta = cand?.urlContextMetadata?.urlMetadata;
  if (Array.isArray(urlMeta)) {
    for (const u of urlMeta) {
      const uri = u?.retrievedUrl;
      if (typeof uri === 'string' && uri.startsWith('http') && !seen.has(uri)) {
        seen.add(uri);
        sources.push({ title: uri, uri });
      }
    }
  }
  return sources;
}

function formatPartMarkdown(p: any): { text: string; executed: boolean } {
  if (!p || typeof p !== 'object') return { text: '', executed: false };
  if (p.thought) return { text: '', executed: false };
  if (typeof p.text === 'string' && p.text) return { text: p.text, executed: false };
  if (p.executableCode?.code) {
    const lang = String(p.executableCode.language || 'python').toLowerCase();
    return { text: `\n\n\`\`\`${lang}\n${String(p.executableCode.code).trim()}\n\`\`\`\n`, executed: true };
  }
  if (p.codeExecutionResult) {
    const out = String(p.codeExecutionResult.output || '').trim();
    const label = p.codeExecutionResult.outcome === 'OUTCOME_OK' ? 'Output' : `Result (${p.codeExecutionResult.outcome || 'done'})`;
    return { text: out ? `\n**${label}:**\n\`\`\`text\n${out}\n\`\`\`\n` : '', executed: true };
  }
  return { text: '', executed: false };
}

function extractMediaFromResponse(response: any): {
  text: string;
  images: FirebaseGeminiGeneratedImage[];
  audio: FirebaseGeminiGeneratedAudio | null;
  sources: FirebaseGeminiGroundingSource[];
  codeExecuted: boolean;
} {
  const images: FirebaseGeminiGeneratedImage[] = [];
  let audio: FirebaseGeminiGeneratedAudio | null = null;
  let text = '';
  let codeExecuted = false;

  const parts = response?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    for (const p of parts) {
      const formatted = formatPartMarkdown(p);
      if (formatted.text) text += formatted.text;
      if (formatted.executed) codeExecuted = true;
      if (p?.inlineData?.data && p?.inlineData?.mimeType) {
        const mime = String(p.inlineData.mimeType);
        if (mime.startsWith('image/')) {
          images.push({ mimeType: mime, data: String(p.inlineData.data) });
        } else if (mime.startsWith('audio/') && !audio) {
          audio = { mimeType: mime, data: String(p.inlineData.data) };
        }
      }
    }
  }

  if (!text && typeof response?.text === 'function') {
    try {
      text = response.text() || '';
    } catch {
      // Response may only contain image/audio inlineData
    }
  }

  const sources = extractGroundingSources(response);
  if (sources.length && !text.includes('**Sources:**')) {
    text += `\n\n**Sources:**\n${sources.map((s) => `- [${s.title}](${s.uri})`).join('\n')}`;
  }

  return { text: text.trim(), images, audio, sources, codeExecuted };
}

export function assertManualActivation(manualActivation: unknown): void {
  if (manualActivation !== true) {
    throw new FirebaseGeminiManualGuardError();
  }
}

export interface FirebaseAIInitOptions {
  appCheckEnabled?: boolean;
  appCheckMode?: FirebaseGeminiAppCheckMode;
  recaptchaSiteKey?: string;
  debugTokenEnabled?: boolean;
}

export function isolatedAppNameForConfig(config: FirebaseWebConfig): string {
  const key = `${config.projectId}|${config.appId}|${config.apiKey.slice(-8)}`;
  let hash = 5381;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash << 5) + hash + key.charCodeAt(i)) >>> 0;
  }
  return `${FIREBASE_GEMINI_APP_NAME}-${hash.toString(36)}`;
}

export function getIsolatedFirebaseAI(
  config: FirebaseWebConfig,
  options: FirebaseAIInitOptions = {},
): {
  app: FirebaseApp;
  ai: AI;
  appCheckInitialized: boolean;
  effectiveAppCheckMode: FirebaseGeminiAppCheckMode;
  debugTokenWarning?: string;
} {
  if (!config?.projectId || !config?.appId || !config?.apiKey) {
    throw classifyFirebaseGeminiError(new Error('Missing Firebase web config (projectId/appId/apiKey).'));
  }

  const siteKey = (options.recaptchaSiteKey || config.recaptchaSiteKey || '').trim();
  const requestedMode: FirebaseGeminiAppCheckMode =
    options.appCheckMode ||
    (options.debugTokenEnabled ? 'debug_dev' : options.appCheckEnabled && siteKey ? 'recaptcha_enterprise' : 'disabled');

  let effectiveMode: FirebaseGeminiAppCheckMode = requestedMode;
  let debugTokenWarning: string | undefined;

  if (requestedMode === 'debug_dev' && !isDevOrPreviewHost()) {
    debugTokenWarning = 'Debug token mode is restricted to dev/preview hosts and will not activate on production domains.';
    effectiveMode = siteKey ? 'recaptcha_enterprise' : 'disabled';
  } else if ((requestedMode === 'recaptcha_enterprise' || requestedMode === 'recaptcha_v3') && !siteKey) {
    effectiveMode = 'disabled';
  }

  const sig = configSignature(config, effectiveMode, siteKey, effectiveMode === 'debug_dev');

  if (cachedApp && cachedAI && cachedSignature === sig) {
    return {
      app: cachedApp,
      ai: cachedAI,
      appCheckInitialized: Boolean(cachedAppCheck),
      effectiveAppCheckMode: effectiveMode,
      debugTokenWarning,
    };
  }

  const targetAppName = isolatedAppNameForConfig(config);
  const existing = getApps().find((a) => a.name === targetAppName);
  const appChanged = cachedApp?.name !== targetAppName;
  cachedApp =
    existing ||
    initializeApp(
      {
        apiKey: config.apiKey,
        authDomain: config.authDomain,
        projectId: config.projectId,
        storageBucket: config.storageBucket,
        messagingSenderId: config.messagingSenderId,
        appId: config.appId,
        measurementId: config.measurementId,
      },
      targetAppName,
    );

  // App Check MUST be initialized before getAI() when configured.
  if (appChanged) {
    cachedAppCheck = null;
  }
  if (typeof window !== 'undefined' && !cachedAppCheck) {
    if (effectiveMode === 'debug_dev') {
      // Never hardcode a debug token. Setting true instructs Firebase App Check SDK
      // to generate a per-browser debug token and print it to the browser console.
      (globalThis as Record<string, any>).FIREBASE_APPCHECK_DEBUG_TOKEN = true;
      if (siteKey) {
        cachedAppCheck = initializeAppCheck(cachedApp, {
          provider: new ReCaptchaEnterpriseProvider(siteKey),
          isTokenAutoRefreshEnabled: true,
        });
      }
      // Note: without a siteKey, Firebase App Check JS SDK still requires a provider object
      // to be passed to initializeAppCheck(). We do NOT pretend it is active unless initialized.
    } else if (effectiveMode === 'recaptcha_enterprise' && siteKey) {
      cachedAppCheck = initializeAppCheck(cachedApp, {
        provider: new ReCaptchaEnterpriseProvider(siteKey),
        isTokenAutoRefreshEnabled: true,
      });
    } else if (effectiveMode === 'recaptcha_v3' && siteKey) {
      cachedAppCheck = initializeAppCheck(cachedApp, {
        provider: new ReCaptchaV3Provider(siteKey),
        isTokenAutoRefreshEnabled: true,
      });
    }
  }

  // Strictly Gemini Developer API (GoogleAIBackend) — never silently switches to paid Vertex AI.
  cachedAI = getAI(cachedApp, { backend: new GoogleAIBackend() });
  cachedSignature = sig;

  return {
    app: cachedApp,
    ai: cachedAI,
    appCheckInitialized: Boolean(cachedAppCheck),
    effectiveAppCheckMode: effectiveMode,
    debugTokenWarning,
  };
}

export async function checkFirebaseAppCheckToken(
  config: FirebaseWebConfig,
  options: FirebaseAIInitOptions = {},
): Promise<{
  initialized: boolean;
  tokenAvailable: boolean;
  mode: FirebaseGeminiAppCheckMode;
  message: string;
}> {
  const init = getIsolatedFirebaseAI(config, options);
  if (!init.appCheckInitialized || !cachedAppCheck) {
    return {
      initialized: false,
      tokenAvailable: false,
      mode: init.effectiveAppCheckMode,
      message:
        init.debugTokenWarning ||
        (init.effectiveAppCheckMode === 'debug_dev'
          ? 'Debug mode enabled, but a reCAPTCHA Enterprise/v3 site key is still required by the Firebase Web App Check SDK to emit tokens. Register your browser debug token in Firebase Console → App Check → Manage debug tokens.'
          : 'App Check is not initialized. Provide a reCAPTCHA Enterprise or v3 public site key in /firebase-gemini settings.'),
    };
  }
  try {
    const tokenRes = await getAppCheckToken(cachedAppCheck, false);
    return {
      initialized: true,
      tokenAvailable: Boolean(tokenRes?.token),
      mode: init.effectiveAppCheckMode,
      message: tokenRes?.token
        ? 'Valid App Check token issued (token value hidden).'
        : 'App Check initialized, but returned an empty token.',
    };
  } catch (err) {
    const classified = classifyFirebaseGeminiError(err);
    return {
      initialized: true,
      tokenAvailable: false,
      mode: init.effectiveAppCheckMode,
      message: `${classified.code}: ${classified.message}`,
    };
  }
}

function buildContents(
  prompt: string,
  history?: Array<{ role: 'user' | 'model'; text: string }>,
  media?: Array<{ mimeType: string; data: string }>,
) {
  const contents: Array<{ role: 'user' | 'model'; parts: Part[] }> = [];
  if (Array.isArray(history)) {
    for (const turn of history.slice(-16)) {
      const text = String(turn?.text || '').trim();
      if (!text) continue;
      contents.push({
        role: turn.role === 'model' ? 'model' : 'user',
        parts: [{ type: 'text', text }],
      });
    }
  }
  const userParts: Part[] = [{ type: 'text', text: prompt }];
  if (Array.isArray(media)) {
    for (const m of media.slice(0, 4)) {
      if (m?.mimeType && m?.data) {
        userParts.push({
          type: 'inlineData',
          inlineData: { mimeType: m.mimeType, data: m.data },
        });
      }
    }
  }
  contents.push({ role: 'user', parts: userParts });
  return contents;
}

export async function generateWithFirebaseGemini(
  config: FirebaseWebConfig,
  input: FirebaseGeminiGenerateInput,
  options: FirebaseAIInitOptions & {
    onChunk?: (deltaText: string, accumulatedText: string) => void;
  } = {},
): Promise<FirebaseGeminiGenerateResult> {
  assertManualActivation(input?.manualActivation);

  const startedAt = Date.now();
  const modelDef = resolveFirebaseGeminiModel(input.model);
  const requestedMode = input.mode || (modelDef.category === 'general' ? 'chat' : modelDef.category);

  // Strict capability validation before calling the SDK
  if (requestedMode === 'chat' && (!modelHasCapability(modelDef, 'text') || !modelDef.supportsChatSelector)) {
    throw new FirebaseGeminiUnsupportedCapabilityError(
      `Model "${modelDef.id}" (${modelDef.category}) does not support standard text chat. Use the matching ${modelDef.category.toUpperCase()} tool on /firebase-gemini.`,
    );
  }
  if (requestedMode === 'image' && !modelHasCapability(modelDef, 'image_generation')) {
    throw new FirebaseGeminiUnsupportedCapabilityError(
      `Model "${modelDef.id}" does not support image generation. Choose a Nano Banana image model.`,
    );
  }
  if (requestedMode === 'tts' && !modelHasCapability(modelDef, 'tts')) {
    throw new FirebaseGeminiUnsupportedCapabilityError(
      `Model "${modelDef.id}" does not support text-to-speech. Choose a Gemini TTS model.`,
    );
  }
  if (requestedMode === 'live' && !modelHasCapability(modelDef, 'live_audio_video')) {
    throw new FirebaseGeminiUnsupportedCapabilityError(
      `Model "${modelDef.id}" does not support Live audio/video sessions. Choose gemini-4-live or gemini-3.8-live.`,
    );
  }
  if (input.media?.length && !modelHasCapability(modelDef, 'multimodal_chat')) {
    throw new FirebaseGeminiUnsupportedCapabilityError(
      `Model "${modelDef.id}" does not accept multimodal image/media input.`,
    );
  }

  const prompt = String(input.prompt || '').trim();
  if (!prompt && requestedMode !== 'live') {
    throw new Error('Prompt cannot be empty.');
  }

  const { ai } = getIsolatedFirebaseAI(config, options);

  // --- LIVE API SESSION ---
  if (requestedMode === 'live') {
    const liveModel = getLiveGenerativeModel(ai, {
      model: modelDef.id,
      generationConfig: {
        responseModalities: [ResponseModality.AUDIO, ResponseModality.TEXT],
      },
    });
    const session = await liveModel.connect();
    try {
      await session.connectionPromise;
      return {
        text: `Live WebSocket session connected using ${modelDef.id}.`,
        model: modelDef.id,
        category: modelDef.category,
        durationMs: Date.now() - startedAt,
        streamed: true,
        liveConnected: true,
        usage: { promptTokens: null, outputTokens: null, totalTokens: null },
      };
    } finally {
      try {
        await session.close();
      } catch {
        // ignore close error
      }
    }
  }

  // --- IMAGE GENERATION ---
  if (requestedMode === 'image') {
    const model = getGenerativeModel(ai, {
      model: modelDef.id,
      generationConfig: {
        responseModalities: [ResponseModality.TEXT, ResponseModality.IMAGE],
        ...(input.aspectRatio ? { imageConfig: { aspectRatio: input.aspectRatio as any } } : {}),
      },
    });
    const result = await model.generateContent({ contents: buildContents(prompt, undefined, input.media) });
    const extracted = extractMediaFromResponse(result.response);
    return {
      text: extracted.text,
      images: extracted.images,
      model: modelDef.id,
      category: modelDef.category,
      durationMs: Date.now() - startedAt,
      streamed: false,
      usage: extractUsage(result.response?.usageMetadata),
    };
  }

  // --- TEXT-TO-SPEECH (TTS) ---
  if (requestedMode === 'tts') {
    const voiceName = String(input.voiceName || 'Kore').trim() || 'Kore';
    const model = getGenerativeModel(ai, {
      model: modelDef.id,
      generationConfig: {
        responseModalities: [ResponseModality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName },
          },
        },
      },
    });
    const result = await model.generateContent({ contents: buildContents(prompt) });
    const extracted = extractMediaFromResponse(result.response);
    return {
      text: extracted.text,
      audio: extracted.audio,
      model: modelDef.id,
      category: modelDef.category,
      durationMs: Date.now() - startedAt,
      streamed: false,
      usage: extractUsage(result.response?.usageMetadata),
    };
  }

  // --- STANDARD TEXT / CODING / MULTIMODAL CHAT ---
  const thinkingConfig = buildThinkingConfigForModel(modelDef.id, input.speedProfile || 'fast');
  const tools = buildChatTools(input);
  const temp = typeof input.temperature === 'number' && Number.isFinite(input.temperature)
    ? Math.min(2, Math.max(0, input.temperature))
    : undefined;

  const model = getGenerativeModel(ai, {
    model: modelDef.id,
    ...(input.systemInstruction?.trim()
      ? { systemInstruction: input.systemInstruction.trim() }
      : {}),
    generationConfig: {
      maxOutputTokens: 8192,
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(thinkingConfig ? { thinkingConfig } : {}),
    },
    ...(tools.length ? { tools } : {}),
  });
  const contents = buildContents(prompt, input.history, input.media);
  const useStream = input.stream !== false && modelDef.supportsStreaming;

  if (useStream) {
    const streamResult = await model.generateContentStream({ contents });
    let accumulated = '';
    for await (const chunk of streamResult.stream) {
      if (input.signal?.aborted) {
        const abortErr = new Error('Request cancelled by user.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const chunkParts = chunk?.candidates?.[0]?.content?.parts;
      let chunkAdded = '';
      if (Array.isArray(chunkParts)) {
        for (const p of chunkParts) {
          chunkAdded += formatPartMarkdown(p).text;
        }
      }
      if (!chunkAdded && typeof chunk.text === 'function') {
        try {
          chunkAdded = chunk.text() || '';
        } catch {
          // ignore
        }
      }
      if (chunkAdded) {
        accumulated += chunkAdded;
        options.onChunk?.(chunkAdded, accumulated);
      }
    }
    const finalResponse = await streamResult.response;
    const extracted = extractMediaFromResponse(finalResponse);
    const finalText = extracted.text || accumulated;
    return {
      text: finalText,
      model: modelDef.id,
      category: modelDef.category,
      durationMs: Date.now() - startedAt,
      streamed: true,
      sources: extracted.sources,
      codeExecuted: extracted.codeExecuted,
      usage: extractUsage(finalResponse?.usageMetadata),
    };
  }

  const result = await model.generateContent({ contents });
  const extracted = extractMediaFromResponse(result.response);
  return {
    text: extracted.text,
    model: modelDef.id,
    category: modelDef.category,
    durationMs: Date.now() - startedAt,
    streamed: false,
    sources: extracted.sources,
    codeExecuted: extracted.codeExecuted,
    usage: extractUsage(result.response?.usageMetadata),
  };
}
