import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Copy, ExternalLink, Globe, Lock, MoreHorizontal, RotateCw, ShieldAlert, Wrench, X } from 'lucide-react';
import type { PanelProps } from './types';
import { desktop, type BrowserState } from '../workspaces/desktop';
import { openMenuAt, type MenuEntry } from '../workspaces/Menu';
import { openPalette } from '../workspaces/keys';
import { useDragging } from '../workspaces/overlays';
import { useApp } from '../store';
import { copyText } from './util';
import { isCovered } from './laid-page';

/**
 * The Browser panel: a web page in an isolated view the desktop app lays over this panel. The page has no access to
 * Agentic OS (no bridge, its own session, the app's service is unreachable from it) and none to the user's own
 * browser. Sign-ins last until Agentic OS quits. Pop-ups, permission requests and downloads are refused and shown
 * here. While a menu, a dialog or another panel covers this one, a still picture stands in for the page (a native view
 * would otherwise cover them).
 */

/** Turns what was typed into a web address, or undefined (search is not built in, so nothing is sent anywhere). */
export function toUrl(input: string): string | undefined {
  const t = input.trim();
  if (!t || /\s/.test(t)) return undefined;
  if (/^https?:\/\//i.test(t)) return t;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/\S*)?$/i.test(t)) return `http://${t}`;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/\S*)?$/i.test(t)) return `https://${t}`;
  return undefined;
}

const browserError = (err: unknown) => (err instanceof Error ? err.message : String(err))
  .replace(/^Error invoking remote method ['"]aos:browser:[\w-]+['"]:\s*(?:Error:\s*)?/i, '');

type Placed = { window: string; x: number; y: number; w: number; h: number } | null;

export default function BrowserPanel({ panelId, params, setParams, setTitle, visible, popout }: PanelProps) {
  const bridge = desktop.bridge;
  const toast = useApp((s) => s.toast);
  const startUrl = typeof params.url === 'string' ? params.url : undefined;
  const trusted = params.trusted === true;
  const [state, setState] = useState<BrowserState>();
  const [address, setAddress] = useState(startUrl ?? '');
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string>();
  const [frozen, setFrozen] = useState<string | null | undefined>(undefined);
  const [pending, setPending] = useState(!trusted && !!startUrl);
  const host = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const placed = useRef<Placed | undefined>(undefined);
  const covering = useRef(false);
  const busy = useRef(false);
  const dragging = useDragging();

  // the page's view exists while this panel does (a closed panel's page is closed)
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    void bridge.browser
      .create(panelId, { url: trusted ? startUrl : undefined })
      .then((s) => live && setState(s))
      .catch((err) => live && setError(browserError(err)));
    const offState = bridge.browser.onState((s) => {
      if (s.id !== panelId) return;
      setState(s);
    });
    const offKey = bridge.browser.onKey((k) => {
      if (k.id !== panelId) return;
      if (k.key === 'palette') openPalette();
      else {
        addressRef.current?.focus();
        addressRef.current?.select();
      }
    });
    return () => {
      live = false;
      offState();
      offKey();
      bridge.browser.destroy(panelId);
    };
    // created once per panel; later addresses are navigations
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, panelId]);

  // the address the page is on is kept with the panel (so a reopened panel comes back to it)
  useEffect(() => {
    if (!state?.url || !/^https?:\/\//i.test(state.url)) return;
    if (!editing) setAddress(state.url);
    if (state.url !== startUrl || !trusted) setParams({ url: state.url, trusted: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.url]);
  useEffect(() => {
    if (state?.title) setTitle(state.title);
    else if (state?.url) setTitle(hostOf(state.url));
    else setTitle('Browser');
  }, [state?.title, state?.url, setTitle]);

  const showPage = !!state?.url && !state.error && !pending;

  // where the page shows: over the placeholder, unless the panel is hidden or something covers it
  const place = useCallback(async () => {
    const el = host.current;
    if (!bridge || !el || busy.current) return;
    const doc = el.ownerDocument;
    const win = doc.defaultView;
    const r = el.getBoundingClientRect();
    const shown = visible && showPage && r.width > 4 && r.height > 4 && doc.visibilityState === 'visible';
    // during a drag the page steps aside everywhere, so drop targets can show over this panel too
    const covered = shown ? dragging || isCovered(doc, el, r) : false;
    const next: Placed = shown && !covered ? { window: doc === document ? 'main' : win?.name || 'main', x: r.left, y: r.top, w: r.width, h: r.height } : null;
    const prev = placed.current;
    if (prev !== undefined && JSON.stringify(prev) === JSON.stringify(next)) return;
    if (next === null && prev && covered && !covering.current) {
      // a still picture first, so whatever covers the panel is never hidden behind the page
      busy.current = true;
      covering.current = true;
      try {
        const shot = await bridge.browser.snapshot(panelId).catch(() => null);
        setFrozen(shot);
      } finally {
        busy.current = false;
      }
    }
    if (next) {
      covering.current = false;
      setFrozen(undefined);
    }
    placed.current = next;
    bridge.browser.place(panelId, next ? { window: next.window, rect: { x: next.x, y: next.y, width: next.w, height: next.h }, zoom: 1 } : null);
  }, [bridge, panelId, visible, showPage, dragging]);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    void place();
    // the window the panel is in now (it moves between the main window and popouts; a closed window's timers stop)
    const win = el.ownerDocument.defaultView ?? window;
    const RO = win.ResizeObserver ?? ResizeObserver;
    const ro = new RO(() => void place());
    ro.observe(el);
    win.addEventListener('resize', place);
    // menus, dialogs, a drag in progress or a floating panel may cover this one at any moment
    const t = win.setInterval(() => void place(), 200);
    return () => {
      ro.disconnect();
      win.removeEventListener('resize', place);
      win.clearInterval(t);
    };
  }, [place, popout]);
  useEffect(
    () => () => {
      bridge?.browser.place(panelId, null);
    },
    [bridge, panelId],
  );

  const go = async (raw: string) => {
    if (!bridge) return;
    const url = toUrl(raw);
    if (!url) return toast('Enter a web address, such as example.com or localhost:5173. Search is not built in.', 'warn');
    setEditing(false);
    setPending(false);
    setError(undefined);
    try {
      setState(await bridge.browser.navigate(panelId, url));
      setParams({ url, trusted: true });
    } catch (err) {
      setError(browserError(err));
    }
  };
  const command = async (cmd: 'back' | 'forward' | 'reload' | 'stop' | 'devtools' | 'dismiss') => {
    if (!bridge) return;
    try {
      setState(await bridge.browser.command(panelId, cmd));
    } catch (err) {
      setError(browserError(err));
    }
  };

  const more = (el: HTMLElement) => {
    const entries: MenuEntry[] = [
      { id: 'copy', label: 'Copy address', icon: <Copy size={13} />, disabled: !state?.url, onSelect: () => state?.url && void copyText(state.url, toast) },
      { id: 'devtools', label: 'Page developer tools', icon: <Wrench size={13} />, disabled: !state?.url, onSelect: () => void command('devtools') },
    ];
    openMenuAt(el, entries, 'Browser');
  };

  const secure = state?.url?.startsWith('https://');
  const blocked = state?.blocked;
  return (
    <div className="sw-fill sw-browser">
      <div className="br-bar">
        <button className="sw-icon-btn" onClick={() => void command('back')} disabled={!state?.canGoBack} aria-label="Back" title="Back">
          <ArrowLeft size={14} />
        </button>
        <button className="sw-icon-btn" onClick={() => void command('forward')} disabled={!state?.canGoForward} aria-label="Forward" title="Forward">
          <ArrowRight size={14} />
        </button>
        <button className="sw-icon-btn" onClick={() => void command(state?.loading ? 'stop' : 'reload')} disabled={!state?.url} aria-label={state?.loading ? 'Stop' : 'Reload'} title={state?.loading ? 'Stop' : 'Reload'}>
          {state?.loading ? <X size={14} /> : <RotateCw size={13} />}
        </button>
        <form
          className="br-address"
          onSubmit={(e) => {
            e.preventDefault();
            void go(address);
          }}
        >
          {state?.url ? secure ? <Lock size={11} className="br-lock" aria-label="Secure connection" /> : <ShieldAlert size={11} className="br-insecure" aria-label="Not a secure connection" /> : <Globe size={12} className="faint" aria-hidden />}
          <input
            ref={addressRef}
            value={address}
            onChange={(e) => (setAddress(e.target.value), setEditing(true))}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={() => {
              setEditing(false);
              if (state?.url) setAddress(state.url);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setAddress(state?.url ?? '');
                setEditing(false);
                e.currentTarget.blur();
              }
            }}
            placeholder="Enter a web address"
            aria-label="Web address"
            spellCheck={false}
          />
          {state?.loading ? <span className="br-progress" aria-hidden /> : null}
        </form>
        {state?.url && secure ? (
          <a className="sw-icon-btn" href={state.url} target="_blank" rel="noreferrer" aria-label="Open in your own browser" title="Open in your own browser">
            <ExternalLink size={13} />
          </a>
        ) : null}
        <button className="sw-icon-btn" onClick={(e) => more(e.currentTarget)} aria-label="More browser actions" title="More">
          <MoreHorizontal size={14} />
        </button>
      </div>
      {blocked ? (
        <div className="sw-banner warn ed-banner" role="status">
          <ShieldAlert size={13} aria-hidden />
          <span className="grow">{blockedText(blocked)}</span>
          {blocked.kind === 'popup' && toUrl(blocked.detail) ? (
            <button className="btn sm" onClick={() => void go(blocked.detail)}>
              Open it here
            </button>
          ) : null}
          <button className="btn sm ghost" onClick={() => void command('dismiss')}>
            Dismiss
          </button>
        </div>
      ) : null}
      {error ? (
        <div className="sw-banner warn ed-banner" role="alert">
          <ShieldAlert size={13} aria-hidden /> <span className="grow">{error}</span>
          <button className="btn sm ghost" onClick={() => setError(undefined)}>
            Dismiss
          </button>
        </div>
      ) : null}
      <div className="br-host" ref={host}>
        {pending && startUrl ? (
          <div className="br-start">
            <Globe size={22} aria-hidden />
            <p>This panel came with an address:</p>
            <code>{startUrl}</code>
            <button className="btn sm primary" onClick={() => void go(startUrl)}>
              Open it
            </button>
          </div>
        ) : state?.error ? (
          <div className="br-start" role="alert">
            <ShieldAlert size={22} aria-hidden />
            <p>
              The page could not be opened: {state.error.description || 'unknown error'} ({state.error.code}).
            </p>
            <code>{state.error.url}</code>
            <button className="btn sm" onClick={() => void go(state.error!.url || state.url)}>
              Try again
            </button>
          </div>
        ) : !state?.url ? (
          <div className="br-start">
            <Globe size={22} aria-hidden />
            <p>Enter an address above. Pages here are kept apart from Lattice Aspect and from your own browser, and sign-ins last only until Lattice Aspect quits.</p>
            <p className="faint tiny">Local previews work too, such as localhost:5173.</p>
          </div>
        ) : frozen ? (
          <img className="br-frozen" src={frozen} alt="" draggable={false} />
        ) : frozen === null ? (
          <div className="br-start faint">The page is paused while something covers it.</div>
        ) : null}
      </div>
    </div>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function blockedText(b: NonNullable<BrowserState['blocked']>): string {
  switch (b.kind) {
    case 'popup':
      return `A pop-up was blocked: ${b.detail}`;
    case 'permission':
      return `The page asked for ${b.detail.replace(/[-_]/g, ' ')}. The Browser panel does not grant it.`;
    case 'download':
      return `Downloads are off in the Browser panel (${b.detail}).`;
    default:
      return `The page tried to open ${b.detail}, which the Browser panel does not load.`;
  }
}
