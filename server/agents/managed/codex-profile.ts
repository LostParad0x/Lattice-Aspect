import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { coded } from '../../lib/http.js';
import { TRIAL_ENABLED_FEATURES } from './codex-trial.js';
import { CODEX_CONFINED_OFF, confinedFeatureSwitches } from './codex-features.js';
import { RESTRICTED_PROFILE, restrictedEntries, restrictedLaunchArgs } from './codex-access.js';
import { CODEX_JS_TOOLS } from '../../../shared/tools.js';

/** Project Restricted for one launch: write = editing policy; read = approved read-only toolchain folders (contract 2);
 * node = commands get NODE_OPTIONS for the container (a launch override of shell_environment_policy.set; never Codex itself);
 * network and writeTo = the profile's network and approved additional writable locations (contract 3). */
export interface RestrictedLaunch { write: boolean; read?: string[]; node?: boolean; network?: boolean; writeTo?: string[]; deny?: string[] }

/** The everyday subscription profile (2026-10-10): the user's own Codex home and ChatGPT sign-in, never a copy of
 * either. It carries the restricted contract the isolated trial accepted live (positive feature list, unelevated
 * Windows sandbox, no notify/web search/hooks/skills/plugins/apps/MCP) as session overrides over the user's settings,
 * so nothing in ~/.codex is rewritten. Unlike the trial it reads project instructions (AGENTS.md) as Codex normally does. */
export interface CodexSubscriptionProfile { home: string; skillSettleMs?: number }
/** Names found in the user's own configuration that the managed session switches off for itself. pluginSkills: skills of
 * plugins not granted that only their names reach (readPluginSkills); these stay off whatever the skills grant says. */
export interface CodexDisables { skills: string[]; plugins: string[]; mcp: string[]; pluginSkills?: string[] }
export const NO_DISABLES: CodexDisables = { skills: [], plugins: [], mcp: [] };
const skillsOff = (d: CodexDisables, skills: boolean): string[] => [...(skills ? [] : d.skills), ...(d.pluginSkills ?? [])];

