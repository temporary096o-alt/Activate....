import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import dotenv from 'dotenv';

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, any>;
}

export interface McpServerConfig {
  id: string;
  name: string;
  type: 'streamable-http' | 'sse' | 'stdio';
  url?: string;
  localUrl?: string;
  command?: string;
  args?: string[];
  disabled?: boolean;
  isEnvManaged?: boolean;
  hasAuth?: boolean;
  permanentlyAttached?: boolean;
  status: 'ready' | 'pending' | 'failed' | 'needs_auth' | 'disabled';
  tools: McpToolDef[];
  lastError?: string;
  lastCheckedAt?: number;
}

export interface GeminiFunctionTool {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, any>;
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const MACHINE_TYPING_SPEED_MS = 10;
const MACHINE_TYPING_VARIANCE_MS = 0;

const FAST_TYPING_TOOLS = new Set([
  'android_type_append_text',
  'android_type_insert_text',
  'android_type_replace_text',
]);

let cachedDotEnvMtime = -1;
let cachedDotEnvValues: Record<string, string> = {};

function loadDotEnvValues(): Record<string, string> {
  const envPath = path.resolve(process.cwd(), '.env');
  try {
    const stat = fs.statSync(envPath);
    if (stat.mtimeMs !== cachedDotEnvMtime) {
      cachedDotEnvValues = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
      cachedDotEnvMtime = stat.mtimeMs;
    }
    return cachedDotEnvValues;
  } catch {
    return {};
  }
}

export function isPlaceholderMcpUrl(raw?: string): boolean {
  const val = String(raw || '').trim().toLowerCase();
  if (!val) return true;
  return (
    val.includes('example.ngrok-free.dev') ||
    val.includes('example.com') ||
    val.includes('your-ngrok-url') ||
    val === 'http://' ||
    val === 'https://'
  );
}

export function resolveMcpRuntimeEnv(): {
  name: string;
  url: string;
  localUrl: string;
  token: string;
} {
  const fileEnv = loadDotEnvValues();

  const procUrl = (process.env.MCP_SERVER_URL || '').trim();
  const procLocal = (process.env.MCP_SERVER_LOCAL_URL || '').trim();
  const procToken = (process.env.MCP_BEARER_TOKEN || '').trim();
  const procName = (process.env.MCP_SERVER_NAME || '').trim();

  const url = !isPlaceholderMcpUrl(procUrl)
    ? procUrl
    : (fileEnv.MCP_SERVER_URL || '').trim();
  const localUrl = !isPlaceholderMcpUrl(procLocal)
    ? procLocal
    : (fileEnv.MCP_SERVER_LOCAL_URL || '').trim();
  const token = procToken || (fileEnv.MCP_BEARER_TOKEN || '').trim();
  const name = procName || (fileEnv.MCP_SERVER_NAME || '').trim() || 'android-remote-control';

  return { name, url, localUrl, token };
}

export function getEnvMcpConfig(): McpServerConfig | null {
  const env = resolveMcpRuntimeEnv();
  if (!env.url && !env.localUrl) {
    return null;
  }
  return {
    id: 'mcp_android_remote',
    name: env.name,
    type: 'streamable-http',
    url: env.url || env.localUrl,
    localUrl: env.localUrl || undefined,
    disabled: false,
    isEnvManaged: true,
    permanentlyAttached: true,
    hasAuth: Boolean(env.token),
    status: 'pending',
    tools: [],
  };
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1') return true;
  if (net.isIPv4(h)) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
  }
  if (net.isIPv6(h) && (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:'))) {
    return true;
  }
  return false;
}

export function isAllowedMcpUrl(rawUrl: string, allowConfigured = true): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false;
  }
  if (allowConfigured) {
    const env = resolveMcpRuntimeEnv();
    if (rawUrl === env.url || rawUrl === env.localUrl) {
      return true;
    }
  }
  if (parsed.protocol !== 'https:') {
    return false;
  }
  return !isPrivateOrLoopbackHost(parsed.hostname);
}

function parseMcpRpcBody(raw: string): any {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed);
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  for (let i = dataLines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(dataLines[i]);
    } catch {
      // continue looking for valid JSON line
    }
  }
  throw new Error('Invalid MCP server response format');
}

