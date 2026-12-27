import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// What this file checks is what each turn is handed and what is listed after it, not the repository observation around
// each turn. That observation is most of a stand-in turn's time and the part a busy PC breaks: two evidence-worker jobs
// running Git per turn, 0.4 to 1.6 s each (measured 2026-11-11, the day a 10 s wait here ran out with seven files on two
// workers). Here it answers at once that nothing could be observed; managed-service and the managed evidence tests cover it.
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import { ManagedSessions, vaultLineWithdrawn, vaultReadLine, vaultWriteLine } from '../agents/managed/service.js';
import { canonicalClaudeInput, claudePermissionDecision, claudeToolAllowed, vaultNoteFilter } from '../agents/managed/claude.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { grokArgs, VAULT_NOT_NOTES } from '../agents/managed/grok.js';
import { AntigravityManagedAdapter } from '../agents/managed/antigravity.js';
import { NEBULA_DENY, type AntigravityPaths } from '../agents/managed/antigravity-settings.js';
import { runLocalTool } from '../agents/managed/local-tools.js';
import { AcpUpdates } from '../agents/managed/acp-turn.js';
import { hostTools } from '../agents/managed/host-tools.js';
import { vaultProposeFor } from '../vault/propose-tool.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../shared/trust.js';
import type { ManagedConfig, ManagedSession } from '../../shared/unified.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { testApp, tmpDir, waitFor } from './helpers.js';
import { expectHermesPrompt } from './hermes-prompt.js';
import { AGY_HELP } from './fixtures/cli-help.js';

// Direct writes of the vault's notes, runtime by runtime (the owner, 2026-11-10): a Trusted agent with the owner's grant may
// change notes with its own tools, and what it changed is listed after its turn with the earlier version restorable; any
// other agent is refused or proposes, exactly as before. Stand-ins and temporary vaults only; no real agent CLI is started.
const USER = { kind: 'user' as const };
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });
const FILES: Record<string, string> = { '00 - Start Here/Home.md': '# Home\n', '03 - Projects/Project A.md': '# Project A\n\nIntro.\n', '05 - Timeline/2026-11.md': '# November\n', '.obsidian/app.json': '{}' };
const NOTE = '05 - Timeline/2026-11.md', OTHER = '03 - Projects/Project A.md';

function app() {
  const h = testApp({ vault: true, vaultFiles: FILES }); void h.ctx.rooms.stop();
  const vault = h.config.vaultPath!;
  const abs = (rel: string) => path.join(vault, ...rel.split('/'));
  return { ...h, vault, abs, read: (rel: string) => fs.readFileSync(abs(rel), 'utf8'), direct: () => h.ctx.memory.list().filter((p) => p.appliedBy === 'direct') };
}

/** What a runtime's tools do once its gate let the write through: here, the stand-in changes the note itself. */
function writeAsRuntime(file: string, text: string) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); const t = Date.now() / 1000 + 30; fs.utimesSync(file, t, t); }

