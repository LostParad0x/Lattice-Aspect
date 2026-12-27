import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { openCodeManagedEnvironment, openCodeManagedProfile, openCodeTrustedEnvironment, prepareOpenCodePrivateProfile, type OpenCodeLocalRoute } from '../agents/managed/opencode.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { legacyOpenCodeProfile } from './fixtures/opencode-legacy-profile.js';
import { testApp, tmpDir } from './helpers.js';

const FIRST_AGENT = 'opencode-profile-agent-a-0001';
const SECOND_AGENT = 'opencode-profile-agent-b-0001';
const MODEL = 'lattice-local-fixture/fixture-model';
const ROUTE_REFUSAL = /OpenCode Cockpit route is stale, malformed, not loopback, requires credential forwarding, or names a different Local endpoint\. No cloud fallback is used/;
const LEGACY_ROUTE = { providerId: 'lattice-local-fixture', modelId: 'fixture-model', baseUrl: 'http://127.0.0.1:8999/v1', authentication: 'none', contextTokens: 131072 } as const;
const CHANGED_ROUTE = { ...LEGACY_ROUTE, baseUrl: 'http://127.0.0.1:9001/v1', contextTokens: 262144 };
const LEGACY_VERSIONS = [{ trusted: false, version: 2 }, { trusted: true, version: 3 }, { trusted: false, version: 4 }, { trusted: true, version: 4 }];

function legacyFixture(trusted: boolean, version = trusted ? 3 : 2) {
  const workspace = tmpDir('aos-opencode-legacy-'), data = path.join(workspace, 'data'), work = path.join(workspace, 'work');
  fs.mkdirSync(work); fs.mkdirSync(data);
  const profile = openCodeManagedProfile(data, FIRST_AGENT);
  const files = legacyOpenCodeProfile(profile.path, FIRST_AGENT, trusted, LEGACY_ROUTE, version);
  const prepare = (route: OpenCodeLocalRoute = CHANGED_ROUTE, cwd = work, resuming = true) => prepareOpenCodePrivateProfile(profile.path, profile.root, cwd, route, false, trusted, resuming);
  return { workspace, data, work, profile, ...files, prepare };
}

type PrivateRouting = { openCodeLocalRoute(config: Pick<ManagedConfig, 'model' | 'localEndpoint'>): { providerId: string; modelId: string; baseUrl: string; authentication: 'none' } | undefined };