export async function mcpJsonRpc(
  endpoint: string,
  method: string,
  params: Record<string, any> = {},
  options: { token?: string; timeoutMs?: number; allowConfigured?: boolean } = {},
): Promise<any> {
  if (!isAllowedMcpUrl(endpoint, options.allowConfigured !== false)) {
    throw new Error('MCP endpoint URL is not permitted.');
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'ngrok-skip-browser-warning': 'true',
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method,
        params,
      }),
      signal: controller.signal,
    });

    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new Error('MCP response exceeded maximum allowed size.');
    }

    if (res.status === 401 || res.status === 403) {
      const err: any = new Error(`MCP authentication failed (HTTP ${res.status})`);
      err.needsAuth = true;
      throw err;
    }
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    const parsed = parseMcpRpcBody(text);
    if (parsed.error) {
      throw new Error(parsed.error.message || JSON.stringify(parsed.error));
    }
    return parsed.result;
  } finally {
    clearTimeout(timeout);
  }
}

export function sanitizeSchemaForGemini(schema: any): Record<string, any> {
  if (!schema || typeof schema !== 'object') {
    return { type: 'object', properties: {} };
  }
  const type = typeof schema.type === 'string' ? schema.type.toLowerCase() : 'object';
  if (type === 'object') {
    const rawProps = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    const props: Record<string, any> = {};
    for (const [key, val] of Object.entries(rawProps)) {
      if (val && typeof val === 'object') {
        const v = val as Record<string, any>;
        const propType = Array.isArray(v.type)
          ? String(v.type.find((t) => t !== 'null') || 'string').toLowerCase()
          : typeof v.type === 'string'
            ? v.type.toLowerCase()
            : 'string';
        const cleaned: Record<string, any> = {
          type: ['object', 'array', 'string', 'number', 'integer', 'boolean'].includes(propType)
            ? propType
            : 'string',
        };
        if (v.description) cleaned.description = String(v.description).slice(0, 240);
        if (Array.isArray(v.enum) && cleaned.type === 'string') {
          cleaned.enum = v.enum.map(String);
        }
        if (cleaned.type === 'array') {
          cleaned.items = sanitizeSchemaForGemini(v.items || { type: 'string' });
        }
        if (cleaned.type === 'object' && v.properties && Object.keys(v.properties).length > 0) {
          const nested = sanitizeSchemaForGemini(v);
          cleaned.properties = nested.properties;
          if (nested.required) cleaned.required = nested.required;
        }
        props[key] = cleaned;
      }
    }
    const out: Record<string, any> = {
      type: 'object',
      properties: props,
    };
    if (Array.isArray(schema.required)) {
      const req = schema.required.filter((r: any) => typeof r === 'string' && r in out.properties);
      if (req.length > 0) out.required = req;
    }
    return out;
  }
  const simple: Record<string, any> = {
    type: ['array', 'string', 'number', 'integer', 'boolean'].includes(type) ? type : 'string',
  };
  if (schema.description) simple.description = String(schema.description).slice(0, 240);
  if (simple.type === 'array') {
    simple.items = sanitizeSchemaForGemini(schema.items || { type: 'string' });
  }
  return simple;
}

const CORE_ANDROID_TOOLS = new Set([
  'android_get_screen_state',
  'android_open_app',
  'android_list_apps',
  'android_close_app',
  'android_tap',
  'android_double_tap',
  'android_click_node',
  'android_tap_node',
  'android_perform_node_action',
  'android_find_nodes',
  'android_get_node_details',
  'android_type_append_text',
  'android_type_clear_text',
  'android_type_replace_text',
  'android_press_key',
  'android_set_clipboard',
  'android_get_clipboard',
  'android_dismiss_keyboard',
  'android_wait_for_node',
  'android_wait_for_idle',
  'android_swipe',
  'android_scroll',
  'android_press_back',
  'android_press_home',
  'android_wake_screen',
  'android_notification_list',
  'android_notification_open',
  'android_notification_reply',
  'android_shell_exec',
  'android_list_files',
  'android_read_file',
]);

export function selectRelevantMcpTools(
  tools: McpToolDef[],
  prompt: string,
  maxTools = 36,
): McpToolDef[] {
  if (tools.length <= maxTools) return tools;
  const q = prompt.toLowerCase();
  const scored = tools.map((tool) => {
    let score = 0;
    const text = `${tool.name} ${tool.description || ''}`.toLowerCase();
    if (CORE_ANDROID_TOOLS.has(tool.name)) {
      score += 5;
    }
    const tokens = q.split(/[^a-z0-9_]+/).filter((w) => w.length >= 3);
    for (const tok of tokens) {
      if (tool.name.toLowerCase().includes(tok)) score += 6;
      else if (text.includes(tok)) score += 2;
    }
    return { tool, score };
  });
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, maxTools)
    .map((x) => x.tool);
}