describe('through the managed service: the turn, the line and the listing after it', () => {
  it('a Trusted agent with the grant is handed the vault for writing on every runtime that offers Trusted; its change is listed and undone; anyone else is not', async () => {
    const h = app();
    const specs: RuntimeSpec[] = [];
    // A stand-in runtime: when the turn hands it the vault for writing, it changes one note there as its own tools would,
    // and reports that tool call the way its real adapter does (claude.ts, acp-turn.ts, cursor.ts, antigravity.ts); while
    // it runs something else changes another note, which nothing it reported names (review of 2026-11-10).
    const report = (runtime: string, file: string, sink: RuntimeSink) => {
      if (runtime === 'claude') for (const phase of ['proposed', 'completed']) sink.event({ kind: 'change', text: 'Write', sourceId: `m:${phase}`, itemId: 'toolu_1', nativeTurnId: 'turn', detail: { phase, name: 'Write', arguments: { file_path: file, content: 'x' }, ...(phase === 'completed' ? { error: false } : {}) } });
      else if (runtime === 'grok' || runtime === 'local') { const u = new AcpUpdates(sink, () => 'turn', runtime); u.update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Edit the timeline', kind: 'edit', status: 'pending', locations: [{ path: file }], rawInput: { path: file } }); u.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' }); }
      else if (runtime === 'antigravity') sink.event({ kind: 'change', text: 'write_to_file', sourceId: 'step-1:completed', itemId: 'step-1', nativeTurnId: 'turn', detail: { phase: 'completed', tool: 'write_to_file', stepType: 'TOOL' } });
    };
    const capture = (runtime: string): RuntimeAdapter => ({ id: `capture-${runtime}`, start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      specs.push(s);
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
      // as every real adapter does, nothing is submitted (and so nothing written) before beforeSubmit, which since
      // 2026-11-12 (send speed) joins the checks begun beside the runtime's start, the copy of the notes among them
      void (async () => {
        sink.process?.({ pid: 700631, createdAt: '133700000000000631', executable: 'C:\\synthetic\\runtime.exe' });
        try { await sink.beforeSubmit?.(); } catch (error) { finish({ state: 'failed', error: (error as Error).message }); return; }
        sink.stage?.('submission-begun'); sink.identified?.(s.nativeId ?? `native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`);
        if (s.vaultWrite) {
          const own = path.join(s.vaultWrite.path, ...NOTE.split('/'));
          writeAsRuntime(own, `# November\n\n- written by ${s.config.model}\n`);
          report(runtime, own, sink);
          writeAsRuntime(path.join(s.vaultWrite.path, ...OTHER.split('/')), `# Project A\n\nChanged by something else during ${s.config.model}'s turn.\n`);
        }
        setTimeout(() => finish({ state: 'finished' }), 5);
      })();
      return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => 'fixture' };
    } });
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { grok: capture('grok'), claude: capture('claude'), antigravity: capture('antigravity'), local: capture('local'), codex: capture('codex') }, trust: h.ctx.trust, directWrites: h.ctx.directWrites, checkWriter: async () => undefined });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const turn = async (id: string, text: string) => { const n = specs.length; await managed.send(id, { idempotencyKey: randomUUID(), text }); await waitFor(() => (specs.length === n + 1 && managed.get(id).execution === 'finished') || undefined, 30_000); return specs[n]!; };
    const make = (provider: ManagedSession['provider'], config: Partial<ManagedConfig>) => managed.create({ provider, title: `${provider} builder`, idempotencyKey: randomUUID(), config: { policy: 'workspace', trustRuntime: true, ...config } as ManagedConfig });

    const trusted = {
      grok: make('grok', { model: 'grok-4.6', access: 'standard', approvals: 'trusted', network: 'on' }),
      claude: make('claude', { model: 'claude-fixture', access: 'standard', approvals: 'trusted', network: 'on' }),
      antigravity: make('antigravity', { model: 'gemini-fixture-high', access: 'standard', approvals: 'trusted', network: 'on' }),
      hermes: make('local', { model: 'hermes:default', localRuntime: 'hermes', access: 'standard', approvals: 'trusted', network: 'on' }),
    };
    const scopedGrok = make('grok', { model: 'grok-scoped', access: 'standard', approvals: 'scoped', network: 'on' });
    // a reviewer below Trusted has no tool that writes, so it is not covered (a Trusted reviewer has every tool since
    // 2026-11-12 and is covered as its Edit role: trusted-all-tools.test.ts)
    const reviewClaude = make('claude', { model: 'claude-review', access: 'standard', approvals: 'scoped', network: 'on', policy: 'review' });
    const codex = make('codex', { model: 'codex-fixture' });

    // no grant: an agent below Trusted is not handed the vault, nothing is written (a Trusted one in Standard Local is,
    // with or without a grant, since 2026-11-12)
    const before = await turn(scopedGrok.id, 'Before the grant.');
    expect(before.vaultWrite).toBeUndefined();
    expect(before.vaultRead).toBeUndefined();
    expect(before.text).toBe('Before the grant.');

    const grant = h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    // Claude, Grok and Local · Hermes report the paths of their edits; Cursor and Gemini send none with their tool events
    const claims: Record<string, boolean> = { grok: true, claude: true, antigravity: false, hermes: true };
    for (const [name, agent] of Object.entries(trusted)) {
      const spec = await turn(agent.id, `Update the timeline (${name}).`);
      expect(spec.vaultWrite, name).toMatchObject({ path: h.vault });
      expect(spec.vaultRead, name).toEqual({ path: h.vault });
      const request = `${vaultWriteLine(h.vault)}\n\nUpdate the timeline (${name}).`;
      if (name === 'hermes') expectHermesPrompt(spec, request);
      else expect(spec.text, name).toBe(request);
      // both changes are listed once its turn has ended, each with the earlier note restorable; only the note its own
      // reported call named is said to be its change
      const during = (rel: string) => h.direct().find((p) => p.targetNotePath === rel && p.status === 'applied' && p.direct?.during.some((t) => t.actionId === spec.actionId));
      const own = await waitFor(() => during(NOTE), 30_000), other = await waitFor(() => during(OTHER), 30_000);
      expect(own, name).toMatchObject({ status: 'applied', appliedBy: 'direct' });
      if (claims[name]) {
        expect(own.reason, name).toMatch(/^Changed directly by .* · .* builder\.$/);
        expect(own.by, name).toMatchObject({ id: agent.id, runtime: agent.provider, actionId: spec.actionId });
      } else {
        expect(own.reason, name).toMatch(/^Changed while .* · .* builder ran: Lattice Aspect cannot tell who changed it\.$/);
        expect(own.by, name).toBeUndefined();
      }
      expect(other.reason, name).toMatch(/^Changed while .* · .* builder ran: Lattice Aspect cannot tell who changed it\.$/);
      expect(other.by, name).toBeUndefined();
      h.ctx.memory.undo(own.id); h.ctx.memory.undo(other.id);
      expect(h.read(NOTE), name).toBe(FILES[NOTE]);
      expect(h.read(OTHER), name).toBe(FILES[OTHER]);
    }
    // the user's own message is stored as written, without the line
    const stored = h.ctx.orchestration.store.state.managed.actions.filter((a) => a.sessionId === trusted.grok.id).map((a) => a.text);
    expect(stored).toEqual(['Update the timeline (grok).']);

    // not covered: Within scope reads and proposes as before (Codex here at its own default, Within scope)
    const scoped = await turn(scopedGrok.id, 'Read my notes.');
    expect(scoped.vaultWrite).toBeUndefined();
    expect(scoped.vaultRead).toEqual({ path: h.vault });
    expect(scoped.text).toBe(`${vaultReadLine(h.vault)}\n\nRead my notes.`);
    const review = await turn(reviewClaude.id, 'Review my notes.');
    expect(review.vaultWrite).toBeUndefined();
    expect(review.vaultRead).toEqual({ path: h.vault });
    expect(review.text).toBe('Review my notes.');
    const codexTurn = await turn(codex.id, 'Hello.');
    expect(codexTurn.vaultWrite).toBeUndefined();
    expect(codexTurn.text).toBe('Hello.');
    expect(h.direct().filter((p) => [scopedGrok.id, codex.id, reviewClaude.id].includes(p.direct?.during[0]?.id ?? ''))).toEqual([]);

    // Trusted turned off on the same agent closes it at its next turn
    const g = managed.get(trusted.grok.id);
    managed.configure(g.id, g.configVersion, { ...g.config, approvals: 'scoped' });
    expect((await turn(g.id, 'After Trusted went off.')).vaultWrite).toBeUndefined();
    // the grant withdrawn: an agent below Trusted loses the vault at its next turn; one Trusted in Standard Local keeps it,
    // since it needs no grant (2026-11-12)
    h.ctx.trust.withdraw(USER, grant.id);
    const after = await turn(scopedGrok.id, 'After the grant went.');
    expect(after.vaultWrite).toBeUndefined();
    expect(after.vaultRead).toBeUndefined();
    // lean deliveries (2026-11-13): its earlier read line stays in its history, so it is told once that it no longer holds
    expect(after.text).toBe(`${vaultLineWithdrawn('read')}\n\nAfter the grant went.`);
    expect((await turn(trusted.claude.id, 'Still Trusted.')).vaultWrite).toMatchObject({ path: h.vault });
  }, 120_000);

  it('vault_propose says a covered agent may also edit the note directly, and says nothing of it to anyone else', () => {
    const h = app();
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    const make = (approvals: 'trusted' | 'scoped') => h.ctx.agents.managed!.create({ provider: 'grok', title: approvals, idempotencyKey: randomUUID(), config: { model: 'grok-4.6', policy: 'workspace', access: 'standard', approvals, network: 'on', trustRuntime: true } });
    const deps = { vault: h.ctx.vault, trust: h.ctx.trust, files: h.ctx.files, memory: h.ctx.memory, store: h.ctx.store, enabled: true };
    const description = (s: ManagedSession) => hostTools(vaultProposeFor(deps, s)).specs.find((t) => t.name === 'vault_propose')!.description;
    expect(description(make('trusted'))).toMatch(/You may also change a note directly with your own file tools/);
    expect(description(make('scoped'))).not.toMatch(/directly/);
    // a reviewer below Trusted proposes, and is told only that (review of 2026-11-10); a Trusted reviewer has every tool
    // since 2026-11-12, so it is told as its Edit role is
    const review = h.ctx.agents.managed!.create({ provider: 'claude', title: 'review', idempotencyKey: randomUUID(), config: { model: 'claude-fixture', policy: 'review', access: 'standard', approvals: 'scoped', network: 'on', trustRuntime: true } });
    expect(description(review)).not.toMatch(/directly/);
    const trustedReview = h.ctx.agents.managed!.create({ provider: 'claude', title: 'trusted review', idempotencyKey: randomUUID(), config: { model: 'claude-fixture', policy: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true } });
    expect(description(trustedReview)).toMatch(/You may also change a note directly with your own file tools/);
    // its own limit: a whole app made on a busy PC (2026-11-11, a 20 s limit ran out here); nothing in it waits on time
  }, 60_000);
});

