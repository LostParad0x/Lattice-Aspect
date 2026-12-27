import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { z } from 'zod/v4';
import { testConfig, tmpDir } from './helpers.js';
import { Store } from '../store.js';
import { ProcessScope } from '../lib/process-scope.js';
import { FileService } from '../files/service.js';
import { createToolRegistry, type ToolCaller, type ToolRegistry } from '../tools/index.js';
import { NEVER_GRANTED, NO_EFFECTS, ToolError, defineTool, registryFrom, requiredClasses, type CallerKind, type ToolDecisionReason, type ToolSpec } from '../tools/registry.js';
import { projectTools, type ToolDeps } from '../tools/project.js';
import { plannedTools } from '../tools/planned.js';
import { operationIn, parseStatusV2 } from '../tools/git.js';
import { hostGit } from '../agents/managed/git-broker.js';
import { PERMISSION_CLASSES, type PermissionClass, type ToolResult } from '../../shared/platform.js';
import type { Project } from '../../shared/types.js';

const MARKER = 'MARKER-CONTENT-7f3a9c';
const SECRET = 'SECRET_TOKEN=do-not-leak-51d2';
const CLASSES = PERMISSION_CLASSES.map((c) => c.id);
const KINDS: CallerKind[] = ['user', 'managed-agent', 'mcp-client'];
const user = (granted: PermissionClass[] = ['read'], extra: Partial<ToolCaller> = {}): ToolCaller => ({ kind: 'user', id: 'local-ui', granted, ...extra });

