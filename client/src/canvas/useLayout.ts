import { useCallback, useEffect, useRef, useState } from 'react';
import type { NodePlacement, ScopeLayout } from '@shared/canvas';
import { api, type ApiError, type CanvasLayoutInput } from '../api';

/**
 * The Canvas layout as the page holds it: positions, pins, removals, viewport, lock, snap and desk width for one scope.
 * Changes apply at once and are saved shortly after (debounced), one save at a time, each naming the revision it starts
 * from. A save refused because another window saved first becomes a conflict to resolve, never a silent overwrite.
 * Unsaved changes are kept in this browser's storage until saved, so a reload or a failed save does not lose them.
 * Undo goes back through layout changes only; it never repeats anything a provider did.
 */

export interface LocalLayout {
  rev: number;
  nodes: Record<string, NodePlacement>;
  viewport?: { x: number; y: number; zoom: number };
  locked?: boolean;
  snap?: boolean;
  deskWidth?: number;
}

export type SaveStatus = 'saved' | 'unsaved' | 'saving' | 'failed' | 'conflict' | 'read-only';

const SAVE_DELAY_MS = 700;
const UNDO_LIMIT = 40;
const backupKey = (scope: string) => `aos.canvas.unsaved.${scope}`;

function toInput(l: LocalLayout): CanvasLayoutInput {
  return { nodes: l.nodes, ...(l.viewport ? { viewport: l.viewport } : {}), ...(l.locked ? { locked: true } : {}), ...(l.snap ? { snap: true } : {}), ...(l.deskWidth ? { deskWidth: l.deskWidth } : {}) };
}

function fromServer(s: ScopeLayout): LocalLayout {
  return { rev: s.rev, nodes: { ...s.nodes }, ...(s.viewport ? { viewport: s.viewport } : {}), ...(s.locked ? { locked: true } : {}), ...(s.snap ? { snap: true } : {}), ...(s.deskWidth ? { deskWidth: s.deskWidth } : {}) };
}

function readBackup(scope: string): LocalLayout | undefined {
  try {
    const raw = JSON.parse(window.localStorage.getItem(backupKey(scope)) ?? 'null');
    return raw && typeof raw === 'object' && typeof raw.rev === 'number' && raw.nodes && typeof raw.nodes === 'object' ? (raw as LocalLayout) : undefined;
  } catch {
    return undefined;
  }
}

function writeBackup(scope: string, l: LocalLayout | undefined): void {
  try {
    if (l) window.localStorage.setItem(backupKey(scope), JSON.stringify(l));
    else window.localStorage.removeItem(backupKey(scope));
  } catch {
    // storage full or unavailable: the change still saves normally
  }
}

export interface LayoutApi {
  layout?: LocalLayout;
  status: SaveStatus;
  error?: string;
  /** The newer layout another window saved, when a save was refused. */
  conflict?: ScopeLayout;
  /** Whether unsaved changes from an earlier visit were restored. */
  restored: boolean;
  canUndo: boolean;
  change: (fn: (l: LocalLayout) => LocalLayout, opts?: { undoable?: boolean; now?: boolean }) => void;
  undo: () => void;
  retry: () => void;
  resolve: (keep: 'mine' | 'theirs') => void;
  /** Replace with what the server returned (after a reset). */
  adopt: (s: ScopeLayout) => void;
  /** Save now and wait until nothing is pending (before the page reads the canvas again). */
  flush: () => Promise<void>;
}

