/**
 * Independent usage, latency, and quota tracker for Firebase Gemini Backup.
 * NEVER merged with existing providers' quota or usage metrics.
 * Firebase AI Logic does not expose remaining quota numbers to client SDKs,
 * so remainingQuota is strictly kept as null ("not_exposed").
 */
import crypto from 'node:crypto';
import type {
  FirebaseGeminiErrorCode,
  FirebaseGeminiModelCategory,
  FirebaseGeminiQuotaState,
  FirebaseGeminiUsageEvent,
} from './types.ts';

const MAX_RECENT_EVENTS = 40;

export const REMAINING_QUOTA_NOTE =
  'Not exposed by provider. Check live RPM/RPD limits in Firebase Console / Google AI Studio.';

export function createInitialFirebaseGeminiQuota(): FirebaseGeminiQuotaState {
  return {
    requestsUsed: 0,
    successfulRequests: 0,
    failedRequests: 0,
    rateLimitErrors: 0,
    promptTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    tokenMetadataAvailable: false,
    remainingQuota: null,
    remainingQuotaStatus: 'not_exposed',
    remainingQuotaNote: REMAINING_QUOTA_NOTE,
    lastRequestStatus: 'never',
    lastRequestAt: null,
    lastSuccessAt: null,
    lastSuccessModel: null,
    lastFailureAt: null,
    lastFailureModel: null,
    lastLatencyMs: null,
    lastModelUsed: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    byModel: {},
    recentEvents: [],
  };
}

export interface RecordUsageInput {
  model: string;
  category?: FirebaseGeminiModelCategory;
  source: FirebaseGeminiUsageEvent['source'];
  status: 'ok' | 'error';
  httpStatus?: number | null;
  promptTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  durationMs?: number;
  errorCode?: FirebaseGeminiErrorCode | null;
  errorMessage?: string | null;
  isRateLimit?: boolean;
  timestamp?: string;
}

function toSafeCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

export function recordFirebaseGeminiUsage(
  quota: FirebaseGeminiQuotaState,
  input: RecordUsageInput,
): FirebaseGeminiQuotaState {
  const ts = input.timestamp || new Date().toISOString();
  const model = String(input.model || 'unknown').trim() || 'unknown';
  const promptTokens = toSafeCount(input.promptTokens);
  const outputTokens = toSafeCount(input.outputTokens);
  const rawTotal = toSafeCount(input.totalTokens);
  const durationMs = Math.max(0, Math.floor(Number(input.durationMs || 0)));
  const totalTokens =
    rawTotal !== null
      ? rawTotal
      : promptTokens !== null || outputTokens !== null
        ? (promptTokens ?? 0) + (outputTokens ?? 0)
        : null;

  const isRateLimit =
    Boolean(input.isRateLimit) ||
    input.errorCode === 'rate_limited' ||
    input.errorCode === 'quota_exceeded';

  const prevModel = quota.byModel[model] || {
    requests: 0,
    successfulRequests: 0,
    failedRequests: 0,
    promptTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    rateLimitErrors: 0,
    lastLatencyMs: null,
  };

  const nextModel = {
    requests: prevModel.requests + 1,
    successfulRequests: (prevModel.successfulRequests || 0) + (input.status === 'ok' ? 1 : 0),
    failedRequests: (prevModel.failedRequests || 0) + (input.status === 'error' ? 1 : 0),
    promptTokens: prevModel.promptTokens + (promptTokens ?? 0),
    outputTokens: prevModel.outputTokens + (outputTokens ?? 0),
    totalTokens: prevModel.totalTokens + (totalTokens ?? 0),
    rateLimitErrors: prevModel.rateLimitErrors + (isRateLimit ? 1 : 0),
    lastLatencyMs: durationMs,
  };

  const allowedSources: FirebaseGeminiUsageEvent['source'][] = [
    'chat',
    'manual_test',
    'model_test',
    'stream_test',
    'image_test',
    'tts_test',
    'live_test',
  ];
  const source = allowedSources.includes(input.source) ? input.source : 'chat';
  const category: FirebaseGeminiModelCategory =
    input.category === 'image' || input.category === 'tts' || input.category === 'live'
      ? input.category
      : 'general';

  const event: FirebaseGeminiUsageEvent = {
    id: `fbg_${crypto.randomBytes(4).toString('hex')}`,
    timestamp: ts,
    model,
    category,
    source,
    status: input.status === 'ok' ? 'ok' : 'error',
    httpStatus: typeof input.httpStatus === 'number' ? input.httpStatus : null,
    promptTokens,
    outputTokens,
    totalTokens,
    durationMs,
    errorCode: input.status === 'error' ? (input.errorCode || 'unknown') : null,
    errorMessage: input.status === 'error' ? String(input.errorMessage || '').slice(0, 500) : null,
  };

  const hasTokens = promptTokens !== null || outputTokens !== null || totalTokens !== null;

  return {
    ...quota,
    requestsUsed: quota.requestsUsed + 1,
    successfulRequests: quota.successfulRequests + (event.status === 'ok' ? 1 : 0),
    failedRequests: quota.failedRequests + (event.status === 'error' ? 1 : 0),
    rateLimitErrors: quota.rateLimitErrors + (isRateLimit ? 1 : 0),
    promptTokens: quota.promptTokens + (promptTokens ?? 0),
    outputTokens: quota.outputTokens + (outputTokens ?? 0),
    totalTokens: quota.totalTokens + (totalTokens ?? 0),
    tokenMetadataAvailable: quota.tokenMetadataAvailable || hasTokens,
    // Strictly never invent remaining quota figures.
    remainingQuota: null,
    remainingQuotaStatus: 'not_exposed',
    remainingQuotaNote: REMAINING_QUOTA_NOTE,
    lastRequestStatus: event.status,
    lastRequestAt: ts,
    lastSuccessAt: event.status === 'ok' ? ts : quota.lastSuccessAt,
    lastSuccessModel: event.status === 'ok' ? model : quota.lastSuccessModel,
    lastFailureAt: event.status === 'error' ? ts : quota.lastFailureAt,
    lastFailureModel: event.status === 'error' ? model : quota.lastFailureModel,
    lastLatencyMs: durationMs,
    lastModelUsed: model,
    lastErrorCode: event.errorCode,
    lastErrorMessage: event.errorMessage,
    byModel: {
      ...quota.byModel,
      [model]: nextModel,
    },
    recentEvents: [event, ...(quota.recentEvents || [])].slice(0, MAX_RECENT_EVENTS),
  };
}