/** Fixture git: hooks, fsmonitor, signing and line-ending conversion of the user's own configuration stay out of it. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=Tool Test', '-c', 'user.email=tools@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) } });
}
function write(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const strip = (r: ToolResult) => ({ ...r, startedAt: undefined, endedAt: undefined, toolId: undefined });

let root = '';
let dirs: Record<'alpha' | 'beta' | 'gamma' | 'sub' | 'delta', string>;
let store: Store;
let files: FileService;
let deps: ToolDeps;
let registry: ToolRegistry;
const gitAvailable = !!hostGit(process.env);

function project(id: string, rootPath: string | undefined, archived = false): Project {
  const now = new Date().toISOString();
  return { id, name: id, kind: 'code', description: '', ...(rootPath ? { rootPath } : {}), tags: [], archived, createdAt: now, updatedAt: now };
}

beforeAll(() => {
  const t = testConfig();
  root = t.root;
  const base = path.join(root, 'projects');
  dirs = { alpha: path.join(base, 'alpha'), beta: path.join(base, 'beta'), gamma: path.join(base, 'gamma'), sub: path.join(base, 'alpha', 'sub'), delta: path.join(base, 'delta') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });

  // alpha: a repository with one commit ahead of its upstream and every kind of change
  const a = dirs.alpha;
  git(a, 'init', '-q', '--template=');
  write(path.join(a, '.gitignore'), 'ignored/\n.env\n');
  write(path.join(a, 'tracked.txt'), 'one\n');
  write(path.join(a, 'stable.txt'), 'stable\n');
  write(path.join(a, 'rename-me.txt'), 'rename\n');
  write(path.join(a, 'delete-me.txt'), 'bye\n');
  write(path.join(a, 'sub', 'inside.txt'), 'inside\n');
  git(a, 'add', '-A');
  git(a, 'commit', '-q', '-m', 'first');
  git(a, 'branch', 'base');
  write(path.join(a, 'second.txt'), 'second\n');
  git(a, 'add', '-A');
  git(a, 'commit', '-q', '-m', 'second');
  git(a, 'branch', '-q', '--set-upstream-to=base');
  write(path.join(a, 'tracked.txt'), 'one\ntwo\n');
  git(a, 'mv', 'rename-me.txt', 'renamed.txt');
  git(a, 'rm', '-q', 'delete-me.txt');
  write(path.join(a, 'staged-new.txt'), 'new\n');
  git(a, 'add', 'staged-new.txt');
  write(path.join(a, 'staged-new.txt'), 'new\nagain\n');
  write(path.join(a, 'untracked.txt'), 'untracked\n');
  write(path.join(a, 'newdir', 'a.txt'), 'a\n');
  write(path.join(a, 'ignored', 'x.txt'), 'ignored\n');
  write(path.join(a, '.env'), `${SECRET}\n`);

  // beta: a plain folder for the file tools; gamma: another project its junction points into
  const b = dirs.beta;
  write(path.join(b, 'readme.md'), `hello\r\nworld ${MARKER}\r\n`);
  write(path.join(b, 'data.bin'), Buffer.from([0, 1, 2, 3, 0, 255, 0, 7]));
  write(path.join(b, 'pic.png'), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]));
  write(path.join(b, 'long.txt'), 'x'.repeat(150_000));
  write(path.join(b, 'emoji.txt'), `${'a'.repeat(9)}😀tail`);
  write(path.join(b, '.env'), `${SECRET}\n`);
  write(path.join(b, '.git', 'config'), '[core]\n');
  write(path.join(b, 'folder', 'inner.txt'), 'inner\n');
  for (let i = 0; i < 30; i++) write(path.join(b, 'many', `f${String(i).padStart(2, '0')}.txt`), String(i));
  write(path.join(dirs.gamma, 'gamma-secret.txt'), `${SECRET} gamma\n`);
  fs.symlinkSync(dirs.gamma, path.join(b, 'to-gamma'), 'junction');

  store = new Store(t.config.dataDir);
  store.mutate((s) => {
    s.projects.push(project('proj_alpha', dirs.alpha), project('proj_beta', dirs.beta), project('proj_gamma', dirs.gamma), project('proj_sub', dirs.sub), project('proj_delta', dirs.delta), project('proj_archived', dirs.gamma, true), project('proj_rootless', undefined));
  });
  files = new FileService({ config: t.config, store });
  deps = { files, projects: () => store.state.projects, git: () => hostGit(process.env) };
  registry = createToolRegistry({ files, projects: () => store.state.projects });
}, 60_000);

// ---------------------------------------------------------------- the catalog

describe('tool catalog', () => {
  it('is a consistent map: every category, stable ids, schemas from the validators, a reason for everything not invocable', () => {
    const cat = registry.catalog();
    expect(cat.permissionClasses).toBe(PERMISSION_CLASSES);
    expect(new Set(cat.tools.map((t) => t.category))).toEqual(new Set(['filesystem', 'code', 'terminal', 'git', 'remote', 'computer', 'mcp', 'workflow']));
    expect(new Set(cat.tools.map((t) => t.id)).size).toBe(cat.tools.length);
    for (const t of cat.tools) {
      expect(t.id).toMatch(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/);
      expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(typeof t.outputSchema).toBe('object');
      expect(t.audit).toBe(t.permission === 'read' ? 'observation' : 'action');
      if (t.availability.state !== 'available') expect(t.availability.reason).toBeTruthy();
      if (t.approval === 'blocked' || NEVER_GRANTED.includes(t.permission)) expect(t.availability.state).not.toBe('available');
    }
    const available = cat.tools.filter((t) => t.availability.state === 'available').map((t) => t.id).sort();
    expect(available).toEqual(gitAvailable ? ['files.list', 'files.read', 'git.status'] : ['files.list', 'files.read']);
    for (const id of available) expect(cat.tools.find((t) => t.id === id)).toMatchObject({ permission: 'read', approval: 'none', audit: 'observation', providers: ['user'], environment: 'service' });
    expect(JSON.parse(JSON.stringify(cat)).tools).toHaveLength(cat.tools.length);
  });

  it('gives each tool the most consequential class its effects need, and keeps starting a process apart from what the process may reach', () => {
    const specs = [...projectTools(deps), ...plannedTools()];
    for (const s of specs) expect(requiredClasses(s).at(-1)).toBe(s.permission);
    const need = (id: string) => requiredClasses(specs.find((s) => s.id === id)!);
    expect(need('git.status')).toEqual(['read']);
    expect(need('files.write')).toEqual(['local-write']);
    expect(need('terminal.powershell')).toEqual(['read', 'local-exec']);
    expect(need('remote.ssh.exec')).toEqual(['remote-exec']);
    expect(need('git.push')).toEqual(['read', 'provider-write']);
    expect(need('files.delete')).toEqual(['local-write', 'destructive']);
    expect(need('computer.control')).toEqual(['read', 'local-write', 'local-exec', 'provider-write', 'production', 'destructive']);
    const ps = registry.catalog().tools.find((t) => t.id === 'terminal.powershell')!;
    expect((ps.inputSchema as any).properties.access.properties.files.enum).toEqual(['project-read', 'project-write']);
    expect((ps.inputSchema as any).properties.access.properties.network.enum).toEqual(['off', 'granted']);
  });

  it('reports git.status as unavailable, with the reason, where git is missing', () => {
    const noGit = createToolRegistry({ files, projects: () => store.state.projects, git: () => undefined });
    expect(noGit.catalog().tools.find((t) => t.id === 'git.status')!.availability).toEqual({ state: 'unavailable', reason: expect.stringMatching(/git\.exe/) });
    expect(noGit.authorize(user(), 'git.status')).toEqual({ allowed: false, reason: 'not-invocable' });
  });

  it('refuses a catalog that contradicts itself', () => {
    const base = { name: 'x', description: 'x', category: 'workflow' as const, input: z.object({}).strict(), output: z.object({}).strict(), environment: 'service' as const, providers: 'any' as const, approval: 'none' as const, timeoutMs: 100, cancellable: false, availability: () => ({ state: 'available' as const }) };
    const ok = defineTool({ ...base, id: 'test.ok', permission: 'read', audit: 'observation', effects: { ...NO_EFFECTS, readsFiles: true }, run: () => ({}) });
    expect(() => registryFrom([ok])).not.toThrow();
    expect(() => registryFrom([ok, ok])).toThrow(/twice/);
    expect(() => registryFrom([defineTool({ ...base, id: 'Bad Id', permission: 'read', audit: 'observation', effects: NO_EFFECTS })])).toThrow(/dotted/);
    expect(() => registryFrom([defineTool({ ...base, id: 'test.sneaky', permission: 'read', audit: 'observation', effects: { ...NO_EFFECTS, writesFiles: true } })])).toThrow(/local-write/);
    expect(() => registryFrom([defineTool({ ...base, id: 'test.blocked', permission: 'read', audit: 'observation', approval: 'blocked', effects: NO_EFFECTS, run: () => ({}) })])).toThrow(/no implementation/);
    expect(() => registryFrom([defineTool({ ...base, id: 'test.shell', permission: 'local-exec', audit: 'action', effects: { ...NO_EFFECTS, process: 'caller-command' }, run: () => ({}) })])).toThrow(/no implementation/);
    expect(() => registryFrom([defineTool({ ...base, id: 'test.net', permission: 'read', audit: 'observation', effects: { ...NO_EFFECTS, network: 'any' }, run: () => ({}) })])).toThrow(/no implementation/);
    expect(() => registryFrom([defineTool({ ...base, id: 'test.audit', permission: 'local-write', audit: 'observation', effects: { ...NO_EFFECTS, writesFiles: true } })])).toThrow(/observations/);
  });
});

// ---------------------------------------------------------------- authorization

describe('tool authorization', () => {
  it('allows exactly the read tools for the local user holding read, across every class, caller kind and tool', () => {
    const specs = new Map([...projectTools(deps), ...plannedTools()].map((s) => [s.id, s]));
    const expected = (s: ToolSpec, kind: CallerKind, granted: PermissionClass[]): ToolDecisionReason => {
      const need = requiredClasses(s);
      if (!(s.providers === 'any' || s.providers.includes(kind)) || !need.every((c) => granted.includes(c) && !NEVER_GRANTED.includes(c))) return 'denied';
      if (s.availability().state !== 'available' || s.approval === 'blocked') return 'not-invocable';
      return s.approval === 'per-call' ? 'approval-required' : 'allowed';
    };
    const allowed: string[] = [];
    for (const t of registry.catalog().tools) {
      for (const kind of KINDS) {
        for (const cls of CLASSES) {
          const d = registry.authorize({ kind, id: 'matrix', granted: [cls] }, t.id);
          expect(d.reason, `${t.id} for ${kind} holding ${cls}`).toBe(expected(specs.get(t.id)!, kind, [cls]));
          expect(d.allowed).toBe(d.reason === 'allowed');
          if (d.allowed) allowed.push(`${kind}:${cls}:${t.id}`);
        }
        const all = registry.authorize({ kind, id: 'matrix', granted: [...CLASSES] }, t.id);
        expect(all.reason, `${t.id} for ${kind} holding everything`).toBe(expected(specs.get(t.id)!, kind, CLASSES));
      }
    }
    expect(allowed.sort()).toEqual((gitAvailable ? ['files.list', 'files.read', 'git.status'] : ['files.list', 'files.read']).map((id) => `user:read:${id}`));
  });

  it('never lets one class stand in for another', async () => {
    const everythingButRead = CLASSES.filter((c) => c !== 'read');
    for (const id of ['files.read', 'files.list', 'git.status']) expect(registry.authorize(user(everythingButRead), id)).toEqual({ allowed: false, reason: 'denied' });
    const r = await registry.invoke('files.read', { projectId: 'proj_beta', path: 'readme.md' }, user(everythingButRead));
    expect(r).toMatchObject({ status: 'denied', error: { code: 'DENIED' } });
    expect(r.data).toBeUndefined();
  });

  it('never grants production or destructive, whatever the caller lists', async () => {
    const everything = user([...CLASSES]);
    for (const t of registry.catalog().tools.filter((x) => NEVER_GRANTED.includes(x.permission))) {
      expect(registry.authorize(everything, t.id)).toEqual({ allowed: false, reason: 'denied' });
      expect((await registry.invoke(t.id, {}, everything)).status).toBe('denied');
    }
    expect(registry.catalog().tools.filter((x) => NEVER_GRANTED.includes(x.permission)).map((x) => x.id).sort()).toEqual(['browser.control', 'computer.control', 'files.delete']);
  });

  it('answers an unknown tool exactly as a forbidden one, so a caller cannot enumerate tools', async () => {
    const unknown = await registry.invoke('files.nuke', { projectId: 'proj_beta' }, user());
    const notGranted = await registry.invoke('files.write', { projectId: 'proj_beta', path: 'x.txt', text: 'x', baseVersion: null }, user());
    const notOffered = await registry.invoke('files.read', { projectId: 'proj_beta', path: 'readme.md' }, { kind: 'managed-agent', id: 'agent-1', granted: ['read'] });
    const neverGranted = await registry.invoke('files.delete', { projectId: 'proj_beta', path: 'readme.md' }, user([...CLASSES]));
    const malformed = await registry.invoke('files.read', { projectId: 'proj_beta', path: 'readme.md' }, { kind: 'root', id: 'x', granted: ['read'] } as unknown as ToolCaller);
    const nonString = await registry.invoke(42 as unknown as string, {}, user());
    for (const r of [notGranted, notOffered, neverGranted, malformed, nonString]) expect(strip(r)).toEqual(strip(unknown));
    expect(strip(unknown)).toMatchObject({ status: 'denied', error: { code: 'DENIED', message: 'This tool is not available to this caller.' }, trust: 'untrusted-data', audit: 'observation' });
    for (const id of ['files.nuke', 'files.write', '__proto__', 'constructor']) expect(registry.authorize(user(), id)).toEqual({ allowed: false, reason: 'denied' });
    expect(registry.authorize({ kind: 'managed-agent', id: 'agent-1', granted: ['read'] }, 'files.read')).toEqual({ allowed: false, reason: 'denied' });
    expect(fs.existsSync(path.join(dirs.beta, 'x.txt'))).toBe(false);
  });

  it('refuses schema-only and unavailable tools for a caller that holds their classes, and runs nothing', async () => {
    const writer = user(['read', 'local-write']);
    expect(registry.authorize(writer, 'files.write')).toEqual({ allowed: false, reason: 'not-invocable' });
    const r = await registry.invoke('files.write', { projectId: 'proj_beta', path: 'made.txt', text: 'made', baseVersion: null }, writer);
    expect(r).toMatchObject({ status: 'unavailable', error: { code: 'NOT_INVOCABLE' }, audit: 'action' });
    expect(fs.existsSync(path.join(dirs.beta, 'made.txt'))).toBe(false);
    expect(registry.authorize(user(['read', 'local-exec']), 'terminal.powershell')).toEqual({ allowed: false, reason: 'not-invocable' });
    expect(registry.authorize(user(['read']), 'code.symbols')).toEqual({ allowed: false, reason: 'not-invocable' });
    expect(registry.authorize(user(['remote-exec']), 'remote.ssh.exec')).toEqual({ allowed: false, reason: 'not-invocable' });
  });

  it('refuses a per-call tool, since this registry takes no approvals, without running it', async () => {
    let ran = false;
    const reg = registryFrom([defineTool({ id: 'test.ask', name: 'Ask', description: 'x', category: 'workflow', input: z.object({}).strict(), output: z.object({}).strict(), environment: 'service', providers: 'any', permission: 'read', approval: 'per-call', timeoutMs: 1000, cancellable: false, audit: 'observation', effects: { ...NO_EFFECTS, readsFiles: true }, availability: () => ({ state: 'available' }), run: () => { ran = true; return {}; } })]);
    expect(reg.authorize(user(), 'test.ask')).toEqual({ allowed: false, reason: 'approval-required' });
    expect(await reg.invoke('test.ask', {}, user())).toMatchObject({ status: 'denied', error: { code: 'APPROVAL_REQUIRED' } });
    expect(ran).toBe(false);
  });
});

// ---------------------------------------------------------------- input and paths

describe('tool input and paths', () => {
  it('validates input before any work', async () => {
    const cases: unknown[] = [
      {},
      { projectId: 'proj_beta' },
      { projectId: 'proj_beta', path: 'readme.md', extra: true },
      { projectId: 'proj:beta', path: 'readme.md' },
      { projectId: 'proj_beta', path: 7 },
      { projectId: 'proj_beta', path: 'readme.md', maxChars: 0 },
      { projectId: 'proj_beta', path: 'readme.md', maxChars: 1e9 },
      'readme.md',
      null,
    ];
    for (const input of cases) {
      const r = await registry.invoke('files.read', input, user());
      expect(r.status, JSON.stringify(input)).toBe('invalid');
      expect(r.error!.code).toBe('INVALID_INPUT');
      expect(r.data).toBeUndefined();
    }
    if (gitAvailable) expect((await registry.invoke('git.status', { projectId: 'proj_alpha', limit: 5000 }, user())).status).toBe('invalid');
  });

  it('refuses absolute paths, "..", drive and stream names, links out of the project and another project’s files', async () => {
    const read = (p: string, projectId = 'proj_beta') => registry.invoke('files.read', { projectId, path: p }, user());
    for (const p of [dirs.gamma + '\\gamma-secret.txt', 'C:\\Windows\\win.ini', 'C:/Windows/win.ini', '/etc/hosts', '\\\\server\\share\\x.txt', '..\\gamma\\gamma-secret.txt', '../gamma/gamma-secret.txt', 'folder/../../gamma/gamma-secret.txt', 'readme.md:stream', 'readme.md\u0000']) {
      const r = await read(p);
      expect(r.status, p).toBe('invalid');
      expect(JSON.stringify(r)).not.toContain('gamma-secret');
    }
    // a junction inside beta that leads into gamma (also a project) is not a way into gamma
    expect(await read('to-gamma/gamma-secret.txt')).toMatchObject({ status: 'denied', error: { code: 'PATH_OUT_OF_SCOPE' } });
    expect(await registry.invoke('files.list', { projectId: 'proj_beta', path: 'to-gamma' }, user())).toMatchObject({ status: 'denied', error: { code: 'PATH_OUT_OF_SCOPE' } });
    for (const p of ['.env', '.git/config', 'folder/../.env', 'CON', 'readme.md.']) {
      const r = await read(p);
      expect(['denied', 'invalid'], p).toContain(r.status);
      expect(JSON.stringify(r)).not.toContain(SECRET);
    }
    expect(await read('.env')).toMatchObject({ status: 'denied', error: { code: 'PATH_BLOCKED' } });
    expect(await read('.git/config')).toMatchObject({ status: 'denied', error: { code: 'PATH_BLOCKED' } });
  });

  it('gives an unknown, archived, rootless or out-of-scope project one and the same answer', async () => {
    const scoped = user(['read'], { id: 'scoped-ui', projects: ['proj_beta'] });
    const inScope = await registry.invoke('files.read', { projectId: 'proj_beta', path: 'readme.md' }, scoped);
    expect(inScope.status).toBe('ok');
    const otherProject = await registry.invoke('files.read', { projectId: 'proj_gamma', path: 'gamma-secret.txt' }, scoped);
    expect(otherProject).toMatchObject({ status: 'denied', error: { code: 'PROJECT_UNAVAILABLE' } });
    const variants = [
      await registry.invoke('files.read', { projectId: 'proj_nope', path: 'gamma-secret.txt' }, scoped),
      await registry.invoke('files.read', { projectId: 'proj_nope', path: 'gamma-secret.txt' }, user()),
      await registry.invoke('files.read', { projectId: 'proj_archived', path: 'gamma-secret.txt' }, user()),
      await registry.invoke('files.read', { projectId: 'proj_rootless', path: 'gamma-secret.txt' }, user()),
      await registry.invoke('files.read', { projectId: 'proj_gamma', path: 'gamma-secret.txt' }, user(['read'], { projects: 'proj_gamma' as unknown as string[] })),
    ];
    for (const r of variants) expect(strip(r)).toEqual(strip(otherProject));
    if (gitAvailable) expect(strip(await registry.invoke('git.status', { projectId: 'proj_gamma' }, scoped))).toEqual({ ...strip(otherProject), audit: 'observation' });
  });
});

// ---------------------------------------------------------------- files.list and files.read

describe('files.list', () => {
  it('lists a project folder, folders first, with blocked entries named but closed', async () => {
    const r = await registry.invoke('files.list', { projectId: 'proj_beta' }, user());
    expect(r).toMatchObject({ status: 'ok', trust: 'untrusted-data', audit: 'observation' });
    const data = r.data as { path: string; entries: Array<{ name: string; kind: string; blocked?: string }>; truncated: boolean };
    expect(data.path).toBe('');
    const kinds = data.entries.map((e) => e.kind);
    expect(kinds.lastIndexOf('dir')).toBeLessThan(kinds.findIndex((k) => k !== 'dir'));
    expect(data.entries.filter((e) => e.kind === 'dir').map((e) => e.name).sort()).toEqual(['.git', 'folder', 'many', 'to-gamma']);
    expect(data.entries.find((e) => e.name === '.env')).toMatchObject({ blocked: expect.stringMatching(/credentials/) });
    expect(data.entries.find((e) => e.name === '.git')).toMatchObject({ blocked: 'Git internals' });
    expect(data.entries.find((e) => e.name === 'to-gamma')).toMatchObject({ blocked: expect.any(String) });
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(JSON.stringify(r).toLowerCase()).not.toContain(dirs.beta.toLowerCase().replace(/\\/g, '\\\\'));
  });

  it('caps the entries it returns and says so', async () => {
    const r = await registry.invoke('files.list', { projectId: 'proj_beta', path: 'many', limit: 10 }, user());
    expect(r.status).toBe('ok');
    const data = r.data as { path: string; entries: unknown[]; truncated: boolean };
    expect(data).toMatchObject({ path: 'many', truncated: true });
    expect(data.entries).toHaveLength(10);
    expect(await registry.invoke('files.list', { projectId: 'proj_beta', path: 'nowhere' }, user())).toMatchObject({ status: 'error', error: { code: 'NOT_FOUND' } });
    expect(await registry.invoke('files.list', { projectId: 'proj_beta', path: 'readme.md' }, user())).toMatchObject({ status: 'error' });
  });
});

describe('files.read', () => {
  it('reads text with its encoding, line endings and version', async () => {
    const r = await registry.invoke('files.read', { projectId: 'proj_beta', path: 'readme.md' }, user());
    expect(r.status).toBe('ok');
    const bytes = fs.readFileSync(path.join(dirs.beta, 'readme.md'));
    expect(r.data).toEqual({ kind: 'text', projectId: 'proj_beta', path: 'readme.md', text: `hello\nworld ${MARKER}\n`, truncated: false, chars: bytes.length - 2, size: bytes.length, encoding: 'utf-8', eol: 'crlf', mixedEol: false, version: expect.stringMatching(/^[0-9a-f]{64}$/), mtimeMs: expect.any(Number) });
    const inner = await registry.invoke('files.read', { projectId: 'proj_beta', path: 'folder\\inner.txt' }, user());
    expect(inner.data).toMatchObject({ kind: 'text', path: 'folder/inner.txt', text: 'inner\n' });
  });

  it('reports binary files as binary and never returns their bytes', async () => {
    expect((await registry.invoke('files.read', { projectId: 'proj_beta', path: 'data.bin' }, user())).data).toEqual({ kind: 'binary', projectId: 'proj_beta', path: 'data.bin', size: 8, media: false });
    expect((await registry.invoke('files.read', { projectId: 'proj_beta', path: 'pic.png' }, user())).data).toEqual({ kind: 'binary', projectId: 'proj_beta', path: 'pic.png', size: 40, media: true });
  });

  it('bounds what it returns: maxChars, surrogate pairs, files over 4 MB and the registry’s output limit', async () => {
    const long = await registry.invoke('files.read', { projectId: 'proj_beta', path: 'long.txt' }, user());
    expect(long.data).toMatchObject({ kind: 'text', truncated: true, chars: 150_000 });
    expect((long.data as { text: string }).text).toHaveLength(100_000);
    const short = await registry.invoke('files.read', { projectId: 'proj_beta', path: 'long.txt', maxChars: 10 }, user());
    expect(short.data).toMatchObject({ text: 'xxxxxxxxxx', truncated: true });
    const emoji = await registry.invoke('files.read', { projectId: 'proj_beta', path: 'emoji.txt', maxChars: 10 }, user());
    expect((emoji.data as { text: string }).text).toBe('a'.repeat(9));
    write(path.join(dirs.beta, 'huge.txt'), Buffer.alloc(4 * 1024 * 1024 + 1, 0x61));
    expect((await registry.invoke('files.read', { projectId: 'proj_beta', path: 'huge.txt' }, user())).data).toEqual({ kind: 'too-large', projectId: 'proj_beta', path: 'huge.txt', size: 4 * 1024 * 1024 + 1, limit: 4 * 1024 * 1024 });
    const tight = registryFrom(projectTools(deps), { limits: { outputBytes: 1000 } });
    const r = await tight.invoke('files.read', { projectId: 'proj_beta', path: 'long.txt', maxChars: 5000 }, user());
    expect(r).toMatchObject({ status: 'error', error: { code: 'OUTPUT_TOO_LARGE' } });
    expect(r.data).toBeUndefined();
  });

  it('says what is missing or not a file', async () => {
    expect(await registry.invoke('files.read', { projectId: 'proj_beta', path: 'missing.txt' }, user())).toMatchObject({ status: 'error', error: { code: 'NOT_FOUND' } });
    expect(await registry.invoke('files.read', { projectId: 'proj_beta', path: 'folder' }, user())).toMatchObject({ status: 'invalid', error: { code: 'NOT_A_FILE' } });
  });
});

// ---------------------------------------------------------------- git.status

describe.runIf(gitAvailable)('git.status', () => {
  it('reports branch, HEAD, upstream with ahead and behind, and every kind of change', async () => {
    const r = await registry.invoke('git.status', { projectId: 'proj_alpha' }, user());
    expect(r).toMatchObject({ status: 'ok', trust: 'untrusted-data', audit: 'observation' });
    const head = git(dirs.alpha, 'rev-parse', 'HEAD').trim();
    const data = r.data as any;
    expect(data).toMatchObject({ projectId: 'proj_alpha', branch: 'main', detached: false, head, upstream: 'base', ahead: 1, behind: 0, operation: null, clean: false, filesTruncated: false });
    expect(data.counts).toEqual({ staged: 3, unstaged: 2, untracked: 2, conflicted: 0, total: 6 });
    const byPath = Object.fromEntries((data.files as Array<{ path: string }>).map((f) => [f.path, f]));
    expect(byPath['tracked.txt']).toEqual({ path: 'tracked.txt', status: '.M', kind: 'modified', staged: false, unstaged: true });
    expect(byPath['renamed.txt']).toEqual({ path: 'renamed.txt', status: 'R.', kind: 'renamed', staged: true, unstaged: false, from: 'rename-me.txt' });
    expect(byPath['delete-me.txt']).toMatchObject({ status: 'D.', kind: 'deleted', staged: true });
    expect(byPath['staged-new.txt']).toMatchObject({ status: 'AM', kind: 'added', staged: true, unstaged: true });
    expect(byPath['untracked.txt']).toMatchObject({ status: '??', kind: 'untracked' });
    expect(byPath['newdir/']).toMatchObject({ kind: 'untracked' });
    // ignored files and the ignored credentials file are not listed; no absolute path is returned
    const text = JSON.stringify(r);
    expect(text).not.toContain('ignored/');
    expect(text).not.toContain('.env');
    expect(text.toLowerCase()).not.toContain(dirs.alpha.toLowerCase().replace(/\\/g, '\\\\'));
    expect(text.toLowerCase()).not.toContain(dirs.alpha.toLowerCase().replace(/\\/g, '/'));
  });

  it('caps the listed files while the counts cover all of them', async () => {
    const r = await registry.invoke('git.status', { projectId: 'proj_alpha', limit: 2 }, user());
    expect(r.data).toMatchObject({ filesTruncated: true, counts: { total: 6 } });
    expect((r.data as { files: unknown[] }).files).toHaveLength(2);
  });

  it('writes nothing: the index is not refreshed even when a file’s timestamp changed', async () => {
    const stable = path.join(dirs.alpha, 'stable.txt');
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(stable, later, later);
    const index = path.join(dirs.alpha, '.git', 'index');
    const before = { bytes: fs.readFileSync(index), mtimeMs: fs.statSync(index).mtimeMs };
    const r = await registry.invoke('git.status', { projectId: 'proj_alpha' }, user());
    expect(r.status).toBe('ok');
    expect((r.data as { files: Array<{ path: string }> }).files.map((f) => f.path)).not.toContain('stable.txt');
    expect(fs.readFileSync(index).equals(before.bytes)).toBe(true);
    expect(fs.statSync(index).mtimeMs).toBe(before.mtimeMs);
    expect(fs.existsSync(path.join(dirs.alpha, '.git', 'index.lock'))).toBe(false);
  });

  it('never runs the repository’s fsmonitor hook', async () => {
    const d = dirs.delta;
    git(d, 'init', '-q', '--template=');
    write(path.join(d, 'a.txt'), 'a\n');
    git(d, 'add', '-A');
    git(d, 'commit', '-q', '-m', 'first');
    const hook = path.join(root, 'fsmonitor-hook');
    write(hook, '#!/bin/sh\necho ran > fsmonitor-ran.marker\nexit 1\n');
    git(d, 'config', 'core.fsmonitor', hook.replace(/\\/g, '/'));
    const marker = path.join(d, 'fsmonitor-ran.marker');
    // Pin this fixture's hook for the positive control even when the parent
    // process passed core.fsmonitor=false. The app still gets its normal input.
    execFileSync('git', ['-c', 'core.fsmonitor=' + hook.replace(/\\/g, '/'), '--no-optional-locks', 'status', '--porcelain=v2'], { cwd: d, windowsHide: true, env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(d) } });
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker);
    const r = await registry.invoke('git.status', { projectId: 'proj_delta' }, user());
    expect(r.status).toBe('ok');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('reads only an exact repository root: not a plain folder, not a folder inside a repository', async () => {
    expect(await registry.invoke('git.status', { projectId: 'proj_gamma' }, user())).toMatchObject({ status: 'error', error: { code: 'NOT_A_REPOSITORY' } });
    expect(await registry.invoke('git.status', { projectId: 'proj_sub' }, user())).toMatchObject({ status: 'error', error: { code: 'NOT_A_REPOSITORY' } });
  });

  it('stops git when the caller cancels, and starts nothing for a call cancelled before it began', async () => {
    const ac = new AbortController();
    const pending = registry.invoke('git.status', { projectId: 'proj_alpha' }, user(), ac.signal);
    ac.abort();
    expect(await pending).toMatchObject({ status: 'cancelled', error: { code: 'CANCELLED' } });
    const done = new AbortController();
    done.abort();
    expect(await registry.invoke('git.status', { projectId: 'proj_alpha' }, user(), done.signal)).toMatchObject({ status: 'cancelled' });
  });

  it('belongs to the service’s process scope: nothing starts once Quit began, and Quit ends a running git', async () => {
    const sealed = new ProcessScope();
    sealed.seal();
    expect(await sealed.run(() => registry.invoke('git.status', { projectId: 'proj_alpha' }, user()))).toMatchObject({ status: 'unavailable', error: { code: 'SHUTTING_DOWN' } });
    const scope = new ProcessScope();
    const pending = scope.run(() => registry.invoke('git.status', { projectId: 'proj_alpha' }, user()));
    const children = (scope as unknown as { children: Map<unknown, unknown> }).children;
    const t0 = Date.now();
    while (!children.size && Date.now() - t0 < 5000) await new Promise((resolve) => setImmediate(resolve));
    expect(children.size).toBe(1);
    await scope.stop();
    const r = await pending;
    expect(r.status).not.toBe('ok');
    expect(['GIT_STOPPED', 'SHUTTING_DOWN']).toContain(r.error?.code);
    expect(children.size).toBe(0);
  });
});

describe('git status parsing', () => {
  const h = 'a'.repeat(40);
  it('reads porcelain v2 records, including spaces in paths, renames, conflicts and submodules', () => {
    const out = [`# branch.oid ${h}`, '# branch.head (detached)', `1 .M SC.. 160000 160000 160000 ${h} ${h} mods/sub`, `2 R. N... 100644 100644 100644 ${h} ${h} R100 new name.txt`, 'old name.txt', `u UU N... 100644 100644 100644 100644 ${h} ${h} ${h} con flict.txt`, '? un tracked.txt', '! ignored.txt', 'x weird', '1 broken', ''].join('\0');
    const s = parseStatusV2(out, 10);
    expect(s).toMatchObject({ head: h, detached: true, branch: null, upstream: null, ahead: null, behind: null, counts: { staged: 1, unstaged: 1, untracked: 1, conflicted: 1, total: 4 }, filesTruncated: false });
    expect(s.files).toEqual([
      { path: 'mods/sub', status: '.M', kind: 'modified', staged: false, unstaged: true, submodule: true },
      { path: 'new name.txt', status: 'R.', kind: 'renamed', staged: true, unstaged: false, from: 'old name.txt' },
      { path: 'con flict.txt', status: 'UU', kind: 'conflicted', staged: false, unstaged: false },
      { path: 'un tracked.txt', status: '??', kind: 'untracked', staged: false, unstaged: false },
    ]);
  });

  it('knows an unborn branch and a branch with an upstream', () => {
    expect(parseStatusV2(['# branch.oid (initial)', '# branch.head main', '? a.txt', ''].join('\0'), 10)).toMatchObject({ head: null, branch: 'main', detached: false, counts: { total: 1, untracked: 1 } });
    expect(parseStatusV2([`# branch.oid ${h}`, '# branch.head feature/x', '# branch.upstream origin/feature/x', '# branch.ab +3 -12', ''].join('\0'), 10)).toMatchObject({ branch: 'feature/x', upstream: 'origin/feature/x', ahead: 3, behind: 12, counts: { total: 0 } });
  });

  it('finds an operation in progress from the git directory', () => {
    const g = tmpDir('aos-tools-gitdir-');
    expect(operationIn(g)).toBeNull();
    write(path.join(g, 'MERGE_HEAD'), h);
    expect(operationIn(g)).toBe('merge');
    fs.rmSync(path.join(g, 'MERGE_HEAD'));
    fs.mkdirSync(path.join(g, 'rebase-merge'));
    expect(operationIn(g)).toBe('rebase');
  });
});

// ---------------------------------------------------------------- execution: timeouts, cancellation, limits, output checks

describe('tool execution', () => {
  const quick = { name: 'Test', description: 'A test tool.', category: 'workflow' as const, environment: 'service' as const, providers: 'any' as const, permission: 'read' as const, approval: 'none' as const, cancellable: true, audit: 'observation' as const, effects: { ...NO_EFFECTS, readsFiles: true }, availability: () => ({ state: 'available' as const }), input: z.object({}).strict() };
  function waiting(id: string, timeoutMs: number, seen: { aborted: boolean; ran: number }) {
    return defineTool({ ...quick, id, timeoutMs, output: z.object({ ok: z.boolean() }).strict(), run: (_input, ctx) => new Promise<{ ok: boolean }>((_resolve, reject) => { seen.ran++; ctx.signal.addEventListener('abort', () => { seen.aborted = true; reject(new Error('aborted')); }); }) });
  }

  it('times a call out and stops the tool', async () => {
    const seen = { aborted: false, ran: 0 };
    const reg = registryFrom([waiting('test.slow', 50, seen)]);
    const r = await reg.invoke('test.slow', {}, user());
    expect(r).toMatchObject({ status: 'timeout', error: { code: 'TIMEOUT' } });
    expect(seen.aborted).toBe(true);
  });

  it('cancels a running call, and never starts one already cancelled', async () => {
    const seen = { aborted: false, ran: 0 };
    const reg = registryFrom([waiting('test.wait', 10_000, seen)]);
    const ac = new AbortController();
    const pending = reg.invoke('test.wait', {}, user(), ac.signal);
    setTimeout(() => ac.abort(), 20);
    expect(await pending).toMatchObject({ status: 'cancelled', error: { code: 'CANCELLED' } });
    expect(seen).toEqual({ aborted: true, ran: 1 });
    const gone = new AbortController();
    gone.abort();
    expect((await reg.invoke('test.wait', {}, user(), gone.signal)).status).toBe('cancelled');
    expect(seen.ran).toBe(1);
  });

  it('reports a tool that ignores its signal as timed out, without an unhandled rejection later', async () => {
    const reg = registryFrom([defineTool({ ...quick, id: 'test.stubborn', timeoutMs: 30, output: z.object({}).strict(), run: () => new Promise<Record<string, never>>((_resolve, reject) => setTimeout(() => reject(new Error('late')), 80)) })]);
    expect((await reg.invoke('test.stubborn', {}, user())).status).toBe('timeout');
    await new Promise((resolve) => setTimeout(resolve, 120));
  });

  it('bounds calls in flight', async () => {
    const seen = { aborted: false, ran: 0 };
    const reg = registryFrom([waiting('test.wait', 10_000, seen)], { limits: { inFlight: 1 } });
    const ac = new AbortController();
    const first = reg.invoke('test.wait', {}, user(), ac.signal);
    expect(await reg.invoke('test.wait', {}, user())).toMatchObject({ status: 'unavailable', error: { code: 'BUSY' } });
    ac.abort();
    expect((await first).status).toBe('cancelled');
  });

  it('withholds output outside the tool’s own schema or over the size limit, and keeps adapter failures generic', async () => {
    const reg = registryFrom([
      defineTool({ ...quick, id: 'test.shape', timeoutMs: 1000, output: z.object({ ok: z.boolean() }).strict(), run: () => ({ ok: true, path: 'C:\\Users\\someone\\secret.txt' }) as unknown as { ok: boolean } }),
      defineTool({ ...quick, id: 'test.big', timeoutMs: 1000, output: z.object({ text: z.string() }).strict(), run: () => ({ text: 'x'.repeat(5000) }) }),
      defineTool({ ...quick, id: 'test.crash', timeoutMs: 1000, output: z.object({}).strict(), run: () => { throw new Error('ENOENT: C:\\Users\\someone\\private\\file.txt'); } }),
      defineTool({ ...quick, id: 'test.refuse', timeoutMs: 1000, output: z.object({}).strict(), run: () => { throw new ToolError('denied', 'NOPE', 'Refused for a reason.'); } }),
    ], { limits: { outputBytes: 1000 } });
    const shape = await reg.invoke('test.shape', {}, user());
    expect(shape).toMatchObject({ status: 'error', error: { code: 'BAD_OUTPUT' } });
    expect(JSON.stringify(shape)).not.toContain('someone');
    expect(await reg.invoke('test.big', {}, user())).toMatchObject({ status: 'error', error: { code: 'OUTPUT_TOO_LARGE' } });
    const crash = await reg.invoke('test.crash', {}, user());
    expect(crash).toMatchObject({ status: 'error', error: { code: 'TOOL_FAILED', message: 'The tool failed.' } });
    expect(JSON.stringify(crash)).not.toContain('someone');
    expect(await reg.invoke('test.refuse', {}, user())).toMatchObject({ status: 'denied', error: { code: 'NOPE', message: 'Refused for a reason.' } });
  });
});

// ---------------------------------------------------------------- audit

describe('tool audit', () => {
  it('records who, which tool, the decision, the outcome and how long; never input, contents or a path outside the project', async () => {
    const reg = createToolRegistry({ files, projects: () => store.state.projects });
    await reg.invoke('files.read', { projectId: 'proj_beta', path: 'readme.md' }, user());
    await reg.invoke('files.read', { projectId: 'proj_beta', path: '.env' }, user());
    await reg.invoke('files.read', { projectId: 'proj_beta', path: 'to-gamma/gamma-secret.txt' }, user());
    await reg.invoke('files.read', { projectId: 'proj_beta', path: dirs.gamma + '\\gamma-secret.txt' }, user());
    await reg.invoke(`C:\\Users\\someone\\${SECRET}`, { text: SECRET }, user());
    await reg.invoke('files.write', { projectId: 'proj_beta', path: 'x.txt', text: SECRET, baseVersion: null }, user(['read', 'local-write']));
    await reg.invoke('files.read', { projectId: 'proj_beta', path: 'readme.md' }, { kind: 'mcp-client', id: 'nova-credential', granted: ['read'] });
    const records = reg.audit();
    expect(records).toHaveLength(7);
    const [mcp, write, unknown, absolute, link, blocked, read] = records;
    expect(read).toMatchObject({ caller: { kind: 'user', id: 'local-ui' }, toolId: 'files.read', decision: 'allowed', outcome: 'ok', audit: 'observation', target: { projectId: 'proj_beta', path: 'readme.md' } });
    expect(read!.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(read!.at)).not.toBeNaN();
    expect(blocked).toMatchObject({ outcome: 'denied', code: 'PATH_BLOCKED', target: { projectId: 'proj_beta' } });
    expect(link).toMatchObject({ outcome: 'denied', code: 'PATH_OUT_OF_SCOPE', target: { projectId: 'proj_beta' } });
    expect(link!.target!.path).toBeUndefined();
    expect(absolute).toMatchObject({ outcome: 'invalid', code: 'INVALID_INPUT' });
    expect(absolute!.target).toBeUndefined();
    expect(unknown).toMatchObject({ toolId: '(unknown)', decision: 'unknown-tool', outcome: 'denied' });
    expect(write).toMatchObject({ toolId: 'files.write', decision: 'schema-only', outcome: 'unavailable', audit: 'action' });
    expect(mcp).toMatchObject({ caller: { kind: 'mcp-client', id: 'nova-credential' }, decision: 'not-offered', outcome: 'denied' });
    const text = JSON.stringify(records);
    for (const leak of [MARKER, SECRET, 'gamma-secret', 'someone', '.env', dirs.beta, dirs.gamma, dirs.beta.replace(/\\/g, '\\\\'), dirs.gamma.replace(/\\/g, '\\\\')]) expect(text, leak).not.toContain(leak);
  });

  it('keeps a bounded ring, newest first', async () => {
    const reg = registryFrom(projectTools(deps), { limits: { audit: 3 } });
    for (let i = 0; i < 5; i++) await reg.invoke('files.list', { projectId: 'proj_beta', path: i % 2 ? 'folder' : 'many' }, user());
    const records = reg.audit();
    expect(records).toHaveLength(3);
    expect(records.map((r) => r.target?.path)).toEqual(['many', 'folder', 'many']);
    records[0]!.caller.id = 'changed';
    expect(reg.audit()[0]!.caller.id).toBe('local-ui');
  });
});
