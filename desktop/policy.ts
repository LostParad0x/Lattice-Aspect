import fs from 'node:fs';
import path from 'node:path';
import { probeService, proveService, type ServiceStatus } from '../server/lib/service-status.js';
import { readPageKey } from '../server/lib/page-key.js';
import { isInside, looksLikeSecretPath } from '../server/lib/paths.js';
import { isAppLink } from '../shared/app-links.js';
import { parsePlacement, WORKSPACE_WINDOW_PREFIX, type WindowPlacement } from '../shared/windows.js';

/**
 * Where the developer shell finds the repository when no --repo, AGENTIC_OS_REPO or saved repoPath names one (upgrade
 * plan 5.1, docs/SCRUB.md). First the checkout the shell was built in, when it runs from one (npm run app:start); an
 * installed shell has none. Then LEGACY_REPO: the one folder every shell looked in before this, kept only so an install
 * whose desktop.json never saved a repoPath still starts. It is used only when it holds an Agentic OS build, and the
 * installed shell that finds its repository there saves it as repoPath (main.ts), so a later build can drop it. With
 * neither, the shell asks for the folder ("Choose repository").
 */
export const LEGACY_REPO = 'C:\\Dev\\Agentic-OS';
export function fallbackRepo(appRoot: string, isBuild: (dir: string) => boolean = repoBuildAt, legacy: string | null = LEGACY_REPO): { dir: string; legacy: boolean } | undefined {
  if (appRoot && isBuild(appRoot)) return { dir: appRoot, legacy: false };
  if (legacy && isBuild(legacy)) return { dir: legacy, legacy: true };
  return undefined;
}
/** Whether a folder holds an Agentic OS checkout with its service built (what validateRepo then checks in full). */
function repoBuildAt(dir: string): boolean {
  if (!dir || !path.isAbsolute(dir)) return false;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name === 'agentic-os' && fs.existsSync(path.join(dir, 'dist', 'server', 'server', 'config.js'));
  } catch { return false; }
}

/** An app the owner added to the launcher (2026-10-22): chosen through the native file dialog, kept only in desktop.json. */
export interface LauncherApp { id: string; name: string; exe: string; confirmedAt?: string }
export type CloseBehavior = 'ask' | 'tray' | 'quit';
export interface DesktopSettings { reviewBackups?: boolean; repoPath?: string; installedRepoPath?: string; startAtLogin?: boolean; startQuietly?: boolean; closeBehavior?: CloseBehavior; mainWindow?: WindowPlacement; apps?: LauncherApp[] }
export const MAX_LAUNCHER_APPS = 24;
const APP_ID_RE = /^app_[a-f0-9]{12}$/;
/** A stored launcher entry, or undefined when it is not one this build trusts (it is then dropped, never repaired). */
export function launcherApp(value: unknown): LauncherApp | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const a = value as Record<string, unknown>;
  if (typeof a.id !== 'string' || !APP_ID_RE.test(a.id) || typeof a.name !== 'string' || !a.name.trim() || a.name.length > 80 || typeof a.exe !== 'string' || a.exe.length > 400 || !path.win32.isAbsolute(a.exe) || !/\.exe$/i.test(a.exe) || (a.confirmedAt !== undefined && typeof a.confirmedAt !== 'string')) return undefined;
  return { id: a.id, name: a.name.trim(), exe: a.exe, ...(typeof a.confirmedAt === 'string' ? { confirmedAt: a.confirmedAt } : {}) };
}
export function parseSettings(value: unknown): DesktopSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Desktop settings must be a JSON object. Choose the repository again to repair them.');
  const candidate = value as DesktopSettings;
  if ((candidate.installedRepoPath !== undefined && typeof candidate.installedRepoPath !== 'string') || (candidate.repoPath !== undefined && typeof candidate.repoPath !== 'string') || (candidate.startAtLogin !== undefined && typeof candidate.startAtLogin !== 'boolean')) throw new Error('Desktop settings contain an invalid repository or login preference.');
  // starting quietly is a convenience: anything but true is off, never an error
  const quiet = candidate.startQuietly === true;
  const closeBehavior: CloseBehavior | undefined = candidate.closeBehavior === 'ask' || candidate.closeBehavior === 'tray' || candidate.closeBehavior === 'quit' ? candidate.closeBehavior : undefined;
  // the main window's last place is a convenience: a damaged one is dropped, never an error
  const mainWindow = parsePlacement(candidate.mainWindow);
  const apps = Array.isArray(candidate.apps) ? candidate.apps.slice(0, MAX_LAUNCHER_APPS).map(launcherApp).filter((a): a is LauncherApp => !!a) : [];
  return { ...(candidate.reviewBackups === true ? { reviewBackups: true } : {}), repoPath: candidate.repoPath, ...(candidate.installedRepoPath ? { installedRepoPath: candidate.installedRepoPath } : {}), startAtLogin: candidate.startAtLogin, ...(quiet ? { startQuietly: true } : {}), ...(closeBehavior ? { closeBehavior } : {}), ...(mainWindow ? { mainWindow } : {}), ...(apps.length ? { apps } : {}) };
}

