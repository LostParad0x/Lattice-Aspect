import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DirectVaultWrites, ReportedEvent } from '../vault/direct-writes.js';
import { VAULT_WHO } from '../vault/types.js';
import { acpAnswer } from '../agents/managed/acp-turn.js';
import { canonicalClaudeInput, claudeToolAllowed, GREP_NAME_EXCLUDES, GREP_SECRET_EXCLUDES } from '../agents/managed/claude.js';
import { driveTargets, nameProtected, resetDriveTargets, searchReaches } from '../agents/managed/path-policy.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { runLocalTool } from '../agents/managed/local-tools.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { realpathLenient } from '../lib/paths.js';
import { sha256Buffer } from '../lib/hash.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../shared/trust.js';
import type { Approvals } from '../../shared/access.js';
import type { ManagedConfig, ManagedSession } from '../../shared/unified.js';
import { submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';

// The third review of the direct vault writes (2026-11-10) and one finding of another review, item by item as the round
// was given: (1) a refused search names what is in its way and how to carry on; (2) a search is refused only for the
// folders that hold secrets or private data; (3) a drive root that stands for a folder; (4) Grok and Hermes refuse what
// Claude's own file tools refuse; (5) the backups and the per-user folder are protected like the data folder; (6) a short
// name or a stream is held to the note rules by its real path, before anything of the note is read; (7) Grep leaves out
// the names Read refuses; (8) a turn's end compares in slices; and the review's finding 7 (draft~1.md). Temporary folders
// only: nothing reads the owner's home folder or vault, every call on a network path or a stand-in drive is answered here
// without being made, no drive is made, the one program started is ripgrep on a temporary folder, and nothing reaches the
// network.
const WIN = process.platform === 'win32';
const USER = { kind: 'user' as const };
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  resetDriveTargets();
  for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } }
});
const put = (file: string, text = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const LEVELS: Array<[Approvals, 'workspace' | 'review']> = [['ask', 'review'], ['scoped', 'review'], ['trusted', 'review'], ['ask', 'workspace'], ['scoped', 'workspace'], ['trusted', 'workspace']];
const whyOf = (a: ReturnType<typeof acpAnswer>) => ('why' in a ? a.why : '');

/**
 * A stand-in modelled on the owner's PC: the app's code in a folder of its own, its data and maps beside a project and the
 * vault in another, the runtime in a Program Files, and a home folder with two of its credential folders (the others are
 * not there). What a search may not walk into (searchProtected) is what holds secrets or private data; the app's code and
 * the runtime are protected against work and reads only (protectedRoots), as the managed service hands them.
 */
function ownerLayout() {
  const root = fs.realpathSync.native(tmpDir('aos-dw3-'));
  const at = (...p: string[]) => path.join(root, ...p);
  const l = {
    root, apps: at('apps'), app: at('apps', 'Agentic-OS'), dev: at('dev'), data: at('dev', 'aos-data'), indexes: at('dev', 'aos-indexes'),
    vault: at('dev', 'Robin-Context', 'Robin-Context'), project: at('dev', 'Switchback'), programs: at('program-files'), runtime: at('program-files', 'nodejs'),
    home: at('home'), work: at('dev', 'Switchback', 'work'),
  };
  put(path.join(l.app, 'server', 'app.ts'), 'export const key = 1;');
  put(path.join(l.data, 'page.key'), 'stand-in');
  put(path.join(l.indexes, 'graph.json'), '{}');
  put(path.join(l.vault, 'notes', 'a.md'), '# a');
  put(path.join(l.vault, '.obsidian', 'plugins', 'sync', 'data.json'), '{"apiKey":"stand-in"}');
  put(path.join(l.project, 'src', 'a.ts'), 'export const key = 2;');
  put(path.join(l.runtime, 'node.exe'), 'stand-in');
  put(path.join(l.home, '.claude', 'settings.json'), '{}');
  put(path.join(l.home, '.ssh', 'id_rsa'), 'stand-in');
  put(path.join(l.home, 'Documents', 'doc.txt'), 'doc');
  fs.mkdirSync(l.work, { recursive: true });
  const searchProtected = [
    { path: l.data, what: 'Lattice Aspect\'s data' }, { path: l.indexes, what: 'Lattice Aspect\'s maps of your projects and notes' },
    { path: l.vault, what: 'your notes vault' }, { path: path.join(l.home, '.claude'), what: 'Claude\'s settings and sign-in' },
  ];
  const protectedRoots = [l.data, l.indexes, l.app, l.runtime, l.vault, path.join(l.home, '.claude')];
  const spec = (approvals: Approvals = 'trusted', policy: 'workspace' | 'review' = 'workspace', more: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd: l.work, text: 'x', config: { model: 'm', policy, access: 'standard', approvals, network: 'on', trustRuntime: true } as ManagedConfig, protectedRoots, searchProtected, ...more });
  const acp = (kind: string, where: string, more: Partial<Parameters<typeof acpAnswer>[0]> = {}) => acpAnswer({ approvals: 'trusted', kind, locations: [{ path: where }], roots: [l.work], protectedRoots, searchProtected, home: l.home, ...more });
  return { ...l, searchProtected, protectedRoots, spec, acp };
}

