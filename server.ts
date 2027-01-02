import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import http from 'node:http';
import path from 'path';
import express, { type Request, type Response } from 'express';
import QRCode from 'qrcode';
import {
  buildCapabilitiesOverview,
  buildKnowledgeGraph,
  buildKnowledgeTree,
  buildProviderOverview,
  collectReachableUrls,
  createInitialStore,
  isReachablePairingUrl,
  type DeviceRecord,
  type SchedulerRunRecord,
  type SessionRecord,
} from './server/store.ts';
import {
  checkRateLimit,
  clearFailedAttempts,
  clearSessionCookie,
  createWebSessionToken,
  extractBearerToken,
  extractSessionToken,
  getClientKey,
  hashOpaqueToken,
  hashPassword,
  recordFailedAttempt,
  setSessionCookie,
  verifyPassword,
} from './server/auth.ts';
import {
  DEFAULT_CHAT_FALLBACK_CHAIN,
  DEFAULT_GEMINI_MODEL,
  dedupeGeminiTools,
  discoverGeminiCapabilities,
  filterCleanGeminiHistory,
  formatGeminiError,
  GEMINI_ALL_MODEL_DEFS,
  GEMINI_CHAT_MODELS,
  getCachedGeminiCapabilities,
  getSelectableChatModels,
  getDefaultFastThinkingLevel,
  isGeminiConfigured,
  normalizeGeminiModel,
  optimizePromptText,
  runGeminiWithFallback,
  synthesizeGeminiSpeech,
  transcribeGeminiAudio,
} from './server/gemini.ts';
import {
  buildMachineSpeedMcpDoctrine,
  callMcpTool,
  ensureMcpServerReady,
  executeFastTypeAndSend,
  getFastAndroidMacroTools,
  getPermanentlyAttachedMcpServers,
  isAllowedMcpUrl,
  mergeMcpServerList,
  probeMcpServer,
  reconnectMcpServers,
  resolveIncomingMcpAuth,
  sanitizeServerForClient,
  selectRelevantMcpTools,
  toGeminiFunctionTools,
  type McpServerConfig,
} from './server/mcp.ts';
import {
  ContinuousTaskManager,
  getAutonomousMetaTools,
  normalizeContinuousParams,
  popNextChatPush,
} from './server/continuous.ts';
import {
  bindSessionToModelAgent,
  detectSensitiveAndroidAction,
  findMcpToolSchema,
  getExecutionFeed,
  LoopGuard,
  recordExecutionStep,
  recordModelInvocation,
  serializeModelAgents,
  validateMcpToolArguments,
} from './server/orchestrator.ts';
import { runMcpDiagnostics, runMultiModelMcpDiagnostics } from './server/diagnostics.ts';
import { loadPersistedState, schedulePersist } from './server/persistence.ts';
import { renderConsoleHtml, resolveSafePath } from './server/template.ts';
import {
  DEFAULT_CAPSULE_SETTINGS,
  EXECUTION_SPEED_PROFILES,
  getExecutionSpeedProfile,
  normalizeExecutionSpeed,
  sanitizeCapsuleSettings,
} from './server/speed.ts';
import { buildZipFromDirectory } from './server/zip.ts';
import { CallingManager, parseCallingCommand } from './server/telephony/manager.ts';
import { TelephonyLiveBridgeHub } from './server/telephony/live-bridge.ts';
import {
  buildAnswerWebhookXml,
  getTelephonyAdapter,
  normalizePhoneE164,
  verifyWebhookSignature,
} from './server/telephony/providers.ts';
import type { CallRecord, CallWorkflow, TelephonyProviderId } from './server/telephony/types.ts';
import { createFirebaseGeminiRouter } from './server/firebase-ai/routes.ts';
import { firebaseAiService } from './server/firebase-ai/service.ts';
import { getFirebaseModelDef, isFirebaseModelFreeEligible } from './server/firebase-ai/registry.ts';

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const WEB_ROOT = path.resolve(process.cwd(), 'cowagent-web');
const STATIC_ROOT = path.join(WEB_ROOT, 'static');
const PUBLIC_ROOT = path.resolve(process.cwd(), 'public');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

const state = createInitialStore();
loadPersistedState(state);

let liveBridgeHub: TelephonyLiveBridgeHub;
const callingManager = new CallingManager({
  onEvent: (event, payload) => {
    liveBridgeHub?.broadcastControl(event, payload);
  },
});
liveBridgeHub = new TelephonyLiveBridgeHub(callingManager);
callingManager.pruneExpiredTranscripts();

function getRequestOrigin(req: Request): string {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

function authenticateToken(rawToken: string): { kind: 'session' | 'device'; device?: DeviceRecord; sessionId?: string } | null {
  const token = String(rawToken || '').trim();
  if (!token) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const digest = hashOpaqueToken(token);

  const sess = state.webSessions.find((s) => s.token_hash === digest && s.expires_at > nowSec);
  if (sess) {
    const dev = state.devices.find((d) => d.id === sess.device_id);
    if (dev) {
      dev.last_seen_at = nowSec;
      dev.online = true;
    }
    return { kind: 'session', device: dev, sessionId: sess.id };
  }

  const dev = state.devices.find(
    (d) => (d.token_hash && d.token_hash === digest) || (d.token && d.token === token),
  );
  if (dev) {
    dev.last_seen_at = nowSec;
    dev.online = true;
    return { kind: 'device', device: dev };
  }
  return null;
}

function isAuthRequired(): boolean {
  return Boolean(state.webPasswordHash && state.webPasswordHash.trim().length > 0);
}

// Scoped CORS for remote CowAgent console discovery, pairing, and Bearer-authenticated calls
app.use((req, res, next) => {
  const reqOrigin = String(req.headers.origin || '').trim();
  const isOpenCorsPath =
    req.path === '/.well-known/cowagent' ||
    req.path === '/api/health' ||
    req.path === '/auth/pair' ||
    req.path === '/auth/check' ||
    req.path === '/auth/login' ||
    req.path === '/auth/logout';
  const hasBearer = Boolean(extractBearerToken(req));
  if (req.method === 'OPTIONS' || isOpenCorsPath || (reqOrigin && hasBearer)) {
    res.setHeader('Access-Control-Allow-Origin', reqOrigin || '*');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Last-Event-ID');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

const PUBLIC_API_EXEMPT = new Set([
  '/api/health',
  '/api/firebase-config',
  '/.well-known/cowagent',
  '/auth/check',
  '/auth/login',
  '/auth/logout',
  '/auth/pair',
  '/api/companion/download',
  '/instance-sw.js',
]);

app.use((req, res, next) => {
  const p = req.path;
  const isProtected =
    p.startsWith('/api/') ||
    p === '/config' ||
    p === '/message' ||
    p === '/stream' ||
    p === '/cancel' ||
    p === '/poll' ||
    p === '/upload';
  if (!isProtected || PUBLIC_API_EXEMPT.has(p)) {
    return next();
  }
  if (!isAuthRequired()) {
    return next();
  }
  const token = extractSessionToken(req);
  const authResult = authenticateToken(token);
  if (!authResult) {
    return res.status(401).json({
      status: 'error',
      auth_required: true,
      authenticated: false,
      error: 'unauthorized',
      message: 'Authentication required',
    });
  }
  (req as any).auth = authResult;
  next();
});

const logSubscribers = new Set<Response>();
const pendingChatPushes = new Map<string, Array<{ seq: number; role: string; content: string; timestamp: number; request_id?: string; speaker_agent_id?: string; speaker_agent_name?: string }>>();
const generatedAudioClips = new Map<string, { buffer: Buffer; mimeType: string }>();

interface ActiveStream {
  requestId: string;
  events: Array<{ seq: number; type: string; [key: string]: any }>;
  nextSeq: number;
  done: boolean;
  cancelled: boolean;
  abortController: AbortController;
  subscribers: Set<Response>;
  createdAt: number;
}

const activeStreams = new Map<string, ActiveStream>();

const continuousManager = new ContinuousTaskManager({
  state,
  pushLog: (level, message) => pushLog(level, message),
  persist: () => schedulePersist(state),
  pushChatNote: (sessionId, agentId, agentName, text, taskId) => {
    const sess = state.sessions.get(sessionId);
    const nowSec = Math.floor(Date.now() / 1000);
    const seq = state.nextSeq++;
    const reqId = `task_push_${taskId}_${nowSec}`;
    if (sess) {
      sess.messages.push({
        seq,
        role: 'assistant',
        content: text,
        timestamp: nowSec,
        speaker_agent_id: agentId,
        speaker_agent_name: agentName,
      });
      sess.message_count = sess.messages.length;
      sess.updated_at = nowSec;
    }
    const queue = pendingChatPushes.get(sessionId) || [];
    queue.push({
      seq,
      role: 'assistant',
      content: text,
      timestamp: nowSec,
      request_id: reqId,
      speaker_agent_id: agentId,
      speaker_agent_name: agentName,
    });
    pendingChatPushes.set(sessionId, queue);
    schedulePersist(state);
  },
});

function pushLog(level: 'INFO' | 'WARN' | 'ERROR', message: string) {
  const tag = level === 'WARN' ? 'WARNING' : level;
  const line = `[${new Date().toISOString()}] [${tag}] ${message}`;
  state.logs.push(line);
  if (state.logs.length > 500) {
    state.logs.splice(0, state.logs.length - 500);
  }
  const payload = `data: ${JSON.stringify({ type: 'line', content: line + '\n', level: tag, timestamp: Date.now() / 1000 })}\n\n`;
  for (const res of logSubscribers) {
    try {
      res.write(payload);
    } catch {
      logSubscribers.delete(res);
    }
  }
}

function emitStreamEvent(stream: ActiveStream, event: { type: string; [key: string]: any }) {
  const item = { ...event, seq: stream.nextSeq++ };
  stream.events.push(item);
  const encoded = `data: ${JSON.stringify(item)}\n\n`;
  for (const res of stream.subscribers) {
    try {
      res.write(encoded);
    } catch {
      stream.subscribers.delete(res);
    }
  }
}

function getOrCreateSession(sessionId: string, agentId = state.defaultAgentId): SessionRecord {
  let sess = state.sessions.get(sessionId);
  if (!sess) {
    const now = Math.floor(Date.now() / 1000);
    sess = {
      session_id: sessionId,
      agent_id: agentId || state.defaultAgentId,
      title: 'New Chat',
      pinned: false,
      project_id: state.activeProjectId,
      created_at: now,
      updated_at: now,
      message_count: 0,
      preview: '',
      messages: [],
      settings: {
        enable_thinking: Boolean(state.config.enable_thinking),
        reasoning_effort: String(state.config.reasoning_effort || 'medium'),
      },
    };
    state.sessions.set(sessionId, sess);
  }
  return sess;
}

function findAgent(agentId?: string) {
  if (!agentId) return state.agents[0];
  return state.agents.find((a) => a.id === agentId) || state.agents[0];
}

// ---------------------------------------------------------------------------
// Health, Version & Auth
// ---------------------------------------------------------------------------

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: 'ok', repo: state.repo });
});

app.get('/api/version', (_req, res) => {
  res.json({
    version: state.version,
    install_kind: 'git',
    update_supported: false,
    unsupported_reason: 'Preview runtime',
    platform: process.platform,
    manage_url: '',
  });
});

app.get('/api/firebase-config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const content = fs.readFileSync(cfgPath, 'utf8');
      return res.json({ status: 'success', config: JSON.parse(content) });
    } catch {}
  }
  res.json({ status: 'success', config: null });
});

app.post('/api/update/check', (_req, res) => {
  res.json({
    status: 'success',
    up_to_date: true,
    current: state.version,
    install_kind: 'git',
    update_supported: false,
    unsupported_reason: 'Preview runtime',
  });
});

app.post('/api/update/start', (_req, res) => {
  res.json({ status: 'error', message: 'Updates are disabled in this preview runtime.' });
});

app.get('/api/update/status', (_req, res) => {
  res.json({ status: 'idle' });
});

app.get('/auth/check', (req, res) => {
  const required = isAuthRequired();
  const token = extractSessionToken(req);
  const authInfo = token ? authenticateToken(token) : null;
  const authenticated = !required || Boolean(authInfo);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    status: 'success',
    auth_required: required,
    authenticated,
    has_password: required,
    username: state.webUsername || 'Admin',
    current_device_id: authInfo?.device?.id || '',
  });
});

app.post('/auth/login', (req, res) => {
  const clientIp = getClientKey(req);
  const bucket = `login:${clientIp}`;
  const lockState = checkRateLimit(bucket, 5);
  if (lockState.locked) {
    return res.status(429).json({
      status: 'error',
      reason: 'locked',
      retry_after: lockState.retryAfter,
      message: 'Too many login attempts. Please try again later.',
    });
  }

  if (!isAuthRequired()) {
    return res.json({ status: 'success', auth_required: false, authenticated: true });
  }

  const pwd = String(req.body?.password || '');
  if (!pwd || !verifyPassword(pwd, state.webPasswordHash)) {
    const failed = recordFailedAttempt(bucket, 5);
    if (failed.locked) {
      return res.status(429).json({
        status: 'error',
        reason: 'locked',
        retry_after: failed.retryAfter,
        message: 'Too many failed attempts.',
      });
    }
    return res.status(401).json({
      status: 'error',
      reason: 'invalid_password',
      message: 'Wrong password',
    });
  }

  clearFailedAttempts(bucket);
  const nowSec = Math.floor(Date.now() / 1000);
  const ua = String(req.headers['user-agent'] || '');
  const browserLabel = /Mobile|Android|iPhone/i.test(ua) ? 'Mobile Browser' : 'Web Browser';
  const devId = `web_${crypto.randomBytes(5).toString('hex')}`;
  state.devices.push({
    id: devId,
    name: `${browserLabel} (${state.webUsername || 'Admin'})`,
    platform: 'web',
    via: 'password',
    origin: String(req.headers.origin || ''),
    last_ip: clientIp,
    online: true,
    created_at: nowSec,
    last_seen_at: nowSec,
  });

  const { rawToken, record } = createWebSessionToken(devId);
  state.webSessions.push(record);
  if (state.webSessions.length > 50) {
    state.webSessions.splice(0, state.webSessions.length - 50);
  }
  setSessionCookie(req, res, rawToken);
  schedulePersist(state);
  pushLog('INFO', `Console login succeeded from ${clientIp}`);

  res.json({
    status: 'success',
    authenticated: true,
    session_token: rawToken,
    username: state.webUsername || 'Admin',
  });
});

app.post('/auth/logout', (req, res) => {
  const token = extractSessionToken(req);
  if (token) {
    const digest = hashOpaqueToken(token);
    const sess = state.webSessions.find((s) => s.token_hash === digest);
    if (sess) {
      const dev = state.devices.find((d) => d.id === sess.device_id);
      if (dev) dev.online = false;
      state.webSessions = state.webSessions.filter((s) => s.token_hash !== digest);
    }
    const devTokenMatch = state.devices.find(
      (d) => (d.token_hash && d.token_hash === digest) || (d.token && d.token === token),
    );
    if (devTokenMatch && devTokenMatch.id !== state.deviceSelf.id) {
      state.devices = state.devices.filter((d) => d.id !== devTokenMatch.id);
    }
    schedulePersist(state);
  }
  clearSessionCookie(req, res);
  res.json({ status: 'success' });
});

app.get('/.well-known/cowagent', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    type: 'instance',
    service: 'cowagent',
    cowagent: true,
    id: state.deviceSelf.id,
    name: state.deviceSelf.name,
    version: state.version,
    managed: state.deviceSelf.managed,
    repo: state.repo,
  });
});

// ---------------------------------------------------------------------------
// Config & Models
// ---------------------------------------------------------------------------

function buildCurrentCapabilities() {
  return buildCapabilitiesOverview(
    String(state.config.model || DEFAULT_GEMINI_MODEL),
    state.config.capabilities,
    {
      chatFallback: state.config.chat_fallback,
      ttsVoice: String(state.config.tts_voice || 'Kore'),
      voiceReplyMode: String(state.config.voice_reply_mode || 'off'),
    },
  );
}

app.get('/config', (_req, res) => {
  const geminiReady = isGeminiConfigured();
  const providerMap = Object.fromEntries(buildProviderOverview().map((p) => [p.id, p]));
  res.json({
    status: 'success',
    use_agent: true,
    task_enabled: true,
    title: 'CowAgent',
    device: state.deviceSelf,
    model: state.config.model,
    bot_type: state.config.bot_type,
    use_linkai: Boolean(state.config.use_linkai),
    channel_type: 'web',
    agent_max_context_tokens: state.config.agent_max_context_tokens,
    agent_max_context_turns: state.config.agent_max_context_turns,
    agent_max_steps: state.config.agent_max_steps,
    enable_thinking: state.config.enable_thinking,
    reasoning_effort: state.config.reasoning_effort,
    reasoning_effort_by_model: state.config.reasoning_effort_by_model,
    self_evolution_enabled: state.config.self_evolution_enabled,
    subagent_enabled: state.config.subagent_enabled,
    agent_permission_mode: state.config.agent_permission_mode || 'full-access',
    permission_modes: ['full-access', 'workspace-write', 'read-only'],
    cow_lang: state.config.cow_lang,
    has_password: isAuthRequired(),
    web_password_masked: isAuthRequired() ? '••••••••' : '',
    web_username: state.webUsername || 'Admin',
    can_reveal: false,
    is_desktop: false,
    api_bases: {},
    api_keys: geminiReady ? { gemini_api_key: true } : {},
    api_keys_masked: geminiReady ? { gemini_api_key: 'Configured (server)' } : {},
    providers: providerMap,
    recommended_models: [...GEMINI_CHAT_MODELS],
    mcp_power_source: (() => {
      const primary = state.mcpServers.find((s) => s.isEnvManaged || s.permanentlyAttached) || state.mcpServers[0];
      return {
        attached: Boolean(primary && !primary.disabled),
        name: primary?.name || '',
        status: primary?.status || 'offline',
        tool_count: primary?.tools.length || 0,
      };
    })(),
  });
});

