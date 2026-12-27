import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN THESE FIXTURES'); } }));
import { ACCESS_CONTRACT, accessCompatibility, describeAccess, widens } from '../../shared/access.js';
import { restrictedEntries, restrictedInstructions, restrictedLaunchArgs, RESTRICTED_PROFILE, verifyRestrictedConfig } from '../agents/managed/codex-access.js';
import { detectNodeToolchain, NODE_SANDBOX_OPTIONS, sensitiveLocations } from '../agents/managed/codex-toolchain.js';
import { GIT_TOOLS, isGitTool, runGitTool } from '../agents/managed/git-broker.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { OrchestrationStore } from '../orchestration/store.js';
import type { RuntimeAdapter } from '../agents/managed/contract.js';
import type { ProcessInspector } from '../agents/managed/custody.js';
import { testApp } from './helpers.js';

/** Codex Project Restricted made practical (2026-10-10): the versioned access contract, the approved Node toolchain,
 * read-only host Git, the container instructions, and the outbox schema that fences older builds. */
const cleanup: Array<() => void> = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });
const tmp = (prefix: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); cleanup.push(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

describe('access contract', () => {
  it('refuses what this build cannot honour instead of mapping it to a broader mode', () => {
    expect(ACCESS_CONTRACT).toBe(11); // 4: MCP servers per agent (2026-10-13, mcp-servers.test.ts); 5: tool grants (2026-10-30, agent-tool-grants.test.ts); 6: Trusted beyond what earlier builds ran (2026-11-10, trusted-every-runtime.test.ts); 7: MCP servers held to reading or every server (2026-11-11, connection-access.test.ts); 8: Local Strata in Standard Local (2026-11-11, local-command.test.ts); 9: a Local Strata agent naming MCP servers (2026-11-11, local-mcp.test.ts); 10: a Local · Hermes agent's MCP servers (2026-11-11, hermes-mcp.test.ts); 11: Trusted in a role that does not write has every tool (2026-11-12, trusted-all-tools.test.ts)
    expect(accessCompatibility({ access: 'restricted', accessContract: 2, tools: ['node', 'git'] })).toBeUndefined();
    expect(accessCompatibility({ access: 'restricted' })).toBeUndefined();
    expect(accessCompatibility({})).toBeUndefined();
    expect(accessCompatibility({ access: 'restricted', accessContract: 3, network: 'on' })).toBeUndefined();
    expect(accessCompatibility({ access: 'restricted', accessContract: 12 })).toMatch(/newer version of Lattice Aspect, so this version can.t run it as chosen \(permission rules 12, this version knows up to 11\)/);
    // 9, a Local Strata agent's MCP servers, is implemented in this build (local-mcp.test.ts): not refused
    expect(accessCompatibility({ access: 'standard', accessContract: 9, network: 'on', mcp: ['notes'] })).toBeUndefined();
    // The unified permissions (contract 3) are never read under an older contract, and unknown values are refused.
    expect(accessCompatibility({ access: 'restricted', accessContract: 2, network: 'on' })).toMatch(/contract 3/);
    expect(accessCompatibility({ access: 'restricted', accessContract: 3, network: 'wide' as never })).toMatch(/saved network setting/);
    expect(accessCompatibility({ access: 'restricted', accessContract: 3, approvals: 'never' as never })).toMatch(/approval setting/);
    expect(accessCompatibility({ access: 'sealed' as never, accessContract: 2 })).toMatch(/This version doesn't know its saved file access/);
    expect(accessCompatibility({ access: 'restricted', accessContract: 2, tools: ['docker' as never] })).toMatch(/development tool/);
    expect(accessCompatibility({ access: 'standard', accessContract: 2, tools: ['node'] })).toMatch(/only to Project Restricted/);
    expect(accessCompatibility({ access: 'restricted', accessContract: 1, tools: ['node'] })).toMatch(/contract 2/);
  });
  it('treats every added development tool as a widening and removing one as narrowing', () => {
    expect(widens('codex', { policy: 'workspace', access: 'restricted' }, { policy: 'workspace', access: 'restricted', tools: ['node'] })).toEqual(['reads the Node.js toolchain folder']);
    expect(widens('codex', { policy: 'workspace', access: 'restricted', tools: ['node'] }, { policy: 'workspace', access: 'restricted', tools: ['node', 'git'] })).toEqual(['reads its repository history through Git']);
    expect(widens('codex', { policy: 'workspace', access: 'restricted', tools: ['node', 'git'] }, { policy: 'workspace', access: 'restricted' })).toEqual([]);
  });
  it('describes the exact read-only toolchain and tools, and flags what it cannot run', () => {
    const s = describeAccess({ provider: 'codex', config: { policy: 'workspace', access: 'restricted', accessContract: 2, tools: ['git', 'node'] }, cwd: 'C:\\w', toolchain: 'C:\\node' });
    expect(s).toMatchObject({ mode: 'restricted', reads: 'folder', readOnly: ['C:\\node'], devTools: ['node', 'git'] });
    expect(s.tools).toMatch(/Node.js and npm/); expect(s.tools).toMatch(/Git status, diff, log and show/);
    expect(s.limits.join(' ')).toMatch(/--preserve-symlinks/);
    expect(describeAccess({ provider: 'codex', config: { policy: 'review', access: 'restricted', accessContract: 12 }, cwd: 'C:\\w' }).incompatible).toMatch(/permission rules 12/);
  });
});

describe('restricted profile with a toolchain', () => {
  it('adds exactly one read-only location and the container Node options, and verifies exactly that', () => {
    const dir = 'C:\\Tools\\node-v22';
    expect(restrictedEntries(true, [dir])).toEqual({ ':minimal': 'read', ':project_roots': 'write', [dir]: 'read' });
    const args = restrictedLaunchArgs(false, [dir], true);
    expect(args).toContain(`permissions.${RESTRICTED_PROFILE}.filesystem={":minimal"="read",":project_roots"="read","C:\\\\Tools\\\\node-v22"="read"}`);
    expect(args).toContain(`shell_environment_policy.set.NODE_OPTIONS=${JSON.stringify(NODE_SANDBOX_OPTIONS)}`);
    expect(restrictedLaunchArgs(true)).not.toContain(`shell_environment_policy.set.NODE_OPTIONS=${JSON.stringify(NODE_SANDBOX_OPTIONS)}`);
    const reported = (fsys: Record<string, unknown>) => ({ config: { windows: { sandbox: 'mxc' }, default_permissions: RESTRICTED_PROFILE, permissions: { [RESTRICTED_PROFILE]: { filesystem: { glob_scan_max_depth: null, ...fsys }, network: { enabled: false } } } } });
    expect(verifyRestrictedConfig(reported({ ':minimal': 'read', ':project_roots': 'write', 'c:\\tools\\node-v22': 'read' }), true, [dir])).toBeUndefined();
    expect(verifyRestrictedConfig(reported({ ':minimal': 'read', ':project_roots': 'write' }), true, [dir])).toMatch(/approved location/);
    expect(verifyRestrictedConfig(reported({ ':minimal': 'read', ':project_roots': 'write', [dir]: 'write' }), true, [dir])).toMatch(/approved location/);
    expect(verifyRestrictedConfig(reported({ ':minimal': 'read', ':project_roots': 'write', [dir]: 'read', 'C:\\Users': 'read' }), true, [dir])).toMatch(/extra filesystem/);
  });
  it('tells the agent how to work in the container, naming only the tools it has', () => {
    const both = restrictedInstructions("C:\\Work\\o'brien", { write: true, read: ['C:\\node'], node: true, git: true, toolchain: { dir: 'C:\\node', node: 'C:\\node\\node.exe', version: 'v22.1.0', npm: true, available: true } });
    expect(both).toContain("New-PSDrive -Name AOS -PSProvider FileSystem -Root 'C:\\Work\\o''brien' | Out-Null; Set-Location AOS:");
    expect(both).toMatch(/Node.js v22.1.0 is readable at C:\\node \(read only\)/); expect(both).toMatch(/npm.cmd/); expect(both).toMatch(/agentic_git_status/);
    const none = restrictedInstructions('C:\\Work', { write: false, read: [], node: false, git: false });
    expect(none).toMatch(/read \(not write\)/); expect(none).toMatch(/Node.js is not available/); expect(none).toMatch(/no Git tools are enabled/); expect(none).not.toMatch(/agentic_git_status/);
  });
});

describe('Node toolchain rules', () => {
  it('never grants a folder that contains or sits inside the user folder, credential stores or protected data', async () => {
    const { never, notAbove } = sensitiveLocations(['D:\\AgenticData']);
    expect(never.some(p => p.toLowerCase().endsWith('\\.codex'))).toBe(true);
    expect(notAbove).toContain(os.homedir());
    const root = tmp('aos-toolchain-');
    const nodeDir = path.join(root, 'node'); fs.mkdirSync(path.join(nodeDir, 'etc'), { recursive: true });
    fs.copyFileSync(process.execPath, path.join(nodeDir, 'node.exe'));
    const ok = await detectNodeToolchain({ PATH: nodeDir }, []);
    expect(ok).toMatchObject({ available: true, dir: nodeDir, version: process.version });
    fs.writeFileSync(path.join(nodeDir, 'etc', 'npmrc'), 'x');
    const refused = await detectNodeToolchain({ PATH: `${nodeDir};` }, []);
    expect(refused.available).toBe(false); expect(refused.reason).toMatch(/credential material/);
    const protectedHit = await detectNodeToolchain({ PATH: `;${nodeDir}` }, [path.join(nodeDir, 'data')]);
    expect(protectedHit.available).toBe(false); expect(protectedHit.reason).toMatch(/would also expose/);
    expect((await detectNodeToolchain({ PATH: path.join(root, 'missing') }, [])).reason).toMatch(/No node.exe/);
  }, 60_000);
});

describe('host Git tools', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=aos', '-c', 'user.email=aos@example.invalid', ...args], { cwd, encoding: 'utf8' });
  const repo = () => { const d = tmp('aos-git-broker-'); git(d, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(d, 'a.txt'), 'one\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'first'); return fs.realpathSync.native(d); };
  const env = { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', USERPROFILE: process.env.USERPROFILE ?? '', HOME: process.env.HOME ?? process.env.USERPROFILE ?? '' };
  it('declares four read-only tools', () => {
    expect(GIT_TOOLS.map(t => t.name)).toEqual(['agentic_git_status', 'agentic_git_diff', 'agentic_git_log', 'agentic_git_show']);
    expect(isGitTool('agentic_git_push')).toBe(false);
  });
  it('answers status, diff, log and show for the work folder, read only', async () => {
    const d = repo(); fs.writeFileSync(path.join(d, 'a.txt'), 'one\ntwo\n'); fs.writeFileSync(path.join(d, 'b.txt'), 'new\n');
    expect((await runGitTool(d, 'agentic_git_status', {}, env)).text).toMatch(/## main[\s\S]*M a\.txt[\s\S]*\?\? b\.txt/);
    expect((await runGitTool(d, 'agentic_git_diff', { paths: ['a.txt'] }, env)).text).toMatch(/\+two/);
    expect((await runGitTool(d, 'agentic_git_diff', { stat: true }, env)).text).toMatch(/a\.txt \| 1 \+/);
    expect((await runGitTool(d, 'agentic_git_log', { limit: 5 }, env)).text).toMatch(/first/);
    expect((await runGitTool(d, 'agentic_git_show', { rev: 'HEAD', stat: true }, env)).text).toMatch(/first[\s\S]*a\.txt/);
    expect(fs.existsSync(path.join(d, '.git', 'index.lock'))).toBe(false);
  }, 60_000);
  it('refuses paths outside the folder, option-like revisions, unknown arguments and folders below the repository root', async () => {
    const d = repo();
    for (const bad of [['agentic_git_diff', { paths: ['..\\x'] }], ['agentic_git_diff', { paths: ['C:\\Windows\\win.ini'] }], ['agentic_git_diff', { paths: [':(top)a.txt'] }], ['agentic_git_show', { rev: '--output=C:\\x' }], ['agentic_git_show', { rev: 'HEAD;calc' }], ['agentic_git_log', { limit: 500 }], ['agentic_git_status', { verbose: true }], ['agentic_git_push', {}]] as const) {
      const r = await runGitTool(d, bad[0], bad[1], env);
      expect(r.success, JSON.stringify(bad)).toBe(false);
    }
    fs.mkdirSync(path.join(d, 'sub'));
    expect((await runGitTool(path.join(d, 'sub'), 'agentic_git_status', {}, env)).text).toMatch(/only when your work folder is the repository root/);
    expect((await runGitTool(tmp('aos-not-repo-'), 'agentic_git_status', {}, env)).text).toMatch(/not a Git repository/);
  }, 60_000);
});

describe('stored access across builds', () => {
  it('migrates schema 6 to 7 recording earlier Project Restricted as project-only (contract 1), keeping a copy', () => {
    const dir = tmp('aos-orch-7-'), file = path.join(dir, 'orchestration', 'state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const session = (id: string, config: Record<string, unknown>) => ({ id, config });
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 6, bootCount: 1, dispatches: [], roles: [], attentionMarks: {}, usage: {}, associations: [], links: [], relationsRev: 0, updatedAt: 'x', managed: { version: 1, sessions: [session('r', { model: 'm', policy: 'review', access: 'restricted', trustRuntime: true }), session('s', { model: 'm', policy: 'workspace', trustRuntime: true })], actions: [], events: [], requests: [], nextSeq: 1 } }));
    const store = new OrchestrationStore(dir);
    expect(store.state.schemaVersion).toBe(7);
    expect(store.state.managed.sessions.map(s => [s.id, s.config.accessContract, s.config.tools])).toEqual([['r', 1, undefined], ['s', undefined, undefined]]);
    expect(JSON.parse(fs.readFileSync(`${file}.v6.bak`, 'utf8')).schemaVersion).toBe(6);
  });
  it('stamps the contract on new choices, keeps tools to Codex Project Restricted, and never runs what it cannot honour', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const none: RuntimeAdapter = { id: 'none', start: () => { throw Error('NO TURNS IN THIS TEST'); } };
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: none, codex: none }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const s = managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', access: 'restricted', tools: ['node', 'git'], trustRuntime: true } });
    expect(s.config).toMatchObject({ access: 'restricted', accessContract: 2, tools: ['git', 'node'] });
    expect(() => managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'review', access: 'restricted', tools: ['node'], trustRuntime: true } })).toThrow(/only for Codex in Project Restricted/);
    const plain = managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', access: 'restricted', trustRuntime: true } });
    expect(() => managed.configure(plain.id, plain.configVersion, { ...plain.config, tools: ['node'] })).toThrow(/reads the Node.js toolchain folder/);
    // A session stored by a newer build (contract 12) is refused before anything is queued, and its config is untouched.
    h.ctx.orchestration.store.mutate(st => { st.managed.sessions.find(x => x.id === plain.id)!.config.accessContract = 12; });
    await expect(managed.send(plain.id, { idempotencyKey: randomUUID(), text: 'hello' })).rejects.toThrow(/cannot run this agent as configured/);
    expect(h.ctx.orchestration.store.state.managed.actions.filter(a => a.sessionId === plain.id)).toEqual([]);
    expect(managed.get(plain.id).config.accessContract).toBe(12);
    // A choice that needs the unified permissions is stamped 3; one that does not keeps 2, so a rollback can still run it.
    expect(managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', access: 'restricted', network: 'ask', trustRuntime: true } }).config.accessContract).toBe(3);
    expect(managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'review', access: 'restricted', network: 'off', trustRuntime: true } }).config.accessContract).toBe(2);
  });
});