export function subscriptionProfile(source: NodeJS.ProcessEnv = process.env): CodexSubscriptionProfile {
  return { home: path.resolve(source.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex')) };
}

const NAME = /^[A-Za-z0-9_-]{1,128}$/, PLUGIN = /^[A-Za-z0-9_-]{1,128}(?:@[A-Za-z0-9_-]{1,128})?$/, SKILL = /^[A-Za-z0-9_. -]{1,128}$/, PLUGIN_SKILL = /^[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_. -]{1,128}$/;
/** restricted: Project Restricted (codex-access.ts): the AppContainer backend and the project-only permission profile.
 * webSearch (2026-10-11): OpenAI's hosted web search for an agent whose network is on for this turn; off otherwise. */
/** granted (2026-10-30, shared/tools.ts): features an agent's tool grants leave on; skills: its own skills stay on. */
/** pluginSkills: a backend plugin's own skill (computer-use) stays listed for the model; every other skill stays off. */
export function profileOverrides(d: CodexDisables, restricted?: RestrictedLaunch, webSearch = false, granted: string[] = [], skills = false, pluginSkills = false) {
  return {
    windows: { sandbox: restricted ? 'mxc' : 'unelevated' }, notify: [], model_provider: 'openai', forced_login_method: 'chatgpt',
    ...(restricted ? { default_permissions: RESTRICTED_PROFILE, permissions: { [RESTRICTED_PROFILE]: { filesystem: restrictedEntries(restricted.write, restricted.read, restricted.writeTo, restricted.deny), network: { enabled: !!restricted.network } } } } : {}),
    check_for_update_on_startup: false, web_search: webSearch ? 'live' : 'disabled', allow_login_shell: false,
    skills: { bundled: { enabled: skills }, include_instructions: skills || pluginSkills, config: skillsOff(d, skills).map(name => ({ name, enabled: false })) },
    // the confined off-list (codex-features.ts), which leaves Codex's own tool search alone (tools on demand, 2026-11-13)
    features: { ...Object.fromEntries(CODEX_CONFINED_OFF.map(name => [name, granted.includes(name)])), ...Object.fromEntries([...TRIAL_ENABLED_FEATURES].map(name => [name, true])) },
  };
}
/** Codex 0.160.0 offers subagent tools whatever features.multi_agent says (measured 2026-11-01: an agent with no grants started one, with no
 * prompt). A model its catalog marks v2 gets collaboration.spawn_agent, which ignores agents.max_depth; any model can reach
 * multi_agent_v1__spawn_agent through exec, which obeys it. No feature switch removes either. So an agent without the subagents grant
 * launches with its catalog marked v1 and the depth limit at 0: one takes the v2 tools away, the other refuses v1 at the call. */
export function catalogWithoutSubagents(text: string): string {
  const catalog = JSON.parse(text), models = catalog?.models;
  if (!Array.isArray(models) || !models.length) throw new Error('The Codex model catalog has no models.');
  return JSON.stringify({ ...catalog, models: models.map((m: Record<string, unknown>) => ({ ...m, multi_agent_version: 'v1' })) });
}
export const noSubagentDepth = (grants: readonly string[]): { max_depth: number } | undefined => grants.includes('subagents') ? undefined : { max_depth: 0 };
/** Launch arguments for both controls: none with the subagents grant. */
export const noSubagentArgs = (grants: readonly string[], catalogFile: string): string[] => grants.includes('subagents') ? [] : ['-c', `model_catalog_json=${JSON.stringify(catalogFile)}`, '-c', 'agents.max_depth=0'];
/** gated: MCP servers whose `js` tool asks every time, whatever the user's own settings say (shared/tools.ts). */
export function profileLaunchArgs(d: CodexDisables, command = ['app-server', '--listen', 'stdio://'], restricted?: RestrictedLaunch, webSearch = false, granted: string[] = [], skills = false, pluginSkills = false, gated: string[] = [], subscription = true): string[] {
  const c = profileOverrides(d, undefined, webSearch, granted, skills, pluginSkills);
  return [...(restricted ? restrictedLaunchArgs(restricted.write, restricted.read, restricted.node, !!restricted.network, restricted.writeTo, restricted.deny) : ['-c', 'windows.sandbox="unelevated"']),
    ...(['notify', 'model_provider', 'forced_login_method', 'check_for_update_on_startup', 'web_search', 'allow_login_shell'] as const).filter(key => subscription || key !== 'forced_login_method').flatMap(key => ['-c', `${key}=${JSON.stringify(c[key])}`]),
    ...Object.entries(confinedFeatureSwitches(granted)).flatMap(([name, enabled]) => ['-c', `features.${name}=${enabled}`]),
    '-c', `skills.bundled.enabled=${skills}`, '-c', `skills.include_instructions=${skills || pluginSkills}`,
    ...(skillsOff(d, skills).length ? ['-c', `skills.config=[${skillsOff(d, skills).map(name => `{name=${JSON.stringify(name)},enabled=false}`).join(',')}]`] : []),
    // Only names that exist in the user's configuration: a partial table for an unknown server would not load.
    ...d.mcp.flatMap(name => ['-c', `mcp_servers.${name}.enabled=false`]),
    ...gated.flatMap(name => ['-c', `mcp_servers.${name}.enabled_tools=${JSON.stringify(CODEX_JS_TOOLS)}`, '-c', `mcp_servers.${name}.default_tools_approval_mode="prompt"`, '-c', `mcp_servers.${name}.tools.js.approval_mode="prompt"`, '-c', `mcp_servers.${name}.tools.js_reset.approval_mode="approve"`, '-c', `mcp_servers.${name}.tools.turn_ended.approval_mode="approve"`]),
    ...d.plugins.flatMap(id => ['-c', `plugins.${id}.enabled=false`]),
    ...command];
}

/**
 * Trusted (2026-11-10, the owner: "Why do we keep limiting Codex?!"): the owner's own Codex as his configuration has it, so his
 * MCP servers, skills, plugins, hooks, apps, features, notify command, login shell and subagents are as his own Codex would
 * use them. Only what this app's approved route and the turn need is set: the model provider and the ChatGPT sign-in route
 * (both checked again before input), no update check at startup, and web search as the agent's network says. No sandbox
 * setting: Trusted runs with full access, which has none.
 */
export function trustedLaunchArgs(webSearch: boolean, command = ['app-server', '--listen', 'stdio://'], off: readonly string[] = []): string[] {
  const c: Record<string, string | boolean> = { model_provider: 'openai', forced_login_method: 'chatgpt', check_for_update_on_startup: false, web_search: webSearch ? 'live' : 'disabled' };
  return [...Object.entries(c).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]), ...mcpOffArgs(off), ...command];
}
/** A server of the user's Codex configuration switched off for one launch (mcp-reach, 2026-11-13: one nothing is listening
 * at). Only names that are in his configuration, as everywhere here: a partial table for an unknown server would not load;
 * a name that cannot be written safely in an override is never passed. */
