import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { URL } from 'node:url';

const execFileAsync = promisify(execFile);

export interface BrowserSessionRecord {
  id: string;
  currentUrl: string;
  status: 'idle' | 'active' | 'closed' | 'error';
  lastSnapshot: string;
  lastScreenshot: string;
  lastError: string;
  history: string[];
  createdAt: number;
  updatedAt: number;
}

export function validateSafeBrowserUrl(rawUrl: string): { ok: boolean; url?: string; error?: string } {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, error: 'Enter a valid http:// or https:// URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// URLs are allowed.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host === '169.254.169.254' ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    /^169\.254\./.test(host)
  ) {
    return { ok: false, error: 'Loopback, link-local, and private network addresses are blocked for browser automation.' };
  }
  return { ok: true, url: parsed.toString() };
}

export function detectPlaywrightCli(): { available: boolean; path: string } {
  const candidates = ['/usr/local/bin/playwright-cli', '/usr/bin/playwright-cli'];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return { available: true, path: c };
    } catch { /* continue */ }
  }
  return { available: false, path: '' };
}

export class BrowserAutomationManager {
  private sessions = new Map<string, BrowserSessionRecord>();
  private runtime = detectPlaywrightCli();

  getStatus() {
    return {
      runtime_available: this.runtime.available,
      runtime_name: this.runtime.available ? 'playwright-cli' : 'none',
      runtime_path: this.runtime.path,
      session_count: this.sessions.size,
      active_count: Array.from(this.sessions.values()).filter((s) => s.status === 'active').length,
      sessions: this.listSessions(),
    };
  }

  listSessions(): BrowserSessionRecord[] {
    return Array.from(this.sessions.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  createSession(): BrowserSessionRecord {
    const id = `br_${crypto.randomBytes(3).toString('hex')}`;
    const now = Date.now();
    const rec: BrowserSessionRecord = {
      id,
      currentUrl: '',
      status: 'idle',
      lastSnapshot: '',
      lastScreenshot: '',
      lastError: '',
      history: [],
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(id, rec);
    return rec;
  }

  private async runCli(sessionId: string, args: string[], timeoutMs = 20_000): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
    if (!this.runtime.available) {
      return { ok: false, stdout: '', stderr: '', error: 'playwright-cli runtime is not installed on this host.' };
    }
    try {
      const { stdout, stderr } = await execFileAsync(
        this.runtime.path,
        [`-s=${sessionId}`, ...args],
        { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      );
      return { ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') };
    } catch (err: any) {
      return {
        ok: false,
        stdout: String(err?.stdout || ''),
        stderr: String(err?.stderr || ''),
        error: err?.message || String(err),
      };
    }
  }

  async performAction(
    sessionId: string,
    action: string,
    payload: Record<string, any> = {},
  ): Promise<{ ok: boolean; session: BrowserSessionRecord | null; output?: string; error?: string }> {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = this.createSession();
    }
    const act = String(action || '').trim().toLowerCase();
    let res: { ok: boolean; stdout: string; stderr: string; error?: string };

    if (act === 'open' || act === 'goto') {
      const check = validateSafeBrowserUrl(String(payload.url || ''));
      if (!check.ok || !check.url) {
        s.lastError = check.error || 'Invalid URL';
        s.status = 'error';
        s.updatedAt = Date.now();
        return { ok: false, session: s, error: check.error };
      }
      res = await this.runCli(s.id, [act === 'open' ? 'open' : 'goto', check.url]);
      if (res.ok) {
        s.currentUrl = check.url;
        s.history = [...s.history.slice(-24), check.url];
        s.status = 'active';
        s.lastError = '';
      } else {
        s.lastError = res.error || res.stderr || 'Failed to open URL';
        s.status = 'error';
      }
    } else if (act === 'snapshot') {
      res = await this.runCli(s.id, ['snapshot']);
      if (res.ok) {
        s.lastSnapshot = res.stdout.slice(0, 20_000);
        s.lastError = '';
      } else {
        s.lastError = res.error || res.stderr;
      }
    } else if (act === 'find') {
      const q = String(payload.text || '').trim();
      if (!q) return { ok: false, session: s, error: 'Search text required.' };
      res = await this.runCli(s.id, ['find', q]);
    } else if (act === 'click') {
      const target = String(payload.target || '').trim();
      if (!target) return { ok: false, session: s, error: 'Element ref/target required.' };
      res = await this.runCli(s.id, ['click', target]);
    } else if (act === 'fill') {
      const target = String(payload.target || '').trim();
      const text = String(payload.text ?? '');
      if (!target) return { ok: false, session: s, error: 'Element ref/target required.' };
      res = await this.runCli(s.id, ['fill', target, text]);
    } else if (act === 'type') {
      const text = String(payload.text ?? '');
      res = await this.runCli(s.id, ['type', text]);
    } else if (act === 'press') {
      const key = String(payload.key || 'Enter');
      res = await this.runCli(s.id, ['press', key]);
    } else if (act === 'back') {
      res = await this.runCli(s.id, ['go-back']);
    } else if (act === 'forward') {
      res = await this.runCli(s.id, ['go-forward']);
    } else if (act === 'reload') {
      res = await this.runCli(s.id, ['reload']);
    } else if (act === 'scroll') {
      const dx = Number(payload.dx || 0);
      const dy = Number(payload.dy || 400);
      res = await this.runCli(s.id, ['mousewheel', String(dx), String(dy)]);
    } else if (act === 'screenshot') {
      const dir = ensureBrowserShotsDir();
      const fileName = `${s.id}-${Date.now()}.png`;
      const absOut = path.join(dir, fileName);
      res = await this.runCli(s.id, ['screenshot', `--filename=${absOut}`]);
      if (res.ok && fs.existsSync(absOut)) {
        s.lastScreenshot = fileName;
      } else if (res.ok) {
        // Fallback: playwright-cli may write relative path
        const relOut = path.relative(process.cwd(), absOut);
        if (fs.existsSync(relOut)) s.lastScreenshot = fileName;
      }
    } else if (act === 'extract') {
      res = await this.runCli(s.id, [
        'eval',
        '() => JSON.stringify({ title: document.title, url: location.href, text: (document.body?.innerText || "").slice(0, 6000) })',
      ]);
    } else if (act === 'close') {
      res = await this.runCli(s.id, ['close']);
      s.status = 'closed';
    } else {
      return { ok: false, session: s, error: `Unsupported browser action: ${act}` };
    }

    s.updatedAt = Date.now();
    if (!res.ok) s.lastError = res.error || res.stderr || 'Browser action failed';
    return {
      ok: res.ok,
      session: s,
      output: (res.stdout || res.stderr || '').slice(0, 12_000),
      error: res.ok ? undefined : s.lastError,
    };
  }

  deleteSession(id: string): boolean {
    return this.sessions.delete(id);
  }

  async closeAllSessions(): Promise<number> {
    let closed = 0;
    for (const s of this.sessions.values()) {
      if (s.status === 'active') {
        await this.runCli(s.id, ['close']).catch(() => null);
        s.status = 'closed';
        closed += 1;
      }
    }
    return closed;
  }
}

export function ensureBrowserShotsDir(): string {
  const dir = path.resolve(process.cwd(), 'data', 'browser-shots');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
