import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { call, pageCookieOf, testApp, tmpDir } from './helpers.js';
import { WorkspaceStore } from '../workspaces/store.js';
import { registerSpatialRoutes } from '../spatial/routes.js';
import { desktopCookieName } from '../../shared/windows.js';
import { mergeAfterConflict, stateForProfile, viewForProfile, workspaceInputSchema, WORKSPACES_SCHEMA_VERSION, type PanelRecord, type SerializedLayout } from '../../shared/workspaces.js';

/**
 * Shared structure, private view (2026-11-06, Herdr H4; pattern after herdr-app 207dbdc (Apache-2.0), mirror.rs): a tab or a
 * door device keeps its own arrangement and active workspace, and never moves the desktop's.
 */

const iso = () => new Date().toISOString();
// one creation time, so the same panel sent twice is the same record (as the page sends what it read)
const rec = (id: string, type = 'notes'): PanelRecord => ({ id, type, params: {}, context: { mode: 'follow' }, createdAt: '2026-11-06T10:00:00.000Z' });
const leaf = (id: string, views: string[], size = 400) => ({ type: 'leaf', data: { id, views, activeView: views[0] }, size });
const layoutOf = (views: string[][], width = 1200, sizes: number[] = []) => ({
  grid: { root: { type: 'branch', data: views.map((v, i) => leaf(`g${i + 1}`, v, sizes[i] ?? 400)), size: 800 }, width, height: 800, orientation: 'HORIZONTAL' },
  panels: Object.fromEntries(views.flat().map((id) => [id, { id, contentComponent: 'notes', title: id }])),
});
const input = (id: string, panels: PanelRecord[], layout: unknown, extra: Record<string, unknown> = {}) => ({ id, name: `WS ${id}`, projectId: null, layout, panels: Object.fromEntries(panels.map((p) => [p.id, p])), createdAt: iso(), ...extra });
const DOOR = 'door:rd0123456789abcdef' as const;

