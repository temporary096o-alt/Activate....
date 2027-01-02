/**
 * Complete isolated model catalogue for Firebase AI Logic (Gemini Developer API).
 * Based on https://firebase.google.com/docs/ai-logic/models.
 * Completely separate from server/gemini.ts and existing provider model lists.
 *
 * STRICT RULE: Never silently map an unknown or unsupported model ID to gemini-2.5-flash.
 */
import type {
  FirebaseGeminiCapability,
  FirebaseGeminiModelCategory,
  FirebaseGeminiModelDef,
  FirebaseGeminiVerificationStatus,
} from './types.ts';

export const FIREBASE_GEMINI_MODELS: readonly FirebaseGeminiModelDef[] = [
  // ---------------------------------------------------------------------------
  // General-purpose models (Text, Coding & Multimodal Chat)
  // ---------------------------------------------------------------------------
  {
    id: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
    label: 'Gemini 3.8 Flash',
    category: 'general',
    description: 'High-intelligence, low-latency flagship Flash model for coding, multimodal chat, Python code execution, and search.',
    capabilities: ['text', 'coding', 'multimodal_chat', 'streaming'],
    billingRequirement: 'no_cost_tier_eligible',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: true,
    supportsChatSelector: true,
    providerCompatible: true,
    rateLimitNote: 'Spark free tier has tighter RPM/RPD caps on 3.8 Flash; set Speed Profile = Fast (thinkingBudget=0) for quick replies.',
    note: 'Supports fast mode (thinkingBudget: 0) and code execution.',
  },
  {
    id: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash-Lite',
    label: 'Gemini 3.5 Flash-Lite',
    category: 'general',
    description: 'Fastest lightweight Spark model (~1–2s response) with multimodal chat, streaming, and live Python code execution.',
    capabilities: ['text', 'coding', 'multimodal_chat', 'streaming'],
    billingRequirement: 'no_cost_tier_eligible',
    freeTierStatus: 'eligible',
    supportsStreaming: true,
    supportsChatSelector: true,
    providerCompatible: true,
    defaultSelected: true,
    rateLimitNote: 'Highest Spark free-tier reliability and lowest latency (~1–2s). Works without App Check enforcement.',
    note: 'Recommended fastest default for personal use.',
  },
  {
    id: 'gemini-helium',
    displayName: 'Gemini Helium',
    label: 'Gemini Helium',
    category: 'general',
    description: 'Next-gen Gemini reasoning & multimodal model with adjustable thinking depth (Fast=LOW cuts latency ~9x).',
    capabilities: ['text', 'coding', 'multimodal_chat', 'streaming'],
    billingRequirement: 'no_cost_tier_eligible',
    freeTierStatus: 'eligible',
    supportsStreaming: true,
    supportsChatSelector: true,
    providerCompatible: true,
    rateLimitNote: 'Use Speed Profile = Fast (ThinkingLevel.LOW) for ~10s replies instead of slow default deep thinking.',
    note: 'Works without App Check enforcement.',
  },
  {
    id: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    label: 'Gemini 4 Hydrogen',
    category: 'general',
    description: 'Gemini 4 efficiency model built for fast everyday coding and multimodal workflows.',
    capabilities: ['text', 'coding', 'multimodal_chat', 'streaming'],
    billingRequirement: 'billing_may_be_required',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: true,
    supportsChatSelector: true,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Verify project availability in Firebase Console → AI Logic.',
  },
  {
    id: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    label: 'Gemini 4 Neon',
    category: 'general',
    description: 'Gemini 4 series model listed in Firebase AI Logic supported models documentation.',
    capabilities: ['text', 'coding', 'multimodal_chat', 'streaming'],
    billingRequirement: 'billing_may_be_required',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: true,
    supportsChatSelector: true,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Verify project availability and billing tier in Firebase Console.',
  },
  {
    id: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    label: 'Gemini 4 Carbon',
    category: 'general',
    description: 'Gemini 4 series model listed in Firebase AI Logic supported models documentation.',
    capabilities: ['text', 'coding', 'multimodal_chat', 'streaming'],
    billingRequirement: 'billing_may_be_required',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: true,
    supportsChatSelector: true,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Verify project availability and billing tier in Firebase Console.',
  },
  {
    id: 'gemini-4-argon',
    displayName: 'Gemini 4 Argon',
    label: 'Gemini 4 Argon',
    category: 'general',
    description: 'Advanced reasoning and rich multimodal Gemini 4 model from Firebase AI Logic docs.',
    capabilities: ['text', 'coding', 'multimodal_chat', 'streaming'],
    billingRequirement: 'billing_may_be_required',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: true,
    supportsChatSelector: true,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Higher reasoning tiers may require Blaze billing.',
  },
  {
    id: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash (Retired)',
    label: 'Gemini 2.5 Flash (Retired)',
    category: 'general',
    description: 'Retired previous-generation model (returns 404 NOT_FOUND on new projects; replaced by Gemini 3.5 Flash-Lite / 3.8 Flash).',
    capabilities: ['text', 'coding', 'multimodal_chat', 'streaming'],
    billingRequirement: 'no_cost_tier_eligible',
    freeTierStatus: 'limited',
    supportsStreaming: true,
    supportsChatSelector: true,
    providerCompatible: true,
    deprecated: true,
    rateLimitNote: 'Google retired this model ID for new Firebase AI Logic projects.',
    note: 'Legacy retired model ID — choose Gemini 3.5 Flash-Lite or Gemini 3.8 Flash instead.',
  },
  {
    id: 'gemini-2.5-flash-lite',
    displayName: 'Gemini 2.5 Flash-Lite (Retired)',
    label: 'Gemini 2.5 Flash-Lite (Retired)',
    category: 'general',
    description: 'Retired lightweight model (returns 404 NOT_FOUND on new projects; replaced by Gemini 3.5 Flash-Lite).',
    capabilities: ['text', 'coding', 'multimodal_chat', 'streaming'],
    billingRequirement: 'no_cost_tier_eligible',
    freeTierStatus: 'limited',
    supportsStreaming: true,
    supportsChatSelector: true,
    providerCompatible: true,
    deprecated: true,
    rateLimitNote: 'Google retired this model ID for new Firebase AI Logic projects.',
  },

  // ---------------------------------------------------------------------------
  // Image Generation Models (Nano Banana family — excluded from ordinary chat selector)
  // ---------------------------------------------------------------------------
  {
    id: 'gemini-nano-banana-3',
    displayName: 'Gemini Nano Banana 3',
    label: 'Gemini Nano Banana 3',
    category: 'image',
    description: 'Flagship multimodal image generation and conversational image editing model.',
    capabilities: ['image_generation', 'multimodal_chat'],
    billingRequirement: 'billing_may_be_required',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: false,
    supportsChatSelector: false,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Image models commonly have stricter free-tier caps or require Blaze billing.',
    note: 'Use the Image Generation Test tool on /firebase-gemini to verify access.',
  },
  {
    id: 'gemini-nano-banana-2.1',
    displayName: 'Gemini Nano Banana 2.1',
    label: 'Gemini Nano Banana 2.1',
    category: 'image',
    description: 'Interleaved text-to-image and editing model in the Nano Banana 2.x family.',
    capabilities: ['image_generation', 'multimodal_chat'],
    billingRequirement: 'billing_may_be_required',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: false,
    supportsChatSelector: false,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Verify billing/free-tier access in Firebase Console.',
  },
  {
    id: 'gemini-3.1-flash-image',
    displayName: 'Gemini Nano Banana 2',
    label: 'Gemini Nano Banana 2 (3.1 Flash Image)',
    category: 'image',
    description: 'Low-latency Flash image generation and editing model.',
    capabilities: ['image_generation', 'multimodal_chat'],
    billingRequirement: 'billing_may_be_required',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: false,
    supportsChatSelector: false,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Verify billing/free-tier access in Firebase Console.',
  },
  {
    id: 'gemini-3.1-flash-lite-image',
    displayName: 'Gemini Nano Banana 2 Lite',
    label: 'Gemini Nano Banana 2 Lite (3.1 Flash-Lite Image)',
    category: 'image',
    description: 'Lightweight low-latency Flash-Lite image generation model.',
    capabilities: ['image_generation', 'multimodal_chat'],
    billingRequirement: 'billing_may_be_required',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: false,
    supportsChatSelector: false,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Verify billing/free-tier access in Firebase Console.',
  },
  {
    id: 'gemini-3-pro-image',
    displayName: 'Gemini Nano Banana Pro',
    label: 'Gemini Nano Banana Pro (3 Pro Image)',
    category: 'image',
    description: 'High-fidelity Pro image generation model.',
    capabilities: ['image_generation', 'multimodal_chat'],
    billingRequirement: 'billing_required',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: false,
    supportsChatSelector: false,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Pro image models typically require Blaze billing.',
  },

  // ---------------------------------------------------------------------------
  // Audio Generation / Text-to-Speech Models (excluded from ordinary chat selector)
  // ---------------------------------------------------------------------------
  {
    id: 'gemini-3.8-flash-tts',
    displayName: 'Gemini 3.8 Flash TTS',
    label: 'Gemini 3.8 Flash TTS',
    category: 'tts',
    description: 'High-fidelity single- and multi-speaker text-to-speech synthesis with style control.',
    capabilities: ['tts'],
    billingRequirement: 'billing_may_be_required',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: false,
    supportsChatSelector: false,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Verify TTS audio quota and billing tier in Firebase Console.',
    note: 'Use the Text-to-Speech Test tool on /firebase-gemini to verify audio synthesis.',
  },
  {
    id: 'gemini-3.8-flash-lite-tts',
    displayName: 'Gemini 3.8 Flash-Lite TTS',
    label: 'Gemini 3.8 Flash-Lite TTS',
    category: 'tts',
    description: 'Fast, cost-efficient text-to-speech model optimized for high-throughput voice workflows.',
    capabilities: ['tts'],
    billingRequirement: 'no_cost_tier_eligible',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: false,
    supportsChatSelector: false,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Verify TTS audio quota in Firebase Console.',
  },

  // ---------------------------------------------------------------------------
  // Live Audio / Video Models (excluded from ordinary chat selector)
  // ---------------------------------------------------------------------------
  {
    id: 'gemini-4-live',
    displayName: 'Gemini 4 Live',
    label: 'Gemini 4 Live',
    category: 'live',
    description: 'Real-time bidirectional audio/video streaming model via Firebase AI Logic Live API.',
    capabilities: ['live_audio_video'],
    billingRequirement: 'billing_may_be_required',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: true,
    supportsChatSelector: false,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Live WebSocket sessions require Firebase AI Logic API + App Check.',
    note: 'Uses getLiveGenerativeModel() WebSocket sessions; not routed through ordinary text chat.',
  },
  {
    id: 'gemini-3.8-live',
    displayName: 'Gemini 3.8 Live',
    label: 'Gemini 3.8 Live',
    category: 'live',
    description: 'Low-latency real-time voice/video streaming model via Firebase AI Logic Live API.',
    capabilities: ['live_audio_video'],
    billingRequirement: 'no_cost_tier_eligible',
    freeTierStatus: 'verify_in_console',
    supportsStreaming: true,
    supportsChatSelector: false,
    providerCompatible: true,
    rateLimitNote: 'Not exposed by provider. Live WebSocket sessions require Firebase AI Logic API + App Check.',
  },
] as const;

