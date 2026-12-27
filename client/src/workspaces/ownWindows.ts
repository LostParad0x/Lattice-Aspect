import { draftWrite } from './save-on-quit';
import { sanitizeWindows, WORKSPACE_WINDOW_PREFIX, WS_LIMITS, type WorkspaceWindow } from '@shared/workspaces';
import { displayLabel, type DisplayInfo, type WindowPlacement } from '@shared/windows';
import { useApp } from '../store';
import { docks, POPOUT_URL, type DockController } from './dock';
import { useWorkspaces } from './store';
import { wsApi } from './api';
import { desktop } from './desktop';
import { windowScales } from './windows';
import { overlays } from './overlays';
import { attachWindowKeys } from './keys';
import { attachResponseLayer } from './response-layer';
import { attachTooltips } from '../ui/tooltip';
import { themeHosts } from '../themes/runtime';

/**
 * Workspaces in windows of their own (2026-11-03, docs/MULTI-MONITOR.md; the owner: "workspaces in there own windows").
 *
 * A workspace window is the app's blank popout page, filled by the main page with a second dock bound to another
 * workspace (WorkspaceWindows.tsx renders it there). Like a panel window it shares the main page's one script, store
 * and service connection: it never opens a second conversation or login, and closing it only unmounts views (its
 * agents, terminals and drafts live in the service). Its arrangement is saved like the main window's, and the list of
 * windows (which workspace, where) is kept in the shell preferences, so they reopen where they were at the next start.
 * Opening, moving or closing one sends, starts and grants nothing.
 */

export interface OpenWindow {
  /** Its id in the saved list; the frame name is `aos-ws-<id>`. */
  id: string;
  name: string;
  win: Window;
  /** Where the window's content is drawn (a portal target in its page). */
  root: HTMLElement;
  ctrl: DockController;
}

const PERSIST_DELAY = 600;
const rand = () => Math.random().toString(36).slice(2, 10);
/**
 * What the main window's <html> carries that a workspace window's page shows too (its own form and zoom stay its own).
 * The theme is not among them (2026-11-20): each window has its own theme host, which shows its own workspace's theme
 * and writes data-theme, data-identity and the --th-* properties itself (themes/runtime.ts).
 */
const LOOK = ['data-shell', 'data-motion', 'data-frame'] as const;
const LOOK_VARS = ['--reading-scale', '--uiz'] as const;

/** The page's styles copied into a window's blank page, as they are now and as more load (a panel's own, lazily). */
function mirrorStyles(doc: Document): () => void {
  const copied = new Map<Node, HTMLElement>();
  const add = (n: Node) => {
    if (copied.has(n) || n.nodeType !== 1) return;
    const el = n as HTMLElement;
    let copy: HTMLElement | undefined;
    if (el.tagName === 'LINK' && (el as HTMLLinkElement).rel === 'stylesheet') {
      const link = doc.createElement('link');
      link.rel = 'stylesheet';
      link.href = (el as HTMLLinkElement).href;
      copy = link;
    } else if (el.tagName === 'STYLE') {
      const style = doc.createElement('style');
      let text = el.textContent ?? '';
      const sheet = (el as HTMLStyleElement).sheet;
      if (!text.trim() && sheet) {
        try {
          text = Array.from(sheet.cssRules, (r) => r.cssText).join('\n');
        } catch {
          // a sheet it cannot read is left out
        }
      }
      style.textContent = text;
      copy = style;
    }
    if (!copy) return;
    doc.head.appendChild(copy);
    copied.set(n, copy);
  };
  document.head.querySelectorAll('link[rel="stylesheet"], style').forEach(add);
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      r.addedNodes.forEach(add);
      r.removedNodes.forEach((n) => {
        copied.get(n)?.remove();
        copied.delete(n);
      });
    }
  });
  mo.observe(document.head, { childList: true });
  return () => mo.disconnect();
}

/** The main window's look on a window's own <html>, kept in step as it changes. */
function mirrorLook(root: HTMLElement): () => void {
  const sync = () => {
    const main = document.documentElement;
    for (const a of LOOK) {
      const v = main.getAttribute(a);
      if (v === null) root.removeAttribute(a);
      else if (root.getAttribute(a) !== v) root.setAttribute(a, v);
    }
    for (const v of LOOK_VARS) {
      const value = main.style.getPropertyValue(v);
      if (value) root.style.setProperty(v, value);
      else root.style.removeProperty(v);
    }
  };
  sync();
  const mo = new MutationObserver(sync);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: [...LOOK, 'style'] });
  return () => mo.disconnect();
}

/** The monitors connected now, as the desktop app last listed them (none in a browser tab). */
let displays: DisplayInfo[] | undefined;
let displaysAt = 0;
function refreshDisplays(): void {
  if (Date.now() - displaysAt < 2000) return;
  displaysAt = Date.now();
  void desktop.bridge?.windows?.displays?.().then((d) => { if (d) displays = d; }).catch(() => undefined);
}

