import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { Store, CURRENT_SCHEMA_VERSION } from '../store.js';
import { WorkspaceStore } from '../workspaces/store.js';
import { prefsPatchSchema, type PanelRecord } from '../../shared/workspaces.js';
import { preferencesUpdateSchema } from '../../shared/schemas.js';

/**
 * The previous four-view interface was removed on 2026-11-10 (the owner: "I'm fine removing it."). Files written while it
 * was there still say so: a workspaces file with `legacyShell: true` and a workspace.json with the old saved view
 * (`mode`). Both must load as before, with those keys dropped, so an upgrade opens the spatial workspace and never
 * treats the file as unusable.
 */

const iso = () => new Date().toISOString();
const rec = (id: string): PanelRecord => ({ id, type: 'notes', params: {}, context: { mode: 'follow' }, createdAt: iso() });
const layout = { grid: { root: { type: 'branch', data: [{ type: 'leaf', data: { id: 'g1', views: ['p_a'], activeView: 'p_a' }, size: 400 }], size: 800 }, width: 1200, height: 800, orientation: 'HORIZONTAL' }, panels: { p_a: { id: 'p_a', contentComponent: 'notes', title: 'p_a' } } };

describe('a workspaces file from before the previous interface was removed', () => {
  it('loads with legacyShell: true, keeps its workspaces and drops the key', () => {
    const dir = tmpDir();
    const first = new WorkspaceStore(dir);
    first.create({ id: 'ws_a', name: 'Daily', projectId: null, layout, panels: { p_a: rec('p_a') }, createdAt: iso() } as never);
    const raw = JSON.parse(fs.readFileSync(first.file, 'utf8'));
    raw.prefs = { ...raw.prefs, legacyShell: true };
    fs.writeFileSync(first.file, JSON.stringify(raw), 'utf8');

    const again = new WorkspaceStore(dir);
    expect(again.recovery).toBeUndefined();
    expect(again.readOnly).toBeUndefined();
    expect(again.get('ws_a')?.name).toBe('Daily');
    expect(again.state.prefs).not.toHaveProperty('legacyShell');
    expect(again.state.prefs.activeWorkspaceId).toBe('ws_a');
  });

  it('takes an older page\'s legacyShell in a prefs patch and keeps nothing of it', () => {
    const parsed = prefsPatchSchema.safeParse({ legacyShell: true, uiScale: 1.2 });
    expect(parsed.success).toBe(true);
    expect(parsed.data).not.toHaveProperty('legacyShell');
    const s = new WorkspaceStore(tmpDir());
    const prefs = s.patchPrefs(parsed.data!, 'desktop');
    expect(prefs).not.toHaveProperty('legacyShell');
    expect(prefs.uiScale).toBe(1.2);
    expect(JSON.parse(fs.readFileSync(s.file, 'utf8')).prefs).not.toHaveProperty('legacyShell');
  });
});

describe('a workspace.json with the previous interface\'s saved view', () => {
  it('loads a current file with mode, keeps the rest of the preferences and drops mode when it saves', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ schemaVersion: CURRENT_SCHEMA_VERSION, projects: [], preferences: { mode: 'canvas', reducedMotion: 'on', selectedProjectId: 'p1' } }), 'utf8');
    const s = new Store(dir);
    expect(s.state.preferences).not.toHaveProperty('mode');
    expect(s.state.preferences.reducedMotion).toBe('on');
    expect(s.state.preferences.selectedProjectId).toBe('p1');
    s.save();
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'workspace.json'), 'utf8')).preferences).not.toHaveProperty('mode');
  });

  it('migrates a schema-less file whose saved view was the old workspace mode', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ projects: [], preferences: { mode: 'workspace', legacyShell: true } }), 'utf8');
    const s = new Store(dir);
    expect(s.state.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(s.state.preferences).not.toHaveProperty('mode');
  });

  it('takes an older page\'s mode in a preferences patch and keeps nothing of it', () => {
    const parsed = preferencesUpdateSchema.safeParse({ mode: 'projects', reducedMotion: 'off' });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ reducedMotion: 'off' });
  });
});
