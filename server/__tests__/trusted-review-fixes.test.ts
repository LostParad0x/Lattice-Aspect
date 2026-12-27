import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GrokManagedAdapter, GROK_CONTRACT, GROK_TRUSTED_MCP, GROK_TRUSTED_SANDBOX, grokArgs, grokOpen } from '../agents/managed/grok.js';
import { claudeAutoAllowed, claudeToolAllowed, claudeTools, subagentProblem } from '../agents/managed/claude.js';
import { strataFilesOpen } from '../agents/managed/local.js';
import { runLocalTool, type LocalToolContext } from '../agents/managed/local-tools.js';
import type { RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { BACKGROUND_SHELLS, describeAccess, toolRowState } from '../../shared/access.js';
import { mcpRuntimeNote } from '../../shared/connections.js';
import { scopeVerified } from '../orchestration/teams.js';
import { crewDescribe } from '../../shared/crew-runtimes.js';
import type { EffectivePolicy, ManagedConfig } from '../../shared/unified.js';
import { tmpDir } from './helpers.js';

// The review of the every-tool package (2026-11-12) found the app itself still withholding from a Trusted agent: Grok's and
// Cursor's own MCP servers, a sandbox the app chose off Windows, Strata's settings folders. The rule (the owner, 2026-11-12): a Trusted agent has every tool its runtime has, in every role. Below
// Trusted each stays as it was. Stand-ins and temporary folders only: no real CLI, model server or credential is touched.
const FIXTURES = path.join(__dirname, 'fixtures');
const ROLES = ['review', 'workspace'] as const;
const cfg = (provider: 'grok' | 'cursor', policy: ManagedConfig['policy'], approvals: ManagedConfig['approvals']): ManagedConfig => ({ model: provider === 'grok' ? 'grok-4.6' : 'gpt-5', policy, access: 'standard', network: 'on', ...(approvals ? { approvals } : {}), trustRuntime: true });
const BELOW: Record<'grok' | 'cursor', Array<ManagedConfig['approvals']>> = { grok: ['ask', 'scoped'], cursor: ['scoped'] };

function recorder() {
  let policy: EffectivePolicy | undefined;
  const sink: RuntimeSink = {
    identityPending: () => undefined, identified: () => undefined, binding: (_id, p) => { policy = p; }, stage: () => undefined, acknowledged: () => undefined,
    event: () => undefined, messageCompleted: () => undefined, request: () => undefined, resolved: () => undefined, runtimeVersion: () => undefined,
  };
  return { sink, policy: () => policy! };
}
const calls = (root: string) => (fs.existsSync(path.join(root, 'calls.jsonl')) ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const grokSetup = () => {
  const root = tmpDir('aos-grok-fix-'), work = path.join(root, 'work'); fs.mkdirSync(work);
  return { root, work, adapter: new GrokManagedAdapter({ path: process.execPath, prefixArgs: [path.join(FIXTURES, 'fake-grok.cjs')], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, AOS_GROK_MODE: 'ok' }, path.join(root, 'home')) };
};
const turn = (cwd: string, config: ManagedConfig): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd, text: 'Please look at the README.', config, protectedRoots: ['C:\\AgenticOS\\data'] });

