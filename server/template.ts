import fs from 'fs';
import path from 'path';

const INCLUDE_RE = /<!--#include\s+([^\s>]+)\s*-->/g;
const MAX_INCLUDE_DEPTH = 8;

export function resolveSafePath(rootDir: string, relPath: string): string | null {
  const normalizedRoot = path.resolve(rootDir);
  const resolved = path.resolve(normalizedRoot, relPath);
  if (resolved === normalizedRoot || !resolved.startsWith(normalizedRoot + path.sep)) {
    return null;
  }
  return resolved;
}

export function expandIncludes(
  html: string,
  webRoot: string,
  depth = 0,
  seen = new Set<string>(),
): string {
  if (depth > MAX_INCLUDE_DEPTH) {
    return html;
  }
  return html.replace(INCLUDE_RE, (_match, rawTarget: string) => {
    const cleanTarget = rawTarget.replace(/^\/+/, '').trim();
    const targetPath = resolveSafePath(webRoot, cleanTarget);
    if (!targetPath || !fs.existsSync(targetPath) || seen.has(targetPath)) {
      return `<!-- missing include: ${cleanTarget} -->`;
    }
    const nextSeen = new Set(seen);
    nextSeen.add(targetPath);
    const fragment = fs.readFileSync(targetPath, 'utf8');
    return expandIncludes(fragment, webRoot, depth + 1, nextSeen);
  });
}

export function renderConsoleHtml(webRoot: string, defaultLang = 'en'): string {
  const shellPath = path.join(webRoot, 'chat.html');
  const shell = fs.readFileSync(shellPath, 'utf8');
  const assembled = expandIncludes(shell, webRoot);
  return assembled.replaceAll('{{COW_DEFAULT_LANG}}', defaultLang);
}
