import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dataFolder, defaultAttachmentsRoot, defaultBackupsRoot, defaultWorktreesRoot, earlierWorktreesRoots, localAppData, localDir, userDir, userPaths } from '../lib/user-paths.js';
import { loadConfig } from '../config.js';
import { defaultAttachmentsRoot as storeDefault } from '../attachments/store.js';
import { WorktreeService } from '../orchestration/worktrees.js';
import { updateMarkerFile } from '../mcp-gateway/updating.js';
import { tmpDir } from './helpers.js';
import { personalHits } from '../../scripts/check-personal.mjs';

/**
 * Where every per-user thing lives (upgrade plan 1.10, 2026-11-10; server/lib/user-paths.ts): what the caller sets,
 * then the environment, then data/config.json, then a default worked out from the home folder, %LOCALAPPDATA%, the
 * system's temp folder or the app's own folder. No default names a drive, a user or a folder of the first owner's PC.
 */

const HOME = path.resolve('/users/sam'), LOCAL = path.join(HOME, 'AppData', 'Local'), APP = path.resolve('/apps/Agentic-OS'), TMP = path.resolve('/tmp-of-the-system');
const NONE: NodeJS.ProcessEnv = {};
const ENV = ['AGENTIC_OS_DATA', 'AGENTIC_OS_VAULT', 'AGENTIC_OS_INDEXES', 'AGENTIC_OS_WORKTREES', 'AGENTIC_OS_ATTACHMENTS', 'AGENTIC_OS_BACKUPS', 'AGENTIC_OS_TEMP', 'AOS_LEASES_DIR', 'AOS_UPDATE_MARKER', 'AOS_ISSUES_INBOX'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
beforeEach(() => { for (const k of ENV) delete process.env[k]; });
afterEach(() => { for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });

describe('with nothing configured', () => {
  it('every path is a neutral default: under the home folder, %LOCALAPPDATA%, the temp folder or beside the app', () => {
    const p = userPaths({ appRoot: APP, env: NONE, home: HOME, tmp: TMP });
    expect(p).toEqual({
      data: path.join(APP, 'data'), vault: null, indexes: path.join(APP, 'indexes'),
      home: HOME, userDir: path.join(HOME, '.agentic-os'), leases: path.join(HOME, '.agentic-os', 'leases'), updateMarker: path.join(HOME, '.agentic-os', 'updating.json'), gateway: path.join(HOME, '.agentic-os', 'mcp'), issuesInbox: path.join(HOME, '.agentic-os', 'issues-inbox'),
      localDir: path.join(LOCAL, 'Agentic OS'), worktrees: path.join(LOCAL, 'Agentic OS', 'worktrees'), work: path.join(LOCAL, 'Agentic OS', 'work'), attachments: path.join(LOCAL, 'Agentic OS', 'attachments'),
      backups: path.resolve('/apps/Agentic-OS-Backups'), temp: TMP, vaultHistory: path.join(APP, 'data', 'vault-history'),
      from: { data: 'default', vault: 'default', indexes: 'default', leases: 'default', updateMarker: 'default', issuesInbox: 'default', worktrees: 'default', attachments: 'default', backups: 'default', temp: 'default', vaultHistory: 'default' },
    });
    // nothing of the first owner's PC: no drive of his, no profile, no vault, no backups folder under C:\Dev
    // (the drive this checkout is on is where the stand-in folders above are, so that one says nothing)
    const drive = JSON.stringify(path.parse(APP).root).slice(1, -1);
    for (const personal of ['F:\\\\', 'Robin', 'C:\\\\Dev\\\\Agentic-OS-Backups', 'C:\\\\Temp'].filter((x) => x !== drive)) expect(JSON.stringify(p), personal).not.toContain(personal);
    // no profile path with a real user name, or any other kind the repository's own check refuses (scripts/check-personal.mjs),
    // once the stand-in home folder the test passes in is taken out
    expect(personalHits(JSON.stringify(p).split(JSON.stringify(HOME).slice(1, -1)).join('<home>'))).toEqual([]);
  });

  it('%LOCALAPPDATA% is used when Windows sets it, and the home folder\'s AppData\\Local when it does not', () => {
    expect(localAppData({ LOCALAPPDATA: path.resolve('/profiles/sam/local') }, HOME)).toBe(path.resolve('/profiles/sam/local'));
    expect(localAppData(NONE, HOME)).toBe(LOCAL);
    expect(localAppData({ LOCALAPPDATA: '' }, HOME)).toBe(LOCAL);
    expect(localDir({ LOCALAPPDATA: path.resolve('/profiles/sam/local') }, HOME)).toBe(path.resolve('/profiles/sam/local/Agentic OS'));
    expect(userDir(HOME)).toBe(path.join(HOME, '.agentic-os'));
  });

  it('the backups default sits beside the app\'s own folder and is named after it', () => {
    expect(defaultBackupsRoot(path.resolve('/apps/Agentic-OS'))).toBe(path.resolve('/apps/Agentic-OS-Backups'));
    expect(defaultBackupsRoot(path.resolve('/srv/tools/aos') + path.sep)).toBe(path.resolve('/srv/tools/aos-Backups'));
  });

  it('the released app keeps agents\' work folders out of AppData, where Codex\'s write sandbox does not start (2026-12-30)', () => {
    const env = { LATTICE_INSTALL_CHANNEL: 'v2' }, p = userPaths({ appRoot: APP, env, home: HOME });
    expect(p).toMatchObject({ localDir: path.join(LOCAL, 'Lattice Aspect'), worktrees: path.join(HOME, 'Lattice Aspect', 'worktrees'), work: path.join(HOME, 'Lattice Aspect', 'work'), attachments: path.join(LOCAL, 'Lattice Aspect', 'attachments') });
    expect(earlierWorktreesRoots(env, HOME)).toEqual([path.join(LOCAL, 'Lattice Aspect', 'worktrees')]);
    // the installed app names its own local folder in the environment: the same answer
    expect(userPaths({ appRoot: APP, env: { ...env, AGENTIC_OS_LOCAL_DIR: path.join(LOCAL, 'Lattice Aspect') }, home: HOME }).worktrees).toBe(p.worktrees);
    // a local folder someone moved (a trial copy) keeps everything together, and so does a LOCALAPPDATA outside the home folder
    const moved = { ...env, AGENTIC_OS_LOCAL_DIR: path.resolve('/trial/local') };
    expect(userPaths({ appRoot: APP, env: moved, home: HOME })).toMatchObject({ worktrees: path.resolve('/trial/local/worktrees'), work: path.resolve('/trial/local/work') });
    expect(earlierWorktreesRoots(moved, HOME)).toEqual([]);
    const elsewhere = path.resolve('/profiles/sam/local');
    expect(userPaths({ appRoot: APP, env: { ...env, LOCALAPPDATA: elsewhere }, home: HOME }).worktrees).toBe(path.join(elsewhere, 'Lattice Aspect', 'worktrees'));
  });

  it('the services that had their own copy of a default now ask this module, and get what they always got', () => {
    const env = { LOCALAPPDATA: path.resolve('/profiles/sam/local') };
    expect(storeDefault(env)).toBe(defaultAttachmentsRoot(env));
    expect(defaultAttachmentsRoot(env)).toBe(path.join(env.LOCALAPPDATA, 'Agentic OS', 'attachments'));
    expect(defaultWorktreesRoot(env)).toBe(path.join(env.LOCALAPPDATA, 'Agentic OS', 'worktrees'));
    expect(new WorktreeService().root).toBe(path.resolve(defaultWorktreesRoot()));
    expect(new WorktreeService().root).toBe(path.resolve(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Agentic OS', 'worktrees'));
    expect(updateMarkerFile({})).toBe(path.join(os.homedir(), '.agentic-os', 'updating.json'));
    expect(updateMarkerFile({})).toBe(userPaths({ appRoot: APP, env: NONE }).updateMarker);
  });
});

describe('from the environment', () => {
  it('each variable moves its own path and says so', () => {
    const at = (name: string) => path.resolve('/env', name);
    const env = { AGENTIC_OS_DATA: at('data'), AGENTIC_OS_VAULT: at('vault'), AGENTIC_OS_INDEXES: at('indexes'), AGENTIC_OS_WORKTREES: at('worktrees'), AGENTIC_OS_ATTACHMENTS: at('attachments'), AGENTIC_OS_BACKUPS: at('backups'), AGENTIC_OS_TEMP: at('temp'), AOS_LEASES_DIR: at('leases'), AOS_UPDATE_MARKER: at('updating.json'), AOS_ISSUES_INBOX: at('issues-inbox'), LOCALAPPDATA: at('local') };
    const p = userPaths({ appRoot: APP, env, home: HOME, tmp: TMP });
    expect(p).toMatchObject({ data: at('data'), vault: at('vault'), indexes: at('indexes'), worktrees: at('worktrees'), attachments: at('attachments'), backups: at('backups'), temp: at('temp'), leases: at('leases'), updateMarker: at('updating.json'), issuesInbox: at('issues-inbox'), localDir: path.join(at('local'), 'Agentic OS') });
    expect(new Set(Object.values(p.from))).toEqual(new Set(['environment']));
    // the per-user folder itself is not a setting: the scripts that share it work it out from the home folder alone
    expect(p.userDir).toBe(path.join(HOME, '.agentic-os'));
    expect(p.gateway).toBe(path.join(HOME, '.agentic-os', 'mcp'));
  });

  it('the lease folder, the marker and the drop folder take only a full path from the environment, as the scripts that own them do', () => {
    const p = userPaths({ appRoot: APP, env: { AOS_LEASES_DIR: 'leases-here', AOS_UPDATE_MARKER: 'updating.json', AOS_ISSUES_INBOX: 'inbox-here' }, home: HOME });
    expect([p.leases, p.from.leases, p.updateMarker, p.from.updateMarker]).toEqual([path.join(HOME, '.agentic-os', 'leases'), 'default', path.join(HOME, '.agentic-os', 'updating.json'), 'default']);
    expect([p.issuesInbox, p.from.issuesInbox]).toEqual([path.join(HOME, '.agentic-os', 'issues-inbox'), 'default']);
  });
});

describe('from data/config.json', () => {
  const settings = { vaultPath: path.resolve('/cfg/vault'), paths: { backups: path.resolve('/cfg/backups'), temp: path.resolve('/cfg/temp') }, teams: { worktreeRoot: path.resolve('/cfg/worktrees') }, attachments: { root: path.resolve('/cfg/attachments') } };

  it('the file names the vault, the backups, the temp folder, the worktrees and the attachments', () => {
    const p = userPaths({ appRoot: APP, env: NONE, home: HOME, tmp: TMP, settings });
    expect(p).toMatchObject({ vault: settings.vaultPath, backups: settings.paths.backups, temp: settings.paths.temp, worktrees: settings.teams.worktreeRoot, attachments: settings.attachments.root });
    expect(p.from).toMatchObject({ vault: 'config', backups: 'config', temp: 'config', worktrees: 'config', attachments: 'config', data: 'default', indexes: 'default' });
  });

  it('the environment wins over the file, and what the caller sets wins over both', () => {
    const env = { AGENTIC_OS_BACKUPS: path.resolve('/env/backups'), AGENTIC_OS_VAULT: path.resolve('/env/vault'), AGENTIC_OS_WORKTREES: path.resolve('/env/worktrees') };
    const p = userPaths({ appRoot: APP, env, home: HOME, settings, set: { worktrees: path.resolve('/set/worktrees'), data: path.resolve('/set/data') } });
    expect(p).toMatchObject({ backups: env.AGENTIC_OS_BACKUPS, vault: env.AGENTIC_OS_VAULT, worktrees: path.resolve('/set/worktrees'), data: path.resolve('/set/data'), temp: settings.paths.temp });
    expect(p.from).toMatchObject({ backups: 'environment', vault: 'environment', worktrees: 'caller', data: 'caller', temp: 'config' });
  });

  it('the vault is the first of caller, environment and file that is set at all: set to nothing, there is none', () => {
    expect(userPaths({ appRoot: APP, env: { AGENTIC_OS_VAULT: '' }, settings }).vault).toBeNull();
    expect(userPaths({ appRoot: APP, env: NONE, settings, set: { vault: null } }).vault).toBe(settings.vaultPath);
    expect(userPaths({ appRoot: APP, env: NONE, settings: {}, set: { vault: path.resolve('/set/vault') } })).toMatchObject({ vault: path.resolve('/set/vault'), from: { vault: 'caller' } });
  });

  it('the data folder is never taken from the file, which lives in it', () => {
    expect(dataFolder({ appRoot: APP, repoRoot: path.resolve('/repo'), env: NONE })).toEqual({ value: path.resolve('/repo/data'), from: 'default' });
    expect(dataFolder({ appRoot: APP, env: { AGENTIC_OS_DATA: path.resolve('/env/data') } })).toEqual({ value: path.resolve('/env/data'), from: 'environment' });
  });
});

describe('the configuration the service loads', () => {
  it('carries the resolved paths, reads "paths" from the file, and still leaves the worktree and attachment roots unset by default', () => {
    const root = tmpDir('aos-paths-'), dir = path.join(root, 'data'), backups = path.join(root, 'kept'), temp = path.join(root, 'scratch');
    fs.mkdirSync(dir);
    const bare = loadConfig({ dataDir: dir, repoRoot: root });
    expect(bare.paths).toMatchObject({ data: dir, vault: null, userDir: path.join(os.homedir(), '.agentic-os'), temp: path.resolve(os.tmpdir()), from: { data: 'caller', backups: 'default', temp: 'default', worktrees: 'default', attachments: 'default' } });
    expect(bare.paths!.backups).toBe(defaultBackupsRoot(bare.appRoot));
    expect([bare.teams.worktreeRoot, bare.attachments?.root]).toEqual([undefined, undefined]);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ configVersion: 1, paths: { backups, temp }, teams: { worktreeRoot: path.join(root, 'wt') } }));
    const set = loadConfig({ dataDir: dir, repoRoot: root });
    expect(set.paths).toMatchObject({ backups, temp, worktrees: path.join(root, 'wt'), from: { backups: 'config', temp: 'config', worktrees: 'config' } });
    expect(set.teams.worktreeRoot).toBe(path.join(root, 'wt'));
    expect(set.configFile?.problems).toEqual([]);
    process.env.AGENTIC_OS_BACKUPS = path.join(root, 'from-env');
    expect(loadConfig({ dataDir: dir, repoRoot: root }).paths).toMatchObject({ backups: path.join(root, 'from-env'), from: { backups: 'environment' } });
  });
});