describe('3. a Trusted agent\'s own MCP servers', () => {
  it('Grok: a Trusted agent in any role is passed no MCPTool(*) deny; below Trusted the deny stays, as before (and leaves only for the tool bridge)', () => {
    for (const policy of ROLES) {
      const trusted = cfg('grok', policy, 'trusted');
      expect(grokOpen(trusted), policy).toBe(true);
      expect(grokArgs({ config: trusted, protectedRoots: ['C:\\AgenticOS\\data'] }, 'C:\\Users\\x'), policy).not.toContain('MCPTool(*)');
      for (const approvals of BELOW.grok) {
        const below = cfg('grok', policy, approvals);
        expect(grokOpen(below)).toBe(false);
        expect(grokArgs({ config: below }, 'C:\\Users\\x'), `${policy} ${approvals}`).toContain('MCPTool(*)');
        expect(grokArgs({ config: below, toolBridge: { name: 'agentic_os_tools', command: 'node', args: [], env: {}, folder: 'C:\\x' } }, 'C:\\Users\\x')).not.toContain('MCPTool(*)');
      }
    }
    // the protected folders, the vault and its sign-in file stay denied for a Trusted agent
    expect(grokArgs({ config: cfg('grok', 'review', 'trusted'), protectedRoots: ['C:\\AgenticOS\\data'] }, 'C:\\Users\\x')).toEqual(expect.arrayContaining(['Read(C:/AgenticOS/data/**)', 'Edit(C:/AgenticOS/data/**)', 'Read(C:/Users/x/.grok/auth.json)']));
  });

  it('Grok, through its stand-in: a Trusted reviewer\'s turn launches without MCPTool(*) and its policy says its own servers run', async () => {
    const g = grokSetup(), r = recorder();
    const h = g.adapter.start(turn(g.work, cfg('grok', 'review', 'trusted')), r.sink);
    try { expect(await h.done).toMatchObject({ state: 'finished' }); } finally { await h.close(); }
    expect(calls(g.root)[0].args).not.toContain('MCPTool(*)');
    expect(r.policy().runtime).toMatchObject({ ownMcpServers: GROK_TRUSTED_MCP });
    expect(r.policy().enforcement.join(' ')).toMatch(/every MCP server of its own Grok configuration runs as that configuration has it \(Trusted: no MCPTool\(\*\) deny\)/);
    expect(r.policy().limitations.join(' ')).toMatch(/Whether Grok starts its own servers in a turn Lattice Aspect runs is not yet confirmed by a real turn/);
    // a team's confirmed line reads what the turn recorded, not "MCP denied"
    const trustedLine = scopeVerified({ provider: 'grok', config: cfg('grok', 'review', 'trusted'), effective: r.policy() })!.detail;
    expect(trustedLine).toContain(`web search and fetch on; its own MCP servers ${GROK_TRUSTED_MCP}`);
    expect(trustedLine).not.toMatch(/MCP denied/);
    // below Trusted: denied, said as before
    const b = grokSetup(), rb = recorder();
    const hb = b.adapter.start(turn(b.work, cfg('grok', 'workspace', 'scoped')), rb.sink);
    try { expect(await hb.done).toMatchObject({ state: 'finished' }); } finally { await hb.close(); }
    expect(calls(b.root)[0].args).toContain('MCPTool(*)');
    expect(rb.policy().runtime).toMatchObject({ ownMcpServers: 'denied by rule (MCPTool(*))' });
    expect(scopeVerified({ provider: 'grok', config: { ...cfg('grok', 'workspace', 'scoped'), network: 'off' }, effective: { ...rb.policy(), runtime: { ...rb.policy().runtime, webTools: 'switched off and denied' } } })!.detail).toContain('; web search, fetch and MCP denied;');
  }, 90_000);



  it('Connections, the Permissions form and the cards say what a Trusted Grok, Cursor or Codex runs, and that no real turn has confirmed Grok\'s and Cursor\'s', () => {
    expect(mcpRuntimeNote('grok:trusted')).toMatch(/^A Trusted Grok runs every MCP server in your Grok settings.*No real reply has confirmed yet/);
    const own = (provider: 'codex' | 'grok' | 'cursor', approvals: ManagedConfig['approvals']) => describeAccess({ provider, config: { policy: 'review', access: 'standard', approvals, network: 'on' }, cwd: 'C:\\w' }).ownMcp;
    expect(own('codex', 'trusted')).toMatch(/every MCP server in your Codex setup is on for it/);
    expect(own('grok', 'trusted')).toMatch(/every MCP server in your Grok settings runs for it.*Not tested yet/);
    for (const [provider, approvals] of [['codex', 'scoped'], ['grok', 'ask'], ['cursor', 'scoped']] as const) expect(own(provider, approvals), `${provider} ${approvals}`).toBeUndefined();
    expect(crewDescribe('grok', true, { approvals: 'trusted', network: 'on' }).tools).toMatch(/every MCP server in your Grok settings \(Trusted\)/);
    expect(crewDescribe('grok', false, { approvals: 'ask' }).tools).toMatch(/; the MCP servers you named for it$/);
  });
});

