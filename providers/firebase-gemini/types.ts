/**
 * Strictly isolated types for the Firebase Gemini Backup provider.
 * Uses official Firebase AI Logic (firebase/ai) + Gemini Developer API (Spark free tier where eligible).
 * Never shared with existing providers, bridge configs, or fallback chains.
 */

export const FIREBASE_GEMINI_PROVIDER_ID = 'firebase-gemini-backup' as const;
export const FIREBASE_GEMINI_PROVIDER_NAME = 'Firebase Gemini Backup' as const;
export const FIREBASE_GEMINI_SELECTOR_LABEL = 'Firebase Gemini Backup (Free Tier)' as const;
export const FIREBASE_GEMINI_APP_NAME = 'firebase-gemini-backup-isolated' as const;

export type FirebaseGeminiModelCategory = 'general' | 'image' | 'tts' | 'live';

export type FirebaseGeminiCapability =
  | 'text'
  | 'coding'
  | 'multimodal_chat'
  | 'streaming'
  | 'image_generation'
  | 'tts'
  | 'live_audio_video';

export type FirebaseGeminiBillingRequirement = 'no_cost_tier_eligible' | 'billing_may_be_required' | 'billing_required';

export type FirebaseGeminiFreeTierStatus = 'eligible' | 'limited' | 'verify_in_console' | 'paid_only';

export type FirebaseGeminiVerificationStatus =
  | 'available_tested'
  | 'available_untested'
  | 'requires_app_check'
  | 'requires_billing'
  | 'unsupported_provider'
  | 'unavailable'
  | 'request_failed';

export type FirebaseGeminiAppCheckMode = 'disabled' | 'recaptcha_enterprise' | 'recaptcha_v3' | 'debug_dev';

export type FirebaseGeminiSpeedProfile = 'fast' | 'balanced' | 'deep';

export interface FirebaseWebConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
  recaptchaSiteKey?: string;
}

export interface CustomFirebaseConfigSummary {
  active: boolean;
  projectId: string | null;
  appId: string | null;
  apiKeyPrefix: string | null;
  hasApiKey: boolean;
  authDomain: string | null;
  storageBucket: string | null;
  messagingSenderId: string | null;
  measurementId: string | null;
}

export interface FirebaseGeminiModelDef {
  id: string;
  displayName: string;
  label: string;
  category: FirebaseGeminiModelCategory;
  description: string;
  capabilities: FirebaseGeminiCapability[];
  billingRequirement: FirebaseGeminiBillingRequirement;
  freeTierStatus: FirebaseGeminiFreeTierStatus;
  supportsStreaming: boolean;
  supportsChatSelector: boolean;
  providerCompatible: boolean;
  deprecated?: boolean;
  defaultSelected?: boolean;
  rateLimitNote: string;
  note?: string;
}

export interface FirebaseGeminiModelVerification {
  modelId: string;
  status: FirebaseGeminiVerificationStatus;
  statusLabel: string;
  testedAt: string;
  latencyMs: number;
  httpStatus?: number | null;
  errorCode?: FirebaseGeminiErrorCode | null;
  errorReason?: string | null;
  errorMessage?: string | null;
  actionHint?: string | null;
  responsePreview?: string | null;
  source: 'browser_sdk' | 'server_probe';
}

export interface FirebaseGeminiProviderSettings {
  enabled: boolean;
  selectedModel: string;
  streamingEnabled: boolean;
  speedProfile: FirebaseGeminiSpeedProfile;
  temperature: number;
  enableCodeExecution: boolean;
  enableGoogleSearch: boolean;
  enableUrlContext: boolean;
  appCheckEnabled: boolean;
  appCheckMode: FirebaseGeminiAppCheckMode;
  recaptchaSiteKey: string;
  debugTokenEnabled: boolean;
  ttsVoiceName: string;
  systemInstruction: string;
}

export type FirebaseGeminiErrorCode =
  | 'manual_activation_required'
  | 'provider_disabled'
  | 'invalid_config'
  | 'wrong_project'
  | 'api_not_enabled'
  | 'ai_logic_not_enabled'
  | 'service_permission_denied'
  | 'api_key_restricted'
  | 'service_agent_provisioning'
  | 'app_check_required'
  | 'app_check_missing'
  | 'app_check_invalid'
  | 'app_check_replay_protection'
  | 'rate_limited'
  | 'quota_exceeded'
  | 'billing_required'
  | 'model_unavailable'
  | 'model_access_denied'
  | 'unsupported_capability'
  | 'network_error'
  | 'unknown';

export interface FirebaseGeminiClassifiedError {
  code: FirebaseGeminiErrorCode;
  message: string;
  actionHint: string;
  httpStatus?: number;
  reason?: string;
  service?: string;
  retryable: boolean;
  isRateLimit: boolean;
  rawSummary?: string;
}

export interface FirebaseGeminiUsageEvent {
  id: string;
  timestamp: string;
  model: string;
  category: FirebaseGeminiModelCategory;
  source: 'chat' | 'manual_test' | 'model_test' | 'stream_test' | 'image_test' | 'tts_test' | 'live_test';
  status: 'ok' | 'error';
  httpStatus: number | null;
  promptTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  durationMs: number;
  errorCode: FirebaseGeminiErrorCode | null;
  errorMessage: string | null;
}

