import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256Hex } from '../core/bytes.js';
import { writeFileDurable } from '../../lib/durable-write.js';

/**
 * The engine binding's record of idempotency keys (Shared projects package 2D, second fix pass, item 2):
 * `<data folder>/collab/binding/keys.json`, written whole and durably (a temporary file, flushed, then renamed over the
 * old), so a crash leaves the old record or the new one.
 *
 * Each key is kept with the op it was used for and a hash of that op's canonical body (the body without the key itself),
 * so the same key with another op or another body is told apart from a retry. A run is recorded as `started` before it
 * changes anything and as `done`, with what it answered, once it succeeded; a refused run is dropped (it may be asked
 * again). After a crash, a key found `started` was never recorded as finished: the binding answers it from the durable
 * truth where there is one (a command's own id in the outbox or the log) and as `in-doubt` where there is none, never by
 * running the work a second time.
 *
 * What is recorded as an answer holds no secret: an invitation's text and code are never written here (the engine keeps
 * them in memory only), so a finished invitation asked again after a restart is answered as in doubt.
 *
 * Bounded: at most `max` keys (the oldest go first) and each for `ttlMs`, the same window the service keeps its own.
 *
 * A keys.json that is there and cannot be read is moved aside and kept (third fix pass, item 4), never taken as empty: a
 * create or join that began before a crash would otherwise run a second time. `unreadable` says so, for the binding.
 */

export const KEYS_FILE = path.join('binding', 'keys.json');

export interface KeyRecord {
  key: string;
  op: string;
  hash: string;
  state: 'started' | 'done';
  at: number;
  /** The answer of a run that succeeded, without anything secret; null when it is not kept (an invitation's). */
  result: Record<string, unknown> | null;
  /** Something the run made that is not secret, kept to settle a doubt (an invitation's id). */
  ref: string | null;
}

const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const OP_RE = /^[a-z][a-z.]{1,40}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

/** The hash of an op's body without its key, so a retry matches and any other body does not. */
export function bodyHash(op: string, body: unknown): string {
  const rest: Record<string, unknown> = body && typeof body === 'object' && !Array.isArray(body) ? { ...(body as Record<string, unknown>) } : { value: body };
  delete rest.requestKey;
  let text: string;
  try { text = canonicalJson({ op, body: rest }); } catch { text = JSON.stringify({ op, body: rest }); }
  return sha256Hex(Buffer.from(text, 'utf8'));
}

/**
 * A keys.json that could not be read (third fix pass, item 4): not valid JSON, not this format, or a read that failed for
 * another reason than the file not being there. It is moved aside, never deleted, and what it held is unknown, so a keyed
 * create or join that began before may have done its work: the binding answers those `in-doubt` until it is settled.
 */
export interface UnreadableKeys {
  at: number;
  /** The file's new name beside the old, or null when it could not be moved (then this run never writes keys.json). */
  movedTo: string | null;
}

/** Renames an unreadable keys.json to `keys.json.unreadable-<time>` beside it (a number added if taken); null if it cannot. */
function moveAside(file: string, at: number): string | null {
  for (let n = 0; n < 10; n++) {
    const to = `${file}.unreadable-${at}${n ? `-${n}` : ''}`;
    if (fs.existsSync(to)) continue;
    try { fs.renameSync(file, to); return to; } catch { return null; }
  }
  return null;
}

export class KeyJournal {
  private records: KeyRecord[];
  readonly file: string | null;
  /** Set when keys.json was there and could not be read; see UnreadableKeys. */
  readonly unreadable: UnreadableKeys | null = null;
  private readonly max: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  /** False when an unreadable keys.json could not be moved aside: writing would replace it, so this run keeps keys in memory. */
  private readonly disk: boolean = true;

  /** `root` null keeps the record in memory only (an engine given no data folder holds no project anyway). */
  constructor(root: string | null, o: { max: number; ttlMs: number; now: () => number }) {
    this.file = root ? path.join(root, KEYS_FILE) : null;
    this.max = o.max;
    this.ttlMs = o.ttlMs;
    this.now = o.now;
    const read = this.file ? KeyJournal.read(this.file, o.max) : [];
    if (read === null) {
      const movedTo = moveAside(this.file!, o.now());
      this.unreadable = { at: o.now(), movedTo };
      this.disk = movedTo !== null;
      this.records = [];
    } else {
      this.records = read;
    }
  }

  /** The kept records, or null when the file is there and cannot be read as this format (never for a file that is absent). */
  private static read(file: string, max: number): KeyRecord[] | null {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null; }
    const list = raw && typeof raw === 'object' && (raw as { version?: unknown }).version === 1 ? (raw as { keys?: unknown }).keys : null;
    if (!Array.isArray(list)) return null;
    const out: KeyRecord[] = [];
    const seen = new Set<string>();
    for (const e of list.slice(-max)) {
      if (!e || typeof e !== 'object') continue;
      const r = e as Record<string, unknown>;
      if (typeof r.key !== 'string' || !KEY_RE.test(r.key) || seen.has(r.key)) continue;
      if (typeof r.op !== 'string' || !OP_RE.test(r.op) || typeof r.hash !== 'string' || !HASH_RE.test(r.hash)) continue;
      if ((r.state !== 'started' && r.state !== 'done') || !Number.isSafeInteger(r.at)) continue;
      const result = r.result && typeof r.result === 'object' && !Array.isArray(r.result) ? r.result as Record<string, unknown> : null;
      const ref = typeof r.ref === 'string' && r.ref.length <= 128 ? r.ref : null;
      seen.add(r.key);
      out.push({ key: r.key, op: r.op, hash: r.hash, state: r.state, at: r.at as number, result, ref });
    }
    return out;
  }

  private live(): KeyRecord[] {
    const now = this.now();
    return this.records.filter((r) => now - r.at <= this.ttlMs);
  }

  get(key: string): KeyRecord | undefined {
    const r = this.live().find((x) => x.key === key);
    return r ? { ...r } : undefined;
  }

  private write(next: KeyRecord[]): void {
    const kept = next.filter((r) => this.now() - r.at <= this.ttlMs).slice(-this.max);
    if (this.file && this.disk) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileDurable(this.file, `${JSON.stringify({ version: 1, keys: kept })}\n`);
    }
    this.records = kept;
  }

  /** Before the run changes anything. Throws when it cannot be written, and then the run must not start. */
  begin(key: string, op: string, hash: string, ref: string | null = null): void {
    this.write([...this.records.filter((r) => r.key !== key), { key, op, hash, state: 'started', at: this.now(), result: null, ref }]);
  }

  /** Once the run succeeded: what it answered (nothing secret) or null, and anything kept to settle a doubt. */
  finish(key: string, result: Record<string, unknown> | null, ref: string | null = null): void {
    const before = this.records.find((r) => r.key === key);
    if (!before) return;
    this.write([...this.records.filter((r) => r.key !== key), { ...before, state: 'done', result, ref: ref ?? before.ref }]);
  }

  /** A run that was refused: it may be asked again. */
  drop(key: string): void {
    if (this.records.some((r) => r.key === key)) this.write(this.records.filter((r) => r.key !== key));
  }
}
