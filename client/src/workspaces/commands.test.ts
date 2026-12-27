import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every module the registry calls is a recording stand-in: a command's run is judged by the calls it makes.
const h = vi.hoisted(() => {
  const calls: string[] = [];
  const rec =
    (name: string, ret?: (...a: unknown[]) => unknown) =>
    (...a: unknown[]) => {
      calls.push(name);
      return ret ? ret(...a) : undefined;
    };
  /** An object whose every method records `prefix.method` (and resolves), with some members given. */
  const recorder = (prefix: string, given: Record<string, unknown> = {}) =>
    new Proxy(given, {
      get(t, p) {
        if (typeof p === 'symbol' || p === 'then') return undefined;
        if (p in t) return t[p];
        return rec(`${prefix}.${p}`, () => Promise.resolve());
      },
    });
  const state = {
    workspaces: [
      { id: 'ws_a', name: 'Alpha', panels: {} },
      { id: 'ws_b', name: 'Beta', panels: {} },
    ],
    snapshots: [],
    prefs: { library: { open: true, width: 232, favorites: ['notes'], collapsed: [] } },
    setPrefs: rec('workspaces.setPrefs'),
    replaceWorkspace: rec('workspaces.replaceWorkspace'),
  };
  const target = recorder('target', {
    api: { activePanel: { id: 'p1' }, activeGroup: { panels: [{ id: 'p1' }, { id: 'p2' }], activePanel: { id: 'p1' } }, panels: [{ id: 'p1' }, { id: 'p2' }] },
    isMain: false,
    name: 'aos-ws-test',
    win: undefined,
    open: rec('target.open', () => 'p_new'),
    focus: rec('target.focus'),
    ws: () => ({ panels: { p1: { type: 'notes' }, p2: { type: 'conversation' } } }),
  });
  const app = {
    ask: rec('app.ask', async () => ({ ok: true, value: 'A name' })),
    confirm: rec('app.confirm', async () => true),
    toast: rec('app.toast'),
    setModal: rec('app.setModal'),
    openProject: rec('app.openProject'),
    openAgents: rec('app.openAgents'),
  };
  return { calls, rec, recorder, state, target, app };
});

vi.mock('./dock', () => ({ dock: h.recorder('dock'), docks: { main: h.target, current: () => h.target, lastWindow: () => globalThis.window } }));
vi.mock('./store', () => ({ useWorkspaces: { getState: () => h.state } }));
vi.mock('../store', () => ({ useApp: { getState: () => h.app } }));
vi.mock('./api', () => ({ wsApi: h.recorder('wsApi', { prefs: h.rec('wsApi.prefs', async () => ({})), exportUrl: h.rec('wsApi.exportUrl', () => '/api/workspaces/export') }) }));
vi.mock('./templates', () => ({
  saveAsTemplate: h.rec('templates.saveAsTemplate', async () => undefined),
  proposals: () => [{ id: 'wp_abc123', revision: 2, proposedBy: 'aura', reason: 'A review setup', template: { id: 'wp_abc123', name: 'Review', panels: [{ key: 'p_t1', type: 'notes', context: 'follow' }], layout: null, createdAt: '', updatedAt: '' }, createdAt: '', updatedAt: '' }],
  proposerName: (id: string) => id,
  instantiateProposal: h.rec('templates.instantiateProposal', async () => ({ id: 'ws_new', name: 'Review' })),
  dismissProposal: h.rec('templates.dismissProposal', async () => undefined),
}));
vi.mock('../themes/commands', () => ({ applyThemeHere: h.rec('themes.applyThemeHere', async () => undefined), exitPreviewHere: h.rec('themes.exitPreviewHere', () => undefined), restoreSignalHere: h.rec('themes.restoreSignalHere', async () => undefined), toggleSafeAppearance: h.rec('themes.toggleSafeAppearance', () => undefined) }));
vi.mock('../panels/registry', () => ({ PANEL_TYPES: [{ type: 'notes', title: 'Notes' }], panelType: () => undefined }));
vi.mock('./presets', () => ({ OPEN_PRESETS: 'aos:open-window-presets', restorePreset: h.rec('presets.restorePreset', async () => undefined), saveCurrentAs: h.rec('presets.saveCurrentAs', async () => undefined) }));
vi.mock('./ownWindows', () => ({ workspaceWindows: h.recorder('workspaceWindows', { openWorkspace: h.rec('workspaceWindows.openWorkspace', async () => undefined) }) }));
vi.mock('../agents/LocalServer', () => ({ startLocalServer: h.rec('localServer.startLocalServer', async () => ({})), stopLocalServer: h.rec('localServer.stopLocalServer', async () => ({})) }));

