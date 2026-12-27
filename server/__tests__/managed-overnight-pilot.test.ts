import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { claudeRoute, selectedClaudeEnvironment, verifyClaudeAccount, verifyClaudePilotHooks, verifyClaudeContextTools } from '../agents/managed/claude-preflight.js';
import { trialLaunchArgs, trialOverrides, verifyTrialFiles, verifyTrialConfiguration, TRIAL_CONFIG_DEFAULTS } from '../agents/managed/codex-trial.js';

const route = { apiProvider: 'firstParty', credential: 'subscription-oauth', subscriptionType: 'Claude Max' } as const;
it('distinguishes unreported optional context inventory from reported tools and refuses unexpected capabilities', () => {
  expect(verifyClaudeContextTools({}, ['Read', 'Write'], true)).toBe('unreported');
  expect(() => verifyClaudeContextTools({}, ['Read'])).toThrow();
  expect(verifyClaudeContextTools({ systemTools: [{ name: 'Read' }] }, ['Read'], true)).toBe('reported');
  for (const value of [{ systemTools: null }, { systemTools: ['Read'] }, { systemTools: [{ name: 'Bash' }] }, { deferredBuiltinTools: [{ name: 'Agent' }] }, { deferredBuiltinTools: null }]) expect(() => verifyClaudeContextTools(value, ['Read'], true)).toThrow();
});
it('keeps the fixed subscription provider, key and token-source checks independent of the reported plan', () => {
  expect(claudeRoute('provider-approved', route)).toEqual(route);
  expect(claudeRoute('blocked', route)).toBeUndefined();
  expect(claudeRoute('provider-approved', { ...route, tokenSource: 'override' })).toBeUndefined();
  expect(() => verifyClaudeAccount({ apiProvider: 'firstParty', subscriptionType: 'Claude Max' }, route)).not.toThrow();
  expect(() => verifyClaudeAccount({ apiProvider: 'firstParty', subscriptionType: 'Claude Max', apiKeySource: 'none' }, route)).not.toThrow();
  // 2026-11-06: the SDK stopped reporting a subscription type on the owner’s PC; a first-party sign-in with no key and no token passes
  expect(() => verifyClaudeAccount({ apiProvider: 'firstParty', tokenSource: 'none' }, route)).not.toThrow();
  expect(() => verifyClaudeAccount({ apiProvider: 'firstParty' }, route)).not.toThrow();
  for (const bad of [{}, { apiProvider: 'gateway', subscriptionType: 'Claude Max' }, { apiProvider: 'firstParty', tokenSource: 'none', apiKeySource: 'ANTHROPIC_API_KEY' }, ...['ANTHROPIC_API_KEY', 'apiKeyHelper', '/login managed key'].map(apiKeySource => ({ apiProvider: 'firstParty', subscriptionType: 'Claude Max', apiKeySource })), { apiProvider: 'firstParty', subscriptionType: 'Claude Max', tokenSource: 'unknown' }]) expect(() => verifyClaudeAccount(bad as any, route)).toThrow();
});
it('accepts a renamed plan on either legacy subscription record and rejects an unknown legacy record shape', () => {
  const ultra = { ...route, subscriptionType: 'Claude Ultra' } as const;
  expect(claudeRoute('provider-approved', ultra)).toEqual(ultra);
  expect(() => verifyClaudeAccount({ apiProvider: 'firstParty', subscriptionType: 'Claude Ultra' }, ultra)).not.toThrow();
  expect(() => verifyClaudeAccount({ apiProvider: 'firstParty', subscriptionType: 'Claude Ultra' }, route)).not.toThrow();
  expect(() => verifyClaudeAccount({ apiProvider: 'firstParty', subscriptionType: 'Claude Max' }, ultra)).not.toThrow();
  expect(claudeRoute('provider-approved', { ...route, subscriptionType: 'Claude Future' })).toBeUndefined();
});
it('selects native Claude home through production configuration without copying inherited credentials or routes', () => {
  const root = tmpDir('claude-profile-'), home = path.join(root, '.claude'), tempDir = path.join(root, 'temp'); fs.mkdirSync(home); fs.mkdirSync(tempDir);
  const env = selectedClaudeEnvironment({ PATH: 'fixture', USERPROFILE: 'wrong', CLAUDE_CONFIG_DIR: 'wrong', ANTHROPIC_API_KEY: 'secret', CLAUDE_CODE_OAUTH_TOKEN: 'secret', HTTPS_PROXY: 'unexpected', NODE_OPTIONS: 'unexpected' }, route, { home, userHome: root, tempDir, executableSha256: 'a'.repeat(64) });
  expect(env.CLAUDE_CONFIG_DIR).toBe(home); expect(env.USERPROFILE).toBe(root); expect(env.TEMP).toBe(tempDir);
  for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'HTTPS_PROXY', 'NODE_OPTIONS']) expect(env[key]).toBeUndefined();
});
it('requires a complete safe-mode hook policy and refuses unknown managed or executable hooks', () => {
  const valid = { hooks: [], policy: { disabledByPolicy: false, managedOnly: false, pluginOnly: false, allDisabled: false, policyHookCount: 0 }, safeMode: { managedHooksStillApply: false } };
  expect(() => verifyClaudePilotHooks(valid)).not.toThrow();
  for (const key of Object.keys(valid.policy)) { const v = structuredClone(valid) as any; delete v.policy[key]; expect(() => verifyClaudePilotHooks(v)).toThrow(); }
  for (const policy of [{ policyHookCount: 1 }, { policyUnreadable: true }, { allDisabled: true }, { managedOnly: true }]) expect(() => verifyClaudePilotHooks({ ...valid, policy: { ...valid.policy, ...policy } })).toThrow();
  for (const value of [{ ...valid, safeMode: undefined }, { ...valid, safeMode: { managedHooksStillApply: true } }, { ...valid, hooks: [{ source: 'pluginHook' }] }]) expect(() => verifyClaudePilotHooks(value)).toThrow();
});
it('pins the explicit unelevated launch selection and its exact effective value and provenance', () => {
  const root = tmpDir('codex-pilot-'), profile = { home: path.join(root, 'codex-home'), workDir: path.join(root, 'work'), executableSha256: 'b'.repeat(64), windowsSandbox: 'unelevated' as const };
  const flags = trialOverrides(profile), source = { name: { type: 'sessionFlags' }, version: '1' };
  const flatten = (v: any, prefix = ''): string[] => Array.isArray(v) && !v.length ? [] : v !== null && typeof v === 'object' && Object.keys(v).length ? Object.entries(v).flatMap(([key, child]) => flatten(child, prefix ? `${prefix}.${key}` : key)) : [prefix === 'features.sleep_tool' ? 'features.sleep_tool.enabled' : prefix];
  const value = { config: { ...structuredClone(TRIAL_CONFIG_DEFAULTS), ...flags }, origins: Object.fromEntries([...flatten(flags), 'features.network_proxy.enabled'].map(k => [k, source])), layers: [{ ...source, config: flags }] };
  expect(trialLaunchArgs(undefined, profile)).toContain('windows.sandbox="unelevated"'); expect(trialLaunchArgs()).not.toContain('windows.sandbox="unelevated"');
  expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).not.toThrow();
  expect(() => verifyTrialConfiguration(value, { requirements: null }, { ...profile, windowsSandbox: undefined })).toThrow();
  for (const sandbox of [undefined, 'elevated', 'mxc']) expect(() => verifyTrialConfiguration({ ...value, config: { ...value.config, windows: { sandbox } } }, { requirements: null }, profile)).toThrow();
  delete value.origins['windows.sandbox']; expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).toThrow();
});