describe('arrangements per client profile (store)', () => {
  it('a door device that resizes or rearranges leaves the desktop’s layout bytes and revision alone', () => {
    const s = new WorkspaceStore(tmpDir());
    const a = s.create(input('ws_a', [rec('p_a'), rec('p_b')], layoutOf([['p_a'], ['p_b']], 3440)));
    const desktopBytes = JSON.stringify(s.get('ws_a')!.layout);
    // the door sees the desktop's arrangement until it saves its own, with the same revision
    const seen = viewForProfile(s.get('ws_a')!, DOOR);
    expect(seen.revision).toBe(a.revision);
    // resized to an iPad's width, then rearranged into one stack
    const r1 = s.put('ws_a', seen.revision, input('ws_a', [rec('p_a'), rec('p_b')], layoutOf([['p_a'], ['p_b']], 1180, [300, 880])), DOOR);
    const r2 = s.put('ws_a', r1.revision, input('ws_a', [rec('p_a'), rec('p_b')], layoutOf([['p_a', 'p_b']], 1180)), DOOR);
    const stored = s.get('ws_a')!;
    expect(JSON.stringify(stored.layout)).toBe(desktopBytes);
    expect(stored.revision).toBe(a.revision);
    // the door reads back its own arrangement, the desktop its own
    expect(r2.layout!.grid.width).toBe(1180);
    expect(viewForProfile(stored, DOOR).layout!.grid.width).toBe(1180);
    expect(viewForProfile(stored, 'desktop').layout!.grid.width).toBe(3440);
    expect(viewForProfile(stored, 'desktop').layouts).toBeUndefined();
    // a stale save from the door is refused, as a stale one from the desktop is
    expect(() => s.put('ws_a', r1.revision, input('ws_a', [rec('p_a'), rec('p_b')], layoutOf([['p_b', 'p_a']])), DOOR)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    // and the desktop still saves on its own revision
    expect(s.put('ws_a', a.revision, input('ws_a', [rec('p_a'), rec('p_b')], layoutOf([['p_b'], ['p_a']], 3440))).revision).toBe(a.revision + 1);
  });

  it('switching workspace on a door device or in a tab leaves the desktop’s active workspace alone', () => {
    const s = new WorkspaceStore(tmpDir());
    s.create(input('ws_a', [rec('p_a')], layoutOf([['p_a']])));
    s.create(input('ws_b', [rec('p_b')], layoutOf([['p_b']])));
    s.patchPrefs({ activeWorkspaceId: 'ws_a' });
    expect(s.patchPrefs({ activeWorkspaceId: 'ws_b' }, DOOR).activeWorkspaceId).toBe('ws_b');
    expect(s.patchPrefs({ activeWorkspaceId: 'ws_b' }, 'tab').activeWorkspaceId).toBe('ws_b');
    expect(s.state.prefs.activeWorkspaceId).toBe('ws_a');
    expect(s.payload('desktop').state.prefs.activeWorkspaceId).toBe('ws_a');
    expect(s.payload(DOOR).state.prefs.activeWorkspaceId).toBe('ws_b');
    expect(s.payload(DOOR).profile).toBe('door');
    expect(s.payload('tab').profile).toBe('tab');
    // the profile maps never reach a page
    expect(s.payload(DOOR).state.prefs.active).toBeUndefined();
    // and a tab never sets the PC's workspace windows
    s.patchPrefs({ windows: [{ id: 'w1', workspaceId: 'ws_b' }] }, 'tab');
    expect(s.state.prefs.windows).toBeUndefined();
    // removing a workspace a door showed: it shows the desktop's again
    s.remove('ws_b');
    expect(s.payload(DOOR).state.prefs.activeWorkspaceId).toBe('ws_a');
  });

  it('a panel added on a door device is a shared change: the desktop keeps its arrangement and gets the panel as a tab', () => {
    const s = new WorkspaceStore(tmpDir());
    const a = s.create(input('ws_a', [rec('p_a')], layoutOf([['p_a']], 3440)));
    const desktopBytes = JSON.stringify(s.get('ws_a')!.layout);
    const r = s.put('ws_a', a.revision, input('ws_a', [rec('p_a'), rec('p_new', 'terminal')], layoutOf([['p_a'], ['p_new']], 1180)), DOOR);
    const stored = s.get('ws_a')!;
    expect(Object.keys(stored.panels).sort()).toEqual(['p_a', 'p_new']);
    expect(JSON.stringify(stored.layout)).toBe(desktopBytes);
    // the shared revision moved (the desktop learns of the panel), and the door's revision covers both counters
    expect(stored.revision).toBe(a.revision + 1);
    expect(r.revision).toBe(stored.revision + 1);
    // the desktop's arrangement does not show it: the page recovers records the layout does not show as tabs (dock.ts apply)
    const desktop = s.payload('desktop').state.workspaces[0]!;
    expect(Object.keys(desktop.panels)).toContain('p_new');
    expect(JSON.stringify(desktop.layout)).not.toContain('p_new');
    // a panel closed on the door leaves the desktop's arrangement too
    s.put('ws_a', r.revision, input('ws_a', [rec('p_new', 'terminal')], layoutOf([['p_new']], 1180)), DOOR);
    expect(s.get('ws_a')!.layout).toBeNull();
  });

  it('the desktop window takes a change made elsewhere without asking when only the panels changed (mergeAfterConflict)', () => {
    const base = { p_a: rec('p_a'), p_b: rec('p_b') };
    const layout = layoutOf([['p_a'], ['p_b']]) as unknown as SerializedLayout;
    // here: p_b's parameters changed and p_c added; elsewhere: p_new added and p_a closed
    const mine = { p_a: base.p_a, p_b: { ...base.p_b, params: { view: 'list' } }, p_c: rec('p_c') };
    const theirs = { p_b: base.p_b, p_new: rec('p_new') };
    const merged = mergeAfterConflict({ base, mine, theirs, baseLayout: layout, theirLayout: layout })!;
    expect(Object.keys(merged).sort()).toEqual(['p_b', 'p_c', 'p_new']);
    expect(merged.p_b!.params).toEqual({ view: 'list' });
    // this window's own arrangement changed elsewhere (a snapshot restored, "Use this arrangement on the PC"): the user decides
    expect(mergeAfterConflict({ base, mine, theirs, baseLayout: layout, theirLayout: layoutOf([['p_b']]) as unknown as SerializedLayout })).toBeUndefined();
  });

  it('snapshots, duplicates and templates copy the arrangement of the client that made them', () => {
    const s = new WorkspaceStore(tmpDir());
    const a = s.create(input('ws_a', [rec('p_a'), rec('p_b')], layoutOf([['p_a'], ['p_b']], 3440)));
    s.put('ws_a', a.revision, input('ws_a', [rec('p_a'), rec('p_b')], layoutOf([['p_a', 'p_b']], 1180)), DOOR);
    const fromDoor = s.snapshot('ws_a', 'iPad', DOOR);
    const fromDesk = s.snapshot('ws_a', 'PC');
    expect(fromDoor.layout!.grid.width).toBe(1180);
    expect(fromDesk.layout!.grid.width).toBe(3440);
    // restored on the door, it becomes the door's own arrangement; the desktop's is untouched
    const desktopBytes = JSON.stringify(s.get('ws_a')!.layout);
    const restored = s.restoreSnapshot(fromDesk.id, DOOR);
    expect(restored.layout!.grid.width).toBe(3440);
    expect(JSON.stringify(s.get('ws_a')!.layout)).toBe(desktopBytes);
    expect(s.get('ws_a')!.revision).toBe(a.revision);
    // duplicates and templates are made on the page from what it reads, which is its own arrangement
    expect(viewForProfile(s.get('ws_a')!, DOOR).layout!.grid.width).toBe(3440);
    s.restoreSnapshot(fromDoor.id, DOOR);
    expect(stateForProfile(s.state, DOOR).workspaces[0]!.layout!.grid.width).toBe(1180);
    expect(stateForProfile(s.state, 'desktop').workspaces[0]!.layout!.grid.width).toBe(3440);
    // an export carries no profile arrangement (they name paired devices)
    expect(JSON.stringify(s.exportBundle())).not.toContain('rd0123456789abcdef');
  });

  it('"Use this arrangement on the PC" copies one across, keeping the desktop’s as a snapshot', () => {
    const s = new WorkspaceStore(tmpDir());
    const a = s.create(input('ws_a', [rec('p_a'), rec('p_b')], layoutOf([['p_a'], ['p_b']], 3440)));
    expect(() => s.useOnDesktop('ws_a', DOOR)).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    expect(() => s.useOnDesktop('ws_a', 'desktop')).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    s.put('ws_a', a.revision, input('ws_a', [rec('p_a'), rec('p_b')], layoutOf([['p_a', 'p_b']], 1180)), DOOR);
    const out = s.useOnDesktop('ws_a', DOOR);
    expect(s.get('ws_a')!.layout!.grid.width).toBe(1180);
    expect(s.get('ws_a')!.revision).toBe(a.revision + 1);
    expect(out.revision).toBe(s.get('ws_a')!.revision + 1);
    expect(s.state.snapshots[0]!.layout!.grid.width).toBe(3440);
  });
});

describe('viewing state per client profile (the owner, 2026-11-06)', () => {
  const convo = (params: Record<string, unknown>): PanelRecord => ({ ...rec('p_c', 'conversation'), params: { sessionKey: 'codex:ms_builder1', title: 'Builder', ...params } as PanelRecord['params'] });
  const editor = (params: Record<string, unknown>): PanelRecord => ({ ...rec('p_e', 'editor'), params: { root: 'proj_a', path: 'src/app.ts', ...params } as PanelRecord['params'] });
  const layout = layoutOf([['p_c'], ['p_e']], 3440);

  it('a scroll-only change from a door device leaves the desktop’s arrangement, its view state and the shared revision unchanged', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    s.create(input('ws_a', [convo({}), editor({})], layout));
    // the desktop is scrolled and in preview
    const d1 = s.put('ws_a', s.get('ws_a')!.revision, input('ws_a', [convo({ scrollTop: 1200, followTail: false }), editor({ view: 'preview' })], layout));
    const deskBytes = JSON.stringify({ layout: s.get('ws_a')!.layout, portrait: s.get('ws_a')!.portraitLayout, panels: s.get('ws_a')!.panels });
    const shared = s.get('ws_a')!.revision;
    // the door scrolls the same conversation to the end and switches the editor to its split tab, with its own arrangement
    const seen = viewForProfile(s.get('ws_a')!, DOOR);
    const r1 = s.put('ws_a', seen.revision, input('ws_a', [convo({ scrollTop: 98000, followTail: true }), editor({ view: 'split' })], layoutOf([['p_c', 'p_e']], 1180)), DOOR);
    // and scrolls again: still view only
    const r2 = s.put('ws_a', r1.revision, input('ws_a', [convo({ scrollTop: 40, followTail: false }), editor({ view: 'split' })], layoutOf([['p_c', 'p_e']], 1180)), DOOR);
    const stored = s.get('ws_a')!;
    expect(JSON.stringify({ layout: stored.layout, portrait: stored.portraitLayout, panels: stored.panels })).toBe(deskBytes);
    expect(stored.revision).toBe(shared);
    expect(stored.revision).toBe(d1.revision);
    // each reads its own viewing state; what the panels show is the same for both
    expect(r2.panels.p_c!.params).toEqual({ sessionKey: 'codex:ms_builder1', title: 'Builder', scrollTop: 40, followTail: false });
    expect(viewForProfile(stored, DOOR).panels.p_e!.params).toMatchObject({ path: 'src/app.ts', view: 'split' });
    expect(viewForProfile(stored, 'desktop').panels.p_c!.params).toMatchObject({ scrollTop: 1200, followTail: false });
    expect(viewForProfile(stored, 'desktop').panels.p_e!.params.view).toBe('preview');
    // a tab that never saved still starts from the desktop's state
    expect(viewForProfile(stored, 'tab').panels.p_c!.params.scrollTop).toBe(1200);
    // kept across a restart, checked: a key that is not viewing state is not kept in the profile
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'workspaces', 'state.json'), 'utf8'));
    expect(raw.workspaces[0].layouts[DOOR].view).toEqual({ p_c: { scrollTop: 40, followTail: false }, p_e: { view: 'split' } });
    raw.workspaces[0].layouts[DOOR].view.p_c.sessionKey = 'codex:someone_else';
    fs.writeFileSync(path.join(dir, 'workspaces', 'state.json'), JSON.stringify(raw));
    const again = new WorkspaceStore(dir);
    expect(viewForProfile(again.get('ws_a')!, DOOR).panels.p_c!.params).toEqual({ sessionKey: 'codex:ms_builder1', title: 'Builder', scrollTop: 40, followTail: false });
  });

  it('a semantic change from a door device still moves the shared revision, and keeps the desktop’s view state', () => {
    const s = new WorkspaceStore(tmpDir());
    s.create(input('ws_a', [convo({}), editor({})], layout));
    s.put('ws_a', s.get('ws_a')!.revision, input('ws_a', [convo({ scrollTop: 1200 }), editor({ view: 'preview' })], layout));
    const shared = s.get('ws_a')!.revision;
    const r = s.put('ws_a', viewForProfile(s.get('ws_a')!, DOOR).revision, input('ws_a', [convo({ sessionKey: 'claude:other', scrollTop: 0 }), editor({ path: 'src/other.ts', view: 'split' })], layoutOf([['p_c', 'p_e']], 1180)), DOOR);
    const stored = s.get('ws_a')!;
    expect(stored.revision).toBe(shared + 1);
    expect(stored.panels.p_c!.params).toEqual({ sessionKey: 'claude:other', title: 'Builder', scrollTop: 1200 });
    expect(stored.panels.p_e!.params).toEqual({ root: 'proj_a', path: 'src/other.ts', view: 'preview' });
    expect(r.panels.p_e!.params).toEqual({ root: 'proj_a', path: 'src/other.ts', view: 'split' });
  });

  it('through the remote door: a scroll-only save changes nothing the PC reads', async () => {
    const { app, ctx } = testApp();
    const shell = `${pageCookieOf(ctx)}; ${desktopCookieName(ctx.config.port)}=${ctx.page.key}`;
    const ws = (c: PanelRecord, lay: unknown) => ({ id: 'ws_a', name: 'Build', projectId: null, layout: lay, panels: { p_c: c, p_e: editor({}) }, createdAt: iso() });
    await call(app, 'POST', '/api/workspaces', ws(convo({ scrollTop: 300 }), layout), { cookie: shell });
    const pcBefore = (await call(app, 'GET', '/api/workspaces', undefined, { cookie: shell })).json.state.workspaces[0];
    const door = new Hono();
    door.use('*', async (c, next) => {
      c.set('listener', { door: true, origins: ['https://pc.example.ts.net'], device: { id: 'rd0123456789abcdef', name: 'iPad' } });
      await next();
    });
    registerSpatialRoutes(door, ctx);
    const req = (method: string, url: string, data?: unknown) => door.request(`https://pc.example.ts.net${url}`, { method, headers: { 'content-type': 'application/json' }, ...(data !== undefined ? { body: JSON.stringify(data) } : {}) }).then(async (r) => ({ status: r.status, json: await r.json() }));
    let rev = (await req('GET', '/workspaces')).json.state.workspaces[0].revision;
    for (const scrollTop of [900, 5000, 12]) {
      const put = await req('PUT', '/workspaces/ws_a', { baseRevision: rev, workspace: ws(convo({ scrollTop, followTail: scrollTop === 5000 }), pcBefore.layout) });
      expect(put.status).toBe(200);
      rev = put.json.revision;
    }
    const pcAfter = (await call(app, 'GET', '/api/workspaces', undefined, { cookie: shell })).json.state.workspaces[0];
    expect(JSON.stringify(pcAfter)).toBe(JSON.stringify(pcBefore));
    expect((await req('GET', '/workspaces')).json.state.workspaces[0].panels.p_c.params.scrollTop).toBe(12);
  });
});

