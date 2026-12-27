import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import type * as probeAccess from '../agents/managed/opencode-probe-access.js';
import { inspectProbeEvidence, isProbeBootId, windowsProbeFolders, type ProbeAccessPhase, type ProbeStoragePaths, type WindowsProbeFolders } from '../agents/managed/opencode-probe-access.js';
import type { ProbeEvidenceRequest, ProbeObservation } from '../agents/managed/opencode-probe-evidence.js';
import { setOpenCodeProbeSandbox } from '../agents/managed/opencode-probe-sandbox.js';
import { allocateOpenCodeProbeStage, sweepOpenCodeProbeStages } from '../agents/managed/opencode-probe-stage.js';

// Exercise the real ledger and directory identities with synthetic access checks and boot evidence.
vi.mock('../agents/managed/opencode-probe-access.js', async importOriginal => ({
  ...await importOriginal<typeof probeAccess>(),
  inspectProbeEvidence: vi.fn((rows: ProbeEvidenceRequest[]) => Promise.resolve({
    createdAt: '100',
    rows: rows.map(({ creator }) => ({ creator: creator.pid === 0 || creator.createdAt === '1' ? 'gone' : creator.createdAt === '100' ? 'live' : 'unknown' })),
  })),
  async checkProbeAccess(loc: ProbeStoragePaths, phase: ProbeAccessPhase) {
    if (phase.kind === 'stages') {
      if (phase.create) for (const root of phase.roots) fs.mkdirSync(root);
      return phase.roots;
    }
    if (phase.create) {
      fs.mkdirSync(loc.area, { recursive: true });
      fs.mkdirSync(loc.ledger, { recursive: true });
      fs.closeSync(fs.openSync(loc.file, 'a'));
    }
    fs.lstatSync(loc.file);
    return [];
  },
}));

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-probe-recovery-'));
  const dir = (name: string) => { const result = path.join(root, name); fs.mkdirSync(result); return result; };
  const folders: WindowsProbeFolders = { sid: 'S-1-5-21-1001', user: dir('user'), windows: dir('windows') };
  const workspace = dir('workspace'), script = path.join(root, 'stand-in.cjs');
  const bin = { path: process.execPath, prefixArgs: [script], needsShell: false };
  const allocate = (name = 'Previous agent') => allocateOpenCodeProbeStage(workspace, { standIn: true }, bin, { id: name === 'Previous agent' ? 'old-agent' : 'new-agent', name });
  const ledger = path.join(folders.user, 'Lattice Aspect', 'OpenCode probe ledger', 'stages.sqlite');
  const edit = <T>(action: (db: DatabaseSync) => T) => { const db = new DatabaseSync(ledger); try { return action(db); } finally { db.close(); } };
  const setFolders = (bootId?: string) => setOpenCodeProbeSandbox(root, [script], { ...folders, bootId });
  return { allocate, edit, setFolders };
}

it('migrates a legacy quarantine without inventing creator identity and sweeps it after a verified reboot', async () => {
  const { allocate, edit, setFolders } = fixture();
  const firstBoot = randomUUID(), secondBoot = randomUUID();
  const pending = () => edit(db => db.prepare('SELECT boot_id, stage_id FROM stages WHERE pending_job IS NOT NULL').all());
  let restore = setFolders();
  try {
    const old = await allocate();
    old.quarantine(randomUUID());
    edit(db => {
      for (const column of ['boot_id', 'owner_created', 'broker_pid', 'broker_created', 'agent_id', 'agent_name']) db.exec(`ALTER TABLE stages DROP COLUMN ${column}`);
    });
    restore();
    restore = setFolders(firstBoot);
    await expect(allocate('Next agent')).rejects.toThrow(/an agent the app has no name for.*earlier run of the app.*restart Windows/);
    expect(fs.existsSync(old.root)).toBe(true);
    expect(pending().map(row => row.boot_id)).toEqual([firstBoot]);

    restore();
    restore = setFolders(secondBoot);
    await sweepOpenCodeProbeStages();
    expect(fs.existsSync(old.root)).toBe(false);
    expect(pending()).toHaveLength(0);
    const next = await allocate();
    await next.dispose();
  } finally { restore(); }
}, 30_000);

