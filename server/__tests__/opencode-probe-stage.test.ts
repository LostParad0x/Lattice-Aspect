import { execFileSync } from 'node:child_process';
import { fixtureIcacls as icacls } from './fixtures/opencode-acl.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allocateOpenCodeProbeStage, MAX_PROBE_STAGES, sweepOpenCodeProbeStages } from '../agents/managed/opencode-probe-stage.js';
import * as access from '../agents/managed/opencode-probe-access.js';
import { verifyOpenCodeProjectIsolation } from '../agents/managed/opencode-isolation.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import { setOpenCodeProbeSandbox } from '../agents/managed/opencode-probe-sandbox.js';
import { systemTool } from '../lib/git-safety.js';

const fixture = path.join(__dirname, 'fixtures', 'fake-opencode.mjs');
const binary = { path: process.execPath, prefixArgs: [fixture], needsShell: false };
let root: string, workspace: string, reset: () => void;

beforeEach(() => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-profile-'));
  for (const name of ['sandbox', 'repo']) fs.mkdirSync(path.join(profile, name));
  root = fs.realpathSync.native(path.join(profile, 'sandbox'));
  workspace = fs.realpathSync.native(path.join(profile, 'repo'));
  fs.mkdirSync(path.join(workspace, '.git'));
  reset = setOpenCodeProbeSandbox(root, [fixture]);
});

afterEach(() => {
  reset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const appFolder = (user = root) => path.join(user, 'Lattice Aspect');
const probeArea = () => path.join(appFolder(), 'OpenCode probes');
const ledgerFile = () => path.join(appFolder(), 'OpenCode probe ledger', 'stages.sqlite');

function ledger<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(ledgerFile());
  try { return fn(db); } finally { db.close(); }
}

const reserve = () => allocateOpenCodeProbeStage(workspace, { standIn: true }, binary);
const orphan = () => ledger(db => db.prepare('UPDATE stages SET owner_pid = 0').run());
const count = () => ledger(db => db.prepare('SELECT count(*) AS total FROM stages').get()?.total);

function syntheticProfile() {
  const higher = path.join(root, 'higher'), user = path.join(higher, 'Local AppData'), windows = path.join(root, 'Windows');
  const identity = execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 4000, encoding: 'utf8' });
  const sid = /S-1-\d+(?:-\d+)+/.exec(identity)?.[0];
  if (!sid) throw new Error('The Windows test user SID is unavailable');
  fs.mkdirSync(higher);
  icacls(higher, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F');
  fs.mkdirSync(user);
  fs.mkdirSync(windows);
  reset();
  reset = setOpenCodeProbeSandbox(root, [fixture], { user, windows, sid });
  return { higher, user, sid };
}

