/**
 * Granular error classifier for Firebase AI Logic (Gemini Developer API).
 * Parses Google RPC ErrorInfo (reason, metadata.service), HTTP status, and App Check codes.
 * NEVER masks 403 PERMISSION_DENIED as a generic quota error, and NEVER triggers auto-fallback.
 */
import type {
  FirebaseGeminiClassifiedError,
  FirebaseGeminiVerificationStatus,
} from './types.ts';

export class FirebaseGeminiManualGuardError extends Error {
  readonly code = 'manual_activation_required' as const;
  constructor(message = 'Firebase Gemini Backup can only run after explicit manual activation or selection.') {
    super(message);
    this.name = 'FirebaseGeminiManualGuardError';
  }
}

export class FirebaseGeminiUnsupportedCapabilityError extends Error {
  readonly code = 'unsupported_capability' as const;
  constructor(message: string) {
    super(message);
    this.name = 'FirebaseGeminiUnsupportedCapabilityError';
  }
}

function extractRpcDetails(err: Record<string, any>): {
  reason?: string;
  service?: string;
  httpStatus?: number;
} {
  let reason: string | undefined;
  let service: string | undefined;
  const rawMessage = String(err.message || '');

  const details =
    err.errorDetails ||
    err.customErrorData?.errorDetails ||
    err.details ||
    err.error?.details;

  if (Array.isArray(details)) {
    for (const d of details) {
      if (d && typeof d === 'object') {
        if (!reason && typeof d.reason === 'string') reason = d.reason;
        if (!service && typeof d.metadata?.service === 'string') service = d.metadata.service;
      }
    }
  }

  // Fallback extraction from stringified JSON error bodies in SDK error messages
  if (!reason) {
    const rMatch = rawMessage.match(/"reason"\s*:\s*"([A-Z0-9_]+)"/);
    if (rMatch) reason = rMatch[1];
  }
  if (!service) {
    const sMatch = rawMessage.match(/"service"\s*:\s*"([a-z0-9.\-]+googleapis\.com)"/i);
    if (sMatch) service = sMatch[1];
    else if (/firebasevertexai\.googleapis\.com/i.test(rawMessage)) service = 'firebasevertexai.googleapis.com';
    else if (/generativelanguage\.googleapis\.com/i.test(rawMessage)) service = 'generativelanguage.googleapis.com';
  }

  let httpStatus: number | undefined;
  if (typeof err.status === 'number') httpStatus = err.status;
  else if (typeof err.httpStatus === 'number') httpStatus = err.httpStatus;
  else if (typeof err.customErrorData?.httpStatus === 'number') httpStatus = err.customErrorData.httpStatus;
  else if (typeof err.error?.code === 'number') httpStatus = err.error.code;
  else if (/\b429\b/.test(rawMessage)) httpStatus = 429;
  else if (/\b403\b/.test(rawMessage)) httpStatus = 403;
  else if (/\b404\b/.test(rawMessage)) httpStatus = 404;
  else if (/\b401\b/.test(rawMessage)) httpStatus = 401;
  else if (/\b400\b/.test(rawMessage)) httpStatus = 400;

  return { reason, service, httpStatus };
}