/** The argument the login item starts the app with (2026-11-03), so a start at login is known as one. */
export const AT_LOGIN_ARG = '--at-login';
/** A login item set before 2026-11-03 has no argument: a start that soon after Windows started is taken as one. */
export const LOGIN_UPTIME_S = 180;

/**
 * Whether the window comes up without taking focus as the app starts (2026-11-03, "Start quietly"): when that is on, or
 * when Windows started the app at login (by its argument, or for an older login item by the PC having just started).
 * It is shown either way; only the keyboard focus stays where it was. Opening it later (tray, a second launch) focuses it.
 */
export function startsQuietly(opts: { settings: Pick<DesktopSettings, 'startQuietly' | 'startAtLogin'>; argv: readonly string[]; uptimeSeconds: number }): boolean {
  if (opts.settings.startQuietly === true) return true;
  if (hasSwitch(opts.argv, AT_LOGIN_ARG)) return true;
  return opts.settings.startAtLogin === true && Number.isFinite(opts.uptimeSeconds) && opts.uptimeSeconds >= 0 && opts.uptimeSeconds < LOGIN_UPTIME_S;
}

/** An app chosen in the native dialog (2026-10-22): an existing .exe file, stored by its real path. */
export function validateAppExe(file: string): string {
  if (!path.win32.isAbsolute(file) || !/\.exe$/i.test(file)) throw new Error('Choose a program (.exe) to add.');
  const real = fs.realpathSync.native(file);
  if (!/\.exe$/i.test(real) || !fs.statSync(real).isFile()) throw new Error('That is not a program file.');
  return real;
}

/**
 * What "Open with default app" may open (2026-10-22): documents, media and CAD/3D project files, by extension. Programs,
 * scripts, installers, shortcuts and anything else that runs code is refused with the reason; so is a file with no
 * extension. "Show in Explorer" only reveals a file and is not limited by this.
 */
