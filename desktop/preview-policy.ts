/**
 * Shared project previews (package P3, 2026-11-22; docs/collab/progress/6B.md, "What the page must do to show a preview
 * safely"). A preview is another person's running app, reached through this PC's own loopback tunnel to it. Its page is
 * untrusted content: it runs in its own sandboxed view, in an in-memory session of its own, with no preload, no Node and
 * no app bridge, and these rules decide what it may load. Pure, so the tests read them without Electron.
 */

export const PREVIEW_LIMITS = { views: 8 } as const;
const PROJECT_RE = /^sp_[0-9a-f]{32}$/;
const PREVIEW_RE = /^sv_[0-9a-f]{32}$/;

export interface PreviewTarget { projectId: string; previewId: string; origin: string; port: number }

/**
 * What the page asks the shell to open, checked: a shared project's id, an offered preview's id, and the address the
 * service answered for this PC's tunnel (http on 127.0.0.1 at one port, nothing else). Anything else is refused whole.
 */
export function parsePreviewOpen(raw: unknown, servicePorts: readonly number[]): PreviewTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as { projectId?: unknown; previewId?: unknown; url?: unknown };
  if (typeof v.projectId !== 'string' || !PROJECT_RE.test(v.projectId)) return null;
  if (typeof v.previewId !== 'string' || !PREVIEW_RE.test(v.previewId)) return null;
  if (typeof v.url !== 'string' || v.url.length > 64) return null;
  let url: URL;
  try { url = new URL(v.url); } catch { return null; }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password) return null;
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || servicePorts.includes(port)) return null;
  return { projectId: v.projectId, previewId: v.previewId, origin: `http://127.0.0.1:${port}`, port };
}

/** The in-memory session of one preview: never persisted ("persist:" is absent), never the app's or another preview's. */
export const previewPartition = (t: Pick<PreviewTarget, 'projectId' | 'previewId'>): string => `collab-preview-${t.projectId}-${t.previewId}`;
/** The key a view is kept under. */
export const previewKey = (t: Pick<PreviewTarget, 'projectId' | 'previewId'>): string => `${t.projectId}/${t.previewId}`;

const LOOPBACK = (host: string) => host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '::1' || host === '0.0.0.0' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
/** An address that names this PC's network or the local one: loopback, private, link-local, carrier-grade, multicast, .local names. */
export function localAddress(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (LOOPBACK(host.toLowerCase()) || h === '::1' || h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.internal') || h.endsWith('.home.arpa') || (!h.includes('.') && !h.includes(':'))) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  // IPv6: unique local (fc00::/7), link-local (fe80::/10), mapped IPv4, unspecified
  return h.includes(':') && (/^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:') || h === '::');
}

const portOf = (url: URL) => Number(url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80));
/** The preview's own origin, as 127.0.0.1 or localhost at its one port. */
export function ownOrigin(url: URL, t: Pick<PreviewTarget, 'port'>): boolean {
  return (url.protocol === 'http:' || url.protocol === 'ws:') && (url.hostname === '127.0.0.1' || url.hostname === 'localhost') && portOf(url) === t.port && !url.username && !url.password;
}

/**
 * A navigation of the preview's page (will-navigate, will-redirect, a new window): only its own origin. Anything else is
 * not loaded; the page may show it to the person as an address they can copy, nothing more.
 */
export function previewNavigation(raw: string, t: Pick<PreviewTarget, 'port'>): 'allow' | 'block' {
  if (raw.length > 16_384) return 'block';
  try { return ownOrigin(new URL(raw), t) ? 'allow' : 'block'; } catch { return 'block'; }
}

/**
 * A request the preview's page makes (every resource type): its own origin; data and blob below the top level; and, for a
 * subresource only, an https or wss address on the internet (fonts, a CDN). Never another port of this PC (the app's own
 * service, its gateway, any other local program), the local network, plain http elsewhere, files or browser pages.
 */
export function previewRequestAllowed(raw: string, t: Pick<PreviewTarget, 'port'>, opts: { topLevel: boolean }): boolean {
  if (raw.length > 16_384) return false;
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (ownOrigin(url, t)) return true;
  if (opts.topLevel) return false;
  if (url.protocol === 'data:' || url.protocol === 'blob:') return true;
  if (url.protocol !== 'https:' && url.protocol !== 'wss:') return false;
  if (url.username || url.password) return false;
  return !localAddress(url.hostname);
}
