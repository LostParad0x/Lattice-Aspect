/**
 * Structured logs, one JSON object per line on stdout, with redaction applied to every line before it is written.
 *
 * The service handles three kinds of value that must never reach a log: signing and TURN secrets, service grant tokens,
 * and rendezvous records (their handles, which are capabilities, and their blobs). Redaction works in three layers so
 * that one mistake in a call site is not enough to leak:
 *   1. a field whose name says it holds a secret (token, secret, grant, authorization, credential, blob, password, key)
 *      is replaced whole;
 *   2. a field named `handle` keeps only its first four characters;
 *   3. the finished line is scanned for every secret value the service was configured with and for anything shaped like
 *      a grant token, and each is replaced.
 */

export type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Fields = Record<string, unknown>;
export interface Logger {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
  /** Adds a value that must never appear in a line, such as a secret read from configuration. */
  addSecret(value: string): void;
}

const SECRET_KEY = /token|secret|grant(?!Id)|authori[sz]ation|credential|blob|password|passphrase|private|^key$|Key$/i;
/** A service grant token (src/grants.ts): its prefix and two base64url parts. */
const TOKEN_SHAPE = /lsg1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const REDACTED = '[redacted]';

/** A handle shortened to what an operator needs to tell two apart in a log, which is not enough to use it. */
export const shortHandle = (handle: string) => `${handle.slice(0, 4)}…`;
/** A peer id shortened the same way: enough to follow one peer through a log, not the whole identity. */
export const shortPeer = (peer: { toString(): string } | string) => { const s = String(peer); return `…${s.slice(-6)}`; };

function scrub(value: unknown, key: string, depth: number): unknown {
  if (key && SECRET_KEY.test(key)) return REDACTED;
  if (key === 'handle' && typeof value === 'string') return shortHandle(value);
  if (value instanceof Error) return { name: value.name, message: value.message, ...(typeof (value as NodeJS.ErrnoException).code === 'string' ? { code: (value as NodeJS.ErrnoException).code } : {}) };
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return depth > 4 ? '[deep]' : value.slice(0, 50).map((v) => scrub(v, '', depth + 1));
  if (value && typeof value === 'object') {
    if (depth > 4) return '[deep]';
    const out: Fields = {};
    for (const [k, v] of Object.entries(value as Fields)) out[k] = scrub(v, k, depth + 1);
    return out;
  }
  return value;
}

export interface LoggerOptions { level?: Level; write?: (line: string) => void; now?: () => number }

export function createLogger(opts: LoggerOptions = {}): Logger {
  const min = ORDER[opts.level ?? 'info'];
  const write = opts.write ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  const now = opts.now ?? Date.now;
  const secrets: string[] = [];
  const emit = (level: Level, msg: string, fields?: Fields) => {
    if (ORDER[level] < min) return;
    const body = scrub(fields ?? {}, '', 0) as Fields;
    let line = JSON.stringify({ t: new Date(now()).toISOString(), level, msg, ...body });
    line = line.replace(TOKEN_SHAPE, REDACTED);
    for (const s of secrets) if (line.includes(s)) line = line.split(s).join(REDACTED);
    write(line);
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    // short values would turn ordinary words into [redacted]; every real secret here is far longer
    addSecret: (value) => { if (value && value.length >= 8 && !secrets.includes(value)) secrets.push(value); },
  };
}

/** A logger that writes nowhere, for code paths that take one optionally. */
export const silentLogger = (): Logger => createLogger({ write: () => {} });
