import { GoogleGenAI } from '@google/genai';
import type { GeminiFunctionTool } from './mcp.ts';

export const GEMINI_CHAT_MODELS = [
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

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_FAST_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export const DEFAULT_CHAT_FALLBACK_CHAIN: Array<{ provider: string; model: string }> = [
  { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
  { provider: 'gemini', model: 'gemini-3-flash-preview' },
  { provider: 'gemini', model: 'gemini-4-hydrogen' },
  { provider: 'gemini', model: 'gemini-helium' },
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
      'gemini-4-neon',
      'gemini-helium',
      'gemini-4-hydrogen',
    ].includes(m);
    const supportsMinimal = [
      'gemini-3.5-flash-lite',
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

export function isGeminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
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
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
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
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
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
    raw.includes('deadline_exceeded')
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

export function recordModelCooldown(model: string, err: any): void {
  const raw = String(err?.message || err || '');
  let ttlMs = 120_000;
  if (raw.includes('NOT_FOUND') || raw.includes('404') || raw.includes('no longer available')) {
    ttlMs = 60 * 60_000;
  } else if (raw.includes('limit: 0') || raw.includes('per day') || raw.includes('PerDay') || raw.includes('402')) {
    ttlMs = 10 * 60_000;
  } else if (raw.includes('503') || raw.includes('UNAVAILABLE') || raw.includes('high demand')) {
    ttlMs = 90_000;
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
  const alternatives = ['gemini-3.5-flash-lite', 'gemini-3-flash-preview', 'gemini-4-hydrogen'].filter(
    (m) => m !== model,
  );
  const altHint = alternatives.slice(0, 2).map((m) => `\`${m}\``).join(' or ');
  const isPaid = GEMINI_PAID_MODELS.has(model);

  if (raw.includes('GEMINI_API_KEY is not configured')) {
    return `No \`GEMINI_API_KEY\` is attached in this server environment yet, so \`${model}\` cannot send a live request. Select or attach a Gemini API key in **Settings > Secrets** (a billing-enabled key is required for paid models like \`gemini-4-neon\`, \`gemini-4-carbon\`, image, video, and Lyria models).`;
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429') || raw.includes('402')) {
    const tierNote = isPaid
      ? `\`${model}\` requires a billing-enabled API key in **Settings > Secrets**.`
      : `Your current API key hit its rate limit on \`${model}\`. Switch to another model below the composer for instant responses.`;
    const detail = raw.replace(/\s+/g, ' ').trim();
    return `Model status notice for \`${model}\`: ${detail}\n\n${tierNote}`;
  }
  if (raw.includes('PERMISSION_DENIED') || raw.includes('403') || raw.includes('API_KEY_INVALID')) {
    return `Gemini API key rejected (403/400) for \`${model}\`. Check the API key configured in **Settings > Secrets**.`;
  }
  if (raw.includes('NOT_FOUND') || raw.includes('404')) {
    return `Model \`${model}\` returned not found (404). Verify model access or switch to ${altHint}.`;
  }
  return raw;
}

export function sanitizeThinkingLevel(
  model: string,
  requested?: string,
): 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | undefined {
  const level = String(requested || '').toLowerCase();
  if (!['minimal', 'low', 'medium', 'high', 'xhigh'].includes(level)) return undefined;
  const xhighModels = [
    'gemini-4-neon',
    'gemini-helium',
    'gemini-4-hydrogen',
  ];
  const minimalModels = [
    'gemini-3.5-flash-lite',
    'gemini-helium',
  ];
  const thinkingSupportedModels = new Set<string>([
    ...GEMINI_CHAT_MODELS,
  ]);
  if (!thinkingSupportedModels.has(model)) {
    return undefined;
  }
  if (level === 'xhigh' && !xhighModels.includes(model)) {
    return 'high';
  }
  if (level === 'minimal' && !minimalModels.includes(model)) {
    return 'low';
  }
  return level as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
}

export interface StreamTurnOptions {
  model?: string;
  thinkingLevel?: string;
  prompt: string;
  systemInstruction: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  tools?: GeminiFunctionTool[];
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
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export async function streamGeminiTurn(opts: StreamTurnOptions): Promise<StreamTurnResult> {
  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }

  const model = normalizeGeminiModel(opts.model);

  // Route image generation models properly when invoked from chat
  if ((GEMINI_IMAGE_MODELS as readonly string[]).includes(model)) {
    const interaction: any = await ai.interactions.create(
      {
        model,
        input: opts.prompt,
        response_format: { type: 'image' },
        store: false,
      },
      { maxRetries: 0 },
    );
    const img = interaction?.output_image;
    const text = img?.data
      ? `![Generated by ${model}](data:${img.mime_type || 'image/png'};base64,${img.data})`
      : String(interaction?.output_text || `No image returned by \`${model}\`.`);
    opts.onDelta(text);
    return {
      text,
      model,
      usage: { prompt_tokens: Math.max(1, Math.ceil(opts.prompt.length / 4)), completion_tokens: 1, total_tokens: Math.max(2, Math.ceil(opts.prompt.length / 4) + 1) },
    };
  }

  // Route TTS models through v1beta audio client when invoked from chat
  if ((GEMINI_TTS_MODELS as readonly string[]).includes(model)) {
    const tts = await synthesizeGeminiSpeech({ text: opts.prompt, model });
    const text = `Generated speech with \`${tts.model}\` (voice: **${tts.voice}**).\n\n<audio controls src="data:${tts.mimeType};base64,${tts.wavBase64}"></audio>`;
    opts.onDelta(text);
    return {
      text,
      model: tts.model,
      usage: { prompt_tokens: Math.max(1, Math.ceil(opts.prompt.length / 4)), completion_tokens: 1, total_tokens: Math.max(2, Math.ceil(opts.prompt.length / 4) + 1) },
    };
  }

  const thinkingLevel = sanitizeThinkingLevel(model, opts.thinkingLevel);
  const generationConfig = thinkingLevel ? { thinking_level: thinkingLevel } : undefined;

  const baseInput: any[] = [];
  for (const msg of opts.history.slice(-12)) {
    if (!msg.content?.trim()) continue;
    baseInput.push({
      type: msg.role === 'user' ? 'user_input' : 'model_output',
      content: [{ type: 'text', text: msg.content }],
    });
  }
  baseInput.push({
    type: 'user_input',
    content: [{ type: 'text', text: opts.prompt }],
  });

  const hasTools = Boolean(opts.tools && opts.tools.length > 0 && opts.executeTool);

  if (hasTools) {
    let conversationInput: any[] = [...baseInput];
    const maxRounds = Math.max(1, Math.min(30, opts.maxToolRounds ?? 18));
    let finalText = '';
    let executedToolsCount = 0;

    for (let round = 0; round < maxRounds; round++) {
      if (opts.signal?.aborted) break;
      const interaction: any = await ai.interactions.create(
        {
          model,
          input: conversationInput,
          system_instruction: opts.systemInstruction,
          tools: opts.tools,
          ...(generationConfig ? { generation_config: generationConfig } : {}),
          store: false,
        },
        { maxRetries: 0 },
      );

      const steps: any[] = Array.isArray(interaction.steps) ? interaction.steps : [];
      const calls = steps.filter((s) => s.type === 'function_call');

      if (calls.length === 0) {
        finalText = interaction.output_text || '';
        break;
      }

      const resultSteps: any[] = [];
      for (const call of calls) {
        if (opts.signal?.aborted) break;
        const toolName = String(call.name || '');
        const toolArgs = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
        opts.onToolStart?.(toolName, toolArgs);
        executedToolsCount += 1;
        try {
          const output = await opts.executeTool!(toolName, toolArgs);
          opts.onToolEnd?.(toolName, output.slice(0, 600), true);
          resultSteps.push({
            type: 'function_result',
            call_id: call.id,
            name: toolName,
            result: output.slice(0, 16_000),
          });
        } catch (err: any) {
          const errText = JSON.stringify({ error: err?.message || String(err) });
          opts.onToolEnd?.(toolName, errText, false);
          resultSteps.push({
            type: 'function_result',
            call_id: call.id,
            name: toolName,
            result: errText,
          });
        }
      }

      conversationInput = [...conversationInput, ...steps, ...resultSteps];
      if (round === maxRounds - 1 && interaction.output_text) {
        finalText = interaction.output_text;
      }
    }

    if (!finalText && executedToolsCount > 0 && !opts.signal?.aborted) {
      try {
        const closing: any = await ai.interactions.create(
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
          { maxRetries: 0 },
        );
        finalText = closing?.output_text || '';
      } catch {
        finalText = `Executed ${executedToolsCount} real MCP tool call(s) on \`${model}\`.`;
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
      usage: {
        prompt_tokens: approxPromptTokens,
        completion_tokens: approxCompletionTokens,
        total_tokens: approxPromptTokens + approxCompletionTokens,
      },
    };
  }

  const stream = await ai.interactions.create(
    {
      model,
      input: baseInput.length === 1 ? opts.prompt : baseInput,
      system_instruction: opts.systemInstruction,
      ...(generationConfig ? { generation_config: generationConfig } : {}),
      stream: true,
      store: false,
    },
    { maxRetries: 0 },
  );

  let fullText = '';
  for await (const event of stream) {
    if (opts.signal?.aborted) break;
    if (event.event_type === 'step.delta' && event.delta.type === 'text' && event.delta.text) {
      fullText += event.delta.text;
      opts.onDelta(event.delta.text);
    }
  }

  const approxPromptTokens = Math.max(1, Math.ceil((opts.prompt.length + opts.systemInstruction.length) / 4));
  const approxCompletionTokens = Math.max(1, Math.ceil(fullText.length / 4));

  return {
    text: fullText,
    model,
    usage: {
      prompt_tokens: approxPromptTokens,
      completion_tokens: approxCompletionTokens,
      total_tokens: approxPromptTokens + approxCompletionTokens,
    },
  };
}

export async function runGeminiWithFallback(
  opts: StreamTurnOptions & {
    fallbackChain?: Array<{ provider: string; model: string }>;
    fallbackEnabled?: boolean;
    onModelFallback?: (nextModel: string, reason: string) => void;
  },
): Promise<StreamTurnResult> {
  if (!isGeminiConfigured()) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment. Add your Gemini API key in Settings > Secrets to enable real Gemini responses across all models.');
  }

  const primaryModel = normalizeGeminiModel(opts.model);
  const useFallback = opts.fallbackEnabled !== false;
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
    try {
      if (i > 0) {
        opts.onModelFallback?.(candidate, String(lastErr?.message || lastErr || 'fallback').slice(0, 180));
      }
      const res = await streamGeminiTurn({
        ...opts,
        model: candidate,
        onDelta: wrappedOnDelta,
      });
      return res;
    } catch (err: any) {
      lastErr = err;
      if (opts.signal?.aborted) throw err;
      if (emittedAnyDelta || !shouldFallbackModelError(err)) {
        throw err;
      }
      recordModelCooldown(candidate, err);
    }
  }

  throw lastErr || new Error(`All Gemini models failed starting from ${primaryModel}.`);
}

export async function optimizePromptText(prompt: string, model = DEFAULT_GEMINI_MODEL): Promise<string> {
  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  const primary = normalizeGeminiModel(model);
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