export function classifyFirebaseGeminiError(err: unknown): FirebaseGeminiClassifiedError {
  const anyErr = (err && typeof err === 'object' ? err : {}) as Record<string, any>;
  const rawMessage = String(anyErr.message || anyErr.error?.message || err || 'Unknown Firebase AI Logic error');
  const rawCode = String(anyErr.code || anyErr.customErrorData?.status || anyErr.error?.status || '').toLowerCase();
  const { reason, service, httpStatus } = extractRpcDetails(anyErr);
  const lower = `${rawCode} ${reason || ''} ${service || ''} ${rawMessage}`.toLowerCase();
  const rawSummary = [
    httpStatus ? `HTTP ${httpStatus}` : '',
    reason ? `reason=${reason}` : '',
    service ? `service=${service}` : '',
  ]
    .filter(Boolean)
    .join(' · ') || undefined;

  if (lower.includes('manual_activation_required') || err instanceof FirebaseGeminiManualGuardError) {
    return {
      code: 'manual_activation_required',
      message: 'Blocked automatic invocation. Firebase Gemini Backup is manual-only.',
      actionHint: 'Select "Firebase Gemini Backup (Free Tier)" manually or click a test button in /firebase-gemini.',
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  if (lower.includes('provider_disabled')) {
    return {
      code: 'provider_disabled',
      message: 'Firebase Gemini Backup is currently disabled.',
      actionHint: 'Enable "Allow Manual Activation" in /firebase-gemini settings.',
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  if (lower.includes('unsupported_capability') || err instanceof FirebaseGeminiUnsupportedCapabilityError) {
    return {
      code: 'unsupported_capability',
      message: rawMessage,
      actionHint: 'Pick a model in the matching category (Text/Coding, Image, TTS, or Live) in /firebase-gemini.',
      httpStatus: 400,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  // App Check specific classifications (checked before generic 403)
  if (lower.includes('replay') || lower.includes('token already used') || lower.includes('already consumed')) {
    return {
      code: 'app_check_replay_protection',
      message: rawMessage,
      actionHint: 'App Check replay protection rejected a reused token. Refresh the page and ensure isTokenAutoRefreshEnabled is on and clocks are synced.',
      httpStatus,
      reason,
      service,
      retryable: true,
      isRateLimit: false,
      rawSummary,
    };
  }

  if (
    lower.includes('you must enforce firebase app check') ||
    lower.includes('enforce firebase app check') ||
    lower.includes('must enforce app check')
  ) {
    return {
      code: 'app_check_required',
      message: rawMessage,
      actionHint: 'This specific model requires Firebase App Check enforcement (reCAPTCHA Enterprise/v3 + Enforced in Firebase Console → App Check). Models like gemini-3.5-flash-lite, gemini-3.8-flash, gemini-helium, gemini-4-hydrogen, and TTS work without App Check enforcement while in Spark testing.',
      httpStatus: httpStatus ?? 403,
      reason,
      service,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  if (
    lower.includes('app check token is missing') ||
    lower.includes('missing app check') ||
    lower.includes('appcheck/not-configured') ||
    (lower.includes('app check') && lower.includes('missing'))
  ) {
    return {
      code: 'app_check_missing',
      message: rawMessage,
      actionHint: 'App Check is enforced for Firebase AI Logic, but no token was attached. Configure reCAPTCHA Enterprise/v3 for production or enable Debug Token Mode and register the token in Firebase Console → App Check → Manage debug tokens.',
      httpStatus,
      reason,
      service,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  if (
    lower.includes('app-check') ||
    lower.includes('appcheck') ||
    lower.includes('app check') ||
    lower.includes('recaptcha') ||
    lower.includes('fetch-status-error') ||
    lower.includes('exchange') && lower.includes('debug')
  ) {
    return {
      code: 'app_check_invalid',
      message: rawMessage,
      actionHint: 'App Check token exchange failed or was rejected. Verify your reCAPTCHA site key matches this domain, or copy the console debug token into Firebase Console → App Check → Apps → Manage debug tokens.',
      httpStatus,
      reason,
      service,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  // API key restrictions
  if (
    reason === 'API_KEY_SERVICE_BLOCKED' ||
    reason === 'API_KEY_HTTP_REFERRER_BLOCKED' ||
    lower.includes('api_key_service_blocked') ||
    lower.includes('requests from referer') ||
    (lower.includes('api key') && lower.includes('blocked'))
  ) {
    return {
      code: 'api_key_restricted',
      message: rawMessage,
      actionHint: 'Your Firebase web API key restrictions block this service or origin. In Google Cloud Console → APIs & Services → Credentials, allow both firebasevertexai.googleapis.com and generativelanguage.googleapis.com (and this app domain).',
      httpStatus: httpStatus ?? 403,
      reason,
      service,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  // Wrong project / invalid API key
  if (
    lower.includes('api-key-not-valid') ||
    lower.includes('api_key_invalid') ||
    lower.includes('missing firebase') ||
    lower.includes('invalid config')
  ) {
    return {
      code: 'invalid_config',
      message: rawMessage,
      actionHint: 'Verify firebase-applet-config.json contains a valid projectId, appId, and web apiKey from the same Firebase project.',
      httpStatus,
      reason,
      service,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  if (lower.includes('wrong project') || lower.includes('project not found') || lower.includes('does not belong to project')) {
    return {
      code: 'wrong_project',
      message: rawMessage,
      actionHint: 'The API key or App ID does not match the configured Firebase project ID. Re-download your web app config from Firebase Console.',
      httpStatus,
      reason,
      service,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  // Service agent provisioning
  if (lower.includes('service agent') || lower.includes('p4sa') || lower.includes('service account') && lower.includes('provision')) {
    return {
      code: 'service_agent_provisioning',
      message: rawMessage,
      actionHint: 'Firebase AI Logic service agent is still provisioning or missing permissions. Open Firebase Console → AI Logic → Get started, then wait 1–2 minutes and retry.',
      httpStatus,
      reason,
      service,
      retryable: true,
      isRateLimit: false,
      rawSummary,
    };
  }

  // API not enabled (SERVICE_DISABLED)
  if (
    reason === 'SERVICE_DISABLED' ||
    lower.includes('api-not-enabled') ||
    (lower.includes('has not been used in project') && lower.includes('disabled')) ||
    lower.includes('is disabled')
  ) {
    return {
      code: 'api_not_enabled',
      message: rawMessage,
      actionHint: `Enable ${service || 'firebasevertexai.googleapis.com and generativelanguage.googleapis.com'} in Firebase Console → AI Logic → Get started (Gemini Developer API / Spark plan).`,
      httpStatus: httpStatus ?? 403,
      reason,
      service,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  // Quota & rate limits (strictly 429 / RESOURCE_EXHAUSTED — check BEFORE generic 'billing' substring
  // because Google's 429 messages often include "check your plan and billing details")
  if (
    httpStatus === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('quota exceeded') ||
    lower.includes('exceeded your current quota')
  ) {
    const isQuota = lower.includes('quota') || lower.includes('per day') || lower.includes('rpd');
    return {
      code: isQuota ? 'quota_exceeded' : 'rate_limited',
      message: rawMessage,
      actionHint: isQuota
        ? 'Daily or RPM quota reached (HTTP 429). Wait briefly or switch to Gemini 3.5 Flash-Lite / Gemini Helium (no automatic fallback occurred).'
        : 'Requests-per-minute limit reached (HTTP 429). Wait briefly and retry manually (no automatic fallback occurred).',
      httpStatus: httpStatus ?? 429,
      reason,
      service,
      retryable: !isQuota,
      isRateLimit: true,
      rawSummary,
    };
  }

  // Billing required (distinct from generic 403 and 429)
  if (lower.includes('billing') || lower.includes('payment') || lower.includes('paid tier') || lower.includes('blaze')) {
    return {
      code: 'billing_required',
      message: rawMessage,
      actionHint: 'This model or feature requires Cloud Billing (Blaze plan). No billing was enabled automatically — pick a no-cost tier model instead.',
      httpStatus,
      reason,
      service,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  // Specific 403 ACCESS_DENIED on Firebase AI Logic / Generative Language service (NOT quota!)
  if (
    httpStatus === 403 &&
    (reason === 'ACCESS_DENIED' ||
      lower.includes('permission denied on the service') ||
      service === 'firebasevertexai.googleapis.com' ||
      service === 'generativelanguage.googleapis.com')
  ) {
    const svc = service || 'firebasevertexai.googleapis.com';
    return {
      code: 'service_permission_denied',
      message: `403 PERMISSION_DENIED on ${svc}: ${rawMessage}`,
      actionHint: `This is NOT a quota error. Check: (1) Firebase Console → AI Logic → Get started → Gemini Developer API is activated for this project; (2) Google Cloud Console → APIs & Services → enable both firebasevertexai.googleapis.com and generativelanguage.googleapis.com; (3) Credentials → API key allows both APIs; (4) App Check is configured if enforced.`,
      httpStatus: 403,
      reason: reason || 'ACCESS_DENIED',
      service: svc,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  // Model-specific access denied
  if (httpStatus === 403 || lower.includes('permission_denied')) {
    return {
      code: 'model_access_denied',
      message: rawMessage,
      actionHint: 'Access to this model was denied (403). Verify model eligibility, App Check enforcement, and API key permissions in Firebase Console.',
      httpStatus: httpStatus ?? 403,
      reason,
      service,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  // Model not found / unsupported
  if (
    httpStatus === 404 ||
    lower.includes('model not found') ||
    lower.includes('not supported for generatecontent') ||
    lower.includes('unsupported model') ||
    lower.includes('is not found for api version')
  ) {
    return {
      code: 'model_unavailable',
      message: rawMessage,
      actionHint: 'This exact model ID is unavailable on the selected Firebase project/API provider. Choose another model from the catalogue.',
      httpStatus: httpStatus ?? 404,
      reason,
      service,
      retryable: false,
      isRateLimit: false,
      rawSummary,
    };
  }

  if (lower.includes('network') || lower.includes('failed to fetch') || lower.includes('fetch failed') || lower.includes('enotfound')) {
    return {
      code: 'network_error',
      message: rawMessage,
      actionHint: 'Network request to Firebase AI Logic failed. Check connectivity and allowed domains.',
      retryable: true,
      isRateLimit: false,
      rawSummary,
    };
  }

  return {
    code: 'unknown',
    message: rawMessage,
    actionHint: 'Run Refresh Diagnostics in /firebase-gemini to inspect project, API, and App Check status. No automatic fallback was triggered.',
    httpStatus,
    reason,
    service,
    retryable: false,
    isRateLimit: false,
    rawSummary,
  };
}

export function mapErrorToVerificationStatus(err: FirebaseGeminiClassifiedError): FirebaseGeminiVerificationStatus {
  switch (err.code) {
    case 'app_check_missing':
    case 'app_check_invalid':
    case 'app_check_required':
    case 'app_check_replay_protection':
      return 'requires_app_check';
    case 'billing_required':
      return 'requires_billing';
    case 'unsupported_capability':
      return 'unsupported_provider';
    case 'model_unavailable':
    case 'api_not_enabled':
    case 'ai_logic_not_enabled':
      return 'unavailable';
    default:
      return 'request_failed';
  }
}
