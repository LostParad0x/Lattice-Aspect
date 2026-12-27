import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { desktop, type BrowserState } from '../workspaces/desktop';
import { openPalette } from '../workspaces/keys';
import { useDragging } from '../workspaces/overlays';

/**
 * A web page the desktop app lays over an element of the page: the Browser panel's mechanism (desktop/browser.ts, one
 * sandboxed view per id in its own in-memory session, no bridge, never the app's service), used by the Advanced Workflow
 * Editor for ComfyUI's page. The Browser panel keeps its own copy of the placement (BrowserPanel.tsx) and shares isCovered.
 */

/** True when anything (a menu, a dialog, a floating panel, a drop target) lies over the placeholder. */
export function isCovered(doc: Document, el: HTMLElement, r: DOMRect): boolean {
  const xs = [r.left + 3, r.left + r.width / 2, r.right - 3];
  const ys = [r.top + 3, r.top + r.height / 2, r.bottom - 3];
  for (const x of xs)
    for (const y of ys) {
      const top = doc.elementFromPoint(x, y);
      if (top && top !== el && !el.contains(top)) return true;
    }
  return false;
}

type Placed = { window: string; x: number; y: number; w: number; h: number } | null;
export type LaidCommand = 'reload' | 'devtools' | 'dismiss';

/**
 * The view for `id` exists while `url` is given (in the desktop app; elsewhere this does nothing). It is laid over `host`
 * while `shown` and nothing covers it; while something covers it, `frozen` is a still picture of it (null when none could
 * be taken). The app's palette keys pressed in the page open the palette.
 */
export function useLaidPage({ id, url, shown, host, popout }: { id: string; url?: string; shown: boolean; host: RefObject<HTMLElement | null>; popout?: boolean }) {
  const bridge = desktop.bridge;
  const [state, setState] = useState<BrowserState>();
  const [error, setError] = useState<string>();
  const [frozen, setFrozen] = useState<string | null | undefined>(undefined);
  const placed = useRef<Placed | undefined>(undefined);
  const covering = useRef(false);
  const busy = useRef(false);
  const dragging = useDragging();

  useEffect(() => {
    if (!bridge || !url) return;
    let live = true;
    setError(undefined);
    void bridge.browser
      .create(id, { url })
      .then((s) => live && setState(s))
      .catch((err) => live && setError((err as Error).message));
    const offState = bridge.browser.onState((s) => {
      if (s.id === id) setState(s);
    });
    const offKey = bridge.browser.onKey((k) => {
      if (k.id === id && k.key === 'palette') openPalette();
    });
    return () => {
      live = false;
      offState();
      offKey();
      placed.current = undefined;
      bridge.browser.destroy(id);
    };
  }, [bridge, id, url]);

  const place = useCallback(async () => {
    const el = host.current;
    if (!bridge || !url || !el || busy.current) return;
    const doc = el.ownerDocument;
    const win = doc.defaultView;
    const r = el.getBoundingClientRect();
    const show = shown && r.width > 4 && r.height > 4 && doc.visibilityState === 'visible';
    // during a drag the page steps aside everywhere, so drop targets can show over this panel too
    const covered = show ? dragging || isCovered(doc, el, r) : false;
    const next: Placed = show && !covered ? { window: doc === document ? 'main' : win?.name || 'main', x: r.left, y: r.top, w: r.width, h: r.height } : null;
    const prev = placed.current;
    if (prev !== undefined && JSON.stringify(prev) === JSON.stringify(next)) return;
    if (next === null && prev && covered && !covering.current) {
      // a still picture first, so whatever covers the panel is never hidden behind the page
      busy.current = true;
      covering.current = true;
      try {
        setFrozen(await bridge.browser.snapshot(id).catch(() => null));
      } finally {
        busy.current = false;
      }
    }
    if (next) {
      covering.current = false;
      setFrozen(undefined);
    }
    placed.current = next;
    bridge.browser.place(id, next ? { window: next.window, rect: { x: next.x, y: next.y, width: next.w, height: next.h }, zoom: 1 } : null);
  }, [bridge, id, url, shown, dragging, host]);

  useEffect(() => {
    const el = host.current;
    if (!bridge || !url || !el) return;
    void place();
    // the window the panel is in now (it moves between the main window and popouts; a closed window's timers stop)
    const win = el.ownerDocument.defaultView ?? window;
    const RO = win.ResizeObserver ?? ResizeObserver;
    const ro = new RO(() => void place());
    ro.observe(el);
    const onResize = () => void place();
    win.addEventListener('resize', onResize);
    // menus, dialogs, a drag in progress or a floating panel may cover this one at any moment
    const t = win.setInterval(() => void place(), 200);
    return () => {
      ro.disconnect();
      win.removeEventListener('resize', onResize);
      win.clearInterval(t);
    };
  }, [place, bridge, url, host, popout]);

  const command = useCallback(
    (cmd: LaidCommand) => {
      if (!bridge || !url) return;
      bridge.browser.command(id, cmd).then(setState, (err: Error) => setError(err.message));
    },
    [bridge, id, url],
  );

  return { available: !!bridge, state, error, frozen, command };
}
