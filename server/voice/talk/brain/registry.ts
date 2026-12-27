import path from 'node:path';
import { coded } from '../../../lib/http.js';
import { resolveBinary, resolveBinaryAsync, type ResolvedBinary } from '../../../providers/common.js';
import { RUNTIME_NAME } from '../../../../shared/identity.js';
import type { Backend, RuntimeModel } from '../../../../shared/unified.js';
import type { BrainContext, BrainLocated, BrainRuntime, VoiceBrain } from '../types.js';
import { codexBrainRuntime } from './codex.js';
import { claudeBrainRuntime } from './claude.js';
import { localBrainRuntime } from './local.js';

/**
 * The runtimes that can be a call's brain (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package F1), keyed by runtime id.
 * Callers ask this registry, never a runtime's file: what is missing on this PC for a runtime (locate, in plain words),
 * and a new brain for a call (create). A runtime that is not registered is said to be not available yet, so Gemini, Grok
 * or Cursor can be added later as one more entry in BRAIN_RUNTIMES, with no caller changed. Local was added that way on
 * 2026-11-23 (brain/local.ts); it is the one runtime that reads the BrainContext callers pass.
 */
export interface BrainRegistry {
  /** Every registered runtime, in the order listed. */
  list(): readonly BrainRuntime[];
  get(id: string): BrainRuntime | undefined;
  /**
   * What is missing on this PC for a brain of this runtime; empty when it can start. Never runs a PATH lookup on the
   * service's thread: a program's name is answered from the last lookup (looked up again in the background once a minute
   * old), and until the first lookup has finished it is said to be still looked for. `c`: the call's brain settings and
   * the Local models list, which the local brain reads (the CLI brains ignore it).
   */
  locate(id: string, env?: NodeJS.ProcessEnv, c?: BrainContext): BrainLocated;
  /** The same, after a fresh lookup of each program the runtime names (off the service's thread): for a check or a start. */
  locateAsync(id: string, env?: NodeJS.ProcessEnv, c?: BrainContext): Promise<BrainLocated>;
  /** A new, unstarted brain for one call. Refuses a runtime that is not registered. */
  create(id: string, c?: BrainContext): VoiceBrain;
  /**
   * Every model the runtime's CLI lists for the person's own sign-in, for the settings' model picker (2026-12-25). It is
   * asked the way a call starts it, so it needs no account choice in New agent, and a list is kept a minute: opening the
   * settings twice starts one program. One that failed is asked again. Refuses a runtime that lists none this way.
   */
  models(id: string): Promise<RuntimeModel[]>;
}

const runtimeName = (id: string) => (id === 'local' ? 'Local model' : (RUNTIME_NAME as Record<string, string>)[id] ?? (id.slice(0, 40) || 'That runtime'));
const notAvailable = (id: string) => id === 'cursor' ? runtimeName(id) : `${runtimeName(id)} cannot be a voice call's brain yet.`;

/** How long a program's PATH lookup answers for before it is looked up again. */
const LOOKUP_MS = 60_000;
/** How long a runtime's model list answers for before its CLI is asked again. */
const MODELS_MS = 60_000;

export interface BrainRegistryOptions {
  /** A program's PATH lookup, off the service's thread (resolveBinaryAsync: where.exe, bounded and owned). */
  lookUp?: (name: string) => Promise<ResolvedBinary | undefined>;
  now?: () => number;
}

export function brainRegistry(runtimes: readonly BrainRuntime[], opts: BrainRegistryOptions = {}): BrainRegistry {
  const byId = new Map<Backend, BrainRuntime>();
  for (const r of runtimes) {
    if (byId.has(r.id)) throw new Error(`Two voice brains are registered for ${r.id}.`);
    byId.set(r.id, r);
  }
  const get = (id: string) => byId.get(id as Backend);
  const lookUp = opts.lookUp ?? resolveBinaryAsync, now = opts.now ?? Date.now;
  // each program name's last answer; `at` 0 until its first lookup has finished
  const found = new Map<string, { at: number; bin?: ResolvedBinary; pending?: Promise<void> }>();
  const look = (name: string): Promise<void> => {
    const entry = found.get(name) ?? { at: 0 };
    found.set(name, entry);
    entry.pending ??= lookUp(name).catch(() => undefined).then((bin) => { entry.bin = bin; entry.at = now(); entry.pending = undefined; });
    return entry.pending;
  };
  // `wait` collects the lookups the answer depends on: names never looked up, and (fresh) names whose answer is old
  const finder = (wait?: Set<Promise<void>>, fresh = false) => (name: string): ResolvedBinary | undefined => {
    if (path.isAbsolute(name)) return resolveBinary(name); // a file check, no PATH lookup
    const entry = found.get(name);
    const stale = !entry?.at || now() - entry.at > LOOKUP_MS;
    if (stale) { const p = look(name); if (!entry?.at || fresh) wait?.add(p); }
    if (!entry?.at) return { path: '', needsShell: false, unavailableReason: `Lattice Aspect is still looking for ${name} on this PC. Check again in a moment.` };
    return entry.bin;
  };
  const lists = new Map<string, { at: number; rows: Promise<RuntimeModel[]> }>();
  const failed = (id: string, error: unknown): BrainLocated => ({ missing: [`${runtimeName(id)} could not be checked on this PC (${(error as Error).message}).`] });
  const answer = (id: string, r: BrainRuntime, env: NodeJS.ProcessEnv, find: (name: string) => ResolvedBinary | undefined, c?: BrainContext): BrainLocated => {
    try { const got = r.locate(env, find, c); return { missing: [...got.missing], ...(got.needs ? { needs: got.needs } : {}) }; } catch (error) { return failed(id, error); }
  };
  return {
    list: () => [...byId.values()],
    get,
    locate(id, env = process.env, c) {
      const r = get(id);
      if (!r) return { missing: [notAvailable(id)] };
      return answer(id, r, env, finder(), c);
    },
    async locateAsync(id, env = process.env, c) {
      const r = get(id);
      if (!r) return { missing: [notAvailable(id)] };
      // a runtime that reads a server (the local brain) reads it afresh itself
      if (r.locateAsync) { try { const got = await r.locateAsync(env, c); return { missing: [...got.missing], ...(got.needs ? { needs: got.needs } : {}) }; } catch (error) { return failed(id, error); } }
      const wait = new Set<Promise<void>>();
      const first = answer(id, r, env, finder(wait, true), c);
      if (!wait.size) return first;
      await Promise.all(wait);
      return answer(id, r, env, finder(), c);
    },
    create(id, c) {
      const r = get(id);
      if (!r) throw coded(notAvailable(id), 'UNAVAILABLE');
      return r.create(c);
    },
    models(id) {
      const r = get(id);
      if (!r?.models) return Promise.reject(coded(r ? `${runtimeName(id)} lists no models this way.` : notAvailable(id), 'UNAVAILABLE'));
      const kept = lists.get(id);
      if (kept && now() - kept.at < MODELS_MS) return kept.rows;
      const entry = { at: now(), rows: r.models() };
      lists.set(id, entry);
      // a list that failed, or that named nothing, is not kept
      void entry.rows.then((rows) => rows.length > 0, () => false).then((good) => { if (!good && lists.get(id) === entry) lists.delete(id); });
      return entry.rows;
    },
  };
}

/** One line per runtime. */
export const BRAIN_RUNTIMES: readonly BrainRuntime[] = [
  codexBrainRuntime(),
  claudeBrainRuntime(),
  localBrainRuntime(),
];

/** The service's registry. */
export const brains: BrainRegistry = brainRegistry(BRAIN_RUNTIMES);
