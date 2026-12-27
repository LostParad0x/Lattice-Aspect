import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { readConfigFile } from '../config/file.js';
import { ORIGIN_FILE, heldAppState, readOrigin } from '../config/origin.js';
import { allModulesOn } from '../../shared/modules.js';
import { tmpDir } from './helpers.js';

/**
 * Outside-tester readiness, blocker 2 (2026-11-26): a config.json a newcomer writes by hand, with no "configVersion" or no
 * "modules", must never bring the first owner's setup (his two model servers, the Remote door and the MCP gateway on).
 * The owner's own data folder, with his file from before versions, must read exactly as it did. Which folder is which is
 * recorded once, on the first real start of a build that keeps the record (config/origin.ts).
 */

const saved = { strata: process.env.AGENTIC_OS_STRATA_URL, defaults: process.env.AGENTIC_OS_MODULE_DEFAULTS, off: process.env.AGENTIC_OS_MODULES_OFF, owner: process.env.AGENTIC_OS_OWNER };
beforeEach(() => {
  delete process.env.AGENTIC_OS_STRATA_URL;
  delete process.env.AGENTIC_OS_MODULE_DEFAULTS;
  delete process.env.AGENTIC_OS_MODULES_OFF;
  delete process.env.AGENTIC_OS_OWNER;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  for (const [name, value] of [['AGENTIC_OS_STRATA_URL', saved.strata], ['AGENTIC_OS_MODULE_DEFAULTS', saved.defaults], ['AGENTIC_OS_MODULES_OFF', saved.off], ['AGENTIC_OS_OWNER', saved.owner]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  vi.restoreAllMocks();
});

const NEW_INSTALL = { ...allModulesOn(), 'voice-talk': false, remote: false, 'mcp-gateway': false, collaboration: false };
const EARLIER_SETUP = { ...allModulesOn(), 'voice-talk': false, collaboration: false };
const OWNER_SERVERS = ['strata-flash-next', 'qwen-27b-dflash'];
const ids = (c: ReturnType<typeof loadConfig>) => (c.local?.endpoints ?? []).map((e) => e.id);

/**
 * The shape of the owner's file from before versions (made-up values): no "configVersion", no "modules" and no
 * "local.endpoints", beside the state months of runs left in the folder.
 */
function ownersEarlierFolder(): { dir: string; file: string; text: string } {
  const dir = tmpDir('aos-origin-owner-'), file = path.join(dir, 'config.json');
  const vault = tmpDir('aos-origin-vault-');
  const text = `${JSON.stringify({ ownerName: 'Pat', vaultPath: vault, remoteAgents: true, news: { enabled: true }, activity: { retentionHours: 72 }, providers: { allowManagedSessions: true } }, null, 2)}\n`;
  fs.writeFileSync(file, text);
  fs.writeFileSync(path.join(dir, 'workspace.json'), '{}');
  fs.writeFileSync(path.join(dir, 'remote.json'), JSON.stringify({ version: 1, enabled: false, devices: [], pairings: [] }));
  fs.mkdirSync(path.join(dir, 'managed'));
  return { dir, file, text };
}

describe('the owner\'s earlier install', () => {
  it('reads exactly as before: his two servers, every module on but the opt-in ones, and his file byte for byte', () => {
    const o = ownersEarlierFolder();
    const before = loadConfig({ dataDir: o.dir });
    expect(ids(before)).toEqual(OWNER_SERVERS);
    expect(before.modules).toEqual(EARLIER_SETUP);
    // the first real start of this build records the folder as an earlier install and writes nothing else
    const started = loadConfig({ dataDir: o.dir }, { ownerOnlyData: true });
    expect(readOrigin(o.dir)).toMatchObject({ legacy: true });
    expect(ids(started)).toEqual(OWNER_SERVERS);
    expect(started.modules).toEqual(EARLIER_SETUP);
    expect(started.ownerName).toBe('Pat');
    expect(fs.readFileSync(o.file, 'utf8')).toBe(o.text);
    expect(fs.readdirSync(o.dir).filter((f) => f.startsWith('config.json'))).toEqual(['config.json']);
    expect(readConfigFile(o.dir)).toMatchObject({ v0: true, legacy: true, version: 0 });
    // and keeps that reading on every later start
    expect(ids(loadConfig({ dataDir: o.dir }, { ownerOnlyData: true }))).toEqual(OWNER_SERVERS);
  });
});

describe('a newcomer', () => {
  it('who writes the setup notes\' old example by hand before the first start gets none of the owner\'s setup', () => {
    // the readiness check's exact reproduction: { "ownerName": "Sam" } in an empty data folder
    const dir = tmpDir('aos-origin-sam-');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ownerName: 'Sam' }));
    const c = loadConfig({ dataDir: dir }, { ownerOnlyData: true });
    expect(ids(c)).toEqual([]);
    expect(c.modules).toEqual(NEW_INSTALL);
    expect(c.modules!.remote).toBe(false);
    expect(c.ownerName).toBe('Sam');
    expect(readOrigin(dir)).toMatchObject({ legacy: false });
    // once the app has run, the folder holds its state, and the record still says a new install
    fs.writeFileSync(path.join(dir, 'workspace.json'), '{}');
    expect(heldAppState(dir)).toBe(true);
    const later = loadConfig({ dataDir: dir }, { ownerOnlyData: true });
    expect(ids(later)).toEqual([]);
    expect(later.modules).toEqual(NEW_INSTALL);
  });

  it('whose first start finds no file is given a versioned one, and a file written by hand over it later stays a new install', () => {
    const dir = tmpDir('aos-origin-fresh-');
    const first = loadConfig({ dataDir: dir }, { ownerOnlyData: true });
    const written = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    expect(written).toEqual({ configVersion: 1, modules: { remote: false, 'mcp-gateway': false } });
    expect(first.modules).toEqual(NEW_INSTALL);
    expect(readOrigin(dir)).toMatchObject({ legacy: false });
    // the app ran: its state is in the folder. Then the whole file is replaced by one with no version and no modules.
    fs.writeFileSync(path.join(dir, 'workspace.json'), '{}');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ownerName: 'Sam', news: { enabled: true } }));
    const after = loadConfig({ dataDir: dir }, { ownerOnlyData: true });
    expect(ids(after)).toEqual([]);
    expect(after.modules).toEqual(NEW_INSTALL);
    expect(after.news?.enabled).toBe(true);
    expect(readConfigFile(dir)).toMatchObject({ v0: true, legacy: false });
  });

  it('who writes a versioned file with no "modules" gets the new-install switches, not every module on', () => {
    const dir = tmpDir('aos-origin-v1-');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ configVersion: 1, ownerName: 'Sam' }));
    expect(loadConfig({ dataDir: dir }, { ownerOnlyData: true }).modules).toEqual(NEW_INSTALL);
    // a module the person names is as they named it
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ configVersion: 1, modules: { remote: true } }));
    expect(loadConfig({ dataDir: dir }).modules!.remote).toBe(true);
  });

  it('a stray file beside a hand-written file is not the app\'s state: an editor\'s backup, desktop.ini, a folder of its own (F3)', () => {
    const dir = tmpDir('aos-origin-stray-');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ownerName: 'Sam' }));
    fs.writeFileSync(path.join(dir, 'config.json~'), '{}');
    fs.writeFileSync(path.join(dir, 'desktop.ini'), '');
    fs.writeFileSync(path.join(dir, 'README.txt'), 'notes');
    fs.mkdirSync(path.join(dir, '.vscode'));
    expect(heldAppState(dir)).toBe(false);
    const c = loadConfig({ dataDir: dir }, { ownerOnlyData: true });
    expect(ids(c)).toEqual([]);
    expect(c.modules).toEqual(NEW_INSTALL);
    expect(readOrigin(dir)).toMatchObject({ legacy: false });
    // the names the app writes do count, page.key alone included
    for (const name of ['page.key', 'workspace.json', 'managed', 'local-models', 'orchestration']) {
      const d = tmpDir('aos-origin-known-');
      fs.writeFileSync(path.join(d, 'config.json'), '{}');
      if (name.includes('.')) fs.writeFileSync(path.join(d, name), ''); else fs.mkdirSync(path.join(d, name));
      expect(heldAppState(d), name).toBe(true);
    }
  });

  it('an outside install from an earlier build is recorded as an earlier install, and the record corrected by hand reads a new install (F2, F7)', () => {
    // someone who installed an earlier copy and wrote the old notes' file by hand: the app's state is beside it
    const dir = tmpDir('aos-origin-earlier-copy-');
    const file = path.join(dir, 'config.json'), text = JSON.stringify({ ownerName: 'Sam' });
    fs.writeFileSync(file, text);
    fs.writeFileSync(path.join(dir, 'page.key'), 'stand-in');
    fs.writeFileSync(path.join(dir, 'workspace.json'), '{}');
    const before = loadConfig({ dataDir: dir }, { ownerOnlyData: true });
    expect(readOrigin(dir)).toMatchObject({ legacy: true });
    expect(ids(before)).toEqual(OWNER_SERVERS);
    expect(before.modules).toEqual(EARLIER_SETUP);
    // the documented correction (docs/MODULES.md, "Correcting the record"): app closed, "legacy" set to false
    const record = path.join(dir, ORIGIN_FILE);
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, 'utf8')), legacy: false }));
    const after = loadConfig({ dataDir: dir }, { ownerOnlyData: true });
    expect(ids(after)).toEqual([]);
    expect(after.modules).toEqual(NEW_INSTALL);
    expect(after.ownerName).toBe('Sam');
    expect(readOrigin(dir)).toMatchObject({ legacy: false });
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    // and it is never judged again on later starts
    expect(loadConfig({ dataDir: dir }, { ownerOnlyData: true }).modules).toEqual(NEW_INSTALL);
    // deleting the record instead is not a correction: the folder is judged again, the same way
    fs.rmSync(record);
    loadConfig({ dataDir: dir }, { ownerOnlyData: true });
    expect(readOrigin(dir)).toMatchObject({ legacy: true });
  });

  it('a start that only reads (a test, a tool) never writes the record or a config.json', () => {
    const dir = tmpDir('aos-origin-read-');
    loadConfig({ dataDir: dir });
    expect(fs.existsSync(path.join(dir, ORIGIN_FILE))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'config.json'))).toBe(false);
  });
});
