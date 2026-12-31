import type { McpServerConfig, McpToolDef } from './mcp.ts';

export type AgentLoopPhase =
  | 'OBSERVE'
  | 'UNDERSTAND'
  | 'PLAN'
  | 'ACT'
  | 'VERIFY'
  | 'LEARN'
  | 'APPROVAL'
  | 'ERROR';

export interface ExecutionFeedEntry {
  id: string;
  timestamp: number;
  source: 'chat' | 'task' | 'diagnostic';
  session_id?: string;
  task_id?: number;
  model: string;
  phase: AgentLoopPhase;
  tool?: string;
  args_preview?: string;
  result_preview?: string;
  ok: boolean;
  latency_ms?: number;
  note?: string;
}

export interface ModelAgentInstance {
  modelId: string;
  activeSessionIds: Set<string>;
  invocationCount: number;
  successCount: number;
  errorCount: number;
  mcpCallsCount: number;
  lastLatencyMs: number | null;
  lastError: string;
  lastActiveAt: number | null;
  recentTools: string[];
}

export interface SchemaValidationResult {
  valid: boolean;
  coercedArgs: Record<string, any>;
  errors: string[];
}

export interface ParsedStructuredToolCall {
  name: string;
  arguments: Record<string, any>;
}

const MAX_FEED_ENTRIES = 120;
const executionFeed: ExecutionFeedEntry[] = [];
const modelAgentInstances = new Map<string, ModelAgentInstance>();

export function getOrCreateModelAgent(modelId: string): ModelAgentInstance {
  const key = String(modelId || '').trim() || 'gemini-3.5-flash-lite';
  let inst = modelAgentInstances.get(key);
  if (!inst) {
    inst = {
      modelId: key,
      activeSessionIds: new Set<string>(),
      invocationCount: 0,
      successCount: 0,
      errorCount: 0,
      mcpCallsCount: 0,
      lastLatencyMs: null,
      lastError: '',
      lastActiveAt: null,
      recentTools: [],
    };
    modelAgentInstances.set(key, inst);
  }
  return inst;
}

export function bindSessionToModelAgent(sessionId: string, modelId: string): ModelAgentInstance {
  for (const inst of modelAgentInstances.values()) {
    inst.activeSessionIds.delete(sessionId);
  }
  const target = getOrCreateModelAgent(modelId);
  target.activeSessionIds.add(sessionId);
  return target;
}

export function recordModelInvocation(opts: {
  modelId: string;
  sessionId?: string;
  ok: boolean;
  latencyMs: number;
  mcpCalls?: number;
  error?: string;
}): ModelAgentInstance {
  const inst = getOrCreateModelAgent(opts.modelId);
  if (opts.sessionId) {
    inst.activeSessionIds.add(opts.sessionId);
  }
  inst.invocationCount += 1;
  if (opts.ok) {
    inst.successCount += 1;
    inst.lastError = '';
  } else {
    inst.errorCount += 1;
    inst.lastError = String(opts.error || 'Error').slice(0, 240);
  }
  if (opts.mcpCalls) {
    inst.mcpCallsCount += opts.mcpCalls;
  }
  inst.lastLatencyMs = Math.max(0, Math.round(opts.latencyMs));
  inst.lastActiveAt = Math.floor(Date.now() / 1000);
  return inst;
}