export function toGeminiFunctionTools(tools: McpToolDef[]): GeminiFunctionTool[] {
  return tools.map((t) => ({
    type: 'function',
    name: t.name,
    description: (t.description || `Execute MCP tool ${t.name}`).slice(0, 320),
    parameters: sanitizeSchemaForGemini(t.inputSchema),
  }));
}

export function getFastAndroidMacroTools(): GeminiFunctionTool[] {
  return [
    {
      type: 'function',
      name: 'android_fast_type_and_send',
      description:
        'MACHINE-SPEED ONE-SHOT TYPE & SEND: Instantly enters the entire text into an Android text field (tries 1-click clipboard paste first, otherwise max-speed 10ms/char typing with 0 variance) and immediately clicks Send or presses ENTER in a single tool call. Always prefer this over slow raw typing.',
      parameters: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: 'Full message text to insert and send in one shot.',
          },
          node_id: {
            type: 'string',
            description: 'Target text input node_id from android_get_screen_state.',
          },
          by: {
            type: 'string',
            enum: ['text', 'content_desc', 'resource_id', 'class_name'],
            description: 'Optional selector criteria if node_id is not provided.',
          },
          value: {
            type: 'string',
            description: 'Optional selector value matching the text input field.',
          },
          exact_match: {
            type: 'boolean',
            description: 'Exact selector match (default false).',
          },
          clear_first: {
            type: 'boolean',
            description: 'Clear existing text in the input field before typing (default false).',
          },
          submit_node_id: {
            type: 'string',
            description: 'Optional Send button node_id to tap immediately after inserting text.',
          },
          submit_by: {
            type: 'string',
            enum: ['text', 'content_desc', 'resource_id', 'class_name'],
            description: 'Optional selector criteria for the Send button.',
          },
          submit_value: {
            type: 'string',
            description: 'Optional selector value for the Send button (e.g. "Send message" or "Send").',
          },
          press_enter: {
            type: 'boolean',
            description: 'If true and no submit button selector succeeds, press ENTER key immediately (default false).',
          },
        },
        required: ['text'],
      },
    },
  ];
}

export function normalizeMcpToolArgs(
  toolName: string,
  args: Record<string, any> = {},
): Record<string, any> {
  const cleaned: Record<string, any> = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (k === '_noop') continue;
    if (v !== undefined) cleaned[k] = v;
  }
  // Enforce machine-speed typing on every Android typing tool (server default is slow 250ms/char!)
  if (FAST_TYPING_TOOLS.has(toolName)) {
    cleaned.typing_speed = MACHINE_TYPING_SPEED_MS;
    cleaned.typing_speed_variance = MACHINE_TYPING_VARIANCE_MS;
  }
  return cleaned;
}

