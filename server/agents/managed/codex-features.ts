import { coded } from '../../lib/http.js';
import { TOOL_GRANTS } from '../../../shared/tools.js';
import { OPTIONAL_FEATURES } from './codex-policy.js';
import { TRIAL_DISABLED_FEATURES, TRIAL_ENABLED_FEATURES, TRIAL_INERT_FEATURES } from './codex-trial.js';

/**
 * The feature rule for Codex turns within scope and in Project Restricted (Trusted runs the owner's own features as his
 * configuration has them). It replaced the positive list pinned to 0.160.0 (2026-11-10, the owner: "Pinning to one version is
 * not a solution"): the launch still turns off what a confined mode wants off and the thread's feature list is read back, but
 * only a feature this mode has a stated reason to require off refuses, and only when Codex reports it on after the launch
 * turned it off. A feature Agentic OS has not classified does not refuse: it is named in the effective policy and in the
 * agent's Runtime activity. Every confined turn turns off the same list on both routes (CODEX_CONFINED_OFF; second review,
 * 2026-11-11: the API-key route had turned off only eight). A required-off feature a release no longer lists is named,
 * never refused: refusing a rename would be a version pin by another name. The isolated first-use trial keeps its own exact
 * list (codex-trial.ts verifyTrialFeatures): it runs one executable chosen by its hash.
 */

/**
 * Codex's own tools on demand (2026-11-13): its tool_search, and MCP tools kept behind it (only found when the model searches
 * for them). Codex 0.167.0 marks both switches removed and keeps the behaviour on (its features/src/lib.rs at rust-v0.167.0:
 * tool_search is "a no-op now that tool_search is always enabled", and "MCP tools are always deferred when tool_search is
 * available"; core/src/mcp_tool_exposure.rs defers every MCP tool when search is enabled). A confined launch never turns them
 * off, so no Codex that still honours a switch sends every MCP definition up front because of Agentic OS. The isolated
 * first-use trial keeps its exact list (codex-trial.ts), where both are removed and inert.
 */
export const CODEX_TOOL_SEARCH: readonly string[] = ['tool_search', 'tool_search_always_defer_mcp_tools'];
/** What every confined turn turns off (the everyday profile's list), whatever its route: the trial's list but Codex's tool search. */
export const CODEX_CONFINED_OFF: readonly string[] = TRIAL_DISABLED_FEATURES.filter(name => !CODEX_TOOL_SEARCH.includes(name));
/** The feature switches a confined turn sends, as the everyday profile's launch does (codex-profile.ts profileOverrides):
 * the off-list off but for the agent's granted features, the confined launch's own features on, and each granted one on. */
export function confinedFeatureSwitches(granted: readonly string[]): Record<string, boolean> {
  return { ...Object.fromEntries(CODEX_CONFINED_OFF.map(name => [name, granted.includes(name)])), ...Object.fromEntries([...TRIAL_ENABLED_FEATURES].map(name => [name, true])), ...Object.fromEntries(granted.map(name => [name, true])) };
}

/** Each tool grant's Codex features (shared/tools.ts): off unless the agent was given that tool. A feature two grants share
 * (plugins: Your plugins, Browser use, Computer use) is named after the first. */
const grantReasons: Record<string, string> = {};
for (const g of Object.values(TOOL_GRANTS)) for (const name of g.codex.features ?? []) grantReasons[name] ??= `it is part of ${g.label}, which this agent was not given`;
/** Required off in a confined mode, with the reason. Two are config aliases Codex accepts and does not list (collab, codex_hooks). */
export const CODEX_REQUIRED_OFF: Readonly<Record<string, string>> = {
  ...grantReasons,
  multi_agent: grantReasons.multi_agent ?? 'it starts subagents',
  collab: `it is the older name of multi_agent: ${grantReasons.multi_agent ?? 'it starts subagents'}`,
  apps: 'it makes your Codex apps (connectors) callable, and no confined mode includes them',
  js_repl: 'it is Codex\'s JavaScript REPL, an execution tool beside the shell and patch tools a confined mode is limited to',
  hooks: 'it runs your Codex hooks, commands of yours that run at events in the turn outside what this mode confines',
  codex_hooks: 'it is the older name of hooks, which run your commands at events in the turn outside what this mode confines',
  // what acts outside the sandbox or the turn (second review, 2026-11-11); each honours its switch on 0.160.0 and 0.167.0
  view_image: 'Codex opens image files itself, in its own process, outside the sandbox (and outside Project Restricted\'s container)',
  daemon_auto_start: 'it starts Codex\'s shared background daemon, a process outside this turn\'s job and custody',
  remote_control: 'it lets another client drive this Codex session',
  memories: 'it writes memories under your Codex home and reads them into later sessions, outside this turn\'s folder',
  skill_mcp_dependency_install: 'it installs the MCP servers a skill depends on, outside the sandbox',
  workspace_dependencies: 'it is a dependency installer Codex runs itself, not through the shell this mode confines',
  codex_apps_mcp_2026_07_28: 'it connects your Codex apps through MCP, and no confined mode includes apps',
  browser_use_external: 'it lets browser use drive a browser outside the one a grant connects',
  browser_use_full_cdp_access: 'it gives browser use full DevTools access, beyond the site rules a grant keeps',
  network_proxy: 'it routes commands\' network through Codex\'s own proxy, which a turn\'s confirmed network setting does not cover',
  windows_sandbox_service: 'it changes which Windows sandbox confines commands, and this mode runs the one it confirmed',
  secret_auth_storage: 'it changes where Codex keeps sign-in secrets, which Lattice Aspect never handles',
  guardian_approval: 'it lets an automatic reviewer answer approvals in your place',
};

