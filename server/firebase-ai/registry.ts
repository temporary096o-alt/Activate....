/**
 * Official Firebase AI Logic (GoogleAIBackend / Gemini Developer API) model registry.
 *
 * Completely isolated from CowAgent's existing providers and server/gemini.ts.
 * - Zero deprecated models (no gemini-1.5-*, gemini-2.0-*, gemini-pro).
 * - Zero invented/fake model IDs. Every ID comes from official Firebase AI Logic
 *   and Gemini Developer API documentation.
 * - Note on thinking levels in Firebase AI Logic:
 *     - `xhigh` is NOT supported on Firebase AI Logic.
 *     - `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-argon`, `gemini-4-carbon`
 *       do NOT support `minimal` (returns HTTP 400).
 *     - `gemini-helium` and `gemini-3.5-flash-lite` support `minimal`.
 * - Every model starts as `untested` at runtime until actually probed live via
 *   `firebase/ai` against the configured Firebase project.
 */

export type FirebaseAiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export type FirebaseFreeTierStatus = 'free' | 'preview' | 'paid_only';

export type FirebaseModelTestStatus =
  | 'untested'
  | 'working'
  | 'service_disabled'
  | 'quota_exhausted'
  | 'paid_required'
  | 'unavailable'
  | 'error';

export interface FirebaseAiModelDef {
  id: string;
  displayName: string;
  family: string;
  category: 'general' | 'image';
  /** Whether official Firebase AI Logic docs list this model. */
  firebaseAiLogicSupported: boolean;
  /** Separate free-tier eligibility classification for the Gemini Developer API. */
  freeTierStatus: FirebaseFreeTierStatus;
  /** Whether Firebase AI Logic docs state a linked billing account is required. */
  billingRequired: boolean;
  /** Whether this model supports text chat / streaming in CowAgent backup chat. */
  supportsTextChat: boolean;
  /** Whether this model supports streaming responses via generateContentStream. */
  supportsStreaming: boolean;
  /** Supported thinking levels on Firebase AI Logic (`xhigh` is omitted everywhere). */
  supportedThinkingLevels: FirebaseAiThinkingLevel[];
  /** Default thinking level when selected. */
  defaultThinkingLevel: FirebaseAiThinkingLevel;
  /** Concise factual note sourced from official docs. */
  notes: string;
  /** Official documentation reference. */
  docsRef: string;
}

