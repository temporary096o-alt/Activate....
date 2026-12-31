import net from 'node:net';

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

export function getEnvMcpConfig(): McpServerConfig | null {
  const url = (process.env.MCP_SERVER_URL || '').trim();
  const localUrl = (process.env.MCP_SERVER_LOCAL_URL || '').trim();
  const name = (process.env.MCP_SERVER_NAME || 'android-remote-control').trim();
  if (!url && !localUrl) {
    return null;
  }
  const hasAuth = Boolean((process.env.MCP_BEARER_TOKEN || '').trim());
  return {
    id: 'mcp_android_remote',
    name,
    type: 'streamable-http',
    url: url || localUrl,
    localUrl: localUrl || undefined,
    disabled: false,
    isEnvManaged: true,
    hasAuth,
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
    const envPrimary = (process.env.MCP_SERVER_URL || '').trim();
    const envLocal = (process.env.MCP_SERVER_LOCAL_URL || '').trim();
    if (rawUrl === envPrimary || rawUrl === envLocal) {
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
  // Support SSE-wrapped JSON-RPC payloads ("data: {...}")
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
      properties: Object.keys(props).length > 0 ? props : { _noop: { type: 'string', description: 'Optional unused parameter' } },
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

export function selectRelevantMcpTools(
  tools: McpToolDef[],
  prompt: string,
  maxTools = 20,
): McpToolDef[] {
  if (tools.length <= maxTools) return tools;
  const q = prompt.toLowerCase();
  const scored = tools.map((tool) => {
    let score = 0;
    const text = `${tool.name} ${tool.description || ''}`.toLowerCase();
    // Always prioritize core orientation & action tools
    if (
      [
        'android_get_screen_state',
        'android_open_app',
        'android_list_apps',
        'android_tap',
        'android_click_node',
        'android_find_nodes',
        'android_swipe',
        'android_scroll',
        'android_press_back',
        'android_press_home',
        'android_type_append_text',
        'android_notification_list',
        'android_shell_exec',
        'android_list_files',
        'android_read_file',
      ].includes(tool.name)
    ) {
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

export async function probeMcpServer(server: {
  url?: string;
  localUrl?: string;
  isEnvManaged?: boolean;
  token?: string;
}): Promise<{ ok: boolean; status: McpServerConfig['status']; tools: McpToolDef[]; serverInfo?: any; error?: string; needs_auth?: boolean }> {
  const token = server.isEnvManaged
    ? (process.env.MCP_BEARER_TOKEN || '').trim()
    : (server.token || '').trim();
  const candidates = [server.url, server.localUrl].filter((u): u is string => Boolean(u && u.trim()));

  if (candidates.length === 0) {
    return { ok: false, status: 'failed', tools: [], error: 'No MCP endpoint URL configured.' };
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
      const listResult = await mcpJsonRpc(endpoint, 'tools/list', {}, { token, timeoutMs: 8000 });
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

export async function callMcpTool(
  server: McpServerConfig,
  toolName: string,
  args: Record<string, any> = {},
): Promise<string> {
  const token = server.isEnvManaged ? (process.env.MCP_BEARER_TOKEN || '').trim() : '';
  const candidates = [server.url, server.localUrl].filter((u): u is string => Boolean(u && u.trim()));
  let lastError = 'MCP server unreachable';

  for (const endpoint of candidates) {
    try {
      const result = await mcpJsonRpc(
        endpoint,
        'tools/call',
        { name: toolName, arguments: args },
        { token, timeoutMs: 25_000 },
      );
      return JSON.stringify(result);
    } catch (err: any) {
      lastError = err?.message || String(err);
    }
  }
  throw new Error(lastError);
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
    auth_configured: Boolean(server.hasAuth),
    error: server.lastError || '',
  };
}
