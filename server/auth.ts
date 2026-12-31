import crypto from 'node:crypto';
import type { Request, Response } from 'express';

export const SESSION_COOKIE_NAME = 'cowagent_session';
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_LOCK_MS = 60 * 1000;

export interface WebSessionRecord {
  id: string;
  token_hash: string;
  device_id: string;
  created_at: number;
  expires_at: number;
}

const attemptBuckets = new Map<string, { count: number; firstAt: number; lockedUntil: number }>();

let runtimeSessionSecret = '';
function getSessionSigningSecret(): string {
  const envSecret = (process.env.SESSION_SECRET || '').trim();
  if (envSecret.length >= 16) return envSecret;
  if (!runtimeSessionSecret) {
    runtimeSessionSecret = crypto.randomBytes(32).toString('hex');
  }
  return runtimeSessionSecret;
}

export function hashPassword(password: string): string {
  const clean = String(password || '');
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(clean, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const actual = crypto.scryptSync(String(password || ''), salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function hashToken(token: string): string {
  return crypto
    .createHmac('sha256', getSessionSigningSecret())
    .update(String(token || ''))
    .digest('hex');
}

export function hashOpaqueToken(token: string): string {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

export function createWebSessionToken(deviceId: string): {
  rawToken: string;
  record: WebSessionRecord;
} {
  const rawToken = `cw_sess_${crypto.randomBytes(24).toString('hex')}`;
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    rawToken,
    record: {
      id: `ws_${crypto.randomBytes(6).toString('hex')}`,
      token_hash: hashOpaqueToken(rawToken),
      device_id: deviceId,
      created_at: nowSec,
      expires_at: nowSec + SESSION_TTL_SECONDS,
    },
  };
}

export function parseCookies(req: Request): Record<string, string> {
  const raw = String(req.headers.cookie || '');
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function extractBearerToken(req: Request): string {
  const auth = String(req.headers.authorization || '').trim();
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  return '';
}

export function extractSessionToken(req: Request): string {
  const bearer = extractBearerToken(req);
  if (bearer) return bearer;
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) return cookies[SESSION_COOKIE_NAME];
  const qToken = typeof req.query?.auth_token === 'string' ? req.query.auth_token.trim() : '';
  return qToken;
}

export function isHttpsRequest(req: Request): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  if (forwardedProto.includes('https')) return true;
  if (req.secure) return true;
  const origin = String(req.headers.origin || req.headers.referer || '').toLowerCase();
  return origin.startsWith('https://');
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const secure = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (secure) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const secure = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
  ];
  if (secure) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function getClientKey(req: Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = (fwd || req.ip || 'unknown').replace(/^::ffff:/, '');
  return ip;
}

export function checkRateLimit(bucketKey: string, maxAttempts = MAX_LOGIN_ATTEMPTS): {
  locked: boolean;
  retryAfter: number;
} {
  const now = Date.now();
  const rec = attemptBuckets.get(bucketKey);
  if (!rec) return { locked: false, retryAfter: 0 };
  if (rec.lockedUntil > now) {
    return { locked: true, retryAfter: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000)) };
  }
  if (now - rec.firstAt > LOGIN_WINDOW_MS) {
    attemptBuckets.delete(bucketKey);
    return { locked: false, retryAfter: 0 };
  }
  if (rec.count >= maxAttempts) {
    rec.lockedUntil = now + LOGIN_LOCK_MS;
    return { locked: true, retryAfter: Math.ceil(LOGIN_LOCK_MS / 1000) };
  }
  return { locked: false, retryAfter: 0 };
}

export function recordFailedAttempt(bucketKey: string, maxAttempts = MAX_LOGIN_ATTEMPTS): {
  locked: boolean;
  retryAfter: number;
} {
  const now = Date.now();
  const rec = attemptBuckets.get(bucketKey);
  if (!rec || now - rec.firstAt > LOGIN_WINDOW_MS) {
    attemptBuckets.set(bucketKey, { count: 1, firstAt: now, lockedUntil: 0 });
    return { locked: false, retryAfter: 0 };
  }
  rec.count += 1;
  if (rec.count >= maxAttempts) {
    rec.lockedUntil = now + LOGIN_LOCK_MS;
    return { locked: true, retryAfter: Math.ceil(LOGIN_LOCK_MS / 1000) };
  }
  return { locked: false, retryAfter: 0 };
}

export function clearFailedAttempts(bucketKey: string): void {
  attemptBuckets.delete(bucketKey);
}