describe('Claude: its path check admits Write and Edit on vault notes, with the exclusions', () => {
  const layout = () => {
    const root = fs.realpathSync.native(tmpDir('aos-dw-claude-')), work = path.join(root, 'work'), vault = path.join(root, 'vault'), data = path.join(root, 'data');
    for (const d of [work, path.join(vault, '03'), path.join(vault, '.obsidian'), path.join(vault, '.trash'), data]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(vault, '03', 'a.md'), '# a'); fs.writeFileSync(path.join(vault, '03', 'pic.png'), 'png'); fs.writeFileSync(path.join(vault, '.obsidian', 'app.json'), '{}'); fs.writeFileSync(path.join(data, 'state.json'), '{}');
    const config: ManagedConfig = { model: 'm', policy: 'workspace', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true };
    const spec = (write: boolean): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'x', config, protectedRoots: [data, vault], vaultRead: { path: vault }, ...(write ? { vaultWrite: { path: vault } } : {}) });
    return { root, work, vault, data, spec };
  };

  it('covered: a note is written and edited (and auto-allowed under Trusted); listing and searching folders there name notes only', () => {
    const l = layout(), s = l.spec(true), note = path.join(l.vault, '03', 'a.md'), fresh = path.join(l.vault, '04 - New', 'b.md');
    expect(claudeToolAllowed(s, 'Edit', { file_path: note, old_string: 'a', new_string: 'b' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Write', { file_path: path.join(l.vault, '03', 'new.md'), content: '# new' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Write', { file_path: fresh, content: '# new' })).toBeUndefined();
    expect(canonicalClaudeInput(s, 'Write', { file_path: path.join(l.vault, '03', 'new.md'), content: '# new' }).file_path).toBe(path.join(l.vault, '03', 'new.md'));
    expect(claudePermissionDecision(s, 'Edit', { file_path: note, old_string: 'a', new_string: 'b' })).toBe('allow');
    // listing and searching folders of the vault (lifted for such an agent), with a filter that names notes only
    expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*.md', path: l.vault })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*', path: l.vault })).toMatch(/names notes only/);
    expect(claudeToolAllowed(s, 'Grep', { pattern: 'a', path: path.join(l.vault, '03'), glob: '*.{md,txt}' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Grep', { pattern: 'a', path: path.join(l.vault, '03') })).toMatch(/names notes only/);
    expect(claudeToolAllowed(s, 'Read', { file_path: note })).toBeUndefined();
    for (const p of ['**/*.md', '*.markdown', 'notes/**/*.{md,txt}']) expect(vaultNoteFilter(p), p).toBe(true);
    for (const p of ['**/*', '.obsidian/*.md', '**/.trash/*.md', '*.json', '*.{md,json}', '']) expect(vaultNoteFilter(p), p).toBe(false);
  });

  it('the exclusions: never .obsidian, .trash, a file that is not a note, a credential-like name, a notebook or the app\'s data', () => {
    const l = layout(), s = l.spec(true);
    for (const file of [path.join(l.vault, '.obsidian', 'app.json'), path.join(l.vault, '.obsidian', 'x.md'), path.join(l.vault, '.trash', 'old.md'), path.join(l.vault, '03', 'pic.png'), path.join(l.vault, '03', 'id_rsa.md'), path.join(l.data, 'state.json'), l.vault])
      expect(claudeToolAllowed(s, 'Write', { file_path: file, content: 'x' }), file).toBeDefined();
    expect(claudeToolAllowed(s, 'Edit', { file_path: path.join(l.vault, '03', 'missing.md'), old_string: 'a', new_string: 'b' })).toBeDefined();
    expect(claudeToolAllowed(s, 'Glob', { pattern: '*.md', path: path.join(l.vault, '.obsidian') })).toBeDefined();
    expect(claudeToolAllowed(s, 'Read', { file_path: path.join(l.vault, '.obsidian', 'app.json') })).toBeDefined();
  });

  it('not covered: a note write is refused and the vault walks no folder, exactly as before', () => {
    const l = layout(), s = l.spec(false), note = path.join(l.vault, '03', 'a.md');
    expect(claudeToolAllowed(s, 'Edit', { file_path: note, old_string: 'a', new_string: 'b' })).toMatch(/outside the selected work location/);
    expect(claudeToolAllowed(s, 'Write', { file_path: path.join(l.vault, '03', 'new.md'), content: 'x' })).toBeDefined();
    expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*.md', path: l.vault })).toBeDefined();
    expect(claudeToolAllowed(s, 'Read', { file_path: note })).toBeUndefined();
  });
});

describe('Codex: the vault as a writable root, and the reported roots held to it', () => {
  const run = async (opts: { vaultWrite: boolean; mode: string }) => {
    const root = fs.realpathSync.native(tmpDir('aos-dw-codex-')), home = path.join(root, 'home'), vault = path.join(root, 'vault'), data = path.join(root, 'data'), work = path.join(root, 'work');
    for (const d of [home, vault, data, work]) fs.mkdirSync(d, { recursive: true });
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', opts.mode)], needsShell: false };
    const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root, AOS_FIXTURE_EXTRA_ROOT: vault };
    const adapter = new CodexManagedAdapter(binary, env, { account: 'chatgpt', modelProvider: 'openai' });
    let effective: { runtime?: Record<string, unknown>; enforcement?: string[]; limitations?: string[] } | undefined;
    const sink: RuntimeSink = { binding: (_id, policy) => { effective = policy as never; }, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r) => { void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { q: ['one'] } } : { decision: r.decisions.includes('allow-turn') ? 'allow-turn' : 'deny' }); } };
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', network: 'on', trustRuntime: true }, protectedRoots: [data, vault], ...(opts.vaultWrite ? { vaultRead: { path: vault }, vaultWrite: { path: vault } } : {}) }, sink);
    const result = await handle.done; await handle.close();
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    return { result, effective, vault, start: calls.find((m) => m.method === 'thread/start')?.params };
  };

  it('covered: the vault joins writable_roots and the runtime reporting it is accepted; the policy says what its sandbox then allows', async () => {
    const r = await run({ vaultWrite: true, mode: 'echo-roots' });
    expect(r.result.error).toBeUndefined();
    expect(r.result.state).toBe('finished');
    expect(r.start.config.sandbox_workspace_write.writable_roots).toEqual([r.vault]);
    expect(r.effective?.runtime).toMatchObject({ writableLocations: [r.vault] });
    expect(r.effective?.enforcement?.join(' ')).toMatch(/notes vault .* is one of its writable roots/);
    expect(r.effective?.limitations?.join(' ')).toMatch(/lets it write anywhere in the vault folder/);
  }, 60_000);

  it('not covered: the vault is no writable root, and a runtime reporting it as one sends nothing', async () => {
    const plain = await run({ vaultWrite: false, mode: 'echo-roots' });
    expect(plain.result.state).toBe('finished');
    expect(plain.start.config.sandbox_workspace_write.writable_roots).toEqual([]);
    const wider = await run({ vaultWrite: false, mode: 'extra-root' });
    expect(wider.result.state).toBe('failed');
    expect(wider.result.error).toMatch(/wider or unknown filesystem write scope/);
  }, 60_000);
});