app.post('/config', (req, res) => {
  const raw = req.body || {};
  const updates =
    raw.updates && typeof raw.updates === 'object' && !Array.isArray(raw.updates)
      ? raw.updates
      : raw;
  const allowed = [
    'cow_lang',
    'model',
    'bot_type',
    'use_linkai',
    'enable_thinking',
    'reasoning_effort',
    'agent_max_context_tokens',
    'agent_max_context_turns',
    'agent_max_steps',
    'self_evolution_enabled',
    'subagent_enabled',
    'agent_permission_mode',
  ];
  for (const key of allowed) {
    if (key in updates && updates[key] !== undefined) {
      state.config[key] = updates[key];
    }
  }
  if (updates.reasoning_effort_by_model && typeof updates.reasoning_effort_by_model === 'object') {
    state.config.reasoning_effort_by_model = {
      ...(state.config.reasoning_effort_by_model || {}),
      ...updates.reasoning_effort_by_model,
    };
  }
  if ('model' in updates && updates.model) {
    const normalized = normalizeGeminiModel(String(updates.model));
    state.config.model = normalized;
    state.config.capabilities = { ...(state.config.capabilities || {}), chat: normalized };
  }
  if (typeof updates.web_username === 'string' && updates.web_username.trim()) {
    state.webUsername = updates.web_username.trim().slice(0, 40);
  }

  let newSessionToken = '';
  let warning = '';
  if ('web_password' in updates) {
    const nextPwd = String(updates.web_password ?? '').trim();
    if (nextPwd) {
      if (nextPwd.length < 6) {
        return res.status(400).json({ status: 'error', message: 'Password must be at least 6 characters.' });
      }
      state.webPasswordHash = hashPassword(nextPwd);
      const { rawToken, record } = createWebSessionToken(state.deviceSelf.id);
      state.webSessions.push(record);
      newSessionToken = rawToken;
      setSessionCookie(req, res, rawToken);
      pushLog('INFO', 'Enabled console access password (scrypt hashed)');
    } else {
      state.webPasswordHash = '';
      state.webSessions = [];
      clearSessionCookie(req, res);
      const { publicUrl } = collectReachableUrls({
        appUrl: process.env.APP_URL,
        requestOrigin: resolveRequestOrigin(req),
        port: PORT,
      });
      if (publicUrl) {
        warning = 'password_cleared_with_public_host';
      }
      pushLog('INFO', 'Cleared console access password');
    }
  }
  schedulePersist(state);
  pushLog('INFO', `Updated console config: ${Object.keys(updates).join(', ')}`);
  res.json({
    status: 'success',
    config: state.config,
    has_password: isAuthRequired(),
    session_token: newSessionToken || undefined,
    warning: warning || undefined,
  });
});

app.get('/api/models', (_req, res) => {
  res.json({
    status: 'success',
    providers: buildProviderOverview(),
    capabilities: buildCurrentCapabilities(),
    discovered_capabilities: getCachedGeminiCapabilities(),
  });
});

app.get('/api/models/capabilities', async (req, res) => {
  const probe = req.query.probe === 'true' || req.query.probe === '1';
  const discovery = await discoverGeminiCapabilities({ force: probe, probe });
  res.json({
    status: 'success',
    ...discovery,
  });
});

app.post('/api/models/discover', async (req, res) => {
  const body = req.body || {};
  const probe = body.probe !== false;
  const models = Array.isArray(body.models) ? body.models.map(String) : undefined;
  const discovery = await discoverGeminiCapabilities({ force: true, probe, models });
  pushLog(
    'INFO',
    `Discovered Gemini capabilities (${discovery.api_listed_count} API-listed models, probe=${probe})`,
  );
  res.json({
    status: 'success',
    ...discovery,
  });
});

app.post('/api/models', async (req, res) => {
  const body = req.body || {};
  const action = String(body.action || '').trim();
  const cap = String(body.capability || '').trim();
  const nextModel = body.model ? normalizeGeminiModel(String(body.model)) : '';

  if (action === 'discover_models') {
    const discovery = await discoverGeminiCapabilities({
      force: true,
      probe: Boolean(body.probe),
      models: Array.isArray(body.models) ? body.models.map(String) : undefined,
    });
    return res.json({
      status: 'success',
      models: GEMINI_ALL_MODEL_DEFS,
      ...discovery,
    });
  }

  if (action === 'set_voice_reply_mode') {
    const mode = String(body.mode || 'off').trim();
    if (['off', 'voice_if_voice', 'always'].includes(mode)) {
      state.config.voice_reply_mode = mode;
      schedulePersist(state);
      pushLog('INFO', `Updated voice reply mode to ${mode}`);
    }
    return res.json({
      status: 'success',
      providers: buildProviderOverview(),
      capabilities: buildCurrentCapabilities(),
    });
  }

  if (action === 'set_capability' && cap === 'chat_fallback') {
    const enabled = Boolean(body.enabled);
    const rawChain = Array.isArray(body.chain) ? body.chain : [];
    const chain = rawChain
      .filter((l: any) => l && (l.provider || 'gemini') && l.model)
      .map((l: any) => ({
        provider: String(l.provider || 'gemini'),
        model: String(l.model),
      }));
    state.config.chat_fallback = {
      enabled,
      explicit_user_opt_in: true,
      chain: chain.length > 0 ? chain : [...DEFAULT_CHAT_FALLBACK_CHAIN],
    };
    schedulePersist(state);
    pushLog('INFO', `Updated chat fallback (${enabled ? 'enabled' : 'disabled'}, ${state.config.chat_fallback.chain.length} entries)`);
  } else if (action === 'set_capability' && cap) {
    if (nextModel) {
      state.config.capabilities = {
        ...(state.config.capabilities || {}),
        [cap]: nextModel,
      };
      if (cap === 'chat') {
        state.config.model = nextModel;
      }
      pushLog('INFO', `Updated ${cap} capability model to ${nextModel}`);
    } else if (cap !== 'chat' && (body.provider_id === '' || body.model === '')) {
      state.config.capabilities = {
        ...(state.config.capabilities || {}),
        [cap]: '',
      };
      pushLog('INFO', `Updated ${cap} capability mode to Auto / unset`);
    }
    if (cap === 'chat' && typeof body.reasoning_effort === 'string' && body.reasoning_effort) {
      const m = nextModel || String(state.config.model || DEFAULT_GEMINI_MODEL);
      state.config.reasoning_effort = body.reasoning_effort;
      state.config.reasoning_effort_by_model = {
        ...(state.config.reasoning_effort_by_model || {}),
        [`gemini:${m.toLowerCase()}`]: body.reasoning_effort,
      };
    }
    if (cap === 'tts' && typeof body.voice === 'string' && body.voice.trim()) {
      state.config.tts_voice = body.voice.trim();
    }
    schedulePersist(state);
  } else if (action === 'set_provider' || action === 'save_catalog') {
    pushLog('INFO', `Processed model provider action: ${action}`);
    schedulePersist(state);
  } else if (nextModel) {
    state.config.model = nextModel;
    state.config.capabilities = { ...(state.config.capabilities || {}), chat: nextModel };
    schedulePersist(state);
    pushLog('INFO', `Updated default chat model to ${nextModel}`);
  }

  res.json({
    status: 'success',
    providers: buildProviderOverview(),
    capabilities: buildCurrentCapabilities(),
  });
});

app.get('/api/external_api', (_req, res) => {
  res.json({ status: 'success', enabled: false, base_url: '', api_key_masked: '' });
});

app.post('/api/external_api', (_req, res) => {
  res.json({ status: 'success', enabled: false });
});

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

app.get('/api/agents', (_req, res) => {
  res.json({
    status: 'success',
    agents: state.agents.map((a) => ({
      ...a,
      core_file_names: Object.keys(a.core_files),
    })),
    default_agent_id: state.defaultAgentId,
    channel_instances: [],
    revision: state.rosterRevision,
    engines: false,
  });
});

app.post('/api/agents', (req, res) => {
  const body = req.body || {};
  const action = String(body.action || '');
  if (action === 'create') {
    const id = (String(body.id || body.name || `agent_${Date.now()}`))
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_');
    const agent = {
      id,
      name: String(body.name || id),
      description: String(body.description || 'Custom CowAgent teammate'),
      icon: String(body.icon || 'fa-robot'),
      color: String(body.color || '#6366f1'),
      avatar_rev: 1,
      is_default: false,
      enabled: true,
      model: normalizeGeminiModel(String(body.model || state.config.model || DEFAULT_GEMINI_MODEL)),
      skills: Array.isArray(body.skills) ? body.skills : [],
      engine: null,
      core_files: {
        'SOUL.md': `# ${body.name || id}\n\n${body.description || 'Helpful teammate agent.'}\n`,
      },
    };
    state.agents.push(agent);
    state.rosterRevision = `rev-${Date.now()}`;
    schedulePersist(state);
    pushLog('INFO', `Created agent: ${agent.name} (${agent.id})`);
    return res.json({ status: 'success', agent, agents: state.agents, revision: state.rosterRevision });
  }
  if (action === 'update') {
    const agent = state.agents.find((a) => a.id === body.id);
    if (!agent) return res.status(404).json({ status: 'error', message: 'Agent not found' });
    if (body.name) agent.name = String(body.name);
    if (body.description !== undefined) agent.description = String(body.description);
    if (body.color) agent.color = String(body.color);
    if (body.icon) agent.icon = String(body.icon);
    if (Array.isArray(body.skills)) agent.skills = body.skills;
    if (typeof body.enabled === 'boolean') agent.enabled = body.enabled;
    state.rosterRevision = `rev-${Date.now()}`;
    schedulePersist(state);
    return res.json({ status: 'success', agent, agents: state.agents, revision: state.rosterRevision });
  }
  if (action === 'delete') {
    if (body.id === state.defaultAgentId) {
      return res.json({ status: 'error', message: 'Cannot delete the default agent' });
    }
    state.agents = state.agents.filter((a) => a.id !== body.id);
    state.rosterRevision = `rev-${Date.now()}`;
    schedulePersist(state);
    return res.json({ status: 'success', agents: state.agents, revision: state.rosterRevision });
  }
  res.json({ status: 'success', agents: state.agents, revision: state.rosterRevision });
});

app.get('/api/agents/:id/files/:filename', (req, res) => {
  const agent = findAgent(req.params.id);
  const content = agent.core_files[req.params.filename] || '';
  res.json({ status: 'success', filename: req.params.filename, content });
});

app.post('/api/agents/:id/files/:filename', (req, res) => {
  const agent = findAgent(req.params.id);
  const content = String(req.body?.content ?? '');
  agent.core_files[req.params.filename] = content;
  pushLog('INFO', `Saved core file ${req.params.filename} for agent ${agent.id}`);
  res.json({ status: 'success', filename: req.params.filename, content });
});

app.put('/api/agents/:id/files/:filename', (req, res) => {
  const agent = findAgent(req.params.id);
  const content = String(req.body?.content ?? '');
  agent.core_files[req.params.filename] = content;
  res.json({ status: 'success', filename: req.params.filename, content });
});

// ---------------------------------------------------------------------------
// Chat Sessions, History & Live Streaming (/message + /stream)
// ---------------------------------------------------------------------------

app.get('/api/sessions', (req, res) => {
  const list = Array.from(state.sessions.values())
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at - a.updated_at)
    .map((s) => ({
      session_id: s.session_id,
      agent_id: s.agent_id,
      title: s.title,
      pinned: s.pinned,
      project_id: s.project_id,
      created_at: s.created_at,
      updated_at: s.updated_at,
      message_count: s.message_count,
      preview: s.preview,
    }));
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = Math.max(1, Math.min(100, Number(req.query.page_size || 30)));
  const start = (page - 1) * pageSize;
  res.json({
    status: 'success',
    sessions: list.slice(start, start + pageSize),
    total: list.length,
    page,
    page_size: pageSize,
    has_more: start + pageSize < list.length,
    group_mode: 'time',
    project_order: state.projects.map((p) => p.id),
  });
});

app.get('/api/running_sessions', (_req, res) => {
  res.json({ status: 'success', running: [] });
});

function buildSessionSettingsResponse(sess: SessionRecord) {
  const globalModel = normalizeGeminiModel(state.config.model || DEFAULT_GEMINI_MODEL);
  const rawPinnedModel = String(sess.settings.model || '').trim();
  const isFirebasePinned = rawPinnedModel.startsWith('firebase:');
  const firebaseRawId = isFirebasePinned ? rawPinnedModel.slice('firebase:'.length).trim() : '';
  const modelName = isFirebasePinned
    ? firebaseRawId
    : normalizeGeminiModel(rawPinnedModel || globalModel);
  const activeProvider = isFirebasePinned ? 'firebase-gemini' : 'gemini';
  const globalPerm = String(state.config.agent_permission_mode || 'full-access');
  const pinnedPerm =
    sess.settings.permission_mode && sess.settings.permission_mode !== 'default'
      ? sess.settings.permission_mode
      : '';
  const effectivePerm = pinnedPerm || globalPerm;
  const geminiLabels = Object.fromEntries(
    GEMINI_ALL_MODEL_DEFS.filter((m) => m.alias).map((m) => [
      m.name,
      m.alias!.split('—')[0].trim(),
    ]),
  );

  const firebaseModels = firebaseAiService.getSelectableMainChatModels();
  const firebaseLabels = Object.fromEntries(
    firebaseModels.map((m) => {
      const tier = m.freeTierStatus === 'preview' ? 'Preview' : 'Free';
      const speed =
        m.testStatus === 'working' && m.latencyMs !== null
          ? ` · ${(m.latencyMs / 1000).toFixed(1)}s`
          : m.testStatus === 'working'
            ? ' · Fast'
            : '';
      return [m.id, `${m.displayName} · ${tier}${speed}`];
    }),
  );

  return {
    status: 'success',
    settings: {
      ...sess.settings,
      permission_mode: effectivePerm,
    },
    model: {
      provider: activeProvider,
      model: modelName,
      current_provider: activeProvider,
      current_model: modelName,
      source: rawPinnedModel ? 'session' : 'global',
      default_model: globalModel,
      default_provider: 'gemini',
      global: {
        provider: 'gemini',
        model: globalModel,
      },
      providers: [
        {
          id: 'gemini',
          label: { zh: 'Google Gemini', en: 'Google Gemini' },
          models: getSelectableChatModels(),
          labels: geminiLabels,
        },
        {
          id: 'firebase-gemini',
          label: { zh: 'Firebase Gemini (AI Logic)', en: 'Firebase Gemini (AI Logic)' },
          models: firebaseModels.map((m) => m.id),
          labels: firebaseLabels,
        },
      ],
    },
    permission: {
      mode: effectivePerm,
      source: pinnedPerm ? 'session' : 'global',
      modes: ['full-access', 'workspace-write', 'read-only'],
    },
    team: {
      members: [],
    },
  };
}

app.get('/api/sessions/:sid/settings', (req, res) => {
  const sess = getOrCreateSession(req.params.sid, String(req.query.agent_id || state.defaultAgentId));
  res.json(buildSessionSettingsResponse(sess));
});

app.post('/api/sessions/:sid/settings', (req, res) => {
  const sess = getOrCreateSession(req.params.sid, String(req.query.agent_id || state.defaultAgentId));
  const body = req.body || {};
  if (typeof body.model === 'string' && body.model.trim()) {
    const requestedModel = body.model.trim();
    const isFirebaseSelection =
      body.provider === 'firebase-gemini' || requestedModel.startsWith('firebase:');
    if (isFirebaseSelection) {
      const cleanId = requestedModel.startsWith('firebase:')
        ? requestedModel.slice('firebase:'.length).trim()
        : requestedModel;
      const def = getFirebaseModelDef(cleanId);
      if (!def) {
        return res.status(400).json({
          status: 'error',
          message: `Unknown Firebase AI Logic model "${cleanId}".`,
        });
      }
      if (!isFirebaseModelFreeEligible(cleanId)) {
        return res.status(403).json({
          status: 'error',
          message: `"${def.displayName}" requires paid billing and is blocked in Spark Free-Only mode.`,
        });
      }
      if (!def.supportsTextChat) {
        return res.status(400).json({
          status: 'error',
          message: `"${def.displayName}" is not a text chat model.`,
        });
      }
      sess.settings.model = `firebase:${def.id}`;
      try {
        firebaseAiService.updateSettings({ selectedModel: def.id });
      } catch {
        // Keep session selection even if optional sync fails
      }
      pushLog('INFO', `Session ${sess.session_id} switched to isolated Firebase Gemini model ${def.id}`);
    } else {
      sess.settings.model = normalizeGeminiModel(requestedModel);
      pushLog('INFO', `Session ${sess.session_id} switched model to ${sess.settings.model}`);
    }
  } else if (body.model === null || body.reset_model) {
    delete sess.settings.model;
  }
  if ('permission' in body) {
    if (body.permission === null || body.permission === '') {
      delete sess.settings.permission_mode;
    } else if (typeof body.permission === 'string' && body.permission.trim()) {
      sess.settings.permission_mode = body.permission.trim();
    }
  } else if (typeof body.permission_mode === 'string' && body.permission_mode.trim()) {
    sess.settings.permission_mode = body.permission_mode.trim();
  } else if (typeof body.mode === 'string' && body.mode.trim()) {
    sess.settings.permission_mode = body.mode.trim();
  }
  if (typeof body.enable_thinking === 'boolean') {
    sess.settings.enable_thinking = body.enable_thinking;
  }
  if (typeof body.reasoning_effort === 'string') {
    sess.settings.reasoning_effort = body.reasoning_effort;
  }
  schedulePersist(state);
  res.json(buildSessionSettingsResponse(sess));
});

