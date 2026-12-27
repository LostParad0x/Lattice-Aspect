import path from 'node:path';
import { CollabIpcError, type CollabResult } from '../../../shared/collab/ipc.js';
import type { EngineService } from '../engine/host.js';
import { CollabStoreError, checkProjectId, readMarker } from './paths.js';
import { ProjectStore, type ProjectStoreOptions } from './project-store.js';

/**
 * The store as an engine service (package 1B's pattern; package 1C). It answers three ops: open a project's store, close
 * it, and report what is open. Nothing else goes over the channel: the synchronisation package drives the open stores
 * in this process through `openStores`.
 *
 * Where the store lives: `<data folder>/collab`. The engine learns the data folder from its command line,
 * `--data-dir=<folder>` (the supervisor passes it); with none the service still starts, says so in its status (`root`
 * is null) and refuses to open a store, so a mistake never writes into some default folder.
 */

/** Stores open at once; more is refused rather than holding file handles without bound. */
export const MAX_OPEN_STORES = 64;

export interface StoreServiceOptions {
  /** The store's root folder; read from `--data-dir` when left out. */
  root?: string | null;
  argv?: readonly string[];
  store?: ProjectStoreOptions;
}

/** `<data folder>/collab` from `--data-dir=<folder>` or `--data-dir <folder>`, or null. */
export function rootFromArgv(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = a.startsWith('--data-dir=') ? a.slice('--data-dir='.length) : a === '--data-dir' ? argv[i + 1] : undefined;
    if (value && path.isAbsolute(value)) return path.join(value, 'collab');
  }
  return null;
}

/** The store service, with the project stores it has open. */
export interface StoreEngineService extends EngineService { readonly stores: ReadonlyMap<string, ProjectStore> }

let current: StoreEngineService | null = null;
const none: ReadonlyMap<string, ProjectStore> = new Map();

/** The project stores this engine has open, for the other engine services (synchronisation) to use in-process. */
export function openStores(): ReadonlyMap<string, ProjectStore> { return current?.stores ?? none; }

function asIpc(error: unknown): never {
  if (error instanceof CollabStoreError) throw new CollabIpcError(error.code === 'bad-id' || error.code === 'bad-root' ? 'BAD_REQUEST' : 'FAILED', error.message);
  throw error;
}

export const storeService = (o: StoreServiceOptions = {}): StoreEngineService => {
  const root = o.root !== undefined ? o.root : rootFromArgv(o.argv ?? process.argv);
  const stores = new Map<string, ProjectStore>();
  const opening = new Map<string, Promise<ProjectStore>>();

  const open = async (projectId: string): Promise<ProjectStore> => {
    const id = checkProjectId(projectId);
    const have = stores.get(id);
    // asked of the handle, not the database: a closed handle refuses every call even while the database stays open
    if (have && !have.closed) return have;
    const pending = opening.get(id);
    if (pending) return pending;
    if (!root) throw new CollabIpcError('NOT_READY', 'The engine was not given its data folder, so it opens no project store.');
    if (stores.size >= MAX_OPEN_STORES) throw new CollabIpcError('BUSY', `At most ${MAX_OPEN_STORES} shared projects are open at once.`);
    const p = ProjectStore.open(root, id, o.store).then((s) => { stores.set(id, s); return s; }).finally(() => opening.delete(id));
    opening.set(id, p);
    return p;
  };

  const closeAll = () => { for (const s of stores.values()) s.close(); stores.clear(); };

  const service: StoreEngineService = {
    name: 'store',
    stores,
    register(engine) {
      engine.handle('store.open', async (body) => { try { return (await open(body.projectId)).status(); } catch (error) { return asIpc(error); } });
      engine.handle('store.close', async (body) => {
        const id = (() => { try { return checkProjectId(body.projectId); } catch (error) { return asIpc(error); } })();
        await opening.get(id)?.catch(() => undefined);
        const s = stores.get(id);
        if (!s) return { closed: false };
        s.close();
        stores.delete(id);
        return { closed: true };
      });
      engine.handle('store.status', (body): CollabResult<'store.status'> => {
        const marker = root ? readMarker(root).state : 'absent';
        const list = [...stores.values()].filter((s) => !body.projectId || s.projectId === body.projectId).map((s) => s.status());
        return { root: root ?? null, marker, stores: list };
      });
    },
    start() { current = service; },
    stop() { closeAll(); if (current === service) current = null; },
  };
  return service;
};