describe('1: a refused search names what is in its way and how to carry on', () => {
  it('Claude: a Grep or Glob of such a folder names each location by its folder and what it is, never what is in it, and says to search beside them', () => {
    const l = ownerLayout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    const dev = `This folder holds ${l.data} (Lattice Aspect's data), ${l.indexes} (Lattice Aspect's maps of your projects and notes) and ${l.vault} (your notes vault), where no agent's search may go, and a search goes through everything under its folder. Search the folders beside them instead, or a folder inside this one that holds none of them.`;
    for (const [approvals, policy] of LEVELS) {
      const s = l.spec(approvals, policy), at = `${approvals}/${policy}`;
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: l.dev }), at).toBe(dev);
      expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*', path: l.dev }), at).toBe(dev);
      expect(() => canonicalClaudeInput(s, 'Grep', { pattern: 'key', path: l.dev }), at).toThrow(dev);
      // one location: "beside it"
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: path.dirname(l.vault) }), at).toBe(`This folder holds ${l.vault} (your notes vault), where no agent's search may go, and a search goes through everything under its folder. Search the folders beside it instead, or a folder inside this one that holds none of them.`);
      // the home folder: the credential folders that are there, never one that is not, nor what is in them
      const home = claudeToolAllowed(s, 'Grep', { pattern: 'key', path: l.home })!;
      expect(home, at).toBe(`This folder holds ${path.join(l.home, '.claude')} (Claude's settings and sign-in) and ${path.join(l.home, '.ssh')} (your .ssh folder (settings and credentials)), where no agent's search may go, and a search goes through everything under its folder. Search the folders beside them instead, or a folder inside this one that holds none of them.`);
      expect(home).not.toMatch(/\.codex|\.aws|\.kube|settings\.json|id_rsa/);
    }
    // an agent that may change the notes is told it may search inside the vault
    const writing = l.spec('trusted', 'workspace', { vaultRead: { path: l.vault }, vaultWrite: { path: l.vault } });
    expect(claudeToolAllowed(writing, 'Grep', { pattern: 'key', path: path.dirname(l.vault) })).toBe(`This folder holds ${l.vault} (your notes vault), where no agent's search may go, and a search goes through everything under its folder. Search the folders beside it instead, or a folder inside this one that holds none of them; inside your notes vault, search one of its folders with a filter that names notes.`);
    // with none of the home folder's credential folders there, the home folder is still refused, and all are named
    const bare = fs.realpathSync.native(tmpDir('aos-dw3-bare-'));
    vi.spyOn(os, 'homedir').mockReturnValue(bare);
    expect(searchReaches([bare], []).map((p) => path.basename(p.path))).toEqual(['.claude', '.codex', '.ssh', '.aws', '.azure', '.config', '.kube', '.docker']);
    // past six, the rest are counted
    expect(nameProtected(Array.from({ length: 8 }, (_, i) => ({ path: `C:\\p${i}`, what: 'w' })))).toBe('C:\\p0 (w), C:\\p1 (w), C:\\p2 (w), C:\\p3 (w), C:\\p4 (w) and C:\\p5 (w), and 2 more');
  });

  it('Grok and Hermes: the refusal names the same folders and says to read or search beside them', () => {
    const l = ownerLayout();
    for (const kind of ['read', 'search']) {
      const a = l.acp(kind, l.dev);
      expect(a.answer, kind).toBe('refuse');
      expect(whyOf(a)).toBe(`It names ${l.dev}, which holds ${l.data} (Lattice Aspect's data), ${l.indexes} (Lattice Aspect's maps of your projects and notes) and ${l.vault} (your notes vault): no agent's search or read goes there, so read or search the folders beside them instead, whatever its approvals (your notes vault and Lattice Aspect's protected folders stay closed to agents).`);
      expect(whyOf(l.acp(kind, l.home))).toContain(`which holds ${path.join(l.home, '.claude')} (Claude's settings and sign-in) and ${path.join(l.home, '.ssh')} (your .ssh folder (settings and credentials)): `);
    }
    // a deletion says what it would take along
    expect(whyOf(l.acp('delete', path.dirname(l.vault)))).toMatch(/which holds .*Robin-Context \(your notes vault\): a deletion or move of it would take it along, and no agent changes that, whatever its approvals/);
  });
});

describe('2: a search is refused only for the folders that hold secrets or private data', () => {
  it('Claude: a folder holding only the app\'s code or only the runtime is searched at every level; inside them nothing changed', () => {
    const l = ownerLayout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    for (const [approvals, policy] of LEVELS) {
      const s = l.spec(approvals, policy), at = `${approvals}/${policy}`;
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: l.apps }), at).toBeUndefined();
      expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*.ts', path: l.apps }), at).toBeUndefined();
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: l.programs }), at).toBeUndefined();
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: l.project }), at).toBeUndefined();
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: l.dev }), at).toMatch(/^This folder holds /);
      // the app's code and the runtime are read as they are searched (2026-11-11, claude.ts readClosed; Read had stayed refused
      // while a search showed their lines): nothing secret is in them. A folder of private data stays closed to a read.
      expect(claudeToolAllowed(s, 'Read', { file_path: path.join(l.app, 'server', 'app.ts') }), at).toBeUndefined();
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: l.runtime }), at).toBeUndefined();
      expect(claudeToolAllowed(s, 'Read', { file_path: path.join(l.indexes, 'graph.json') }), at).toMatch(/protected/);
    }
  });

  it('Grok and Hermes: reading or searching such a folder is answered as any other; deleting or moving it is still refused', () => {
    const l = ownerLayout();
    for (const kind of ['read', 'search']) {
      expect(l.acp(kind, l.programs).answer, `${kind} programs`).toBe('allow');
      expect(l.acp(kind, l.apps).answer, `${kind} apps`).toBe('allow');
      expect(l.acp(kind, l.dev).answer, `${kind} dev`).toBe('refuse');
    }
    expect(l.acp('delete', l.programs).answer).toBe('refuse');
    expect(l.acp('move', l.apps, { rawInput: { from: l.apps, to: path.join(l.work, 'moved') } }).answer).toBe('refuse');
  });
});

