import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Home, RotateCw, ShieldAlert } from 'lucide-react';
import { desktop, type PreviewState } from '../../workspaces/desktop';
import { useDragging } from '../../workspaces/overlays';
import { previewSentence } from './words';

/**
 * An open preview (package P3): the desktop shell's sandboxed view of another person's app (desktop/preview.ts), laid over
 * this placeholder as the Browser panel's page is. The shell keeps it in an in-memory session of its own, with no preload,
 * no Node and no bridge, loading only this PC's tunnel to that one app; permissions, downloads, pop-ups and navigation
 * elsewhere are refused and said here. While a menu or dialog covers the placeholder, a still picture stands in.
 */

type Placed = { window: string; x: number; y: number; w: number; h: number } | null;

export function PreviewSurface({ projectId, previewId, label, owner, visible = true, onDisconnected }: { projectId: string; previewId: string; label: string; owner: string; visible?: boolean; onDisconnected?: string | null }) {
  const bridge = desktop.bridge?.collab?.preview;
  const target = { projectId, previewId };
  const [state, setState] = useState<PreviewState>();
  const [frozen, setFrozen] = useState<string | null | undefined>(undefined);
  const host = useRef<HTMLDivElement>(null);
  const placed = useRef<Placed | undefined>(undefined);
  const covering = useRef(false);
  const busy = useRef(false);
  const dragging = useDragging();

  useEffect(() => {
    if (!bridge) return;
    return bridge.onState((s) => { if (s.projectId === projectId && s.previewId === previewId) setState(s); });
  }, [bridge, projectId, previewId]);

  const shown = visible && !onDisconnected;
  const place = useCallback(async () => {
    const el = host.current;
    if (!bridge || !el || busy.current) return;
    const doc = el.ownerDocument, win = doc.defaultView;
    const r = el.getBoundingClientRect();
    const show = shown && r.width > 4 && r.height > 4 && doc.visibilityState === 'visible';
    const covered = show ? dragging || isCovered(doc, el, r) : false;
    const next: Placed = show && !covered ? { window: doc === document ? 'main' : win?.name || 'main', x: r.left, y: r.top, w: r.width, h: r.height } : null;
    const prev = placed.current;
    if (prev !== undefined && JSON.stringify(prev) === JSON.stringify(next)) return;
    if (next === null && prev && covered && !covering.current) {
      busy.current = true; covering.current = true;
      try { setFrozen(await bridge.snapshot(target).catch(() => null)); } finally { busy.current = false; }
    }
    if (next) { covering.current = false; setFrozen(undefined); }
    placed.current = next;
    bridge.place(target, next ? { window: next.window, rect: { x: next.x, y: next.y, width: next.w, height: next.h } } : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, projectId, previewId, shown, dragging]);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    void place();
    const win = el.ownerDocument.defaultView ?? window;
    const RO = win.ResizeObserver ?? ResizeObserver;
    const ro = new RO(() => void place());
    ro.observe(el);
    win.addEventListener('resize', place);
    const t = win.setInterval(() => void place(), 200);
    return () => { ro.disconnect(); win.removeEventListener('resize', place); win.clearInterval(t); };
  }, [place]);
  useEffect(() => () => { bridge?.place({ projectId, previewId }, null); placed.current = undefined; }, [bridge, projectId, previewId]);

  const command = (cmd: 'back' | 'forward' | 'reload' | 'home' | 'dismiss') => { void bridge?.command(target, cmd).then(setState).catch(() => undefined); };
  const blocked = state?.blocked;
  return <div className="p3-preview">
    <div className="p3-preview-bar">
      <button className="sw-icon-btn" onClick={() => command('back')} disabled={!state?.canGoBack} aria-label="Back" title="Back"><ArrowLeft size={14} /></button>
      <button className="sw-icon-btn" onClick={() => command('forward')} disabled={!state?.canGoForward} aria-label="Forward" title="Forward"><ArrowRight size={14} /></button>
      <button className="sw-icon-btn" onClick={() => command('reload')} aria-label="Reload" title="Reload"><RotateCw size={13} /></button>
      <button className="sw-icon-btn" onClick={() => command('home')} aria-label="Back to the app’s start" title="Back to the app’s start"><Home size={13} /></button>
      <span className="p3-preview-words">{previewSentence(label, owner)}</span>
    </div>
    {blocked ? <div className="sw-banner warn ed-banner" role="status">
      <ShieldAlert size={13} aria-hidden />
      <span className="grow">{blockedWords(blocked)}</span>
      <button className="btn sm ghost" onClick={() => command('dismiss')}>Dismiss</button>
    </div> : null}
    <div className="br-host p3-preview-host" ref={host}>
      {onDisconnected ? <div className="br-start" role="alert"><ShieldAlert size={22} aria-hidden /><p>{onDisconnected}</p></div>
        : state?.error ? <div className="br-start" role="alert"><ShieldAlert size={22} aria-hidden /><p>The app did not load: {state.error.description || 'unknown error'} ({state.error.code}).</p><button className="btn sm" onClick={() => command('reload')}>Try again</button></div>
          : frozen ? <img className="br-frozen" src={frozen} alt="" draggable={false} />
            : frozen === null ? <div className="br-start faint">The preview is paused while something covers it.</div> : null}
    </div>
  </div>;
}

function blockedWords(b: NonNullable<PreviewState['blocked']>): string {
  switch (b.kind) {
    case 'popup': return `The app tried to open a new window (${b.detail}). Previews stay on their own app.`;
    case 'permission': return `The app asked for ${b.detail.replace(/[-_]/g, ' ')}. Previews never grant it.`;
    case 'download': return `The app offered a download (${b.detail}). Previews do not download files.`;
    default: return `The app tried to go to ${b.detail}, outside the preview. It was not opened.`;
  }
}

function isCovered(doc: Document, el: HTMLElement, r: DOMRect): boolean {
  for (const x of [r.left + 3, r.left + r.width / 2, r.right - 3])
    for (const y of [r.top + 3, r.top + r.height / 2, r.bottom - 3]) {
      const top = doc.elementFromPoint(x, y);
      if (top && top !== el && !el.contains(top)) return true;
    }
  return false;
}