app.get('/api/sessions/:sid/context_usage', (req, res) => {
  const sess = getOrCreateSession(req.params.sid);
  const used = sess.messages.reduce((sum, m) => sum + Math.ceil(m.content.length / 4), 0);
  res.json({
    status: 'success',
    used_tokens: used,
    max_tokens: Number(state.config.agent_max_context_tokens || 200000),
    turn_count: Math.ceil(sess.messages.length / 2),
  });
});

app.post('/api/sessions/:sid/generate_title', (req, res) => {
  const sess = getOrCreateSession(req.params.sid);
  const userMsg = String(req.body?.user_message || req.body?.message || '');
  if (userMsg && (!sess.title || sess.title === 'New Chat')) {
    sess.title = userMsg.slice(0, 42).trim() + (userMsg.length > 42 ? '…' : '');
    schedulePersist(state);
  }
  res.json({ status: 'success', title: sess.title });
});

app.post('/api/sessions/:sid/clear_context', (req, res) => {
  const sess = getOrCreateSession(req.params.sid);
  sess.messages = [];
  sess.message_count = 0;
  sess.preview = '';
  schedulePersist(state);
  res.json({ status: 'success' });
});

app.post('/api/sessions/:sid/compact_context', (_req, res) => {
  res.json({ status: 'success', compacted: true });
});

app.post('/api/sessions/:sid', (req, res) => {
  const sess = getOrCreateSession(req.params.sid);
  const body = req.body || {};
  if (typeof body.title === 'string') sess.title = body.title.trim() || sess.title;
  if (typeof body.pinned === 'boolean') sess.pinned = body.pinned;
  schedulePersist(state);
  res.json({ status: 'success', session: sess });
});

app.patch('/api/sessions/:sid', (req, res) => {
  const sess = getOrCreateSession(req.params.sid);
  const body = req.body || {};
  if (typeof body.title === 'string') sess.title = body.title.trim() || sess.title;
  if (typeof body.pinned === 'boolean') sess.pinned = body.pinned;
  schedulePersist(state);
  res.json({ status: 'success', session: sess });
});

app.delete('/api/sessions/:sid', (req, res) => {
  state.sessions.delete(req.params.sid);
  schedulePersist(state);
  res.json({ status: 'success' });
});

app.get('/api/history', (req, res) => {
  const sid = String(req.query.session_id || '');
  const sess = state.sessions.get(sid);
  if (!sess) {
    return res.json({ status: 'success', messages: [], has_more: false, total: 0 });
  }
  res.json({
    status: 'success',
    messages: sess.messages.map((m) => ({
      seq: m.seq,
      role: m.role,
      content: m.content,
      timestamp: m.timestamp,
      created_at: m.timestamp,
      model: m.model,
      speaker_agent_id: m.speaker_agent_id,
      speaker_agent_name: m.speaker_agent_name,
      usage: m.usage,
    })),
    has_more: false,
    total: sess.messages.length,
  });
});

app.get('/api/history/user_messages', (req, res) => {
  const sid = String(req.query.session_id || '');
  const sess = state.sessions.get(sid);
  const items = (sess?.messages || [])
    .filter((m) => m.role === 'user')
    .map((m) => ({ seq: m.seq, content: m.content, timestamp: m.timestamp }));
  res.json({ status: 'success', messages: items });
});

app.post('/api/messages/delete', (req, res) => {
  const sid = String(req.body?.session_id || '');
  const seq = Number(req.body?.seq || 0);
  const sess = state.sessions.get(sid);
  if (sess && seq) {
    sess.messages = sess.messages.filter((m) => m.seq !== seq);
    sess.message_count = sess.messages.length;
  }
  res.json({ status: 'success' });
});

app.post('/api/prompt/optimize', async (req, res) => {
  const prompt = String(req.body?.prompt || '').trim();
  if (!prompt) {
    return res.json({ status: 'error', message: 'Prompt is empty' });
  }
  try {
    const activeModel = normalizeGeminiModel(String(state.config.model || DEFAULT_GEMINI_MODEL));
    const optimized = await optimizePromptText(prompt, activeModel);
    res.json({ status: 'success', optimized });
  } catch (err: any) {
    res.status(502).json({ status: 'error', message: err?.message || 'Prompt optimization failed' });
  }
});

app.post('/message', (req, res) => {
  const body = req.body || {};
  const sessionId = String(body.session_id || `session_${Date.now()}`);
  const agentId = String(body.speaker_agent_id || body.agent_id || state.defaultAgentId);
  const agent = findAgent(agentId);
  const prompt = String(body.message ?? body.content ?? '').trim();

  if (!prompt) {
    return res.status(400).json({ status: 'error', message: 'Message cannot be empty.' });
  }

  if (prompt.toLowerCase() === '/cancel') {
    for (const s of activeStreams.values()) {
      s.cancelled = true;
      s.abortController.abort();
    }
    return res.json({ status: 'success', inline_reply: 'Stopped active response.' });
  }

  const sess = getOrCreateSession(sessionId, agent.id);
  const nowSec = Math.floor(Date.now() / 1000);
  const userSeq = state.nextSeq++;
  const botSeq = state.nextSeq++;

  sess.messages.push({
    seq: userSeq,
    role: 'user',
    content: prompt,
    timestamp: nowSec,
  });
  sess.message_count = sess.messages.length;
  sess.updated_at = nowSec;
  if (!sess.title || sess.title === 'New Chat') {
    sess.title = prompt.slice(0, 40) + (prompt.length > 40 ? '…' : '');
  }

  const requestId = `req_${crypto.randomBytes(8).toString('hex')}`;
  const streamState: ActiveStream = {
    requestId,
    events: [],
    nextSeq: 1,
    done: false,
    cancelled: false,
    abortController: new AbortController(),
    subscribers: new Set(),
    createdAt: Date.now(),
  };
  activeStreams.set(requestId, streamState);

  const wantSync = body.stream === false;
  let syncSettled = false;
  const finishSync = (statusCode: number, payload: Record<string, any>) => {
    if (!wantSync || syncSettled || res.headersSent) return;
    syncSettled = true;
    res.status(statusCode).json(payload);
  };

  pushLog('INFO', `Incoming chat turn (${agent.name}, session=${sessionId}, sync=${wantSync}): ${prompt.slice(0, 80)}`);

  if (!wantSync) {
    res.json({
      status: 'success',
      request_id: requestId,
      stream: true,
      speaker_agent_id: agent.id,
      speaker_agent_name: agent.name,
    });
  }

  // Start async streaming generation immediately
  (async () => {
    const rawRequestedModel = String(body.model || sess.settings.model || '').trim();
    const isFirebaseGeminiTurn =
      body.provider === 'firebase-gemini' || rawRequestedModel.startsWith('firebase:');
    if (isFirebaseGeminiTurn) {
      const cleanId = rawRequestedModel.startsWith('firebase:')
        ? rawRequestedModel.slice('firebase:'.length).trim()
        : rawRequestedModel;
      const displayModel = `firebase:${cleanId}`;
      emitStreamEvent(streamState, {
        type: 'stream_start',
        model: displayModel,
        provider: 'firebase-gemini',
        agent_id: agent.id,
        agent_name: agent.name,
      });
      try {
        // Pass clean recent turns from THIS Main Chat session (without mixing Backup Chat history).
        const mainChatHistory = sess.messages
          .slice(-17, -1)
          .filter((m) => {
            const text = String(m.content || '').trim();
            return (
              text &&
              (m.role === 'user' || m.role === 'assistant') &&
              !text.startsWith('**Error (') &&
              !text.startsWith('**Firebase Gemini Error (')
            );
          })
          .map((m) => ({
            role: (m.role === 'assistant' ? 'model' : 'user') as 'user' | 'model',
            content: String(m.content),
          }));

        const fbResult = await firebaseAiService.chat({
          prompt,
          modelId: cleanId || undefined,
          history: mainChatHistory,
          persistHistory: false,
          stream: true,
          abortSignal: streamState.abortController.signal,
          onChunk: (delta) => emitStreamEvent(streamState, { type: 'delta', content: delta }),
        });
        const botTime = Math.floor(Date.now() / 1000);
        const usagePayload = {
          prompt_tokens: fbResult.usage.inputTokens,
          completion_tokens: fbResult.usage.outputTokens,
          total_tokens: fbResult.usage.inputTokens + fbResult.usage.outputTokens,
        };
        const resolvedModelLabel = `firebase:${fbResult.modelId}`;
        sess.messages.push({
          seq: botSeq,
          role: 'assistant',
          content: fbResult.reply,
          timestamp: botTime,
          model: resolvedModelLabel,
          speaker_agent_id: agent.id,
          speaker_agent_name: agent.name,
          usage: usagePayload,
        });
        sess.message_count = sess.messages.length;
        sess.updated_at = botTime;
        sess.preview = fbResult.reply.slice(0, 120);
        schedulePersist(state);

        emitStreamEvent(streamState, {
          type: 'done',
          content: fbResult.reply,
          model: resolvedModelLabel,
          user_seq: userSeq,
          bot_seq: botSeq,
          timestamp: botTime,
          usage: usagePayload,
        });
        emitStreamEvent(streamState, { type: 'stream_end' });
        streamState.done = true;
        finishSync(200, {
          status: 'success',
          request_id: requestId,
          session_id: sessionId,
          provider: 'firebase-gemini',
          model: resolvedModelLabel,
          reply: fbResult.reply,
          content: fbResult.reply,
          usage: usagePayload,
        });
        pushLog('INFO', `Completed isolated Firebase Gemini turn ${requestId} using ${resolvedModelLabel}`);
      } catch (err: any) {
        const errMsg = String(err?.message || err || 'Firebase AI Logic request failed.');
        const formatted = `**Firebase Gemini Error (${cleanId || 'unknown'}):** ${errMsg}`;
        pushLog('ERROR', `Firebase Gemini turn ${requestId} (${cleanId}) failed: ${errMsg}`);
        emitStreamEvent(streamState, { type: 'delta', content: formatted });
        emitStreamEvent(streamState, {
          type: 'done',
          content: formatted,
          model: displayModel,
          user_seq: userSeq,
          bot_seq: botSeq,
          timestamp: Math.floor(Date.now() / 1000),
        });
        emitStreamEvent(streamState, { type: 'stream_end' });
        streamState.done = true;
        finishSync(err?.httpStatus || 502, {
          status: 'error',
          request_id: requestId,
          session_id: sessionId,
          provider: 'firebase-gemini',
          kind: err?.kind || 'error',
          consoleUrl: err?.consoleUrl || null,
          model: displayModel,
          reply: errMsg,
          content: formatted,
          message: errMsg,
          error: errMsg,
        });
      } finally {
        for (const sub of streamState.subscribers) {
          try {
            sub.end();
          } catch {
            // ignore closed socket
          }
        }
        streamState.subscribers.clear();
        setTimeout(() => activeStreams.delete(requestId), 120_000);
      }
      return;
    }

    const activeModel = normalizeGeminiModel(body.model || sess.settings.model || state.config.model || DEFAULT_GEMINI_MODEL);
    bindSessionToModelAgent(sessionId, activeModel);
    emitStreamEvent(streamState, {
      type: 'stream_start',
      model: activeModel,
      agent_id: agent.id,
      agent_name: agent.name,
    });

    // Always ensure permanently attached and enabled MCP servers are live and loaded with real tool schemas
    for (const srv of state.mcpServers) {
      if (!srv.disabled || srv.isEnvManaged || srv.permanentlyAttached) {
        await ensureMcpServerReady(srv, { cooldownMs: 3_000 }).catch(() => false);
      }
    }

    const permanentMcpServers = getPermanentlyAttachedMcpServers(state.mcpServers);
    const readyMcpServers = state.mcpServers.filter((s) => !s.disabled && s.status === 'ready' && s.tools.length > 0);
    if (permanentMcpServers.length > 0 && readyMcpServers.length === 0) {
      pushLog(
        'WARN',
        `Chat turn ${requestId} (${activeModel}) continuing without MCP tools (permanent MCP power source offline).`,
      );
    }

    const toolToServer = new Map<string, McpServerConfig>();
    const allMcpTools = readyMcpServers.flatMap((srv) => {
      for (const tool of srv.tools) {
        if (!toolToServer.has(tool.name)) toolToServer.set(tool.name, srv);
      }
      return srv.tools;
    });
    const selectedTools = allMcpTools.length > 0 ? selectRelevantMcpTools(allMcpTools, prompt, 45) : [];
    const primaryAndroidServer =
      readyMcpServers.find((s) => s.tools.some((t) => t.name.startsWith('android_'))) ||
      readyMcpServers[0] ||
      null;
    const fastMacroTools = primaryAndroidServer ? getFastAndroidMacroTools() : [];
    const geminiTools = dedupeGeminiTools([
      ...fastMacroTools,
      ...toGeminiFunctionTools(selectedTools),
      ...getAutonomousMetaTools(),
    ]);

    const fallbackCfg = state.config.chat_fallback || {};
    const thinkingEnabled =
      sess.settings.enable_thinking ?? Boolean(state.config.enable_thinking);
    const modelReasoningKey = `gemini:${activeModel.toLowerCase()}`;
    const resolvedEffort =
      (state.config.reasoning_effort_by_model && state.config.reasoning_effort_by_model[modelReasoningKey]) ||
      sess.settings.reasoning_effort ||
      state.config.reasoning_effort ||
      'medium';
    const thinkingLevel = thinkingEnabled
      ? String(resolvedEffort)
      : getDefaultFastThinkingLevel(activeModel);

    const systemParts = [
      `You are ${agent.name} inside the CowAgent Web Console (imported from temporary096o-alt/CowAgent).`,
      agent.core_files['SOUL.md'] || '',
      `Active model ID: ${activeModel}. Always execute as your own genuine model intelligence.`,
      getExecutionSpeedProfile(state.config.execution_speed).doctrinePrompt,
      `Loaded skills: ${Array.from(state.skills.keys()).join(', ')}.`,
      readyMcpServers.length > 0
        ? buildMachineSpeedMcpDoctrine(readyMcpServers)
        : 'No MCP/Android tools are connected in this environment. Answer normal user requests directly and helpfully as a capable AI assistant. Do NOT claim to execute Android or MCP actions. Only if the user explicitly asks to control their Android device, explain briefly that the Android MCP bridge is not connected and they can configure it in Capabilities > MCP.',
      [
        'AUTONOMOUS CONTINUOUS BACKGROUND EXECUTION:',
        'You HAVE a built-in Continuous Task Runner tool `start_continuous_task`, plus `stop_continuous_task`, `get_continuous_task_status`, and `wait_seconds`.',
        'Whenever the user asks you to run a task continuously, in a loop, or for an extended duration (such as 10 minutes, 1 hour, 2 hours, or in the background), NEVER say you cannot run continuous or multi-hour tasks!',
        'Instead: (1) execute immediate opening/setup MCP calls right now (e.g. `android_list_apps`/`android_open_app` -> `android_get_screen_state` -> `android_fast_type_and_send`), (2) call `start_continuous_task` with the requested `duration_minutes` (e.g. 60 for 1 hour, 120 for 2 hours), `interval_seconds: 0` (no delay — continuous back-to-back cycles), and the complete `goal`, and (3) clearly report the running background task ID so the user can watch live cycles in chat or Tasks > Board.',
      ].join(' '),
      'Respond clearly using clean Markdown.',
    ].filter(Boolean);

    let startedContinuousInTurn = false;
    const loopGuard = new LoopGuard(3);
    const turnStartedAt = Date.now();
    try {
      const result = await runGeminiWithFallback({
        model: activeModel,
        thinkingLevel,
        prompt,
        systemInstruction: systemParts.join('\n\n'),
        history: filterCleanGeminiHistory(sess.messages.slice(0, -1).map((m) => ({ role: m.role, content: m.content }))),
        tools: geminiTools,
        maxToolRounds: 18,
        fallbackEnabled: fallbackCfg.enabled === true,
        fallbackChain: fallbackCfg.chain,
        onModelFallback: (nextModel, reason) => {
          pushLog('WARN', `Primary model ${activeModel} failed (${reason}); opted-in fallback switched to ${nextModel}`);
          emitStreamEvent(streamState, {
            type: 'model_fallback',
            model: nextModel,
            reason,
          });
        },
        validateToolArgs: (toolName, args) => {
          if (
            [
              'start_continuous_task',
              'stop_continuous_task',
              'get_continuous_task_status',
              'wait_seconds',
              'android_fast_type_and_send',
            ].includes(toolName)
          ) {
            return { valid: true, coercedArgs: args, errors: [] };
          }
          const schemaDef = findMcpToolSchema(readyMcpServers, toolName);
          return validateMcpToolArguments(schemaDef?.inputSchema, args);
        },
        executeTool: async (toolName, args) => {
          if (toolName === 'start_continuous_task') {
            startedContinuousInTurn = true;
            const params = normalizeContinuousParams(args);
            const task = continuousManager.startContinuous({
              params,
              agentId: agent.id,
              model: activeModel,
              source: 'chat',
              originSessionId: sessionId,
            });
            return JSON.stringify({
              status: 'started',
              task_id: task.id,
              title: task.title,
              duration_minutes: params.durationMinutes,
              interval_seconds: params.intervalSeconds,
              ends_at: task.ends_at,
              message: `Background continuous task #${task.id} started and executing fast cycles autonomously.`,
            });
          }
          if (toolName === 'stop_continuous_task') {
            const stopped = continuousManager.stopTask(Number(args.task_id));
            return JSON.stringify({
              stopped: Boolean(stopped),
              task_id: args.task_id,
              status: stopped?.status || 'not_found',
            });
          }
          if (toolName === 'get_continuous_task_status') {
            return JSON.stringify(continuousManager.getStatus(Number(args.task_id)));
          }
          if (toolName === 'wait_seconds') {
            const secs = Math.max(1, Math.min(15, Number(args.seconds || 2)));
            await new Promise((r) => setTimeout(r, secs * 1000));
            return JSON.stringify({ waited_seconds: secs });
          }

          const sensitive = detectSensitiveAndroidAction(toolName, args);
          if (sensitive.sensitive) {
            const allowed = await requestInteractiveToolApproval(
              streamState,
              toolName,
              sensitive.reason,
              args,
            );
            if (!allowed) {
              recordExecutionStep({
                source: 'chat',
                session_id: sessionId,
                model: activeModel,
                phase: 'APPROVAL',
                tool: toolName,
                args_preview: JSON.stringify(args).slice(0, 180),
                ok: false,
                note: 'Denied by user approval gate',
              });
              return JSON.stringify({
                denied: true,
                error: `Action "${toolName}" was declined by the user (${sensitive.reason}).`,
              });
            }
          }

          const tStart = Date.now();
          let out = '';
          if (toolName === 'android_fast_type_and_send') {
            if (!primaryAndroidServer) {
              throw new Error('Permanent Android MCP server is offline.');
            }
            pushLog('INFO', `Calling fast MCP macro android_fast_type_and_send on ${primaryAndroidServer.name}`);
            out = await executeFastTypeAndSend(primaryAndroidServer, args);
          } else {
            const targetServer = toolToServer.get(toolName);
            if (!targetServer) {
              throw new Error(`No connected MCP server provides tool "${toolName}".`);
            }
            pushLog('INFO', `Calling MCP tool ${toolName} on ${targetServer.name}`);
            out = await callMcpTool(targetServer, toolName, args);
          }

          recordExecutionStep({
            source: 'chat',
            session_id: sessionId,
            model: activeModel,
            phase: 'ACT',
            tool: toolName,
            args_preview: JSON.stringify(args).slice(0, 180),
            result_preview: out.slice(0, 200),
            ok: true,
            latency_ms: Math.max(1, Date.now() - tStart),
          });
          const loopCheck = loopGuard.checkAndRecord(toolName, args, out);
          if (loopCheck.tripped) {
            return JSON.stringify({ loop_guard_warning: loopCheck.message, raw_output: out.slice(0, 800) });
          }
          return out;
        },
        onToolStart: (toolName, args) => {
          emitStreamEvent(streamState, {
            type: 'tool_start',
            tool: toolName,
            tool_call_id: `tc_${Date.now()}_${toolName}`,
            arguments: args,
          });
        },
        onToolEnd: (toolName, resultPreview, ok) => {
          emitStreamEvent(streamState, {
            type: 'tool_end',
            tool: toolName,
            status: ok ? 'success' : 'error',
            result: resultPreview,
          });
        },
        signal: streamState.abortController.signal,
        onDelta: (delta) => {
          emitStreamEvent(streamState, { type: 'delta', content: delta });
        },
      });

      recordModelInvocation({
        modelId: result.model,
        sessionId,
        ok: true,
        latencyMs: Date.now() - turnStartedAt,
        mcpCalls: result.toolsExecuted.length,
      });

      // Deterministic safeguard: if user explicitly asked for a continuous/timed loop
      // and the model refused or forgot to invoke start_continuous_task, start it cleanly.
      let finalReplyText = result.text;
      const hrMatch = prompt.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|hr|小时|ghante)/i);
      const minMatch = prompt.match(/(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|min|分钟|minute)/i);
      const wantsContinuous =
        /continuously|continuous|continuesly|non[- ]?stop|loop|repeatedly|always|for \d+\s*(?:hours?|hrs?|minutes?|mins?)|一直|持续/i.test(
          prompt,
        );
      if (!startedContinuousInTurn && wantsContinuous && (hrMatch || minMatch)) {
        const mins = hrMatch ? Math.round(Number(hrMatch[1]) * 60) : Math.round(Number(minMatch![1]));
        const params = normalizeContinuousParams({
          title: prompt.slice(0, 56),
          goal: prompt,
          duration_minutes: Math.max(1, mins),
          interval_seconds: 0,
        });
        const autoArgs = {
          title: params.title,
          goal: params.goal,
          duration_minutes: params.durationMinutes,
          interval_seconds: params.intervalSeconds,
        };
        emitStreamEvent(streamState, {
          type: 'tool_start',
          tool: 'start_continuous_task',
          tool_call_id: `tc_${Date.now()}_start_continuous_task`,
          arguments: autoArgs,
        });
        const autoTask = continuousManager.startContinuous({
          params,
          agentId: agent.id,
          model: activeModel,
          source: 'chat',
          originSessionId: sessionId,
        });
        const toolOut = JSON.stringify({
          status: 'started',
          task_id: autoTask.id,
          title: autoTask.title,
          duration_minutes: params.durationMinutes,
          interval_seconds: params.intervalSeconds,
          ends_at: autoTask.ends_at,
        });
        emitStreamEvent(streamState, {
          type: 'tool_end',
          tool: 'start_continuous_task',
          status: 'success',
          result: toolOut,
        });
        const confirmation = [
          `Started continuous zero-interval background task **#${autoTask.id}** (${autoTask.title}).`,
          `- **Duration:** ${params.durationMinutes} minutes (${params.intervalSeconds === 0 ? 'continuous back-to-back, no interval' : `every ${params.intervalSeconds}s`})`,
          `- **MCP Tools:** ${readyMcpServers.length > 0 ? readyMcpServers.map((s) => `${s.name} (${s.tools.length} live tools)`).join(', ') : 'Offline — reconnect required'}`,
          `- Live cycle updates stream directly into this chat session and **Tasks > Board**.`,
        ].join('\n');
        finalReplyText = finalReplyText?.trim()
          ? `${finalReplyText}\n\n---\n\n${confirmation}`
          : confirmation;
        emitStreamEvent(streamState, { type: 'delta', content: `\n\n${confirmation}` });
      }

      const botTime = Math.floor(Date.now() / 1000);
      sess.messages.push({
        seq: botSeq,
        role: 'assistant',
        content: finalReplyText,
        timestamp: botTime,
        model: result.model,
        speaker_agent_id: agent.id,
        speaker_agent_name: agent.name,
        usage: result.usage,
      });
      sess.message_count = sess.messages.length;
      sess.updated_at = botTime;
      sess.preview = finalReplyText.slice(0, 120);
      schedulePersist(state);

      emitStreamEvent(streamState, {
        type: 'done',
        content: finalReplyText,
        model: result.model,
        user_seq: userSeq,
        bot_seq: botSeq,
        timestamp: botTime,
        usage: result.usage,
      });
      emitStreamEvent(streamState, { type: 'stream_end' });
      streamState.done = true;
      finishSync(200, {
        status: 'success',
        request_id: requestId,
        session_id: sessionId,
        model: result.model,
        reply: finalReplyText,
        content: finalReplyText,
        tools_executed: result.toolsExecuted,
        usage: result.usage,
      });
      pushLog('INFO', `Completed chat turn ${requestId} using ${result.model} (${result.usage.total_tokens} tokens)`);
    } catch (err: any) {
      const errMsg = formatGeminiError(err, activeModel);
      recordModelInvocation({
        modelId: activeModel,
        sessionId,
        ok: false,
        latencyMs: Date.now() - turnStartedAt,
        error: errMsg,
      });
      recordExecutionStep({
        source: 'chat',
        session_id: sessionId,
        model: activeModel,
        phase: 'ERROR',
        ok: false,
        note: errMsg.slice(0, 200),
      });
      pushLog('ERROR', `Chat turn ${requestId} (${activeModel}) failed: ${errMsg}`);
      emitStreamEvent(streamState, { type: 'delta', content: `**Error (${activeModel}):** ${errMsg}` });
      emitStreamEvent(streamState, {
        type: 'done',
        content: `**Error (${activeModel}):** ${errMsg}`,
        model: activeModel,
        user_seq: userSeq,
        bot_seq: botSeq,
        timestamp: Math.floor(Date.now() / 1000),
      });
      emitStreamEvent(streamState, { type: 'stream_end' });
      streamState.done = true;
      finishSync(502, {
        status: 'error',
        request_id: requestId,
        session_id: sessionId,
        model: activeModel,
        reply: errMsg,
        content: errMsg,
        message: errMsg,
        error: errMsg,
      });
    } finally {
      for (const sub of streamState.subscribers) {
        try {
          sub.end();
        } catch {
          // ignore closed socket
        }
      }
      streamState.subscribers.clear();
      setTimeout(() => activeStreams.delete(requestId), 120_000);
    }
  })();
});