export const OPEN_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.log', '.csv', '.pdf', '.rtf', '.docx', '.xlsx', '.pptx', '.odt', '.ods',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.avif', '.heic', '.ico', '.psd', '.exr', '.hdr',
  '.mp4', '.mov', '.mkv', '.webm', '.avi', '.mp3', '.wav', '.ogg', '.flac', '.m4a',
  '.stl', '.3mf', '.obj', '.step', '.stp', '.iges', '.igs', '.f3d', '.f3z', '.fbx', '.glb', '.gltf', '.usd', '.usda', '.usdz', '.ply', '.dae', '.blend', '.max', '.ma', '.mb', '.uproject', '.umap', '.uasset', '.gcode', '.zip',
]);
const RUNS_CODE = new Set(['.exe', '.com', '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe', '.js', '.jse', '.mjs', '.cjs', '.wsf', '.wsh', '.msi', '.msix', '.msp', '.appx', '.appinstaller', '.lnk', '.url', '.reg', '.scr', '.cpl', '.hta', '.jar', '.py', '.pyw', '.sh', '.dll', '.sys', '.inf', '.application', '.gadget', '.msc', '.pif', '.scf', '.library-ms', '.search-ms', '.settingcontent-ms', '.html', '.htm', '.svg', '.xml', '.chm']);
export function openRefusal(file: string): string | undefined {
  const ext = path.extname(file).toLowerCase();
  if (!ext) return 'Files without an extension are not opened from Lattice Aspect. Use Show in Explorer.';
  if (RUNS_CODE.has(ext)) return `${ext} files can run code, so Lattice Aspect does not open them. Use Show in Explorer.`;
  if (!OPEN_EXTENSIONS.has(ext)) return `Lattice Aspect opens documents, media and CAD/3D files only; ${ext} is not one of them. Use Show in Explorer.`;
  return undefined;
}

/**
 * A target the service resolved for an open, reveal or launch (2026-10-22), checked again here before Windows sees it:
 * an absolute path that is already its own real path (no link or junction left to follow), inside the root it came from,
 * of the kind expected, and not credentials-like.
 */
export function checkTarget(t: { abs: string; rootPath: string; kind: 'file' | 'dir' }, want: 'file' | 'dir' | 'either'): string {
  if (!path.win32.isAbsolute(t.abs) || !path.win32.isAbsolute(t.rootPath)) throw new Error('The service returned a path this app cannot use.');
  let real: string;
  try { real = fs.realpathSync.native(t.abs); } catch { throw new Error('That file or folder no longer exists.'); }
  if (real.toLowerCase() !== path.resolve(t.abs).toLowerCase() || !isInside(fs.realpathSync.native(t.rootPath), real)) throw new Error('That path leaves its folder.');
  if (looksLikeSecretPath(real)) throw new Error('That looks like it holds passwords or keys, so it won’t be opened.');
  const st = fs.statSync(real);
  const kind = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : undefined;
  if (!kind || kind !== t.kind || (want !== 'either' && kind !== want)) throw new Error(want === 'dir' ? 'That is not a folder.' : want === 'file' ? 'That is not a file.' : 'That is not a file or folder.');
  return real;
}

export function validateRepo(repo: string): string {
  if (!path.isAbsolute(repo)) throw new Error('Choose an absolute repository folder.');
  const root = fs.realpathSync.native(repo);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (pkg.name !== 'agentic-os') throw new Error('This folder is not the Lattice Aspect repository.');
  for (const file of ['dist/server/server/start.js', 'dist/server/server/config.js', 'dist/client/index.html']) {
    if (!fs.existsSync(path.join(root, file))) throw new Error(`The repository build is missing ${file}. Run npm run build in ${root}, then reopen the app.`);
  }
  return root;
}

export function servicePort(value: string | number | undefined): number {
  const port = Number(value ?? 4871);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Service port must be an integer from 1 to 65535.');
  return port;
}

/** Keep navigation on exactly the selected loopback origin; external links never create Electron windows. */
/**
 * What the app's pages may be granted (2026-10-29): clipboard writes, as before, and the microphone for voice calls:
 * audio, from the app's own origin, asked by the main frame. Since the shared call (Shared projects 6A, 2026-11-22,
 * docs/collab/ARCHITECTURE.md decision 15): the camera (video) on the same terms, and screen capture, which grants
 * nothing by itself: the session's display-media handler gives only the one source the person picked in the call's
 * picker (desktop/capture.ts). Every other permission stays refused, and the Browser panel's own session refuses
 * everything (browser.ts).
 */
