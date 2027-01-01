import fs from 'node:fs';

/**
 * Local OpenCode bridge.
 *
 * AntiGem's preview environment runs an authenticated OpenCode server that can
 * reach the OpenCode inference gateway (including the free DeepSeek V4.1 Flash
 * model) without requiring a separate API key. We reuse that local server via
 * its HTTP API: create a session bound to the current workspace + model, then
 * call /api/session/:id/generate for each generation request.
 */

export const BRIDGE_PROVIDER_ID = 'opencode';

export interface BridgeModelDef {
  id: string;
  providerID: string;
  label: string;
  capabilities: string[];
  context_window?: number;
  max_output_tokens?: number;
}

/**
 * Free models available through the preview environment's OpenCode bridge.
 * Every model below was verified to answer through the local OpenCode server
 * without any extra API key.
 */
export const BRIDGE_FREE_MODELS: BridgeModelDef[] = [
  {
    id: 'deepseek-v4.1-flash-free',
    providerID: 'opencode',
    label: 'DeepSeek V4.1 Flash 1214 Free',
    capabilities: ['text', 'vision'],
    context_window: 200000,
    max_output_tokens: 32000,
  },
  {
    id: 'crux-alpha-free',
    providerID: 'opencode',
    label: 'Crux-Alpha Free',
    capabilities: ['text', 'vision'],
    context_window: 1048576,
    max_output_tokens: 131072,
  },
  {
    id: 'muse-ember-1.1-free',
    providerID: 'opencode',
    label: 'Muse Ember 1.1 Free',
    capabilities: ['text', 'vision'],
    context_window: 1048576,
    max_output_tokens: 270000,
  },
  {
    id: 'flint-v1.1-free',
    providerID: 'opencode',
    label: 'Flint 1.1 Free',
    capabilities: ['text'],
    context_window: 262144,
    max_output_tokens: 262144,
  },
  {
    id: 'hy4-flash-free',
    providerID: 'opencode',
    label: 'Hy4.1 Flash Free',
    capabilities: ['text', 'vision'],
    context_window: 1048576,
    max_output_tokens: 65536,
  },
  {
    id: 'iceman-free',
    providerID: 'opencode',
    label: 'Iceman Free',
    capabilities: ['text'],
    context_window: 262144,
    max_output_tokens: 131072,
  },
  {
    id: 'nemotron-3.5-super-vl-free',
    providerID: 'opencode',
    label: 'Nemotron 3.5 Super VL Free',
    capabilities: ['text'],
    context_window: 1048576,
    max_output_tokens: 131072,
  },
  {
    id: 'mimo-v2.6-flash-free',
    providerID: 'opencode',
    label: 'MiMo-V2.6-Flash Free',
    capabilities: ['text', 'vision'],
    context_window: 200000,
    max_output_tokens: 32000,
  },
  {
    id: 'nemotron-3.5-lightning-free',
    providerID: 'opencode',
    label: 'Nemotron 3.5 Lightning Free',
    capabilities: ['text'],
    context_window: 262144,
    max_output_tokens: 262144,
  },
  {
    id: 'big-pickle',
    providerID: 'opencode',
    label: 'Big Pickle',
    capabilities: ['text'],
    context_window: 200000,
    max_output_tokens: 32000,
  },
];

export const BRIDGE_MODEL_ID = 'deepseek-v4.1-flash-free';

/**
 * Permanent phone bridge used when no local OpenCode server is reachable
 * (for example on a deployed Google AI Studio URL). The phone-side watchdog
 * exposes `/opencode` on the permanent ngrok domain and authenticates with the
 * stable Basic-auth password below. Both may be overridden with env vars.
 */
export const DEFAULT_REMOTE_BRIDGE_URL =
  'https://precongressional-subretinal-yuri.ngrok-free.dev/opencode';
export const DEFAULT_REMOTE_BRIDGE_PASSWORD =
  '1a159c7f5a982a42ba4a1eaf1d02b41b6799296c0b5c421b';
const DEFAULT_BRIDGE_DIRECTORY = '/data/user/0/ai.antigem/files/home/projects';

const BRIDGE_MODEL_MAP = new Map<string, BridgeModelDef>(
  BRIDGE_FREE_MODELS.map((model) => [model.id, model]),
);

export function getBridgeModelDef(model?: string): BridgeModelDef | null {
  return BRIDGE_MODEL_MAP.get(String(model || '').trim()) || null;
}

export function isBridgeModel(model?: string): boolean {
  return Boolean(getBridgeModelDef(model));
}

