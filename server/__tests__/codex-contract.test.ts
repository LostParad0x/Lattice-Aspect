import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { codexContractSchema, runtimeFixture } from './managed-runtime-fixture.js';
import { CODEX_CONTRACT, checkCodexSchema, codexContract, codexContractChecks, codexTurnUses, requireCodexContract, unreadOverrides } from '../agents/managed/codex-contract.js';
import { CODEX_CONFINED_OFF, CODEX_KNOWN_ON, CODEX_REQUIRED_OFF, codexFeatureNotes, codexFeatureRule, confinedFeatureSwitches } from '../agents/managed/codex-features.js';
import { TRIAL_DISABLED_FEATURES, TRIAL_ENABLED_FEATURES } from '../agents/managed/codex-trial.js';

/**
 * The Codex version pin's replacement (2026-11-10, the owner: "Seeing as these CLI's get updated daily some weeks we need to have a way
 * that the app supports the updated CLI's automatically. Pinning to one version is not a solution."): a contract check against
 * each Codex's own schema, and a feature rule in place of the positive list.
 */
const managed = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agents', 'managed');
const source = (file: string) => fs.readFileSync(path.join(managed, file), 'utf8');

describe('the contract lives beside the adapter and cannot drift from it', () => {
  const adapter = source('codex.ts') + source('codex-thread.ts'), elicitation = source('codex-elicitation.ts');
  const requested = [...adapter.matchAll(/rpc\.request\('([A-Za-z/]+)'/g)].map(m => m[1]!);
  const handled = [...adapter.matchAll(/message\.method === '([A-Za-z/]+)'/g), ...adapter.matchAll(/const is\w+ = message\.method === '([A-Za-z/]+)'/g)].map(m => m[1]!);
  const listed = [...(/\[([^\]]+)\]\.includes\(message\.method\)/.exec(adapter)?.[1] ?? '').matchAll(/'([A-Za-z/]+)'/g)].map(m => m[1]!);
  const elicitationMethod = /ELICITATION_METHOD = '([A-Za-z/]+)'/.exec(elicitation)?.[1];
  it('every request codex.ts makes is in the contract, and every request in the contract is made', () => {
    expect(requested.length).toBeGreaterThan(15);
    for (const method of requested) expect(Object.keys(CODEX_CONTRACT.requests), method).toContain(method);
    for (const method of Object.keys(CODEX_CONTRACT.requests)) expect(requested, method).toContain(method);
  });
  it('every message codex.ts answers or reads is in the contract, and every message in the contract is handled', () => {
    const messages = [...Object.keys(CODEX_CONTRACT.notifications), ...Object.keys(CODEX_CONTRACT.serverRequests)];
    for (const method of [...handled, ...listed, elicitationMethod!]) expect(messages, method).toContain(method);
    for (const method of messages) expect([...handled, ...listed, elicitationMethod], method).toContain(method);
  });
  it('a turn uses everything but the usage read, and the trial\'s requirements read only in the trial', () => {
    expect(codexTurnUses(false)).not.toContain('account/rateLimits/read'); expect(codexTurnUses(false)).not.toContain('configRequirements/read');
    expect(codexTurnUses(true)).toContain('configRequirements/read'); expect(codexTurnUses(false)).toEqual(expect.arrayContaining(['thread/start', 'turn/completed', 'mcpServer/elicitation/request']));
  });
});