it('uses creation identity instead of a reused PID and reclaims never-dispatched quarantine on the same boot', async () => {
  const { allocate, edit, setFolders } = fixture();
  const boot = randomUUID(), restore = setFolders(boot);
  try {
    const old = await allocate();
    const before = edit(db => db.prepare('SELECT owner_pid, owner_created, agent_id, agent_name, boot_id FROM stages').get());
    expect(before).toEqual({ owner_pid: process.pid, owner_created: '100', agent_id: 'old-agent', agent_name: 'Previous agent', boot_id: boot });
    await expect(allocate('Next agent')).rejects.toThrow(/Previous agent.*still running/);
    old.quarantine(randomUUID());
    await expect(allocate('Next agent')).rejects.toThrow(/Previous agent.*Stop this program/);
    edit(db => db.prepare('UPDATE stages SET owner_created = ? WHERE id = ?').run('1', old.id));
    await sweepOpenCodeProbeStages();
    expect(fs.existsSync(old.root)).toBe(false);
    const fresh = await allocate('Next agent');
    await fresh.dispose();
  } finally { restore(); }
}, 30_000);

it.each(['empty', 'absent'] as const)('reclaims an exact %s job and preserves live or uncertain jobs on the same boot', async job => {
  const { allocate, edit, setFolders } = fixture();
  const restore = setFolders(randomUUID()), generation = randomUUID();
  const broker = { pid: process.pid, createdAt: '200' };
  try {
    const old = await allocate();
    old.quarantine(generation);
    old.bindBroker(generation, broker);
    expect(() => old.bindBroker(generation, { ...broker, createdAt: '201' })).toThrow();
    edit(db => db.prepare('UPDATE stages SET owner_created = ? WHERE id = ?').run('1', old.id));
    const observations: ProbeObservation[] = [
      { creator: 'live' }, { creator: 'unknown' }, { creator: 'gone', broker: 'live' }, { creator: 'gone', broker: 'unknown' },
      { creator: 'gone', broker: 'gone', job: 'active' }, { creator: 'gone', broker: 'gone' },
      { creator: 'gone', broker: 'gone', job: 'unknown' },
    ];
    for (const seen of observations) {
      vi.mocked(inspectProbeEvidence).mockResolvedValueOnce({ createdAt: '100', rows: [seen] });
      await expect(allocate('Next agent')).rejects.toThrow(/Previous agent.*earlier run of the app.*also checks it with Windows/);
      expect(inspectProbeEvidence).toHaveBeenLastCalledWith([{ creator: { pid: process.pid, createdAt: '1' }, broker, generation }]);
      expect(fs.existsSync(old.root)).toBe(true);
    }
    vi.mocked(inspectProbeEvidence).mockResolvedValueOnce({ rows: [{ creator: 'unknown' }] });
    await expect(allocate('Next agent')).rejects.toThrow(/Previous agent.*old-agent.*also checks it with Windows/);
    expect(fs.existsSync(old.root)).toBe(true);
    vi.mocked(inspectProbeEvidence).mockResolvedValueOnce({ createdAt: '100', rows: [{ creator: 'gone', broker: 'gone', job }] });
    const fresh = await allocate('Next agent');
    expect(fs.existsSync(old.root)).toBe(false);
    expect(edit(db => db.prepare('SELECT id FROM stages').all())).toEqual([{ id: fresh.id }]);
    await fresh.dispose();
  } finally { restore(); }
}, 30_000);

it('admits a single creator when two allocators race with the same old ledger snapshot', async () => {
  const { allocate, edit, setFolders } = fixture();
  const restore = setFolders(randomUUID());
  try {
    const results = await Promise.allSettled([allocate(), allocate('Next agent')]);
    const [won] = results.filter(result => result.status === 'fulfilled');
    const [lost] = results.filter(result => result.status === 'rejected');
    expect(won).toBeDefined();
    expect(lost).toBeDefined();
    const rows = edit(db => db.prepare('SELECT id, agent_name FROM stages').all());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(won!.value.id);
    expect(lost!.reason.message).toContain(rows[0]?.agent_name);
    await won!.value.dispose();
  } finally { restore(); }
}, 30_000);

it.runIf(process.platform === 'win32')('reads the kernel boot GUID without opening the probe ledger', async () => {
  expect(isProbeBootId((await windowsProbeFolders()).bootId)).toBe(true);
}, 12_000);
