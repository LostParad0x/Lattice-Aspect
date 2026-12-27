import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { permissionProblem } from '../../shared/access.js';
import { CODEX_JS_TOOLS, TOOL_GRANTS, codexGrantBackend, codexGrantFeatures, grantsProblem } from '../../shared/tools.js';
import { ClaudeManagedAdapter } from '../agents/managed/claude.js';
import { CodexManagedAdapter, backendInstructions, codexTurnFeatures } from '../agents/managed/codex.js';
import type { RuntimeControl, RuntimeSink } from '../agents/managed/contract.js';
import { listedSkills, profileLaunchArgs, profileOverrides, readPluginSkills, settledSkills, withoutBackendSkills } from '../agents/managed/codex-profile.js';
import { REQUIRED_DISABLED_FEATURES, verifyCodexInventories } from '../agents/managed/codex-policy.js';
import { codexFeatureRule } from '../agents/managed/codex-features.js';
import { runtimeFixture } from './managed-runtime-fixture.js';

/** Browser and computer use: a grant connects its real backend, every js call asks, and an MCP request reaches the user bound
 * to this thread and turn (2026-10-30). Fixture runtimes only: no real agent turn, provider, browser or MCP server runs here. */
const base = { policy: 'workspace', trustRuntime: true, model: 'fixture-model', access: 'standard' } as any;
const roots: string[] = [];
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-backends-')); roots.push(dir); return fs.realpathSync(dir); };
afterEach(() => { for (const dir of roots.splice(0)) try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* an owned fixture may hold it briefly */ } });

function run(mode: string, config: Record<string, unknown> = { grants: ['browser'], accessContract: 5 }, subscription = false) {
  const root = tmp(), home = path.join(root, 'home'); fs.mkdirSync(home);
  const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', mode)], needsShell: false };
  const adapter = new CodexManagedAdapter(binary, { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root }, { account: 'chatgpt', modelProvider: 'openai' }, undefined, subscription ? { home } : undefined);
  if (subscription) vi.spyOn(adapter, 'restrictedProbe').mockResolvedValue({ ok: true, at: new Date().toISOString(), detail: 'fixture probe', checks: [] });
  const requests: RuntimeControl[] = [], diagnostics: string[] = [], resolved: string[] = [];
  let runtime: Record<string, any> | undefined, limitations: string[] = [];
  let onRequest: (r: RuntimeControl) => void = () => undefined;
  const sink: RuntimeSink = { binding: (_id, p) => { runtime = p.runtime; limitations = p.limitations; }, acknowledged: () => undefined, event: (e) => { if (e.kind === 'diagnostic') diagnostics.push(e.text); }, resolved: (id) => { resolved.push(id); }, request: (r) => { requests.push(r); onRequest(r); } } as RuntimeSink;
  const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { ...base, ...config } }, sink);
  const calls = () => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  return { root, adapter, handle, requests, diagnostics, resolved, calls, runtime: () => runtime, limitations: () => limitations, setOnRequest: (fn: (r: RuntimeControl) => void) => { onRequest = fn; } };
}
const responseTo = (calls: any[], id: string) => calls.find(c => c.id === id && !c.method);
async function until(check: () => boolean, ms = 15000) { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 20)); } }

