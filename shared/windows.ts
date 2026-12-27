/**
 * Windows on several monitors (2026-10-24, docs/MULTI-MONITOR.md). Pure rules shared by the desktop shell and the page:
 * the form a window's layout takes from its own size, the extra zoom a popout window needs, and the placement each
 * window reports. Every window still runs in the main page's one script, so nothing here owns a session or a connection.
 */

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The cookie the desktop shell sets beside the page key's (2026-11-06; desktop/main.ts): the same key under its own name,
 * which is how the service tells the PC's own window from a browser tab (shared/workspaces.ts `ClientProfile`). Here, with
 * no imports, so the shell can read it.
 */
export const desktopCookieName = (port: number): string => `aos-desktop-${port}`;

/** A workspace shown in a window of its own has a frame name `aos-ws-<id>` (2026-11-03); panel windows have Dockview's. */
export const WORKSPACE_WINDOW_PREFIX = 'aos-ws-';

/** How a window's arrangement reads at its size: landscape, portrait (taller than wide), or narrow (a side strip). */
export type WindowForm = 'landscape' | 'portrait' | 'narrow';

/** Below this width (CSS pixels at the window's scale) a window is a narrow strip, whatever its height. */
export const NARROW_WIDTH = 760;

export function windowForm(width: number, height: number): WindowForm {
  if (!(width > 0) || !(height > 0)) return 'landscape';
  if (width < NARROW_WIDTH) return 'narrow';
  return height > width * 1.1 ? 'portrait' : 'landscape';
}

/**
 * Which of a workspace's two saved arrangements a window shows (2026-11-03, docs/MULTI-MONITOR.md): the portrait one while
 * the window is taller than 1.1 × its width, otherwise the landscape one. Unlike the form, a narrow strip is not a third
 * arrangement: it takes whichever its shape is.
 */
export type ArrangementForm = 'landscape' | 'portrait';

export function arrangementForm(width: number, height: number): ArrangementForm {
  if (!(width > 0) || !(height > 0)) return 'landscape';
  return height > width * 1.1 ? 'portrait' : 'landscape';
}

/**
 * The CSS zoom a popout window's page needs to show at its own scale. Electron keeps one zoom factor for every window on
 * the same origin (measured 2026-10-24 with Electron 44: setting it on the main window or a popout changes both), while
 * CSS zoom on a document stays in that window. So a popout's own scale is its target over the shared factor.
 */
export function popoutZoom(target: number, shared: number): number {
  if (!Number.isFinite(target) || target <= 0) return 1;
  const base = Number.isFinite(shared) && shared > 0 ? shared : 1;
  return Math.round(Math.min(3, Math.max(0.4, target / base)) * 1000) / 1000;
}

/** Where a window is now, as the desktop shell measured it (device-independent pixels). */
export interface WindowGeometry {
  /** 'main' or a popout window's frame name. */
  name: string;
  bounds: Box;
  /** The work area (the display without the taskbar) of the display the window is mostly on. */
  workArea: Box;
  displayId: number;
  /** Windows' scaling for that display (1 = 100 %, 1.5 = 150 %). */
  scaleFactor: number;
  maximized: boolean;
  /** That display described by more than its id (2026-11-06, `MonitorDescriptor`); absent from an older shell. */
  monitor?: MonitorDescriptor;
}

/** What a popout window keeps across restarts, beside Dockview's own box: the real bounds, its monitor, maximized. */
export interface WindowPlacement {
  bounds: Box;
  displayId?: number;
  maximized?: boolean;
  /** The monitor it was on, described (2026-11-06): found again by it when Windows gave the monitor another id. */
  monitor?: MonitorDescriptor;
}

/** Where a monitor sits against the primary one. */
export type MonitorSide = 'primary' | 'left' | 'right' | 'above' | 'below' | 'over';
const SIDES: readonly MonitorSide[] = ['primary', 'left', 'right', 'above', 'below', 'over'];

/**
 * A monitor described by more than Electron's display id, which Windows can hand to another monitor after a driver update,
 * a reconnect or a dock (2026-11-06, Herdr H4; Herdr keeps a display's UUID, place.rs, which Electron does not give, so the
 * idea is borrowed and not the mechanism): its own name, its size in physical pixels, its scaling, which side of the
 * primary it is on, and its work area then (so a window saved on it moves with it). `displayLabel` reads the same facts.
 */
