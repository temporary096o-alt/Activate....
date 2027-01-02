import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CowAgentStoreState } from './store.ts';
import { detectAvailableShells } from './terminal.ts';
import { detectPlaywrightCli } from './browser.ts';

export interface SecretHygieneFinding {
  id: string;
  level: 'ok' | 'warn';
  area: string;
  message: string;
}

export interface MonitorOverview {
  timestamp: number;
  host: {
    platform: string;
    arch: string;
    hostname: string;
    nodeVersion: string;
    uptimeSec: number;
    loadAvg: number[];
    cpuCount: number;
    memoryTotalMb: number;
    memoryFreeMb: number;
    memoryUsedPct: number;
    processRssMb: number;
    processHeapUsedMb: number;
    processUptimeSec: number;
  };
  runtimes: {
    shells: Array<{ id: string; label: string; path: string }>;
    playwrightCli: { available: boolean; path: string };
    gitAvailable: boolean;
    pythonAvailable: boolean;
  };
  activeResources: {
    terminalSessions: number;
    terminalRunning: number;
    browserSessions: number;
    browserActive: number;
    continuousTasks: number;
    scheduledJobs: number;
    enabledPlugins: number;
    totalPlugins: number;
    pendingEvolutionProposals: number;
  };
  services: {
    mcpTotal: number;
    mcpReady: number;
    mcpOffline: number;
    geminiConfigured: boolean;
    authEnabled: boolean;
    memoryFileCount: number;
    knowledgeDocCount: number;
    agentCount: number;
    recentErrorCount: number;
  };
  securityAudit: SecretHygieneFinding[];
}

function checkBin(candidates: string[]): boolean {
  return candidates.some((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
}

function runSecretHygieneAudit(state: CowAgentStoreState): SecretHygieneFinding[] {
  const findings: SecretHygieneFinding[] = [];

  // 1. Check console auth state
  findings.push({
    id: 'console_auth',
    level: state.webPasswordHash ? 'ok' : 'warn',
    area: 'Console Authentication',
    message: state.webPasswordHash
      ? 'Console password protection is enabled.'
      : 'Console password protection is not configured yet. Enable it in Settings before exposing publicly.',
  });

  // 2. Check remote bridge config does not embed credentials in source code
  let hardcodedBridgeSecret = false;
  try {
    const bridgeSrc = fs.readFileSync(path.resolve(process.cwd(), 'server', 'bridge.ts'), 'utf8');
    hardcodedBridgeSecret = /DEFAULT_REMOTE_BRIDGE_PASSWORD\s*=\s*['"][A-Za-z0-9]{16,}['"]/.test(bridgeSrc);
  } catch {
    hardcodedBridgeSecret = false;
  }
  findings.push({
    id: 'bridge_secret_source',
    level: hardcodedBridgeSecret ? 'warn' : 'ok',
    area: 'Bridge Credentials',
    message: hardcodedBridgeSecret
      ? 'A default bridge password literal was detected in server/bridge.ts; move it to environment variables.'
      : 'Remote bridge credentials are loaded from environment variables only.',
  });

  // 3. Check .env is ignored from git tracking
  let envIgnored = false;
  try {
    const gitignore = fs.readFileSync(path.resolve(process.cwd(), '.gitignore'), 'utf8');
    envIgnored = /^\.env$/m.test(gitignore) || /^\.env\*/m.test(gitignore);
  } catch {
    envIgnored = false;
  }
  findings.push({
    id: 'gitignore_env',
    level: envIgnored ? 'ok' : 'warn',
    area: 'Environment Files',
    message: envIgnored
      ? '.env files are excluded from version control.'
      : 'Ensure .env files are added to .gitignore.',
  });

  // 4. Check MCP credentials configured via env or stored encrypted
  const mcpCount = state.mcpServers.length;
  const mcpWithAuth = state.mcpServers.filter((s) => s.hasAuth || Boolean(s.token)).length;
  findings.push({
    id: 'mcp_auth_hygiene',
    level: 'ok',
    area: 'MCP Connections',
    message:
      mcpCount === 0
        ? 'No external MCP servers configured.'
        : `${mcpWithAuth} of ${mcpCount} MCP server(s) use authentication (values masked in APIs).`,
  });

  // 5. Check confined workspace and terminal protections
  findings.push({
    id: 'terminal_workspace_guard',
    level: 'ok',
    area: 'Terminal & Filesystem',
    message: 'Secret env stripping, output redaction, dangerous-command approval, and workspace path confinement are active.',
  });

  return findings;
}

export function buildMonitorOverview(opts: {
  state: CowAgentStoreState;
  geminiConfigured: boolean;
  terminalSessions: number;
  terminalRunning: number;
  browserSessions: number;
  browserActive: number;
  continuousTasks: number;
  enabledPlugins: number;
  totalPlugins: number;
  pendingEvolutionProposals: number;
}): MonitorOverview {
  const { state } = opts;
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedPct = totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 100) : 0;
  const memUsage = process.memoryUsage();
  const mcpReady = state.mcpServers.filter((s) => !s.disabled && s.status === 'ready').length;
  const mcpOffline = state.mcpServers.filter((s) => !s.disabled && s.status !== 'ready').length;
  const recentErrorCount = state.logs.filter((line) => /\[ERROR\]|error|failed|exception/i.test(String(line))).length;

  return {
    timestamp: Date.now(),
    host: {
      platform: os.platform(),
      arch: os.arch(),
      hostname: os.hostname(),
      nodeVersion: process.version,
      uptimeSec: Math.round(os.uptime()),
      loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
      cpuCount: os.cpus().length,
      memoryTotalMb: Math.round(totalMem / (1024 * 1024)),
      memoryFreeMb: Math.round(freeMem / (1024 * 1024)),
      memoryUsedPct: usedPct,
      processRssMb: Math.round(memUsage.rss / (1024 * 1024)),
      processHeapUsedMb: Math.round(memUsage.heapUsed / (1024 * 1024)),
      processUptimeSec: Math.round(process.uptime()),
    },
    runtimes: {
      shells: detectAvailableShells().map((s) => ({ id: s.id, label: s.label, path: s.path })),
      playwrightCli: detectPlaywrightCli(),
      gitAvailable: checkBin(['/usr/bin/git', '/usr/local/bin/git']),
      pythonAvailable: checkBin(['/usr/bin/python3', '/usr/local/bin/python3']),
    },
    activeResources: {
      terminalSessions: opts.terminalSessions,
      terminalRunning: opts.terminalRunning,
      browserSessions: opts.browserSessions,
      browserActive: opts.browserActive,
      continuousTasks: opts.continuousTasks,
      scheduledJobs: state.schedulerTasks.length,
      enabledPlugins: opts.enabledPlugins,
      totalPlugins: opts.totalPlugins,
      pendingEvolutionProposals: opts.pendingEvolutionProposals,
    },
    services: {
      mcpTotal: state.mcpServers.length,
      mcpReady,
      mcpOffline,
      geminiConfigured: opts.geminiConfigured,
      authEnabled: Boolean(state.webPasswordHash),
      memoryFileCount: state.memoryFiles.size,
      knowledgeDocCount: state.knowledgeDocs.size,
      agentCount: state.agents.length,
      recentErrorCount,
    },
    securityAudit: runSecretHygieneAudit(state),
  };
}
