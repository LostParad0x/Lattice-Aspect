import fs from 'node:fs';
import path from 'node:path';
import { createPublicKey, verify } from 'node:crypto';
import { RELEASE_VERSION, newerVersion } from '../../shared/release-version.js';
import type { UpdateStatus } from '../../shared/release-update.js';
import { writeJsonAtomic } from '../store.js';

/** Production trust is built in. No key, address or alternate channel comes from an update response or user profile. */
export const RELEASE_SOURCE: ReleaseSource = {
  address: 'https://latticeaspect.com/updates/latest.json',
  // The public half only (scripts/release-feed.mjs, 2026-12-27). During a change of key the next one stands beside it.
  keys: ['-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAkX9sC9RtKLyqgN2+zEKCb6Eg0eDXq1YFoaM20pjrPGs=\n-----END PUBLIC KEY-----\n'],
};
export interface ReleaseSource { address: string; keys: readonly string[] }
export interface ReleaseOptions { version: string; dataDir: string; enabled: boolean; source?: ReleaseSource }
export interface ReleaseEntry {
  version: string;
  channel: 'beta' | 'stable';
  url: string;
  setupUrl: string;
  sha256: string;
  size: number;
  notes: string;
  published: string;
  signature: string;
}

/** Bind the displayed text and destinations as well as the artifact. Canonical JSON tuple, UTF-8, no final newline. */
export function releaseSignedText(f: Omit<ReleaseEntry, 'signature'>): string {
  return JSON.stringify(['lattice-aspect-update/1', f.version, f.channel, f.sha256, f.url, f.setupUrl, f.size, f.published, f.notes]);
}

const LIMIT = 64 * 1024;
const DAY = 86_400_000;
const malformed = 'The update file has an invalid format.';
const unsigned = 'The update signature could not be verified.';
const offline = 'The update service could not be reached. Check your connection and try again.';
const refused = 'The update service did not return a usable response.';
const failures = new Set([malformed, unsigned, offline, refused]);
class CheckError extends Error {}
function secureAddress(s: unknown): s is string {
  if (typeof s !== 'string' || s.length > 2048 || !/^https:\/\//.test(s) || /[\s\\]/.test(s)) return false;
  try { const url = new URL(s); return !!url.hostname && !url.username && !url.password && !url.hash; }
  catch { return false; }
}

function verified(value: unknown, keys: readonly string[]): ReleaseEntry {
  const f = value as Partial<ReleaseEntry> | null;
  if (!f || typeof f !== 'object' || typeof f.version !== 'string' || !RELEASE_VERSION.test(f.version)
    || f.channel !== (f.version.includes('-beta.') ? 'beta' : 'stable') || !secureAddress(f.url) || !secureAddress(f.setupUrl)
    || typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256) || typeof f.size !== 'number' || !Number.isSafeInteger(f.size) || f.size <= 0
    || typeof f.published !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(f.published) || !Number.isFinite(Date.parse(f.published))
    || typeof f.notes !== 'string' || f.notes.length > 16_384 || typeof f.signature !== 'string') throw new CheckError(malformed);
  const entry = f as ReleaseEntry;
  const sig = Buffer.from(entry.signature, 'base64');
  if (sig.length !== 64 || sig.toString('base64') !== entry.signature || !keys.some(pem => {
    try {
      const key = createPublicKey(pem);
      return key.asymmetricKeyType === 'ed25519' && verify(null, Buffer.from(releaseSignedText(entry)), key, sig);
    } catch { return false; }
  })) throw new CheckError(unsigned);
  return entry;
}

/** Count decoded bytes even when the server omits Content-Length or compresses the response. */
async function readSmall(res: Response): Promise<unknown> {
  if (!res.ok || !res.body || res.redirected || Number(res.headers.get('content-length')) > LIMIT) {
    await res.body?.cancel().catch(() => {});
    throw new CheckError(refused);
  }
  const reader = res.body.getReader(), chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > LIMIT) { await reader.cancel().catch(() => {}); throw new CheckError(refused); }
      chunks.push(Buffer.from(next.value));
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new CheckError(malformed); }
}