export interface MonitorDescriptor {
  /** Windows' own name for it (may be empty). */
  name: string;
  /** Its size in physical pixels. */
  width: number;
  height: number;
  scale: number;
  side: MonitorSide;
  /** Its work area when the placement was saved (device-independent pixels). */
  area: Box;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

export function isBox(b: unknown): b is Box {
  return !!b && typeof b === 'object' && (['x', 'y', 'width', 'height'] as const).every((k) => finite((b as Record<string, unknown>)[k]));
}

/** A monitor as the desktop shell lists it (2026-11-03), for choosing where a preset's window goes. */
export interface DisplayInfo {
  id: number;
  bounds: Box;
  workArea: Box;
  scaleFactor: number;
  primary: boolean;
  /** The monitor's own name as Windows reports it (may be empty). */
  label: string;
}

/**
 * How a monitor is named in menus: its shape and size, where it sits against the primary, and its own name. The owner’s three
 * read "Primary · 3440 × 1440", "Above · 3440 × 1440" and "Portrait, left · 1440 × 2560".
 */
export function displayLabel(d: DisplayInfo, all: DisplayInfo[]): string {
  const size = `${Math.round(d.bounds.width * d.scaleFactor)} × ${Math.round(d.bounds.height * d.scaleFactor)}`;
  const own = d.label.trim() ? ` (${d.label.trim().slice(0, 40)})` : '';
  const at = sideOfPrimary(d, all);
  if (at === 'primary') return `Primary · ${size}${own}`;
  const side = at === 'over' ? 'over the primary' : at;
  const shape = d.bounds.height > d.bounds.width * 1.1 ? 'Portrait, ' : '';
  const where = shape ? `${shape}${side}` : side.charAt(0).toUpperCase() + side.slice(1);
  return `${where} · ${size}${own}`;
}

/** Which side of the primary monitor a monitor's centre is on (the primary itself is 'primary'). */
export function sideOfPrimary(d: DisplayInfo, all: DisplayInfo[]): MonitorSide {
  const primary = all.find((x) => x.primary) ?? all[0];
  if (!primary || d.id === primary.id) return 'primary';
  const p = primary.bounds;
  const cx = d.bounds.x + d.bounds.width / 2;
  const cy = d.bounds.y + d.bounds.height / 2;
  return cx < p.x ? 'left' : cx > p.x + p.width ? 'right' : cy < p.y ? 'above' : cy > p.y + p.height ? 'below' : 'over';
}

/** A connected monitor described (2026-11-06): what a placement saved on it keeps besides its id. */
export function describeDisplay(d: DisplayInfo, all: DisplayInfo[]): MonitorDescriptor {
  return { name: d.label.trim().slice(0, 80), width: Math.round(d.bounds.width * d.scaleFactor), height: Math.round(d.bounds.height * d.scaleFactor), scale: Math.round(d.scaleFactor * 1000) / 1000, side: sideOfPrimary(d, all), area: { ...d.workArea } };
}

/**
 * The connected monitor a placement belongs on (2026-11-06): the one with its id while that is connected; otherwise the one
 * its descriptor describes: the same physical size and scaling (and the same name, when both have one), and when two
 * such monitors are connected (the owner’s two 3440 × 1440), the one on the same side of the primary. Undefined when nothing
 * matches or the match is not unique: the shell then rescues the window onto a monitor that is connected.
 */
export function matchDisplay(p: Pick<WindowPlacement, 'displayId' | 'monitor'>, displays: DisplayInfo[]): DisplayInfo | undefined {
  const byId = p.displayId === undefined ? undefined : displays.find((d) => d.id === p.displayId);
  if (byId) return byId;
  const m = p.monitor;
  if (!m) return undefined;
  const alike = displays.filter((d) => {
    const x = describeDisplay(d, displays);
    return x.width === m.width && x.height === m.height && Math.abs(x.scale - m.scale) < 0.01 && (!m.name || !x.name || x.name === m.name);
  });
  if (alike.length === 1) return alike[0];
  const sameSide = alike.filter((d) => sideOfPrimary(d, displays) === m.side);
  return sameSide.length === 1 ? sameSide[0] : undefined;
}

/**
 * Where a saved placement goes now: on its own monitor (found by id, else by its descriptor), its box moved with that
 * monitor when the monitor now sits elsewhere on the desktop; or, when no monitor matches, its box as saved and no
 * monitor, for the shell's rescue (desktop/policy.ts `rescueBox`) to bring it onto one that is connected.
 */
export function placeOnDisplay(p: WindowPlacement, displays: DisplayInfo[]): { bounds: Box; displayId?: number } {
  const d = matchDisplay(p, displays);
  if (!d) return { bounds: p.bounds };
  const area = p.monitor?.area;
  const moved = d.id !== p.displayId && area && (area.x !== d.workArea.x || area.y !== d.workArea.y || area.width !== d.workArea.width || area.height !== d.workArea.height);
  return { bounds: moved ? boxOnDisplay(p.bounds, area, d.workArea) : p.bounds, displayId: d.id };
}

/** A placement with its monitor's descriptor, from the geometry the shell reported for that window (when it gave one). */
export function withMonitor(p: WindowPlacement | undefined, g: Pick<WindowGeometry, 'monitor'> | undefined): WindowPlacement | undefined {
  return p && g?.monitor ? { ...p, monitor: g.monitor } : p;
}

/** A stored monitor descriptor, checked; anything else is dropped. */
export function parseMonitor(raw: unknown): MonitorDescriptor | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const x = raw as Record<string, unknown>;
  const dim = (n: unknown) => finite(n) && n >= 100 && n <= 40_000;
  if (!dim(x.width) || !dim(x.height) || !finite(x.scale) || x.scale < 0.5 || x.scale > 5 || !SIDES.includes(x.side as MonitorSide) || !isBox(x.area)) return undefined;
  const a = x.area;
  if (Math.abs(a.x) > 100_000 || Math.abs(a.y) > 100_000 || a.width < 100 || a.height < 80 || a.width > 40_000 || a.height > 40_000) return undefined;
  const name = typeof x.name === 'string' ? x.name.replace(/\p{Cc}/gu, ' ').trim().slice(0, 80) : '';
  return { name, width: Math.round(x.width as number), height: Math.round(x.height as number), scale: Math.round((x.scale as number) * 1000) / 1000, side: x.side as MonitorSide, area: { x: Math.round(a.x), y: Math.round(a.y), width: Math.round(a.width), height: Math.round(a.height) } };
}