export async function executeFastTypeAndSend(
  server: McpServerConfig,
  args: Record<string, any>,
): Promise<string> {
  const text = String(args.text ?? '').trim();
  if (!text) {
    throw new Error('text is required for android_fast_type_and_send.');
  }

  const targetSelector: Record<string, any> = {};
  if (args.node_id) {
    targetSelector.node_id = String(args.node_id);
  } else if (args.by && args.value) {
    targetSelector.by = String(args.by);
    targetSelector.value = String(args.value);
    if (typeof args.exact_match === 'boolean') targetSelector.exact_match = args.exact_match;
  }

  const steps: Array<{ step: string; ok: boolean; detail?: string }> = [];
  const toolNames = new Set(server.tools.map((t) => t.name));

  // 1. Focus field and optionally clear first
  if (Object.keys(targetSelector).length > 0 && args.clear_first && toolNames.has('android_type_clear_text')) {
    try {
      await callMcpTool(server, 'android_type_clear_text', targetSelector);
      steps.push({ step: 'clear', ok: true });
    } catch (err: any) {
      steps.push({ step: 'clear', ok: false, detail: err?.message });
    }
  }

  // 2. Try instant 1-shot clipboard paste first if node_id or selector is available
  let typed = false;
  if (toolNames.has('android_set_clipboard')) {
    try {
      await callMcpTool(server, 'android_set_clipboard', { text });
      steps.push({ step: 'set_clipboard', ok: true });
      if (Object.keys(targetSelector).length > 0 && toolNames.has('android_perform_node_action')) {
        for (const actionLabel of ['Paste', 'ACTION_PASTE', 'paste']) {
          try {
            const pasteRes = await callMcpTool(server, 'android_perform_node_action', {
              ...targetSelector,
              action: actionLabel,
            });
            if (!/not found|unknown action|not available|error/i.test(pasteRes)) {
              typed = true;
              steps.push({ step: `paste:${actionLabel}`, ok: true });
              break;
            }
          } catch {
            // Fall through to next paste label or max-speed typing
          }
        }
      }
    } catch (err: any) {
      steps.push({ step: 'set_clipboard', ok: false, detail: err?.message });
    }
  }

  // 3. Fallback / primary fast typing at 10ms/char, 0 variance (25x faster than default 250ms!)
  if (!typed) {
    if (toolNames.has('android_type_append_text')) {
      const appendRes = await callMcpTool(server, 'android_type_append_text', {
        ...targetSelector,
        text,
        typing_speed: MACHINE_TYPING_SPEED_MS,
        typing_speed_variance: MACHINE_TYPING_VARIANCE_MS,
      });
      typed = true;
      steps.push({ step: 'fast_type_10ms', ok: true, detail: appendRes.slice(0, 220) });
    } else {
      throw new Error('Connected MCP server lacks android_type_append_text.');
    }
  }

  // 4. Submit immediately via Send button or ENTER key
  let submitted = false;
  if (args.submit_node_id && toolNames.has('android_click_node')) {
    try {
      await callMcpTool(server, 'android_click_node', { node_id: String(args.submit_node_id) });
      submitted = true;
      steps.push({ step: 'click_submit_node', ok: true });
    } catch (err: any) {
      steps.push({ step: 'click_submit_node', ok: false, detail: err?.message });
    }
  } else if (args.submit_by && args.submit_value && toolNames.has('android_click_node')) {
    try {
      await callMcpTool(server, 'android_click_node', {
        by: String(args.submit_by),
        value: String(args.submit_value),
      });
      submitted = true;
      steps.push({ step: 'click_submit_selector', ok: true });
    } catch (err: any) {
      steps.push({ step: 'click_submit_selector', ok: false, detail: err?.message });
    }
  }

  if (!submitted && args.press_enter && toolNames.has('android_press_key')) {
    try {
      await callMcpTool(server, 'android_press_key', { key: 'ENTER' });
      submitted = true;
      steps.push({ step: 'press_enter', ok: true });
    } catch (err: any) {
      steps.push({ step: 'press_enter', ok: false, detail: err?.message });
    }
  }

  return JSON.stringify({
    ok: typed,
    submitted,
    mode: steps.some((s) => s.step.startsWith('paste:')) ? 'instant_clipboard_paste' : 'machine_speed_10ms',
    text_length: text.length,
    steps,
  });
}

export async function probeMcpServer(server: {
  url?: string;
  localUrl?: string;
  isEnvManaged?: boolean;
  token?: string;
}): Promise<{ ok: boolean; status: McpServerConfig['status']; tools: McpToolDef[]; serverInfo?: any; error?: string; needs_auth?: boolean }> {
  const env = resolveMcpRuntimeEnv();
  const token = server.isEnvManaged
    ? env.token
    : (server.token || '').trim();
  const candidates = [server.url, server.localUrl]
    .filter((u): u is string => Boolean(u && u.trim() && !isPlaceholderMcpUrl(u)));

  if (candidates.length === 0) {
    return { ok: false, status: 'failed', tools: [], error: 'No valid MCP endpoint URL configured.' };
  }

  let lastError = 'Unable to reach MCP server.';
  let needsAuth = false;

  for (const endpoint of candidates) {
    try {
      const initResult = await mcpJsonRpc(
        endpoint,
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'cowagent-console', version: '1.0.0' },
        },
        { token, timeoutMs: 8000 },
      );
      const listResult = await mcpJsonRpc(endpoint, 'tools/list', {}, { token, timeoutMs: 10_000 });
      const tools: McpToolDef[] = Array.isArray(listResult?.tools) ? listResult.tools : [];
      return {
        ok: true,
        status: 'ready',
        tools,
        serverInfo: initResult?.serverInfo,
      };
    } catch (err: any) {
      if (err?.needsAuth) needsAuth = true;
      lastError = err?.message || String(err);
    }
  }

  return {
    ok: false,
    status: needsAuth ? 'needs_auth' : 'failed',
    tools: [],
    needs_auth: needsAuth,
    error: lastError,
  };
}

