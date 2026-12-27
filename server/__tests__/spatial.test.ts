import { execFileSync } from 'node:child_process';
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { WebSocket } from 'ws';
import { tmpDir, testApp, call, waitFor, pageCookieOf } from './helpers.js';
import { readPageKey } from '../lib/page-key.js';
import { WorkspaceStore } from '../workspaces/store.js';
import { DraftStore, DRAFT_LIMITS } from '../drafts/store.js';
import { NotesStore } from '../notes/store.js';
import { FILE_LIMITS, decodeText, detectEol, encodeText } from '../files/service.js';
import { TerminalManager, type TerminalServerMessage } from '../terminal/manager.js';
import { arrangementFromTemplate, sanitizeLayout, layoutPanelIds, prefsPatchSchema, templateFromWorkspace, workspaceInputSchema, WORKSPACES_SCHEMA_VERSION, type PanelRecord } from '../../shared/workspaces.js';

const iso = () => new Date().toISOString();
const rec = (id: string, type = 'notes', params: Record<string, unknown> = {}): PanelRecord => ({ id, type, params: params as PanelRecord['params'], context: { mode: 'follow' }, createdAt: iso() });
const leaf = (id: string, views: string[]) => ({ type: 'leaf', data: { id, views, activeView: views[0] }, size: 400 });
const layoutOf = (views: string[][]) => ({
  grid: { root: { type: 'branch', data: views.map((v, i) => leaf(`g${i + 1}`, v)), size: 800 }, width: 1200, height: 800, orientation: 'HORIZONTAL' },
  panels: Object.fromEntries(views.flat().map((id) => [id, { id, contentComponent: 'notes', title: id }])),
});

describe('layout sanitizer', () => {
  it('keeps only the workspace’s own panels and known shapes', () => {
    const raw = layoutOf([['p_a', 'p_b'], ['p_c']]);
    (raw.panels as Record<string, unknown>).p_ghost = { id: 'p_ghost', contentComponent: 'notes' };
    (raw.panels as Record<string, unknown>)['bad id!'] = { id: 'x', contentComponent: 'notes' };
    const r = sanitizeLayout(raw, new Set(['p_a', 'p_b', 'p_c']));
    expect(r.layout).not.toBeNull();
    expect(Object.keys(r.layout!.panels).sort()).toEqual(['p_a', 'p_b', 'p_c']);
    expect(r.dropped).toEqual(expect.arrayContaining(['p_ghost', 'bad id!']));
    expect(layoutPanelIds(r.layout)).toEqual(['p_a', 'p_b', 'p_c']);
  });

  it('drops a panel shown twice, clamps numbers and refuses a popout to another page', () => {
    const raw = layoutOf([['p_a'], ['p_a', 'p_b']]) as Record<string, unknown>;
    (raw.grid as { width: number }).width = 1e12;
    raw.popoutGroups = [
      { data: { id: 'g9', views: ['p_c'] }, url: 'https://evil.example/popout.html', position: { left: 0, top: 0, width: 400, height: 300 } },
      { data: { id: 'g8', views: ['p_d'] }, url: '/popout.html', position: { left: -99999999, top: 10, width: 400, height: 300 } },
    ];
    (raw.panels as Record<string, unknown>).p_c = { id: 'p_c', contentComponent: 'notes' };
    (raw.panels as Record<string, unknown>).p_d = { id: 'p_d', contentComponent: 'notes' };
    const r = sanitizeLayout(raw, new Set(['p_a', 'p_b', 'p_c', 'p_d']));
    expect(layoutPanelIds(r.layout)).toEqual(['p_a', 'p_b', 'p_d']);
    expect(r.layout!.grid.width).toBe(100_000);
    expect(r.layout!.popoutGroups).toHaveLength(1);
    expect(r.layout!.popoutGroups![0]!.position).toMatchObject({ left: -20_000 });
    expect(r.problems.join(' ')).toMatch(/another page/);
  });

  it('refuses what is not a layout, too deep or too large, without touching records', () => {
    expect(sanitizeLayout(null, new Set()).layout).toBeNull();
    expect(sanitizeLayout({ panels: {} }, new Set()).layout).toBeNull();
    let deep: unknown = leaf('g1', ['p_a']);
    for (let i = 0; i < 30; i++) deep = { type: 'branch', data: [deep] };
    expect(sanitizeLayout({ grid: { root: deep }, panels: { p_a: { id: 'p_a', contentComponent: 'notes' } } }, new Set(['p_a'])).layout).toBeNull();
    const huge = layoutOf([['p_a']]) as Record<string, unknown>;
    (huge.panels as Record<string, Record<string, unknown>>).p_a!.params = { blob: 'x'.repeat(700_000) };
    expect(sanitizeLayout(huge, new Set(['p_a'])).problems.join(' ')).toMatch(/too large/);
  });
});