describe('4. no sandbox the app chose for a Trusted agent, on any system', () => {
  it('Grok: a Trusted agent in any role is passed no --sandbox; below Trusted read-only for a reviewer and workspace for an editor, as before', () => {
    for (const policy of ROLES) {
      expect(grokArgs({ config: cfg('grok', policy, 'trusted') }, 'C:\\Users\\x'), policy).not.toContain('--sandbox');
      for (const approvals of BELOW.grok) {
        const args = grokArgs({ config: cfg('grok', policy, approvals) }, 'C:\\Users\\x');
        expect(args[args.indexOf('--sandbox') + 1], `${policy} ${approvals}`).toBe(policy === 'review' ? 'read-only' : 'workspace');
      }
    }
    // the leader stays out without it (--no-leader on every turn), and the contract says who passes --sandbox
    expect(grokArgs({ config: cfg('grok', 'review', 'trusted') }, 'C:\\Users\\x')).toContain('--no-leader');
    expect(GROK_CONTRACT.usedBy?.['--sandbox']).toMatch(/below Trusted/);
  });

  it('Grok, through its stand-in: the Trusted turn\'s policy says no profile was passed and Grok\'s own setting decides', async () => {
    const g = grokSetup(), r = recorder();
    const h = g.adapter.start(turn(g.work, cfg('grok', 'workspace', 'trusted')), r.sink);
    try { expect(await h.done).toMatchObject({ state: 'finished' }); } finally { await h.close(); }
    expect(calls(g.root)[0].args).not.toContain('--sandbox');
    expect(r.policy().runtime).toMatchObject({ sandbox: GROK_TRUSTED_SANDBOX });
    expect(GROK_TRUSTED_SANDBOX).toMatch(/Grok's own setting decides, off unless your Grok configuration or GROK_SANDBOX names a profile/);
  }, 90_000);

});

describe('5. Strata\'s file tools open its projects\' settings folders to a Trusted agent, as on the other runtimes', () => {
  const project = () => {
    const root = fs.realpathSync.native(tmpDir('aos-strata-open-'));
    for (const [rel, text] of [['.git/config', '[core]\n'], ['.claude/settings.json', '{}\n'], ['src/a.txt', 'a\n'], ['src/b.txt', 'b\n'], ['.env', 'X=1\n'], ['.ssh/config', 'Host x\n']] as const) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); }
    fs.linkSync(path.join(root, 'src', 'b.txt'), path.join(root, 'src', 'twin.txt'));
    return root;
  };
  /** A protected folder (the app's data, say) beside the project: a project inside one, or holding one, is refused whole. */
  const protectedFolder = () => { const p = fs.realpathSync.native(tmpDir('aos-strata-protected-')); fs.writeFileSync(path.join(p, 'state.json'), '{}\n'); return p; };
  const strata = (policy: ManagedConfig['policy'], approvals: ManagedConfig['approvals'], access: ManagedConfig['access'] = 'standard'): ManagedConfig => ({ model: 'strata:m', policy, access, ...(approvals ? { approvals } : {}), trustRuntime: true });

  it('who it opens for: Trusted in Standard Local in any role; Project Restricted and every level below Trusted keep them closed', () => {
    for (const policy of ROLES) {
      expect(strataFilesOpen(strata(policy, 'trusted')), policy).toBe(true);
      expect(strataFilesOpen(strata(policy, 'trusted', 'restricted')), `${policy} restricted`).toBe(false);
      for (const approvals of ['ask', 'scoped'] as const) expect(strataFilesOpen(strata(policy, approvals)), `${policy} ${approvals}`).toBe(false);
    }
  });

  it('open: .git and .claude are read, listed, searched and written; credential-like names, .ssh, hard links and protected folders stay refused', () => {
    const root = project(), guarded = protectedFolder(), ctx: LocalToolContext = { root, write: true, open: true, protectedRoots: [guarded] };
    expect(runLocalTool(ctx, 'read_file', { path: '.git/config' })).toMatchObject({ ok: true, text: expect.stringContaining('[core]') });
    expect(runLocalTool(ctx, 'list_files', { path: '.claude' })).toMatchObject({ ok: true, text: expect.stringContaining('.claude/settings.json') });
    expect(runLocalTool(ctx, 'search_files', { pattern: 'core', path: '.git' })).toMatchObject({ ok: true, text: expect.stringContaining('.git/config:1:') });
    expect(runLocalTool(ctx, 'write_file', { path: '.claude/commands/review.md', content: 'Review it.' })).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(root, '.claude', 'commands', 'review.md'), 'utf8')).toBe('Review it.');
    expect(runLocalTool(ctx, 'edit_file', { path: '.git/config', old_text: '[core]', new_text: '[core]\n\tbare = false' })).toMatchObject({ ok: true });
    for (const p of ['.env', '.ssh/config', 'src/twin.txt']) expect(runLocalTool(ctx, 'read_file', { path: p }), p).toMatchObject({ ok: false, text: expect.stringContaining('is not a path this agent can use') });
    // a protected folder, even approved for reading, stays refused
    expect(runLocalTool({ ...ctx, reads: [guarded] }, 'read_file', { path: path.join(guarded, 'state.json') })).toMatchObject({ ok: false });
    // an approved folder in the home folder's own credential store is refused as a folder (nothing there is looked at)
    expect(runLocalTool({ ...ctx, reads: [path.join(os.homedir(), '.aws')] }, 'read_file', { path: path.join(os.homedir(), '.aws', 'config') })).toMatchObject({ ok: false });
    expect(runLocalTool(ctx, 'read_file', { path: '.env' }).text).toMatch(/not a credential folder or a secret-looking name/);
  });

  it('closed, as before: an agent that is not open is refused .git and .claude by every file tool', () => {
    const root = project(), ctx: LocalToolContext = { root, write: true, protectedRoots: [protectedFolder()] };
    expect(runLocalTool(ctx, 'read_file', { path: '.git/config' })).toMatchObject({ ok: false, text: expect.stringMatching(/not \.git or another settings folder \(open to a Trusted agent\)/) });
    expect(runLocalTool(ctx, 'list_files', { path: '.claude' })).toMatchObject({ ok: false });
    expect(runLocalTool(ctx, 'write_file', { path: '.claude/commands/review.md', content: 'x' })).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(root, '.claude', 'commands'))).toBe(false);
    expect(runLocalTool(ctx, 'read_file', { path: 'src/a.txt' })).toMatchObject({ ok: true });
  });

  it('a Trusted Strata card says so', () => {
    expect(describeAccess({ provider: 'local', config: strata('review', 'trusted'), cwd: 'C:\\w' }).limits.join(' ')).toMatch(/its file tools can also open project settings folders such as \.git and \.claude, as with the other AI tools/);
    expect(describeAccess({ provider: 'local', config: strata('review', 'scoped'), cwd: 'C:\\w' }).limits.join(' ')).not.toMatch(/settings folders/);
  });
});