describe('what a grant connects', () => {
  it('reports the same container configuration the managed adapter actually launched on an early exit', async () => {
    const { handle } = run('exit-with-launch-mode', { access: 'restricted', network: 'off', policy: 'review' }, true);
    try {
      const result = await handle.done;
      expect(result.state).toBe('failed');
      expect(result.error).toContain('Started as Project Restricted; AppContainer on; executable ');
      expect(result.error).toContain('Codex wrote before exit: fixture configured AppContainer');
    } finally { await handle.close(); }
  }, 30_000);

  it('identifies a failing discovery process before the restricted turn starts', async () => {
    const { handle } = run('exit-in-discovery', { access: 'restricted', network: 'off', policy: 'review' }, true);
    try {
      const result = await handle.done;
      expect(result.error).toContain('Started as read-only runtime check; AppContainer off; executable ');
      expect(result.error).toContain('Codex wrote before exit: fixture without AppContainer');
    } finally { await handle.close(); }
  }, 30_000);
  it('browser and computer name their real backend; the flag alone is not enough', () => {
    expect(codexGrantBackend(['browser'])).toEqual({ plugins: ['browser@openai-bundled', 'chrome@openai-bundled'], mcp: ['node_repl'], requires: [{ grant: 'browser', plugin: 'browser@openai-bundled' }] });
    expect(codexGrantBackend(['computer']).plugins).toEqual(['computer-use@openai-bundled']);
    expect(codexGrantBackend(['browser', 'computer']).mcp).toEqual(['node_repl']);
    expect(codexGrantBackend(['subagents', 'images'])).toEqual({ plugins: [], mcp: [], requires: [] });
    expect(codexGrantFeatures(['browser', 'computer'])).toEqual(['browser_use', 'plugins', 'computer_use']);
  });

  it('routes MCP approvals as elicitations only when an MCP server is on', () => {
    expect(codexTurnFeatures(['images'], [])).not.toContain('tool_call_mcp_elicitation');
    expect(codexTurnFeatures([], ['blender'])).toContain('tool_call_mcp_elicitation');
    expect(() => codexFeatureRule(REQUIRED_DISABLED_FEATURES.map(name => ({ name, enabled: false })), false, REQUIRED_DISABLED_FEATURES, [], ['tool_call_mcp_elicitation'])).not.toThrow();
  });

  it('leaves only the granted backend on at launch, gates js, and keeps the other plugins and servers off', () => {
    const args = profileLaunchArgs({ skills: ['mine'], plugins: ['github@openai-curated'], mcp: ['blender'] }, undefined, undefined, false, ['browser_use', 'plugins'], false, true, ['node_repl']).join(' ');
    expect(args).toContain('features.browser_use=true'); expect(args).toContain('features.plugins=true');
    expect(args).toContain('features.computer_use=false'); expect(args).toContain('features.browser_use_full_cdp_access=false'); expect(args).toContain('features.in_app_browser=false'); expect(args).toContain('features.remote_plugin=false');
    expect(args).toContain('plugins.github@openai-curated.enabled=false'); expect(args).toContain('mcp_servers.blender.enabled=false');
    expect(args).toContain(`mcp_servers.node_repl.enabled_tools=${JSON.stringify(CODEX_JS_TOOLS)}`);
    expect(args).toContain('mcp_servers.node_repl.tools.js.approval_mode="prompt"');
    expect(args).toContain('mcp_servers.node_repl.default_tools_approval_mode="prompt"');
    expect(args).toContain('skills.include_instructions=true');
    expect(args).toContain('skills.bundled.enabled=false');
  });

  it('turns on bundled skills and skill search only with the skills grant', () => {
    expect(TOOL_GRANTS.skills.codex.features).toEqual(['skill_search']);
    expect(profileOverrides({ skills: [], plugins: [], mcp: [] }, undefined, false, ['skill_search'], true).skills.bundled.enabled).toBe(true);
    expect(profileOverrides({ skills: [], plugins: [], mcp: [] }).skills.bundled.enabled).toBe(false);
    expect(profileOverrides({ skills: [], plugins: [], mcp: [] }).features.skill_search).toBe(false);
    expect(profileOverrides({ skills: [], plugins: [], mcp: [] }, undefined, false, ['skill_search'], true).features.skill_search).toBe(true);
    expect(profileLaunchArgs({ skills: [], plugins: [], mcp: [] }, undefined, undefined, false, ['skill_search'], true).join(' ')).toContain('skills.bundled.enabled=true');
  });

  it('a plugins grant accepts its plugins\' own skills, not the user\'s other skills', () => {
    const hooks = { data: [{ cwd: 'C:\\w', hooks: [], errors: [], warnings: [] }] }, plugins = { marketplaces: [{ name: 'm', plugins: [{ id: 'github@m', name: 'github', installed: true, enabled: true }] }], marketplaceLoadErrors: [] };
    const skills = (list: unknown[]) => ({ data: [{ cwd: 'C:\\w', skills: list, errors: [] }] });
    expect(() => verifyCodexInventories(hooks, plugins, skills([{ name: 'github:review', enabled: true }, { name: 'mine', enabled: false }]), 'C:\\w', { plugins: true })).not.toThrow();
    expect(() => verifyCodexInventories(hooks, plugins, skills([{ name: 'mine', enabled: true }]), 'C:\\w', { plugins: true })).toThrow(/no enabled skills/);
    expect(() => verifyCodexInventories(hooks, { ...plugins, marketplaces: [] }, skills([{ name: 'github:review', enabled: true }]), 'C:\\w')).toThrow(/no enabled skills/);
  });

  it('accepts exactly the backend plugins and their skill, nothing else of the user\'s', () => {
    const hooks = (cwd: string) => ({ data: [{ cwd, hooks: [], errors: [], warnings: [] }] }), skills = (cwd: string, list: unknown[]) => ({ data: [{ cwd, skills: list, errors: [] }] });
    const plugins = (id: string) => ({ marketplaces: [{ name: 'm', plugins: [{ id, name: id, installed: true, enabled: true }] }], marketplaceLoadErrors: [] });
    const allow = { backendPlugins: ['computer-use@openai-bundled'] };
    expect(() => verifyCodexInventories(hooks('C:\\w'), plugins('computer-use@openai-bundled'), skills('C:\\w', [{ name: 'computer-use:computer-use', enabled: true }, { name: 'mine', enabled: false }]), 'C:\\w', allow)).not.toThrow();
    expect(() => verifyCodexInventories(hooks('C:\\w'), plugins('github@openai-curated'), skills('C:\\w', []), 'C:\\w', allow)).toThrow(/plugins remain enabled/);
    expect(() => verifyCodexInventories(hooks('C:\\w'), plugins('computer-use@openai-bundled'), skills('C:\\w', [{ name: 'mine', enabled: true }]), 'C:\\w', allow)).toThrow(/no enabled skills/);
    expect(() => verifyCodexInventories(hooks('C:\\w'), plugins('computer-use@openai-bundled'), skills('C:\\w', []), 'C:\\w')).toThrow(/plugins remain enabled/);
  });

  it('Project Restricted cannot have what runs outside the container', () => {
    expect(grantsProblem('codex', ['browser'], 'restricted')).toMatch(/outside the container/);
    expect(grantsProblem('codex', ['computer'], 'restricted')).toMatch(/outside the container/);
    expect(grantsProblem('claude', ['browser'], 'restricted')).toMatch(/outside the container/);
    expect(grantsProblem('codex', ['subagents'], 'restricted')).toBeUndefined();
    expect(grantsProblem('codex', ['browser'], 'standard')).toBeUndefined();
    expect(permissionProblem('codex', { ...base, access: 'restricted', grants: ['browser'], accessContract: 5 })).toMatch(/outside the container/);
    expect(TOOL_GRANTS.computer.allows).toMatch(/Every step asks you first/);
    expect(TOOL_GRANTS.computer.allows).toMatch(/could do anything you can/);
  });

  it('tells the model how to reach the backend, and only for what was granted', () => {
    expect(backendInstructions(['images'])).toBeUndefined();
    expect(backendInstructions(['browser'])).toContain('@oai/browser-desktop');
    expect(backendInstructions(['browser'])).not.toContain('@oai/sky');
    expect(backendInstructions(['computer'])).toContain('@oai/sky');
    expect(backendInstructions(['computer'])).toMatch(/asks the user first/);
  });
});