/**
 * A window box moved from one monitor's work area to another's, keeping its place and share of the area (a preset's
 * window put on another monitor in the editor). The result always fits inside the target.
 */
export function boxOnDisplay(box: Box, from: Box, to: Box): Box {
  const fx = from.width > 0 ? (box.x - from.x) / from.width : 0;
  const fy = from.height > 0 ? (box.y - from.y) / from.height : 0;
  const fw = from.width > 0 ? box.width / from.width : 1;
  const fh = from.height > 0 ? box.height / from.height : 1;
  const width = Math.round(Math.min(to.width, Math.max(320, fw * to.width)));
  const height = Math.round(Math.min(to.height, Math.max(200, fh * to.height)));
  const x = Math.round(Math.min(to.x + to.width - width, Math.max(to.x, to.x + fx * to.width)));
  const y = Math.round(Math.min(to.y + to.height - height, Math.max(to.y, to.y + fy * to.height)));
  return { x, y, width, height };
}

/** A stored placement, checked: a box of sane size, an integer display id, a boolean. Anything else is dropped. */
export function parsePlacement(raw: unknown): WindowPlacement | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const x = raw as Record<string, unknown>;
  if (!isBox(x.bounds)) return undefined;
  const b = x.bounds;
  if (Math.abs(b.x) > 100_000 || Math.abs(b.y) > 100_000 || b.width < 100 || b.height < 80 || b.width > 20_000 || b.height > 20_000) return undefined;
  const out: WindowPlacement = { bounds: { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) } };
  if (finite(x.displayId) && Number.isInteger(x.displayId)) out.displayId = x.displayId;
  if (typeof x.maximized === 'boolean') out.maximized = x.maximized;
  const monitor = parseMonitor(x.monitor);
  if (monitor) out.monitor = monitor;
  return out;
}
