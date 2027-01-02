import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import dotenv from 'dotenv';
import { maskSecret } from './credentials.ts';

export type McpAuthType = 'none' | 'bearer' | 'custom_header';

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
  authType?: McpAuthType;
  hasAuth?: boolean;
  token?: string;
  customHeaders?: Record<string, string>;
  permanentlyAttached?: boolean;
  status: 'ready' | 'pending' | 'failed' | 'needs_auth' | 'disabled';
  tools: McpToolDef[];
  lastError?: string;
  lastCheckedAt?: number;
  lastLatencyMs?: number;
  initLatencyMs?: number;
  discoveryLatencyMs?: number;
  protocolVersion?: string;
  serverInfo?: Record<string, any>;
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
    authType: env.token ? 'bearer' : 'none',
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

const mcpSessionCache = new Map<string, string>();

function sessionCacheKey(endpoint: string, token?: string, customHeaders?: Record<string, string>): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${endpoint}|${token || ''}|${JSON.stringify(customHeaders || {})}`)
    .digest('hex')
    .slice(0, 16);
  return `${endpoint}#${hash}`;
}

export async function mcpJsonRpc(
  endpoint: string,
  method: string,
  params: Record<string, any> = {},
  options: {
    token?: string;
    customHeaders?: Record<string, string>;
    timeoutMs?: number;
    allowConfigured?: boolean;
    useSessionCache?: boolean;
  } = {},
): Promise<any> {
  if (!isAllowedMcpUrl(endpoint, options.allowConfigured !== false)) {
    throw new Error('MCP endpoint URL is not permitted.');
  }

  const cacheKey = sessionCacheKey(endpoint, options.token, options.customHeaders);
  const attempt = async (allowCachedSession: boolean): Promise<any> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'ngrok-skip-browser-warning': 'true',
    };
    if (options.customHeaders) {
      for (const [k, v] of Object.entries(options.customHeaders)) {
        const key = String(k || '').trim();
        const val = String(v ?? '').trim();
        if (key && val && !/^host$|^content-length$/i.test(key)) {
          headers[key] = val;
        }
      }
    }
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }

    const cachedSessionId = allowCachedSession && options.useSessionCache !== false
      ? mcpSessionCache.get(cacheKey)
      : undefined;
    if (cachedSessionId && method !== 'initialize') {
      headers['mcp-session-id'] = cachedSessionId;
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

      const returnedSessionId = res.headers.get('mcp-session-id');
      if (returnedSessionId && options.useSessionCache !== false) {
        mcpSessionCache.set(cacheKey, returnedSessionId);
      }

      if ((res.status === 404 || res.status === 400) && cachedSessionId && allowCachedSession) {
        mcpSessionCache.delete(cacheKey);
        return attempt(false);
      }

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
  };

  return attempt(true);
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
  'android_type_insert_text',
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
  'android_scroll_to_node',
  'android_long_press',
  'android_press_back',
  'android_press_home',
  'android_wake_screen',
  'android_send_intent',
  'android_open_uri',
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
  maxTools = 45,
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
  const out: GeminiFunctionTool[] = [];
  const seen = new Set<string>();
  for (const t of tools) {
    if (!t?.name || seen.has(t.name)) continue;
    seen.add(t.name);
    out.push({
      type: 'function',
      name: t.name,
      description: (t.description || `Execute MCP tool ${t.name}`).slice(0, 320),
      parameters: sanitizeSchemaForGemini(t.inputSchema),
    });
  }
  return out;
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

  // 1. Focus the input node cleanly so paste or instant typing lands inside the right field
  const hasSelector = Object.keys(targetSelector).length > 0;
  if (hasSelector && toolNames.has('android_click_node')) {
    try {
      await callMcpTool(server, 'android_click_node', targetSelector);
      steps.push({ step: 'focus_field', ok: true });
    } catch (err: any) {
      steps.push({ step: 'focus_field', ok: false, detail: err?.message });
    }
  }
  if (hasSelector && args.clear_first && toolNames.has('android_type_clear_text')) {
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
      if (hasSelector && toolNames.has('android_perform_node_action')) {
        for (const actionLabel of ['ACTION_PASTE', 'Paste']) {
          try {
            const pasteRes = await callMcpTool(server, 'android_perform_node_action', {
              ...targetSelector,
              action: actionLabel,
            });
            if (!/not found|unknown action|not available|error|false/i.test(pasteRes)) {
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
    if (args.clear_first && toolNames.has('android_type_replace_text')) {
      const replaceRes = await callMcpTool(server, 'android_type_replace_text', {
        ...targetSelector,
        text,
        typing_speed: MACHINE_TYPING_SPEED_MS,
        typing_speed_variance: MACHINE_TYPING_VARIANCE_MS,
      });
      typed = true;
      steps.push({ step: 'fast_replace_10ms', ok: true, detail: replaceRes.slice(0, 220) });
    } else if (toolNames.has('android_type_append_text')) {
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
  authType?: McpAuthType;
  token?: string;
  customHeaders?: Record<string, string>;
}): Promise<{
  ok: boolean;
  status: McpServerConfig['status'];
  tools: McpToolDef[];
  serverInfo?: any;
  protocolVersion?: string;
  latencyMs: number;
  initLatencyMs?: number;
  discoveryLatencyMs?: number;
  error?: string;
  needs_auth?: boolean;
}> {
  const env = resolveMcpRuntimeEnv();
  const authType = server.authType || (server.token ? 'bearer' : 'none');
  const explicitToken = (server.token || '').trim();
  const token =
    authType === 'none'
      ? ''
      : explicitToken || (server.isEnvManaged ? env.token : '');
  const customHeaders = authType === 'custom_header' ? server.customHeaders : undefined;
  const candidates = [server.url, server.localUrl]
    .filter((u): u is string => Boolean(u && u.trim() && !isPlaceholderMcpUrl(u)));

  if (candidates.length === 0) {
    return { ok: false, status: 'failed', tools: [], latencyMs: 0, error: 'No valid MCP endpoint URL configured.' };
  }

  let lastError = 'Unable to reach MCP server.';
  let needsAuth = false;
  const startedAt = Date.now();

  for (const endpoint of candidates) {
    try {
      const initStart = Date.now();
      const initResult = await mcpJsonRpc(
        endpoint,
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'cowagent-console', version: '1.0.0' },
        },
        { token, customHeaders, timeoutMs: 8000 },
      );
      const initLatencyMs = Math.max(1, Date.now() - initStart);

      const listStart = Date.now();
      const listResult = await mcpJsonRpc(
        endpoint,
        'tools/list',
        {},
        { token, customHeaders, timeoutMs: 10_000 },
      );
      const discoveryLatencyMs = Math.max(1, Date.now() - listStart);
      const tools: McpToolDef[] = Array.isArray(listResult?.tools) ? listResult.tools : [];
      return {
        ok: true,
        status: 'ready',
        tools,
        serverInfo: initResult?.serverInfo,
        protocolVersion: initResult?.protocolVersion || '2024-11-05',
        latencyMs: Math.max(1, Date.now() - startedAt),
        initLatencyMs,
        discoveryLatencyMs,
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
    latencyMs: Math.max(1, Date.now() - startedAt),
    error: lastError,
  };
}

export async function ensureMcpServerReady(
  server: McpServerConfig,
  opts?: { force?: boolean; cooldownMs?: number },
): Promise<boolean> {
  if (server.isEnvManaged || server.permanentlyAttached) {
    server.disabled = false;
    server.permanentlyAttached = true;
  }
  if (server.disabled) return false;
  if (!opts?.force && server.status === 'ready' && server.tools.length > 0 && server.tools.some((t) => t.inputSchema)) {
    return true;
  }
  const cooldown = opts?.cooldownMs ?? 3_000;
  if (!opts?.force && server.lastCheckedAt && Date.now() - server.lastCheckedAt < cooldown && server.status !== 'pending') {
    return server.status === 'ready' && server.tools.length > 0;
  }
  const env = resolveMcpRuntimeEnv();
  if (server.isEnvManaged) {
    if (env.url && !server.url) server.url = env.url;
    if (env.localUrl && !server.localUrl) server.localUrl = env.localUrl;
    const effectiveToken = (server.token || '').trim() || env.token;
    server.hasAuth = Boolean(effectiveToken);
    server.authType = effectiveToken ? 'bearer' : 'none';
    server.permanentlyAttached = true;
  }
  const probe = await probeMcpServer({
    url: server.url,
    localUrl: server.localUrl,
    isEnvManaged: server.isEnvManaged,
    authType: server.authType,
    token: server.token,
    customHeaders: server.customHeaders,
  });
  server.status = probe.status;
  server.tools = probe.tools;
  server.lastError = probe.error || '';
  server.lastCheckedAt = Date.now();
  server.lastLatencyMs = probe.latencyMs;
  server.initLatencyMs = probe.initLatencyMs;
  server.discoveryLatencyMs = probe.discoveryLatencyMs;
  server.protocolVersion = probe.protocolVersion;
  server.serverInfo = probe.serverInfo;
  return probe.ok && probe.tools.length > 0;
}

export async function reconnectMcpServers(
  servers: McpServerConfig[],
  force = true,
): Promise<{
  ok: boolean;
  readyServers: McpServerConfig[];
  permanentServers: McpServerConfig[];
  totalTools: number;
  latencyMs: number;
  errors: string[];
}> {
  const startedAt = Date.now();
  for (const srv of servers) {
    if (!srv.disabled || srv.isEnvManaged || srv.permanentlyAttached) {
      await ensureMcpServerReady(srv, { force, cooldownMs: force ? 0 : 3_000 }).catch(() => false);
    }
  }
  const permanentServers = getPermanentlyAttachedMcpServers(servers);
  const readyServers = servers.filter((s) => !s.disabled && s.status === 'ready' && s.tools.length > 0);
  const totalTools = readyServers.reduce((acc, s) => acc + s.tools.length, 0);
  const errors = servers
    .filter((s) => s.status !== 'ready' && !s.disabled && s.lastError)
    .map((s) => `${s.name}: ${s.lastError}`);
  return {
    ok: readyServers.length > 0 && (permanentServers.length === 0 || permanentServers.every((s) => s.status === 'ready')),
    readyServers,
    permanentServers,
    totalTools,
    latencyMs: Math.max(1, Date.now() - startedAt),
    errors,
  };
}

export async function callMcpTool(
  server: McpServerConfig,
  toolName: string,
  args: Record<string, any> = {},
): Promise<string> {
  const env = resolveMcpRuntimeEnv();
  const authType = server.authType || (server.token ? 'bearer' : 'none');
  const explicitToken = (server.token || '').trim();
  const token =
    authType === 'none'
      ? ''
      : explicitToken || (server.isEnvManaged ? env.token : '');
  const customHeaders = authType === 'custom_header' ? server.customHeaders : undefined;
  const candidates = [server.url, server.localUrl].filter(
    (u): u is string => Boolean(u && u.trim() && !isPlaceholderMcpUrl(u)),
  );
  const normalizedArgs = normalizeMcpToolArgs(toolName, args);
  let lastError = 'MCP server unreachable';

  for (const endpoint of candidates) {
    try {
      const start = Date.now();
      const result = await mcpJsonRpc(
        endpoint,
        'tools/call',
        { name: toolName, arguments: normalizedArgs },
        { token, customHeaders, timeoutMs: 25_000 },
      );
      server.lastLatencyMs = Math.max(1, Date.now() - start);
      return JSON.stringify(result);
    } catch (err: any) {
      lastError = err?.message || String(err);
    }
  }
  throw new Error(lastError);
}

export function getPermanentlyAttachedMcpServers(servers: McpServerConfig[]): McpServerConfig[] {
  return (servers || []).filter((s) => Boolean(s.isEnvManaged || s.permanentlyAttached));
}

export function buildMcpOfflineGateMessage(permanentServers: McpServerConfig[]): string {
  if (!permanentServers || permanentServers.length === 0) {
    return [
      'No Android Remote Control MCP server is currently configured.',
      'Open **Capabilities > MCP > Configure Android MCP** and enter your live MCP server URL and authentication method (or set `MCP_SERVER_URL` and `MCP_BEARER_TOKEN` in the server environment) to connect your Android device.',
    ].join('\n\n');
  }
  const details = permanentServers
    .map((s) => `- **${s.name}** (\`${s.url || s.localUrl || 'unconfigured'}\`): ${s.lastError || s.status || 'unreachable'}`)
    .join('\n');
  return [
    'Permanent Android MCP Power Source is currently **offline / unreachable**, so AI models are paused from running disconnected without MCP:',
    details,
    '',
    'Start your Android MCP server / ngrok tunnel on your device (or update its live URL in **Capabilities > MCP > Configure Android MCP**) and retry — it will reconnect automatically across all models.',
  ].join('\n');
}

export function extractBearerHeader(headers?: Record<string, any>): string {
  if (!headers || typeof headers !== 'object') return '';
  const authVal = headers.Authorization ?? headers.authorization ?? '';
  return String(authVal || '').replace(/^Bearer\s+/i, '').trim();
}

export function sanitizeCustomHeaders(headers?: Record<string, any>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    const key = String(k || '').trim();
    const val = String(v ?? '').trim();
    if (!key || !val || /^authorization$/i.test(key)) continue;
    out[key] = val;
  }
  return out;
}

export function resolveIncomingMcpAuth(
  raw: Record<string, any> = {},
  existing?: McpServerConfig,
): {
  authType: McpAuthType;
  token?: string;
  customHeaders?: Record<string, string>;
  hasAuth: boolean;
} {
  const explicitType = String(raw.auth_type || raw.authType || '').trim();
  const headerBearer = extractBearerHeader(raw.headers);
  const directBearer = String(raw.bearer_token || raw.bearerToken || raw.token || '').trim();
  const incomingToken = directBearer || headerBearer;
  const incomingCustom = sanitizeCustomHeaders(raw.headers);

  let authType: McpAuthType;
  if (explicitType === 'none' || explicitType === 'bearer' || explicitType === 'custom_header') {
    authType = explicitType;
  } else if (incomingToken) {
    authType = 'bearer';
  } else if (Object.keys(incomingCustom).length > 0) {
    authType = 'custom_header';
  } else {
    authType = existing?.authType || (existing?.token ? 'bearer' : existing?.customHeaders ? 'custom_header' : 'none');
  }

  if (authType === 'none') {
    return { authType: 'none', token: undefined, customHeaders: undefined, hasAuth: false };
  }

  if (authType === 'custom_header') {
    const nextHeaders =
      Object.keys(incomingCustom).length > 0
        ? incomingCustom
        : existing?.customHeaders;
    const nextToken = incomingToken || (explicitType === '' ? existing?.token : undefined);
    const hasAuth = Boolean((nextHeaders && Object.keys(nextHeaders).length > 0) || nextToken);
    return { authType: 'custom_header', token: nextToken, customHeaders: nextHeaders, hasAuth };
  }

  const nextToken = incomingToken || existing?.token || undefined;
  return {
    authType: 'bearer',
    token: nextToken,
    customHeaders: Object.keys(incomingCustom).length > 0 ? incomingCustom : existing?.customHeaders,
    hasAuth: Boolean(nextToken || existing?.hasAuth),
  };
}

export function mergeMcpServerList(
  currentServers: McpServerConfig[],
  incomingList: any[],
): { ok: true; next: McpServerConfig[] } | { ok: false; error: string } {
  const incomingArr = Array.isArray(incomingList) ? incomingList : [];
  const incomingNames = new Set(incomingArr.map((s) => String(s?.name || '').trim()).filter(Boolean));

  for (const existing of currentServers) {
    if ((existing.isEnvManaged || existing.permanentlyAttached) && !incomingNames.has(existing.name)) {
      return {
        ok: false,
        error: `Cannot remove permanently attached MCP server "${existing.name}". It is locked as the power source for all models.`,
      };
    }
  }

  const next: McpServerConfig[] = [];
  for (const raw of incomingArr) {
    const name = String(raw?.name || '').trim();
    if (!name) continue;
    const type = raw?.type === 'stdio' ? 'stdio' : raw?.type === 'sse' ? 'sse' : 'streamable-http';
    const url = String(raw?.url || raw?.serverUrl || '').trim();
    const existing = currentServers.find((s) => s.name === name || (raw?.id && s.id === raw.id));
    if (type !== 'stdio') {
      if (!url || !isAllowedMcpUrl(url, true)) {
        return {
          ok: false,
          error: `Invalid or disallowed MCP URL for "${name}". Use a public HTTPS endpoint or configured server URL.`,
        };
      }
    }

    const auth = resolveIncomingMcpAuth(raw, existing);
    const isPerm = Boolean(
      existing?.isEnvManaged ||
        raw?.permanently_attached === true ||
        raw?.permanentlyAttached === true ||
        (raw?.permanently_attached !== false && (existing?.permanentlyAttached || /android/i.test(name))),
    );
    const disabled = isPerm ? false : Boolean(raw?.disabled);
    const urlChanged = Boolean(existing && existing.url !== url);

    next.push({
      id: existing?.id || `mcp_${Date.now()}`,
      name,
      type,
      url: type === 'stdio' ? undefined : url,
      localUrl: existing?.localUrl,
      command: type === 'stdio' ? String(raw?.command || '') : undefined,
      args: type === 'stdio' && Array.isArray(raw?.args) ? raw.args.map(String) : undefined,
      disabled,
      isEnvManaged: Boolean(existing?.isEnvManaged),
      permanentlyAttached: isPerm,
      authType: auth.authType,
      hasAuth: auth.hasAuth,
      token: auth.token,
      customHeaders: auth.customHeaders,
      status: disabled ? 'disabled' : urlChanged || !existing ? 'pending' : existing.status,
      tools: disabled || urlChanged || !existing ? [] : existing.tools,
      lastError: urlChanged ? '' : existing?.lastError,
      lastCheckedAt: urlChanged ? undefined : existing?.lastCheckedAt,
      initLatencyMs: urlChanged ? undefined : existing?.initLatencyMs,
      discoveryLatencyMs: urlChanged ? undefined : existing?.discoveryLatencyMs,
    });
  }
  return { ok: true, next };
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

export function summarizeToolSchema(tool: McpToolDef) {
  const props = tool.inputSchema?.properties && typeof tool.inputSchema.properties === 'object'
    ? Object.keys(tool.inputSchema.properties)
    : [];
  const required = Array.isArray(tool.inputSchema?.required)
    ? tool.inputSchema.required.map(String)
    : [];
  return {
    name: tool.name,
    description: tool.description || '',
    parameters: props,
    required,
    has_schema: Boolean(tool.inputSchema && typeof tool.inputSchema === 'object'),
  };
}

export function sanitizeServerForClient(server: McpServerConfig) {
  const authType: McpAuthType = server.authType || (server.hasAuth || server.token ? 'bearer' : 'none');
  const authConfigured = Boolean(
    server.hasAuth ||
      server.token ||
      (server.customHeaders && Object.keys(server.customHeaders).length > 0),
  );
  const envToken = server.isEnvManaged ? resolveMcpRuntimeEnv().token : '';
  const effectiveToken = server.token || envToken;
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
    tools: server.tools.map(summarizeToolSchema),
    env_managed: Boolean(server.isEnvManaged),
    permanently_attached: Boolean(server.permanentlyAttached ?? server.isEnvManaged),
    auth_type: authType,
    auth_configured: authConfigured,
    token_masked: effectiveToken ? maskSecret(effectiveToken) : (authConfigured ? '••••••' : ''),
    custom_header_keys: server.customHeaders ? Object.keys(server.customHeaders) : [],
    error: server.lastError || '',
    last_checked_at: server.lastCheckedAt || null,
    latency_ms: server.lastLatencyMs ?? null,
    init_latency_ms: server.initLatencyMs ?? null,
    discovery_latency_ms: server.discoveryLatencyMs ?? null,
    protocol_version: server.protocolVersion || '',
    server_info: server.serverInfo || null,
  };
}