function trustFixture() {
  const root = path.join(tmpDir('pilot-trust-'), 'AOS-Codex-Trial'), home = path.join(root, 'codex-home'), workDir = path.join(root, 'work');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(workDir);
  const profile = { home, workDir, executableSha256: 'b'.repeat(64), windowsSandbox: 'unelevated' as const }, project = path.resolve(workDir).toLowerCase();
  const text = `[projects.'${project}']\ntrust_level = "trusted"\n`, file = path.join(home, 'config.toml'); fs.writeFileSync(file, text);
  const flags = trialOverrides(profile), trust = { projects: { [project]: { trust_level: 'trusted' } } };
  const flagSource = { name: { type: 'sessionFlags' }, version: 'flags' }, userSource = { name: { type: 'user', file, profile: null }, version: 'trust' };
  const flatten = (v: any, prefix = ''): string[] => Array.isArray(v) && !v.length ? [] : v !== null && typeof v === 'object' && Object.keys(v).length ? Object.entries(v).flatMap(([key, child]) => flatten(child, prefix ? `${prefix}.${key}` : key)) : [prefix === 'features.sleep_tool' ? 'features.sleep_tool.enabled' : prefix];
  const key = `projects.${project}.trust_level`;
  const value: any = { config: { ...structuredClone(TRIAL_CONFIG_DEFAULTS), ...flags, ...trust }, origins: { ...Object.fromEntries([...flatten(flags), 'features.network_proxy.enabled'].map(k => [k, flagSource])), [key]: userSource }, layers: [{ ...flagSource, config: flags }, { ...userSource, config: trust }] };
  return { profile, file, text, value, key, flagSource };
}
it('accepts only the exact native work-root trust entry and its user-layer provenance', () => {
  const { profile, file, text, value } = trustFixture();
  for (const ending of [text, text.replaceAll('\n', '\r\n')]) {
    fs.writeFileSync(file, ending); expect(() => verifyTrialFiles(profile, profile.workDir)).not.toThrow(); expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).not.toThrow();
  }
  expect(() => verifyTrialFiles({ ...profile, windowsSandbox: undefined }, profile.workDir)).toThrow();
  for (const bad of [text + 'notify = ["helper"]\n', text.replace('trusted', 'untrusted'), text.replace("[projects.'", "[projects.'other"), '\uFEFF' + text]) { fs.writeFileSync(file, bad); expect(() => verifyTrialFiles(profile, profile.workDir)).toThrow(); }
});
it.each(['missing-origin', 'wrong-origin', 'wrong-version', 'missing-layer', 'duplicate-layer', 'extra-key', 'wrong-value'])('refuses inconsistent native trust configuration: %s', mode => {
  const { profile, value, key, flagSource } = trustFixture();
  if (mode === 'missing-origin') delete value.origins[key];
  if (mode === 'wrong-origin') value.origins[key] = flagSource;
  if (mode === 'wrong-version') value.origins[key] = { ...value.origins[key], version: 'other' };
  if (mode === 'missing-layer') value.layers.pop();
  if (mode === 'duplicate-layer') value.layers.push(value.layers[1]);
  if (mode === 'extra-key') value.layers[1].config.notify = [];
  if (mode === 'wrong-value') value.config.projects = null;
  expect(() => verifyTrialConfiguration(value, { requirements: null }, profile)).toThrow();
});