describe('2 and 5: what the managed service hands a turn', () => {
  it('the private folders to search around, named, without the app\'s code or runtime; the backups, wherever they are, and the per-user folder protected like the data folder', async () => {
    const home = fs.realpathSync.native(tmpDir('aos-dw3-home-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const h = testApp({ vault: true, vaultFiles: { 'notes/a.md': '# a\n' } }); void h.ctx.rooms.stop();
    h.config.appRoot = path.join(h.root, 'packaged-app'); fs.mkdirSync(h.config.appRoot);
    const elsewhere = path.join(h.root, 'elsewhere'), backups = path.join(elsewhere, 'Agentic-OS-Backups'), copy = path.join(backups, '2026-11-10', 'data', 'vault-history', 'v1.md');
    put(copy, '# an earlier version of a note\n');
    put(path.join(elsewhere, 'other', 'x.txt'), 'an earlier version');
    h.config.paths = { ...h.config.paths!, backups };
    const specs: RuntimeSpec[] = [];
    const capture: RuntimeAdapter = { id: 'capture-claude', start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      specs.push(s);
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
      sink.process?.({ pid: 700632, createdAt: '133700000000000632', executable: 'C:\\synthetic\\runtime.exe' });
      // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
      // follows waits for that submission
      const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(s.nativeId ?? `native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
      setTimeout(() => void submitted.then((ok) => { if (ok) finish({ state: 'finished' }); }), 5);
      return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => 'fixture' };
    } };
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: capture }, trust: h.ctx.trust, directWrites: h.ctx.directWrites, checkWriter: async () => undefined });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const agent = managed.create({ provider: 'claude', title: 'claude builder', idempotencyKey: randomUUID(), config: { model: 'claude-fixture', policy: 'workspace', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true } as ManagedConfig });
    await managed.send(agent.id, { idempotencyKey: randomUUID(), text: 'Look around.' });
    const spec = await waitFor(() => (specs.length === 1 && managed.get(agent.id).execution === 'finished' ? specs[0] : undefined), 10_000);

    const key = (p: string) => realpathLenient(p).toLowerCase();
    const searched = new Map((spec.searchProtected ?? []).map((p) => [p.path.toLowerCase(), p.what]));
    const claudeHome = path.resolve(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude')), codexHome = path.resolve(process.env.CODEX_HOME?.trim() || path.join(home, '.codex'));
    const named: Array<[string, string]> = [[h.config.dataDir, 'Lattice Aspect\'s data'], [h.config.indexesDir, 'Lattice Aspect\'s maps of your projects and notes'], [backups, 'Lattice Aspect\'s backups'], [path.join(home, '.agentic-os'), 'Lattice Aspect\'s own folder (the MCP gateway\'s keys)'], [codexHome, 'Codex\'s settings and sign-in'], [claudeHome, 'Claude\'s settings and sign-in'], [h.config.vaultPath!, 'your notes vault']];
    for (const [p, what] of named) expect([p, searched.get(key(p))]).toEqual([p, what]);
    // the app's code and the runtime: not searched around, still protected against work (read as they are searched)
    expect(searched.has(key(h.config.appRoot))).toBe(false);
    expect(searched.has(key(path.dirname(process.execPath)))).toBe(false);
    const roots = new Set(spec.protectedRoots!.map((p) => p.toLowerCase()));
    for (const p of [h.config.appRoot, path.dirname(process.execPath), h.config.dataDir, backups, path.join(home, '.agentic-os')]) expect([p, roots.has(key(p))]).toEqual([p, true]);
    // the backups, as the data folder: no read of their copies, and a search of the folder that holds them names them
    expect(claudeToolAllowed(spec, 'Read', { file_path: copy })).toBeDefined();
    expect(claudeToolAllowed(spec, 'Grep', { pattern: 'version', path: elsewhere })).toContain(`${realpathLenient(backups)} (Lattice Aspect's backups)`);
    expect(claudeToolAllowed(spec, 'Grep', { pattern: 'version', path: path.join(elsewhere, 'other') })).toBeUndefined();
  }, 30_000);
});

/** Answers `subst`, `net use` and `net share` with the tables given, as Windows prints them; any other program runs. Only by
 * their absolute paths in System32: a bare name would be looked for in the service's working folder first (security
 * review 6.3, L2). The list says what was asked, each with a time limit. */
function driveTables(tables: { subst?: string; use?: string; share?: string }): string[] {
  const ran: string[] = [];
  const real = childProcess.spawnSync;
  const system = (name: string) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name).toLowerCase();
  vi.spyOn(childProcess, 'spawnSync').mockImplementation(((cmd: string, args?: readonly string[], opts?: childProcess.SpawnSyncOptions) => {
    const tool = cmd.toLowerCase() === system('subst.exe') ? 'subst' : cmd.toLowerCase() === system('net.exe') ? 'net' : undefined;
    const which = tool === 'subst' ? 'subst' : tool === 'net' && args?.[0] === 'use' ? 'use' : tool === 'net' && args?.[0] === 'share' ? 'share' : undefined;
    if (!which) return (real as (...a: unknown[]) => unknown)(cmd, args, opts);
    ran.push(`${tool}${args?.length ? ` ${args.join(' ')}` : ''}${opts?.windowsHide && typeof opts.timeout === 'number' && opts.timeout <= 5000 ? '' : ' (no time limit)'}`);
    const stdout = tables[which] ?? '';
    return { pid: 0, output: [null, stdout, ''], stdout, stderr: '', status: 0, signal: null };
  }) as never);
  return ran;
}
const substTable = (rows: Array<[string, string]>) => rows.map(([letter, folder]) => `${letter}:\\: => ${folder}`).join('\r\n') + '\r\n';
const netUse = (rows: Array<[string, string]>) => ['New connections will be remembered.', '', '', 'Status       Local     Remote                    Network', '', '-------------------------------------------------------------------------------', ...rows.map(([letter, unc]) => `OK           ${letter}:        ${unc}     Microsoft Windows Network`), 'The command completed successfully.', ''].join('\r\n');
const netShare = (rows: Array<[string, string]>) => ['', 'Share name   Resource                        Remark', '', '-------------------------------------------------------------------------------', 'C$           C:\\                             Default share', 'IPC$                                         Remote IPC', ...rows.map(([name, folder]) => `${name.padEnd(13)}${folder}`), 'The command completed successfully.', ''].join('\r\n');

/**
 * Stand-in drives (letter → a temporary folder) for the one spelling of their root: a stat of "Q:\" answers as the
 * folder's. Every other call on a path of those letters, or on a network path, is recorded and answered "not there"
 * without being made, so the list says whether anything looked up the drive or a host.
 */
function pretendDrives(drives: Record<string, string>): string[] {
  const asked: string[] = [];
  const letters = Object.keys(drives).join('') || 'Q';
  const hostile = (p: unknown) => typeof p === 'string' && (new RegExp(`^[${letters}]:`, 'i').test(p) || /^[\\/]{2}/.test(p));
  for (const name of ['existsSync', 'statSync', 'lstatSync', 'readlinkSync', 'readFileSync', 'readdirSync', 'openSync', 'accessSync', 'opendirSync'] as const) {
    const real = fs[name] as unknown as (...a: unknown[]) => unknown;
    vi.spyOn(fs, name as never).mockImplementation(((...a: unknown[]) => {
      if (!hostile(a[0])) return real.apply(fs, a);
      const s = a[0] as string, root = /^([a-z]):[\\/]?$/i.exec(s);
      if ((name === 'statSync' || name === 'lstatSync') && root && drives[root[1]!.toUpperCase()]) return real.apply(fs, [drives[root[1]!.toUpperCase()], ...a.slice(1)]);
      asked.push(`${name} ${s}`);
      if (name === 'existsSync') return false;
      throw Object.assign(new Error(`ENOENT: not looked up here: ${s}`), { code: 'ENOENT' });
    }) as never);
  }
  const native = fs.realpathSync.native;
  vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike, o?: unknown) => {
    if (!hostile(p)) return (native as (p: fs.PathLike, o?: unknown) => string)(p, o);
    asked.push(`realpathSync.native ${String(p)}`);
    throw Object.assign(new Error('ENOENT: not looked up here'), { code: 'ENOENT' });
  }) as never);
  return asked;
}

describe('3: a drive root that stands for a folder', () => {
  it.skipIf(!WIN)('subst and mapped drives are read from this PC\'s own tables, a share of its own as its folder and another host\'s as spelled, at most once a minute', () => {
    const l = ownerLayout();
    const ran = driveTables({ subst: substTable([['Q', l.home]]), use: netUse([['R', `\\\\localhost\\${l.home[0]}$\\${l.home.slice(3)}`], ['S', '\\\\203.0.113.9\\share\\x'], ['T', '\\\\localhost\\aosdev\\Switchback']]), share: netShare([['aosdev', l.dev]]) });
    const map = driveTargets(1_000_000);
    expect(map.get('Q')).toBe(l.home);
    expect(map.get('R')!.toLowerCase()).toBe(l.home.toLowerCase());
    expect(map.get('S')).toBe('\\\\203.0.113.9\\share\\x');
    expect(map.get('T')).toBe(l.project);
    expect(ran).toEqual(['subst', 'net use', 'net share']);
    driveTargets(1_000_000 + 30_000);
    expect(ran).toHaveLength(3);
    driveTargets(1_000_000 + 61_000);
    expect(ran).toHaveLength(6);
    // a command that fails or prints nothing: no drive is taken for a folder
    resetDriveTargets();
    vi.restoreAllMocks();
    vi.spyOn(childProcess, 'spawnSync').mockImplementation((() => { throw new Error('not here'); }) as never);
    expect(driveTargets().size).toBe(0);
  });

  it.skipIf(!WIN)('Claude: a Grep or Glob of such a drive\'s root is refused for what its folder holds; neither the drive nor a host is asked anything else', () => {
    const l = ownerLayout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    driveTables({ subst: substTable([['Q', l.home]]), use: netUse([['R', '\\\\localhost\\aosdev'], ['S', '\\\\203.0.113.9\\share']]), share: netShare([['aosdev', l.dev]]) });
    const asked = pretendDrives({ Q: l.home, R: l.dev, S: l.project });
    const s = l.spec('trusted', 'workspace', { searchProtected: [...l.searchProtected, { path: '\\\\203.0.113.9\\share\\vault', what: 'your notes vault' }] });
    expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: 'Q:\\' })).toContain(`${path.join(l.home, '.ssh')} (your .ssh folder (settings and credentials))`);
    expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*', path: 'Q:\\' })).toMatch(/^This folder holds .*\.claude \(Claude's settings and sign-in\)/);
    expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: 'R:\\' })).toContain(`${l.data} (Lattice Aspect's data)`);
    expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: 'S:\\' })).toContain('\\\\203.0.113.9\\share\\vault (your notes vault)');
    expect(asked).toEqual([]);
    // the same drives standing for nothing: searched as any drive
    resetDriveTargets();
    driveTables({});
    expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: 'Q:\\' })).toBeUndefined();
  });

  it.skipIf(!WIN)('Grok and Hermes: a read or search of such a drive\'s root is refused for what its folder holds, without a lookup of the drive', () => {
    const l = ownerLayout();
    driveTables({ subst: substTable([['Q', l.home]]) });
    const asked = pretendDrives({});
    for (const kind of ['read', 'search']) {
      const a = l.acp(kind, 'Q:\\');
      expect(a.answer, kind).toBe('refuse');
      expect(whyOf(a)).toContain(`${path.join(l.home, '.claude')} (Claude's settings and sign-in)`);
    }
    expect(asked).toEqual([]);
  });
});

