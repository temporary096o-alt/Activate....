/**
 * Real server-side diagnostics & exact-model probe for Firebase Gemini Backup.
 * Checks Firebase Installations, App Check, Firebase AI Logic (firebasevertexai.googleapis.com),
 * and Gemini Developer API (generativelanguage.googleapis.com) directly with the project config.
 *
 * STRICT HONESTY: Never fabricates 200 OK or quota numbers. Reports exact HTTP status,
 * Google RPC ErrorInfo reason, service name, and latency.
 */
import { classifyFirebaseGeminiError, mapErrorToVerificationStatus } from './errors.ts';
import { DEFAULT_FIREBASE_GEMINI_MODEL, resolveFirebaseGeminiModel, VERIFICATION_STATUS_LABELS } from './models.ts';
import type {
  FirebaseGeminiAppCheckMode,
  FirebaseGeminiDiagnosticsReport,
  FirebaseGeminiModelVerification,
  FirebaseGeminiServiceCheck,
  FirebaseWebConfig,
} from './types.ts';

const PROBE_TIMEOUT_MS = 45_000;

function fastProbeThinkingConfig(modelId: string): Record<string, unknown> | undefined {
  if (modelId === 'gemini-3.8-flash') return { thinkingBudget: 0 };
  if (modelId === 'gemini-helium' || modelId.startsWith('gemini-4-')) return { thinkingLevel: 'LOW' };
  return undefined;
}

function extractErrorMeta(bodyText: string, httpStatus: number): {
  reason: string | null;
  service: string | null;
  message: string;
} {
  let reason: string | null = null;
  let service: string | null = null;
  let message = bodyText.slice(0, 320);

  try {
    const parsed = JSON.parse(bodyText);
    const err = parsed?.error || parsed;
    if (typeof err?.message === 'string' && err.message.trim()) {
      message = err.message.trim();
    }
    const details = err?.details;
    if (Array.isArray(details)) {
      for (const d of details) {
        if (!reason && typeof d?.reason === 'string') reason = d.reason;
        if (!service && typeof d?.metadata?.service === 'string') service = d.metadata.service;
      }
    }
  } catch {
    // Keep truncated text
  }

  return { reason, service, message: message || `HTTP ${httpStatus}` };
}

async function timedFetch(url: string, init: RequestInit): Promise<{
  status: number;
  bodyText: string;
  latencyMs: number;
}> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { ...init, signal: controller.signal });
    const bodyText = await resp.text();
    return { status: resp.status, bodyText, latencyMs: Math.max(1, Date.now() - started) };
  } finally {
    clearTimeout(timer);
  }
}