import { bindingFor, checkArgs, COMMANDS, COMMANDS_BY_ID, invoke, issueEntries, KEY_BINDINGS, paletteEntries, searchEntries, SHORTCUTS, type Command, type CommandContext, type KeyLike } from './commands';
import { setModules } from '../modules';
import { moduleStates } from '@shared/modules';
import { startLocalServer } from '../agents/LocalServer';

/** What a layout-only command may reach: the dock and workspace APIs, and the ask, confirm and toast dialogs. */
const LAYOUT_APIS = [/^dock\./, /^target\./, /^workspaces\.(setPrefs|replaceWorkspace)$/, /^wsApi\.prefs$/, /^templates\.(saveAsTemplate|instantiateProposal|dismissProposal)$/, /^presets\.(restorePreset|saveCurrentAs)$/, /^workspaceWindows\.(openWorkspace|toMain|close)$/, /^app\.(ask|confirm|toast)$/];

const fakeWin = {
  name: '',
  document: { querySelector: () => null, documentElement: { toggleAttribute: h.rec('dom.toggleAttribute') } },
  open: h.rec('window.open'),
  dispatchEvent: h.rec('window.dispatchEvent'),
  requestAnimationFrame: (f: () => void) => f(),
};

beforeEach(() => {
  h.calls.length = 0;
  vi.stubGlobal('window', fakeWin);
  vi.stubGlobal('Event', class {
    constructor(readonly type: string) {}
  });
  vi.stubGlobal('fetch', (url: string) => {
    h.calls.push(`fetch:${url}`);
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
});
afterEach(() => vi.unstubAllGlobals());

const ctx = (): CommandContext => ({ target: h.target as unknown as CommandContext['target'], win: fakeWin as unknown as Window, ui: { openSettings: h.rec('ui.openSettings'), openGuide: h.rec('ui.openGuide') } });

/** The calls a command makes outside the dock and workspace APIs, run with `args` against the stand-ins. */
async function outsideLayout(c: Command, args: Record<string, unknown>): Promise<{ calls: string[]; outside: string[] }> {
  h.calls.length = 0;
  await c.run(c.args.parse(args), ctx());
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  const calls = [...h.calls];
  return { calls, outside: calls.filter((x) => !LAYOUT_APIS.some((re) => re.test(x))) };
}

/** Sample arguments for every command (a new command without one fails the first test). */
const SAMPLES: Record<string, Record<string, unknown>> = {
  'workspace.switch': { workspace: 'ws_b' },
  'workspace.switch-nth': { n: 1 },
  'workspace.rename': { workspace: 'ws_a' },
  'workspace.duplicate': { workspace: 'ws_a' },
  'workspace.save-template': { workspace: 'ws_a' },
  'workspace.snapshot': { suggested: 'Alpha snapshot' },
  'workspace.restore-snapshot': { snapshot: 'snap_1' },
  'workspace.remove': { workspace: 'ws_a' },
  'workspace.export': { workspaces: ['ws_a'] },
  'workspace.new': { template: 'empty', project: null },
  'workspace.set-project': { project: null },
  'proposal.create': { proposal: 'wp_abc123', project: null },
  'proposal.dismiss': { proposal: 'wp_abc123' },
  'panel.split': { direction: 'right' },
  'panel.float': {},
  'panel.popout': {},
  'panel.popout-group': {},
  'panel.return-main': {},
  'panel.focus-toggle': {},
  'panel.close': {},
  'panel.next-tab': {},
  'panel.focus-group': { direction: 'left' },
  'layout.reopen-closed': {},
  'layout.undo': {},
  'layout.redo': {},
  'layout.bring-back': {},
  'layout.recover': {},
  'layout.tabs': {},
  'layout.restack': {},
  'tool.open': { type: 'notes', window: true },
  'local.setup': {},
  'library.favorite': { type: 'graph', on: true },
  'nav.tool': { type: 'canvas', on: true },
  'nav.order': { items: ['agents', 'tool:canvas'] },
  'nav.reset': {},
  'nav.edit': {},
  'window.open-workspace': { workspace: 'ws_b' },
  'window.to-main': {},
  'window.close': {},
  'window.preset-restore': { preset: 'wp_1' },
  'window.preset-save': {},
  'window.presets-manage': {},
  'server.start': { server: 'strata', label: 'Strata' },
  'server.stop': { server: 'strata', label: 'Strata' },
  'view.scale-auto': {},
  'view.scale': { scale: 1.25 },
  'view.text-size': { scale: 1.1 },
  'view.toggle-navigation': {},
  'app.palette': {},
  'app.shortcuts': {},
  'app.settings': {},
  'theme.apply': { theme: 'signal' },
  'theme.exit-preview': {},
  'theme.restore-signal': {},
  'theme.safe': {},
  'app.guide': {},
  'app.home': {},
  'app.integrations': {},
  'app.memory': {},
  'app.new-project': {},
  'app.open-project': { project: 'harbor-echo' },
  'app.open-session': { session: 'claude:abc' },
  'app.open-conversation-at': { session: 'claude:abc', offset: 4096, event: '4096:0' },
  'app.open-note': { path: '03 - Projects/Lattice Aspect.md' },
  'conversation.focus-composer': {},
  'issue.open': { project: 'harbor-echo', issue: 'iss_abc123', key: 'HE-12' },
  'issue.capture': { project: 'harbor-echo' },
  'issue.export': { project: 'harbor-echo' },
  'issue.import': { project: null },
  'issue.import-file': {},
  'shared.open': { project: `sp_${'a'.repeat(32)}` },
  'shared.share': {},
  'shared.join': {},
};

describe('the layout command registry', () => {
  it('has unique ids, a sample for each, and each sample passes its own argument check', () => {
    expect(new Set(COMMANDS.map((c) => c.id)).size).toBe(COMMANDS.length);
    for (const c of COMMANDS) {
      expect(SAMPLES[c.id], c.id).toBeDefined();
      expect(checkArgs(c.id, SAMPLES[c.id]).ok, c.id).toBe(true);
      expect(c.label && c.about, c.id).toBeTruthy();
    }
  });

  it('refuses unknown commands, unknown arguments and wrongly typed targets before any default applies', () => {
    expect(invoke('panel.explode', {}, ctx())).toEqual({ ok: false, error: 'Unknown command “panel.explode”.' });
    const extra = invoke('panel.split', { direction: 'right', bogus: 1 }, ctx());
    expect(extra.ok).toBe(false);
    expect(!extra.ok && extra.error).toContain('“bogus”');
    // a panel named with the wrong type is an error, never the focused panel instead
    h.calls.length = 0;
    const wrong = invoke('panel.close', { panel: 42 }, ctx());
    expect(wrong.ok).toBe(false);
    expect(!wrong.ok && wrong.error).toContain('panel');
    expect(invoke('panel.close', { panel: 'not an id!' }, ctx()).ok).toBe(false);
    expect(invoke('panel.split', { direction: 'sideways' }, ctx()).ok).toBe(false);
    expect(invoke('workspace.switch-nth', { n: 12 }, ctx()).ok).toBe(false);
    expect(invoke('view.scale', { scale: 3 }, ctx()).ok).toBe(false);
    expect(h.calls).toEqual([]);
    // no panel named: the focused one; one named: that one
    expect(invoke('panel.close', {}, ctx())).toEqual({ ok: true, handled: true });
    expect(h.calls).toEqual(['dock.close']);
    h.calls.length = 0;
    expect(invoke('panel.next-tab', { back: true }, ctx())).toEqual({ ok: true, handled: true });
    expect(h.calls).toEqual(['target.focus']);
  });

  it('runs every layout-only command against the stand-ins: each reaches only the dock and workspace APIs', async () => {
    const layoutOnly = COMMANDS.filter((c) => c.layoutOnly);
    expect(layoutOnly.length).toBeGreaterThan(30);
    for (const c of layoutOnly) {
      const { calls, outside } = await outsideLayout(c, SAMPLES[c.id]!);
      expect(outside, `${c.id} reached ${outside.join(', ')}`).toEqual([]);
      // the sample really exercised it (an empty run would prove nothing)
      expect(calls.length, `${c.id} made no call`).toBeGreaterThan(0);
    }
  });

  it('the check catches a command that is not layout-only: a planted send, a planted start, and the real Local server Start', async () => {
    const send: Command = { id: 'planted.send', group: 'Layout', label: 'Planted', about: 'Sends into a session', args: COMMANDS_BY_ID.get('layout.undo')!.args, layoutOnly: true, run: () => fetch('/api/managed/sessions/s1/messages', { method: 'POST' }) };
    expect((await outsideLayout(send, {})).outside).toEqual(['fetch:/api/managed/sessions/s1/messages']);
    const start: Command = { ...send, id: 'planted.start', run: () => startLocalServer({ id: 'strata' }) };
    expect((await outsideLayout(start, {})).outside).toEqual(['localServer.startLocalServer']);
    const real = COMMANDS_BY_ID.get('server.start')!;
    expect(real.layoutOnly).toBe(false);
    expect((await outsideLayout(real, SAMPLES['server.start']!)).outside).toContain('localServer.startLocalServer');
  });
});

describe('every palette entry, shortcut and menu resolves to a registry id', () => {
  it('palette rows and search results name a registry command with valid arguments', () => {
    const entries = paletteEntries({
      workspaces: [
        { id: 'ws_a', name: 'Alpha', icon: 'code', projectId: 'harbor-echo' },
        { id: 'ws_b', name: 'Beta', projectId: null },
      ],
      activeId: 'ws_a',
      snapshots: [{ id: 'snap_1', name: 'Before', workspaceId: 'ws_a' }],
      history: { canUndo: true, canRedo: false },
      closed: [{ title: 'Notes' }],
      presets: [{ id: 'wp_1', name: 'Mission Control', windows: [] }],
      proposed: [{ id: 'wp_abc123', name: 'Review', proposedBy: 'Aura' }],
      starts: [{ id: 'empty', name: 'Empty', icon: 'square-dashed', description: '', count: 0 }, { id: 'ut_abc', name: 'Mine', icon: 'layout', description: '', count: 3, user: true }],
      projects: [{ id: 'harbor-echo', name: 'Harbor Echo' }],
      servers: [{ id: 'local-start-strata', server: { id: 'strata', label: 'Strata' } as never, action: 'start', label: 'Start Strata', hint: 'not running', disabled: false }],
      panelTypes: [{ type: 'notes', title: 'Notes' }],
      isMain: false,
      arrangement: 'landscape',
      hasActivePanel: true,
      windowOf: () => undefined,
    });
    const found = searchEntries({ projects: [{ id: 'p', name: 'P' }], agents: [{ key: 'claude:abc', title: 'A', state: 'idle' }], notes: [{ path: 'a.md', title: 'A' }] });
    const all = [...entries, ...found];
    expect(all.length).toBeGreaterThan(40);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
    for (const e of all) expect(checkArgs(e.cmd, e.args ?? {}), `${e.id} → ${e.cmd}`).toEqual({ ok: true, args: expect.any(Object) });
  });

  const press = (key: string, mods: Partial<KeyLike> = {}): KeyLike => ({ key, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, ...mods });
  const EVENTS: Record<string, KeyLike> = {
    'Ctrl+K': press('k'),
    'Ctrl+Shift+P': press('P', { shiftKey: true }),
    'Ctrl+/': press('/', { code: 'Slash' }),
    'Ctrl+Alt+Shift+0': press(')', { code: 'Digit0', shiftKey: true, altKey: true }),
    'Ctrl+Shift+W': press('W', { shiftKey: true }),
    'Ctrl+Shift+T': press('T', { shiftKey: true }),
    'Ctrl+Shift+Enter': press('Enter', { shiftKey: true }),
    'Ctrl+Tab': press('Tab'),
    'Ctrl+Shift+M': press('M', { shiftKey: true }),
    'Ctrl+Alt+Arrow': press('ArrowRight', { altKey: true }),
    'Ctrl+Alt+Shift+Arrow': press('ArrowUp', { altKey: true, shiftKey: true }),
    'Ctrl+Alt+Z': press('z', { altKey: true, code: 'KeyZ' }),
    'Ctrl+Alt+Y': press('y', { altKey: true, code: 'KeyY' }),
    'Ctrl+1 … Ctrl+9': press('3', { code: 'Digit3' }),
    'Ctrl+B': press('b'),
  };

  it('each shortcut is the one binding its key matches, and names a registry command with valid arguments', () => {
    for (const b of KEY_BINDINGS) {
      expect(COMMANDS_BY_ID.has(b.cmd), `${b.keys} → ${b.cmd}`).toBe(true);
      if (!b.match) continue;
      const e = EVENTS[b.keys];
      expect(e, `no sample key for ${b.keys}`).toBeDefined();
      const hit = bindingFor(e!);
      expect(hit?.binding, b.keys).toBe(b);
      expect(checkArgs(b.cmd, hit!.args).ok, b.keys).toBe(true);
      expect(KEY_BINDINGS.filter((x) => x.match?.(e!)).length, `${b.keys} matches more than one binding`).toBe(1);
    }
    expect(bindingFor(press('Tab', { shiftKey: true }))?.args).toEqual({ back: true });
    expect(bindingFor(press('ArrowDown', { altKey: true }))?.args).toEqual({ direction: 'below' });
    // AltGr (Ctrl+Alt) with a letter is a character, never layout undo
    expect(bindingFor({ ...press('z', { altKey: true, code: 'KeyZ' }), getModifierState: (k) => k === 'AltGraph' })).toBeUndefined();
    expect(bindingFor(press('z'))).toBeUndefined();
  });

  it('the shortcut sheet is generated from the bindings', () => {
    expect(SHORTCUTS.map((g) => g.group)).toEqual(['Commands', 'Panels', 'Layout', 'Workspaces and windows']);
    expect(SHORTCUTS.flatMap((g) => g.items.map((i) => i.keys))).toEqual(KEY_BINDINGS.map((b) => b.keys));
  });

  it('the palette, the keys and the menus in LibraryRail and WorkspaceWindows run commands by registry id, with no closures of their own', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const file of ['Palette.tsx', 'keys.ts', 'LibraryRail.tsx', 'WorkspaceWindows.tsx']) {
      const src = readFileSync(path.join(here, file), 'utf8');
      for (const m of src.matchAll(/\b(?:invoke|menuItem)\('([^']+)'/g)) expect(COMMANDS_BY_ID.has(m[1]!), `${file}: ${m[1]}`).toBe(true);
      expect(src.match(/onSelect: (async )?\(\) =>/g), `${file} builds a menu closure`).toBeNull();
      expect(src.match(/\brun: (async )?\(\) =>/g), `${file} builds a command closure`).toBeNull();
    }
  });
});

describe('Issues in the palette and the registry (2026-11-19, package B1)', () => {
  const input = (issues: boolean) => ({ workspaces: [{ id: 'ws_a', name: 'Alpha', projectId: 'harbor-echo' }], activeId: 'ws_a', snapshots: [], history: { canUndo: false, canRedo: false }, closed: [], presets: [], starts: [], projects: [], servers: [], panelTypes: [], isMain: true, issues, arrangement: 'landscape' as const, hasActivePanel: false, windowOf: () => undefined });
  afterEach(() => setModules(undefined));

  it('module on: "File an issue…" in the workspace’s project, and matching issues open their record', () => {
    const row = paletteEntries(input(true)).find((e) => e.cmd === 'issue.capture');
    expect(row).toMatchObject({ label: 'File an issue…', group: 'Issues', args: { project: 'harbor-echo' } });
    const hits = issueEntries({ items: [{ id: 'iss_12', projectId: 'harbor-echo', projectName: 'Harbor Echo', key: 'HE-12', title: 'Map trail', status: 'testing' }] });
    expect(hits).toEqual([{ id: 'fi-harbor-echo-iss_12', cmd: 'issue.open', args: { project: 'harbor-echo', issue: 'iss_12', key: 'HE-12' }, group: 'Issues', label: 'HE-12 Map trail', hint: 'Harbor Echo · testing', icon: 'panel:issues' }]);
    for (const e of [row!, ...hits]) expect(checkArgs(e.cmd, e.args ?? {}).ok).toBe(true);
  });

  it('module off: no issue rows, and the commands act on nothing (no panel opens, no draft is made)', () => {
    setModules(moduleStates({ issues: false }));
    expect(paletteEntries(input(false)).some((e) => e.group === 'Issues')).toBe(false);
    h.calls.length = 0;
    expect(invoke('issue.capture', { project: 'harbor-echo' }, ctx())).toEqual({ ok: true, handled: false });
    expect(invoke('issue.open', SAMPLES['issue.open'], ctx())).toEqual({ ok: true, handled: false });
    expect(invoke('issue.export', SAMPLES['issue.export'], ctx())).toEqual({ ok: true, handled: false });
    expect(invoke('issue.import', SAMPLES['issue.import'], ctx())).toEqual({ ok: true, handled: false });
    expect(h.calls).toEqual([]);
  });

  it('package B2: "Export issues as a bundle…" and "Import results…" open the Issues panel and ask it for the dialog; nothing is sent', async () => {
    const rows = paletteEntries(input(true)).filter((e) => e.cmd === 'issue.export' || e.cmd === 'issue.import');
    expect(rows.map((r) => [r.label, r.group, r.args])).toEqual([['Export issues as a bundle…', 'Issues', { project: 'harbor-echo' }], ['Import results…', 'Issues', { project: 'harbor-echo' }]]);
    const { takeIssueDialog } = await import('../issues/dialogs');
    h.calls.length = 0;
    expect(invoke('issue.export', { project: 'harbor-echo' }, ctx())).toEqual({ ok: true, handled: true });
    expect(h.calls).toEqual(['target.open', 'target.focus']);
    expect(takeIssueDialog('p_other')).toBeUndefined();
    expect(takeIssueDialog('p_new')).toEqual({ kind: 'export', panelId: 'p_new', projectId: 'harbor-echo' });
    expect(takeIssueDialog('p_new')).toBeUndefined();
  });

  it('"Import issues from a file…" (2026-11-20) needs no project, opens the Issues panel and asks it for the dialog; nothing is sent', async () => {
    expect(paletteEntries(input(true)).filter((e) => e.cmd === 'issue.import-file').map((r) => [r.label, r.group, r.args ?? {}, !!r.disabled])).toEqual([['Import issues from a file…', 'Issues', {}, false]]);
    const { takeIssueDialog } = await import('../issues/dialogs');
    h.calls.length = 0;
    expect(invoke('issue.import-file', {}, ctx())).toEqual({ ok: true, handled: true });
    expect(h.calls).toEqual(['target.open', 'target.focus']);
    expect(takeIssueDialog('p_new')).toEqual({ kind: 'import-issues', panelId: 'p_new' });
    setModules(moduleStates({ issues: false }));
    h.calls.length = 0;
    expect(invoke('issue.import-file', {}, ctx())).toEqual({ ok: true, handled: false });
    expect(h.calls).toEqual([]);
  });
});
