import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DirectVaultWrites, reportedChange, UNLISTED_NOTICE_MS, type ReportedEvent } from '../vault/direct-writes.js';
import { VaultService } from '../vault.js';
import { VAULT_WHO } from '../vault/types.js';
import { acpAnswer, AcpUpdates } from '../agents/managed/acp-turn.js';
import { canonicalClaudeInput, claudeToolAllowed, GREP_SECRET_EXCLUDES, searchHoldsMessage } from '../agents/managed/claude.js';
import { vaultPlace } from '../agents/managed/path-policy.js';
import type { RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { PathScopeError, resolveInRoots, resolveUnderRoot } from '../lib/paths.js';
import { nextLoopTurn } from '../lib/loop-yield.js';
import { commandTarget, parseClaude, SessionState, type ParseContext } from '../activity/normalize.js';
import { canonicalPath, fileTarget, resetPathMemos, validatePath } from '../activity/paths.js';
import { hermesApprovalsDetail } from '../../shared/local-runtimes.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../shared/trust.js';
import type { Approvals } from '../../shared/access.js';
import type { ManagedConfig, ManagedSession } from '../../shared/unified.js';
import { claude as claudeRecord } from './activity-fixture.js';
import { testApp, tmpDir } from './helpers.js';

// The second review of the direct vault writes (2026-11-10), finding by finding: N1, a path a runtime names is never
// looked up before it is a plain local path inside the vault (and the same rule wherever else such a path reached the
// filesystem first); the search of a folder that holds a protected location; N2, a turn's first look in slices; and the
// residuals taken now. Temporary folders only: every filesystem call on a network, device or other-drive path is answered
// here without being made, nothing reads the owner's home folder or vault, and nothing reaches the network.
const USER = { kind: 'user' as const };
const WIN = process.platform === 'win32';
const FILES: Record<string, string> = {
  '00 - Start Here/Home.md': '# Home\n\nStart here.\n',
  '03 - Projects/Project A.md': '# Project A\n\nIntro.\n',
  '05 - Timeline/2026-11.md': '# November\n\n- 1st: started.\n',
  '.obsidian/app.json': '{"theme":"dark"}',
};
const A = '05 - Timeline/2026-11.md', C = '00 - Start Here/Home.md';
afterEach(() => { vi.restoreAllMocks(); });

const session = (provider: ManagedSession['provider'], config: Partial<ManagedConfig> = {}): Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'> & { title: string } => ({ id: randomUUID().replace(/-/g, ''), provider, projectId: 'proj_a', title: `${provider} agent`, config: { model: 'm', policy: 'workspace', access: 'standard', network: 'on', trustRuntime: true, approvals: 'trusted', ...config } as ManagedConfig });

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
  const writes = () => h.ctx.trust.audit.read({ limit: 100 }).records.filter((r) => r.action === 'write');
  const shadow = () => path.join(h.ctx.vault.history!.dir, 'shadow');
  const bulk = (n: number, folder = 'bulk') => { for (let i = 0; i < n; i++) save(`${folder}/n${String(i).padStart(4, '0')}.md`, `# Note ${i}\n${'text '.repeat(60)}\n`); };
  return { ...h, vault, dw, abs, save, turnOf, listed, entry, writes, shadow, bulk, open: () => h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS) };
}
const looking = (dw: DirectVaultWrites) => (dw as unknown as { looking: boolean }).looking;

// What each adapter sends for a tool call that changes a file, in its own shape (claude.ts, codex.ts, acp-turn.ts).
const claudeWrite = (file: string, item = 'toolu_1', error = false): ReportedEvent[] => [
  { kind: 'change', itemId: item, sourceId: `m1:${item}`, detail: { phase: 'proposed', name: 'Write', arguments: { file_path: file, content: 'x' } } },
  { kind: 'change', itemId: item, sourceId: `m2:${item}`, detail: { phase: 'completed', name: 'Write', arguments: { file_path: file, content: 'x' }, error } },
];
const codexStarted = (file: string, item = 'item-1'): ReportedEvent => ({ kind: 'change', itemId: item, sourceId: `${item}:item/started`, detail: { type: 'fileChange', id: item, changes: [{ path: file, kind: { type: 'update' } }], status: 'inProgress', phase: 'started', error: false } });
const acpEdit = (file: string, statuses: string[] = ['completed']): ReportedEvent[] => {
  const out: ReportedEvent[] = [];
  const updates = new AcpUpdates({ event: (e: ReportedEvent) => out.push(e) } as unknown as RuntimeSink, () => 'turn-1', 'Grok');
  updates.update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Edit the note', kind: 'edit', status: 'pending', locations: [{ path: file }], rawInput: { path: file, old_string: 'a', new_string: 'b' } });
  for (const status of statuses) updates.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status });
  return out;
};