/**
 * The monitor a window is on, by the names the window presets use (2026-11-03, docs/MULTI-MONITOR.md): "Primary",
 * "Above", "Portrait, left". `name` is "main", a workspace window's or a panel window's frame name. Undefined until the
 * desktop app has said where it is.
 */
export function monitorOf(name: string): string | undefined {
  refreshDisplays();
  const g = windowScales.geometryOf(name);
  const d = g && displays?.find((x) => x.id === g.displayId);
  return d && displays ? displayLabel(d, displays).split(' · ')[0] : undefined;
}

/** Where a new window goes when it has no saved place: beside the main window, a step further for each one open. */
function defaultFeatures(n: number): string {
  const w = Math.round(Math.min(1500, Math.max(900, window.outerWidth * 0.55)));
  const h = Math.round(Math.min(1000, Math.max(640, window.outerHeight * 0.75)));
  const left = Math.round(window.screenX + 80 + 48 * n);
  const top = Math.round(window.screenY + 60 + 40 * n);
  return `left=${left},top=${top},width=${w},height=${h}`;
}

class WorkspaceWindows {
  private open = new Map<string, OpenWindow>();
  private listeners = new Set<() => void>();
  private snapshot: OpenWindow[] = [];
  private persistTimer?: number;
  /** The app is quitting or the page is going away: windows that close now stay in the saved list. */
  private frozen = false;
  private restored = false;