function fixture() {
  const h = testApp(); void h.ctx.rooms.stop();
  // No server is contacted: this is only the persisted Cockpit endpoint declaration used by create/configure admission.
  h.config.local = { ...h.config.local, endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999', healthPath: '/v1/models', startTimeoutSec: 5 }] };
  const managed = h.ctx.agents.managed!;
  const config = (more: Partial<ManagedConfig> = {}): ManagedConfig => ({ model: MODEL, localEndpoint: 'fixture', effort: 'medium', access: 'standard', network: 'on', policy: 'review', role: 'review', approvals: 'ask', trustRuntime: true, ...more });
  const create = (more: Partial<ManagedConfig> = {}) => managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode profile routing fixture', config: config(more) });
  return { h, managed, config, create };
}

describe('OpenCode managed profile and Cockpit routing', () => {
  it('gives distinct managed agents distinct canonical profiles under app data, never a sibling profile alias', () => {
    const data = path.join(tmpDir('aos-opencode-profile-'), 'data'); fs.mkdirSync(data);
    const first = openCodeManagedProfile(data, FIRST_AGENT), second = openCodeManagedProfile(data, SECOND_AGENT);
    expect(first).toMatchObject({ root: path.join(data, 'managed-opencode'), owned: true });
    expect(second).toMatchObject({ root: first.root, owned: true });
    expect(first.path).not.toBe(second.path);
    expect(path.relative(first.root, first.path)).toBe(path.join('profiles', FIRST_AGENT));
    expect(path.relative(first.root, second.path)).toBe(path.join('profiles', SECOND_AGENT));
    expect(fs.realpathSync.native(first.path)).not.toBe(fs.realpathSync.native(second.path));

    const linked = path.join(first.root, 'profiles', SECOND_AGENT);
    fs.rmdirSync(second.path);
    fs.symlinkSync(first.path, linked, 'junction');
    expect(() => openCodeManagedProfile(data, SECOND_AGENT)).toThrow(/private profile is not the direct directory/);
    expect(fs.realpathSync.native(first.path)).toBe(fs.realpathSync.native(linked));
  });

  it('constructs the managed OpenCode environment from its owned profile, not user aliases or credentials', () => {
    const data = path.join(tmpDir('aos-opencode-environment-'), 'data'); fs.mkdirSync(data);
    const profile = openCodeManagedProfile(data, FIRST_AGENT);
    const ambientHome = path.join(data, 'ambient-home'), aliasHome = path.join(data, 'alias-home');
    const env = openCodeManagedEnvironment({
      PATH: 'owned-bin', Path: 'ambient-path-alias', USERPROFILE: ambientHome, UserProfile: aliasHome,
      HOME: ambientHome, APPDATA: path.join(ambientHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(ambientHome, 'AppData', 'Local'),
      OPENAI_API_KEY: 'never-copy', ANTHROPIC_API_KEY: 'never-copy', OPENCODE_API_KEY: 'never-copy', HTTP_PROXY: 'http://remote.invalid:8080', NODE_OPTIONS: '--require ambient',
    }, profile.path, profile.root);
    expect(env).toMatchObject({ PATH: 'owned-bin', HOME: profile.path, USERPROFILE: profile.path, APPDATA: path.join(profile.path, 'appdata'), LOCALAPPDATA: path.join(profile.path, 'localappdata'), TEMP: path.join(profile.path, 'temp'), TMP: path.join(profile.path, 'temp') });
    expect(env).toMatchObject({ OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true' });
    expect(env).not.toHaveProperty('OPENCODE_DISABLE_FILEWATCHER');
    expect(env).not.toHaveProperty('Path'); expect(env).not.toHaveProperty('UserProfile');
    for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENCODE_API_KEY', 'HTTP_PROXY', 'NODE_OPTIONS']) expect(env).not.toHaveProperty(key);
    for (const value of Object.values(env)) {
      expect(value).not.toContain(ambientHome); expect(value).not.toContain(aliasHome);
    }
  });

  it('gives Trusted the owner’s native OpenCode profile paths without inheriting credentials', () => {
    const owner = path.join(tmpDir('aos-opencode-trusted-'), 'owner'), env = openCodeTrustedEnvironment({
      PATH: 'owner-bin', HOME: owner, USERPROFILE: owner, APPDATA: path.join(owner, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(owner, 'AppData', 'Local'),
      XDG_CONFIG_HOME: path.join(owner, '.config'), XDG_DATA_HOME: path.join(owner, '.local', 'share'), XDG_CACHE_HOME: path.join(owner, '.cache'), XDG_STATE_HOME: path.join(owner, '.local', 'state'),
      OPENAI_API_KEY: 'never-copy', OPENCODE_API_KEY: 'never-copy', HTTP_PROXY: 'http://remote.invalid:8080', OPENCODE_CONFIG_CONTENT: 'never-copy',
    });
    expect(env).toMatchObject({ HOME: owner, USERPROFILE: owner, XDG_CONFIG_HOME: path.join(owner, '.config'), OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true' });
    expect(env).not.toHaveProperty('OPENCODE_DISABLE_FILEWATCHER');
    for (const key of ['OPENAI_API_KEY', 'OPENCODE_API_KEY', 'HTTP_PROXY', 'OPENCODE_CONFIG_CONTENT']) expect(env).not.toHaveProperty(key);
  });

  it('refuses an old Trusted private-home marker instead of resuming its bound native session under owner-home semantics', () => {
    const root = tmpDir('aos-opencode-trusted-marker-'), profile = path.join(root, 'profile'), work = path.join(root, 'work');
    fs.mkdirSync(work, { recursive: true }); fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, '.lattice-opencode-profile.json'), JSON.stringify({ version: 2, owner: 'lattice-aspect', mode: 'trusted-native-config', conformance: false }, null, 2) + '\n');
    expect(() => prepareOpenCodePrivateProfile(profile, root, work, undefined, false, true)).toThrow(/private-profile record/);
  });

  it.each(LEGACY_VERSIONS)('retries an interrupted V$version upgrade with Trusted=$trusted without rewriting the native store', ({ trusted, version }) => {
    const f = legacyFixture(trusted, version), oldMarker = fs.readFileSync(f.marker, 'utf8');
    const db = path.join(f.profile.path, 'data', 'opencode', 'opencode.db');
    fs.mkdirSync(path.dirname(db), { recursive: true }); fs.writeFileSync(db, 'native fixture history');
    // A process exit before the rename can leave this temporary file. It is outside OpenCode config discovery.
    fs.writeFileSync(path.join(f.profile.path, '.opencode-profile-write-abandoned.tmp'), '{');
    const rename = fs.renameSync;
    const fault = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === f.marker) throw new Error('interrupted before committing the marker');
      return rename(from, to);
    });
    try { expect(() => f.prepare()).toThrow('interrupted before committing the marker'); } finally { fault.mockRestore(); }
    expect(fs.readFileSync(f.marker, 'utf8')).toBe(oldMarker);
    const upgradedConfig = trusted ? undefined : fs.readFileSync(f.config, 'utf8');
    if (upgradedConfig) expect(JSON.parse(upgradedConfig)).toMatchObject({ agents: { title: { disabled: true } }, providers: { [LEGACY_ROUTE.providerId]: { settings: { baseURL: 'http://127.0.0.1:0/v1' }, models: { [LEGACY_ROUTE.modelId]: {} } } } });
    f.prepare({ ...CHANGED_ROUTE, baseUrl: 'http://127.0.0.1:9002/v1', contextTokens: undefined });
    const upgradedMarker = fs.readFileSync(f.marker, 'utf8');
    expect(JSON.parse(upgradedMarker)).toMatchObject({ version: 5, agentId: FIRST_AGENT, route: { baseUrl: 'http://127.0.0.1/v1' } });
    expect(upgradedMarker).not.toContain('contextTokens');
    f.prepare();
    expect(() => f.prepare({ ...CHANGED_ROUTE, modelId: 'different-model' })).toThrow(/bound to a different OpenCode route/);
    expect(fs.readFileSync(f.marker, 'utf8')).toBe(upgradedMarker);
    expect(fs.readFileSync(db, 'utf8')).toBe('native fixture history');
    if (trusted) expect(fs.existsSync(f.config)).toBe(false);
    else expect(fs.readFileSync(f.config, 'utf8')).toBe(upgradedConfig);
  });

  it('finishes an interrupted first controlled profile only before a native identity exists', () => {
    const root = tmpDir('aos-opencode-new-profile-'), data = path.join(root, 'data'), work = path.join(root, 'work');
    fs.mkdirSync(work); fs.mkdirSync(data);
    const profile = openCodeManagedProfile(data, FIRST_AGENT);
    const marker = path.join(profile.path, '.lattice-opencode-profile.json'), rename = fs.renameSync;
    const prepare = (resuming: boolean) => prepareOpenCodePrivateProfile(profile.path, profile.root, work, CHANGED_ROUTE, false, false, resuming);
    const fault = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === marker) throw new Error('interrupted before committing the marker');
      return rename(from, to);
    });
    try { expect(() => prepare(false)).toThrow('interrupted before committing the marker'); } finally { fault.mockRestore(); }
    expect(fs.existsSync(marker)).toBe(false);
    expect(() => prepare(true)).toThrow(/no verified ownership record/);
    prepare(false);
    expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toMatchObject({ version: 5, agentId: FIRST_AGENT });
  });

  it.each(LEGACY_VERSIONS)('distinguishes a verified V$version route change from altered files with Trusted=$trusted', ({ trusted, version }) => {
    const f = legacyFixture(trusted, version), oldMarker = fs.readFileSync(f.marker, 'utf8');
    for (const route of [{ ...CHANGED_ROUTE, modelId: 'other-model' }, { ...CHANGED_ROUTE, providerId: 'other-provider' }, { ...CHANGED_ROUTE, baseUrl: 'http://localhost:9001/v1' }]) {
      expect(() => f.prepare(route)).toThrow('This agent is bound to a different OpenCode route. Start a fresh agent to use the current selection. Nothing was sent.');
    }
    for (const marker of [oldMarker.replace(FIRST_AGENT, SECOND_AGENT), oldMarker.replace('lattice-aspect', 'other-owner'), oldMarker + '\n']) {
      fs.writeFileSync(f.marker, marker);
      expect(() => f.prepare()).toThrow(/private-profile record/);
      expect(fs.readFileSync(f.marker, 'utf8')).toBe(marker);
    }
    fs.unlinkSync(f.marker);
    expect(() => f.prepare()).toThrow(/no verified ownership record/);
    fs.writeFileSync(f.marker, oldMarker);
    const linked = path.join(f.workspace, 'linked-marker.json'); fs.linkSync(f.marker, linked);
    expect(() => f.prepare()).toThrow(/private-profile record/);
    fs.unlinkSync(linked);
    fs.mkdirSync(path.dirname(f.config), { recursive: true });
    if (!trusted) {
      const config = fs.readFileSync(f.config, 'utf8');
      fs.unlinkSync(f.config);
      expect(() => f.prepare()).toThrow(/permission configuration/);
      fs.writeFileSync(f.config, config.replace('"ask"', '"allow"'));
    } else fs.writeFileSync(f.config, '{}');
    const alteredConfig = fs.readFileSync(f.config, 'utf8');
    expect(() => f.prepare()).toThrow(/permission configuration/);
    expect(() => f.prepare({ ...CHANGED_ROUTE, modelId: 'other-model' })).toThrow(/permission configuration/);
    expect(fs.readFileSync(f.marker, 'utf8')).toBe(oldMarker);
    expect(fs.readFileSync(f.config, 'utf8')).toBe(alteredConfig);
  });

  it('admits a workspace that contains app data only for Trusted, while refusing cwd and profile aliases into private state', () => {
    const f = legacyFixture(true), controlled = legacyFixture(false);
    f.prepare(CHANGED_ROUTE, f.workspace);
    expect(() => controlled.prepare(CHANGED_ROUTE, controlled.workspace)).toThrow(/disjoint folders/);
    const aliases = tmpDir('aos-opencode-aliases-');
    const workspaceAlias = path.join(aliases, 'workspace'); fs.symlinkSync(f.workspace, workspaceAlias, 'junction');
    f.prepare(CHANGED_ROUTE, workspaceAlias);
    const profileChild = path.join(f.profile.path, 'child'); fs.mkdirSync(profileChild);
    const profileAlias = path.join(aliases, 'profile'); fs.symlinkSync(f.profile.path, profileAlias, 'junction');
    for (const cwd of [f.profile.path, profileChild, profileAlias, path.join(profileAlias, 'child')]) {
      expect(() => f.prepare(CHANGED_ROUTE, cwd)).toThrow(/workspace outside the profile/);
    }
    const sibling = path.join(f.profile.root, 'profiles', SECOND_AGENT); fs.symlinkSync(f.profile.path, sibling, 'junction');
    expect(() => prepareOpenCodePrivateProfile(sibling, f.profile.root, f.work, CHANGED_ROUTE, false, true)).toThrow(/direct private profile/);
  });

  it('canonicalizes a current credential-free loopback Cockpit route to /v1, permits an explicit native provider/model with no Cockpit selection, and refuses stale selections', () => {
    const { managed, config, create } = fixture();
    const route = (managed as unknown as PrivateRouting).openCodeLocalRoute(config());
    expect(route).toEqual({ providerId: 'lattice-local-fixture', modelId: 'fixture-model', baseUrl: 'http://127.0.0.1:8999/v1', authentication: 'none' });
    expect(create().config).toMatchObject({ model: MODEL, localEndpoint: 'fixture' });
    expect(() => create({ model: 'lattice-local-stale/fixture-model', localEndpoint: 'stale' })).toThrow(ROUTE_REFUSAL);
    expect(() => create({ localEndpoint: 'other' })).toThrow(ROUTE_REFUSAL);
    expect(() => create({ model: 'native-provider/model', localEndpoint: undefined })).toThrow(/Ask and Within scope require a current credential-free/);
    expect(create({ model: 'native-provider/model', localEndpoint: undefined, approvals: 'trusted' }).config).toMatchObject({ model: 'native-provider/model', localEndpoint: undefined, approvals: 'trusted' });
    expect(() => create({ model: 'native-provider/model', localEndpoint: 'fixture' })).toThrow(ROUTE_REFUSAL);

    const credentialed = fixture();
    credentialed.h.config.local = { ...credentialed.h.config.local, endpoints: [{ id: 'fixture', label: 'Credentialed fixture', baseUrl: 'http://user:secret@127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }] };
    expect(() => credentialed.create()).toThrow(ROUTE_REFUSAL);
  });

  it('lets an unstarted agent choose another current Cockpit model, while stale configured selection is refused', () => {
    const { managed, config, create } = fixture();
    const session = create();
    const changed = managed.configure(session.id, session.configVersion, config({ model: 'lattice-local-fixture/other-model' }), true);
    expect(changed.config).toMatchObject({ model: 'lattice-local-fixture/other-model', localEndpoint: 'fixture' });
    expect(() => managed.configure(session.id, changed.configVersion, config({ model: 'native-provider/model', localEndpoint: 'fixture' }), true)).toThrow(ROUTE_REFUSAL);
  });
});