/**
 * Features Agentic OS has classified as harmless when on, each with its evidence. The ones a confined launch turns on, the
 * ones the API-key route always allowed, the MCP-elicitation switch, and the five removed always-on flags of 0.160.0
 * (codex-trial.ts) come first. The rest were classified on 2026-11-10 from Codex 0.167.0's own words, its generated schema
 * (Codex gives no description for a feature that is not in beta, and `codex features list` prints only name, stage and
 * state); where nothing Codex says tells what a feature does, it stays unclassified and is named on each turn.
 */
export const CODEX_KNOWN_ON: Readonly<Record<string, string>> = {
  ...Object.fromEntries([...TRIAL_ENABLED_FEATURES].map(name => [name, 'turned on by the confined launch'])),
  ...Object.fromEntries(['shell_tool', 'unified_exec', 'apply_patch_freeform', 'exec_policy', 'request_permissions', 'enable_request_compression', 'responses_websockets', 'responses_websockets_v2'].map(name => [name, 'the shell, patch and transport features a confined turn runs with'])),
  ...Object.fromEntries(OPTIONAL_FEATURES.map(name => [name, 'changes only how an MCP approval reaches you; either way it comes to you'])),
  cli_daybreak: 'Codex\'s schema: Daybreak is a saved per-thread choice that "does not select a turn\'s cyberAccessProgram or grant access"; Lattice Aspect never sets it',
  api_key_cyber_access_programs: 'Codex\'s schema: a turn\'s cyberAccessProgram "does not grant access" and "authorization and model-tier restrictions remain server-owned"; Lattice Aspect never sends one',
  bedrock_setup_wizard: 'Codex\'s schema: the account/bedrock/* setup requests, which only a client starts; Lattice Aspect starts none and confirms the model provider openai before input',
  in_app_voice: 'Codex\'s schema: the thread/realtime/* voice requests (listVoices among them), which only a client starts; Lattice Aspect starts none',
  realtime_conversation: 'Codex\'s schema: the thread/realtime/* requests (start, appendAudio, appendText), which only a client starts; Lattice Aspect starts none. Removed in 0.167.0, so its switch no longer turns it off',
  prediction_preserve_parent_tools: 'Codex\'s schema: prediction mode, started only by thread/prediction/request or a fork with experimentalPredictionMode; Lattice Aspect uses neither',
  // tools on demand (2026-11-13): how tool definitions reach the model, never which tools exist or how a call is approved
  ...Object.fromEntries(CODEX_TOOL_SEARCH.map(name => [name, 'Codex\'s own tool search (features/src/lib.rs, rust-v0.167.0): MCP tools are found when the model searches for them instead of all sent up front; the same tools, each call approved as before'])),
};

export interface CodexFeatureReading {
  /** Every feature Codex reports on, as it named them. */
  enabled: string[];
  /** On, not asked about by the launch, and not classified (CODEX_KNOWN_ON). */
  unclassified: string[];
  /** Turned off by the launch and reported on; removed: Codex marks it removed, so its switch no longer changes it. */
  onDespiteLaunch: Array<{ name: string; removed: boolean }>;
  /** Asked on by the launch (not a tool grant) and reported off or not listed. */
  offDespiteLaunch: string[];
  /** Required off for a stated reason and turned off, but no longer listed by this Codex (a rename leaves it so): named, not refused. */
  notListed: string[];
}

/**
 * askedOff: what this turn's launch and thread overrides turned off; askedOn: what they turned on; granted: the features the
 * agent's tool grants need (each must be on). Throws only for a malformed list, a required-off feature reported on, or a
 * granted one reported off.
 */
