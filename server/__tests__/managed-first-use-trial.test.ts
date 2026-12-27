import { expect, it, vi } from 'vitest';
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { trialEnvironment, trialLaunchArgs, trialOverrides, verifyTrialFiles, verifyTrialConfiguration, verifyTrialFeatures, TRIAL_DISABLED_FEATURES, TRIAL_CONFIG_DEFAULTS } from '../agents/managed/codex-trial.js';

function fixture() {
  const root = path.join(tmpDir('first-trial-'), 'AOS-Codex-Trial'), home = path.join(root, 'codex-home'), workDir = path.join(root, 'work');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(workDir);
  const profile = { home, workDir, executableSha256: 'a'.repeat(64) };
  const flags = { type: 'sessionFlags' }, user = { type: 'user', file: path.join(home, 'config.toml'), profile: null };
  const flatten = (v: any, key = ''): Array<[string, any]> => v !== null && typeof v === 'object' && Object.keys(v).length ? Object.entries(v).flatMap(([k, child]) => flatten(child, key ? `${key}.${k}` : k)) : [[key, v]];
  const origins = Object.fromEntries(flatten(trialOverrides()).filter(([, v]) => !Array.isArray(v)).map(([key]) => [key === 'features.sleep_tool' ? 'features.sleep_tool.enabled' : key, { name: flags, version: '1' }]));
  origins['features.network_proxy.enabled'] = { name: flags, version: '1' };
  const value = { config: { ...structuredClone(TRIAL_CONFIG_DEFAULTS), ...trialOverrides() }, origins, layers: [{ name: flags, version: '1', config: trialOverrides(), disabledReason: null }, { name: user, version: '1', config: {}, disabledReason: null }] };
  return { root, profile, value };
}
it('passes only the explicitly selected trial home, with notification/integration overrides present before app-server', () => {
  const { profile } = fixture(); verifyTrialFiles(profile, profile.workDir);
  const env = trialEnvironment({ PATH: 'synthetic-path', HOMEDRIVE: 'wrong', HOMEPATH: 'wrong', CODEX_HOME: 'wrong', OPENAI_API_KEY: 'synthetic-secret', HTTPS_PROXY: 'synthetic-proxy', NODE_OPTIONS: 'synthetic-import' }, profile);
  expect(env.CODEX_HOME).toBe(profile.home); expect(env.USERPROFILE).toBe(path.join(path.dirname(profile.home), 'user-home')); expect(env.OPENAI_API_KEY).toBeUndefined(); expect(env.HTTPS_PROXY).toBeUndefined(); expect(env.NODE_OPTIONS).toBeUndefined();
  expect(env.HOMEPATH).not.toBe('wrong'); expect(env.HOMEDRIVE).not.toBe('wrong');
  const args = trialLaunchArgs(); expect(args.indexOf('notify=[]')).toBeLessThan(args.indexOf('app-server')); expect(args).toContain('features.hooks=false'); expect(args).toContain('features.plugins=false'); expect(args).toContain('forced_login_method="chatgpt"');
});
it('allows only the trial execution features and five pinned removed flags, never unknown helpers or incomplete inventories', () => {
  const inert = ['terminal_resize_reflow', 'tool_search_always_defer_mcp_tools', 'resize_all_images', 'item_ids', 'tui_app_server'];
  const features = Object.entries(trialOverrides().features).filter(([name]) => !['collab', 'codex_hooks'].includes(name)).map(([name, enabled]) => ({ name, enabled: inert.includes(name) ? true : enabled, stage: inert.includes(name) ? 'removed' : 'stable' }));
  expect(() => verifyTrialFeatures(features, false)).not.toThrow();
  expect(() => verifyTrialFeatures(features, true)).toThrow();
  expect(() => verifyTrialFeatures([...features, { name: 'unexpected_helper', enabled: true, stage: 'stable' }], false)).toThrow();
  expect(() => verifyTrialFeatures([...features, features[0]], false)).toThrow();
  expect(() => verifyTrialFeatures(features.map(f => f.name === 'item_ids' ? { ...f, stage: 'stable' } : f), false)).toThrow();
  for (const name of TRIAL_DISABLED_FEATURES.filter(n => !inert.includes(n) && !['collab', 'codex_hooks'].includes(n))) expect(() => verifyTrialFeatures(features.map(f => f.name === name ? { ...f, enabled: true } : f), false)).toThrow();
});
it.each(['config.toml', 'hooks.json', 'plugins', 'profiles', 'rules'])('refuses unexpected trial-home %s before launch without opening it', name => {
  const { profile } = fixture(); fs.writeFileSync(path.join(profile.home, name), 'SYNTHETIC_SECRET_MUST_NOT_BE_READ');
  const reader = vi.spyOn(fs, 'readFileSync'); try { expect(() => verifyTrialFiles(profile, profile.workDir)).toThrow(/Unexpected/); expect(reader).not.toHaveBeenCalled(); } finally { reader.mockRestore(); }
});
it('allows auth-file existence without reading it and refuses a project integration', () => {
  const { profile } = fixture(); fs.writeFileSync(path.join(profile.home, 'auth.json'), 'DO_NOT_READ');
  const reader = vi.spyOn(fs, 'readFileSync'); try { verifyTrialFiles(profile, profile.workDir); expect(reader).not.toHaveBeenCalled(); fs.mkdirSync(path.join(profile.workDir, '.codex')); expect(() => verifyTrialFiles(profile, profile.workDir)).toThrow(/Unexpected/); } finally { reader.mockRestore(); }
});
it('returns only selected metadata and records uninspected system/network policy explicitly', () => {
  const { profile, value } = fixture(); const receipt = verifyTrialConfiguration(value, { requirements: null }, profile);
  expect(receipt.layers).toEqual(['sessionFlags', 'trialHome']); expect(receipt.hostNetworkPolicy).toBe('uninspected-accepted-for-this-trial'); expect(JSON.stringify(receipt)).not.toContain(profile.home);
});
it.each(['mdm', 'enterpriseManaged', 'packagedDefaults', 'legacyManagedConfigTomlFromFile', 'futureSource'])('stops on reported %s provenance', type => {
  const { profile, value } = fixture(); value.layers[1].name = { type } as any; expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).toThrow(/preflight/);
});
it('accepts only the empty system placeholder, the forced ChatGPT constraint and the origin-free built-in first-party URL', () => {
  const { profile, value } = fixture(); value.layers.push({ name: { type: 'system', file: 'not-opened' } as any, version: 'empty', config: {} as any, disabledReason: null });
  (value.config as any).chatgpt_base_url = 'https://chatgpt.com/backend-api/';
  expect(() => verifyTrialConfiguration(value, { requirements: { allowedLoginMethods: ['chatgpt'] } }, profile)).not.toThrow();
  expect(() => verifyTrialConfiguration(value, { requirements: { allowedLoginMethods: ['apiKey'] } }, profile)).toThrow();
  value.layers[2]!.config = { notify: [] } as any; expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).toThrow();
});
it.each(['notify', 'mcp_servers', 'hooks', 'plugins', 'model_providers', 'chatgpt_base_url', 'developer_instructions'])('stops on unexpected effective %s without echoing its value', key => {
  const { profile, value } = fixture(); (value.config as any)[key] = key === 'notify' ? ['SYNTHETIC_SECRET'] : 'SYNTHETIC_SECRET';
  try { verifyTrialConfiguration(value, { requirements: null }, profile); throw Error('expected refusal'); } catch (error) { expect((error as Error).message).toMatch(/preflight/); expect((error as Error).message).not.toContain('SYNTHETIC_SECRET'); }
});
it('refuses wider source origins, nonempty requirements, incomplete layers and enabled integration flags', () => {
  const { profile, value } = fixture();
  expect(() => verifyTrialConfiguration(value, { requirements: { modelProvider: 'other' } }, profile)).toThrow();
  expect(() => verifyTrialConfiguration({ ...value, layers: null }, { requirements: null }, profile)).toThrow();
  value.origins.model_provider.name = { type: 'system' }; expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).toThrow();
  value.origins.model_provider.name = { type: 'sessionFlags' }; value.config.features.hooks = true; expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).toThrow();
});
it.each(['without origin', 'forged session origin'])('refuses an unapproved effective callback setting %s', mode => {
  const { profile, value } = fixture(); (value.config as any).mcp_oauth_callback_url = 'https://example.invalid';
  if (mode === 'forged session origin') value.origins.mcp_oauth_callback_url = { name: { type: 'sessionFlags' }, version: '1' };
  expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).toThrow(/preflight/);
});
it.each(['unknown-null', 'altered-default', 'origin-only', 'missing-origin', 'version-mismatch', 'layer-mismatch', 'effective-mismatch', 'duplicate-layer'])('refuses incomplete or inconsistent configuration provenance: %s', mode => {
  const { profile, value } = fixture();
  if (mode === 'unknown-null') (value.config as any).future_setting = null;
  if (mode === 'altered-default') (value.config as any).mcp_oauth_credentials_store = 'file';
  if (mode === 'origin-only') value.origins.mcp_oauth_callback_url = { name: { type: 'sessionFlags' }, version: '1' };
  if (mode === 'missing-origin') delete value.origins.model_provider;
  if (mode === 'version-mismatch') value.origins.model_provider.version = 'different';
  if (mode === 'layer-mismatch') delete (value.layers[0].config as any).web_search;
  if (mode === 'effective-mismatch') value.config.features.shell_tool = false;
  if (mode === 'duplicate-layer') value.layers.push(value.layers[0]);
  expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).toThrow(/preflight/);
});
it('accepts pinned default values and the native sleep-tool origin alias, but no changed or duplicate aliases', () => {
  const { profile, value } = fixture();
  Object.assign(value.config, { mcp_oauth_callback_url: null, mcp_oauth_credentials_store: 'auto', background_terminal_max_timeout: 300000, project_root_markers: ['.git'], history: { persistence: 'save-all', max_bytes: null }, file_opener: 'vscode' });
  expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).not.toThrow();
  value.origins['features.sleep_tool'] = value.origins['features.sleep_tool.enabled'];
  expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).toThrow();
});
it.each(Object.keys(TRIAL_CONFIG_DEFAULTS))('refuses a truncated configuration missing pinned default %s', key => {
  const { profile, value } = fixture(); delete (value.config as any)[key];
  expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).toThrow(/preflight/);
});
it.each(['features.network_proxy', 'features.network_proxy.enabled', 'features.sleep_tool.enabled'])('refuses missing exact native origin %s', key => {
  const { profile, value } = fixture(); delete value.origins[key];
  expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).toThrow(/preflight/);
});
