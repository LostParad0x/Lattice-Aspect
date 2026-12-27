import { sanitizePresets, WS_LIMITS, type PresetWindow, type WindowPreset } from '@shared/workspaces';
import { WORKSPACE_WINDOW_PREFIX, withMonitor, type WindowPlacement } from '@shared/windows';
import { useApp } from '../store';
import { docks } from './dock';
import { useWorkspaces } from './store';
import { wsApi } from './api';
import { desktop } from './desktop';
import { windowScales } from './windows';
import { workspaceWindows } from './ownWindows';

/**
 * Named window presets (2026-11-03, docs/MULTI-MONITOR.md; the owner: "named multi-window presets", e.g. "Mission Control").
 * A preset is the main window and each workspace window: the workspace each shows, and where it sits (its monitor, box
 * and maximized state). Saving one records the windows as they are now; restoring one moves the main window, changes what
 * it shows, and opens and closes workspace windows to match. That is all: nothing is sent, started or granted, and a
 * window it closes stops nothing (its arrangement is saved first).
 */

export const OPEN_PRESETS = 'aos:open-window-presets';

const rand = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const now = () => new Date().toISOString();

/**
 * The windows as they are now, as a preset's contents. Each place carries its monitor's descriptor (2026-11-06,
 * shared/windows.ts `MonitorDescriptor`), so restoring finds the monitor again after Windows gives it another id.
 */
export function captureWindows(): Pick<WindowPreset, 'main' | 'windows'> {
  const main = docks.main.wsId();
  const place = withMonitor(windowScales.placementOf('main'), windowScales.geometryOf('main'));
  return {
    main: { ...(main ? { workspaceId: main } : {}), ...(place ? { placement: place } : {}) },
    windows: workspaceWindows.current().map((w): PresetWindow => {
      const placement = withMonitor(w.placement, windowScales.geometryOf(`${WORKSPACE_WINDOW_PREFIX}${w.id}`));
      return { workspaceId: w.workspaceId, ...(placement ? { placement } : {}) };
    }),
  };
}

export interface RestorePlan {
  /** The workspace the main window shows (unchanged when the preset's is gone or not given). */
  main?: string;
  /** Open workspace windows that stay, each moved to its place in the preset. */
  keep: Array<{ name: string; placement?: WindowPlacement }>;
  /** Workspace windows to close (their arrangement is saved first). */
  close: string[];
  /** Workspace windows to open. */
  open: PresetWindow[];
  /** What could not be restored, said once. */
  skipped: string[];
}

/**
 * How a preset is restored, from what is open now. A workspace window already showing one of the preset's workspaces
 * stays (and moves); every other workspace window closes; the main window shows the preset's workspace; the rest open.
 * A workspace that no longer exists is skipped, and so is one the main window keeps showing.
 */
export function planRestore(preset: Pick<WindowPreset, 'main' | 'windows'>, open: Array<{ name: string; workspaceId?: string }>, exists: (id: string) => string | undefined, mainNow?: string): RestorePlan {
  const skipped: string[] = [];
  const mainWs = preset.main.workspaceId && exists(preset.main.workspaceId) ? preset.main.workspaceId : undefined;
  if (preset.main.workspaceId && !mainWs) skipped.push('the main window’s workspace was removed, so it keeps showing its own');
  const main = mainWs ?? mainNow;
  const wanted: PresetWindow[] = [];
  for (const w of preset.windows.slice(0, WS_LIMITS.windows)) {
    const name = exists(w.workspaceId);
    if (!name) skipped.push('a window whose workspace was removed');
    else if (w.workspaceId === main) skipped.push(`“${name}”, which the main window shows`);
    else if (!wanted.some((x) => x.workspaceId === w.workspaceId)) wanted.push(w);
  }
  const keep: RestorePlan['keep'] = [];
  const close: string[] = [];
  const kept = new Set<string>();
  for (const o of open) {
    const w = o.workspaceId ? wanted.find((x) => x.workspaceId === o.workspaceId) : undefined;
    if (w && !kept.has(w.workspaceId)) {
      kept.add(w.workspaceId);
      keep.push({ name: o.name, ...(w.placement ? { placement: w.placement } : {}) });
    } else close.push(o.name);
  }
  return { ...(main ? { main } : {}), keep, close, open: wanted.filter((w) => !kept.has(w.workspaceId)), skipped };
}

