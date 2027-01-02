import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validateSafeBrowserUrl } from './browser.ts';
import { resolveConfinedPath, listWorkspaceDirectory } from './fs-workspace.ts';
import { redactSecretsInText } from './terminal.ts';

const execFileAsync = promisify(execFile);
const DATA_DIR = path.resolve(process.cwd(), 'data');
const PLUGINS_FILE = path.join(DATA_DIR, 'plugins.json');

export type PluginPermission = 'fs:read' | 'process:read' | 'network:head' | 'data:transform';

export interface PluginFieldSchema {
  name: string;
  type: 'string' | 'number' | 'boolean';
  required?: boolean;
  description: string;
}

export interface PluginRecord {
  id: string;
  name: string;
  description: string;
  version: string;
  kind: 'builtin' | 'custom_webhook' | 'command_template';
  enabled: boolean;
  permissions: PluginPermission[];
  schema: PluginFieldSchema[];
  config: Record<string, string>;
  lastRunAt: number | null;
  lastStatus: 'never' | 'ok' | 'error';
  lastDurationMs: number | null;
  lastError: string;
  runCount: number;
  createdAt: number;
}

export interface PluginLogEntry {
  id: string;
  pluginId: string;
  at: number;
  status: 'ok' | 'error';
  durationMs: number;
  summary: string;
}

interface PluginPersistShape {
  plugins: PluginRecord[];
  logs: PluginLogEntry[];
}

function defaultBuiltinPlugins(): PluginRecord[] {
  const now = Date.now();
  return [
    {
      id: 'workspace_stats',
      name: 'Workspace Statistics',
      description: 'Counts files, directories, and approximate total size inside a confined workspace path.',
      version: '1.0.0',
      kind: 'builtin',
      enabled: true,
      permissions: ['fs:read'],
      schema: [
        { name: 'path', type: 'string', required: false, description: 'Relative directory inside workspace (default root)' },
      ],
      config: {},
      lastRunAt: null,
      lastStatus: 'never',
      lastDurationMs: null,
      lastError: '',
      runCount: 0,
      createdAt: now,
    },
    {
      id: 'runtime_versions',
      name: 'Runtime Inspector',
      description: 'Checks installed Node.js, Python, Git, and Playwright CLI versions directly from the host.',
      version: '1.0.0',
      kind: 'builtin',
      enabled: true,
      permissions: ['process:read'],
      schema: [],
      config: {},
      lastRunAt: null,
      lastStatus: 'never',
      lastDurationMs: null,
      lastError: '',
      runCount: 0,
      createdAt: now,
    },
    {
      id: 'json_formatter',
      name: 'JSON Validator & Formatter',
      description: 'Validates, counts keys, and pretty-prints JSON payloads safely in memory.',
      version: '1.0.0',
      kind: 'builtin',
      enabled: true,
      permissions: ['data:transform'],
      schema: [
        { name: 'input', type: 'string', required: true, description: 'Raw JSON string to validate and format' },
      ],
      config: {},
      lastRunAt: null,
      lastStatus: 'never',
      lastDurationMs: null,
      lastError: '',
      runCount: 0,
      createdAt: now,
    },
    {
      id: 'http_head_check',
      name: 'Public URL Reachability Check',
      description: 'Sends an HTTP HEAD request to a public http(s) URL (loopback and private networks blocked).',
      version: '1.0.0',
      kind: 'builtin',
      enabled: true,
      permissions: ['network:head'],
      schema: [
        { name: 'url', type: 'string', required: true, description: 'Public http:// or https:// URL to check' },
      ],
      config: {},
      lastRunAt: null,
      lastStatus: 'never',
      lastDurationMs: null,
      lastError: '',
      runCount: 0,
      createdAt: now,
    },
  ];
}

