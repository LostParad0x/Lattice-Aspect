import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../store.js';
import { ensureKnownProjects, agenticOsSeed, type ProjectSeed } from '../seed.js';
import { isWithinRoot } from '../providers/common.js';
import { loadConfig } from '../config.js';
import { testConfig, tmpDir } from './helpers.js';
import { nowIso } from '../lib/ids.js';

describe('project registry', () => {
  it('applies each known project once, skips missing folders and never re-adds a deleted project', () => {
    const { config, root } = testConfig();
    const repo = path.join(root, 'proj');
    fs.mkdirSync(repo, { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const store = new Store(config.dataDir);
    const now = nowIso();
    const seeds: ProjectSeed[] = [
      { key: 'project:test', projectId: 'proj_test', rootPath: repo, build: () => ({ id: 'proj_test', name: 'Test', kind: 'code', description: '', rootPath: repo, vaultNotePath: '03 - Projects/Test.md', tags: [], archived: false, createdAt: now, updatedAt: now }) },
      { key: 'project:missing', projectId: 'proj_missing', rootPath: path.join(root, 'does-not-exist'), build: () => { throw new Error('must not build'); } },
    ];
    expect(ensureKnownProjects(store, config, seeds)).toEqual(['project:test']);
    expect(store.state.projects.map((p) => p.id)).toEqual(['proj_test']);
    expect(store.state.preferences.selectedProjectId).toBe('proj_test');
    // second start: nothing new; delete the project → still not re-added
    expect(ensureKnownProjects(store, config, seeds)).toEqual([]);
    store.mutate((s) => (s.projects = []));
    expect(ensureKnownProjects(new Store(config.dataDir), config, seeds)).toEqual([]);
    expect(store.state.seeded).toContain('project:test');
    expect(store.state.seeded).not.toContain('project:missing');
  });

  it('seeds identity only: a folder, its repository and the vault note', () => {
    const config = loadConfig({ dataDir: tmpDir() });
    const aos = agenticOsSeed(config, nowIso());
    expect(aos).toMatchObject({ id: 'proj_agentic_os', name: 'Agentic OS', rootPath: config.repoRoot, vaultNotePath: '03 - Projects/Agentic OS.md', archived: false });
    expect(Object.keys(aos).sort()).toEqual(['archived', 'createdAt', 'description', 'id', 'kind', 'name', 'repo', 'rootPath', 'tags', 'updatedAt', 'vaultNotePath']);
  });

  it('matches session folders by containment, not by prefix', () => {
    expect(isWithinRoot('C:\\dev\\project-b', 'C:\\Dev\\Project-B')).toBe(process.platform === 'win32');
    expect(isWithinRoot('C:\\Dev\\Project-B\\frontend', 'C:\\Dev\\Project-B')).toBe(true);
    expect(isWithinRoot('C:\\Dev\\Project-B-Assets', 'C:\\Dev\\Project-B')).toBe(false);
    expect(isWithinRoot(undefined, 'C:\\Dev\\Project-B')).toBe(false);
  });

});