describe('a turn with a browser grant', () => {
  it('sends the gated runtime in the thread config and reports the limit plainly', async () => {
    const t = run('elicit');
    t.setOnRequest(r => { void r.respond({ decision: 'allow-once' }); });
    expect(await t.handle.done).toMatchObject({ state: 'finished' }); await t.handle.close();
    const start = t.calls().find(m => m.method === 'thread/start').params;
    expect(start.config.features).toMatchObject({ browser_use: true, plugins: true, computer_use: false, tool_call_mcp_elicitation: true });
    expect(start.config.mcp_servers.node_repl).toEqual({ enabled: true, enabled_tools: CODEX_JS_TOOLS, default_tools_approval_mode: 'prompt', tools: { js: { approval_mode: 'prompt' }, js_reset: { approval_mode: 'approve' }, turn_ended: { approval_mode: 'approve' } } });
    expect(start.developerInstructions).toContain('@oai/browser-desktop');
    expect(t.runtime()?.mcpServers).toEqual([{ name: 'node_repl', status: 'connected' }]);
    expect(t.limitations().join(' ')).toMatch(/outside its sandbox.*Every js call asks you first/);
  }, 60000);

  it('stops before input, saying what is missing, when the plugin or runtime is not on this PC', async () => {
    for (const [mode, says] of [['elicit-noplugin', /browser plugin, which is not installed/], ['elicit-norepl', /node_repl runtime, which is not in your Codex configuration/], ['elicit-nojs', /did not offer its js tool/]] as const) {
      const t = run(mode);
      expect(await t.handle.done).toMatchObject({ state: 'failed', error: expect.stringMatching(says) }); await t.handle.close();
      expect(t.calls().filter(m => m.method === 'turn/start')).toHaveLength(0);
    }
  }, 90000);

  it('asks for the plugin list with the plugins feature on, and switches the user\'s other plugins off for a backend grant', async () => {
    // Codex reports no plugins at all with the feature off (measured on the real 0.160.0: 0 against 13), and the fixture does the same.
    const root = tmp(), home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', 'elicit-others')], needsShell: false };
    const adapter = new CodexManagedAdapter(binary, { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root }, { account: 'chatgpt', modelProvider: 'openai' }, undefined, { home: path.join(home, '.codex'), skillSettleMs: 50 });
    const sink = { binding: () => undefined, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r: RuntimeControl) => { void r.respond({ decision: 'cancel' }); } } as unknown as RuntimeSink;
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { ...base, grants: ['browser'], accessContract: 5 } }, sink);
    await handle.done; await handle.close();
    const spawns = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(c => c.fixture === 'argv').map(c => c.args.join(' '));
    const turn = spawns.at(-1)!;
    expect(spawns.some(a => a.includes('features.plugins=true') && !a.includes('plugins.github'))).toBe(true);
    expect(turn).toContain('features.plugins=true');
    expect(turn).toContain('plugins.github@openai-curated.enabled=false');
    expect(turn).not.toContain('plugins.browser@openai-bundled.enabled=false');
    expect(turn).not.toContain('plugins.chrome@openai-bundled.enabled=false');
  }, 60000);

  it('reports each grant\'s backend separately, from read-only inventories, without starting a thread', async () => {
    const t = run('elicit');
    t.setOnRequest(r => { void r.respond({ decision: 'cancel' }); });
    await t.handle.done; await t.handle.close();
    const before = t.calls().filter(m => m.method === 'thread/start').length;
    const found = await t.adapter.toolBackends(t.root, true);
    expect(found.find(b => b.grant === 'browser')).toMatchObject({ backend: 'found', proven: true });
    expect(found.find(b => b.grant === 'computer')).toMatchObject({ backend: 'missing', proven: false, detail: expect.stringMatching(/computer-use plugin is not installed/) });
    expect(found.find(b => b.grant === 'subagents')).toMatchObject({ backend: 'not-needed', proven: true });
    expect(found.find(b => b.grant === 'planning')).toMatchObject({ backend: 'not-needed', proven: false });
    expect(found.filter(b => b.proven).map(b => b.grant)).toEqual(['subagents', 'skills', 'plugins', 'browser', 'images']);
    expect(t.calls().filter(m => m.method === 'thread/start').length).toBe(before);
    expect(t.calls().filter(m => m.method === 'turn/start').length).toBe(1);
  }, 60000);
});

