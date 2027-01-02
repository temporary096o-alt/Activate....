import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const TERM_PERSIST_FILE = path.join(DATA_DIR, 'terminal-sessions.json');
const MAX_OUTPUT_CHARS = 120_000;
const MAX_HISTORY_ENTRIES = 200;
const SECRET_ENV_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH|COOKIE|CREDENTIAL|PRIVATE)/i;

export interface ShellInfo {
  id: string;
  label: string;
  path: string;
  available: boolean;
}

export interface TerminalHistoryEntry {
  id: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  approved?: boolean;
}

export interface TerminalSessionRecord {
  id: string;
  title: string;
  shell: string;
  shellPath: string;
  cwd: string;
  envOverrides: Record<string, string>;
  output: string;
  running: boolean;
  pid: number | null;
  lastExitCode: number | null;
  lastCommand: string;
  createdAt: number;
  updatedAt: number;
  history: TerminalHistoryEntry[];
}

export interface TerminalRiskCheck {
  dangerous: boolean;
  reason?: string;
}

const DANGEROUS_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force)\s+(\/|~|\$HOME|\*)/i, reason: 'Recursive forced delete targeting root/home/wildcard' },
  { re: /\b(sudo|su|doas)\b/i, reason: 'Privilege escalation command requires explicit approval' },
  { re: /\b(mkfs|fdisk|parted|wipefs|dd\s+if=)\b/i, reason: 'Low-level disk operation requires explicit approval' },
  { re: /\b(shutdown|reboot|halt|poweroff|init\s+[06])\b/i, reason: 'System power/state command requires explicit approval' },
  { re: /(curl|wget)[^|\n]*\|\s*(sh|bash|zsh|node|python)/i, reason: 'Piping remote content directly into an interpreter requires explicit approval' },
  { re: /\bgit\s+push\s+.*(--force|-f)\b/i, reason: 'Force-pushing git history requires explicit approval' },
  { re: /\bchmod\s+(-R\s+)?777\s+\//i, reason: 'Recursive world-writable permissions on root path requires explicit approval' },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/, reason: 'Fork-bomb pattern blocked' },
  { re: /\b(printenv|env)\b/i, reason: 'Dumping full environment may expose host configuration (redacted output enforced)' },
];

export function classifyCommandRisk(command: string): TerminalRiskCheck {
  const cmd = String(command || '').trim();
  for (const rule of DANGEROUS_PATTERNS) {
    if (rule.re.test(cmd)) {
      return { dangerous: true, reason: rule.reason };
    }
  }
  return { dangerous: false };
}

export function redactSecretsInText(input: string): string {
  return String(input || '')
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(sk-[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(gh[pousr]_[0-9A-Za-z_]{20,})\b/g, '[REDACTED_TOKEN]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[REDACTED_TOKEN]')
    .replace(/((?:PASSWORD|SECRET|API_KEY|ACCESS_TOKEN|AUTH_TOKEN)\s*=\s*)[^\s'"]+/gi, '$1[REDACTED]');
}

export function detectAvailableShells(): ShellInfo[] {
  const candidates: Array<{ id: string; label: string; paths: string[] }> = [
    { id: 'bash', label: 'Bash', paths: ['/bin/bash', '/usr/bin/bash'] },
    { id: 'sh', label: 'POSIX sh', paths: ['/bin/sh', '/usr/bin/sh'] },
    { id: 'zsh', label: 'Zsh', paths: ['/bin/zsh', '/usr/bin/zsh'] },
    { id: 'pwsh', label: 'PowerShell', paths: ['/usr/bin/pwsh', '/usr/local/bin/pwsh'] },
    { id: 'cmd', label: 'Windows CMD', paths: ['C:\\Windows\\System32\\cmd.exe'] },
  ];
  const out: ShellInfo[] = [];
  for (const c of candidates) {
    const found = c.paths.find((p) => {
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    });
    if (found) {
      out.push({ id: c.id, label: c.label, path: found, available: true });
    }
  }
  return out;
}

function buildSanitizedEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SECRET_ENV_PATTERN.test(k)) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    const key = String(k || '').trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (SECRET_ENV_PATTERN.test(key)) continue;
    env[key] = String(v);
  }
  env.TERM = 'xterm-256color';
  env.PAGER = 'cat';
  env.GIT_PAGER = 'cat';
  return env;
}