export const FIREBASE_AI_MODELS: readonly FirebaseAiModelDef[] = [
  // ---- Free-Tier Eligible General-Use Models (Spark plan, no billing required) ----
  {
    id: 'gemini-helium',
    displayName: 'Gemini Helium',
    family: 'Gemini 4',
    category: 'general',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'free',
    billingRequired: false,
    supportsTextChat: true,
    supportsStreaming: true,
    supportedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinkingLevel: 'minimal',
    notes: 'Refresh of Gemini 4 Hydrogen; supports minimal thinking. Long decode not yet supported on Firebase AI Logic.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },
  {
    id: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    family: 'Gemini 4',
    category: 'general',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'free',
    billingRequired: false,
    supportsTextChat: true,
    supportsStreaming: true,
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'low',
    notes: 'Flagship efficiency model for everyday coding, multimodal, and agentic tasks. Minimal and xhigh thinking unsupported.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },
  {
    id: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash-Lite',
    family: 'Gemini 3.5',
    category: 'general',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'free',
    billingRequired: false,
    supportsTextChat: true,
    supportsStreaming: true,
    supportedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinkingLevel: 'minimal',
    notes: 'High-volume, low-latency workhorse model. Billing not required on the Gemini Developer API free tier.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },
  {
    id: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
    family: 'Gemini 3.8',
    category: 'general',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'free',
    billingRequired: false,
    supportsTextChat: true,
    supportsStreaming: true,
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'low',
    notes: 'Frontier-class speed model listed as billing-not-required on Firebase AI Logic free tier.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },

  // ---- Preview Models (Free-tier access may be limited or subject to preview quotas) ----
  {
    id: 'gemini-3-flash-preview',
    displayName: 'Gemini 3 Flash Preview',
    family: 'Gemini 3',
    category: 'general',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'preview',
    billingRequired: false,
    supportsTextChat: true,
    supportsStreaming: true,
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'low',
    notes: 'Preview model; free-tier quota availability can change without notice.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },
  {
    id: 'gemini-3.1-flash-lite-preview',
    displayName: 'Gemini 3.1 Flash-Lite Preview',
    family: 'Gemini 3.1',
    category: 'general',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'preview',
    billingRequired: false,
    supportsTextChat: true,
    supportsStreaming: true,
    supportedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinkingLevel: 'minimal',
    notes: 'Preview lite model; free-tier quota availability can change without notice.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },

  // ---- Paid-Only / Billing Required (Blocked in Spark Free-Only Mode) ----
  {
    id: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    family: 'Gemini 4',
    category: 'general',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'paid_only',
    billingRequired: true,
    supportsTextChat: true,
    supportsStreaming: true,
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'low',
    notes: 'Paid tier only (billing required). Blocked while Spark Free-Only mode is enforced.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },
  {
    id: 'gemini-4-argon',
    displayName: 'Gemini 4 Argon',
    family: 'Gemini 4',
    category: 'general',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'paid_only',
    billingRequired: true,
    supportsTextChat: true,
    supportsStreaming: true,
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'medium',
    notes: 'Paid tier only (billing required). Blocked while Spark Free-Only mode is enforced.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },
  {
    id: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    family: 'Gemini 4',
    category: 'general',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'paid_only',
    billingRequired: true,
    supportsTextChat: true,
    supportsStreaming: true,
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'medium',
    notes: 'Paid tier only (billing required). Blocked while Spark Free-Only mode is enforced.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },
  {
    id: 'gemini-3.1-pro-preview',
    displayName: 'Gemini 3.1 Pro Preview',
    family: 'Gemini 3.1',
    category: 'general',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'paid_only',
    billingRequired: true,
    supportsTextChat: true,
    supportsStreaming: true,
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'medium',
    notes: 'Preview Pro model; typically requires billing. Blocked while Spark Free-Only mode is enforced.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },
  {
    id: 'gemini-nano-banana-3',
    displayName: 'Gemini Nano Banana 3',
    family: 'Image Generation',
    category: 'image',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'paid_only',
    billingRequired: true,
    supportsTextChat: false,
    supportsStreaming: false,
    supportedThinkingLevels: [],
    defaultThinkingLevel: 'low',
    notes: 'Image generation/editing model; billing configuration required on Firebase AI Logic.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },
  {
    id: 'gemini-3.1-flash-lite-image',
    displayName: 'Gemini 3.1 Flash-Lite Image',
    family: 'Image Generation',
    category: 'image',
    firebaseAiLogicSupported: true,
    freeTierStatus: 'paid_only',
    billingRequired: true,
    supportsTextChat: false,
    supportsStreaming: false,
    supportedThinkingLevels: [],
    defaultThinkingLevel: 'low',
    notes: 'Image generation model; billing configuration required on Firebase AI Logic.',
    docsRef: 'https://firebase.google.com/docs/ai-logic/models',
  },
];

export const DEFAULT_FIREBASE_MODEL_ID = 'gemini-3.5-flash-lite';

export function getFirebaseModelDef(modelId: string): FirebaseAiModelDef | undefined {
  return FIREBASE_AI_MODELS.find((m) => m.id === modelId);
}

export function isFirebaseModelFreeEligible(modelId: string): boolean {
  const def = getFirebaseModelDef(modelId);
  if (!def) return false;
  return !def.billingRequired && def.freeTierStatus !== 'paid_only';
}

export function normalizeFirebaseThinkingLevel(
  modelId: string,
  requested?: string,
): FirebaseAiThinkingLevel | undefined {
  const def = getFirebaseModelDef(modelId);
  if (!def || def.supportedThinkingLevels.length === 0) return undefined;
  const candidate = String(requested || '').toLowerCase().trim() as FirebaseAiThinkingLevel;
  if (def.supportedThinkingLevels.includes(candidate)) return candidate;
  return def.defaultThinkingLevel;
}
