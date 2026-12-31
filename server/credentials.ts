import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_KEY_FILE = path.resolve(process.cwd(), 'data', '.mcp-master.key');
const KEY_SALT = 'cowagent-mcp-credentials-v1';
const ENVELOPE_PREFIX = 'enc:v1:';

export interface CredentialCryptoOptions {
  secret?: string;
  keyFilePath?: string;
}

function deriveKeyFromSecret(secret: string): Buffer {
  return crypto.scryptSync(secret, KEY_SALT, 32);
}

export function resolveEncryptionKey(opts?: CredentialCryptoOptions): Buffer {
  const explicitSecret = (opts?.secret ?? process.env.MCP_CREDENTIALS_SECRET ?? '').trim();
  if (explicitSecret) {
    return deriveKeyFromSecret(explicitSecret);
  }

  const keyFilePath = opts?.keyFilePath || DEFAULT_KEY_FILE;
  try {
    if (fs.existsSync(keyFilePath)) {
      const hex = fs.readFileSync(keyFilePath, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        return Buffer.from(hex, 'hex');
      }
    }
  } catch {
    // Regenerate key below if unreadable
  }

  const generated = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(keyFilePath), { recursive: true });
  fs.writeFileSync(keyFilePath, generated.toString('hex') + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(keyFilePath, 0o600);
  } catch {
    // Ignore chmod failures on filesystems that disallow mode changes
  }
  return generated;
}

export function encryptSecret(plaintext: string, opts?: CredentialCryptoOptions): string {
  const raw = String(plaintext ?? '');
  if (!raw) return '';
  const key = resolveEncryptionKey(opts);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENVELOPE_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

export function decryptSecret(envelope: string, opts?: CredentialCryptoOptions): string {
  const raw = String(envelope || '').trim();
  if (!raw) return '';
  if (!raw.startsWith(ENVELOPE_PREFIX)) {
    return '';
  }
  const rest = raw.slice(ENVELOPE_PREFIX.length);
  const parts = rest.split(':');
  if (parts.length !== 3) return '';
  try {
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const ciphertext = Buffer.from(parts[2], 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return '';
    const key = resolveEncryptionKey(opts);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plain.toString('utf8');
  } catch {
    return '';
  }
}

export function maskSecret(secret: string): string {
  const trimmed = String(secret || '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= 6) return '••••••';
  return `••••${trimmed.slice(-4)}`;
}