describe('Grok: the Edit denies of the vault go for its notes; the exclusions stay denied', () => {
  const config: ManagedConfig = { model: 'grok-4.6', policy: 'workspace', access: 'standard', approvals: 'trusted', trustRuntime: true };
  const denied = (args: string[]) => args.filter((_, i) => args[i - 1] === '--deny');
  it('covered: no Edit or Read deny of the whole vault folder; Read and Edit denies for .obsidian, .git, .trash and credential-like files', () => {
    const roots = ['C:\\AgenticOS\\data', 'C:\\Dev\\Vault'];
    const writing = denied(grokArgs({ config, protectedRoots: roots, vaultRead: { path: 'C:\\Dev\\Vault' }, vaultWrite: { path: 'c:/dev/vault/' } }, 'C:\\Users\\x'));
    expect(writing).not.toContain('Edit(C:/Dev/Vault/**)');
    expect(writing).not.toContain('Edit(C:/Dev/Vault)');
    expect(writing).not.toContain('Read(C:/Dev/Vault/**)');
    expect(writing.filter((r) => r.startsWith('Edit(C:/Dev/Vault'))).toEqual(VAULT_NOT_NOTES.map((g) => `Edit(C:/Dev/Vault/${g})`));
    expect(writing.filter((r) => r.startsWith('Read(C:/Dev/Vault'))).toEqual(VAULT_NOT_NOTES.map((g) => `Read(C:/Dev/Vault/${g})`));
    expect(writing).toEqual(expect.arrayContaining(['Read(C:/AgenticOS/data/**)', 'Edit(C:/AgenticOS/data/**)', 'Read(C:/Users/x/.grok/auth.json)', 'Edit(C:/Users/x/.grok/auth.json)']));
  });
  it('not covered: exactly as before (reading only keeps the Edit denies; nothing keeps all four)', () => {
    const roots = ['C:\\Dev\\Vault'];
    expect(denied(grokArgs({ config, protectedRoots: roots, vaultRead: { path: 'C:\\Dev\\Vault' } }, 'C:\\Users\\x'))).toEqual(expect.arrayContaining(['Edit(C:/Dev/Vault/**)', 'Edit(C:/Dev/Vault)']));
    expect(denied(grokArgs({ config, protectedRoots: roots }, 'C:\\Users\\x'))).toEqual(expect.arrayContaining(['Read(C:/Dev/Vault/**)', 'Edit(C:/Dev/Vault/**)', 'Read(C:/Dev/Vault)', 'Edit(C:/Dev/Vault)']));
  });
});

