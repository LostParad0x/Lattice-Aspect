import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { dock } from '../workspaces/dock';
import type { AskRequest, AskResult, Toast } from '../store';
import { defaultTerminalColors, xtermTheme } from './terminalTheme';
import { themeHosts } from '../themes/runtime';
import { onThemeFor } from '../themes/useTheme';

/**
 * The app's one terminal renderer (moved out of the Terminal panel on 2026-11-22 so a shared project's terminal is drawn
 * by the same code, never a second renderer). xterm with no proposed API and no clipboard addon, so an OSC 52 sequence
 * cannot write the clipboard; an OSC 8 link in the output is data, opening only after the person confirms its address, in
 * an isolated Browser panel; the theme's colours, set in place when the theme changes.
 */

export interface RendererDeps {
  ask: (req: AskRequest) => Promise<AskResult>;
  toast: (message: string, kind?: Toast['kind']) => void;
}

export interface TerminalRenderer {
  term: Terminal;
  fit: FitAddon;
  dispose(): void;
}

export const terminalFontSize = (textScale: number | undefined): number => Math.round(13 * (textScale ?? 1) * 2) / 2;

export function createTerminalRenderer(el: HTMLElement, opts: { windowsBuild?: number; fontSize: number; deps: () => RendererDeps; disableStdin?: boolean }): TerminalRenderer {
  // the colours of the window it is drawn in; later changes are set on the running terminal (below)
  let colors = themeHosts.viewFor(el.ownerDocument)?.compiled.terminal ?? defaultTerminalColors();
  const term = new Terminal({
    fontFamily: "'Cascadia Mono', 'JetBrains Mono Variable', Consolas, monospace",
    fontSize: opts.fontSize,
    lineHeight: 1.15,
    cursorBlink: !opts.disableStdin,
    cursorInactiveStyle: 'outline',
    scrollback: 8000,
    theme: xtermTheme(colors),
    allowProposedApi: false,
    ...(opts.disableStdin ? { disableStdin: true } : {}),
    ...(opts.windowsBuild ? { windowsPty: { backend: 'conpty' as const, buildNumber: opts.windowsBuild } } : {}),
    linkHandler: {
      // an OSC 8 link in the output is data: its address is shown and opens only when the user confirms
      activate: (_e, uri) => {
        const d = opts.deps();
        if (!/^https?:\/\//i.test(uri)) return d.toast('Only web links open from the terminal.', 'warn');
        void d.ask({ title: 'Open this link?', message: `${uri}\n\nIt opens in an isolated Browser panel.`, confirmLabel: 'Open', doc: el.ownerDocument }).then((r) => r.ok && dock.open('browser', { url: uri, trusted: true }, { another: true }));
      },
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  // a theme change re-colours this terminal where it is: the session, the scrollback and the line being typed are
  // untouched, and nothing is created, ended or fitted again for it
  const offTheme = onThemeFor(() => el, (v) => {
    if (v.compiled.terminal === colors) return;
    colors = v.compiled.terminal;
    term.options.theme = xtermTheme(colors);
  });
  return { term, fit, dispose: () => { offTheme(); term.dispose(); } };
}
