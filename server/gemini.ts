import { GoogleGenAI } from '@google/genai';
import type { GeminiFunctionTool } from './mcp.ts';
import {
  canParallelizeToolBatch,
  parseStructuredMcpCalls,
  type SchemaValidationResult,
} from './orchestrator.ts';
import {
  BRIDGE_FREE_MODELS,
  BRIDGE_MODEL_ID,
  bridgeGenerateText,
  buildBridgePrompt,
  buildBridgeToolInstructions,
  isBridgeAvailable,
  isBridgeModel,
} from './bridge.ts';

const BRIDGE_CHAT_MODEL_IDS = BRIDGE_FREE_MODELS.map((m) => m.id);

export const GEMINI_CHAT_MODELS = [
  ...BRIDGE_CHAT_MODEL_IDS,
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3.1-pro-preview',
  'gemini-3.1-pro-preview-customtools',
  'gemini-3.1-flash-lite-preview',
  'gemini-4-hydrogen',
  'gemini-helium',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-2.5-computer-use-preview-10-2025',
  'gemini-robotics-er-2-preview',
] as const;

export const GEMINI_VISION_MODELS = [
  ...BRIDGE_CHAT_MODEL_IDS,
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3.1-pro-preview',
  'gemini-3.1-pro-preview-customtools',
  'gemini-3.1-flash-lite-preview',
  'gemini-4-hydrogen',
  'gemini-helium',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-omni-1.2-flash',
  'gemini-omni-1.1-flash',
  'gemini-omni-flash-preview',
] as const;

export const GEMINI_IMAGE_MODELS = [
  'gemini-3.1-flash-lite-image',
  'gemini-3.1-flash-image-preview',
  'gemini-nano-banana-3',
  'gemini-nano-banana-2.1',
  'gemini-3-pro-image-preview',
  'gemini-3-pro-image',
  'gemini-2.5-flash-image',
] as const;

export const GEMINI_ASR_MODELS = [
  'gemini-3.5-transcribe',
  'gemini-transcribe-1',
  'gemini-3.5-transcribe-live',
  'gemini-transcribe-live-1',
] as const;

export const GEMINI_TTS_MODELS = [
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts',
  'gemini-3.1-flash-tts-preview',
  'gemini-2.5-flash-preview-tts',
  'gemini-2.5-pro-preview-tts',
] as const;

export const GEMINI_EMBEDDING_MODELS = [
  'gemini-embedding-2',
  'gemini-embedding-2-preview',
  'gemini-embedding-001',
] as const;

export const GEMINI_TTS_VOICES = [
  { value: 'Kore', label: 'Kore', hint: 'Clear & Warm' },
  { value: 'Puck', label: 'Puck', hint: 'Bright & Expressive' },
  { value: 'Charon', label: 'Charon', hint: 'Deep & Steady' },
  { value: 'Fenrir', label: 'Fenrir', hint: 'Bold & Dynamic' },
  { value: 'Zephyr', label: 'Zephyr', hint: 'Crisp & Light' },
] as const;

export const GEMINI_PAID_MODELS = new Set<string>([
  'gemini-3.1-pro-preview',
  'gemini-3.1-pro-preview-customtools',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3-pro-image',
  'gemini-3-pro-image-preview',
  'gemini-nano-banana-3',
  'gemini-nano-banana-2.1',
  'gemini-3.1-flash-lite-image',
  'gemini-3.1-flash-image-preview',
  'gemini-2.5-flash-image',
  'gemini-omni-1.2-flash',
  'gemini-omni-1.1-flash',
  'gemini-omni-flash-preview',
  'genie-4',
  'lyria-4',
  'lyria-3.5',
  'lyria-3-pro-preview',
  'lyria-3-clip-preview',
  'gemini-2.5-pro-preview-tts',
]);

export interface GeminiModelDef {
  name: string;
  alias?: string;
  capabilities: string[];
  context_window?: number;
  max_output_tokens?: number;
  paid?: boolean;
}

