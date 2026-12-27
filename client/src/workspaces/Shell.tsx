import { useAgentLayout } from './useAgentLayout';
import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CircleAlert, LoaderCircle } from 'lucide-react';
import '../panels/team.css';
import { useApp } from '../store';
import { saveBeforeQuit } from './save-on-quit';
import { setShellNavigator } from '../store';
import { DialogHost } from '../components/Dialogs';
import { AskDialog, Modal } from '../components/ui';
import type { Toast } from '../store';
import { dock, docks } from './dock';
import { useWorkspaces } from './store';
import { DockHost } from './DockHost';
import { NavRail } from './NavRail';
import { TopBar } from './TopBar';
import { StatusBar } from './StatusBar';
import { Palette } from './Palette';
import { ShellSettings } from './ShellSettings';
import { GettingStarted, TourResume } from './GettingStarted';
import { FirstRunSetup } from '../setup/FirstRunSetup';
import { setupApi } from '../setup/api';
import { WhatsNew } from './WhatsNew';
import { usePrefsPatch } from './ScaleControls';
import { Backdrop } from './Backdrop';
import { MenuHost } from './Menu';
import { TooltipHost } from '../ui/TooltipHost';
import { ShareHost } from '../share/ShareDialogs';
import { makeNavigator } from './navigation';
import { attachWindowKeys, OPEN_SHORTCUTS, openShortcuts, setShortcutsOpener, SHORTCUTS } from './keys';
import { overlays } from './overlays';
import { desktop } from './desktop';
import { noteShown } from './modes';
import { noteApplied, scaleMode, textScaleOf, useEffectiveScale } from './scale';
import { windowScales } from './windows';
import { attachResponseLayer } from './response-layer';
import { IdentityMotif } from './IdentityMotif';
import { AgentStrip } from './AgentStrip';
import { ErrorDetails } from './AppBoundary';
import { moduleOn } from '../modules';
// the voice dock during a call (upgrade plan 5.2): loaded, and shown, only while the Voice module is on
const VoiceDock = lazy(() => import('../voice/VoiceDock').then((m) => ({ default: m.VoiceDock })));
const JoinLinks = lazy(() => import('../collab/JoinLinks'));
import { WorkspaceWindowsHost } from './WorkspaceWindows';
import { workspaceWindows } from './ownWindows';
import { PresetsDialog } from './PresetsDialog';
import { HomeOrStart } from './HomeOrStart';
import { useBeginner, useNoteUsedTools } from './beginner';
import { attachLastActive } from './lastActive';
import { wsApi } from './api';
import { OPEN_PRESETS } from './presets';

// the workspace frame (frame.ts): main.tsx sets it on <html> before the first render (after this module is loaded)
const frameOn = () => typeof document !== 'undefined' && document.documentElement.hasAttribute('data-frame');

/**
 * The spatial workspace shell (the owner’s direction, 2026-10-08): a compact top bar, the Workspaces and Panel Library
 * rail, and everything else for the arrangement the user builds. No hero, no slogans, no mandatory panels.
 */
