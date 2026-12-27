import { execFileSync } from 'node:child_process';
import { fixtureIcacls as icacls } from './fixtures/opencode-acl.js';
import type * as childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as access from '../agents/managed/opencode-probe-access.js';
import { assertOpenCodeProbeFileRemoved, setOpenCodeProbeSandbox } from '../agents/managed/opencode-probe-sandbox.js';
import { allocateOpenCodeProbeStage, MAX_PROBE_STAGES, sweepOpenCodeProbeStages } from '../agents/managed/opencode-probe-stage.js';
import { systemTool } from '../lib/git-safety.js';

const ownerObservation = vi.hoisted(() => ({ path: '', sid: 'S-1-5-21-555-111111', populateNewArea: false }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof childProcess>();
  const { promisify } = await import('node:util');
  const execFile = promisify(actual.execFile);
  return { ...actual, execFile: Object.assign(actual.execFile.bind(null), {
    [promisify.custom]: (exe: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      if (ownerObservation.populateNewArea && options.env?.AOS_PROBE_ARGS) {
        // Place an unrelated file in the verified fixture area just before the deliberately failed database creation.
        args = args.map(arg => arg.replace('$hasFile = Exists $arg.file',
          "if ($create) { [IO.File]::WriteAllText([IO.Path]::Combine($arg.area, 'keep.txt'), 'keep') }\n  $hasFile = Exists $arg.file"));
      }
      if (ownerObservation.path && options.env?.AOS_PROBE_ARGS) {
        // The unprivileged runner cannot assign an arbitrary owner. Replace just the observed owner
        // while exercising the actual Windows DACL, existence, storage selection and cleanup checks.
        const owner = '$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value';
        args = args.map(arg => arg.replaceAll(owner, () => `${owner}\n  if ($p -eq $env:AOS_TEST_PROBE_OWNER_PATH) { $owner = $env:AOS_TEST_PROBE_OWNER_SID }`));
        options = { ...options, env: { ...options.env, AOS_TEST_PROBE_OWNER_PATH: ownerObservation.path, AOS_TEST_PROBE_OWNER_SID: ownerObservation.sid } };
      }
      return execFile(exe, args, options);
    },
  }) };
});

const script = path.join(__dirname, 'fixtures', 'fake-opencode.mjs');
const bin = { path: process.execPath, prefixArgs: [script], needsShell: false };
const win = process.platform === 'win32';
const accountOwners = ['S-1-5-18', 'S-1-5-32-544'];
const app = (base: string) => path.join(base, 'Lattice Aspect');

let root: string, common: string, user: string, windows: string, workspace: string, sid: string, restore: () => void;
const area = (shared: boolean) => path.join(app(shared ? common : user), 'OpenCode probes', ...(shared ? [sid] : []));
const ledger = (shared: boolean) => path.join(app(shared ? common : user), 'OpenCode probe ledger', ...(shared ? [sid] : []));
const file = (shared: boolean) => path.join(ledger(shared), 'stages.sqlite');
const reserve = (name = 'Probe agent') => allocateOpenCodeProbeStage(workspace, { standIn: true }, bin, { id: name, name });

function register(shared = true) {
  restore?.();
  restore = setOpenCodeProbeSandbox(root, [script], { sid, user, windows, ...(shared ? { common } : {}) }, true);
}

function db<T>(shared: boolean, action: (db: DatabaseSync) => T) {
  const connection = new DatabaseSync(file(shared));
  try { return action(connection); } finally { connection.close(); }
}

