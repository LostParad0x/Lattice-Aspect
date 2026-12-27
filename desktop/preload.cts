// The Agentic OS page's narrow bridge to the desktop shell (window.aosDesktop). Sandboxed preload: CommonJS, only the
// 'electron' module. Each call is a request the main process validates (sender, origin, arguments) and may refuse.
// Remote web content never gets this: the Browser panel's pages run in separate views with no preload at all.
// a sandboxed preload must be CommonJS, and this is how TypeScript writes a CommonJS import under verbatimModuleSyntax
// eslint-disable-next-line @typescript-eslint/no-require-imports
import electron = require('electron');

const { contextBridge, ipcRenderer } = electron;

type Box = { x: number; y: number; width: number; height: number };
let quitListeners = 0;

function listen<T>(channel: string, cb: (value: T) => void): () => void {
  const handler = (_e: unknown, value: T) => cb(value);
  ipcRenderer.on(channel, handler);
  return () => void ipcRenderer.removeListener(channel, handler);
}

/** Opening outside Agentic OS (2026-10-22) happens only on the owner’s click: without a live user gesture nothing is sent. */
function clicked<T>(send: () => Promise<T>): Promise<T | { ok: false; reason: string }> {
  return navigator.userActivation?.isActive ? send() : Promise.resolve({ ok: false, reason: 'Opening outside Lattice Aspect needs a click in this window.' });
}

/**
 * Join links for Shared projects (S1, 2026-11-22; desktop/join-link.ts). The shell checked the link; the page gets either
 * the invitation text, to show the join preview the person decides on, or that a link was refused (a code, never the
 * text). The main process holds one link until the page listens, so subscribing late still gets it. Only these fields are
 * copied across, each checked again.
 */
type JoinLinkEvent = { kind: 'join'; text: string; source: string } | { kind: 'refused'; code: string; source: string };
const joinListeners = new Set<(link: JoinLinkEvent) => void>();
const shortWord = (v: unknown): v is string => typeof v === 'string' && /^[a-z-]{1,32}$/.test(v);
function joinEvent(value: unknown): JoinLinkEvent | undefined {
  const v = (value ?? {}) as { kind?: unknown; text?: unknown; code?: unknown; source?: unknown };
  if (!shortWord(v.source)) return undefined;
  if (v.kind === 'join' && typeof v.text === 'string' && v.text.length <= 4096) return { kind: 'join', text: v.text, source: v.source };
  if (v.kind === 'refused' && shortWord(v.code)) return { kind: 'refused', code: v.code, source: v.source };
  return undefined;
}
ipcRenderer.on('aos:join:link', (_e, value: unknown) => {
  const link = joinEvent(value);
  if (link) for (const cb of [...joinListeners]) cb(link);
});

