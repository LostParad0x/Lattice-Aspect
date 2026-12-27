import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCESS_CONTRACT, accessCompatibility, accessContractFor, describeAccess, permissionOptions, permissionProblem, widens } from '../../shared/access.js';
import { AGENT_TOOL_GRANTS, TOOL_GRANTS, claudeGrantToolsOffered, claudeOffersNoTaskList, grantAvailable, grantsProblem } from '../../shared/tools.js';
import { ClaudeManagedAdapter, claudeAutoAllowed, claudeDisallowed, claudePermissionDecision, claudeToolAllowed, claudeTools } from '../agents/managed/claude.js';
import { verifyClaudePilotHooks } from '../agents/managed/claude-preflight.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { profileLaunchArgs, profileOverrides } from '../agents/managed/codex-profile.js';
import { REQUIRED_DISABLED_FEATURES, verifyCodexInventories } from '../agents/managed/codex-policy.js';
import { codexFeatureRule } from '../agents/managed/codex-features.js';
import { verifyTrialFeatures, TRIAL_DISABLED_FEATURES, TRIAL_ENABLED_FEATURES } from '../agents/managed/codex-trial.js';
import { NetworkGrants } from '../agents/managed/network-grants.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';

/** Agent tool grants (2026-10-30, the owner: "I need to have access to all of the tools in Claude code and codex"; default "Per
 * agent, off by default"). Mocked and fixture runtimes only: no real agent turn, provider or MCP server runs here. */
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const tmp = (name: string) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aos-grants-${name}-`)); cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const base: ManagedConfig = { model: 'm', policy: 'workspace', trustRuntime: true };
const spec = (config: Partial<ManagedConfig>, cwd = os.tmpdir()): RuntimeSpec => ({ osId: 'o', actionId: 'a', cwd, text: 't', config: { ...base, ...config } });

describe('the grant model: off by default, contract 5, plain words', () => {
  it('stamps contract 5 only with a grant; earlier contracts refuse it; unknown groups are refused', () => {
    expect(ACCESS_CONTRACT).toBe(11);
    expect(accessContractFor('claude', base)).toBeUndefined();
    expect(accessContractFor('claude', { ...base, grants: ['planning'] })).toBe(5);
    expect(accessCompatibility({ ...base, grants: ['planning'], accessContract: 4 })).toMatch(/require access contract 5/);
    expect(accessCompatibility({ ...base, grants: ['planning'], accessContract: 5 })).toBeUndefined();
    expect(accessCompatibility({ ...base, grants: ['teleport' as never], accessContract: 5 })).toMatch(/doesn't know/);
    expect(grantsProblem('claude', ['planning', 'planning'])).toMatch(/once/);
  });
  it('offers each group only where its runtime has it, with the reason otherwise', () => {
    expect(grantAvailable('claude', 'browser').available).toBe(true);
    expect(grantAvailable('claude', 'computer').available).toBe(false);
    expect(grantAvailable('claude', 'subagents').available).toBe(true);
    expect(grantAvailable('codex', 'browser').available).toBe(true);
    expect(grantAvailable('codex', 'planning')).toMatchObject({ available: false, reason: expect.stringMatching(/always/) });
    // Nebula (2026-11-08): skills, shell and web are per-session agy rules; its browser has no rule to switch
    expect(grantAvailable('antigravity', 'skills').available).toBe(true);
    expect(grantAvailable('antigravity', 'shell').available).toBe(true);
    expect(grantAvailable('antigravity', 'browser')).toMatchObject({ available: false, reason: expect.stringMatching(/no permission rule/) });
    expect(grantAvailable('claude', 'shell').available).toBe(false);
    expect(grantsProblem('antigravity', ['shell'], 'restricted')).toMatch(/Project Restricted denies/);
    expect(permissionProblem('claude', { ...base, grants: ['images'] })).toMatch(/no native image generation/);
    expect(permissionProblem('codex', { ...base, grants: ['images'] })).toBeUndefined();
  });
  it('counts each new grant as a widening in its own words, and lists the powerful ones as limits', () => {
    expect(widens('codex', base, { ...base, grants: ['computer'] })).toEqual([`${TOOL_GRANTS.computer.allows} (Computer use)`]);
    expect(widens('codex', { ...base, grants: ['computer'] }, base)).toEqual([]);
    const summary = describeAccess({ provider: 'codex', config: { ...base, grants: ['browser', 'subagents'], accessContract: 5 }, cwd: 'C:\\w' });
    expect(summary.grants).toEqual(['Browser use', 'Subagents']);
    expect(summary.limits.some(l => /Browser use: it drives a web browser/.test(l))).toBe(true);
    expect(summary.limits.some(l => /Subagents/.test(l))).toBe(false);
    for (const g of AGENT_TOOL_GRANTS) expect(TOOL_GRANTS[g].allows.length).toBeGreaterThan(10);
  });
  it('a Claude summary says "no subagents" only when the grant is off, whichever mode it describes (2026-11-03)', () => {
    // the access-mode chooser built its summary without the agent's grants, so it always said "no shell or subagents"
    for (const access of ['restricted', 'standard'] as const) {
      const tools = (grants?: ['subagents']) => describeAccess({ provider: 'claude', config: { access, policy: 'read-only', ...(grants ? { grants, accessContract: 5 } : {}) }, cwd: 'C:\\w' }).tools;
      expect(tools(), access).toMatch(/helper agents/);
      expect(tools(['subagents']), access).not.toMatch(/subagents/);
    }
  });
});

describe('Claude: granted tools only, still checked and approved', () => {
  it('adds nothing without a grant: every grant tool is refused and disallowed', () => {
    const s = spec({});
    const { allowed } = claudeTools(s, true);
    for (const t of ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'Agent', 'Task', 'Skill', 'NotebookEdit', 'ExitPlanMode']) {
      expect(allowed).not.toContain(t);
      expect(claudeToolAllowed(s, t, {})).toMatch(/not switched on|outside the session tool policy/);
    }
    expect(claudeDisallowed(allowed, true)).toEqual(expect.arrayContaining(['Agent', 'Task', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'NotebookEdit', 'Skill']));
  });
  it('planning gives the task-list tools under each name, and they run without asking like TodoWrite (2026-12-01)', () => {
    const s = spec({ grants: ['planning'] });
    const { allowed } = claudeTools(s, true);
    for (const t of ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']) {
      expect(allowed).toContain(t);
      expect(claudeDisallowed(allowed, true)).not.toContain(t);
      expect(claudeToolAllowed(s, t, {})).toBeUndefined();
      expect(claudeAutoAllowed(s, t, {})).toBe(true);
    }
    // what the record says a build offered, and when that leaves no tool that writes a list
    expect(claudeGrantToolsOffered(['planning', 'web'], ['Read', 'EnterPlanMode', 'ExitPlanMode'])).toEqual({ planning: { offered: ['EnterPlanMode', 'ExitPlanMode'], notOffered: ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'] } });
    expect(claudeOffersNoTaskList({ grantTools: { planning: { offered: ['EnterPlanMode', 'ExitPlanMode'] } } })).toBe(true);
    expect(claudeOffersNoTaskList({ grantTools: { planning: { offered: ['TaskCreate', 'TaskUpdate'] } } })).toBe(false);
    expect(claudeOffersNoTaskList({ grantTools: { planning: { offered: ['TodoWrite'] } } })).toBe(false);
    // a list it can only change, never add to, is no list
    expect(claudeOffersNoTaskList({ grantTools: { planning: { offered: ['TaskUpdate', 'TaskList'] } } })).toBe(true);
    expect(claudeOffersNoTaskList({ grants: ['planning'] })).toBeUndefined();
    expect(claudeOffersNoTaskList(undefined)).toBeUndefined();
  });
  it('a grant adds exactly its tools; a subagent may not pick its own mode or leave the folder, and may run in the background (2026-11-20)', () => {
    const s = spec({ grants: ['planning', 'subagents'] });
    const { allowed } = claudeTools(s, true);
    expect(allowed).toEqual(expect.arrayContaining(['TodoWrite', 'EnterPlanMode', 'ExitPlanMode', 'Agent', 'Task', 'TaskStop']));
    expect(allowed).not.toContain('Skill');
    expect(claudeDisallowed(allowed, true)).not.toContain('Agent');
    expect(claudeToolAllowed(s, 'Agent', { description: 'd', prompt: 'p' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Agent', { description: 'd', prompt: 'p', mode: 'bypassPermissions' })).toMatch(/permission mode/);
    expect(claudeToolAllowed(s, 'Agent', { description: 'd', prompt: 'p', run_in_background: true })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Task', { description: 'd', prompt: 'p', isolation: 'worktree' })).toMatch(/isolation/);
    expect(claudeToolAllowed(s, 'Skill', { skill: 'x' })).toMatch(/not switched on/);
  });
  it('approvals: the plan list runs, leaving plan mode always asks, a subagent asks when every action asks', () => {
    const ask = spec({ grants: ['planning', 'subagents'] }), scoped = spec({ grants: ['planning', 'subagents'], approvals: 'scoped' });
    expect(claudeAutoAllowed(ask, 'TodoWrite', {})).toBe(true);
    expect(claudeAutoAllowed(scoped, 'ExitPlanMode', { plan: 'p' })).toBe(false);
    expect(claudeAutoAllowed(ask, 'Agent', {})).toBe(false);
    expect(claudeAutoAllowed(scoped, 'Agent', {})).toBe(true);
  });
  it('every Claude in Chrome call is told to ask, on any approvals setting: left undecided, Claude Code let some through', () => {
    const chrome = (approvals?: string) => spec({ grants: ['browser'], access: 'standard', ...(approvals ? { approvals } : {}) });
    for (const tool of ['tabs_context_mcp', 'navigate', 'tabs_close_mcp']) for (const s of [chrome(), chrome('scoped'), chrome('trusted')]) {
      expect(claudeAutoAllowed(s, `mcp__claude-in-chrome__${tool}`, {})).toBe(false);
      expect(claudePermissionDecision(s, `mcp__claude-in-chrome__${tool}`, {})).toBe('ask');
    }
  });
  it('a named MCP server is told to ask on Ask every time and allowed within scope; other tools keep their own rule', () => {
    expect(claudePermissionDecision(spec({ mcp: ['maya'] }), 'mcp__maya__scene_info', {})).toBe('ask');
    expect(claudePermissionDecision(spec({ mcp: ['maya'], approvals: 'scoped' }), 'mcp__maya__scene_info', {})).toBe('allow');
    expect(claudePermissionDecision(spec({ approvals: 'scoped' }), 'mcp__maya__scene_info', {})).toBeUndefined();
    expect(claudePermissionDecision(spec({}), 'Read', {})).toBe('allow');
    expect(claudePermissionDecision(spec({ approvals: 'scoped' }), 'Edit', {})).toBe('allow');
  });
  it('Ask every time asks for everything it does not allow: left undecided, Claude Code ran read-only shell inside the folder', () => {
    const ask = spec({ access: 'standard' });
    for (const tool of ['Bash', 'PowerShell', 'Edit', 'Write', 'WebFetch', 'ExitPlanMode']) expect(claudePermissionDecision(ask, tool, { command: 'echo hi' })).toBe('ask');
    expect(claudePermissionDecision(ask, 'AskUserQuestion', {})).toBeUndefined();
  });
  it('Within scope keeps read-only shell inside the folder to Claude Code\'s own rule, which still asks for the rest', () => {
    expect(claudePermissionDecision(spec({ access: 'standard', approvals: 'scoped' }), 'Bash', { command: 'echo hi' })).toBeUndefined();
    expect(permissionOptions('claude', 'standard').approvals.find(a => a.value === 'scoped')!.note).toMatch(/read-only commands in its folder run without asking/);
    expect(describeAccess({ provider: 'claude', config: { ...base, access: 'standard', approvals: 'scoped' }, cwd: os.tmpdir() } as never).approvalsDetail).toMatch(/read-only commands in its folder run without asking/);
  });
  it('with plugins granted, a plugin skill\'s allowed-tools cannot skip the prompt: everything not allowed is told to ask, on any approvals setting', () => {
    for (const approvals of ['ask', 'scoped'] as const) {
      const s = spec({ access: 'standard', grants: ['plugins'], approvals });
      expect(claudePermissionDecision(s, 'Bash', { command: 'echo hi' })).toBe('ask');
      expect(claudePermissionDecision(s, 'AskUserQuestion', {})).toBeUndefined();
    }
    expect(claudePermissionDecision(spec({ access: 'standard', grants: ['plugins'] }), 'Write', {})).toBe('ask');
    expect(claudePermissionDecision(spec({ access: 'standard', grants: ['plugins'], approvals: 'scoped' }), 'Write', {})).toBe('allow');
    expect(TOOL_GRANTS.plugins.allows).toMatch(/allowed-tools and inline shell don't apply/);
  });
  it('Agent, Task and Skill are told to ask on Ask every time: left undecided, they ran with no prompt (live step 8)', () => {
    for (const tool of ['Agent', 'Task', 'Skill']) {
      expect(claudePermissionDecision(spec({ grants: ['subagents', 'skills'] }), tool, {})).toBe('ask');
      expect(claudePermissionDecision(spec({ grants: ['subagents', 'skills'], approvals: 'scoped' }), tool, {})).toBe('allow');
    }
    expect(claudePermissionDecision(spec({ grants: ['subagents'] }), 'TaskStop', {})).toBe('allow');
  });
  it('the plugins grant brings the Skill tool, or a plugin\'s skills could not run', () => {
    expect(claudeTools(spec({ grants: ['plugins'] }), true).allowed).toContain('Skill');
  });
  it('the commands grant brings the Skill tool too: it asks on Ask every time, and the launch holds it to the handed-over names', () => {
    const s = spec({ grants: ['commands'] });
    expect(claudeTools(s, true).allowed).toContain('Skill');
    expect(claudeToolAllowed(s, 'Skill', { skill: 'user-commands:mine' })).toBeUndefined();
    expect(claudePermissionDecision(s, 'Skill', {})).toBe('ask');
    expect(grantAvailable('claude', 'commands').available).toBe(true);
    expect(TOOL_GRANTS.commands.allows).toMatch(/\/user-commands:<name>/);
  });
  it('the permissions summary stops saying no subagents once they are granted', () => {
    const summary = (grants: ManagedConfig['grants']) => describeAccess({ provider: 'claude', config: { ...base, access: 'restricted', policy: 'review', ...(grants ? { grants, accessContract: 5 } : {}) }, cwd: os.tmpdir() } as never).tools;
    expect(summary(undefined)).toMatch(/no shell or helper agents/);
    expect(summary(['subagents'])).toMatch(/no shell/);
    expect(summary(['subagents'])).not.toMatch(/subagents/);
  });
  it('notebook edits are path checked like Edit and need a role that writes', () => {
    const root = tmp('nb'); fs.writeFileSync(path.join(root, 'a.ipynb'), '{}');
    const write = spec({ grants: ['notebooks'] }, root), review = spec({ grants: ['notebooks'], policy: 'review' }, root);
    expect(claudeTools(write, true).allowed).toContain('NotebookEdit');
    expect(claudeTools(review, true).allowed).not.toContain('NotebookEdit');
    expect(claudeToolAllowed(write, 'NotebookEdit', { notebook_path: path.join(root, 'a.ipynb'), new_source: 'x' })).toBeUndefined();
    expect(claudeToolAllowed(write, 'NotebookEdit', { notebook_path: path.join(path.dirname(root), 'b.ipynb'), new_source: 'x' })).toMatch(/outside/);
    expect(claudeToolAllowed(write, 'NotebookEdit', { notebook_path: path.join(root, 'a.ipynb'), new_source: 'x', extra: 1 })).toMatch(/schema/);
    expect(claudeToolAllowed(review, 'NotebookEdit', { notebook_path: path.join(root, 'a.ipynb'), new_source: 'x' })).toMatch(/not switched on/);
  });
  it('hook check: safe mode is required unless a customization is granted; plugin hooks only with plugins; policy hooks never', () => {
    const listing = (hooks: any[], safeMode?: any) => ({ policy: { disabledByPolicy: false, managedOnly: false, pluginOnly: false, allDisabled: false, policyHookCount: 0 }, hooks, ...(safeMode ? { safeMode } : {}) });
    expect(() => verifyClaudePilotHooks(listing([]))).toThrow();
    expect(() => verifyClaudePilotHooks(listing([]), { customized: true })).not.toThrow();
    expect(() => verifyClaudePilotHooks(listing([{ disabled: false }]), { customized: true })).toThrow();
    expect(() => verifyClaudePilotHooks(listing([{ disabled: false }]), { customized: true, pluginHooks: true })).not.toThrow();
    expect(() => verifyClaudePilotHooks({ ...listing([], undefined), policy: { ...listing([]).policy, policyHookCount: 1 } }, { customized: true, pluginHooks: true })).toThrow();
  });
  it('launches with the granted tools, and keeps safe mode and the slash-command switch unless a customization is granted (fixture runtime)', async () => {
    // reported: the tools the stand-in's init message lists (what the build offered), when not its own three
    const run = async (grants: ManagedConfig['grants'], reported?: string[]) => {
      const root = tmp('claude'), home = path.join(root, 'home'); fs.mkdirSync(home);
      const script = runtimeFixture(root, 'claude');
      if (reported) fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace("tools:['Read','Write','AskUserQuestion']", `tools:${JSON.stringify(reported)}`));
      const binary = { path: process.execPath, prefixArgs: [script], needsShell: false };
      const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AOS_FIXTURE_ROOT: root };
      const adapter = new ClaudeManagedAdapter(binary, env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
      let runtime: Record<string, any> | undefined, limitations: string[] = []; const asked: string[] = [], said: string[] = [];
      const sink: RuntimeSink = { binding: (_id, p) => { runtime = p.runtime; limitations = p.limitations; }, acknowledged: () => undefined, event: (e) => { if (e.kind === 'diagnostic') said.push(e.text); }, resolved: () => undefined, request: (r) => { asked.push(r.title); void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { '0': ['one'] } } : { decision: 'allow-once' }); } };
      const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { ...base, model: 'fixture-model', ...(grants ? { grants, accessContract: 5 } : {}) } }, sink);
      const result = await handle.done; await handle.close();
      const argv: string[] = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(c => c.fixture === 'argv').args;
      return { result, argv, tools: argv[argv.indexOf('--tools') + 1] ?? '', runtime, limitations, said, asked };
    };
    const off = await run(undefined);
    expect(off.result.state).toBe('finished');
    expect(off.tools).not.toMatch(/TodoWrite|TaskCreate/);
    expect(off.argv).toContain('--disable-slash-commands');
    expect(off.runtime?.grantTools).toBeUndefined();
    const planning = await run(['planning']);
    expect(planning.result.state).toBe('finished');
    // planning asks for the task-list tools under every name a build may use (2026-12-01, second real turn)
    for (const t of ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'EnterPlanMode', 'ExitPlanMode']) expect(planning.tools.split(',')).toContain(t);
    expect(planning.argv).toContain('--disable-slash-commands');
    expect(planning.runtime?.grants).toEqual(['planning']);
    // the stand-in offered none of them, as 2.1.332 offered no task-list tool: recorded, and said on the card and in the activity
    expect(planning.runtime?.grantTools).toEqual({ planning: { offered: [], notOffered: ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'EnterPlanMode', 'ExitPlanMode'] } });
    expect(planning.limitations.some(l => /^Plan and task list: this Claude Code offered no task-list tool/.test(l))).toBe(true);
    expect(planning.said.some(t => /offered no task-list tool/.test(t))).toBe(true);
    // the second real turn's list: plan mode but no task-list tool
    const planMode = await run(['planning'], ['Read', 'Write', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']);
    expect(planMode.result.state).toBe('finished');
    expect(planMode.runtime?.grantTools.planning.offered).toEqual(['EnterPlanMode', 'ExitPlanMode']);
    expect(planMode.limitations.find(l => /^Plan and task list/.test(l))).toMatch(/it offered EnterPlanMode and ExitPlanMode/);
    // a build that offers the task tools under their own names: they are taken, and nothing is said
    const tasks = await run(['planning'], ['Read', 'Write', 'AskUserQuestion', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'EnterPlanMode', 'ExitPlanMode']);
    expect(tasks.result.state).toBe('finished');
    expect(tasks.runtime?.grantTools.planning).toEqual({ offered: ['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'EnterPlanMode', 'ExitPlanMode'], notOffered: ['TodoWrite'] });
    expect(tasks.limitations.some(l => /Plan and task list/.test(l))).toBe(false);
    const skills = await run(['skills']);
    expect(skills.argv).not.toContain('--disable-slash-commands');
    expect(skills.argv).toContain('--restricted');
    expect(skills.runtime?.customizations).toMatch(/safe mode off/);
    // the fixture's policy probes still include an Agent call: refused without the subagents grant, or the turn would have failed
    expect(skills.result.state).toBe('finished');
  }, 90000);
});

describe('Codex: granted features stay on, every other one is forced off', () => {
  const allFeatures = (on: string[]) => [...TRIAL_DISABLED_FEATURES.filter(n => !['collab', 'codex_hooks'].includes(n)).map(name => ({ name, enabled: on.includes(name), stage: 'stable' })), ...[...TRIAL_ENABLED_FEATURES].map(name => ({ name, enabled: true, stage: 'stable' }))];
  it('launch overrides switch on exactly the granted features and the user\'s own skills and plugins only when granted', () => {
    const d = { skills: ['pdf'], plugins: ['p@m'], mcp: [] };
    const off = profileLaunchArgs(d);
    expect(off).toContain('features.multi_agent=false'); expect(off).toContain('features.browser_use=false');
    expect(off).toContain('skills.config=[{name="pdf",enabled=false}]'); expect(off).toContain('plugins.p@m.enabled=false');
    const on = profileLaunchArgs({ ...d, plugins: [] }, undefined, undefined, false, ['multi_agent', 'browser_use', 'plugins'], true);
    expect(on).toContain('features.multi_agent=true'); expect(on).toContain('features.browser_use=true'); expect(on).toContain('features.plugins=true');
    expect(on).toContain('features.computer_use=false'); expect(on).toContain('features.browser_use_full_cdp_access=false'); expect(on).toContain('features.remote_plugin=false');
    expect(on).toContain('skills.include_instructions=true'); expect(on.join(' ')).not.toMatch(/name="pdf",enabled=false|plugins\.p@m/);
    expect(profileOverrides(d, undefined, false, ['image_generation']).features.image_generation).toBe(true);
  });
  it('the feature check accepts exactly what is granted: an ungranted enabled feature, or a granted one left off, refuses the turn', () => {
    expect(() => verifyTrialFeatures(allFeatures([]), false)).not.toThrow();
    expect(() => verifyTrialFeatures(allFeatures(['multi_agent']), false)).toThrow(/restricted contract/);
    expect(() => verifyTrialFeatures(allFeatures(['multi_agent']), false, ['multi_agent'])).not.toThrow();
    expect(() => verifyTrialFeatures(allFeatures([]), false, ['multi_agent'])).toThrow();
    const plain = ['multi_agent', 'collab', 'apps', 'plugins', 'browser_use', 'computer_use', 'js_repl', 'image_generation'].map(name => ({ name, enabled: name === 'computer_use' }));
    // the everyday rule (codex-features.ts): an ungranted computer_use the launch turned off refuses; granted, it must be on
    expect(() => codexFeatureRule(plain, false, REQUIRED_DISABLED_FEATURES, [], [])).toThrow(/computer_use: it is part of Computer use, which this agent was not given/);
    expect(() => codexFeatureRule(plain, false, REQUIRED_DISABLED_FEATURES.filter(n => n !== 'computer_use'), [], ['computer_use'])).not.toThrow();
    expect(() => codexFeatureRule(plain.map(f => ({ ...f, enabled: false })), false, REQUIRED_DISABLED_FEATURES.filter(n => n !== 'computer_use'), [], ['computer_use'])).toThrow(/need Codex's computer_use on/);
  });
  it('inventories: enabled user skills or plugins refuse the turn unless granted', () => {
    const cwd = 'C:\\w', hooks = { data: [{ cwd, hooks: [], errors: [], warnings: [] }] };
    const plugins = { marketplaces: [{ plugins: [{ installed: true, enabled: true }] }], marketplaceLoadErrors: [] }, skills = { data: [{ cwd, skills: [{ name: 's', enabled: true }], errors: [] }] };
    const none = { marketplaces: [], marketplaceLoadErrors: [] }, noSkills = { data: [{ cwd, skills: [], errors: [] }] };
    expect(() => verifyCodexInventories(hooks, plugins, noSkills, cwd)).toThrow(/Plugin/);
    expect(() => verifyCodexInventories(hooks, plugins, noSkills, cwd, { plugins: true })).not.toThrow();
    expect(() => verifyCodexInventories(hooks, none, skills, cwd)).toThrow(/skill/);
    expect(() => verifyCodexInventories(hooks, none, skills, cwd, { skills: true })).not.toThrow();
  });
  it('a granted feature is on in the thread overrides and reported; the same runtime refuses an agent without the grant (fixture runtime)', async () => {
    const root = tmp('codex'), home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', 'enabled-multi_agent')], needsShell: false };
    const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root };
    const adapter = new CodexManagedAdapter(binary, env, { account: 'chatgpt', modelProvider: 'openai' });
    let runtime: Record<string, any> | undefined;
    const sink: RuntimeSink = { binding: (_id, p) => { runtime = p.runtime; }, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r) => { void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { q: ['one'] } } : { decision: r.decisions.includes('allow-turn') ? 'allow-turn' : 'deny' }); } };
    const granted = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { ...base, model: 'fixture-model', grants: ['subagents'], accessContract: 5 } }, sink);
    expect(await granted.done).toMatchObject({ state: 'finished' }); await granted.close();
    const calls = () => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const start = calls().find(m => m.method === 'thread/start').params.config;
    expect(start.features.multi_agent).toBe(true); expect(start.features.computer_use).toBe(false);
    expect(start.computer_use).toEqual({ default_app_access: 'deny', windows: { aumids: {}, exes: [] } });
    expect(runtime?.grants).toEqual(['subagents']);
    const ungranted = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { ...base, model: 'fixture-model' } }, sink);
    expect(await ungranted.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/Codex reports multi_agent on after Lattice Aspect turned it off for this turn: multi_agent: it is part of Subagents, which this agent was not given/) }); await ungranted.close();
    expect(calls().filter(m => m.method === 'turn/start')).toHaveLength(1);
  }, 60000);
});

describe('the service: confirmed, audited, next turn, locked by default', () => {
  class Capture implements RuntimeAdapter {
    id = 'capture'; specs: RuntimeSpec[] = [];
    start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      this.specs.push(s);
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
      sink.process?.({ pid: 700601, createdAt: '133700000000000601', executable: 'C:\\synthetic\\runtime.exe' });
      // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
      // follows waits for that submission
      const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(s.nativeId ?? `native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
      setTimeout(() => void submitted.then((ok) => { if (!ok) return; finish({ state: 'finished' }); exit(); }), 5);
      return { generation: s.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => 'fixture' };
    }
  }
  it('starts with nothing, needs a confirmation to add a grant, audits it, applies it on the next turn and revokes it', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const capture = new Capture(), grants = new NetworkGrants(path.join(h.root, 'grants'));
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: capture, codex: capture }, grants, checkWriter: async () => undefined });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const s = managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: base });
    expect(s.config.grants).toBeUndefined(); expect(s.config.accessContract).toBeUndefined();
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'first' });
    await waitFor(() => capture.specs.length === 1 && managed.get(s.id).execution === 'finished', 15_000);
    expect(capture.specs[0]!.config.grants).toBeUndefined();
    const next = { ...managed.get(s.id).config, grants: ['plugins' as const, 'subagents' as const, 'subagents' as const] };
    expect(() => managed.configure(s.id, managed.get(s.id).configVersion, next)).toThrow(/loads your installed plugins.*Your plugins/);
    expect(() => managed.configure(s.id, managed.get(s.id).configVersion, { ...next, grants: ['browser'] }, true)).toThrow(/outside the container/);
    const on = managed.configure(s.id, managed.get(s.id).configVersion, next, true);
    expect(on.config).toMatchObject({ grants: ['plugins', 'subagents'], accessContract: 5 });
    expect(managed.network(s.id).audit.map(a => [a.kind, a.detail])).toEqual([['tools-enabled', 'Tools switched on by you: plugins, subagents (from its next turn).']]);
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'second' });
    await waitFor(() => capture.specs.length === 2 && managed.get(s.id).execution === 'finished', 15_000);
    expect(capture.specs[1]!.config.grants).toEqual(['plugins', 'subagents']);
    // switching off is never a widening; it applies before the next turn and drops back to the earlier contract
    const narrowed = { ...managed.get(s.id).config }; delete narrowed.grants;
    const off = managed.configure(s.id, managed.get(s.id).configVersion, narrowed);
    expect(off.config.grants).toBeUndefined(); expect(off.config.accessContract).toBeUndefined();
    expect(managed.network(s.id).audit.map(a => a.kind)).toEqual(['tools-enabled', 'tools-removed']);
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'third' });
    await waitFor(() => capture.specs.length === 3 && managed.get(s.id).execution === 'finished', 15_000);
    expect(capture.specs[2]!.config.grants).toBeUndefined();
  }, 60_000);
  it('refuses a new grant while the audit is unavailable, and refuses a grant the runtime lacks', () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const grants = new NetworkGrants(path.join(h.root, 'grants')); Object.defineProperty(grants, 'unavailable', { value: 'disk full' });
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: new Capture(), codex: new Capture() }, grants, checkWriter: async () => undefined });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    expect(() => managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { ...base, grants: ['subagents'] } })).toThrow('The app can’t check the permissions record, so you can’t enable more tools yet. disk full');
    expect(() => managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { ...base, grants: ['computer'] } })).toThrow(/desktop app/);
  });
});