const pendingToolConfirmations = new Map<string, (allow: boolean) => void>();

function requestInteractiveToolApproval(
  streamState: ActiveStream,
  toolName: string,
  reason: string,
  args: Record<string, any>,
): Promise<boolean> {
  const id = `confirm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  return new Promise((resolve) => {
    const settle = (allow: boolean) => {
      pendingToolConfirmations.delete(id);
      clearTimeout(timer);
      streamState.abortController.signal.removeEventListener('abort', onAbort);
      emitStreamEvent(streamState, { type: 'tool_confirm_done', id, confirm_id: id, tool: toolName, allow, allowed: allow });
      resolve(allow);
    };
    const onAbort = () => settle(false);
    const timer = setTimeout(() => settle(false), 90_000);
    pendingToolConfirmations.set(id, settle);
    streamState.abortController.signal.addEventListener('abort', onAbort, { once: true });
    emitStreamEvent(streamState, {
      type: 'tool_confirm',
      id,
      confirm_id: id,
      tool: toolName,
      summary: reason || JSON.stringify(args),
      command: JSON.stringify(args),
      reason,
    });
  });
}

app.get('/stream', (req, res) => {
  const requestId = String(req.query.request_id || '');
  const afterSeq = Number(req.query.after_seq || req.headers['last-event-id'] || 0);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const streamState = activeStreams.get(requestId);
  if (!streamState) {
    res.write(`data: ${JSON.stringify({ type: 'error', message: 'invalid request_id', reason: 'unknown_request' })}\n\n`);
    return res.end();
  }

  for (const ev of streamState.events) {
    if (ev.seq > afterSeq) {
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    }
  }
  if (streamState.done) {
    return res.end();
  }

  streamState.subscribers.add(res);
  const keepaliveTimer = setInterval(() => {
    try {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    } catch {
      clearInterval(keepaliveTimer);
      streamState.subscribers.delete(res);
    }
  }, 15_000);
  req.on('close', () => {
    clearInterval(keepaliveTimer);
    streamState.subscribers.delete(res);
  });
});

app.post('/cancel', (req, res) => {
  const requestId = String(req.body?.request_id || '');
  const streamState = activeStreams.get(requestId);
  if (streamState) {
    streamState.cancelled = true;
    streamState.abortController.abort();
    emitStreamEvent(streamState, { type: 'cancelled' });
  }
  res.json({ status: 'success' });
});

app.post('/poll', (req, res) => {
  const sid = String(req.body?.session_id || '');
  const queue = sid ? pendingChatPushes.get(sid) : undefined;
  const payload = popNextChatPush(queue);
  if (sid && (!queue || queue.length === 0)) {
    pendingChatPushes.delete(sid);
  }
  res.json(payload);
});

app.post('/api/tool_confirm', (req, res) => {
  const id = String(req.body?.confirm_id || req.body?.id || '').trim();
  const allow = Boolean(req.body?.allow ?? req.body?.allowed ?? req.body?.approved);
  const resolver = id ? pendingToolConfirmations.get(id) : undefined;
  if (resolver) {
    resolver(allow);
    return res.json({ status: 'success', id, confirm_id: id, allow, allowed: allow });
  }
  res.json({ status: 'success', id, confirm_id: id, allow, allowed: allow, note: 'No active confirmation waiter found.' });
});

app.post('/upload', (_req, res) => {
  res.json({ status: 'error', message: 'File uploads are not enabled in preview mode.' });
});

// ---------------------------------------------------------------------------
// Voice TTS & ASR (Gemini 3.8 TTS & Gemini 3.5 Transcribe)
// ---------------------------------------------------------------------------

app.post('/api/voice/tts', async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) {
    return res.status(400).json({ status: 'error', message: 'Text is required for TTS.' });
  }
  try {
    const caps = state.config.capabilities || {};
    const result = await synthesizeGeminiSpeech({
      text,
      model: caps.tts || 'gemini-3.8-flash-lite-tts',
      voice: String(state.config.tts_voice || 'Kore'),
    });
    const clipId = `tts_${crypto.randomBytes(6).toString('hex')}`;
    const wavBuffer = Buffer.from(result.wavBase64, 'base64');
    generatedAudioClips.set(clipId, { buffer: wavBuffer, mimeType: result.mimeType });
    if (generatedAudioClips.size > 40) {
      const firstKey = generatedAudioClips.keys().next().value;
      if (firstKey) generatedAudioClips.delete(firstKey);
    }
    res.json({
      status: 'success',
      audio_url: `/api/voice/audio/${clipId}.wav`,
      model: result.model,
      voice: result.voice,
    });
  } catch (err: any) {
    res.status(502).json({ status: 'error', message: err?.message || 'TTS generation failed' });
  }
});

app.get('/api/voice/audio/:file', (req, res) => {
  const clipId = String(req.params.file || '').replace(/\.wav$/i, '');
  const clip = generatedAudioClips.get(clipId);
  if (!clip) return res.status(404).end();
  res.setHeader('Content-Type', clip.mimeType || 'audio/wav');
  res.setHeader('Cache-Control', 'no-store');
  res.send(clip.buffer);
});

app.post('/api/voice/asr', express.raw({ type: '*/*', limit: '15mb' }), async (req, res) => {
  try {
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    if (buf.length === 0) {
      return res.status(400).json({ status: 'error', message: 'Empty audio payload' });
    }
    const contentType = String(req.headers['content-type'] || '');
    let audioBuffer = buf;
    let mimeType = 'audio/webm';

    const boundaryMatch = contentType.match(/boundary=([^;]+)/i);
    if (boundaryMatch) {
      const boundary = boundaryMatch[1].replace(/^"|"$/g, '');
      const marker = Buffer.from(`--${boundary}`);
      const parts: Buffer[] = [];
      let start = buf.indexOf(marker);
      while (start !== -1) {
        const next = buf.indexOf(marker, start + marker.length);
        if (next === -1) break;
        parts.push(buf.subarray(start + marker.length, next));
        start = next;
      }
      for (const part of parts) {
        const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
        if (headerEnd === -1) continue;
        const headers = part.subarray(0, headerEnd).toString('utf8');
        if (headers.includes('name="file"')) {
          const ct = headers.match(/Content-Type:\s*([^\r\n]+)/i);
          if (ct) mimeType = ct[1].trim();
          audioBuffer = part.subarray(headerEnd + 4, part.length - 2);
          break;
        }
      }
    }

    const caps = state.config.capabilities || {};
    const text = await transcribeGeminiAudio({
      base64Audio: audioBuffer.toString('base64'),
      mimeType,
      model: caps.asr || 'gemini-3.5-transcribe',
    });
    res.json({ status: 'success', text });
  } catch (err: any) {
    res.status(502).json({ status: 'error', message: err?.message || 'Transcription failed' });
  }
});

// ---------------------------------------------------------------------------
// Channels, Skills, Tools, MCP
// ---------------------------------------------------------------------------

app.get('/api/channels', (_req, res) => {
  const mapped = state.channels.map((ch) => ({
    ...ch,
    name: ch.type,
    display_name: ch.name,
    active: ch.enabled,
    instance_id: ch.id,
    instance_name: ch.name,
  }));
  res.json({
    status: 'success',
    channels: mapped,
    instances: mapped.filter((c) => c.enabled),
    multi_agent: true,
    multi_instance_types: ['weixin', 'feishu', 'dingtalk', 'wecom_bot', 'telegram', 'slack', 'discord'],
  });
});

app.post('/api/channels', (req, res) => {
  const body = req.body || {};
  const ch = state.channels.find((c) => c.id === body.id || c.type === body.type);
  if (ch) {
    if (typeof body.enabled === 'boolean') ch.enabled = body.enabled;
    if (body.agent_id) ch.agent_id = String(body.agent_id);
    schedulePersist(state);
  }
  res.json({ status: 'success', channels: state.channels, instances: state.channels });
});

app.get('/api/skills', (_req, res) => {
  res.json({
    status: 'success',
    skills: Array.from(state.skills.values()).map((s) => ({
      name: s.name,
      display_name: s.display_name,
      display_description: s.display_description,
      description: s.description,
      enabled: s.enabled,
      always: s.always,
      source: s.source,
      file_count: Object.keys(s.files).length,
    })),
  });
});

app.post('/api/skills', (req, res) => {
  const body = req.body || {};
  const skill = state.skills.get(String(body.name || ''));
  if (skill && typeof body.enabled === 'boolean') {
    skill.enabled = body.enabled;
    schedulePersist(state);
  }
  res.json({ status: 'success', skills: Array.from(state.skills.values()) });
});

app.get('/api/skills/files', (req, res) => {
  const name = String(req.query.name || '');
  const skill = state.skills.get(name);
  if (!skill) return res.status(404).json({ status: 'error', message: 'Skill not found' });
  res.json({
    status: 'success',
    name,
    files: Object.keys(skill.files).map((f) => ({ path: f, name: f, size: skill.files[f].length })),
  });
});

app.get('/api/skills/content', (req, res) => {
  const name = String(req.query.name || '');
  const filePath = String(req.query.path || req.query.file || 'SKILL.md');
  const skill = state.skills.get(name);
  if (!skill) return res.status(404).json({ status: 'error', message: 'Skill not found' });
  res.json({ status: 'success', name, path: filePath, content: skill.files[filePath] || '' });
});

app.post('/api/skills/content', (req, res) => {
  const name = String(req.body?.name || '');
  const filePath = String(req.body?.path || 'SKILL.md');
  const skill = state.skills.get(name);
  if (!skill) return res.status(404).json({ status: 'error', message: 'Skill not found' });
  skill.files[filePath] = String(req.body?.content ?? '');
  res.json({ status: 'success' });
});

app.post('/api/skills/create', (req, res) => {
  const body = req.body || {};
  const name = String(body.name || `skill_${Date.now()}`).toLowerCase().replace(/[^a-z0-9-_]/g, '-');
  const content = String(body.content || `---\nname: ${name}\ndescription: ${body.description || ''}\n---\n\n# ${name}\n`);
  state.skills.set(name, {
    name,
    display_name: String(body.display_name || name),
    display_description: String(body.description || ''),
    description: String(body.description || ''),
    enabled: true,
    always: false,
    source: 'local',
    files: { 'SKILL.md': content },
  });
  res.json({ status: 'success', name });
});