function savePresets(presets: WindowPreset[]): Promise<void> {
  const clean = sanitizePresets(presets);
  useWorkspaces.getState().setPrefs({ presets: clean });
  return wsApi
    .prefs({ presets: clean })
    .then(() => undefined)
    .catch((err: Error) => useApp.getState().toast(`The window presets could not be saved: ${err.message}`, 'danger'));
}

const presetsNow = () => useWorkspaces.getState().prefs.presets ?? [];

/** Saves the windows open now as a new preset, or over one with the same name. */
export async function saveCurrentAs(name: string): Promise<WindowPreset | undefined> {
  const n = name.replace(/\p{Cc}/gu, ' ').trim().slice(0, WS_LIMITS.name);
  if (!n) return undefined;
  const list = presetsNow();
  const same = list.find((p) => p.name.toLowerCase() === n.toLowerCase());
  if (!same && list.length >= WS_LIMITS.presets) {
    useApp.getState().toast(`At most ${WS_LIMITS.presets} window presets.`, 'warn');
    return undefined;
  }
  const at = now();
  const preset: WindowPreset = { id: same?.id ?? `wp_${rand()}`, name: n, ...captureWindows(), createdAt: same?.createdAt ?? at, updatedAt: at };
  await savePresets(same ? list.map((p) => (p.id === same.id ? preset : p)) : [...list, preset]);
  useApp.getState().toast(`Saved the window preset “${n}” (${1 + preset.windows.length} window${preset.windows.length ? 's' : ''}).`, 'ok');
  return preset;
}

/** Replaces a preset's windows with the ones open now (its name stays). */
export function updateFromWindows(id: string): Promise<void> {
  return savePresets(presetsNow().map((p) => (p.id === id ? { ...p, ...captureWindows(), updatedAt: now() } : p)));
}

export function renamePreset(id: string, name: string): Promise<void> {
  const n = name.replace(/\p{Cc}/gu, ' ').trim().slice(0, WS_LIMITS.name);
  if (!n) return Promise.resolve();
  return savePresets(presetsNow().map((p) => (p.id === id ? { ...p, name: n, updatedAt: now() } : p)));
}

/** Saves a preset as edited (its windows, their workspaces and places). */
export function replacePreset(next: WindowPreset): Promise<void> {
  return savePresets(presetsNow().map((p) => (p.id === next.id ? { ...next, updatedAt: now() } : p)));
}

export function removePreset(id: string): Promise<void> {
  return savePresets(presetsNow().filter((p) => p.id !== id));
}

/** Puts the windows back as a preset has them. Layout only: see the module comment. */
export async function restorePreset(id: string): Promise<void> {
  const preset = presetsNow().find((p) => p.id === id);
  if (!preset) return;
  const st = useWorkspaces.getState();
  const names = new Map(st.workspaces.map((w) => [w.id, w.name]));
  const open = workspaceWindows.list().map((o) => ({ name: o.name, workspaceId: o.ctrl.wsId() }));
  const plan = planRestore(preset, open, (wid) => names.get(wid), docks.main.wsId());
  for (const name of plan.close) await workspaceWindows.close(name);
  if (plan.main && plan.main !== docks.main.wsId()) await docks.main.switchTo(plan.main);
  if (preset.main.placement) desktop.bridge?.windows?.place('main', preset.main.placement);
  for (const k of plan.keep) if (k.placement) desktop.bridge?.windows?.place(k.name, k.placement);
  for (const w of plan.open) await workspaceWindows.openWorkspace(w.workspaceId, { ...(w.placement ? { placement: w.placement } : {}), quiet: true });
  const missed = plan.open.filter((w) => !docks.byWorkspace(w.workspaceId)).length;
  const notes = [...plan.skipped, ...(missed ? [`${missed} window${missed === 1 ? '' : 's'} that could not open`] : [])];
  useApp.getState().toast(notes.length ? `Restored “${preset.name}”, except ${notes.join('; ')}.` : `Restored “${preset.name}”.`, notes.length ? 'warn' : 'ok');
}
