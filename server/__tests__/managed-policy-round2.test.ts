import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalClaudeInput, claudeToolAllowed } from '../agents/managed/claude.js';
import { canonicalManagedPath, localManagedPath, managedRoot, supportedManagedGlob, supportedManagedPath } from '../agents/managed/path-policy.js';
import { codexEnvironment, codexRoute, REQUIRED_DISABLED_FEATURES, verifiedContextServer, verifyCodexAccount, verifyCodexInventories } from '../agents/managed/codex-policy.js';
import { CODEX_CONFINED_OFF, codexFeatureRule } from '../agents/managed/codex-features.js';
import { claudeRoute } from '../agents/managed/claude-preflight.js';
import { contextBridgeEnvironment } from '../agents/managed/runtime-environment.js';
import { redactSecrets } from '../agents/redact.js';
import { looksLikeSecretPath } from '../lib/paths.js';
import { authorizedEvidenceRoot, authorizedRecordedEvidenceRoot, treeState } from '../lib/git.js';
import type { RuntimeSpec } from '../agents/managed/contract.js';
import { tmpDir } from './helpers.js';

afterEach(() => vi.restoreAllMocks());
const spec = (cwd: string): RuntimeSpec => ({ cwd, osId: 'fixture', actionId: 'fixture-action', text: '', config: { model: 'fixture', policy: 'workspace', trustRuntime: true } });
const git = (cwd: string, args: string[]) => { const r = spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } }); expect(r.status, r.stderr).toBe(0); };