export const GEMINI_ALL_MODEL_DEFS: GeminiModelDef[] = [
  // Free OpenCode bridge models (no extra API key needed in the preview env)
  ...BRIDGE_FREE_MODELS.map((model) => ({
    name: model.id,
    alias: `${model.label} — Free via OpenCode Bridge`,
    capabilities: model.capabilities,
    context_window: model.context_window,
    max_output_tokens: model.max_output_tokens,
  })),
  // Text, Reasoning, Vision & Tool Agents
  {
    name: 'gemini-3.5-flash-lite',
    alias: 'Gemini 3.5 Flash-Lite — Ultra-Fast High-Quota',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
  },
  {
    name: 'gemini-3-flash-preview',
    alias: 'Gemini 3 Flash Preview — Fast Frontier & Tool Use',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
  },
  {
    name: 'gemini-3.1-pro-preview',
    alias: 'Gemini 3.1 Pro Preview — Flagship Reasoning & Coding',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
    paid: true,
  },
  {
    name: 'gemini-3.1-pro-preview-customtools',
    alias: 'Gemini 3.1 Pro CustomTools — Agentic & MCP Specialized',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
    paid: true,
  },
  {
    name: 'gemini-3.1-flash-lite-preview',
    alias: 'Gemini 3.1 Flash-Lite Preview — High-Throughput Fast',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
  },
  {
    name: 'gemini-4-hydrogen',
    alias: 'Gemini 4 Hydrogen — Flagship General & Agentic',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
  },
  {
    name: 'gemini-helium',
    alias: 'Gemini Helium — Fast Reasoning & Multimodal',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
  },
  {
    name: 'gemini-3.8-flash',
    alias: 'Gemini 3.8 Flash — Fast Balanced Multimodal',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
  },
  {
    name: 'gemini-3.7-flash',
    alias: 'Gemini 3.7 Flash — Fast Multimodal',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
  },
  {
    name: 'gemini-3.6-flash',
    alias: 'Gemini 3.6 Flash — Fast General Purpose',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
  },
  {
    name: 'gemini-3.5-flash',
    alias: 'Gemini 3.5 Flash — Everyday Pro-Grade Flash',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
  },
  {
    name: 'gemini-4-neon',
    alias: 'Gemini 4 Neon — Top Flagship (Paid key)',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
    paid: true,
  },
  {
    name: 'gemini-4-carbon',
    alias: 'Gemini 4 Carbon — Deep Coding & Complex (Paid key)',
    capabilities: ['text', 'vision'],
    context_window: 1000000,
    max_output_tokens: 65536,
    paid: true,
  },
  {
    name: 'gemini-2.5-computer-use-preview-10-2025',
    alias: 'Gemini Computer Use — UI & Browser Automation',
    capabilities: ['text', 'vision', 'agent'],
    context_window: 1000000,
    max_output_tokens: 65536,
  },
  {
    name: 'gemini-robotics-er-2-preview',
    alias: 'Gemini Robotics ER 2 — Embodied & Spatial Reasoning',
    capabilities: ['text', 'vision', 'agent'],
    context_window: 1000000,
    max_output_tokens: 65536,
  },
  // Image Generation & Editing
  {
    name: 'gemini-3.1-flash-lite-image',
    alias: 'Nano Banana — Fast Image Generation',
    capabilities: ['image'],
    paid: true,
  },
  {
    name: 'gemini-3.1-flash-image-preview',
    alias: 'Gemini 3.1 Flash Image Preview — Fast Editing',
    capabilities: ['image'],
    paid: true,
  },
  {
    name: 'gemini-nano-banana-3',
    alias: 'Nano Banana 3 — Creative Image Studio',
    capabilities: ['image'],
    paid: true,
  },
  {
    name: 'gemini-nano-banana-2.1',
    alias: 'Nano Banana 2.1 — Stylized Image Generation',
    capabilities: ['image'],
    paid: true,
  },
  {
    name: 'gemini-3-pro-image-preview',
    alias: 'Gemini 3 Pro Image Preview — High-Res Fidelity',
    capabilities: ['image'],
    paid: true,
  },
  {
    name: 'gemini-3-pro-image',
    alias: 'Gemini 3 Pro Image — Studio Image Fidelity',
    capabilities: ['image'],
    paid: true,
  },
  {
    name: 'gemini-2.5-flash-image',
    alias: 'Gemini 2.5 Flash Image — Fast Image Output',
    capabilities: ['image'],
    paid: true,
  },
  // Video & Interactive Worlds
  {
    name: 'gemini-omni-1.2-flash',
    alias: 'Gemini Omni 1.2 Flash — Video & Multimodal',
    capabilities: ['video', 'vision'],
    paid: true,
  },
  {
    name: 'gemini-omni-1.1-flash',
    alias: 'Gemini Omni 1.1 Flash — Video Understanding',
    capabilities: ['video', 'vision'],
    paid: true,
  },
  {
    name: 'gemini-omni-flash-preview',
    alias: 'Gemini Omni Flash Preview — Multimodal Video',
    capabilities: ['video', 'vision'],
    paid: true,
  },
  {
    name: 'genie-4',
    alias: 'Genie 4 — Real-Time Interactive World',
    capabilities: ['world'],
    paid: true,
  },
  // Speech-to-Text (ASR) & Live Audio
  {
    name: 'gemini-3.5-transcribe',
    alias: 'Gemini 3.5 Transcribe — Audio Speech-to-Text',
    capabilities: ['asr'],
  },
  {
    name: 'gemini-transcribe-1',
    alias: 'Gemini Transcribe 1 — Fast Accurate ASR',
    capabilities: ['asr'],
  },
  {
    name: 'gemini-3.5-transcribe-live',
    alias: 'Gemini 3.5 Transcribe Live — Streaming STT',
    capabilities: ['asr', 'live'],
  },
  {
    name: 'gemini-transcribe-live-1',
    alias: 'Gemini Transcribe Live 1 — Real-Time STT',
    capabilities: ['asr', 'live'],
  },
  {
    name: 'gemini-4-live',
    alias: 'Gemini 4 Live — Low-Latency Voice Dialog',
    capabilities: ['live', 'audio'],
  },
  {
    name: 'gemini-3.8-live',
    alias: 'Gemini 3.8 Live — Real-Time Bidirectional Audio',
    capabilities: ['live', 'audio'],
  },
  {
    name: 'gemini-3.8-live-extended-thinking',
    alias: 'Gemini 3.8 Live Thinking — Deep Live Reasoning',
    capabilities: ['live', 'audio'],
  },
  {
    name: 'gemini-3.1-flash-live-preview',
    alias: 'Gemini 3.1 Flash Live — Conversational Voice',
    capabilities: ['live', 'audio'],
  },
  {
    name: 'gemini-4-live-translate',
    alias: 'Gemini 4 Live Translate — Real-Time Translation',
    capabilities: ['live', 'audio'],
  },
  {
    name: 'gemini-3.5-live-translate-preview',
    alias: 'Gemini 3.5 Live Translate — Speech Translation',
    capabilities: ['live', 'audio'],
  },
  // Text-to-Speech (TTS)
  {
    name: 'gemini-3.8-flash-lite-tts',
    alias: 'Gemini 3.8 Flash-Lite TTS — Fast Natural Voice',
    capabilities: ['tts'],
  },
  {
    name: 'gemini-3.8-flash-tts',
    alias: 'Gemini 3.8 Flash TTS — Expressive Multi-Speaker',
    capabilities: ['tts'],
  },
  {
    name: 'gemini-3.1-flash-tts-preview',
    alias: 'Gemini 3.1 Flash TTS — Low-Latency Voice',
    capabilities: ['tts'],
  },
  {
    name: 'gemini-2.5-flash-preview-tts',
    alias: 'Gemini 2.5 Flash TTS — Preview Speech',
    capabilities: ['tts'],
  },
  {
    name: 'gemini-2.5-pro-preview-tts',
    alias: 'Gemini 2.5 Pro TTS — Studio Speech',
    capabilities: ['tts'],
    paid: true,
  },
  // Music Generation (Lyria)
  {
    name: 'lyria-4',
    alias: 'Lyria 4 — Music Generation',
    capabilities: ['music'],
    paid: true,
  },
  {
    name: 'lyria-3.5',
    alias: 'Lyria 3.5 — High-Fidelity Composition',
    capabilities: ['music'],
    paid: true,
  },
  {
    name: 'lyria-3-pro-preview',
    alias: 'Lyria 3 Pro Preview — Instrumental Studio',
    capabilities: ['music'],
    paid: true,
  },
  {
    name: 'lyria-3-clip-preview',
    alias: 'Lyria 3 Clip — Short Music Clips',
    capabilities: ['music'],
    paid: true,
  },
  // Embeddings, Decisions & Specialized Agents
  {
    name: 'gemini-embedding-2',
    alias: 'Gemini Embedding 2 — 3072-Dim Multimodal',
    capabilities: ['embedding'],
  },
  {
    name: 'gemini-embedding-2-preview',
    alias: 'Gemini Embedding 2 Preview — Semantic Vectors',
    capabilities: ['embedding'],
  },
  {
    name: 'gemini-embedding-001',
    alias: 'Gemini Embedding 001 — Stable Text Vectors',
    capabilities: ['embedding'],
  },
  {
    name: 'gemini-decision-2',
    alias: 'Gemini Decision 2 — Calibrated Rubric Scoring',
    capabilities: ['decision'],
  },
  {
    name: 'gemini-decision-1',
    alias: 'Gemini Decision 1 — Fast Decision Classification',
    capabilities: ['decision'],
  },
  {
    name: 'antigravity-preview-09-2026',
    alias: 'Antigravity Agent — Autonomous Research & Code',
    capabilities: ['agent', 'text'],
  },
  {
    name: 'deep-research-preview-04-2026',
    alias: 'Deep Research Agent — Multi-Step Web Synthesis',
    capabilities: ['agent', 'text'],
  },
  {
    name: 'deep-research-max-preview-04-2026',
    alias: 'Deep Research Max — Long-Horizon Synthesis',
    capabilities: ['agent', 'text'],
  },
];

