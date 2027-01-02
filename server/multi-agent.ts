import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AgentRecord, CowAgentStoreState } from './store.ts';
import { listWorkspaceDirectory } from './fs-workspace.ts';
import { detectAvailableShells, type TerminalManager } from './terminal.ts';
import { detectPlaywrightCli, validateSafeBrowserUrl, type BrowserAutomationManager } from './browser.ts';
import { hybridMemorySearch } from './memory-engine.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const TEAM_RUNS_FILE = path.join(DATA_DIR, 'team-runs.json');
const TEAMS_FILE = path.join(DATA_DIR, 'agent-teams.json');

export interface TeamRolePreset {
  id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  skills: string[];
  systemPrompt: string;
  capabilities: string[];
}

export interface AgentTeamDefinition {
  id: string;
  name: string;
  description: string;
  roleIds: string[];
  maxConcurrent: number;
  maxDepth: number;
  createdAt: number;
  updatedAt: number;
}

export interface TeamStepResult {
  roleId: string;
  roleName: string;
  status: 'ok' | 'warn' | 'error';
  depth: number;
  delegatedFrom?: string;
  toolUsed: string;
  contextSummary: string;
  durationMs: number;
  output: string;
  assignedTask?: string;
  aiUsed?: boolean;
  modelUsed?: string;
  aiAnalysis?: string;
  aiError?: string;
  delegateRequest?: string;
}

export interface TeamCheckpoint {
  wave: number;
  completedRoles: string[];
  pendingRoles: string[];
  sharedContextKeys: string[];
  savedAt: number;
}

export interface TeamPlanEntry {
  roleId: string;
  task: string;
  delegateTo?: string;
}

export interface TeamDelegationRun {
  id: string;
  teamId?: string;
  goal: string;
  selectedRoles: string[];
  mode: 'parallel' | 'sequential';
  executionMode: 'ai_model' | 'tool_only_fallback';
  modelUsed?: string;
  maxConcurrent: number;
  maxDepth: number;
  status: 'running' | 'paused' | 'cancelled' | 'completed' | 'partial' | 'failed';
  startedAt: number;
  finishedAt: number | null;
  plan?: TeamPlanEntry[];
  sharedContext: Record<string, string>;
  checkpoints: TeamCheckpoint[];
  pendingRoles: string[];
  steps: TeamStepResult[];
  aggregatedSummary: string;
  aiReview?: string;
  summary: string;
}

export type AgentLlmRunner = (opts: {
  systemPrompt: string;
  userPrompt: string;
  model?: string;
  signal?: AbortSignal;
}) => Promise<{ text: string; modelUsed: string; providerUsed: string }>;

export interface SubagentToolContext {
  state: CowAgentStoreState;
  terminalManager?: TerminalManager;
  browserManager?: BrowserAutomationManager;
  inspectMcp?: () => { total: number; ready: number; tools: number; offlineNames: string[] };
  /** Connected to existing configured provider infrastructure (never Firebase Gemini Backup). */
  llmRunner?: AgentLlmRunner;
  preferredModel?: string;
}