describe('skills of the plugins Codex syncs for the account', () => {
  // Measured on the real 0.160.0: they land about a second after start, are not in plugin/installed, and only their names reach them.
  function subscribed(mode: string) {
    const root = tmp(), home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', mode)], needsShell: false };
    const adapter = new CodexManagedAdapter(binary, { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root }, { account: 'chatgpt', modelProvider: 'openai' }, undefined, { home: path.join(home, '.codex'), skillSettleMs: 1500 });
    const sink = { binding: () => undefined, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r: RuntimeControl) => { void r.respond({ decision: 'cancel' }); } } as unknown as RuntimeSink;
    const calls = () => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    return { calls, start: (grants: string[]) => adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { ...base, grants, accessContract: 5 } }, sink) };
  }
  const google = { name: 'google-drive:google-docs', enabled: false };
  // The fixture's feature list stops a subscription turn at a later check, so these go as far as the thread: past the skill check.
  const pastSkills = { error: expect.stringMatching(/skill inventory/) };

  it('switches them off by name in the launch and the thread, and reads the inventory only after they land', async () => {
    const t = subscribed('elicit-remote'), h = t.start(['browser']);
    expect(await h.done).not.toMatchObject(pastSkills); await h.close();
    const calls = t.calls(), lastSpawn = calls.map(c => c.fixture).lastIndexOf('argv'), turnProcess = calls.slice(lastSpawn);
    expect(turnProcess[0].args.join(' ')).toContain('{name="google-drive:google-docs",enabled=false}');
    expect(calls.find(c => c.method === 'thread/start').params.config.skills.config).toContainEqual(google);
    expect(calls.filter(c => c.method === 'thread/start')).toHaveLength(1);
    const hooksAt = turnProcess.findIndex(c => c.method === 'hooks/list');
    expect(turnProcess.slice(0, hooksAt).filter(c => c.method === 'skills/list').length).toBeGreaterThan(1);
  }, 60000);

  it('keeps them off for an agent with the skills grant too', async () => {
    const t = subscribed('elicit-remote'), h = t.start(['browser', 'skills']);
    expect(await h.done).not.toMatchObject(pastSkills); await h.close();
    expect(t.calls().find(c => c.method === 'thread/start').params.config.skills.config).toEqual([google]);
  }, 60000);

  it('leaves them on for an agent with the plugins grant, without waiting for them', async () => {
    const t = subscribed('elicit-remote'), h = t.start(['browser', 'plugins']);
    expect(await h.done).not.toMatchObject(pastSkills); await h.close();
    const calls = t.calls();
    expect(calls.find(c => c.method === 'thread/start').params.config.skills.config).not.toContainEqual(google);
    expect(calls.filter(c => c.fixture === 'argv').at(-1).args.join(' ')).not.toContain('google-drive:google-docs');
  }, 60000);

  it('refuses one discovery has not seen, naming it, sends nothing, and the next send finds and switches it off', async () => {
    const t = subscribed('elicit-newremote'), first = t.start(['browser']);
    expect(await first.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/no enabled skills.*Still on: work-pets:create-pet/) }); await first.close();
    expect(t.calls().filter(c => c.method === 'thread/start' || c.method === 'turn/start')).toHaveLength(0);
    const second = t.start(['browser']);
    expect(await second.done).not.toMatchObject(pastSkills); await second.close();
    expect(t.calls().filter(c => c.method === 'thread/start')).toHaveLength(1);
    expect(t.calls().filter(c => c.method === 'thread/start').at(-1).params.config.skills.config).toContainEqual({ name: 'work-pets:create-pet', enabled: false });
  }, 90000);

  it('the launch arguments and overrides name them with and without the skills grant', () => {
    const d = { skills: ['mine'], plugins: [], mcp: [], pluginSkills: ['google-drive:google-docs'] };
    const on = (skills: boolean) => profileLaunchArgs(d, undefined, undefined, false, [], skills).find(a => a.startsWith('skills.config='));
    expect(on(false)).toBe('skills.config=[{name="mine",enabled=false},{name="google-drive:google-docs",enabled=false}]');
    expect(on(true)).toBe('skills.config=[{name="google-drive:google-docs",enabled=false}]');
    expect(profileOverrides(d, undefined, false, [], true).skills.config).toEqual([google]);
    expect(profileLaunchArgs({ skills: [], plugins: [], mcp: [] }).some(a => a.startsWith('skills.config='))).toBe(false);
  });

  it('reads only plugin skills that are on, and refuses a name it could not pass safely', () => {
    const list = (skills: unknown[]) => ({ data: [{ cwd: 'C:\\w', skills, errors: [] }] });
    expect(readPluginSkills(list([{ name: 'b:two', enabled: true }, { name: 'a:one' }, { name: 'c:off', enabled: false }, { name: 'mine', enabled: true }]))).toEqual(['a:one', 'b:two']);
    expect(() => readPluginSkills(list([{ name: 'a:"]', enabled: true }]))).toThrow(/cannot switch off safely/);
    expect(withoutBackendSkills(['browser:use', 'google-drive:docs'], ['browser@openai-bundled'])).toEqual(['google-drive:docs']);
  });

  it('settles once they have landed and two reads agree, or when the budget runs out', async () => {
    const list = (names: string[]) => ({ data: [{ skills: names.map(name => ({ name })) }] });
    let reads = 0;
    const landing = await settledSkills(async () => list(++reads < 2 ? [] : ['a:one']), s => listedSkills(s).length > 0, 3000);
    expect(listedSkills(landing).map(s => s.name)).toEqual(['a:one']);
    expect(reads).toBe(3);
    const started = Date.now();
    expect(listedSkills(await settledSkills(async () => list([]), () => false, 120))).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('the skills grant does not cover a plugin\'s skills, and the refusal names what is still on', () => {
    const hooks = { data: [{ cwd: 'C:\\w', hooks: [], errors: [], warnings: [] }] }, plugins = { marketplaces: [], marketplaceLoadErrors: [] };
    const skills = (s: unknown[]) => ({ data: [{ cwd: 'C:\\w', skills: s, errors: [] }] });
    expect(() => verifyCodexInventories(hooks, plugins, skills([{ name: 'mine', enabled: true }]), 'C:\\w', { skills: true })).not.toThrow();
    expect(() => verifyCodexInventories(hooks, plugins, skills([{ name: 'mine', enabled: true }, { name: 'computer-use:computer-use', enabled: true }]), 'C:\\w', { skills: true, backendPlugins: ['computer-use@openai-bundled'] })).not.toThrow();
    expect(() => verifyCodexInventories(hooks, plugins, skills([{ name: 'google-drive:google-docs', enabled: true }]), 'C:\\w', { skills: true })).toThrow(/no enabled skills.*Still on: google-drive:google-docs/);
    const many = Array.from({ length: 7 }, (_, i) => ({ name: `p:s${i}`, enabled: true }));
    expect(() => verifyCodexInventories(hooks, plugins, skills(many), 'C:\\w')).toThrow(/p:s4 and 2 more/);
  });
});

