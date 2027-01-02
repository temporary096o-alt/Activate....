import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_ROOT = path.resolve(process.cwd());
const HISTORY_DIR = path.join(DEFAULT_ROOT, 'data', 'file-history');

const BLOCKED_READ_NAMES = new Set(['.env', '.env.local', '.env.production', '.env.development']);
const BLOCKED_READ_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.gradle', 'build']);

export function resolveConfinedPath(relPath: string, rootDir = DEFAULT_ROOT): { ok: boolean; absPath: string; relPath: string; error?: string } {
  const base = path.resolve(rootDir);
  const cleaned = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(base, cleaned || '.');
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    return { ok: false, absPath: '', relPath: '', error: 'Path escapes the workspace root.' };
  }
  const rel = path.relative(base, resolved).replace(/\\/g, '/');
  return { ok: true, absPath: resolved, relPath: rel };
}

export function isSensitiveFilePath(relPath: string): boolean {
  const norm = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  const base = path.basename(norm);
  if (BLOCKED_READ_NAMES.has(base) || base.startsWith('.env.') && base !== '.env.example') return true;
  if (norm === 'data/cowagent-state.json' || norm.startsWith('data/file-history/')) return true;
  const ext = path.extname(base);
  if (BLOCKED_READ_EXTS.has(ext)) return true;
  return false;
}

export interface FsEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size: number;
  mtimeMs: number;
  sensitive: boolean;
}

