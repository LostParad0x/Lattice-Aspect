import { create } from 'zustand';
import {
  DEFAULT_THEME_ID, THEME_SCHEMA, appearanceOf, builtinTheme, compileTheme, resolveBinding,
  type CompiledTheme, type ResolvedBinding, type ThemeAppearance, type ThemeRef, type ThemesPayload,
} from '@shared/themes';
import { LEGACY_IDENTITY_KEY, applyTheme, bootTheme, builtinRef, leaveSafe, writeBootCache, type BootResult } from './boot';
import { themesApi } from './api';

/**
 * The theme host (Theme Studio, 2026-11-20): one per document, for the main window, each workspace window, each panel
 * window and the touch page. A host works out which saved theme its document shows (its own workspace and this client,
 * shared/themes.ts `resolveBinding`), compiles it, and is the only thing that writes the result to that document. It
 * never mirrors another window: a workspace window follows its own workspace's theme even while the main window shows
 * another project.
 *
 * A temporary preview (the editor's draft, "Preview in this window") is laid over one host and only that one. It is
 * never saved, never sent anywhere and never copied to another document; leaving it resolves the newest committed
 * choice again, not a snapshot taken when it began.
 *
 * Committed changes arrive on the page's event stream (queries/live.ts `subscribeThemes`) and are read again once; there
 * is no polling. Nothing here remounts the app: a theme change is custom properties on a root element, and the renderers
 * that take colours in script (terminal, editor, canvases, the shell) listen to their host (`onApply`).
 */

export type ReduceTransparency = 'system' | 'on';
const REDUCE_KEY = 'aos.theme.reduce-transparency';
const LEGACY_DONE_KEY = 'aos.theme.legacy';

export interface ThemeView {
  compiled: CompiledTheme;
  /** The saved choice this document resolves to (under any preview). */
  resolved: ResolvedBinding;
  /** The saved revision named is gone from the library: Signal is shown, and the choice is left as it is. */
  missing: boolean;
  previewing: boolean;
  /** Reduce transparency is in force for this document (the owner's choice or the system's). */
  reduced: boolean;
}

interface ThemesState {
  status: 'loading' | 'ready' | 'offline';
  payload?: ThemesPayload;
  /** Why the service could not be read; the last committed appearance stays on screen. */
  problem?: string;
  prefersDark: boolean;
  systemReduce: boolean;
  reduce: ReduceTransparency;
  boot: BootResult;
  /** This browser's old identity choice that was not applied because this client already had a theme. */
  legacyKept?: string;
  /** Raised whenever a host applied something, for views that show "the current theme". */
  tick: number;
  load(): Promise<void>;
  setPayload(payload: ThemesPayload): void;
  setReduce(value: ReduceTransparency): void;
}

const readLocal = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};
const writeLocal = (key: string, value: string | null): boolean => {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
};
const media = (query: string): MediaQueryList | null => {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query) : null;
  } catch {
    return null;
  }
};

const NO_BOOT: BootResult = { safe: false, off: false, cache: null };

export const useThemes = create<ThemesState>((set, get) => ({
  status: 'loading',
  prefersDark: media('(prefers-color-scheme: dark)')?.matches ?? true,
  systemReduce: media('(prefers-reduced-transparency: reduce)')?.matches ?? false,
  reduce: typeof window !== 'undefined' && readLocal(REDUCE_KEY) === 'on' ? 'on' : 'system',
  boot: NO_BOOT,
  tick: 0,
  async load() {
    try {
      const payload = await themesApi.load();
      set({ payload, status: 'ready', problem: undefined });
    } catch (e) {
      // the last committed appearance (the boot cache, or what is on screen) stays; nothing is retried in a loop
      set({ status: get().payload ? 'ready' : 'offline', problem: e instanceof Error ? e.message : 'The service could not be reached.' });
    }
    themeHosts.refreshAll();
  },
  setPayload(payload) {
    set({ payload, status: 'ready', problem: undefined });
    themeHosts.refreshAll();
  },
  setReduce(value) {
    writeLocal(REDUCE_KEY, value === 'on' ? 'on' : null);
    set({ reduce: value });
    themeHosts.refreshAll();
  },
}));

type DocKind = 'main' | 'window' | 'popout' | 'touch';
type ApplyListener = (doc: Document, view: ThemeView) => void;

export class ThemeHost {
  view: ThemeView;
  private preview?: { appearance: ThemeAppearance; owner: object };
  private frame = 0;
  private listeners = new Set<(view: ThemeView) => void>();
  private memo?: { appearance: ThemeAppearance; reduced: boolean; compiled: CompiledTheme };
  detached = false;

  constructor(readonly doc: Document, readonly kind: DocKind, private readonly workspaceOf: () => string | null | undefined) {
    this.view = this.compute();
    this.apply();
  }

  /** Works out what this document shows now and writes it. */
  refresh(): void {
    if (this.detached) return;
    this.view = this.compute();
    this.apply();
  }

