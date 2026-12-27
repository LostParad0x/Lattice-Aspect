import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { checkConfig, configFileSchema, KNOWN_KEYS } from '../config/schema.js';
import { readConfigFile } from '../config/file.js';
import { CONFIG_VERSION } from '../config/migrations.js';
import { DEFAULT_LOCAL_ENDPOINTS } from '../local/endpoints.js';
import { tmpDir } from './helpers.js';
import { personalHits } from '../../scripts/check-personal.mjs';

/**
 * data/config.json's schema (upgrade plan 1.10, 2026-11-10; docs/MODULES.md): every shape the service read before the
 * schema existed still loads and means the same; a bad value is said by key and with what was expected, never with the
 * value; a config.json from before versions loads as it did; an install with no file gets none of the first owner's
 * setup.
 */

const ENV = ['AGENTIC_OS_VAULT', 'AGENTIC_OS_OWNER', 'AGENTIC_OS_STRATA_URL', 'AGENTIC_OS_MODULES_OFF', 'AGENTIC_OS_PORT', 'AGENTIC_OS_WORKTREES', 'AGENTIC_OS_ATTACHMENTS', 'AGENTIC_OS_DATA', 'AGENTIC_OS_BACKUPS', 'AGENTIC_OS_TEMP', 'AGENTIC_OS_ORCHESTRATION', 'AGENTIC_OS_ACTIVITY'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let warned: string[] = [];
beforeEach(() => {
  for (const k of ENV) delete process.env[k];
  warned = [];
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warned.push(args.map(String).join(' ')); });
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  vi.restoreAllMocks();
});

/** A data folder holding this config.json, written as given. */
function dataWith(config: unknown): { dir: string; file: string; text: string } {
  const dir = tmpDir('aos-config-'), file = path.join(dir, 'config.json'), text = typeof config === 'string' ? config : JSON.stringify(config, null, 2);
  fs.writeFileSync(file, text);
  return { dir, file, text };
}

/** Every setting the service read from the file before the schema existed, each with a value of the kind it took. */
function everySetting(root: string) {
  const vault = path.join(root, 'vault');
  fs.mkdirSync(vault, { recursive: true });
  return {
    vaultPath: vault, ownerName: ' Sam ', remoteAgents: true, roots: [path.join(root, 'extra')], port: 4899,
    memory: { scratchVaultDir: path.join(root, 'scratch'), canonicalWritesEnabled: true },
    providers: {
      claudeBinary: 'claude-x', codexBinary: 'codex-x', antigravityBinary: 'agy-x', grokBinary: 'C:\\Tools\\grok.exe', cursorBinary: 'C:\\Tools\\cursor-agent.exe', hermesBinary: 'C:\\Tools\\hermes.exe',
      allowManagedSessions: false, claudeManagedAuth: 'provider-approved',
      claudeManagedRoute: { apiProvider: 'firstParty', credential: 'subscription-oauth', subscriptionType: 'Claude Max' },
      claudeProfile: { home: 'C:\\P\\home', userHome: 'C:\\P\\user', tempDir: 'C:\\P\\tmp', executableSha256: 'a'.repeat(64) },
      codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' }, codexAccountUsage: true,
      codexTrial: { home: 'C:\\T\\home', workDir: 'C:\\T\\work', executableSha256: 'b'.repeat(64), windowsSandbox: 'unelevated' },
    },
    graphify: { binary: 'graphify-x' }, orchestration: { enabled: false }, activity: { enabled: false, retentionHours: 48 },
    teams: { worktreeRoot: path.join(root, 'worktrees') }, attachments: { root: path.join(root, 'attachments') },
    local: { keyEnv: 'MY_KEY', hermesModelUrl: 'http://192.168.1.50:8080', endpoints: [{ id: 'mine', label: 'Mine', baseUrl: 'http://127.0.0.1:9100/v1', healthPath: '/health', startTimeoutSec: 30 }] },
    jobs: { summaries: 'local' },
    news: { enabled: true, refreshMinutes: 120, feeds: [{ name: 'One', url: 'https://example.com/feed.xml' }] },
  };
}