export function recordExecutionStep(entry: Omit<ExecutionFeedEntry, 'id' | 'timestamp'>): ExecutionFeedEntry {
  const full: ExecutionFeedEntry = {
    id: `exec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Math.floor(Date.now() / 1000),
    ...entry,
  };
  if (entry.model && entry.tool) {
    const inst = getOrCreateModelAgent(entry.model);
    inst.recentTools = [...inst.recentTools.slice(-9), entry.tool];
    inst.lastActiveAt = full.timestamp;
  }
  executionFeed.unshift(full);
  if (executionFeed.length > MAX_FEED_ENTRIES) {
    executionFeed.length = MAX_FEED_ENTRIES;
  }
  return full;
}

export function getExecutionFeed(limit = 40): ExecutionFeedEntry[] {
  return executionFeed.slice(0, Math.max(1, Math.min(MAX_FEED_ENTRIES, limit)));
}

export function serializeModelAgents(): Array<{
  model_id: string;
  active_sessions: number;
  invocations: number;
  successes: number;
  errors: number;
  mcp_calls: number;
  last_latency_ms: number | null;
  last_error: string;
  last_active_at: number | null;
  recent_tools: string[];
}> {
  return Array.from(modelAgentInstances.values())
    .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))
    .map((inst) => ({
      model_id: inst.modelId,
      active_sessions: inst.activeSessionIds.size,
      invocations: inst.invocationCount,
      successes: inst.successCount,
      errors: inst.errorCount,
      mcp_calls: inst.mcpCallsCount,
      last_latency_ms: inst.lastLatencyMs,
      last_error: inst.lastError,
      last_active_at: inst.lastActiveAt,
      recent_tools: [...inst.recentTools],
    }));
}

export function resetOrchestratorForTest(): void {
  executionFeed.length = 0;
  modelAgentInstances.clear();
}

export function validateMcpToolArguments(
  schema: Record<string, any> | undefined,
  rawArgs: Record<string, any> = {},
): SchemaValidationResult {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  if (!schema || typeof schema !== 'object') {
    return { valid: true, coercedArgs: args, errors: [] };
  }

  const errors: string[] = [];
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required: string[] = Array.isArray(schema.required) ? schema.required.map(String) : [];

  for (const key of required) {
    const val = args[key];
    if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
      errors.push(`Missing required parameter "${key}".`);
    }
  }

  for (const [key, specRaw] of Object.entries(props)) {
    if (!(key in args) || args[key] === undefined || args[key] === null) continue;
    const spec = specRaw as Record<string, any>;
    const expectedTypes = Array.isArray(spec.type)
      ? spec.type.filter((t: string) => t !== 'null').map((t: string) => String(t).toLowerCase())
      : typeof spec.type === 'string'
        ? [spec.type.toLowerCase()]
        : [];
    if (expectedTypes.length === 0) continue;

    let val = args[key];

    // Safe coercion for string-encoded numbers / booleans commonly emitted by models
    if ((expectedTypes.includes('number') || expectedTypes.includes('integer')) && typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed !== '' && !Number.isNaN(Number(trimmed))) {
        val = expectedTypes.includes('integer') && !expectedTypes.includes('number')
          ? Math.trunc(Number(trimmed))
          : Number(trimmed);
        args[key] = val;
      }
    } else if (expectedTypes.includes('boolean') && typeof val === 'string') {
      const low = val.trim().toLowerCase();
      if (low === 'true') {
        val = true;
        args[key] = true;
      } else if (low === 'false') {
        val = false;
        args[key] = false;
      }
    }

    const actualType = Array.isArray(val) ? 'array' : typeof val;
    const typeMatches = expectedTypes.some((t) => {
      if (t === 'integer') return typeof val === 'number' && Number.isInteger(val);
      if (t === 'number') return typeof val === 'number' && Number.isFinite(val);
      return actualType === t;
    });

    if (!typeMatches) {
      errors.push(
        `Parameter "${key}" expected type ${expectedTypes.join('|')} but received ${actualType}.`,
      );
      continue;
    }

    if (Array.isArray(spec.enum) && spec.enum.length > 0) {
      const allowed = spec.enum.map(String);
      if (!allowed.includes(String(val))) {
        errors.push(`Parameter "${key}" value "${String(val)}" must be one of: ${allowed.join(', ')}.`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    coercedArgs: args,
    errors,
  };
}

export function findMcpToolSchema(
  readyServers: McpServerConfig[],
  toolName: string,
): McpToolDef | undefined {
  for (const srv of readyServers) {
    const found = srv.tools.find((t) => t.name === toolName);
    if (found) return found;
  }
  return undefined;
}

/**
 * Universal structured tool-call extractor for models without reliable native
 * function calling or that emit `<mcp_call>{...}</mcp_call>` / fenced JSON action blocks.
 */
export function parseStructuredMcpCalls(
  text: string,
  allowedToolNames?: Set<string>,
): ParsedStructuredToolCall[] {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const calls: ParsedStructuredToolCall[] = [];

  const pushIfValid = (candidate: any) => {
    if (!candidate || typeof candidate !== 'object') return;
    const name = String(candidate.name || candidate.tool || '').trim();
    if (!name) return;
    if (allowedToolNames && allowedToolNames.size > 0 && !allowedToolNames.has(name)) return;
    const args =
      candidate.arguments && typeof candidate.arguments === 'object'
        ? candidate.arguments
        : candidate.args && typeof candidate.args === 'object'
          ? candidate.args
          : {};
    calls.push({ name, arguments: args });
  };

  // 1. Explicit <mcp_call>...</mcp_call> tags
  const tagRe = /<mcp_call>\s*([\s\S]*?)\s*<\/mcp_call>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(raw)) !== null) {
    try {
      const parsed = JSON.parse(match[1]);
      if (Array.isArray(parsed)) parsed.forEach(pushIfValid);
      else pushIfValid(parsed);
    } catch {
      // Ignore malformed block
    }
  }
  if (calls.length > 0) return calls;

  // 2. JSON blocks explicitly shaped as {"mcp_call": ...} or {"tool": "...", "arguments": {...}}
  const fenceRe = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
  while ((match = fenceRe.exec(raw)) !== null) {
    try {
      const parsed = JSON.parse(match[1]);
      if (parsed?.mcp_call) {
        if (Array.isArray(parsed.mcp_call)) parsed.mcp_call.forEach(pushIfValid);
        else pushIfValid(parsed.mcp_call);
      } else if (parsed?.tool || parsed?.name) {
        pushIfValid(parsed);
      }
    } catch {
      // Ignore non-JSON fence
    }
  }
  return calls;
}

export interface SensitiveActionCheck {
  sensitive: boolean;
  category: 'financial' | 'destructive' | 'system_security' | 'none';
  reason: string;
}

const FINANCIAL_INTENT_RE =
  /\b(pay now|confirm payment|complete purchase|place order|buy now|checkout|send money|transfer funds|wire transfer|upi pin|cvv|credit card|debit card|bank account)\b/i;
const DESTRUCTIVE_INTENT_RE =
  /\b(factory reset|wipe device|erase all|format storage|delete account|permanently delete|rm\s+-rf|uninstall\s+android|revoke all access)\b/i;

export function detectSensitiveAndroidAction(
  toolName: string,
  args: Record<string, any> = {},
): SensitiveActionCheck {
  const serialized = `${toolName} ${JSON.stringify(args || {})}`;
  if (toolName === 'android_shell_exec' && /\b(rm\s+-rf|mkfs|dd\s+if=|reboot\s+recovery|pm\s+uninstall)\b/i.test(serialized)) {
    return {
      sensitive: true,
      category: 'destructive',
      reason: `Potentially destructive shell command via ${toolName}: requires explicit confirmation.`,
    };
  }
  if (FINANCIAL_INTENT_RE.test(serialized)) {
    return {
      sensitive: true,
      category: 'financial',
      reason: `Financial / payment action detected in ${toolName}: requires explicit confirmation.`,
    };
  }
  if (DESTRUCTIVE_INTENT_RE.test(serialized)) {
    return {
      sensitive: true,
      category: 'destructive',
      reason: `Destructive account/device action detected in ${toolName}: requires explicit confirmation.`,
    };
  }
  return { sensitive: false, category: 'none', reason: '' };
}

export class LoopGuard {
  private lastSig = '';
  private repeatCount = 0;
  private readonly maxConsecutiveRepeats: number;

  constructor(maxConsecutiveRepeats = 3) {
    this.maxConsecutiveRepeats = Math.max(2, maxConsecutiveRepeats);
  }

  public checkAndRecord(toolName: string, args: Record<string, any>, resultSummary: string): {
    tripped: boolean;
    message?: string;
  } {
    const normalizedSig = `${toolName}:${JSON.stringify(args || {})}:${resultSummary.slice(0, 120)}`;
    if (normalizedSig === this.lastSig) {
      this.repeatCount += 1;
    } else {
      this.lastSig = normalizedSig;
      this.repeatCount = 1;
    }
    if (this.repeatCount >= this.maxConsecutiveRepeats) {
      return {
        tripped: true,
        message: `Loop guard stopped repeated identical tool call "${toolName}" (${this.repeatCount}x with unchanged output). Try reading screen state or adjusting strategy.`,
      };
    }
    return { tripped: false };
  }
}

export function buildTaskExecutionPlan(goal: string, continuous: boolean): string[] {
  const g = String(goal || '').trim();
  if (continuous) {
    return [
      'OBSERVE: Verify Android MCP connection & compact screen state',
      'UNDERSTAND & PLAN: Locate target app/surface and initialize task context',
      `ACT LOOP: Execute fast 1-shot MCP actions for "${g.slice(0, 48)}${g.length > 48 ? '…' : ''}"`,
      'VERIFY & CHECKPOINT: Confirm device outcome each cycle and persist checkpoint',
    ];
  }
  return [
    'OBSERVE: Probe Android MCP connection and screen context',
    'ACT: Execute validated MCP tools at machine speed',
    'VERIFY: Confirm real device result and record summary',
  ];
}

export const READ_ONLY_ANDROID_TOOLS = new Set<string>([
  'android_get_screen_state',
  'android_list_apps',
  'android_find_nodes',
  'android_get_node_details',
  'android_get_clipboard',
  'android_notification_list',
  'android_list_files',
  'android_read_file',
  'get_continuous_task_status',
]);

export function canParallelizeToolBatch(callNames: string[]): boolean {
  if (callNames.length <= 1) return false;
  return callNames.every((name) => READ_ONLY_ANDROID_TOOLS.has(name));
}