export function permissionAllowed(permission: string, pageUrl: string | undefined, origin: string, opts: { mainFrame?: boolean; mediaTypes?: readonly string[]; requestingOrigin?: string; mediaType?: string } = {}): boolean {
  if (!pageUrl || !pageUrl.startsWith(origin + '/')) return false;
  if (opts.requestingOrigin !== undefined && opts.requestingOrigin !== origin) return false;
  // a request carries the frame (and, for media, what is asked); a check carries the requesting origin
  const isRequest = opts.mainFrame !== undefined;
  if (permission === 'clipboard-sanitized-write') return isRequest ? opts.mainFrame === true : opts.requestingOrigin === origin;
  if (permission === 'media') {
    if (isRequest) return opts.mainFrame === true && !!opts.mediaTypes?.length && opts.mediaTypes.every((t) => t === 'audio' || t === 'video');
    return opts.requestingOrigin === origin && (opts.mediaType === 'audio' || opts.mediaType === 'video');
  }
  if (permission === 'display-capture') return isRequest ? opts.mainFrame === true : opts.requestingOrigin === origin;
  return false;
}

/**
 * 'join' is a link of the join scheme, whatever its shape (S1, 2026-11-22): it is never loaded, never handed to Windows,
 * only given to the join handler, which validates it with parseJoinLink and passes the page the text or a refusal code.
 * It is decided before the length limit, because a well-formed join link can be longer than 4096 characters.
 */
export function urlAction(raw: string, origin: string): 'internal' | 'external' | 'join' | 'deny' {
  if (isJoinScheme(raw)) return 'join';
  if (raw.length > 4096 || [...raw].some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127)) return 'deny';
  let url: URL;
  try { url = new URL(raw); } catch { return 'deny'; }
  if (url.username || url.password) return 'deny';
  if (url.origin === origin && url.protocol === 'http:' && url.hostname === '127.0.0.1') return 'internal';
  if (url.protocol === 'https:' && url.hostname) return 'external';
  // These are the read/open routes used by the integrations, never prompt/new-session or command URLs.
  if (isAppLink(raw)) return 'external';
  if (/^hermes:\/\/[a-z0-9][a-z0-9._~/-]*$/i.test(raw)) return 'external';
  return 'deny';
}

/**
 * A navigation the app's own page starts in the main window (its will-navigate): its own origin loads; a join link goes to
 * the join handler (as source app-page, which never brings the window forward: it is already in front); a destination
 * urlAction calls external goes to the external opener; anything else is stopped and goes nowhere. 'blocked' means the
 * caller cancels the navigation.
 */
export function appNavigation(url: string, origin: string, to: { join: (url: string) => void; external: (url: string) => void }): 'allow' | 'blocked' {
  const action = urlAction(url, origin);
  if (action === 'internal') return 'allow';
  if (action === 'join') to.join(url);
  else if (action === 'external') to.external(url);
  return 'blocked';
}

/**
 * Join links for Shared projects (S1, 2026-11-22; docs/collab/progress/S1.md). The scheme is what a person sees in the
 * link and in Windows' "Open Lattice Aspect?" prompts, so it carries the product's name (docs/BRAND.md) in the only form
 * a scheme allows: lower-case letters and a hyphen. It is new: no earlier scheme or handler existed to keep.
 *
 * One shape only: lattice-aspect://join/<invitation text>, exactly as written there; the scheme alone may come in any
 * case (Windows matches schemes case-insensitively, so such a link really arrives). The text is Shared projects'
 * invitation (2C: `lsi2.` and base64url, at most 4096 characters). It carries the invitation's secret, so the parser never
 * puts any of it in a refusal, and what it returns is either the text, for the page to show a join preview the person
 * decides on, or a refusal code. It never yields a path, a command or an address to load: a link is never authority to
 * do anything.
 */