  constructor() {
    docks.hooks = { close: (name) => this.close(name), changed: () => this.persistSoon() };
  }

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  };

  /** The windows open now (a stable array between changes, for React). */
  list = (): OpenWindow[] => this.snapshot;

  private emit(): void {
    this.snapshot = [...this.open.values()];
    for (const cb of this.listeners) cb();
  }

  /** Watches what the saved list depends on (each window's place), and the page going away. The main window calls it once. */
  start(): () => void {
    refreshDisplays();
    const offGeometry = windowScales.subscribe(() => {
      refreshDisplays();
      if (this.open.size) this.persistSoon();
    });
    // the page going away: the list is kept as it is, and the windows it drew close with it (a browser keeps a window by
    // its name, so one left open would be taken over, not reopened, by the next page; the desktop app closes them itself)
    const onLeave = () => {
      void this.freeze();
      for (const o of this.open.values()) {
        try {
          o.win.close();
        } catch {
          // already gone
        }
      }
    };
    window.addEventListener('beforeunload', onLeave);
    return () => {
      offGeometry();
      window.removeEventListener('beforeunload', onLeave);
    };
  }

  /** Opens a workspace in a window of its own, or brings forward the window already showing it. */
  async openWorkspace(workspaceId: string, opts: { placement?: WindowPlacement; id?: string; quiet?: boolean } = {}): Promise<OpenWindow | undefined> {
    const st = useWorkspaces.getState();
    const ws = st.workspaces.find((w) => w.id === workspaceId);
    const say = (text: string, kind: 'warn' | 'info' = 'warn') => {
      if (!opts.quiet) useApp.getState().toast(text, kind);
    };
    if (!ws) return undefined;
    const shown = docks.byWorkspace(workspaceId);
    if (shown) {
      shown.focusWindow();
      say(`“${ws.name}” is open in ${shown.isMain ? 'the main window' : 'its own window'}.`, 'info');
      return shown.isMain ? undefined : this.open.get(shown.name);
    }
    if (!desktop.canPopout) return void say('Workspaces open in their own windows once the Lattice Aspect desktop app is updated.');
    if (this.open.size >= WS_LIMITS.windows) return void say(`At most ${WS_LIMITS.windows} workspace windows can be open at a time.`);
    if (docks.sharesPanels(ws, docks.main)) return void say(`“${ws.name}” shares panels with a workspace open in another window, so it cannot open beside it.`);
    const id = opts.id && !this.open.has(`${WORKSPACE_WINDOW_PREFIX}${opts.id}`) ? opts.id : rand();
    const name = `${WORKSPACE_WINDOW_PREFIX}${id}`;
    const p = opts.placement?.bounds;
    const features = p ? `left=${p.x},top=${p.y},width=${p.width},height=${p.height}` : defaultFeatures(this.open.size);
    const win = window.open(POPOUT_URL, name, features);
    if (!win) return void say('The workspace couldn’t open in a new window.');
    const loaded = await new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => resolve(false), 15_000);
      try {
        win.addEventListener('load', () => {
          window.clearTimeout(timer);
          resolve(true);
        }, { once: true });
      } catch {
        window.clearTimeout(timer);
        resolve(false);
      }
    });
    if (!loaded || win.closed || !win.document?.body) {
      try { win.close(); } catch { /* already gone */ }
      return void say('The workspace couldn’t open in a new window.');
    }
    const doc = win.document;
    const stopStyles = mirrorStyles(doc);
    const stopLook = mirrorLook(doc.documentElement);
    const root = doc.createElement('div');
    root.className = 'sw-wswin-root';
    doc.body.appendChild(root);
    const ctrl = docks.create(name);
    ctrl.bindWindow(win, workspaceId);
    const entry: OpenWindow = { id, name, win, root, ctrl };
    this.open.set(name, entry);
    // the same keys, overlays, pointer response, monitor scale and form as any app window
    overlays.watch(doc);
    const offKeys = attachWindowKeys(win);
    const offResponse = attachResponseLayer(doc);
    // its own styled tooltips, for its own document (UI package 2)
    const offTips = attachTooltips(doc);
    windowScales.attach(win, () => ctrl.api?.panels.map((x) => x.id) ?? []);
    // its own theme: this window's workspace's, never a copy of the main window's
    themeHosts.attach(doc, 'window', () => ctrl.wsId());
    if (opts.placement) desktop.bridge?.windows?.place(name, opts.placement);
    // its own title: the workspace's name
    const title = () => {
      const w = ctrl.ws();
      const t = `${w?.name ?? 'Workspace'} · Lattice Aspect`;
      if (doc.title !== t) doc.title = t;
    };
    title();
    const offTitle = useWorkspaces.subscribe(title);
    // closed by its own X (or by the app): what it shows is saved once, and it leaves the list unless the app is quitting
    let gone = false;
    const closed = () => {
      if (gone) return;
      gone = true;
      offTitle();
      offKeys();
      offResponse();
      offTips();
      stopStyles();
      stopLook();
      themeHosts.detach(doc);
      window.clearInterval(poll);
      void ctrl.freeze().finally(() => {
        this.open.delete(name);
        docks.drop(name);
        this.emit();
        if (!this.frozen) this.persistSoon();
      });
    };
    win.addEventListener('beforeunload', closed);
    win.addEventListener('pagehide', closed);
    // a window torn down without its unload events (the shell destroying it) is noticed too
    const poll = window.setInterval(() => {
      if (win.closed) closed();
    }, 1000);
    this.emit();
    this.persistSoon();
    return entry;
  }

  /** Closes a workspace window. Its arrangement is saved first; nothing it shows is stopped. */
  async close(name: string): Promise<void> {
    const entry = this.open.get(name);
    if (!entry) return;
    await entry.ctrl.freeze();
    try {
      entry.win.close();
    } catch {
      // already gone
    }
    // wait for its own close handling (at most a second and a half)
    for (let i = 0; i < 30 && this.open.has(name); i++) await new Promise((r) => window.setTimeout(r, 50));
  }

  /** Shows a workspace window's workspace in the main window instead, and closes the window. */
  async toMain(name: string): Promise<void> {
    const entry = this.open.get(name);
    const id = entry?.ctrl.wsId();
    if (!entry || !id) return;
    await this.close(name);
    await docks.main.switchTo(id);
    docks.main.focusWindow();
  }

  /** The windows saved when the app last ran, reopened where they were (once, as the app starts). */
  async restore(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    // the desktop app's own list: a browser tab (the remote door) neither reopens it nor, with its popup blocker, empties it
    if (!desktop.available) return;
    const st = useWorkspaces.getState();
    const saved = sanitizeWindows(st.prefs.windows ?? [], new Set(st.workspaces.map((w) => w.id)));
    for (const w of saved) {
      if (w.workspaceId === st.activeId) continue;
      await this.openWorkspace(w.workspaceId, { ...(w.placement ? { placement: w.placement } : {}), id: w.id, quiet: true });
    }
    // anything that could not reopen leaves the list
    this.persistSoon();
  }

  /** The list as it is now: each window's workspace and where it is. */
  current(): WorkspaceWindow[] {
    return [...this.open.values()].flatMap((o) => {
      const workspaceId = o.ctrl.wsId();
      const placement = windowScales.placementOf(o.name);
      return workspaceId ? [{ id: o.id, workspaceId, ...(placement ? { placement } : {}) }] : [];
    });
  }

  private persistSoon(): void {
    window.clearTimeout(this.persistTimer);
    this.persistTimer = window.setTimeout(() => void this.persist(), PERSIST_DELAY);
  }

  async persist(): Promise<void> {
    window.clearTimeout(this.persistTimer);
    // windows opened in a browser tab last only as long as it (see restore)
    if (useWorkspaces.getState().readOnly || !desktop.available) return;
    const windows = this.current();
    if (JSON.stringify(windows) === JSON.stringify(useWorkspaces.getState().prefs.windows ?? [])) return;
    useWorkspaces.getState().setPrefs({ windows });
    await draftWrite('workspace:windows', () => wsApi.prefs({ windows }));
  }

  /** Quitting or reloading: the list is saved as it is, and windows closing now stay in it for the next start. */
  freeze(): Promise<void> {
    if (this.frozen) return Promise.resolve();
    const done = this.persist();
    this.frozen = true;
    return done;
  }

  unfreeze(): void {
    this.frozen = false;
  }
}

export const workspaceWindows = new WorkspaceWindows();