describe('the file across builds', () => {
  it('loads a schema-1 file written before profiles, with nothing to migrate', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'workspaces'), { recursive: true });
    const old = { schemaVersion: 1, revision: 7, workspaces: [{ id: 'ws_a', name: 'Build', projectId: null, layout: layoutOf([['p_a']]), panels: { p_a: rec('p_a') }, createdAt: iso(), updatedAt: iso(), revision: 4 }], order: ['ws_a'], snapshots: [], closed: [], removed: [], prefs: { activeWorkspaceId: 'ws_a', library: { open: true, width: 232, favorites: [], collapsed: [] }, uiScale: 1, backdrop: { kind: 'scene', dim: 0.35 } }, updatedAt: iso() };
    fs.writeFileSync(path.join(dir, 'workspaces', 'state.json'), JSON.stringify(old));
    const s = new WorkspaceStore(dir);
    expect(s.recovery).toBeUndefined();
    expect(WORKSPACES_SCHEMA_VERSION).toBe(1);
    expect(s.get('ws_a')!.revision).toBe(4);
    expect(s.get('ws_a')!.layouts).toBeUndefined();
    expect(s.payload('tab').state.workspaces[0]!.layout).toEqual(s.get('ws_a')!.layout);
    expect(s.payload('tab').state.prefs.activeWorkspaceId).toBe('ws_a');
  });

  it('keeps profiles across a restart, checked; an older build reading the file drops them, as it drops templates', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    const a = s.create(input('ws_a', [rec('p_a'), rec('p_b')], layoutOf([['p_a'], ['p_b']])));
    s.put('ws_a', a.revision, input('ws_a', [rec('p_a'), rec('p_b')], layoutOf([['p_a', 'p_b']], 1180)), DOOR);
    s.patchPrefs({ activeWorkspaceId: 'ws_a' }, DOOR);
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'workspaces', 'state.json'), 'utf8'));
    expect(raw.schemaVersion).toBe(1);
    expect(Object.keys(raw.workspaces[0].layouts)).toEqual([DOOR]);
    expect(raw.prefs.active).toEqual({ [DOOR]: 'ws_a' });
    // a damaged profile entry and an unknown profile name are dropped on reading, the rest kept
    raw.workspaces[0].layouts['door:../../x'] = { layout: layoutOf([['p_a']]), revision: 1 };
    raw.workspaces[0].layouts.tab = { layout: { not: 'a layout' }, revision: -3 };
    fs.writeFileSync(path.join(dir, 'workspaces', 'state.json'), JSON.stringify(raw));
    const again = new WorkspaceStore(dir);
    expect(Object.keys(again.get('ws_a')!.layouts!).sort()).toEqual([DOOR, 'tab']);
    expect(again.get('ws_a')!.layouts!.tab).toEqual({ layout: null, revision: 0, updatedAt: '' });
    expect(again.payload(DOOR).state.workspaces[0]!.layout!.grid.width).toBe(1180);
    // what an older build does with the record: its schema (unchanged here) parses it and leaves `layouts` behind
    const parsed = workspaceInputSchema.safeParse(raw.workspaces[0]);
    expect(parsed.success).toBe(true);
    expect('layouts' in parsed.data!).toBe(false);
  });
});

