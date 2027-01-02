/**
 * Completely independent Firebase AI Logic provider service.
 *
 * Isolation guarantees:
 * - Never imports server/gemini.ts, server/bridge.ts, server/store.ts, or server/persistence.ts.
 * - Never reads GEMINI_API_KEY, GOOGLE_API_KEY, or any existing provider secret.
 * - Never falls back to any existing provider.
 * - Uses its own named FirebaseApp instance ('cowagent-firebase-ai-logic').
 * - Persists its own state in data/firebase-gemini-state.json.
 * - Defaults `useAsBackup` to `false` (OFF).
 * - Enforces `freeOnlyMode: true` (Spark plan / no billing; paid-only models rejected).
 */

import fs from 'node:fs';
import path from 'node:path';
import { deleteApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { getAI, getGenerativeModel, GoogleAIBackend, type AI, type Content } from 'firebase/ai';
import {
  DEFAULT_FIREBASE_MODEL_ID,
  FIREBASE_AI_MODELS,
  getFirebaseModelDef,
  isFirebaseModelFreeEligible,
  normalizeFirebaseThinkingLevel,
  type FirebaseAiModelDef,
  type FirebaseAiThinkingLevel,
  type FirebaseModelTestStatus,
} from './registry.ts';

const FIREBASE_APP_NAME = 'cowagent-firebase-ai-logic';
const DEFAULT_CONFIG_PATH = path.resolve(process.cwd(), 'firebase-applet-config.json');
const DEFAULT_OVERRIDE_CONFIG_PATH = path.resolve(process.cwd(), 'data', 'firebase-config.override.json');
const DEFAULT_STATE_PATH = path.resolve(process.cwd(), 'data', 'firebase-gemini-state.json');

export interface FirebaseAppletConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  firestoreDatabaseId?: string;
}

export interface FirebaseModelTestRecord {
  status: FirebaseModelTestStatus;
  testedAt: number;
  latencyMs?: number;
  httpStatus?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  sampleReply?: string | null;
}

export interface FirebaseModelUsageRecord {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  errors: number;
  quotaErrors: number;
  lastUsedAt: number | null;
}

export interface FirebaseChatMessage {
  id: string;
  role: 'user' | 'model';
  content: string;
  modelId: string;
  timestamp: number;
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
}

export interface FirebaseErrorEntry {
  timestamp: number;
  modelId: string;
  kind: FirebaseModelTestStatus;
  httpStatus: number | null;
  message: string;
}

export interface FirebaseProviderState {
  /** Manual backup toggle — MUST default to false (OFF). */
  useAsBackup: boolean;
  /** Enforced free-tier Spark-plan guard — always true. */
  freeOnlyMode: true;
  selectedModel: string;
  thinkingLevel: FirebaseAiThinkingLevel;
  systemInstruction: string;
  /** Optional soft safety cap (requests per day, resets midnight Pacific). */
  dailyRequestCap: number;
  lastResetDatePT: string;
  quota: {
    requestsToday: number;
    requestsTotal: number;
    inputTokensToday: number;
    outputTokensToday: number;
    inputTokensTotal: number;
    outputTokensTotal: number;
    quotaExhausted: boolean;
    quotaMessage: string;
    lastExhaustedAt: number | null;
  };
  modelTests: Record<string, FirebaseModelTestRecord>;
  perModelUsage: Record<string, FirebaseModelUsageRecord>;
  chatHistory: FirebaseChatMessage[];
  recentErrors: FirebaseErrorEntry[];
  connection: {
    status: 'not_configured' | 'untested' | 'ready' | 'service_disabled' | 'quota_exhausted' | 'error';
    message: string;
    checkedAt: number | null;
  };
}

export interface ClassifiedFirebaseError {
  kind: FirebaseModelTestStatus;
  httpStatus: number | null;
  code: string | null;
  message: string;
  consoleUrl?: string;
}