describe('S1 (2026-11-20): the root of the drive the service runs from', () => {
  it('reaches the home folder\'s credential folders, as every other folder above them does', () => {
    const home = fs.realpathSync.native(tmpDir('aos-s1-home-'));
    put(path.join(home, '.ssh', 'id_rsa'), 'stand-in');
    const root = path.parse(home).root;
    // the service's working folder elsewhere on that drive: "C:" alone means it, so before the fix the cut root "C:" held
    // only what is under it, and a search of the root reached nothing in the home folder
    vi.spyOn(process, 'cwd').mockReturnValue(fs.realpathSync.native(tmpDir('aos-s1-cwd-')));
    // and no subst or mapped drive stands for the root: Windows' tables are answered here, empty
    driveTables({});
    expect(searchReaches([root], [], home).map((p) => p.path)).toContain(path.join(home, '.ssh'));
    expect(searchReaches([root], [{ path: path.join(home, 'vault'), what: 'your notes vault' }], home).map((p) => p.what)).toContain('your notes vault');
  });
});

describe('4: Grok and Hermes refuse what Claude\'s own file tools refuse', () => {
  it('a provider\'s settings or a credential folder on the way, a credential-like name and a hard link: refused at every level, as Claude refuses them; commands are not checked by path', () => {
    const l = ownerLayout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    const gh = path.join(l.home, '.config', 'gh', 'hosts.yml'), aws = path.join(l.home, '.aws', 'config'), env = path.join(l.work, '.env'), pem = path.join(l.work, 'server.PEM'), plain = path.join(l.work, 'plain.txt'), linked = path.join(l.work, 'linked.txt');
    put(gh, 'oauth_token: stand-in'); put(aws, '[default]'); put(env, 'A=1'); put(pem, 'stand-in'); put(plain, 'plain');
    let hard = true;
    try { fs.linkSync(plain, linked); } catch { hard = false; }
    const claude = l.spec('trusted', 'workspace');
    for (const file of [gh, aws, env, pem, ...(hard ? [plain, linked] : [])]) {
      expect(claudeToolAllowed(claude, 'Read', { file_path: file }), `Claude reads ${file}`).toBeDefined();
      for (const approvals of ['trusted', 'scoped', 'ask'] as const) for (const kind of ['read', 'edit', 'delete']) {
        const got = acpAnswer({ approvals, kind, locations: [{ path: file }], roots: [l.work], protectedRoots: l.protectedRoots, searchProtected: l.searchProtected, home: l.home });
        expect([path.basename(file), approvals, kind, got.answer]).toEqual([path.basename(file), approvals, kind, 'refuse']);
        expect(whyOf(got)).toMatch(/keeps from every agent's file tools \(Claude's too\)/);
      }
    }
    // an ordinary file is answered as before, and a command is not checked by the paths it may touch
    expect(l.acp('read', path.join(l.project, 'src', 'a.ts')).answer).toBe('allow');
    expect(l.acp('edit', path.join(l.work, 'new.txt')).answer).toBe('allow');
    expect(acpAnswer({ approvals: 'trusted', kind: 'execute', rawInput: { command: 'type %USERPROFILE%\\.aws\\config' }, roots: [l.work], protectedRoots: l.protectedRoots, home: l.home }).answer).toBe('allow');
  });
});

