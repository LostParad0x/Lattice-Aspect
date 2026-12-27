import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// What this file checks is a turn's text and folders, not the repository observation around each turn. That observation is
// most of a stand-in turn's time and the part a busy PC breaks: two evidence-worker jobs running Git per turn, 0.4 to 1.6 s
// each (measured 2026-11-11, the day this file ran past its 60 s limit beside other suites). Here it answers at once that
// nothing could be observed, as for a folder Git cannot read; managed-service and the managed evidence tests cover it.
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import { ManagedSessions, readsFilesItself, vaultReadLine } from '../agents/managed/service.js';
import { grokArgs, VAULT_NOT_NOTES } from '../agents/managed/grok.js';
import { AntigravityManagedAdapter } from '../agents/managed/antigravity.js';
import { NEBULA_DENY, type AntigravityPaths } from '../agents/managed/antigravity-settings.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { UNNAMED_PROJECT } from '../trust/service.js';
import { looksLikeSecretPath, SECRET_FILE_GLOBS, SECRET_FILE_PATTERNS } from '../lib/paths.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../shared/trust.js';
import type { ManagedConfig, ManagedSession } from '../../shared/unified.js';
import { submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';
import { AGY_HELP } from './fixtures/cli-help.js';

// Direct reading of the vault folder for an agent the owner let read the whole vault (2026-11-10): the trust model
// decides (TrustService.readsWholeVault), the turn carries the folder (RuntimeSpec.vaultRead), Grok's two Read denies of
// that folder go for its notes (its .obsidian, .git and .trash folders and credential-like files stay denied), Gemini is
// never handed it (review of 2026-11-10: agy would write there too), and the runtimes that read files themselves are told
// where the notes are in a line the user's stored message never holds. Stand-ins only; no real agent CLI is started.
const USER = { kind: 'user' as const };
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });

const FILES = { '00 - Start Here/Home.md': '# Home\n', '03 - Projects/Project A.md': '# Project A\n', '05 - Timeline/2026-11.md': '# November\n' };
const session = (provider: ManagedSession['provider'], config: Partial<ManagedConfig> = {}): Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'> => ({ id: randomUUID().replace(/-/g, ''), provider, projectId: 'proj_a', config: { model: 'm', policy: 'review', trustRuntime: true, ...config } as ManagedConfig });

describe('the trust model decides who reads the whole vault', () => {
  const setup = () => {
    const h = testApp({ vault: true, vaultFiles: FILES });
    h.ctx.store.state.projects.push({ id: 'proj_a', name: 'Project A', vaultNotePath: '03 - Projects/Project A.md', archived: false } as never);
    return h;
  };

  it('no by default; yes with the whole vault for the owner\'s agents; no again once it is withdrawn', () => {
    const { ctx } = setup(), agent = session('grok');
    expect(ctx.trust.readsWholeVault(agent)).toBe(false);
    const grant = ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    expect(ctx.trust.readsWholeVault(agent)).toBe(true);
    expect(ctx.trust.readsWholeVault(session('claude'))).toBe(true);
    ctx.trust.withdraw(USER, grant.id);
    expect(ctx.trust.readsWholeVault(agent)).toBe(false);
  });

  it('no for a grant of the essentials only, or of the other area only', () => {
    const { ctx } = setup(), agent = session('claude');
    ctx.trust.give(USER, { subject: { level: 'agents' }, scopes: [{ area: 'essentials' }], actions: ['read', 'search'], network: true });
    expect(ctx.trust.readsWholeVault(agent)).toBe(false);
    ctx.trust.give(USER, { subject: { level: 'agents' }, scopes: [{ area: 'other' }], actions: ['read', 'search'], network: true });
    // the other area and the essentials, but no project that is not the agent's own
    expect(ctx.trust.readsWholeVault(agent)).toBe(false);
  });

  it('asks about a project no note or grant can name: neither its own project, a similar name nor a grant naming one project answers', () => {
    const { ctx } = setup();
    ctx.store.state.projects.push({ id: 'proj_b', name: 'Another Project', vaultNotePath: '03 - Projects/Another Project.md', archived: false } as never);
    const similar = { ...session('claude'), projectId: 'proj_b' }, plainAgent = session('claude');
    expect(UNNAMED_PROJECT).toContain('/');
    // a project whose name is close to the old probe ("another project"), with a grant of only the other area
    ctx.trust.give(USER, { subject: { level: 'agents' }, scopes: [{ area: 'other' }], actions: ['read', 'search'], network: true });
    expect(ctx.trust.readsWholeVault(similar)).toBe(false);
    // the other area plus a grant naming that one project: the old probe's key was covered by it (shown by decide), the new one is not
    ctx.trust.give(USER, { subject: { level: 'agents' }, scopes: [{ area: 'other' }, { area: 'project', key: 'Another Project' }], actions: ['read', 'search'], network: true });
    const old = ctx.trust.decide({ principal: ctx.trust.agent(plainAgent), resource: { kind: 'vault', area: { kind: 'project', key: 'another project' } }, action: 'read' });
    expect(old.allow).toBe(true);
    expect(ctx.trust.readsWholeVault(plainAgent)).toBe(false);
    expect(ctx.trust.readsWholeVault(similar)).toBe(false);
    // only a scope covering every project answers it
    ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    expect(ctx.trust.readsWholeVault(plainAgent)).toBe(true);
    expect(ctx.trust.readsWholeVault(similar)).toBe(true);
  });

  it('no for an agent that can reach the network when the grant does not hold with the network on', () => {
    const { ctx } = setup();
    ctx.trust.give(USER, { ...WHOLE_VAULT_FOR_AGENTS, network: false });
    // Grok runs unconfined (counts as online); a Claude agent kept to its folder with the network off is offline
    expect(ctx.trust.readsWholeVault(session('grok'))).toBe(false);
    expect(ctx.trust.readsWholeVault(session('claude', { access: 'restricted', network: 'off' }))).toBe(true);
  });
});

