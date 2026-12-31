import {
  DEFAULT_GEMINI_MODEL,
  dedupeGeminiTools,
  getDefaultFastThinkingLevel,
  isDailyQuotaExhaustedError,
  isPaidOnlyQuotaError,
  normalizeGeminiModel,
  parseRetryAfterSeconds,
  runGeminiWithFallback,
} from './gemini.ts';
import {
  buildMachineSpeedMcpDoctrine,
  buildMcpOfflineGateMessage,
  callMcpTool,
  ensureMcpServerReady,
  executeFastTypeAndSend,
  getFastAndroidMacroTools,
  getPermanentlyAttachedMcpServers,
  selectRelevantMcpTools,
  toGeminiFunctionTools,
  type GeminiFunctionTool,
  type McpServerConfig,
} from './mcp.ts';
import {
  bindSessionToModelAgent,
  buildTaskExecutionPlan,
  detectSensitiveAndroidAction,
  findMcpToolSchema,
  LoopGuard,
  recordExecutionStep,
  recordModelInvocation,
  validateMcpToolArguments,
} from './orchestrator.ts';
import type { BackgroundTaskRecord, CowAgentStoreState, SessionRecord } from './store.ts';
import { getExecutionSpeedProfile } from './speed.ts';

export interface ContinuousParams {
  title: string;
  goal: string;
  durationMinutes: number;
  intervalSeconds: number;
  maxCycles: number;
}

export function normalizeContinuousParams(args: Record<string, any>): ContinuousParams {
  const rawGoal = String(args.goal || args.prompt || args.task || '').trim() || 'Continue autonomous task loop';
  const rawTitle = String(args.title || rawGoal.slice(0, 56)).trim() || 'Continuous Task';
  const parsedMin = Number(args.duration_minutes ?? args.minutes ?? (args.hours ? Number(args.hours) * 60 : 60));
  const durationMinutes = Number.isFinite(parsedMin) ? Math.max(1, Math.min(480, Math.round(parsedMin))) : 60;
  const rawInterval = args.interval_seconds;
  const noIntervalRequested =
    rawInterval === 0 ||
    rawInterval === '0' ||
    rawInterval === undefined ||
    rawInterval === null ||
    /without interval|no interval|no delay|zero interval|back[- ]to[- ]back|non[- ]?stop/i.test(rawGoal);
  const parsedInterval = Number(rawInterval);
  const intervalSeconds = noIntervalRequested
    ? 0
    : Number.isFinite(parsedInterval)
      ? Math.max(0, Math.min(300, Math.round(parsedInterval)))
      : 0;
  const maxCycles = intervalSeconds === 0
    ? Math.max(10, Math.min(5000, durationMinutes * 30))
    : Math.max(2, Math.min(5000, Math.ceil((durationMinutes * 60) / intervalSeconds) + 2));
  return {
    title: rawTitle,
    goal: rawGoal,
    durationMinutes,
    intervalSeconds,
    maxCycles,
  };
}

export function getAutonomousMetaTools(): GeminiFunctionTool[] {
  return [
    {
      type: 'function',
      name: 'start_continuous_task',
      description:
        'Start a continuous, multi-hour background autonomous task loop that repeatedly executes steps using Gemini and all connected MCP tools (e.g. Android device control) until duration_minutes elapses or stopped. Use this whenever the user asks to work continuously for minutes or hours.',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Short readable task title for the Task Board.',
          },
          goal: {
            type: 'string',
            description: 'Full detailed instructions for what to do repeatedly across each cycle.',
          },
          duration_minutes: {
            type: 'number',
            description: 'How long to run continuously in minutes (e.g. 60 for 1 hour, 120 for 2 hours, max 480).',
          },
          interval_seconds: {
            type: 'number',
            description: 'Seconds to wait between cycles. Defaults to 0 (continuous back-to-back execution with no interval).',
          },
        },
        required: ['title', 'goal', 'duration_minutes'],
      },
    },
    {
      type: 'function',
      name: 'stop_continuous_task',
      description: 'Stop an active running continuous background task by task_id.',
      parameters: {
        type: 'object',
        properties: {
          task_id: {
            type: 'number',
            description: 'Numeric ID of the continuous task to stop.',
          },
        },
        required: ['task_id'],
      },
    },
    {
      type: 'function',
      name: 'get_continuous_task_status',
      description: 'Check current cycle count, status, and remaining duration for a continuous background task.',
      parameters: {
        type: 'object',
        properties: {
          task_id: {
            type: 'number',
            description: 'Numeric ID of the background task.',
          },
        },
        required: ['task_id'],
      },
    },
    {
      type: 'function',
      name: 'wait_seconds',
      description: 'Wait a brief number of seconds (1 to 15) for an app or screen response to settle before reading screen state again.',
      parameters: {
        type: 'object',
        properties: {
          seconds: {
            type: 'number',
            description: 'Number of seconds to pause (1-15).',
          },
        },
        required: ['seconds'],
      },
    },
  ];
}

export function getCycleWaitTools(): GeminiFunctionTool[] {
  return [getAutonomousMetaTools().find((t) => t.name === 'wait_seconds')!];
}

export interface ChatPushMessage {
  seq: number;
  role: string;
  content: string;
  timestamp: number;
  request_id?: string;
  speaker_agent_id?: string;
  speaker_agent_name?: string;
}

export function popNextChatPush(queue?: ChatPushMessage[]) {
  if (!queue || queue.length === 0) {
    return { status: 'success', has_content: false, messages: [] as ChatPushMessage[] };
  }
  const next = queue.shift()!;
  return {
    status: 'success',
    has_content: true,
    request_id: next.request_id || `push_${next.seq}`,
    content: next.content,
    timestamp: next.timestamp,
    speaker_agent_id: next.speaker_agent_id,
    speaker_agent_name: next.speaker_agent_name,
    messages: [next],
  };
}