describe('workspace store', () => {
  const input = (id: string, panels: PanelRecord[] = [rec('p_a')]) => ({ id, name: `WS ${id}`, projectId: null, layout: layoutOf([panels.map((p) => p.id)]), panels: Object.fromEntries(panels.map((p) => [p.id, p])), createdAt: iso() });

  it('saves with the revision it was based on and refuses a stale one', () => {
    const s = new WorkspaceStore(tmpDir());
    const a = s.create(input('ws_a'));
    const b = s.put('ws_a', a.revision, { ...input('ws_a'), name: 'Renamed' });
    expect(b.revision).toBe(a.revision + 1);
    expect(() => s.put('ws_a', a.revision, input('ws_a'))).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    // a second store over the same folder sees the saved state
    const again = new WorkspaceStore(path.dirname(s.dir));
    expect(again.get('ws_a')?.name).toBe('Renamed');
  });

  it('keeps an unreadable file aside and restores the last good copy', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    s.create(input('ws_a'));
    s.create(input('ws_b'));
    fs.writeFileSync(s.file, '{ not json');
    const again = new WorkspaceStore(dir);
    expect(again.recovery?.keptAs).toBeTruthy();
    expect(fs.existsSync(again.recovery!.keptAs!)).toBe(true);
    // the backup is the state before the last save (one workspace)
    expect(again.state.workspaces.map((w) => w.id)).toEqual(['ws_a']);
  });

  it('leaves a newer build’s file untouched and saves nothing', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    s.create(input('ws_a'));
    const newer = JSON.stringify({ schemaVersion: WORKSPACES_SCHEMA_VERSION + 1, workspaces: [], future: true });
    fs.writeFileSync(s.file, newer);
    const again = new WorkspaceStore(dir);
    expect(again.readOnly).toMatch(/newer/);
    expect(() => again.create(input('ws_b'))).toThrow(expect.objectContaining({ code: 'READ_ONLY' }));
    expect(fs.readFileSync(s.file, 'utf8')).toBe(newer);
  });

  it('removes and restores arrangements, and keeps snapshots before restoring one', () => {
    const s = new WorkspaceStore(tmpDir());
    const a = s.create(input('ws_a'));
    const snap = s.snapshot('ws_a', 'one');
    s.put('ws_a', a.revision, input('ws_a', [rec('p_a'), rec('p_b')]));
    const restored = s.restoreSnapshot(snap.id);
    expect(Object.keys(restored.panels)).toEqual(['p_a']);
    expect(s.state.snapshots[0]!.name).toMatch(/Before restoring/);
    expect(Object.keys(s.state.snapshots[0]!.panels).sort()).toEqual(['p_a', 'p_b']);
    s.remove('ws_a');
    expect(s.get('ws_a')).toBeUndefined();
    expect(s.restoreRemoved('ws_a').id).toBe('ws_a');
  });

  it('exports arrangements without live references and imports them as new ones', () => {
    const s = new WorkspaceStore(tmpDir());
    s.create(input('ws_a', [rec('p_t', 'terminal', { terminalId: 'term_1', root: 'project:x', path: '' }), rec('p_b', 'browser', { url: 'https://example.com/', trusted: true })]));
    const bundle = s.exportBundle();
    const panels = bundle.workspaces[0]!.panels;
    expect(panels.p_t!.params).not.toHaveProperty('terminalId');
    expect(panels.p_b!.params).not.toHaveProperty('trusted');
    const other = new WorkspaceStore(tmpDir());
    const r = other.importBundle(JSON.parse(JSON.stringify(bundle)));
    expect(r.added).toHaveLength(1);
    expect(r.added[0]!.id).not.toBe('ws_a');
    expect(r.added[0]!.imported).toBe(true);
    expect(other.importBundle({ schemaVersion: 1, workspaces: [{ nope: true }] }).skipped).toHaveLength(1);
  });

  it('keeps the interface scale mode (automatic or fixed) and drops a value it does not know', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    expect(s.patchPrefs({ uiScaleMode: 'fixed', uiScale: 1.25 })).toMatchObject({ uiScaleMode: 'fixed', uiScale: 1.25 });
    expect(new WorkspaceStore(dir).payload().state.prefs).toMatchObject({ uiScaleMode: 'fixed', uiScale: 1.25 });
    const file = path.join(s.dir, 'state.json'), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.prefs.uiScaleMode = 'huge';
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(new WorkspaceStore(dir).payload().state.prefs.uiScaleMode).toBeUndefined();
  });

  it('keeps the sidebar’s tools across a restart, leaves out what it does not know, and goes back to the standard list', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    s.patchPrefs({ nav: { order: ['agents', 'tool:canvas', '../x'], hidden: ['voice'] } });
    s.patchPrefs({ textScale: 1.2 });
    expect(new WorkspaceStore(dir).payload().state.prefs.nav).toEqual({ order: ['agents', 'tool:canvas'], hidden: ['voice'] });
    s.patchPrefs({ nav: null });
    expect(new WorkspaceStore(dir).payload().state.prefs).not.toHaveProperty('nav');
  });

  it('keeps a chosen 100 % as fixed across restarts and stores the reading text size apart (2026-10-11)', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    s.patchPrefs({ uiScaleMode: 'fixed', uiScale: 1 });
    s.patchPrefs({ textScale: 1.2 });
    const prefs = new WorkspaceStore(dir).payload().state.prefs;
    expect(prefs).toMatchObject({ uiScaleMode: 'fixed', uiScale: 1, textScale: 1.2 });
    const file = path.join(s.dir, 'state.json'), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.prefs.textScale = 9;
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(new WorkspaceStore(dir).payload().state.prefs.textScale).toBeUndefined();
    expect(() => prefsPatchSchema.parse({ textScale: 2 })).toThrow();
  });

  it('remembers that Getting started was closed, and drops a value that is not a boolean (2026-10-27)', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    expect(s.payload().state.prefs.gettingStartedSeen).toBeUndefined();
    s.patchPrefs({ textScale: 1.1 });
    expect(new WorkspaceStore(dir).payload().state.prefs.gettingStartedSeen).toBeUndefined();
    s.patchPrefs({ gettingStartedSeen: true });
    expect(new WorkspaceStore(dir).payload().state.prefs).toMatchObject({ gettingStartedSeen: true, textScale: 1.1 });
    const file = path.join(s.dir, 'state.json'), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.prefs.gettingStartedSeen = 'yes';
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(new WorkspaceStore(dir).payload().state.prefs.gettingStartedSeen).toBeUndefined();
    expect(() => prefsPatchSchema.parse({ gettingStartedSeen: 'yes' })).toThrow();
  });

  it('keeps what is pinned to the navigation in order, and drops what is not a pin (2026-10-30)', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    expect(s.payload().state.prefs.pinned).toBeUndefined();
    const pins = [{ kind: 'workspace' as const, ref: 'ws_a', label: 'Harbor Echo · Build' }, { kind: 'conversation' as const, ref: 'claude:abc', label: '@claude' }];
    s.patchPrefs({ pinned: pins });
    s.patchPrefs({ textScale: 1.1 });
    expect(new WorkspaceStore(dir).payload().state.prefs.pinned).toEqual(pins);
    const file = path.join(s.dir, 'state.json'), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.prefs.pinned = [...pins, { kind: 'program', ref: 'calc.exe', label: 'x' }, { kind: 'project', ref: '', label: 'empty' }, 'text', { kind: 'project', ref: 'p1', label: 'Lattice Aspect', extra: 'dropped' }];
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(new WorkspaceStore(dir).payload().state.prefs.pinned).toEqual([...pins, { kind: 'project', ref: 'p1', label: 'Lattice Aspect' }]);
    expect(() => prefsPatchSchema.parse({ pinned: [{ kind: 'program', ref: 'x', label: 'x' }] })).toThrow();
    expect(() => prefsPatchSchema.parse({ pinned: Array.from({ length: 17 }, (_, i) => ({ kind: 'workspace', ref: `w${i}`, label: 'w' })) })).toThrow();
  });

  it('remembers closed panels with where they were', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    s.create(input('ws_a'));
    s.pushClosed({ workspaceId: 'ws_a', title: 'Notes', record: rec('p_x'), near: { panelId: 'p_a', direction: 'within' } });
    const again = new WorkspaceStore(dir);
    expect(again.state.closed[0]).toMatchObject({ title: 'Notes', near: { panelId: 'p_a', direction: 'within' } });
  });
});