describe('an MCP request from request to response', () => {
  it('a tool approval with no itemId and a null turnId reaches the user bound to the active turn, and answers once', async () => {
    const t = run('elicit');
    await until(() => t.requests.length > 0);
    const r = t.requests[0]!;
    expect(r).toMatchObject({ id: 'e1', kind: 'approval', itemId: 'elicitation:e1', decisions: ['allow-once', 'deny', 'cancel'], questions: [] });
    expect(r.nativeTurnId).toBeTruthy();
    expect(r.title).toContain('js');
    expect(r.detail).toContain('sky.list_windows');
    expect(await r.respond({ decision: 'allow-once' })).toBe('sent');
    expect(await t.handle.done).toMatchObject({ state: 'finished' }); await t.handle.close();
    expect(responseTo(t.calls(), 'e1').result).toEqual({ action: 'accept', content: {}, _meta: null });
    expect(t.resolved).toContain('e1');
  }, 60000);

  it('deny and cancel send decline and cancel', async () => {
    for (const [decision, action] of [['deny', 'decline'], ['cancel', 'cancel']] as const) {
      const t = run('elicit');
      await until(() => t.requests.length > 0);
      await t.requests[0]!.respond({ decision });
      await t.handle.done; await t.handle.close();
      expect(responseTo(t.calls(), 'e1').result).toEqual({ action, content: null, _meta: null });
    }
  }, 90000);

  it('a form goes through as questions and comes back in the schema\'s types', async () => {
    const t = run('elicit-form');
    await until(() => t.requests.length > 0);
    const r = t.requests[0]!;
    expect(r).toMatchObject({ kind: 'input', decisions: ['answer', 'deny', 'cancel'] });
    expect(r.questions.map(q => [q.id, q.optional === true])).toEqual([['level', false], ['note', true]]);
    await expect(r.respond({ decision: 'answer', answers: { level: ['z'] } })).rejects.toThrow(/listed options/);
    expect(responseTo(t.calls(), 'e1')).toBeUndefined();
    await r.respond({ decision: 'answer', answers: { level: ['a'] } });
    await t.handle.done; await t.handle.close();
    expect(responseTo(t.calls(), 'e1').result).toEqual({ action: 'accept', content: { level: 'a' }, _meta: null });
  }, 60000);

  it('a link is shown, never opened', async () => {
    const t = run('elicit-url');
    await until(() => t.requests.length > 0);
    expect(t.requests[0]!.detail).toContain('https://example.com/auth');
    await t.requests[0]!.respond({ decision: 'allow-once' });
    await t.handle.done; await t.handle.close();
    expect(responseTo(t.calls(), 'e1').result).toEqual({ action: 'accept', content: null, _meta: null });
  }, 60000);

  it('a tool approval that arrives as a question never offers to remember the answer', async () => {
    const t = run('elicit-legacy');
    await until(() => t.requests.length > 0);
    expect(t.requests[0]!.questions[0]!.options).toEqual(['Allow', 'Cancel']);
    await t.requests[0]!.respond({ decision: 'answer', answers: { 'mcp_tool_call_approval_call-1': ['Allow'] } });
    await t.handle.done; await t.handle.close();
    expect(responseTo(t.calls(), 'e1').result.answers['mcp_tool_call_approval_call-1']).toEqual({ answers: ['Allow'] });
  }, 60000);

  it('declines an unauthorized server without showing it', async () => {
    const t = run('elicit-stranger');
    await t.handle.done; await t.handle.close();
    expect(t.requests).toHaveLength(0);
    expect(responseTo(t.calls(), 'e1').result).toEqual({ action: 'decline', content: null, _meta: null });
    expect(t.diagnostics.join(' ')).toMatch(/stranger is not named for this agent/);
  }, 60000);

  it('refuses identity checks and secrets without asking', async () => {
    for (const [mode, action, says] of [['elicit-verify', 'cancel', /only the Codex app/], ['elicit-secret', 'decline', /does not collect or store secrets/]] as const) {
      const t = run(mode);
      await t.handle.done; await t.handle.close();
      expect(t.requests).toHaveLength(0);
      expect(responseTo(t.calls(), 'e1').result).toEqual({ action, content: null, _meta: null });
      expect(t.diagnostics.join(' ')).toMatch(says);
    }
  }, 90000);

  it('refuses a request from another thread or an earlier turn', async () => {
    for (const mode of ['elicit-thread', 'elicit-turn']) {
      const t = run(mode);
      await t.handle.done; await t.handle.close();
      expect(t.requests).toHaveLength(0);
      expect(responseTo(t.calls(), 'e1').error?.message).toMatch(/does not belong to the active managed action/);
    }
  }, 90000);

  it('a request Codex resolved itself is stale: the owner cannot answer it after the turn', async () => {
    const t = run('elicit-resolved');
    await until(() => t.requests.length > 0);
    await t.handle.done;
    expect(t.resolved).toContain('e1');
    await expect(t.requests[0]!.respond({ decision: 'allow-once' })).rejects.toThrow(/stale/);
    await t.handle.close();
    expect(responseTo(t.calls(), 'e1')).toBeUndefined();
  }, 60000);

  it('a disconnect leaves no approval that can be granted', async () => {
    const t = run('elicit-disconnect');
    await until(() => t.requests.length > 0);
    const done = await t.handle.done;
    expect(done.state).toBe('unknown');
    await expect(t.requests[0]!.respond({ decision: 'allow-once' })).rejects.toThrow();
    await t.handle.close();
    expect(responseTo(t.calls(), 'e1')).toBeUndefined();
  }, 60000);
});