/**
 * Every filesystem call on a path that is a network or device path (or names a device), or matches `extra`: recorded, and
 * answered as "not there" without the call being made. So nothing here can open a connection to a host or wait on one,
 * and the list says whether the code under test would have looked such a path up.
 */
const NETWORK = /^[\\/]{2}/;
const DEVICE = /(^|[\\/])(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\.[^\\/]*)?([\\/]|$)/i;
function intercept(extra: (p: string) => boolean = () => false): string[] {
  const asked: string[] = [];
  const hostile = (p: unknown): string | undefined => {
    const s = typeof p === 'string' ? p : Buffer.isBuffer(p) ? p.toString() : p instanceof URL ? p.href : '';
    return s && (NETWORK.test(s) || DEVICE.test(s) || extra(s)) ? s : undefined;
  };
  const absent = (s: string) => Object.assign(new Error(`ENOENT: not looked up here: ${s}`), { code: 'ENOENT' });
  for (const name of ['existsSync', 'statSync', 'lstatSync', 'readlinkSync', 'readFileSync', 'readdirSync', 'openSync', 'accessSync', 'opendirSync'] as const) {
    const real = fs[name] as unknown as (...a: unknown[]) => unknown;
    vi.spyOn(fs, name as never).mockImplementation(((...a: unknown[]) => {
      const s = hostile(a[0]);
      if (!s) return real.apply(fs, a);
      asked.push(`${name} ${s}`);
      if (name === 'existsSync') return false;
      throw absent(s);
    }) as never);
  }
  const native = fs.realpathSync.native;
  vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike, o?: unknown) => {
    const s = hostile(p);
    if (!s) return (native as (p: fs.PathLike, o?: unknown) => string)(p, o);
    asked.push(`realpathSync.native ${s}`);
    throw absent(s);
  }) as never);
  return asked;
}
/** A drive no test folder is on (Q:), to stand for another drive or a mapped network drive. */
const otherDrive = (s: string) => /^q:/i.test(s);

