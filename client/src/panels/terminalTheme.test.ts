import { describe, expect, it } from 'vitest';
import { builtinTheme, compileTheme, type TerminalColors } from '@shared/themes';
import { xtermTheme } from './terminalTheme';

describe("the terminal's colours from the theme (Theme Studio, 2026-11-20)", () => {
  it('puts each of the sixteen ANSI colours in its own slot, and the surface, text, cursor and selection in theirs', () => {
    const ansi = Array.from({ length: 16 }, (_, i) => `#0000${(i + 1).toString(16).padStart(2, '0')}`);
    const colors: TerminalColors = { background: '#101112', foreground: '#e0e1e2', cursor: '#abcdef', cursorAccent: '#101113', selectionBackground: 'rgb(1 2 3 / 0.3)', ansi };
    const t = xtermTheme(colors);
    expect([t.black, t.red, t.green, t.yellow, t.blue, t.magenta, t.cyan, t.white]).toEqual(ansi.slice(0, 8));
    expect([t.brightBlack, t.brightRed, t.brightGreen, t.brightYellow, t.brightBlue, t.brightMagenta, t.brightCyan, t.brightWhite]).toEqual(ansi.slice(8));
    expect(t).toMatchObject({ background: '#101112', foreground: '#e0e1e2', cursor: '#abcdef', cursorAccent: '#101113', selectionBackground: 'rgb(1 2 3 / 0.3)' });
  });

  it('follows the compiled theme: Paper gives a light terminal, Signal a dark one', () => {
    const paper = xtermTheme(compileTheme(builtinTheme('paper')!.appearance).terminal);
    const signal = xtermTheme(compileTheme(builtinTheme('signal')!.appearance).terminal);
    const lum = (hex: string) => parseInt(hex.slice(1, 3), 16) + parseInt(hex.slice(3, 5), 16) + parseInt(hex.slice(5, 7), 16);
    expect(lum(paper.background!)).toBeGreaterThan(600);
    expect(lum(signal.background!)).toBeLessThan(120);
    expect(paper.red).not.toBe(signal.red);
  });
});