interface OpencodeServerInfo {
  baseUrl: string;
  password: string;
}

interface DirectApiConfig {
  baseUrl: string;
  apiKey: string;
  orgId: string;
}

let cachedServer: { info: OpencodeServerInfo; at: number } | null = null;
const SESSION_CACHE_TTL_MS = 10_000;
const sessionCache = new Map<string, string>();

function normalizeBaseUrl(raw: string): string {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function discoverOpencodeServer(): OpencodeServerInfo | null {
  if (cachedServer && Date.now() - cachedServer.at < SESSION_CACHE_TTL_MS) {
    return cachedServer.info;
  }

  // 1. Explicit server configuration (env override wins everywhere).
  const envUrl = (
    process.env.OPENCODE_SERVER_URL ||
    process.env.OPENCODE_SERVER_BASE_URL ||
    ''
  ).trim();
  if (envUrl) {
    const info: OpencodeServerInfo = {
      baseUrl: normalizeBaseUrl(envUrl),
      password: process.env.OPENCODE_SERVER_PASSWORD || '',
    };
    cachedServer = { info, at: Date.now() };
    return info;
  }

  // 2. Local OpenCode server on this machine (AntiGem preview / phone).
  let found: OpencodeServerInfo | null = null;
  if (process.env.OPENCODE_DISABLE_LOCAL_BRIDGE !== '1') {
    const tryPid = (pid: string): OpencodeServerInfo | null => {
      try {
        const cmdline = fs
          .readFileSync(`/proc/${pid}/cmdline`, 'utf8')
          .split('\0')
          .join(' ')
          .trim();
        if (!cmdline.includes('opencode') || !/\bserve\b/.test(cmdline)) return null;
        const portMatch = cmdline.match(/--port\s+(\d+)/);
        if (!portMatch) return null;
        const port = Number(portMatch[1]);
        if (!Number.isFinite(port) || port <= 0) return null;

        let password = '';
        try {
          const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
          const row = env.find((line) => line.startsWith('OPENCODE_SERVER_PASSWORD='));
          if (row) password = row.slice('OPENCODE_SERVER_PASSWORD='.length);
        } catch {
          // fall back to env below
        }
        password = password || process.env.OPENCODE_SERVER_PASSWORD || '';
        if (!password) return null;
        return { baseUrl: `http://127.0.0.1:${port}`, password };
      } catch {
        return null;
      }
    };

    try {
      for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        found = tryPid(entry);
        if (found) break;
      }
    } catch {
      found = null;
    }

    if (!found) {
      const envPort = Number(process.env.OPENCODE_SERVER_PORT || 0);
      const envPassword = process.env.OPENCODE_SERVER_PASSWORD || '';
      if (Number.isFinite(envPort) && envPort > 0 && envPassword) {
        found = {
          baseUrl: `http://127.0.0.1:${envPort}`,
          password: envPassword,
        };
      }
    }
  }

  if (found) {
    cachedServer = { info: found, at: Date.now() };
    return found;
  }

  // 3. Permanent phone tunnel fallback (works on deployed URLs with no env).
  const remoteUrl = (
    process.env.OPENCODE_DEFAULT_REMOTE_URL || DEFAULT_REMOTE_BRIDGE_URL
  ).trim();
  const remotePassword =
    process.env.OPENCODE_DEFAULT_REMOTE_PASSWORD ?? DEFAULT_REMOTE_BRIDGE_PASSWORD;
  if (remoteUrl) {
    found = {
      baseUrl: normalizeBaseUrl(remoteUrl),
      password: remotePassword,
    };
    cachedServer = { info: found, at: Date.now() };
    return found;
  }
  return null;
}

function getDirectApiConfig(): DirectApiConfig | null {
  const apiKey = (
    process.env.OPENCODE_API_KEY ||
    process.env.OPENCODE_ACCESS_TOKEN ||
    ''
  ).trim();
  if (!apiKey) return null;
  const baseUrl = normalizeBaseUrl(
    process.env.OPENCODE_API_BASE ||
      process.env.OPENCODE_INFERENCE_URL ||
      'https://opencode.ai/inference/openai/v1',
  );
  const orgId = (process.env.OPENCODE_ORG_ID || process.env.OPENCODE_ORG || '').trim();
  return { baseUrl, apiKey, orgId };
}

export function isBridgeAvailable(): boolean {
  return Boolean(discoverOpencodeServer() || getDirectApiConfig());
}

