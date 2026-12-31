import fs from 'node:fs';
import path from 'node:path';
import type { CowAgentStoreState } from './store.ts';
import { DEFAULT_GEMINI_MODEL, normalizeGeminiModel } from './gemini.ts';

const STATE_DIR = path.resolve(process.cwd(), 'data');
const STATE_FILE = path.join(STATE_DIR, 'cowagent-state.json');

export function sanitizeStateForDisk(state: CowAgentStoreState) {
  return {
    version: state.version,
    config: {
      cow_lang: state.config.cow_lang,
      model: state.config.model,
      bot_type: state.config.bot_type,
      use_linkai: state.config.use_linkai,
      agent_max_context_tokens: state.config.agent_max_context_tokens,
      agent_max_context_turns: state.config.agent_max_context_turns,
      agent_max_steps: state.config.agent_max_steps,
      enable_thinking: state.config.enable_thinking,
      reasoning_effort: state.config.reasoning_effort,
      reasoning_effort_by_model: state.config.reasoning_effort_by_model,
      self_evolution_enabled: state.config.self_evolution_enabled,
      subagent_enabled: state.config.subagent_enabled,
      agent_permission_mode: state.config.agent_permission_mode,
      capabilities: state.config.capabilities,
      chat_fallback: state.config.chat_fallback,
      tts_voice: state.config.tts_voice,
      voice_reply_mode: state.config.voice_reply_mode,
      task_settings: state.config.task_settings,
    },
    agents: state.agents,
    defaultAgentId: state.defaultAgentId,
    rosterRevision: state.rosterRevision,
    sessions: Array.from(state.sessions.entries()).slice(-50),
    skills: Array.from(state.skills.entries()),
    channels: state.channels.map((ch) => ({
      id: ch.id,
      enabled: ch.enabled,
      agent_id: ch.agent_id,
    })),
    memoryFiles: Array.from(state.memoryFiles.entries()),
    knowledgeDocs: Array.from(state.knowledgeDocs.entries()),
    workspaceFiles: Array.from(state.workspaceFiles.entries()),
    activeProjectId: state.activeProjectId,
    schedulerTasks: state.schedulerTasks,
    schedulerRuns: state.schedulerRuns.slice(0, 60),
    backgroundTasks: state.backgroundTasks.slice(0, 80),
    devices: state.devices.map(({ token: _omit, ...rest }) => rest),
    deviceSelf: state.deviceSelf,
    webPasswordHash: state.webPasswordHash || '',
    webUsername: state.webUsername || 'Admin',
    webSessions: state.webSessions.filter((s) => s.expires_at > Math.floor(Date.now() / 1000)).slice(-40),
    menu: state.menu,
    nextSeq: state.nextSeq,
    nextTaskId: state.nextTaskId,
    nextApprovalId: state.nextApprovalId,
    customMcpServers: state.mcpServers
      .filter((s) => !s.isEnvManaged)
      .map((s) => ({
        id: s.id,
        name: s.name,
        type: s.type,
        url: s.url,
        disabled: s.disabled,
      })),
  };
}