describe('the schema: what data/config.json may hold', () => {
  it('takes every setting the service read before the schema existed, and they mean what they meant', () => {
    const root = tmpDir('aos-config-'), all = everySetting(root), { dir } = dataWith(all);
    expect(checkConfig(all).problems).toEqual([]);
    const c = loadConfig({ dataDir: dir, repoRoot: root });
    expect(warned).toEqual([]);
    expect(c.configFile).toEqual({ exists: true, version: 0, problems: [] });
    expect(c).toMatchObject({
      vaultPath: path.resolve(all.vaultPath), ownerName: 'Sam', remoteAgents: true, port: 4899, remotePort: 4901,
      // canonical writes stay off whatever the file says
      memory: { scratchVaultDir: all.memory.scratchVaultDir, canonicalWritesEnabled: false },
      providers: { ...all.providers },
      graphify: { binary: 'graphify-x' }, orchestration: { enabled: false }, activity: { enabled: false, retentionHours: 48 },
      teams: { worktreeRoot: all.teams.worktreeRoot }, attachments: { root: all.attachments.root },
      local: { strataUrl: 'http://127.0.0.1:9100', keyEnv: 'MY_KEY', configured: true, hermesModelUrl: 'http://192.168.1.50:8080', endpoints: [{ id: 'mine', label: 'Mine', baseUrl: 'http://127.0.0.1:9100/v1' }] },
      jobs: { summaries: 'local' },
      news: { enabled: true, refreshMinutes: 120, feeds: [{ name: 'One', url: 'https://example.com/feed.xml' }] },
    });
    expect(c.roots).toEqual(expect.arrayContaining([path.resolve(all.roots[0]!), path.resolve(all.vaultPath), dir]));
  });

  it('takes the port and the retention as a number or as digits in text, as Number() always did', () => {
    const { dir } = dataWith({ port: '4898', activity: { retentionHours: '36' } });
    const c = loadConfig({ dataDir: dir });
    expect([c.port, c.activity.retentionHours, c.configFile?.problems]).toEqual([4898, 36, []]);
  });

  it('knows every top-level key the loader reads, and says so for one it does not', () => {
    expect([...KNOWN_KEYS].sort()).toEqual(['activity', 'attachments', 'compute', 'configVersion', 'graphify', 'issues', 'jobs', 'local', 'memory', 'modules', 'news', 'orchestration', 'ownerName', 'paths', 'port', 'providers', 'releaseUpdateChecks', 'remoteAgents', 'roots', 'teams', 'usage', 'vault', 'vaultLayout', 'vaultPath']);
    expect(checkConfig({ releaseUpdateChecks: false })).toMatchObject({ config: { releaseUpdateChecks: false }, problems: [] });
    expect(checkConfig({ releaseUpdateChecks: 'false' }).problems).toHaveLength(1);
    const checked = checkConfig({ ownerName: 'Sam', vaultpath: 'C:\\Vault' });
    expect(checked.config).toMatchObject({ ownerName: 'Sam' });
    expect(checked.problems).toEqual(['"vaultpath" is not a setting this version reads; it is ignored.']);
  });

  it('the issues drop folder\'s switch (2026-11-20): optional, on unless false, a wrong value said and read as on, no new version', () => {
    expect(checkConfig({ issues: { dropFolder: false } })).toEqual({ config: { issues: { dropFolder: false } }, problems: [] });
    expect(checkConfig({ issues: { dropFolder: 'off' } })).toEqual({ config: { issues: {} }, problems: ['"issues.dropFolder" must be true or false; it was left out.'] });
    expect(checkConfig({ issues: 'off' }).problems).toEqual(['"issues" must be a section, such as { "dropFolder": true }; it was left out.']);
    // no file, a file without the key (any version, the owner's version 0 one included), a wrong value: on, as the owner chose
    expect(loadConfig({ dataDir: tmpDir('aos-config-') }).issues).toEqual({ dropFolder: true });
    expect(loadConfig({ dataDir: dataWith({ ownerName: 'Sam' }).dir }).issues).toEqual({ dropFolder: true });
    expect(loadConfig({ dataDir: dataWith({ configVersion: 1, issues: { dropFolder: 'no' } }).dir }).issues).toEqual({ dropFolder: true });
    expect(loadConfig({ dataDir: dataWith({ configVersion: 1, issues: { dropFolder: false } }).dir }).issues).toEqual({ dropFolder: false });
    // an existing file means the same afterwards (no key reads as on), so no migration step and no new version (docs/MODULES.md)
    expect(CONFIG_VERSION).toBe(1);
    warned.length = 0;
  });

  it('optional compute driver settings (WP-7 / R14 / C3R): v1 compatible default false, round-trip parsing/saving, validates without echoing values, no new version', () => {
    // Existing v1 config WITHOUT new C3R fields loads cleanly with acknowledgeNoGcpHardDollarCap defaulting to false.
    const legacyV1 = {
      configVersion: 1,
      compute: {
        docker: {
          enabled: true,
          localDaemonEndpoint: 'npipe:////./pipe/docker_engine',
          defaultImageDigest: 'ghcr.io/lattice-aspect/minimal@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          maxTtlSeconds: 300,
        },
        gcp: {
          enabled: true,
          projectId: 'lattice-val-01',
          zone: 'us-central1-a',
          defaultMachineType: 'e2-micro',
          accessTokenEnv: 'LATTICE_GCP_ACCESS_TOKEN',
          workloadChannel: { loopbackPort: 18443, bearerTokenEnv: 'LATTICE_GCP_CHANNEL_TOKEN' },
          maxTtlSeconds: 300,
        },
      },
    };
    expect(checkConfig(legacyV1).problems).toEqual([]);
    const loadedLegacy = loadConfig({ dataDir: dataWith(legacyV1).dir });
    expect(loadedLegacy.compute).toEqual({
      docker: legacyV1.compute.docker,
      gcp: {
        ...legacyV1.compute.gcp,
        acknowledgeNoGcpHardDollarCap: false,
      },
    });
    expect(loadedLegacy.compute?.gcp?.acknowledgeNoGcpHardDollarCap).toBe(false);

    // Full C3R compute config round-trips cleanly through JSON serialization and loadConfig.
    const fullV1 = {
      configVersion: 1,
      compute: {
        docker: {
          enabled: true,
          cpuLimit: '1',
          memoryLimit: '512m',
          localDaemonEndpoint: 'npipe:////./pipe/docker_engine',
          defaultImageDigest: 'ghcr.io/lattice-aspect/minimal@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          allowedImages: [
            'ghcr.io/lattice-aspect/minimal@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            'ghcr.io/lattice-aspect/alt@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
          ],
          maxTtlSeconds: 300,
        },
        gcp: {
          enabled: true,
          projectId: 'lattice-val-01',
          zone: 'us-central1-a',
          defaultMachineType: 'e2-micro',
          allowedMachineTypes: ['e2-micro', 'e2-small'],
          accessTokenEnv: 'LATTICE_GCP_ACCESS_TOKEN',
          acknowledgeNoGcpHardDollarCap: true,
          maxValidationBudgetUsd: 0.75,
          workloadChannel: { loopbackPort: 18443, bearerTokenEnv: 'LATTICE_GCP_CHANNEL_TOKEN' },
          maxTtlSeconds: 300,
        },
      },
    };
    expect(checkConfig(fullV1).problems).toEqual([]);
    for (const invalid of [{ cpuLimit: 1 }, { memoryLimit: 'none' }, { cpuLimit: '0' }, { memoryLimit: '' }]) {
      const failed = checkConfig({ compute: { docker: { ...fullV1.compute.docker, ...invalid } } });
      expect(failed.config.compute?.docker?.enabled).not.toBe(true);
      expect(failed.problems).toContain('Local Docker compute is off until its resource limits are valid.');
    }
    const fullDir = dataWith(fullV1).dir;
    const loadedFull = loadConfig({ dataDir: fullDir });
    expect(loadedFull.compute).toEqual(fullV1.compute);
    const savedBackDir = dataWith({ configVersion: 1, compute: loadedFull.compute }).dir;
    expect(loadConfig({ dataDir: savedBackDir }).compute).toEqual(fullV1.compute);

    expect(loadConfig({ dataDir: tmpDir('aos-config-') }).compute).toBeUndefined();
    const badSecret = 'SHOULD-NOT-ECHO-COMPUTE-SECRET-999';
    const checkedBad = checkConfig({
      compute: {
        docker: { enabled: badSecret, allowedImages: [42] },
        gcp: {
          acknowledgeNoGcpHardDollarCap: badSecret,
          maxValidationBudgetUsd: -1,
          allowedMachineTypes: [false],
          workloadChannel: { loopbackPort: badSecret },
        },
      },
    });
    expect([...checkedBad.problems].sort()).toEqual([
      '"compute.docker.allowedImages.0" must be an immutable digest-pinned image reference (<repo>@sha256:<64-hex>), as text; it was left out.',
      '"compute.docker.enabled" must be true or false; it was left out.',
      '"compute.gcp.acknowledgeNoGcpHardDollarCap" must be true or false; it was left out.',
      '"compute.gcp.allowedMachineTypes.0" must be a Google Cloud machine type, such as "e2-micro"; it was left out.',
      '"compute.gcp.maxValidationBudgetUsd" must be a positive USD budget ceiling, such as 1.0; it was left out.',
      '"compute.gcp.workloadChannel.loopbackPort" must be a loopback port number, 1 to 65535; it was left out.',
    ]);
    expect(checkedBad.problems.join('\n')).not.toContain(badSecret);
    expect(CONFIG_VERSION).toBe(1);
    warned.length = 0;
  });

  it('says each bad value by its key and what was expected, leaves that key out and keeps the rest', () => {
    const bad = {
      ownerName: 'Sam', vaultPath: 42, remoteAgents: 'yes', roots: ['C:\\ok', 7, 'C:\\also-ok', null], port: 'four thousand',
      providers: { claudeBinary: ['claude'], codexBinary: 'codex-x', claudeManagedAuth: 'yes please', claudeManagedRoute: 'firstParty', allowManagedSessions: 'no' },
      activity: { enabled: 'off', retentionHours: 'a day' }, orchestration: 'off', jobs: { summaries: 'gpt' }, teams: { worktreeRoot: false },
      local: { strataUrl: 8081, keyEnv: { name: 'X' } }, paths: { backups: 'backups', temp: 9 }, configVersion: 'one',
    };
    const { config, problems } = checkConfig(bad);
    expect(config).toEqual({ ownerName: 'Sam', roots: ['C:\\ok', 'C:\\also-ok'], providers: { codexBinary: 'codex-x' }, activity: {}, jobs: {}, teams: {}, local: {}, paths: {} });
    expect([...problems].sort()).toEqual([
      '"activity.enabled" must be true or false; it was left out.',
      '"activity.retentionHours" must be a number of hours, 1 to 168; it was left out.',
      `"configVersion" must be a whole number from 0 up (this build writes ${CONFIG_VERSION}); it was left out.`,
      '"jobs.summaries" must be either "claude" or "local"; it was left out.',
      '"local.keyEnv" must be the name of an environment variable, as text; it was left out.',
      '"local.strataUrl" must be the address of a model server on this PC, such as "http://127.0.0.1:8081"; it was left out.',
      '"orchestration" must be a section, such as { "enabled": false }; it was left out.',
      '"paths.backups" must be the full path of a folder (starting at a drive or at /); it was left out.',
      '"paths.temp" must be the full path of a folder (starting at a drive or at /); it was left out.',
      '"port" must be a port number, such as 4871; it was left out.',
      '"providers.allowManagedSessions" must be true or false; it was left out.',
      '"providers.claudeBinary" must be a program name or its full path, as text; it was left out.',
      '"providers.claudeManagedAuth" must be one of "blocked", "api-key-approved" or "provider-approved"; it was left out.',
      '"providers.claudeManagedRoute" must be a section describing the route, not text or a list; it was left out.',
      '"remoteAgents" must be true or false; it was left out.',
      '"roots.1" must be a folder path, as text; it was left out.',
      '"roots.3" must be a folder path, as text; it was left out.',
      '"teams.worktreeRoot" must be a folder path, as text; it was left out.',
      '"vaultPath" must be the path of your vault folder, as text; it was left out.',
    ]);
    // the service reads what is left exactly as if the bad keys had never been written
    const { dir } = dataWith(bad);
    const c = loadConfig({ dataDir: dir });
    expect(c).toMatchObject({ ownerName: 'Sam', vaultPath: null, remoteAgents: false, port: 4871, providers: { claudeBinary: 'claude', codexBinary: 'codex-x', claudeManagedAuth: 'blocked', allowManagedSessions: true }, activity: { enabled: true, retentionHours: 24 }, orchestration: { enabled: true }, jobs: { summaries: 'claude' } });
    expect(c.configFile?.problems).toHaveLength(problems.length);
    expect(warned).toHaveLength(problems.length);
  });

  it('never repeats a value from the file in a message, whatever was pasted where', () => {
    const secret = 'PASTED-VALUE-THAT-MUST-NOT-BE-REPEATED-0123456789';
    const { problems } = checkConfig({ remoteAgents: secret, port: secret, providers: { claudeManagedAuth: secret, allowManagedSessions: secret, claudeManagedRoute: secret }, paths: { backups: secret }, roots: [{ token: secret }], modules: secret, jobs: { summaries: secret } });
    expect(problems.length).toBeGreaterThanOrEqual(7);
    expect(problems.join('\n')).not.toContain('MUST-NOT-BE-REPEATED');
    const { dir } = dataWith({ remoteAgents: secret, modules: { news: secret }, local: { endpoints: secret }, news: { enabled: secret } });
    const c = loadConfig({ dataDir: dir });
    expect(c.configFile!.problems.length).toBeGreaterThanOrEqual(3);
    expect([...c.configFile!.problems, ...warned].join('\n')).not.toContain('MUST-NOT-BE-REPEATED');
  });

  it('a file that is not JSON reads as empty and is said without quoting it', () => {
    const { dir } = dataWith('{ "ownerName": "Sam",\n  "providers": { "claudeBinary": PASTED-VALUE-THAT-MUST-NOT-BE-REPEATED }\n}');
    const read = readConfigFile(dir);
    expect(read).toMatchObject({ exists: true, config: {}, v0: false });
    expect(read.problems).toHaveLength(1);
    expect(read.problems[0]).toMatch(/^data\/config\.json is not valid JSON( \((line \d+, column \d+|character \d+)\))?, so every setting reads as not set\. Fix the file, or remove it\.$/);
    expect(read.problems[0]).not.toMatch(/MUST-NOT-BE-REPEATED|PASTED|Sam/);
    const c = loadConfig({ dataDir: dir });
    expect([c.ownerName, c.providers.claudeBinary, c.local?.endpoints]).toEqual([null, 'claude', []]);
    for (const other of ['[1, 2]', '"text"', 'null']) expect(readConfigFile(dataWith(other).dir).problems).toEqual(['data/config.json must hold one JSON object ({ ... }) of settings; it was read as empty.']);
  });

  it('reads a file saved with a byte-order mark, as Windows PowerShell writes UTF-8', () => {
    const { dir } = dataWith(`${String.fromCharCode(0xfeff)}{ "ownerName": "Sam" }`);
    expect(readConfigFile(dir)).toMatchObject({ exists: true, version: 0, problems: [], config: { ownerName: 'Sam' } });
  });

  it('the schema itself refuses what the checker reports (one bad key fails the whole parse)', () => {
    expect(configFileSchema.safeParse({ ownerName: 'Sam' }).success).toBe(true);
    expect(configFileSchema.safeParse({ ownerName: 5 }).success).toBe(false);
  });
});