export function codexFeatureRule(features: unknown[], incomplete: boolean, askedOff: readonly string[], askedOn: readonly string[], granted: readonly string[]): CodexFeatureReading {
  const seen = new Set<string>(), list = features as Array<{ name?: unknown; enabled?: unknown; stage?: unknown }>;
  if (incomplete || list.some(f => typeof f?.name !== 'string' || typeof f.enabled !== 'boolean' || seen.has(f.name) || !seen.add(f.name))) throw coded('Codex\'s feature list for this thread was incomplete or malformed, so what the turn would run with is not known. No message was sent.', 'FORBIDDEN');
  const on = list.filter(f => f.enabled === true) as Array<{ name: string; stage?: unknown }>, byName = new Map(list.map(f => [f.name as string, f]));
  const refused = on.filter(f => !granted.includes(f.name) && askedOff.includes(f.name) && CODEX_REQUIRED_OFF[f.name]);
  if (refused.length) throw coded(`Codex reports ${refused.map(f => f.name).join(', ')} on after Lattice Aspect turned ${refused.length > 1 ? 'them' : 'it'} off for this turn: ${refused.map(f => `${f.name}: ${CODEX_REQUIRED_OFF[f.name]}`).join('; ')}. No message was sent.`, 'FORBIDDEN');
  const missing = granted.filter(name => !OPTIONAL_FEATURES.includes(name) && byName.get(name)?.enabled !== true);
  if (missing.length) throw coded(`This agent's tools need Codex's ${missing.join(', ')} on, and Codex reports ${missing.length > 1 ? 'them' : 'it'} off or does not list ${missing.length > 1 ? 'them' : 'it'}. No message was sent.`, 'FORBIDDEN');
  const inert = (f: { name: string; stage?: unknown }) => TRIAL_INERT_FEATURES.has(f.name) && f.stage === 'removed';
  const rest = on.filter(f => !granted.includes(f.name) && !askedOn.includes(f.name) && !inert(f));
  return {
    enabled: on.map(f => f.name),
    onDespiteLaunch: rest.filter(f => askedOff.includes(f.name)).map(f => ({ name: f.name, removed: f.stage === 'removed' })),
    unclassified: rest.filter(f => !askedOff.includes(f.name) && !CODEX_KNOWN_ON[f.name]).map(f => f.name),
    offDespiteLaunch: askedOn.filter(name => !granted.includes(name) && !OPTIONAL_FEATURES.includes(name) && byName.get(name)?.enabled !== true),
    // the two older names are accepted by Codex's config and were never listed
    notListed: askedOff.filter(name => !granted.includes(name) && CODEX_REQUIRED_OFF[name] && name !== 'collab' && name !== 'codex_hooks' && !byName.has(name)),
  };
}

const names = (list: string[]) => list.length > 12 ? `${list.slice(0, 12).join(', ')} and ${list.length - 12} more` : list.join(', ');
/** The lines a reading adds to the effective policy's limitations (and to Runtime activity): none when nothing is unusual. */
export function codexFeatureNotes(reading: CodexFeatureReading): string[] {
  const out: string[] = [];
  if (reading.unclassified.length) out.push(`Codex reports features on that Lattice Aspect has not classified: ${names(reading.unclassified)}. They were not refused, and what each does is not established here (Codex describes none of them).`);
  const removed = reading.onDespiteLaunch.filter(f => f.removed).map(f => f.name), other = reading.onDespiteLaunch.filter(f => !f.removed).map(f => f.name);
  if (removed.length) out.push(`Codex reports ${names(removed)} on although the launch turned ${removed.length > 1 ? 'them' : 'it'} off: Codex marks ${removed.length > 1 ? 'them' : 'it'} removed, so the switch no longer changes ${removed.length > 1 ? 'them' : 'it'}. Not refused: this mode has no stated reason to require ${removed.length > 1 ? 'them' : 'it'} off.`);
  if (other.length) out.push(`Codex reports ${names(other)} on although the launch turned ${other.length > 1 ? 'them' : 'it'} off. Not refused: this mode has no stated reason to require ${other.length > 1 ? 'them' : 'it'} off.`);
  if (reading.notListed.length) out.push(`Codex no longer lists ${names(reading.notListed)}, which this mode turns off for a stated reason. Not refused: a release that renamed ${reading.notListed.length > 1 ? 'one' : 'it'} would show the new name among the features Lattice Aspect has not classified.`);
  if (reading.offDespiteLaunch.length) out.push(`Codex reports ${names(reading.offDespiteLaunch)} off or does not list ${reading.offDespiteLaunch.length > 1 ? 'them' : 'it'}, although the launch turned ${reading.offDespiteLaunch.length > 1 ? 'them' : 'it'} on.`);
  return out;
}