export function listWorkspaceDirectory(relDir = '', rootDir = DEFAULT_ROOT): { ok: boolean; cwd: string; entries: FsEntry[]; error?: string } {
  const check = resolveConfinedPath(relDir, rootDir);
  if (!check.ok) return { ok: false, cwd: '', entries: [], error: check.error };
  if (!fs.existsSync(check.absPath) || !fs.statSync(check.absPath).isDirectory()) {
    return { ok: false, cwd: check.relPath, entries: [], error: 'Directory not found.' };
  }
  const dirents = fs.readdirSync(check.absPath, { withFileTypes: true });
  const entries: FsEntry[] = [];
  for (const d of dirents) {
    if (d.name === '.git' || d.name === 'node_modules') continue;
    const childRel = check.relPath ? `${check.relPath}/${d.name}` : d.name;
    const childAbs = path.join(check.absPath, d.name);
    let size = 0;
    let mtimeMs = 0;
    try {
      const st = fs.statSync(childAbs);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch { /* skip unreadable */ }
    entries.push({
      name: d.name,
      path: childRel,
      type: d.isDirectory() ? 'dir' : 'file',
      size,
      mtimeMs,
      sensitive: isSensitiveFilePath(childRel),
    });
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { ok: true, cwd: check.relPath, entries };
}

export function readWorkspaceFile(relPath: string, rootDir = DEFAULT_ROOT): { ok: boolean; path: string; content?: string; size?: number; error?: string } {
  const check = resolveConfinedPath(relPath, rootDir);
  if (!check.ok) return { ok: false, path: '', error: check.error };
  if (isSensitiveFilePath(check.relPath)) {
    return { ok: false, path: check.relPath, error: 'Access to sensitive credential/state files is blocked.' };
  }
  if (!fs.existsSync(check.absPath) || !fs.statSync(check.absPath).isFile()) {
    return { ok: false, path: check.relPath, error: 'File not found.' };
  }
  const st = fs.statSync(check.absPath);
  if (st.size > 1_000_000) {
    return { ok: false, path: check.relPath, error: 'File exceeds 1 MB text preview limit.' };
  }
  return {
    ok: true,
    path: check.relPath,
    size: st.size,
    content: fs.readFileSync(check.absPath, 'utf8'),
  };
}

export function writeWorkspaceFile(relPath: string, content: string, rootDir = DEFAULT_ROOT): { ok: boolean; path: string; size?: number; error?: string } {
  const check = resolveConfinedPath(relPath, rootDir);
  if (!check.ok) return { ok: false, path: '', error: check.error };
  if (!check.relPath || isSensitiveFilePath(check.relPath)) {
    return { ok: false, path: check.relPath, error: 'Cannot overwrite sensitive files.' };
  }
  if (check.relPath.startsWith('node_modules/') || check.relPath.startsWith('.git/')) {
    return { ok: false, path: check.relPath, error: 'Writing inside node_modules or .git is blocked.' };
  }
  try {
    if (fs.existsSync(check.absPath) && fs.statSync(check.absPath).isFile()) {
      fs.mkdirSync(HISTORY_DIR, { recursive: true });
      const backupName = `${check.relPath.replace(/[\\/]/g, '__')}.${Date.now()}.bak`;
      const prev = fs.readFileSync(check.absPath);
      if (prev.length < 512_000) {
        fs.writeFileSync(path.join(HISTORY_DIR, backupName), prev);
      }
    }
    fs.mkdirSync(path.dirname(check.absPath), { recursive: true });
    fs.writeFileSync(check.absPath, String(content ?? ''), 'utf8');
    const st = fs.statSync(check.absPath);
    return { ok: true, path: check.relPath, size: st.size };
  } catch (err: any) {
    return { ok: false, path: check.relPath, error: err?.message || 'Failed to write file.' };
  }
}

export function createWorkspaceDir(relPath: string, rootDir = DEFAULT_ROOT): { ok: boolean; path: string; error?: string } {
  const check = resolveConfinedPath(relPath, rootDir);
  if (!check.ok) return { ok: false, path: '', error: check.error };
  if (!check.relPath) return { ok: false, path: '', error: 'Folder name is required.' };
  try {
    fs.mkdirSync(check.absPath, { recursive: true });
    return { ok: true, path: check.relPath };
  } catch (err: any) {
    return { ok: false, path: check.relPath, error: err?.message || 'Failed to create folder.' };
  }
}

export function renameWorkspacePath(fromRel: string, toRel: string, rootDir = DEFAULT_ROOT): { ok: boolean; from: string; to: string; error?: string } {
  const from = resolveConfinedPath(fromRel, rootDir);
  const to = resolveConfinedPath(toRel, rootDir);
  if (!from.ok || !to.ok) return { ok: false, from: fromRel, to: toRel, error: from.error || to.error };
  if (isSensitiveFilePath(from.relPath) || isSensitiveFilePath(to.relPath)) {
    return { ok: false, from: fromRel, to: toRel, error: 'Cannot rename sensitive files.' };
  }
  if (!fs.existsSync(from.absPath)) return { ok: false, from: fromRel, to: toRel, error: 'Source path not found.' };
  try {
    fs.mkdirSync(path.dirname(to.absPath), { recursive: true });
    fs.renameSync(from.absPath, to.absPath);
    return { ok: true, from: from.relPath, to: to.relPath };
  } catch (err: any) {
    return { ok: false, from: fromRel, to: toRel, error: err?.message || 'Rename failed.' };
  }
}

export function deleteWorkspacePath(relPath: string, confirmed: boolean, rootDir = DEFAULT_ROOT): { ok: boolean; path: string; error?: string } {
  if (!confirmed) return { ok: false, path: relPath, error: 'Explicit confirmation required before deleting.' };
  const check = resolveConfinedPath(relPath, rootDir);
  if (!check.ok || !check.relPath) return { ok: false, path: relPath, error: check.error || 'Refusing to delete workspace root.' };
  if (isSensitiveFilePath(check.relPath)) {
    return { ok: false, path: check.relPath, error: 'Deleting sensitive files is blocked.' };
  }
  if (!fs.existsSync(check.absPath)) return { ok: false, path: check.relPath, error: 'Path not found.' };
  try {
    fs.rmSync(check.absPath, { recursive: true, force: false });
    return { ok: true, path: check.relPath };
  } catch (err: any) {
    return { ok: false, path: check.relPath, error: err?.message || 'Delete failed.' };
  }
}

export function searchWorkspaceFiles(query: string, rootDir = DEFAULT_ROOT, maxResults = 50): Array<{ path: string; line?: number; preview?: string }> {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const base = path.resolve(rootDir);
  const hits: Array<{ path: string; line?: number; preview?: string }> = [];

  function walk(dir: string, depth: number) {
    if (depth > 5 || hits.length >= maxResults) return;
    let items: fs.Dirent[] = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of items) {
      if (hits.length >= maxResults) return;
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name)) continue;
        walk(path.join(dir, d.name), depth + 1);
      } else if (d.isFile()) {
        const abs = path.join(dir, d.name);
        const rel = path.relative(base, abs).replace(/\\/g, '/');
        if (isSensitiveFilePath(rel)) continue;
        if (rel.toLowerCase().includes(q)) {
          hits.push({ path: rel });
          continue;
        }
        try {
          const st = fs.statSync(abs);
          if (st.size > 200_000) continue;
          const text = fs.readFileSync(abs, 'utf8');
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(q)) {
              hits.push({ path: rel, line: i + 1, preview: lines[i].trim().slice(0, 140) });
              break;
            }
          }
        } catch { /* skip binary */ }
      }
    }
  }

  walk(base, 0);
  return hits;
}