export const JOIN_SCHEME = 'lattice-aspect';
const JOIN_HOST = 'join';
/** The invitation text's limit (2C, SYNC_LIMITS.invitationChars); the shell does not import 2C's parser. */
export const JOIN_TEXT_MAX = 4096;
/** The whole link: scheme, `://join/` and the longest text. Anything longer is refused unread. */
export const JOIN_LINK_MAX = `${JOIN_SCHEME}://${JOIN_HOST}/`.length + JOIN_TEXT_MAX;
/**
 * The text's shape: `lsi`, a format number of one to three digits (1 to 999), a dot and base64url. Any such format number
 * passes here, so a link made by a newer version reaches the page, whose own parser says "update the app" instead of the
 * shell refusing it without a reason. The page's parser must refuse a format it does not know without echoing the text.
 */
const JOIN_TEXT_RE = /^lsi[1-9][0-9]{0,2}\.[A-Za-z0-9_-]+$/;
export type JoinRefusal =
  | 'not-text' | 'too-long' | 'bad-character' | 'wrong-scheme' | 'malformed' | 'credentials' | 'port' | 'query' | 'fragment'
  | 'wrong-action' | 'extra-path' | 'no-invitation' | 'bad-encoding' | 'bad-invitation';
export type JoinLink = { kind: 'join'; text: string } | { kind: 'refused'; code: JoinRefusal };

/** Whether a string claims the join scheme (case-insensitive, as Windows matches schemes). Says nothing of its shape. */
export function isJoinScheme(raw: unknown): boolean {
  return typeof raw === 'string' && raw.slice(0, JOIN_SCHEME.length + 1).toLowerCase() === `${JOIN_SCHEME}:`;
}

/**
 * Reads one join link. It is read by hand, not with URL, so no parser's idea of a "non-special" URL decides what the
 * host or path is: printable ASCII only, the scheme (any case), `//`, exactly the host `join` with no credentials and no
 * port, no query and no fragment, exactly one path segment and no trailing slash, no `%` at all (base64url never needs
 * percent-encoding, so a link that holds one is not a link we made, and nothing is decoded), then the invitation text's
 * charset and length. Never throws.
 */
export function parseJoinLink(raw: unknown): JoinLink {
  const refuse = (code: JoinRefusal): JoinLink => ({ kind: 'refused', code });
  if (typeof raw !== 'string') return refuse('not-text');
  if (raw.length > JOIN_LINK_MAX) return refuse('too-long');
  // control characters, spaces, DEL and anything outside ASCII: no normalisation is tried, the link is refused
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c <= 0x20 || c >= 0x7f) return refuse('bad-character');
  }
  if (!isJoinScheme(raw)) return refuse('wrong-scheme');
  let rest = raw.slice(JOIN_SCHEME.length + 1);
  if (!rest.startsWith('//')) return refuse('malformed');
  rest = rest.slice(2);
  // none of these characters is in the invitation's charset, so wherever they stand the link is not one of ours
  if (rest.includes('@')) return refuse('credentials');
  if (rest.includes('?')) return refuse('query');
  if (rest.includes('#')) return refuse('fragment');
  const slash = rest.indexOf('/');
  const host = slash < 0 ? rest : rest.slice(0, slash);
  if (host.includes(':')) return refuse('port');
  if (host !== JOIN_HOST) return refuse('wrong-action');
  const text = slash < 0 ? '' : rest.slice(slash + 1);
  if (!text) return refuse('no-invitation');
  // a trailing slash is a second, empty segment: not the documented shape
  if (text.includes('/')) return refuse('extra-path');
  if (text.includes('%')) return refuse('bad-encoding');
  if (text.length > JOIN_TEXT_MAX || !JOIN_TEXT_RE.test(text)) return refuse('bad-invitation');
  return { kind: 'join', text };
}