function privateAncestor(dir: string) {
  if (win) icacls(dir, '/inheritance:r', '/grant:r', ...[sid, ...accountOwners].map(id => `*${id}:(OI)(CI)F`));
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-stores-')));
  const mkdir = (name: string) => { const dir = path.join(root, name); fs.mkdirSync(dir, { mode: 0o700 }); return dir; };
  sid = win
    ? /S-1-\d+(?:-\d+)+/.exec(execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { timeout: 4_000, encoding: 'utf8' }))![0]
    : 'S-1-5-21-555';
  const system = mkdir('system');
  privateAncestor(system);
  // Model the inherited 0x116 write mask on the known folder. The ordinary higher ancestor is unmodified.
  if (win) icacls(system, '/grant', '*S-1-5-32-545:(OI)(CI)(IO)(WD,AD,WEA,WA)');
  common = path.join(system, 'ProgramData');
  fs.mkdirSync(common, { mode: 0o700 });
  user = mkdir('Local AppData');
  privateAncestor(user);
  windows = mkdir('Windows');
  workspace = mkdir('workspace');
  register();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  restore();
  const protectedFolders = [app(common), app(user)].filter(dir => fs.existsSync(dir));
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  catch (error) { throw new Error(`The storage test could not remove its safe sandbox after protected-folder cleanup: ${(error as Error).message}`); }
  const stranded = protectedFolders.filter(dir => fs.existsSync(dir));
  if (fs.existsSync(root) || stranded.length) throw new Error(`The storage test stranded protected folders in its safe sandbox: ${stranded.join(', ') || root}`);
  ownerObservation.path = '';
  ownerObservation.sid = 'S-1-5-21-555-111111';
  vi.restoreAllMocks();
});