describe('checkCodexSchema names what a Codex lacks, never its version', () => {
  it('a schema with all of it passes (the stand-in\'s, built from the contract)', () => expect(checkCodexSchema(codexContractSchema())).toEqual([]));
  it('names a missing field, a missing value, a missing message and a request without its response type', () => {
    expect(checkCodexSchema(codexContractSchema({ paths: ['thread/resume response.sandbox.networkAccess'], values: ['thread/start params.approvalPolicy=never'], messages: ['item/tool/call', 'model/list'] }))).toEqual([
      { scope: 'model/list', what: 'the request model/list is not offered' },
      { scope: 'thread/start', what: 'thread/start: params.approvalPolicy does not offer never' },
      { scope: 'thread/resume', what: 'thread/resume: response.sandbox.networkAccess is missing' },
      { scope: 'item/tool/call', what: 'the request item/tool/call (from Codex) is not sent' },
    ]);
    const bundle = codexContractSchema() as any; delete bundle.definitions.v2.GetAccountRateLimitsResponse;
    expect(checkCodexSchema(bundle)).toEqual([{ scope: 'account/rateLimits/read', what: 'account/rateLimits/read: its response type is not in this Codex\'s schema' }]);
    expect(checkCodexSchema({})).toEqual([{ scope: 'schema', what: 'the schema bundle has no definitions' }]);
  });
  it('follows $ref, oneOf, anyOf, allOf, array items and "any value", as Codex\'s own bundle uses them', () => {
    const bundle = codexContractSchema() as any, v2 = bundle.definitions.v2;
    const startResponse = Object.keys(v2).find(k => v2[k].properties?.runtimeWorkspaceRoots && v2[k].properties?.thread?.properties?.parentThreadId)!;
    const sandbox = v2[startResponse].properties.sandbox;
    v2.SandboxPolicy = { oneOf: [{ properties: { type: { enum: ['workspaceWrite'] }, networkAccess: {}, writableRoots: { type: 'array', items: { type: 'string' } }, excludeTmpdirEnvVar: {}, excludeSlashTmp: {} } }, { allOf: [{ properties: { type: { const: 'readOnly' } } }] }, { properties: { type: { enum: ['dangerFullAccess'] } } }] };
    v2[startResponse].properties.sandbox = { anyOf: [{ $ref: '#/definitions/v2/SandboxPolicy' }, { type: 'null' }] };
    expect(sandbox.properties.type.enum).toEqual(['workspaceWrite', 'readOnly', 'dangerFullAccess']);
    const call = Object.keys(v2).find(k => v2[k].properties?.callId)!; v2[call].properties.arguments = true;
    expect(checkCodexSchema(bundle)).toEqual([]);
    v2.SandboxPolicy.oneOf.pop();
    expect(checkCodexSchema(bundle)).toEqual([{ scope: 'thread/start', what: 'thread/start: response.sandbox.type does not offer dangerFullAccess' }]);
  });
});

describe('the check per binary: cached by path, files and release; re-run when either changes', () => {
  const binaryFor = (root: string, mode = 'normal') => ({ path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', mode)], needsShell: false });
  const schemaCalls = (root: string) => fs.existsSync(path.join(root, 'schema-calls.jsonl')) ? fs.readFileSync(path.join(root, 'schema-calls.jsonl'), 'utf8').trim().split('\n').length : 0;
  it('generates the schema once per binary and release, again for another release or a changed file', async () => {
    const root = tmpDir('aos-codex-contract-'), binary = binaryFor(root), env = { ...process.env, AOS_FIXTURE_ROOT: root };
    expect(await requireCodexContract(binary, 'fixture/0.170.0 (Windows 11; x64)', env, codexTurnUses(false))).toBe('0.170.0');
    await requireCodexContract(binary, 'fixture/0.170.0', env, codexTurnUses(false));
    expect(schemaCalls(root)).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'schema-calls.jsonl'), 'utf8').trim()).args.slice(0, 4)).toEqual(['app-server', 'generate-json-schema', '--experimental', '--out']);
    await requireCodexContract(binary, 'fixture/0.171.0', env, codexTurnUses(false));
    expect(schemaCalls(root)).toBe(2);
    fs.appendFileSync(binary.prefixArgs[0]!, '\n// a reinstalled Codex with the same release\n');
    await requireCodexContract(binary, 'fixture/0.171.0', env, codexTurnUses(false));
    expect(schemaCalls(root)).toBe(3);
    expect(codexContractChecks().find(c => c.version === '0.171.0')).toMatchObject({ gaps: [] });
  });
  it('refuses naming what is missing and keeps that answer; a schema it could not read is asked again next time', async () => {
    const root = tmpDir('aos-codex-contract-'), env = { ...process.env, AOS_FIXTURE_ROOT: root };
    const lacking = binaryFor(root, 'schema-no-turn-completed');
    await expect(requireCodexContract(lacking, 'fixture/0.180.0', env, codexTurnUses(false))).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('This Codex (0.180.0) does not offer everything Lattice Aspect\'s Codex adapter uses: the notification turn/completed is not sent. Nothing was sent.') });
    expect(await requireCodexContract(lacking, 'fixture/0.180.0', env, ['model/list'])).toBe('0.180.0');
    expect(schemaCalls(root)).toBe(1);
    const failing = binaryFor(root, 'schema-fails');
    for (let i = 0; i < 2; i++) await expect(requireCodexContract(failing, 'fixture/0.181.0', env, ['model/list'])).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/could not read this Codex's protocol schema .*unrecognized subcommand/) });
    expect(schemaCalls(root)).toBe(3);
    await expect(codexContract(failing, '0.181.0', env)).rejects.toThrow(/Nothing was sent/);
  });
  it('a check that itself fails (a pathologically deep bundle) is not kept: the next use asks again (second review, 2026-11-11)', async () => {
    const root = tmpDir('aos-codex-contract-'), env = { ...process.env, AOS_FIXTURE_ROOT: root }, deep = binaryFor(root, 'schema-deep');
    for (let i = 0; i < 2; i++) await expect(requireCodexContract(deep, 'fixture/0.182.0', env, ['model/list'])).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/could not check this Codex's protocol schema .*Nothing was sent/) });
    expect(schemaCalls(root)).toBe(2);
    expect(codexContractChecks().some(c => c.version === '0.182.0')).toBe(false);
  });
});