describe('the service decides the profile from the request', () => {
  const body = (layout: unknown, panels = [rec('p_a'), rec('p_b')]) => ({ id: 'ws_a', name: 'Build', projectId: null, layout, panels: Object.fromEntries(panels.map((p) => [p.id, p])), createdAt: iso() });

  it('the desktop window by its cookie, a tab by the page key alone, a door device by its pairing; never by what the page sends', async () => {
    const { app, ctx } = testApp();
    const page = pageCookieOf(ctx);
    const shell = `${page}; ${desktopCookieName(ctx.config.port)}=${ctx.page.key}`;
    const created = await call(app, 'POST', '/api/workspaces', body(layoutOf([['p_a'], ['p_b']], 3440)), { cookie: shell });
    expect(created.status).toBe(200);
    expect((await call(app, 'GET', '/api/workspaces', undefined, { cookie: shell })).json.profile).toBe('desktop');
    expect((await call(app, 'GET', '/api/workspaces', undefined, { cookie: page })).json.profile).toBe('tab');
    // a wrong key under the shell's cookie name is a tab
    expect((await call(app, 'GET', '/api/workspaces', undefined, { cookie: `${page}; ${desktopCookieName(ctx.config.port)}=${'x'.repeat(43)}` })).json.profile).toBe('tab');
    // a tab saving at its own size: the desktop's bytes and revision stay, even when it claims to be the desktop in the body
    const before = JSON.stringify(ctx.workspaces.get('ws_a')!.layout);
    const rev = ctx.workspaces.get('ws_a')!.revision;
    const put = await call(app, 'PUT', '/api/workspaces/ws_a', { baseRevision: rev, profile: 'desktop', workspace: { ...body(layoutOf([['p_a', 'p_b']], 934)), layouts: { desktop: { layout: null } } } }, { cookie: page });
    expect(put.status).toBe(200);
    expect(put.json.layout.grid.width).toBe(934);
    expect(JSON.stringify(ctx.workspaces.get('ws_a')!.layout)).toBe(before);
    expect(ctx.workspaces.get('ws_a')!.revision).toBe(rev);
    expect(Object.keys(ctx.workspaces.get('ws_a')!.layouts!)).toEqual(['tab']);
    // the desktop's own save still works on its own revision
    expect((await call(app, 'PUT', '/api/workspaces/ws_a', { baseRevision: rev, workspace: body(layoutOf([['p_b'], ['p_a']], 3440)) }, { cookie: shell })).status).toBe(200);
    // "Use this arrangement on the PC" from the tab
    const used = await call(app, 'POST', '/api/workspaces/ws_a/use-on-pc', {}, { cookie: page });
    expect(used.status).toBe(200);
    expect(ctx.workspaces.get('ws_a')!.layout!.grid.width).toBe(934);
    expect((await call(app, 'POST', '/api/workspaces/ws_a/use-on-pc', {}, { cookie: shell })).status).toBe(400);
  });

  it('through the remote door, the paired device is the profile', async () => {
    const { app, ctx } = testApp();
    const shell = `${pageCookieOf(ctx)}; ${desktopCookieName(ctx.config.port)}=${ctx.page.key}`;
    await call(app, 'POST', '/api/workspaces', body(layoutOf([['p_a'], ['p_b']], 3440)), { cookie: shell });
    await call(app, 'PATCH', '/api/workspaces/prefs', { activeWorkspaceId: 'ws_a' }, { cookie: shell });
    const door = new Hono();
    door.use('*', async (c, next) => {
      c.set('listener', { door: true, origins: ['https://pc.example.ts.net'], device: { id: 'rd0123456789abcdef', name: 'iPad' } });
      await next();
    });
    registerSpatialRoutes(door, ctx);
    const req = (method: string, url: string, data?: unknown) => door.request(`https://pc.example.ts.net${url}`, { method, headers: { 'content-type': 'application/json' }, ...(data !== undefined ? { body: JSON.stringify(data) } : {}) }).then(async (r) => ({ status: r.status, json: await r.json() }));
    const got = await req('GET', '/workspaces');
    expect(got.json.profile).toBe('door');
    const rev = got.json.state.workspaces[0].revision;
    const before = JSON.stringify(ctx.workspaces.get('ws_a')!.layout);
    expect((await req('PUT', '/workspaces/ws_a', { baseRevision: rev, workspace: body(layoutOf([['p_a', 'p_b']], 1024)) })).status).toBe(200);
    expect(JSON.stringify(ctx.workspaces.get('ws_a')!.layout)).toBe(before);
    expect(Object.keys(ctx.workspaces.get('ws_a')!.layouts!)).toEqual([DOOR]);
  });
});