export interface ContinuousRunnerDeps {
  state: CowAgentStoreState;
  pushLog: (level: 'INFO' | 'WARN' | 'ERROR', message: string) => void;
  persist: () => void;
  pushChatNote?: (sessionId: string, agentId: string, agentName: string, text: string, taskId: number) => void;
}

export class ContinuousTaskManager {
  private controllers = new Map<number, AbortController>();
  private runEpochStart = new Map<number, number>();
  private deps: ContinuousRunnerDeps;

  constructor(deps: ContinuousRunnerDeps) {
    this.deps = deps;
  }

  private accumulateElapsed(task: BackgroundTaskRecord, nowSec: number) {
    const epochStart = this.runEpochStart.get(task.id);
    if (epochStart) {
      task.elapsed_seconds = (task.elapsed_seconds || 0) + Math.max(0, nowSec - epochStart);
      this.runEpochStart.delete(task.id);
    }
  }

  private addCheckpoint(
    task: BackgroundTaskRecord,
    step: number,
    label: string,
    note: string,
    tools: string[] = [],
  ) {
    if (!Array.isArray(task.checkpoints)) task.checkpoints = [];
    task.current_step = step;
    task.checkpoints.push({
      id: task.checkpoints.length + 1,
      cycle: task.run_count,
      step,
      label,
      timestamp: Math.floor(Date.now() / 1000),
      note: note.slice(0, 220),
      tools: tools.slice(0, 8),
    });
    if (task.checkpoints.length > 30) {
      task.checkpoints.splice(0, task.checkpoints.length - 30);
    }
  }

  private ensureTaskSession(task: BackgroundTaskRecord): SessionRecord {
    let sess = this.deps.state.sessions.get(task.session_id);
    if (!sess) {
      sess = {
        session_id: task.session_id,
        agent_id: task.agent_id,
        title: task.title,
        pinned: false,
        project_id: this.deps.state.activeProjectId,
        created_at: task.created_at,
        updated_at: task.updated_at,
        message_count: 0,
        preview: task.prompt.slice(0, 120),
        messages: [],
        settings: {
          model: task.model,
          enable_thinking: Boolean(this.deps.state.config.enable_thinking),
          reasoning_effort: String(this.deps.state.config.reasoning_effort || 'medium'),
          permission_mode: String(this.deps.state.config.agent_permission_mode || 'full-access'),
        },
      };
      this.deps.state.sessions.set(task.session_id, sess);
    }
    return sess;
  }

  private appendTaskTranscript(
    task: BackgroundTaskRecord,
    role: 'user' | 'assistant',
    content: string,
  ) {
    const nowSec = Math.floor(Date.now() / 1000);
    task.messages.push({ role, content, timestamp: nowSec });
    if (task.messages.length > 200) {
      task.messages.splice(0, task.messages.length - 200);
    }
    const sess = this.ensureTaskSession(task);
    const agent = this.deps.state.agents.find((a) => a.id === task.agent_id) || this.deps.state.agents[0];
    sess.messages.push({
      seq: this.deps.state.nextSeq++,
      role,
      content,
      timestamp: nowSec,
      model: role === 'assistant' ? task.model : undefined,
      speaker_agent_id: role === 'assistant' ? agent?.id : undefined,
      speaker_agent_name: role === 'assistant' ? agent?.name : undefined,
    });
    sess.message_count = sess.messages.length;
    sess.updated_at = nowSec;
    sess.preview = content.slice(0, 120);
  }

  private emitTaskEvent(task: BackgroundTaskRecord, type: 'task_done' | 'task_failed' | 'approval') {
    this.deps.state.taskEvents.push({
      id: task.id,
      type,
      title: task.title,
      source: task.source,
      notify_level: 'all',
      origin_channel: 'web',
      timestamp: Math.floor(Date.now() / 1000),
    });
    if (this.deps.state.taskEvents.length > 100) {
      this.deps.state.taskEvents.splice(0, this.deps.state.taskEvents.length - 100);
    }
  }

  private pauseForSensitiveApproval(
    task: BackgroundTaskRecord,
    ac: AbortController,
    toolName: string,
    args: Record<string, any>,
    reason: string,
  ): never {
    const nowSec = Math.floor(Date.now() / 1000);
    const commandStr = JSON.stringify({ tool: toolName, args });
    const approvalId = this.deps.state.nextApprovalId++;
    this.deps.state.approvals.unshift({
      id: approvalId,
      task_id: task.id,
      agent_id: task.agent_id,
      title: `Approve ${toolName} on Task #${task.id}`,
      reason,
      command: commandStr,
      status: 'pending',
      created_at: nowSec,
    });
    this.accumulateElapsed(task, nowSec);
    task.status = 'waiting';
    task.awaiting_approval = true;
    task.paused_at = nowSec;
    task.updated_at = nowSec;
    task.summary = `Paused awaiting explicit approval #${approvalId}: ${reason.slice(0, 120)}`;
    this.addCheckpoint(task, 2, 'APPROVAL', `Paused awaiting approval #${approvalId} for ${toolName}`, [toolName]);
    this.appendTaskTranscript(
      task,
      'assistant',
      `**Paused awaiting approval (#${approvalId}):** ${reason}\n\nApprove or deny in the **Task Board** or **Approvals** queue to continue.`,
    );
    this.emitTaskEvent(task, 'approval');
    recordExecutionStep({
      source: 'task',
      task_id: task.id,
      model: task.model || DEFAULT_GEMINI_MODEL,
      phase: 'APPROVAL',
      tool: toolName,
      args_preview: JSON.stringify(args).slice(0, 180),
      ok: false,
      note: reason,
    });
    this.deps.pushLog('WARN', `Task #${task.id} paused awaiting approval #${approvalId} (${toolName})`);
    this.deps.persist();
    ac.abort();
    throw new Error(`__APPROVAL_REQUIRED__:${approvalId}`);
  }