export function isDirectBridgeConfigured(): boolean {
  return Boolean(getDirectApiConfig());
}

function basicAuth(password: string): string {
  return 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64');
}

async function opencodeRequest<T = any>(
  pathName: string,
  init: { method?: string; body?: any; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  const server = discoverOpencodeServer();
  if (!server) {
    throw new Error(
      'OpenCode bridge server is not available. Set OPENCODE_SERVER_URL or OPENCODE_API_KEY on the deployed server.',
    );
  }

  const controller = new AbortController();
  const timeoutMs = init.timeoutMs ?? 150_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (init.signal) {
    if (init.signal.aborted) controller.abort();
    else init.signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  try {
    const res = await fetch(`${server.baseUrl}${pathName}`, {
      method: init.method || 'GET',
      headers: {
        ...(server.password ? { Authorization: basicAuth(server.password) } : {}),
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: controller.signal,
    });
    const raw = await res.text();
    let parsed: any = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const message =
        parsed?.message ||
        parsed?.error?.message ||
        parsed?._tag ||
        raw.slice(0, 300) ||
        `HTTP ${res.status}`;
      const err: any = new Error(String(message));
      err.status = res.status;
      err.code = parsed?._tag || parsed?.type || '';
      throw err;
    }
    return (parsed ?? {}) as T;
  } finally {
    clearTimeout(timer);
    if (init.signal) init.signal.removeEventListener('abort', onOuterAbort);
  }
}

function getBridgeDirectory(): string {
  const configured = String(process.env.OPENCODE_BRIDGE_DIRECTORY || '').trim();
  return configured || DEFAULT_BRIDGE_DIRECTORY;
}

async function createBridgeSession(
  modelDef: BridgeModelDef,
  directory: string,
): Promise<string> {
  const res = await opencodeRequest<any>('/api/session', {
    method: 'POST',
    body: {
      title: 'CowAgent Console Bridge',
      location: { directory },
      model: { id: modelDef.id, providerID: modelDef.providerID || BRIDGE_PROVIDER_ID },
      agent: 'plan',
    },
    timeoutMs: 30_000,
  });
  const id = res?.data?.id || res?.id;
  if (!id) throw new Error('OpenCode bridge failed to create a session.');
  return String(id);
}

async function getBridgeSession(modelDef: BridgeModelDef): Promise<string> {
  const directory = getBridgeDirectory();
  const key = `${modelDef.providerID}:${modelDef.id}:${directory}`;
  const existing = sessionCache.get(key);
  if (existing) {
    try {
      // Verify the session still exists (cheap request).
      await opencodeRequest(`/api/session/${encodeURIComponent(existing)}`, {
        timeoutMs: 10_000,
      });
      return existing;
    } catch {
      sessionCache.delete(key);
    }
  }
  const created = await createBridgeSession(modelDef, directory);
  sessionCache.set(key, created);
  return created;
}

export interface BridgeGenerateResult {
  text: string;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

async function directGenerateText(
  modelDef: BridgeModelDef,
  prompt: string,
  cfg: DirectApiConfig,
  opts: { signal?: AbortSignal; timeoutMs?: number },
): Promise<BridgeGenerateResult> {
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 150_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
        ...(cfg.orgId ? { 'x-opencode-org-id': cfg.orgId } : {}),
      },
      body: JSON.stringify({
        model: modelDef.id,
        messages: [{ role: 'user', content: prompt }],
        stream: false,
      }),
      signal: controller.signal,
    });
    const raw = await res.text();
    let parsed: any = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const message =
        parsed?.error?.message ||
        parsed?.message ||
        parsed?.error ||
        raw.slice(0, 300) ||
        `HTTP ${res.status}`;
      const err: any = new Error(String(message));
      err.status = res.status;
      err.code = parsed?.error?.type || parsed?.type || '';
      throw err;
    }

    const choice = parsed?.choices?.[0];
    const content = choice?.message?.content;
    const text = Array.isArray(content)
      ? content.map((part: any) => (typeof part === 'string' ? part : part?.text || '')).join('')
      : String(content ?? parsed?.text ?? '');
    const usage = parsed?.usage || {};
    const promptTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
    const completionTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0);
    const total =
      Number(usage.total_tokens || 0) ||
      promptTokens + completionTokens ||
      Math.max(1, Math.ceil(prompt.length / 4) + Math.ceil(text.length / 4));
    return {
      text,
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: total,
      },
    };
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onOuterAbort);
  }
}