describe('ordered OpenCode probe stores', () => {
  it('refuses direct fixture ACL changes outside the file folder or through a junction', () => {
    // Even if the guard regresses, this names an absent entry and supplies no permission-changing flags.
    expect(() => icacls(path.join(path.dirname(os.tmpdir()), 'absent-' + path.basename(root)))).toThrow('inside this test file');
    const link = path.join(root, 'redirect');
    fs.symlinkSync(workspace, link, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => icacls(link)).toThrow('refuses a link');
  });

  it('fails the file teardown check while its protected storage still exists', async () => {
    const stage = await reserve();
    await stage.dispose();
    expect(fs.existsSync(area(true))).toBe(true);
    expect(assertOpenCodeProbeFileRemoved).toThrow(os.tmpdir());
  }, 20_000);

  it.each(['service marker', 'prior custody'] as const)('recovers through the Windows known folder from the %s with misleading environment paths', async trigger => {
    const stage = await reserve();
    db(true, conn => conn.exec('UPDATE stages SET owner_pid = 0'));
    const namespace = path.dirname(ledger(true));
    const signal = fs.readdirSync(namespace).find(name => name.startsWith('startup-'))!;
    fs.unlinkSync(path.join(namespace, signal, 'pending'));
    if (trigger === 'prior custody') fs.unlinkSync(path.join(root, 'opencode-probe-pending-v1'));
    const decoy = path.join(root, 'unrelated'); fs.mkdirSync(decoy);
    vi.stubEnv('ProgramData', decoy); vi.stubEnv('ALLUSERSPROFILE', decoy);
    try {
      await sweepOpenCodeProbeStages(undefined, trigger === 'prior custody');
      expect(fs.existsSync(stage.root)).toBe(false);
      expect(db(true, conn => conn.prepare('SELECT count(*) AS n FROM stages').get()?.n)).toBe(0);
      expect(fs.existsSync(path.join(root, 'opencode-probe-pending-v1'))).toBe(false);
      expect(fs.readdirSync(decoy)).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  }, 20_000);

  it('accepts an existing product folder whose owner and access protect its children', async () => {
    fs.mkdirSync(app(common), { mode: 0o700 });
    privateAncestor(app(common));
    const stage = await reserve();
    expect(path.dirname(stage.root)).toBe(area(true));
    await stage.dispose();
  }, 20_000);

  it('does no Windows or SQLite recovery work on startup after a completed ProgramData stage', async () => {
    const stage = await reserve();
    const namespace = path.join(app(common), 'OpenCode probe ledger');
    expect(fs.existsSync(file(true))).toBe(true);
    const signalDir = fs.readdirSync(namespace).find(name => name.startsWith('startup-'))!;
    expect(fs.existsSync(path.join(namespace, signalDir, 'pending'))).toBe(true);
    expect(fs.statSync(path.join(root, 'opencode-probe-pending-v1')).size).toBe(0);
    const workspaceInLedger = path.join(namespace, signalDir);
    await stage.dispose();
    expect(fs.existsSync(path.join(namespace, signalDir, 'pending'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'opencode-probe-pending-v1'))).toBe(false);
    const open = vi.spyOn(process, 'getBuiltinModule');
    await sweepOpenCodeProbeStages();
    expect(open.mock.calls.some(([name]) => name === 'node:sqlite')).toBe(false);
    const active = await reserve();
    await expect(allocateOpenCodeProbeStage(workspaceInLedger, { standIn: true }, bin)).rejects.toThrow('project overlaps private OpenCode storage');
    expect(fs.existsSync(active.root)).toBe(true);
    await active.dispose();
    const fallback = await allocateOpenCodeProbeStage(workspaceInLedger, { standIn: true }, bin);
    expect(path.dirname(fallback.root)).toBe(area(false));
    expect(fs.readdirSync(workspaceInLedger)).toEqual([]);
    await fallback.dispose();
  }, 20_000);

  it('uses the Common Application Data SID namespace before the existing Local AppData layout', async () => {
    const stage = await reserve();
    expect(path.dirname(stage.root)).toBe(area(true));
    expect(fs.existsSync(file(true))).toBe(true);
    expect(fs.existsSync(app(user))).toBe(false);
    expect(console.warn).not.toHaveBeenCalled();
    await expect(stage.check()).resolves.toBe(true);
    await stage.dispose();
  }, 20_000);

  it.runIf(win)('sets the exact protected ACL on each SID leaf before staging', async () => {
    const stage = await reserve();
    const read = `
      $paths = $env:AOS_TEST_PROBE_PATHS | ConvertFrom-Json
      $result = foreach ($p in $paths) {
        $acl = [IO.Directory]::GetAccessControl($p);
        $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0);
        @{ owner = $raw.Owner.Value; protected = $acl.AreAccessRulesProtected; aces = @(foreach ($ace in $raw.DiscretionaryAcl) {
          @($ace.SecurityIdentifier.Value, $ace.AccessMask, [int]$ace.AceFlags) -join '/'
        }) }
      };
      ConvertTo-Json -Compress -InputObject @($result)
    `;
    const raw = execFileSync(systemTool(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe')), ['-NoProfile', '-NonInteractive', '-Command', read], {
      encoding: 'utf8', timeout: 5_000, windowsHide: true,
      env: { ...process.env, AOS_TEST_PROBE_PATHS: JSON.stringify([area(true), ledger(true)]) },
    });
    const acls = JSON.parse(raw) as { owner: string; protected: boolean; aces: string[] }[];
    expect(acls).toHaveLength(2);
    for (const acl of acls) {
      expect(acl.owner).toBe(sid);
      expect(acl.protected).toBe(true);
      expect(acl.aces.sort()).toEqual([sid, ...accountOwners].map(id => `${id}/${0x1f01ff}/3`).sort());
    }
    await stage.dispose();
  }, 20_000);

  it.runIf(win)('gives only the creator handle-cleanup rights on newly-created shared containers', async () => {
    const stage = await reserve();
    const shared = [app(common), path.dirname(area(true)), path.dirname(ledger(true))];
    const read = `
      $paths = $env:AOS_TEST_PROBE_PATHS | ConvertFrom-Json
      ConvertTo-Json -Compress -InputObject @($paths | ForEach-Object {
        $acl = [IO.Directory]::GetAccessControl($_);
        $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0);
        @{ owner = $raw.Owner.Value; protected = $acl.AreAccessRulesProtected; aces = @(foreach ($ace in $raw.DiscretionaryAcl) {
          @($ace.SecurityIdentifier.Value, $ace.AccessMask, [int]$ace.AceFlags) -join '/'
        }) }
      })
    `;
    const raw = execFileSync(systemTool(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe')), ['-NoProfile', '-NonInteractive', '-Command', read], {
      encoding: 'utf8', timeout: 5_000, windowsHide: true, env: { ...process.env, AOS_TEST_PROBE_PATHS: JSON.stringify(shared) },
    });
    const acls = JSON.parse(raw) as { owner: string; protected: boolean; aces: string[] }[];
    const expected = [
      `${sid}/${0x110001}/0`, 'S-1-5-18/2032127/0', 'S-1-5-32-544/2032127/0', 'S-1-5-11/1179812/0', 'S-1-3-4/1179648/0',
    ].sort();
    for (const acl of acls) {
      expect(acl.owner).toBe(sid);
      expect(acl.protected).toBe(true);
      expect(acl.aces.sort()).toEqual(expected);
    }
    await stage.dispose();
    expect(shared.every(dir => fs.existsSync(dir))).toBe(true);
  }, 20_000);

  it('rolls back only this attempt’s newly-created leaves after a late provisioning failure', async () => {
    const initial = await reserve();
    await initial.dispose();
    fs.unlinkSync(file(true));
    fs.rmdirSync(area(true));
    fs.rmdirSync(ledger(true));
    const retained = app(common);
    const malformed = { app: retained, area: area(true), ledger: ledger(true), file: ledger(true), synthetic: root, common: { root: common, sid } };
    await expect(access.checkProbeAccess(malformed, { kind: 'storage', create: true })).rejects.toBeInstanceOf(access.OpenCodeProbeStorageAccessRefusal);
    expect(fs.existsSync(retained)).toBe(true);
    expect(fs.existsSync(area(true))).toBe(false);
    expect(fs.existsSync(ledger(true))).toBe(false);
  }, 20_000);

  it.runIf(win)('keeps unrelated contents and names the actual nonempty directory after failed provisioning', async () => {
    const target = area(true);
    const malformed = { app: app(common), area: target, ledger: ledger(true), file: ledger(true), synthetic: root, common: { root: common, sid } };
    ownerObservation.populateNewArea = true;
    try {
      await expect(access.checkProbeAccess(malformed, { kind: 'storage', create: true })).rejects.toMatchObject({
        detail: expect.stringContaining('“' + target + '” was created for this attempt but could not be rolled back'),
      });
      expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('keep');
      expect(fs.existsSync(path.dirname(ledger(true)))).toBe(false);
    } finally { ownerObservation.populateNewArea = false; }
  }, 20_000);

  it('rolls back every newly-created shared and private level after a late provisioning failure', async () => {
    const malformed = { app: app(common), area: area(true), ledger: ledger(true), file: ledger(true), synthetic: root, common: { root: common, sid } };
    await expect(access.checkProbeAccess(malformed, { kind: 'storage', create: true })).rejects.toBeInstanceOf(access.OpenCodeProbeStorageAccessRefusal);
    expect(fs.existsSync(app(common))).toBe(false);
    expect(fs.existsSync(area(true))).toBe(false);
    expect(fs.existsSync(ledger(true))).toBe(false);
  }, 20_000);

  it.runIf(win).each(['app', 'area parent', 'ledger parent'] as const)('skips a foreign-owned %s even when its DACL is sealed', async kind => {
    const first = await reserve();
    await first.dispose();
    const parent = kind === 'app' ? app(common) : path.dirname(kind === 'area parent' ? area(true) : ledger(true));
    const entries = fs.readdirSync(app(common), { recursive: true });
    const acl = icacls(parent), bytes = fs.readFileSync(file(true));
    ownerObservation.path = parent;
    const next = await reserve();
    expect(path.dirname(next.root)).toBe(area(false));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`“${parent}” belongs to another Windows account`));
    expect(icacls(parent)).toBe(acl);
    expect(fs.readdirSync(app(common), { recursive: true })).toEqual(entries);
    expect(fs.readFileSync(file(true))).toEqual(bytes);
    await next.dispose();
  }, 25_000);

  it.runIf(win).each([true, false])('allows Administrators on the ledger file and requires the exact owner of its directory (ProgramData=%s)', async shared => {
    register(shared);
    ownerObservation.sid = 'S-1-5-32-544';
    ownerObservation.path = file(shared);
    const stage = await reserve();
    expect(path.dirname(stage.root)).toBe(area(shared));
    await stage.dispose();
    ownerObservation.path = ledger(shared);
    if (shared) {
      const fallback = await reserve();
      expect(path.dirname(fallback.root)).toBe(area(false));
      await fallback.dispose();
    } else await expect(reserve()).rejects.toThrow(/belongs to another Windows account/);
  }, 25_000);

  it.runIf(win)('refuses a non-fixture ProgramData root supplied by environment rather than the known folder', async () => {
    vi.stubEnv('ProgramData', common);
    try {
      await expect(access.checkProbeAccess({
        app: app(common), area: area(true), ledger: ledger(true), file: file(true), common: { root: common, sid },
      }, { kind: 'storage', create: true })).rejects.toBeInstanceOf(access.OpenCodeProbeStorageAccessRefusal);
      expect(fs.existsSync(app(common))).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  }, 12_000);

  it.runIf(win)('refuses the known root when Users can delete its children', async () => {
    icacls(common, '/grant', '*S-1-5-32-545:(DC)');
    const before = icacls(common);
    const next = await reserve();
    expect(path.dirname(next.root)).toBe(area(false));
    expect(fs.existsSync(app(common))).toBe(false);
    expect(icacls(common)).toBe(before);
    await next.dispose();
  }, 20_000);

  it.runIf(win)('refuses to borrow a different Windows account SID', async () => {
    const foreign = 'S-1-5-21-555-111111';
    const foreignArea = path.join(app(common), 'OpenCode probes', foreign);
    fs.mkdirSync(foreignArea, { recursive: true });
    const before = icacls(foreignArea);
    restore();
    restore = setOpenCodeProbeSandbox(root, [script], { user, windows, common, sid: foreign }, true);
    const next = await reserve();
    expect(path.dirname(next.root)).toBe(area(false));
    expect(icacls(foreignArea)).toBe(before);
    expect(fs.existsSync(path.join(app(common), 'OpenCode probe ledger'))).toBe(false);
    await next.dispose();
  }, 20_000);

  it.runIf(win)('leaves both stores alone while an account-wide admission lock is held', async () => {
    const scope = createHash('sha256').update(root.toLowerCase()).digest('hex');
    const lock = net.createServer();
    await new Promise<void>((resolve, reject) => {
      lock.once('error', reject);
      lock.listen(`\\\\.\\pipe\\lattice-aspect-opencode-probes-${scope}`, resolve);
    });
    try {
      await expect(reserve()).rejects.toThrow(/could not reserve access/);
      expect(fs.existsSync(app(common))).toBe(false);
      expect(fs.existsSync(app(user))).toBe(false);
    } finally { await new Promise<void>(resolve => { lock.close(() => resolve()); }); }
  }, 10_000);

  it.each(['area', 'ledger'] as const)('leaves a loose existing %s leaf and its missing counterpart unchanged', async kind => {
    const stage = await reserve();
    await stage.dispose();
    const loose = kind === 'area' ? area(true) : ledger(true);
    const missing = kind === 'area' ? ledger(true) : area(true);
    if (kind === 'area') fs.unlinkSync(file(true));
    fs.rmdirSync(missing);
    if (win) icacls(loose, '/grant', '*S-1-5-11:(RX)');
    else fs.chmodSync(loose, 0o755);
    const before = win ? icacls(loose) : fs.statSync(loose).mode;
    const bytes = kind === 'ledger' ? fs.readFileSync(file(true)) : undefined;
    const next = await reserve();
    expect(path.dirname(next.root)).toBe(area(false));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping Common Application Data (ProgramData)'));
    expect(fs.existsSync(missing)).toBe(false);
    expect(win ? icacls(loose) : fs.statSync(loose).mode).toBe(before);
    if (bytes) expect(fs.readFileSync(file(true))).toEqual(bytes);
    await next.dispose();
  }, 25_000);

  it.each(['app', 'area', 'ledger'] as const)('does not traverse a redirected Common Application Data %s', async kind => {
    const stage = await reserve();
    await stage.dispose();
    const at = kind === 'app' ? app(common) : kind === 'area' ? area(true) : ledger(true);
    const target = `${at}-original`;
    fs.renameSync(at, target);
    fs.symlinkSync(target, at, 'junction');
    const before = fs.readdirSync(target, { recursive: true });
    const next = await reserve();
    expect(path.dirname(next.root)).toBe(area(false));
    expect(fs.lstatSync(at).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(target, { recursive: true })).toEqual(before);
    await next.dispose();
  }, 25_000);

  it('names both refusals and leaves both candidates untouched', async () => {
    const marker = path.join(workspace, 'keep');
    fs.writeFileSync(marker, 'stand-in');
    fs.symlinkSync(workspace, app(common), 'junction');
    fs.writeFileSync(app(user), 'existing');
    await expect(reserve()).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      message: expect.stringMatching(/Common Application Data \(ProgramData\): .+Local AppData: .+Nothing was sent/),
    });
    expect(console.warn).toHaveBeenCalledOnce();
    expect(fs.readFileSync(app(user), 'utf8')).toBe('existing');
    expect(fs.readdirSync(workspace)).toEqual(['keep']);
  }, 10_000);

  it('skips settings present during primary qualification and names both actual sources when neither qualifies', async () => {
    const setting = path.join(common, 'opencode.json');
    const skills = path.join(user, '.agents', 'skills');
    fs.writeFileSync(setting, '{}');
    const notice = vi.fn();
    const select = () => allocateOpenCodeProbeStage(workspace, { standIn: true, onLocation: notice }, bin);
    const next = await select();
    expect(notice).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/skipped ProgramData.+would load external settings.+Local AppData/));
    expect(path.dirname(next.root)).toBe(area(false));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(setting));
    expect(fs.existsSync(app(common))).toBe(false);
    await next.dispose();
    fs.mkdirSync(skills, { recursive: true });
    const refusal = await select().catch((error: Error) => error.message);
    expect(notice).toHaveBeenLastCalledWith(expect.stringContaining(skills));
    expect(notice.mock.lastCall![0]).toContain(setting);
    expect(refusal).toContain(setting);
    expect(refusal).toContain(skills);
  }, 25_000);

  it('keeps a source that appears after selection terminal for that stage', async () => {
    const next = await reserve();
    const setting = path.join(common, 'opencode.json');
    fs.writeFileSync(setting, '{}');
    await expect(next.check('control')).rejects.toThrow(setting);
    expect(fs.existsSync(app(user))).toBe(false);
    await next.dispose();
  }, 20_000);

  it('keeps an authenticated ledger failure terminal', async () => {
    const stage = await reserve();
    await stage.dispose();
    fs.writeFileSync(file(true), Buffer.alloc(1024, 'x'));
    await expect(reserve()).rejects.toThrow(/private probe ledger is unavailable/);
    expect(fs.existsSync(app(user))).toBe(false);
    expect(console.warn).not.toHaveBeenCalled();
  }, 20_000);

  it('honors older Local AppData custody once Common Application Data becomes usable', async () => {
    register(false);
    const old = await reserve('Previous agent');
    const generation = randomUUID();
    old.quarantine(generation);
    register();
    await expect(reserve('Next agent')).rejects.toThrow(/Previous agent.*Stop this program/);
    expect(fs.existsSync(old.root)).toBe(true);
    expect(db(true, connection => connection.prepare('SELECT id FROM stages').all())).toEqual([]);
    old.confirmEnded(generation);
    await old.dispose();
    const next = await reserve('Next agent');
    expect(path.dirname(next.root)).toBe(area(true));
    await next.dispose();
  }, 30_000);

  it('preserves custody in an authenticated ledger even if its stage area becomes unusable', async () => {
    const old = await reserve();
    old.quarantine(randomUUID());
    const displaced = `${area(true)}-displaced`;
    fs.renameSync(area(true), displaced);
    fs.symlinkSync(displaced, area(true), 'junction');
    await expect(reserve()).rejects.toThrow(/ProgramData\).*still records unfinished stages/);
    expect(db(false, connection => connection.prepare('SELECT id FROM stages').all())).toEqual([]);
    expect(fs.existsSync(path.join(displaced, path.basename(old.root)))).toBe(true);
  }, 20_000);

  it('refuses admission if the other store has a ledger and the access helper fails to respond', async () => {
    register(false);
    const previous = await reserve();
    register();
    const actual = access.checkProbeAccess;
    vi.spyOn(access, 'checkProbeAccess').mockImplementation((loc, phase) => {
      if (loc.file === file(false) && phase.kind === 'storage') return Promise.reject(new Error('Synthetic helper timeout'));
      return actual(loc, phase);
    });
    await expect(reserve()).rejects.toThrow(/private probe ledger is unavailable/);
    expect(fs.existsSync(previous.root)).toBe(true);
    expect(db(true, connection => connection.prepare('SELECT id FROM stages').all())).toEqual([]);
  }, 20_000);

  it('recovers both own ledgers in one pass without reading a different account’s DB', async () => {
    const first = await reserve();
    register(false); // Model a previous build that only knew the Local path.
    const second = await reserve();
    for (const shared of [true, false]) db(shared, connection => connection.exec('UPDATE stages SET owner_pid = 0'));
    register();
    const unrelated = path.join(path.dirname(ledger(true)), 'S-1-5-21-555-111111', 'stages.sqlite');
    fs.mkdirSync(path.dirname(unrelated));
    fs.writeFileSync(unrelated, 'foreign sentinel');
    const scan = vi.spyOn(fs, 'readdirSync');
    const stat = vi.spyOn(fs, 'lstatSync');
    const pass = sweepOpenCodeProbeStages();
    expect(sweepOpenCodeProbeStages()).toBe(pass);
    await pass;
    expect(scan).not.toHaveBeenCalled();
    expect(stat.mock.calls.some(([at]) => typeof at === 'string' && at.startsWith(path.dirname(unrelated)))).toBe(false);
    expect(fs.existsSync(first.root)).toBe(false);
    expect(fs.existsSync(second.root)).toBe(false);
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('foreign sentinel');
  }, 30_000);

  it('recovers Local AppData even when its sibling ledger has a damaged schema', async () => {
    const broken = await reserve();
    db(true, connection => connection.exec('DROP TABLE stages; CREATE TABLE stages(id TEXT PRIMARY KEY) STRICT; INSERT INTO stages VALUES (\'unrecognized\')'));
    register(false);
    const recoverable = await reserve();
    db(false, connection => connection.exec('UPDATE stages SET owner_pid = 0'));
    register();
    await sweepOpenCodeProbeStages();
    expect(fs.existsSync(recoverable.root)).toBe(false);
    expect(fs.existsSync(broken.root)).toBe(true);
    expect(db(true, connection => connection.prepare('SELECT id FROM stages').get()?.id)).toBe('unrecognized');
  }, 25_000);

  it('shares the cap and one recovery budget across both own ledgers', async () => {
    const first = await reserve();
    await first.dispose();
    register(false);
    const second = await reserve();
    await second.dispose();
    register();
    const storeRoots = [true, false].map(shared => {
      const base = area(shared);
      const roots = Array.from({ length: MAX_PROBE_STAGES / 2 }, () => path.join(base, `.opencode-isolation-${randomUUID()}`));
      const loc = { app: app(shared ? common : user), area: base, ledger: ledger(shared), file: file(shared), synthetic: root,
        ...(shared ? { common: { root: common, sid, fixtureCleanup: true } } : {}) };
      return { shared, base, roots, loc };
    });
    for (const { shared, base, roots, loc } of storeRoots) {
      expect(await access.checkProbeAccess(loc, { kind: 'stages', create: true, roots })).toEqual(roots);
      db(shared, connection => {
        const insert = connection.prepare('INSERT INTO stages (id, area, area_id, owner_pid) VALUES (?, ?, ?, 0)');
        for (const entry of roots) insert.run(path.basename(entry).slice('.opencode-isolation-'.length), base, access.probeIdentity(base, true)!);
      });
    }
    await expect(reserve()).rejects.toThrow(/area is full/);
    for (const { shared, roots } of storeRoots) db(shared, connection => {
      const update = connection.prepare('UPDATE stages SET stage_id = ?, swept = ? WHERE id = ?');
      for (const [i, entry] of roots.entries()) update.run(access.probeIdentity(entry, true)!, i * 2 + Number(shared), path.basename(entry).slice('.opencode-isolation-'.length));
    });
    const signalDir = fs.readdirSync(path.dirname(ledger(true))).find(name => name.startsWith('startup-'))!;
    fs.writeFileSync(path.join(path.dirname(ledger(true)), signalDir, 'pending'), '');
    fs.writeFileSync(path.join(root, 'opencode-probe-pending-v1'), '');
    await sweepOpenCodeProbeStages();
    expect(storeRoots.flatMap(store => store.roots).filter(entry => fs.existsSync(entry))).toHaveLength(MAX_PROBE_STAGES - 3);
    expect(storeRoots.every(store => store.roots.some(entry => !fs.existsSync(entry)))).toBe(true);
  }, 35_000);
});
