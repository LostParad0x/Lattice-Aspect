import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

export function newId(prefix: string): string {
  const bytes = randomBytes(10);
  let out = '';
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  const ts = Date.now().toString(32);
  return `${prefix}_${ts}${out}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