/** At most this many arguments claiming the scheme are read from one command line; the rest are not looked at. */
export const JOIN_ARGV_CANDIDATES = 4;
/**
 * The join link on a command line (Windows hands a clicked link to the app as an argument, at launch and to the running
 * app through second-instance). Only arguments that start with the scheme are looked at, never any other argument; the
 * first valid one wins and the others are ignored. With candidates but none valid, the first one's refusal. With none,
 * undefined: an ordinary launch.
 */
export function findJoinLink(argv: readonly unknown[]): JoinLink | undefined {
  let first: JoinLink | undefined;
  let seen = 0;
  for (const arg of argv) {
    if (!isJoinScheme(arg)) continue;
    const link = parseJoinLink(arg);
    if (link.kind === 'join') return link;
    first ??= link;
    if (++seen >= JOIN_ARGV_CANDIDATES) break;
  }
  return first;
}

/**
 * The part of a command line the shell reads switches from (fix pass, 2026-11-22): everything before the first argument
 * that is `--` or that begins with the join scheme (in any case). Every switch the shell reads (`--profile`, `--repo`,
 * `--data`, `--port`, `--dev`, `--at-login`) goes through here, so nothing at or after a link is ever read as a switch,
 * whether or not the registration puts `--` before the link. A link's text comes from outside (a web page, a mail), and
 * Windows splits it into several arguments when it holds a space or a quote: without this, `" --dev` inside a link would
 * point the installed app at the development origin, and `--profile` would move its storage. The join link itself is
 * read separately (findJoinLink), from the whole command line, and only from arguments of the scheme.
 */
export function switchArgs(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (const arg of argv) {
    if (arg === '--' || isJoinScheme(arg)) break;
    out.push(arg);
  }
  return out;
}
/** Whether the command line carries this switch before any `--` or link. */
export function hasSwitch(argv: readonly string[], name: string): boolean {
  return switchArgs(argv).includes(name);
}
/**
 * A switch's value (`--name value`) before any `--` or link; undefined when the switch is absent. A switch with no value
 * after it (the next argument missing, a switch, `--` or a link) is an error: a link is never taken as a value.
 */
