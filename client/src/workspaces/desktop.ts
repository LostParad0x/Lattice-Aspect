/**
 * The desktop shell's narrow bridge (desktop/preload.cts), present only inside the Agentic OS Windows app. Every call
 * is a validated request the main process may refuse; remote web content never sees this bridge. In an ordinary
 * browser tab it is absent and the features that need it say so.
 */

import type { DisplayInfo, WindowGeometry, WindowPlacement } from '@shared/windows';

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserState {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: { code: number; description: string; url: string };
  blocked?: { kind: 'popup' | 'permission' | 'download' | 'navigation'; detail: string; at: number };
  favicon?: string;
}

/** A shared project's preview as the desktop shell names it (package P3). */
export interface PreviewTarget { projectId: string; previewId: string }
export interface PreviewState extends PreviewTarget {
  key: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: { code: number; description: string };
  blocked?: { kind: 'popup' | 'permission' | 'download' | 'navigation'; detail: string; at: number };
}

export interface DesktopWindowState { maximized: boolean; focused: boolean; visibility?: Record<string, boolean> }
/** The outcome of an open, reveal or launch (2026-10-22): refused, failed or cancelled ones say why. */
export type OpenResult = { ok: true } | { ok: false; reason: string; cancelled?: boolean };
/** An app the owner added to the launcher, as the desktop shell reports it. */
export interface LauncherAppView { id: string; name: string; exe: string; confirmed: boolean }

export interface DesktopBridge {
  version: number;
  window: {
    minimize(): void;
    toggleMaximize(): void;
    close(): void;
    state(): Promise<DesktopWindowState>;
    onState(cb: (s: DesktopWindowState) => void): () => void;
    appMenu(x: number, y: number): void;
    /** The interface scale (the window's zoom; Windows' own DPI scaling stays underneath). */
    setZoom(z: number): void;
    /**
     * The colours of this window's own frame (Theme Studio, 2026-11-20): its background before and around the page, the
     * title bar behind the caption buttons and their symbols, each #rrggbb. Absent in shells before it (themes/native.ts).
     */
    setAppearance?(colors: { background: string; titleBar: string; symbol: string }): void;
  };
  displays: {
    clampBoxes(boxes: Array<Box | null>): Promise<Array<Box | null>>;
  };
  /** Absent in a desktop shell from before 2026-10-24. */
  app?: {
    /** Quit is about to close the popout windows: save the arrangement as shown first. */
    onQuitting(cb: () => Promise<void> | void): () => void;
    onQuitCancelled(cb: () => void): () => void;
  };
  /** Absent in a desktop shell from before 2026-10-24: every window then shares the main window's scale. */
  windows?: {
    geometry(): Promise<WindowGeometry[] | null>;
    onGeometry(cb: (g: WindowGeometry[]) => void): () => void;
    /** Moves a window ('main' since 2026-11-03, or a popout's frame name) to a saved place, on its monitor if connected. */
    place(name: string, placement: WindowPlacement): void;
    /** The monitors connected now (2026-11-03, window presets); absent in shells before it. */
    displays?(): Promise<DisplayInfo[] | null>;
  };
  /** Opening outside Agentic OS (2026-10-22): absent in shells before it. Each call needs a click in this window. */
  files?: {
    reveal(root: string, path: string): Promise<OpenResult>;
    open(root: string, path: string): Promise<OpenResult>;
    /** Windows' own folder dialog (a starter project's Browse, 2026-11-10): absent in shells before it. */
    gitIncluded?(): Promise<boolean>;
    canChooseGit?(): Promise<boolean>;
    chooseGit?(): Promise<{ ok: boolean; reason?: string } | { canceled: true }>;
    installGit?(): Promise<{ ok: boolean; reason?: string }>;
    chooseFolder?(): Promise<{ path: string } | { canceled: true } | { ok: false; reason: string }>;
  };
  /** Windows notifications (2026-10-27): absent in shells before them. A click on one sends what it is about. */
  notifications?: {
    problem?(): Promise<string | null>;
    onOpen(cb: (target: unknown) => void): () => void;
  };
  /**
   * Join links (package S1): the first listener tells the shell the page listens, which hands over a waiting link; the
   * last to leave says it stopped. Absent in shells before it. The text is untrusted: the page previews it first.
   */
  collab?: {
    joinStatus?(): Promise<'here' | 'other' | 'off' | 'unavailable' | null>;
    onJoinLink(cb: (link: { kind: 'join'; text: string; source: string } | { kind: 'refused'; code: string; source: string }) => void): () => void;
    /**
     * Shared project previews (package P3, desktop/preview.ts): another person's app through this PC's loopback tunnel, in
     * a sandboxed view with its own in-memory session. Absent in shells before it: the tab then says previews open in a
     * newer desktop app.
     */
    preview?: {
      open(target: PreviewTarget & { url: string }): Promise<PreviewState>;
      command(target: PreviewTarget, cmd: 'back' | 'forward' | 'reload' | 'home' | 'dismiss'): Promise<PreviewState>;
      place(target: PreviewTarget, where: { window: string; rect: Box } | null): void;
      snapshot(target: PreviewTarget): Promise<string | null>;
      close(target: PreviewTarget): void;
      onState(cb: (s: PreviewState) => void): () => void;
    };
  };
  apps?: {
    list(): Promise<LauncherAppView[]>;
    add(): Promise<LauncherAppView[] | { error: string } | { ok: false; reason: string }>;
    remove(id: string): Promise<LauncherAppView[] | { ok: false; reason: string }>;
    rename(id: string, name: string): Promise<LauncherAppView[]>;
    launch(id: string, root: string, path: string): Promise<OpenResult>;
  };
  /** The shell's own build (Issues and Releases A2): the stamp written into it when release.mjs built it; absent in shells before it. */
  shell?: {
    build(): Promise<{ stamp?: string } | null>;
  };
  browser: {
    create(id: string, opts: { url?: string }): Promise<BrowserState>;
    navigate(id: string, url: string): Promise<BrowserState>;
    command(id: string, cmd: 'back' | 'forward' | 'reload' | 'stop' | 'devtools' | 'dismiss'): Promise<BrowserState>;
    /** Where the page shows: in CSS pixels of the given window ('main' or a popout's frame name); null hides it. */
    place(id: string, where: { window: string; rect: Box; zoom: number } | null): void;
    snapshot(id: string): Promise<string | null>;
    destroy(id: string): void;
    onState(cb: (s: BrowserState) => void): () => void;
    /** App keys pressed while a page had the keyboard (the palette, the address bar). */
    onKey(cb: (k: { id: string; key: 'palette' | 'address' }) => void): () => void;
  };
}

