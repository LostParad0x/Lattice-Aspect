import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';
import { SwarmRecipeStore } from '../swarm/recipes.js';
import { SWARM_RECIPE_LIMITS, type SwarmRecipeInput } from '../../shared/swarm-recipes.js';

// Swarm recipes (2026-12-09, the Swarm redesign; server/swarm/recipes.ts): a saved team and its ground rules, data only.

const recipe = (name = 'Feature team'): SwarmRecipeInput => ({
  name,
  base: 'feature',
  coordinator: { role: 'coordinator', label: 'Coordinator', duty: 'Plans and hands out work.', source: { kind: 'new', provider: 'claude' } },
  teammates: [
    { role: 'builder', label: 'Builder 1', duty: 'Builds.', source: { kind: 'new', provider: 'codex' } },
    { role: 'reviewer', label: 'Reviewer', duty: 'Checks.', source: { kind: 'existing', agentId: 'agent_abc', title: 'My reviewer', provider: 'antigravity' } },
  ],
  rules: { preset: 'balanced', edit: true, helpers: true, maxAgents: 5, maxParallel: 3, hours: 2, checkInAfter: 20 },
});

describe('the Swarm recipe store', () => {
  it('saves, lists newest first, survives a restart and deletes', () => {
    const dir = path.join(tmpDir('aos-swarm-recipes-'), 'data');
    const a = new SwarmRecipeStore(dir);
    const first = a.save(recipe('First'));
    const second = a.save(recipe('Second'));
    expect(first.id).toMatch(/^rcp_/);
    expect(a.list().map((r) => r.name)).toEqual(['Second', 'First']);
    const file = path.join(dir, 'swarm', 'recipes.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(1);
    const b = new SwarmRecipeStore(dir);
    expect(b.list().map((r) => r.id)).toEqual([second.id, first.id]);
    b.remove(first.id);
    expect(new SwarmRecipeStore(dir).list().map((r) => r.id)).toEqual([second.id]);
  });

  it('refuses a recipe that does not match the schema, a second coordinator, and more than the cap', () => {
    const dir = path.join(tmpDir('aos-swarm-recipes-'), 'data');
    const s = new SwarmRecipeStore(dir);
    expect(() => s.save({ ...recipe(), rules: { ...recipe().rules, maxAgents: 201 } })).toThrow(/could not be saved/);
    expect(() => s.save({ ...recipe(), rules: { ...recipe().rules, maxParallel: 201 } })).toThrow(/could not be saved/);
    expect(() => s.save({ ...recipe(), teammates: [{ ...recipe().teammates[0]!, role: 'coordinator' }] })).toThrow(/could not be saved/);
    expect(() => s.save({ ...recipe(), coordinator: { ...recipe().coordinator, role: 'builder' } })).toThrow(/could not be saved/);
    expect(() => s.save({ ...recipe(), teammates: [{ ...recipe().teammates[0]!, source: { kind: 'new', provider: 'cursor' } }] } as unknown)).toThrow(/could not be saved/);
    expect(s.list()).toHaveLength(0);
    for (let i = 0; i < SWARM_RECIPE_LIMITS.recipes; i++) s.save(recipe(`R${i}`));
    expect(() => s.save(recipe('One too many'))).toThrow(/up to 50/);
    expect(s.list()).toHaveLength(SWARM_RECIPE_LIMITS.recipes);
  });

  it("holds a swarm as large as the engine's own cap: 200 agents, all at once (Nebula's review, 2026-12-10)", () => {
    expect(SWARM_RECIPE_LIMITS).toMatchObject({ agents: 200, teammates: 199, parallel: 200 });
    const s = new SwarmRecipeStore(path.join(tmpDir('aos-swarm-recipes-'), 'data'));
    const teammates = Array.from({ length: 199 }, (_, i) => ({ role: 'builder' as const, label: `Builder ${i + 1}`, duty: 'Builds.', source: { kind: 'new' as const, provider: 'codex' as const } }));
    const big = s.save({ ...recipe('Everyone'), teammates, rules: { ...recipe().rules, maxAgents: 200, maxParallel: 200 } });
    expect(big.teammates).toHaveLength(199);
    expect(() => s.save({ ...recipe('Too many'), teammates: [...teammates, teammates[0]!] })).toThrow(/could not be saved/);
  });

  it('leaves out a recipe it cannot read and reads an unreadable file as empty, without rewriting it', () => {
    const dir = path.join(tmpDir('aos-swarm-recipes-'), 'data');
    fs.mkdirSync(path.join(dir, 'swarm'), { recursive: true });
    const file = path.join(dir, 'swarm', 'recipes.json');
    const good = { ...recipe('Kept'), id: 'rcp_abcdef12', createdAt: '2026-12-09T10:00:00.000Z' };
    fs.writeFileSync(file, JSON.stringify({ version: 1, recipes: [good, { id: 'rcp_badbad12', name: '' }, { id: 'nope' }] }));
    expect(new SwarmRecipeStore(dir).list().map((r) => r.name)).toEqual(['Kept']);
    fs.writeFileSync(file, '{not json');
    const broken = new SwarmRecipeStore(dir);
    expect(broken.list()).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('{not json');
    // the first save sets the unreadable file aside instead of writing over it
    broken.save(recipe('After'));
    const aside = fs.readdirSync(path.join(dir, 'swarm')).filter((f) => f.startsWith('recipes.json.unreadable-'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, 'swarm', aside[0]!), 'utf8')).toBe('{not json');
  });

  it('reads a newer build’s file and never saves over it', () => {
    const dir = path.join(tmpDir('aos-swarm-recipes-'), 'data');
    fs.mkdirSync(path.join(dir, 'swarm'), { recursive: true });
    const file = path.join(dir, 'swarm', 'recipes.json');
    const body = JSON.stringify({ version: 2, recipes: [{ ...recipe('Newer'), id: 'rcp_abcdef12', createdAt: '2026-12-09T10:00:00.000Z' }] });
    fs.writeFileSync(file, body);
    const s = new SwarmRecipeStore(dir);
    expect(s.list().map((r) => r.name)).toEqual(['Newer']);
    expect(() => s.save(recipe('Mine'))).toThrow(/newer Lattice Aspect/);
    expect(() => s.remove('rcp_abcdef12')).toThrow(/newer Lattice Aspect/);
    expect(fs.readFileSync(file, 'utf8')).toBe(body);
  });
});