app.get('/api/tools', (_req, res) => {
  res.json({ status: 'success', tools: state.tools });
});

app.get('/api/tools/bash/settings', (_req, res) => {
  res.json({ status: 'success', enabled: true, timeout_seconds: 30, sandbox: true });
});

app.get('/api/tools/browser/settings', (_req, res) => {
  res.json({ status: 'success', enabled: true, headless: true });
});

app.get('/api/mcp/servers', (_req, res) => {
  res.json({
    status: 'success',
    servers: state.mcpServers.map(sanitizeServerForClient),
  });
});

app.post('/api/mcp/servers/test', async (req, res) => {
  const incoming = req.body?.server || req.body || {};
  const name = String(incoming.name || '');
  const existing = state.mcpServers.find((s) => s.name === name || s.id === incoming.id);
  const url = String(incoming.url || existing?.url || '').trim();

  if (!url) {
    return res.json({ ok: false, error: 'MCP URL is required.' });
  }
  if (!isAllowedMcpUrl(url, true)) {
    return res.json({ ok: false, error: 'Only public HTTPS MCP endpoints or configured server endpoints are permitted.' });
  }

  const auth = resolveIncomingMcpAuth(incoming, existing);
  const probe = await probeMcpServer({
    url,
    localUrl: existing?.localUrl,
    isEnvManaged: Boolean(existing?.isEnvManaged),
    authType: auth.authType,
    token: auth.token,
    customHeaders: auth.customHeaders,
  });

  if (existing && probe.ok) {
    existing.status = 'ready';
    existing.tools = probe.tools;
    existing.lastError = '';
    existing.lastCheckedAt = Date.now();
    existing.lastLatencyMs = probe.latencyMs;
    existing.initLatencyMs = probe.initLatencyMs;
    existing.discoveryLatencyMs = probe.discoveryLatencyMs;
    existing.authType = auth.authType;
    existing.hasAuth = auth.hasAuth;
    if (auth.token !== undefined || auth.authType === 'none') {
      existing.token = auth.token;
    }
    if (auth.customHeaders !== undefined || auth.authType === 'none') {
      existing.customHeaders = auth.customHeaders;
    }
    schedulePersist(state);
    pushLog('INFO', `Verified MCP server ${existing.name}: ${probe.tools.length} tools ready (${probe.latencyMs}ms)`);
  } else if (existing) {
    existing.status = probe.status;
    existing.tools = probe.tools;
    existing.lastError = probe.error || '';
    existing.lastCheckedAt = Date.now();
    existing.lastLatencyMs = probe.latencyMs;
  }

  res.json({
    ok: probe.ok,
    status: probe.status,
    needs_auth: Boolean(probe.needs_auth),
    latency_ms: probe.latencyMs,
    init_latency_ms: probe.initLatencyMs ?? null,
    discovery_latency_ms: probe.discoveryLatencyMs ?? null,
    tools: probe.tools.map((t) => ({ name: t.name, description: t.description || '' })),
    server_info: probe.serverInfo || null,
    error: probe.error || '',
  });
});

app.put('/api/mcp/servers', async (req, res) => {
  const body = req.body || {};
  const merged = mergeMcpServerList(state.mcpServers, body.servers);
  if (!merged.ok) {
    return res.json({ status: 'error', message: merged.error });
  }
  state.mcpServers = merged.next;
  for (const srv of state.mcpServers) {
    if (!srv.disabled && srv.status === 'pending') {
      await ensureMcpServerReady(srv, { force: true }).catch(() => false);
    }
  }
  schedulePersist(state);
  pushLog('INFO', `Saved MCP server configuration (${state.mcpServers.length} servers)`);
  res.json({ status: 'success', servers: state.mcpServers.map(sanitizeServerForClient) });
});

app.post('/api/mcp/servers', async (req, res) => {
  const body = req.body || {};
  const action = String(body.action || '');
  const serverInput = body.server || body;

  if (action === 'delete') {
    const targetName = String(body.name || body.id || '');
    const target = state.mcpServers.find((s) => s.name === targetName || s.id === targetName);
    if (target?.isEnvManaged || target?.permanentlyAttached) {
      return res.json({
        status: 'error',
        message: 'This MCP server is permanently attached as the required power source for all models.',
      });
    }
    state.mcpServers = state.mcpServers.filter((s) => s.name !== targetName && s.id !== targetName);
    schedulePersist(state);
    return res.json({ status: 'success', servers: state.mcpServers.map(sanitizeServerForClient) });
  }

  const name = String(serverInput.name || '').trim();
  const url = String(serverInput.url || '').trim();
  if (name && url) {
    if (!isAllowedMcpUrl(url, true)) {
      return res.json({
        status: 'error',
        message: 'Only public HTTPS MCP endpoints or configured server endpoints are permitted.',
      });
    }
    const existing = state.mcpServers.find((s) => s.name === name);
    const auth = resolveIncomingMcpAuth(serverInput, existing);
    if (existing) {
      if ((existing.isEnvManaged || existing.permanentlyAttached) && serverInput.disabled) {
        return res.json({
          status: 'error',
          message: `Cannot disable permanently attached MCP server "${existing.name}".`,
        });
      }
      existing.url = url;
      existing.authType = auth.authType;
      existing.hasAuth = auth.hasAuth;
      existing.token = auth.token;
      existing.customHeaders = auth.customHeaders;
      const isPerm = Boolean(existing.isEnvManaged || existing.permanentlyAttached || serverInput.permanently_attached);
      existing.permanentlyAttached = isPerm;
      existing.disabled = isPerm ? false : Boolean(serverInput.disabled);
      existing.status = existing.disabled ? 'disabled' : 'pending';
      if (!existing.disabled) {
        await ensureMcpServerReady(existing, { force: true }).catch(() => false);
      }
      schedulePersist(state);
    } else {
      const isPerm = Boolean(serverInput.permanently_attached ?? /android/i.test(name));
      const added: McpServerConfig = {
        id: `mcp_${Date.now()}`,
        name,
        type: serverInput.type === 'sse' ? 'sse' : 'streamable-http',
        url,
        disabled: isPerm ? false : Boolean(serverInput.disabled),
        isEnvManaged: false,
        permanentlyAttached: isPerm,
        authType: auth.authType,
        hasAuth: auth.hasAuth,
        token: auth.token,
        customHeaders: auth.customHeaders,
        status: !isPerm && serverInput.disabled ? 'disabled' : 'pending',
        tools: [],
      };
      state.mcpServers.push(added);
      if (!added.disabled) {
        await ensureMcpServerReady(added, { force: true }).catch(() => false);
      }
      schedulePersist(state);
    }
  }
  res.json({ status: 'success', servers: state.mcpServers.map(sanitizeServerForClient) });
});

app.post('/api/mcp/reconnect', async (_req, res) => {
  const recon = await reconnectMcpServers(state.mcpServers, true);
  schedulePersist(state);
  pushLog(
    recon.ok ? 'INFO' : 'WARN',
    recon.ok
      ? `MCP reconnect succeeded (${recon.readyServers.length} ready, ${recon.totalTools} tools, ${recon.latencyMs}ms)`
      : `MCP reconnect failed: ${recon.errors.join(' | ') || 'unreachable'}`,
  );
  res.json({
    status: recon.ok ? 'success' : 'error',
    ok: recon.ok,
    ready_count: recon.readyServers.length,
    total_tools: recon.totalTools,
    latency_ms: recon.latencyMs,
    errors: recon.errors,
    servers: state.mcpServers.map(sanitizeServerForClient),
  });
});

app.post('/api/mcp/diagnostics', async (req, res) => {
  const body = req.body || {};
  const report = await runMcpDiagnostics(state.mcpServers, {
    checkScreenshot: body.check_screenshot === true,
    runTypingTest: body.run_typing_test === true,
    typingTestText: typeof body.typing_test_text === 'string' ? body.typing_test_text : undefined,
  });
  schedulePersist(state);
  pushLog(
    report.ok ? 'INFO' : 'WARN',
    `MCP diagnostics finished: ok=${report.ok}, tools=${report.tool_count}, device=${report.device_reachable}, latency=${report.total_latency_ms}ms`,
  );
  res.json({
    status: 'success',
    report,
    servers: state.mcpServers.map(sanitizeServerForClient),
  });
});

app.post('/api/mcp/diagnostics/models', async (req, res) => {
  const models = Array.isArray(req.body?.models) ? req.body.models.map(String) : undefined;
  const report = await runMultiModelMcpDiagnostics(state.mcpServers, models);
  schedulePersist(state);
  pushLog(
    'INFO',
    `Multi-model MCP diagnostics complete: ${report.passed_count}/${report.tested_count} models passed`,
  );
  res.json({
    status: 'success',
    report,
  });
});

app.get('/api/orchestrator/status', (_req, res) => {
  const permServers = getPermanentlyAttachedMcpServers(state.mcpServers);
  const readyServers = state.mcpServers.filter((s) => !s.disabled && s.status === 'ready' && s.tools.length > 0);
  const activeModel = normalizeGeminiModel(state.config.model || DEFAULT_GEMINI_MODEL);
  const activeTasks = state.backgroundTasks.slice(0, 12).map((t) => ({
    id: t.id,
    ...continuousManager.getStatus(t.id),
    duration_minutes: t.duration_minutes,
    checkpoints_count: Array.isArray(t.checkpoints) ? t.checkpoints.length : 0,
    last_mcp_error: t.last_mcp_error || '',
    awaiting_approval: Boolean(t.awaiting_approval),
  }));
  const mcpConnected = readyServers.length > 0 && (permServers.length === 0 || permServers.every((s) => s.status === 'ready'));
  const speedProfile = getExecutionSpeedProfile(state.config.execution_speed);
  const capsuleSettings = sanitizeCapsuleSettings(state.config.capsule_settings, DEFAULT_CAPSULE_SETTINGS);
  res.json({
    status: 'success',
    now: Math.floor(Date.now() / 1000),
    active_model: activeModel,
    execution_speed: speedProfile.mode,
    speed_profile: {
      mode: speedProfile.mode,
      label: speedProfile.label,
      description: speedProfile.description,
      cycle_delay_ms: speedProfile.cycleDelayMs,
      typing_speed_ms: speedProfile.typingSpeedMs,
      prefer_compact_screen: speedProfile.preferCompactScreen,
      verify_every_action: speedProfile.verifyEveryAction,
    },
    capsule_settings: capsuleSettings,
    fallback_enabled: state.config.chat_fallback?.enabled === true,
    mcp: {
      connected: mcpConnected,
      server_count: state.mcpServers.length,
      ready_count: readyServers.length,
      total_tools: readyServers.reduce((acc, s) => acc + s.tools.length, 0),
      servers: state.mcpServers.map(sanitizeServerForClient),
    },
    device_status: {
      android_mcp_connected: mcpConnected && readyServers.some((s) => s.tools.some((t) => t.name.startsWith('android_'))),
      paired_devices: state.devices.length,
      online_devices: state.devices.filter((d) => d.online).length,
    },
    model_capabilities: getCachedGeminiCapabilities(),
    model_agents: serializeModelAgents(),
    tasks: activeTasks,
    pending_approvals: state.approvals.filter((a) => a.status === 'pending'),
    execution_feed: getExecutionFeed(40),
  });
});

app.post('/api/orchestrator/speed', (req, res) => {
  const mode = normalizeExecutionSpeed(req.body?.mode ?? req.body?.execution_speed);
  state.config.execution_speed = mode;
  schedulePersist(state);
  const profile = EXECUTION_SPEED_PROFILES[mode];
  pushLog('INFO', `Execution speed mode set to ${profile.label} (${mode})`);
  res.json({
    status: 'success',
    execution_speed: mode,
    speed_profile: {
      mode: profile.mode,
      label: profile.label,
      description: profile.description,
      cycle_delay_ms: profile.cycleDelayMs,
      typing_speed_ms: profile.typingSpeedMs,
      prefer_compact_screen: profile.preferCompactScreen,
      verify_every_action: profile.verifyEveryAction,
    },
  });
});

app.get('/api/sync/state', (_req, res) => {
  const permServers = getPermanentlyAttachedMcpServers(state.mcpServers);
  const readyServers = state.mcpServers.filter((s) => !s.disabled && s.status === 'ready' && s.tools.length > 0);
  const mcpConnected = readyServers.length > 0 && (permServers.length === 0 || permServers.every((s) => s.status === 'ready'));
  const activeModel = normalizeGeminiModel(state.config.model || DEFAULT_GEMINI_MODEL);
  const speedProfile = getExecutionSpeedProfile(state.config.execution_speed);
  const capsuleSettings = sanitizeCapsuleSettings(state.config.capsule_settings, DEFAULT_CAPSULE_SETTINGS);

  const recentConversations = Array.from(state.sessions.values())
    .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))
    .slice(0, 12)
    .map((s) => ({
      session_id: s.session_id,
      title: s.title || 'New Chat',
      preview: s.preview || '',
      message_count: s.message_count || s.messages.length,
      updated_at: s.updated_at,
      model: s.settings?.model || activeModel,
    }));

  const activeTasks = state.backgroundTasks.slice(0, 20).map((t) => ({
    id: t.id,
    title: t.title,
    status: t.status,
    model: t.model || activeModel,
    run_count: t.run_count,
    duration_minutes: t.duration_minutes,
    elapsed_seconds: t.elapsed_seconds || 0,
    summary: t.summary || '',
    updated_at: t.updated_at,
    ends_at: t.ends_at || null,
    mcp_calls_count: t.mcp_calls_count || 0,
    checkpoints_count: Array.isArray(t.checkpoints) ? t.checkpoints.length : 0,
    last_mcp_error: t.last_mcp_error || '',
    awaiting_approval: Boolean(t.awaiting_approval),
  }));

  res.json({
    status: 'success',
    server_time: Math.floor(Date.now() / 1000),
    active_model: activeModel,
    execution_speed: speedProfile.mode,
    fallback_enabled: state.config.chat_fallback?.enabled === true,
    capsule_settings: capsuleSettings,
    mcp: {
      connected: mcpConnected,
      server_count: state.mcpServers.length,
      ready_count: readyServers.length,
      total_tools: readyServers.reduce((acc, s) => acc + s.tools.length, 0),
    },
    device_status: {
      android_mcp_connected: mcpConnected && readyServers.some((s) => s.tools.some((t) => t.name.startsWith('android_'))),
      paired_devices: state.devices.length,
      online_devices: state.devices.filter((d) => d.online).length,
    },
    active_tasks: activeTasks,
    active_calls: callingManager.getActiveCalls().map((c) => ({
      id: c.id,
      status: c.status,
      direction: c.direction,
      provider: c.provider,
      recipient_name: c.recipient_name,
      recipient_phone: c.recipient_phone,
      started_at: c.started_at || c.created_at,
      answered_at: c.answered_at || null,
      duration_sec: c.duration_sec || 0,
      muted: Boolean(c.muted),
      speaker_on: Boolean(c.speaker_on),
      paused: Boolean(c.paused),
      language: c.language,
      objective: c.plan?.objective || c.user_instruction,
      last_transcript: c.transcript.length ? c.transcript[c.transcript.length - 1] : null,
    })),
    calling_provider_configured: callingManager.getClientSafeConfig().configured,
    recent_conversations: recentConversations,
    available_models: GEMINI_CHAT_MODELS,
  });
});

app.post('/api/sync/preferences', (req, res) => {
  const body = req.body || {};
  if (typeof body.active_model === 'string' && body.active_model.trim()) {
    state.config.model = normalizeGeminiModel(body.active_model.trim());
  }
  if (body.execution_speed !== undefined) {
    state.config.execution_speed = normalizeExecutionSpeed(body.execution_speed);
  }
  if (body.capsule_settings && typeof body.capsule_settings === 'object') {
    state.config.capsule_settings = sanitizeCapsuleSettings(
      body.capsule_settings,
      sanitizeCapsuleSettings(state.config.capsule_settings, DEFAULT_CAPSULE_SETTINGS),
    );
  }
  schedulePersist(state);
  res.json({
    status: 'success',
    active_model: normalizeGeminiModel(state.config.model || DEFAULT_GEMINI_MODEL),
    execution_speed: normalizeExecutionSpeed(state.config.execution_speed),
    capsule_settings: sanitizeCapsuleSettings(state.config.capsule_settings, DEFAULT_CAPSULE_SETTINGS),
  });
});

