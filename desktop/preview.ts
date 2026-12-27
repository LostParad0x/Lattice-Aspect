import { WebContentsView, session, type BrowserWindow, type Session, type WebContents } from 'electron';
import type { Box } from './policy.js';
import { PREVIEW_LIMITS, parsePreviewOpen, previewKey, previewNavigation, previewPartition, previewRequestAllowed, type PreviewTarget } from './preview-policy.js';

/**
 * Shared project previews (package P3, 2026-11-22). Each open preview is one sandboxed WebContentsView in an in-memory
 * session of its own (`collab-preview-<project>-<preview>`, no "persist:"), so its cookies and storage are that preview's
 * alone, and they are cleared when it closes. No preload, no Node, no app bridge. It may load only its own origin (this PC's
 * loopback tunnel to the owner's app, the address the service answered); every permission is refused, downloads are
 * cancelled, new windows and navigations elsewhere are refused and reported to the tab. Nothing of the person's (cookie,
 * header, sign-in) is added to its requests. The view is laid over the tab's placeholder, as the Browser panel's is.
 */

export interface PreviewState {
  key: string;
  projectId: string;
  previewId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: { code: number; description: string };
  blocked?: { kind: 'popup' | 'permission' | 'download' | 'navigation'; detail: string; at: number };
}

interface Entry { view: WebContentsView; target: PreviewTarget; host?: BrowserWindow; state: PreviewState }

export class PreviewManager {
  private readonly views = new Map<string, Entry>();
  private readonly byContents = new Map<number, string>();
  private readonly configured = new WeakSet<Session>();

  constructor(private readonly deps: { servicePorts: () => number[]; notify: (s: PreviewState) => void; windowFor: (name: string) => BrowserWindow | undefined }) {}

  /** The target each partition serves now (a preview reopened at another tunnel port takes the new port). */
  private readonly targets = new Map<string, PreviewTarget>();

  private sessionFor(t: PreviewTarget): Session {
    const partition = previewPartition(t);
    this.targets.set(partition, t);
    const ses = session.fromPartition(partition);
    if (this.configured.has(ses)) return ses;
    ses.setPermissionRequestHandler((contents, permission, callback) => { callback(false); this.blocked(contents, 'permission', permission); });
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler?.(() => false);
    ses.on('will-download', (event, item, contents) => { event.preventDefault(); if (contents) this.blocked(contents, 'download', item.getFilename() || 'a file'); });
    ses.webRequest.onBeforeRequest((details, callback) => {
      const now = this.targets.get(partition);
      callback({ cancel: !now || !previewRequestAllowed(details.url, now, { topLevel: details.resourceType === 'mainFrame' }) });
    });
    this.configured.add(ses);
    return ses;
  }

  private stateOf(e: Entry, extra: Partial<PreviewState> = {}): PreviewState {
    const wc = e.view.webContents;
    return {
      key: previewKey(e.target), projectId: e.target.projectId, previewId: e.target.previewId,
      url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading(), canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward(),
      ...(e.state.error ? { error: e.state.error } : {}), ...(e.state.blocked ? { blocked: e.state.blocked } : {}), ...extra,
    };
  }

  private update(key: string, extra: Partial<PreviewState> = {}): void {
    const e = this.views.get(key);
    if (!e || e.view.webContents.isDestroyed()) return;
    e.state = this.stateOf(e, extra);
    this.deps.notify(e.state);
  }

  private blocked(contents: WebContents, kind: NonNullable<PreviewState['blocked']>['kind'], detail: string): void {
    const key = this.byContents.get(contents.id);
    if (key) this.update(key, { blocked: { kind, detail: detail.slice(0, 2048), at: Date.now() } });
  }

  open(raw: unknown): PreviewState {
    const t = parsePreviewOpen(raw, this.deps.servicePorts());
    if (!t) throw new Error('That is not a preview this PC opened.');
    const key = previewKey(t);
    const existing = this.views.get(key);
    if (existing && existing.target.port === t.port) return existing.state;
    if (existing) this.close(t);
    if (this.views.size >= PREVIEW_LIMITS.views) throw new Error(`At most ${PREVIEW_LIMITS.views} previews open at a time.`);
    const view = new WebContentsView({
      webPreferences: { session: this.sessionFor(t), sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false, safeDialogs: true, spellcheck: false, webSecurity: true, allowRunningInsecureContent: false },
    });
    view.setBackgroundColor('#ffffff');
    view.setVisible(false);
    const wc = view.webContents;
    const entry: Entry = { view, target: t, state: { key, projectId: t.projectId, previewId: t.previewId, url: '', title: '', loading: true, canGoBack: false, canGoForward: false } };
    this.views.set(key, entry);
    this.byContents.set(wc.id, key);
    wc.setWindowOpenHandler(({ url }) => {
      if (previewNavigation(url, t) === 'allow') void wc.loadURL(url).catch(() => undefined);
      else this.blocked(wc, 'popup', url);
      return { action: 'deny' };
    });
    const guard = (event: { preventDefault(): void }, url: string) => {
      if (previewNavigation(url, t) === 'allow') return;
      event.preventDefault();
      this.blocked(wc, 'navigation', url);
    };
    wc.on('will-navigate', (event, url) => guard(event, url));
    wc.on('will-redirect', (event, url) => guard(event, url));
    wc.on('will-frame-navigate', (event) => { if (!event.isMainFrame && previewNavigation(event.url, t) !== 'allow') event.preventDefault(); });
    wc.on('will-attach-webview', (event) => event.preventDefault());
    wc.on('did-start-loading', () => this.update(key, { error: undefined }));
    wc.on('did-stop-loading', () => this.update(key));
    wc.on('did-navigate', () => this.update(key));
    wc.on('did-navigate-in-page', () => this.update(key));
    wc.on('page-title-updated', () => this.update(key));
    wc.on('did-fail-load', (_e, code, description, _url, isMainFrame) => { if (isMainFrame && code !== -3) this.update(key, { error: { code, description } }); });
    wc.on('render-process-gone', (_e, details) => this.update(key, { error: { code: -1, description: `The page stopped (${details.reason}).` } }));
    void wc.loadURL(`${t.origin}/`).catch(() => undefined);
    entry.state = this.stateOf(entry, { url: `${t.origin}/`, loading: true });
    return entry.state;
  }