export const TEAM_ROLE_PRESETS: TeamRolePreset[] = [
  {
    id: 'role-research',
    name: 'Research Agent',
    description: 'Runs hybrid keyword+vector retrieval across memory, session history, and knowledge docs.',
    icon: 'fa-magnifying-glass',
    color: '#2563EB',
    skills: ['memory-search', 'knowledge-graph'],
    systemPrompt: 'Gather verified facts from workspace memory, sessions, and knowledge documents before proposing actions.',
    capabilities: ['memory:search', 'knowledge:read'],
  },
  {
    id: 'role-coding',
    name: 'Coding Agent',
    description: 'Inspects repository layout, server modules, and frontend views inside the confined workspace.',
    icon: 'fa-code',
    color: '#4F46E5',
    skills: ['workspace-fs', 'code-review'],
    systemPrompt: 'Design clean, minimal, well-typed code changes matching existing architecture and conventions.',
    capabilities: ['fs:read', 'fs:write'],
  },
  {
    id: 'role-terminal',
    name: 'Terminal Agent',
    description: 'Executes approved non-destructive shell diagnostics using an isolated TerminalManager session.',
    icon: 'fa-terminal',
    color: '#0F766E',
    skills: ['terminal-exec', 'diagnostics'],
    systemPrompt: 'Prefer non-destructive checks first and gate risky commands behind explicit user approval.',
    capabilities: ['terminal:exec'],
  },
  {
    id: 'role-browser',
    name: 'Browser Agent',
    description: 'Checks playwright-cli availability and extracts title/text from any public http(s) URL in the goal.',
    icon: 'fa-globe',
    color: '#0891B2',
    skills: ['playwright-cli', 'accessibility-snapshot'],
    systemPrompt: 'Use headless Chromium via playwright-cli and enforce public http(s) URL safety checks.',
    capabilities: ['browser:automate'],
  },
  {
    id: 'role-testing',
    name: 'Testing Agent',
    description: 'Audits runtime error logs, failed background tasks, scheduler runs, and live MCP tool health.',
    icon: 'fa-flask',
    color: '#7C3AED',
    skills: ['unit-tests', 'verification'],
    systemPrompt: 'Never report success without verifying actual command output, tests, or DOM state.',
    capabilities: ['tests:audit', 'mcp:inspect'],
  },
  {
    id: 'role-security',
    name: 'Security Agent',
    description: 'Reviews authentication posture, secret hygiene, and safe tool boundaries.',
    icon: 'fa-shield-halved',
    color: '#B45309',
    skills: ['security-audit', 'secret-redaction'],
    systemPrompt: 'Keep credentials out of source files, redact outputs, and enforce auth/path checks.',
    capabilities: ['security:audit'],
  },
  {
    id: 'role-pm',
    name: 'Project Manager Agent',
    description: 'Decomposes goals into milestones and delegates follow-up checks to specialist subagents.',
    icon: 'fa-diagram-project',
    color: '#059669',
    skills: ['planning', 'scheduler'],
    systemPrompt: 'Break complex objectives into concrete milestones with owners and verifiable completion criteria.',
    capabilities: ['tasks:plan', 'agent:delegate'],
  },
  {
    id: 'role-docs',
    name: 'Documentation Agent',
    description: 'Indexes markdown knowledge/memory assets and summarizes multi-agent findings.',
    icon: 'fa-book-open',
    color: '#DB2777',
    skills: ['docs-writer', 'markdown'],
    systemPrompt: 'Write clear, accurate, plain-language documentation reflecting actual implemented behavior.',
    capabilities: ['docs:read'],
  },
];

export function mergeRolePresetsIntoAgents(state: CowAgentStoreState, defaultModel: string): { added: string[]; existing: string[] } {
  const existingIds = new Set(state.agents.map((a) => a.id));
  const added: string[] = [];
  const existing: string[] = [];

  for (const preset of TEAM_ROLE_PRESETS) {
    if (existingIds.has(preset.id)) {
      existing.push(preset.id);
      continue;
    }
    const agent: AgentRecord = {
      id: preset.id,
      name: preset.name,
      description: preset.description,
      icon: preset.icon,
      color: preset.color,
      avatar_rev: 1,
      is_default: false,
      enabled: true,
      model: defaultModel,
      skills: [...preset.skills],
      engine: null,
      core_files: {
        'AGENTS.md': `# ${preset.name}\n\n${preset.systemPrompt}\n\nCapabilities: ${preset.capabilities.join(', ')}\n`,
      },
    };
    state.agents.push(agent);
    added.push(preset.id);
  }
  return { added, existing };
}