describe('a config.json from before versions (version 0)', () => {
  /** The shape of the first owner's own file on 2026-11-10 (its keys, with stand-in values). */
  const ownerShape = (vault: string) => ({
    providers: { claudeManagedAuth: 'provider-approved', claudeManagedRoute: { apiProvider: 'firstParty', credential: 'subscription-oauth', subscriptionType: 'Claude Max' }, codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' } },
    vaultPath: vault, ownerName: 'Sam', remoteAgents: true, news: { enabled: true },
  });

  it('loads as it always did, with the two model servers it was written against, and the file is not touched', () => {
    const root = tmpDir('aos-config-'), vault = path.join(root, 'vault');
    fs.mkdirSync(vault);
    const { dir, file, text } = dataWith(ownerShape(vault));
    // his data folder holds the app's state beside the file: an install from before versions (config/origin.ts)
    fs.writeFileSync(path.join(dir, 'workspace.json'), '{}');
    const before = fs.statSync(file).mtimeMs;
    const c = loadConfig({ dataDir: dir });
    expect(c.configFile).toEqual({ exists: true, version: 0, problems: [] });
    expect(warned).toEqual([]);
    expect(c).toMatchObject({ vaultPath: path.resolve(vault), ownerName: 'Sam', remoteAgents: true, news: { enabled: true }, providers: { claudeManagedAuth: 'provider-approved', claudeManagedRoute: { apiProvider: 'firstParty', credential: 'subscription-oauth', subscriptionType: 'Claude Max' }, codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' } } });
    // what version 0 implied for a file that names no local server: the two it was written against, launchers and all
    expect(c.local).toMatchObject({ strataUrl: 'http://127.0.0.1:8081', configured: false });
    expect(c.local?.endpoints?.map((e) => [e.id, e.baseUrl, e.launcher?.command, e.startTimeoutSec])).toEqual([
      ['strata-flash-next', 'http://127.0.0.1:8081/v1', 'powershell.exe', 300],
      ['qwen-27b-dflash', 'http://127.0.0.1:8080/v1', expect.stringMatching(/\\Programs\\DockerDesktop\\resources\\bin\\docker\.exe$/), 1200],
    ]);
    // every module on, since the file says nothing about them, but Voice talk and Shared projects, each off until it is
    // turned on (optIn)
    expect(Object.entries(c.modules!).filter(([, on]) => !on).map(([id]) => id)).toEqual(['voice-talk', 'collaboration']);
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    expect(fs.statSync(file).mtimeMs).toBe(before);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('config.json'))).toEqual(['config.json']);
  });

  it('an address named for the run still wins over those two, so a stand-in is never handed the real launchers', () => {
    const { dir } = dataWith({ ownerName: 'Sam' });
    process.env.AGENTIC_OS_STRATA_URL = 'http://127.0.0.1:4932';
    expect(loadConfig({ dataDir: dir }).local).toMatchObject({ strataUrl: 'http://127.0.0.1:4932', configured: true, endpoints: [{ id: 'strata', label: 'Strata', baseUrl: 'http://127.0.0.1:4932', healthPath: '/v1/models', startTimeoutSec: 300 }] });
    expect(loadConfig({ dataDir: dir, local: { strataUrl: 'http://127.0.0.1:9', keyEnv: 'X' } }).local?.endpoints).toEqual([{ id: 'strata', label: 'Strata', baseUrl: 'http://127.0.0.1:9', healthPath: '/v1/models', startTimeoutSec: 300 }]);
  });

  it('the same file written by hand into a new install\'s folder names no model server and leaves the Remote door off (2026-11-26)', () => {
    const { dir } = dataWith(ownerShape(tmpDir('aos-config-vault-')));
    const defaults = process.env.AGENTIC_OS_MODULE_DEFAULTS;
    delete process.env.AGENTIC_OS_MODULE_DEFAULTS; // the suite starts new installs with every module on; a real install does not
    let c: ReturnType<typeof loadConfig>;
    try { c = loadConfig({ dataDir: dir }); } finally { if (defaults !== undefined) process.env.AGENTIC_OS_MODULE_DEFAULTS = defaults; }
    expect(c.local).toMatchObject({ endpoints: [], configured: false });
    expect(c.modules).toMatchObject({ remote: false, 'mcp-gateway': false });
  });

  it('with a version, the same file names no model server: the two are a reading of version 0, not a default', () => {
    const { dir } = dataWith({ configVersion: 1, ownerName: 'Sam' });
    const c = loadConfig({ dataDir: dir });
    expect(c.configFile).toEqual({ exists: true, version: 1, problems: [] });
    expect(c.local).toMatchObject({ endpoints: [], configured: false });
    expect(c.local?.endpointProblems).toBeUndefined();
  });
});

describe('an install with no config.json', () => {
  it('has none of the first owner\'s setup: no vault, no name, no crew, no model server, no path on his drives', () => {
    expect(DEFAULT_LOCAL_ENDPOINTS).toEqual([]);
    const root = tmpDir('aos-config-'), dir = path.join(root, 'data');
    const c = loadConfig({ dataDir: dir, repoRoot: root });
    expect(c.configFile).toEqual({ exists: false, version: CONFIG_VERSION, problems: [] });
    expect(c).toMatchObject({ vaultPath: null, ownerName: null, remoteAgents: false, local: { endpoints: [], configured: false }, news: { enabled: false }, jobs: { summaries: 'claude' } });
    expect(Object.values(c.modules!).every(Boolean)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'config.json'))).toBe(false);
    // nothing the configuration holds names his drives, his profile, his vault or his servers. This PC's own home
    // folder is in the per-user defaults, as it should be; it is taken out before looking, since on his PC it is his. So is
    // the folder this checkout runs from, which the backups default is named after (lib/user-paths.ts defaultBackupsRoot):
    // in his main checkout that default is the very folder the list below names (cross-check of 2026-11-20, D1)
    const quoted = (p: string) => JSON.stringify(p).slice(1, -1);
    const text = JSON.stringify(c).split(quoted(c.appRoot)).join('<app>').split(quoted(os.homedir())).join('<home>');
    for (const personal of ['F:\\\\', 'Local AI', 'Robin', 'qwen38', 'start-strata', 'C:\\\\Dev\\\\Agentic-OS-Backups']) expect(text, personal).not.toContain(personal);
    // and no value of the kinds the repository's own check refuses (scripts/check-personal.mjs: a profile path with a real
    // user name, a tailnet, a login, a mailbox, a home-network address), named by kind rather than by anyone's value
    expect(personalHits(text)).toEqual([]);
  });

  it('a file whose list of model servers has no usable entry gets none, and is told so', () => {
    const { dir } = dataWith({ configVersion: 1, local: { endpoints: [{ id: 'x' }] } });
    const c = loadConfig({ dataDir: dir });
    expect(c.local?.endpoints).toEqual([]);
    expect(c.local?.endpointProblems?.at(-1)).toBe('No usable entry in "local.endpoints", so no local model server is set up.');
    expect(c.configFile?.problems).toEqual(c.local?.endpointProblems);
  });
});
