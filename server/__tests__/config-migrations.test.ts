import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_MIGRATIONS, CONFIG_VERSION, ConfigVersionError, configVersionOf, migrateConfig, type ConfigMigration } from '../config/migrations.js';
import { readConfigFile, upgradeConfigFile } from '../config/file.js';
import { loadConfig } from '../config.js';
import { tmpDir } from './helpers.js';

/**
 * data/config.json's version and migrations (upgrade plan 1.10, 2026-11-10; docs/MODULES.md): steps run one version at
 * a time and in order, running them again changes nothing, the file on disk is rewritten only when a step changed
 * something in it, and the file it replaces is kept beside it.
 */

/** A longer chain than this build has, to show the order: 1 to 2 renames a key, 2 to 3 adds one that depends on it. */
const TRAIL: ConfigMigration[] = [
  ...CONFIG_MIGRATIONS,
  { from: 1, to: 2, name: 'ownerName becomes owner.name', migrate: (c) => { const { ownerName, ...rest } = c; return ownerName === undefined ? rest : { ...rest, owner: { name: ownerName } }; } },
  { from: 2, to: 3, name: 'owner.greeting', migrate: (c) => (c.owner ? { ...c, owner: { ...(c.owner as object), greeting: `Hello, ${(c.owner as { name: string }).name}` } } : c) },
];
const NOW = () => new Date('2026-11-10T15:30:00Z');
const saved = process.env.AGENTIC_OS_STRATA_URL;
beforeEach(() => {
  delete process.env.AGENTIC_OS_STRATA_URL;
  // the loader says each problem once at start; these tests read them from what it returns
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  if (saved === undefined) delete process.env.AGENTIC_OS_STRATA_URL; else process.env.AGENTIC_OS_STRATA_URL = saved;
  vi.restoreAllMocks();
});

function dataWith(config: unknown): { dir: string; file: string; text: string } {
  const dir = tmpDir('aos-migrate-'), file = path.join(dir, 'config.json'), text = JSON.stringify(config, null, 2);
  fs.writeFileSync(file, text);
  return { dir, file, text };
}
const backups = (dir: string) => fs.readdirSync(dir).filter((f) => f.endsWith('.bak')).sort();
/** The owner's earlier install: his config.json beside the state the app wrote into the folder over months of runs. */
function ownersEarlierInstall(config: unknown): { dir: string; file: string; text: string } {
  const d = dataWith(config);
  fs.writeFileSync(path.join(d.dir, 'workspace.json'), '{}');
  return d;
}

describe('the version a config.json declares', () => {
  it('is 0 with no "configVersion", the number when there is one, and refused when it is anything else', () => {
    expect(configVersionOf({ ownerName: 'Sam' })).toBe(0);
    expect(configVersionOf({ configVersion: 0 })).toBe(0);
    expect(configVersionOf({ configVersion: 3 })).toBe(3);
    for (const bad of ['1', 1.5, -1, null, true, {}]) expect(() => configVersionOf({ configVersion: bad }), String(bad)).toThrow(/"configVersion" must be a whole number from 0 up/);
  });

  it('this build\'s chain reaches its own version with no gap, one version at a time', () => {
    expect(CONFIG_VERSION).toBe(1);
    expect(CONFIG_MIGRATIONS.map((m) => [m.from, m.to])).toEqual(Array.from({ length: CONFIG_VERSION }, (_, i) => [i, i + 1]));
  });
});

describe('migrating in memory', () => {
  it('runs every step from the file\'s version up, in order, and stamps the version', () => {
    const r = migrateConfig({ ownerName: 'Sam', port: 4871 }, TRAIL, 3);
    expect(r.config).toEqual({ port: 4871, owner: { name: 'Sam', greeting: 'Hello, Sam' }, configVersion: 3 });
    expect(r).toMatchObject({ from: 0, to: 3, changed: true });
    expect(r.steps).toEqual([{ from: 0, to: 1, name: 'version stamp', changed: false }, { from: 1, to: 2, name: 'ownerName becomes owner.name', changed: true }, { from: 2, to: 3, name: 'owner.greeting', changed: true }]);
    // a file already part of the way starts where it is: the step before it is not run again
    expect(migrateConfig({ configVersion: 2, owner: { name: 'Ada' } }, TRAIL, 3)).toMatchObject({ from: 2, steps: [{ from: 2, to: 3 }], config: { owner: { name: 'Ada', greeting: 'Hello, Ada' }, configVersion: 3 } });
  });

  it('is idempotent: a config already at the version comes back as it is, with no steps', () => {
    const once = migrateConfig({ ownerName: 'Sam' }, TRAIL, 3), twice = migrateConfig(once.config, TRAIL, 3);
    expect(twice).toEqual({ config: once.config, from: 3, to: 3, steps: [], changed: false });
    expect(migrateConfig(twice.config, TRAIL, 3).config).toEqual(once.config);
  });

  it('never changes what it was given', () => {
    const raw = { ownerName: 'Sam', providers: { claudeBinary: 'claude' } }, copy = structuredClone(raw);
    migrateConfig(raw, TRAIL, 3);
    expect(raw).toEqual(copy);
  });

  it('this build\'s own step from 0 adds the version and nothing else', () => {
    const raw = { vaultPath: 'C:\\Vault', ownerName: 'Sam', news: { enabled: true } };
    expect(migrateConfig(raw)).toEqual({ config: { ...raw, configVersion: 1 }, from: 0, to: 1, steps: [{ from: 0, to: 1, name: 'version stamp', changed: false }], changed: false });
  });

  it('refuses a file from a newer build, and a chain with a step missing', () => {
    expect(() => migrateConfig({ configVersion: 9 })).toThrow(ConfigVersionError);
    expect(() => migrateConfig({ configVersion: 9 })).toThrow(/written by a newer Lattice Aspect \("configVersion": 9; this build reads up to 1\)/);
    expect(() => migrateConfig({ ownerName: 'Sam' }, [TRAIL[0]!, TRAIL[2]!], 3)).toThrow('There is no migration from config version 1 to 2.');
  });
});