describe('N1: a path a runtime names is never looked up before it is a plain local path inside the vault', () => {
  it('network, device, drive-relative and other-drive paths a runtime names are not looked up; a note of the vault is still its own', async () => {
    const f = fixture(); f.open();
    const turn = f.turnOf(session('claude'));
    await f.dw.begin(turn);
    const asked = intercept(otherDrive);
    const hostile = ['\\\\203.0.113.9\\s\\n.md', '//203.0.113.9/s/n.md', '\\\\?\\UNC\\203.0.113.9\\s\\n.md', '\\\\.\\pipe\\agentic', '\\\\?\\C:\\n.md', 'Q:n.md', 'Q:\\vault\\n.md', path.join(f.vault, 'con.md'), path.join(f.vault, 'aux', 'n.md')];
    // Claude's file_path is observed even when its hook then refuses the call; an ACP runtime's locations and path fields
    hostile.forEach((file, i) => { for (const e of claudeWrite(file, `toolu_h${i}`)) f.dw.observe(turn.actionId, 'claude', f.vault, e); });
    for (const file of hostile) for (const e of acpEdit(file)) f.dw.observe(turn.actionId, 'grok', f.vault, e);
    expect(asked).toEqual([]);
    vi.restoreAllMocks();
    for (const e of claudeWrite(f.abs(A), 'toolu_ok')) f.dw.observe(turn.actionId, 'claude', f.vault, e);
    f.save(A, '# November\n\n- written by its own tool.\n');
    await f.dw.end(turn.actionId);
    expect(f.entry(A)!.by).toMatchObject({ actionId: turn.actionId });
    expect(f.listed()).toHaveLength(1);
  });

  it('a Claude Write proposed but never completed names nothing, nor a Codex change only started or an ACP edit only pending', async () => {
    const f = fixture(); f.open();
    const turn = f.turnOf(session('claude'));
    await f.dw.begin(turn);
    // the turn was interrupted before the call's result came: only its proposal was reported
    f.dw.observe(turn.actionId, 'claude', f.vault, claudeWrite(f.abs(A), 'toolu_cut')[0]!);
    f.save(A, '# November\n\n- changed, by whom cannot be told.\n');
    await f.dw.end(turn.actionId);
    expect(f.entry(A)!.by).toBeUndefined();
    expect(f.entry(A)!.reason).toMatch(/Lattice Aspect cannot tell who changed it/);
    expect(f.writes()).toEqual([]);
    expect(reportedChange('codex', codexStarted(f.abs(A)))).toBeUndefined();
    expect(acpEdit(f.abs(A), []).map((e) => reportedChange('grok', e))).toEqual([undefined]);
    // a completed call still names its note
    expect(reportedChange('claude', claudeWrite(f.abs(A))[1]!)).toMatchObject({ paths: [f.abs(A)], failed: false });
  });

  it('resolveUnderRoot and resolveInRoots refuse a path outside their root before anything is looked up', () => {
    const root = fs.realpathSync.native(tmpDir('aos-dw2-roots-'));
    fs.writeFileSync(path.join(root, 'a.md'), '# a');
    const asked = intercept(otherDrive);
    expect(() => resolveUnderRoot(root, 'Q:n.md')).toThrow(PathScopeError);
    expect(() => resolveInRoots('\\\\203.0.113.9\\s\\n.md', [root])).toThrow(PathScopeError);
    expect(() => resolveInRoots('Q:\\n.md', [root])).toThrow(PathScopeError);
    expect(asked).toEqual([]);
    expect(resolveUnderRoot(root, 'a.md').toLowerCase()).toBe(path.join(root, 'a.md').toLowerCase());
    expect(resolveInRoots(path.join(root, 'a.md'), [root]).toLowerCase()).toBe(path.join(root, 'a.md').toLowerCase());
  });

  it('vaultPlace and the ACP answer ask nothing about a spelling the part-by-part check refuses', () => {
    const root = fs.realpathSync.native(tmpDir('aos-dw2-place-')), vault = path.join(root, 'vault'), work = path.join(root, 'work'), data = path.join(root, 'data'), home = path.join(root, 'home');
    for (const d of [vault, work, data, home]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(vault, 'a.md'), '# a');
    const asked = intercept();
    // placed by its name, without a lookup
    expect(vaultPlace([vault], [path.join(vault, 'con.md')])).toBe('note');
    // a read of it waits for the person, whatever the approvals, and nothing is asked about it
    expect(acpAnswer({ approvals: 'trusted', kind: 'read', locations: [{ path: path.join(vault, 'con.md') }], roots: [work], protectedRoots: [data, vault], vaultRead: { path: vault }, home })).toEqual({ answer: 'ask' });
    expect(acpAnswer({ approvals: 'trusted', kind: 'edit', locations: [{ path: path.join(vault, 'con.md') }], roots: [work], protectedRoots: [data, vault], vaultWrite: { path: vault }, home })).toEqual({ answer: 'ask' });
    expect(asked).toEqual([]);
    // a note there is still a note
    expect(vaultPlace([vault], [path.join(vault, 'a.md')])).toBe('note');
    expect(acpAnswer({ approvals: 'trusted', kind: 'read', locations: [{ path: path.join(vault, 'a.md') }], roots: [work], protectedRoots: [data, vault], vaultRead: { path: vault }, home })).toMatchObject({ answer: 'allow' });
  });

  it.skipIf(!WIN)('Live Activity names a network or device path from a record without looking it up', () => {
    resetPathMemos();
    const asked = intercept();
    const t = fileTarget('\\\\203.0.113.9\\s\\n.md', undefined, { roots: [] });
    expect(t).toMatchObject({ kind: 'file', path: '\\\\203.0.113.9\\s\\n.md' });
    expect(t.worktree).toBeUndefined();
    expect(validatePath('\\\\?\\UNC\\203.0.113.9\\s\\x.ts', undefined)).toEqual({ ok: true, path: '\\\\203.0.113.9\\s\\x.ts' });
    expect(canonicalPath('//203.0.113.9/s/y.ts')).toBe('\\\\203.0.113.9\\s\\y.ts');
    expect(commandTarget('cd \\\\203.0.113.9\\s && dir', undefined, { roots: [] })).toMatchObject({ kind: 'command', cwd: '\\\\203.0.113.9\\s' });
    // a managed or observed Claude turn's Grep of a network folder reaches Live Activity too
    const ctx: ParseContext = { provider: 'claude', sessionId: 's', sessionKey: 'claude:s', roots: { roots: [] }, source: 'stream', now: new Date().toISOString() };
    const obs = parseClaude(claudeRecord.call('toolu_g', 'Grep', { pattern: 'key', path: '\\\\203.0.113.9\\s' }, Date.now(), 'C:\\work'), undefined, ctx, new SessionState());
    expect(obs.length).toBeGreaterThan(0);
    expect(asked).toEqual([]);
    resetPathMemos();
  });
});