app.get('/api/companion/capsule-config', (req, res) => {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https');
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || '');
  const origin = host ? `${proto}://${host}` : '';
  res.json({
    status: 'success',
    backend_url: origin,
    sync_endpoint: '/api/sync/state',
    preferences_endpoint: '/api/sync/preferences',
    message_endpoint: '/message',
    task_control_endpoints: {
      pause: '/api/tasks/:id/pause',
      resume: '/api/tasks/:id/resume',
      cancel: '/api/tasks/:id/cancel',
    },
    active_model: normalizeGeminiModel(state.config.model || DEFAULT_GEMINI_MODEL),
    execution_speed: normalizeExecutionSpeed(state.config.execution_speed),
    capsule_settings: sanitizeCapsuleSettings(state.config.capsule_settings, DEFAULT_CAPSULE_SETTINGS),
    android_project_path: 'android-companion/',
    download_url: '/api/companion/download',
    apk_build_note: 'Native Android companion source is ready under android-companion/ and downloadable as a ZIP via /api/companion/download. Build the APK in Android Studio or via ./gradlew assembleDebug on a host with JDK 17 + Android SDK 34/35.',
  });
});

let cachedCompanionZip: { buffer: Buffer; builtAtMs: number; fileCount: number } | null = null;

app.get('/api/companion/download', (_req, res) => {
  const srcDir = path.resolve(process.cwd(), 'android-companion');
  if (!fs.existsSync(srcDir)) {
    return res.status(404).json({
      status: 'error',
      message: 'android-companion source directory not found on server.',
    });
  }
  try {
    const now = Date.now();
    if (!cachedCompanionZip || now - cachedCompanionZip.builtAtMs > 15_000) {
      const built = buildZipFromDirectory(srcDir, 'android-companion');
      cachedCompanionZip = { buffer: built.buffer, builtAtMs: now, fileCount: built.fileCount };
    }
    const zipBuf = cachedCompanionZip.buffer;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="cowagent-android-companion.zip"');
    res.setHeader('Content-Length', String(zipBuf.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).end(zipBuf);
  } catch (err: any) {
    return res.status(500).json({
      status: 'error',
      message: `Failed to package companion source: ${err?.message || String(err)}`,
    });
  }
});

// ---------------------------------------------------------------------------
// Memory & Knowledge Wiki
// ---------------------------------------------------------------------------

app.get('/api/memory', (req, res) => {
  const category = String(req.query.category || 'memory');
  const list = Array.from(state.memoryFiles.values())
    .filter((f) => category === 'all' || f.category === category)
    .map(({ content: _omit, ...meta }) => ({
      ...meta,
      filename: meta.path,
      type:
        meta.category === 'evolution'
          ? 'evolution'
          : meta.name.toUpperCase() === 'MEMORY.MD'
            ? 'global'
            : 'daily',
      updated_at: new Date(meta.mtime * 1000).toISOString().replace('T', ' ').slice(0, 16),
    }));
  res.json({ status: 'success', list, total: list.length, page: 1, page_size: 20 });
});

app.get('/api/memory/content', (req, res) => {
  const p = String(req.query.filename || req.query.path || req.query.file || '');
  const item =
    state.memoryFiles.get(p) ||
    Array.from(state.memoryFiles.values()).find((m) => m.name === p);
  if (!item) return res.status(404).json({ status: 'error', message: 'Memory file not found' });
  res.json({ status: 'success', filename: item.path, path: item.path, name: item.name, content: item.content });
});

app.post('/api/memory/content', (req, res) => {
  const p = String(req.body?.path || 'MEMORY.md');
  const content = String(req.body?.content ?? '');
  const existing = state.memoryFiles.get(p);
  state.memoryFiles.set(p, {
    path: p,
    name: path.basename(p),
    title: existing?.title || path.basename(p),
    category: existing?.category || 'memory',
    size: content.length,
    mtime: Math.floor(Date.now() / 1000),
    content,
  });
  res.json({ status: 'success' });
});

app.get('/api/knowledge/list', (_req, res) => {
  const tree = buildKnowledgeTree(state.knowledgeDocs.values());
  res.json({ status: 'success', ...tree, history_dir: 'knowledge/.history' });
});

app.get('/api/knowledge/read', (req, res) => {
  const p = String(req.query.path || '');
  const doc = state.knowledgeDocs.get(p);
  if (!doc) return res.status(404).json({ status: 'error', message: 'Knowledge doc not found' });
  res.json({
    status: 'success',
    path: doc.path,
    name: doc.name,
    title: doc.title,
    content: doc.content,
    mtime: doc.mtime,
  });
});

app.get('/api/knowledge/graph', (_req, res) => {
  res.json(buildKnowledgeGraph(state.knowledgeDocs.values()));
});

app.post('/api/knowledge/action', (req, res) => {
  const body = req.body || {};
  if (body.action === 'write' && body.path) {
    const docPath = String(body.path);
    const content = String(body.content ?? '');
    state.knowledgeDocs.set(docPath, {
      path: docPath,
      folder: docPath.includes('/') ? path.dirname(docPath) : '',
      name: path.basename(docPath),
      title: String(body.title || path.basename(docPath, '.md')),
      content,
      links: [],
      mtime: Math.floor(Date.now() / 1000),
    });
  } else if (body.action === 'delete' && body.path) {
    state.knowledgeDocs.delete(String(body.path));
  }
  res.json({ status: 'success' });
});

// ---------------------------------------------------------------------------
// Workspace, Projects & Artifacts
// ---------------------------------------------------------------------------

app.get('/api/projects', (_req, res) => {
  res.json({
    status: 'success',
    projects: state.projects,
    active_project_id: state.activeProjectId,
    project_order: state.projects.map((p) => p.id),
  });
});

app.post('/api/projects/select', (req, res) => {
  state.activeProjectId = String(req.body?.project_id || state.activeProjectId);
  res.json({ status: 'success', active_project_id: state.activeProjectId });
});

app.get('/api/workspace/tree', (req, res) => {
  const relDir = String(req.query.path || '').replace(/^\/+|\/+$/g, '');
  const entries: Array<{ name: string; path: string; is_dir: boolean; size: number }> = [];
  const seenDirs = new Set<string>();
  for (const [filePath, meta] of state.workspaceFiles.entries()) {
    if (relDir && !filePath.startsWith(relDir + '/')) continue;
    const remainder = relDir ? filePath.slice(relDir.length + 1) : filePath;
    const parts = remainder.split('/');
    if (parts.length === 1) {
      entries.push({ name: parts[0], path: filePath, is_dir: false, size: meta.content.length });
    } else if (!seenDirs.has(parts[0])) {
      seenDirs.add(parts[0]);
      entries.push({
        name: parts[0],
        path: relDir ? `${relDir}/${parts[0]}` : parts[0],
        is_dir: true,
        size: 0,
      });
    }
  }
  res.json({ status: 'success', path: relDir, root: '/workspace/cowagent', entries, truncated: false });
});

app.get('/api/workspace/read', (req, res) => {
  const relPath = String(req.query.path || '');
  const file = state.workspaceFiles.get(relPath);
  if (!file) return res.status(404).json({ status: 'error', message: 'File not found' });
  res.json({ status: 'success', path: relPath, content: file.content, size: file.content.length });
});

app.post('/api/workspace/write', (req, res) => {
  const relPath = String(req.body?.path || '');
  if (!relPath) return res.status(400).json({ status: 'error', message: 'Missing path' });
  state.workspaceFiles.set(relPath, { content: String(req.body?.content ?? ''), mtime: Date.now() });
  res.json({ status: 'success', path: relPath });
});

app.get('/api/workspace/search', (req, res) => {
  const q = String(req.query.q || '').toLowerCase();
  const matches = Array.from(state.workspaceFiles.entries())
    .filter(([p, meta]) => p.toLowerCase().includes(q) || meta.content.toLowerCase().includes(q))
    .map(([p, meta]) => ({ path: p, name: path.basename(p), is_dir: false, size: meta.content.length }));
  res.json({ status: 'success', entries: matches });
});

app.get('/api/artifacts', (req, res) => {
  const kind = String(req.query.kind || 'all');
  const q = String(req.query.q || '').toLowerCase();
  const items = state.artifacts.filter((a) => {
    if (kind && kind !== 'all' && a.kind !== kind) return false;
    if (q && !a.file_name.toLowerCase().includes(q)) return false;
    return true;
  });
  res.json({ status: 'success', items, total: items.length, has_more: false });
});

app.post('/api/artifacts/pin', (req, res) => {
  const art = state.artifacts.find((a) => a.id === req.body?.id || a.abs_path === req.body?.abs_path);
  if (art) art.pinned = Boolean(req.body?.pinned ?? !art.pinned);
  res.json({ status: 'success' });
});

app.post('/api/artifacts/rename', (req, res) => {
  const art = state.artifacts.find((a) => a.id === req.body?.id || a.abs_path === req.body?.abs_path);
  if (art && req.body?.name) art.file_name = String(req.body.name);
  res.json({ status: 'success' });
});

app.post('/api/artifacts/delete', (req, res) => {
  state.artifacts = state.artifacts.filter((a) => a.id !== req.body?.id && a.abs_path !== req.body?.abs_path);
  res.json({ status: 'success' });
});

// ---------------------------------------------------------------------------
// Scheduler, Task Board & Approvals
// ---------------------------------------------------------------------------

function formatSchedulerTask(t: (typeof state.schedulerTasks)[number]) {
  return {
    ...t,
    schedule: {
      type: t.schedule_type,
      expression: t.cron_expr,
    },
    action: {
      content: t.prompt,
      task_description: t.prompt,
    },
    next_run_at: t.next_run_at ? new Date(t.next_run_at * 1000).toISOString() : null,
    last_run_at: t.last_run_at ? new Date(t.last_run_at * 1000).toISOString() : null,
  };
}

function formatSchedulerRun(r: SchedulerRunRecord) {
  return {
    ...r,
    run_id: r.id,
    trigger: 'scheduled',
    started_at: new Date(r.started_at * 1000).toISOString(),
    ended_at: new Date(r.finished_at * 1000).toISOString(),
    output_preview: r.summary,
    error: '',
  };
}

app.get('/api/scheduler', (_req, res) => {
  res.json({ status: 'success', tasks: state.schedulerTasks.map(formatSchedulerTask) });
});

app.get('/api/scheduler/runs', (_req, res) => {
  res.json({ status: 'success', runs: state.schedulerRuns.map(formatSchedulerRun), total: state.schedulerRuns.length });
});

app.get('/api/scheduler/runs/detail', (req, res) => {
  const runId = String(req.query.run_id || '');
  const run = state.schedulerRuns.find((r) => r.id === runId);
  if (!run) return res.status(404).json({ status: 'error', message: 'Run not found' });
  res.json({ status: 'success', run: { ...formatSchedulerRun(run), output: run.output } });
});

app.get('/api/scheduler/instances', (_req, res) => {
  res.json({ status: 'success', instances: [] });
});

app.get('/api/scheduler/recipients', (_req, res) => {
  res.json({ status: 'success', recipients: [{ id: 'web', label: 'Web Console' }] });
});

app.get('/api/scheduler/upcoming', (_req, res) => {
  res.json({ status: 'success', items: state.schedulerTasks.filter((t) => t.enabled) });
});

app.get('/api/scheduler/calendar', (_req, res) => {
  res.json({ status: 'success', slots: [], tasks: state.schedulerTasks });
});

app.post('/api/scheduler/create', (req, res) => {
  const body = req.body || {};
  const nowSec = Math.floor(Date.now() / 1000);
  const task = {
    id: `sched_${Date.now()}`,
    name: String(body.name || 'Scheduled Task'),
    prompt: String(body.prompt || ''),
    schedule_type: (body.schedule_type || 'cron') as 'cron' | 'interval' | 'once',
    cron_expr: String(body.cron_expr || '0 9 * * *'),
    enabled: true,
    agent_id: String(body.agent_id || state.defaultAgentId),
    target_channel: String(body.target_channel || 'web'),
    last_run_at: null,
    next_run_at: nowSec + 3600,
    status: 'active' as const,
    last_status: 'idle' as const,
  };
  state.schedulerTasks.unshift(task);
  schedulePersist(state);
  res.json({ status: 'success', task });
});

app.post('/api/scheduler/toggle', (req, res) => {
  const task = state.schedulerTasks.find((t) => t.id === req.body?.id || t.id === req.body?.task_id);
  if (task) {
    task.enabled = !task.enabled;
    task.status = task.enabled ? 'active' : 'paused';
    schedulePersist(state);
  }
  res.json({ status: 'success', task });
});

app.post('/api/scheduler/delete', (req, res) => {
  const id = req.body?.id || req.body?.task_id;
  state.schedulerTasks = state.schedulerTasks.filter((t) => t.id !== id);
  schedulePersist(state);
  res.json({ status: 'success' });
});

app.post('/api/scheduler/run', (req, res) => {
  const task = state.schedulerTasks.find((t) => t.id === req.body?.id || t.id === req.body?.task_id);
  if (task) {
    const nowSec = Math.floor(Date.now() / 1000);
    task.last_run_at = nowSec;
    task.last_status = 'success';
    const run: SchedulerRunRecord = {
      id: `run_${Date.now()}`,
      task_id: task.id,
      task_name: task.name,
      agent_id: task.agent_id,
      status: 'success',
      started_at: nowSec,
      finished_at: nowSec + 1,
      duration_ms: 820,
      summary: `Executed "${task.name}" manually from Web Console.`,
      output: 'Completed cleanly.',
    };
    state.schedulerRuns.unshift(run);
    pushLog('INFO', `Ran scheduled task: ${task.name}`);
    return res.json({ status: 'success', run });
  }
  res.status(404).json({ status: 'error', message: 'Task not found' });
});

function computeTaskCounts() {
  const counts: Record<string, number> = {};
  for (const t of state.backgroundTasks) {
    counts[t.status] = (counts[t.status] || 0) + 1;
  }
  return counts;
}

app.get('/api/tasks', (_req, res) => {
  res.json({
    status: 'success',
    enabled: true,
    tasks: state.backgroundTasks,
    counts: computeTaskCounts(),
    total: state.backgroundTasks.length,
  });
});

app.get('/api/tasks/summary', (req, res) => {
  const since = Number(req.query.since || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  const counts = computeTaskCounts();
  const unreadResults = state.backgroundTasks.filter((t) => t.unread).length;
  const pendingApprovals = state.approvals.filter((a) => a.status === 'pending').length;
  const events = since > 0 ? state.taskEvents.filter((e) => e.timestamp > since) : [];
  res.json({
    status: 'success',
    enabled: true,
    now: nowSec,
    counts,
    events,
    total: state.backgroundTasks.length,
    running: counts.running || 0,
    unread: unreadResults,
    unread_results: unreadResults,
    pending_approvals: pendingApprovals,
  });
});

app.get('/api/tasks/inbox', (_req, res) => {
  const items = state.backgroundTasks
    .filter((t) => t.unread || t.status === 'done' || t.status === 'failed')
    .slice(0, 20);
  res.json({ status: 'success', items });
});

app.get('/api/tasks/settings', (_req, res) => {
  const settings = state.config.task_settings || { chat_create: true, max_concurrency: 5 };
  res.json({ status: 'success', settings });
});

app.post('/api/tasks/settings', (req, res) => {
  const body = req.body || {};
  state.config.task_settings = {
    chat_create: body.chat_create !== false,
    max_concurrency: Math.max(1, Math.min(20, Number(body.max_concurrency || 5))),
  };
  schedulePersist(state);
  res.json({ status: 'success', settings: state.config.task_settings });
});

app.get('/api/tasks/targets', (_req, res) => {
  res.json({
    status: 'success',
    bots: [],
    avatars: {},
    targets: state.agents.map((a) => ({ id: a.id, name: a.name })),
  });
});

app.get('/api/tasks/models', (_req, res) => {
  const labels = Object.fromEntries(
    GEMINI_ALL_MODEL_DEFS.filter((m) => m.alias).map((m) => [m.name, m.alias!]),
  );
  res.json({
    status: 'success',
    providers: [
      {
        id: 'gemini',
        label: { zh: 'Google Gemini', en: 'Google Gemini' },
        models: [...GEMINI_CHAT_MODELS],
        labels,
      },
    ],
  });
});

app.post('/api/tasks', (req, res) => {
  const body = req.body || {};
  const prompt = String(body.prompt || '').trim();
  if (!prompt) {
    return res.status(400).json({ status: 'error', message: 'Task prompt is required' });
  }
  const title = String(body.title || prompt).slice(0, 60);
  const task = continuousManager.startOneShot({
    title,
    prompt,
    agentId: String(body.agent_id || state.defaultAgentId),
    model: body.model ? normalizeGeminiModel(String(body.model)) : undefined,
    source: 'manual',
  });
  res.json({ status: 'success', task });
});

app.get('/api/tasks/:id', (req, res) => {
  const task = state.backgroundTasks.find((t) => t.id === Number(req.params.id));
  if (!task) return res.status(404).json({ status: 'error', message: 'Task not found' });
  const approvals = state.approvals.filter((a) => a.task_id === task.id && a.status === 'pending');
  res.json({ status: 'success', task, approvals });
});

app.post('/api/tasks/:id/:action', (req, res) => {
  const id = Number(req.params.id);
  const task = state.backgroundTasks.find((t) => t.id === id);
  if (!task) return res.status(404).json({ status: 'error', message: 'Task not found' });
  const action = req.params.action;
  if (action === 'delete') {
    continuousManager.stopTask(id);
    state.backgroundTasks = state.backgroundTasks.filter((t) => t.id !== id);
    schedulePersist(state);
  } else if (action === 'pause') {
    continuousManager.pauseTask(id);
  } else if (action === 'resume') {
    continuousManager.resumeTask(id);
  } else if (action === 'cancel') {
    continuousManager.stopTask(id);
  } else if (action === 'read') {
    task.unread = false;
    schedulePersist(state);
  } else if (action === 'reply' && req.body?.content) {
    continuousManager.injectFollowUp(id, String(req.body.content));
  }
  res.json({ status: 'success', task });
});

app.get('/api/approvals', (_req, res) => {
  res.json({
    status: 'success',
    approvals: state.approvals.filter((a) => a.status === 'pending'),
  });
});

app.post('/api/approvals/:id/decide', (req, res) => {
  const approval = state.approvals.find((a) => a.id === Number(req.params.id));
  const allow = Boolean(req.body?.allow);
  if (approval) {
    approval.status = allow ? 'approved' : 'denied';
    const task = state.backgroundTasks.find((t) => t.id === approval.task_id);
    if (task && allow && task.status === 'waiting') {
      continuousManager.resumeTask(task.id);
    } else if (task && !allow && task.status === 'waiting') {
      continuousManager.stopTask(task.id);
    }
    schedulePersist(state);
  }
  res.json({ status: 'success' });
});

// ---------------------------------------------------------------------------
// Themes, Menu, Devices, Pairing, Integrations, Assets Sync & Logs
// ---------------------------------------------------------------------------

function resolveRequestOrigin(req: Request): string {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

app.get('/api/themes', (_req, res) => {
  res.json({ status: 'success', themes: [], dir: '' });
});

app.get('/api/menu', (_req, res) => {
  res.json({ status: 'success', menu: state.menu });
});

app.post('/api/menu', (req, res) => {
  state.menu = req.body?.menu ?? null;
  schedulePersist(state);
  res.json({ status: 'success', menu: state.menu });
});

app.get('/api/device', (_req, res) => {
  res.json({
    status: 'success',
    instance: { ...state.deviceSelf, version: state.version },
  });
});

app.patch('/api/device', (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) {
    return res.status(400).json({ status: 'error', message: 'Device name is required' });
  }
  state.deviceSelf.name = name;
  const selfEntry = state.devices.find((d) => d.id === state.deviceSelf.id);
  if (selfEntry) {
    selfEntry.name = name;
    selfEntry.last_seen_at = Math.floor(Date.now() / 1000);
  }
  schedulePersist(state);
  pushLog('INFO', `Renamed console device to "${name}"`);
  res.json({
    status: 'success',
    instance: { ...state.deviceSelf, version: state.version },
  });
});

app.get('/api/devices', (req, res) => {
  const currentId = (req as any).auth?.device?.id || state.deviceSelf.id;
  res.json({
    status: 'success',
    current: currentId,
    instance: { ...state.deviceSelf, version: state.version },
    devices: state.devices.map(({ token: _omit, token_hash: _omitHash, ...pub }) => pub),
  });
});

app.patch('/api/devices/:id', (req, res) => {
  const dev = state.devices.find((d) => d.id === req.params.id);
  if (!dev) return res.status(404).json({ status: 'error', message: 'Device not found' });
  const name = String(req.body?.name || '').trim();
  if (name) {
    dev.name = name;
    if (dev.id === state.deviceSelf.id) state.deviceSelf.name = name;
    schedulePersist(state);
  }
  const { token: _omit, token_hash: _omitHash, ...pub } = dev;
  res.json({ status: 'success', device: pub });
});

app.delete('/api/devices/:id', (req, res) => {
  if (req.params.id === state.deviceSelf.id) {
    return res.status(400).json({ status: 'error', message: 'Cannot remove the active host device' });
  }
  state.devices = state.devices.filter((d) => d.id !== req.params.id);
  state.webSessions = state.webSessions.filter((s) => s.device_id !== req.params.id);
  schedulePersist(state);
  res.json({ status: 'success' });
});

app.get('/api/integrations', (req, res) => {
  const { publicUrl, lanUrls } = collectReachableUrls({
    appUrl: process.env.APP_URL,
    requestOrigin: resolveRequestOrigin(req),
    port: PORT,
  });
  res.json({
    status: 'success',
    public_url: publicUrl,
    lan_urls: lanUrls,
    password_set: isAuthRequired(),
  });
});

app.post('/api/pairing', async (req, res) => {
  try {
    const reqOrigin = resolveRequestOrigin(req);
    const { publicUrl, lanUrls } = collectReachableUrls({
      appUrl: process.env.APP_URL,
      requestOrigin: reqOrigin,
      port: PORT,
    });
    const baseUrlRaw = String(req.body?.base_url || '').trim().replace(/\/+$/, '');
    const urls = Array.from(
      new Set(
        [publicUrl, baseUrlRaw, ...lanUrls, reqOrigin].filter((u) => isReachablePairingUrl(u)),
      ),
    );
    const hasOnlyPrivateDevPreview = urls.length > 0 && urls.every((u) => /ais-dev-.*\.run\.app/i.test(u));
    if (urls.length === 0) {
      return res.json({ status: 'error', reason: 'local_only', message: 'No reachable address found.' });
    }

    const pairingId = `pair_${crypto.randomBytes(6).toString('hex')}`;
    const code = String(crypto.randomInt(100000, 999999));
    const linkParams = new URLSearchParams({ v: '1', c: code });
    for (const u of urls) {
      linkParams.append('u', u);
    }
    const link = `cowagent://pair?${linkParams.toString()}`;
    const qrImage = await QRCode.toDataURL(link, {
      width: 240,
      margin: 1,
      color: { dark: '#0f172a', light: '#ffffff' },
    });

    const expiresIn = 300;
    const nowSec = Math.floor(Date.now() / 1000);
    state.pairings.set(pairingId, {
      pairing_id: pairingId,
      code,
      urls,
      link,
      qr_image: qrImage,
      created_at: nowSec,
      expires_at: nowSec + expiresIn,
      state: 'waiting',
    });

    pushLog('INFO', `Created device pairing session ${pairingId} (${urls[0]})`);
    res.json({
      status: 'success',
      pairing_id: pairingId,
      code,
      urls,
      link,
      qr_image: qrImage,
      expires_in: expiresIn,
      warning: hasOnlyPrivateDevPreview
        ? 'This private ais-dev preview URL requires a browser session cookie and blocks cross-origin pairing from other CowAgent apps. Publish the app to get a public URL for external pairing.'
        : undefined,
    });
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err?.message || 'Failed to create pairing QR code' });
  }
});