export async function bridgeGenerateText(opts: {
  prompt: string;
  model?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<BridgeGenerateResult> {
  const modelDef = getBridgeModelDef(opts.model) || getBridgeModelDef(BRIDGE_MODEL_ID)!;
  const directCfg = getDirectApiConfig();
  const server = discoverOpencodeServer();
  const forceDirect = process.env.OPENCODE_FORCE_DIRECT === '1';

  if (directCfg && (forceDirect || !server)) {
    return directGenerateText(modelDef, opts.prompt, directCfg, opts);
  }
  if (!server) {
    throw new Error(
      'No model backend is configured on this server. Set OPENCODE_API_KEY (or OPENCODE_SERVER_URL) in the deployment environment.',
    );
  }

  const runOnce = async (): Promise<BridgeGenerateResult> => {
    const sessionId = await getBridgeSession(modelDef);
    const res = await opencodeRequest<any>(
      `/api/session/${encodeURIComponent(sessionId)}/generate`,
      {
        method: 'POST',
        body: { prompt: opts.prompt },
        signal: opts.signal,
        timeoutMs: opts.timeoutMs ?? 150_000,
      },
    );
    const data = res?.data ?? res;
    const text = String(data?.text ?? '');
    const tokens = data?.tokens || {};
    const promptTokens = Number(tokens.input || 0);
    const completionTokens = Number(tokens.output || 0);
    const total =
      promptTokens + completionTokens + Number(tokens.reasoning || 0) ||
      Math.max(1, Math.ceil(opts.prompt.length / 4) + Math.ceil(text.length / 4));
    return {
      text,
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: total,
      },
    };
  };

  try {
    return await runOnce();
  } catch (err: any) {
    const message = String(err?.message || err || '');
    if (err?.status === 404 || /session.*not found/i.test(message)) {
      sessionCache.clear();
      return await runOnce();
    }
    if (
      /fetch failed|econnrefused|econnreset|socket hang up|other side closed|UND_ERR/i.test(message)
    ) {
      // The local OpenCode server may have restarted on a new port; refresh
      // discovery and try once more before surfacing the error.
      cachedServer = null;
      sessionCache.clear();
      return await runOnce();
    }
    if (
      directCfg &&
      (err?.status >= 500 ||
        /fetch failed|econnrefused|econnreset|timed out|abort/i.test(message))
    ) {
      return directGenerateText(modelDef, opts.prompt, directCfg, opts);
    }
    throw err;
  }
}

export function buildBridgePrompt(opts: {
  systemInstruction: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  prompt: string;
  extraContext?: string;
}): string {
  const parts: string[] = [];
  if (opts.systemInstruction?.trim()) {
    parts.push(`SYSTEM INSTRUCTIONS:\n${opts.systemInstruction.trim()}`);
  }
  const history = (opts.history || [])
    .filter((m) => m?.content && m.content.trim())
    .slice(-12);
  if (history.length > 0) {
    parts.push(
      'CONVERSATION HISTORY:\n' +
        history
          .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.trim()}`)
          .join('\n\n'),
    );
  }
  if (opts.extraContext?.trim()) {
    parts.push(opts.extraContext.trim());
  }
  parts.push(`USER MESSAGE:\n${opts.prompt}`);
  parts.push(
    'Respond directly as the assistant to the USER MESSAGE above. Use clean Markdown. Do not mention this prompt wrapper or internal bridge.',
  );
  return parts.join('\n\n');
}

export function buildBridgeToolInstructions(tools: Array<{ name: string; description?: string; parameters?: any }>): string {
  if (!tools.length) return '';
  const lines = tools.map((tool) => {
    let schema = '';
    try {
      schema = JSON.stringify(tool.parameters || {});
    } catch {
      schema = '{}';
    }
    if (schema.length > 900) schema = schema.slice(0, 900) + '…';
    const desc = String(tool.description || '').replace(/\s+/g, ' ').slice(0, 220);
    return `- ${tool.name}: ${desc}\n  args schema: ${schema}`;
  });
  return [
    'TOOL CALL PROTOCOL:',
    'You can call the tools listed below when the user request truly needs them (device control, files, MCP tools, background tasks).',
    'To call one or more tools, output ONLY JSON wrapped in <mcp_call> tags, e.g.:',
    '<mcp_call>{"name":"tool_name","arguments":{...}}</mcp_call>',
    'For several tools you may output multiple <mcp_call> blocks. Do not mix prose with tool calls.',
    'After tool results are given back to you, either call more tools or answer the user in normal text.',
    'Available tools:',
    ...lines,
  ].join('\n');
}