  private isSensitiveActionAlreadyApproved(taskId: number, toolName: string, args: Record<string, any>): boolean {
    const sig = JSON.stringify({ tool: toolName, args });
    return this.deps.state.approvals.some(
      (a) => a.task_id === taskId && a.status === 'approved' && a.command === sig,
    );
  }

  public startContinuous(opts: {
    params: ContinuousParams;
    agentId?: string;
    model?: string;
    source?: string;
    originSessionId?: string;
  }): BackgroundTaskRecord {
    const nowSec = Math.floor(Date.now() / 1000);
    const id = this.deps.state.nextTaskId++;
    const agentId = opts.agentId || this.deps.state.defaultAgentId;
    const model = normalizeGeminiModel(opts.model || this.deps.state.config.model || DEFAULT_GEMINI_MODEL);
    const endsAtSec = nowSec + opts.params.durationMinutes * 60;
    const plan = buildTaskExecutionPlan(opts.params.goal, true);

    const task: BackgroundTaskRecord = {
      id,
      title: opts.params.title,
      prompt: opts.params.goal,
      status: 'running',
      source: opts.source || 'chat',
      agent_id: agentId,
      model,
      session_id: `task_${id}`,
      origin_session_id: opts.originSessionId,
      created_at: nowSec,
      started_at: nowSec,
      updated_at: nowSec,
      elapsed_seconds: 0,
      run_count: 0,
      unread: false,
      continuous: true,
      duration_minutes: opts.params.durationMinutes,
      interval_seconds: opts.params.intervalSeconds,
      ends_at: endsAtSec,
      plan,
      current_step: 0,
      mcp_calls_count: 0,
      checkpoints: [],
      summary: opts.params.intervalSeconds === 0
        ? `Continuous loop started (${opts.params.durationMinutes}m target, no interval — back-to-back).`
        : `Continuous loop started (${opts.params.durationMinutes}m target, every ${opts.params.intervalSeconds}s).`,
      messages: [],
    };

    bindSessionToModelAgent(task.session_id, model);
    this.addCheckpoint(task, 0, 'PLAN', 'Initialized autonomous continuous execution plan');
    this.appendTaskTranscript(
      task,
      'user',
      `[Continuous Task #${id} — ${opts.params.durationMinutes} min target]\n${opts.params.goal}`,
    );
    this.deps.state.backgroundTasks.unshift(task);
    const ac = new AbortController();
    this.controllers.set(id, ac);
    this.runEpochStart.set(id, nowSec);
    this.deps.pushLog(
      'INFO',
      `Started continuous task #${id} "${task.title}" on ${model} for ${opts.params.durationMinutes}m (interval ${opts.params.intervalSeconds}s)`,
    );
    this.deps.persist();

    void this.runLoop(task, opts.params, ac, opts.params.durationMinutes * 60_000);
    return task;
  }