describe('round 2 protected roots and exact tool paths', () => {
  it.each(['.claude', '.codex', '.git', '.ssh', '.kube', '.docker'])('R-M5: refuses %s roots, nested roots and canonical aliases', name => {
    const root = tmpDir(), protectedRoot = path.join(root, name), nested = path.join(protectedRoot, 'nested'), alias = path.join(root, 'alias'); fs.mkdirSync(nested, { recursive: true }); fs.symlinkSync(nested, alias, 'junction');
    for (const cwd of [protectedRoot, nested, alias]) { expect(managedRoot(cwd)).toBeUndefined(); expect(claudeToolAllowed(spec(cwd), 'Write', { file_path: 'new.txt', content: 'fixture' })).toBeTruthy(); }
    expect(managedRoot(root)).toBe(root); // An ordinary source checkout containing .git remains usable.
  });
  it.each(['.git/config', '.git/hooks/pre-commit', '.env'])('R-L2: denies read/edit/write and grants to a hard link of %s', rel => {
    const root = tmpDir(), source = path.join(root, rel), alias = path.join(root, 'ordinary.txt'); fs.mkdirSync(path.dirname(source), { recursive: true }); fs.writeFileSync(source, 'synthetic'); fs.linkSync(source, alias);
    expect(canonicalManagedPath(root, alias)).toBeUndefined();
    for (const [tool, input] of [['Read', { file_path: alias }], ['Write', { file_path: alias, content: 'new' }], ['Edit', { file_path: alias, old_string: 'synthetic', new_string: 'new' }]] as const) expect(claudeToolAllowed(spec(root), tool, input)).toBeTruthy();
    expect(fs.readFileSync(source, 'utf8')).toBe('synthetic');
  });
  it('R-L2: revalidation refuses a file replaced with a hard link after preview', () => {
    const root = tmpDir(), file = path.join(root, 'safe.txt'), secret = path.join(root, '.env'); fs.writeFileSync(file, 'ordinary'); fs.writeFileSync(secret, 'fixture'); expect(canonicalManagedPath(root, file)).toBe(file); fs.unlinkSync(file); fs.linkSync(secret, file); expect(canonicalManagedPath(root, file)).toBeUndefined();
  });
  it.each(['price$usd.ts', 'literal{one,two}.tsx', '~draft.md', 'hello`literal.txt', 'working ${literal}'])('R-L3: treats %s as a literal path and emits a canonical absolute target', name => {
    const root = tmpDir(), file = path.join(root, name); fs.writeFileSync(file, 'fixture');
    expect(supportedManagedPath(file)).toBe(true); expect(canonicalClaudeInput(spec(root), 'Read', { file_path: name }).file_path).toBe(file);
    expect(supportedManagedGlob('src/*.{ts,tsx}')).toBe(true); expect(supportedManagedGlob('{..,src}/*')).toBe(false);
  });
  it.each(['CON .txt', 'NUL .md', 'PRN', 'COM1.txt', 'LPT¹.log'])('R-L8: refuses device spelling %s before filesystem access', name => { const access = vi.spyOn(fs, 'lstatSync'); expect(supportedManagedPath(name)).toBe(false); expect(localManagedPath(name)).toBeUndefined(); expect(access).not.toHaveBeenCalled(); });
  it('R-L5/L6: rejects schema disagreement; safe file Grep stays useful and native Glob has an explicit boundary', () => {
    const root = tmpDir(); fs.writeFileSync(path.join(root, 'safe.txt'), 'needle'); const s = spec(root);
    expect(claudeToolAllowed(s, 'Read', { file_path: 'safe.txt', path: '.git/config' })).toMatch(/unexpected/);
    expect(claudeToolAllowed(s, 'Grep', { file_path: 'safe.txt', path: '.git/config', pattern: 'x' })).toMatch(/unexpected/);
    expect(claudeToolAllowed(s, 'Write', { file_path: 'safe.txt' })).toMatch(/Required/);
    expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*' })).toMatch(/filename discovery is unavailable/);
    expect(claudeToolAllowed(s, 'Grep', { path: 'safe.txt', pattern: 'needle', glob: '*.{txt,md}' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Grep', { path: '.', pattern: 'needle' })).toMatch(/one explicitly selected/);
  });
  it('original H2: a network-target reparse point is rejected before any target access', () => {
    const root = tmpDir(), alias = path.join(root, 'alias'); fs.mkdirSync(alias); const original = fs.lstatSync.bind(fs), target = '\\\\never-contact.invalid\\share'; let readLink = 0;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((file: any, ...args: any[]) => { if (String(file).startsWith('\\\\')) throw Error('NETWORK SENTINEL'); if (String(file) === alias) return { isSymbolicLink: () => true } as any; return (original as any)(file, ...args); }) as any);
    vi.spyOn(fs, 'readlinkSync').mockImplementation((file: any) => { expect(file).toBe(alias); readLink++; return target; });
    expect(canonicalManagedPath(root, 'alias/notes.txt')).toBeUndefined(); expect(readLink).toBe(1);
  });
});

describe('round 2 account, capability and privacy contracts', () => {
  it('R-M2: provider selection never supplies account approval; only explicit API approval admits its key', () => {
    const env = { PATH: 'synthetic-path', SystemRoot: 'synthetic-windows', OPENAI_API_KEY: 'SYNTHETIC-KEY', NODE_OPTIONS: 'SYNTHETIC-INJECTION', OPENAI_BASE_URL: 'https://never-contact.invalid', HTTPS_PROXY: 'https://never-contact.invalid', CODEX_HOME: 'SYNTHETIC-OVERRIDE' };
    expect(codexRoute({ modelProvider: 'openai' })).toBe(false); expect(() => codexEnvironment(env, undefined as any)).toThrow(/Choose an account in New agent/);
    const route = { account: 'chatgpt', modelProvider: 'openai' } as const;
    expect(codexEnvironment(env, route)).toEqual({ PATH: env.PATH, SystemRoot: env.SystemRoot });
    expect(codexEnvironment(env, { account: 'apiKey', modelProvider: 'openai' }).OPENAI_API_KEY).toBe('SYNTHETIC-KEY');
    for (const value of [{ account: null, requiresOpenaiAuth: true }, { account: { type: 'apiKey' }, requiresOpenaiAuth: true }, { account: { type: 'chatgpt', planType: 'pro' }, requiresOpenaiAuth: false }]) expect(() => verifyCodexAccount(value, route)).toThrow();
    expect(() => verifyCodexAccount({ account: { type: 'chatgpt', planType: 'pro' }, requiresOpenaiAuth: true }, route)).not.toThrow();
    const bridge = contextBridgeEnvironment(env); for (const key of ['NODE_OPTIONS', 'OPENAI_API_KEY', 'HTTPS_PROXY', 'OPENAI_BASE_URL']) expect(bridge[key]).toBe(''); expect(bridge.CODEX_HOME).toBeUndefined();
  });
  // R-M3 as the owner changed it (2026-11-10, "Pinning to one version is not a solution"): an unclassified enabled feature, or one this
  // Codex no longer lists, is named and runs; a malformed or incomplete list, or a required-off feature reported on, still refuses.
  it('R-M3: required-off features on and incomplete/error inventories cannot pass; an unclassified feature is named', () => {
    const features = REQUIRED_DISABLED_FEATURES.map(name => ({ name, enabled: false })), rule = (list: any[], incomplete = false) => codexFeatureRule(list, incomplete, REQUIRED_DISABLED_FEATURES, [], []);
    expect(rule(features)).toMatchObject({ unclassified: [], onDespiteLaunch: [] });
    // a required-off feature this Codex no longer lists is named, not refused (a refusal on a rename would be a pin by another name)
    expect(rule(features.slice(1))).toMatchObject({ unclassified: [], notListed: ['multi_agent'] });
    // and one reported on after the launch turned it off refuses, on the whole confined list (second review, 2026-11-11)
    const confined = [...CODEX_CONFINED_OFF.filter(n => n !== 'codex_hooks')].map(name => ({ name, enabled: false }));
    for (const name of ['multi_agent', 'view_image', 'daemon_auto_start', 'secret_auth_storage']) expect(() => codexFeatureRule(confined.map(f => f.name === name ? { ...f, enabled: true } : f), false, CODEX_CONFINED_OFF, [], []), name).toThrow(new RegExp(`Codex reports ${name} on after Lattice Aspect turned it off`));
    expect(rule([...features, { name: 'future_execution', enabled: true }]).unclassified).toEqual(['future_execution']);
    for (const [candidate, incomplete] of [[features, true], [[...features, features[0]!], false], [features.map(f => f.name === 'collab' ? { ...f, enabled: true } : f), false], [[...features, { name: 7, enabled: true }], false]] as const) expect(() => rule([...candidate], incomplete)).toThrow();
    const cwd = 'C:\\fixture', hooks = { data: [{ cwd, hooks: [], errors: [], warnings: [] }] }, plugins = { marketplaces: [], marketplaceLoadErrors: [] }, skills = { data: [{ cwd, skills: [], errors: [] }] };
    expect(() => verifyCodexInventories(hooks, plugins, skills, cwd)).not.toThrow();
    for (const warnings of [undefined, ['fixture warning']]) expect(() => verifyCodexInventories({ data: [{ cwd, hooks: [], errors: [], warnings }] }, plugins, skills, cwd)).toThrow();
    for (const plugin of [{ enabled: false }, { installed: true }, { installed: true, enabled: true }]) expect(() => verifyCodexInventories(hooks, { ...plugins, marketplaces: [{ plugins: [plugin] }] }, skills, cwd)).toThrow();
    expect(() => verifyCodexInventories(hooks, plugins, { data: [{ cwd, skills: [] }] }, cwd)).toThrow();
    const mcp = { name: 'agentic_context', runtimeStatus: 'connected', tools: { read_context: { name: 'read_context' }, search_context: { name: 'search_context' } }, resources: [], resourceTemplates: [] }; expect(verifiedContextServer(mcp)).toBe(false); expect(verifiedContextServer({ ...mcp, toolsError: 'fixture error' })).toBe(false); expect(verifiedContextServer({ ...mcp, toolsError: null })).toBe(true);
  });
  it('R-L12: provider approval cannot be mislabeled API billing', () => {
    expect(claudeRoute('provider-approved', { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' })).toBeUndefined();
    expect(claudeRoute('provider-approved', { apiProvider: 'firstParty', apiKeySource: 'none' })).toBeUndefined();
    expect(claudeRoute('provider-approved', { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture' })).toBeDefined();
    expect(claudeRoute('api-key-approved', undefined)).toEqual({ apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' });
  });
  it('R-L1/original L7: netrc/JWT secrets redact while prose and comparison code remain literal', () => {
    const prose = 'Implement password reset.\nif (password === confirm) return true;'; expect(redactSecrets(prose)).toBe(prose);
    const text = 'machine fixture.invalid login example password SYNTHETIC-NETRC\n  account SYNTHETIC-ACCOUNT\nOrdinary sentence\ndefault\n login user\n password SYNTHETIC-DEFAULT'; const redacted = redactSecrets(text); for (const secret of ['SYNTHETIC-NETRC', 'SYNTHETIC-ACCOUNT', 'SYNTHETIC-DEFAULT']) expect(redacted).not.toContain(secret);
    expect(redactSecrets('eyJhbGciOiJub25lIn0.eyJzdWIiOiJmaXh0dXJlIn0.c3ludGhldGljLXNpZ25hdHVyZQ')).toBe('[redacted token]');
    for (const name of ['production.env', '.kube/config', '.docker/config.json', '.pgpass', '.my.cnf', '.s3cfg', '.boto', '.dockercfg', '.htpasswd', 'identity.jks', 'identity.keystore', 'passwords.kdbx']) expect(looksLikeSecretPath(name), name).toBe(true);
    const repeated = Array(20_000).fill('password reset\npassword === confirm\n').join(''); expect(redactSecrets(repeated)).toBe(repeated);
  });
});

describe('round 2 authorized evidence and no-follow tree', () => {
  it('R-M1: synthetic enclosing home private commits/files never enter authorized project evidence', () => {
    const home = tmpDir(), project = path.join(home, 'project'); fs.mkdirSync(project); git(home, ['init', '--quiet', '--template=']); fs.writeFileSync(path.join(home, 'PRIVATE-HOME-FILENAME'), 'private fixture'); git(home, ['add', 'PRIVATE-HOME-FILENAME']); git(home, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'PRIVATE-HOME-COMMIT']);
    const root = authorizedEvidenceRoot(project, project); expect(root).toBe(project); expect(treeState(root)).toBeUndefined();
    expect(authorizedRecordedEvidenceRoot({ root: home, scope: { version: 1, sourceCwd: project, projectRoot: project }, observedAt: 'fixture' }, project)).toBeUndefined();
    git(project, ['init', '--quiet', '--template=']); fs.writeFileSync(path.join(project, 'ordinary.txt'), 'fixture'); const evidence = treeState(project); expect(evidence?.files?.map(f => f.path)).toEqual(['ordinary.txt']); expect(JSON.stringify(evidence)).not.toContain('PRIVATE-HOME');
  });
  it('R-L16: an external junction is qualified without reading target files; ctime alone does not stale metadata', () => {
    const root = tmpDir(), external = tmpDir(); git(root, ['init', '--quiet', '--template=']); fs.writeFileSync(path.join(external, 'PRIVATE-TARGET'), 'synthetic'); fs.symlinkSync(external, path.join(root, 'linked'), 'junction'); fs.writeFileSync(path.join(root, '.env'), 'synthetic');
    const read = fs.opendirSync.bind(fs), stat = fs.lstatSync.bind(fs); vi.spyOn(fs, 'opendirSync').mockImplementation(((p: any, ...args: any[]) => { if (String(p).startsWith(external) || String(p).includes('linked')) throw Error('TARGET TRAVERSAL SENTINEL'); return (read as any)(p, ...args); }) as any);
    const before = treeState(root)!; expect(before.files?.find(f => f.path === 'linked')).toMatchObject({ strength: 'path', omission: expect.stringMatching(/not traversed/) }); expect(JSON.stringify(before)).not.toContain('PRIVATE-TARGET');
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: any, ...args: any[]) => { const value = (stat as any)(p, ...args); value.ctimeMs += 100000; return value; }) as any); expect(treeState(root)?.tree).toBe(before.tree);
  });
});