app.get('/api/pairing/:id', (req, res) => {
  const rec = state.pairings.get(req.params.id);
  if (!rec) {
    return res.json({ status: 'success', state: 'expired' });
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (rec.state === 'waiting' && nowSec >= rec.expires_at) {
    rec.state = 'expired';
  }
  res.json({
    status: 'success',
    state: rec.state,
    expires_in: Math.max(0, rec.expires_at - nowSec),
    device: rec.device
      ? (({ token: _omit, token_hash: _omitHash, ...pub }) => pub)(rec.device)
      : undefined,
  });
});

app.post('/auth/pair', (req, res) => {
  const clientIp = getClientKey(req);
  const pairBucket = `pair:${clientIp}`;
  const lockState = checkRateLimit(pairBucket, 8);
  if (lockState.locked) {
    return res.status(429).json({
      status: 'error',
      reason: 'locked',
      retry_after: lockState.retryAfter,
      message: 'Too many pairing attempts. Please try again later.',
    });
  }

  const rawCode = String(req.body?.code || '').trim().replace(/[\s-]+/g, '');
  const deviceMeta = req.body?.device || {};
  if (!rawCode) {
    return res.status(400).json({ status: 'error', reason: 'invalid_code', message: 'Pairing code is required.' });
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const matching = Array.from(state.pairings.values()).find(
    (p) => p.code.replace(/[\s-]+/g, '') === rawCode && p.state === 'waiting' && nowSec < p.expires_at,
  );
  if (!matching) {
    const failed = recordFailedAttempt(pairBucket, 8);
    if (failed.locked) {
      return res.status(429).json({
        status: 'error',
        reason: 'locked',
        retry_after: failed.retryAfter,
        message: 'Too many invalid pairing attempts.',
      });
    }
    return res.status(401).json({ status: 'error', reason: 'invalid_code', message: 'Invalid or expired pairing code.' });
  }

  clearFailedAttempts(pairBucket);
  const token = `cw_dev_${crypto.randomBytes(20).toString('hex')}`;
  const devId = `dev_${crypto.randomBytes(5).toString('hex')}`;
  const platform = String(deviceMeta.platform || req.body?.platform || 'other');
  const devName = String(deviceMeta.name || req.body?.device_name || `${platform.toUpperCase()} Companion`).slice(0, 60);
  const record: DeviceRecord = {
    id: devId,
    name: devName,
    platform,
    via: 'pairing',
    app_version: String(deviceMeta.app_version || ''),
    origin: String(req.headers.origin || ''),
    last_ip: clientIp,
    online: true,
    created_at: nowSec,
    last_seen_at: nowSec,
    token_hash: hashOpaqueToken(token),
  };
  state.devices.push(record);
  matching.state = 'paired';
  matching.device = record;
  schedulePersist(state);
  pushLog('INFO', `Paired remote device: ${devName} (${platform})`);

  res.json({
    status: 'success',
    device_id: devId,
    token,
    instance: {
      id: state.deviceSelf.id,
      name: state.deviceSelf.name,
      version: state.version,
      managed: state.deviceSelf.managed,
    },
  });
});

app.get('/api/assets/status', (_req, res) => {
  res.json({ status: 'success', enabled: false, initialized: false, peers: [] });
});

app.get('/api/assets/log', (_req, res) => {
  res.json({ status: 'success', commits: [], total: 0 });
});

app.get('/api/shares', (_req, res) => {
  res.json({ status: 'success', shares: [] });
});

app.get('/api/logs', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  const initialContent = state.logs.slice(-200).join('\n') + (state.logs.length ? '\n' : '');
  res.write(`data: ${JSON.stringify({ type: 'init', content: initialContent })}\n\n`);
  logSubscribers.add(res);
  req.on('close', () => {
    logSubscribers.delete(res);
  });
});

app.get('/api/logs/download', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="cowagent.log"');
  res.send(state.logs.join('\n') + '\n');
});

// ---------------------------------------------------------------------------
// Static Assets & Console Shell
// ---------------------------------------------------------------------------

app.get('/manifest.webmanifest', (_req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(STATIC_ROOT, 'pwa', 'manifest.webmanifest'));
});

app.get('/sw.js', (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.sendFile(path.join(STATIC_ROOT, 'sw.js'));
});

for (const iconFile of [
  'pwa-192x192.png',
  'pwa-512x512.png',
  'pwa-maskable-512x512.png',
  'apple-touch-icon.png',
  'icon.svg',
  'favicon.ico',
]) {
  app.get(`/${iconFile}`, (_req, res) => {
    const publicPath = path.join(PUBLIC_ROOT, iconFile);
    const fallbackPath = path.join(STATIC_ROOT, iconFile);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    if (fs.existsSync(publicPath)) {
      return res.sendFile(publicPath);
    }
    if (fs.existsSync(fallbackPath)) {
      return res.sendFile(fallbackPath);
    }
    res.status(404).end();
  });
}

app.get('/instance-sw.js', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(STATIC_ROOT, 'instance-sw.js'));
});

app.use('/assets', express.static(STATIC_ROOT, { maxAge: 0 }));

const CONSOLE_ROUTES = [
  '/',
  '/chat',
  '/agents',
  '/agents/:sub',
  '/artifacts',
  '/artifacts/:sub',
  '/settings',
  '/settings/:sub',
  '/skills',
  '/skills/:sub',
  '/capabilities',
  '/capabilities/:sub',
  '/memory',
  '/memory/:sub',
  '/knowledge',
  '/knowledge/:sub',
  '/integrations',
  '/integrations/:sub',
  '/channels',
  '/channels/:sub',
  '/scheduler',
  '/scheduler/:sub',
  '/calling',
  '/calling/:sub',
  '/firebase-gemini',
  '/firebase-gemini/:sub',
  '/logs',
  '/logs/:sub',
  '/m/:id',
  '/task/:id',
];

app.get(CONSOLE_ROUTES, (_req, res) => {
  try {
    const html = renderConsoleHtml(WEB_ROOT, String(state.config.cow_lang || 'en'));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.send(html);
  } catch (err: any) {
    res.status(500).send(`Failed to render CowAgent Console: ${err?.message || err}`);
  }
});

// Safe fallback for any unhandled asset path
app.get('/api/file', (req, res) => {
  const rel = String(req.query.path || '');
  const resolved = resolveSafePath(STATIC_ROOT, rel);
  if (!resolved || !fs.existsSync(resolved)) {
    return res.status(404).json({ status: 'error', message: 'File not found' });
  }
  res.sendFile(resolved);
});

// =========================================================================
// AUTONOMOUS REAL-WORLD AI TELEPHONE CALLING ROUTES
// =========================================================================

app.get('/api/calling/status', (req, res) => {
  res.json({
    status: 'success',
    ...callingManager.getSnapshot(getRequestOrigin(req)),
  });
});

app.post('/api/calling/config', (req, res) => {
  try {
    const updated = callingManager.updateConfig(req.body || {});
    pushLog('INFO', `Telephony config updated (provider=${updated.provider}, configured=${updated.configured})`);
    res.json({ status: 'success', provider_config: updated });
  } catch (err: any) {
    res.status(400).json({ status: 'error', message: err?.message || 'Failed to update telephony configuration.' });
  }
});

app.post('/api/calling/parse', (req, res) => {
  const text = String(req.body?.text || req.body?.instruction || '').trim();
  const parsed = parseCallingCommand(text);
  const resolved = callingManager.resolveRecipient({
    phone: parsed.phoneNumber,
    recipientQuery: parsed.recipientQuery,
  });
  res.json({ status: 'success', parsed, recipient_resolution: resolved });
});

app.post('/api/calling/prepare', async (req, res) => {
  const body = req.body || {};
  const instruction = String(body.user_instruction || body.instruction || '').trim();
  if (!instruction) {
    return res.status(400).json({ status: 'error', message: 'Please describe who to call and the objective.' });
  }
  try {
    const result = await callingManager.prepareCallDraft({
      user_instruction: instruction,
      recipient_name: body.recipient_name ? String(body.recipient_name).trim() : undefined,
      phone: body.phone ? String(body.phone).trim() : undefined,
      workflow_id: body.workflow_id ? String(body.workflow_id).trim() : undefined,
      language: body.language,
      voice: body.voice ? String(body.voice).trim() : undefined,
      max_duration_sec: body.max_duration_sec !== undefined ? Number(body.max_duration_sec) : undefined,
      recording_consent: body.recording_consent !== undefined ? Boolean(body.recording_consent) : undefined,
      previous_call_id: body.previous_call_id ? String(body.previous_call_id).trim() : undefined,
      idempotency_key: body.idempotency_key ? String(body.idempotency_key).trim() : undefined,
      represents: body.represents ? String(body.represents).trim() : undefined,
    });
    if (!result.ok) {
      return res.status(result.ambiguous ? 409 : 400).json({
        status: 'error',
        message: result.error,
        ambiguous: result.ambiguous,
      });
    }
    res.json({ status: 'success', call: result.call });
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err?.message || 'Failed to prepare call draft.' });
  }
});

app.post('/api/calling/calls/:id/authorize-dial', async (req, res) => {
  const callId = String(req.params.id || '').trim();
  const authorized = req.body?.authorized === true;
  const result = await callingManager.authorizeAndDialCall(callId, {
    authorized,
    idempotency_key: req.body?.idempotency_key ? String(req.body.idempotency_key) : undefined,
    fallbackOrigin: getRequestOrigin(req),
  });
  if (!result.ok) {
    return res.status(400).json({
      status: 'error',
      message: result.error,
      missing_fields: result.missing_fields,
      call: result.call,
    });
  }
  pushLog('INFO', `Outbound telephone call initiated (${callId} -> ${result.call?.recipient_phone})`);
  res.json({ status: 'success', call: result.call });
});

app.post('/api/calling/calls/:id/control', (req, res) => {
  const call = callingManager.calls.find((c) => c.id === req.params.id);
  if (!call) return res.status(404).json({ status: 'error', message: 'Call not found.' });
  const action = String(req.body?.action || '').trim().toLowerCase();
  if (action === 'mute') call.muted = true;
  else if (action === 'unmute') call.muted = false;
  else if (action === 'speaker_on') call.speaker_on = true;
  else if (action === 'speaker_off') call.speaker_on = false;
  else if (action === 'pause') call.paused = true;
  else if (action === 'resume') call.paused = false;
  else if (typeof req.body?.muted === 'boolean') call.muted = req.body.muted;
  else if (typeof req.body?.speaker_on === 'boolean') call.speaker_on = req.body.speaker_on;
  else if (typeof req.body?.paused === 'boolean') call.paused = req.body.paused;
  callingManager.audit('call_control', `Control action "${action || 'update'}" applied`, { call_id: call.id, actor: 'user' });
  callingManager.save();
  liveBridgeHub.broadcastControl('call:updated', call);
  res.json({ status: 'success', call });
});