describe('Gemini in Standard Local: the vault folder handed over with --add-dir only while it may change the notes', () => {
  const STAND_IN = `
const fs = require('fs'), path = require('path');
const root = process.env.AOS_FIXTURE_ROOT, args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('1.5.3\\n'); process.exit(0); }
if (args[0] === '--help') { process.stderr.write(${JSON.stringify(AGY_HELP)} + '\\n'); process.exit(0); }
fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({ args }) + '\\n');
const id = 'c0ffee00-1111-4222-8333-444455556666', out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
out({ event: 'init', conversation_id: id, init: { cwd: process.cwd(), tools: ['view_file'], permission_mode: args.includes('--dangerously-skip-permissions') ? 'always-proceed' : 'request-review' } });
let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => { if (!input) return; out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'done' } }); });
`;
  it('covered: --add-dir=<vault>, and its policy says so; not covered: never handed', async () => {
    const root = tmpDir('aos-dw-nebula-'), work = path.join(root, 'work'), vault = path.join(root, 'vault'); fs.mkdirSync(work); fs.mkdirSync(vault);
    const home = path.join(root, 'home'), paths: AntigravityPaths = { settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), customization: path.join(home, '.gemini', 'config') };
    fs.mkdirSync(path.dirname(paths.settings), { recursive: true }); fs.mkdirSync(paths.customization, { recursive: true });
    fs.writeFileSync(paths.settings, JSON.stringify({ permissions: { deny: [...NEBULA_DENY] } }));
    const script = path.join(root, 'agy.cjs'); fs.writeFileSync(script, STAND_IN);
    const adapter = new AntigravityManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, paths, { ...process.env, AOS_FIXTURE_ROOT: root });
    const calls = () => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.args);
    const config = { model: 'gemini-fixture-high', policy: 'workspace', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true } as ManagedConfig;
    let policy: any;
    const sink: RuntimeSink = { binding: (_i, p) => { policy = p; }, acknowledged: () => undefined, event: () => undefined, request: () => undefined, resolved: () => undefined };
    const h1 = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'hello', config, vaultRead: { path: vault }, vaultWrite: { path: vault } }, sink);
    try { expect(await h1.done).toMatchObject({ state: 'finished' }); } finally { await h1.close(); }
    expect(calls()[0].args).toContain(`--add-dir=${vault}`);
    expect(policy.runtime.addDirs).toEqual([vault]);
    expect(policy.enforcement.join(' ')).toMatch(/Your notes vault .* is one of them/);
    expect(policy.limitations.join(' ')).toMatch(/Nothing in agy keeps it to the notes/);
    const h2 = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'hello', config, vaultRead: { path: vault } }, sink);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    expect(calls()[1].args.some((a: string) => a.startsWith('--add-dir='))).toBe(false);
  }, 60_000);
});