contextBridge.exposeInMainWorld('aosDesktop', {
  version: 1,
  files: {
    reveal: (root: string, path: string) => clicked(() => ipcRenderer.invoke('aos:files:reveal', root, path)),
    open: (root: string, path: string) => clicked(() => ipcRenderer.invoke('aos:files:open', root, path)),
    // Windows' own folder dialog (a starter project's Browse, 2026-11-10): answers the folder chosen, never opens one
    gitIncluded: () => ipcRenderer.invoke('aos:git:included'),
    canChooseGit: () => ipcRenderer.invoke('aos:git:can-choose'),
    chooseGit: () => clicked(() => ipcRenderer.invoke('aos:git:choose')),
    installGit: () => clicked(() => ipcRenderer.invoke('aos:git:install')),
    chooseFolder: () => clicked(() => ipcRenderer.invoke('aos:files:choose-folder')),
  },
  apps: {
    list: () => ipcRenderer.invoke('aos:apps:list'),
    add: () => clicked(() => ipcRenderer.invoke('aos:apps:add')),
    remove: (id: string) => clicked(() => ipcRenderer.invoke('aos:apps:remove', id)),
    rename: (id: string, name: string) => ipcRenderer.invoke('aos:apps:rename', id, name),
    launch: (id: string, root: string, path: string) => clicked(() => ipcRenderer.invoke('aos:apps:launch', id, root, path)),
  },
  window: {
    minimize: () => ipcRenderer.send('aos:window', 'minimize'),
    toggleMaximize: () => ipcRenderer.send('aos:window', 'toggleMaximize'),
    close: () => ipcRenderer.send('aos:window', 'close'),
    state: () => ipcRenderer.invoke('aos:window:state'),
    onState: (cb: (s: { maximized: boolean; focused: boolean; visibility?: Record<string, boolean> }) => void) => listen('aos:window:state', cb),
    appMenu: (x: number, y: number) => ipcRenderer.send('aos:window', 'appMenu', { x, y }),
    setZoom: (z: number) => ipcRenderer.send('aos:window', 'setZoom', { z }),
    // the theme's colours for this window's own frame (Theme Studio, 2026-11-20): three values copied out, each checked
    // by the main process (opaque #rrggbb) and applied to this window only; present only in shells that have it
    setAppearance: (a: { background?: unknown; titleBar?: unknown; symbol?: unknown }) => ipcRenderer.send('aos:window', 'setAppearance', { background: a?.background, titleBar: a?.titleBar, symbol: a?.symbol }),
  },
  displays: {
    clampBoxes: (boxes: Array<Box | null>) => ipcRenderer.invoke('aos:displays:clamp', boxes),
  },
  // Quit: the page saves its arrangement before the popout windows close (answered when it is done, or after 2 s)
  app: {
    onQuitting: (cb: () => Promise<void> | void) => {
      const off = listen('aos:app:quitting', async () => {
        try { await cb(); } finally { ipcRenderer.send('aos:app:quit-ready'); }
      });
      if (++quitListeners === 1) ipcRenderer.send('aos:app:quit-listening', true);
      let live = true;
      return () => {
        if (!live) return;
        live = false;
        off();
        if (--quitListeners === 0) ipcRenderer.send('aos:app:quit-listening', false);
      };
    },
    onQuitCancelled: (cb: () => void) => listen('aos:app:quit-cancelled', cb),
  },
  // every app window's place and monitor (multi-monitor, 2026-10-24); a popout reopened from a layout goes back to its own
  windows: {
    geometry: () => ipcRenderer.invoke('aos:windows:geometry'),
    onGeometry: (cb: (g: unknown[]) => void) => listen('aos:windows:geometry', cb),
    place: (name: string, placement: { bounds: Box; displayId?: number; maximized?: boolean }) => ipcRenderer.send('aos:windows:place', name, placement),
    // the monitors connected now, for the window presets' editor (2026-11-03)
    displays: () => ipcRenderer.invoke('aos:windows:displays'),
  },
  // Windows notifications (2026-10-27): a click on one asks the page to open what it is about (the page checks it again)
  notifications: {
    problem: () => ipcRenderer.invoke('aos:notifications:problem'),
    onOpen: (cb: (target: unknown) => void) => listen('aos:notifications:open', cb),
  },
  // join links (S1): one method; the first listener tells the shell the page listens, the last one leaving that it stopped
  collab: {
    joinStatus: () => ipcRenderer.invoke('aos:join:status'),
    onJoinLink: (cb: (link: JoinLinkEvent) => void) => {
      if (typeof cb !== 'function') return () => undefined;
      joinListeners.add(cb);
      if (joinListeners.size === 1) ipcRenderer.send('aos:join:subscribe');
      return () => {
        if (joinListeners.delete(cb) && !joinListeners.size) ipcRenderer.send('aos:join:unsubscribe');
      };
    },
    // shared project previews (package P3, desktop/preview.ts): the page names the project, the preview and the address its
    // service answered; the shell checks each and shows the app in a sandboxed view with its own in-memory session
    preview: {
      open: (target: { projectId: string; previewId: string; url: string }) => ipcRenderer.invoke('aos:preview:open', { projectId: target?.projectId, previewId: target?.previewId, url: target?.url }),
      command: (target: { projectId: string; previewId: string }, cmd: string) => ipcRenderer.invoke('aos:preview:command', { projectId: target?.projectId, previewId: target?.previewId }, cmd),
      place: (target: { projectId: string; previewId: string }, where: { window: string; rect: Box } | null) => ipcRenderer.send('aos:preview:place', { projectId: target?.projectId, previewId: target?.previewId }, where),
      snapshot: (target: { projectId: string; previewId: string }) => ipcRenderer.invoke('aos:preview:snapshot', { projectId: target?.projectId, previewId: target?.previewId }),
      close: (target: { projectId: string; previewId: string }) => ipcRenderer.send('aos:preview:close', { projectId: target?.projectId, previewId: target?.previewId }),
      onState: (cb: (s: unknown) => void) => listen('aos:preview:state', cb),
    },
  },
  // the shared call's screen and window sharing (Shared projects 6A, desktop/capture.ts): the sources, by their own
  // names, only on a click in this window; then the one the person picked, which the next getDisplayMedia receives (once)
  capture: {
    sources: () => (navigator.userActivation?.isActive ? ipcRenderer.invoke('aos:capture:sources') : Promise.resolve(null)),
    choose: (id: string) => ipcRenderer.invoke('aos:capture:choose', typeof id === 'string' ? id.slice(0, 64) : ''),
  },
  // the stamp this shell was built with (Issues and Releases A2): the page shows it beside its own and the service's
  shell: {
    build: () => ipcRenderer.invoke('aos:shell:build'),
  },
  browser: {
    create: (id: string, opts: { url?: string }) => ipcRenderer.invoke('aos:browser:create', id, opts),
    navigate: (id: string, url: string) => ipcRenderer.invoke('aos:browser:navigate', id, url),
    command: (id: string, cmd: string) => ipcRenderer.invoke('aos:browser:command', id, cmd),
    place: (id: string, where: { window: string; rect: Box; zoom: number } | null) => ipcRenderer.send('aos:browser:place', id, where),
    snapshot: (id: string) => ipcRenderer.invoke('aos:browser:snapshot', id),
    destroy: (id: string) => ipcRenderer.send('aos:browser:destroy', id),
    onState: (cb: (s: unknown) => void) => listen('aos:browser:state', cb),
    onKey: (cb: (k: { id: string; key: string }) => void) => listen('aos:browser:key', cb),
  },
});
