import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { appFor, call, ownerAct, testConfig } from './helpers.js';
import { canonicalManagedPath } from '../agents/managed/path-policy.js';
import { runLocalTool } from '../agents/managed/local-tools.js';
import { acpAnswer } from '../agents/managed/acp-turn.js';
import { pickerListing } from '../setup/picker.js';
import { folderState } from '../starters/routes.js';

function fixture(source = true, nestedBackups = false) {
  const { config, root } = testConfig();
  const appRoot = path.join(root, 'lattice');
  const dataDir = path.join(appRoot, 'data');
  const indexesDir = path.join(appRoot, 'indexes');
  for (const dir of [dataDir, indexesDir, path.join(appRoot, 'server'), path.join(appRoot, 'client', 'src')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(appRoot, '.gitignore'), 'data/\nindexes/\nnode_modules/\ndist/\n');
  fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'agentic-os' }));
  if (source) {
    fs.writeFileSync(path.join(appRoot, 'server', 'start.ts'), 'export {};\n');
    fs.writeFileSync(path.join(appRoot, 'client', 'src', 'main.tsx'), 'export {};\n');
    fs.writeFileSync(path.join(appRoot, 'fixture.test.cjs'), "require('node:test')('dependency resolves', () => require('fixture-dep'));\n");
    const module = path.join(appRoot, 'node_modules', 'fixture-dep');
    fs.mkdirSync(module, { recursive: true });
    fs.writeFileSync(path.join(module, 'index.js'), 'module.exports = true;\n');
  }
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd: appRoot, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } });
  git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-q', '-m', 'Fixture');
  Object.assign(config, { appRoot, repoRoot: appRoot, dataDir, indexesDir, roots: [appRoot], teams: { ...config.teams, worktreeRoot: path.join(root, 'worktrees') } });
  if (nestedBackups) config.paths = { ...config.paths!, backups: path.join(dataDir, 'backups') };
  const { ctx, app } = appFor(config);
  ctx.store.state.projects.push({ id: 'own-project', name: 'Lattice Aspect', rootPath: appRoot, archived: false } as never);
  const create = (isolated: boolean) => call(app, 'POST', '/api/managed/sessions', {
    idempotencyKey: isolated ? 'own-isolated-fixture' : 'own-direct-fixture',
    provider: 'claude', projectId: 'own-project', config: { model: 'fixture', policy: 'workspace', trustRuntime: true },
    ...(isolated ? { isolate: { team: 'own-test-team', handle: 'builder' } } : {}),
  }, ownerAct(ctx));
  return { root, appRoot, dataDir, indexesDir, ctx, app, create, git };
}

it('opens the source project on the normal create paths and resolves dependencies in its agent worktree', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.indexesDir, 'fixture-map.json'), '{}');
  f.git('add', '-f', 'indexes/fixture-map.json');
  const direct = await f.create(false);
  expect(direct.status, JSON.stringify(direct.json)).toBe(200);
  expect(direct.json.cwd).toBe(f.appRoot);
  const isolated = await f.create(true);
  expect(isolated.status, JSON.stringify(isolated.json)).toBe(200);
  expect(isolated.json.cwd).not.toBe(f.appRoot);
  expect(fs.existsSync(path.join(isolated.json.cwd, 'data'))).toBe(false);
  expect(fs.existsSync(path.join(isolated.json.cwd, 'indexes'))).toBe(false);
  expect(fs.realpathSync.native(path.join(isolated.json.cwd, 'node_modules'))).toBe(path.join(f.appRoot, 'node_modules'));
  expect(execFileSync(process.execPath, ['--test', 'fixture.test.cjs'], { cwd: isolated.json.cwd, encoding: 'utf8' })).toContain('pass 1');
  expect((await f.create(true)).json.cwd).toBe(isolated.json.cwd);
  const team = await call(f.app, 'POST', '/api/teams', { idempotencyKey: 'source-test-team', name: 'Source team', objective: '',
    projectId: 'own-project', isolation: 'worktree', participants: [{ sessionId: direct.json.id, handle: 'direct' }, { sessionId: isolated.json.id, handle: 'isolated' }] }, ownerAct(f.ctx));
  expect(team.status, JSON.stringify(team.json)).toBe(200);
}, 25_000);

it('offers the checkout in work locations, starters and Browse while keeping operational paths private', async () => {
  const f = fixture(true, true);
  const read = () => call(f.app, 'GET', '/api/managed/work-locations');
  expect((await read()).json.blocked).not.toHaveProperty('own-project');
  expect((await folderState(f.ctx, { folder: 'existing' }, f.appRoot)).state).toBe('files');
  const listing = await pickerListing(f.ctx.config, 'folder', f.appRoot, { drives: [path.parse(f.appRoot).root] });
  expect(listing.current).toBe(f.appRoot);
  const protectedRoots = [f.dataDir, f.indexesDir];
  expect(f.ctx.agents.managed!.workLocationProblem(f.dataDir)).toContain('overlaps protected');
  expect(f.ctx.agents.managed!.workLocationProblem(path.join(f.dataDir, 'backups'))).toContain('overlaps protected');
  expect(f.ctx.agents.managed!.workLocationProblem(f.root)).toContain('overlaps protected');
  expect(canonicalManagedPath(f.appRoot, 'server/start.ts', protectedRoots)).toBe(path.join(f.appRoot, 'server', 'start.ts'));
  expect(canonicalManagedPath(f.appRoot, 'dist/build.js', protectedRoots)).toBe(path.join(f.appRoot, 'dist', 'build.js'));
  expect(canonicalManagedPath(f.appRoot, 'data/page.key', protectedRoots)).toBeUndefined();
  expect(canonicalManagedPath(f.appRoot, 'indexes/map.json', protectedRoots)).toBeUndefined();
  const local = { root: f.appRoot, write: true, protectedRoots };
  const listed = runLocalTool(local, 'list_files', { path: '.', depth: 3 });
  expect(listed).toMatchObject({ ok: true, text: expect.stringContaining('server/start.ts') });
  expect(listed.text).not.toMatch(/data\/|indexes\//);
  expect(runLocalTool(local, 'read_file', { path: 'data/page.key' }).ok).toBe(false);
  const edit = { approvals: 'scoped', roots: [f.appRoot], kind: 'edit', protectedRoots, options: [] } as const;
  expect(acpAnswer({ ...edit, locations: [{ path: 'server/start.ts' }] }).answer).toBe('allow');
  expect(acpAnswer({ ...edit, locations: [{ path: 'data/page.key' }] }).answer).toBe('refuse');
  expect(f.ctx.worktrees!.destinationIssue(f.appRoot, 'data/config.json')).toContain('private data');
  expect(f.ctx.worktrees!.destinationIssue(f.appRoot, 'dist/build.js')).toBeUndefined();
}, 25_000);

it('keeps a packaged app protected and checks the project before creating an isolated worktree', async () => {
  const f = fixture(false);
  expect((await f.create(false)).status).toBe(403);
  expect((await f.create(true)).status).toBe(403);
  expect(f.git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
});
