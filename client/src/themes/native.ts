import type { CompiledTheme } from '@shared/themes';
import { desktop } from '../workspaces/desktop';
import { themeHosts, useThemes, type ThemeView } from './runtime';

/**
 * The window frame in the theme's colours (Theme Studio, 2026-11-20): the desktop shell paints the main window's
 * background (before and around the page) and its title bar behind the caption buttons. The page tells the shell the
 * main document's colours (`CompiledTheme.native`) through the bridge's one call for it, `window.setAppearance`, which
 * the shell checks and applies to the main window only. A panel or workspace window has no bridge of its own: it takes
 * the main window's last background when it opens. In a browser tab, or a shell from before the call, nothing happens
 * and the frame keeps its own colours.
 */

type Native = CompiledTheme['native'];

/** Whether this window's frame follows the theme (the desktop app's shell has the call). */
export function nativeAppearanceSupported(): boolean {
  return typeof desktop.bridge?.window?.setAppearance === 'function';
}

/**
 * The colours the main document shows. Before the service has answered, the page shows the appearance the boot put
 * there (boot.ts, the last committed one), not the view's stand-in, so the frame is told that one; ?identity=off has no
 * theme layer and the frame is left alone.
 */
function nativeOf(view: ThemeView): Native | undefined {
  const st = useThemes.getState();
  if (st.boot.off) return undefined;
  if (!st.payload && !view.previewing && !st.boot.safe && !st.boot.override) return st.boot.cache?.native ?? view.compiled.native;
  return view.compiled.native;
}

let stop: (() => void) | undefined;

/** Starts telling the shell the main window's colours, now and on every change (called once, after themeHosts.start). */
export function startNativeAppearance(): () => void {
  stop?.();
  let sent: Native | undefined;
  const send = (view: ThemeView | undefined) => {
    const set = desktop.bridge?.window?.setAppearance;
    if (!view || typeof set !== 'function') return;
    const n = nativeOf(view);
    if (!n || (sent && sent.background === n.background && sent.titleBar === n.titleBar && sent.symbol === n.symbol)) return;
    sent = { background: n.background, titleBar: n.titleBar, symbol: n.symbol };
    try {
      set({ ...sent });
    } catch {
      // the shell refused or went away: the frame keeps the colours it has
    }
  };
  const main = typeof document !== 'undefined' ? themeHosts.of(document) : undefined;
  if (main?.kind === 'main') send(main.view);
  const off = themeHosts.onApply((doc, view) => {
    if (themeHosts.of(doc)?.kind === 'main') send(view);
  });
  stop = () => {
    off();
    stop = undefined;
  };
  return stop;
}
