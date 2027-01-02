/**
 * Isolated configuration & persistence store for Firebase Gemini Backup.
 * Reads public Firebase web app config from firebase-applet-config.json
 * (never hardcoding any Gemini API key) and persists isolated provider state
 * strictly in data/firebase-gemini-state.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_FIREBASE_GEMINI_MODEL,
  findFirebaseGeminiModel,
  getEligibleFirebaseGeminiModels,
  listFirebaseGeminiModels,
  resolveFirebaseGeminiModel,
} from './models.ts';
import { createInitialFirebaseGeminiQuota } from './quota.ts';
import {
  FIREBASE_GEMINI_PROVIDER_ID,
  FIREBASE_GEMINI_PROVIDER_NAME,
  FIREBASE_GEMINI_SELECTOR_LABEL,
  type CustomFirebaseConfigSummary,
  type FirebaseGeminiAppCheckMode,
  type FirebaseGeminiDiagnosticsReport,
  type FirebaseGeminiModelVerification,
  type FirebaseGeminiPersistedState,
  type FirebaseGeminiProviderSettings,
  type FirebaseGeminiSpeedProfile,
  type FirebaseGeminiStatusSnapshot,
  type FirebaseWebConfig,
} from './types.ts';

export const DEFAULT_FIREBASE_CONFIG_PATH = path.resolve(process.cwd(), 'firebase-applet-config.json');
export const DEFAULT_STATE_FILE_PATH = path.resolve(process.cwd(), 'data', 'firebase-gemini-state.json');

const ALLOWED_APPCHECK_MODES = new Set<FirebaseGeminiAppCheckMode>([
  'disabled',
  'recaptcha_enterprise',
  'recaptcha_v3',
  'debug_dev',
]);

const ALLOWED_SPEED_PROFILES = new Set<FirebaseGeminiSpeedProfile>(['fast', 'balanced', 'deep']);

function normalizeSpeedProfile(v: unknown): FirebaseGeminiSpeedProfile {
  return typeof v === 'string' && ALLOWED_SPEED_PROFILES.has(v as FirebaseGeminiSpeedProfile)
    ? (v as FirebaseGeminiSpeedProfile)
    : 'fast';
}

function normalizeTemperature(v: unknown, fallback = 0.7): number {
  const num = Number(v);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(2, Math.max(0, Math.round(num * 100) / 100));
}

export function loadFirebaseWebConfig(configPath = DEFAULT_FIREBASE_CONFIG_PATH): {
  config: FirebaseWebConfig | null;
  source: string;
} {
  try {
    if (!fs.existsSync(configPath)) {
      return { config: null, source: 'missing:firebase-applet-config.json' };
    }
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const projectId = String(raw?.projectId || '').trim();
    const appId = String(raw?.appId || '').trim();
    const apiKey = String(raw?.apiKey || '').trim();
    if (!projectId || !appId || !apiKey) {
      return { config: null, source: 'incomplete:firebase-applet-config.json' };
    }
    return {
      config: {
        projectId,
        appId,
        apiKey,
        authDomain: raw.authDomain ? String(raw.authDomain).trim() : undefined,
        storageBucket: raw.storageBucket ? String(raw.storageBucket).trim() : undefined,
        messagingSenderId: raw.messagingSenderId ? String(raw.messagingSenderId).trim() : undefined,
        measurementId: raw.measurementId ? String(raw.measurementId).trim() : undefined,
        recaptchaSiteKey: raw.recaptchaSiteKey ? String(raw.recaptchaSiteKey).trim() : '',
      },
      source: 'firebase-applet-config.json',
    };
  } catch {
    return { config: null, source: 'unreadable:firebase-applet-config.json' };
  }
}

export function createDefaultSettings(recaptchaSiteKey = ''): FirebaseGeminiProviderSettings {
  const hasSiteKey = Boolean(recaptchaSiteKey);
  return {
    enabled: true,
    selectedModel: DEFAULT_FIREBASE_GEMINI_MODEL,
    streamingEnabled: true,
    speedProfile: 'fast',
    temperature: 0.7,
    enableCodeExecution: true,
    enableGoogleSearch: false,
    enableUrlContext: false,
    appCheckEnabled: hasSiteKey,
    appCheckMode: hasSiteKey ? 'recaptcha_enterprise' : 'disabled',
    recaptchaSiteKey: recaptchaSiteKey || '',
    debugTokenEnabled: false,
    ttsVoiceName: 'Kore',
    systemInstruction: '',
  };
}

export function createInitialPersistedState(recaptchaSiteKey = ''): FirebaseGeminiPersistedState {
  return {
    version: 2,
    settings: createDefaultSettings(recaptchaSiteKey),
    customFirebaseConfig: null,
    quota: createInitialFirebaseGeminiQuota(),
    modelVerifications: {},
    lastDiagnostics: null,
  };
}

export function normalizeCustomFirebaseConfig(raw: unknown): FirebaseWebConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const projectId = String(obj.projectId || '').trim();
  const appId = String(obj.appId || '').trim();
  const apiKey = String(obj.apiKey || '').trim();
  if (!projectId || !appId || !apiKey) return null;
  return {
    projectId,
    appId,
    apiKey,
    authDomain: obj.authDomain ? String(obj.authDomain).trim() : undefined,
    storageBucket: obj.storageBucket ? String(obj.storageBucket).trim() : undefined,
    messagingSenderId: obj.messagingSenderId ? String(obj.messagingSenderId).trim() : undefined,
    measurementId: obj.measurementId ? String(obj.measurementId).trim() : undefined,
    recaptchaSiteKey: obj.recaptchaSiteKey ? String(obj.recaptchaSiteKey).trim() : undefined,
  };
}

export function validateCustomFirebaseConfigInput(
  input: Record<string, unknown>,
  existing: FirebaseWebConfig | null = null,
): FirebaseWebConfig {
  const projectId = String(input.projectId || '').trim().slice(0, 128);
  const appId = String(input.appId || '').trim().slice(0, 160);
  const rawApiKey = String(input.apiKey || '').trim().slice(0, 256);
  const apiKey = rawApiKey || (existing && existing.projectId === projectId ? existing.apiKey : '');

  if (!projectId || !/^[a-z][a-z0-9-]{4,62}$/i.test(projectId)) {
    throw new Error('Valid Firebase Project ID is required (lowercase letters, digits, hyphens; e.g. my-spark-project-123).');
  }
  if (!appId || !/^1:\d+:[a-z]+:[a-f0-9]+$/i.test(appId)) {
    throw new Error('Valid Firebase Web App ID is required (format: 1:<number>:web:<hex>).');
  }
  if (!apiKey || apiKey.length < 16) {
    throw new Error('Valid Firebase Web API Key is required.');
  }

  const optionalStr = (v: unknown, maxLen: number): string | undefined => {
    const s = typeof v === 'string' ? v.trim().slice(0, maxLen) : '';
    return s || undefined;
  };

  return {
    projectId,
    appId,
    apiKey,
    authDomain: optionalStr(input.authDomain, 200),
    storageBucket: optionalStr(input.storageBucket, 200),
    messagingSenderId: optionalStr(input.messagingSenderId, 64),
    measurementId: optionalStr(input.measurementId, 64),
    recaptchaSiteKey: optionalStr(input.recaptchaSiteKey, 256),
  };
}

export function buildCustomFirebaseConfigSummary(custom: FirebaseWebConfig | null): CustomFirebaseConfigSummary {
  if (!custom) {
    return {
      active: false,
      projectId: null,
      appId: null,
      apiKeyPrefix: null,
      hasApiKey: false,
      authDomain: null,
      storageBucket: null,
      messagingSenderId: null,
      measurementId: null,
    };
  }
  return {
    active: true,
    projectId: custom.projectId,
    appId: custom.appId,
    apiKeyPrefix: `${custom.apiKey.slice(0, 8)}…`,
    hasApiKey: Boolean(custom.apiKey),
    authDomain: custom.authDomain || null,
    storageBucket: custom.storageBucket || null,
    messagingSenderId: custom.messagingSenderId || null,
    measurementId: custom.measurementId || null,
  };
}

export function resolveEffectiveFirebaseWebConfig(
  state: FirebaseGeminiPersistedState,
  configPath = DEFAULT_FIREBASE_CONFIG_PATH,
): {
  config: FirebaseWebConfig | null;
  source: string;
  isCustom: boolean;
} {
  const custom = normalizeCustomFirebaseConfig(state.customFirebaseConfig);
  if (custom) {
    return {
      config: custom,
      source: 'custom-backup-config',
      isCustom: true,
    };
  }
  const base = loadFirebaseWebConfig(configPath);
  return {
    ...base,
    isCustom: false,
  };
}

export function firebaseConfigsMatch(a: FirebaseWebConfig | null, b: FirebaseWebConfig | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.projectId === b.projectId && a.appId === b.appId && a.apiKey === b.apiKey;
}

function normalizeSelectedModel(modelId: unknown): string {
  const cleaned = typeof modelId === 'string' ? modelId.trim() : '';
  const found = findFirebaseGeminiModel(cleaned);
  return found ? found.id : DEFAULT_FIREBASE_GEMINI_MODEL;
}

function normalizeAppCheckMode(rawMode: unknown, appCheckEnabled: boolean, siteKey: string, debugTokenEnabled: boolean): FirebaseGeminiAppCheckMode {
  if (typeof rawMode === 'string' && ALLOWED_APPCHECK_MODES.has(rawMode as FirebaseGeminiAppCheckMode)) {
    return rawMode as FirebaseGeminiAppCheckMode;
  }
  if (debugTokenEnabled) return 'debug_dev';
  if (appCheckEnabled && siteKey) return 'recaptcha_enterprise';
  return 'disabled';
}

export function loadFirebaseGeminiState(
  stateFilePath = DEFAULT_STATE_FILE_PATH,
  configPath = DEFAULT_FIREBASE_CONFIG_PATH,
): FirebaseGeminiPersistedState {
  const { config } = loadFirebaseWebConfig(configPath);
  const fallback = createInitialPersistedState(config?.recaptchaSiteKey || '');
  try {
    if (!fs.existsSync(stateFilePath)) return fallback;
    const raw = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
    const s = raw?.settings || {};
    const q = raw?.quota || {};
    const recaptchaSiteKey =
      typeof s.recaptchaSiteKey === 'string' && s.recaptchaSiteKey.trim()
        ? s.recaptchaSiteKey.trim()
        : config?.recaptchaSiteKey || '';
    const appCheckEnabled =
      typeof s.appCheckEnabled === 'boolean' ? s.appCheckEnabled : Boolean(recaptchaSiteKey);
    const debugTokenEnabled = Boolean(s.debugTokenEnabled);
    const appCheckMode = normalizeAppCheckMode(s.appCheckMode, appCheckEnabled, recaptchaSiteKey, debugTokenEnabled);

    const modelVerifications: Record<string, FirebaseGeminiModelVerification> = {};
    if (raw?.modelVerifications && typeof raw.modelVerifications === 'object') {
      for (const [k, v] of Object.entries(raw.modelVerifications)) {
        if (v && typeof v === 'object' && findFirebaseGeminiModel(k)) {
          modelVerifications[k] = v as FirebaseGeminiModelVerification;
        }
      }
    }

    const lastDiagnostics: FirebaseGeminiDiagnosticsReport | null =
      raw?.lastDiagnostics && typeof raw.lastDiagnostics === 'object' && Array.isArray(raw.lastDiagnostics.checks)
        ? (raw.lastDiagnostics as FirebaseGeminiDiagnosticsReport)
        : null;

    const customFirebaseConfig = normalizeCustomFirebaseConfig(raw?.customFirebaseConfig);

    return {
      version: 2,
      settings: {
        enabled: typeof s.enabled === 'boolean' ? s.enabled : fallback.settings.enabled,
        selectedModel: normalizeSelectedModel(s.selectedModel),
        streamingEnabled:
          typeof s.streamingEnabled === 'boolean' ? s.streamingEnabled : fallback.settings.streamingEnabled,
        speedProfile: normalizeSpeedProfile(s.speedProfile),
        temperature: normalizeTemperature(s.temperature, fallback.settings.temperature),
        enableCodeExecution:
          typeof s.enableCodeExecution === 'boolean' ? s.enableCodeExecution : fallback.settings.enableCodeExecution,
        enableGoogleSearch:
          typeof s.enableGoogleSearch === 'boolean' ? s.enableGoogleSearch : fallback.settings.enableGoogleSearch,
        enableUrlContext:
          typeof s.enableUrlContext === 'boolean' ? s.enableUrlContext : fallback.settings.enableUrlContext,
        appCheckEnabled,
        appCheckMode,
        recaptchaSiteKey,
        debugTokenEnabled,
        ttsVoiceName: typeof s.ttsVoiceName === 'string' && s.ttsVoiceName.trim() ? s.ttsVoiceName.trim().slice(0, 40) : 'Kore',
        systemInstruction: typeof s.systemInstruction === 'string' ? s.systemInstruction.slice(0, 2000) : '',
      },
      customFirebaseConfig,
      quota: {
        ...createInitialFirebaseGeminiQuota(),
        ...q,
        // Always enforce non-fabricated remaining quota.
        remainingQuota: null,
        remainingQuotaStatus: 'not_exposed',
        byModel: q.byModel && typeof q.byModel === 'object' ? q.byModel : {},
        recentEvents: Array.isArray(q.recentEvents) ? q.recentEvents.slice(0, 40) : [],
      },
      modelVerifications,
      lastDiagnostics,
    };
  } catch {
    return fallback;
  }
}

export function saveFirebaseGeminiState(
  state: FirebaseGeminiPersistedState,
  stateFilePath = DEFAULT_STATE_FILE_PATH,
): void {
  const dir = path.dirname(stateFilePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${stateFilePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpPath, stateFilePath);
}

export function sanitizeSettingsPatch(
  current: FirebaseGeminiProviderSettings,
  patch: Record<string, unknown>,
): FirebaseGeminiProviderSettings {
  const next: FirebaseGeminiProviderSettings = { ...current };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (typeof patch.selectedModel === 'string' && patch.selectedModel.trim()) {
    // Strictly validate model ID without silent remapping to another model.
    next.selectedModel = resolveFirebaseGeminiModel(patch.selectedModel).id;
  }
  if (typeof patch.streamingEnabled === 'boolean') next.streamingEnabled = patch.streamingEnabled;
  if (patch.speedProfile !== undefined) next.speedProfile = normalizeSpeedProfile(patch.speedProfile);
  if (patch.temperature !== undefined) next.temperature = normalizeTemperature(patch.temperature, current.temperature);
  if (typeof patch.enableCodeExecution === 'boolean') next.enableCodeExecution = patch.enableCodeExecution;
  if (typeof patch.enableGoogleSearch === 'boolean') next.enableGoogleSearch = patch.enableGoogleSearch;
  if (typeof patch.enableUrlContext === 'boolean') next.enableUrlContext = patch.enableUrlContext;
  if (typeof patch.appCheckEnabled === 'boolean') next.appCheckEnabled = patch.appCheckEnabled;
  if (typeof patch.recaptchaSiteKey === 'string') {
    next.recaptchaSiteKey = patch.recaptchaSiteKey.trim().slice(0, 256);
  }
  if (typeof patch.debugTokenEnabled === 'boolean') next.debugTokenEnabled = patch.debugTokenEnabled;
  if (typeof patch.appCheckMode === 'string' && ALLOWED_APPCHECK_MODES.has(patch.appCheckMode as FirebaseGeminiAppCheckMode)) {
    next.appCheckMode = patch.appCheckMode as FirebaseGeminiAppCheckMode;
    next.appCheckEnabled = next.appCheckMode !== 'disabled';
    next.debugTokenEnabled = next.appCheckMode === 'debug_dev';
  }
  if (typeof patch.ttsVoiceName === 'string' && patch.ttsVoiceName.trim()) {
    next.ttsVoiceName = patch.ttsVoiceName.trim().slice(0, 40);
  }
  if (typeof patch.systemInstruction === 'string') {
    next.systemInstruction = patch.systemInstruction.trim().slice(0, 2000);
  }
  return next;
}

export function buildFirebaseGeminiStatus(
  state: FirebaseGeminiPersistedState,
  configPath = DEFAULT_FIREBASE_CONFIG_PATH,
): FirebaseGeminiStatusSnapshot {
  const { config, source, isCustom } = resolveEffectiveFirebaseWebConfig(state, configPath);
  const customSummary = buildCustomFirebaseConfigSummary(normalizeCustomFirebaseConfig(state.customFirebaseConfig));
  const activeModel = findFirebaseGeminiModel(state.settings.selectedModel) || resolveFirebaseGeminiModel(DEFAULT_FIREBASE_GEMINI_MODEL);
  const siteKey = state.settings.recaptchaSiteKey || config?.recaptchaSiteKey || '';

  return {
    providerId: FIREBASE_GEMINI_PROVIDER_ID,
    providerName: FIREBASE_GEMINI_PROVIDER_NAME,
    selectorLabel: FIREBASE_GEMINI_SELECTOR_LABEL,
    backend: 'GoogleAIBackend (Gemini Developer API)',
    manualOnly: true,
    autoFallbackAllowed: false,
    sdkPackage: 'firebase/ai',
    configured: Boolean(config),
    firebaseProjectId: config?.projectId || null,
    firebaseAppIdConfigured: Boolean(config?.appId),
    appCheckSiteKeyConfigured: Boolean(siteKey),
    appCheckMode: state.settings.appCheckMode,
    configSource: source,
    customFirebaseConfigActive: isCustom,
    customFirebaseConfig: customSummary,
    settings: { ...state.settings },
    activeModel,
    eligibleModels: getEligibleFirebaseGeminiModels(),
    allModels: listFirebaseGeminiModels(),
    modelVerifications: { ...state.modelVerifications },
    lastDiagnostics: state.lastDiagnostics,
    quota: { ...state.quota },
  };
}