describe('Grok: the two Read denies of the vault folder go for its notes, everything else there stays denied', () => {
  const config: ManagedConfig = { model: 'grok-4.6', policy: 'review', access: 'standard', trustRuntime: true };
  const denied = (args: string[]) => args.filter((_, i) => args[i - 1] === '--deny');
  it('only for that one folder, matched without regard to case or slashes', () => {
    const roots = ['C:\\AgenticOS\\data', 'C:\\Dev\\Vault'];
    const plain = grokArgs({ config, protectedRoots: roots }, 'C:\\Users\\x');
    expect(plain).toEqual(expect.arrayContaining(['Read(C:/Dev/Vault/**)', 'Read(C:/Dev/Vault)', 'Edit(C:/Dev/Vault/**)', 'Edit(C:/Dev/Vault)']));
    const reading = grokArgs({ config, protectedRoots: roots, vaultRead: { path: 'c:/dev/vault/' } }, 'C:\\Users\\x');
    expect(reading).not.toContain('Read(C:/Dev/Vault/**)');
    expect(reading).not.toContain('Read(C:/Dev/Vault)');
    expect(reading).toEqual(expect.arrayContaining(['Edit(C:/Dev/Vault/**)', 'Edit(C:/Dev/Vault)', 'Read(C:/AgenticOS/data/**)', 'Read(C:/AgenticOS/data)', 'Read(C:/Users/x/.grok/auth.json)', 'MCPTool(*)', 'WebFetch']));
    // everything else exactly as before: both lists without their "--deny Read(<vault>...)" pairs are the same
    const withoutVaultReads = (args: string[]) => args.filter((a, i) => !/^Read\(C:\/Dev\/Vault/.test(a) && !(a === '--deny' && /^Read\(C:\/Dev\/Vault/.test(args[i + 1] ?? '')));
    expect(withoutVaultReads(plain)).toEqual(withoutVaultReads(reading));
    // a folder it is not keeps all four
    expect(grokArgs({ config, protectedRoots: roots, vaultRead: { path: 'C:\\Dev\\Vault2' } }, 'C:\\Users\\x')).toEqual(plain);
  });

  it('keeps Read denies under the vault for its .obsidian, .git and .trash folders and for files that look like credentials', () => {
    const reading = denied(grokArgs({ config, protectedRoots: ['C:\\Dev\\Vault'], vaultRead: { path: 'C:\\Dev\\Vault' } }, 'C:\\Users\\x'));
    const underVault = reading.filter((r) => r.startsWith('Read(C:/Dev/Vault'));
    expect(underVault).toEqual(VAULT_NOT_NOTES.map((g) => `Read(C:/Dev/Vault/${g})`));
    expect(underVault).toEqual(expect.arrayContaining(['Read(C:/Dev/Vault/.obsidian/**)', 'Read(C:/Dev/Vault/.git/**)', 'Read(C:/Dev/Vault/**/.git/**)', 'Read(C:/Dev/Vault/.trash/**)', 'Read(C:/Dev/Vault/**/*.kdbx)', 'Read(C:/Dev/Vault/**/*.pem)', 'Read(C:/Dev/Vault/**/*.key)', 'Read(C:/Dev/Vault/**/.env*)']));
    // and nothing of the kind without the grant: the whole folder is denied then
    expect(denied(grokArgs({ config, protectedRoots: ['C:\\Dev\\Vault'] }, 'C:\\Users\\x')).filter((r) => r.startsWith('Read(C:/Dev/Vault'))).toEqual(['Read(C:/Dev/Vault/**)', 'Read(C:/Dev/Vault)']);
  });
});

describe('what direct reading never opens mirrors what the app refuses (files/service.ts, lib/paths.ts)', () => {
  // the smallest path a glob matches: "**/" as one folder, a trailing "/**" as one file, and each "*" as nothing or one letter
  const smallest = (glob: string, fill: string) => glob.replace(/^\*\*\//, 'notes/').replace(/\/\*\*$/, '/x').replace(/\*/g, fill);
  it('each glob\'s smallest match is a path the app refuses, and each of the app\'s patterns has a glob', () => {
    for (const g of SECRET_FILE_GLOBS) expect(['', 'x'].some((f) => looksLikeSecretPath(smallest(g, f))), g).toBe(true);
    for (const re of SECRET_FILE_PATTERNS) expect(SECRET_FILE_GLOBS.some((g) => ['', 'x'].some((f) => re.test(smallest(g, f)))), String(re)).toBe(true);
    for (const g of VAULT_NOT_NOTES) expect(g, g).not.toMatch(/\.md$/i);
  });

  const matchesGlob = (path as unknown as { matchesGlob?: (p: string, g: string) => boolean }).matchesGlob;
  it.skipIf(!matchesGlob)('matched as globs: the notes stay readable; the settings, history, bin and key files do not', () => {
    const caught = (p: string) => VAULT_NOT_NOTES.some((g) => matchesGlob!(p, g));
    for (const note of ['00 - Start Here/Home.md', '03 - Projects/Lattice Aspect.md', '01 - Personal/Keys and passwords.md', '05 - Timeline/2026-11.md', 'Credentials plan.md', 'Secrets.md', 'attachments/diagram.png'])
      expect(caught(note), note).toBe(false);
    for (const kept of ['.obsidian/plugins/sync/data.json', '.obsidian/app.json', '.git/config', 'sub/repo/.git/HEAD', '.trash/old.md', 'vault.kdbx', 'certs/server.pem', 'keys/api.key', '.env', 'tools/.env.local', 'id_rsa', 'cloud/credentials.json', 'config/secrets.yaml', '.aws/credentials', 'token.json', '.npmrc', '.netrc', 'deploy/prod.env', '.git-credentials', '.ssh/known_hosts'])
      expect(caught(kept), kept).toBe(true);
  });
});

describe('Gemini: never handed the vault folder (review of 2026-11-10)', () => {
  const STAND_IN = `
const fs = require('fs'), path = require('path');
const root = process.env.AOS_FIXTURE_ROOT, args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('1.5.3\\n'); process.exit(0); }
if (args[0] === '--help') { process.stderr.write(${JSON.stringify(AGY_HELP)} + '\\n'); process.exit(0); }
fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({ args }) + '\\n');
const id = 'c0ffee00-1111-4222-8333-444455556666', out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
out({ event: 'init', conversation_id: id, init: { cwd: process.cwd(), tools: ['view_file'], permission_mode: 'request-review' } });
let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => { if (!input) return; fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({ input }) + '\\n'); out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'done' } }); });
`;
  const sink = (): RuntimeSink & { policy?: any } => { const s: RuntimeSink & { policy?: any } = { binding: (_i, p) => { s.policy = p; }, acknowledged: () => undefined, event: () => undefined, request: () => undefined, resolved: () => undefined }; return s; };
  it('no --add-dir for it in Standard Local or Project Restricted, and nothing in its policy says it is in its workspace', async () => {
    const root = tmpDir('aos-nebula-vault-'), work = path.join(root, 'work'), vault = path.join(root, 'vault'); fs.mkdirSync(work); fs.mkdirSync(vault);
    const home = path.join(root, 'home'), paths: AntigravityPaths = { settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), customization: path.join(home, '.gemini', 'config') };
    fs.mkdirSync(path.dirname(paths.settings), { recursive: true }); fs.mkdirSync(paths.customization, { recursive: true });
    fs.writeFileSync(paths.settings, JSON.stringify({ permissions: { deny: [...NEBULA_DENY] } }));
    const script = path.join(root, 'agy.cjs'); fs.writeFileSync(script, STAND_IN);
    const adapter = new AntigravityManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, paths, { ...process.env, AOS_FIXTURE_ROOT: root });
    const calls = () => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.args);
    const spec = (config: Partial<ManagedConfig>): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'hello', vaultRead: { path: vault }, config: { model: 'gemini-fixture-high', policy: 'review', trustRuntime: true, ...config } as ManagedConfig });
    const s1 = sink(), h1 = adapter.start(spec({ access: 'standard', network: 'on' }), s1);
    try { expect(await h1.done).toMatchObject({ state: 'finished' }); } finally { await h1.close(); }
    expect(calls()[0].args.some((a: string) => a.startsWith('--add-dir='))).toBe(false);
    expect(calls()[0].args.join(' ')).not.toContain(vault);
    expect(s1.policy.runtime.addDirs).toBeUndefined();
    expect(JSON.stringify(s1.policy)).not.toContain(vault.replace(/\\/g, '\\\\'));
    expect(s1.policy.limitations.join(' ')).not.toMatch(/vault/i);
    const s2 = sink(), h2 = adapter.start(spec({ access: 'restricted' }), s2);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    expect(calls()[1].args.some((a: string) => a.startsWith('--add-dir='))).toBe(false);
  }, 60_000);
});