export function switchValue(argv: readonly string[], name: string): string | undefined {
  const switches = switchArgs(argv);
  const index = switches.indexOf(name);
  if (index < 0) return undefined;
  const value = switches[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}.`);
  return value;
}

/**
 * A navigation in a Browser panel page (its will-navigate and will-redirect): a web address it may load is allowed; a join
 * link, whatever its shape, is 'join', which the panel refuses without passing the link anywhere (fix pass, 2026-11-22:
 * a page can navigate to one in a loop without any click); anything else is blocked and reported.
 */
export function browserNavigation(url: string, servicePorts: number[]): 'allow' | 'join' | 'block' {
  if (isJoinScheme(url)) return 'join';
  return browserRequestAllowed(url, servicePorts, { topLevel: true }) ? 'allow' : 'block';
}

/**
 * The windows the page opens (2026-11-03): a workspace in a window of its own (frame name `aos-ws-<id>`), or a panel window
 * (a Dockview popout). Each kind has its own limit, so panel windows never crowd out workspace windows or the reverse.
 */
export type ChildKind = 'workspace' | 'panel';
export const CHILD_LIMITS: Record<ChildKind, number> = { panel: 8, workspace: 6 };
export function childKind(frameName: string): ChildKind {
  return frameName.startsWith(WORKSPACE_WINDOW_PREFIX) ? 'workspace' : 'panel';
}
/** Whether one more window of this one's kind may open beside those open now (by frame name). */
export function childAllowed(frameName: string, open: Iterable<string>): boolean {
  const kind = childKind(frameName);
  let n = 0;
  for (const name of open) if (name !== frameName && childKind(name) === kind) n++;
  return n < CHILD_LIMITS[kind];
}

/**
 * The colours the page may give its own window's native surfaces (Theme Studio, 2026-11-20): the background shown before
 * and around the page, the title bar behind the caption buttons, and the buttons' symbols. Exactly these three keys, each
 * an opaque #rrggbb, on a plain object; anything else (another key, an alpha, a short or named colour, an array, an
 * inherited or prototype key) is refused whole, so a damaged request changes nothing.
 */
export interface Appearance { background: string; titleBar: string; symbol: string }
const APPEARANCE_KEYS = ['background', 'titleBar', 'symbol'] as const;
const HEX6 = /^#[0-9a-f]{6}$/i;
export function parseAppearance(raw: unknown): Appearance | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return null;
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== APPEARANCE_KEYS.length || !keys.every((k) => typeof k === 'string' && (APPEARANCE_KEYS as readonly string[]).includes(k))) return null;
  const out: Partial<Appearance> = {};
  for (const key of APPEARANCE_KEYS) {
    const d = Object.getOwnPropertyDescriptor(raw, key);
    if (!d || !('value' in d) || typeof d.value !== 'string' || !HEX6.test(d.value)) return null;
    out[key] = d.value.toLowerCase();
  }
  return out as Appearance;
}

/** A window the page opens may only be this app's own blank popout page (a panel in its own window), under a plain name. */
export function popoutAllowed(raw: string, frameName: string, origin: string): boolean {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(frameName)) return false;
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  return url.origin === origin && url.protocol === 'http:' && url.pathname === '/popout.html' && !url.username && !url.password && !url.hash;
}

const isLoopback = (host: string) => host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '::1' || host === '0.0.0.0' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
const portOf = (url: URL) => Number(url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80));

/**
 * What the Browser panel's pages may load: web addresses (local previews included), never this app's own service
 * (which would put a web page on the app's origin), local files or browser-internal pages.
 */
export function browserRequestAllowed(raw: string, servicePorts: number[], opts: { topLevel?: boolean } = {}): boolean {
  if (raw.length > 16_384) return false;
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (!opts.topLevel && (url.protocol === 'data:' || url.protocol === 'blob:')) return true;
  const schemes = opts.topLevel ? ['http:', 'https:'] : ['http:', 'https:', 'ws:', 'wss:'];
  if (!schemes.includes(url.protocol)) return false;
  if (url.username || url.password) return false;
  if (isLoopback(url.hostname) && servicePorts.includes(portOf(url))) return false;
  return true;
}

export interface Box { x: number; y: number; width: number; height: number }

/**
 * Fits a saved window box onto the displays connected now: a box mostly off every display (a monitor that is gone,
 * negative coordinates after a layout change) moves onto the primary display, and no box is larger than its display.
 */
export function clampBox(box: Box, areas: Box[]): Box {
  if (!areas.length) return box;
  const overlap = (a: Box) => Math.max(0, Math.min(box.x + box.width, a.x + a.width) - Math.max(box.x, a.x)) * Math.max(0, Math.min(box.y + box.height, a.y + a.height) - Math.max(box.y, a.y));
  let best = areas[0]!;
  let bestOverlap = overlap(best);
  for (const a of areas.slice(1)) {
    const o = overlap(a);
    if (o > bestOverlap) { best = a; bestOverlap = o; }
  }
  const target = bestOverlap >= Math.min(box.width * box.height * 0.25, 120 * 120) ? best : areas[0]!;
  const width = Math.max(200, Math.min(Math.round(box.width), target.width));
  const height = Math.max(150, Math.min(Math.round(box.height), target.height));
  const x = Math.min(Math.max(Math.round(box.x), target.x), target.x + target.width - width);
  const y = Math.min(Math.max(Math.round(box.y), target.y), target.y + target.height - height);
  return { x, y, width, height };
}

/** A display as the placement rules need it (Electron's id and work area, in device-independent pixels). */
export interface DisplayArea { id: number; workArea: Box }

/**
 * Whether a window can still be reached: enough of its top strip (its title bar and tabs, where it is dragged from) lies
 * on one display. A window whose monitor went away, or that sits past every edge, cannot be.
 */
export function reachable(box: Box, areas: Box[]): boolean {
  const strip = { x: box.x, y: box.y, width: box.width, height: Math.min(40, box.height) };
  const need = Math.min(160, Math.max(40, box.width / 3));
  return areas.some((a) => {
    const w = Math.min(strip.x + strip.width, a.x + a.width) - Math.max(strip.x, a.x);
    const h = Math.min(strip.y + strip.height, a.y + a.height) - Math.max(strip.y, a.y);
    return w >= need && h >= Math.min(20, strip.height);
  });
}

/**
 * Where a window goes on the displays connected now (2026-10-24, docs/MULTI-MONITOR.md). On its own monitor when that is
 * still connected; where it is when it can be reached; otherwise (its monitor is gone) centred on the primary display at
 * a size that fits. Never off-screen, never larger than the display it lands on. `displays[0]` is the primary display.
 */
export function rescueBox(box: Box, displays: DisplayArea[], preferredId?: number): Box {
  if (!displays.length) return box;
  const areas = displays.map((d) => d.workArea);
  const own = preferredId === undefined ? undefined : displays.find((d) => d.id === preferredId);
  if (own) return clampBox(box, [own.workArea]);
  if (reachable(box, areas)) return clampBox(box, areas);
  const p = areas[0]!;
  const width = Math.max(200, Math.min(Math.round(box.width), Math.round(p.width * 0.9)));
  const height = Math.max(150, Math.min(Math.round(box.height), Math.round(p.height * 0.9)));
  return { x: p.x + Math.round((p.width - width) / 2), y: p.y + Math.round((p.height - height) / 2), width, height };
}

const CLOSE_IT = 'Close that program or restart this PC, then open Lattice Aspect again.';

/**
 * What the shell does with what answers on one port it would attach to (security review H1, 2026-11-10): attach only to a
 * listener that proved it holds this data folder's page key (server/lib/service-status.ts proveService), since the
 * shell then hands that listener the key. Saying "agentic-os" proves nothing: another Windows account can listen on the
 * port first and say it. On the shell's own port anything else stops the start, with what was found and that the key was
 * not sent; on the older shells' port (4871) it is passed over, as another data folder's service was before.
 */
export type ServiceVerdict = { attach: string } | { next: true } | { refuse: string };
export function serviceVerdict(candidate: number, port: number, status: ServiceStatus, proven: boolean): ServiceVerdict {
  if (status.kind === 'agentic-os' && proven) return { attach: status.url };
  if (candidate !== port || status.kind === 'free') return { next: true };
  if (status.kind === 'agentic-os') return { refuse: `Something on port ${port} says it is Lattice Aspect but could not prove it uses this data folder. It may be another copy of Lattice Aspect, or another program. The app’s key was not sent to it, and nothing was started. ${CLOSE_IT}` };
  return { refuse: `Another program on this PC is already using port ${port}, which Lattice Aspect needs. Nothing was started. ${CLOSE_IT}` };
}

/**
 * The service the shell may attach to: its own port first, then 4871. Each is asked for the proof only with the key in this
 * data folder (none there yet: no service of this folder has run, so there is nothing to attach to) and only when it says
 * it is Agentic OS. The key itself is never sent here. probe and prove are the network steps, replaced in tests.
 */
export async function existingService(port: number, dataDir: string, net: { probe: typeof probeService; prove: typeof proveService } = { probe: probeService, prove: proveService }): Promise<string | undefined> {
  const key = readPageKey(dataDir);
  for (const candidate of new Set([port, 4871])) {
    const status = await net.probe(candidate);
    const proven = status.kind === 'agentic-os' && !!key && (await net.prove(candidate, key));
    const verdict = serviceVerdict(candidate, port, status, proven);
    if ('attach' in verdict) return verdict.attach;
    if ('refuse' in verdict) throw new Error(verdict.refuse);
  }
  return undefined;
}
