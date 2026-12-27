import fs from 'node:fs';
import path from 'node:path';
import { SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';
import { writeFileDurable } from '../../lib/durable-write.js';

/**
 * The engine's list of the shared projects it holds and whether each is to be open (Shared projects package 2D):
 * `<data folder>/collab/binding/projects.json`. It says what to reopen when the engine starts; each project's own
 * database says what the project is (stores.ts, the binding record), and wins where the two differ. Written whole and
 * durably (a temporary file, flushed, then renamed over the old), so a crash leaves the old list or the new one.
 *
 * Since the fix pass it also says when a replica's attempt or access ended for good (`ended`, so the page can show why and
 * the person can forget it), and when a creation is in progress (`creating`, completed or undone at the next start).
 */

export const REGISTRY_FILE = path.join('binding', 'projects.json');
/** Projects one engine holds, open or not. */
export const MAX_REGISTERED = 256;

export interface RegistryEntry {
  projectId: string;
  role: 'host' | 'replica';
  /** Opened at start (shared or joined and not left, not ended). */
  active: boolean;
  /** A replica whose attempt or access ended for good: its state, the code and when. */
  ended?: { state: string; code: string | null; at: number } | null;
  /** A creation that has not finished: completed from the project's store, or undone, when the engine starts. */
  creating?: boolean;
  /**
   * The person chose to forget this copy (second fix pass): recorded before anything is closed or removed, so a crash or a
   * folder Windows will not let go of leaves a project that is never reopened, never listened for and never listed, whose
   * removal the next start (or the next forget) finishes.
   */
  forgetting?: boolean;
}

const CODE = /^[a-z0-9-]{1,48}$/;

export class ProjectRegistry {
  private entries: RegistryEntry[];
  readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, REGISTRY_FILE);
    this.entries = ProjectRegistry.read(this.file);
  }

  private static read(file: string): RegistryEntry[] {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
    const list = raw && typeof raw === 'object' && (raw as { version?: unknown }).version === 1 ? (raw as { projects?: unknown }).projects : null;
    if (!Array.isArray(list)) return [];
    const seen = new Set<string>();
    const out: RegistryEntry[] = [];
    for (const e of list.slice(0, MAX_REGISTERED)) {
      if (!e || typeof e !== 'object') continue;
      const { projectId, role, active, ended, creating, forgetting } = e as Record<string, unknown>;
      if (typeof projectId !== 'string' || !SHARED_PROJECT_ID_RE.test(projectId) || seen.has(projectId)) continue;
      if (role !== 'host' && role !== 'replica') continue;
      seen.add(projectId);
      const end = ended && typeof ended === 'object' ? ended as Record<string, unknown> : null;
      const endedOk = end && typeof end.state === 'string' && CODE.test(end.state) && (end.code === null || (typeof end.code === 'string' && CODE.test(end.code))) && Number.isSafeInteger(end.at)
        ? { state: end.state, code: end.code as string | null, at: end.at as number } : null;
      out.push({
        projectId, role, active: active === true && !endedOk && creating !== true && forgetting !== true, ended: endedOk,
        ...(creating === true ? { creating: true } : {}), ...(forgetting === true ? { forgetting: true } : {}),
      });
    }
    return out;
  }

  list(): RegistryEntry[] { return this.entries.map((e) => ({ ...e })); }
  get(projectId: string): RegistryEntry | undefined { const e = this.entries.find((x) => x.projectId === projectId); return e ? { ...e } : undefined; }
  get size(): number { return this.entries.length; }

  private write(next: RegistryEntry[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileDurable(this.file, `${JSON.stringify({ version: 1, projects: next }, null, 2)}\n`);
    this.entries = next;
  }

  /** Adds or updates one entry and writes the list. */
  put(entry: RegistryEntry): void {
    const next = this.entries.filter((e) => e.projectId !== entry.projectId);
    if (next.length >= MAX_REGISTERED) throw new Error(`An engine holds at most ${MAX_REGISTERED} shared projects.`);
    next.push({ ...entry });
    this.write(next);
  }

  /** An ended or forgetting entry is never made active again here: the binding refuses that first (second fix pass, item 7). */
  setActive(projectId: string, active: boolean): void {
    const e = this.get(projectId);
    if (!e || e.active === active || (active && (e.ended || e.forgetting))) return;
    this.put({ ...e, active });
  }

  /** The intent to forget, written before anything is closed or removed (second fix pass, item 3). */
  markForgetting(projectId: string): void {
    const e = this.get(projectId);
    if (e && !e.forgetting) this.put({ ...e, active: false, forgetting: true });
  }

  /** Records that a replica's attempt or access ended for good: not reopened, kept with its reason. */
  setEnded(projectId: string, ended: { state: string; code: string | null; at: number }): void {
    const e = this.get(projectId);
    if (e) this.put({ ...e, active: false, ended });
  }

  remove(projectId: string): void {
    if (this.entries.some((e) => e.projectId === projectId)) this.write(this.entries.filter((e) => e.projectId !== projectId));
  }
}