export function getPacificDateKey(now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export function classifyFirebaseAiError(err: unknown, projectId = ''): ClassifiedFirebaseError {
  const anyErr = err as { code?: string; message?: string; customErrorData?: { status?: number } } | null;
  const rawMessage = String(anyErr?.message || err || 'Unknown Firebase AI Logic error');
  const code = anyErr?.code ? String(anyErr.code) : null;
  const statusMatch = rawMessage.match(/\[(\d{3})\s+[^\]]+\]/);
  const httpStatus =
    typeof anyErr?.customErrorData?.status === 'number'
      ? anyErr.customErrorData.status
      : statusMatch
        ? Number(statusMatch[1])
        : null;
  const lower = rawMessage.toLowerCase();
  const consoleUrl = projectId
    ? `https://console.firebase.google.com/project/${projectId}/ailogic`
    : 'https://console.firebase.google.com/';

  if (
    lower.includes('firebasevertexai.googleapis.com') &&
    (httpStatus === 403 || lower.includes('access_denied') || lower.includes('service_disabled') || lower.includes('permission denied'))
  ) {
    return {
      kind: 'service_disabled',
      httpStatus: httpStatus ?? 403,
      code,
      consoleUrl,
      message: `Firebase AI Logic API (firebasevertexai.googleapis.com) returned 403 Permission Denied for project "${projectId || 'unknown'}". Google's server is denying access for this project — enable Firebase AI Logic (Gemini Developer API, Spark no-cost tier) in the Firebase Console, or import another Spark project's Web App config JSON in Settings & Diagnostics.`,
    };
  }

  if (lower.includes('app check') && (httpStatus === 401 || httpStatus === 403 || lower.includes('invalid'))) {
    const appCheckUrl = projectId
      ? `https://console.firebase.google.com/project/${projectId}/appcheck/products`
      : consoleUrl;
    return {
      kind: 'error',
      httpStatus: httpStatus ?? 401,
      code,
      consoleUrl: appCheckUrl,
      message: `Firebase AI Logic is enabled on "${projectId || 'this project'}", but App Check enforcement blocked the server request (HTTP 401). Open App Check → APIs → Firebase AI Logic in the Firebase Console and click "Unenforce" (for server-side testing), then click "Test Free Models".`,
    };
  }

  if (
    lower.includes('limit: 0') ||
    lower.includes('limit:0') ||
    lower.includes('billing') ||
    lower.includes('upgrade to a paid') ||
    lower.includes('requires billing')
  ) {
    return {
      kind: 'paid_required',
      httpStatus: httpStatus ?? 429,
      code,
      consoleUrl,
      message: 'This model requires billing / paid tier on this project. Free-Only mode blocked further requests.',
    };
  }

  if (
    httpStatus === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota exceeded') ||
    lower.includes('rate limit')
  ) {
    return {
      kind: 'quota_exhausted',
      httpStatus: 429,
      code,
      consoleUrl,
      message: 'Firebase Gemini free-tier quota or rate limit is exhausted. Requests have been stopped. Quota resets automatically (daily limits reset at midnight Pacific).',
    };
  }

  if (httpStatus === 404 || lower.includes('not_found') || lower.includes('is not found')) {
    return {
      kind: 'unavailable',
      httpStatus: 404,
      code,
      message: `Model is unavailable or unsupported on Firebase AI Logic: ${rawMessage}`,
    };
  }

  if (httpStatus === 400 || lower.includes('invalid_argument')) {
    return {
      kind: 'error',
      httpStatus: 400,
      code,
      message: `Invalid request parameters for Firebase AI Logic: ${rawMessage}`,
    };
  }

  return {
    kind: 'error',
    httpStatus,
    code,
    message: rawMessage,
  };
}

const LEGACY_DEFAULT_SYSTEM_INSTRUCTION =
  'You are a helpful AI assistant running through Firebase AI Logic (Spark free-tier backup provider) inside CowAgent.';

const ENHANCED_DEFAULT_SYSTEM_INSTRUCTION = [
  'You are a sharp, accurate, high-signal AI assistant running through Firebase AI Logic inside CowAgent.',
  'Always match the user\'s language automatically (English, Hindi, Hinglish, etc.).',
  'Lead directly with the answer—zero filler, zero fluff.',
  'Use clean Markdown structure (short headings, crisp bullets, tables when comparing).',
  'For coding tasks, give complete, runnable, bug-free code with exact edge-case handling.',
  'Be completely honest about facts and limitations; never invent data, IDs, or API results.',
].join(' ');

export function createDefaultFirebaseState(): FirebaseProviderState {
  return {
    useAsBackup: false,
    freeOnlyMode: true,
    selectedModel: DEFAULT_FIREBASE_MODEL_ID,
    thinkingLevel: 'minimal',
    systemInstruction: ENHANCED_DEFAULT_SYSTEM_INSTRUCTION,
    dailyRequestCap: 100,
    lastResetDatePT: getPacificDateKey(),
    quota: {
      requestsToday: 0,
      requestsTotal: 0,
      inputTokensToday: 0,
      outputTokensToday: 0,
      inputTokensTotal: 0,
      outputTokensTotal: 0,
      quotaExhausted: false,
      quotaMessage: '',
      lastExhaustedAt: null,
    },
    modelTests: {},
    perModelUsage: {},
    chatHistory: [],
    recentErrors: [],
    connection: {
      status: 'untested',
      message: 'Firebase AI Logic has not been tested yet.',
      checkedAt: null,
    },
  };
}

export interface FirebaseAiServiceOptions {
  configPath?: string;
  overrideConfigPath?: string;
  statePath?: string;
  /** Injectable runner for unit tests without network access. */
  customRunner?: {
    generate: (args: {
      modelId: string;
      prompt: string;
      history: Content[];
      systemInstruction: string;
      thinkingLevel?: FirebaseAiThinkingLevel;
      stream: boolean;
      onChunk?: (delta: string) => void;
    }) => Promise<{ text: string; inputTokens: number; outputTokens: number }>;
  };
}

export class FirebaseAiLogicService {
  private readonly configPath: string;
  private readonly overrideConfigPath: string;
  private readonly statePath: string;
  private readonly customRunner?: FirebaseAiServiceOptions['customRunner'];
  private config: FirebaseAppletConfig | null = null;
  private configSource: 'default' | 'override' | 'none' = 'none';
  private app: FirebaseApp | null = null;
  private ai: AI | null = null;
  private modelCache = new Map<string, ReturnType<typeof getGenerativeModel>>();
  private state: FirebaseProviderState;

