import type { ITheme } from '@xterm/xterm';
import { DEFAULT_THEME_ID, builtinTheme, compileTheme, type TerminalColors } from '@shared/themes';

/**
 * The terminal's colours from the theme (Theme Studio, 2026-11-20; shared/themes.ts `TerminalColors`): the surface, the
 * text, the cursor and selection, and the sixteen ANSI colours in xterm's order (the eight, then their bright eight).
 */
const ANSI: ReadonlyArray<keyof ITheme> = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
];

export function xtermTheme(c: TerminalColors): ITheme {
  const theme: ITheme = { background: c.background, foreground: c.foreground, cursor: c.cursor, cursorAccent: c.cursorAccent, selectionBackground: c.selectionBackground };
  ANSI.forEach((key, i) => {
    const value = c.ansi[i];
    if (value) (theme as Record<string, string>)[key] = value;
  });
  return theme;
}

/** Signal's terminal colours, for a terminal made before any theme is known. */
let signal: TerminalColors | undefined;
export const defaultTerminalColors = (): TerminalColors => (signal ??= compileTheme(builtinTheme(DEFAULT_THEME_ID)!.appearance).terminal);