interface SavedCheck { checkedAt: string; error?: string; entry?: ReleaseEntry }

/** A release check is informational. It never retrieves setupUrl and never hands it to a renderer. */
export class ReleaseChecker {
  private readonly source: ReleaseSource;
  private readonly file: string;
  private enabled: boolean;
  private active?: { abort: AbortController; result: Promise<UpdateStatus> };
  private last?: SavedCheck;

  constructor(private options: ReleaseOptions, private fetcher: typeof fetch = fetch, private now: () => number = Date.now) {
    this.enabled = options.enabled;
    this.source = options.source ?? RELEASE_SOURCE;
    this.file = path.join(options.dataDir, 'release-check.json');
    try {
      const stat = fs.lstatSync(this.file);
      if (!stat.isFile() || stat.size > LIMIT * 2) return;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as SavedCheck;
      if (typeof raw.checkedAt !== 'string' || !this.recent(raw.checkedAt)) return;
      const checkedAt = new Date(Date.parse(raw.checkedAt)).toISOString();
      // Re-verify the stored signature with this installation's keys on every new process.
      this.last = raw.error && failures.has(raw.error) ? { checkedAt, error: raw.error } : { checkedAt, entry: verified(raw.entry, this.source.keys) };
    } catch { /* first check, damaged cache or a different signing key */ }
  }

  private recent(when: string) {
    const age = this.now() - Date.parse(when);
    return age >= 0 && age < DAY;
  }

  setEnabled(on: boolean) {
    this.enabled = on;
    if (!on) {
      this.active?.abort.abort();
      this.active = undefined;
    }
  }

  private view(saved?: SavedCheck): UpdateStatus {
    const current = this.options.version;
    const sourceConfigured = RELEASE_VERSION.test(current) && this.source.keys.length > 0 && !!secureAddress(this.source.address);
    const base: UpdateStatus = { shared: false, release: true, enabled: sourceConfigured && this.enabled, sourceConfigured, current, available: false };
    if (!this.enabled) return { ...base, message: 'Update checks are off.' };
    if (!sourceConfigured) {
      return { ...base, message: 'Update checks are not configured for this build.' };
    }
    if (!saved) return base;
    base.checkedAt = saved.checkedAt;
    if (!saved.entry) return { ...base, error: saved.error };
    const e = saved.entry;
    if (e.channel === 'beta' && !current.includes('-beta.')) return { ...base, message: 'Only a beta is available. This installation follows stable releases.' };
    if (!newerVersion(e.version, current)) return { ...base, message: e.version === current ? 'You have the latest version.' : 'The published version is older than this installation.' };
    return { ...base, available: true, latest: e.version, notes: e.notes, downloadPage: e.url };
  }

  async status(force = false): Promise<UpdateStatus> {
    const initial = this.view();
    if (initial.message) return initial;
    if (this.active) return this.active.result;
    if (!force && this.last && this.recent(this.last.checkedAt)) return this.view(this.last);
    const abort = new AbortController();
    const result = this.check(abort.signal);
    this.active = { abort, result };
    try { return await result; }
    finally { if (this.active?.abort === abort) this.active = undefined; }
  }

  private async check(signal: AbortSignal): Promise<UpdateStatus> {
    const checkedAt = new Date(this.now()).toISOString();
    let saved: SavedCheck;
    try {
      const response = await this.fetcher(this.source.address, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
      });
      saved = { checkedAt, entry: verified(await readSmall(response), this.source.keys) };
    } catch (err) {
      saved = { checkedAt, error: err instanceof CheckError ? err.message : offline };
    }
    if (signal.aborted || !this.enabled) return this.view();
    this.last = saved;
    try { writeJsonAtomic(this.file, saved); } catch { /* a read-only cache must never stop the app */ }
    return this.view(saved);
  }
}