describe('OpenCode probe stage storage', () => {
  it('routes only the registered stand-in to Local AppData, even with unrelated ancestor markers', async () => {
    for (const marker of ['.git', '.hg']) fs.mkdirSync(path.join(root, marker));
    const claudeSkill = path.join(root, '.claude', 'skills', 'synthetic');
    fs.mkdirSync(claudeSkill, { recursive: true });
    fs.writeFileSync(path.join(claudeSkill, 'SKILL.md'), 'Synthetic disabled compatibility skill');
    fs.mkdirSync(path.join(root, '.agents'));
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Foreign agent instructions');
    vi.stubEnv('AGENTIC_OS_TEMP', workspace);
    await expect(allocateOpenCodeProbeStage(workspace, { standIn: true }, { path: path.join(root, 'opencode.exe'), needsShell: false })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(allocateOpenCodeProbeStage(workspace, {}, binary)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(fs.existsSync(appFolder())).toBe(false);
    const stage = await reserve();
    expect(path.dirname(stage.root)).toBe(probeArea());
    expect(await stage.check()).toBe(true);
    expect(fs.readdirSync(workspace)).toEqual(['.git']);
    expect(count()).toBe(1);
    await stage.dispose();
    expect(fs.existsSync(stage.root)).toBe(false);
    expect(count()).toBe(0);
  });

  it.each([
    ['.opencode', true], ['opencode.json', false], ['opencode.jsonc', false], ['.opencode/opencode.json', false], ['.opencode/opencode.jsonc', false],
    ['.opencode/plugins', true], ['.opencode/agents', true], ['.opencode/skills', true], ['.agents/skills', true],
  ] as const)('refuses an ancestor %s before creating storage', async (marker, directory) => {
    const at = path.join(root, marker);
    fs.mkdirSync(directory ? at : path.dirname(at), { recursive: true });
    if (!directory) fs.writeFileSync(at, '{}');
    const kind = marker === '.agents/skills' ? 'skills' : 'settings';
    const blocked = marker.startsWith('.opencode/') ? path.join(root, '.opencode') : at;
    await expect(reserve()).rejects.toThrow(`OpenCode would load external ${kind} from “${blocked}”`);
    expect(fs.readdirSync(root)).toEqual([marker.split('/')[0]]);
    expect(fs.existsSync(at)).toBe(true);
  });

  it.skipIf(process.platform !== 'win32').each(['WD', 'AD', 'WA', 'WEA'])('allows a clean ancestor with Windows rights %s in both passes', async right => {
    const { higher } = syntheticProfile();
    icacls(higher, '/grant', `*S-1-5-11:(${right})`);
    const acl = icacls(higher);
    const stage = await reserve();
    expect(await stage.check()).toBe(true);
    await stage.dispose();
    expect(fs.existsSync(stage.root)).toBe(false);
    expect(icacls(higher)).toBe(acl);
  });

  it.skipIf(process.platform !== 'win32').each(['DC', 'DE', 'WDAC', 'WO'])('preserves the ancestor guard against Windows rights %s in both passes', async right => {
    const { higher, user } = syntheticProfile();
    icacls(higher, '/grant', `*S-1-5-11:(${right})`);
    await expect(reserve()).rejects.toThrow(`Windows could not safely check OpenCode discovery at “${higher}”`);
    expect(fs.existsSync(appFolder(user))).toBe(false);
    icacls(higher, '/remove:g', '*S-1-5-11');
    const stage = await reserve();
    try {
      icacls(higher, '/grant', `*S-1-5-11:(${right})`);
      await expect(stage.check('control')).rejects.toThrow(`Windows could not safely check OpenCode discovery at “${higher}”`);
    } finally { icacls(higher, '/remove:g', '*S-1-5-11'); await stage.dispose(); }
  });

  it.skipIf(process.platform !== 'win32')('refuses a protected skill location without changing permissions', async () => {
    const { higher, user, sid } = syntheticProfile();
    const skills = path.join(higher, '.agents', 'skills');
    fs.mkdirSync(skills, { recursive: true });
    const file = path.join(skills, 'SKILL.md');
    fs.writeFileSync(file, 'Protected fixture skill');
    icacls(file, '/deny', `*${sid}:(R)`);
    try {
      const acl = icacls(file);
      expect(() => fs.readFileSync(file)).toThrow();
      const message = await reserve().then(() => '', (error: Error) => error.message);
      expect(message).toContain(`OpenCode would load external skills from “${skills}”`);
      expect(message).toContain('Use another runtime, or choose Trusted');
      expect(message).toContain('To keep Ask or Within scope, ask your Windows administrator');
      expect(message).not.toMatch(/move|relocate/i);
      expect(fs.existsSync(appFolder(user))).toBe(false);
      expect(icacls(file)).toBe(acl);
    } finally { icacls(file, '/remove:d', `*${sid}`); }
  });

  it.each(['.agents', '.agents/skills', '.opencode'])('refuses redirected %s at the link itself', async marker => {
    const link = path.join(root, marker);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'skills'));
    const secret = path.join(workspace, 'opencode.json');
    fs.writeFileSync(secret, 'protected fixture text');
    fs.symlinkSync(workspace, link, 'junction');
    await expect(reserve()).rejects.toThrow(`“${link}” is a link or a redirected location`);
    expect(fs.readFileSync(secret, 'utf8')).toBe('protected fixture text');
    expect(fs.existsSync(appFolder())).toBe(false);
  });

  it.skipIf(process.platform !== 'win32').each(['allocation', 'broker-ready', 'programdata', 'unverified cleanup'] as const)('blocks a source added at %s before dispatch, clears custody and backs off', async (when) => {
    const check = access.checkProbeAccess, external = path.join(probeArea(), 'opencode.jsonc');
    const accessChecks = vi.spyOn(access, 'checkProbeAccess');
    if (when === 'allocation' || when === 'unverified cleanup') accessChecks.mockImplementation(async (loc, phase) => {
      if (when === 'unverified cleanup' && phase.kind === 'stages' && !phase.create && !phase.verifyLaunch) return [];
      const accepted = await check(loc, phase);
      if (phase.kind === 'stages' && phase.create) fs.writeFileSync(external, '{}');
      return accepted;
    });
    const jobs = runtimeJobs as unknown as { start(): Promise<boolean>; ask: (...params: unknown[]) => Promise<unknown> };
    const dispatch = vi.spyOn(jobs, 'ask'), startRuntime = vi.spyOn(runtimeJobs, 'startRuntime'), endJob = vi.spyOn(runtimeJobs, 'endJob');
    if (when === 'broker-ready') {
      const start = jobs.start.bind(jobs);
      let readiness = 0;
      vi.spyOn(jobs, 'start').mockImplementation(async () => {
        const ready = await start();
        if (++readiness === 2) fs.writeFileSync(external, '{}');
        return ready;
      });
    }
    const custody = { blocked: () => false, reserve: vi.fn(), clear: vi.fn(), retain: vi.fn() };
    const pin = Object.assign(() => {}, { identity: randomUUID(), verify: async () => {} });
    let at = external;
    const environment = (home: string) => {
      if (when === 'programdata') {
        at = path.join(home, 'programdata', 'opencode', 'opencode.json');
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.writeFileSync(at, '{}');
      }
      return {};
    };
    const verify = () => verifyOpenCodeProjectIsolation(binary, pin, workspace, environment, { standIn: true, custody });
    try {
      const error = await verify().catch((error: Error) => error);
      expect(error).toHaveProperty('message', expect.stringContaining(`OpenCode would load external settings from “${at}”`));
      expect(dispatch.mock.calls.some(([, op]) => op === 'spawn-probe')).toBe(false);
      expect(endJob).not.toHaveBeenCalled();
      expect(custody.reserve).toHaveBeenCalledOnce();
      expect(custody.clear).toHaveBeenCalledExactlyOnceWith(custody.reserve.mock.calls[0]![0]);
      expect(custody.retain).not.toHaveBeenCalled();
      expect(startRuntime).toHaveBeenCalledOnce();
      const request = startRuntime.mock.calls[0]![1];
      expect(request.env).toContain(`ProgramData=${path.join(path.dirname(request.cwd), 'programdata')}`);
      expect(request.env).toContain('OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=true');
      if (when === 'unverified cleanup') {
        expect(error).toHaveProperty('message', expect.stringContaining('could not be cleared safely'));
        expect(error).toHaveProperty('cause.cause.message', expect.stringContaining('could not confirm ownership'));
        expect(count()).toBe(1);
      } else {
        expect(fs.readdirSync(probeArea())).toEqual(when === 'programdata' ? [] : ['opencode.jsonc']);
        expect(count()).toBe(0);
      }
      const checks = accessChecks.mock.calls.length;
      await expect(verify()).rejects.toMatchObject({ cause: (error as Error).cause, message: expect.stringContaining('Send again at or after') });
      expect(accessChecks).toHaveBeenCalledTimes(checks);
    } finally { runtimeJobs.stop(); }
  }, 45_000);

  it('refuses storage inside the target project even when the target has no marker', async () => {
    await expect(allocateOpenCodeProbeStage(root, { standIn: true }, binary)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('preserves the shared app parent ACL and refuses an untrusted existing parent without a fallback', async () => {
    const access = () => process.platform === 'win32' ? icacls(appFolder()) : fs.statSync(appFolder()).mode;
    const initial = await reserve();
    await initial.dispose();
    fs.unlinkSync(ledgerFile());
    fs.rmdirSync(path.dirname(ledgerFile()));
    fs.rmdirSync(probeArea());
    const before = access();
    const next = await reserve();
    expect(access()).toEqual(before);
    await next.dispose();

    const sentinel = path.join(appFolder(), 'keep');
    fs.writeFileSync(sentinel, 'shared app data');
    if (process.platform === 'win32') icacls(appFolder(), '/grant', '*S-1-5-11:(OI)(CI)(M)');
    else fs.chmodSync(appFolder(), 0o755);
    const untrusted = access();
    await expect(reserve()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(access()).toEqual(untrusted);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('shared app data');
  });

  it('refuses a redirected stage area and a hard-linked ledger', async () => {
    const initial = await reserve();
    await initial.dispose();
    const original = `${probeArea()}-original`;
    fs.renameSync(probeArea(), original);
    fs.symlinkSync(original, probeArea(), 'junction');
    await expect(reserve()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(fs.readdirSync(original)).toEqual([]);
    fs.unlinkSync(probeArea());
    fs.renameSync(original, probeArea());
    fs.linkSync(ledgerFile(), path.join(root, 'ledger-alias'));
    await expect(reserve()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(fs.readdirSync(probeArea())).toEqual([]);
  });

  it('sweeps only durable proof from the ledger and preserves a live creator and a named lookalike', async () => {
    const stage = await reserve();
    const bogus = path.join(path.dirname(stage.root), `.opencode-isolation-${randomUUID()}`);
    fs.mkdirSync(bogus);
    fs.writeFileSync(path.join(bogus, 'marker'), 'owned');
    fs.writeFileSync(path.join(stage.root, 'generated'), 'synthetic');
    await sweepOpenCodeProbeStages();
    expect(fs.existsSync(stage.root)).toBe(true);
    orphan();
    const external = path.join(root, 'opencode.json');
    fs.writeFileSync(external, '{}');
    await sweepOpenCodeProbeStages();
    expect(fs.existsSync(stage.root)).toBe(false);
    expect(fs.existsSync(path.join(bogus, 'marker'))).toBe(true);
    expect(fs.existsSync(external)).toBe(true);
    expect(count()).toBe(0);
  });

  it('keeps an unconfirmed generation on restart and refuses a different generation as proof', async () => {
    const stage = await reserve();
    const generation = randomUUID();
    stage.quarantine(generation);
    expect(() => stage.confirmEnded(randomUUID())).toThrow();
    await stage.dispose();
    expect(fs.existsSync(stage.root)).toBe(true);
    await expect(reserve()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    stage.confirmEnded(generation);
    orphan();
    await sweepOpenCodeProbeStages();
    expect(fs.existsSync(stage.root)).toBe(false);
  });

  it('retries a durably released stage left by a temporary Windows lock', async () => {
    const stage = await reserve();
    const accessChecks = vi.spyOn(access, 'checkProbeAccess');
    const remove = fs.rmdirSync;
    const lock = vi.spyOn(fs, 'rmdirSync').mockImplementation((file, options) => {
      if (file === stage.root) throw Object.assign(new Error('Synthetic lock'), { code: 'EBUSY' });
      return remove(file, options);
    });
    await expect(stage.dispose()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(accessChecks).toHaveBeenCalledTimes(1);
    expect(lock.mock.calls.filter(([file]) => file === stage.root)).toHaveLength(6);
    expect(count()).toBe(1);
    lock.mockRestore();
    await sweepOpenCodeProbeStages();
    expect(count()).toBe(0);
    expect(fs.existsSync(stage.root)).toBe(false);
  });

  it('leaves a replaced stage and a moved parent untouched', async () => {
    const stage = await reserve(), parent = path.dirname(stage.root);
    fs.renameSync(stage.root, `${stage.root}-original`);
    fs.mkdirSync(stage.root);
    fs.writeFileSync(path.join(stage.root, 'keep'), 'replacement');
    orphan();
    await sweepOpenCodeProbeStages();
    expect(fs.readFileSync(path.join(stage.root, 'keep'), 'utf8')).toBe('replacement');
    fs.renameSync(parent, `${parent}-moved`);
    fs.mkdirSync(parent);
    fs.renameSync(`${stage.root.replace(parent, `${parent}-moved`)}-original`, stage.root);
    await sweepOpenCodeProbeStages();
    expect(fs.existsSync(stage.root)).toBe(true);
    expect(count()).toBe(1);
  });

  it('caps unfinished stages across callers and limits attempts in a sweep', async () => {
    const stage = await reserve();
    const slot = ledger(db => db.prepare('SELECT area, area_id FROM stages').get()!);
    await expect(reserve()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await stage.dispose();
    const ids = Array.from({ length: MAX_PROBE_STAGES }, () => randomUUID());
    const roots = ids.slice(0, 3).map(id => path.join(probeArea(), `.opencode-isolation-${id}`));
    const loc = { app: appFolder(), area: probeArea(), ledger: path.dirname(ledgerFile()), file: ledgerFile(), synthetic: root };
    const accepted = await access.checkProbeAccess(loc, { kind: 'stages', roots, create: true });
    expect(accepted).toEqual(roots);
    ledger(db => {
      const insert = db.prepare('INSERT INTO stages (id, area, area_id, owner_pid, stage_id) VALUES (?, ?, ?, 0, ?)');
      for (const [index, id] of ids.entries()) insert.run(id, slot.area!, slot.area_id!, index < roots.length ? access.probeIdentity(roots[index]!, true)! : null);
    });
    const checks = vi.spyOn(access, 'checkProbeAccess');
    await sweepOpenCodeProbeStages();
    expect(count()).toBe(MAX_PROBE_STAGES - 3);
    expect(roots.every(stage => !fs.existsSync(stage))).toBe(true);
    expect(checks).toHaveBeenCalledTimes(2);
    expect(checks).toHaveBeenLastCalledWith(loc, { kind: 'stages', roots });
    await sweepOpenCodeProbeStages();
    expect(count()).toBe(MAX_PROBE_STAGES - 6);
  });

  it('stops a sweep before deleting anything from a tree above the entry budget', async () => {
    const stage = await reserve();
    for (let i = 0; i < 2048; i++) fs.writeFileSync(path.join(stage.root, `file-${i}`), '');
    orphan();
    await sweepOpenCodeProbeStages();
    expect(fs.readdirSync(stage.root)).toHaveLength(2048);
    expect(count()).toBe(1);
  });

  it('refuses allocation when all stage slots hold unverified leftovers', async () => {
    const stage = await reserve(), area = path.dirname(stage.root);
    const identity = ledger(db => db.prepare('SELECT area_id FROM stages').get()!.area_id!);
    await stage.dispose();
    ledger(db => {
      for (let i = 0; i < MAX_PROBE_STAGES; i++) {
        const id = randomUUID();
        fs.mkdirSync(path.join(area, `.opencode-isolation-${id}`));
        db.prepare('INSERT INTO stages (id, area, area_id, owner_pid) VALUES (?, ?, ?, 0)').run(id, area, identity);
      }
    });
    await expect(reserve()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(count()).toBe(MAX_PROBE_STAGES);
    expect(fs.readdirSync(area)).toHaveLength(MAX_PROBE_STAGES);
  });
});
