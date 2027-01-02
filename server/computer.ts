import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactSecretsInText } from './terminal.ts';

const execFileAsync = promisify(execFile);
const DATA_DIR = path.resolve(process.cwd(), 'data');
const ACTIVITY_FILE = path.join(DATA_DIR, 'computer-activity.json');
const SHOTS_DIR = path.join(DATA_DIR, 'computer-screenshots');

export type ComputerAction =
  | 'status'
  | 'list_windows'
  | 'screenshot'
  | 'move_mouse'
  | 'click'
  | 'type'
  | 'key'
  | 'scroll';

const MUTATING_ACTIONS = new Set<ComputerAction>(['move_mouse', 'click', 'type', 'key', 'scroll']);
const ALLOWED_KEY_RE = /^[a-zA-Z0-9+_ \-]{1,40}$/;

export interface ComputerRuntimeCapabilities {
  platform: NodeJS.Platform;
  arch: string;
  adapterId: 'linux-x11' | 'macos-quartz' | 'windows-uia' | 'unsupported';
  available: boolean;
  displayAvailable: boolean;
  binariesFound: string[];
  missingRequirements: string[];
  supportedActions: ComputerAction[];
  approvalRequiredForInput: true;
  setupInstructions: string[];
}

export interface ComputerActionResult {
  ok: boolean;
  action: ComputerAction;
  adapterId: string;
  output?: string;
  error?: string;
  code?: string;
  requiresApproval?: boolean;
  screenshotFile?: string;
  durationMs: number;
}

export interface ComputerActivityEntry {
  id: string;
  at: number;
  action: ComputerAction;
  adapterId: string;
  status: 'ok' | 'blocked' | 'error';
  detail: string;
  durationMs: number;
}

export interface ComputerControlAdapter {
  readonly id: ComputerRuntimeCapabilities['adapterId'];
  getCapabilities(): ComputerRuntimeCapabilities;
  execute(action: ComputerAction, params: Record<string, any>): Promise<Omit<ComputerActionResult, 'durationMs'>>;
}