  constructor(options: FirebaseAiServiceOptions = {}) {
    this.configPath = options.configPath || DEFAULT_CONFIG_PATH;
    this.overrideConfigPath =
      options.overrideConfigPath ||
      (options.configPath
        ? path.join(path.dirname(options.configPath), 'firebase-config.override.json')
        : DEFAULT_OVERRIDE_CONFIG_PATH);
    this.statePath = options.statePath || DEFAULT_STATE_PATH;
    this.customRunner = options.customRunner;
    this.state = createDefaultFirebaseState();
    this.loadState();
    this.reloadConfig();
    this.rollDailyQuotaIfNeeded();
  }

  private loadState(): void {
    try {
      if (!fs.existsSync(this.statePath)) return;
      const raw = fs.readFileSync(this.statePath, 'utf8');
      if (!raw.trim()) return;
      const saved = JSON.parse(raw);
      const base = createDefaultFirebaseState();
      this.state = {
        ...base,
        ...saved,
        // Always enforce free-only mode and default safely to boolean
        useAsBackup: saved.useAsBackup === true,
        freeOnlyMode: true,
        dailyRequestCap: Number.isFinite(Number(saved.dailyRequestCap))
          ? Math.max(1, Math.min(10000, Math.floor(Number(saved.dailyRequestCap))))
          : base.dailyRequestCap,
        selectedModel:
          typeof saved.selectedModel === 'string' && getFirebaseModelDef(saved.selectedModel)
            ? isFirebaseModelFreeEligible(saved.selectedModel)
              ? saved.selectedModel
              : DEFAULT_FIREBASE_MODEL_ID
            : DEFAULT_FIREBASE_MODEL_ID,
        systemInstruction:
          typeof saved.systemInstruction === 'string' &&
          saved.systemInstruction.trim() &&
          saved.systemInstruction.trim() !== LEGACY_DEFAULT_SYSTEM_INSTRUCTION
            ? saved.systemInstruction.trim()
            : ENHANCED_DEFAULT_SYSTEM_INSTRUCTION,
        quota: {
          ...base.quota,
          ...(saved.quota || {}),
        },
        modelTests: saved.modelTests && typeof saved.modelTests === 'object' ? saved.modelTests : {},
        perModelUsage: saved.perModelUsage && typeof saved.perModelUsage === 'object' ? saved.perModelUsage : {},
        chatHistory: Array.isArray(saved.chatHistory) ? saved.chatHistory.slice(-100) : [],
        recentErrors: Array.isArray(saved.recentErrors) ? saved.recentErrors.slice(0, 30) : [],
        connection: {
          ...base.connection,
          ...(saved.connection || {}),
        },
      };
    } catch {
      this.state = createDefaultFirebaseState();
    }
  }