function validateArgsAgainstSchema(schema: PluginFieldSchema[], args: Record<string, any>): { ok: boolean; error?: string } {
  for (const field of schema) {
    const val = args[field.name];
    if (field.required && (val === undefined || val === null || String(val).trim() === '')) {
      return { ok: false, error: `Missing required field "${field.name}".` };
    }
    if (val !== undefined && val !== null) {
      if (field.type === 'number' && !Number.isFinite(Number(val))) {
        return { ok: false, error: `Field "${field.name}" must be a number.` };
      }
      if (field.type === 'boolean' && typeof val !== 'boolean' && val !== 'true' && val !== 'false') {
        return { ok: false, error: `Field "${field.name}" must be a boolean.` };
      }
    }
  }
  return { ok: true };
}

async function runVersionCmd(bin: string, args: string[]): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 5000, maxBuffer: 64_000 });
    return (stdout || stderr || '').trim().split('\n')[0] || 'available';
  } catch {
    return 'not available';
  }
}

export class PluginHost {
  private plugins: PluginRecord[] = [];
  private logs: PluginLogEntry[] = [];
  private persistPath: string;

  constructor(persistPath = PLUGINS_FILE) {
    this.persistPath = persistPath;
    this.load();
  }

  private load() {
    try {
      if (fs.existsSync(this.persistPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.persistPath, 'utf8')) as Partial<PluginPersistShape>;
        if (Array.isArray(parsed.plugins) && parsed.plugins.length > 0) {
          this.plugins = parsed.plugins;
        }
        if (Array.isArray(parsed.logs)) {
          this.logs = parsed.logs.slice(0, 120);
        }
      }
    } catch {
      // fall through to seed defaults
    }
    const existingIds = new Set(this.plugins.map((p) => p.id));
    let changed = false;
    for (const def of defaultBuiltinPlugins()) {
      if (!existingIds.has(def.id)) {
        this.plugins.push(def);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  private save() {
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      fs.writeFileSync(
        this.persistPath,
        JSON.stringify({ plugins: this.plugins, logs: this.logs.slice(0, 120) }, null, 2),
        'utf8',
      );
    } catch {
      // ignore disk failure in read-only environments
    }
  }

  private appendLog(pluginId: string, status: 'ok' | 'error', durationMs: number, summary: string) {
    this.logs.unshift({
      id: `plog_${crypto.randomBytes(3).toString('hex')}`,
      pluginId,
      at: Date.now(),
      status,
      durationMs,
      summary: redactSecretsInText(summary).slice(0, 320),
    });
    if (this.logs.length > 120) this.logs.length = 120;
  }

  list() {
    return {
      plugins: this.plugins.map((p) => ({
        ...p,
        config: Object.fromEntries(
          Object.entries(p.config || {}).map(([k, v]) => [
            k,
            /(key|token|secret|password|auth)/i.test(k) && v ? '••••••••' : v,
          ]),
        ),
      })),
      logs: this.logs.slice(0, 40),
    };
  }

  registerPlugin(input: {
    id?: string;
    name: string;
    description?: string;
    version?: string;
    url?: string;
    permissions?: PluginPermission[];
    schema?: PluginFieldSchema[];
    config?: Record<string, string>;
  }): { ok: boolean; plugin?: PluginRecord; error?: string } {
    const name = String(input.name || '').trim();
    if (!name) return { ok: false, error: 'Plugin name is required.' };
    const id = (
      String(input.id || '').trim() ||
      name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    ).slice(0, 48);
    if (!id || !/^[a-z0-9_]+$/.test(id)) {
      return { ok: false, error: 'Plugin ID must contain only lowercase letters, numbers, and underscores.' };
    }
    if (this.plugins.some((p) => p.id === id)) {
      return { ok: false, error: `Plugin "${id}" already exists.` };
    }

    const endpointUrl = String(input.url || '').trim();
    if (!endpointUrl) {
      return { ok: false, error: 'Custom plugins require a public webhook URL (http:// or https://).' };
    }
    const urlCheck = validateSafeBrowserUrl(endpointUrl);
    if (!urlCheck.ok) {
      return { ok: false, error: urlCheck.error || 'Invalid webhook URL.' };
    }

    const allowedPerms: PluginPermission[] = ['fs:read', 'process:read', 'network:head', 'data:transform'];
    const permissions: PluginPermission[] = Array.isArray(input.permissions)
      ? input.permissions.filter((p): p is PluginPermission => allowedPerms.includes(p))
      : ['network:head'];

    const plugin: PluginRecord = {
      id,
      name,
      description: String(input.description || 'Custom HTTP webhook plugin').trim().slice(0, 300),
      version: String(input.version || '1.0.0').trim().slice(0, 24),
      kind: 'custom_webhook',
      enabled: true,
      permissions: permissions.length ? permissions : ['network:head'],
      schema: Array.isArray(input.schema) ? input.schema.slice(0, 12) : [
        { name: 'payload', type: 'string', required: false, description: 'Optional JSON or text payload sent to webhook' },
      ],
      config: { ...(input.config || {}), url: urlCheck.url! },
      lastRunAt: null,
      lastStatus: 'never',
      lastDurationMs: null,
      lastError: '',
      runCount: 0,
      createdAt: Date.now(),
    };
    this.plugins.push(plugin);
    this.appendLog(id, 'ok', 0, `Registered custom plugin "${name}"`);
    this.save();
    return { ok: true, plugin };
  }

  togglePlugin(id: string, enabled: boolean): { ok: boolean; plugin?: PluginRecord; error?: string } {
    const p = this.plugins.find((x) => x.id === id);
    if (!p) return { ok: false, error: 'Plugin not found.' };
    p.enabled = Boolean(enabled);
    this.appendLog(id, 'ok', 0, p.enabled ? 'Enabled plugin' : 'Disabled plugin');
    this.save();
    return { ok: true, plugin: p };
  }

  updatePluginConfig(id: string, nextConfig: Record<string, string>): { ok: boolean; plugin?: PluginRecord; error?: string } {
    const p = this.plugins.find((x) => x.id === id);
    if (!p) return { ok: false, error: 'Plugin not found.' };
    if (!nextConfig || typeof nextConfig !== 'object') {
      return { ok: false, error: 'Config object is required.' };
    }
    const merged: Record<string, string> = { ...(p.config || {}) };
    for (const [rawKey, rawVal] of Object.entries(nextConfig)) {
      const key = String(rawKey || '').trim().slice(0, 64);
      if (!key) continue;
      const val = String(rawVal ?? '').trim().slice(0, 1000);
      if (key === 'url' && val) {
        const check = validateSafeBrowserUrl(val);
        if (!check.ok || !check.url) return { ok: false, error: check.error || 'Invalid plugin URL.' };
        merged.url = check.url;
      } else if (val === '••••••••') {
        continue;
      } else {
        merged[key] = val;
      }
    }
    p.config = merged;
    this.appendLog(id, 'ok', 0, 'Updated plugin configuration');
    this.save();
    return { ok: true, plugin: p };
  }

  removePlugin(id: string): { ok: boolean; error?: string } {
    const idx = this.plugins.findIndex((x) => x.id === id);
    if (idx < 0) return { ok: false, error: 'Plugin not found.' };
    if (this.plugins[idx].kind === 'builtin') {
      return { ok: false, error: 'Built-in plugins cannot be deleted; disable them instead.' };
    }
    this.plugins.splice(idx, 1);
    this.appendLog(id, 'ok', 0, 'Removed custom plugin');
    this.save();
    return { ok: true };
  }

  async executePlugin(id: string, args: Record<string, any> = {}): Promise<{ ok: boolean; output?: any; error?: string; durationMs: number }> {
    const p = this.plugins.find((x) => x.id === id);
    if (!p) return { ok: false, error: 'Plugin not found.', durationMs: 0 };
    if (!p.enabled) return { ok: false, error: `Plugin "${p.name}" is disabled.`, durationMs: 0 };

    const check = validateArgsAgainstSchema(p.schema, args || {});
    if (!check.ok) return { ok: false, error: check.error, durationMs: 0 };

    const startedAt = Date.now();
    try {
      let output: any;
      if (p.id === 'workspace_stats') {
        const rel = String(args.path || '').trim();
        const checkPath = resolveConfinedPath(rel);
        if (!checkPath.ok) throw new Error(checkPath.error || 'Invalid path.');
        const listed = listWorkspaceDirectory(checkPath.relPath);
        if (!listed.ok) throw new Error(listed.error || 'Unable to inspect directory.');
        let dirs = 0;
        let files = 0;
        let totalBytes = 0;
        for (const e of listed.entries) {
          if (e.type === 'dir') dirs += 1;
          else {
            files += 1;
            totalBytes += e.size;
          }
        }
        output = {
          directory: listed.cwd || '.',
          directories: dirs,
          files,
          total_bytes: totalBytes,
          entries_preview: listed.entries.slice(0, 12).map((e) => ({ name: e.name, type: e.type, size: e.size })),
        };
      } else if (p.id === 'runtime_versions') {
        const [nodeV, pythonV, gitV, pwV] = await Promise.all([
          runVersionCmd('node', ['-v']),
          runVersionCmd('python3', ['--version']),
          runVersionCmd('git', ['--version']),
          runVersionCmd('playwright-cli', ['--version']),
        ]);
        output = {
          node: nodeV,
          python3: pythonV,
          git: gitV,
          playwright_cli: pwV,
          platform: `${process.platform}/${process.arch}`,
        };
      } else if (p.id === 'json_formatter') {
        const parsed = JSON.parse(String(args.input || ''));
        const keys = parsed && typeof parsed === 'object' ? Object.keys(parsed) : [];
        output = {
          valid: true,
          type: Array.isArray(parsed) ? 'array' : typeof parsed,
          top_level_count: Array.isArray(parsed) ? parsed.length : keys.length,
          formatted: JSON.stringify(parsed, null, 2).slice(0, 8000),
        };
      } else if (p.id === 'http_head_check') {
        const safe = validateSafeBrowserUrl(String(args.url || ''));
        if (!safe.ok || !safe.url) throw new Error(safe.error || 'Invalid URL.');
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        try {
          const resp = await fetch(safe.url, { method: 'HEAD', redirect: 'manual', signal: ctrl.signal });
          output = {
            url: safe.url,
            status: resp.status,
            ok: resp.ok,
            content_type: resp.headers.get('content-type') || '',
            server: resp.headers.get('server') || '',
          };
        } finally {
          clearTimeout(timer);
        }
      } else if (p.kind === 'custom_webhook') {
        const target = validateSafeBrowserUrl(String(p.config?.url || ''));
        if (!target.ok || !target.url) throw new Error(target.error || 'Invalid plugin URL.');
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 10_000);
        try {
          const resp = await fetch(target.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ plugin_id: p.id, args }),
            signal: ctrl.signal,
          });
          const text = redactSecretsInText(await resp.text()).slice(0, 4000);
          output = { status: resp.status, ok: resp.ok, body: text };
        } finally {
          clearTimeout(timer);
        }
      } else {
        throw new Error(`Unsupported plugin handler for "${p.id}".`);
      }

      const durationMs = Math.max(1, Date.now() - startedAt);
      p.lastRunAt = Date.now();
      p.lastStatus = 'ok';
      p.lastDurationMs = durationMs;
      p.lastError = '';
      p.runCount += 1;
      this.appendLog(p.id, 'ok', durationMs, `Executed successfully in ${durationMs}ms`);
      this.save();
      return { ok: true, output, durationMs };
    } catch (err: any) {
      const durationMs = Math.max(1, Date.now() - startedAt);
      const msg = redactSecretsInText(err?.message || String(err));
      p.lastRunAt = Date.now();
      p.lastStatus = 'error';
      p.lastDurationMs = durationMs;
      p.lastError = msg;
      p.runCount += 1;
      this.appendLog(p.id, 'error', durationMs, msg);
      this.save();
      return { ok: false, error: msg, durationMs };
    }
  }
}