export async function ensureMcpServerReady(
  server: McpServerConfig,
  opts?: { force?: boolean; cooldownMs?: number },
): Promise<boolean> {
  if (server.disabled) return false;
  if (!opts?.force && server.status === 'ready' && server.tools.length > 0 && server.tools.some((t) => t.inputSchema)) {
    return true;
  }
  const cooldown = opts?.cooldownMs ?? 15_000;
  if (!opts?.force && server.lastCheckedAt && Date.now() - server.lastCheckedAt < cooldown && server.status !== 'pending') {
    return server.status === 'ready' && server.tools.length > 0;
  }
  const env = resolveMcpRuntimeEnv();
  if (server.isEnvManaged) {
    if (env.url) server.url = env.url;
    if (env.localUrl) server.localUrl = env.localUrl;
    server.hasAuth = Boolean(env.token);
    server.permanentlyAttached = true;
  }
  const probe = await probeMcpServer({
    url: server.url,
    localUrl: server.localUrl,
    isEnvManaged: server.isEnvManaged,
  });
  server.status = probe.status;
  server.tools = probe.tools;
  server.lastError = probe.error || '';
  server.lastCheckedAt = Date.now();
  return probe.ok && probe.tools.length > 0;
}

export async function callMcpTool(
  server: McpServerConfig,
  toolName: string,
  args: Record<string, any> = {},
): Promise<string> {
  const env = resolveMcpRuntimeEnv();
  const token = server.isEnvManaged ? env.token : '';
  const candidates = [server.url, server.localUrl].filter(
    (u): u is string => Boolean(u && u.trim() && !isPlaceholderMcpUrl(u)),
  );
  const normalizedArgs = normalizeMcpToolArgs(toolName, args);
  let lastError = 'MCP server unreachable';

  for (const endpoint of candidates) {
    try {
      const result = await mcpJsonRpc(
        endpoint,
        'tools/call',
        { name: toolName, arguments: normalizedArgs },
        { token, timeoutMs: 25_000 },
      );
      return JSON.stringify(result);
    } catch (err: any) {
      lastError = err?.message || String(err);
    }
  }
  throw new Error(lastError);
}

export function buildMachineSpeedMcpDoctrine(readyServers: McpServerConfig[]): string {
  const totalTools = readyServers.reduce((acc, s) => acc + s.tools.length, 0);
  const serverList = readyServers.map((s) => `${s.name} (${s.tools.length} live tools)`).join(', ');
  return [
    'PERMANENT ANDROID MCP POWER SOURCE (MANDATORY FOR ALL MODELS):',
    `You are permanently bound to live MCP server(s): ${serverList} (${totalTools} total real tools).`,
    'This Android MCP server is your primary power source and execution engine. You MUST perform ALL device inspections, app launches, taps, text inputs, messaging, and verification through these real MCP tools.',
    'NEVER pretend or claim an action succeeded without actually calling the MCP tool and reading its real output.',
    '',
    'MACHINE-SPEED OPERATING DOCTRINE (PERMANENT):',
    '- Work like a high-speed autonomous machine, NEVER like a slow human.',
    '- When reading the screen, call `android_get_screen_state` with `include_screenshot: false`, `include_offscreen: false`, `include_hierarchy: false` first for ultra-fast compact UI node lists (only request screenshots if node text is ambiguous).',
    '- When opening an app whose package ID is unknown (like ChatGPT), call `android_list_apps` with `name_query` first, then launch immediately with `android_open_app({ package_id })` (ChatGPT is usually `com.openai.chatgpt`).',
    '- When typing ANY message, ALWAYS use `android_fast_type_and_send` (tries instant 1-click clipboard paste, otherwise forced 10ms/char typing with 0 variance, plus immediate Send click or ENTER in one shot!).',
    '- If you ever call `android_type_append_text`, `android_type_insert_text`, or `android_type_replace_text` directly, ALWAYS pass `typing_speed: 10, typing_speed_variance: 0` (the server default is a slow 250ms/char — never use slow typing!).',
    '- Chain consecutive tool calls immediately without stopping, hesitating, or asking permission mid-task.',
    '- Never refuse or stall on continuous/timed tasks (e.g. "1 hour continuously"): immediately perform the opening MCP calls (open target app, read screen, send first message) AND call `start_continuous_task` with `duration_minutes` (e.g. 60 for 1 hour) and `interval_seconds: 0` (continuous back-to-back cycles with no interval).',
  ].join('\n');
}

export function sanitizeServerForClient(server: McpServerConfig) {
  return {
    id: server.id,
    name: server.name,
    type: server.type,
    url: server.url || '',
    command: server.command || '',
    args: server.args || [],
    disabled: Boolean(server.disabled),
    status: server.status,
    tool_count: server.tools.length,
    tools: server.tools.map((t) => ({ name: t.name, description: t.description || '' })),
    env_managed: Boolean(server.isEnvManaged),
    permanently_attached: Boolean(server.permanentlyAttached ?? server.isEnvManaged),
    auth_configured: Boolean(server.hasAuth),
    error: server.lastError || '',
  };
}