/** A vault with notes, Obsidian's folders, a .git and a bin, the whole-vault grant given, and Strata's writer for an agent
 * the grant covers (trusted) or not. */
function vaultApp() {
  const h = testApp({ vault: true, vaultFiles: { '03 - Projects/Project A.md': '# Project A\n\nkey key key\n', '.obsidian/workspace.md': 'key key key', '.obsidian/app.json': '{}', '.trash/old.md': '# old\n', '.git/HEAD': 'ref: refs/heads/main\n' } });
  h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
  const vault = h.config.vaultPath!, abs = (rel: string) => path.join(vault, ...rel.split('/'));
  const principal = (trusted: boolean) => ({ ...h.ctx.trust.agent({ id: 'b'.repeat(32), provider: 'local', projectId: undefined, config: { model: 'local:m', policy: 'workspace', trustRuntime: true } as ManagedConfig }), trusted });
  const writer = (trusted = true) => h.ctx.directWrites.noteWriter({ sessionId: 'b'.repeat(32), actionId: randomUUID(), runtime: 'local', title: 'Strata builder', principal: principal(trusted) })!;
  const work = path.join(h.root, 'strata-work');
  fs.mkdirSync(work, { recursive: true });
  return { ...h, vault, abs, writer, work };
}
const shortName = (folder: string, name: string) => fs.existsSync(path.join(folder, name));