export function Shell() {
  const ready = useApp((s) => s.ready);
  const fatal = useApp((s) => s.fatal);
  const modal = useApp((s) => s.modal);
  const setModal = useApp((s) => s.setModal);
  const askState = useApp((s) => s.askState);
  const settleAsk = useApp((s) => s.settleAsk);
  const toasts = useApp((s) => s.toasts);
  const dismissToast = useApp((s) => s.dismissToast);
  const reduced = useApp((s) => s.ws?.preferences.reducedMotion);
  const status = useWorkspaces((s) => s.status);
  const wsError = useWorkspaces((s) => s.error);
  const activeId = useWorkspaces((s) => s.activeId);
  const count = useWorkspaces((s) => s.workspaces.length);
  const prefs = useWorkspaces((s) => s.prefs);
  const [settings, setSettings] = useState<boolean | 'remote' | 'voice' | 'modules' | 'usage'>(false);
  const [presets, setPresets] = useState(false);
  // the keyboard cheat sheet, in the window it was asked for in
  const [sheet, setSheet] = useState<Window | null>(null);
  const recovery = useWorkspaces((s) => s.recovery);
  const readOnly = useWorkspaces((s) => s.readOnly);
  useAgentLayout(ready && status === 'ready' && !readOnly);
  // the tour: closed, open at a step, or paused while the user looks at a tool it opened
  const [guide, setGuide] = useState<{ step: number; paused: boolean } | null>(null);
  const patchPrefs = usePrefsPatch();
  const shellRef = useRef<HTMLDivElement>(null);

  // light and response (ide-horizon.css, response-layer.ts): attached before the first paint so the opening plays once
  useLayoutEffect(() => attachResponseLayer(document), []);
  useLayoutEffect(() => {
    const el = shellRef.current;
    el?.setAttribute('data-boot', '');
    const t = window.setTimeout(() => el?.removeAttribute('data-boot'), 1400);
    return () => window.clearTimeout(t);
  }, []);
  // each workspace that opens settles into place (the dock is laid out as the active workspace changes)
  const shown = status === 'ready' && ready ? activeId : undefined;
  useLayoutEffect(() => {
    const el = shellRef.current;
    if (!el || !shown) return;
    el.setAttribute('data-arrive', '');
    const t = window.setTimeout(() => el.removeAttribute('data-arrive'), 900);
    return () => {
      window.clearTimeout(t);
      el.removeAttribute('data-arrive');
    };
  }, [shown]);

  // a damaged or newer workspaces file is said once, as the app opens (the details stay in Settings)
  useEffect(() => {
    if (recovery) useApp.getState().toast(`${recovery.reason} Details are in Settings.`, 'warn');
  }, [recovery]);
  useEffect(() => {
    if (readOnly) useApp.getState().toast(readOnly, 'warn');
  }, [readOnly]);
  // when the owner was last here, for Home's "Since you were last here" (upgrade plan 2.5): at most one report a minute
  useEffect(() => attachLastActive(window, () => wsApi.active()), []);

  useEffect(() => {
    void useApp.getState().load();
    void useWorkspaces.getState().load();
    setShellNavigator(makeNavigator({ openSettings: (section) => setSettings(section ?? true), closeSettings: () => setSettings(false) }));
    overlays.watch(document);
    const detachKeys = attachWindowKeys(window);
    const stopWindows = windowScales.start();
    const stopWorkspaceWindows = workspaceWindows.start();
    // Quit keeps the popout windows in the saved arrangement, and the workspace windows in the saved list (they reopen
    // on the next start)
    const offQuit = desktop.bridge?.app?.onQuitting(() => saveBeforeQuit(() => dock.freeze(), () => workspaceWindows.freeze()));
    const offCancel = desktop.bridge?.app?.onQuitCancelled(() => {
      dock.unfreeze();
      workspaceWindows.unfreeze();
    });
    const openPresets = () => setPresets(true);
    window.addEventListener(OPEN_PRESETS, openPresets);
    setShortcutsOpener((win) => setSheet(win));
    const showShortcuts = () => openShortcuts();
    window.addEventListener(OPEN_SHORTCUTS, showShortcuts);
    // an arrangement in progress is saved when the window goes away
    const flush = () => void dock.flush();
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flush);
    return () => {
      setShellNavigator(undefined);
      detachKeys();
      stopWindows();
      stopWorkspaceWindows();
      window.removeEventListener(OPEN_PRESETS, openPresets);
      setShortcutsOpener(undefined);
      window.removeEventListener(OPEN_SHORTCUTS, showShortcuts);
      offQuit?.();
      offCancel?.();
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flush);
    };
  }, []);

  // the workspace windows open when the app last ran come back where they were (2026-11-03)
  const windowsDue = status === 'ready' && ready;
  useEffect(() => {
    if (windowsDue) void workspaceWindows.restore();
  }, [windowsDue]);

  // The first-run setup (upgrade plan 5.3) comes before the tour: on a start with no vault and no project, until it is
  // finished or dismissed once (the service remembers that in workspace.json). Settings opens it again.
  const [setup, setSetup] = useState<'checking' | 'open' | 'closed'>('checking');
  // the step it opens at: the AI tools step when the beginner's first screen asks how to install one (upgrade plan 5.4)
  const [setupAt, setSetupAt] = useState<'tools'>();
  const setupCheck = status === 'ready' && ready;
  useEffect(() => {
    if (!setupCheck) return;
    let live = true;
    setupApi.status().then((s) => live && setSetup((now) => (now === 'checking' ? (s.due && !readOnly ? 'open' : 'closed') : now)), () => live && setSetup((now) => (now === 'checking' ? 'closed' : now)));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- asked once, when the app is ready
  }, [setupCheck]);
  // the tour is offered at the end of the setup, never opened by itself after it
  const endSetup = (_outcome: 'finished' | 'dismissed', tour: boolean) => {
    if (tour) setGuide({ step: 0, paused: false });
    else if (!useWorkspaces.getState().prefs.gettingStartedSeen) patchPrefs({ gettingStartedSeen: true });
    setSetup('closed');
    setSetupAt(undefined);
  };
  // the beginner's view (upgrade plan 5.4): its first screen takes Home's place, and tools opened while it is on are kept
  const beginner = useBeginner();
  useNoteUsedTools();
  // marks the page while the beginner's view is on, for the few styles that apply only then (start-here.css)
  useEffect(() => {
    if (beginner?.on) document.documentElement.setAttribute('data-beginner', '');
    else document.documentElement.removeAttribute('data-beginner');
  }, [beginner?.on]);

  // Getting started opens by itself until it is closed once (prefs.gettingStartedSeen), then from Settings or the palette
  const guideDue = status === 'ready' && setup === 'closed' && !prefs.gettingStartedSeen && !readOnly;
  useEffect(() => {
    if (guideDue) setGuide((g) => g ?? { step: 0, paused: false });
  }, [guideDue]);
  const openGuide = () => setGuide({ step: 0, paused: false });
  const closeGuide = () => {
    setGuide(null);
    if (!useWorkspaces.getState().prefs.gettingStartedSeen) patchPrefs({ gettingStartedSeen: true });
  };

  // motion: the same preference as before (data-motion consumed by CSS)
  useEffect(() => {
    const pref = reduced ?? 'system';
    if (pref === 'system') document.documentElement.removeAttribute('data-motion');
    else document.documentElement.setAttribute('data-motion', pref === 'on' ? 'off' : 'on');
  }, [reduced]);

  // the interface scale: the desktop app's own zoom (Windows' DPI scaling stays as it is underneath). Automatic until
  // a scale is chosen: larger on a tall screen, so a 3440 x 1440 monitor reads as comfortably as 1080p (scale.ts)
  // The main window moving to another monitor rescales it (its screen changed, its size may not have).
  const [, bumpScale] = useState(0);
  useEffect(() => windowScales.subscribe(() => bumpScale((n) => n + 1)), []);
  const scale = useEffectiveScale(prefs);
  const mode = scaleMode(prefs);
  useEffect(() => {
    if (!desktop.bridge) return;
    noteApplied(scale);
    desktop.bridge.window.setZoom(scale);
    // the zoom reaches every popout window too (Electron shares it per origin): each one corrects it for its monitor
    windowScales.setMain(scale, mode, prefs.uiScale);
  }, [scale, mode, prefs.uiScale]);
  // the reading text size (ScaleControls.tsx): conversations, the editor and the terminal read this variable
  const reading = textScaleOf(prefs);
  useEffect(() => {
    document.documentElement.style.setProperty('--reading-scale', String(reading));
  }, [reading]);
  // which workspace was shown when, for the modes' choice of workspace (modes.ts)
  useEffect(() => noteShown(activeId), [activeId]);

  if (fatal) {
    return (
      <div className="sw-fatal">
        <p>{fatal}</p>
        <button className="btn" onClick={() => window.location.reload()}>
          Retry
        </button>
      </div>
    );
  }

  return (
    <div ref={shellRef} className={`sw-shell ide-shell${desktop.available ? ' desktop' : ''}`}>
      <Backdrop kind={prefs.backdrop.kind} dim={prefs.backdrop.dim} />
      <div className="hz-deep" aria-hidden>
        <i className="hz-room-light" />
      </div>
      <IdentityMotif />
      <TopBar onOpenSettings={() => setSettings(true)} />
      <div className="sw-body">
        <NavRail onOpenSettings={() => setSettings(true)} onOpenSetup={readOnly ? undefined : () => { setGuide(null); setSetupAt(undefined); setSetup('open'); }} />
        <main className="sw-dock" aria-label="Workspace">
          {status === 'loading' || !ready ? (
            <div className="sw-loading">
              <LoaderCircle className="spin" size={18} /> Loading your workspaces…
            </div>
          ) : status === 'error' ? (
            <div className="sw-loading err">
              <CircleAlert size={16} /> Your workspaces couldn’t be loaded.
              <button className="btn sm" onClick={() => window.location.reload()}>Try again</button>
              {wsError ? <ErrorDetails text={wsError} /> : null}
            </div>
          ) : activeId ? (
            <>
              {frameOn() ? <AgentStrip /> : null}
              <DockHost key="dock" />
              {frameOn() && moduleOn('voice') ? <Suspense fallback={null}><VoiceDock /></Suspense> : null}
            </>
          ) : (
            <HomeOrStart first={count === 0} onOpenSetup={(step) => { setGuide(null); setSetupAt(step); setSetup('open'); }} />
          )}
        </main>
      </div>
      <StatusBar onOpenSettings={() => setSettings(true)} />
      <Palette onOpenSettings={() => setSettings(true)} onOpenGuide={openGuide} />
      <MenuHost />
      {/* every title becomes a styled tooltip in this window (UI package 2, ui/tooltip.ts) */}
      <TooltipHost />
      {/* join links from the desktop shell (Shared projects, package 3A): listened for only once the page knows the module is on */}
      {ready && moduleOn('collaboration') ? <Suspense fallback={null}><JoinLinks /></Suspense> : null}
      <ShareHost />
      <WorkspaceWindowsHost />
      {presets ? <PresetsDialog onClose={() => setPresets(false)} /> : null}
      {settings ? (
        <ShellSettings
          focus={typeof settings === 'string' ? settings : undefined}
          onClose={() => setSettings(false)}
          onOpenGuide={() => {
            setSettings(false);
            openGuide();
          }}
          onOpenSetup={() => {
            setSettings(false);
            setGuide(null);
            setSetup('open');
          }}
        />
      ) : null}
      {setup === 'open' ? <FirstRunSetup onEnd={endSetup} startAt={setupAt} beginner={!!beginner?.on} /> : null}
      {guide && !guide.paused ? <GettingStarted step={guide.step} onStep={(step) => setGuide({ step, paused: false })} onPause={() => setGuide({ ...guide, paused: true })} onClose={closeGuide} onOpenSetup={readOnly ? undefined : () => { setGuide({ ...guide, paused: true }); setSetupAt(undefined); setSetup('open'); }} /> : null}
      {guide || setup === 'open' ? null : <WhatsNew />}
      {guide?.paused ? <TourResume step={guide.step} onResume={() => setGuide({ ...guide, paused: false })} onClose={closeGuide} /> : null}
      <DialogHost modal={modal} onClose={() => setModal(null)} />
      {askState ? askState.doc && askState.doc !== document && askState.doc.defaultView && !askState.doc.defaultView.closed ? createPortal(<AskDialog key={askState.title} req={askState} onSettle={settleAsk} />, askState.doc.body) : <AskDialog key={askState.title} req={askState} onSettle={settleAsk} /> : null}
      {sheet ? <ShortcutSheet win={sheet} onClose={() => setSheet(null)} /> : null}
      <Toasts toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

/**
 * Toasts show in the window where the action happened (2026-11-03): each one in the window used last when it appeared
 * (the main window, a workspace window or a panel window), the main window's when that one has closed.
 */
function Toasts({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: number) => void }) {
  const where = useRef(new Map<number, Window>());
  const byWindow = useMemo(() => {
    const seen = new Set(toasts.map((t) => t.id));
    for (const id of where.current.keys()) if (!seen.has(id)) where.current.delete(id);
    const out = new Map<Window, Toast[]>();
    for (const t of toasts) {
      if (!where.current.has(t.id)) where.current.set(t.id, docks.lastWindow());
      let w = where.current.get(t.id)!;
      try {
        if (w.closed || !w.document?.body) w = window;
      } catch {
        w = window;
      }
      out.set(w, [...(out.get(w) ?? []), t]);
    }
    return out;
  }, [toasts]);
  const list = (win: Window, items: Toast[]) => {
    // A placement hint over the new panel takes the first click on its toolbar. Use the existing space in
    // this window's frame for the latest one. A detached panel without a workspace frame keeps its toast.
    const hints = items.filter((t) => t.kind === 'placement');
    const latest = hints.at(-1);
    const slot = latest && win.document.querySelector('[data-panel-notice]');
    const alerts = slot ? items.filter((t) => t.kind !== 'placement') : items;
    return (
      <>
        {slot && latest ? createPortal(
          <button type="button" title={latest.text} onClick={() => hints.forEach((t) => onDismiss(t.id))}>{latest.text}</button>, slot,
        ) : null}
        <div className="toasts" aria-live="polite">
          {alerts.map((t) => (
            <div key={t.id} className={`toast ${t.kind}`} onClick={() => onDismiss(t.id)}>
              {t.text}
            </div>
          ))}
        </div>
      </>
    );
  };
  return (
    <>
      {list(window, byWindow.get(window) ?? [])}
      {[...byWindow].filter(([w]) => w !== window).map(([w, items], i) => <Fragment key={i}>{createPortal(list(w, items), w.document.body)}</Fragment>)}
    </>
  );
}

/** Every keyboard shortcut (keys.ts SHORTCUTS), opened from the palette's "Keyboard shortcuts" or Ctrl+/. */
function ShortcutSheet({ win, onClose }: { win: Window; onClose: () => void }) {
  const body = (
    <Modal title="Keyboard shortcuts" onClose={onClose} footer={<button className="btn" onClick={onClose} data-autofocus>Done</button>}>
      <div className="sw-keys">
        <p className="faint small">Each one acts on the window you press it in. None of them works while you type in a terminal or a text field, except the palette’s Ctrl+Shift+P.</p>
        {SHORTCUTS.map((g) => (
          <section key={g.group} aria-label={g.group}>
            <h3>{g.group}</h3>
            <dl>
              {g.items.map((k) => (
                <div key={k.keys + k.what} className="sw-keys-row">
                  <dt><kbd>{k.keys}</kbd></dt>
                  <dd>{k.what}{k.note ? <span className="faint"> · {k.note}</span> : null}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Modal>
  );
  let other = false;
  try {
    other = win !== window && !win.closed && !!win.document?.body;
  } catch {
    other = false;
  }
  return other ? createPortal(body, win.document.body) : body;
}