export function loadPersistedState(state: CowAgentStoreState, filePath = STATE_FILE): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return false;
    const saved = JSON.parse(raw);

    if (saved.config && typeof saved.config === 'object') {
      state.config = {
        ...state.config,
        ...saved.config,
        capabilities: {
          ...(state.config.capabilities || {}),
          ...(saved.config.capabilities || {}),
        },
      };
      state.config.model = normalizeGeminiModel(state.config.model || DEFAULT_GEMINI_MODEL);
    }

    if (Array.isArray(saved.agents) && saved.agents.length > 0) {
      state.agents = saved.agents;
    }
    if (typeof saved.defaultAgentId === 'string' && saved.defaultAgentId) {
      state.defaultAgentId = saved.defaultAgentId;
    }
    if (typeof saved.rosterRevision === 'string') {
      state.rosterRevision = saved.rosterRevision;
    }
    if (Array.isArray(saved.sessions)) {
      for (const [sid, rec] of saved.sessions) {
        if (sid && rec) state.sessions.set(sid, rec);
      }
    }
    if (Array.isArray(saved.skills)) {
      for (const [name, rec] of saved.skills) {
        if (name && rec) state.skills.set(name, rec);
      }
    }
    if (Array.isArray(saved.channels)) {
      for (const patch of saved.channels) {
        const ch = state.channels.find((c) => c.id === patch.id);
        if (ch) {
          if (typeof patch.enabled === 'boolean') ch.enabled = patch.enabled;
          if (typeof patch.agent_id === 'string') ch.agent_id = patch.agent_id;
        }
      }
    }
    if (Array.isArray(saved.memoryFiles)) {
      for (const [k, v] of saved.memoryFiles) {
        if (k && v) state.memoryFiles.set(k, v);
      }
    }
    if (Array.isArray(saved.knowledgeDocs)) {
      for (const [k, v] of saved.knowledgeDocs) {
        if (k && v) state.knowledgeDocs.set(k, v);
      }
    }
    if (Array.isArray(saved.workspaceFiles)) {
      for (const [k, v] of saved.workspaceFiles) {
        if (k && v) state.workspaceFiles.set(k, v);
      }
    }
    if (typeof saved.activeProjectId === 'string') {
      state.activeProjectId = saved.activeProjectId;
    }
    if (Array.isArray(saved.schedulerTasks)) {
      state.schedulerTasks = saved.schedulerTasks;
    }
    if (Array.isArray(saved.schedulerRuns)) {
      state.schedulerRuns = saved.schedulerRuns;
    }
    if (Array.isArray(saved.backgroundTasks)) {
      state.backgroundTasks = saved.backgroundTasks.map((t: any) => ({
        ...t,
        // Tasks left in-flight across a process restart transition cleanly to cancelled
        status: ['running', 'queued', 'stopping'].includes(t.status) ? 'cancelled' : t.status,
      }));
    }
    if (Array.isArray(saved.devices) && saved.devices.length > 0) {
      state.devices = saved.devices;
    }
    if (saved.deviceSelf && typeof saved.deviceSelf === 'object') {
      state.deviceSelf = { ...state.deviceSelf, ...saved.deviceSelf };
      const selfEntry = state.devices.find((d) => d.id === state.deviceSelf.id);
      if (selfEntry) {
        selfEntry.name = state.deviceSelf.name;
      }
    }
    if (typeof saved.webPasswordHash === 'string' && !process.env.COWAGENT_WEB_PASSWORD) {
      state.webPasswordHash = saved.webPasswordHash;
    }
    if (typeof saved.webUsername === 'string' && saved.webUsername.trim()) {
      state.webUsername = saved.webUsername.trim();
    }
    if (Array.isArray(saved.webSessions)) {
      const nowSec = Math.floor(Date.now() / 1000);
      state.webSessions = saved.webSessions.filter((s: any) => s && s.token_hash && s.expires_at > nowSec);
    }
    if (saved.menu !== undefined) {
      state.menu = saved.menu;
    }
    if (typeof saved.nextSeq === 'number' && saved.nextSeq > state.nextSeq) {
      state.nextSeq = saved.nextSeq;
    }
    if (typeof saved.nextTaskId === 'number' && saved.nextTaskId > state.nextTaskId) {
      state.nextTaskId = saved.nextTaskId;
    }
    if (typeof saved.nextApprovalId === 'number' && saved.nextApprovalId > state.nextApprovalId) {
      state.nextApprovalId = saved.nextApprovalId;
    }
    if (Array.isArray(saved.customMcpServers)) {
      for (const s of saved.customMcpServers) {
        if (!s?.url || state.mcpServers.some((m) => m.name === s.name)) continue;
        state.mcpServers.push({
          id: s.id || `mcp_${Date.now()}`,
          name: String(s.name),
          type: 'streamable-http',
          url: String(s.url),
          disabled: Boolean(s.disabled),
          isEnvManaged: false,
          hasAuth: false,
          status: s.disabled ? 'disabled' : 'pending',
          tools: [],
        });
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function savePersistedState(state: CowAgentStoreState, filePath = STATE_FILE): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(sanitizeStateForDisk(state), null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

let persistTimer: NodeJS.Timeout | null = null;

export function schedulePersist(state: CowAgentStoreState, filePath = STATE_FILE): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      savePersistedState(state, filePath);
    } catch {
      // Ignore transient disk write failures in ephemeral runtimes
    }
  }, 150);
}