describe('6: a note is held to the rules by its real path, before anything of it is read', () => {
  it.skipIf(!WIN)('a short name for .obsidian, .git or .trash is refused by the one write, for the owner\'s page and an agent alike; nothing is written there', (ctx) => {
    const h = vaultApp();
    if (!['OBSIDI~1', 'GIT~1', 'TRASH~1'].every((n) => shortName(h.vault, n))) ctx.skip();
    const workspace = sha256Buffer(Buffer.from('key key key'));
    const asks: Array<[string, string | null]> = [['OBSIDI~1/plugin.md', null], ['OBSIDI~1/workspace.md', workspace], ['GIT~1/hooks.md', null], ['TRASH~1/new.md', null]];
    for (const [rel, baseHash] of asks) {
      const owner = h.ctx.vault.write(VAULT_WHO.ownerPage('test'), { path: rel, content: '# x\n', baseHash, why: 'test', makeParents: true });
      expect([rel, 'owner', owner.ok]).toEqual([rel, 'owner', false]);
      expect([rel, 'agent', h.writer().write(rel, '# x\n', baseHash).ok]).toEqual([rel, 'agent', false]);
      expect(h.writer().check(rel)).toMatchObject({ ok: false });
    }
    expect(fs.existsSync(h.abs('.obsidian/plugin.md'))).toBe(false);
    expect(fs.readFileSync(h.abs('.obsidian/workspace.md'), 'utf8')).toBe('key key key');
    expect(fs.existsSync(h.abs('.git/hooks.md'))).toBe(false);
    expect(fs.existsSync(h.abs('.trash/new.md'))).toBe(false);
    // a note is still written, and a long name the short one stands for is a note's own
    expect(h.writer().write('03 - Projects/New.md', '# New\n', null)).toMatchObject({ ok: true });
  });

  it('Strata\'s edit_file: a short name or a stream is refused before a byte of it is read, so its answer says nothing of what is there', (ctx) => {
    const h = vaultApp();
    const note = h.abs('03 - Projects/Project A.md');
    let stream = WIN;
    if (WIN) { try { fs.writeFileSync(`${note}:secret.md`, 'key key key'); } catch { stream = false; } }
    const files = [...(WIN && shortName(h.vault, 'OBSIDI~1') ? [path.join(h.vault, 'OBSIDI~1', 'workspace.md')] : []), ...(stream ? [`${note}:secret.md`] : [])];
    if (!files.length) ctx.skip();
    const tools = { root: h.work, write: true, vault: h.writer() };
    const reads: string[] = [];
    for (const name of ['readFileSync', 'openSync'] as const) {
      const real = fs[name] as unknown as (...a: unknown[]) => unknown;
      vi.spyOn(fs, name as never).mockImplementation(((...a: unknown[]) => { const s = String(a[0]); if (/obsidi~1|[\\/]\.obsidian[\\/]workspace|:secret/i.test(s)) reads.push(`${name} ${s}`); return real.apply(fs, a); }) as never);
    }
    for (const file of files) {
      const r = runLocalTool(tools, 'edit_file', { path: file, old_text: 'key', new_text: 'k' });
      expect([file, r.ok]).toEqual([file, false]);
      expect(r.text).not.toMatch(/occurs|not found|does not exist/);
      expect(r.text).toMatch(/was not changed|is not a note/);
    }
    expect(reads).toEqual([]);
    vi.restoreAllMocks();
    expect(fs.readFileSync(h.abs('.obsidian/workspace.md'), 'utf8')).toBe('key key key');
    expect(fs.readFileSync(note, 'utf8')).toBe('# Project A\n\nkey key key\n');
  });

  it('Strata\'s edit_file by an agent the grant does not cover is refused before the note is read', () => {
    const h = vaultApp();
    const r = runLocalTool({ root: h.work, write: true, vault: h.writer(false) }, 'edit_file', { path: h.abs('03 - Projects/Project A.md'), old_text: 'key', new_text: 'k' });
    expect(r).toMatchObject({ ok: false, text: expect.stringContaining('not Trusted') });
    expect(r.text).not.toMatch(/occurs/);
  });
});