export const DEFAULT_GEMINI_MODEL = BRIDGE_MODEL_ID;
export const DEFAULT_FAST_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export const DEFAULT_CHAT_FALLBACK_CHAIN: Array<{ provider: string; model: string }> = [
  { provider: 'gemini', model: 'gemini-3-flash-preview' },
  { provider: 'gemini', model: 'gemini-helium' },
  { provider: 'gemini', model: 'gemini-3.1-flash-lite-preview' },
  { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
];

export function buildGeminiReasoningMetadata() {
  const fullOptions = [
    { value: 'minimal', label: 'Minimal' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Extra High' },
  ];
  const standardOptions = [
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
  ];
  const byModel: Record<string, any> = {};
  for (const m of GEMINI_CHAT_MODELS) {
    const supportsXHigh = [
      'gemini-3.1-pro-preview',
      'gemini-3.1-pro-preview-customtools',
      'gemini-4-neon',
      'gemini-helium',
      'gemini-4-hydrogen',
      'gemini-4-carbon',
    ].includes(m);
    const supportsMinimal = [
      'gemini-3.5-flash-lite',
      'gemini-3-flash-preview',
      'gemini-3.1-flash-lite-preview',
      'gemini-3.6-flash',
      'gemini-3.5-flash',
      'gemini-helium',
    ].includes(m);
    const options = fullOptions.filter((o) => {
      if (o.value === 'xhigh' && !supportsXHigh) return false;
      if (o.value === 'minimal' && !supportsMinimal) return false;
      return true;
    });
    byModel[m] = {
      supported: true,
      thinking_only: true,
      inherit_global: true,
      default: 'medium',
      options: options.length ? options : standardOptions,
    };
  }
  return {
    reasoning: {
      supported: true,
      thinking_only: true,
      inherit_global: true,
      default: 'medium',
      options: standardOptions,
    },
    reasoning_by_model: byModel,
  };
}

let cachedClient: GoogleGenAI | null = null;
let cachedKey = '';
let cachedAudioClient: GoogleGenAI | null = null;
let cachedAudioKey = '';

export function getGeminiApiKey(): string {
  return (
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_GENAI_API_KEY ||
    process.env.API_KEY ||
    ''
  ).trim();
}

export function isGeminiConfigured(): boolean {
  if (getGeminiApiKey()) return true;
  return isBridgeAvailable();
}

/**
 * Models that can actually answer right now. In the preview environment no
 * Gemini API key is set, so only the free OpenCode bridge models are exposed
 * in the chat model picker (instead of dead Gemini catalog entries).
 */
export function getSelectableChatModels(): string[] {
  const hasGeminiKey = Boolean(getGeminiApiKey());
  return hasGeminiKey ? [...GEMINI_CHAT_MODELS] : [...BRIDGE_CHAT_MODEL_IDS];
}

const LEGACY_RETIRED_MODEL_MAP: Record<string, string> = {
  'gemini-4-argon': 'gemini-3.1-pro-preview',
  'gemini-2.5-pro': 'gemini-3.1-pro-preview',
  'gemini-2.5-flash': 'gemini-3-flash-preview',
  'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-4-helium': 'gemini-helium',
};

export function normalizeGeminiModel(raw?: string): string {
  const candidate = String(raw || '').trim();
  if (!candidate) return DEFAULT_GEMINI_MODEL;
  if (candidate in LEGACY_RETIRED_MODEL_MAP) {
    return LEGACY_RETIRED_MODEL_MAP[candidate];
  }
  if (
    GEMINI_CHAT_MODELS.includes(candidate as any) ||
    GEMINI_ALL_MODEL_DEFS.some((m) => m.name === candidate)
  ) {
    return candidate;
  }
  return DEFAULT_GEMINI_MODEL;
}

export function getGeminiClient(): GoogleGenAI | null {
  const apiKey = getGeminiApiKey();
  if (!apiKey) return null;
  if (!cachedClient || cachedKey !== apiKey) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        retryOptions: {
          attempts: 1,
          initialDelay: 0.2,
          maxDelay: 0.3,
          httpStatusCodes: [502, 504],
        },
      },
    });
    cachedKey = apiKey;
  }
  return cachedClient;
}

// Speech generation (TTS) and Audio Transcription require v1beta on @google/genai >= 2.31
export function getGeminiAudioClient(): GoogleGenAI | null {
  const apiKey = getGeminiApiKey();
  if (!apiKey) return null;
  if (!cachedAudioClient || cachedAudioKey !== apiKey) {
    cachedAudioClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        retryOptions: {
          attempts: 1,
          initialDelay: 0.2,
          maxDelay: 0.3,
          httpStatusCodes: [502, 504],
        },
      },
    });
    cachedAudioKey = apiKey;
  }
  return cachedAudioClient;
}

const modelCooldowns = new Map<string, { until: number; reason: string }>();

export function shouldFallbackModelError(err: any): boolean {
  const raw = String(err?.message || err || '').toLowerCase();
  return (
    raw.includes('resource_exhausted') ||
    raw.includes('429') ||
    raw.includes('402') ||
    raw.includes('quota') ||
    raw.includes('rate limit') ||
    raw.includes('credit') ||
    raw.includes('balance') ||
    raw.includes('billing') ||
    raw.includes('not_found') ||
    raw.includes('404') ||
    raw.includes('no longer available') ||
    raw.includes('503') ||
    raw.includes('unavailable') ||
    raw.includes('high demand') ||
    raw.includes('overloaded') ||
    raw.includes('502') ||
    raw.includes('deadline_exceeded') ||
    raw.includes('timeout') ||
    raw.includes('timed out') ||
    raw.includes('etimedout') ||
    raw.includes('econnreset') ||
    raw.includes('fetch failed') ||
    raw.includes('aborterror')
  );
}

export function isRetryableQuotaError(err: any): boolean {
  return shouldFallbackModelError(err);
}

export function getModelCooldown(model: string): { until: number; reason: string } | null {
  const entry = modelCooldowns.get(model);
  if (!entry) return null;
  if (Date.now() >= entry.until) {
    modelCooldowns.delete(model);
    return null;
  }
  return entry;
}