export const mcpOffArgs = (names: readonly string[]): string[] => names.filter(name => NAME.test(name)).flatMap(name => ['-c', `mcp_servers.${name}.enabled=false`]);

/** Names only: every value (commands, env, tokens) is dropped in memory and nothing is stored. */
export function readDisables(config: any, plugins: any, skills: any): CodexDisables {
  const refuse = (what: string) => coded(`Your Codex configuration has ${what} whose name this integration cannot switch off safely. Rename it or disable it in Codex; nothing was sent.`, 'FORBIDDEN');
  const mcp = Object.keys(config?.config?.mcp_servers ?? {});
  if (mcp.some(name => !NAME.test(name))) throw refuse('an MCP server');
  const pluginIds = new Set<string>();
  for (const market of Array.isArray(plugins?.marketplaces) ? plugins.marketplaces : []) for (const p of Array.isArray(market?.plugins) ? market.plugins : []) if (p?.installed && p.enabled) {
    const id = typeof p.id === 'string' ? p.id : typeof p.name === 'string' && typeof market.name === 'string' ? `${p.name}@${market.name}` : undefined;
    if (!id || !PLUGIN.test(id)) throw refuse('a plugin');
    pluginIds.add(id);
  }
  const skillNames = new Set<string>();
  for (const entry of Array.isArray(skills?.data) ? skills.data : []) for (const s of Array.isArray(entry?.skills) ? entry.skills : []) if (s?.enabled !== false && typeof s?.name === 'string') {
    if (!SKILL.test(s.name)) throw refuse('a skill');
    skillNames.add(s.name);
  }
  return { mcp: mcp.sort(), plugins: [...pluginIds].sort(), skills: [...skillNames].sort() };
}

/** With the plugins feature on, Codex also loads the plugins the account has synced (plugins/cache/openai-curated-remote and
 * created-by-me-remote). plugin/installed never lists them, plugins.<id>.enabled=false does not reach them, and they land a
 * second or so after start with no notification (measured on 0.160.0, 2026-10-30: 8 skills became 49 within 1.5 s in 10 of 10
 * processes; docs/tools/CAPABILITIES.md). Only their skills' names reach them, read here from Codex's own list. */
export const PLUGIN_SKILL_SETTLE_MS = 4000;
const SKILL_POLL_MS = 250;
export const listedSkills = (skills: any): any[] => (Array.isArray(skills?.data) ? skills.data : []).flatMap((entry: any) => Array.isArray(entry?.skills) ? entry.skills : []);
export function readPluginSkills(skills: any): string[] {
  const names = new Set<string>();
  for (const s of listedSkills(skills)) if (s?.enabled !== false && typeof s?.name === 'string' && s.name.includes(':')) {
    if (!PLUGIN_SKILL.test(s.name)) throw coded('Your Codex configuration has a plugin skill whose name this integration cannot switch off safely. Rename it or disable it in Codex; nothing was sent.', 'FORBIDDEN');
    names.add(s.name);
  }
  return [...names].sort();
}
/** Everything except the skills of the plugins a grant connects. */
export const withoutBackendSkills = (names: string[], backendPlugins: string[]): string[] => names.filter(name => !backendPlugins.some(id => name.startsWith(`${id.split('@')[0]}:`)));
/** The skill list once those plugins have landed: `landed` holds and two reads agree, or the budget ran out. An inventory read
 * before then says nothing about what the turn will have. */
export async function settledSkills(list: () => Promise<any>, landed: (skills: any) => boolean, budgetMs = PLUGIN_SKILL_SETTLE_MS): Promise<any> {
  const end = Date.now() + budgetMs, names = (skills: any) => listedSkills(skills).map(s => String(s?.name)).sort().join('\n');
  let last = await list();
  while (Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, Math.min(SKILL_POLL_MS, Math.max(1, budgetMs))));
    const next = await list();
    if (landed(next) && names(next) === names(last)) return next;
    last = next;
  }
  return last;
}

/** The code-mode host runs the model's tool calls (on by default since 0.160); it must sit beside the selected
 * codex.exe and becomes part of the pinned identity chain. */
export function companionFiles(executable: string): string[] {
  if (path.resolve(executable).toLowerCase() === path.resolve(process.execPath).toLowerCase()) return [];
  const host = path.join(path.dirname(executable), 'codex-code-mode-host.exe');
  if (!fs.existsSync(host) || fs.lstatSync(host).isSymbolicLink() || !fs.statSync(host).isFile()) throw coded('The Codex code-mode host is missing beside the selected codex.exe, so tool calls cannot run. Reinstall Codex; nothing was started.', 'UNAVAILABLE');
  return [host];
}