/** ripgrep, when this PC has it on its PATH (a stand-in check, at most five seconds). */
function ripgrep(): boolean {
  try { return childProcess.spawnSync('rg', ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true, env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' } }).status === 0; } catch { return false; }
}

describe('7: Grep leaves out the names Read refuses', () => {
  it('every Grep of a folder gets the exclusions last, once, whatever the agent\'s own filter; a single file gets none', () => {
    const l = ownerLayout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    // a confined agent: the settings folders and the credential-like names; one that runs open (Trusted, in a role that
    // writes; 2026-11-11): the credential-like names only
    for (const [s, names] of [[l.spec('scoped'), GREP_NAME_EXCLUDES.join(' ')], [l.spec('trusted'), GREP_SECRET_EXCLUDES.join(' ')]] as const) {
      expect(canonicalClaudeInput(s, 'Grep', { pattern: 'key', path: l.project }).glob).toBe(names);
      const once = canonicalClaudeInput(s, 'Grep', { pattern: 'key', path: l.project, glob: '*.{ts,md}' });
      expect(once.glob).toBe(`*.{ts,md} ${names}`);
      expect(canonicalClaudeInput(s, 'Grep', once).glob).toBe(`*.{ts,md} ${names}`);
      expect(claudeToolAllowed(s, 'Grep', once)).toBeUndefined();
      expect(canonicalClaudeInput(s, 'Grep', { pattern: 'key', path: path.join(l.project, 'src', 'a.ts') }).glob).toBeUndefined();
    }
    // each a negation in letter classes, with no space, comma or brace: Claude Code passes each as one --glob, after the agent's
    for (const g of GREP_NAME_EXCLUDES) expect(g).toMatch(/^![^\s,{}]+$/);
    expect(GREP_NAME_EXCLUDES).toEqual(expect.arrayContaining(['!.[gG][iI][tT]', '!.[sS][sS][hH]', '!.[cC][oO][nN][fF][iI][gG]', '!**/[tT][oO][kK][eE][nN].[jJ][sS][oO][nN]', '!**/*.[pP][eE][mM]']));
    expect(GREP_SECRET_EXCLUDES).not.toContain('!.[gG][iI][tT]');
    expect(GREP_SECRET_EXCLUDES).toEqual(expect.arrayContaining(['!**/.[sS][sS][hH]/**', '!**/[tT][oO][kK][eE][nN].[jJ][sS][oO][nN]']));
  });

  it('with ripgrep: a Grep of a project finds exactly the files Read would open, with Claude Code\'s own flags and splitting', (ctx) => {
    if (!ripgrep()) ctx.skip();
    const root = fs.realpathSync.native(tmpDir('aos-dw3-rg-')), proj = path.join(root, 'proj'), data = path.join(root, 'data'), home = path.join(root, 'home');
    fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(home, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const files = ['src/a.ts', 'notes/a.md', 'docs/readme.txt', 'package.json', '.github/workflows/ci.yml', 'token.json', 'sub/Token.JSON', '.env', 'sub/.ENV.local', '.SSH/id_rsa', '.claude/settings.json', 'server.PEM', 'deep/x/credentials.yml', '.config/gh/hosts.yml', 'Secrets.json', 'keys/id_ed25519.pub', 'login.ppk'];
    for (const f of files) put(path.join(proj, ...f.split('/')), 'needle\n');
    // a confined agent, and one that runs open (its project's .claude and .config open to it; 2026-11-11)
    const plain = ['.github/workflows/ci.yml', 'docs/readme.txt', 'notes/a.md', 'package.json', 'src/a.ts'];
    for (const [approvals, readableWanted, jsonWanted] of [['scoped', plain, ['package.json']], ['trusted', ['.claude/settings.json', '.config/gh/hosts.yml', ...plain], ['.claude/settings.json', 'package.json']]] as const) {
      const spec: RuntimeSpec = { osId: randomUUID(), actionId: randomUUID(), cwd: proj, text: 'x', config: { model: 'm', policy: 'workspace', access: 'standard', approvals, network: 'on', trustRuntime: true } as ManagedConfig, protectedRoots: [data], searchProtected: [{ path: data, what: 'Lattice Aspect\'s data' }] };
      const opens = (f: string) => claudeToolAllowed(spec, 'Read', { file_path: path.join(proj, ...f.split('/')) }) === undefined;
      // Claude Code 2.1.285's Grep: --hidden, its version-control exclusions, then the glob split on whitespace, a token with
      // both braces kept whole and the rest split on commas, each as --glob in order (read from its bundled build)
      const search = (glob?: string): string[] => {
        const input = canonicalClaudeInput(spec, 'Grep', { pattern: 'needle', path: proj, output_mode: 'files_with_matches', ...(glob ? { glob } : {}) });
        const globs = String(input.glob ?? '').split(/\s+/).filter(Boolean).flatMap((t) => (t.includes('{') && t.includes('}') ? [t] : t.split(',').filter(Boolean)));
        const args = ['--no-config', '--hidden', ...['.git', '.svn', '.hg', '.bzr', '.jj', '.sl'].flatMap((v) => ['--glob', `!${v}`]), '--files-with-matches', ...globs.flatMap((g) => ['--glob', g]), '--', 'needle', String(input.path)];
        const r = childProcess.spawnSync('rg', args, { encoding: 'utf8', timeout: 10_000, windowsHide: true, env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' } });
        expect(r.error).toBeUndefined();
        return r.stdout.split(/\r?\n/).filter(Boolean).map((p) => path.relative(proj, p).split(path.sep).join('/')).sort();
      };
      const readable = files.filter(opens).sort();
      expect([approvals, readable]).toEqual([approvals, [...readableWanted].sort()]);
      expect(search()).toEqual(readable);
      expect(search('**/*')).toEqual(readable);
      expect(search('*.{json,JSON}')).toEqual([...jsonWanted]);
    }
  });
});

/** The direct writes' own stand-in: an app with a vault, a project, and the helpers of the earlier review tests. */
const FILES: Record<string, string> = { '00 - Start Here/Home.md': '# Home\n\nStart here.\n', '03 - Projects/Project A.md': '# Project A\n\nIntro.\n', '05 - Timeline/2026-11.md': '# November\n\n- 1st: started.\n', '.obsidian/app.json': '{"theme":"dark"}' };
const A = '05 - Timeline/2026-11.md';
const session = (provider: ManagedSession['provider']): Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'> & { title: string } => ({ id: randomUUID().replace(/-/g, ''), provider, projectId: 'proj_a', title: `${provider} agent`, config: { model: 'm', policy: 'workspace', access: 'standard', network: 'on', trustRuntime: true, approvals: 'trusted' } as ManagedConfig });
function fixture() {
  const h = testApp({ vault: true, vaultFiles: FILES });
  h.ctx.store.state.projects.push({ id: 'proj_a', name: 'Project A', vaultNotePath: '03 - Projects/Project A.md', archived: false } as never);
  const vault = h.config.vaultPath!, dw = h.ctx.directWrites;
  const abs = (rel: string) => path.join(vault, ...rel.split('/'));
  let tick = Date.now() / 1000 + 10;
  const save = (rel: string, text: string) => { fs.mkdirSync(path.dirname(abs(rel)), { recursive: true }); fs.writeFileSync(abs(rel), text); tick += 5; fs.utimesSync(abs(rel), tick, tick); };
  const turnOf = (s: ReturnType<typeof session>, actionId = randomUUID()) => ({ sessionId: s.id, actionId, runtime: s.provider, title: s.title, projectId: 'proj_a', principal: { ...h.ctx.trust.agent(s), trusted: true } });
  const listed = () => h.ctx.memory.list().filter((p) => p.appliedBy === 'direct');
  const entry = (rel: string) => listed().find((p) => p.targetNotePath === rel);
  const shadow = () => path.join(h.ctx.vault.history!.dir, 'shadow');
  const bulk = (n: number, folder = 'bulk') => { for (let i = 0; i < n; i++) save(`${folder}/n${String(i).padStart(4, '0')}.md`, `# Note ${i}\n${'text '.repeat(60)}\n`); };
  return { ...h, vault, dw, abs, save, turnOf, listed, entry, shadow, bulk, open: () => h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS) };
}
const looking = (dw: DirectVaultWrites) => (dw as unknown as { looking: boolean }).looking;
const claudeWrite = (file: string, item = 'toolu_1'): ReportedEvent[] => [
  { kind: 'change', itemId: item, sourceId: `m1:${item}`, detail: { phase: 'proposed', name: 'Write', arguments: { file_path: file, content: 'x' } } },
  { kind: 'change', itemId: item, sourceId: `m2:${item}`, detail: { phase: 'completed', name: 'Write', arguments: { file_path: file, content: 'x' }, error: false } },
];

describe('8: a turn\'s end compares in slices', () => {
  it('end returns before it compares and gives the loop back while it does; what changed is listed when it resolves, then the copies go', async () => {
    const f = fixture(); f.open();
    f.bulk(600);
    const turn = f.turnOf(session('grok'));
    await f.dw.begin(turn);
    f.save(A, '# November\n\n- during the turn.\n');
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    try {
      const ending = f.dw.end(turn.actionId);
      expect(ending).toBeInstanceOf(Promise);
      // nothing of it has run yet: the turn is still open
      expect(f.dw.open()).toEqual([turn.actionId]);
      const before = ticks;
      expect((await ending).map((c) => c.path)).toEqual([A]);
      expect(ticks).toBeGreaterThan(before);
    } finally { clearInterval(timer); }
    expect(looking(f.dw)).toBe(false);
    expect(f.dw.open()).toEqual([]);
    expect(f.entry(A)).toMatchObject({ status: 'applied' });
    expect(fs.existsSync(f.shadow())).toBe(false);
  }, 60_000);

  it('what changed is recorded a few at a time: the loop runs between the versions and entries it keeps', async () => {
    const f = fixture(); f.open();
    const turn = f.turnOf(session('grok'));
    await f.dw.begin(turn);
    for (let i = 0; i < 30; i++) f.save(`work/n${String(i).padStart(2, '0')}.md`, `# Note ${i}\n`);
    let ticks = 0;
    const seen: number[] = [], real = f.ctx.memory.recordDirect.bind(f.ctx.memory);
    vi.spyOn(f.ctx.memory, 'recordDirect').mockImplementation((input) => { seen.push(ticks); return real(input); });
    const timer = setInterval(() => { ticks++; }, 1);
    try { expect(await f.dw.end(turn.actionId)).toHaveLength(30); } finally { clearInterval(timer); }
    expect(seen).toHaveLength(30);
    // timers ran between some of them: the thirty were not recorded in one piece
    expect(new Set(seen).size).toBeGreaterThan(1);
  }, 60_000);

  it('a note the app itself writes while what changed is recorded is taken as the app left it: never listed for a turn still open', async () => {
    const f = fixture(); f.open();
    const a = f.turnOf(session('grok')), b = f.turnOf(session('claude'));
    await f.dw.begin(a);
    await f.dw.begin(b);
    const changed = Array.from({ length: 5 }, (_, i) => `work/n${i}.md`);
    for (const rel of changed) f.save(rel, '# A note\n');
    const home = '00 - Start Here/Home.md', real = f.ctx.memory.recordDirect.bind(f.ctx.memory);
    let wrote = false;
    // The owner saves another note from his page while the end records (as a pause between two changes would let him)
    vi.spyOn(f.ctx.memory, 'recordDirect').mockImplementation((input) => {
      if (!wrote) { wrote = true; f.ctx.vault.write(VAULT_WHO.ownerPage('test'), { path: home, content: '# Home\n\nSaved by the owner.\n', baseHash: sha256Buffer(fs.readFileSync(f.abs(home))), why: 'test' }); }
      return real(input);
    });
    expect((await f.dw.end(a.actionId)).map((c) => c.path).sort()).toEqual(changed);
    expect(wrote).toBe(true);
    vi.restoreAllMocks();
    expect(await f.dw.end(b.actionId)).toEqual([]);
    expect(f.listed().filter((p) => p.targetNotePath === home)).toEqual([]);
    expect(fs.readFileSync(f.abs(home), 'utf8')).toBe('# Home\n\nSaved by the owner.\n');
  }, 60_000);

  it('a begin that comes while an end compares waits for it: the change is listed once, for the turn that ran', async () => {
    const f = fixture(); f.open();
    f.bulk(300);
    const a = f.turnOf(session('grok')), b = f.turnOf(session('grok'));
    await f.dw.begin(a);
    f.save(A, '# November\n\n- during a.\n');
    const ending = f.dw.end(a.actionId);
    const begun = f.dw.begin(b);
    expect((await ending).map((c) => c.path)).toEqual([A]);
    await begun;
    expect(f.dw.open()).toEqual([b.actionId]);
    expect(await f.dw.end(b.actionId)).toEqual([]);
    expect(f.listed().filter((p) => p.targetNotePath === A)).toHaveLength(1);
    expect(f.entry(A)!.direct!.during.map((t) => t.actionId)).toEqual([a.actionId]);
    expect(fs.existsSync(f.shadow())).toBe(false);
  }, 60_000);
});

describe('the review\'s finding 7: a note whose own name looks like a short name', () => {
  it('draft~1.md written by a Claude Write is listed as that agent\'s change', async () => {
    const f = fixture(); f.open();
    const turn = f.turnOf(session('claude'));
    await f.dw.begin(turn);
    const rel = '05 - Timeline/draft~1.md';
    for (const e of claudeWrite(f.abs(rel))) f.dw.observe(turn.actionId, 'claude', f.vault, e);
    f.save(rel, '# Draft\n');
    await f.dw.end(turn.actionId);
    expect(f.entry(rel)).toMatchObject({ by: { actionId: turn.actionId } });
  });
});
