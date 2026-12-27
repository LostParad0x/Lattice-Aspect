import type { ManagedConfig } from '../../../../shared/unified.js';
import { CODEX_JS_SERVER, TOOL_GRANTS, codexGrantBackend } from '../../../../shared/tools.js';
import { CodexManagedAdapter, codexListsPluginSkills, codexTurnFeatures } from '../../../agents/managed/codex.js';
import { CODEX_CONFINED_OFF, codexFeatureNotes, codexFeatureRule, confinedFeatureSwitches } from '../../../agents/managed/codex-features.js';
import { TRIAL_ENABLED_FEATURES } from '../../../agents/managed/codex-trial.js';
import { listedSkills, noSubagentArgs, noSubagentDepth, profileLaunchArgs, profileOverrides, settledSkills, subscriptionProfile } from '../../../agents/managed/codex-profile.js';
import { verifyCodexInventories } from '../../../agents/managed/codex-policy.js';
import type { RestrictedPlan } from '../../../agents/managed/codex-access.js';
import { coded } from '../../../lib/http.js';
import type { CodexRpcConnection } from './codex-pool.js';
import type { CodexDriverOptions, CodexLiveDriverConfig } from './codex-driver.js';

type Rpc = Pick<CodexRpcConnection, 'request'>;
type Setup = Awaited<ReturnType<CodexManagedAdapter['confinedSetup']>>;
export type CodexSetupReader = (cwd: string, grants: NonNullable<ManagedConfig['grants']>, permitted: string[]) => Promise<Setup>;

/** Compute both sets of overrides together. The pool key includes all launch arguments. */
export async function prepareConfinedTools(cwd: string, config: ManagedConfig, live: CodexLiveDriverConfig, options: CodexDriverOptions,
  restricted: RestrictedPlan | undefined, netOn: boolean, leftOut: readonly string[]) {
  const grants = config.grants ?? [], backend = codexGrantBackend(grants);
  const permitted = [...new Set([...(config.mcp ?? []), ...(config.mcpRead ?? []), ...backend.mcp])].filter(n => !leftOut.includes(n));
  const features = codexTurnFeatures(grants, permitted);
  const skills = grants.includes('skills'), plugins = grants.includes('plugins'), pluginSkills = codexListsPluginSkills(grants, backend.plugins);
  const subscription = live.route?.account === 'chatgpt';
  let read = options.confinedSetup;
  if (!read) {
    if (!live.binary) throw coded('Codex was not found. Check its path in Setup. No message sent.', 'UNAVAILABLE');
    const adapter = new CodexManagedAdapter(live.binary, options.env, live.route, undefined,
      subscription ? subscriptionProfile(options.env) : undefined);
    read = (dir, selected, servers) => adapter.confinedSetup(dir, selected, servers);
  }
  const { disabled, catalog, invalidate } = await read(cwd, grants, permitted);
  if (!grants.includes('subagents') && !catalog) throw coded('Codex could not confirm that subagents are off. No message sent.', 'FORBIDDEN');
  const overrides = profileOverrides(disabled, undefined, netOn, features, skills, pluginSkills);
  const depth = noSubagentDepth(grants);
  const launchArgs = [
    ...noSubagentArgs(grants, catalog ?? ''),
    ...profileLaunchArgs(disabled, [], restricted, netOn, features, skills, pluginSkills, permitted.filter(n => n === CODEX_JS_SERVER), subscription),
  ];
  const thread = {
    features: confinedFeatureSwitches(features), notify: [], skills: overrides.skills, allow_login_shell: false,
    ...(depth ? { agents: depth } : {}),
    browser_use: features.includes('browser_use') ? { allow_history_access: false } : {
      allow_history_access: false, default_origin_policy: { access: 'deny', downloads: 'deny', uploads: 'deny', full_cdp_access: 'deny' }, origins: {},
    },
    ...(features.includes('computer_use') ? {} : { computer_use: { default_app_access: 'deny', windows: { aumids: {}, exes: [] } } }),
  };
  return { launchArgs, thread, features, backend, skills, plugins, permitted, invalidate, otherSkills: disabled.pluginSkills ?? [] };
}