export function parseRetryAfterSeconds(err: any): number | null {
  const raw = String(err?.message || err || '');
  // Match Google API format: "Please retry in 53.4s" or "retry after 42s" or "retryDelay":"42s"
  const secMatch =
    raw.match(/please\s+retry\s+in\s+(\d+(?:\.\d+)?)\s*(ms|s|m|h)?/i) ||
    raw.match(/retry[-_ ]?after[:\s"=]+(\d+(?:\.\d+)?)\s*(ms|s|m|h)?/i) ||
    raw.match(/"?retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)(ms|s|m|h)?"?/i);
  if (secMatch) {
    const val = Number(secMatch[1]);
    const unit = (secMatch[2] || 's').toLowerCase();
    if (Number.isFinite(val) && val > 0) {
      if (unit === 'ms') return Math.max(1, Math.ceil(val / 1000));
      if (unit === 'm') return Math.ceil(val * 60);
      if (unit === 'h') return Math.ceil(val * 3600);
      return Math.ceil(val);
    }
  }
  const headerVal = err?.headers?.get?.('retry-after') ?? err?.response?.headers?.get?.('retry-after');
  if (headerVal) {
    const n = Number(headerVal);
    if (Number.isFinite(n) && n > 0) return Math.ceil(n);
  }
  return null;
}

export function isDailyQuotaExhaustedError(err: any): boolean {
  const raw = String(err?.message || err || '');
  if (raw.includes('limit: 0')) return false;
  return /per\s*day|PerDay|daily\s+quota|RPD|requests?\s+per\s+day|limit:\s*\d+\s*requests?\s+per\s+day/i.test(raw);
}

export function isPaidOnlyQuotaError(err: any): boolean {
  const raw = String(err?.message || err || '');
  return /limit:\s*0\b|402\b|payment required|billing|credit/i.test(raw);
}

export function compactOldToolResults(
  conversationInput: any[],
  keepRecentResults = 2,
  maxOldChars = 420,
): any[] {
  if (!Array.isArray(conversationInput) || conversationInput.length <= keepRecentResults * 2) {
    return conversationInput;
  }
  const fnResultIndices: number[] = [];
  for (let i = 0; i < conversationInput.length; i++) {
    const step = conversationInput[i];
    if (step && step.type === 'function_result' && typeof step.result === 'string') {
      fnResultIndices.push(i);
    }
  }
  if (fnResultIndices.length <= keepRecentResults) {
    return conversationInput;
  }
  const cutoffSet = new Set(fnResultIndices.slice(0, fnResultIndices.length - keepRecentResults));
  return conversationInput.map((step, idx) => {
    if (!cutoffSet.has(idx)) return step;
    const raw = String(step.result || '');
    if (raw.length <= maxOldChars) return step;
    return {
      ...step,
      result: `${raw.slice(0, maxOldChars)}\n...[truncated ${raw.length - maxOldChars} chars from earlier step to save TPM quota]`,
    };
  });
}

export function recordModelCooldown(model: string, err: any): void {
  const raw = String(err?.message || err || '');
  const retrySec = parseRetryAfterSeconds(err);
  let ttlMs = 120_000;
  if (raw.includes('NOT_FOUND') || raw.includes('404') || raw.includes('no longer available')) {
    ttlMs = 60 * 60_000;
  } else if (isPaidOnlyQuotaError(err) || isDailyQuotaExhaustedError(err)) {
    ttlMs = 10 * 60_000;
  } else if (retrySec !== null) {
    ttlMs = Math.max(5_000, Math.min(15 * 60_000, (retrySec + 2) * 1000));
  } else if (raw.includes('503') || raw.includes('UNAVAILABLE') || raw.includes('high demand')) {
    ttlMs = 90_000;
  } else if (/timeout|timed out|etimedout|econnreset|fetch failed|aborterror/i.test(raw)) {
    ttlMs = 30_000;
  }
  modelCooldowns.set(model, {
    until: Date.now() + ttlMs,
    reason: raw.replace(/\s+/g, ' ').trim().slice(0, 220),
  });
}

export function clearModelCooldownsForTest(): void {
  modelCooldowns.clear();
}

export function formatGeminiError(err: any, model: string): string {
  const raw = String(err?.message || err || 'Unknown Gemini API error');
  const alternatives = ['gemini-3.5-flash-lite', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite-preview'].filter(
    (m) => m !== model,
  );
  const altHint = alternatives.slice(0, 2).map((m) => `\`${m}\``).join(' or ');
  const isPaid = GEMINI_PAID_MODELS.has(model) || raw.includes('limit: 0');

  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429') || raw.includes('402') || raw.includes('limit: 0')) {
    const tierNote = isPaid
      ? `\`${model}\` requires a billing-enabled API key (paid tier, \`limit: 0\` on Free Tier). Attach a billed key in **Settings > Secrets** or pick ${altHint}.`
      : `Your current Free Tier API key exhausted its rate limit / quota on \`${model}\`. Wait for the reset window shown above, attach a billed key in **Settings > Secrets**, or switch to ${altHint} for immediate responses.`;
    const detail = raw.replace(/\s+/g, ' ').trim();
    return `Model status notice for \`${model}\`: ${detail}\n\n${tierNote}`;
  }
  if (/TimeoutError|aborted due to timeout|timed out/i.test(raw)) {
    return `Request to \`${model}\` timed out waiting for the Gemini API response. Try again, disable extended thinking, or switch to ${altHint}.`;
  }
  if (raw.includes('PERMISSION_DENIED') || raw.includes('403') || raw.includes('API_KEY_INVALID')) {
    return `Gemini API key rejected (403/400) for \`${model}\`. Check the API key configured in **Settings > Secrets**.`;
  }
  if (raw.includes('NOT_FOUND') || raw.includes('404')) {
    return `Model \`${model}\` returned not found (404). Verify model access or switch to ${altHint}.`;
  }
  return raw;
}

export function supportsThinkingLevel(model: string): boolean {
  return !model.startsWith('gemini-2.5-') && !model.startsWith('gemini-robotics-');
}

export function sanitizeThinkingLevel(
  model: string,
  requested?: string,
): 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | undefined {
  if (!supportsThinkingLevel(model)) return undefined;
  const level = String(requested || '').toLowerCase();
  if (!['minimal', 'low', 'medium', 'high', 'xhigh'].includes(level)) return undefined;
  const xhighModels = [
    'gemini-3.1-pro-preview',
    'gemini-3.1-pro-preview-customtools',
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-helium',
    'gemini-4-hydrogen',
  ];
  const minimalModels = [
    'gemini-3.5-flash-lite',
    'gemini-3-flash-preview',
    'gemini-3.1-flash-lite-preview',
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-helium',
  ];
  if (level === 'xhigh' && !xhighModels.includes(model)) {
    return 'high';
  }
  if (level === 'minimal' && !minimalModels.includes(model)) {
    return 'low';
  }
  return level as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
}

export function getDefaultFastThinkingLevel(
  model: string,
): 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | undefined {
  return sanitizeThinkingLevel(model, 'minimal');
}

export function dedupeGeminiTools(tools?: GeminiFunctionTool[]): GeminiFunctionTool[] {
  const deduped: GeminiFunctionTool[] = [];
  const seen = new Set<string>();
  for (const t of tools || []) {
    if (!t?.name || seen.has(t.name)) continue;
    seen.add(t.name);
    deduped.push(t);
  }
  return deduped;
}

export function filterCleanGeminiHistory(
  history: Array<{ role: 'user' | 'assistant'; content: string }>,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  return (history || []).filter((msg) => {
    const text = (msg?.content || '').trim();
    if (!text) return false;
    if (
      msg.role === 'assistant' &&
      (/^\[CowAgent AI Engine/i.test(text) || /^Model status notice for `/i.test(text))
    ) {
      return false;
    }
    return true;
  });
}

export interface StreamTurnOptions {
  model?: string;
  thinkingLevel?: string;
  prompt: string;
  systemInstruction: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  tools?: GeminiFunctionTool[];
  validateToolArgs?: (name: string, args: Record<string, any>) => SchemaValidationResult;
  executeTool?: (name: string, args: Record<string, any>) => Promise<string>;
  onToolStart?: (toolName: string, args: Record<string, any>) => void;
  onToolEnd?: (toolName: string, resultPreview: string, ok: boolean) => void;
  onDelta: (text: string) => void;
  maxToolRounds?: number;
  signal?: AbortSignal;
}

export interface StreamTurnResult {
  text: string;
  model: string;
  toolsExecuted: string[];
  usedStructuredFallback: boolean;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

const NON_STREAMING_INTERACTION_MODELS = new Set<string>([
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
]);

export async function streamBridgeTurn(opts: StreamTurnOptions): Promise<StreamTurnResult> {
  const model = normalizeGeminiModel(opts.model);
  const cleanHistory = filterCleanGeminiHistory(opts.history);
  const dedupedTools = dedupeGeminiTools(opts.tools);
  const hasTools = Boolean(dedupedTools.length > 0 && opts.executeTool);
  const allowedToolNames = new Set(dedupedTools.map((t) => t.name));
  const toolInstructions = hasTools ? buildBridgeToolInstructions(dedupedTools) : '';
  const maxRounds = hasTools ? Math.max(1, Math.min(12, opts.maxToolRounds ?? 8)) : 1;
  const toolsExecuted: string[] = [];
  let usedStructuredFallback = false;
  let roundContext = '';
  let finalText = '';
  let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  const emitChunks = async (text: string): Promise<void> => {
    for (let i = 0; i < text.length; i += 32) {
      if (opts.signal?.aborted) break;
      opts.onDelta(text.slice(i, i + 32));
      await new Promise((r) => setTimeout(r, 8));
    }
  };

  const runSingleToolCall = async (toolName: string, rawArgs: Record<string, any>) => {
    let effectiveArgs = rawArgs;
    if (opts.validateToolArgs) {
      const validation = opts.validateToolArgs(toolName, rawArgs);
      effectiveArgs = validation.coercedArgs;
      if (!validation.valid) {
        const errText = JSON.stringify({
          error: `Argument validation failed for "${toolName}": ${validation.errors.join(' ')}`,
        });
        opts.onToolStart?.(toolName, rawArgs);
        opts.onToolEnd?.(toolName, errText, false);
        return { ok: false, output: errText };
      }
    }
    opts.onToolStart?.(toolName, effectiveArgs);
    toolsExecuted.push(toolName);
    try {
      const output = await opts.executeTool!(toolName, effectiveArgs);
      opts.onToolEnd?.(toolName, output.slice(0, 600), true);
      return { ok: true, output };
    } catch (err: any) {
      const errText = JSON.stringify({ error: err?.message || String(err) });
      opts.onToolEnd?.(toolName, errText, false);
      return { ok: false, output: errText };
    }
  };

  for (let round = 0; round < maxRounds; round++) {
    if (opts.signal?.aborted) break;
    const prompt = buildBridgePrompt({
      systemInstruction: opts.systemInstruction,
      history: cleanHistory,
      prompt: opts.prompt,
      extraContext: [toolInstructions, roundContext].filter(Boolean).join('\n\n'),
    });
    const res = await bridgeGenerateText({ prompt, model, signal: opts.signal });
    const raw = String(res.text || '').trim();
    if (res.usage.total_tokens > 0) usage = res.usage;

    const structuredCalls = hasTools ? parseStructuredMcpCalls(raw, allowedToolNames) : [];
    if (structuredCalls.length === 0) {
      finalText = raw;
      break;
    }

    usedStructuredFallback = true;
    const outputs: string[] = [];
    const canParallel = canParallelizeToolBatch(structuredCalls.map((c) => c.name));
    if (canParallel) {
      const batch = await Promise.all(
        structuredCalls.map((sc) => runSingleToolCall(sc.name, sc.arguments || {})),
      );
      structuredCalls.forEach((sc, idx) => {
        outputs.push(`[${sc.name}] ${batch[idx].ok ? 'OK' : 'ERROR'}: ${batch[idx].output.slice(0, 6000)}`);
      });
    } else {
      for (const sc of structuredCalls) {
        if (opts.signal?.aborted) break;
        const r = await runSingleToolCall(sc.name, sc.arguments || {});
        outputs.push(`[${sc.name}] ${r.ok ? 'OK' : 'ERROR'}: ${r.output.slice(0, 6000)}`);
      }
    }
    roundContext +=
      `\n\nASSISTANT TOOL CALL:\n${raw}\n\nTOOL EXECUTION RESULTS:\n${outputs.join('\n')}`;
  }

  if (!finalText && toolsExecuted.length > 0 && !opts.signal?.aborted) {
    try {
      const res = await bridgeGenerateText({
        model,
        signal: opts.signal,
        prompt: buildBridgePrompt({
          systemInstruction: opts.systemInstruction,
          history: cleanHistory,
          prompt: opts.prompt,
          extraContext: `${toolInstructions}\n${roundContext}\n\nSummarize the real tool results and the exact next state in 2-4 concise sentences. Do not call more tools.`,
        }),
      });
      finalText = String(res.text || '').trim();
      if (res.usage.total_tokens > 0) usage = res.usage;
    } catch {
      finalText = `Executed ${toolsExecuted.length} real MCP tool call(s) on \`${model}\`.`;
    }
  }

  if (finalText && !opts.signal?.aborted) {
    await emitChunks(finalText);
  }

  const approxPromptTokens = Math.max(
    1,
    Math.ceil((opts.prompt.length + opts.systemInstruction.length) / 4),
  );
  const approxCompletionTokens = Math.max(1, Math.ceil(finalText.length / 4));
  return {
    text: finalText,
    model,
    toolsExecuted,
    usedStructuredFallback,
    usage:
      usage.total_tokens > 0
        ? usage
        : {
            prompt_tokens: approxPromptTokens,
            completion_tokens: approxCompletionTokens,
            total_tokens: approxPromptTokens + approxCompletionTokens,
          },
  };
}

function hasGeminiApiKey(): boolean {
  return Boolean(getGeminiApiKey());
}

function resolveStreamModel(raw?: string): string {
  const candidate = String(raw || '').trim();
  if (!candidate) return DEFAULT_GEMINI_MODEL;
  if (isBridgeModel(candidate)) return candidate;
  if (candidate in LEGACY_RETIRED_MODEL_MAP) return LEGACY_RETIRED_MODEL_MAP[candidate];
  if (
    GEMINI_CHAT_MODELS.includes(candidate as any) ||
    GEMINI_ALL_MODEL_DEFS.some((m) => m.name === candidate)
  ) {
    return candidate;
  }
  // Allow deployment-specific fallback model IDs (e.g. GEMINI_FALLBACK_MODEL)
  // even when they are not listed in the static catalog.
  return candidate;
}

async function streamBridgeWithGeminiFallback(
  opts: StreamTurnOptions,
  requestedModel: string,
): Promise<StreamTurnResult> {
  const candidates = Array.from(
    new Set(
      [
        process.env.GEMINI_FALLBACK_MODEL || '',
        'gemini-helium',
        'gemini-3.5-flash-lite',
        'gemini-3-flash-preview',
        'gemini-3.5-flash',
        'gemini-2.5-flash',
        'gemini-2.5-flash-lite',
      ]
        .map((m) => resolveStreamModel(m))
        .filter((m) => m && !isBridgeModel(m)),
    ),
  );
  let lastErr: any;
  for (const model of candidates) {
    try {
      const res = await streamGeminiTurn({ ...opts, model });
      return { ...res, model: requestedModel };
    } catch (err: any) {
      lastErr = err;
      if (opts.signal?.aborted) throw err;
      const msg = String(err?.message || err || '');
      if (!/404|not[ _-]?found|unsupported|invalid|permission|403|401|429|resource[_ ]?exhausted|quota|rate.?limit|503|unavailable|high demand/i.test(msg)) {
        throw err;
      }
    }
  }
  throw lastErr || new Error('No Gemini fallback model is available for the OpenCode bridge model.');
}

export async function streamGeminiTurn(opts: StreamTurnOptions): Promise<StreamTurnResult> {
  const requestedModel = resolveStreamModel(opts.model);
  if (isBridgeModel(requestedModel)) {
    const canFallback = hasGeminiApiKey();
    if (!isBridgeAvailable() && canFallback) {
      return streamBridgeWithGeminiFallback(opts, requestedModel);
    }
    try {
      return await streamBridgeTurn(opts);
    } catch (err: any) {
      if (canFallback && !opts.signal?.aborted) {
        try {
          return await streamBridgeWithGeminiFallback(opts, requestedModel);
        } catch {
          // Surface the original bridge error if the Gemini fallback is also unavailable.
        }
      }
      throw err;
    }
  }
  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }

  const model = requestedModel;
  const thinkingLevel = opts.thinkingLevel
    ? sanitizeThinkingLevel(model, opts.thinkingLevel)
    : getDefaultFastThinkingLevel(model);
  const generationConfig = thinkingLevel ? { thinking_level: thinkingLevel } : undefined;
  const isDeepReasoningModel =
    model === 'gemini-helium' ||
    model === 'gemini-4-hydrogen' ||
    model === 'gemini-4-neon' ||
    model === 'gemini-4-carbon' ||
    model === 'gemini-3.8-flash' ||
    model === 'gemini-3.7-flash' ||
    model.startsWith('gemini-3.1-pro');
  const turnTimeoutMs = isDeepReasoningModel ? 55_000 : 35_000;

  const invokeInteraction = async (
    payload: Record<string, any>,
    timeoutMs: number,
  ): Promise<any> => {
    try {
      return await ai.interactions.create(payload as any, { maxRetries: 0, timeout: timeoutMs });
    } catch (err: any) {
      const msg = String(err?.message || err || '');
      // Never switch models — retry the EXACT same model without thinking_level if rejected
      if (
        payload.generation_config?.thinking_level &&
        /thinking[_ ]?level|THINKING_LEVEL_MINIMAL|not supported for this model/i.test(msg)
      ) {
        const retryPayload = { ...payload };
        delete retryPayload.generation_config;
        return await ai.interactions.create(retryPayload as any, { maxRetries: 0, timeout: timeoutMs });
      }
      // Retry once on transient 503 high demand on the exact same model
      if (/503|UNAVAILABLE|high demand/i.test(msg) && !opts.signal?.aborted) {
        await new Promise((r) => setTimeout(r, 450));
        return await ai.interactions.create(payload as any, { maxRetries: 0, timeout: timeoutMs });
      }
      throw err;
    }
  };

  const cleanHistory = filterCleanGeminiHistory(opts.history);
  const baseInput: any[] = [];
  for (const msg of cleanHistory.slice(-12)) {
    baseInput.push({
      type: msg.role === 'user' ? 'user_input' : 'model_output',
      content: [{ type: 'text', text: msg.content }],
    });
  }
  baseInput.push({
    type: 'user_input',
    content: [{ type: 'text', text: opts.prompt }],
  });

  const dedupedTools = dedupeGeminiTools(opts.tools);
  const hasTools = Boolean(dedupedTools.length > 0 && opts.executeTool);
  const allowedToolNames = new Set(dedupedTools.map((t) => t.name));

  if (hasTools) {
    let conversationInput: any[] = [...baseInput];
    const maxRounds = Math.max(1, Math.min(30, opts.maxToolRounds ?? 18));
    let finalText = '';
    const toolsExecuted: string[] = [];
    let usedStructuredFallback = false;

    const runSingleToolCall = async (toolName: string, rawArgs: Record<string, any>) => {
      let effectiveArgs = rawArgs;
      if (opts.validateToolArgs) {
        const validation = opts.validateToolArgs(toolName, rawArgs);
        effectiveArgs = validation.coercedArgs;
        if (!validation.valid) {
          const errText = JSON.stringify({
            error: `Argument validation failed for "${toolName}": ${validation.errors.join(' ')}`,
          });
          opts.onToolStart?.(toolName, rawArgs);
          opts.onToolEnd?.(toolName, errText, false);
          return { ok: false, output: errText, counted: false };
        }
      }
      opts.onToolStart?.(toolName, effectiveArgs);
      toolsExecuted.push(toolName);
      try {
        const output = await opts.executeTool!(toolName, effectiveArgs);
        opts.onToolEnd?.(toolName, output.slice(0, 600), true);
        return { ok: true, output, counted: true };
      } catch (err: any) {
        const errText = JSON.stringify({ error: err?.message || String(err) });
        opts.onToolEnd?.(toolName, errText, false);
        return { ok: false, output: errText, counted: true };
      }
    };

    for (let round = 0; round < maxRounds; round++) {
      if (opts.signal?.aborted) break;
      const interaction: any = await invokeInteraction(
        {
          model,
          input: conversationInput,
          system_instruction: opts.systemInstruction,
          tools: dedupedTools,
          ...(generationConfig ? { generation_config: generationConfig } : {}),
          store: false,
        },
        turnTimeoutMs,
      );

      const steps: any[] = Array.isArray(interaction.steps) ? interaction.steps : [];
      const nativeCalls = steps.filter((s) => s.type === 'function_call');

      if (nativeCalls.length === 0) {
        const rawOut = String(interaction.output_text || '');
        const structuredCalls = parseStructuredMcpCalls(rawOut, allowedToolNames);
        if (structuredCalls.length > 0) {
          usedStructuredFallback = true;
          const structuredOutputs: string[] = [];
          const canParallel = canParallelizeToolBatch(structuredCalls.map((c) => c.name));
          if (canParallel) {
            const batchResults = await Promise.all(
              structuredCalls.map((sc) => runSingleToolCall(sc.name, sc.arguments)),
            );
            structuredCalls.forEach((sc, idx) => {
              structuredOutputs.push(
                `[${sc.name}] ${batchResults[idx].ok ? 'OK' : 'ERROR'}: ${batchResults[idx].output.slice(0, 6000)}`,
              );
            });
          } else {
            for (const sc of structuredCalls) {
              if (opts.signal?.aborted) break;
              const res = await runSingleToolCall(sc.name, sc.arguments);
              structuredOutputs.push(`[${sc.name}] ${res.ok ? 'OK' : 'ERROR'}: ${res.output.slice(0, 6000)}`);
            }
          }
          conversationInput = [
            ...conversationInput,
            { type: 'model_output', content: [{ type: 'text', text: rawOut }] },
            {
              type: 'user_input',
              content: [
                {
                  type: 'text',
                  text: `MCP TOOL EXECUTION RESULTS:\n${structuredOutputs.join('\n')}\n\nContinue with the next tool call or summarize the completed result clearly.`,
                },
              ],
            },
          ];
          continue;
        }
        finalText = rawOut;
        break;
      }

      const callNames = nativeCalls.map((c) => String(c.name || ''));
      const resultSteps: any[] = [];
      if (canParallelizeToolBatch(callNames)) {
        const batchResults = await Promise.all(
          nativeCalls.map((call) =>
            runSingleToolCall(
              String(call.name || ''),
              call.arguments && typeof call.arguments === 'object' ? call.arguments : {},
            ),
          ),
        );
        nativeCalls.forEach((call, idx) => {
          resultSteps.push({
            type: 'function_result',
            call_id: call.id,
            name: String(call.name || ''),
            result: batchResults[idx].output.slice(0, 16_000),
          });
        });
      } else {
        for (const call of nativeCalls) {
          if (opts.signal?.aborted) break;
          const toolName = String(call.name || '');
          const toolArgs = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
          const res = await runSingleToolCall(toolName, toolArgs);
          resultSteps.push({
            type: 'function_result',
            call_id: call.id,
            name: toolName,
            result: res.output.slice(0, 16_000),
          });
        }
      }

      conversationInput = compactOldToolResults(
        [...conversationInput, ...steps, ...resultSteps],
        2,
        420,
      );
      if (round === maxRounds - 1 && interaction.output_text) {
        finalText = interaction.output_text;
      }
    }

    if (!finalText && toolsExecuted.length > 0 && !opts.signal?.aborted) {
      try {
        const closing: any = await invokeInteraction(
          {
            model,
            input: [
              ...conversationInput,
              {
                type: 'user_input',
                content: [{ type: 'text', text: 'Summarize the real MCP actions you just completed and the exact next state in 2-4 concise sentences.' }],
              },
            ],
            system_instruction: opts.systemInstruction,
            ...(generationConfig ? { generation_config: generationConfig } : {}),
            store: false,
          },
          turnTimeoutMs,
        );
        finalText = closing?.output_text || '';
      } catch {
        finalText = `Executed ${toolsExecuted.length} real MCP tool call(s) on \`${model}\`.`;
      }
    }

    if (finalText) {
      opts.onDelta(finalText);
    }

    const approxPromptTokens = Math.max(1, Math.ceil((opts.prompt.length + opts.systemInstruction.length) / 4));
    const approxCompletionTokens = Math.max(1, Math.ceil(finalText.length / 4));
    return {
      text: finalText,
      model,
      toolsExecuted,
      usedStructuredFallback,
      usage: {
        prompt_tokens: approxPromptTokens,
        completion_tokens: approxCompletionTokens,
        total_tokens: approxPromptTokens + approxCompletionTokens,
      },
    };
  }

  let fullText = '';
  if (NON_STREAMING_INTERACTION_MODELS.has(model)) {
    const interaction: any = await invokeInteraction(
      {
        model,
        input: baseInput.length === 1 ? opts.prompt : baseInput,
        system_instruction: opts.systemInstruction,
        ...(generationConfig ? { generation_config: generationConfig } : {}),
        store: false,
      },
      turnTimeoutMs,
    );
    fullText = String(interaction?.output_text || '');
    if (fullText) {
      opts.onDelta(fullText);
    }
  } else {
    const stream = await invokeInteraction(
      {
        model,
        input: baseInput.length === 1 ? opts.prompt : baseInput,
        system_instruction: opts.systemInstruction,
        ...(generationConfig ? { generation_config: generationConfig } : {}),
        stream: true,
        store: false,
      },
      turnTimeoutMs,
    );

    for await (const event of stream) {
      if (opts.signal?.aborted) break;
      if (event.event_type === 'step.delta' && event.delta.type === 'text' && event.delta.text) {
        fullText += event.delta.text;
        opts.onDelta(event.delta.text);
      }
    }
  }

  const approxPromptTokens = Math.max(1, Math.ceil((opts.prompt.length + opts.systemInstruction.length) / 4));
  const approxCompletionTokens = Math.max(1, Math.ceil(fullText.length / 4));

  return {
    text: fullText,
    model,
    toolsExecuted: [],
    usedStructuredFallback: false,
    usage: {
      prompt_tokens: approxPromptTokens,
      completion_tokens: approxCompletionTokens,
      total_tokens: approxPromptTokens + approxCompletionTokens,
    },
  };
}

export interface ModelRuntimeHealth {
  probe_status: 'unknown' | 'available' | 'rate_limited' | 'paid_required' | 'unavailable' | 'error';
  tier_status?: 'unknown' | 'available_free' | 'rate_limited_rpm_tpm' | 'daily_quota_used' | 'paid_required' | 'unavailable' | 'error';
  retry_after_seconds?: number | null;
  probe_latency_ms: number | null;
  probe_error: string;
  last_checked_at: number | null;
}

export interface DiscoveredModelCapability {
  model_id: string;
  alias: string;
  capabilities: string[];
  native_tool_calling: boolean;
  structured_fallback: boolean;
  streaming_mode: 'streaming' | 'non_streaming';
  thinking_levels: string[];
  multimodal_vision: boolean;
  paid_tier_required: boolean;
  available_via_api_list: boolean;
  probe_status: ModelRuntimeHealth['probe_status'];
  tier_status: NonNullable<ModelRuntimeHealth['tier_status']>;
  retry_after_seconds: number | null;
  probe_latency_ms: number | null;
  probe_error: string;
  last_checked_at: number | null;
}

const modelHealthMap = new Map<string, ModelRuntimeHealth>();
let lastApiListModels = new Set<string>();
let lastDiscoveryAt = 0;

export function classifyProbeError(err: any): ModelRuntimeHealth['probe_status'] {
  const raw = String(err?.message || err || '').toLowerCase();
  if (raw.includes('limit: 0') || raw.includes('402') || raw.includes('billing') || raw.includes('credit')) {
    return 'paid_required';
  }
  if (raw.includes('resource_exhausted') || raw.includes('429') || raw.includes('quota') || raw.includes('rate limit')) {
    return 'rate_limited';
  }
  if (raw.includes('not_found') || raw.includes('404') || raw.includes('no longer available')) return 'unavailable';
  return 'error';
}

export function classifyTierStatus(
  ok: boolean,
  err?: any,
  modelPaid = false,
): NonNullable<ModelRuntimeHealth['tier_status']> {
  if (ok) return 'available_free';
  if (!err) return modelPaid ? 'paid_required' : 'unknown';
  if (isPaidOnlyQuotaError(err)) return 'paid_required';
  if (isDailyQuotaExhaustedError(err)) return 'daily_quota_used';
  const status = classifyProbeError(err);
  if (status === 'rate_limited') return 'rate_limited_rpm_tpm';
  if (status === 'paid_required') return 'paid_required';
  if (status === 'unavailable') return 'unavailable';
  return 'error';
}

export function markModelHealth(
  model: string,
  ok: boolean,
  err?: any,
  latencyMs?: number,
): void {
  const id = normalizeGeminiModel(model);
  const status = ok ? 'available' : classifyProbeError(err);
  const tierStatus = classifyTierStatus(ok, err, GEMINI_PAID_MODELS.has(id));
  const retryAfter = ok ? null : parseRetryAfterSeconds(err);
  modelHealthMap.set(id, {
    probe_status: status,
    tier_status: tierStatus,
    retry_after_seconds: retryAfter,
    probe_latency_ms: typeof latencyMs === 'number' ? Math.max(1, Math.round(latencyMs)) : null,
    probe_error: ok ? '' : String(err?.message || err || 'Error').replace(/\s+/g, ' ').trim().slice(0, 220),
    last_checked_at: Math.floor(Date.now() / 1000),
  });
}

export function getCachedGeminiCapabilities(): DiscoveredModelCapability[] {
  const reasoningMeta = buildGeminiReasoningMetadata();
  const seen = new Set<string>();
  const rows: DiscoveredModelCapability[] = [];

  const buildRow = (
    modelId: string,
    alias: string,
    capabilities: string[],
    paid: boolean,
  ): DiscoveredModelCapability => {
    const health = modelHealthMap.get(modelId);
    const thinkingCfg = reasoningMeta.reasoning_by_model[modelId];
    const isChatOrAgent = capabilities.includes('text') || capabilities.includes('agent');
    const isPaid = paid || GEMINI_PAID_MODELS.has(modelId);
    return {
      model_id: modelId,
      alias,
      capabilities,
      native_tool_calling: isChatOrAgent,
      structured_fallback: isChatOrAgent,
      streaming_mode: NON_STREAMING_INTERACTION_MODELS.has(modelId) ? 'non_streaming' : 'streaming',
      thinking_levels: thinkingCfg?.options ? thinkingCfg.options.map((o: any) => String(o.value)) : [],
      multimodal_vision: capabilities.includes('vision'),
      paid_tier_required: isPaid,
      available_via_api_list: lastApiListModels.has(modelId),
      probe_status: health?.probe_status || 'unknown',
      tier_status: health?.tier_status || (isPaid ? 'paid_required' : 'unknown'),
      retry_after_seconds: health?.retry_after_seconds ?? null,
      probe_latency_ms: health?.probe_latency_ms ?? null,
      probe_error: health?.probe_error || '',
      last_checked_at: health?.last_checked_at ?? null,
    };
  };

  for (const def of GEMINI_ALL_MODEL_DEFS) {
    seen.add(def.name);
    rows.push(buildRow(def.name, def.alias || def.name, def.capabilities, Boolean(def.paid)));
  }
  for (const discoveredId of lastApiListModels) {
    if (seen.has(discoveredId)) continue;
    seen.add(discoveredId);
    rows.push(buildRow(discoveredId, `${discoveredId} — Live Discovered`, ['text'], GEMINI_PAID_MODELS.has(discoveredId)));
  }
  return rows;
}

export async function discoverGeminiCapabilities(opts?: {
  probe?: boolean;
  models?: string[];
  force?: boolean;
}): Promise<{
  configured: boolean;
  discovered_at: number;
  api_listed_count: number;
  capabilities: DiscoveredModelCapability[];
  error?: string;
}> {
  const ai = getGeminiClient();
  const nowSec = Math.floor(Date.now() / 1000);
  if (!ai) {
    return {
      configured: false,
      discovered_at: nowSec,
      api_listed_count: 0,
      capabilities: getCachedGeminiCapabilities(),
      error: 'GEMINI_API_KEY is not configured in the server environment.',
    };
  }

  let listError = '';
  if (opts?.force || Date.now() - lastDiscoveryAt > 60_000 || lastApiListModels.size === 0) {
    try {
      const nextListed = new Set<string>();
      const pager: any = await (ai as any).models.list();
      if (pager && typeof pager[Symbol.asyncIterator] === 'function') {
        for await (const item of pager) {
          const clean = String(item?.name || '').replace(/^models\//, '').trim();
          if (clean) nextListed.add(clean);
        }
      } else if (Array.isArray(pager?.models)) {
        for (const item of pager.models) {
          const clean = String(item?.name || '').replace(/^models\//, '').trim();
          if (clean) nextListed.add(clean);
        }
      }
      if (nextListed.size > 0) {
        lastApiListModels = nextListed;
      }
      lastDiscoveryAt = Date.now();
    } catch (err: any) {
      listError = String(err?.message || err || 'Model listing error').slice(0, 220);
    }
  }

  if (opts?.probe) {
    const targets = (opts.models?.length ? opts.models : [...GEMINI_CHAT_MODELS]).map((m) => normalizeGeminiModel(m));
    const uniqueTargets = Array.from(new Set(targets)).slice(0, 16);
    for (let i = 0; i < uniqueTargets.length; i += 3) {
      const slice = uniqueTargets.slice(i, i + 3);
      await Promise.all(
        slice.map(async (modelId) => {
          const startedAt = Date.now();
          try {
            const lvl = getDefaultFastThinkingLevel(modelId);
            await ai.interactions.create(
              {
                model: modelId,
                input: 'Reply with OK.',
                ...(lvl ? { generation_config: { thinking_level: lvl } } : {}),
                store: false,
              },
              { maxRetries: 0, timeout: modelId === 'gemini-4-hydrogen' ? 20_000 : 12_000 },
            );
            markModelHealth(modelId, true, undefined, Date.now() - startedAt);
          } catch (err: any) {
            markModelHealth(modelId, false, err, Date.now() - startedAt);
          }
        }),
      );
    }
  }

  return {
    configured: true,
    discovered_at: nowSec,
    api_listed_count: lastApiListModels.size,
    capabilities: getCachedGeminiCapabilities(),
    ...(listError ? { error: listError } : {}),
  };
}

export async function runGeminiWithFallback(
  opts: StreamTurnOptions & {
    fallbackChain?: Array<{ provider: string; model: string }>;
    fallbackEnabled?: boolean;
    onModelFallback?: (nextModel: string, reason: string) => void;
    _turnRunner?: typeof streamGeminiTurn;
  },
): Promise<StreamTurnResult> {
  const runTurn = opts._turnRunner || streamGeminiTurn;
  const primaryModel = normalizeGeminiModel(opts.model);
  if (!opts._turnRunner && !isGeminiConfigured() && !isBridgeModel(primaryModel)) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment. Add your Gemini API key in Settings > Secrets to enable real Gemini responses across all models.');
  }
  // Strict isolation by default: NEVER silently swap to another model unless fallbackEnabled === true
  const useFallback = opts.fallbackEnabled === true;
  const fallbackModels = useFallback
    ? (opts.fallbackChain?.length ? opts.fallbackChain : DEFAULT_CHAT_FALLBACK_CHAIN)
        .filter((item) => !item.provider || item.provider === 'gemini')
        .map((item) => normalizeGeminiModel(item.model))
    : [];

  const candidates = [primaryModel, ...fallbackModels].filter(
    (m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx,
  );

  let lastErr: any;
  let emittedAnyDelta = false;
  const wrappedOnDelta = (delta: string) => {
    if (delta) emittedAnyDelta = true;
    opts.onDelta(delta);
  };

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (i > 0 && getModelCooldown(candidate)) {
      continue;
    }
    const startedAt = Date.now();
    try {
      if (i > 0) {
        opts.onModelFallback?.(candidate, String(lastErr?.message || lastErr || 'fallback').slice(0, 180));
      }
      const res = await runTurn({
        ...opts,
        model: candidate,
        onDelta: wrappedOnDelta,
      });
      markModelHealth(candidate, true, undefined, Date.now() - startedAt);
      return res;
    } catch (err: any) {
      lastErr = err;
      markModelHealth(candidate, false, err, Date.now() - startedAt);
      if (opts.signal?.aborted) throw err;
      if (!useFallback || emittedAnyDelta || !shouldFallbackModelError(err)) {
        throw err;
      }
      recordModelCooldown(candidate, err);
    }
  }

  throw lastErr || new Error(`Gemini model ${primaryModel} failed.`);
}

export async function optimizePromptText(prompt: string, model = DEFAULT_GEMINI_MODEL): Promise<string> {
  const primary = normalizeGeminiModel(model);
  if (isBridgeModel(primary)) {
    try {
      const res = await bridgeGenerateText({
        model: primary,
        prompt: `Rewrite the following user prompt to be clearer, more specific, and more effective for an AI assistant. Return only the improved prompt with no preamble or quotes:\n\n${prompt}`,
      });
      return String(res.text || prompt).trim() || prompt;
    } catch {
      return prompt;
    }
  }
  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  const candidates = [primary, DEFAULT_FAST_GEMINI_MODEL, 'gemini-3-flash-preview'].filter(
    (m, i, arr) => arr.indexOf(m) === i,
  );
  let lastErr: any;
  for (const candidate of candidates) {
    if (candidate !== DEFAULT_FAST_GEMINI_MODEL && getModelCooldown(candidate)) continue;
    try {
      const interaction = await ai.interactions.create(
        {
          model: candidate,
          input: `Rewrite the following user prompt to be clearer, more specific, and more effective for an AI assistant. Return only the improved prompt with no preamble or quotes:\n\n${prompt}`,
          store: false,
        },
        { maxRetries: 0 },
      );
      return (interaction.output_text || prompt).trim();
    } catch (err: any) {
      lastErr = err;
      if (!shouldFallbackModelError(err)) throw err;
      recordModelCooldown(candidate, err);
    }
  }
  throw lastErr;
}

export async function synthesizeGeminiSpeech(opts: {
  text: string;
  model?: string;
  voice?: string;
}): Promise<{ wavBase64: string; mimeType: string; model: string; voice: string }> {
  const audioAi = getGeminiAudioClient();
  if (!audioAi) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  const requested = normalizeGeminiModel(opts.model || 'gemini-3.8-flash-lite-tts');
  const primaryTts = GEMINI_TTS_MODELS.includes(requested as any) ? requested : 'gemini-3.8-flash-lite-tts';
  const candidates = [
    primaryTts,
    'gemini-3.8-flash-lite-tts',
    'gemini-3.1-flash-tts-preview',
    'gemini-2.5-flash-preview-tts',
  ].filter((m, i, arr) => arr.indexOf(m) === i);
  const voice = String(opts.voice || 'Kore').trim() || 'Kore';

  let lastErr: any;
  for (const ttsModel of candidates) {
    if (ttsModel !== primaryTts && getModelCooldown(ttsModel)) continue;
    try {
      const interaction: any = await audioAi.interactions.create(
        {
          model: ttsModel,
          input: [
            {
              type: 'text',
              text: opts.text.slice(0, 4000),
            },
          ],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [{ language: 'en-US', voice }],
          },
          store: false,
        },
        { maxRetries: 0 },
      );

      const audio = interaction?.output_audio;
      if (!audio?.data) {
        throw new Error('Gemini TTS returned no audio data.');
      }
      return {
        wavBase64: String(audio.data),
        mimeType: String(audio.mime_type || 'audio/wav'),
        model: ttsModel,
        voice,
      };
    } catch (err: any) {
      lastErr = err;
      if (!shouldFallbackModelError(err)) throw err;
      recordModelCooldown(ttsModel, err);
    }
  }
  throw lastErr;
}

export async function transcribeGeminiAudio(opts: {
  base64Audio: string;
  mimeType: string;
  model?: string;
}): Promise<string> {
  const audioAi = getGeminiAudioClient();
  if (!audioAi) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  const requested = normalizeGeminiModel(opts.model || 'gemini-3.5-transcribe');
  const primaryAsr = GEMINI_ASR_MODELS.includes(requested as any) ? requested : 'gemini-3.5-transcribe';
  const candidates = [primaryAsr, 'gemini-3.5-transcribe', 'gemini-transcribe-1'].filter(
    (m, i, arr) => arr.indexOf(m) === i,
  );
  let lastErr: any;
  for (const asrModel of candidates) {
    try {
      const interaction: any = await audioAi.interactions.create(
        {
          model: asrModel,
          input: [
            {
              type: 'audio',
              data: opts.base64Audio,
              mime_type: opts.mimeType || 'audio/webm',
            },
            {
              type: 'text',
              text: 'Transcribe this audio accurately. Output only the spoken transcript.',
            },
          ],
          store: false,
        },
        { maxRetries: 0 },
      );
      return String(interaction?.output_text || '').trim();
    } catch (err: any) {
      lastErr = err;
      if (!shouldFallbackModelError(err)) throw err;
      recordModelCooldown(asrModel, err);
    }
  }
  throw lastErr;
}
