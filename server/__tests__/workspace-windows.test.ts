import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { WorkspaceStore } from '../workspaces/store.js';
import { prefsPatchSchema, type PanelRecord } from '../../shared/workspaces.js';

/** The workspace store keeps a portrait arrangement, the open workspace windows and the window presets (2026-11-03). */

const iso = () => new Date().toISOString();
const rec = (id: string): PanelRecord => ({ id, type: 'notes', params: {}, context: { mode: 'follow' }, createdAt: iso() });
const leaf = (id: string, views: string[]) => ({ type: 'leaf', data: { id, views, activeView: views[0] }, size: 400 });
const layoutOf = (views: string[][], orientation: 'HORIZONTAL' | 'VERTICAL' = 'HORIZONTAL') => ({
  grid: { root: { type: 'branch', data: views.map((v, i) => leaf(`g${i + 1}`, v)), size: 800 }, width: 1200, height: 800, orientation },
  panels: Object.fromEntries(views.flat().map((id) => [id, { id, contentComponent: 'notes', title: id }])),
});
const input = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `WS ${id}`, projectId: null, layout: layoutOf([['p_a'], ['p_b']]), panels: { p_a: rec('p_a'), p_b: rec('p_b') }, createdAt: iso(), ...extra });

describe('a workspace’s portrait arrangement', () => {
  it('is saved beside the landscape one, checked like it, and read back after a restart', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    const a = s.create(input('ws_a'));
    expect(a.portraitLayout).toBeUndefined();
    // a ghost panel in the portrait arrangement is dropped like one in the landscape arrangement
    const portrait = layoutOf([['p_a', 'p_b', 'p_ghost']], 'VERTICAL');
    const b = s.put('ws_a', a.revision, input('ws_a', { portraitLayout: portrait }));
    expect(b.portraitLayout?.grid.orientation).toBe('VERTICAL');
    expect(Object.keys(b.portraitLayout!.panels).sort()).toEqual(['p_a', 'p_b']);
    expect(b.layout?.grid.orientation).toBe('HORIZONTAL');
    const again = new WorkspaceStore(dir);
    expect(again.get('ws_a')?.portraitLayout?.grid.orientation).toBe('VERTICAL');
    // an unusable one is let go (the next portrait view restacks the landscape one), the workspace is kept
    const c = again.put('ws_a', again.get('ws_a')!.revision, input('ws_a', { portraitLayout: { not: 'a layout' } }));
    expect(c.portraitLayout).toBeUndefined();
    expect(c.layout).not.toBeNull();
  });

  it('comes back with a snapshot, and a snapshot without one restacks again', () => {
    const s = new WorkspaceStore(tmpDir());
    const a = s.create(input('ws_a'));
    const plain = s.snapshot('ws_a', 'before portrait');
    const b = s.put('ws_a', a.revision, input('ws_a', { portraitLayout: layoutOf([['p_b', 'p_a']], 'VERTICAL') }));
    const withPortrait = s.snapshot('ws_a', 'with portrait');
    expect(withPortrait.portraitLayout?.grid.orientation).toBe('VERTICAL');
    expect(s.restoreSnapshot(plain.id).portraitLayout).toBeUndefined();
    expect(s.restoreSnapshot(withPortrait.id).portraitLayout?.grid.orientation).toBe('VERTICAL');
    expect(b.revision).toBeGreaterThan(a.revision);
  });
});

describe('workspace windows and window presets in the shell preferences', () => {
  it('are accepted by the route’s schema, checked again, and kept across a restart', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    s.create(input('ws_a'));
    s.create(input('ws_b'));
    s.create(input('ws_c'));
    const place = { bounds: { x: -1440, y: -560, width: 1440, height: 2512 }, displayId: 3, maximized: true };
    const patch = prefsPatchSchema.parse({
      windows: [{ id: 'w1', workspaceId: 'ws_b', placement: place }, { id: 'w2', workspaceId: 'ws_b' }, { id: 'w3', workspaceId: 'ws_gone' }],
      presets: [{ id: 'wp_mission', name: 'Mission Control', main: { workspaceId: 'ws_a' }, windows: [{ workspaceId: 'ws_b', placement: place }, { workspaceId: 'ws_c' }], createdAt: iso(), updatedAt: iso() }],
    });
    const prefs = s.patchPrefs(patch);
    expect(prefs.windows).toEqual([{ id: 'w1', workspaceId: 'ws_b', placement: place }]);
    expect(prefs.presets?.map((p) => [p.name, p.main.workspaceId, p.windows.map((w) => w.workspaceId)])).toEqual([['Mission Control', 'ws_a', ['ws_b', 'ws_c']]]);
    const again = new WorkspaceStore(dir);
    expect(again.state.prefs.windows).toEqual(prefs.windows);
    expect(again.state.prefs.presets).toEqual(prefs.presets);
  });

  it('refuses a window list or a preset that is not one', () => {
    expect(prefsPatchSchema.safeParse({ windows: [{ id: 'NOT OK', workspaceId: 'ws_a' }] }).success).toBe(false);
    expect(prefsPatchSchema.safeParse({ windows: Array.from({ length: 7 }, (_, i) => ({ id: `w${i}`, workspaceId: 'ws_a' })) }).success).toBe(false);
    expect(prefsPatchSchema.safeParse({ presets: [{ id: 'wp_x', name: '', main: {}, windows: [], createdAt: iso(), updatedAt: iso() }] }).success).toBe(false);
  });

  it('drops a removed workspace’s window from the list but keeps the presets naming it', () => {
    const dir = tmpDir();
    const s = new WorkspaceStore(dir);
    s.create(input('ws_a'));
    s.create(input('ws_b'));
    s.patchPrefs(prefsPatchSchema.parse({ windows: [{ id: 'w1', workspaceId: 'ws_b' }], presets: [{ id: 'wp_one', name: 'One', main: { workspaceId: 'ws_a' }, windows: [{ workspaceId: 'ws_b' }], createdAt: iso(), updatedAt: iso() }] }));
    s.remove('ws_b');
    expect(s.state.prefs.windows).toEqual([]);
    expect(s.state.prefs.presets?.[0]?.windows).toEqual([{ workspaceId: 'ws_b' }]);
    // and a file edited by hand with a window for a workspace that is gone is read without it
    const file = JSON.parse(fs.readFileSync(s.file, 'utf8'));
    file.prefs.windows = [{ id: 'w9', workspaceId: 'ws_b' }, { id: 'w8', workspaceId: 'ws_a' }];
    fs.writeFileSync(s.file, JSON.stringify(file));
    expect(new WorkspaceStore(path.dirname(s.dir)).state.prefs.windows).toEqual([{ id: 'w8', workspaceId: 'ws_a' }]);
  });
});