  private saveState(): void {
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.statePath);
    } catch {
      // Ignore transient disk write failures in ephemeral containers
    }
  }

  private rollDailyQuotaIfNeeded(): void {
    const todayPT = getPacificDateKey();
    if (this.state.lastResetDatePT !== todayPT) {
      this.state.lastResetDatePT = todayPT;
      this.state.quota.requestsToday = 0;
      this.state.quota.inputTokensToday = 0;
      this.state.quota.outputTokensToday = 0;
      this.state.quota.quotaExhausted = false;
      this.state.quota.quotaMessage = '';
      this.saveState();
    }
  }

  private parseConfigObject(raw: unknown): FirebaseAppletConfig {
    const parsed = raw as Record<string, any> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Firebase Web App config must be a JSON object.');
    }
    const projectId = String(parsed.projectId || '').trim();
    const appId = String(parsed.appId || '').trim();
    const apiKey = String(parsed.apiKey || '').trim();
    if (!projectId || !appId || !apiKey) {
      throw new Error('Firebase config JSON is missing required fields: projectId, appId, and apiKey.');
    }
    return {
      projectId,
      appId,
      apiKey,
      authDomain: parsed.authDomain ? String(parsed.authDomain).trim() : undefined,
      storageBucket: parsed.storageBucket ? String(parsed.storageBucket).trim() : undefined,
      messagingSenderId: parsed.messagingSenderId ? String(parsed.messagingSenderId).trim() : undefined,
      firestoreDatabaseId: parsed.firestoreDatabaseId ? String(parsed.firestoreDatabaseId).trim() : undefined,
    };
  }

  reloadConfig(): { configured: boolean; projectId: string; configSource: 'default' | 'override' | 'none' } {
    const useOverride = fs.existsSync(this.overrideConfigPath);
    const targetPath = useOverride ? this.overrideConfigPath : this.configPath;
    const sourceLabel: 'default' | 'override' = useOverride ? 'override' : 'default';
    try {
      if (!fs.existsSync(targetPath)) {
        this.config = null;
        this.configSource = 'none';
        this.ai = null;
        this.state.connection = {
          status: 'not_configured',
          message: 'firebase-applet-config.json not found.',
          checkedAt: Date.now(),
        };
        return { configured: false, projectId: '', configSource: 'none' };
      }
      const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
      this.config = this.parseConfigObject(parsed);
      this.configSource = sourceLabel;
      this.ai = null;
      this.app = null;
      return { configured: true, projectId: this.config.projectId, configSource: sourceLabel };
    } catch (err: any) {
      this.config = null;
      this.configSource = 'none';
      this.ai = null;
      this.state.connection = {
        status: 'error',
        message: `Failed to read Firebase config: ${err?.message || err}`,
        checkedAt: Date.now(),
      };
      return { configured: false, projectId: '', configSource: 'none' };
    }
  }

  private parseFirebaseJsSnippet(raw: string): Record<string, string> | null {
    const allowedKeys = [
      'apiKey',
      'authDomain',
      'projectId',
      'storageBucket',
      'messagingSenderId',
      'appId',
      'measurementId',
      'firestoreDatabaseId',
    ];
    const out: Record<string, string> = {};
    for (const key of allowedKeys) {
      const re = new RegExp(`(?:["']?${key}["']?)\\s*:\\s*["']([^"']+)["']`);
      const m = raw.match(re);
      if (m && m[1]) out[key] = m[1].trim();
    }
    return out.projectId && out.appId && out.apiKey ? out : null;
  }

  async importConfigJson(rawInput: string | Record<string, any>) {
    let parsed: unknown;
    if (typeof rawInput === 'string') {
      try {
        parsed = JSON.parse(rawInput);
      } catch {
        const snippet = this.parseFirebaseJsSnippet(rawInput);
        if (!snippet) {
          throw Object.assign(
            new Error('Invalid JSON file. Please upload a valid Firebase Web App config JSON (or the copied firebaseConfig snippet).'),
            { httpStatus: 400 },
          );
        }
        parsed = snippet;
      }
    } else {
      parsed = rawInput;
    }
    let validated: FirebaseAppletConfig;
    try {
      validated = this.parseConfigObject(parsed);
    } catch (err: any) {
      throw Object.assign(new Error(err?.message || 'Invalid Firebase config JSON.'), { httpStatus: 400 });
    }

    await this.dispose();
    fs.mkdirSync(path.dirname(this.overrideConfigPath), { recursive: true });
    const tmp = `${this.overrideConfigPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(validated, null, 2), 'utf8');
    fs.renameSync(tmp, this.overrideConfigPath);

    this.state.modelTests = {};
    this.state.connection = {
      status: 'untested',
      message: `Imported Firebase config for project "${validated.projectId}". Click "Test Free Models" to verify live access.`,
      checkedAt: Date.now(),
    };
    this.saveState();
    this.reloadConfig();
    return this.getStatus();
  }

  async resetConfigToDefault() {
    await this.dispose();
    try {
      if (fs.existsSync(this.overrideConfigPath)) {
        fs.unlinkSync(this.overrideConfigPath);
      }
    } catch {
      // ignore missing override file
    }
    this.state.modelTests = {};
    this.reloadConfig();
    if (this.config) {
      this.state.connection = {
        status: 'untested',
        message: `Reverted to default project "${this.config.projectId}". Click "Test Free Models" to verify live access.`,
        checkedAt: Date.now(),
      };
    }
    this.saveState();
    return this.getStatus();
  }

  getSelectableMainChatModels() {
    return FIREBASE_AI_MODELS.filter(
      (m) => !m.billingRequired && m.freeTierStatus !== 'paid_only' && m.supportsTextChat,
    )
      .map((m) => {
        const rec = this.state.modelTests[m.id];
        return {
          id: m.id,
          displayName: m.displayName,
          freeTierStatus: m.freeTierStatus,
          testStatus: rec?.status || 'untested',
          latencyMs: typeof rec?.latencyMs === 'number' ? rec.latencyMs : null,
        };
      })
      .sort((a, b) => {
        const rank = (s: string) => (s === 'working' ? 0 : s === 'untested' ? 1 : 2);
        const rDiff = rank(a.testStatus) - rank(b.testStatus);
        if (rDiff !== 0) return rDiff;
        if (a.latencyMs !== null && b.latencyMs !== null) return a.latencyMs - b.latencyMs;
        if (a.latencyMs !== null) return -1;
        if (b.latencyMs !== null) return 1;
        return 0;
      });
  }

  private getAiClient(): AI {
    if (!this.config) {
      throw new Error('Firebase AI Logic is not configured (missing firebase-applet-config.json).');
    }
    if (!this.ai) {
      const existing = getApps().find((a) => a.name === FIREBASE_APP_NAME);
      if (existing) {
        this.app = existing;
      } else {
        this.app = initializeApp(this.config, FIREBASE_APP_NAME);
      }
      this.ai = getAI(this.app, { backend: new GoogleAIBackend() });
    }
    return this.ai;
  }

  async dispose(): Promise<void> {
    const existing = getApps().find((a) => a.name === FIREBASE_APP_NAME);
    if (existing) {
      await deleteApp(existing).catch(() => {});
    }
    this.modelCache.clear();
    this.app = null;
    this.ai = null;
  }

  private recordError(modelId: string, classified: ClassifiedFirebaseError): void {
    this.state.recentErrors.unshift({
      timestamp: Date.now(),
      modelId,
      kind: classified.kind,
      httpStatus: classified.httpStatus,
      message: classified.message,
    });
    if (this.state.recentErrors.length > 30) {
      this.state.recentErrors.length = 30;
    }

    const usage = this.ensureModelUsage(modelId);
    usage.errors += 1;
    if (classified.kind === 'quota_exhausted' || classified.kind === 'paid_required') {
      usage.quotaErrors += 1;
      if (classified.kind === 'quota_exhausted') {
        this.state.quota.lastExhaustedAt = Date.now();
        this.state.quota.quotaMessage = `Model "${modelId}" hit free-tier quota / rate limit. Try another working model or wait for reset.`;
      }
    } else if (classified.kind === 'service_disabled') {
      this.state.connection = {
        status: 'service_disabled',
        message: classified.message,
        checkedAt: Date.now(),
      };
    }
  }

  private ensureModelUsage(modelId: string): FirebaseModelUsageRecord {
    if (!this.state.perModelUsage[modelId]) {
      this.state.perModelUsage[modelId] = {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        errors: 0,
        quotaErrors: 0,
        lastUsedAt: null,
      };
    }
    return this.state.perModelUsage[modelId];
  }

  private recordUsage(modelId: string, inputTokens: number, outputTokens: number): void {
    this.rollDailyQuotaIfNeeded();
    this.state.quota.requestsToday += 1;
    this.state.quota.requestsTotal += 1;
    this.state.quota.inputTokensToday += inputTokens;
    this.state.quota.outputTokensToday += outputTokens;
    this.state.quota.inputTokensTotal += inputTokens;
    this.state.quota.outputTokensTotal += outputTokens;

    const usage = this.ensureModelUsage(modelId);
    usage.requests += 1;
    usage.inputTokens += inputTokens;
    usage.outputTokens += outputTokens;
    usage.lastUsedAt = Date.now();

    if (this.state.quota.requestsToday >= this.state.dailyRequestCap) {
      this.state.quota.quotaExhausted = true;
      this.state.quota.lastExhaustedAt = Date.now();
      this.state.quota.quotaMessage = `Soft daily safety cap reached (${this.state.quota.requestsToday}/${this.state.dailyRequestCap} requests today). Requests stopped to protect your free-tier quota.`;
      this.state.connection = {
        status: 'quota_exhausted',
        message: this.state.quota.quotaMessage,
        checkedAt: Date.now(),
      };
    }
  }

  private enforceFreeAndQuotaGuards(modelId: string): FirebaseAiModelDef {
    this.rollDailyQuotaIfNeeded();
    const def = getFirebaseModelDef(modelId);
    if (!def) {
      throw Object.assign(new Error(`Unknown Firebase AI Logic model "${modelId}". Only verified official models are allowed.`), {
        httpStatus: 400,
        kind: 'unavailable',
      });
    }
    if (this.state.freeOnlyMode && (def.billingRequired || def.freeTierStatus === 'paid_only')) {
      throw Object.assign(
        new Error(`Model "${def.id}" requires paid billing and is blocked in Spark Free-Only mode.`),
        { httpStatus: 403, kind: 'paid_required' },
      );
    }
    if (this.state.quota.quotaExhausted || this.state.quota.requestsToday >= this.state.dailyRequestCap) {
      const msg =
        this.state.quota.quotaMessage ||
        `Firebase Gemini daily quota limit reached (${this.state.quota.requestsToday}/${this.state.dailyRequestCap}). Requests stopped until reset (midnight Pacific).`;
      this.state.quota.quotaExhausted = true;
      this.state.quota.quotaMessage = msg;
      this.saveState();
      throw Object.assign(new Error(msg), { httpStatus: 429, kind: 'quota_exhausted' });
    }
    return def;
  }

  private async runModelCall(params: {
    modelId: string;
    prompt: string;
    history?: Content[];
    systemInstruction?: string;
    thinkingLevel?: FirebaseAiThinkingLevel;
    skipThinkingConfig?: boolean;
    stream: boolean;
    onChunk?: (delta: string) => void;
    abortSignal?: AbortSignal;
  }): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
    const resolvedThinking = params.skipThinkingConfig
      ? undefined
      : normalizeFirebaseThinkingLevel(params.modelId, params.thinkingLevel);
    const systemText = (params.systemInstruction ?? this.state.systemInstruction ?? '').trim();

    if (this.customRunner) {
      return this.customRunner.generate({
        modelId: params.modelId,
        prompt: params.prompt,
        history: params.history || [],
        systemInstruction: systemText,
        thinkingLevel: resolvedThinking,
        stream: params.stream,
        onChunk: params.onChunk,
      });
    }

    const ai = this.getAiClient();
    const cacheKey = `${params.modelId}|${resolvedThinking || 'none'}|${systemText}`;
    let model = this.modelCache.get(cacheKey);
    if (!model) {
      const generationConfig: Record<string, any> = {};
      if (resolvedThinking) {
        generationConfig.thinkingConfig = { thinkingLevel: resolvedThinking.toUpperCase() };
      }
      model = getGenerativeModel(ai, {
        model: params.modelId,
        ...(systemText ? { systemInstruction: systemText } : {}),
        ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
      });
      if (this.modelCache.size > 24) this.modelCache.clear();
      this.modelCache.set(cacheKey, model);
    }

    if (params.history && params.history.length > 0) {
      const chat = model.startChat({ history: params.history });
      if (params.stream) {
        const result = await chat.sendMessageStream(params.prompt);
        let fullText = '';
        for await (const chunk of result.stream) {
          if (params.abortSignal?.aborted) break;
          const piece = typeof chunk.text === 'function' ? chunk.text() : '';
          if (piece) {
            fullText += piece;
            params.onChunk?.(piece);
          }
        }
        const finalResp = await result.response;
        const usage = finalResp.usageMetadata;
        return {
          text: fullText || (typeof finalResp.text === 'function' ? finalResp.text() : ''),
          inputTokens: Number(usage?.promptTokenCount || 0),
          outputTokens: Number(usage?.candidatesTokenCount || 0),
        };
      } else {
        const result = await chat.sendMessage(params.prompt);
        const usage = result.response.usageMetadata;
        return {
          text: typeof result.response.text === 'function' ? result.response.text() : '',
          inputTokens: Number(usage?.promptTokenCount || 0),
          outputTokens: Number(usage?.candidatesTokenCount || 0),
        };
      }
    }

    if (params.stream) {
      const result = await model.generateContentStream(params.prompt);
      let fullText = '';
      for await (const chunk of result.stream) {
        if (params.abortSignal?.aborted) break;
        const piece = typeof chunk.text === 'function' ? chunk.text() : '';
        if (piece) {
          fullText += piece;
          params.onChunk?.(piece);
        }
      }
      const finalResp = await result.response;
      const usage = finalResp.usageMetadata;
      return {
        text: fullText || (typeof finalResp.text === 'function' ? finalResp.text() : ''),
        inputTokens: Number(usage?.promptTokenCount || 0),
        outputTokens: Number(usage?.candidatesTokenCount || 0),
      };
    }

    const result = await model.generateContent(params.prompt);
    const usage = result.response.usageMetadata;
    return {
      text: typeof result.response.text === 'function' ? result.response.text() : '',
      inputTokens: Number(usage?.promptTokenCount || 0),
      outputTokens: Number(usage?.candidatesTokenCount || 0),
    };
  }

  getStatus() {
    this.rollDailyQuotaIfNeeded();
    const projectId = this.config?.projectId || '';
    const models = FIREBASE_AI_MODELS.map((m) => {
      const test = this.state.modelTests[m.id] || null;
      const usage = this.state.perModelUsage[m.id] || {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        errors: 0,
        quotaErrors: 0,
        lastUsedAt: null,
      };
      return {
        ...m,
        selectable: !m.billingRequired && m.freeTierStatus !== 'paid_only' && m.supportsTextChat,
        testStatus: test ? test.status : 'untested',
        test,
        usage,
      };
    });

    return {
      provider: 'firebase-gemini',
      label: 'Firebase Gemini (AI Logic)',
      backend: 'GoogleAIBackend (Gemini Developer API)',
      configured: Boolean(this.config),
      configSource: this.configSource,
      project: this.config
        ? {
            projectId: this.config.projectId,
            authDomain: this.config.authDomain || '',
            storageBucket: this.config.storageBucket || '',
            appIdMasked:
              this.config.appId.length > 14
                ? `${this.config.appId.slice(0, 10)}…${this.config.appId.slice(-6)}`
                : this.config.appId,
            consoleAiLogicUrl: `https://console.firebase.google.com/project/${this.config.projectId}/ailogic`,
          }
        : null,
      useAsBackup: this.state.useAsBackup,
      freeOnlyMode: this.state.freeOnlyMode,
      selectedModel: this.state.selectedModel,
      thinkingLevel: normalizeFirebaseThinkingLevel(this.state.selectedModel, this.state.thinkingLevel) || 'low',
      systemInstruction: this.state.systemInstruction,
      dailyRequestCap: this.state.dailyRequestCap,
      lastResetDatePT: this.state.lastResetDatePT,
      quota: {
        ...this.state.quota,
        remainingToday: Math.max(0, this.state.dailyRequestCap - this.state.quota.requestsToday),
      },
      connection: this.state.connection,
      models,
      chatHistory: this.state.chatHistory.slice(-60),
      recentErrors: this.state.recentErrors.slice(0, 15),
    };
  }

  updateSettings(patch: {
    useAsBackup?: unknown;
    selectedModel?: unknown;
    thinkingLevel?: unknown;
    dailyRequestCap?: unknown;
    systemInstruction?: unknown;
  }) {
    if (typeof patch.useAsBackup === 'boolean') {
      this.state.useAsBackup = patch.useAsBackup;
    }

    if (typeof patch.selectedModel === 'string' && patch.selectedModel.trim()) {
      const id = patch.selectedModel.trim();
      const def = getFirebaseModelDef(id);
      if (!def) {
        throw Object.assign(new Error(`Unknown Firebase AI Logic model "${id}".`), { httpStatus: 400 });
      }
      if (this.state.freeOnlyMode && (def.billingRequired || def.freeTierStatus === 'paid_only')) {
        throw Object.assign(
          new Error(`"${def.displayName}" requires paid billing and cannot be selected in Spark Free-Only mode.`),
          { httpStatus: 403 },
        );
      }
      if (!def.supportsTextChat) {
        throw Object.assign(
          new Error(`"${def.displayName}" is not a text chat model.`),
          { httpStatus: 400 },
        );
      }
      this.state.selectedModel = def.id;
      const adjustedThinking = normalizeFirebaseThinkingLevel(def.id, this.state.thinkingLevel);
      if (adjustedThinking) this.state.thinkingLevel = adjustedThinking;
    }

    if (typeof patch.thinkingLevel === 'string' && patch.thinkingLevel.trim()) {
      const normalized = normalizeFirebaseThinkingLevel(this.state.selectedModel, patch.thinkingLevel);
      if (normalized) this.state.thinkingLevel = normalized;
    }

    if (patch.dailyRequestCap !== undefined) {
      const cap = Math.floor(Number(patch.dailyRequestCap));
      if (Number.isFinite(cap) && cap >= 1 && cap <= 10000) {
        this.state.dailyRequestCap = cap;
        if (this.state.quota.requestsToday < cap && this.state.quota.quotaExhausted && this.state.quota.quotaMessage.includes('Soft daily safety cap')) {
          this.state.quota.quotaExhausted = false;
          this.state.quota.quotaMessage = '';
        }
      }
    }

    if (typeof patch.systemInstruction === 'string') {
      this.state.systemInstruction = patch.systemInstruction.trim().slice(0, 4000);
    }

    this.saveState();
    return this.getStatus();
  }

  async testModel(modelId: string): Promise<FirebaseModelTestRecord & { modelId: string; consoleUrl?: string }> {
    const def = getFirebaseModelDef(modelId);
    if (!def) {
      throw Object.assign(new Error(`Unknown Firebase AI Logic model "${modelId}".`), { httpStatus: 400 });
    }
    if (this.state.freeOnlyMode && (def.billingRequired || def.freeTierStatus === 'paid_only')) {
      const rec: FirebaseModelTestRecord = {
        status: 'paid_required',
        testedAt: Date.now(),
        httpStatus: null,
        errorCode: 'paid_only_blocked',
        errorMessage: 'Blocked by Spark Free-Only guard: official Firebase AI Logic docs mark this model as billing required.',
      };
      this.state.modelTests[modelId] = rec;
      this.saveState();
      return { modelId, ...rec };
    }

    if (!this.config) {
      const rec: FirebaseModelTestRecord = {
        status: 'error',
        testedAt: Date.now(),
        errorCode: 'not_configured',
        errorMessage: 'firebase-applet-config.json is missing or invalid.',
      };
      this.state.modelTests[modelId] = rec;
      this.saveState();
      return { modelId, ...rec };
    }

    const started = Date.now();
    try {
      const timeoutMs = 15_000;
      const result = await Promise.race([
        this.runModelCall({
          modelId: def.id,
          prompt: 'Reply with OK',
          systemInstruction: 'Respond concisely with OK.',
          skipThinkingConfig: true,
          stream: false,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(Object.assign(new Error(`Model "${def.id}" timed out after ${timeoutMs / 1000}s (model may be overloaded on free tier).`), { customErrorData: { status: 504 } })),
            timeoutMs,
          ),
        ),
      ]);
      const latencyMs = Date.now() - started;
      this.recordUsage(def.id, result.inputTokens, result.outputTokens);
      const rec: FirebaseModelTestRecord = {
        status: 'working',
        testedAt: Date.now(),
        latencyMs,
        httpStatus: 200,
        errorCode: null,
        errorMessage: null,
        sampleReply: result.text.trim().slice(0, 80),
      };
      this.state.modelTests[def.id] = rec;
      this.state.connection = {
        status: 'ready',
        message: `Connected via Firebase AI Logic (${def.id} responded in ${latencyMs}ms).`,
        checkedAt: Date.now(),
      };
      this.saveState();
      return { modelId: def.id, ...rec };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const classified = classifyFirebaseAiError(err, this.config.projectId);
      this.recordError(def.id, classified);
      const rec: FirebaseModelTestRecord = {
        status: classified.kind,
        testedAt: Date.now(),
        latencyMs,
        httpStatus: classified.httpStatus,
        errorCode: classified.code,
        errorMessage: classified.message,
        sampleReply: null,
      };
      this.state.modelTests[def.id] = rec;
      this.saveState();
      return { modelId: def.id, consoleUrl: classified.consoleUrl, ...rec };
    }
  }

  async testAllEligibleModels() {
    const eligible = FIREBASE_AI_MODELS.filter(
      (m) => !m.billingRequired && m.freeTierStatus !== 'paid_only' && m.supportsTextChat,
    );
    const results = [];
    for (const model of eligible) {
      const res = await this.testModel(model.id);
      results.push(res);
    }
    return {
      results,
      status: this.getStatus(),
    };
  }

  async chat(params: {
    prompt: string;
    modelId?: string;
    thinkingLevel?: string;
    history?: Array<{ role: 'user' | 'model'; content: string }>;
    persistHistory?: boolean;
    stream?: boolean;
    onChunk?: (delta: string) => void;
    abortSignal?: AbortSignal;
  }): Promise<{
    reply: string;
    modelId: string;
    latencyMs: number;
    usage: { inputTokens: number; outputTokens: number };
    status: ReturnType<FirebaseAiLogicService['getStatus']>;
  }> {
    const prompt = String(params.prompt || '').trim();
    if (!prompt) {
      throw Object.assign(new Error('Prompt cannot be empty.'), { httpStatus: 400 });
    }
    const modelId = String(params.modelId || this.state.selectedModel || DEFAULT_FIREBASE_MODEL_ID).trim();
    const def = this.enforceFreeAndQuotaGuards(modelId);
    const resolvedThinking = normalizeFirebaseThinkingLevel(def.id, params.thinkingLevel || this.state.thinkingLevel);

    const historySource = Array.isArray(params.history)
      ? params.history.slice(-16)
      : this.state.chatHistory.slice(-16);
    const normalizedTurns: Array<{ role: 'user' | 'model'; text: string }> = [];
    for (const m of historySource) {
      if (!m || typeof m.content !== 'string') continue;
      const text = m.content.trim();
      if (!text) continue;
      const role: 'user' | 'model' = m.role === 'model' ? 'model' : 'user';
      if (normalizedTurns.length === 0 && role === 'model') continue;
      const prev = normalizedTurns[normalizedTurns.length - 1];
      if (prev && prev.role === role) {
        prev.text = `${prev.text}\n\n${text}`;
      } else {
        normalizedTurns.push({ role, text });
      }
    }
    while (normalizedTurns.length > 0 && normalizedTurns[normalizedTurns.length - 1].role === 'user') {
      normalizedTurns.pop();
    }
    const history: Content[] = normalizedTurns.map((t) => ({
      role: t.role,
      parts: [{ type: 'text', text: t.text }],
    }));
    const shouldPersistHistory = params.persistHistory !== false;

    const userMsg: FirebaseChatMessage = {
      id: `fb_u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      content: prompt,
      modelId: def.id,
      timestamp: Date.now(),
    };

    const started = Date.now();
    const executeOnce = async () => {
      const timeoutMs = 25_000;
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          this.runModelCall({
            modelId: def.id,
            prompt,
            history,
            systemInstruction: this.state.systemInstruction,
            thinkingLevel: resolvedThinking,
            stream: Boolean(params.stream),
            onChunk: params.onChunk,
            abortSignal: params.abortSignal,
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  Object.assign(
                    new Error(
                      `Model "${def.id}" did not respond within ${timeoutMs / 1000}s on the free tier. Try a faster verified model such as gemini-3.1-flash-lite-preview or gemini-3.5-flash-lite.`,
                    ),
                    { customErrorData: { status: 504 } },
                  ),
                ),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    try {
      let result: { text: string; inputTokens: number; outputTokens: number };
      let emittedAnyChunk = false;
      const wrappedParamsOnChunk = params.onChunk;
      const origOnChunk = params.onChunk;
      if (origOnChunk) {
        params.onChunk = (delta: string) => {
          emittedAnyChunk = true;
          origOnChunk(delta);
        };
      }
      try {
        result = await executeOnce();
      } catch (firstErr: any) {
        const msg = String(firstErr?.message || '');
        const status = Number(firstErr?.customErrorData?.status || 0);
        const isTransient =
          !emittedAnyChunk &&
          !params.abortSignal?.aborted &&
          (status === 500 || status === 503 || /\[(?:500|503)\b|internal error|overloaded|unavailable/i.test(msg));
        if (!isTransient) throw firstErr;
        await new Promise((r) => setTimeout(r, 500));
        result = await executeOnce();
      } finally {
        params.onChunk = wrappedParamsOnChunk;
      }

      const latencyMs = Date.now() - started;
      this.recordUsage(def.id, result.inputTokens, result.outputTokens);
      this.state.modelTests[def.id] = {
        status: 'working',
        testedAt: Date.now(),
        latencyMs,
        httpStatus: 200,
        errorCode: null,
        errorMessage: null,
        sampleReply: result.text.trim().slice(0, 80),
      };
      this.state.connection = {
        status: this.state.quota.quotaExhausted ? 'quota_exhausted' : 'ready',
        message: this.state.quota.quotaExhausted
          ? this.state.quota.quotaMessage
          : `Connected via Firebase AI Logic (${def.id} · ${latencyMs}ms).`,
        checkedAt: Date.now(),
      };

      if (shouldPersistHistory) {
        const botMsg: FirebaseChatMessage = {
          id: `fb_m_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          role: 'model',
          content: result.text,
          modelId: def.id,
          timestamp: Date.now(),
          usage: {
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens,
          },
        };
        this.state.chatHistory.push(userMsg, botMsg);
        if (this.state.chatHistory.length > 100) {
          this.state.chatHistory.splice(0, this.state.chatHistory.length - 100);
        }
      }
      this.saveState();

      return {
        reply: result.text,
        modelId: def.id,
        latencyMs,
        usage: {
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
        },
        status: this.getStatus(),
      };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const classified = classifyFirebaseAiError(err, this.config?.projectId || '');
      this.recordError(def.id, classified);
      this.state.modelTests[def.id] = {
        status: classified.kind,
        testedAt: Date.now(),
        latencyMs,
        httpStatus: classified.httpStatus,
        errorCode: classified.code,
        errorMessage: classified.message,
      };
      this.saveState();
      throw Object.assign(new Error(classified.message), {
        httpStatus: classified.httpStatus || 502,
        kind: classified.kind,
        consoleUrl: classified.consoleUrl,
      });
    }
  }

  resetQuotaCounter() {
    this.state.lastResetDatePT = getPacificDateKey();
    this.state.quota.requestsToday = 0;
    this.state.quota.inputTokensToday = 0;
    this.state.quota.outputTokensToday = 0;
    this.state.quota.quotaExhausted = false;
    this.state.quota.quotaMessage = '';
    if (this.state.connection.status === 'quota_exhausted') {
      this.state.connection = {
        status: 'untested',
        message: 'Quota counter reset. Test a model to verify live availability.',
        checkedAt: Date.now(),
      };
    }
    this.saveState();
    return this.getStatus();
  }

  clearChatHistory() {
    this.state.chatHistory = [];
    this.saveState();
    return this.getStatus();
  }
}

export const firebaseAiService = new FirebaseAiLogicService();