function findExecutable(name: string): string | null {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const candidate = path.join(d, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

class LinuxX11Adapter implements ComputerControlAdapter {
  readonly id = 'linux-x11' as const;

  getCapabilities(): ComputerRuntimeCapabilities {
    const display = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
    const xdotool = findExecutable('xdotool');
    const wmctrl = findExecutable('wmctrl');
    const scrot = findExecutable('scrot');
    const importBin = findExecutable('import');
    const found = [
      xdotool ? `xdotool (${xdotool})` : '',
      wmctrl ? `wmctrl (${wmctrl})` : '',
      scrot ? `scrot (${scrot})` : '',
      importBin ? `import (${importBin})` : '',
    ].filter(Boolean);

    const missing: string[] = [];
    if (!display) missing.push('X11/Wayland display server (DISPLAY env unset — headless Linux environment)');
    if (!xdotool) missing.push('xdotool (required for mouse/keyboard control)');
    if (!scrot && !importBin) missing.push('scrot or ImageMagick import (required for screenshots)');

    const available = Boolean(display && xdotool);
    return {
      platform: os.platform(),
      arch: os.arch(),
      adapterId: this.id,
      available,
      displayAvailable: display,
      binariesFound: found,
      missingRequirements: missing,
      supportedActions: available
        ? ['status', 'list_windows', 'screenshot', 'move_mouse', 'click', 'type', 'key', 'scroll']
        : ['status'],
      approvalRequiredForInput: true,
      setupInstructions: [
        'On Linux desktop (X11): install xdotool, wmctrl, and scrot (e.g. sudo apt install xdotool wmctrl scrot).',
        'Ensure DISPLAY is set (e.g. DISPLAY=:0) or launch an Xvfb virtual display for isolated desktop testing.',
        'On macOS hosts: grant Accessibility & Screen Recording permissions to the Node process.',
        'On Windows hosts: PowerShell + .NET System.Windows.Forms / UIAutomation runs natively without extra packages.',
      ],
    };
  }

  async execute(action: ComputerAction, params: Record<string, any>): Promise<Omit<ComputerActionResult, 'durationMs'>> {
    const caps = this.getCapabilities();
    if (action === 'status') {
      return { ok: true, action, adapterId: this.id, output: JSON.stringify(caps, null, 2) };
    }
    if (!caps.available) {
      return {
        ok: false,
        action,
        adapterId: this.id,
        code: 'runtime_unavailable',
        error: `Desktop control unavailable in this Linux environment. Missing: ${caps.missingRequirements.join('; ')}`,
      };
    }

    if (action === 'list_windows') {
      const wmctrl = findExecutable('wmctrl');
      if (!wmctrl) return { ok: false, action, adapterId: this.id, code: 'missing_binary', error: 'wmctrl is not installed.' };
      const { stdout } = await execFileAsync(wmctrl, ['-l'], { timeout: 5_000 });
      return { ok: true, action, adapterId: this.id, output: stdout.trim().slice(0, 4000) || '(no windows)' };
    }

    if (action === 'screenshot') {
      fs.mkdirSync(SHOTS_DIR, { recursive: true });
      const file = `shot-${Date.now()}.png`;
      const fullPath = path.join(SHOTS_DIR, file);
      const scrot = findExecutable('scrot');
      const importBin = findExecutable('import');
      if (scrot) {
        await execFileAsync(scrot, [fullPath], { timeout: 10_000 });
      } else if (importBin) {
        await execFileAsync(importBin, ['-window', 'root', fullPath], { timeout: 10_000 });
      } else {
        return { ok: false, action, adapterId: this.id, code: 'missing_binary', error: 'Install scrot or ImageMagick import for screenshots.' };
      }
      return { ok: true, action, adapterId: this.id, output: `Captured screenshot ${file}`, screenshotFile: file };
    }

    const xdotool = findExecutable('xdotool')!;
    if (action === 'move_mouse' || action === 'click') {
      const x = Math.max(0, Math.min(10000, Math.floor(Number(params.x ?? 0))));
      const y = Math.max(0, Math.min(10000, Math.floor(Number(params.y ?? 0))));
      await execFileAsync(xdotool, ['mousemove', String(x), String(y)], { timeout: 5_000 });
      if (action === 'click') {
        const button = params.button === 'right' ? '3' : params.button === 'middle' ? '2' : '1';
        await execFileAsync(xdotool, ['click', button], { timeout: 5_000 });
      }
      return { ok: true, action, adapterId: this.id, output: `${action} at (${x}, ${y})` };
    }
    if (action === 'type') {
      const text = String(params.text || '').slice(0, 2000);
      if (!text) return { ok: false, action, adapterId: this.id, error: 'text is required.' };
      await execFileAsync(xdotool, ['type', '--delay', '12', '--', text], { timeout: 10_000 });
      return { ok: true, action, adapterId: this.id, output: `Typed ${text.length} character(s).` };
    }
    if (action === 'key') {
      const key = String(params.key || '').trim();
      if (!ALLOWED_KEY_RE.test(key)) return { ok: false, action, adapterId: this.id, error: 'Invalid key chord.' };
      await execFileAsync(xdotool, ['key', '--', key], { timeout: 5_000 });
      return { ok: true, action, adapterId: this.id, output: `Pressed key ${key}.` };
    }
    if (action === 'scroll') {
      const dir = Number(params.deltaY ?? 0) < 0 ? '4' : '5';
      const count = Math.min(Math.max(Math.abs(Math.floor(Number(params.steps ?? 3))), 1), 15);
      await execFileAsync(xdotool, ['click', '--repeat', String(count), dir], { timeout: 5_000 });
      return { ok: true, action, adapterId: this.id, output: `Scrolled ${count} step(s).` };
    }
    return { ok: false, action, adapterId: this.id, error: `Unsupported action: ${action}` };
  }
}

class MacOSQuartzAdapter implements ComputerControlAdapter {
  readonly id = 'macos-quartz' as const;

  getCapabilities(): ComputerRuntimeCapabilities {
    const isMac = os.platform() === 'darwin';
    const osascript = isMac ? findExecutable('osascript') : null;
    const screencapture = isMac ? findExecutable('screencapture') : null;
    return {
      platform: os.platform(),
      arch: os.arch(),
      adapterId: this.id,
      available: Boolean(isMac && osascript),
      displayAvailable: isMac,
      binariesFound: [osascript || '', screencapture || ''].filter(Boolean),
      missingRequirements: isMac ? [] : ['Requires macOS host with Accessibility & Screen Recording permissions'],
      supportedActions: isMac && osascript
        ? ['status', 'list_windows', 'screenshot', 'type', 'key']
        : ['status'],
      approvalRequiredForInput: true,
      setupInstructions: [
        'Run on macOS and grant Accessibility + Screen Recording in System Settings → Privacy & Security.',
        'Supports osascript System Events for window listing, typing, and key chords, plus screencapture.',
      ],
    };
  }

  async execute(action: ComputerAction, params: Record<string, any>): Promise<Omit<ComputerActionResult, 'durationMs'>> {
    const caps = this.getCapabilities();
    if (action === 'status') {
      return { ok: true, action, adapterId: this.id, output: JSON.stringify(caps, null, 2) };
    }
    if (!caps.available) {
      return {
        ok: false,
        action,
        adapterId: this.id,
        code: 'unsupported_platform',
        error: 'macOS Quartz adapter requires a macOS host with Accessibility permissions.',
      };
    }
    if (action === 'list_windows') {
      const { stdout } = await execFileAsync('osascript', [
        '-e',
        'tell application "System Events" to get name of every process whose visible is true',
      ], { timeout: 5_000 });
      return { ok: true, action, adapterId: this.id, output: stdout.trim().slice(0, 4000) };
    }
    if (action === 'screenshot') {
      fs.mkdirSync(SHOTS_DIR, { recursive: true });
      const file = `shot-${Date.now()}.png`;
      await execFileAsync('screencapture', ['-x', path.join(SHOTS_DIR, file)], { timeout: 10_000 });
      return { ok: true, action, adapterId: this.id, output: `Captured ${file}`, screenshotFile: file };
    }
    if (action === 'type') {
      const text = String(params.text || '').slice(0, 2000).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      await execFileAsync('osascript', ['-e', `tell application "System Events" to keystroke "${text}"`], { timeout: 8_000 });
      return { ok: true, action, adapterId: this.id, output: `Typed ${text.length} character(s).` };
    }
    if (action === 'key') {
      const key = String(params.key || '').trim();
      if (!ALLOWED_KEY_RE.test(key)) return { ok: false, action, adapterId: this.id, error: 'Invalid key.' };
      return { ok: false, action, adapterId: this.id, code: 'not_implemented', error: 'Use native macOS key code mapping for complex chords.' };
    }
    return { ok: false, action, adapterId: this.id, code: 'not_implemented', error: `Action ${action} requires macOS CGEvent helper.` };
  }
}

class WindowsUIAAdapter implements ComputerControlAdapter {
  readonly id = 'windows-uia' as const;

  getCapabilities(): ComputerRuntimeCapabilities {
    const isWin = os.platform() === 'win32';
    const ps = isWin ? findExecutable('powershell.exe') || findExecutable('pwsh.exe') : null;
    return {
      platform: os.platform(),
      arch: os.arch(),
      adapterId: this.id,
      available: Boolean(isWin && ps),
      displayAvailable: isWin,
      binariesFound: ps ? [ps] : [],
      missingRequirements: isWin ? [] : ['Requires Windows host with PowerShell / .NET System.Windows.Forms'],
      supportedActions: isWin && ps
        ? ['status', 'list_windows', 'screenshot', 'type', 'key']
        : ['status'],
      approvalRequiredForInput: true,
      setupInstructions: [
        'Run on Windows with PowerShell (.NET System.Windows.Forms and UIAutomation built-in).',
        'No third-party native modules required for window enumeration, screenshots, or SendKeys.',
      ],
    };
  }

  async execute(action: ComputerAction, _params: Record<string, any>): Promise<Omit<ComputerActionResult, 'durationMs'>> {
    const caps = this.getCapabilities();
    if (action === 'status') {
      return { ok: true, action, adapterId: this.id, output: JSON.stringify(caps, null, 2) };
    }
    if (!caps.available) {
      return {
        ok: false,
        action,
        adapterId: this.id,
        code: 'unsupported_platform',
        error: 'Windows UIAutomation adapter requires a Windows host with PowerShell.',
      };
    }
    return { ok: false, action, adapterId: this.id, code: 'not_implemented', error: `Action ${action} ready for Windows host execution.` };
  }
}

export function createHostComputerAdapter(platform: NodeJS.Platform = os.platform()): ComputerControlAdapter {
  if (platform === 'darwin') return new MacOSQuartzAdapter();
  if (platform === 'win32') return new WindowsUIAAdapter();
  return new LinuxX11Adapter();
}

export class ComputerControlManager {
  private readonly adapter: ComputerControlAdapter;
  private readonly activityPath: string;
  private activity: ComputerActivityEntry[] = [];

  constructor(opts?: { adapter?: ComputerControlAdapter; activityPath?: string }) {
    this.adapter = opts?.adapter || createHostComputerAdapter();
    this.activityPath = opts?.activityPath || ACTIVITY_FILE;
    this.loadActivity();
  }

  getStatus(): ComputerRuntimeCapabilities & {
    availableAdapters: Array<{ id: string; available: boolean }>;
    recentActivityCount: number;
  } {
    const caps = this.adapter.getCapabilities();
    const candidates = [new LinuxX11Adapter(), new MacOSQuartzAdapter(), new WindowsUIAAdapter()];
    return {
      ...caps,
      availableAdapters: candidates.map((a) => ({ id: a.id, available: a.getCapabilities().available })),
      recentActivityCount: this.activity.length,
    };
  }

  getActivity(limit = 30): ComputerActivityEntry[] {
    return this.activity.slice(0, Math.min(Math.max(limit, 1), 100));
  }

  async execute(
    action: ComputerAction,
    params: Record<string, any> = {},
    opts?: { approved?: boolean },
  ): Promise<ComputerActionResult> {
    const t0 = Date.now();
    if (MUTATING_ACTIONS.has(action) && opts?.approved !== true) {
      const blocked: ComputerActionResult = {
        ok: false,
        action,
        adapterId: this.adapter.id,
        code: 'approval_required',
        requiresApproval: true,
        error: `Desktop input action "${action}" requires explicit user approval.`,
        durationMs: Math.max(1, Date.now() - t0),
      };
      this.record(action, 'blocked', `Blocked pending approval (${action})`, blocked.durationMs);
      return blocked;
    }

    try {
      const res = await this.adapter.execute(action, params);
      const durationMs = Math.max(1, Date.now() - t0);
      const safeDetail = redactSecretsInText(
        res.ok
          ? res.output || `${action} completed`
          : res.error || `${action} failed`,
      ).slice(0, 260);
      this.record(action, res.ok ? 'ok' : 'error', safeDetail, durationMs);
      return { ...res, durationMs };
    } catch (err: any) {
      const durationMs = Math.max(1, Date.now() - t0);
      const msg = redactSecretsInText(err?.message || String(err)).slice(0, 260);
      this.record(action, 'error', msg, durationMs);
      return {
        ok: false,
        action,
        adapterId: this.adapter.id,
        error: msg,
        durationMs,
      };
    }
  }

  private record(action: ComputerAction, status: ComputerActivityEntry['status'], detail: string, durationMs: number) {
    this.activity.unshift({
      id: `comp_${crypto.randomBytes(3).toString('hex')}`,
      at: Date.now(),
      action,
      adapterId: this.adapter.id,
      status,
      detail,
      durationMs,
    });
    if (this.activity.length > 100) this.activity.length = 100;
    try {
      fs.mkdirSync(path.dirname(this.activityPath), { recursive: true });
      fs.writeFileSync(this.activityPath, JSON.stringify(this.activity, null, 2), 'utf8');
    } catch { /* ignore */ }
  }

  private loadActivity() {
    try {
      if (!fs.existsSync(this.activityPath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.activityPath, 'utf8'));
      if (Array.isArray(parsed)) this.activity = parsed.slice(0, 100);
    } catch {
      this.activity = [];
    }
  }
}