describe('the feature rule (codex-features.ts) in place of the positive list', () => {
  const off = (names: readonly string[]) => names.map(name => ({ name, enabled: false, stage: 'stable' }));
  const everyday = [...off(TRIAL_DISABLED_FEATURES.filter(n => !['collab', 'codex_hooks'].includes(n))), ...[...TRIAL_ENABLED_FEATURES].map(name => ({ name, enabled: true, stage: 'stable' }))];
  const askedOff = TRIAL_DISABLED_FEATURES, askedOn = [...TRIAL_ENABLED_FEATURES];
  it('a newer Codex with extra features on runs: classified ones pass quietly, the rest are named', () => {
    const newer = [...everyday, { name: 'cli_daybreak', enabled: true, stage: 'stable' }, { name: 'ultrafast_mode', enabled: true, stage: 'stable' }, { name: 'brand_new_thing', enabled: true, stage: 'underDevelopment' }];
    const reading = codexFeatureRule(newer, false, askedOff, askedOn, []);
    expect(reading.unclassified).toEqual(['ultrafast_mode', 'brand_new_thing']); expect(reading.onDespiteLaunch).toEqual([]); expect(reading.offDespiteLaunch).toEqual([]);
    expect(codexFeatureNotes(reading)).toEqual(['Codex reports features on that Lattice Aspect has not classified: ultrafast_mode, brand_new_thing. They were not refused, and what each does is not established here (Codex describes none of them).']);
  });
  it('a feature the launch turned off that Codex marks removed is named as such (0.167.0: worktrees), and the removed always-on flags of 0.160.0 pass', () => {
    const list = everyday.map(f => f.name === 'worktrees' || f.name === 'item_ids' ? { ...f, enabled: true, stage: 'removed' } : f.name === 'steer' ? { ...f, enabled: true } : f);
    const reading = codexFeatureRule(list, false, askedOff, askedOn, []);
    expect(reading.onDespiteLaunch).toEqual([{ name: 'worktrees', removed: true }, { name: 'steer', removed: false }]);
    expect(codexFeatureNotes(reading).join('\n')).toMatch(/Codex reports worktrees on although the launch turned it off: Codex marks it removed, so the switch no longer changes it\. Not refused/);
  });
  it('a required-off feature on after the launch turned it off is refused, naming it and why', () => {
    // the second review's (2026-11-11): what acts outside the sandbox or the turn, each honouring its switch on 0.160.0 and 0.167.0
    for (const name of ['multi_agent', 'apps', 'js_repl', 'hooks', 'plugins', 'skill_search', 'image_generation', 'view_image', 'daemon_auto_start', 'remote_control', 'memories', 'skill_mcp_dependency_install', 'workspace_dependencies', 'codex_apps_mcp_2026_07_28', 'browser_use_external', 'browser_use_full_cdp_access', 'network_proxy', 'windows_sandbox_service', 'secret_auth_storage', 'guardian_approval']) {
      const list = everyday.map(f => f.name === name ? { ...f, enabled: true } : f);
      expect(() => codexFeatureRule(list, false, askedOff, askedOn, []), name).toThrow(`Codex reports ${name} on after Lattice Aspect turned it off for this turn: ${name}: ${CODEX_REQUIRED_OFF[name]}. No message was sent.`);
    }
    expect(CODEX_REQUIRED_OFF.multi_agent).toBe('it is part of Subagents, which this agent was not given');
    // granted, it must be on instead
    expect(() => codexFeatureRule(everyday.map(f => f.name === 'multi_agent' ? { ...f, enabled: true } : f), false, askedOff.filter(n => n !== 'multi_agent'), askedOn, ['multi_agent'])).not.toThrow();
    // a feature this mode has no reason to require off is named, not refused, even when the launch turned it off
    expect(() => codexFeatureRule(everyday.map(f => f.name === 'goals' ? { ...f, enabled: true } : f), false, askedOff, askedOn, [])).not.toThrow();
  });
  it('every route turns off the same list (the API-key route turned off eight until the second review, 2026-11-11), so a required-off feature on refuses on either', () => {
    // the trial's list but Codex's own tool search (tools on demand, 2026-11-13), which no confined launch turns off
    expect(CODEX_CONFINED_OFF).toEqual(TRIAL_DISABLED_FEATURES.filter(n => !['tool_search', 'tool_search_always_defer_mcp_tools'].includes(n)));
    expect(confinedFeatureSwitches([])).toMatchObject({ daemon_auto_start: false, view_image: false, guardian_approval: false, secret_auth_storage: false, multi_agent: false, hooks: false, code_mode_host: true, shell_tool: true });
    expect(confinedFeatureSwitches(['multi_agent', 'tool_call_mcp_elicitation'])).toMatchObject({ multi_agent: true, tool_call_mcp_elicitation: true, plugins: false });
    expect(() => codexFeatureRule(everyday.map(f => f.name === 'daemon_auto_start' ? { ...f, enabled: true } : f), false, CODEX_CONFINED_OFF, askedOn, [])).toThrow(/daemon_auto_start: it starts Codex's shared background daemon/);
  });
  it('a required-off feature a release no longer lists is named, never refused (a rename would show its new name among the unclassified)', () => {
    const reading = codexFeatureRule(everyday.filter(f => f.name !== 'view_image' && f.name !== 'memories'), false, askedOff, askedOn, []);
    expect(reading.notListed).toEqual(['view_image', 'memories']);
    expect(codexFeatureNotes(reading)).toContain('Codex no longer lists view_image, memories, which this mode turns off for a stated reason. Not refused: a release that renamed one would show the new name among the features Lattice Aspect has not classified.');
    // its older names were never listed, and a granted one is not "required off"
    expect(codexFeatureRule(everyday.filter(f => f.name !== 'multi_agent'), false, askedOff.filter(n => n !== 'multi_agent'), askedOn, []).notListed).toEqual([]);
  });
  it('a feature the launch turned on that Codex reports off is said, not refused; a malformed list refuses', () => {
    const reading = codexFeatureRule(everyday.filter(f => f.name !== 'code_mode_host'), false, askedOff, askedOn, []);
    expect(reading.offDespiteLaunch).toEqual(['code_mode_host']);
    expect(() => codexFeatureRule([...everyday, everyday[0]!], false, askedOff, askedOn, [])).toThrow(/incomplete or malformed/);
    expect(() => codexFeatureRule(everyday, true, askedOff, askedOn, [])).toThrow(/incomplete or malformed/);
  });
  it('the sixteen features 0.167.0 turns on, and worktrees and realtime_conversation, are each either classified with evidence or named', () => {
    const named = ['code_mode_interrupt', 'instant_interrupt', 'mcp_oauth_refresh_coordination', 'deferred_tool_world_state', 'incremental_tools', 'browser_annotation_api', 'plugin_discovery_prefetch', 'reasoning_effort_override', 'ultrafast_mode'];
    const classified = ['cli_daybreak', 'api_key_cyber_access_programs', 'bedrock_setup_wizard', 'in_app_voice', 'realtime_conversation', 'prediction_preserve_parent_tools'];
    for (const name of classified) expect(CODEX_KNOWN_ON[name], name).toMatch(/^Codex's schema: /);
    for (const name of [...named, 'worktrees']) { expect(CODEX_KNOWN_ON[name], name).toBeUndefined(); expect(CODEX_REQUIRED_OFF[name], name).toBeUndefined(); }
  });
});

describe('overrides Codex does not report back', () => {
  it('are said to be unmeasured on a release they were not measured on, and not on 0.160.0', () => {
    expect(unreadOverrides('0.160.0', ['web_search', 'notify'])).toBeUndefined();
    expect(unreadOverrides('0.167.0', [])).toBeUndefined();
    expect(unreadOverrides('0.167.0', ['web_search', 'notify', 'allow_login_shell', 'agents.max_depth'])).toBe('Codex 0.167.0 does not report back web_search, notify, allow_login_shell, agents.max_depth: they are sent as overrides, and their effect was measured on Codex 0.160.0, not on this release.');
  });
});