describe('saved starting points and chosen modes (2026-11-03)', () => {
  const input = (id: string, panels: PanelRecord[] = [rec('p_a')]) => ({ id, name: `WS ${id}`, projectId: null, layout: layoutOf([panels.map((p) => p.id)]), panels: Object.fromEntries(panels.map((p) => [p.id, p])), createdAt: iso() });
  const sample = () => {
    const ws = { icon: 'layout', panels: { p_c: rec('p_c', 'conversation', { sessionKey: 'claude:abc', draft: 'hello' }), p_t: rec('p_t', 'terminal', { terminalId: 'term_1', root: 'project:x' }) }, layout: layoutOf([['p_c'], ['p_t']]) as never, portraitLayout: undefined };
    ws.panels.p_c.context = { mode: 'pinned', projectId: 'proj_1' };
    (ws.layout as { panels: Record<string, { params?: unknown; title?: string }> }).panels.p_c!.params = { sessionKey: 'claude:abc' };
    (ws.layout as { panels: Record<string, { params?: unknown; title?: string }> }).panels.p_c!.title = 'Fix the private bug';
    return templateFromWorkspace(ws, { id: 'ut_one', name: 'Mine', now: iso() });
  };

  it('keeps panel types and placement only: no session, file, terminal, draft, title or pinned project', () => {
    const t = sample();
    expect(t.panels).toEqual([{ key: 'p_t1', type: 'conversation', context: 'pinned' }, { key: 'p_t2', type: 'terminal', context: 'follow' }]);
    const text = JSON.stringify(t);
    for (const secret of ['claude:abc', 'hello', 'term_1', 'project:x', 'proj_1', 'Fix the private bug', 'p_c', 'p_t"']) expect(text).not.toContain(secret);
    expect(layoutPanelIds(t.layout)).toEqual(['p_t1', 'p_t2']);
    // a workspace made from it has new panels that reference nothing
    let n = 0;
    const made = arrangementFromTemplate(t, () => `p_new${++n}`, iso(), 'proj_2');
    expect(Object.values(made.panels).map((p) => [p.id, p.type, p.params, p.context])).toEqual([['p_new1', 'conversation', {}, { mode: 'pinned', projectId: 'proj_2' }], ['p_new2', 'terminal', {}, { mode: 'follow' }]]);
    expect(layoutPanelIds(made.layout)).toEqual(['p_new1', 'p_new2']);
  });

  it('stores templates in the workspaces file, checked again, without a schema bump', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    const forged = { ...sample(), id: 'ut_two', name: 'Forged', panels: [...sample().panels, { key: 'p_t3', type: 'BAD TYPE', context: 'follow' }, { key: 'p_t4', type: 'notes', context: 'follow', url: 'https://example.com', params: { a: 1 } }] };
    const prefs = s.patchPrefs(prefsPatchSchema.parse({ templates: [sample(), forged, { id: 'bad id!', name: 'x', panels: [] }], newTools: 'tab' }));
    expect(prefs.templates!.map((t) => t.id)).toEqual(['ut_one', 'ut_two']);
    expect(prefs.templates![1]!.panels.map((p) => p.key)).toEqual(['p_t1', 'p_t2', 'p_t4']);
    expect(JSON.stringify(prefs.templates)).not.toContain('example.com');
    expect(prefs.newTools).toBe('tab');
    expect(() => prefsPatchSchema.parse({ newTools: 'sideways' })).toThrow();
    const again = new WorkspaceStore(dir);
    expect(again.state.prefs.templates!.map((t) => t.name)).toEqual(['Mine', 'Forged']);
    expect(again.state.prefs.newTools).toBe('tab');
    expect(JSON.parse(fs.readFileSync(s.file, 'utf8')).schemaVersion).toBe(WORKSPACES_SCHEMA_VERSION);
    expect(WORKSPACES_SCHEMA_VERSION).toBe(1);
  });

  it('keeps the Knowledge place\'s last tool through a save and a reload, and drops an unknown one (2026-11-03)', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    expect(s.patchPrefs(prefsPatchSchema.parse({ knowledge: 'graph' })).knowledge).toBe('graph');
    expect(() => prefsPatchSchema.parse({ knowledge: 'browser' })).toThrow();
    expect(new WorkspaceStore(dir).state.prefs.knowledge).toBe('graph');
    // a hand-edited file with a tool that is not a Knowledge tool loads without it
    const raw = JSON.parse(fs.readFileSync(s.file, 'utf8'));
    raw.prefs.knowledge = 'terminal';
    fs.writeFileSync(s.file, JSON.stringify(raw));
    expect(new WorkspaceStore(dir).state.prefs.knowledge).toBeUndefined();
  });

  it('records a chosen mode on a workspace and keeps it through a save and a reload', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    const a = s.create(input('ws_a'));
    const b = s.put('ws_a', a.revision, { ...input('ws_a'), modeId: 'build' });
    expect(b.modeId).toBe('build');
    expect(b.layout).toEqual(a.layout);
    expect(new WorkspaceStore(dir).get('ws_a')?.modeId).toBe('build');
    // a token, not an enum: a newer build's mode does not cost the record
    expect(s.put('ws_a', b.revision, { ...input('ws_a'), modeId: 'review' }).modeId).toBe('review');
    expect(workspaceInputSchema.safeParse({ ...input('ws_b'), modeId: 'Not A Token' }).success).toBe(false);
  });

  it('an older build reading this file ignores the templates, the placement and the mode', () => {
    // The fields are added, not versioned: an older build loads a schema-1 file as usual, keeps the prefs it knows one
    // by one and parses each record with a zod object that drops keys it does not declare. Both are shown here with the
    // previous build's own shapes: its record schema (this one without modeId), and this store reading a file that
    // carries prefs and record fields it has never heard of, as an older one meets templates and newTools.
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    const a = s.create(input('ws_a'));
    s.put('ws_a', a.revision, { ...input('ws_a'), modeId: 'build' });
    s.patchPrefs(prefsPatchSchema.parse({ templates: [sample()], newTools: 'floating' }));
    const written = JSON.parse(fs.readFileSync(s.file, 'utf8'));
    expect(written.prefs.templates).toHaveLength(1);
    const previousRecord = workspaceInputSchema.omit({ modeId: true });
    const old = previousRecord.safeParse(written.workspaces[0]);
    expect(old.success).toBe(true);
    expect(old.success && 'modeId' in old.data).toBe(false);
    const unknown = { ...written, prefs: { ...written.prefs, laterField: [{ any: 'thing' }] }, workspaces: written.workspaces.map((w: object) => ({ ...w, laterField: 'x' })) };
    fs.writeFileSync(s.file, JSON.stringify(unknown));
    const older = new WorkspaceStore(dir);
    expect(older.readOnly).toBeUndefined();
    expect(older.recovery).toBeUndefined();
    expect(older.get('ws_a')?.name).toBe('WS ws_a');
    expect(older.state.prefs).not.toHaveProperty('laterField');
    expect(older.get('ws_a')).not.toHaveProperty('laterField');
  });
});