describe('Swarm recipes over HTTP', () => {
  it('saves, lists and deletes through the routes; a bad id is 404 and changes nothing', async () => {
    const t = testApp();
    const saved = await call(t.app, 'POST', '/api/swarm/recipes', recipe());
    expect(saved.status).toBe(200);
    expect(saved.json.recipe.name).toBe('Feature team');
    expect((await call(t.app, 'GET', '/api/swarm/recipes')).json.recipes).toHaveLength(1);
    expect((await call(t.app, 'POST', '/api/swarm/recipes/rcp_missing00/delete', {})).status).toBe(404);
    expect((await call(t.app, 'POST', '/api/swarm/recipes/..%2Fx/delete', {})).status).toBe(404);
    expect((await call(t.app, 'POST', `/api/swarm/recipes/${saved.json.recipe.id}/delete`, {})).json.recipes).toEqual([]);
    expect((await call(t.app, 'POST', '/api/swarm/recipes', { ...recipe(), extra: true })).status).toBe(400);
  });

  it('needs the page key for every recipe route, and a refused save writes nothing', async () => {
    const t = testApp();
    const file = path.join(t.config.dataDir, 'swarm', 'recipes.json');
    expect((await call(t.app, 'POST', '/api/swarm/recipes', recipe(), NO_PAGE_KEY)).status).toBe(403);
    expect((await call(t.app, 'GET', '/api/swarm/recipes', undefined, NO_PAGE_KEY)).status).toBe(403);
    expect((await call(t.app, 'POST', '/api/swarm/recipes/rcp_abcdef12/delete', {}, NO_PAGE_KEY)).status).toBe(403);
    expect(fs.existsSync(file)).toBe(false);
  });
});