describe('Local Strata: its write tools reach a note through the vault\'s one write, listed at once', () => {
  it('covered: write_file and edit_file on a vault note keep the version and list it; exclusions and the uncovered refused', () => {
    const h = app();
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    const work = path.join(h.root, 'strata-work'); fs.mkdirSync(work);
    // the writer is what the service hands a Trusted Strata under the rule (trusted-every-runtime.test.ts), here for a principal that is
    const principal = { ...h.ctx.trust.agent({ id: 'b'.repeat(32), provider: 'local', projectId: undefined, config: { model: 'local:m', policy: 'workspace', trustRuntime: true } as ManagedConfig }), trusted: true };
    const writer = h.ctx.directWrites.noteWriter({ sessionId: 'b'.repeat(32), actionId: randomUUID(), runtime: 'local', title: 'Strata builder', principal })!;
    const ctx = { root: work, write: true, vault: writer };
    const edited = runLocalTool(ctx, 'edit_file', { path: h.abs('03 - Projects/Project A.md'), old_text: 'Intro.', new_text: 'Intro, edited directly.' });
    expect(edited).toMatchObject({ ok: true, changed: h.abs('03 - Projects/Project A.md') });
    expect(h.read('03 - Projects/Project A.md')).toBe('# Project A\n\nIntro, edited directly.\n');
    expect(runLocalTool(ctx, 'write_file', { path: h.abs('03 - Projects/New.md'), content: '# New\n' })).toMatchObject({ ok: true });
    const listed = h.direct();
    expect(listed.map((p) => [p.targetNotePath, p.direct?.change])).toEqual([['03 - Projects/Project A.md', 'changed'], ['03 - Projects/New.md', 'created']]);
    expect(listed.every((p) => typeof p.versionId === 'string' && p.by?.runtime === 'local')).toBe(true);
    h.ctx.memory.undo(listed[0]!.id);
    expect(h.read('03 - Projects/Project A.md')).toBe(FILES['03 - Projects/Project A.md']);
    // the record says write, via the turn, with the grant
    expect(h.ctx.trust.audit.read({ limit: 20 }).records.filter((r) => r.action === 'write' && r.outcome === 'allowed')).toHaveLength(2);
    // the exclusions
    expect(runLocalTool(ctx, 'write_file', { path: h.abs('.obsidian/app.json'), content: '{}' })).toMatchObject({ ok: false });
    expect(runLocalTool(ctx, 'write_file', { path: h.abs('notes/pic.png'), content: 'x' })).toMatchObject({ ok: false });
    expect(fs.readFileSync(h.abs('.obsidian/app.json'), 'utf8')).toBe('{}');
    // a principal the grant does not cover is refused by the trust model, and nothing is written
    const untrusted = h.ctx.directWrites.noteWriter({ sessionId: 'c'.repeat(32), actionId: randomUUID(), runtime: 'local', title: 'Strata reviewer', principal: { ...principal, id: 'c'.repeat(32), trusted: false } })!;
    expect(runLocalTool({ root: work, write: true, vault: untrusted }, 'write_file', { path: h.abs(NOTE), content: 'no' })).toMatchObject({ ok: false, text: expect.stringContaining('not Trusted') });
    // not covered (no writer, as today): a vault path is outside what it may write
    expect(runLocalTool({ root: work, write: true, protectedRoots: [h.vault] }, 'write_file', { path: h.abs(NOTE), content: 'no' })).toMatchObject({ ok: false });
    expect(h.read(NOTE)).toBe(FILES[NOTE]);
    // its own limit: a whole app and the vault's history written on a busy PC; nothing in it waits on time
  }, 60_000);
});

describe('Direct writes instruction for a runtime with its own file tools', () => {
  it('the write line names the folder, says it may read and change the notes, and what never to touch', () => {
    const line = vaultWriteLine(path.join(os.tmpdir(), 'vault'));
    expect(line).toMatch(/You may read the notes there and change them directly with your own file tools/);
    expect(line).toMatch(/Never touch its \.obsidian, \.git or \.trash folders/);
    expect(line).toMatch(/listed for the owner after this turn, and he can undo it/);
    expect(vaultWriteLine('V', true)).toMatch(/Read them with vault_read, and change them directly with write_file and edit_file/);
  });
});