  /** The editor's draft over this document only. Many calls in one frame are one write. */
  setPreview(appearance: ThemeAppearance, owner: object): void {
    this.preview = { appearance, owner };
    this.schedule();
  }

  /** Who is previewing here, if anyone: a second studio takes over only by asking. */
  get previewOwner(): object | undefined {
    return this.preview?.owner;
  }

  /** Ends the preview (only the owner's, when one is named) and shows the newest committed choice. */
  clearPreview(owner?: object): void {
    if (!this.preview || (owner && this.preview.owner !== owner)) return;
    this.preview = undefined;
    this.refresh();
  }

  subscribe(fn: (view: ThemeView) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  detach(): void {
    this.detached = true;
    this.preview = undefined;
    this.listeners.clear();
    const win = this.doc.defaultView;
    if (this.frame && win) win.cancelAnimationFrame(this.frame);
  }

  private schedule(): void {
    const win = this.doc.defaultView;
    if (!win || typeof win.requestAnimationFrame !== 'function') return this.refresh();
    if (this.frame) return;
    this.frame = win.requestAnimationFrame(() => {
      this.frame = 0;
      this.refresh();
    });
  }

  private compile(appearance: ThemeAppearance, reduced: boolean): CompiledTheme {
    if (this.memo && this.memo.appearance === appearance && this.memo.reduced === reduced) return this.memo.compiled;
    const compiled = compileTheme(appearance, { reduceTransparency: reduced });
    this.memo = { appearance, reduced, compiled };
    return compiled;
  }

  private compute(): ThemeView {
    const st = useThemes.getState();
    const reduced = st.reduce === 'on' || st.systemReduce;
    const signal = builtinTheme(DEFAULT_THEME_ID)!.appearance;
    const builtin = (id: string): ResolvedBinding => ({ ref: builtinRef(id), source: 'builtin', masked: [], followsSystem: false });
    const resolved = resolveBinding(st.payload?.assignments, { profile: st.payload?.profile, workspaceId: this.workspaceOf() ?? null, prefersDark: st.prefersDark });
    // a preview the owner started is shown even under the safe appearance (it was a strip saying "Previewing" over Signal);
    // leaving it brings the safe appearance back
    if (this.preview) return { compiled: this.compile(this.preview.appearance, reduced), resolved, missing: false, previewing: true, reduced };
    // the safe appearance and the address's ?identity= are for this page only and never read what is saved
    if (st.boot.safe) return { compiled: this.compile(signal, reduced), resolved: builtin(DEFAULT_THEME_ID), missing: false, previewing: false, reduced };
    if (st.boot.override) return { compiled: this.compile(builtinTheme(st.boot.override)!.appearance, reduced), resolved: builtin(st.boot.override), missing: false, previewing: false, reduced };
    // before the service answers, a main or touch page keeps the cached committed appearance on screen (apply below waits):
    // the view says the same, so renderers that read it do not paint Signal for a moment and then repaint
    const cached = st.boot.cache;
    if (!st.payload && cached?.appearance && (this.kind === 'main' || this.kind === 'touch')) {
      return { compiled: this.compile(cached.appearance, reduced), resolved: { ref: cached.ref, source: cached.source, masked: [], followsSystem: false }, missing: false, previewing: false, reduced };
    }
    const saved = st.payload ? appearanceOf(st.payload.themes, resolved.ref) : null;
    return { compiled: this.compile(saved ?? signal, reduced), resolved, missing: !!st.payload && !saved, previewing: false, reduced };
  }

  private apply(): void {
    const st = useThemes.getState();
    // before the service has answered, the document keeps what the boot put there (the cached committed appearance)
    const waiting = !st.payload && !this.preview && !st.boot.safe && !st.boot.override && this.kind !== 'window' && this.kind !== 'popout';
    if (!waiting && !st.boot.off) {
      applyTheme(this.doc, this.view.compiled);
      if ((this.kind === 'main' || this.kind === 'touch') && st.payload && !this.preview && !st.boot.safe && !st.boot.override) {
        const c = this.view.compiled;
        // only what was committed is kept for the next start; a preview never is
        // the memo holds the appearance this view was compiled from (compile() is the last thing compute() calls)
        writeBootCache(window, { v: 1, schema: THEME_SCHEMA, kind: c.kind, motif: c.motif, material: c.material, vars: c.vars, native: c.native, ref: this.view.resolved.ref, source: this.view.resolved.source, reduced: this.view.reduced, ...(this.memo?.compiled === c ? { appearance: this.memo.appearance } : {}) });
      }
    }
    for (const fn of [...this.listeners]) {
      try { fn(this.view); } catch { /* one reader's problem */ }
    }
    themeHosts.applied(this.doc, this.view);
  }
}

class ThemeHosts {
  private hosts = new Map<Document, ThemeHost>();
  private listeners = new Set<ApplyListener>();
  private started = false;