describe('drafts', () => {
  it('keeps, lists and removes drafts by key; refuses bad keys and oversize text', () => {
    const d = new DraftStore(tmpDir());
    d.put('editor:project:x:readme.md', 'editor', 'hello', { version: 'abc' });
    expect(d.get('editor:project:x:readme.md')).toMatchObject({ text: 'hello', meta: { version: 'abc' } });
    expect(d.list('editor:').map((x) => x.key)).toEqual(['editor:project:x:readme.md']);
    d.remove('editor:project:x:readme.md');
    expect(d.get('editor:project:x:readme.md')).toBeUndefined();
    expect(() => d.put('other:x', 'editor', 'x')).toThrow();
    expect(() => d.put('note:x\u0000y', 'note', 'x')).toThrow();
    expect(() => d.put('note:big', 'note', 'x'.repeat(DRAFT_LIMITS.textChars + 1))).toThrow();
  });
});

describe('app notes and checklists', () => {
  it('saves notes against their revision and cleans tags', () => {
    const n = new NotesStore(tmpDir());
    const a = n.createNote({ title: ' T ', body: 'b', tags: ['QA', '#qa', 'x\u0007'], projectId: null, workspaceId: null, pinned: false });
    expect(a.title).toBe('T');
    expect(a.tags).toEqual(['qa', 'x']);
    const b = n.updateNote(a.id, { baseRevision: a.revision, body: 'b2' });
    expect(b.revision).toBe(2);
    expect(() => n.updateNote(a.id, { baseRevision: a.revision, body: 'stale' })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(() => n.deleteNote(a.id, a.revision)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    n.deleteNote(a.id, b.revision);
    expect(n.listNotes()).toHaveLength(0);
  });

  it('keeps checklist items’ ids and done times across edits', () => {
    const n = new NotesStore(tmpDir());
    const l = n.createList({ title: 'L', projectId: null, workspaceId: null, items: [{ text: 'one', done: false }] });
    const id = l.items[0]!.id;
    const l2 = n.updateList(l.id, { baseRevision: l.revision, items: [{ id, text: 'one', done: true }] });
    expect(l2.items[0]).toMatchObject({ id, done: true });
    const doneAt = l2.items[0]!.doneAt;
    const l3 = n.updateList(l.id, { baseRevision: l2.revision, items: [{ id, text: 'one!', done: true }] });
    expect(l3.items[0]!.doneAt).toBe(doneAt);
    expect(() => n.updateList(l.id, { baseRevision: l.revision, title: 'x' })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  });
});

describe('text encodings and line endings', () => {
  it('reads and writes UTF-8, UTF-8 with BOM, UTF-16 LE/BE and refuses binary', () => {
    for (const enc of ['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be'] as const) {
      const buf = encodeText('a\nbé', enc, 'crlf');
      const back = decodeText(buf);
      expect(back).toMatchObject({ encoding: enc, text: 'a\r\nbé' });
    }
    expect(decodeText(Buffer.from([1, 0, 2, 0, 0, 0, 3]))).toHaveProperty('binary');
  });
  it('detects the line ending a file mostly uses', () => {
    expect(detectEol('a\r\nb\r\nc\n')).toEqual({ eol: 'crlf', mixed: true });
    expect(detectEol('a\nb\n')).toEqual({ eol: 'lf', mixed: false });
  });
});

describe('the file service through the API', () => {
  let cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const c of cleanup) c();
    cleanup = [];
  });

  async function fixture() {
    const t = testApp({ vault: true, vaultFiles: { 'Home.md': '# Home\n' } });
    const root = tmpDir('aos-files-');
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'config'), '[core]\n');
    fs.writeFileSync(path.join(root, '.env'), 'X=1\n');
    fs.writeFileSync(path.join(root, 'crlf.txt'), 'one\r\ntwo\r\n');
    const outside = tmpDir('aos-outside-');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
    fs.symlinkSync(outside, path.join(root, 'out'), 'junction');
    const p = await call(t.app, 'POST', '/api/projects', { name: 'Files', kind: 'code', rootPath: root });
    expect(p.status).toBeLessThan(300);
    const rootId = `project:${p.json.id}`;
    const q = (o: Record<string, string>) => new URLSearchParams(o).toString();
    return { ...t, rootDir: root, rootId, q };
  }

  it('lists a project folder, marking what it refuses with the reason', async () => {
    const f = await fixture();
    const r = await call(f.app, 'GET', `/api/files/list?${f.q({ root: f.rootId, path: '' })}`);
    const by = Object.fromEntries(r.json.entries.map((e: { name: string }) => [e.name, e]));
    expect(by['.git'].blocked).toMatch(/Git/);
    expect(by['.env'].blocked).toMatch(/credentials/);
    expect(by.out.blocked).toMatch(/Outside/);
    expect(by['crlf.txt'].blocked).toBeUndefined();
    const roots = (await call(f.app, 'GET', '/api/files/roots')).json.roots;
    expect(roots.find((x: { id: string }) => x.id === 'vault')).toMatchObject({ readOnly: true });
  });

  it('refuses paths out of the folder, through junctions, device names and reserved characters', async () => {
    const f = await fixture();
    for (const p of ['../x', '..\\x', 'a/../../x', 'out/secret.txt', 'CON', 'nul.txt', 'a:b', 'trailing.', 'trailing ', '.git/config', '.env']) {
      const r = await call(f.app, 'GET', `/api/files/read?${f.q({ root: f.rootId, path: p })}`);
      expect([400, 403], p).toContain(r.status);
    }
    const w = await call(f.app, 'PUT', '/api/files/write', { root: f.rootId, path: '.git/hooks/pre-commit', text: 'x', encoding: 'utf-8', eol: 'lf', baseVersion: null, makeParents: true });
    expect(w.status).toBe(403);
    expect(fs.existsSync(path.join(f.rootDir, '.git', 'hooks'))).toBe(false);
  });

  it('saves only against the version read, keeps line endings, and creates new files and folders on request', async () => {
    const f = await fixture();
    const read = (await call(f.app, 'GET', `/api/files/read?${f.q({ root: f.rootId, path: 'crlf.txt' })}`)).json;
    expect(read).toMatchObject({ text: 'one\ntwo\n', eol: 'crlf', encoding: 'utf-8' });
    const ok = await call(f.app, 'PUT', '/api/files/write', { root: f.rootId, path: 'crlf.txt', text: 'one\ntwo\nthree\n', encoding: read.encoding, eol: read.eol, baseVersion: read.version });
    expect(ok.status).toBe(200);
    expect(fs.readFileSync(path.join(f.rootDir, 'crlf.txt'), 'utf8')).toBe('one\r\ntwo\r\nthree\r\n');
    const stale = await call(f.app, 'PUT', '/api/files/write', { root: f.rootId, path: 'crlf.txt', text: 'mine', encoding: 'utf-8', eol: 'lf', baseVersion: read.version });
    expect(stale.status).toBe(409);
    expect(stale.json.current).toMatchObject({ exists: true });
    const exists = await call(f.app, 'PUT', '/api/files/write', { root: f.rootId, path: 'crlf.txt', text: 'x', encoding: 'utf-8', eol: 'lf', baseVersion: null });
    expect(exists.status).toBe(409);
    fs.rmSync(path.join(f.rootDir, 'crlf.txt'));
    const gone = await call(f.app, 'PUT', '/api/files/write', { root: f.rootId, path: 'crlf.txt', text: 'x', encoding: 'utf-8', eol: 'lf', baseVersion: ok.json.version });
    expect(gone.status).toBe(409);
    expect(gone.json.current).toEqual({ exists: false });
    const noParent = await call(f.app, 'PUT', '/api/files/write', { root: f.rootId, path: 'new/dir/a.md', text: 'a', encoding: 'utf-8', eol: 'lf', baseVersion: null });
    expect(noParent.status).toBe(404);
    const made = await call(f.app, 'PUT', '/api/files/write', { root: f.rootId, path: 'new/dir/a.md', text: 'a', encoding: 'utf-8', eol: 'lf', baseVersion: null, makeParents: true });
    expect(made.status).toBe(200);
    const dir = await call(f.app, 'POST', '/api/files/mkdir', { root: f.rootId, path: 'notes' });
    expect(dir.json).toEqual({ path: 'notes' });
    expect((await call(f.app, 'POST', '/api/files/mkdir', { root: f.rootId, path: 'notes' })).status).toBe(409);
  });

  it('renames and moves inside one root, and recycles to its own folder without deleting (Explorer file-ops, 2026-10-30)', async () => {
    const f = await fixture();
    fs.writeFileSync(path.join(f.rootDir, 'a.md'), 'a\n'); fs.writeFileSync(path.join(f.rootDir, 'b.md'), 'b\n'); fs.mkdirSync(path.join(f.rootDir, 'sub'));
    expect((await call(f.app, 'POST', '/api/files/rename', { root: f.rootId, from: 'a.md', to: 'b.md' })).status).toBe(409); // never overwrites
    expect((await call(f.app, 'POST', '/api/files/rename', { root: f.rootId, from: 'a.md', to: '../escape.md' })).status).toBeGreaterThanOrEqual(400); // ".." is refused as a path
    expect((await call(f.app, 'POST', '/api/files/rename', { root: f.rootId, from: 'a.md', to: 'out/x.md' })).status).toBeGreaterThanOrEqual(400); // a junction out of the root
    expect((await call(f.app, 'POST', '/api/files/rename', { root: f.rootId, from: '.env', to: 'env.txt' })).status).toBeGreaterThanOrEqual(400);
    expect((await call(f.app, 'POST', '/api/files/rename', { root: f.rootId, from: 'sub', to: 'sub/inner' })).status).toBeGreaterThanOrEqual(400);
    expect((await call(f.app, 'POST', '/api/files/rename', { root: f.rootId, from: 'a.md', to: 'sub/c.md' })).json).toEqual({ path: 'sub/c.md' });
    expect(fs.existsSync(path.join(f.rootDir, '.env')) && fs.existsSync(path.join(f.rootDir, 'out', 'secret.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(f.rootDir, 'sub', 'c.md'), 'utf8')).toBe('a\n'); expect(fs.existsSync(path.join(f.rootDir, 'a.md'))).toBe(false);
    const r = await call(f.app, 'POST', '/api/files/recycle', { root: f.rootId, path: 'sub' });
    expect(r.status).toBe(200);
    expect(fs.existsSync(path.join(f.rootDir, 'sub'))).toBe(false);
    expect(fs.readFileSync(path.join(r.json.recycledTo, 'c.md'), 'utf8')).toBe('a\n');
    expect(JSON.parse(fs.readFileSync(path.join(path.dirname(r.json.recycledTo), 'origin.json'), 'utf8'))).toMatchObject({ root: f.rootId, path: 'sub', kind: 'dir' });
    expect((await call(f.app, 'POST', '/api/files/recycle', { root: f.rootId, path: '.git' })).status).toBeGreaterThanOrEqual(400);
    expect((await call(f.app, 'POST', '/api/files/recycle', { root: f.rootId, path: '' })).status).toBeGreaterThanOrEqual(400);
    expect((await call(f.app, 'POST', '/api/files/recycle', { root: 'vault', path: 'Home.md' })).status).toBeGreaterThanOrEqual(400);
  });

  it('Diff review: a project\'s status and diff through host Git, read only; not for the vault (2026-10-30)', async () => {
    const f = await fixture();
    expect((await call(f.app, 'GET', `/api/files/diff?${f.q({ root: 'vault' })}`)).status).toBe(400);
    expect((await call(f.app, 'GET', `/api/files/diff?${f.q({ root: f.rootId })}`)).json).toMatchObject({ statusOk: false });
    const repo = tmpDir('aos-diff-');
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { windowsHide: true });
    git('init', '-q'); fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n'); git('add', '.'); git('commit', '-qm', 'one'); fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
    const p = await call(f.app, 'POST', '/api/projects', { name: 'Repo', kind: 'code', rootPath: repo });
    const r = await call(f.app, 'GET', `/api/files/diff?${f.q({ root: `project:${p.json.id}` })}`);
    expect(r.json).toMatchObject({ statusOk: true, diffOk: true, staged: false });
    expect(r.json.diff).toMatch(/-one\n\+two/); expect(r.json.status).toMatch(/ M a\.txt/);
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('two\n');
    expect((await call(f.app, 'GET', `/api/files/diff?${f.q({ root: `project:${p.json.id}`, staged: '1' })}`)).json.diff).toBe('(no output)');
  });

  it('keeps the vault read-only', async () => {
    const f = await fixture();
    const r = await call(f.app, 'PUT', '/api/files/write', { root: 'vault', path: 'Home.md', text: 'x', encoding: 'utf-8', eol: 'lf', baseVersion: null });
    expect(r.status).toBe(403);
    expect((await call(f.app, 'POST', '/api/files/mkdir', { root: 'vault', path: 'x' })).status).toBe(403);
    expect((await call(f.app, 'GET', `/api/files/read?${f.q({ root: 'vault', path: 'Home.md' })}`)).json).toMatchObject({ readOnly: true });
  });

  it('serves media with a sandboxing policy and refuses other kinds', async () => {
    const f = await fixture();
    fs.writeFileSync(path.join(f.rootDir, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    // with the page key, as the page's own image and preview loads carry it (security review H2)
    const page = { headers: { cookie: pageCookieOf(f.ctx) } };
    const res = await f.app.request(`http://127.0.0.1:4871/api/files/media?${f.q({ root: f.rootId, path: 'pic.svg' })}`, page);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toMatch(/sandbox/);
    const txt = await f.app.request(`http://127.0.0.1:4871/api/files/media?${f.q({ root: f.rootId, path: 'crlf.txt' })}`, page);
    expect(txt.status).toBe(501);
  });

  it('serves 3D models and PDFs to the previews (2026-10-27): streamed, in ranges, under their own ceiling', async () => {
    const f = await fixture();
    const stl = Buffer.alloc(84 + 50);
    stl.writeUInt32LE(1, 80);
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n');
    fs.writeFileSync(path.join(f.rootDir, 'part.stl'), stl);
    fs.writeFileSync(path.join(f.rootDir, 'plate.3mf'), Buffer.from('PK\u0003\u0004 not really a package'));
    fs.writeFileSync(path.join(f.rootDir, 'manual.PDF'), pdf);
    const media = (p: string, headers?: Record<string, string>) => f.app.request(`http://127.0.0.1:4871/api/files/media?${f.q({ root: f.rootId, path: p })}`, { headers: { cookie: pageCookieOf(f.ctx), ...headers } });
    for (const [p, type, bytes] of [['part.stl', 'model/stl', stl], ['plate.3mf', 'model/3mf', fs.readFileSync(path.join(f.rootDir, 'plate.3mf'))], ['manual.PDF', 'application/pdf', pdf]] as const) {
      const res = await media(p);
      expect(res.status, p).toBe(200);
      expect(res.headers.get('content-type')).toBe(type);
      expect(res.headers.get('content-security-policy')).toMatch(/sandbox/);
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('content-length')).toBe(String(bytes.length));
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    }
    // pdf.js reads a large PDF in ranges, streamed like the whole file
    const head = await media('manual.PDF', { range: 'bytes=0-4' });
    expect(head.status).toBe(206);
    expect(head.headers.get('content-range')).toBe(`bytes 0-4/${pdf.length}`);
    expect(head.headers.get('content-length')).toBe('5');
    expect(await head.text()).toBe('%PDF-');
    const tail = await media('manual.PDF', { range: 'bytes=-6' });
    expect(tail.status).toBe(206);
    expect(await tail.text()).toBe('%%EOF\n');
    expect((await media('manual.PDF', { range: `bytes=${pdf.length}-` })).status).toBe(416);
    // a HEAD request gets the headers and opens nothing
    const asked = await f.app.request(`http://127.0.0.1:4871/api/files/media?${f.q({ root: f.rootId, path: 'manual.PDF' })}`, { method: 'HEAD', headers: { cookie: pageCookieOf(f.ctx) } });
    expect(asked.status).toBe(200);
    expect(asked.headers.get('content-length')).toBe(String(pdf.length));
    expect((await asked.arrayBuffer()).byteLength).toBe(0);
    // an empty file is an empty answer, not an error
    fs.writeFileSync(path.join(f.rootDir, 'empty.stl'), '');
    const empty = await media('empty.stl');
    expect(empty.status).toBe(200);
    expect((await empty.arrayBuffer()).byteLength).toBe(0);
    // the Editor offers Media for a binary model
    expect((await call(f.app, 'GET', `/api/files/read?${f.q({ root: f.rootId, path: 'part.stl' })}`)).json).toMatchObject({ binary: true, media: true });
    // models and PDFs may be larger than pictures (256 MB against 64 MB); past their own ceiling they are refused too
    expect(FILE_LIMITS.previewBytes).toBe(4 * FILE_LIMITS.mediaBytes);
    const over = (name: string, size: number) => {
      fs.writeFileSync(path.join(f.rootDir, name), '');
      fs.truncateSync(path.join(f.rootDir, name), size);
    };
    over('scan.png', FILE_LIMITS.mediaBytes + 1);
    over('scan.pdf', FILE_LIMITS.mediaBytes + 1);
    over('huge.stl', FILE_LIMITS.previewBytes + 1);
    expect((await media('scan.png')).status).toBe(413);
    const big = await media('scan.pdf');
    expect(big.status).toBe(200);
    expect((await big.arrayBuffer()).byteLength).toBe(FILE_LIMITS.mediaBytes + 1);
    expect((await media('huge.stl')).status).toBe(413);
  });

  it('GET /api/files/diff resolves canonical repositoryKey, exact baseRef, and exact working/staged afterSnapshotSha asynchronously without headRef', async () => {
    const t = testApp();
    const repoDir = tmpDir('aos-diff-');
    const { gitExecutable } = await import('../lib/git-safety.js');
    const { canonicalRepositoryKey } = await import('../orchestration/worktrees.js');
    const { createHash } = await import('node:crypto');
    const gitExe = gitExecutable();
    if (!gitExe) return;
    const git = (args: string[]) => execFileSync(gitExe, args, {
      cwd: repoDir,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' },
    }).trim();
    fs.writeFileSync(path.join(repoDir, 'demo.ts'), 'export const x = 1;\n', 'utf8');
    git(['init', '-b', 'main']);
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    const headSha = git(['rev-parse', 'HEAD']);

    const proj = await call(t.app, 'POST', '/api/projects', { name: 'DiffProj', kind: 'code', rootPath: repoDir });
    const rootId = `project:${proj.json.id}`;
    const workingText = 'export const x = 2;\n';
    fs.writeFileSync(path.join(repoDir, 'demo.ts'), workingText, 'utf8');
    const expectedSha = createHash('sha256').update(Buffer.from(workingText, 'utf8')).digest('hex');

    const res = await call(t.app, 'GET', `/api/files/diff?root=${encodeURIComponent(rootId)}&path=demo.ts`);
    expect(res.status).toBe(200);
    expect(res.json.repositoryKey).toBe(canonicalRepositoryKey(repoDir));
    expect(res.json.baseRef).toBe(headSha);
    expect(res.json.headRef).toBeUndefined();
    expect(res.json.afterSnapshotSha).toBe(expectedSha);
    expect(res.json.fileSnapshotShas?.['demo.ts']).toBe(expectedSha);
  });
});

describe('terminals', () => {
  it('starts only in a project folder, replays output to a view, and records how it ended', async () => {
    const t = testApp();
    const root = tmpDir('aos-term-');
    const p = await call(t.app, 'POST', '/api/projects', { name: 'Term', kind: 'code', rootPath: root });
    const rootId = `project:${p.json.id}`;
    const m = t.ctx.terminals;
    await expect(m.create({ root: 'vault', path: '' })).rejects.toThrow();
    const avail = await m.availability();
    if (!avail.ok) return; // node-pty or PowerShell missing: nothing more to check here
    const rec = await m.create({ root: rootId, path: '', cols: 80, rows: 20 });
    expect(rec.live).toBe(true);
    const got: TerminalServerMessage[] = [];
    m.attach(rec.id, { id: 'c1', send: (msg) => got.push(msg) });
    expect(got[0]).toMatchObject({ t: 'init', controller: true });
    m.input(rec.id, 'c1', 'Write-Output ("unit-" + (6*7))\r');
    await waitFor(() => got.some((x) => x.t === 'out' && x.d.includes('unit-42')) || undefined, 20_000);
    // a second view gets the scrollback so far
    const second: TerminalServerMessage[] = [];
    m.attach(rec.id, { id: 'c2', send: (msg) => second.push(msg) });
    expect(second[0]).toMatchObject({ t: 'init', controller: false });
    expect((second[0] as { scrollback: string }).scrollback).toContain('unit-42');
    m.end(rec.id);
    await waitFor(() => got.find((x) => x.t === 'exit'), 10_000);
    expect(m.get(rec.id)).toMatchObject({ live: false, endedReason: 'ended' });
    // a shell that exits by itself is recorded as exited, with its code
    const own = await m.create({ root: rootId, path: '' });
    const seen: TerminalServerMessage[] = [];
    m.attach(own.id, { id: 'c3', send: (msg) => seen.push(msg) });
    m.input(own.id, 'c3', 'exit 3\r');
    await waitFor(() => seen.find((x) => x.t === 'exit'), 20_000);
    expect(m.get(own.id)).toMatchObject({ live: false, endedReason: 'exited', exitCode: 3 });
    await m.stop();
    // a session the previous run had open shows as ended by a restart, never as still running
    const sessions = path.join(t.config.dataDir, 'terminals', 'sessions.json');
    const raw = JSON.parse(fs.readFileSync(sessions, 'utf8'));
    raw.sessions.unshift({ ...raw.sessions[0], id: 'term_restart', endedAt: undefined, endedReason: undefined, live: true });
    fs.writeFileSync(sessions, JSON.stringify(raw));
    const next = new TerminalManager({ dataDir: t.config.dataDir, files: t.ctx.files });
    expect(next.get('term_restart')).toMatchObject({ live: false, endedReason: 'service-restart' });
  }, 60_000);
});

describe('terminal sockets', () => {
  it('refuse other hosts and origins and anything without the page key, and answer an unknown session plainly', async () => {
    const { startServer } = await import('../start.js');
    const t = testApp();
    const port = 47000 + Math.floor(Math.random() * 2000);
    const config = { ...t.config, port, clientDevPort: port + 1 };
    const service = await startServer({ config, seedReal: false, discoverVault: false, activityBackground: false } as Parameters<typeof startServer>[0]);
    try {
      const status = (headers: Record<string, string>) =>
        new Promise<number>((resolve) => {
          const req = http.request({ host: '127.0.0.1', port, path: '/api/terminals/term_x/socket', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
          req.on('response', (res) => resolve(res.statusCode ?? 0));
          req.on('upgrade', (res, socket) => {
            socket.destroy();
            resolve(res.statusCode ?? 101);
          });
          req.on('error', () => resolve(-1));
          req.end();
        });
      const Cookie = `aos-page-${port}=${readPageKey(config.dataDir)}`, Host = `127.0.0.1:${port}`, Origin = `http://${Host}`;
      expect(await status({ Host, Origin: 'https://evil.example', Cookie })).toBe(403);
      expect(await status({ Host: `evil.example:${port}`, Origin, Cookie })).toBe(403);
      expect(await status({ Host, Cookie })).toBe(403);
      // everything a page can show except the key: the script of docs/INTEGRATIONS.md, "The page key"
      expect(await status({ Host, Origin })).toBe(403);
      expect(await status({ Host, Origin, Cookie: `aos-page-${port}=made-up` })).toBe(403);
      expect(await status({ Host, Origin, Cookie: `aos-page-${port + 1}=${readPageKey(config.dataDir)}` })).toBe(403);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/term_x/socket`, { origin: Origin, headers: { Cookie } });
      const first = await new Promise<string>((resolve, reject) => {
        ws.once('message', (d) => resolve(String(d)));
        ws.once('error', reject);
      });
      expect(JSON.parse(first)).toMatchObject({ t: 'error' });
      ws.close();
    } finally {
      await service.stop();
    }
  }, 60_000);
});