/** A stand-in layout: a vault in a parent folder, a home folder with its provider and credential folders, the app's data,
 * an agent's folder holding a junction into the stand-in .claude, a junction to the parent, and one leading out of the
 * vault to the home folder. Junctions need Windows. */
function searchLayout() {
  const root = fs.realpathSync.native(tmpDir('aos-dw2-search-'));
  const parent = path.join(root, 'parent'), vault = path.join(parent, 'vault'), home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work');
  const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  put(path.join(vault, 'notes', 'a.md'), '# a');
  put(path.join(vault, '.obsidian', 'plugins', 'sync', 'data.json'), '{"apiKey":"stand-in"}');
  put(path.join(vault, 'token.json'), '{"token":"stand-in"}');
  put(path.join(parent, 'other', 'x.txt'), 'x');
  put(path.join(home, '.claude', '.credentials.json'), '{"stand":"in"}');
  put(path.join(home, '.ssh', 'id_rsa'), 'stand-in');
  put(path.join(home, 'Documents', 'doc.txt'), 'doc');
  put(path.join(work, 'src', 'a.ts'), 'export {}');
  fs.mkdirSync(data, { recursive: true });
  let links = true;
  try {
    fs.symlinkSync(path.join(home, '.claude'), path.join(work, 'link'), 'junction');
    fs.symlinkSync(parent, path.join(root, 'jx'), 'junction');
    fs.symlinkSync(home, path.join(vault, 'out'), 'junction');
  } catch { links = false; }
  const spec = (approvals: Approvals, policy: 'workspace' | 'review', more: Partial<RuntimeSpec> = {}, protectedRoots = [data, vault, path.join(home, '.claude')]): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'x', config: { model: 'm', policy, access: 'standard', approvals, network: 'on', trustRuntime: true } as ManagedConfig, protectedRoots, ...more });
  return { root, parent, vault, home, data, work, links, spec };
}
/** What a refused search is told (claude.ts searchHoldsMessage), as a pattern: before the fix there was no such answer at all.
 * Since the third review it names the locations, which direct-writes-review3.test.ts checks. */
const HOLDS = /^This folder holds /;
const LEVELS: Array<[Approvals, 'workspace' | 'review']> = [['ask', 'review'], ['scoped', 'review'], ['trusted', 'review'], ['ask', 'workspace'], ['scoped', 'workspace'], ['trusted', 'workspace']];