describe('reading the file', () => {
  it('a file with no version is read at this build\'s version in memory and is not written', () => {
    const { dir, file, text } = dataWith({ ownerName: 'Sam', providers: { claudeBinary: 'claude-x' } });
    const read = readConfigFile(dir);
    expect(read).toMatchObject({ exists: true, version: 0, v0: true, problems: [], config: { ownerName: 'Sam', providers: { claudeBinary: 'claude-x' }, configVersion: 1 } });
    expect(read.migration).toMatchObject({ from: 0, to: 1, changed: false });
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
  });

  it('no file is this build\'s version with nothing in it', () => {
    expect(readConfigFile(tmpDir('aos-migrate-'))).toMatchObject({ exists: false, version: CONFIG_VERSION, v0: false, config: {}, problems: [] });
  });

  it('a file from a newer build is read as it is and said so; its unknown settings are ignored, not refused', () => {
    const { dir, file, text } = dataWith({ configVersion: 7, ownerName: 'Sam', somethingNew: { a: 1 } });
    const read = readConfigFile(dir);
    expect(read).toMatchObject({ version: 7, v0: false, config: { ownerName: 'Sam' } });
    expect(read.problems).toEqual([
      'This config.json was written by a newer Lattice Aspect ("configVersion": 7; this build reads up to 1). It is read as it is: settings this build does not know are ignored, and this build never rewrites it.',
      '"somethingNew" is not a setting this version reads; it is ignored.',
    ]);
    expect(loadConfig({ dataDir: dir }).ownerName).toBe('Sam');
    expect(upgradeConfigFile(dir)).toMatchObject({ upgraded: false });
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
  });

  it('an older file read through a longer chain is understood without being written', () => {
    const { dir, file, text } = dataWith({ configVersion: 1, ownerName: 'Sam' });
    const read = readConfigFile(dir, TRAIL, 3);
    expect(read.migration?.config).toEqual({ owner: { name: 'Sam', greeting: 'Hello, Sam' }, configVersion: 3 });
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
  });
});