declare global {
  interface Window {
    aosDesktop?: DesktopBridge;
  }
}

const bridge = (): DesktopBridge | undefined => (typeof window !== 'undefined' ? window.aosDesktop : undefined);
const visibilityOwners = new WeakMap<DesktopBridge['window'], { listeners: Set<(state: DesktopWindowState) => void>; latest?: DesktopWindowState; off: () => void }>();
function subscribeVisibility(owner: DesktopBridge['window'], listener: (state: DesktopWindowState) => void) {
  let entry = visibilityOwners.get(owner);
  if (!entry) {
    const created = { listeners: new Set<(state: DesktopWindowState) => void>(), latest: undefined as DesktopWindowState | undefined, off: () => undefined as void };
    let observed = false;
    const publish = (state: DesktopWindowState) => { created.latest = state; for (const notify of created.listeners) notify(state); };
    created.off = owner.onState(state => { observed = true; publish(state); });
    void owner.state().then(state => { if (!observed) publish(state); }).catch(() => undefined);
    entry = created; visibilityOwners.set(owner, entry);
  }
  entry.listeners.add(listener); if (entry.latest) listener(entry.latest);
  const owned = entry;
  return () => { owned.listeners.delete(listener); if (!owned.listeners.size) { owned.off(); visibilityOwners.delete(owner); } };
}

/** Windows may report an HTML document visible after BrowserWindow.hide(). The shell supplies only the
 * bounded app-window visibility map; remote Browser content receives neither this bridge nor these events. */
export function watchDocumentVisibility(getDocument: () => Document | undefined, update: (visible: boolean) => void): () => void {
  const b = bridge(); let latest: DesktopWindowState | undefined, stopped = false, watched: Document | undefined;
  const notify = () => { const doc = getDocument(); if (!doc || stopped) return; if (watched !== doc) { watched?.removeEventListener('visibilitychange', notify); watched = doc; watched.addEventListener('visibilitychange', notify); } const name = doc === document ? 'main' : doc.defaultView?.name; update(name && latest?.visibility?.[name] !== undefined ? latest.visibility[name]! : !doc.hidden); };
  const off = b ? subscribeVisibility(b.window, state => { latest = state; notify(); }) : undefined;
  notify(); const frame = window.requestAnimationFrame(notify);
  return () => { stopped = true; window.cancelAnimationFrame(frame); watched?.removeEventListener('visibilitychange', notify); off?.(); };
}

export const desktop = {
  get available(): boolean {
    return !!bridge();
  },
  get bridge(): DesktopBridge | undefined {
    return bridge();
  },
  /**
   * Whether a panel can open in its own window here: in a browser tab, or in the desktop app whose shell has the
   * bridge. An older desktop shell (before 2026-10-08) would load the popout page into the main window instead.
   */
  get canPopout(): boolean {
    return !!bridge() || (typeof navigator !== 'undefined' && !/\bElectron\//.test(navigator.userAgent));
  },
  /** Whether this window can open files and apps outside Agentic OS (the desktop app from 2026-10-22; never a browser tab
   * or the remote door, which have no bridge). */
  get canOpenOutside(): boolean {
    return !!bridge()?.files;
  },
  /** Whether this window's desktop app shows Windows notifications (from 2026-10-27; never a browser tab or the door). */
  get canNotify(): boolean {
    return !!bridge()?.notifications;
  },
  /** Fits saved window boxes onto the displays now connected (a missing monitor, negative coordinates, a DPI change). */
  async clampBoxes(boxes: Array<Box | null>): Promise<Array<Box | null> | null> {
    const b = bridge();
    if (!b) return null;
    try {
      return await b.displays.clampBoxes(boxes);
    } catch {
      return null;
    }
  },
};