describe('a search of a folder that holds a protected location is refused, at every level', () => {
  it('Grep and Glob of the vault\'s parent, the home folder or a folder above them are refused; with no grant, reading the vault, or changing it', () => {
    const l = searchLayout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    const grants: Array<[string, Partial<RuntimeSpec>]> = [['no vault grant', {}], ['reading the vault', { vaultRead: { path: l.vault } }], ['changing its notes', { vaultRead: { path: l.vault }, vaultWrite: { path: l.vault } }]];
    for (const [approvals, policy] of LEVELS) for (const [grant, more] of grants) {
      const s = l.spec(approvals, policy, more), at = `${approvals}/${policy}/${grant}`;
      for (const folder of [l.parent, l.home, l.root]) {
        expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: folder }), `${at}: Grep ${folder}`).toMatch(HOLDS);
        expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: folder, glob: '*.json', output_mode: 'content', '-o': true }), `${at}: Grep -o ${folder}`).toMatch(HOLDS);
        expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*', path: folder }), `${at}: Glob ${folder}`).toMatch(HOLDS);
      }
      // the canonical input is refused the same way (the hook, the permission prompt and its answer all go through it)
      expect(() => canonicalClaudeInput(s, 'Grep', { pattern: 'key', path: l.parent }), at).toThrow(HOLDS);
      // a folder that holds nothing protected, and a single file, are searched as before
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: path.join(l.parent, 'other') }), at).toBeUndefined();
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: path.join(l.parent, 'other', 'x.txt') }), at).toBeUndefined();
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: path.join(l.home, 'Documents') }), at).toBeUndefined();
      expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*.ts' }), at).toBeUndefined();
    }
    expect(searchHoldsMessage([{ path: l.data, what: 'Lattice Aspect\'s data' }])).toMatch(HOLDS);
  });

  it('the agent\'s own folder when a Glob names none, a relative path, ".." and any case or separator', () => {
    const l = searchLayout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    // a Glob with no path lists the agent's folder: refused when that folder holds a protected location
    expect(claudeToolAllowed({ ...l.spec('trusted', 'workspace'), cwd: l.parent }, 'Glob', { pattern: '**/*' })).toMatch(HOLDS);
    expect(claudeToolAllowed(l.spec('trusted', 'workspace'), 'Glob', { pattern: '**/*' })).toBeUndefined();
    // relative to the agent's folder
    expect(claudeToolAllowed({ ...l.spec('trusted', 'workspace'), cwd: l.root }, 'Grep', { pattern: 'key', path: 'parent' })).toMatch(HOLDS);
    expect(claudeToolAllowed({ ...l.spec('trusted', 'workspace'), cwd: l.root }, 'Glob', { pattern: '*.md', path: 'home' })).toMatch(HOLDS);
    expect(claudeToolAllowed({ ...l.spec('trusted', 'workspace'), cwd: l.root }, 'Grep', { pattern: 'key', path: '.' })).toMatch(HOLDS);
    // ".." is no path the check accepts at all
    expect(claudeToolAllowed(l.spec('trusted', 'workspace'), 'Grep', { pattern: 'key', path: '..' })).toBeDefined();
    expect(claudeToolAllowed({ ...l.spec('trusted', 'workspace'), cwd: path.join(l.parent, 'other') }, 'Glob', { pattern: '**/*', path: '..' })).toBeDefined();
    if (WIN) {
      expect(claudeToolAllowed(l.spec('trusted', 'workspace'), 'Grep', { pattern: 'key', path: l.parent.toUpperCase().replace(/\\/g, '/') })).toMatch(HOLDS);
      expect(claudeToolAllowed(l.spec('trusted', 'workspace'), 'Glob', { pattern: '**/*', path: `${l.home.toLowerCase()}\\` })).toMatch(HOLDS);
    }
  });

  it.skipIf(!WIN)('junctions: one to the vault\'s parent and one leading out of the vault are refused; one inside a searched folder is not walked', (ctx) => {
    const l = searchLayout();
    if (!l.links) ctx.skip();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    const writing = l.spec('trusted', 'workspace', { vaultRead: { path: l.vault }, vaultWrite: { path: l.vault } });
    for (const s of [l.spec('ask', 'review'), writing]) {
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: path.join(l.root, 'jx') })).toMatch(HOLDS);
      expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*', path: path.join(l.root, 'jx') })).toMatch(HOLDS);
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: path.join(l.vault, 'out') })).toMatch(HOLDS);
      // ripgrep follows no link without --follow, which Claude Code does not pass (measured with ripgrep 15.1 on a
      // temporary folder, 2026-11-10): the agent's folder holding a junction into .claude is searched without it
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: l.work })).toBeUndefined();
    }
  });

  it('the vault an agent may change keeps its own rules: its folders are searched with notes only and "!.*", its parent is not', () => {
    const l = searchLayout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    const writing = l.spec('trusted', 'workspace', { vaultRead: { path: l.vault }, vaultWrite: { path: l.vault } });
    // (Trusted in a role that writes runs open since 2026-11-11: the credential-like names are what is added after "!.*")
    expect(canonicalClaudeInput(writing, 'Grep', { pattern: 'key', path: l.vault, glob: '**/*.md' })).toMatchObject({ glob: `**/*.md !.* ${GREP_SECRET_EXCLUDES.join(' ')}` });
    expect(claudeToolAllowed(writing, 'Glob', { pattern: '**/*.md', path: l.vault })).toBeUndefined();
    expect(claudeToolAllowed(writing, 'Grep', { pattern: 'key', path: path.join(l.vault, 'notes'), glob: '*.md' })).toBeUndefined();
    expect(claudeToolAllowed(writing, 'Grep', { pattern: 'key', path: l.parent, glob: '**/*.md' })).toMatch(HOLDS);
  });

  it('the home folder\'s credential folders count even when none of them is a protected root', () => {
    const l = searchLayout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    const s = l.spec('trusted', 'workspace', {}, [l.data]);
    expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: l.home })).toMatch(HOLDS);
    expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*', path: l.home })).toMatch(HOLDS);
    expect(claudeToolAllowed(s, 'Grep', { pattern: 'key', path: path.join(l.home, 'Documents') })).toBeUndefined();
  });

  it('Grok and Hermes: a read or search of a folder holding a protected location is refused, and so is deleting the vault\'s parent while notes may change', () => {
    const l = searchLayout();
    const ask = (kind: string, where: string, more: Partial<Parameters<typeof acpAnswer>[0]> = {}) => acpAnswer({ approvals: 'trusted', kind, locations: [{ path: where }], roots: [l.work], protectedRoots: [l.data, l.vault, path.join(l.home, '.claude')], home: l.home, ...more });
    for (const kind of ['read', 'search']) {
      expect(ask(kind, l.parent).answer, `${kind} parent`).toBe('refuse');
      expect(ask(kind, l.parent, { vaultRead: { path: l.vault } }).answer, `${kind} parent, reading the vault`).toBe('refuse');
      expect(ask(kind, l.parent, { vaultRead: { path: l.vault }, vaultWrite: { path: l.vault } }).answer, `${kind} parent, changing notes`).toBe('refuse');
      expect(ask(kind, l.home).answer, `${kind} home`).toBe('refuse');
      expect(ask(kind, l.home, { protectedRoots: [l.data] }).answer, `${kind} home, its credential folders only`).toBe('refuse');
      expect(ask(kind, l.root).answer, `${kind} the folder above all`).toBe('refuse');
      expect(ask(kind, l.work).answer, `${kind} an ordinary folder`).toBe('allow');
    }
    expect(ask('delete', l.parent, { vaultRead: { path: l.vault }, vaultWrite: { path: l.vault } }).answer).toBe('refuse');
    expect(ask('move', l.parent, { rawInput: { from: l.parent, to: path.join(l.work, 'moved') }, vaultRead: { path: l.vault }, vaultWrite: { path: l.vault } }).answer).toBe('refuse');
    // a note of the vault is read, and changed while notes may change, as before
    expect(ask('read', path.join(l.vault, 'notes', 'a.md'), { vaultRead: { path: l.vault } }).answer).toBe('allow');
    expect(ask('edit', path.join(l.vault, 'notes', 'a.md'), { vaultRead: { path: l.vault }, vaultWrite: { path: l.vault } }).answer).toBe('allow');
  });
});

