import { WebContentsView, session, type BrowserWindow, type Session, type WebContents } from 'electron';
import { browserNavigation, browserRequestAllowed, isJoinScheme, type Box } from './policy.js';

/**
 * The Browser panel's pages: one sandboxed WebContentsView per panel, in their own in-memory session (no cookies,
 * sign-ins or storage shared with the app or with the user's own browser, and nothing kept after Quit). No preload, no
 * Node, no app bridge. They may load web addresses only, never this app's service; pop-ups, permission requests and
 * downloads are refused and reported to the panel, which offers the user's own next step. The view is laid over the
 * panel's placeholder in whichever window shows the panel (the main window or a popout).
 */

export interface BrowserState {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: { code: number; description: string; url: string };
  blocked?: { kind: 'popup' | 'permission' | 'download' | 'navigation'; detail: string; at: number };
}

interface Entry {
  view: WebContentsView;
  host?: BrowserWindow;
  state: BrowserState;
}

export const BROWSER_LIMITS = { views: 12, idChars: 80 } as const;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export class BrowserManager {
  private readonly views = new Map<string, Entry>();
  private readonly byContents = new Map<number, string>();
  private ses?: Session;

  constructor(
    private readonly deps: {
      /** Ports of this app's service; pages may never reach them. */
      servicePorts: () => number[];
      notify: (s: BrowserState) => void;
      key: (id: string, key: string) => void;
      windowFor: (name: string) => BrowserWindow | undefined;
      /**
       * A page in the panel navigated to or opened a join link (fix pass, 2026-11-22): refused. It is never loaded, never
       * handed to Windows or to the app's page, and never repeated in the panel's blocked notice, since it carries an
       * invitation's secret. This is told only that one was met (for a rate-limited log line), never the link: a page
       * can do it in a loop with no click, and S1 first routed it to the join preview, which let any web page take the
       * window's focus and swap the invitation shown.
       */
      webJoinLink?: () => void;
    },
  ) {}

  private session(): Session {
    if (this.ses) return this.ses;
    // no "persist:" prefix: an in-memory session, gone when Agentic OS quits
    const ses = session.fromPartition('aos-browser');
    ses.setPermissionRequestHandler((contents, permission, callback) => {
      callback(false);
      this.blocked(contents, 'permission', permission);
    });
    ses.setPermissionCheckHandler(() => false);
    ses.on('will-download', (event, item, contents) => {
      event.preventDefault();
      if (contents) this.blocked(contents, 'download', item.getFilename() || item.getURL());
    });
    ses.webRequest.onBeforeRequest((details, callback) => {
      const ok = browserRequestAllowed(details.url, this.deps.servicePorts(), { topLevel: details.resourceType === 'mainFrame' });
      callback({ cancel: !ok });
    });
    // the ordinary Chromium user agent (some sites refuse Electron's)
    ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|agentic-os[\w-]*|Agentic ?OS|Lattice ?Aspect)\/\S+/gi, ''));
    this.ses = ses;
    return ses;
  }

  private stateOf(id: string, wc: WebContents, extra: Partial<BrowserState> = {}): BrowserState {
    const prev = this.views.get(id)?.state;
    return {
      id,
      url: wc.getURL(),
      title: wc.getTitle(),
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      ...(prev?.error ? { error: prev.error } : {}),
      ...(prev?.blocked ? { blocked: prev.blocked } : {}),
      ...extra,
    };
  }

  private update(id: string, extra: Partial<BrowserState> = {}): void {
    const e = this.views.get(id);
    if (!e || e.view.webContents.isDestroyed()) return;
    e.state = this.stateOf(id, e.view.webContents, extra);
    this.deps.notify(e.state);
  }

  private blocked(contents: WebContents, kind: NonNullable<BrowserState['blocked']>['kind'], detail: string): void {
    const id = this.byContents.get(contents.id);
    if (id) this.update(id, { blocked: { kind, detail: detail.slice(0, 2048), at: Date.now() } });
  }

  create(id: unknown, opts: { url?: unknown }): BrowserState {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error('Invalid browser id.');
    const existing = this.views.get(id);
    if (existing) return existing.state;
    if (this.views.size >= BROWSER_LIMITS.views) throw new Error(`At most ${BROWSER_LIMITS.views} Browser panels at a time.`);
    const view = new WebContentsView({
      webPreferences: { session: this.session(), sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false, safeDialogs: true, spellcheck: false, webSecurity: true, allowRunningInsecureContent: false },
    });
    view.setBackgroundColor('#ffffff');
    view.setVisible(false);
    const wc = view.webContents;
    const entry: Entry = { view, state: { id, url: '', title: '', loading: false, canGoBack: false, canGoForward: false } };
    this.views.set(id, entry);
    this.byContents.set(wc.id, id);
    const ports = () => this.deps.servicePorts();
    wc.setWindowOpenHandler(({ url }) => {
      if (isJoinScheme(url)) this.deps.webJoinLink?.();
      else this.blocked(wc, 'popup', url);
      return { action: 'deny' };
    });
    const guard = (event: { preventDefault(): void }, url: string) => {
      const verdict = browserNavigation(url, ports());
      if (verdict === 'allow') return;
      event.preventDefault();
      if (verdict === 'join') this.deps.webJoinLink?.();
      else this.blocked(wc, 'navigation', url);
    };
    wc.on('will-navigate', (event, url) => guard(event, url));
    wc.on('will-redirect', (event, url) => guard(event, url));
    wc.on('will-attach-webview', (event) => event.preventDefault());
    wc.on('did-start-loading', () => this.update(id, { error: undefined }));
    wc.on('did-stop-loading', () => this.update(id));
    wc.on('did-navigate', () => this.update(id));
    wc.on('did-navigate-in-page', () => this.update(id));
    wc.on('page-title-updated', () => this.update(id));
    wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      // -3 is an aborted load (a new navigation replaced it), not a failure
      if (isMainFrame && code !== -3) this.update(id, { error: { code, description, url } });
    });
    wc.on('render-process-gone', (_e, details) => this.update(id, { error: { code: -1, description: `The page stopped (${details.reason}).`, url: wc.getURL() } }));
    // the app's own palette and address keys still work while a page has the keyboard
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const ctrl = input.control || input.meta;
      const k = input.key.toLowerCase();
      if (ctrl && ((input.shift && k === 'p') || (!input.shift && (k === 'k' || k === 'l')))) {
        event.preventDefault();
        this.deps.key(id, input.shift ? 'palette' : k === 'k' ? 'palette' : 'address');
      }
    });
    const url = typeof opts.url === 'string' && browserRequestAllowed(opts.url, ports(), { topLevel: true }) ? opts.url : undefined;
    if (url) void wc.loadURL(url).catch(() => undefined);
    entry.state = this.stateOf(id, wc, url ? { url, loading: true } : {});
    return entry.state;
  }

  private entry(id: unknown): Entry {
    const e = typeof id === 'string' ? this.views.get(id) : undefined;
    if (!e || e.view.webContents.isDestroyed()) throw new Error('That Browser panel is not open.');
    return e;
  }

  navigate(id: unknown, raw: unknown): BrowserState {
    const e = this.entry(id);
    if (typeof raw !== 'string' || !browserRequestAllowed(raw, this.deps.servicePorts(), { topLevel: true })) throw new Error('The Browser panel opens web addresses (http or https) only, and never Lattice Aspect itself.');
    void e.view.webContents.loadURL(raw).catch(() => undefined);
    e.state = this.stateOf(e.state.id, e.view.webContents, { url: raw, loading: true, error: undefined, blocked: undefined });
    return e.state;
  }

  command(id: unknown, cmd: unknown): BrowserState {
    const e = this.entry(id);
    const wc = e.view.webContents;
    switch (cmd) {
      case 'back':
        if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        break;
      case 'forward':
        if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        break;
      case 'reload':
        wc.reload();
        break;
      case 'stop':
        wc.stop();
        break;
      case 'devtools':
        wc.openDevTools({ mode: 'detach' });
        break;
      case 'dismiss':
        e.state = { ...e.state, blocked: undefined };
        break;
      default:
        throw new Error('Unknown browser command.');
    }
    e.state = this.stateOf(e.state.id, wc, cmd === 'dismiss' ? { blocked: undefined } : {});
    return e.state;
  }

  /** Lays the page over its panel (CSS pixels of the host page, which the host's zoom turns into window pixels). */
  place(id: unknown, where: unknown): void {
    const e = typeof id === 'string' ? this.views.get(id) : undefined;
    if (!e || e.view.webContents.isDestroyed()) return;
    const w = where as { window?: unknown; rect?: Partial<Box> } | null;
    const rect = w?.rect;
    const ok = !!w && typeof w.window === 'string' && !!rect && [rect.x, rect.y, rect.width, rect.height].every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 100_000);
    const win = ok ? this.deps.windowFor(w!.window as string) : undefined;
    if (!ok || !win || win.isDestroyed() || rect!.width! < 4 || rect!.height! < 4) {
      e.view.setVisible(false);
      return;
    }
    if (e.host !== win) {
      if (e.host && !e.host.isDestroyed()) e.host.contentView.removeChildView(e.view);
      win.contentView.addChildView(e.view);
      e.host = win;
    }
    const z = win.webContents.getZoomFactor() || 1;
    e.view.setBounds({ x: Math.round(rect!.x! * z), y: Math.round(rect!.y! * z), width: Math.round(rect!.width! * z), height: Math.round(rect!.height! * z) });
    e.view.setVisible(true);
  }

  /** A still picture of the page, shown while a menu or dialog covers the panel (a native view would hide them). */
  async snapshot(id: unknown): Promise<string | null> {
    const e = typeof id === 'string' ? this.views.get(id) : undefined;
    if (!e || e.view.webContents.isDestroyed() || !e.view.getVisible()) return null;
    try {
      const img = await e.view.webContents.capturePage();
      if (img.isEmpty()) return null;
      const size = img.getSize();
      const small = size.width > 1600 ? img.resize({ width: 1600 }) : img;
      return `data:image/jpeg;base64,${small.toJPEG(82).toString('base64')}`;
    } catch {
      return null;
    }
  }

  destroy(id: unknown): void {
    const e = typeof id === 'string' ? this.views.get(id) : undefined;
    if (!e) return;
    this.views.delete(id as string);
    this.byContents.delete(e.view.webContents.id);
    if (e.host && !e.host.isDestroyed()) e.host.contentView.removeChildView(e.view);
    if (!e.view.webContents.isDestroyed()) e.view.webContents.close();
  }

  /** A window is going away: the pages it showed are hidden until their panels are placed again. */
  windowClosing(win: BrowserWindow): void {
    for (const e of this.views.values()) {
      if (e.host !== win) continue;
      e.view.setVisible(false);
      if (!win.isDestroyed()) win.contentView.removeChildView(e.view);
      e.host = undefined;
    }
  }

  destroyAll(): void {
    for (const id of [...this.views.keys()]) this.destroy(id);
  }
}