app.post('/api/calling/calls/:id/instruct', (req, res) => {
  const call = callingManager.calls.find((c) => c.id === req.params.id);
  if (!call) return res.status(404).json({ status: 'error', message: 'Call not found.' });
  const instruction = String(req.body?.instruction || req.body?.text || '').trim();
  if (!instruction) return res.status(400).json({ status: 'error', message: 'Instruction text is required.' });
  call.user_steering_notes.push({ text: instruction, timestamp: Math.floor(Date.now() / 1000) });
  const delivered = liveBridgeHub.sendLiveInstruction(call.id, instruction);
  callingManager.audit('live_instruction', instruction.slice(0, 200), { call_id: call.id, actor: 'user' });
  callingManager.save();
  liveBridgeHub.broadcastControl('call:updated', call);
  res.json({ status: 'success', delivered_live: delivered, call });
});

app.post('/api/calling/calls/:id/interrupt', (req, res) => {
  const call = callingManager.calls.find((c) => c.id === req.params.id);
  if (!call) return res.status(404).json({ status: 'error', message: 'Call not found.' });
  const interrupted = liveBridgeHub.interruptCallAi(call.id);
  callingManager.audit('call_interrupted', 'User interrupted AI speech output', { call_id: call.id, actor: 'user' });
  callingManager.save();
  res.json({ status: 'success', interrupted });
});

app.post('/api/calling/calls/:id/dtmf', async (req, res) => {
  const call = callingManager.calls.find((c) => c.id === req.params.id);
  if (!call) return res.status(404).json({ status: 'error', message: 'Call not found.' });
  const digits = String(req.body?.digits || '').replace(/[^0-9*#]/g, '').slice(0, 12);
  if (!digits) return res.status(400).json({ status: 'error', message: 'Valid DTMF digits (0-9, *, #) required.' });
  call.dtmf_sent.push(digits);
  if (!call.provider_call_id) {
    callingManager.save();
    return res.status(400).json({ status: 'error', message: 'Call is not active on a telephony provider yet.' });
  }
  const adapter = getTelephonyAdapter(call.provider);
  const result = await adapter.sendDtmf(callingManager.config, call.provider_call_id, digits);
  callingManager.audit('dtmf_sent', `DTMF "${digits}" (${result.ok ? 'ok' : result.error || 'failed'})`, { call_id: call.id, actor: 'user' });
  callingManager.save();
  res.json({ status: result.ok ? 'success' : 'error', message: result.error, dtmf_sent: call.dtmf_sent });
});

app.post('/api/calling/calls/:id/transfer', async (req, res) => {
  const call = callingManager.calls.find((c) => c.id === req.params.id);
  if (!call) return res.status(404).json({ status: 'error', message: 'Call not found.' });
  const normalized = normalizePhoneE164(String(req.body?.target_number || ''), call.country_code || 'IN');
  if (!normalized.valid) return res.status(400).json({ status: 'error', message: normalized.error || 'Invalid target phone number.' });
  if (!call.provider_call_id) return res.status(400).json({ status: 'error', message: 'Call is not active on a telephony provider yet.' });
  const adapter = getTelephonyAdapter(call.provider);
  const result = await adapter.transferCall(callingManager.config, call.provider_call_id, normalized.e164);
  callingManager.audit('call_transfer', `Transfer to ${normalized.e164} (${result.ok ? 'ok' : result.error || 'failed'})`, { call_id: call.id, actor: 'user' });
  callingManager.save();
  res.json({ status: result.ok ? 'success' : 'error', message: result.error, target_number: normalized.e164 });
});

app.post('/api/calling/calls/:id/end', async (req, res) => {
  const call = callingManager.calls.find((c) => c.id === req.params.id);
  if (!call) return res.status(404).json({ status: 'error', message: 'Call not found.' });
  if (call.provider_call_id && ['initiating', 'ringing', 'connected', 'paused'].includes(call.status)) {
    const adapter = getTelephonyAdapter(call.provider);
    await adapter.hangupCall(callingManager.config, call.provider_call_id).catch(() => {});
  }
  liveBridgeHub.closeCallBridge(call.id);
  const now = Math.floor(Date.now() / 1000);
  if (!['completed', 'busy', 'no_answer', 'rejected', 'failed', 'voicemail', 'cancelled'].includes(call.status)) {
    call.status = call.status === 'awaiting_authorization' ? 'cancelled' : 'completed';
    call.ended_at = now;
    if (call.answered_at && !call.duration_sec) call.duration_sec = Math.max(0, now - call.answered_at);
  }
  callingManager.audit('call_ended', `Call ended by user (status=${call.status})`, { call_id: call.id, actor: 'user' });
  const report = await callingManager.generateSummaryReport(call.id);
  liveBridgeHub.broadcastControl('call:updated', call);
  res.json({ status: 'success', call, summary_report: report });
});

app.post('/api/calling/calls/:id/summary', async (req, res) => {
  const report = await callingManager.generateSummaryReport(String(req.params.id || ''));
  if (!report) return res.status(404).json({ status: 'error', message: 'Call not found.' });
  res.json({ status: 'success', summary_report: report });
});

app.delete('/api/calling/calls/:id/transcript', (req, res) => {
  const ok = callingManager.deleteCallTranscript(String(req.params.id || ''));
  if (!ok) return res.status(404).json({ status: 'error', message: 'Call not found.' });
  res.json({ status: 'success' });
});

app.get('/api/calling/contacts', (req, res) => {
  const q = String(req.query.q || '').trim();
  res.json({ status: 'success', contacts: callingManager.searchContacts(q) });
});

app.post('/api/calling/contacts', (req, res) => {
  const result = callingManager.upsertContact({
    name: String(req.body?.name || ''),
    phone: String(req.body?.phone || ''),
    country: req.body?.country ? String(req.body.country) : undefined,
    email: req.body?.email ? String(req.body.email) : undefined,
    company: req.body?.company ? String(req.body.company) : undefined,
    notes: req.body?.notes ? String(req.body.notes) : undefined,
    source: req.body?.source === 'android' || req.body?.source === 'crm' ? req.body.source : 'manual',
    do_not_call: Boolean(req.body?.do_not_call),
  });
  if (!result.ok) return res.status(400).json({ status: 'error', message: result.error });
  res.json({ status: 'success', contact: result.contact });
});

app.post('/api/calling/contacts/sync', (req, res) => {
  const items = Array.isArray(req.body?.contacts) ? req.body.contacts.slice(0, 500) : [];
  let added = 0;
  const errors: string[] = [];
  for (const item of items) {
    const r = callingManager.upsertContact({
      name: String(item?.name || ''),
      phone: String(item?.phone || ''),
      country: item?.country ? String(item.country) : undefined,
      source: 'android',
    });
    if (r.ok) added++;
    else if (r.error) errors.push(`${item?.name || item?.phone}: ${r.error}`);
  }
  res.json({ status: 'success', synced: added, skipped: errors.length, errors: errors.slice(0, 10) });
});

app.delete('/api/calling/contacts/:id', (req, res) => {
  const ok = callingManager.deleteContact(String(req.params.id || ''));
  if (!ok) return res.status(404).json({ status: 'error', message: 'Contact not found.' });
  res.json({ status: 'success' });
});

app.post('/api/calling/blocked', (req, res) => {
  const phone = String(req.body?.phone || '').trim();
  const block = req.body?.block !== false;
  const r = callingManager.setBlockedNumber(phone, block);
  if (!r.ok) return res.status(400).json({ status: 'error', message: r.error });
  res.json({ status: 'success', phone: r.phone, blocked_numbers: Array.from(callingManager.blockedNumbers) });
});

app.post('/api/calling/workflows', (req, res) => {
  const name = String(req.body?.name || '').trim();
  const objective = String(req.body?.objective_template || '').trim();
  if (!name || !objective) return res.status(400).json({ status: 'error', message: 'Workflow name and objective are required.' });
  const wf: CallWorkflow = {
    id: req.body?.id ? String(req.body.id) : `wf_${crypto.randomBytes(4).toString('hex')}`,
    name,
    category: ['personal', 'business', 'research', 'followup', 'customer'].includes(req.body?.category) ? req.body.category : 'business',
    specialist_agent_id: String(req.body?.specialist_agent_id || 'default'),
    description: String(req.body?.description || objective),
    objective_template: objective,
    required_questions: Array.isArray(req.body?.required_questions)
      ? req.body.required_questions.map(String).filter(Boolean).slice(0, 12)
      : String(req.body?.required_questions || '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 12),
    allowed_to_share: Array.isArray(req.body?.allowed_to_share)
      ? req.body.allowed_to_share.map(String).filter(Boolean).slice(0, 10)
      : String(req.body?.allowed_to_share || '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 10),
    must_not_disclose: Array.isArray(req.body?.must_not_disclose)
      ? req.body.must_not_disclose.map(String).filter(Boolean).slice(0, 10)
      : ['Passwords', 'OTP codes', 'Payment card details'],
    default_language: req.body?.default_language || 'hinglish',
    max_duration_sec: Math.max(60, Math.min(1800, Number(req.body?.max_duration_sec || 300))),
    built_in: false,
  };
  const existingIdx = callingManager.workflows.findIndex((w) => w.id === wf.id && !w.built_in);
  if (existingIdx >= 0) callingManager.workflows[existingIdx] = wf;
  else callingManager.workflows.push(wf);
  callingManager.audit('workflow_saved', `Saved workflow "${wf.name}"`, { actor: 'user' });
  callingManager.save();
  res.json({ status: 'success', workflow: wf, workflows: callingManager.workflows });
});

function buildWebhookParams(body: any): Record<string, string> {
  const out: Record<string, string> = {};
  if (body && typeof body === 'object') {
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
  }
  return out;
}

function getWebhookFullUrl(req: Request): string {
  const base = (callingManager.config.public_webhook_base_url || getRequestOrigin(req)).replace(/\/+$/, '');
  return `${base}${req.originalUrl}`;
}

app.post('/api/calling/webhooks/:provider/answer', (req, res) => {
  const provider = String(req.params.provider || 'plivo') as TelephonyProviderId;
  const ok = verifyWebhookSignature(provider, callingManager.config, {
    url: getWebhookFullUrl(req),
    params: buildWebhookParams(req.body),
    rawBody: typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}),
    headers: req.headers,
  });
  if (!ok) {
    callingManager.audit('webhook_rejected', `Rejected answer webhook signature for ${provider}`, { actor: 'webhook', severity: 'warn' });
    return res.status(403).send('Invalid webhook signature');
  }
  const callId = String(req.query.call_id || req.body?.call_id || '');
  const call = callingManager.calls.find((c) => c.id === callId);
  if (!call) return res.status(404).send('Call not found');

  const base = (callingManager.config.public_webhook_base_url || getRequestOrigin(req)).replace(/\/+$/, '');
  const wsUrl = base.replace(/^http/, 'ws') + '/ws/telephony/media';
  const token = callingManager.getStreamToken(call.id);
  const xml = buildAnswerWebhookXml(provider, wsUrl, call.id, {
    recordConsentNotice: call.recording_consent_enabled ? 'This call is assisted by an AI assistant and may be transcribed or recorded.' : undefined,
    streamingToken: token,
  });
  res.setHeader('Content-Type', 'text/xml; charset=utf-8');
  res.send(xml);
});

app.post('/api/calling/webhooks/:provider/status', async (req, res) => {
  const provider = String(req.params.provider || 'plivo') as TelephonyProviderId;
  const ok = verifyWebhookSignature(provider, callingManager.config, {
    url: getWebhookFullUrl(req),
    params: buildWebhookParams(req.body),
    rawBody: typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}),
    headers: req.headers,
  });
  if (!ok) {
    callingManager.audit('webhook_rejected', `Rejected status webhook signature for ${provider}`, { actor: 'webhook', severity: 'warn' });
    return res.status(403).send('Invalid webhook signature');
  }
  const body = req.body || {};
  const rawStatus = String(body.CallStatus || body.Event || body.event_type || body.status || '');
  const providerCallId = String(body.CallSid || body.CallUUID || body.call_control_id || body.provider_call_id || '');
  const durationSec = body.CallDuration !== undefined ? Number(body.CallDuration) : body.Duration !== undefined ? Number(body.Duration) : undefined;
  const answeredBy = String(body.AnsweredBy || body.MachineDetection || '');
  const updated = callingManager.handleWebhookStatus({
    provider,
    callId: req.query.call_id ? String(req.query.call_id) : undefined,
    providerCallId: providerCallId || undefined,
    rawStatus,
    durationSec: Number.isFinite(durationSec) ? durationSec : undefined,
    answeredBy: answeredBy || undefined,
  });
  if (updated && ['completed', 'busy', 'no_answer', 'rejected', 'failed', 'voicemail', 'cancelled'].includes(updated.status)) {
    liveBridgeHub.closeCallBridge(updated.id);
    if (!updated.summary_report) {
      await callingManager.generateSummaryReport(updated.id);
    }
  }
  res.json({ status: 'ok', updated: Boolean(updated) });
});

app.post('/api/calling/webhooks/:provider/inbound', (req, res) => {
  const provider = String(req.params.provider || 'plivo') as TelephonyProviderId;
  const ok = verifyWebhookSignature(provider, callingManager.config, {
    url: getWebhookFullUrl(req),
    params: buildWebhookParams(req.body),
    rawBody: typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}),
    headers: req.headers,
  });
  if (!ok) {
    return res.status(403).send('Invalid webhook signature');
  }
  if (!callingManager.config.inbound_enabled) {
    res.setHeader('Content-Type', 'text/xml; charset=utf-8');
    return res.send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  }
  const from = String(req.body?.From || req.body?.from || 'unknown');
  const norm = normalizePhoneE164(from, 'IN');
  const now = Math.floor(Date.now() / 1000);
  const callId = `call_${crypto.randomBytes(5).toString('hex')}`;
  const inboundCall: CallRecord = {
    id: callId,
    provider,
    provider_call_id: String(req.body?.CallSid || req.body?.CallUUID || ''),
    direction: 'inbound',
    status: 'connected',
    recipient_name: 'Inbound Caller',
    recipient_phone: norm.valid ? norm.e164 : from,
    country_code: norm.valid ? norm.countryCode : 'IN',
    from_number: callingManager.config.from_number,
    specialist_agent_id: 'default',
    user_instruction: 'Answer politely, disclose AI identity, take message or answer inquiry.',
    plan: {
      objective: 'Answer inbound call politely, identify caller, note their message and urgency.',
      recipient_name: 'Inbound Caller',
      recipient_phone: norm.valid ? norm.e164 : from,
      opening_disclosure: 'Hello! You have reached CowAgent, an AI assistant. How can I help you today?',
      key_points: ['Identify caller name and reason for calling', 'Record any callback number or urgency'],
      required_questions: ['May I know your name and how I can help?'],
      allowed_to_share: ['That you are an AI assistant taking a message'],
      must_not_disclose: ['Private user data', 'Location', 'Schedule details', 'OTPs'],
      fallback_behavior: 'Take a concise message and offer to pass it to the user.',
      specialist_agent_id: 'default',
      estimated_duration_min: 3,
      estimated_cost_usd: 0,
      language: callingManager.config.language,
      voice: callingManager.config.voice,
    },
    authorized: true,
    ai_disclosure_required: true,
    recording_consent_enabled: callingManager.config.recording_enabled_default,
    transcript_enabled: callingManager.config.transcript_enabled_default,
    language: callingManager.config.language,
    voice: callingManager.config.voice,
    live_model: callingManager.config.live_model,
    max_duration_sec: callingManager.config.max_call_duration_sec,
    muted: false,
    speaker_on: true,
    paused: false,
    dtmf_sent: [],
    user_steering_notes: [],
    transcript: [],
    estimated_cost_usd: 0,
    duration_sec: 0,
    created_at: now,
    answered_at: now,
    retention_days: callingManager.config.transcript_retention_days,
  };
  callingManager.calls.unshift(inboundCall);
  callingManager.audit('inbound_call', `Inbound call from ${inboundCall.recipient_phone}`, { call_id: callId, actor: 'webhook' });
  callingManager.save();
  liveBridgeHub.broadcastControl('call:updated', inboundCall);

  const base = (callingManager.config.public_webhook_base_url || getRequestOrigin(req)).replace(/\/+$/, '');
  const wsUrl = base.replace(/^http/, 'ws') + '/ws/telephony/media';
  const streamToken = callingManager.mintStreamToken(callId);
  const xml = buildAnswerWebhookXml(provider, wsUrl, callId, {
    recordConsentNotice: inboundCall.recording_consent_enabled ? 'This call may be transcribed or recorded.' : undefined,
    streamingToken: streamToken,
  });
  res.setHeader('Content-Type', 'text/xml; charset=utf-8');
  res.send(xml);
});

// Completely isolated Firebase AI Logic backup provider routes
app.use('/api/firebase-gemini', createFirebaseGeminiRouter());

// Fallback unknown API endpoints cleanly so UI never breaks on optional features
app.use('/api', (_req, res) => {
  res.json({ status: 'success', items: [], data: {} });
});

async function initializeConfiguredMcpServers() {
  for (const srv of state.mcpServers) {
    if (srv.disabled) continue;
    const ok = await ensureMcpServerReady(srv, { force: true });
    if (ok) {
      pushLog('INFO', `MCP server "${srv.name}" permanently connected (${srv.tools.length} live tools loaded)`);
    } else {
      pushLog('WARN', `MCP server "${srv.name}" unavailable: ${srv.lastError || 'unknown error'}`);
    }
  }
}

const httpServer = http.createServer(app);
liveBridgeHub.attachToHttpServer(httpServer);

httpServer.listen(PORT, HOST, () => {
  console.log(`CowAgent Console running at http://${HOST}:${PORT}`);
  console.log(`Calling WebSocket bridges ready on /ws/telephony/media and /ws/calling/control`);
  void initializeConfiguredMcpServers();
});