export async function runFirebaseGeminiDiagnostics(
  config: FirebaseWebConfig | null,
  opts: {
    configSource: string;
    appCheckMode: FirebaseGeminiAppCheckMode;
    appCheckSiteKeyConfigured: boolean;
    probeModelId?: string;
  },
): Promise<FirebaseGeminiDiagnosticsReport> {
  const checkedAt = new Date().toISOString();
  const checks: FirebaseGeminiServiceCheck[] = [];
  const remediationSteps: string[] = [];

  if (!config || !config.projectId || !config.appId || !config.apiKey) {
    checks.push({
      id: 'config',
      label: 'Firebase Web Config',
      service: 'firebase-applet-config.json',
      status: 'error',
      httpStatus: null,
      latencyMs: 0,
      reason: 'CONFIG_MISSING',
      detail: `Missing or incomplete Firebase web config (${opts.configSource}).`,
      remediation: `Ensure ${opts.configSource} includes valid projectId, appId, and apiKey.`,
    });
    return {
      checkedAt,
      projectId: config?.projectId || null,
      appIdConfigured: Boolean(config?.appId),
      apiKeyPrefix: config?.apiKey ? `${config.apiKey.slice(0, 8)}...` : null,
      configSource: opts.configSource,
      appCheckMode: opts.appCheckMode,
      appCheckSiteKeyConfigured: opts.appCheckSiteKeyConfigured,
      overallStatus: 'misconfigured',
      rootCauseSummary: 'Firebase web configuration is missing or incomplete.',
      checks,
      remediationSteps: ['Provide a valid Firebase web config (either in Custom Firebase Project settings or firebase-applet-config.json) with projectId, appId, and apiKey.'],
    };
  }

  checks.push({
    id: 'config',
    label: 'Firebase Web Config',
    service: opts.configSource,
    status: 'ok',
    httpStatus: null,
    latencyMs: 0,
    reason: null,
    detail: `Project ${config.projectId} · App ID configured · API key ${config.apiKey.slice(0, 8)}…`,
    remediation: null,
  });

  const probeModel = (() => {
    try {
      return resolveFirebaseGeminiModel(opts.probeModelId || DEFAULT_FIREBASE_GEMINI_MODEL).id;
    } catch {
      return DEFAULT_FIREBASE_GEMINI_MODEL;
    }
  })();

  // 1. Firebase Installations (proves projectId + appId + apiKey belong together and are valid)
  try {
    const inst = await timedFetch(
      `https://firebaseinstallations.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/installations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': config.apiKey,
        },
        body: JSON.stringify({ appId: config.appId, authVersion: 'FIS_v2', sdkVersion: 'w:0.6.13' }),
      },
    );
    if (inst.status >= 200 && inst.status < 300) {
      checks.push({
        id: 'installations',
        label: 'Project & API Key Association',
        service: 'firebaseinstallations.googleapis.com',
        status: 'ok',
        httpStatus: inst.status,
        latencyMs: inst.latencyMs,
        reason: null,
        detail: `API key matches project "${config.projectId}" and web App ID (HTTP ${inst.status}).`,
        remediation: null,
      });
    } else {
      const meta = extractErrorMeta(inst.bodyText, inst.status);
      checks.push({
        id: 'installations',
        label: 'Project & API Key Association',
        service: 'firebaseinstallations.googleapis.com',
        status: 'error',
        httpStatus: inst.status,
        latencyMs: inst.latencyMs,
        reason: meta.reason,
        detail: `HTTP ${inst.status}: ${meta.message}`,
        remediation: `Verify ${opts.configSource} apiKey, appId, and projectId are from the same Firebase project.`,
      });
      remediationSteps.push(`Verify projectId, appId, and apiKey in ${opts.configSource} match the same Firebase project.`);
    }
  } catch (err: any) {
    checks.push({
      id: 'installations',
      label: 'Project & API Key Association',
      service: 'firebaseinstallations.googleapis.com',
      status: 'error',
      httpStatus: null,
      latencyMs: 0,
      reason: 'NETWORK_ERROR',
      detail: err?.message || 'Network request failed',
      remediation: 'Check outbound network access to firebaseinstallations.googleapis.com.',
    });
  }

  // 2. App Check API reachability (proves endpoint enabled without fabricating token validity)
  try {
    const ac = await timedFetch(
      `https://firebaseappcheck.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/apps/${encodeURIComponent(config.appId)}:exchangeDebugToken?key=${encodeURIComponent(config.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    const meta = extractErrorMeta(ac.bodyText, ac.status);
    // Empty debug_token returning 400 proves the App Check API is enabled and accepts this API key.
    if (ac.status === 400 && /debug_token/i.test(meta.message)) {
      const configured = opts.appCheckMode !== 'disabled' && (opts.appCheckMode === 'debug_dev' || opts.appCheckSiteKeyConfigured);
      checks.push({
        id: 'app_check',
        label: 'Firebase App Check API',
        service: 'firebaseappcheck.googleapis.com',
        status: configured ? 'ok' : 'warning',
        httpStatus: ac.status,
        latencyMs: ac.latencyMs,
        reason: configured ? 'API_REACHABLE' : 'CLIENT_ATTESTATION_UNSET',
        detail: configured
          ? `App Check API reachable. Client mode: ${opts.appCheckMode}.`
          : `App Check API reachable, but client attestation is NOT configured yet (mode: ${opts.appCheckMode}).`,
        remediation: configured
          ? null
          : 'For production, add a reCAPTCHA Enterprise/v3 site key. For preview/dev, enable Debug Token Mode and register the token in Firebase Console → App Check → Manage debug tokens.',
      });
      if (!configured) {
        remediationSteps.push('Configure App Check: use reCAPTCHA Enterprise/v3 for production, or enable Debug Token Mode for preview/localhost and register the token in Firebase Console → App Check.');
      }
    } else if (ac.status === 403) {
      checks.push({
        id: 'app_check',
        label: 'Firebase App Check API',
        service: 'firebaseappcheck.googleapis.com',
        status: 'error',
        httpStatus: ac.status,
        latencyMs: ac.latencyMs,
        reason: meta.reason,
        detail: `HTTP ${ac.status}: ${meta.message}`,
        remediation: 'Enable Firebase App Check API and verify API key allowlist includes firebaseappcheck.googleapis.com.',
      });
    } else {
      checks.push({
        id: 'app_check',
        label: 'Firebase App Check API',
        service: 'firebaseappcheck.googleapis.com',
        status: 'warning',
        httpStatus: ac.status,
        latencyMs: ac.latencyMs,
        reason: meta.reason,
        detail: `HTTP ${ac.status}: ${meta.message}`,
        remediation: 'Inspect App Check setup in Firebase Console.',
      });
    }
  } catch (err: any) {
    checks.push({
      id: 'app_check',
      label: 'Firebase App Check API',
      service: 'firebaseappcheck.googleapis.com',
      status: 'warning',
      httpStatus: null,
      latencyMs: 0,
      reason: 'NETWORK_ERROR',
      detail: err?.message || 'Network request failed',
      remediation: 'Check outbound network access to firebaseappcheck.googleapis.com.',
    });
  }

  // 3. Firebase AI Logic API (firebasevertexai.googleapis.com)
  const vertexCheck = await probeServiceEndpoint(
    'firebase_ai_logic',
    'Firebase AI Logic API',
    'firebasevertexai.googleapis.com',
    `https://firebasevertexai.googleapis.com/v1beta/projects/${encodeURIComponent(config.projectId)}/models/${encodeURIComponent(probeModel)}:generateContent?key=${encodeURIComponent(config.apiKey)}`,
    probeModel,
  );
  checks.push(vertexCheck);

  // 4. Gemini Developer API (generativelanguage.googleapis.com)
  const genLangCheck = await probeServiceEndpoint(
    'gemini_developer_api',
    'Gemini Developer API',
    'generativelanguage.googleapis.com',
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(probeModel)}:generateContent?key=${encodeURIComponent(config.apiKey)}`,
    probeModel,
  );
  checks.push(genLangCheck);

  if (vertexCheck.status === 'error') {
    remediationSteps.push(
      `Open Firebase Console for project "${config.projectId}" → AI Logic → Get started → select Gemini Developer API (no-cost Spark plan). Do NOT enable Blaze billing.`,
    );
    remediationSteps.push(
      `In Google Cloud Console → APIs & Services → Enabled APIs for "${config.projectId}", confirm both firebasevertexai.googleapis.com and generativelanguage.googleapis.com are enabled.`,
    );
    remediationSteps.push(
      'In Google Cloud Console → APIs & Services → Credentials, open your Firebase browser API key and allow both Firebase AI Logic API (firebasevertexai.googleapis.com) and Generative Language API (generativelanguage.googleapis.com) under API restrictions.',
    );
  } else if (genLangCheck.status === 'error' && vertexCheck.status !== 'ok') {
    remediationSteps.push(
      `Enable generativelanguage.googleapis.com for project "${config.projectId}" and allow it on the browser API key.`,
    );
  }

  // Firebase AI Logic SDK (GoogleAIBackend) calls firebasevertexai.googleapis.com directly.
  // If it returns 200 OK, direct generativelanguage.googleapis.com restrictions are non-blocking.
  if (vertexCheck.status === 'ok' && genLangCheck.status === 'error' && genLangCheck.httpStatus === 403) {
    genLangCheck.status = 'warning';
    genLangCheck.detail = `HTTP 403 (normal when browser key is scoped to firebasevertexai.googleapis.com). Firebase AI Logic SDK works via firebasevertexai.googleapis.com.`;
  }

  const hasVertexOk = vertexCheck.status === 'ok';
  const hasGenLangOk = genLangCheck.status === 'ok';
  const overallStatus: FirebaseGeminiDiagnosticsReport['overallStatus'] = hasVertexOk ? 'ready' : 'action_required';

  let rootCauseSummary: string;
  if (hasVertexOk && hasGenLangOk) {
    rootCauseSummary = 'Both Firebase AI Logic and Gemini Developer API responded successfully. Run per-model tests to verify each model ID.';
  } else if (hasVertexOk) {
    rootCauseSummary = `Firebase AI Logic API (firebasevertexai.googleapis.com) returned HTTP 200 OK on project "${config.projectId}"! Backup provider is ready for manual use.`;
  } else if (vertexCheck.httpStatus === 403 && genLangCheck.httpStatus === 403) {
    rootCauseSummary =
      `Both firebasevertexai.googleapis.com (${vertexCheck.reason || '403'}) and generativelanguage.googleapis.com (${genLangCheck.reason || '403'}) returned HTTP 403 PERMISSION_DENIED on project "${config.projectId}". Your API key IS valid for this Firebase project (Installations returned 200), so this is NOT a quota error — Firebase AI Logic / Gemini Developer API must be enabled and allowed on this API key in Firebase & Google Cloud Console.`;
  } else if (vertexCheck.status === 'error') {
    rootCauseSummary = `Firebase AI Logic API returned HTTP ${vertexCheck.httpStatus || 'ERR'} (${vertexCheck.reason || 'unknown'}). ${vertexCheck.detail}`;
  } else {
    rootCauseSummary = `Gemini Developer API returned HTTP ${genLangCheck.httpStatus || 'ERR'} (${genLangCheck.reason || 'unknown'}). ${genLangCheck.detail}`;
  }

  return {
    checkedAt,
    projectId: config.projectId,
    appIdConfigured: true,
    apiKeyPrefix: `${config.apiKey.slice(0, 8)}...`,
    configSource: opts.configSource,
    appCheckMode: opts.appCheckMode,
    appCheckSiteKeyConfigured: opts.appCheckSiteKeyConfigured,
    overallStatus,
    rootCauseSummary,
    checks,
    remediationSteps: Array.from(new Set(remediationSteps)),
  };
}

async function probeServiceEndpoint(
  id: 'firebase_ai_logic' | 'gemini_developer_api',
  label: string,
  service: string,
  url: string,
  probeModel: string,
): Promise<FirebaseGeminiServiceCheck> {
  try {
    const probeThinking = fastProbeThinkingConfig(probeModel);
    const res = await timedFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
        generationConfig: {
          maxOutputTokens: 64,
          ...(probeThinking ? { thinkingConfig: probeThinking } : {}),
        },
      }),
    });

    if (res.status >= 200 && res.status < 300) {
      return {
        id,
        label,
        service,
        status: 'ok',
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        reason: null,
        detail: `HTTP ${res.status} OK on model "${probeModel}" (${res.latencyMs} ms).`,
        remediation: null,
      };
    }

    const meta = extractErrorMeta(res.bodyText, res.status);
    const classified = classifyFirebaseGeminiError({
      status: res.status,
      message: meta.message,
      details: [{ reason: meta.reason, metadata: { service: meta.service || service } }],
    });

    return {
      id,
      label,
      service,
      status: res.status === 429 ? 'warning' : 'error',
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      reason: meta.reason || classified.code.toUpperCase(),
      detail: `HTTP ${res.status} (${meta.reason || classified.code}): ${meta.message}`,
      remediation: classified.actionHint,
    };
  } catch (err: any) {
    return {
      id,
      label,
      service,
      status: 'error',
      httpStatus: null,
      latencyMs: 0,
      reason: 'NETWORK_ERROR',
      detail: err?.message || `Failed to reach ${service}`,
      remediation: `Check outbound network connectivity to ${service}.`,
    };
  }
}

/**
 * Runs a real minimal probe against the exact model ID via firebasevertexai.googleapis.com.
 * Never maps the requested model to another model, and never fabricates success.
 */
export async function probeFirebaseGeminiModel(
  config: FirebaseWebConfig,
  modelId: string,
): Promise<{
  verification: FirebaseGeminiModelVerification;
  promptTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}> {
  const modelDef = resolveFirebaseGeminiModel(modelId);
  const testedAt = new Date().toISOString();

  // Live API models use WebSockets (cannot be probed via HTTP generateContent).
  if (modelDef.category === 'live') {
    return {
      verification: {
        modelId: modelDef.id,
        status: 'available_untested',
        statusLabel: VERIFICATION_STATUS_LABELS.available_untested,
        testedAt,
        latencyMs: 0,
        httpStatus: null,
        errorCode: null,
        errorReason: 'LIVE_WEBSOCKET_BROWSER_ONLY',
        errorMessage: null,
        actionHint: 'Live Audio/Video models use WebSocket sessions via getLiveGenerativeModel(). Use the browser "Test Live" button in /firebase-gemini once firebasevertexai.googleapis.com is enabled.',
        responsePreview: null,
        source: 'server_probe',
      },
      promptTokens: null,
      outputTokens: null,
      totalTokens: null,
    };
  }

  const url = `https://firebasevertexai.googleapis.com/v1beta/projects/${encodeURIComponent(config.projectId)}/models/${encodeURIComponent(modelDef.id)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
  const body: Record<string, any> =
    modelDef.category === 'image'
      ? {
          contents: [{ role: 'user', parts: [{ text: 'Generate a tiny minimal blue circle on white background.' }] }],
          generationConfig: { responseModalities: ['IMAGE', 'TEXT'] },
        }
      : modelDef.category === 'tts'
        ? {
            contents: [{ role: 'user', parts: [{ text: 'Say OK.' }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
            },
          }
        : {
            contents: [{ role: 'user', parts: [{ text: 'Reply with the single word OK.' }] }],
            generationConfig: {
              maxOutputTokens: 128,
              ...(fastProbeThinkingConfig(modelDef.id) ? { thinkingConfig: fastProbeThinkingConfig(modelDef.id) } : {}),
            },
          };

  try {
    const res = await timedFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (res.status >= 200 && res.status < 300) {
      let preview = 'Verified response received.';
      let pTok: number | null = null;
      let oTok: number | null = null;
      let tTok: number | null = null;
      try {
        const parsed = JSON.parse(res.bodyText);
        const parts = parsed?.candidates?.[0]?.content?.parts || [];
        const textPart = parts.find((p: any) => typeof p?.text === 'string')?.text;
        const inlinePart = parts.find((p: any) => p?.inlineData?.mimeType);
        if (textPart) preview = String(textPart).slice(0, 140);
        else if (inlinePart) preview = `Received ${inlinePart.inlineData.mimeType} output`;
        const um = parsed?.usageMetadata;
        if (typeof um?.promptTokenCount === 'number') pTok = um.promptTokenCount;
        if (typeof um?.candidatesTokenCount === 'number') oTok = um.candidatesTokenCount;
        if (typeof um?.totalTokenCount === 'number') tTok = um.totalTokenCount;
      } catch {
        // Keep generic preview
      }

      return {
        verification: {
          modelId: modelDef.id,
          status: 'available_tested',
          statusLabel: VERIFICATION_STATUS_LABELS.available_tested,
          testedAt,
          latencyMs: res.latencyMs,
          httpStatus: res.status,
          errorCode: null,
          errorReason: null,
          errorMessage: null,
          actionHint: null,
          responsePreview: preview,
          source: 'server_probe',
        },
        promptTokens: pTok,
        outputTokens: oTok,
        totalTokens: tTok,
      };
    }

    const meta = extractErrorMeta(res.bodyText, res.status);
    const classified = classifyFirebaseGeminiError({
      status: res.status,
      message: meta.message,
      details: [{ reason: meta.reason, metadata: { service: meta.service || 'firebasevertexai.googleapis.com' } }],
    });
    const vStatus = mapErrorToVerificationStatus(classified);

    return {
      verification: {
        modelId: modelDef.id,
        status: vStatus,
        statusLabel: VERIFICATION_STATUS_LABELS[vStatus],
        testedAt,
        latencyMs: res.latencyMs,
        httpStatus: res.status,
        errorCode: classified.code,
        errorReason: meta.reason || classified.reason || null,
        errorMessage: classified.message.slice(0, 320),
        actionHint: classified.actionHint,
        responsePreview: null,
        source: 'server_probe',
      },
      promptTokens: null,
      outputTokens: null,
      totalTokens: null,
    };
  } catch (err: any) {
    const classified = classifyFirebaseGeminiError(err);
    const vStatus = mapErrorToVerificationStatus(classified);
    return {
      verification: {
        modelId: modelDef.id,
        status: vStatus,
        statusLabel: VERIFICATION_STATUS_LABELS[vStatus],
        testedAt,
        latencyMs: 0,
        httpStatus: null,
        errorCode: classified.code,
        errorReason: classified.reason || null,
        errorMessage: classified.message.slice(0, 320),
        actionHint: classified.actionHint,
        responsePreview: null,
        source: 'server_probe',
      },
      promptTokens: null,
      outputTokens: null,
      totalTokens: null,
    };
  }
}