function confineCwd(rawCwd?: string, rootDir = process.cwd()): string {
  const base = path.resolve(rootDir);
  if (!rawCwd) return base;
  const resolved = path.resolve(base, rawCwd);
  if (resolved === base || resolved.startsWith(base + path.sep)) {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return resolved;
    }
  }
  return base;
}

export class TerminalManager {
  private readonly rootDir: string;
  private readonly persistPath: string;
  private readonly shells: ShellInfo[];
  private sessions = new Map<string, TerminalSessionRecord>();
  private procs = new Map<string, ChildProcess>();
  private persistTimer: NodeJS.Timeout | null = null;

  constructor(rootDir = process.cwd(), persistPath = TERM_PERSIST_FILE) {
    this.rootDir = path.resolve(rootDir);
    this.persistPath = persistPath;
    this.shells = detectAvailableShells();
    this.loadFromDisk();
    if (this.sessions.size === 0) {
      this.createSession({ title: 'Terminal 1' });
    }
  }

  getRuntimeInfo() {
    return {
      platform: process.platform,
      arch: process.arch,
      node_version: process.version,
      workspace_root: this.rootDir,
      shells: this.shells,
      session_count: this.sessions.size,
      running_count: Array.from(this.sessions.values()).filter((s) => s.running).length,
    };
  }

  listSessions(): TerminalSessionRecord[] {
    return Array.from(this.sessions.values()).sort((a, b) => a.createdAt - b.createdAt);
  }

  getSession(id: string): TerminalSessionRecord | null {
    return this.sessions.get(id) || null;
  }

  createSession(opts?: { title?: string; shell?: string; cwd?: string }): TerminalSessionRecord {
    const defaultShell = this.shells[0] || { id: 'sh', label: 'POSIX sh', path: '/bin/sh', available: true };
    const picked = this.shells.find((s) => s.id === opts?.shell) || defaultShell;
    const id = `term_${crypto.randomBytes(4).toString('hex')}`;
    const cwd = confineCwd(opts?.cwd, this.rootDir);
    const now = Date.now();
    const record: TerminalSessionRecord = {
      id,
      title: String(opts?.title || `Terminal ${this.sessions.size + 1}`).slice(0, 48),
      shell: picked.id,
      shellPath: picked.path,
      cwd,
      envOverrides: {},
      output: `[session ready] shell=${picked.path} cwd=${cwd}\n`,
      running: false,
      pid: null,
      lastExitCode: null,
      lastCommand: '',
      createdAt: now,
      updatedAt: now,
      history: [],
    };
    this.sessions.set(id, record);
    this.schedulePersist();
    return record;
  }