  /** Gives a document its host. `workspaceOf` names the workspace the document belongs to, asked each time. */
  attach(doc: Document, kind: DocKind, workspaceOf: () => string | null | undefined = () => null): ThemeHost {
    this.hosts.get(doc)?.detach();
    const host = new ThemeHost(doc, kind, workspaceOf);
    this.hosts.set(doc, host);
    return host;
  }

  /** The document closed or was handed to another owner: its preview ends with it and nothing of it is kept. */
  detach(doc: Document): void {
    this.hosts.get(doc)?.detach();
    this.hosts.delete(doc);
  }

  of(doc: Document | null | undefined): ThemeHost | undefined {
    return doc ? this.hosts.get(doc) : undefined;
  }

  /** What a document shows; a document with no host of its own (a test, a stray portal) reads the main one. */
  viewFor(doc: Document | null | undefined): ThemeView | undefined {
    return (this.of(doc) ?? (typeof document !== 'undefined' ? this.hosts.get(document) : undefined))?.view;
  }

  refreshAll(): void {
    for (const host of this.hosts.values()) host.refresh();
    useThemes.setState((s) => ({ tick: s.tick + 1 }));
  }

  /** For renderers that take colours in script: called after any document's appearance was written. */
  onApply(fn: ApplyListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  applied(doc: Document, view: ThemeView): void {
    for (const fn of [...this.listeners]) {
      try { fn(doc, view); } catch { /* one reader's problem */ }
    }
  }

  /**
   * Starts the page's theme: the boot's result, the main document's host, the system's light/dark and transparency
   * preferences as they change, the service's library and assignments, and committed changes pushed from other windows
   * and clients. Called once, before React renders (main.tsx; the touch page passes its own kind).
   */
  start(kind: 'main' | 'touch', workspaceOf: () => string | null | undefined, subscribe?: (changed: () => void) => () => void): ThemeHost {
    const boot = this.started ? useThemes.getState().boot : bootTheme(window);
    useThemes.setState({ boot });
    const host = this.attach(document, kind, workspaceOf);
    if (this.started) return host;
    this.started = true;
    const dark = media('(prefers-color-scheme: dark)');
    dark?.addEventListener('change', (e) => { useThemes.setState({ prefersDark: e.matches }); this.refreshAll(); });
    const reduce = media('(prefers-reduced-transparency: reduce)');
    reduce?.addEventListener('change', (e) => { useThemes.setState({ systemReduce: e.matches }); this.refreshAll(); });
    // another window or client committed a change: read once, then every document resolves again
    subscribe?.(() => void useThemes.getState().load());
    // a page that was hidden may have missed the stream: one read when it comes back, never a timer
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && useThemes.getState().status !== 'loading') void useThemes.getState().load(); });
    void useThemes.getState().load().then(() => migrateLegacy(boot));
    return host;
  }

  /** Leaves the safe appearance and shows what is saved. */
  leaveSafe(): void {
    leaveSafe(window);
    useThemes.setState((s) => ({ boot: { ...s.boot, safe: false } }));
    this.refreshAll();
  }

  /** Drops an address override (?identity=ember) so the page shows what is saved again. */
  dropOverride(): void {
    useThemes.setState((s) => ({ boot: { ...s.boot, override: undefined } }));
    this.refreshAll();
  }
}

export const themeHosts = new ThemeHosts();

/**
 * The old per-browser identity (localStorage aos.identity) becomes this client's theme, once, and only if this client
 * has none: the service decides (compare-and-set), so one browser's old choice never becomes everyone's, and a second
 * browser's never overwrites a newer one. A choice that was not applied is kept and offered in Settings.
 */
async function migrateLegacy(boot: BootResult): Promise<void> {
  const st = useThemes.getState();
  if (!boot.legacy || !st.payload || st.payload.readOnly) return;
  const done = readLocal(LEGACY_DONE_KEY);
  if (done) {
    if (done === `kept:${boot.legacy}`) useThemes.setState({ legacyKept: boot.legacy });
    return;
  }
  try {
    const result = await themesApi.legacy({ identity: boot.legacy });
    writeLocal(LEGACY_DONE_KEY, `${result.outcome}:${boot.legacy}`);
    if (result.outcome === 'kept') useThemes.setState({ legacyKept: boot.legacy });
    useThemes.getState().setPayload(result.state);
  } catch {
    // asked again at the next start; the page shows what is saved meanwhile
  }
}

/** Forgets the kept legacy choice once the owner has applied or dismissed it. The old key itself is left in place. */
export function settleLegacy(): void {
  const kept = useThemes.getState().legacyKept;
  if (kept) writeLocal(LEGACY_DONE_KEY, `settled:${kept}`);
  useThemes.setState({ legacyKept: undefined });
}

export const legacyIdentityKey = LEGACY_IDENTITY_KEY;
export type { ThemeRef };
