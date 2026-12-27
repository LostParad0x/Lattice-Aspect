import { popoutZoom, windowForm, type WindowForm, type WindowGeometry, type WindowPlacement } from '@shared/windows';
import { desktop } from './desktop';
import { autoScaleForDisplay } from './scale';

/**
 * Every app window at its own monitor's scale and in its own form (2026-10-24, docs/MULTI-MONITOR.md).
 *
 * The main page and its popout windows share one script, one store and one connection to the service, so a second
 * window never opens a second conversation and closing one only unmounts views. What differs per window is presentation:
 * - Scale. Electron keeps one zoom factor for every same-origin window (measured), so the main window's interface scale
 *   reaches every popout. A popout corrects it with CSS zoom on its own document: its monitor's scale over the shared one.
 * - Form. `data-form` on each window's root is landscape, portrait or narrow, from that window's own size; CSS and
 *   panels read it, so a portrait window restacks instead of shrinking a landscape arrangement.
 * - Place. The desktop shell reports where each window is (box, monitor, maximized); a popout's place is saved with the
 *   workspace's layout and given back to it when the layout reopens it (onto another monitor when its own is gone).
 * Nothing here sends, starts or retargets anything.
 */

type Listener = () => void;

export class WindowsController {
  private geometry = new Map<string, WindowGeometry>();
  private popups = new Map<string, Window>();
  /** Saved places for popouts the layout is reopening, by a panel id each window shows. */
  private pending = new Map<string, WindowPlacement>();
  private listeners = new Set<Listener>();
  private shared = 1;
  private mode: 'auto' | 'fixed' = 'auto';
  private fixed = 1;
  private stop?: () => void;

  /** Starts listening to the desktop shell (the main window calls this once). In a browser tab only forms apply. */
  start(): () => void {
    this.stop?.();
    const offs: Array<() => void> = [];
    const onMain = () => this.formMain();
    window.addEventListener('resize', onMain);
    offs.push(() => window.removeEventListener('resize', onMain));
    this.formMain();
    const w = desktop.bridge?.windows;
    if (w) {
      offs.push(w.onGeometry((list) => this.setGeometry(list)));
      void w.geometry().then((list) => { if (list) this.setGeometry(list); }).catch(() => undefined);
    }
    this.stop = () => offs.forEach((f) => f());
    return () => { this.stop?.(); this.stop = undefined; };
  }

  /** Something changed that a window's scale or the saved arrangement depends on. */
  subscribe(cb: Listener): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  /** The main window's applied scale (the zoom every window shares) and how the user chose it. */
  setMain(scale: number, mode: 'auto' | 'fixed', fixed: number): void {
    this.shared = scale > 0 ? scale : 1;
    this.mode = mode;
    this.fixed = fixed;
    for (const [name, win] of this.popups) this.apply(name, win);
    this.formMain();
  }

  /** A panel group opened in its own window: scale it for its monitor, give it its form and its saved place. */
  attach(win: Window, panels: () => string[]): void {
    const name = win.name;
    if (!name) return;
    this.popups.set(name, win);
    const onResize = () => this.apply(name, win);
    win.addEventListener('resize', onResize);
    win.addEventListener('pagehide', () => {
      win.removeEventListener('resize', onResize);
      if (this.popups.get(name) === win) this.popups.delete(name);
    });
    this.apply(name, win);
    // a restored group may receive its panels just after its window opens
    const place = (retry: boolean) => {
      const ids = panels();
      const id = ids.find((p) => this.pending.has(p));
      if (!id) {
        if (retry && this.pending.size) window.setTimeout(() => place(false), 300);
        return;
      }
      const placement = this.pending.get(id)!;
      // used once: the same panels opening in a window later are not moved back
      for (const [p, v] of [...this.pending]) if (v === placement) this.pending.delete(p);
      desktop.bridge?.windows?.place(name, placement);
    };
    place(true);
  }

  /** Saved places for the popouts a layout is about to reopen (keyed by a panel each one shows). */
  expect(placements: Array<{ panelIds: string[]; placement: WindowPlacement }>): void {
    this.pending.clear();
    for (const { panelIds, placement } of placements) for (const p of panelIds) this.pending.set(p, placement);
  }

  /**
   * Where the window with this frame name is now, to save with the layout, the workspace windows or a preset; with its
   * monitor described when the shell said (2026-11-06, shared/windows.ts `MonitorDescriptor`), so a renumbered monitor is
   * found again.
   */
  placementOf(name: string): WindowPlacement | undefined {
    const g = this.geometry.get(name);
    return g ? { bounds: g.bounds, displayId: g.displayId, maximized: g.maximized, ...(g.monitor ? { monitor: g.monitor } : {}) } : undefined;
  }

  geometryOf(name: string): WindowGeometry | undefined {
    return this.geometry.get(name);
  }

  /**
   * The scale a popout shows at: the chosen one; automatic, the main window's own beside it on the same monitor (so the
   * two read alike), and on another monitor that monitor's.
   */
  targetFor(name: string): number {
    if (this.mode === 'fixed') return this.fixed;
    const g = this.geometry.get(name);
    if (!g || g.displayId === this.geometry.get('main')?.displayId) return this.shared;
    return autoScaleForDisplay(g.workArea);
  }

  private setGeometry(list: WindowGeometry[]): void {
    const before = new Map(this.geometry);
    this.geometry = new Map(list.map((g) => [g.name, g]));
    for (const [name, win] of this.popups) this.apply(name, win);
    const moved = list.some((g) => g.name !== 'main' && JSON.stringify(before.get(g.name)) !== JSON.stringify(g));
    const mainMoved = JSON.stringify(before.get('main')) !== JSON.stringify(this.geometry.get('main'));
    if (moved || mainMoved) for (const cb of this.listeners) cb();
  }

  private apply(name: string, win: Window): void {
    let root: HTMLElement;
    try {
      if (win.closed) return;
      root = win.document.documentElement;
    } catch {
      return;
    }
    const zoom = popoutZoom(this.targetFor(name), this.shared);
    root.style.zoom = zoom === 1 ? '' : String(zoom);
    setForm(root, windowForm(win.innerWidth / zoom, win.innerHeight / zoom));
    // the workspace frame is set on the main window's <html>; a popout's blank page (popout.html) has only its own
    // attributes, so without this it would not show the frame. Its theme (and with it data-identity) is its own theme
    // host's to write (themes/runtime.ts, attached in DockHost.tsx): a panel window shows its owning workspace's theme
    for (const attr of LOOK_ATTRIBUTES) {
      const value = document.documentElement.getAttribute(attr);
      if (value === null) root.removeAttribute(attr);
      else if (root.getAttribute(attr) !== value) root.setAttribute(attr, value);
    }
  }

  private formMain(): void {
    setForm(document.documentElement, windowForm(window.innerWidth, window.innerHeight));
  }
}

const LOOK_ATTRIBUTES = ['data-frame'] as const;

function setForm(root: HTMLElement, form: WindowForm): void {
  if (root.dataset.form !== form) root.dataset.form = form;
}

export const windowScales = new WindowsController();