describe('upgrading the file on disk', () => {
  it('leaves a file alone when no step changes anything in it: every config.json from before versions, today', () => {
    const { dir, file, text } = dataWith({ vaultPath: 'C:\\Vault', ownerName: 'Sam', remoteAgents: true, news: { enabled: true } });
    const before = fs.statSync(file).mtimeMs;
    expect(upgradeConfigFile(dir, { now: NOW })).toEqual({ upgraded: false, from: 0, to: 1, steps: [{ from: 0, to: 1, name: 'version stamp', changed: false }], reason: 'No step changes anything in it, so the file is left as it is and read at this version in memory.' });
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    expect(fs.statSync(file).mtimeMs).toBe(before);
    expect(backups(dir)).toEqual([]);
  });

  it('rewrites a file when a step changed something, keeping the file it replaced beside it, byte for byte', () => {
    const { dir, file, text } = dataWith({ configVersion: 1, ownerName: 'Sam', port: 4871 });
    const done = upgradeConfigFile(dir, { chain: TRAIL, target: 3, now: NOW });
    expect(done).toMatchObject({ upgraded: true, from: 1, to: 3, steps: [{ from: 1, to: 2, changed: true }, { from: 2, to: 3, changed: true }] });
    expect(path.basename(done.backup!)).toBe('config.json.v1-20261110-153000.bak');
    expect(fs.readFileSync(done.backup!, 'utf8')).toBe(text);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ port: 4871, owner: { name: 'Sam', greeting: 'Hello, Sam' }, configVersion: 3 });
    // nothing else is left behind: no temporary file
    expect(fs.readdirSync(dir).sort()).toEqual(['config.json', 'config.json.v1-20261110-153000.bak']);
  });

  it('is idempotent on disk: a second run finds the file at the version, writes nothing and makes no second backup', () => {
    const { dir, file } = dataWith({ configVersion: 1, ownerName: 'Sam' });
    upgradeConfigFile(dir, { chain: TRAIL, target: 3, now: NOW });
    const after = fs.readFileSync(file, 'utf8'), stamp = fs.statSync(file).mtimeMs;
    expect(upgradeConfigFile(dir, { chain: TRAIL, target: 3, now: NOW })).toEqual({ upgraded: false, from: 3, to: 3, steps: [], reason: 'It is already at this version.' });
    expect(fs.readFileSync(file, 'utf8')).toBe(after);
    expect(fs.statSync(file).mtimeMs).toBe(stamp);
    expect(backups(dir)).toEqual(['config.json.v1-20261110-153000.bak']);
  });

  it('never writes over an earlier backup', () => {
    const { dir, file } = dataWith({ configVersion: 1, ownerName: 'Sam' });
    fs.writeFileSync(`${file}.v1-20261110-153000.bak`, 'an earlier backup');
    const done = upgradeConfigFile(dir, { chain: TRAIL, target: 3, now: NOW });
    expect(path.basename(done.backup!)).toBe('config.json.v1-20261110-153000-2.bak');
    expect(fs.readFileSync(`${file}.v1-20261110-153000.bak`, 'utf8')).toBe('an earlier backup');
  });

  it('a version 0 file that a later step rewrites first says what version 0 implied, so it still means the same', () => {
    // the two model servers a file from before versions was read with are written into it, where it relied on them
    const implied = ownersEarlierInstall({ ownerName: 'Sam' });
    upgradeConfigFile(implied.dir, { chain: TRAIL, target: 3, now: NOW });
    const written = JSON.parse(fs.readFileSync(implied.file, 'utf8'));
    expect(written).toMatchObject({ configVersion: 3, owner: { name: 'Sam' } });
    expect(written.local.endpoints.map((e: { id: string }) => e.id)).toEqual(['strata-flash-next', 'qwen-27b-dflash']);
    // and the app then reads the same servers from the file as it read for the unversioned one
    const fresh = ownersEarlierInstall({ ownerName: 'Sam' });
    expect(readConfigFile(implied.dir, TRAIL, 3).config.local).toEqual({ endpoints: loadConfig({ dataDir: fresh.dir }).local!.endpoints });
    // anyone else's version 0 file (a folder holding only the file) is rewritten with nothing it never implied
    const newcomer = dataWith({ ownerName: 'Sam' });
    upgradeConfigFile(newcomer.dir, { chain: TRAIL, target: 3, now: NOW });
    expect(JSON.parse(fs.readFileSync(newcomer.file, 'utf8'))).not.toHaveProperty('local');
    // not where the file named its own server, and not where the run names one (a stand-in)
    const named = ownersEarlierInstall({ ownerName: 'Sam', local: { strataUrl: 'http://127.0.0.1:9100' } });
    upgradeConfigFile(named.dir, { chain: TRAIL, target: 3, now: NOW });
    expect(JSON.parse(fs.readFileSync(named.file, 'utf8')).local).toEqual({ strataUrl: 'http://127.0.0.1:9100' });
    const standIn = ownersEarlierInstall({ ownerName: 'Sam' });
    upgradeConfigFile(standIn.dir, { chain: TRAIL, target: 3, now: NOW, env: { AGENTIC_OS_STRATA_URL: 'http://127.0.0.1:4932' } });
    expect(JSON.parse(fs.readFileSync(standIn.file, 'utf8'))).not.toHaveProperty('local');
  });

  it('does nothing without a file, with one that is not JSON, or with a version it cannot follow', () => {
    expect(upgradeConfigFile(tmpDir('aos-migrate-'))).toEqual({ upgraded: false, reason: 'There is no data/config.json.' });
    const broken = tmpDir('aos-migrate-');
    fs.writeFileSync(path.join(broken, 'config.json'), '{ not json');
    expect(upgradeConfigFile(broken, { chain: TRAIL, target: 3 })).toMatchObject({ upgraded: false, reason: expect.stringMatching(/^data\/config\.json is not valid JSON/) });
    expect(fs.readFileSync(path.join(broken, 'config.json'), 'utf8')).toBe('{ not json');
    const odd = dataWith({ configVersion: 'two', ownerName: 'Sam' });
    expect(upgradeConfigFile(odd.dir, { chain: TRAIL, target: 3 })).toMatchObject({ upgraded: false, reason: expect.stringMatching(/"configVersion" must be a whole number/) });
    expect(fs.readFileSync(odd.file, 'utf8')).toBe(odd.text);
    expect(backups(odd.dir)).toEqual([]);
  });
});
