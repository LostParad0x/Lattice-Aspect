import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { coded } from '../../lib/http.js';
import { SecretStore } from '../../lib/secret-store.js';
import type { SecretProtector } from '../../lib/dpapi.js';
import { writeJsonAtomic } from '../../store.js';
import { CALL_LIMITS, DEFAULT_STUN, iceUrlProblem, type CallEventEntry, type CallEventsAnswer, type CallSettingsView } from '../../../shared/collab/call.js';
import type { CollabEvent } from '../../../shared/collab/ipc.js';
import type { CollabService } from '../service.js';

/**
 * The service side of the shared call (package 6A): this device's call settings, its TURN secret, and the events its page
 * reads.
 *
 * - Settings (`collab/call-settings.json`): the STUN servers, this device's own TURN server's addresses, how long the
 *   credentials it issues last, and whether it offers that server to the members of projects it hosts. Nothing is
 *   contacted for a call unless a server is named here.
 * - The TURN shared secret is kept with the app's secret store (DPAPI for this Windows sign-in, its own file and entropy
 *   label), returned by no route and written to no log. It goes to this device's own engine, which makes short-lived
 *   credentials from it (call/turn.ts) and sends a member only those.
 * - Events: the engine's `call-change`, `call-signal`, `call-left` and `call-utterance` for each project are kept in a
 *   short numbered list (CALL_LIMITS.eventsKept); the page reads it by long poll (`GET call/events`). Signals go only to the
 *   page that joined (its page id); another page that joins later takes the call over, and the first is told it was
 *   replaced, so two windows never answer the same offer. A `call-change` also becomes the live message for the project,
 *   so a page that is not in the call sees a call start.
 */

export interface CallSideOptions {
  /** Tests: the stand-in for DPAPI. */
  protector?: SecretProtector;
  /** How long a poll waits for an event (20 s). */
  waitMs?: number;
}

interface Settings { stunUrls: string[]; turnUrls: string[]; ttlSeconds: number; offerToMembers: boolean }
const DEFAULTS: Settings = { stunUrls: [...DEFAULT_STUN], turnUrls: [], ttlSeconds: CALL_LIMITS.turnTtlDefault, offerToMembers: false };
export const CALL_SETTINGS_FILE = 'collab/call-settings.json';
export const CALL_SECRET_FILE = 'collab/call-turn-secret.json';
const CALL_SECRET_ENTROPY = 'agentic-os-collab-call-turn';

interface Queue { seq: number; floor: number; entries: CallEventEntry[]; waiters: Set<() => void>; owner: string | null }

type CallEvent = Extract<CollabEvent, { event: 'call-change' | 'call-signal' | 'call-left' | 'call-utterance' }>;

export class CallSide {
  private readonly queues = new Map<string, Queue>();
  private secretStore?: SecretStore;
  private readonly offs: Array<() => void> = [];

  constructor(private readonly s: CollabService, private readonly dataDir: string, private readonly o: CallSideOptions = {}) {
    const keep = (e: CallEvent) => this.push(e);
    this.offs.push(s.supervisor.on('call-change', (e) => { keep(e); s.feed.change('project', e.projectId); }));
    this.offs.push(s.supervisor.on('call-signal', keep));
    this.offs.push(s.supervisor.on('call-left', keep));
    this.offs.push(s.supervisor.on('call-utterance', keep));
    // a started (or restarted) engine holds no settings: they are sent again, so a host can serve its members' TURN. The
    // engine's own `ready` comes before the service's hello, so the first heartbeat of each run is what says it is time
    this.offs.push(s.supervisor.on('heartbeat', () => { void this.ensureConfigured(); }));
    void this.ensureConfigured();
  }

  /** The engine run the settings were last sent to (its ready time), so each new run gets them once. */
  private configuredFor: string | null = null;

  /** Sends the settings to the engine when it is ready and has not had them in this run of it. */
  async ensureConfigured(): Promise<void> {
    const st = this.s.supervisor.status();
    if (st.state !== 'ready' || !st.readyAt || st.readyAt === this.configuredFor) return;
    // with nothing saved, the engine's own defaults are the settings (no server): nothing to send
    if (!fs.existsSync(this.file())) { this.configuredFor = st.readyAt; return; }
    if (await this.configure()) this.configuredFor = st.readyAt;
  }

  // ---------------------------------------------------------------- settings and the secret

  private file(): string { return path.join(this.dataDir, CALL_SETTINGS_FILE); }