describe('Claude', () => {
  function claude(mode: string, spec: Record<string, unknown>) {
    const root = tmp(), home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'claude', mode)], needsShell: false };
    const adapter = new ClaudeManagedAdapter(binary, { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AOS_FIXTURE_ROOT: root }, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
    const sink = { binding: () => undefined, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r: RuntimeControl) => { void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { '0': ['one'] } } : { decision: 'allow-once' }); } } as unknown as RuntimeSink;
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, ...spec.config as object }, ...(spec.images ? { images: spec.images as string[] } : {}) } as any, sink);
    return { root, handle, calls: () => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) };
  }

  it('sends an image as an image block, beside the text', async () => {
    const dir = tmp(), png = path.join(dir, 'a.png'); fs.writeFileSync(png, Buffer.from([137, 80, 78, 71, 1, 2, 3]));
    const t = claude('normal', { config: {}, images: [png] });
    expect(await t.handle.done).toMatchObject({ state: 'finished' }); await t.handle.close();
    const sent = t.calls().find(c => c.type === 'user');
    expect(sent.message.content).toEqual([{ type: 'text', text: 'fixture' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from([137, 80, 78, 71, 1, 2, 3]).toString('base64') } }]);
  }, 60000);

  it('without an image the message is plain text, as before', async () => {
    const t = claude('normal', { config: {} });
    await t.handle.done; await t.handle.close();
    expect(t.calls().find(c => c.type === 'user').message.content).toBe('fixture');
  }, 60000);

  it('the browser grant asks Claude Code for Claude in Chrome, and stops before input if it does not load', async () => {
    const on = claude('chrome', { config: { grants: ['browser'], accessContract: 5 } });
    expect(await on.handle.done).toMatchObject({ state: 'finished' }); await on.handle.close();
    expect(on.calls().find(c => c.fixture === 'argv').args).toContain('--chrome');
    const off = claude('normal', { config: { grants: ['browser'], accessContract: 5 } });
    expect(await off.handle.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/Claude in Chrome/) }); await off.handle.close();
    expect(off.calls().filter(c => c.type === 'user')).toHaveLength(0);
    const none = claude('normal', { config: {} });
    await none.handle.done; await none.handle.close();
    expect(none.calls().find(c => c.fixture === 'argv').args).not.toContain('--chrome');
  }, 120000);
});