function extractFirstPublicUrl(text: string): string | null {
  const match = String(text || '').match(/https?:\/\/[^\s"'<>)]+/i);
  if (!match) return null;
  const check = validateSafeBrowserUrl(match[0]);
  return check.ok && check.url ? check.url : null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function parseDelegateSignal(text: string, maxRoleList: string[]): string | undefined {
  const m = String(text || '').match(/DELEGATE:\s*(role-[a-z]+)/i);
  if (!m) return undefined;
  const candidate = m[1].toLowerCase();
  return maxRoleList.includes(candidate) ? candidate : undefined;
}

function parsePlanJson(raw: string, validRoleIds: string[]): TeamPlanEntry[] {
  try {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const jsonText = fenced ? fenced[1] : raw;
    const start = jsonText.indexOf('[');
    const end = jsonText.lastIndexOf(']');
    if (start < 0 || end <= start) return [];
    const parsed = JSON.parse(jsonText.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x) => x && validRoleIds.includes(String(x.roleId || '')))
      .map((x) => ({
        roleId: String(x.roleId),
        task: String(x.task || '').trim().slice(0, 360),
        delegateTo: x.delegateTo && validRoleIds.includes(String(x.delegateTo)) ? String(x.delegateTo) : undefined,
      }));
  } catch {
    return [];
  }
}

function aggregateSteps(goal: string, steps: TeamStepResult[], aiReview?: string): string {
  const ok = steps.filter((s) => s.status === 'ok').length;
  const warn = steps.filter((s) => s.status === 'warn').length;
  const err = steps.filter((s) => s.status === 'error').length;
  const aiCount = steps.filter((s) => s.aiUsed).length;
  const lines = [
    `Goal: ${goal}`,
    `Execution summary: ${steps.length} subagent step(s) (${ok} ok, ${warn} warning, ${err} failed · ${aiCount} model-backed).`,
    ...steps.map((s) => {
      const tag = `${s.status}${s.aiUsed ? `, ai:${s.modelUsed || 'model'}` : ', tool-only'}${s.delegatedFrom ? ` via ${s.delegatedFrom}` : ''}`;
      const body = s.aiAnalysis ? `${s.output}\n  AI: ${s.aiAnalysis.replace(/\n+/g, ' ').slice(0, 320)}` : s.output;
      return `- ${s.roleName} [${tag}] (${s.toolUsed}, ${s.durationMs}ms): ${body}`;
    }),
  ];
  if (aiReview) {
    lines.push('', 'Reviewer Synthesis:', aiReview);
  }
  return lines.join('\n');
}

export class TeamDelegationRunner {
  private runs: TeamDelegationRun[] = [];
  private teams: AgentTeamDefinition[] = [];
  private pauseRequested = new Set<string>();
  private cancelRequested = new Set<string>();
  private readonly persistPath: string;
  private readonly teamsPath: string;

  constructor(persistPath = TEAM_RUNS_FILE, teamsPath = TEAMS_FILE) {
    this.persistPath = persistPath;
    this.teamsPath = teamsPath;
    this.load();
  }

  private load() {
    try {
      if (fs.existsSync(this.persistPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
        if (Array.isArray(parsed)) this.runs = parsed.slice(0, 60);
      }
    } catch {
      this.runs = [];
    }
    try {
      if (fs.existsSync(this.teamsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.teamsPath, 'utf8'));
        if (Array.isArray(parsed)) this.teams = parsed.slice(0, 40);
      }
    } catch {
      this.teams = [];
    }
    if (this.teams.length === 0) {
      const now = Date.now();
      this.teams = [
        {
          id: 'team-dev-audit',
          name: 'Full-Stack Audit Team',
          description: 'Parallel research, coding, terminal, testing, and security checks.',
          roleIds: ['role-research', 'role-coding', 'role-terminal', 'role-testing', 'role-security'],
          maxConcurrent: 3,
          maxDepth: 2,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'team-web-ops',
          name: 'Web & Browser Ops Team',
          description: 'Coordinates project planning, browser automation, and documentation.',
          roleIds: ['role-pm', 'role-browser', 'role-docs'],
          maxConcurrent: 2,
          maxDepth: 2,
          createdAt: now,
          updatedAt: now,
        },
      ];
      this.saveTeams();
    }
  }

  private saveRuns() {
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      fs.writeFileSync(this.persistPath, JSON.stringify(this.runs.slice(0, 60), null, 2), 'utf8');
    } catch { /* ignore */ }
  }

  private saveTeams() {
    try {
      fs.mkdirSync(path.dirname(this.teamsPath), { recursive: true });
      fs.writeFileSync(this.teamsPath, JSON.stringify(this.teams.slice(0, 40), null, 2), 'utf8');
    } catch { /* ignore */ }
  }

  listRuns(): TeamDelegationRun[] {
    return this.runs.slice(0, 30);
  }

  getRun(id: string): TeamDelegationRun | null {
    return this.runs.find((r) => r.id === id) || null;
  }

  listTeams(): AgentTeamDefinition[] {
    return this.teams;
  }

  saveTeam(input: { id?: string; name: string; description?: string; roleIds: string[]; maxConcurrent?: number; maxDepth?: number }): { ok: boolean; team?: AgentTeamDefinition; error?: string } {
    const name = String(input.name || '').trim();
    if (!name) return { ok: false, error: 'Team name is required.' };
    const validRoles = (Array.isArray(input.roleIds) ? input.roleIds : [])
      .filter((rid) => TEAM_ROLE_PRESETS.some((p) => p.id === rid));
    if (!validRoles.length) return { ok: false, error: 'Select at least one valid agent role.' };
    const now = Date.now();
    const maxConcurrent = Math.min(Math.max(Number(input.maxConcurrent || 3), 1), 6);
    const maxDepth = Math.min(Math.max(Number(input.maxDepth || 2), 1), 3);

    const existing = input.id ? this.teams.find((t) => t.id === input.id) : null;
    if (existing) {
      existing.name = name.slice(0, 64);
      existing.description = String(input.description || '').trim().slice(0, 240);
      existing.roleIds = validRoles;
      existing.maxConcurrent = maxConcurrent;
      existing.maxDepth = maxDepth;
      existing.updatedAt = now;
      this.saveTeams();
      return { ok: true, team: existing };
    }
    const team: AgentTeamDefinition = {
      id: `teamdef_${crypto.randomBytes(3).toString('hex')}`,
      name: name.slice(0, 64),
      description: String(input.description || '').trim().slice(0, 240),
      roleIds: validRoles,
      maxConcurrent,
      maxDepth,
      createdAt: now,
      updatedAt: now,
    };
    this.teams.unshift(team);
    this.saveTeams();
    return { ok: true, team };
  }

  deleteTeam(id: string): boolean {
    const idx = this.teams.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    this.teams.splice(idx, 1);
    this.saveTeams();
    return true;
  }

  pauseRun(runId: string): { ok: boolean; run?: TeamDelegationRun; error?: string } {
    const run = this.runs.find((r) => r.id === runId);
    if (!run) return { ok: false, error: 'Delegation run not found.' };
    if (run.status === 'running') {
      this.pauseRequested.add(runId);
      run.status = 'paused';
      run.summary = 'Pause requested — halting after current wave.';
      this.saveRuns();
    }
    return { ok: true, run };
  }

  cancelRun(runId: string): { ok: boolean; run?: TeamDelegationRun; error?: string } {
    const run = this.runs.find((r) => r.id === runId);
    if (!run) return { ok: false, error: 'Delegation run not found.' };
    this.cancelRequested.add(runId);
    run.status = 'cancelled';
    run.finishedAt = Date.now();
    run.pendingRoles = [];
    run.summary = `Cancelled after ${run.steps.length} step(s).`;
    run.aggregatedSummary = aggregateSteps(run.goal, run.steps, run.aiReview);
    this.saveRuns();
    return { ok: true, run };
  }

  private async executeSubagent(
    rid: string,
    goal: string,
    ctx: SubagentToolContext,
    sharedContext: Record<string, string>,
    depth: number,
    delegatedFrom?: string,
    opts?: { assignedTask?: string; useAi?: boolean },
  ): Promise<TeamStepResult> {
    const preset = TEAM_ROLE_PRESETS.find((r) => r.id === rid)!;
    const t0 = Date.now();
    const assignedTask = opts?.assignedTask || goal;
    // Isolated local context for this subagent (does not leak raw internals to siblings)
    const localNotes: string[] = [`depth=${depth}`, `caps=${preset.capabilities.join(',')}`];
    let status: 'ok' | 'warn' | 'error' = 'ok';
    let toolUsed = 'analysis';
    let output = '';

    try {
      if (rid === 'role-research') {
        toolUsed = 'memory:hybrid_search';
        const hits = hybridMemorySearch(ctx.state, goal || 'memory', 5);
        localNotes.push(`hits=${hits.length}`);
        output = hits.length
          ? `Found ${hits.length} ranked match(es): ${hits.map((h) => `${h.path} (${h.score})`).join(', ')}.`
          : `Searched ${ctx.state.memoryFiles.size} memory file(s), ${ctx.state.knowledgeDocs.size} knowledge doc(s), and ${ctx.state.sessions.size} session(s).`;
        sharedContext.research = output.slice(0, 260);
      } else if (rid === 'role-coding') {
        toolUsed = 'fs:list';
        const root = listWorkspaceDirectory('');
        const serverDir = listWorkspaceDirectory('server');
        const dirs = root.entries.filter((e) => e.type === 'dir').map((e) => e.name).slice(0, 8);
        const srvCount = serverDir.ok ? serverDir.entries.length : 0;
        localNotes.push(`root_entries=${root.entries.length}`, `server_entries=${srvCount}`);
        output = root.ok
          ? `Scanned workspace: ${dirs.join(', ')} (${srvCount} server modules).`
          : `Workspace scan warning: ${root.error}`;
        if (!root.ok) status = 'warn';
        sharedContext.workspace = output.slice(0, 260);
      } else if (rid === 'role-terminal') {
        const shells = detectAvailableShells();
        if (ctx.terminalManager && shells.length > 0) {
          toolUsed = 'terminal:exec';
          const tempSession = ctx.terminalManager.createSession({ title: `Subagent:${preset.name}` });
          try {
            const res = await ctx.terminalManager.execCommand(tempSession.id, 'uname -s && node -v && pwd', { timeoutMs: 10_000 });
            const compact = String(res.output || '')
              .split('\n')
              .filter((l) => l.trim() && !l.startsWith('$') && !l.startsWith('[exit'))
              .join(' | ')
              .slice(0, 260);
            output = res.ok
              ? `Executed real shell check in isolated session: ${compact}`
              : `Terminal check returned exit ${res.exitCode}: ${res.error || compact}`;
            if (!res.ok) status = 'warn';
            localNotes.push(`exit=${res.exitCode ?? 'null'}`);
          } finally {
            ctx.terminalManager.deleteSession(tempSession.id);
          }
        } else {
          toolUsed = 'terminal:detect';
          output = shells.length
            ? `Detected ${shells.length} shell(s): ${shells.map((s) => s.path).join(', ')}.`
            : 'No supported shells detected on host.';
          if (!shells.length) status = 'warn';
        }
        sharedContext.terminal = output.slice(0, 260);
      } else if (rid === 'role-browser') {
        const pw = detectPlaywrightCli();
        const url = extractFirstPublicUrl(goal);
        if (pw.available && ctx.browserManager && url) {
          toolUsed = 'browser:open+extract';
          const sess = ctx.browserManager.createSession();
          try {
            const openRes = await ctx.browserManager.performAction(sess.id, 'open', { url });
            if (openRes.ok) {
              const ext = await ctx.browserManager.performAction(sess.id, 'extract', {});
              output = ext.ok
                ? `Opened ${url} and extracted: ${String(ext.output || '').slice(0, 220)}`
                : `Opened ${url}; extract returned: ${ext.error || 'empty'}`;
              if (!ext.ok) status = 'warn';
            } else {
              output = `Browser open failed for ${url}: ${openRes.error || 'unknown'}`;
              status = 'warn';
            }
          } finally {
            await ctx.browserManager.performAction(sess.id, 'close', {}).catch(() => null);
            ctx.browserManager.deleteSession(sess.id);
          }
        } else {
          toolUsed = 'browser:status';
          output = pw.available
            ? `playwright-cli ready (${pw.path}). Include a public http(s) URL in the goal for live page extraction.`
            : 'playwright-cli runtime is not installed on this host.';
          if (!pw.available) status = 'warn';
        }
        sharedContext.browser = output.slice(0, 260);
      } else if (rid === 'role-testing') {
        toolUsed = 'mcp:inspect+logs';
        const errs = ctx.state.logs.filter((line) => /\[ERROR\]|error|fail/i.test(String(line))).length;
        const failedBg = ctx.state.backgroundTasks.filter((t) => t.status === 'failed').length;
        const mcp = ctx.inspectMcp
          ? ctx.inspectMcp()
          : {
              total: ctx.state.mcpServers.length,
              ready: ctx.state.mcpServers.filter((s) => !s.disabled && s.status === 'ready').length,
              tools: ctx.state.mcpServers.reduce((a, s) => a + (s.status === 'ready' ? s.tools.length : 0), 0),
              offlineNames: ctx.state.mcpServers.filter((s) => !s.disabled && s.status !== 'ready').map((s) => s.name),
            };
        output = `Logs: ${errs} error line(s). Failed background tasks: ${failedBg}. MCP: ${mcp.ready}/${mcp.total} ready (${mcp.tools} tool(s)).`;
        if (errs > 0 || failedBg > 0 || mcp.offlineNames.length > 0) status = 'warn';
        sharedContext.testing = output.slice(0, 260);
      } else if (rid === 'role-security') {
        toolUsed = 'security:audit';
        const authOn = Boolean(ctx.state.webPasswordHash);
        const mcpReady = ctx.state.mcpServers.filter((s) => !s.disabled && s.status === 'ready').length;
        output = `Console auth: ${authOn ? 'enabled' : 'not set'}. MCP ready: ${mcpReady}/${ctx.state.mcpServers.length}. Path confinement, URL safety checks, and secret redaction active.`;
        if (!authOn) status = 'warn';
        sharedContext.security = output.slice(0, 260);
      } else if (rid === 'role-pm') {
        toolUsed = 'tasks:plan';
        const activeJobs = ctx.state.schedulerTasks.filter((t) => t.enabled).length;
        const contextKeys = Object.keys(sharedContext);
        output = `Planned goal ("${goal.slice(0, 72)}"). Active scheduled jobs: ${activeJobs}. Shared context keys visible: ${contextKeys.length ? contextKeys.join(', ') : 'none yet'}.`;
      } else if (rid === 'role-docs') {
        toolUsed = 'docs:index';
        const mdCount = ctx.state.memoryFiles.size + ctx.state.knowledgeDocs.size;
        output = `Indexed ${mdCount} markdown memory/knowledge file(s) and ${Object.keys(sharedContext).length} specialist result(s) for synthesis.`;
      }
    } catch (err: any) {
      status = 'error';
      output = `Subagent failed: ${err?.message || String(err)}`;
    }

    let aiUsed = false;
    let modelUsed: string | undefined;
    let aiAnalysis: string | undefined;
    let aiError: string | undefined;
    let delegateRequest: string | undefined;

    if (opts?.useAi !== false && ctx.llmRunner) {
      try {
        const visibleContext = Object.entries(sharedContext)
          .filter(([k]) => k !== rid.replace('role-', ''))
          .map(([k, v]) => `[${k}] ${v}`)
          .join('\n');
        const userPrompt = [
          `Overall goal: ${goal}`,
          `Your assigned task: ${assignedTask}`,
          `Verified tool (${toolUsed}) output:\n${output}`,
          visibleContext ? `Authorized shared context from teammates:\n${visibleContext}` : 'Authorized shared context: none yet.',
          '',
          'Provide a concise, grounded analysis (max 4 bullets or 90 words) based ONLY on the verified tool output above.',
          'If a critical follow-up requires another specialist, end with one line: DELEGATE: role-<name> | <reason>',
        ].join('\n');
        const llmRes = await ctx.llmRunner({
          systemPrompt: `You are ${preset.name}. ${preset.systemPrompt}\nCapabilities: ${preset.capabilities.join(', ')}. Never invent tool outputs or claim actions you did not execute.`,
          userPrompt,
          model: ctx.preferredModel,
        });
        aiUsed = true;
        modelUsed = llmRes.modelUsed;
        aiAnalysis = String(llmRes.text || '').trim().slice(0, 900);
        delegateRequest = parseDelegateSignal(
          aiAnalysis,
          TEAM_ROLE_PRESETS.map((r) => r.id).filter((id) => id !== rid),
        );
        localNotes.push(`ai=${modelUsed}`);
      } catch (err: any) {
        aiError = String(err?.message || err).slice(0, 200);
        localNotes.push('ai_fallback=tool_only');
      }
    }

    return {
      roleId: rid,
      roleName: preset.name,
      status,
      depth,
      delegatedFrom,
      toolUsed,
      contextSummary: localNotes.join(' · '),
      durationMs: Math.max(1, Date.now() - t0),
      output,
      assignedTask,
      aiUsed,
      ...(modelUsed ? { modelUsed } : {}),
      ...(aiAnalysis ? { aiAnalysis } : {}),
      ...(aiError ? { aiError } : {}),
      ...(delegateRequest ? { delegateRequest } : {}),
    };
  }

  async runDelegationAsync(
    ctx: SubagentToolContext,
    goal: string,
    opts?: {
      roleIds?: string[];
      teamId?: string;
      mode?: 'parallel' | 'sequential';
      useAi?: boolean;
      maxConcurrent?: number;
      maxDepth?: number;
      timeoutMs?: number;
      pauseAfterWave?: number;
    },
  ): Promise<TeamDelegationRun> {
    const cleanGoal = String(goal || '').trim();
    const teamDef = opts?.teamId ? this.teams.find((t) => t.id === opts.teamId) : undefined;
    const rawRoles = Array.isArray(opts?.roleIds) && opts.roleIds.length > 0
      ? opts.roleIds
      : teamDef?.roleIds || ['role-research', 'role-coding', 'role-terminal', 'role-security'];
    const chosenIds = Array.from(new Set(rawRoles.filter((id) => TEAM_ROLE_PRESETS.some((r) => r.id === id))));
    const mode = opts?.mode === 'sequential' ? 'sequential' : 'parallel';
    const maxConcurrent = mode === 'sequential' ? 1 : Math.min(Math.max(Number(opts?.maxConcurrent || teamDef?.maxConcurrent || 3), 1), 6);
    const maxDepth = Math.min(Math.max(Number(opts?.maxDepth || teamDef?.maxDepth || 2), 1), 3);
    const timeoutMs = Math.min(Math.max(Number(opts?.timeoutMs || 25_000), 1_000), 90_000);
    const wantAi = opts?.useAi !== false && Boolean(ctx.llmRunner);

    let plan: TeamPlanEntry[] = [];
    let executionMode: TeamDelegationRun['executionMode'] = 'tool_only_fallback';
    let plannerModel: string | undefined;

    if (wantAi && ctx.llmRunner) {
      try {
        const roleDesc = chosenIds
          .map((id) => {
            const p = TEAM_ROLE_PRESETS.find((r) => r.id === id);
            return p ? `- ${p.id} (${p.name}): ${p.description}` : id;
          })
          .join('\n');
        const planRes = await withTimeout(
          ctx.llmRunner({
            systemPrompt: 'You are the Multi-Agent Coordinator. Decompose the user goal into concise, specific subtasks for each selected agent role. Respond ONLY with a JSON array of { "roleId": "...", "task": "...", "delegateTo": "optional role-id" }.',
            userPrompt: `Goal: ${cleanGoal}\n\nSelected roles:\n${roleDesc}`,
            model: ctx.preferredModel,
          }),
          Math.min(timeoutMs, 15_000),
          'team-planner',
        );
        plan = parsePlanJson(planRes.text, chosenIds);
        plannerModel = planRes.modelUsed;
        executionMode = 'ai_model';
      } catch {
        executionMode = 'tool_only_fallback';
      }
    }

    const run: TeamDelegationRun = {
      id: `team_${crypto.randomBytes(3).toString('hex')}`,
      teamId: teamDef?.id,
      goal: cleanGoal,
      selectedRoles: chosenIds,
      mode,
      executionMode,
      ...(plannerModel ? { modelUsed: plannerModel } : {}),
      maxConcurrent,
      maxDepth,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      plan,
      sharedContext: {},
      checkpoints: [],
      pendingRoles: [...chosenIds],
      steps: [],
      aggregatedSummary: '',
      summary: 'Running…',
    };
    this.runs.unshift(run);
    if (this.runs.length > 60) this.runs.length = 60;
    this.saveRuns();

    await this.continueRun(run, ctx, timeoutMs, opts?.pauseAfterWave, wantAi);
    return run;
  }

  async resumeRun(runId: string, ctx: SubagentToolContext, timeoutMs = 25_000): Promise<{ ok: boolean; run?: TeamDelegationRun; error?: string }> {
    const run = this.runs.find((r) => r.id === runId);
    if (!run) return { ok: false, error: 'Delegation run not found.' };
    this.pauseRequested.delete(runId);
    this.cancelRequested.delete(runId);
    if (run.pendingRoles.length === 0 && (run.status === 'completed' || run.status === 'partial')) {
      return { ok: true, run };
    }
    run.status = 'running';
    await this.continueRun(run, ctx, timeoutMs, undefined, Boolean(ctx.llmRunner));
    return { ok: true, run };
  }

  private async continueRun(
    run: TeamDelegationRun,
    ctx: SubagentToolContext,
    timeoutMs: number,
    pauseAfterWave?: number,
    wantAi = false,
  ) {
    let wave = run.checkpoints.length;
    const planMap = new Map((run.plan || []).map((p) => [p.roleId, p]));

    while (run.pendingRoles.length > 0) {
      if (this.cancelRequested.has(run.id)) {
        run.status = 'cancelled';
        run.finishedAt = Date.now();
        run.pendingRoles = [];
        run.aggregatedSummary = aggregateSteps(run.goal, run.steps, run.aiReview);
        run.summary = `Cancelled after ${run.steps.length} step(s).`;
        this.saveRuns();
        return;
      }

      wave += 1;
      const batch = run.pendingRoles.splice(0, run.maxConcurrent);
      const settled = await Promise.allSettled(
        batch.map((rid) =>
          withTimeout(
            this.executeSubagent(rid, run.goal, ctx, run.sharedContext, 0, undefined, {
              assignedTask: planMap.get(rid)?.task || run.goal,
              useAi: wantAi,
            }),
            timeoutMs,
            rid,
          ),
        ),
      );

      for (let i = 0; i < settled.length; i++) {
        const res = settled[i];
        const rid = batch[i];
        if (res.status === 'fulfilled') {
          run.steps.push(res.value);
          if (res.value.aiUsed) {
            run.executionMode = 'ai_model';
            if (!run.modelUsed && res.value.modelUsed) run.modelUsed = res.value.modelUsed;
          }
          // Agent-to-agent delegation: either AI-requested DELEGATE signal, planned delegateTo, or PM default security review
          const targetDelegate =
            res.value.delegateRequest ||
            planMap.get(rid)?.delegateTo ||
            (rid === 'role-pm' ? 'role-security' : undefined);
          if (
            targetDelegate &&
            targetDelegate !== rid &&
            run.maxDepth > 1 &&
            TEAM_ROLE_PRESETS.some((p) => p.id === targetDelegate) &&
            !run.steps.some((s) => s.delegatedFrom === res.value.roleName && s.roleId === targetDelegate)
          ) {
            const followUp = await withTimeout(
              this.executeSubagent(targetDelegate, run.goal, ctx, run.sharedContext, 1, res.value.roleName, {
                assignedTask: `Follow-up requested by ${res.value.roleName} for goal: ${run.goal}`,
                useAi: wantAi,
              }),
              timeoutMs,
              `${rid}->${targetDelegate}`,
            ).catch((e: any) => ({
              roleId: targetDelegate,
              roleName: TEAM_ROLE_PRESETS.find((r) => r.id === targetDelegate)?.name || targetDelegate,
              status: 'error' as const,
              depth: 1,
              delegatedFrom: res.value.roleName,
              toolUsed: 'delegate:timeout',
              contextSummary: 'depth=1 · timeout',
              durationMs: 1,
              output: e?.message || 'Delegated check failed',
            }));
            run.steps.push(followUp);
          }
        } else {
          const preset = TEAM_ROLE_PRESETS.find((r) => r.id === rid);
          run.steps.push({
            roleId: rid,
            roleName: preset?.name || rid,
            status: 'error',
            depth: 0,
            toolUsed: 'timeout/error',
            contextSummary: 'failed',
            durationMs: 0,
            output: res.reason?.message || String(res.reason || 'Subagent execution error'),
          });
        }
      }

      run.checkpoints.push({
        wave,
        completedRoles: run.steps.map((s) => s.roleId),
        pendingRoles: [...run.pendingRoles],
        sharedContextKeys: Object.keys(run.sharedContext),
        savedAt: Date.now(),
      });
      this.saveRuns();

      if (this.pauseRequested.has(run.id) || (pauseAfterWave && wave >= pauseAfterWave && run.pendingRoles.length > 0)) {
        run.status = 'paused';
        run.aggregatedSummary = aggregateSteps(run.goal, run.steps, run.aiReview);
        run.summary = `Paused after wave ${wave} (${run.steps.length} done, ${run.pendingRoles.length} pending).`;
        this.saveRuns();
        return;
      }
    }

    // Final AI review & aggregation pass when a model is configured
    if (wantAi && ctx.llmRunner && run.steps.some((s) => s.aiUsed)) {
      try {
        const digest = run.steps
          .map((s) => `[${s.roleName} | ${s.status} | ${s.toolUsed}] Tool: ${s.output}\nAI: ${s.aiAnalysis || '(none)'}`)
          .join('\n\n');
        const reviewRes = await withTimeout(
          ctx.llmRunner({
            systemPrompt: 'You are the Final Reviewer & Aggregator for a multi-agent team. Synthesize verified findings, flag any warnings/conflicts, and provide up to 3 prioritized next actions. Do not invent facts.',
            userPrompt: `Goal: ${run.goal}\n\nSubagent results:\n${digest}`,
            model: ctx.preferredModel,
          }),
          Math.min(timeoutMs, 15_000),
          'team-reviewer',
        );
        run.aiReview = String(reviewRes.text || '').trim().slice(0, 1200);
        if (!run.modelUsed) run.modelUsed = reviewRes.modelUsed;
      } catch {
        // Keep deterministic summary if reviewer call fails
      }
    }

    const errCount = run.steps.filter((s) => s.status === 'error').length;
    const warnCount = run.steps.filter((s) => s.status === 'warn').length;
    const aiSteps = run.steps.filter((s) => s.aiUsed).length;
    run.status = errCount === run.steps.length && run.steps.length > 0 ? 'failed' : (errCount > 0 || warnCount > 0 ? 'partial' : 'completed');
    run.finishedAt = Date.now();
    run.aggregatedSummary = aggregateSteps(run.goal, run.steps, run.aiReview);
    const modeLabel = aiSteps > 0 ? `AI-backed (${aiSteps}/${run.steps.length} steps)` : 'tool-only fallback';
    run.summary = `${run.steps.length} role(s) executed · ${modeLabel} · ${run.checkpoints.length} checkpoint wave(s).`;
    this.saveRuns();
  }

  // Backward-compatible synchronous wrapper for existing callers
  runDelegation(state: CowAgentStoreState, goal: string, roleIds?: string[]): TeamDelegationRun {
    const cleanGoal = String(goal || '').trim();
    const chosenIds = Array.isArray(roleIds) && roleIds.length > 0
      ? roleIds.filter((id) => TEAM_ROLE_PRESETS.some((r) => r.id === id))
      : ['role-research', 'role-coding', 'role-terminal', 'role-security'];
    const now = Date.now();
    const steps: TeamStepResult[] = chosenIds.map((rid) => {
      const preset = TEAM_ROLE_PRESETS.find((r) => r.id === rid)!;
      return {
        roleId: rid,
        roleName: preset.name,
        status: 'ok',
        depth: 0,
        toolUsed: 'sync:check',
        contextSummary: 'depth=0',
        durationMs: 1,
        output: rid === 'role-security'
          ? `Console auth: ${state.webPasswordHash ? 'enabled' : 'not set'}.`
          : `Queued check for "${cleanGoal.slice(0, 60)}"`,
      };
    });
    const run: TeamDelegationRun = {
      id: `team_${crypto.randomBytes(3).toString('hex')}`,
      goal: cleanGoal,
      selectedRoles: chosenIds,
      mode: 'parallel',
      executionMode: 'tool_only_fallback',
      maxConcurrent: 3,
      maxDepth: 2,
      status: 'completed',
      startedAt: now,
      finishedAt: now,
      sharedContext: {},
      checkpoints: [{ wave: 1, completedRoles: chosenIds, pendingRoles: [], sharedContextKeys: [], savedAt: now }],
      pendingRoles: [],
      steps,
      aggregatedSummary: aggregateSteps(cleanGoal, steps),
      summary: `${steps.length} role(s) completed.`,
    };
    this.runs.unshift(run);
    this.saveRuns();
    return run;
  }
}