  settings(): Settings {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as Partial<Settings>;
      const list = (v: unknown, want: 'stun' | 'turn') => (Array.isArray(v) ? v.filter((u): u is string => typeof u === 'string' && !iceUrlProblem(u, want)).slice(0, CALL_LIMITS.servers) : []);
      const ttl = Number(raw.ttlSeconds);
      return {
        stunUrls: list(raw.stunUrls, 'stun'), turnUrls: list(raw.turnUrls, 'turn'),
        ttlSeconds: Number.isInteger(ttl) && ttl >= CALL_LIMITS.turnTtlMin && ttl <= CALL_LIMITS.turnTtlMax ? ttl : CALL_LIMITS.turnTtlDefault,
        offerToMembers: raw.offerToMembers === true,
      };
    } catch { return { ...DEFAULTS }; }
  }

  private secret(): SecretStore {
    this.secretStore ??= new SecretStore(this.dataDir, {
      file: CALL_SECRET_FILE, entropy: CALL_SECRET_ENTROPY, label: 'The TURN server\'s shared secret',
      ...(this.o.protector ? { protector: this.o.protector } : {}),
      validate: (v) => (/^[\x21-\x7e]{16,512}$/.test(v) ? undefined : 'A shared secret is 16 to 512 printable characters with no spaces.'),
    });
    return this.secretStore;
  }

  private hasSecretFile(): boolean { return fs.existsSync(path.join(this.dataDir, CALL_SECRET_FILE)); }

  view(): CallSettingsView {
    const set = this.settings();
    if (!this.secretStore && !this.hasSecretFile()) return { ...set, secret: 'not set', note: null };
    const v = this.secret().view();
    return { ...set, secret: v.state === 'saved' ? 'set' : v.state === 'none' ? 'not set' : v.state, note: v.note ?? null };
  }

  /** Saves the settings (each address checked), then sends them to the engine. Returns what is saved, never the secret. */
  async save(next: Settings): Promise<CallSettingsView> {
    const problems = [...next.stunUrls.map((u) => iceUrlProblem(u, 'stun')), ...next.turnUrls.map((u) => iceUrlProblem(u, 'turn'))].filter((p): p is string => !!p);
    if (problems.length) throw coded(problems[0]!, 'BAD_REQUEST');
    writeJsonAtomic(this.file(), { version: 1, stunUrls: next.stunUrls, turnUrls: next.turnUrls, ttlSeconds: next.ttlSeconds, offerToMembers: next.offerToMembers });
    await this.configure();
    return this.view();
  }

  /** Keeps the shared secret with the secret store, or removes it (null). Answered only as set or not set. */
  async setSecret(secret: string | null): Promise<CallSettingsView> {
    if (secret === null) { if (this.secretStore || this.hasSecretFile()) this.secret().clear(); }
    else await this.secret().save(secret);
    await this.configure();
    return this.view();
  }

  /** Sends this device's settings to its engine; a stopped engine gets them when it is next ready. */
  async configure(): Promise<boolean> {
    const set = this.settings();
    let secret: string | null = null;
    if (set.turnUrls.length && this.hasSecretFile()) { try { secret = (await this.secret().get()) ?? null; } catch { secret = null; } }
    try {
      const r = await this.s.supervisor.request('call.configure', {
        stun: set.stunUrls,
        turn: secret && set.turnUrls.length ? { urls: set.turnUrls, secret, ttlSeconds: set.ttlSeconds } : null,
        offer: set.offerToMembers,
      });
      return r.ok === true;
    } catch { return false; }
  }

  // ---------------------------------------------------------------- the page's events

  private queue(projectId: string): Queue {
    let q = this.queues.get(projectId);
    if (!q) {
      q = { seq: 0, floor: 0, entries: [], waiters: new Set(), owner: null };
      this.queues.set(projectId, q);
      if (this.queues.size > 256) this.queues.delete(this.queues.keys().next().value!);
    }
    return q;
  }

  private push(e: CallEvent): void {
    const q = this.queue(e.projectId);
    const seq = ++q.seq;
    const { kind: _k, projectId: _p, ...rest } = e;
    q.entries.push({ seq, ...rest } as CallEventEntry);
    while (q.entries.length > CALL_LIMITS.eventsKept) { q.entries.shift(); q.floor = q.entries[0]?.seq ?? seq; }
    for (const wake of [...q.waiters]) wake();
  }

  /** A new page id for the page that joins, which then holds the call's signals for this device. */
  claim(projectId: string): string {
    const page = `pg_${randomBytes(16).toString('hex')}`;
    this.queue(projectId).owner = page;
    return page;
  }

  /** Whether the page holds the call for this device now. */
  owns(projectId: string, page: string): boolean {
    return this.queue(projectId).owner === page;
  }

  release(projectId: string, page: string): void {
    const q = this.queue(projectId);
    if (q.owner === page) q.owner = null;
  }

  /** The events after `after`, waiting up to the poll's time for one; `replaced` when another page holds the call. */
  async events(projectId: string, page: string | null, after: number, signal?: AbortSignal): Promise<CallEventsAnswer> {
    const q = this.queue(projectId);
    const read = (): CallEventsAnswer => {
      const replaced = page !== null && q.owner !== page;
      // a page that is not in the call (or was replaced) reads only the roster hints, never another page's signals
      const entries = q.entries.filter((x) => x.seq > after && (page !== null && !replaced ? true : x.event === 'call-change'));
      return { events: entries, next: q.seq, resync: after > 0 && after < q.floor - 1, replaced };
    };
    let now = read();
    if (now.events.length || now.replaced || signal?.aborted) return now;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); q.waiters.delete(done); signal?.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, this.o.waitMs ?? 20_000);
      timer.unref?.();
      q.waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
    now = read();
    return now;
  }

  close(): void {
    for (const off of this.offs.splice(0)) off();
    for (const q of this.queues.values()) for (const wake of [...q.waiters]) wake();
  }
}

const sides = new WeakMap<CollabService, CallSide>();
const pending = new WeakMap<CollabService, CallSideOptions>();

/** The call's service side for this collaboration service, made the first time a call route or the module's start asks. */
export function callSideOf(s: CollabService, dataDir: string): CallSide {
  let side = sides.get(s);
  if (!side) { side = new CallSide(s, dataDir, pending.get(s) ?? {}); sides.set(s, side); }
  return side;
}

/** Tests: options for the side made next for this service (a stand-in for DPAPI, a short poll). */
export function callSideOptions(s: CollabService, o: CallSideOptions): void {
  pending.set(s, o);
}
