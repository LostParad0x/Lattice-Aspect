import type * as childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { setOpenCodeProbeSandbox } from '../agents/managed/opencode-probe-sandbox.js';
import { checkProbeAccess, withProbeHelperBudget } from '../agents/managed/opencode-probe-access.js';
import { sweepOpenCodeProbeStages } from '../agents/managed/opencode-probe-stage.js';

const subprocess = vi.hoisted(() => vi.fn(() => { throw new Error('Startup must not launch a subprocess'); }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof childProcess>();
  const methods = { exec: subprocess, execSync: subprocess, execFile: subprocess, execFileSync: subprocess, fork: subprocess, spawn: subprocess, spawnSync: subprocess };
  return { ...actual, ...methods, default: { ...actual, ...methods } };
});

afterEach(() => {
  subprocess.mockClear();
  vi.restoreAllMocks();
});

it.skipIf(process.platform !== 'win32').each([['startup', 24_000], ['allocation', 56_000]] as const)('shares the %s deadline across both storage candidates', async (phase, budget) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-deadline-'));
  const loc = { app: root, area: root, ledger: root, file: path.join(root, 'stages.sqlite'), synthetic: root };
  const reset = setOpenCodeProbeSandbox(root, []);
  const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
  try {
    await withProbeHelperBudget(phase, async () => {
      now.mockReturnValue(1_000 + budget);
      await expect(checkProbeAccess(loc, { kind: 'storage', create: false })).rejects.toThrow('timed out');
      expect(subprocess).not.toHaveBeenCalled();
    });
  } finally { reset(); fs.rmSync(root, { recursive: true, force: true }); }
});

it.each(['absent', 'empty', 'redirected', 'hard-linked'] as const)('starts without subprocesses or disk writes for an %s probe ledger', async kind => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-startup-')));
  const ledger = path.join(root, 'Lattice Aspect', 'OpenCode probe ledger');
  const file = path.join(ledger, 'stages.sqlite');
  if (kind !== 'absent') {
    const directory = kind === 'redirected' ? path.join(root, 'redirected') : ledger;
    fs.mkdirSync(directory, { recursive: true });
    const db = new DatabaseSync(path.join(directory, 'stages.sqlite'));
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE stages (id TEXT PRIMARY KEY) STRICT;');
      if (kind !== 'empty') db.exec("INSERT INTO stages VALUES ('untrusted');");
    } finally { db.close(); }
    if (kind === 'hard-linked') fs.linkSync(file, path.join(root, 'alias'));
    if (kind === 'redirected') {
      fs.mkdirSync(path.dirname(ledger));
      fs.symlinkSync(directory, ledger, 'junction');
    }
  }
  const entries = () => fs.readdirSync(root, { recursive: true }).sort();
  const before = entries();
  const beforeFile = kind === 'empty' ? { bytes: fs.readFileSync(file), time: fs.statSync(file, { bigint: true }).mtimeNs } : undefined;
  const reset = setOpenCodeProbeSandbox(root, []);
  const load = vi.spyOn(process, 'getBuiltinModule');
  const mutations = [
    vi.spyOn(fs, 'mkdirSync'), vi.spyOn(fs, 'writeFileSync'), vi.spyOn(fs, 'writeSync'),
    vi.spyOn(fs, 'renameSync'), vi.spyOn(fs, 'rmdirSync'), vi.spyOn(fs, 'unlinkSync'),
    vi.spyOn(fs.promises, 'mkdir'), vi.spyOn(fs.promises, 'writeFile'),
  ];
  try {
    await sweepOpenCodeProbeStages();
    expect(subprocess).not.toHaveBeenCalled();
    for (const mutation of mutations) expect(mutation).not.toHaveBeenCalled();
    expect(load.mock.calls.filter(([id]) => id === 'node:sqlite')).toHaveLength(kind === 'empty' ? 1 : 0);
    expect(entries()).toEqual(before);
    if (beforeFile) {
      expect(fs.readFileSync(file)).toEqual(beforeFile.bytes);
      expect(fs.statSync(file, { bigint: true }).mtimeNs).toBe(beforeFile.time);
      expect(fs.readdirSync(ledger)).toEqual(['stages.sqlite']);
    }
  } finally { reset(); }
});

it.each(['absent', 'zero-length', 'foreign'] as const)('starts idle with a %s synthetic Common Application Data ledger', async kind => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-startup-common-')));
  const common = path.join(root, 'common'), user = path.join(root, 'user'), windows = path.join(root, 'windows');
  for (const folder of [common, user, windows]) fs.mkdirSync(folder);
  const sid = 'S-1-5-21-1234', foreign = 'S-1-5-21-4321';
  if (kind !== 'absent') {
    const ledger = path.join(common, 'Lattice Aspect', 'OpenCode probe ledger', kind === 'foreign' ? foreign : sid);
    fs.mkdirSync(ledger, { recursive: true });
    fs.writeFileSync(path.join(ledger, 'stages.sqlite'), kind === 'foreign' ? Buffer.alloc(1024) : '');
  }
  const reset = setOpenCodeProbeSandbox(root, [], { sid, common, user, windows }, true);
  const load = vi.spyOn(process, 'getBuiltinModule');
  const stat = vi.spyOn(fs, 'lstatSync');
  const scan = vi.spyOn(fs, 'readdirSync');
  try {
    await sweepOpenCodeProbeStages();
    expect(subprocess).not.toHaveBeenCalled();
    expect(load.mock.calls.filter(([id]) => id === 'node:sqlite')).toHaveLength(0);
    expect(stat.mock.calls.some(([at]) => typeof at === 'string' && at.includes(foreign))).toBe(false);
    expect(scan).not.toHaveBeenCalled();
  } finally { reset(); }
});

it('refuses a forged synthetic root before the helper can apply an ACL', async () => {
  const forged = path.join(path.dirname(os.tmpdir()), `probe-forged-${process.pid}`);
  const loc = { app: path.join(forged, 'Lattice Aspect'), area: path.join(forged, 'area'), ledger: path.join(forged, 'ledger'), file: path.join(forged, 'ledger', 'stages.sqlite'), synthetic: forged };
  await expect(checkProbeAccess(loc, { kind: 'storage', create: true })).rejects.toMatchObject({ detail: expect.stringContaining('file sandbox') });
  expect(fs.existsSync(forged)).toBe(false);
});

it('refuses a forged destination under a valid synthetic root before the helper starts', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-destination-')));
  const reset = setOpenCodeProbeSandbox(root, []);
  const forged = path.join(path.dirname(root), `probe-escape-${process.pid}`);
  const loc = { app: forged, area: path.join(forged, 'area'), ledger: path.join(forged, 'ledger'), file: path.join(forged, 'ledger', 'stages.sqlite'), synthetic: root };
  try {
    await expect(checkProbeAccess(loc, { kind: 'storage', create: true })).rejects.toMatchObject({ detail: expect.stringContaining('file sandbox') });
    expect(subprocess).not.toHaveBeenCalled();
    expect(fs.existsSync(forged)).toBe(false);
  } finally { reset(); fs.rmSync(root, { recursive: true, force: true }); }
});

it('refuses an omitted synthetic root in test mode before the helper starts', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-no-root-')));
  const loc = { app: root, area: root, ledger: root, file: path.join(root, 'stages.sqlite') };
  try {
    await expect(checkProbeAccess(loc, { kind: 'storage', create: false })).rejects.toMatchObject({ detail: expect.stringContaining('must name this test file') });
    expect(subprocess).not.toHaveBeenCalled();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
