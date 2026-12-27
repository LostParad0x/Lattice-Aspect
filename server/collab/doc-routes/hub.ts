import type { AppContext } from '../../app.js';
import type { CollabService } from '../service.js';
import type { DocLiveEngine } from './socket.js';

/**
 * The service side of shared documents' engine events (package 4E), one per service. The supervisor takes at most 16
 * listeners per event, so the editor sockets do not each listen: this hub listens once to `doc-changed` and hands each
 * open socket the hints for its own document. A record change, a document gone, a draft kept and a bridge's new state
 * become the existing live message (`{ type: 'collab', k: 'project', p }`: the page reads the project's document routes
 * again); a text or sync change does not, since every open editor hears it on its own socket and a list re-read per
 * keystroke would be waste.
 *
 * It also remembers which folder this service bridged to each project (memory only, never a path from the engine): the
 * engine keeps no attachment across its own restart (4C.md, "Where the bridge runs"), so after a restart the hub attaches
 * the same folder again once the project is open, and the bridge's route can say which folder it was.
 */

export type DocHint = 'text' | 'record' | 'gone' | 'sync';

/** Sockets one service may have listening for hints, in all (each open editor is one). */
const MAX_LISTENERS = 256;

export class DocHub {
  private readonly s: CollabService;
  private readonly listeners = new Map<string, Set<(why: DocHint) => void>>();
  private size = 0;
  private readonly roots = new Map<string, string>();
  /** Projects whose folder this engine run has been given (cleared when the engine changes). */
  private readonly attachedNow = new Set<string>();
  private readonly attaching = new Set<string>();

  constructor(s: CollabService) {
    this.s = s;
  }

  /** Hints for one document while `fn` is listening; null when as many sockets as allowed already listen. */
  listen(projectId: string, docId: string, fn: (why: DocHint) => void): (() => void) | null {
    if (this.size >= MAX_LISTENERS) return null;
    const key = `${projectId}:${docId}`;
    let set = this.listeners.get(key);
    if (!set) { set = new Set(); this.listeners.set(key, set); }
    set.add(fn);
    this.size++;
    return () => {
      if (!set!.delete(fn)) return;
      this.size--;
      if (!set!.size) this.listeners.delete(key);
    };
  }

  get listening(): number { return this.size; }

  hint(projectId: string, docId: string, why: DocHint): void {
    for (const fn of [...(this.listeners.get(`${projectId}:${docId}`) ?? [])]) { try { fn(why); } catch { /* one socket's problem */ } }
  }

  remember(projectId: string, root: string): void { this.roots.set(projectId, root); this.attachedNow.add(projectId); }
  forget(projectId: string): void { this.roots.delete(projectId); this.attachedNow.delete(projectId); }
  rootOf(projectId: string): string | null { return this.roots.get(projectId) ?? null; }

  engineChanged(): void { this.attachedNow.clear(); }

  /** After an engine restart, the folder this service bridged is attached again once the project is open there. */
  async reattach(projectId: string): Promise<void> {
    const root = this.roots.get(projectId);
    if (!root || this.attachedNow.has(projectId) || this.attaching.has(projectId)) return;
    this.attaching.add(projectId);
    try {
      const r = await this.s.supervisor.request('doc.bridge.attach', { projectId: projectId as never, root }) as { ok: boolean; code?: string };
      if (r.ok || r.code === 'root-taken') this.attachedNow.add(projectId);
    } catch { /* the engine is not ready yet; the next open tries again */ }
    finally { this.attaching.delete(projectId); }
  }
}

const hubs = new WeakMap<CollabService, DocHub>();

export function docHub(s: CollabService): DocHub {
  let h = hubs.get(s);
  if (!h) { h = new DocHub(s); hubs.set(s, h); }
  return h;
}

/** What a document socket asks of the engine (socket.ts DocLiveEngine), while the collaboration module is on. */
export function liveEngine(ctx: AppContext): DocLiveEngine | undefined {
  const s = ctx.modules.on('collaboration') ? ctx.collab : undefined;
  if (!s) return undefined;
  attachDocuments(ctx);
  const hub = docHub(s);
  return { request: (op, body) => s.supervisor.request(op, body), listen: (projectId, docId, fn) => hub.listen(projectId, docId, fn) };
}

const attached = new WeakSet<CollabService>();

/** Follows the engine's document events for this service, once (the module's start, or a document route's first call). */
export function attachDocuments(ctx: AppContext): void {
  const s = ctx.collab;
  if (!s || attached.has(s)) return;
  attached.add(s);
  const hub = docHub(s);
  s.supervisor.on('doc-changed', (e) => {
    hub.hint(e.projectId, e.docId, e.why);
    if (e.why === 'record' || e.why === 'gone') s.feed.change('project', e.projectId);
  });
  s.supervisor.on('doc-draft', (e) => { hub.hint(e.projectId, e.docId, 'sync'); s.feed.change('project', e.projectId); });
  s.supervisor.on('bridge-state', (e) => { s.feed.change('project', e.projectId); });
  s.supervisor.on('sync-state', (e) => { if (e.joined || e.role === 'host') void hub.reattach(e.projectId); });
  s.onChange((change) => { if (change.kind === 'engine') hub.engineChanged(); });
}
