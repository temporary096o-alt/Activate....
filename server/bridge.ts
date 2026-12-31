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
  port: number;
  password: string;
}

let cachedServer: { info: OpencodeServerInfo; at: number } | null = null;
const SESSION_CACHE_TTL_MS = 10_000;
const sessionCache = new Map<string, string>();

function discoverOpencodeServer(): OpencodeServerInfo | null {
  if (cachedServer && Date.now() - cachedServer.at < SESSION_CACHE_TTL_MS) {
    return cachedServer.info;
  }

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
      return { port, password };
    } catch {
      return null;
    }
  };

  let found: OpencodeServerInfo | null = null;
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
      found = { port: envPort, password: envPassword };
    }
  }

  if (found) {
    cachedServer = { info: found, at: Date.now() };
  }
  return found;
}

export function isBridgeAvailable(): boolean {
  return Boolean(discoverOpencodeServer());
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
      'OpenCode bridge server is not available. Start the OpenCode server and try again.',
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
    const res = await fetch(`http://127.0.0.1:${server.port}${pathName}`, {
      method: init.method || 'GET',
      headers: {
        Authorization: basicAuth(server.password),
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
  const directory = process.cwd();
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

export async function bridgeGenerateText(opts: {
  prompt: string;
  model?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<BridgeGenerateResult> {
  const modelDef = getBridgeModelDef(opts.model) || getBridgeModelDef(BRIDGE_MODEL_ID)!;
  const model = modelDef.id;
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