type Policy = Awaited<ReturnType<typeof prepareConfinedTools>>;

async function inventoryPages(rpc: Rpc, method: 'model/list' | 'experimentalFeature/list', threadId?: string) {
  const rows: any[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const result = await rpc.request(method, { limit: 100, cursor, ...(threadId ? { threadId } : {}) });
    if (!Array.isArray(result?.data) || result.data.length > 100) break;
    rows.push(...result.data);
    if (result.nextCursor == null) return rows;
    cursor = result.nextCursor;
    if (!cursor || typeof cursor !== 'string' || seen.has(cursor)) break;
    seen.add(cursor);
  }
  throw coded(method === 'model/list' ? 'The Codex model list is incomplete. No message sent.' : 'The Codex feature list is incomplete. No message sent.', 'FORBIDDEN');
}

export async function verifyCodexModel(rpc: Rpc, config: ManagedConfig, images: boolean) {
  if (!config.model && !images && !config.effort) return undefined;
  const models = await inventoryPages(rpc, 'model/list');
  const model = models.find(m => m && (m.model === config.model || m.id === config.model));
  if (!model || !model.model) throw coded('The selected model is missing from Codex. No message sent.', 'PROVIDER_REFUSED');
  if (config.effort && (!Array.isArray(model.supportedReasoningEfforts)
    || !model.supportedReasoningEfforts.some((e: any) => e?.reasoningEffort === config.effort))) {
    throw coded('The selected model does not offer this reasoning effort. No message sent.', 'PROVIDER_REFUSED');
  }
  const acceptsImages = Array.isArray(model.inputModalities) && model.inputModalities.includes('image');
  if (images && !acceptsImages) throw coded('The selected model does not accept images. No message sent.', 'UNSUPPORTED');
  return { name: model.model as string, acceptsImages };
}

/** A server can outlive a change to the user's setup. Check its effective inventories every time. */
export async function verifyConfinedInventories(rpc: Rpc, cwd: string, policy: Policy) {
  try {
    const list = () => rpc.request('skills/list', { cwds: [cwd], forceReload: true });
    if (policy.backend.plugins.length && !policy.plugins) {
      await settledSkills(list, result => listedSkills(result).some(s => policy.otherSkills.includes(s?.name)
        || policy.backend.plugins.some(id => typeof s?.name === 'string' && s.name.startsWith(id.split('@')[0] + ':'))));
    }
    const [hooks, plugins, skills] = await Promise.all([
      rpc.request('hooks/list', { cwds: [cwd] }), rpc.request('plugin/installed', { cwds: [cwd] }), list(),
    ]);
    verifyCodexInventories(hooks, plugins, skills, cwd, { plugins: policy.plugins, skills: policy.skills, backendPlugins: policy.backend.plugins });
    for (const need of policy.backend.requires) {
      if (!plugins.marketplaces.some((m: any) => m.plugins.some((p: any) => p.installed && p.enabled
        && (p.id === need.plugin || `${p.name}@${m.name}` === need.plugin)))) {
        throw coded(`${TOOL_GRANTS[need.grant].label} needs the ${need.plugin.split('@')[0]} plugin enabled in Codex. No message sent.`, 'UNAVAILABLE');
      }
    }
  } catch (error) { policy.invalidate(); throw error; }
}

export async function verifyConfinedFeatures(rpc: Rpc, threadId: string, policy: Policy) {
  const [features, apps] = await Promise.all([
    inventoryPages(rpc, 'experimentalFeature/list', threadId), rpc.request('app/installed', { threadId, forceRefresh: false }),
  ]);
  if (!Array.isArray(apps?.apps) || apps.apps.some((app: any) => app?.callable !== false)) {
    throw coded('Codex could not confirm that apps are off for this agent. No message sent.', 'FORBIDDEN');
  }
  return codexFeatureNotes(codexFeatureRule(features, false, CODEX_CONFINED_OFF.filter(name => !policy.features.includes(name)),
    [...TRIAL_ENABLED_FEATURES], policy.features));
}
