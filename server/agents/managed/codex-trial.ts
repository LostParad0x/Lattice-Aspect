import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { coded } from '../../lib/http.js';
import { supportedManagedPath } from './path-policy.js';
import { REQUIRED_DISABLED_FEATURES, OPTIONAL_FEATURES } from './codex-policy.js';
import { runtimeEnvironment } from './runtime-environment.js';

/** Host-owned, explicit trial selection. Never inferred from an inherited CODEX_HOME or a HTTP request. */
export interface CodexTrialProfile { home: string; workDir: string; executableSha256: string; windowsSandbox?: 'unelevated' }
// Pinned 0.160.0 metadata plus its published feature definitions. Trial selection does not alter normal profiles. The trial runs
// one executable chosen by its SHA-256, so its exact list stays; everyday turns read features by codex-features.ts's rule (2026-11-10).
export const TRIAL_DISABLED_FEATURES = [...REQUIRED_DISABLED_FEATURES, 'hooks', 'codex_hooks', 'skill_mcp_dependency_install', 'remote_control',
  'daemon_auto_start', 'view_image', 'sleep_tool', 'secret_auth_storage', 'unified_exec_tty', 'unified_exec_zsh_fork', 'shell_snapshot',
  'content_item_kinds', 'terminal_resize_reflow', 'sqlite', 'unbounded_connection_retries', 'worktrees', 'system_proxy_fallback',
  'tool_search_always_defer_mcp_tools', 'tool_suggest', 'in_app_browser', 'in_app_chat', 'in_app_dictation', 'in_app_local_automation', 'in_app_updates',
  'browser_use_full_cdp_access', 'browser_use_external', 'remote_plugin', 'plugin_sharing', 'resize_all_images', 'item_ids', 'skill_search', 'mentions_v2',
  'steer', 'guardian_approval', 'guardian_reuse_parent_compaction', 'goals', 'collaboration_modes', 'tool_call_mcp_elicitation', 'auth_elicitation',
  'fast_mode', 'realtime_conversation', 'tui_app_server', 'compaction_image_budget', 'workspace_dependencies',
  'network_proxy', 'api_key_model_discovery', 'background_paginated_rollout_migration', 'codex_apps_mcp_2026_07_28', 'mcp_2026_07_28', 'memories', 'windows_sandbox_service'];
// code_mode_host is stable and on by default: 0.160.0 executes the model's tool calls through it. With it off,
// gpt-6.1-sol answered "code-mode host is disabled" and could not read or edit any file (2026-10-10 trial).
export const TRIAL_ENABLED_FEATURES = new Set(['shell_tool', 'unified_exec', 'write_stdin_approval', 'enable_request_compression', 'skip_host_skill_discovery', 'code_mode_host']);
// First-party companions shipped beside the pinned codex.exe (vendor/x86_64-pc-windows-msvc/bin).
const TRIAL_COMPANIONS: Record<string, string> = { 'codex-code-mode-host.exe': '1d448bfde19e7a280d600d8d0bcddf77afbe9feaec1e804905becc5f39bc9db6' };
/** The code-mode host runs the model's tools, so it is pinned like the executable itself. */
export function verifyTrialCompanions(executable: string): void {
  // Protocol fixtures run this very interpreter as a stand-in; any real executable, however named, must have its companions.
  if (path.resolve(executable).toLowerCase() === path.resolve(process.execPath).toLowerCase()) return;
  for (const [name, sha256] of Object.entries(TRIAL_COMPANIONS)) {
    const file = path.join(path.dirname(executable), name);
    if (!fs.existsSync(file) || fs.lstatSync(file).isSymbolicLink() || createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== sha256) throw coded(`The pinned Codex companion ${name} is missing or changed; no runtime started.`, 'FORBIDDEN');
  }
}
// These five removed flags remain true regardless of overrides in 0.160.0. They describe always-on
// framing/UI behavior, not another executable capability (features/src/lib.rs in the pinned release).
export const TRIAL_INERT_FEATURES = new Set(['terminal_resize_reflow', 'tool_search_always_defer_mcp_tools', 'resize_all_images', 'item_ids', 'tui_app_server']);
const TRIAL_DISABLED_SKILLS = ['archify', 'find-skills', 'frontend-design-pro', 'reverse-engineer-anything'];
/** granted (2026-10-30, shared/tools.ts): features an agent's tool grants switch on; each must be reported enabled, and
 * every other one stays exactly as the restricted contract says. */
