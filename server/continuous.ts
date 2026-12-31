import { DEFAULT_GEMINI_MODEL, normalizeGeminiModel, runGeminiWithFallback } from './gemini.ts';
import {
  buildMachineSpeedMcpDoctrine,
  callMcpTool,
  ensureMcpServerReady,
  executeFastTypeAndSend,
  getFastAndroidMacroTools,
  selectRelevantMcpTools,
  toGeminiFunctionTools,
  type GeminiFunctionTool,
  type McpServerConfig,
} from './mcp.ts';
import type { BackgroundTaskRecord, CowAgentStoreState, SessionRecord } from './store.ts';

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

export interface ContinuousRunnerDeps {
  state: CowAgentStoreState;
  pushLog: (level: 'INFO' | 'WARN' | 'ERROR', message: string) => void;
  persist: () => void;
  pushChatNote?: (sessionId: string, agentId: string, agentName: string, text: string, taskId: number) => void;
}

export class ContinuousTaskManager {
  private controllers = new Map<number, AbortController>();
  private deps: ContinuousRunnerDeps;

  constructor(deps: ContinuousRunnerDeps) {
    this.deps = deps;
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
      speaker_agent_id: role === 'assistant' ? agent?.id : undefined,
      speaker_agent_name: role === 'assistant' ? agent?.name : undefined,
    });
    sess.message_count = sess.messages.length;
    sess.updated_at = nowSec;
    sess.preview = content.slice(0, 120);
  }

  private emitTaskEvent(task: BackgroundTaskRecord, type: 'task_done' | 'task_failed') {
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
      run_count: 0,
      unread: false,
      continuous: true,
      duration_minutes: opts.params.durationMinutes,
      interval_seconds: opts.params.intervalSeconds,
      ends_at: endsAtSec,
      summary: opts.params.intervalSeconds === 0
        ? `Continuous loop started (${opts.params.durationMinutes}m target, no interval — back-to-back).`
        : `Continuous loop started (${opts.params.durationMinutes}m target, every ${opts.params.intervalSeconds}s).`,
      messages: [],
    };

    this.appendTaskTranscript(
      task,
      'user',
      `[Continuous Task #${id} — ${opts.params.durationMinutes} min target]\n${opts.params.goal}`,
    );
    this.deps.state.backgroundTasks.unshift(task);
    const ac = new AbortController();
    this.controllers.set(id, ac);
    this.deps.pushLog(
      'INFO',
      `Started continuous task #${id} "${task.title}" for ${opts.params.durationMinutes}m (interval ${opts.params.intervalSeconds}s)`,
    );
    this.deps.persist();

    void this.runLoop(task, opts.params, ac);
    return task;
  }

  public startOneShot(opts: {
    title: string;
    prompt: string;
    agentId?: string;
    model?: string;
    source?: string;
  }): BackgroundTaskRecord {
    // Auto-detect if user requested continuous duration right inside the Board prompt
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
      run_count: 1,
      unread: false,
      continuous: false,
      summary: 'Executing task...',
      messages: [],
    };
    this.appendTaskTranscript(task, 'user', opts.prompt);
    this.deps.state.backgroundTasks.unshift(task);
    const ac = new AbortController();
    this.controllers.set(id, ac);
    this.deps.persist();

    void this.runSingleExecution(task, ac);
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
      task.status = 'cancelled';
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
    if (task.status === 'waiting') {
      task.status = 'running';
    }
    this.deps.persist();
    return task;
  }

  public getStatus(taskId: number) {
    const task = this.deps.state.backgroundTasks.find((t) => t.id === taskId);
    if (!task) return { found: false, task_id: taskId };
    const nowSec = Math.floor(Date.now() / 1000);
    const remainingSeconds = task.ends_at ? Math.max(0, task.ends_at - nowSec) : 0;
    return {
      found: true,
      task_id: task.id,
      title: task.title,
      status: task.status,
      run_count: task.run_count,
      continuous: Boolean(task.continuous),
      remaining_seconds: remainingSeconds,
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
      if (!srv.disabled && (srv.isEnvManaged || srv.permanentlyAttached)) {
        await ensureMcpServerReady(srv).catch(() => false);
      }
    }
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
    const selected = allMcpTools.length > 0 ? selectRelevantMcpTools(allMcpTools, prompt, 36) : [];
    const primaryAndroidServer = readyServers.find((s) => s.tools.some((t) => t.name.startsWith('android_'))) || readyServers[0] || null;
    const fastMacros = primaryAndroidServer ? getFastAndroidMacroTools() : [];
    const geminiTools = [...fastMacros, ...toGeminiFunctionTools(selected), ...getCycleWaitTools()];
    return { toolToServer, geminiTools, readyServers, primaryAndroidServer };
  }

  private async runSingleExecution(task: BackgroundTaskRecord, ac: AbortController) {
    try {
      const { toolToServer, geminiTools, readyServers, primaryAndroidServer } = await this.buildMcpToolSet(task.prompt);
      const agent = this.deps.state.agents.find((a) => a.id === task.agent_id) || this.deps.state.agents[0];
      const fallbackCfg = this.deps.state.config.chat_fallback || {};

      const result = await runGeminiWithFallback({
        model: task.model || this.deps.state.config.model || DEFAULT_GEMINI_MODEL,
        thinkingLevel: 'low',
        prompt: task.prompt,
        systemInstruction: [
          `You are ${agent?.name || 'CowAgent'} executing background task #${task.id}.`,
          readyServers.length > 0
            ? buildMachineSpeedMcpDoctrine(readyServers)
            : 'WARNING: Permanent Android MCP server is currently unreachable. Report that connection status honestly.',
          'Complete the task rapidly using real MCP tools and summarize what was actually executed.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        history: [],
        tools: geminiTools,
        maxToolRounds: 18,
        fallbackEnabled: fallbackCfg.enabled !== false,
        fallbackChain: fallbackCfg.chain,
        executeTool: async (toolName, args) => {
          if (toolName === 'wait_seconds') {
            const secs = Math.max(1, Math.min(15, Number(args.seconds || 2)));
            await this.sleepWithAbort(secs * 1000, ac.signal);
            return JSON.stringify({ waited_seconds: secs });
          }
          if (toolName === 'android_fast_type_and_send') {
            if (!primaryAndroidServer) throw new Error('Permanent Android MCP server is offline.');
            this.deps.pushLog('INFO', `[Task #${task.id}] Fast MCP android_fast_type_and_send`);
            return executeFastTypeAndSend(primaryAndroidServer, args);
          }
          const srv = toolToServer.get(toolName);
          if (!srv) throw new Error(`MCP tool "${toolName}" unavailable.`);
          this.deps.pushLog('INFO', `[Task #${task.id}] MCP tool ${toolName}`);
          return callMcpTool(srv, toolName, args);
        },
        onDelta: () => {},
        signal: ac.signal,
      });

      if (ac.signal.aborted || task.status === 'cancelled') return;
      const nowSec = Math.floor(Date.now() / 1000);
      task.status = 'done';
      task.finished_at = nowSec;
      task.updated_at = nowSec;
      task.unread = true;
      task.summary = result.text.slice(0, 180) || 'Completed.';
      this.appendTaskTranscript(task, 'assistant', result.text || 'Completed.');
      this.emitTaskEvent(task, 'task_done');
      this.deps.pushLog('INFO', `Completed background task #${task.id} (${result.model})`);
      this.deps.persist();
    } catch (err: any) {
      if (ac.signal.aborted || task.status === 'cancelled') return;
      const nowSec = Math.floor(Date.now() / 1000);
      task.status = 'failed';
      task.finished_at = nowSec;
      task.updated_at = nowSec;
      task.error = String(err?.message || err || 'Task failed').slice(0, 200);
      task.summary = task.error;
      this.appendTaskTranscript(task, 'assistant', `**Task failed:** ${task.error}`);
      this.emitTaskEvent(task, 'task_failed');
      this.deps.pushLog('ERROR', `Background task #${task.id} failed: ${task.error}`);
      this.deps.persist();
    } finally {
      this.controllers.delete(task.id);
    }
  }

  private async runLoop(task: BackgroundTaskRecord, params: ContinuousParams, ac: AbortController) {
    const endsAtMs = Date.now() + params.durationMinutes * 60_000;
    const recentLog: string[] = [];

    try {
      while (!ac.signal.aborted && Date.now() < endsAtMs && task.run_count < params.maxCycles) {
        if (task.status === 'cancelled') break;
        task.run_count += 1;
        const cycle = task.run_count;
        const remainingMin = Math.max(0, Math.round((endsAtMs - Date.now()) / 60_000));
        task.updated_at = Math.floor(Date.now() / 1000);
        task.summary = `Running cycle #${cycle} (~${remainingMin}m remaining)...`;
        this.deps.persist();

        const { toolToServer, geminiTools, readyServers, primaryAndroidServer } = await this.buildMcpToolSet(
          `${params.goal} screen tap click type clipboard press_key open_app list_apps chat send`,
        );
        const agent = this.deps.state.agents.find((a) => a.id === task.agent_id) || this.deps.state.agents[0];
        const fallbackCfg = this.deps.state.config.chat_fallback || {};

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

        try {
          const toolCallsSummary: string[] = [];
          const result = await runGeminiWithFallback({
            model: task.model || this.deps.state.config.model || DEFAULT_GEMINI_MODEL,
            thinkingLevel: 'minimal',
            prompt: cyclePrompt,
            systemInstruction: [
              `You are ${agent?.name || 'CowAgent'} executing an autonomous high-speed continuous Android loop (Task #${task.id}).`,
              readyServers.length > 0
                ? buildMachineSpeedMcpDoctrine(readyServers)
                : 'WARNING: Permanent Android MCP server is currently offline/unreachable. Do NOT claim actions ran; report the exact connection error.',
              'Perform ONE fast, complete conversational/action turn per cycle using real MCP calls.',
            ].join('\n\n'),
            history: [],
            tools: geminiTools,
            maxToolRounds: 15,
            fallbackEnabled: fallbackCfg.enabled !== false,
            fallbackChain: fallbackCfg.chain,
            executeTool: async (toolName, args) => {
              if (toolName === 'wait_seconds') {
                const secs = Math.max(1, Math.min(10, Number(args.seconds || 2)));
                await this.sleepWithAbort(secs * 1000, ac.signal);
                return JSON.stringify({ waited_seconds: secs });
              }
              if (toolName === 'android_fast_type_and_send') {
                if (!primaryAndroidServer) throw new Error('Permanent Android MCP server is offline.');
                toolCallsSummary.push('android_fast_type_and_send');
                this.deps.pushLog('INFO', `[Continuous #${task.id} · Cycle ${cycle}] Fast MCP android_fast_type_and_send`);
                return executeFastTypeAndSend(primaryAndroidServer, args);
              }
              const srv = toolToServer.get(toolName);
              if (!srv) throw new Error(`MCP tool "${toolName}" unavailable.`);
              toolCallsSummary.push(toolName);
              this.deps.pushLog('INFO', `[Continuous #${task.id} · Cycle ${cycle}] MCP ${toolName}`);
              return callMcpTool(srv, toolName, args);
            },
            onDelta: () => {},
            signal: ac.signal,
          });

          if (ac.signal.aborted || (task.status as string) === 'cancelled') break;
          const note = result.text?.trim() || `Cycle #${cycle} executed (${toolCallsSummary.join(', ') || 'check'}).`;
          recentLog.push(`Cycle #${cycle} (${toolCallsSummary.join(', ') || 'no tools'}): ${note.slice(0, 220)}`);
          task.summary = `Cycle #${cycle} (${remainingMin}m left): ${note.slice(0, 140)}`;
          task.updated_at = Math.floor(Date.now() / 1000);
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
          if (ac.signal.aborted || (task.status as string) === 'cancelled') break;
          const errMsg = String(cycleErr?.message || cycleErr || 'Cycle error').slice(0, 220);
          recentLog.push(`Cycle #${cycle} warning: ${errMsg}`);
          task.summary = `Cycle #${cycle} retrying after transient error: ${errMsg.slice(0, 110)}`;
          task.updated_at = Math.floor(Date.now() / 1000);
          this.appendTaskTranscript(task, 'assistant', `**Cycle #${cycle} transient error (will retry):** ${errMsg}`);
          this.deps.pushLog('WARN', `Continuous #${task.id} cycle #${cycle} transient error: ${errMsg}`);
          this.deps.persist();
          // Brief safety backoff only on error so dead networks never spin CPU
          const backoffOk = await this.sleepWithAbort(3000, ac.signal);
          if (!backoffOk) break;
          continue;
        }

        if (ac.signal.aborted || Date.now() >= endsAtMs || (task.status as string) === 'cancelled') break;
        const sleepMs = params.intervalSeconds === 0
          ? 350
          : Math.min(params.intervalSeconds * 1000, Math.max(350, endsAtMs - Date.now()));
        const keptRunning = await this.sleepWithAbort(sleepMs, ac.signal);
        if (!keptRunning) break;
      }

      if (!ac.signal.aborted && task.status !== 'cancelled') {
        const nowSec = Math.floor(Date.now() / 1000);
        task.status = 'done';
        task.finished_at = nowSec;
        task.updated_at = nowSec;
        task.unread = true;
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