  setSessionEnv(id: string, envOverrides: Record<string, string>): TerminalSessionRecord | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(envOverrides || {})) {
      const key = String(k || '').trim();
      if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || SECRET_ENV_PATTERN.test(key)) continue;
      next[key] = String(v).slice(0, 500);
    }
    s.envOverrides = next;
    s.updatedAt = Date.now();
    this.schedulePersist();
    return s;
  }

  clearSession(id: string): TerminalSessionRecord | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    s.output = '';
    s.updatedAt = Date.now();
    this.schedulePersist();
    return s;
  }

  stopSession(id: string): { ok: boolean; stopped: boolean; message: string } {
    const s = this.sessions.get(id);
    if (!s) return { ok: false, stopped: false, message: 'Session not found' };
    const proc = this.procs.get(id);
    if (!proc) {
      s.running = false;
      s.pid = null;
      this.schedulePersist();
      return { ok: true, stopped: false, message: 'No active process in this session' };
    }
    try {
      proc.kill('SIGTERM');
      setTimeout(() => {
        if (this.procs.get(id) === proc) {
          try {
            proc.kill('SIGKILL');
          } catch { /* already exited */ }
        }
      }, 1500);
      this.appendOutput(s, '\n^C [terminated by user]\n');
      return { ok: true, stopped: true, message: 'Termination signal sent' };
    } catch (err: any) {
      return { ok: false, stopped: false, message: err?.message || 'Failed to stop process' };
    }
  }

  deleteSession(id: string): boolean {
    if (this.procs.has(id)) {
      this.stopSession(id);
    }
    const deleted = this.sessions.delete(id);
    if (deleted) this.persistNow();
    return deleted;
  }

  restartSession(id: string): TerminalSessionRecord | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (this.procs.has(id)) {
      this.stopSession(id);
    }
    s.running = false;
    s.pid = null;
    s.updatedAt = Date.now();
    this.appendOutput(s, `\n[session restarted] shell=${s.shellPath} cwd=${s.cwd}\n`);
    this.persistNow();
    return s;
  }

  cleanupAll(): number {
    let killed = 0;
    for (const [id, proc] of this.procs.entries()) {
      try {
        proc.kill('SIGTERM');
        killed += 1;
      } catch { /* ignore */ }
      const s = this.sessions.get(id);
      if (s) {
        s.running = false;
        s.pid = null;
      }
    }
    this.procs.clear();
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.persistNow();
    return killed;
  }

  getAllHistory(query = ''): Array<TerminalHistoryEntry & { sessionId: string; sessionTitle: string }> {
    const q = query.trim().toLowerCase();
    const entries: Array<TerminalHistoryEntry & { sessionId: string; sessionTitle: string }> = [];
    for (const s of this.sessions.values()) {
      for (const h of s.history) {
        if (q && !h.command.toLowerCase().includes(q) && !h.cwd.toLowerCase().includes(q)) continue;
        entries.push({ ...h, sessionId: s.id, sessionTitle: s.title });
      }
    }
    return entries.sort((a, b) => b.startedAt - a.startedAt).slice(0, 150);
  }

  execCommand(
    id: string,
    rawCommand: string,
    opts?: { approved?: boolean; timeoutMs?: number; waitForExit?: boolean },
  ): Promise<{
    ok: boolean;
    needsApproval?: boolean;
    approvalReason?: string;
    exitCode?: number | null;
    output?: string;
    cwd?: string;
    pid?: number | null;
    error?: string;
  }> {
    const s = this.sessions.get(id);
    if (!s) return Promise.resolve({ ok: false, error: 'Terminal session not found.' });
    const command = String(rawCommand || '').trim();
    if (!command) return Promise.resolve({ ok: false, error: 'Command is required.' });
    if (s.running) {
      return Promise.resolve({ ok: false, error: 'A command is already running in this session. Stop it first or open a new tab.' });
    }

    const risk = classifyCommandRisk(command);
    if (risk.dangerous && !opts?.approved) {
      return Promise.resolve({
        ok: false,
        needsApproval: true,
        approvalReason: risk.reason || 'Sensitive command requires explicit approval.',
        error: `Approval required: ${risk.reason}`,
      });
    }

    const marker = `__COW_CWD_${crypto.randomBytes(6).toString('hex')}__`;
    const wrappedScript = `${command}\n__cow_ec=$?\nprintf "\\n${marker}%s\\n" "$PWD"\nexit $__cow_ec`;
    const shellArgs = s.shell === 'pwsh' ? ['-NoProfile', '-Command', wrappedScript] : ['-c', wrappedScript];
    const startedAt = Date.now();
    const timeoutMs = Math.min(Math.max(opts?.timeoutMs ?? 60_000, 1_000), 10 * 60_000);
    const startOffset = s.output.length;

    const relCwd = path.relative(this.rootDir, s.cwd) || '.';
    this.appendOutput(s, `\n$ [${relCwd}] ${command}\n`);
    s.running = true;
    s.lastCommand = command;
    s.updatedAt = startedAt;

    let rawChunkBuf = '';
    const child = spawn(s.shellPath, shellArgs, {
      cwd: s.cwd,
      env: buildSanitizedEnv(s.envOverrides),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    s.pid = child.pid ?? null;
    this.procs.set(id, child);

    const finalize = (exitCode: number | null, timedOut = false) => {
      if (this.procs.get(id) === child) this.procs.delete(id);
      s.running = false;
      s.pid = null;
      s.lastExitCode = exitCode;
      const endedAt = Date.now();
      s.updatedAt = endedAt;

      const markerIdx = rawChunkBuf.lastIndexOf(marker);
      if (markerIdx >= 0) {
        const lineEnd = rawChunkBuf.indexOf('\n', markerIdx);
        const reportedCwd = (lineEnd >= 0 ? rawChunkBuf.slice(markerIdx + marker.length, lineEnd) : rawChunkBuf.slice(markerIdx + marker.length)).trim();
        if (reportedCwd) {
          s.cwd = confineCwd(reportedCwd, this.rootDir);
        }
        s.output = s.output.replace(new RegExp(`\\n?${marker}[^\\n]*\\n?`), '\n');
      }

      if (timedOut) {
        this.appendOutput(s, `\n[timed out after ${Math.round(timeoutMs / 1000)}s]\n`);
      } else {
        this.appendOutput(s, `[exit ${exitCode ?? 'null'} · ${endedAt - startedAt}ms]\n`);
      }

      s.history.push({
        id: `cmd_${crypto.randomBytes(4).toString('hex')}`,
        command,
        cwd: s.cwd,
        exitCode,
        startedAt,
        endedAt,
        durationMs: endedAt - startedAt,
        approved: Boolean(opts?.approved),
      });
      if (s.history.length > MAX_HISTORY_ENTRIES) {
        s.history.splice(0, s.history.length - MAX_HISTORY_ENTRIES);
      }
      this.persistNow();
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch { /* ignore */ }
      setTimeout(() => {
        if (this.procs.get(id) === child) {
          try {
            child.kill('SIGKILL');
          } catch { /* ignore */ }
        }
      }, 1000);
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      const txt = redactSecretsInText(chunk.toString('utf8'));
      rawChunkBuf += txt;
      const clean = txt.replace(new RegExp(`\\n?${marker}[^\\n]*\\n?`, 'g'), '');
      if (clean) this.appendOutput(s, clean);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    const done = new Promise<{
      ok: boolean;
      exitCode: number | null;
      output: string;
      cwd: string;
      pid: number | null;
    }>((resolve) => {
      child.on('error', (err) => {
        clearTimeout(timer);
        this.appendOutput(s, `[spawn error] ${err.message}\n`);
        finalize(-1, false);
        resolve({
          ok: false,
          exitCode: -1,
          output: s.output.slice(Math.max(0, startOffset)).trim(),
          cwd: s.cwd,
          pid: null,
        });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const timedOut = Date.now() - startedAt >= timeoutMs - 50 && code === null;
        finalize(code, timedOut);
        resolve({
          ok: code === 0,
          exitCode: code,
          output: s.output.slice(Math.max(0, startOffset)).trim(),
          cwd: s.cwd,
          pid: null,
        });
      });
    });

    if (opts?.waitForExit === false) {
      return Promise.resolve({
        ok: true,
        exitCode: null,
        output: '',
        cwd: s.cwd,
        pid: child.pid ?? null,
      });
    }
    return done;
  }

  private appendOutput(s: TerminalSessionRecord, text: string) {
    s.output += text;
    if (s.output.length > MAX_OUTPUT_CHARS) {
      s.output = s.output.slice(s.output.length - MAX_OUTPUT_CHARS);
    }
  }

  private schedulePersist() {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.persistNow(), 400);
  }

  private persistNow() {
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const payload = Array.from(this.sessions.values()).map((s) => ({
        ...s,
        running: false,
        pid: null,
        output: s.output.slice(-40_000),
        history: s.history.slice(-100),
      }));
      fs.writeFileSync(this.persistPath, JSON.stringify({ sessions: payload }, null, 2), 'utf8');
    } catch { /* ignore disk write error */ }
  }

  private loadFromDisk() {
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
      const list = Array.isArray(raw?.sessions) ? raw.sessions : [];
      for (const item of list.slice(0, 12)) {
        if (!item?.id) continue;
        this.sessions.set(String(item.id), {
          id: String(item.id),
          title: String(item.title || 'Terminal'),
          shell: String(item.shell || 'bash'),
          shellPath: fs.existsSync(String(item.shellPath || '')) ? String(item.shellPath) : (this.shells[0]?.path || '/bin/sh'),
          cwd: confineCwd(String(item.cwd || ''), this.rootDir),
          envOverrides: item.envOverrides && typeof item.envOverrides === 'object' ? item.envOverrides : {},
          output: String(item.output || ''),
          running: false,
          pid: null,
          lastExitCode: typeof item.lastExitCode === 'number' ? item.lastExitCode : null,
          lastCommand: String(item.lastCommand || ''),
          createdAt: Number(item.createdAt || Date.now()),
          updatedAt: Number(item.updatedAt || Date.now()),
          history: Array.isArray(item.history) ? item.history.slice(-100) : [],
        });
      }
    } catch { /* ignore corrupt file */ }
  }
}