export function verifyTrialFeatures(features: any[], incomplete: boolean, granted: string[] = []): void {
  const seen = new Set<string>(), enabled = new Set([...TRIAL_ENABLED_FEATURES, ...granted]);
  // collab/codex_hooks are accepted config aliases, not names returned by the exact native feature inventory.
  const required = TRIAL_DISABLED_FEATURES.filter(name => !['collab', 'codex_hooks'].includes(name) && !TRIAL_INERT_FEATURES.has(name) && !granted.includes(name));
  if (incomplete || features.some(f => typeof f?.name !== 'string' || typeof f.enabled !== 'boolean' || seen.has(f.name) || !seen.add(f.name) || f.enabled && !enabled.has(f.name) && !(TRIAL_INERT_FEATURES.has(f.name) && f.stage === 'removed')) || required.some(name => !features.some(f => f.name === name && f.enabled === false)) || [...enabled].some(name => !OPTIONAL_FEATURES.includes(name) && !features.some(f => f.name === name && f.enabled === true))) throw coded('The isolated trial feature inventory is incomplete or differs from its restricted contract. No input was sent.', 'FORBIDDEN');
}
export const trialOverrides = (profile?: CodexTrialProfile) => ({
  ...(profile?.windowsSandbox === 'unelevated' ? { windows: { sandbox: 'unelevated' } } : {}),
  notify: [], model_provider: 'openai', forced_login_method: 'chatgpt', cli_auth_credentials_store: 'file',
  check_for_update_on_startup: false, web_search: 'disabled', allow_login_shell: false,
  project_doc_max_bytes: 0, project_doc_fallback_filenames: [],
  skills: { bundled: { enabled: false }, include_instructions: false, config: TRIAL_DISABLED_SKILLS.map(name => ({ name, enabled: false })) },
  features: { ...Object.fromEntries(TRIAL_DISABLED_FEATURES.map(name => [name, false])), ...Object.fromEntries([...TRIAL_ENABLED_FEATURES].map(name => [name, true])) },
});
export function trialLaunchArgs(command = ['app-server', '--listen', 'stdio://'], profile?: CodexTrialProfile): string[] {
  const config = trialOverrides(profile);
  return [...(profile?.windowsSandbox === 'unelevated' ? ['-c', 'windows.sandbox="unelevated"'] : []), ...Object.entries(config).filter(([key]) => !['windows', 'features', 'skills'].includes(key)).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]), ...Object.entries(config.features).flatMap(([name, enabled]) => ['-c', `features.${name}=${enabled}`]), '-c', 'skills.bundled.enabled=false', '-c', 'skills.include_instructions=false', '-c', `skills.config=[${TRIAL_DISABLED_SKILLS.map(name => `{name="${name}",enabled=false}`).join(',')}]`, ...command];
}
const equalPath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
// 0.160.0 records this exact trust entry when a workspace-write thread starts.
// Permit that single native-owned entry, never arbitrary user configuration.
function trialProjectTrust(profile: CodexTrialProfile): Obj | undefined {
  const file = path.join(profile.home, 'config.toml');
  if (!fs.existsSync(file)) return undefined;
  const bad = () => coded('Unexpected trial configuration; no input was submitted.', 'FORBIDDEN');
  const stat = fs.lstatSync(file), project = path.resolve(profile.workDir).toLowerCase();
  if (profile.windowsSandbox !== 'unelevated' || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4096 || !equalPath(fs.realpathSync.native(file), file)) throw bad();
  const text = fs.readFileSync(file, 'utf8');
  const expected = `[projects.'${project}']\ntrust_level = "trusted"\n`;
  if (text !== expected && text !== expected.replaceAll('\n', '\r\n')) throw bad();
  return { projects: { [project]: { trust_level: 'trusted' } } };
}
export function verifyTrialFiles(profile: CodexTrialProfile, cwd: string): void {
  if (profile?.windowsSandbox !== undefined && profile.windowsSandbox !== 'unelevated') throw coded('Unreviewed Windows sandbox selection; no runtime started.', 'FORBIDDEN');
  if (!profile || !/^[a-f0-9]{64}$/.test(profile.executableSha256) || ![profile.home, profile.workDir, cwd].every(value => supportedManagedPath(value)) || !equalPath(cwd, profile.workDir) || path.basename(profile.home) !== 'codex-home' || path.basename(profile.workDir) !== 'work' || !equalPath(path.dirname(profile.home), path.dirname(profile.workDir)) || path.basename(path.dirname(profile.home)) !== 'AOS-Codex-Trial') throw coded('The explicit isolated Codex trial paths are invalid; no runtime started.', 'FORBIDDEN');
  for (const root of [profile.home, profile.workDir]) {
    if (!fs.statSync(root).isDirectory() || !equalPath(fs.realpathSync.native(root), root) || fs.lstatSync(root).isSymbolicLink()) throw coded('Trial directories must be ordinary, existing local directories.', 'FORBIDDEN');
  }
  // Existence checks only. Never open auth.json, tokens, or provider state, and never traverse other homes.
  trialProjectTrust(profile);
  for (const relative of ['requirements.toml', 'managed_config.toml', 'hooks.json', 'hooks', 'plugins', 'marketplaces', 'profiles', 'rules', 'AGENTS.md']) if (fs.existsSync(path.join(profile.home, relative))) throw coded('Unexpected configuration or integration in the trial home; no input was submitted.', 'FORBIDDEN');
  for (const relative of ['.codex', '.agents', '.claude', 'AGENTS.md', 'AGENTS.override.md']) if (fs.existsSync(path.join(profile.workDir, relative))) throw coded('Unexpected project instructions or configuration in the trial work directory.', 'FORBIDDEN');
}
export function trialEnvironment(source: NodeJS.ProcessEnv, profile: CodexTrialProfile): NodeJS.ProcessEnv {
  const root = path.dirname(profile.home), userHome = path.join(root, 'user-home');
  return { ...runtimeEnvironment(source), CODEX_HOME: profile.home, HOME: userHome, USERPROFILE: userHome, HOMEDRIVE: path.parse(userHome).root.replace(/[\\/]$/, ''), HOMEPATH: userHome.slice(path.parse(userHome).root.length - 1),
    APPDATA: path.join(userHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(userHome, 'AppData', 'Local'),
    TEMP: path.join(root, 'temp'), TMP: path.join(root, 'temp'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CEILING_DIRECTORIES: root };
}

type Obj = Record<string, any>;
const object = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value);
// Exact origin-free defaults returned by the pinned 0.160.0 contract. Unknown keys (even null)
// and changed defaults stop the trial; this is not a general-purpose Codex configuration policy.
export const TRIAL_CONFIG_DEFAULTS: Obj = {
  ...Object.fromEntries(('model review_model model_context_window model_auto_compact_token_limit model_auto_compact_token_limit_scope approval_policy approvals_reviewer sandbox_mode sandbox_workspace_write forced_chatgpt_workspace_id tools instructions developer_instructions compact_prompt model_reasoning_effort model_reasoning_summary model_verbosity service_tier analytics apps browser_use computer_use desktop cloud mcp_oauth_callback_port mcp_oauth_callback_url personality allow_symlinked_codex_home permissions log_dir memories ghost_snapshot goals model_post_turn_compact_threshold_percent mcp_enterprise_managed_auth sqlite_home feedback openai_base_url experimental_realtime_ws_base_url realtime projects otel notice plan_mode_reasoning_effort experimental_realtime_ws_model suppress_unstable_features_warning audio responses_api_metadata orchestrator oss_provider model_instructions_file experimental_compact_prompt_file tui experimental_use_unified_exec_tool js_repl_node_path mcp_optional_startup_grace_ms auto_review windows experimental_thread_store default_permissions profile apps_mcp_product_sku disable_paste_burst experimental_realtime_ws_startup_context experimental_realtime_ws_backend_prompt experimental_realtime_webrtc_call_base_url hooks agents js_repl_node_module_dirs experimental_thread_store_endpoint thread_unload_delay_secs show_raw_agent_reasoning model_catalog_json tool_output_token_limit experimental_realtime_start_instructions tool_suggest').split(' ').map(key => [key, null])),
  marketplaces: {}, plugins: {}, mcp_servers: {}, model_providers: {}, profiles: {},
  background_terminal_max_timeout: 300000, project_root_markers: ['.git'], hide_agent_reasoning: false,
  include_collaboration_mode_instructions: true, include_permissions_instructions: true, include_environment_context: true, include_apps_instructions: true,
  shell_environment_policy: { inherit: null, ignore_default_excludes: null, exclude: null, set: null, include_only: null, filters: null, experimental_use_profile: null },
  history: { persistence: 'save-all', max_bytes: null }, mcp_oauth_credentials_store: 'auto', file_opener: 'vscode',
  chatgpt_base_url: 'https://chatgpt.com/backend-api/',
};
function configLeaves(value: any, prefix = ''): Array<[string, any]> {
  if (value !== null && typeof value === 'object' && Object.keys(value).length) return Object.entries(value).flatMap(([key, child]) => configLeaves(child, prefix ? `${prefix}.${key}` : key));
  return [[prefix, value]];
}
/** Validate in memory; retain only this fixed metadata receipt, never a raw config/account response. */
export function verifyTrialConfiguration(value: unknown, requirements: unknown, profile: CodexTrialProfile) {
  const bad = () => coded('Trial configuration preflight found an unknown layer, requirement, helper or route. No input was sent.', 'FORBIDDEN');
  if (!object(value) || !object(value.config) || !object(value.origins) || !Array.isArray(value.layers) || value.layers.length > 32 || !object(requirements) || !('requirements' in requirements)) throw bad();
  const trust = trialProjectTrust(profile);
  const origins = value.origins, approved = trialOverrides(profile), expected: Obj = { ...TRIAL_CONFIG_DEFAULTS, ...approved, ...trust }, leaves = new Map(configLeaves(approved));
  // Policy/network coverage is explicitly uninspected, not certified; an actual reported policy still stops.
  if (requirements.requirements !== null && (!object(requirements.requirements) || Object.entries(requirements.requirements).some(([key, value]) => value != null && !(key === 'allowedLoginMethods' && Array.isArray(value) && value.length === 1 && value[0] === 'chatgpt')))) throw bad();
  const source = (name: any) => {
    if (!object(name)) throw bad();
    if (name.type === 'sessionFlags') return 'sessionFlags';
    if (name.type === 'user' && typeof name.file === 'string' && equalPath(name.file, path.join(profile.home, 'config.toml')) && name.profile == null) return 'trialHome';
    if (name.type === 'project' && typeof name.dotCodexFolder === 'string' && equalPath(name.dotCodexFolder, path.join(profile.workDir, '.codex'))) return 'trialWork';
    throw bad();
  };
  const layers: string[] = []; let flags: Obj | undefined, trustLayer: Obj | undefined;
  for (const layer of value.layers) {
    if (!object(layer) || typeof layer.version !== 'string' || layer.disabledReason != null || !object(layer.config)) throw bad();
    // 0.160.0 reports an empty placeholder for the system file even when it supplied no settings.
    // Accept only that empty layer, never a system origin or nonempty policy. No host file is opened here.
    if (layer.name?.type === 'system' && Object.keys(layer.config).length === 0) { layers.push('emptySystemPlaceholder'); continue; }
    if (layer.name?.type === 'sessionFlags') {
      if (flags || !isDeepStrictEqual(layer.name, { type: 'sessionFlags' }) || !isDeepStrictEqual(layer.config, approved)) throw bad();
      flags = layer;
    } else if (Object.keys(layer.config).length) {
      if (!trust || trustLayer || source(layer.name) !== 'trialHome' || !isDeepStrictEqual(layer.config, trust)) throw bad();
      trustLayer = layer;
    }
    layers.push(source(layer.name));
  }
  if (!flags || trust && !trustLayer) throw bad();
  // Empty arrays produce no origins. These are the exact leaf paths emitted by 0.160.0,
  // including its normalized sleep_tool path and both network_proxy paths.
  const originKeys = new Set([...leaves].filter(([, setting]) => !(Array.isArray(setting) && !setting.length)).map(([key]) => key === 'features.sleep_tool' ? 'features.sleep_tool.enabled' : key));
  originKeys.add('features.network_proxy.enabled');
  const trustKeys = new Set(trust ? configLeaves(trust).map(([key]) => key) : []);
  for (const key of trustKeys) originKeys.add(key);
  for (const [reportedKey, origin] of Object.entries(origins)) {
    const layer = trustKeys.has(reportedKey) ? trustLayer! : flags;
    if (!originKeys.has(reportedKey) || !object(origin) || origin.version !== layer.version || !isDeepStrictEqual(origin.name, layer.name)) throw bad();
  }
  for (const key of originKeys) if (!Object.hasOwn(origins, key)) throw bad();
  for (const [key, setting] of Object.entries(value.config)) {
    if (key === 'chatgpt_base_url' && ['https://chatgpt.com/backend-api', 'https://chatgpt.com/backend-api/'].includes(setting)) continue;
    if (!Object.hasOwn(expected, key) || !isDeepStrictEqual(setting, expected[key])) throw bad();
  }
  for (const key of Object.keys(expected)) if (!Object.hasOwn(value.config, key)) throw bad();
  return { kind: 'isolated-codex-configuration', layers: [...new Set(layers)], accountRoute: 'chatgpt', modelProvider: 'openai', helpers: 'disabled', hostNetworkPolicy: 'uninspected-accepted-for-this-trial' } as const;
}