export const DEFAULT_FIREBASE_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export const VERIFICATION_STATUS_LABELS: Record<FirebaseGeminiVerificationStatus, string> = {
  available_tested: 'Available and tested',
  available_untested: 'Available but not tested',
  requires_app_check: 'Requires App Check',
  requires_billing: 'Requires billing',
  unsupported_provider: 'Unsupported by selected provider',
  unavailable: 'Unavailable',
  request_failed: 'Request failed',
};

export function listFirebaseGeminiModels(filter?: {
  category?: FirebaseGeminiModelCategory;
  chatOnly?: boolean;
}): FirebaseGeminiModelDef[] {
  return FIREBASE_GEMINI_MODELS
    .filter((m) => {
      if (filter?.category && m.category !== filter.category) return false;
      if (filter?.chatOnly && !m.supportsChatSelector) return false;
      return true;
    })
    .map((m) => ({ ...m, capabilities: [...m.capabilities] }));
}

export function getEligibleFirebaseGeminiModels(): FirebaseGeminiModelDef[] {
  return FIREBASE_GEMINI_MODELS
    .filter((m) => m.freeTierStatus !== 'paid_only')
    .map((m) => ({ ...m, capabilities: [...m.capabilities] }));
}

export function findFirebaseGeminiModel(modelId?: string | null): FirebaseGeminiModelDef | null {
  const cleaned = String(modelId || '').trim();
  if (!cleaned) return null;
  const found = FIREBASE_GEMINI_MODELS.find((m) => m.id === cleaned);
  return found ? { ...found, capabilities: [...found.capabilities] } : null;
}

/**
 * Resolves an explicit model ID strictly without silently remapping unknown IDs
 * to another model. Only falls back to default when modelId is empty/omitted.
 */
export function resolveFirebaseGeminiModel(modelId?: string | null): FirebaseGeminiModelDef {
  const cleaned = String(modelId || '').trim();
  if (!cleaned) {
    const def = FIREBASE_GEMINI_MODELS.find((m) => m.defaultSelected) || FIREBASE_GEMINI_MODELS[0];
    return { ...def, capabilities: [...def.capabilities] };
  }
  const found = findFirebaseGeminiModel(cleaned);
  if (!found) {
    throw new Error(`Unsupported Firebase Gemini Backup model ID: "${cleaned}". No silent remapping performed.`);
  }
  return found;
}

export function modelHasCapability(model: FirebaseGeminiModelDef, cap: FirebaseGeminiCapability): boolean {
  return model.capabilities.includes(cap);
}

export function isEligibleFirebaseGeminiModel(modelId: string): boolean {
  const found = findFirebaseGeminiModel(modelId);
  return Boolean(found && found.freeTierStatus !== 'paid_only');
}