  public startOneShot(opts: {
    title: string;
    prompt: string;
    agentId?: string;
    model?: string;
    source?: string;
  }): BackgroundTaskRecord {
    const matchHour = opts.prompt.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|hr|小时)/i);
    const matchMin = opts.prompt.match(/(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|min|分钟)/i);
    const isContinuous = /continuously|continuous|non[- ]?stop|loop|for \d+\s*(?:hours?|hrs?|minutes?|mins?)|一直|持续/i.test(
      opts.prompt,
    );
    if (isContinuous && (matchHour || matchMin)) {
      const mins = matchHour ? Math.round(Number(matchHour[1]) * 60) : Math.round(Number(matchMin![1]));
      return this.startContinuous({
        params: normalizeContinuousParams({
          title: opts.title,
          goal: opts.prompt,
          duration_minutes: Math.max(1, mins),
          interval_seconds: 0,
        }),
        agentId: opts.agentId,
        model: opts.model,
        source: opts.source || 'manual',
      });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const id = this.deps.state.nextTaskId++;
    const agentId = opts.agentId || this.deps.state.defaultAgentId;
    const model = normalizeGeminiModel(opts.model || this.deps.state.config.model || DEFAULT_GEMINI_MODEL);

    const task: BackgroundTaskRecord = {
      id,
      title: opts.title || opts.prompt.slice(0, 56),
      prompt: opts.prompt,
      status: 'running',
      source: opts.source || 'manual',
      agent_id: agentId,
      model,
      session_id: `task_${id}`,
      created_at: nowSec,
      started_at: nowSec,
      updated_at: nowSec,
      elapsed_seconds: 0,
      run_count: 1,
      unread: false,
      continuous: false,
      plan: buildTaskExecutionPlan(opts.prompt, false),
      current_step: 0,
      mcp_calls_count: 0,
      checkpoints: [],
      summary: 'Executing task...',
      messages: [],
    };
    bindSessionToModelAgent(task.session_id, model);
    this.addCheckpoint(task, 0, 'PLAN', 'Initialized execution plan');
    this.appendTaskTranscript(task, 'user', opts.prompt);
    this.deps.state.backgroundTasks.unshift(task);
    const ac = new AbortController();
    this.controllers.set(id, ac);
    this.runEpochStart.set(id, nowSec);
    this.deps.persist();

    void this.runSingleExecution(task, ac);
    return task;
  }

  public pauseTask(taskId: number): BackgroundTaskRecord | null {
    const task = this.deps.state.backgroundTasks.find((t) => t.id === taskId) || null;
    if (!task) return null;
    const ac = this.controllers.get(taskId);
    if (ac) {
      ac.abort();
      this.controllers.delete(taskId);
    }
    if (['running', 'queued', 'stopping'].includes(task.status)) {
      const nowSec = Math.floor(Date.now() / 1000);
      this.accumulateElapsed(task, nowSec);
      task.status = 'waiting';
      task.awaiting_approval = false;
      task.paused_at = nowSec;
      task.updated_at = nowSec;
      task.summary = `Paused by user at cycle #${task.run_count} (${task.elapsed_seconds || 0}s elapsed).`;
      this.addCheckpoint(task, task.current_step || 1, 'PAUSED', 'Paused cleanly by user');
      this.appendTaskTranscript(task, 'assistant', `Task #${task.id} paused cleanly at cycle #${task.run_count}. Click **Resume** to continue.`);
      this.deps.pushLog('INFO', `Paused task #${task.id} "${task.title}"`);
      this.deps.persist();
    }
    return task;
  }

  public resumeTask(taskId: number): BackgroundTaskRecord | null {
    const task = this.deps.state.backgroundTasks.find((t) => t.id === taskId) || null;
    if (!task) return null;
    if (task.status === 'running' && this.controllers.has(taskId)) {
      return task;
    }
    if (!['waiting', 'cancelled', 'failed'].includes(task.status)) {
      return task;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    task.status = 'running';
    task.paused_at = undefined;
    task.awaiting_approval = false;
    task.error = undefined;
    task.finished_at = undefined;
    task.updated_at = nowSec;

    const ac = new AbortController();
    this.controllers.set(taskId, ac);
    this.runEpochStart.set(taskId, nowSec);
    bindSessionToModelAgent(task.session_id, normalizeGeminiModel(task.model || this.deps.state.config.model || DEFAULT_GEMINI_MODEL));

    if (task.continuous) {
      const durationMin = Math.max(1, task.duration_minutes || 60);
      const remainingSec = Math.max(60, durationMin * 60 - (task.elapsed_seconds || 0));
      task.ends_at = nowSec + remainingSec;
      const params = normalizeContinuousParams({
        title: task.title,
        goal: task.prompt,
        duration_minutes: durationMin,
        interval_seconds: task.interval_seconds ?? 0,
      });
      task.summary = `Resumed at cycle #${task.run_count} (~${Math.ceil(remainingSec / 60)}m remaining)...`;
      this.addCheckpoint(task, 2, 'RESUMED', `Resumed continuous task (~${Math.ceil(remainingSec / 60)}m remaining)`);
      this.appendTaskTranscript(task, 'assistant', `Resumed task #${task.id} from cycle #${task.run_count} (${Math.ceil(remainingSec / 60)}m budget left).`);
      this.deps.pushLog('INFO', `Resumed continuous task #${task.id} "${task.title}"`);
      this.deps.persist();
      void this.runLoop(task, params, ac, remainingSec * 1000);
    } else {
      task.summary = 'Resumed execution...';
      this.addCheckpoint(task, 1, 'RESUMED', 'Resumed task execution');
      this.appendTaskTranscript(task, 'assistant', `Resumed task #${task.id}.`);
      this.deps.pushLog('INFO', `Resumed task #${task.id} "${task.title}"`);
      this.deps.persist();
      void this.runSingleExecution(task, ac);
    }
    return task;
  }

  public stopTask(taskId: number): BackgroundTaskRecord | null {
    const task = this.deps.state.backgroundTasks.find((t) => t.id === taskId) || null;
    if (!task) return null;
    const ac = this.controllers.get(taskId);
    if (ac) {
      ac.abort();
      this.controllers.delete(taskId);
    }
    if (['running', 'queued', 'stopping', 'waiting'].includes(task.status)) {
      const nowSec = Math.floor(Date.now() / 1000);
      this.accumulateElapsed(task, nowSec);
      task.status = 'cancelled';
      task.awaiting_approval = false;
      task.finished_at = nowSec;
      task.updated_at = nowSec;
      task.summary = `Stopped after ${task.run_count} cycle(s).`;
      this.appendTaskTranscript(task, 'assistant', `Task #${task.id} stopped by user after ${task.run_count} cycle(s).`);
      this.deps.pushLog('INFO', `Stopped task #${task.id} "${task.title}"`);
      this.deps.persist();
    }
    return task;
  }

  public injectFollowUp(taskId: number, content: string): BackgroundTaskRecord | null {
    const task = this.deps.state.backgroundTasks.find((t) => t.id === taskId) || null;
    if (!task) return null;
    this.appendTaskTranscript(task, 'user', content);
    task.updated_at = Math.floor(Date.now() / 1000);
    if (task.status === 'waiting' && !task.awaiting_approval) {
      return this.resumeTask(taskId);
    }
    this.deps.persist();
    return task;
  }

  public getStatus(taskId: number) {
    const task = this.deps.state.backgroundTasks.find((t) => t.id === taskId);
    if (!task) return { found: false, task_id: taskId };
    const nowSec = Math.floor(Date.now() / 1000);
    const remainingSeconds = task.status === 'waiting' && task.duration_minutes
      ? Math.max(0, task.duration_minutes * 60 - (task.elapsed_seconds || 0))
      : task.ends_at
        ? Math.max(0, task.ends_at - nowSec)
        : 0;
    const epochStart = this.runEpochStart.get(task.id);
    const liveElapsed = (task.elapsed_seconds || 0) + (epochStart && task.status === 'running' ? Math.max(0, nowSec - epochStart) : 0);
    return {
      found: true,
      task_id: task.id,
      title: task.title,
      status: task.status,
      model: task.model || DEFAULT_GEMINI_MODEL,
      run_count: task.run_count,
      continuous: Boolean(task.continuous),
      elapsed_seconds: liveElapsed,
      remaining_seconds: remainingSeconds,
      current_step: task.current_step || 0,
      plan: task.plan || [],
      mcp_calls_count: task.mcp_calls_count || 0,
      summary: task.summary,
    };
  }

  private async sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(true);
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async buildMcpToolSet(prompt: string) {
    for (const srv of this.deps.state.mcpServers) {
      if (!srv.disabled || srv.isEnvManaged || srv.permanentlyAttached) {
        await ensureMcpServerReady(srv, { cooldownMs: 3_000 }).catch(() => false);
      }
    }
    const permanentServers = getPermanentlyAttachedMcpServers(this.deps.state.mcpServers);
    const readyServers = this.deps.state.mcpServers.filter(
      (s) => !s.disabled && s.status === 'ready' && s.tools.length > 0,
    );
    const toolToServer = new Map<string, McpServerConfig>();
    const allMcpTools = readyServers.flatMap((srv) => {
      for (const tool of srv.tools) {
        if (!toolToServer.has(tool.name)) toolToServer.set(tool.name, srv);
      }
      return srv.tools;
    });
    const selected = allMcpTools.length > 0 ? selectRelevantMcpTools(allMcpTools, prompt, 28) : [];
    const primaryAndroidServer = readyServers.find((s) => s.tools.some((t) => t.name.startsWith('android_'))) || readyServers[0] || null;
    const fastMacros = primaryAndroidServer ? getFastAndroidMacroTools() : [];
    const geminiTools = dedupeGeminiTools([...fastMacros, ...toGeminiFunctionTools(selected), ...getCycleWaitTools()]);
    return { toolToServer, geminiTools, readyServers, permanentServers, primaryAndroidServer };
  }

  private async runSingleExecution(task: BackgroundTaskRecord, ac: AbortController) {
    const taskModel = normalizeGeminiModel(task.model || this.deps.state.config.model || DEFAULT_GEMINI_MODEL);
    const loopGuard = new LoopGuard(3);
    const executedTools: string[] = [];

    try {
      this.addCheckpoint(task, 0, 'OBSERVE', 'Checking Android MCP & tool schemas');
      const { toolToServer, geminiTools, readyServers, permanentServers, primaryAndroidServer } =
        await this.buildMcpToolSet(task.prompt);
      if (permanentServers.length > 0 && readyServers.length === 0) {
        const offlineMsg = buildMcpOfflineGateMessage(permanentServers);
        task.last_mcp_error = offlineMsg.slice(0, 220);
        throw new Error(offlineMsg);
      }

      const agent = this.deps.state.agents.find((a) => a.id === task.agent_id) || this.deps.state.agents[0];
      const fallbackCfg = this.deps.state.config.chat_fallback || {};
      const speedProfile = getExecutionSpeedProfile(this.deps.state.config.execution_speed);
      this.addCheckpoint(task, 1, 'ACT', `Dispatching ${taskModel} [${speedProfile.label}] with ${geminiTools.length} MCP tools`);
      const startedAt = Date.now();

      const result = await runGeminiWithFallback({
        model: taskModel,
        thinkingLevel: getDefaultFastThinkingLevel(taskModel),
        prompt: task.prompt,
        systemInstruction: [
          `You are ${agent?.name || 'CowAgent'} executing background task #${task.id}.`,
          speedProfile.doctrinePrompt,
          readyServers.length > 0
            ? buildMachineSpeedMcpDoctrine(readyServers)
            : 'WARNING: Permanent Android MCP server is currently unreachable. Report that connection status honestly.',
          'Complete the task using real MCP tools and summarize what was actually executed.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        history: [],
        tools: geminiTools,
        maxToolRounds: 18,
        fallbackEnabled: fallbackCfg.enabled === true,
        fallbackChain: fallbackCfg.chain,
        validateToolArgs: (name, args) => {
          if (name === 'wait_seconds' || name === 'android_fast_type_and_send') {
            return { valid: true, coercedArgs: args, errors: [] };
          }
          const schemaDef = findMcpToolSchema(readyServers, name);
          return validateMcpToolArguments(schemaDef?.inputSchema, args);
        },
        executeTool: async (toolName, args) => {
          if (toolName === 'wait_seconds') {
            const secs = Math.max(1, Math.min(15, Number(args.seconds || 2)));
            await this.sleepWithAbort(secs * 1000, ac.signal);
            return JSON.stringify({ waited_seconds: secs });
          }

          const sensitive = detectSensitiveAndroidAction(toolName, args);
          if (sensitive.sensitive && !this.isSensitiveActionAlreadyApproved(task.id, toolName, args)) {
            this.pauseForSensitiveApproval(task, ac, toolName, args, sensitive.reason);
          }

          let out = '';
          const tStart = Date.now();
          if (toolName === 'android_fast_type_and_send') {
            if (!primaryAndroidServer) throw new Error('Permanent Android MCP server is offline.');
            this.deps.pushLog('INFO', `[Task #${task.id}] Fast MCP android_fast_type_and_send`);
            out = await executeFastTypeAndSend(primaryAndroidServer, args);
          } else {
            const srv = toolToServer.get(toolName);
            if (!srv) throw new Error(`MCP tool "${toolName}" unavailable.`);
            this.deps.pushLog('INFO', `[Task #${task.id}] MCP tool ${toolName}`);
            out = await callMcpTool(srv, toolName, args);
          }

          executedTools.push(toolName);
          task.mcp_calls_count = (task.mcp_calls_count || 0) + 1;
          recordExecutionStep({
            source: 'task',
            task_id: task.id,
            model: taskModel,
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
        onDelta: () => {},
        signal: ac.signal,
      });

      recordModelInvocation({
        modelId: result.model,
        sessionId: task.session_id,
        ok: true,
        latencyMs: Date.now() - startedAt,
        mcpCalls: result.toolsExecuted.length,
      });

      if (ac.signal.aborted || ['cancelled', 'waiting'].includes(task.status)) return;
      const nowSec = Math.floor(Date.now() / 1000);
      this.accumulateElapsed(task, nowSec);
      task.status = 'done';
      task.finished_at = nowSec;
      task.updated_at = nowSec;
      task.unread = true;
      this.addCheckpoint(task, 2, 'VERIFY', 'Task completed cleanly', executedTools);
      task.summary = result.text.slice(0, 180) || 'Completed.';
      this.appendTaskTranscript(task, 'assistant', result.text || 'Completed.');
      this.emitTaskEvent(task, 'task_done');
      this.deps.pushLog('INFO', `Completed background task #${task.id} (${result.model})`);
      this.deps.persist();
    } catch (err: any) {
      const msg = String(err?.message || err || 'Task failed');
      if (msg.startsWith('__APPROVAL_REQUIRED__') || ac.signal.aborted || ['cancelled', 'waiting'].includes(task.status)) {
        return;
      }
      recordModelInvocation({
        modelId: taskModel,
        sessionId: task.session_id,
        ok: false,
        latencyMs: 0,
        error: msg,
      });
      const nowSec = Math.floor(Date.now() / 1000);
      this.accumulateElapsed(task, nowSec);
      task.status = 'failed';
      task.finished_at = nowSec;
      task.updated_at = nowSec;
      task.error = msg.slice(0, 220);
      task.summary = task.error;
      this.addCheckpoint(task, task.current_step || 1, 'ERROR', task.error, executedTools);
      this.appendTaskTranscript(task, 'assistant', `**Task failed (${taskModel}):** ${task.error}`);
      this.emitTaskEvent(task, 'task_failed');
      this.deps.pushLog('ERROR', `Background task #${task.id} failed: ${task.error}`);
      this.deps.persist();
    } finally {
      this.controllers.delete(task.id);
    }
  }

  private async runLoop(
    task: BackgroundTaskRecord,
    params: ContinuousParams,
    ac: AbortController,
    budgetMs: number,
  ) {
    const endsAtMs = Date.now() + budgetMs;
    const recentLog: string[] = [];

    try {
      while (!ac.signal.aborted && Date.now() < endsAtMs && task.run_count < params.maxCycles) {
        if (['cancelled', 'waiting'].includes(task.status)) break;
        task.run_count += 1;
        const cycle = task.run_count;
        const remainingMin = Math.max(0, Math.round((endsAtMs - Date.now()) / 60_000));
        task.updated_at = Math.floor(Date.now() / 1000);
        task.current_step = 0;
        task.summary = `Running cycle #${cycle} (~${remainingMin}m remaining)...`;
        this.deps.persist();

        const { toolToServer, geminiTools, readyServers, permanentServers, primaryAndroidServer } =
          await this.buildMcpToolSet(
            `${params.goal} screen tap click type clipboard press_key open_app list_apps chat send`,
          );
        const agent = this.deps.state.agents.find((a) => a.id === task.agent_id) || this.deps.state.agents[0];
        if (permanentServers.length > 0 && readyServers.length === 0) {
          const offlineMsg = buildMcpOfflineGateMessage(permanentServers);
          task.last_mcp_error = offlineMsg.slice(0, 220);
          task.summary = `Paused at cycle #${cycle}: Permanent Android MCP offline — waiting to reconnect...`;
          task.updated_at = Math.floor(Date.now() / 1000);
          if (cycle === 1 || cycle % 6 === 0) {
            this.appendTaskTranscript(task, 'assistant', offlineMsg);
            if (task.origin_session_id && this.deps.pushChatNote) {
              this.deps.pushChatNote(
                task.origin_session_id,
                agent?.id || 'default',
                agent?.name || 'CowAgent',
                `**[Task #${task.id} · Cycle #${cycle}]** ${offlineMsg}`,
                task.id,
              );
            }
          }
          this.deps.pushLog('WARN', `Continuous #${task.id} cycle #${cycle} waiting for permanent MCP server`);
          this.deps.persist();
          const waited = await this.sleepWithAbort(5000, ac.signal);
          if (!waited) break;
          continue;
        }

        task.last_mcp_error = '';
        task.current_step = 2;
        const fallbackCfg = this.deps.state.config.chat_fallback || {};
        const loopGuard = new LoopGuard(3);

        const userFollowUps = task.messages
          .filter((m) => m.role === 'user')
          .slice(-3)
          .map((m) => m.content)
          .join('\n---\n');

        const cyclePrompt = [
          `Autonomous Machine-Speed Loop — Cycle #${cycle} (${remainingMin} min remaining of ${params.durationMinutes} min total).`,
          `Primary Goal: ${params.goal}`,
          recentLog.length > 0 ? `Recent cycle outcomes (do NOT repeat the exact same message):\n${recentLog.slice(-6).join('\n')}` : 'This is Cycle #1 — immediately open the target app if needed, inspect screen, and send your opening message.',
          userFollowUps ? `Latest instructions:\n${userFollowUps}` : '',
          'Execute the NEXT concrete step(s) FAST right now: read compact screen state (`include_screenshot: false, include_offscreen: false, include_hierarchy: false`), read any new reply, compose a fresh contextual follow-up message, and send it in ONE SHOT using `android_fast_type_and_send` (1-click paste or 10ms/char + Send/ENTER). Keep your summary ultra-concise.',
        ]
          .filter(Boolean)
          .join('\n\n');

        const cycleModel = normalizeGeminiModel(task.model || this.deps.state.config.model || DEFAULT_GEMINI_MODEL);
        const speedProfile = getExecutionSpeedProfile(this.deps.state.config.execution_speed);
        const cycleStart = Date.now();
        try {
          const toolCallsSummary: string[] = [];
          const result = await runGeminiWithFallback({
            model: cycleModel,
            thinkingLevel: getDefaultFastThinkingLevel(cycleModel),
            prompt: cyclePrompt,
            systemInstruction: [
              `You are ${agent?.name || 'CowAgent'} executing an autonomous continuous Android loop (Task #${task.id}, Speed: ${speedProfile.label}).`,
              speedProfile.doctrinePrompt,
              readyServers.length > 0
                ? buildMachineSpeedMcpDoctrine(readyServers)
                : 'WARNING: Permanent Android MCP server is currently offline/unreachable. Do NOT claim actions ran; report the exact connection error.',
              'Perform ONE complete conversational/action turn per cycle using real MCP calls.',
            ].join('\n\n'),
            history: [],
            tools: geminiTools,
            maxToolRounds: 15,
            fallbackEnabled: fallbackCfg.enabled === true,
            fallbackChain: fallbackCfg.chain,
            validateToolArgs: (name, args) => {
              if (name === 'wait_seconds' || name === 'android_fast_type_and_send') {
                return { valid: true, coercedArgs: args, errors: [] };
              }
              const schemaDef = findMcpToolSchema(readyServers, name);
              return validateMcpToolArguments(schemaDef?.inputSchema, args);
            },
            executeTool: async (toolName, args) => {
              if (toolName === 'wait_seconds') {
                const secs = Math.max(1, Math.min(10, Number(args.seconds || 2)));
                await this.sleepWithAbort(secs * 1000, ac.signal);
                return JSON.stringify({ waited_seconds: secs });
              }

              const sensitive = detectSensitiveAndroidAction(toolName, args);
              if (sensitive.sensitive && !this.isSensitiveActionAlreadyApproved(task.id, toolName, args)) {
                this.pauseForSensitiveApproval(task, ac, toolName, args, sensitive.reason);
              }

              const tStart = Date.now();
              let out = '';
              if (toolName === 'android_fast_type_and_send') {
                if (!primaryAndroidServer) throw new Error('Permanent Android MCP server is offline.');
                toolCallsSummary.push('android_fast_type_and_send');
                this.deps.pushLog('INFO', `[Continuous #${task.id} · Cycle ${cycle}] Fast MCP android_fast_type_and_send`);
                out = await executeFastTypeAndSend(primaryAndroidServer, args);
              } else {
                const srv = toolToServer.get(toolName);
                if (!srv) throw new Error(`MCP tool "${toolName}" unavailable.`);
                toolCallsSummary.push(toolName);
                this.deps.pushLog('INFO', `[Continuous #${task.id} · Cycle ${cycle}] MCP ${toolName}`);
                out = await callMcpTool(srv, toolName, args);
              }

              task.mcp_calls_count = (task.mcp_calls_count || 0) + 1;
              recordExecutionStep({
                source: 'task',
                task_id: task.id,
                model: cycleModel,
                phase: 'ACT',
                tool: toolName,
                args_preview: JSON.stringify(args).slice(0, 180),
                result_preview: out.slice(0, 200),
                ok: true,
                latency_ms: Math.max(1, Date.now() - tStart),
              });
              const loopCheck = loopGuard.checkAndRecord(toolName, args, out);
              if (loopCheck.tripped) {
                return JSON.stringify({ loop_guard_warning: loopCheck.message, raw_output: out.slice(0, 600) });
              }
              return out;
            },
            onDelta: () => {},
            signal: ac.signal,
          });

          recordModelInvocation({
            modelId: result.model,
            sessionId: task.session_id,
            ok: true,
            latencyMs: Date.now() - cycleStart,
            mcpCalls: toolCallsSummary.length,
          });

          if (ac.signal.aborted || ['cancelled', 'waiting'].includes(task.status)) break;
          const note = result.text?.trim() || `Cycle #${cycle} executed (${toolCallsSummary.join(', ') || 'check'}).`;
          recentLog.push(`Cycle #${cycle} (${toolCallsSummary.join(', ') || 'no tools'}): ${note.slice(0, 220)}`);
          task.summary = `Cycle #${cycle} (${remainingMin}m left): ${note.slice(0, 140)}`;
          task.updated_at = Math.floor(Date.now() / 1000);
          this.addCheckpoint(task, 3, `Cycle #${cycle}`, note.slice(0, 160), toolCallsSummary);
          this.appendTaskTranscript(
            task,
            'assistant',
            `**Cycle #${cycle}** (${toolCallsSummary.length ? `tools: \`${toolCallsSummary.join('`, `')}\`` : 'status check'}):\n\n${note}`,
          );
          if (task.origin_session_id && this.deps.pushChatNote) {
            this.deps.pushChatNote(
              task.origin_session_id,
              agent?.id || 'default',
              agent?.name || 'CowAgent',
              `**[Task #${task.id} · Cycle #${cycle} · ${remainingMin}m left]** ${note.slice(0, 280)}`,
              task.id,
            );
          }
          this.deps.pushLog('INFO', `Continuous #${task.id} cycle #${cycle} complete (${result.model})`);
          this.deps.persist();
        } catch (cycleErr: any) {
          const errMsg = String(cycleErr?.message || cycleErr || 'Cycle error').slice(0, 220);
          if (errMsg.startsWith('__APPROVAL_REQUIRED__') || ac.signal.aborted || ['cancelled', 'waiting'].includes(task.status)) {
            break;
          }
          recordModelInvocation({
            modelId: cycleModel,
            sessionId: task.session_id,
            ok: false,
            latencyMs: Date.now() - cycleStart,
            error: errMsg,
          });
          recentLog.push(`Cycle #${cycle} warning: ${errMsg}`);
          const isPaid = isPaidOnlyQuotaError(cycleErr);
          const isDaily = isDailyQuotaExhaustedError(cycleErr);
          const isRateLimit = /429|RESOURCE_EXHAUSTED|rate limit|quota/i.test(errMsg);
          const retrySec = parseRetryAfterSeconds(cycleErr);

          if (isPaid || isDaily) {
            const nowSec = Math.floor(Date.now() / 1000);
            this.accumulateElapsed(task, nowSec);
            task.status = 'waiting';
            task.awaiting_approval = false;
            task.paused_at = nowSec;
            task.updated_at = nowSec;
            task.error = errMsg;
            const reason = isPaid
              ? `Model \`${cycleModel}\` requires a billing-enabled Gemini API key (Free Tier \`limit: 0\`).`
              : `Daily Free Tier quota exhausted on \`${cycleModel}\`.`;
            task.summary = `Paused: ${reason} Switch to an available model or attach a billed key.`;
            this.addCheckpoint(task, task.current_step || 1, 'QUOTA', task.summary);
            this.appendTaskTranscript(
              task,
              'assistant',
              `**Paused due to API quota (${cycleModel}):** ${reason}\n\n${errMsg}\n\nSwitch to an active Free Tier model (e.g. \`gemini-3.5-flash-lite\`, \`gemini-3-flash-preview\`, \`gemini-3.1-flash-lite-preview\`) or attach a billing-enabled key, then click **Resume**.`,
            );
            this.deps.pushLog('WARN', `Continuous #${task.id} paused cleanly on quota limit (${cycleModel})`);
            this.deps.persist();
            break;
          }

          const backoffMs = isRateLimit
            ? Math.max(10_000, Math.min(180_000, ((retrySec ?? 30) + 2) * 1000))
            : 4_000;
          const backoffSec = Math.round(backoffMs / 1000);
          task.summary = isRateLimit
            ? `Rate limited on ${cycleModel} — cooling down ${backoffSec}s before cycle #${cycle + 1}...`
            : `Cycle #${cycle} retrying in ${backoffSec}s after error: ${errMsg.slice(0, 90)}`;
          task.updated_at = Math.floor(Date.now() / 1000);
          this.appendTaskTranscript(
            task,
            'assistant',
            isRateLimit
              ? `**Rate limit backoff (${cycleModel}):** Cooling down **${backoffSec}s** to respect Gemini API RPM/TPM limits.\n\n${errMsg}`
              : `**Cycle #${cycle} error (${cycleModel}, retrying in ${backoffSec}s):** ${errMsg}`,
          );
          this.deps.pushLog('WARN', `Continuous #${task.id} cycle #${cycle} backing off ${backoffSec}s: ${errMsg}`);
          this.deps.persist();
          const backoffOk = await this.sleepWithAbort(backoffMs, ac.signal);
          if (!backoffOk) break;
          continue;
        }

        if (ac.signal.aborted || Date.now() >= endsAtMs || ['cancelled', 'waiting'].includes(task.status)) break;
        const speedWaitMs = params.intervalSeconds > 0 ? params.intervalSeconds * 1000 : Math.max(350, speedProfile.cycleDelayMs);
        const sleepMs = Math.min(speedWaitMs, Math.max(350, endsAtMs - Date.now()));
        const keptRunning = await this.sleepWithAbort(sleepMs, ac.signal);
        if (!keptRunning) break;
      }

      if (!ac.signal.aborted && !['cancelled', 'waiting'].includes(task.status)) {
        const nowSec = Math.floor(Date.now() / 1000);
        this.accumulateElapsed(task, nowSec);
        task.status = 'done';
        task.finished_at = nowSec;
        task.updated_at = nowSec;
        task.unread = true;
        this.addCheckpoint(task, 3, 'DONE', `Completed ${task.run_count} cycles`);
        task.summary = `Completed continuous run (${task.run_count} cycles over ${params.durationMinutes}m).`;
        this.appendTaskTranscript(
          task,
          'assistant',
          `Continuous task #${task.id} finished cleanly after **${task.run_count} cycles** (${params.durationMinutes} minutes).`,
        );
        this.emitTaskEvent(task, 'task_done');
        if (task.origin_session_id && this.deps.pushChatNote) {
          const agent = this.deps.state.agents.find((a) => a.id === task.agent_id) || this.deps.state.agents[0];
          this.deps.pushChatNote(
            task.origin_session_id,
            agent?.id || 'default',
            agent?.name || 'CowAgent',
            `Continuous task **#${task.id} (${task.title})** finished after ${task.run_count} cycles.`,
            task.id,
          );
        }
        this.deps.pushLog('INFO', `Continuous task #${task.id} completed (${task.run_count} cycles)`);
        this.deps.persist();
      }
    } finally {
      this.controllers.delete(task.id);
    }
  }
}