describe('N2: a turn\'s first look runs in slices, and the turn starts only once it is complete', () => {
  it('gives the event loop back while it copies the notes, and opens the turn only when every note has its copy', async () => {
    const f = fixture(); f.open();
    f.bulk(400);
    const turn = f.turnOf(session('grok'));
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    try {
      const begun = f.dw.begin(turn);
      expect(f.dw.open()).not.toContain(turn.actionId);
      await begun;
    } finally { clearInterval(timer); }
    expect(ticks).toBeGreaterThan(0);
    expect(f.dw.open()).toEqual([turn.actionId]);
    expect(fs.readdirSync(path.join(f.shadow(), 'blobs')).length).toBeGreaterThanOrEqual(403);
    f.save(A, '# November\n\n- during the turn.\n');
    expect((await f.dw.end(turn.actionId)).map((c) => c.path)).toEqual([A]);
  });

  it('an end that comes while a look runs waits for it: every change is listed once, for the turn that ran', async () => {
    const f = fixture(); f.open();
    const a = f.turnOf(session('grok')), b = f.turnOf(session('grok'));
    await f.dw.begin(a);
    f.save(A, '# November\n\n- during a.\n');
    f.bulk(300);
    const begun = f.dw.begin(b);
    await nextLoopTurn();
    expect(looking(f.dw)).toBe(true);
    expect(await f.dw.end(a.actionId)).toEqual([]);
    await begun;
    expect(f.dw.open()).toEqual([b.actionId]);
    expect(await f.dw.end(b.actionId)).toEqual([]);
    const listed = f.listed();
    expect(listed).toHaveLength(301);
    expect(new Set(listed.map((p) => p.targetNotePath)).size).toBe(301);
    expect(listed.every((p) => p.direct!.during.map((t) => t.actionId).join() === a.actionId)).toBe(true);
    expect(fs.existsSync(f.shadow())).toBe(false);
  });

  it('a note the app itself writes while the look runs is never listed', async () => {
    const f = fixture(); f.open();
    f.bulk(300);
    const turn = f.turnOf(session('grok'));
    const begun = f.dw.begin(turn);
    await nextLoopTurn();
    expect(looking(f.dw)).toBe(true);
    const home = f.ctx.vault.readNote(VAULT_WHO.ownerCli(), C);
    expect(f.ctx.vault.write(VAULT_WHO.ownerCli(), { path: C, content: '# Home\n\nSaved in the app while the copy was taken.\n', baseHash: home.hash, why: 'editor' })).toMatchObject({ ok: true });
    await begun;
    expect(await f.dw.end(turn.actionId)).toEqual([]);
    expect(f.listed()).toEqual([]);
  });

  it('refuses, instead of starting a turn with no shadow, when the vault or its history store is not there', async () => {
    const f = fixture(); f.open();
    vi.spyOn(f.ctx.vault, 'available', 'get').mockReturnValue(false);
    await expect(f.dw.begin(f.turnOf(session('grok')))).rejects.toThrow(/history store/);
    expect(f.dw.open()).toEqual([]);
  });
});