export interface FirebaseGeminiModelUsage {
  requests: number;
  successfulRequests: number;
  failedRequests: number;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  rateLimitErrors: number;
  lastLatencyMs: number | null;
}

export interface FirebaseGeminiQuotaState {
  requestsUsed: number;
  successfulRequests: number;
  failedRequests: number;
  rateLimitErrors: number;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokenMetadataAvailable: boolean;
  remainingQuota: null;
  remainingQuotaStatus: 'not_exposed';
  remainingQuotaNote: string;
  lastRequestStatus: 'never' | 'ok' | 'error';
  lastRequestAt: string | null;
  lastSuccessAt: string | null;
  lastSuccessModel: string | null;
  lastFailureAt: string | null;
  lastFailureModel: string | null;
  lastLatencyMs: number | null;
  lastModelUsed: string | null;
  lastErrorCode: FirebaseGeminiErrorCode | null;
  lastErrorMessage: string | null;
  byModel: Record<string, FirebaseGeminiModelUsage>;
  recentEvents: FirebaseGeminiUsageEvent[];
}

export interface FirebaseGeminiServiceCheck {
  id: 'config' | 'installations' | 'app_check' | 'firebase_ai_logic' | 'gemini_developer_api';
  label: string;
  service: string;
  status: 'ok' | 'warning' | 'error';
  httpStatus: number | null;
  latencyMs: number;
  reason: string | null;
  detail: string;
  remediation: string | null;
}

export interface FirebaseGeminiDiagnosticsReport {
  checkedAt: string;
  projectId: string | null;
  appIdConfigured: boolean;
  apiKeyPrefix: string | null;
  configSource: string;
  appCheckMode: FirebaseGeminiAppCheckMode;
  appCheckSiteKeyConfigured: boolean;
  overallStatus: 'ready' | 'action_required' | 'misconfigured';
  rootCauseSummary: string;
  checks: FirebaseGeminiServiceCheck[];
  remediationSteps: string[];
}

export interface FirebaseGeminiPersistedState {
  version: 2;
  settings: FirebaseGeminiProviderSettings;
  customFirebaseConfig: FirebaseWebConfig | null;
  quota: FirebaseGeminiQuotaState;
  modelVerifications: Record<string, FirebaseGeminiModelVerification>;
  lastDiagnostics: FirebaseGeminiDiagnosticsReport | null;
}

export interface FirebaseGeminiStatusSnapshot {
  providerId: typeof FIREBASE_GEMINI_PROVIDER_ID;
  providerName: typeof FIREBASE_GEMINI_PROVIDER_NAME;
  selectorLabel: typeof FIREBASE_GEMINI_SELECTOR_LABEL;
  backend: 'GoogleAIBackend (Gemini Developer API)';
  manualOnly: true;
  autoFallbackAllowed: false;
  sdkPackage: 'firebase/ai';
  configured: boolean;
  firebaseProjectId: string | null;
  firebaseAppIdConfigured: boolean;
  appCheckSiteKeyConfigured: boolean;
  appCheckMode: FirebaseGeminiAppCheckMode;
  configSource: string;
  customFirebaseConfigActive: boolean;
  customFirebaseConfig: CustomFirebaseConfigSummary;
  settings: FirebaseGeminiProviderSettings;
  activeModel: FirebaseGeminiModelDef;
  eligibleModels: FirebaseGeminiModelDef[];
  allModels: FirebaseGeminiModelDef[];
  modelVerifications: Record<string, FirebaseGeminiModelVerification>;
  lastDiagnostics: FirebaseGeminiDiagnosticsReport | null;
  quota: FirebaseGeminiQuotaState;
}

export interface FirebaseGeminiMediaInput {
  mimeType: string;
  data: string; // base64
}

export interface FirebaseGeminiGenerateInput {
  prompt: string;
  history?: Array<{ role: 'user' | 'model'; text: string }>;
  media?: FirebaseGeminiMediaInput[];
  model?: string;
  systemInstruction?: string;
  stream?: boolean;
  mode?: 'chat' | 'image' | 'tts' | 'live';
  voiceName?: string;
  aspectRatio?: string;
  speedProfile?: FirebaseGeminiSpeedProfile;
  temperature?: number;
  enableCodeExecution?: boolean;
  enableGoogleSearch?: boolean;
  enableUrlContext?: boolean;
  manualActivation: true;
  source?: FirebaseGeminiUsageEvent['source'];
  signal?: AbortSignal;
}

export interface FirebaseGeminiUsageMetadata {
  promptTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

export interface FirebaseGeminiGeneratedImage {
  mimeType: string;
  data: string;
}

export interface FirebaseGeminiGeneratedAudio {
  mimeType: string;
  data: string;
}

export interface FirebaseGeminiGroundingSource {
  title: string;
  uri: string;
}

export interface FirebaseGeminiGenerateResult {
  text: string;
  model: string;
  category: FirebaseGeminiModelCategory;
  durationMs: number;
  streamed: boolean;
  images?: FirebaseGeminiGeneratedImage[];
  audio?: FirebaseGeminiGeneratedAudio | null;
  sources?: FirebaseGeminiGroundingSource[];
  codeExecuted?: boolean;
  liveConnected?: boolean;
  usage: FirebaseGeminiUsageMetadata;
}