describe('6. background shells on Claude (refused by Lattice Aspect\'s own rule until 2026-11-20): taken as foreground commands are, under the turn\'s custody', () => {
  const claude = (policy: ManagedConfig['policy'], approvals: ManagedConfig['approvals'], grants?: ManagedConfig['grants']): RuntimeSpec => ({ osId: 'o', actionId: 'a', cwd: tmpDir('aos-bg-'), text: 'x', config: { model: 'claude-fixture', policy, access: 'standard', approvals, network: 'on', trustRuntime: true, ...(grants ? { grants } : {}) } });

  it('a background shell runs wherever its shell does, asking by the same rule as the foreground; TaskStop comes with the shell; a background subagent runs too', () => {
    expect(BACKGROUND_SHELLS).toMatch(/^Background commands follow the same approval rule as other commands\. Stop, Quit and the watchdog end them\./);
    // the normal end as real turns measured it (2026-11-20), and the owner's decision the same day ("Keep it, free folder"):
    // the shell runs on, kept as a named, stoppable process of the conversation, and the folder is free
    expect(BACKGROUND_SHELLS).toMatch(/A command still running then keeps going: you'll find it with its Stop button in Unfinished programs, Claude Code's time limit no longer applies, and the folder is free for the next reply/);
    expect(BACKGROUND_SHELLS).toMatch(/Archiving the conversation or quitting Lattice Aspect ends it\. Stopping a later reply doesn't\. Up to 4 are kept per conversation and 12 in all/);
    expect(BACKGROUND_SHELLS).not.toMatch(/as it leaves a dev server|you confirm that in Runtime custody|no agent's next turn starts in that folder/);
    for (const [policy, approvals] of [['review', 'trusted'], ['workspace', 'trusted'], ['workspace', 'scoped'], ['workspace', 'ask']] as const) {
      const s = claude(policy, approvals);
      for (const name of ['PowerShell', 'Bash']) {
        expect(claudeToolAllowed(s, name, { command: 'npm run dev', run_in_background: true }), `${policy} ${approvals} ${name}`).toBeUndefined();
        expect(claudeToolAllowed(s, name, { command: 'npm test' }), `${policy} ${approvals} ${name}`).toBeUndefined();
        expect(claudeAutoAllowed(s, name, { command: 'npm run dev', run_in_background: true }), `${policy} ${approvals} ${name} asks as the foreground does`).toBe(claudeAutoAllowed(s, name, { command: 'npm run dev' }));
      }
      expect(claudeTools(s, true).allowed, `${policy} ${approvals}`).toContain('TaskStop');
      expect(claudeToolAllowed(s, 'TaskStop', { task_id: 'b1' })).toBeUndefined();
      expect(claudeToolAllowed(s, 'TaskStop', { task_id: 'b1', other: 1 })).toMatch(/pinned TaskStop schema/);
    }
    // a reviewer below Trusted has no shell at all, as before, and so no TaskStop unless subagents are switched on
    expect(claudeToolAllowed(claude('review', 'scoped'), 'PowerShell', { command: 'npm run dev', run_in_background: true })).toMatch(/whose role writes \(Edit or Test\) or that is set to Trusted/);
    expect(claudeTools(claude('review', 'scoped'), true).allowed).not.toContain('TaskStop');
    expect(claudeToolAllowed(claude('review', 'scoped'), 'TaskStop', { task_id: 'b1' })).toMatch(/comes with the shell/);
    expect(claudeToolAllowed(claude('review', 'scoped', ['subagents']), 'TaskStop', { task_id: 'b1' })).toBeUndefined();
    expect(subagentProblem({ prompt: 'x', run_in_background: true })).toBeUndefined();
    expect(subagentProblem({ prompt: 'x', isolation: 'worktree' })).toMatch(/without worktree, remote or team isolation/);
  });

  it('the Shell commands row and the card say a command runs in the foreground or the background, each in the turn\'s job', () => {
    const row = toolRowState('claude', 'shell', { policy: 'review', access: 'standard', approvals: 'trusted', network: 'on' });
    expect(row).toEqual({ on: true, why: 'Trusted in Standard Local (PowerShell and Bash, every command runs without asking; in the foreground or the background, and Stop ends them)' });
    expect(describeAccess({ provider: 'claude', config: { policy: 'review', access: 'standard', approvals: 'trusted', network: 'on' }, cwd: 'C:\\w' }).limits).toContain(BACKGROUND_SHELLS);
  });
});