export function useCanvasLayout(scope: string, server: ScopeLayout | undefined, readOnly: string | undefined): LayoutApi {
  const [layout, setLayout] = useState<LocalLayout | undefined>();
  const [status, setStatusState] = useState<SaveStatus>('saved');
  const statusRef = useRef<SaveStatus>('saved');
  const setStatus = useCallback((s: SaveStatus) => {
    statusRef.current = s;
    setStatusState(s);
  }, []);
  const [error, setError] = useState<string | undefined>();
  const [conflict, setConflict] = useState<ScopeLayout | undefined>();
  const [restored, setRestored] = useState(false);
  const [undoCount, setUndoCount] = useState(0);
  const ref = useRef<LocalLayout | undefined>(undefined);
  const dirty = useRef(false);
  const inFlight = useRef(false);
  const again = useRef(false);
  const timer = useRef(0);
  const undoStack = useRef<LocalLayout[]>([]);
  const scopeRef = useRef(scope);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const put = useCallback((next: LocalLayout | undefined) => {
    ref.current = next;
    setLayout(next);
  }, []);

  // a new scope starts from its own saved layout
  useEffect(() => {
    scopeRef.current = scope;
    window.clearTimeout(timer.current);
    dirty.current = false;
    again.current = false;
    undoStack.current = [];
    setUndoCount(0);
    setConflict(undefined);
    setError(undefined);
    setRestored(false);
    setStatus('saved');
    put(undefined);
  }, [scope, put, setStatus]);

  const save = useCallback(async () => {
    window.clearTimeout(timer.current);
    const cur = ref.current;
    if (!cur || !dirty.current) return;
    if (readOnlyRef.current) {
      setStatus('read-only');
      return;
    }
    if (inFlight.current) {
      again.current = true;
      return;
    }
    inFlight.current = true;
    const forScope = scopeRef.current;
    const sent = cur;
    dirty.current = false;
    setStatus('saving');
    try {
      const saved = await api.canvasSaveLayout(forScope, sent.rev, toInput(sent));
      if (scopeRef.current !== forScope) return;
      // later changes stay; they now build on the saved revision
      const latest = ref.current ?? sent;
      put({ ...latest, rev: saved.rev });
      if (latest === sent && !again.current) {
        writeBackup(forScope, undefined);
        setStatus('saved');
      } else dirty.current = true;
      setError(undefined);
    } catch (e) {
      if (scopeRef.current !== forScope) return;
      dirty.current = true;
      const err = e as ApiError;
      if (err.status === 409 && err.payload?.current) {
        setConflict(err.payload.current as ScopeLayout);
        setStatus('conflict');
      } else if (err.status === 503) {
        setStatus('read-only');
        setError(err.message);
      } else {
        setStatus('failed');
        setError(err.message);
      }
    } finally {
      inFlight.current = false;
      if (again.current && scopeRef.current === forScope) {
        again.current = false;
        if (dirty.current) void save();
      }
    }
  }, [put, setStatus]);

  // the saved layout arrives (first load) or changes (another window saved, and this one has nothing unsaved)
  useEffect(() => {
    if (!server || server.scope !== scope) return;
    const cur = ref.current;
    if (!cur) {
      const backup = readBackup(scope);
      if (backup && !readOnly) {
        // unsaved changes from an earlier visit: they build on the revision they started from
        put(backup);
        dirty.current = true;
        setRestored(true);
        if (backup.rev === server.rev) {
          setStatus('unsaved');
          timer.current = window.setTimeout(() => void save(), SAVE_DELAY_MS);
        } else {
          setConflict(server);
          setStatus('conflict');
        }
        return;
      }
      put(fromServer(server));
      setStatus(readOnly ? 'read-only' : 'saved');
      return;
    }
    if (server.rev > cur.rev && !dirty.current && !inFlight.current) put(fromServer(server));
  }, [server, scope, readOnly, put, save, setStatus]);

  const change = useCallback<LayoutApi['change']>(
    (fn, opts) => {
      const cur = ref.current;
      if (!cur) return;
      const next = fn(cur);
      if (next === cur) return;
      if (opts?.undoable) {
        undoStack.current = [...undoStack.current.slice(-(UNDO_LIMIT - 1)), cur];
        setUndoCount(undoStack.current.length);
      }
      put(next);
      dirty.current = true;
      writeBackup(scopeRef.current, next);
      if (readOnlyRef.current) {
        setStatus('read-only');
        return;
      }
      window.clearTimeout(timer.current);
      // while a conflict is open nothing is saved: the owner chooses which layout to keep first
      if (statusRef.current === 'conflict') return;
      setStatus('unsaved');
      timer.current = window.setTimeout(() => void save(), opts?.now ? 0 : SAVE_DELAY_MS);
    },
    [put, save, setStatus],
  );

  const undo = useCallback(() => {
    const prev = undoStack.current.pop();
    setUndoCount(undoStack.current.length);
    const cur = ref.current;
    if (!prev || !cur) return;
    // positions and flags go back; the revision stays the one this window last saved
    change(() => ({ ...prev, rev: cur.rev }), { undoable: false });
  }, [change]);

  const retry = useCallback(() => {
    dirty.current = true;
    void save();
  }, [save]);

  const resolve = useCallback<LayoutApi['resolve']>(
    (keep) => {
      const theirs = conflict;
      const cur = ref.current;
      setConflict(undefined);
      if (!theirs || !cur) return;
      if (keep === 'theirs') {
        dirty.current = false;
        writeBackup(scopeRef.current, undefined);
        put(fromServer(theirs));
        setStatus('saved');
        return;
      }
      // keep mine: save this window's layout over the newer revision, on purpose
      put({ ...cur, rev: theirs.rev });
      dirty.current = true;
      setStatus('unsaved');
      window.setTimeout(() => void save(), 0);
    },
    [conflict, put, save, setStatus],
  );

  const adopt = useCallback(
    (s: ScopeLayout) => {
      dirty.current = false;
      writeBackup(scopeRef.current, undefined);
      undoStack.current = [];
      setUndoCount(0);
      setConflict(undefined);
      put(fromServer(s));
      setStatus('saved');
    },
    [put, setStatus],
  );

  const flush = useCallback(async () => {
    for (let i = 0; i < 80 && (dirty.current || inFlight.current) && statusRef.current !== 'conflict' && !readOnlyRef.current; i++) {
      if (!inFlight.current) await save();
      else await new Promise((res) => window.setTimeout(res, 40));
    }
  }, [save]);

  // leaving the page or the scope: save what is pending
  useEffect(() => {
    const flush = () => {
      if (dirty.current) void save();
    };
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('beforeunload', flush);
      flush();
    };
  }, [scope, save]);

  return { layout, status, error, conflict, restored, canUndo: undoCount > 0, change, undo, retry, resolve, adopt, flush };
}
