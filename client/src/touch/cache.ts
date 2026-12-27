import { TOUCH_DB, TOUCH_STORAGE_PREFIX, type FileStore, type KeyValue } from './capture';

/**
 * What the touch view keeps on the device besides the draft (docs/issues/notes/E.md "Cached content"): the last answers it
 * fetched (the project list, a few issue lists and issue details, a few projects' release status), so a phone that loses
 * the PC can still show what it last saw, dated and labelled as saved on this device. Bounded per kind and per entry;
 * cleared with everything else private on revocation or logout. Nothing here is ever sent anywhere.
 */
export const CACHE_LIMITS = { list: 6, detail: 20, release: 6, projects: 1, entryChars: 300_000 } as const;
type Kind = keyof Omit<typeof CACHE_LIMITS, 'entryChars'>;
const PREFIX = `${TOUCH_STORAGE_PREFIX}cache:`;

export interface Cached<T> { at: string; value: T }

export class TouchCache {
  private closed = false;
  constructor(private readonly kv: KeyValue, private readonly now: () => string = () => new Date().toISOString()) {}

  get<T>(kind: Kind, name: string): Cached<T> | undefined {
    try {
      const raw = this.kv.getItem(`${PREFIX}${kind}:${name}`);
      const v = raw ? (JSON.parse(raw) as Cached<T>) : undefined;
      return v && typeof v.at === 'string' ? v : undefined;
    } catch { return undefined; }
  }

  /** Keeps an answer (too large: not kept); the oldest of its kind goes past the kind's limit. */
  put<T>(kind: Kind, name: string, value: T): void {
    if (this.closed) return;
    const text = JSON.stringify({ at: this.now(), value } satisfies Cached<T>);
    if (text.length > CACHE_LIMITS.entryChars) return;
    try {
      this.kv.setItem(`${PREFIX}${kind}:${name}`, text);
      const mine = this.kv.keys().filter((k) => k.startsWith(`${PREFIX}${kind}:`));
      if (mine.length <= CACHE_LIMITS[kind]) return;
      const dated = mine.map((k) => ({ k, at: this.atOf(k) })).sort((a, b) => a.at.localeCompare(b.at));
      for (const { k } of dated.slice(0, mine.length - CACHE_LIMITS[kind])) this.kv.removeItem(k);
    } catch { /* storage full or refused: the page still shows the answer */ }
  }

  /** Revocation or logout: every cached answer goes, and nothing is kept after. */
  clear(): void {
    this.closed = true;
    for (const k of this.kv.keys()) if (k.startsWith(PREFIX)) { try { this.kv.removeItem(k); } catch { /* gone */ } }
  }

  private atOf(key: string): string {
    try { return (JSON.parse(this.kv.getItem(key) ?? '{}') as { at?: string }).at ?? ''; } catch { return ''; }
  }
}

/** The browser's localStorage as a KeyValue; a browser that refuses it gets memory for this page only. */
export function browserKeyValue(): KeyValue {
  let store: Storage | undefined;
  try { store = window.localStorage; store.getItem(PREFIX); } catch { store = undefined; }
  if (!store) {
    const mem = new Map<string, string>();
    return { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => { mem.set(k, v); }, removeItem: (k) => { mem.delete(k); }, keys: () => [...mem.keys()] };
  }
  const s = store;
  return {
    getItem: (k) => s.getItem(k),
    setItem: (k, v) => s.setItem(k, v),
    removeItem: (k) => s.removeItem(k),
    keys: () => { const out: string[] = []; for (let i = 0; i < s.length; i++) { const k = s.key(i); if (k) out.push(k); } return out; },
  };
}

/**
 * Queued files' bytes in the browser's IndexedDB (database TOUCH_DB, one store). Any failure (a private window, a full
 * disk) answers false or undefined: the caller then keeps the file in memory only and says it must be chosen again.
 */
export function browserFileStore(): FileStore {
  const STORE = 'files';
  let opening: Promise<IDBDatabase | undefined> | undefined;
  const db = () => (opening ??= new Promise<IDBDatabase | undefined>((resolve) => {
    try {
      const req = indexedDB.open(TOUCH_DB, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
      req.onblocked = () => resolve(undefined);
    } catch { resolve(undefined); }
  }));
  const run = async <T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest, map: (r: unknown) => T, fallback: T): Promise<T> => {
    const d = await db();
    if (!d) return fallback;
    return await new Promise<T>((resolve) => {
      try {
        const tx = d.transaction(STORE, mode);
        const req = work(tx.objectStore(STORE));
        let value = fallback;
        req.onsuccess = () => { value = map(req.result); };
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => resolve(fallback);
        tx.onabort = () => resolve(fallback);
      } catch { resolve(fallback); }
    });
  };
  return {
    put: (key, blob) => run('readwrite', (s) => s.put(blob, key), () => true, false),
    get: (key) => run('readonly', (s) => s.get(key), (r) => (r instanceof Blob ? r : undefined), undefined as Blob | undefined),
    remove: async (key) => { await run('readwrite', (s) => s.delete(key), () => undefined, undefined); },
    clear: async () => {
      const d = await db().catch(() => undefined);
      d?.close();
      opening = undefined;
      await new Promise<void>((resolve) => { try { const r = indexedDB.deleteDatabase(TOUCH_DB); r.onsuccess = r.onerror = r.onblocked = () => resolve(); } catch { resolve(); } });
    },
  };
}