describe('the turn: the folder and the line, never in the user\'s stored message', () => {
  it('names the runtimes that read files themselves', () => {
    const base = { model: 'm', policy: 'review' as const, trustRuntime: true as const };
    expect(readsFilesItself({ provider: 'grok', config: base })).toBe(true);
    expect(readsFilesItself({ provider: 'cursor', config: base })).toBe(false);
    expect(readsFilesItself({ provider: 'local', config: { ...base, localRuntime: 'hermes' } })).toBe(true);
    // Gemini is never handed the folder, in either mode, so it is never told it may read it there
    expect(readsFilesItself({ provider: 'antigravity', config: { ...base, access: 'standard' } })).toBe(false);
    expect(readsFilesItself({ provider: 'antigravity', config: { ...base, access: 'restricted' } })).toBe(false);
    for (const provider of ['claude', 'codex', 'local'] as const) expect(readsFilesItself({ provider, config: base }), provider).toBe(false);
  });

  it('with the owner\'s whole-vault grant: Grok\'s turn carries the folder and the line, the stored message is the user\'s own; without it, neither', async () => {
    const h = testApp({ vault: true, vaultFiles: FILES }); void h.ctx.rooms.stop();
    const specs: RuntimeSpec[] = [];
    const capture: RuntimeAdapter = { id: 'capture', start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      specs.push(s);
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
      sink.process?.({ pid: 700621, createdAt: '133700000000000621', executable: 'C:\\synthetic\\runtime.exe' });
      // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
      // follows waits for that submission
      const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(s.nativeId ?? `native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
      setTimeout(() => void submitted.then((ok) => { if (ok) finish({ state: 'finished' }); }), 5);
      return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => 'fixture' };
    } };
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { grok: capture, claude: capture }, trust: h.ctx.trust, checkWriter: async () => undefined });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const turn = async (id: string, text: string) => { const n = specs.length; await managed.send(id, { idempotencyKey: randomUUID(), text }); await waitFor(() => (specs.length === n + 1 && managed.get(id).execution === 'finished') || undefined, 30_000); return specs[n]!; };
    const grok = managed.create({ provider: 'grok', idempotencyKey: randomUUID(), config: { model: 'grok-4.6', policy: 'review', trustRuntime: true } });
    const claude = managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });

    const before = await turn(grok.id, 'What is in my notes?');
    expect(before.vaultRead).toBeUndefined();
    expect(before.text).toBe('What is in my notes?');

    const grant = h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    const vault = h.config.vaultPath!;
    const reading = await turn(grok.id, 'Read my notes.');
    expect(reading.vaultRead).toEqual({ path: vault });
    expect(reading.text).toBe(`${vaultReadLine(vault)}\n\nRead my notes.`);
    expect(reading.text.startsWith(`[Lattice Aspect] The owner's notes are in ${vault}. You may read the notes there. Do not change them: propose a change with vault_propose if you have that tool, otherwise say in your reply what you would change.`)).toBe(true);
    // the user's own message, as stored and as the conversation shows it, is unchanged
    const stored = h.ctx.orchestration.store.state.managed.actions.find((a) => a.id === reading.actionId)!;
    expect(stored.text).toBe('Read my notes.');
    const journal = managed.messageJournal().events.filter((e) => e.actionId === reading.actionId && e.kind === 'user');
    expect(journal.map((e) => e.text)).toEqual(['Read my notes.']);
    expect(JSON.stringify(managed.messageJournal().events)).not.toContain('[Lattice Aspect] The owner\'s notes');

    // a runtime with its own channel and path checks (Claude) carries the folder but is not told to read files
    const claudeTurn = await turn(claude.id, 'Hello.');
    expect(claudeTurn.vaultRead).toEqual({ path: vault });
    expect(claudeTurn.text).toBe('Hello.');

    // the vault tools switched off: no direct reading either
    h.config.vault = { ...h.config.vault, tools: false } as typeof h.config.vault;
    expect((await turn(grok.id, 'Again.')).vaultRead).toBeUndefined();
    h.config.vault = { ...h.config.vault, tools: true } as typeof h.config.vault;
    h.ctx.trust.withdraw(USER, grant.id);
    const after = await turn(grok.id, 'Once more.');
    expect(after.vaultRead).toBeUndefined();
    expect(after.text).toBe('Once more.');
  }, 60_000);
});