describe('the residuals taken now', () => {
  it('past its time limit, the startup comparison says in System › Health\'s Vault row what is not listed, for a week', async () => {
    const f = fixture(); f.open();
    const stale = f.turnOf(session('grok'));
    await f.dw.begin(stale);
    f.save(A, '# November\n\n- changed.\n');
    let t = Date.now();
    const again = new DirectVaultWrites({ vault: new VaultService(f.vault, { historyDir: path.dirname(f.ctx.vault.history!.dir) }), memory: f.ctx.memory, trust: f.ctx.trust, store: f.ctx.store, now: () => (t += 60_000) });
    expect(await again.settleUnfinished({ limitMs: 120_000 })).toEqual([]);
    expect(again.unlisted()?.sentence).toBe('What changed since the turn of Grok · grok agent that did not finish is not listed in Memory review and cannot be undone there: Lattice Aspect could not compare your notes within 120 s of starting.');
    const report = await f.ctx.health.run('vault');
    expect(report.rows.find((r) => r.id === 'vault:direct')).toMatchObject({ state: 'warning', title: 'Changes not listed', sentence: expect.stringMatching(/^What changed since the turn of Grok · grok agent that did not finish is not listed in Memory review/) });
    // a week later it is not said any more
    const later = new DirectVaultWrites({ vault: new VaultService(f.vault, { historyDir: path.dirname(f.ctx.vault.history!.dir) }), memory: f.ctx.memory, trust: f.ctx.trust, store: f.ctx.store, now: () => t + UNLISTED_NOTICE_MS + 1 });
    expect(later.unlisted()).toBeUndefined();
  });

  it('Local · Hermes\' Trusted line no longer says a vault edit is refused while the owner lets agents change notes', () => {
    const line = hermesApprovalsDetail(true, 'trusted');
    expect(line).not.toMatch(/an edit in your notes vault or the protected folders \(refused\)/);
    expect(line).toMatch(/While you let your agents change your notes, it changes notes there/);
    expect(line).toMatch(/The app says yes, once each, to every request Hermes sends/);
  });

  it.skip('the trust model\'s rule 6 says which writes are in its record and where the rest are', () => {
    const doc = fs.readFileSync(path.join(process.cwd(), 'docs', 'TRUST-MODEL.md'), 'utf8');
    const rule = /^6\. (.+(?:\r?\n {3}.+)*)/m.exec(doc)?.[1]?.replace(/\s+/g, ' ') ?? '';
    expect(rule).not.toBe('Every vault read and write is recorded in the app\'s own state. A read that cannot be recorded does not happen.');
    expect(rule).toMatch(/history/);
    expect(rule).toMatch(/event log/);
  });
});
