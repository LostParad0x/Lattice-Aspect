import { useEffect, useState } from 'react';
import { TEXT_SCALE_RANGE, UI_SCALE_PRESETS, type ShellPrefs } from '@shared/workspaces';

/**
 * The automatic interface scale (2026-10-11, the owner’s 3440 x 1440 monitor at Windows' 100 %): the panels were laid out
 * for about 1080 px of height, so on a taller screen everything read small. Automatic grows the desktop app's zoom with
 * the screen's height, and never so far that the window keeps less than 1600 x 900 px of layout room (a 1920 x 1080
 * window on that monitor gets 120 %). It reads the screen and the window's real size (its CSS size times the zoom
 * applied), so a zoom change never feeds back into itself. A chosen scale wins and is kept across restarts.
 *
 * Retuned later that day (the owner’s "Agent Operations" brief: "the automatic 150 % scale on my 3440 x 1440 display is too
 * large"): a 1440 px screen now gets 125 % (it got 150 %), 4K at 100 % Windows scaling still reaches the 160 % cap.
 */
let applied = 1;
/** The zoom the shell last applied (the window's real size is its CSS size times this). */
export function noteApplied(z: number): void {
  applied = z;
}

export function autoUiScale(win?: { width: number; height: number }): number {
  const h = window.screen?.availHeight || 1040, w = window.screen?.availWidth || 1920;
  const room = win ?? (window.innerWidth ? { width: window.innerWidth * applied, height: window.innerHeight * applied } : undefined);
  // A minimized, hidden or covered window can measure collapsed for a moment (2026-10-11, seen on the owner’s 3440 x 1440
  // screen): keep the scale already applied instead of dropping to 100 % and back when it is shown again.
  if (room && (room.width < 640 || room.height < 400)) return applied;
  const byHeight = 1 + (Math.max(0, h - 1080) * 0.84) / 1080;
  const fit = room ? Math.min(room.width / 1600, room.height / 900) : Infinity;
  const z = Math.max(1, Math.min(1.6, byHeight, w / 1600, fit));
  return Math.round(z * 20) / 20;
}

/**
 * The automatic scale for a monitor's work area (2026-10-24, multi-monitor): what the main window would get there filling
 * it. A popout window takes its monitor's scale rather than one from its own size, so a small window on the 3440 x 1440
 * screen reads like the main window beside it, and a portrait or 4K monitor gets its own.
 */
export function autoScaleForDisplay(area: { width: number; height: number }): number {
  if (!(area.width > 0) || !(area.height > 0)) return 1;
  const byHeight = 1 + (Math.max(0, area.height - 1080) * 0.84) / 1080;
  const z = Math.max(1, Math.min(1.6, byHeight, area.width / 1600));
  return Math.round(z * 20) / 20;
}

export function scaleMode(prefs: Pick<ShellPrefs, 'uiScale' | 'uiScaleMode'>): 'auto' | 'fixed' {
  return prefs.uiScaleMode ?? (prefs.uiScale === 1 ? 'auto' : 'fixed');
}

export function effectiveScale(prefs: Pick<ShellPrefs, 'uiScale' | 'uiScaleMode'>, win?: { width: number; height: number }): number {
  return scaleMode(prefs) === 'auto' ? autoUiScale(win) : prefs.uiScale;
}

/** The next preset up or down from a scale (the status bar's − and + and their shortcuts); stays within the presets. */
export function stepScale(current: number, dir: 1 | -1): number {
  const list = [...UI_SCALE_PRESETS];
  if (dir > 0) return list.find((p) => p > current + 0.001) ?? list[list.length - 1]!;
  return [...list].reverse().find((p) => p < current - 0.001) ?? list[0]!;
}

/** The reading text size to apply (1 when unset or out of range). */
export function textScaleOf(prefs: Pick<ShellPrefs, 'textScale'>): number {
  const t = prefs.textScale;
  return typeof t === 'number' && t >= TEXT_SCALE_RANGE[0] && t <= TEXT_SCALE_RANGE[1] ? t : 1;
}

export const percent = (z: number) => `${Math.round(z * 100)}%`;

/** The scale to apply now, kept current as the window is resized (automatic mode only depends on the window). */
export function useEffectiveScale(prefs: Pick<ShellPrefs, 'uiScale' | 'uiScaleMode'>): number {
  const [, setTick] = useState(0);
  useEffect(() => {
    let timer = 0;
    // measured only while the page is shown: a hidden window's size is not the one it will be shown at
    const on = () => {
      window.clearTimeout(timer);
      if (document.visibilityState === 'hidden') return;
      timer = window.setTimeout(() => setTick((t) => t + 1), 150);
    };
    window.addEventListener('resize', on);
    document.addEventListener('visibilitychange', on);
    return () => {
      window.removeEventListener('resize', on);
      document.removeEventListener('visibilitychange', on);
      window.clearTimeout(timer);
    };
  }, []);
  return effectiveScale(prefs);
}