  private entry(raw: unknown): Entry {
    const v = (raw ?? {}) as { projectId?: unknown; previewId?: unknown };
    const e = typeof v.projectId === 'string' && typeof v.previewId === 'string' ? this.views.get(`${v.projectId}/${v.previewId}`) : undefined;
    if (!e || e.view.webContents.isDestroyed()) throw new Error('That preview is not open.');
    return e;
  }

  command(raw: unknown, cmd: unknown): PreviewState {
    const e = this.entry(raw);
    const wc = e.view.webContents;
    if (cmd === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (cmd === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (cmd === 'reload') wc.reload();
    else if (cmd === 'home') void wc.loadURL(`${e.target.origin}/`).catch(() => undefined);
    else if (cmd === 'dismiss') e.state = { ...e.state, blocked: undefined };
    else if (cmd !== 'back' && cmd !== 'forward') throw new Error('Unknown preview command.');
    e.state = this.stateOf(e, cmd === 'dismiss' ? { blocked: undefined } : {});
    return e.state;
  }

  /** Lays the page over its tab (CSS pixels of the host page, which the host's zoom turns into window pixels); null hides it. */
  place(raw: unknown, where: unknown): void {
    let e: Entry;
    try { e = this.entry(raw); } catch { return; }
    const w = where as { window?: unknown; rect?: Partial<Box> } | null;
    const rect = w?.rect;
    const ok = !!w && typeof w.window === 'string' && !!rect && [rect.x, rect.y, rect.width, rect.height].every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 100_000);
    const win = ok ? this.deps.windowFor(w!.window as string) : undefined;
    if (!ok || !win || win.isDestroyed() || rect!.width! < 4 || rect!.height! < 4) { e.view.setVisible(false); return; }
    if (e.host !== win) {
      if (e.host && !e.host.isDestroyed()) e.host.contentView.removeChildView(e.view);
      win.contentView.addChildView(e.view);
      e.host = win;
    }
    const z = win.webContents.getZoomFactor() || 1;
    e.view.setBounds({ x: Math.round(rect!.x! * z), y: Math.round(rect!.y! * z), width: Math.round(rect!.width! * z), height: Math.round(rect!.height! * z) });
    e.view.setVisible(true);
  }

  async snapshot(raw: unknown): Promise<string | null> {
    let e: Entry;
    try { e = this.entry(raw); } catch { return null; }
    if (!e.view.getVisible()) return null;
    try {
      const img = await e.view.webContents.capturePage();
      if (img.isEmpty()) return null;
      const small = img.getSize().width > 1600 ? img.resize({ width: 1600 }) : img;
      return `data:image/jpeg;base64,${small.toJPEG(82).toString('base64')}`;
    } catch { return null; }
  }

  /** Closes the view and clears its session's cookies, storage and cache, so nothing of it is left for a next open. */
  close(raw: unknown): void {
    const v = (raw ?? {}) as { projectId?: unknown; previewId?: unknown };
    if (typeof v.projectId !== 'string' || typeof v.previewId !== 'string') return;
    const key = `${v.projectId}/${v.previewId}`;
    const e = this.views.get(key);
    if (!e) return;
    this.views.delete(key);
    this.byContents.delete(e.view.webContents.id);
    if (e.host && !e.host.isDestroyed()) e.host.contentView.removeChildView(e.view);
    if (!e.view.webContents.isDestroyed()) e.view.webContents.close();
    this.targets.delete(previewPartition(e.target));
    const ses = session.fromPartition(previewPartition(e.target));
    void ses.clearStorageData().catch(() => undefined);
    void ses.clearCache().catch(() => undefined);
  }

  windowClosing(win: BrowserWindow): void {
    for (const e of this.views.values()) {
      if (e.host !== win) continue;
      e.view.setVisible(false);
      if (!win.isDestroyed()) win.contentView.removeChildView(e.view);
      e.host = undefined;
    }
  }

  closeAll(): void {
    for (const e of [...this.views.values()]) this.close(e.target);
  }
}
