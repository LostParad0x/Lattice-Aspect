import fs from 'node:fs';
import path from 'node:path';
import { userInfo } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import net from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { PRODUCT_NAME } from '../../../shared/brand.js';
import { coded } from '../../lib/http.js';
import { isInside } from '../../lib/paths.js';
import type { ResolvedBinary } from '../../providers/common.js';
import { checkProbeAccess, inspectProbeEvidence, isProbeBootId, OpenCodeProbeLaunchRefusal, OpenCodeProbeLedgerRefusal, OpenCodeProbeStorageAccessRefusal, openCodeStorageRemedy, probeIdentity, probePath, sameProbePath, windowsProbeFolders, withProbeHelperBudget, type OpenCodeProbeLeg, type ProbeAccessPhase, type ProbeStoragePaths } from './opencode-probe-access.js';
import { OpenCodeProbeCleanupError, removeOpenCodeProbeStage } from './opencode-probe-cleanup.js';
import { openCodeProbeSandbox as sandbox } from './opencode-probe-sandbox.js';
import { isProbeGeneration, isProbePid, isProbeProcessCreation, type ProbeEvidenceRequest, type ProbeObservation, type ProbeProcessIdentity } from './opencode-probe-evidence.js';
import { OpenCodeProbeBlocked, probeAgentLabel, probeOwnerRefusal, type OpenCodeProbeAgent } from './opencode-probe-owner.js';

export const MAX_PROBE_STAGES = 8;
const SWEEP_STAGES = 3;
const SWEEP_ENTRIES = 2048;
const MAX_STARTUP_LEDGER_BYTES = 256n * 1024n;
const COMMON_STORAGE = 'Common Application Data (ProgramData)';
const LOCAL_STORAGE = 'Local AppData';
export const probeDirectoryRefusal = (detail?: string) => coded(`Lattice Aspect needs private OpenCode probe storage outside the project.${detail ? ` ${detail}` : ''} Nothing was sent.`, 'UNSUPPORTED');
const capacityRefusal = (agent?: OpenCodeProbeAgent) => new OpenCodeProbeBlocked(`The OpenCode probe area is full of unfinished stages, including a stage for ${probeAgentLabel(agent)}. Inspect the prior checks and the private probe area before retrying. A Windows restart lets Lattice Aspect recheck stages from the previous boot. Nothing was sent.`);

export interface OpenCodeIsolationOptions {
  standIn?: boolean;
  onLocation?: (message: string) => void;
}

interface ProbeLocations extends ProbeStoragePaths {
  windows?: string;
  bootId?: string;
}

// This name is a startup hint only. The SID from Windows and the protected ledger authorize every operation.
function startupSignal(base: string, user: string): string {
  const key = createHash('sha256').update(path.resolve(user).toLowerCase()).digest('hex');
  return path.join(base, PRODUCT_NAME, 'OpenCode probe ledger', `startup-${key}`);
}

function storagePaths(base: string, sid?: string, synthetic = sandbox?.root): ProbeStoragePaths {
  const app = path.join(base, PRODUCT_NAME);
  const area = path.join(app, 'OpenCode probes', ...(sid ? [sid] : []));
  const ledger = path.join(app, 'OpenCode probe ledger', ...(sid ? [sid] : []));
  return { app, area, ledger, file: path.join(ledger, 'stages.sqlite'), synthetic,
    ...(sid ? { common: { root: base, sid } } : {}) };
}

function productionStorageAllowed() {
  // A service subprocess from a test may inherit this guard. It can only deny production storage.
  return process.platform === 'win32' && !process.env.AOS_TEST_NO_REAL_OPENCODE_PROBES;
}

async function locations(): Promise<{ scope: string; common?: ProbeLocations; local?: ProbeLocations } | undefined> {
  if (sandbox && !sandbox.folders) return { scope: sandbox.root, local: storagePaths(sandbox.root) };
  if (!sandbox && !productionStorageAllowed()) return undefined;
  const { sid, user, common, windows, bootId } = sandbox?.folders ?? await windowsProbeFolders();
  const knownBase = (dir?: string): dir is string => !!dir && !!probePath(dir, true)?.stat && !isInside(windows, dir);
  const local = knownBase(user) ? { ...storagePaths(user), windows, bootId } : undefined;
  // Even an unusual known-folder configuration must keep the new and existing namespaces separate.
  const commonLoc = knownBase(common) && (!local || !overlaps(path.join(common, PRODUCT_NAME), local.app))
    ? { ...storagePaths(common, sid), signal: startupSignal(common, user), windows, bootId } : undefined;
  return { scope: sandbox?.root ?? sid, common: commonLoc, local };
}

const overlaps = (a: string, b: string) => isInside(a, b) || isInside(b, a);

function overlappingStorage(loc: ProbeLocations, workspace: string) {
  return [loc.area, loc.ledger, loc.signal].find(dir => dir !== undefined && overlaps(workspace, dir));
}

function safeStorageBase(loc: ProbeLocations, workspace?: string, allowMissing = false): boolean {
  if (!probePath(loc.area, true, allowMissing) || (loc.windows && isInside(loc.windows, loc.area))) return false;
  if (workspace && overlappingStorage(loc, workspace)) return false;
  return !loc.synthetic || [loc.area, loc.ledger, loc.signal].every(dir => dir === undefined || isInside(loc.synthetic!, dir));
}

type StageRow = {
  id: string; area: string; area_id: string; stage_id: string | null;
  owner_pid: number; pending_job: string | null; boot_id: string | null;
  owner_created: string | null; broker_pid: number | null; broker_created: string | null;
  agent_id: string | null; agent_name: string | null; swept: number;
};

function stagePath(row: StageRow, loc: ProbeLocations): string | undefined {
  if (!isProbeGeneration(row.id) || row.area !== loc.area) return undefined;
  return path.join(loc.area, `.opencode-isolation-${row.id}`);
}

function recordedAgent(row: StageRow): OpenCodeProbeAgent | undefined {
  if (row.agent_id?.length && row.agent_id.length <= 128) return { id: row.agent_id, name: row.agent_name?.slice(0, 160) };
  return undefined;
}

function priorBoot(row: StageRow, loc: ProbeLocations): boolean {
  return isProbeBootId(loc.bootId) && isProbeBootId(row.boot_id) && row.boot_id !== loc.bootId;
}

function recoverable(row: StageRow, loc: ProbeLocations, seen?: ProbeObservation): boolean {
  // The old kernel's job cannot survive reboot. Same-boot quarantine needs stronger evidence than a dead creator.
  if (priorBoot(row, loc)) return true;
  if (seen?.creator !== 'gone') return false;
  if (row.pending_job === null) return true;
  if (!isProbeGeneration(row.pending_job) || !isProbeProcessCreation(row.owner_created) || !isProbePid(row.owner_pid)) return false;
  // New-format intent with no broker binding could never have left the creator. Older rows lack this guarantee.
  if (row.broker_pid === null && row.broker_created === null) return true;
  if (!isProbePid(row.broker_pid) || !isProbeProcessCreation(row.broker_created) || seen.broker !== 'gone') return false;
  // A bound generation can launch only in the broker's non-breakaway job with kill-on-close set before
  // assigning any process and kept until its last handle closes. FILE_NOT_FOUND proves that exact job
  // has disappeared. A denied or failed lookup supplies no such proof.
  return seen.job === 'empty' || seen.job === 'absent';
}

function sameRow(a: StageRow, b: StageRow): boolean {
  return a.id === b.id && a.area === b.area && a.area_id === b.area_id && a.stage_id === b.stage_id
    && a.owner_pid === b.owner_pid && a.owner_created === b.owner_created && a.boot_id === b.boot_id
    && a.pending_job === b.pending_job && a.broker_pid === b.broker_pid && a.broker_created === b.broker_created
    && a.agent_id === b.agent_id && a.agent_name === b.agent_name;
}

function missing(file: string): boolean {
  try { return fs.lstatSync(file, { throwIfNoEntry: false }) === undefined; }
  catch { return false; }
}

function openSqlite() {
  return process.getBuiltinModule('node:sqlite') as { DatabaseSync: typeof DatabaseSync } | undefined;
}

function safeLedgerSidecars(file: string): boolean {
  const journal = `${file}-journal`;
  return (missing(journal) || !!probeIdentity(journal, false)) && missing(`${file}-wal`) && missing(`${file}-shm`);
}

// The managed service registers its data directory at boot. An empty file can request a recovery
// check, but carries no path, account, deletion authority or process identity.
let serviceData: { root: string; id: string } | undefined;
const bootHintName = 'opencode-probe-pending-v1';

function bootHintFile() {
  if (sandbox) return path.join(sandbox.root, bootHintName);
  return serviceData && probeIdentity(serviceData.root, true) === serviceData.id ? path.join(serviceData.root, bootHintName) : undefined;
}

/** The environment supplies a read-only hint. The Windows known folder and ACLs authorize recovery. */
function startupLedger(): { file: string; identity: string } | undefined {
  const user = sandbox ? sandbox.folders?.user ?? sandbox.root : productionStorageAllowed() ? process.env.LOCALAPPDATA : undefined;
  if (!user) return undefined;
  if ((sandbox?.folders?.common && isInside(sandbox.folders.common, user)) || !probePath(user, true)?.stat) return undefined;
  const { file } = storagePaths(user);
  const stat = probePath(file, false)?.stat;
  if (!stat || stat.size < 100n || stat.size > MAX_STARTUP_LEDGER_BYTES) return undefined;
  const identity = probeIdentity(file, false);
  // The immutable read ignores any rollback journal. Only an authorized open can recover it.
  if (!identity || !safeLedgerSidecars(file)) return undefined;
  // A redirected Local AppData hint may be outside the token owner’s home. Inspect the ledger
  // there only after Windows has independently resolved the real folder and verified its ACL.
  if (!sandbox) {
    try { if (!isInside(userInfo().homedir, user)) return { file, identity }; }
    catch { return { file, identity }; }
  }
  try {
    const sqlite = openSqlite();
    if (!sqlite) return undefined;
    const db = new sqlite.DatabaseSync(`${pathToFileURL(file).href}?mode=ro&immutable=1`, { readOnly: true });
    try {
      db.exec('PRAGMA trusted_schema=OFF');
      const table = db.prepare("PRAGMA main.table_list('stages')").get();
      if (table?.type === 'table' && table.strict === 1 && db.prepare('SELECT 1 FROM main.stages LIMIT 1').get() && probeIdentity(file, false) === identity) return { file, identity };
    } finally { db.close(); }
  } catch { /* No usable recovery hint. */ }
}

function commonStartupHint(): boolean {
  const wake = bootHintFile();
  return !!wake && !!probeIdentity(wake, false);
}

type StoragePhase = Extract<ProbeAccessPhase, { kind: 'storage' }>;
type Identity = { path: string; directory: boolean; id: string };

class Ledger {
  private constructor(readonly loc: ProbeLocations, private readonly identities: Identity[], readonly writable: boolean) {}

  static async qualify(loc: ProbeLocations, phase: StoragePhase, expectedFile?: string): Promise<Ledger> {
    if (!probePath(loc.file, false, phase.create) || (!phase.ledgerOnly && !safeStorageBase(loc, undefined, phase.create))) throw probeDirectoryRefusal();
    const directories = [loc.app, loc.ledger];
    if (loc.common) directories.push(loc.common.root, path.dirname(loc.ledger));
    if (loc.signal && !phase.ledgerOnly && (phase.create || probeIdentity(loc.signal, true))) directories.push(loc.signal);
    if (!phase.ledgerOnly) directories.push(loc.area, ...(loc.common ? [path.dirname(loc.area)] : []));
    const entries = [...directories.map(dir => ({ path: dir, directory: true })), { path: loc.file, directory: false }];
    const before = entries.map(entry => probeIdentity(entry.path, entry.directory));
    await checkProbeAccess(loc, phase);
    if (!phase.ledgerOnly && !safeLedgerSidecars(loc.file)) throw new OpenCodeProbeLedgerRefusal();
    const identities = entries.map((entry, i): Identity => {
      const id = probeIdentity(entry.path, entry.directory);
      if (!id || (before[i] && id !== before[i]) || (entry.path === loc.file && expectedFile && id !== expectedFile)) throw probeDirectoryRefusal();
      return { ...entry, id };
    });
    return new Ledger(loc, identities, !phase.ledgerOnly);
  }

  initialize(create: boolean) {
    this.write(db => {
      if (create) db.exec(`
        CREATE TABLE IF NOT EXISTS stages (
          id TEXT PRIMARY KEY, area TEXT NOT NULL, area_id TEXT NOT NULL, stage_id TEXT,
          owner_pid INTEGER NOT NULL, pending_job TEXT UNIQUE, swept INTEGER NOT NULL DEFAULT 0, boot_id TEXT,
          owner_created TEXT, broker_pid INTEGER, broker_created TEXT, agent_id TEXT, agent_name TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS stages_by_sweep ON stages (swept);`);
      const columns = db.prepare('PRAGMA table_info(stages)').all();
      for (const [column, type] of Object.entries({ boot_id: 'TEXT', owner_created: 'TEXT', broker_pid: 'INTEGER', broker_created: 'TEXT', agent_id: 'TEXT', agent_name: 'TEXT' })) {
        if (columns.length && !columns.some(info => info.name === column)) db.exec(`ALTER TABLE stages ADD COLUMN ${column} ${type}`);
      }
      // Backfill the boot on which a pre-upgrade record was first observed. It can only be reclaimed by a later boot.
      if (isProbeBootId(this.loc.bootId)) db.prepare('UPDATE stages SET boot_id = ? WHERE boot_id IS NULL').run(this.loc.bootId);
    });
  }

  markPending() {
    if (!this.loc.signal) return;
    for (const file of this.signalFiles()) {
      try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || probePath(file, false)?.stat?.size !== 0n) throw probeDirectoryRefusal();
      }
    }
  }

  private signalFiles(): string[] {
    const primary = path.join(this.loc.signal!, 'pending'), wake = bootHintFile();
    if (!sandbox && serviceData && !wake) throw probeDirectoryRefusal();
    return wake ? [wake, primary] : [primary];
  }

  clearIdleSignal() {
    if (!this.loc.signal || !this.writable || !this.identities.some(entry => entry.path === this.loc.signal)) return;
    // The row deletion has already committed. Holding the SQLite write lock prevents a new
    // reservation from publishing its marker between this empty check and unlink.
    this.write(db => {
      if (db.prepare('SELECT 1 FROM stages LIMIT 1').get()) return;
      for (const file of this.signalFiles()) {
        if (probePath(file, false)?.stat?.size === 0n) fs.unlinkSync(file);
      }
    });
  }

  isCurrent(): boolean {
    return this.identities.every(entry => probeIdentity(entry.path, entry.directory) === entry.id);
  }

  private open(readOnly: boolean) {
    const { file } = this.loc;
    if (!this.isCurrent()) throw probeDirectoryRefusal();
    if (!safeLedgerSidecars(file) || (!this.writable && !missing(`${file}-journal`))) throw probeDirectoryRefusal();
    const sqlite = openSqlite();
    if (!sqlite) throw probeDirectoryRefusal();
    return new sqlite.DatabaseSync(file, { readOnly });
  }

  read<T>(action: (db: DatabaseSync) => T): T {
    const db = this.open(true);
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;');
      return action(db);
    } finally { db.close(); }
  }

  hasRows() {
    return this.read(db => {
      const table = db.prepare("PRAGMA main.table_list('stages')").get();
      if (!table) return false; // A just-created empty file can be left by a crash before initialization.
      if (table.type !== 'table' || table.strict !== 1) throw probeDirectoryRefusal();
      return !!db.prepare('SELECT 1 FROM main.stages LIMIT 1').get();
    });
  }

  write<T>(action: (db: DatabaseSync) => T): T {
    if (!this.writable) throw probeDirectoryRefusal();
    const db = this.open(false);
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;');
      const result = action(db);
      db.exec('COMMIT;');
      return result;
    } finally { db.close(); } // Closing an unsuccessful transaction rolls it back.
  }
}

function rows(db: DatabaseSync): StageRow[] {
  return db.prepare('SELECT * FROM stages ORDER BY swept, rowid LIMIT ?').all(MAX_PROBE_STAGES + 1) as StageRow[];
}

type LedgerStage = { ledger: Ledger; row: StageRow };
type ObservedStage = LedgerStage & { seen?: ProbeObservation; safe: boolean };

function ledgerRows(ledger: Ledger): LedgerStage[] {
  return ledger.read(rows).map(row => ({ ledger, row }));
}

async function observeRows(snapshot: LedgerStage[]) {
  const current = snapshot.sort((a, b) => a.row.swept - b.row.swept).slice(0, MAX_PROBE_STAGES + 1);
  const requests: ProbeEvidenceRequest[] = current.map(({ ledger: { loc }, row }) => {
    const inspect = !priorBoot(row, loc) && (row.owner_pid === 0 || isProbePid(row.owner_pid));
    const creator = { pid: inspect ? row.owner_pid : 0, createdAt: isProbeProcessCreation(row.owner_created) ? row.owner_created : null };
    if (inspect && isProbePid(row.broker_pid) && isProbeProcessCreation(row.broker_created) && isProbeGeneration(row.pending_job)) {
      return { creator, broker: { pid: row.broker_pid, createdAt: row.broker_created }, generation: row.pending_job };
    }
    return { creator };
  });
  const evidence = await inspectProbeEvidence(requests);
  return {
    createdAt: evidence.createdAt,
    rows: current.map(({ ledger, row }, i): ObservedStage => ({
      ledger,
      row,
      seen: evidence.rows[i],
      safe: (row.owner_pid === 0 || isProbePid(row.owner_pid) || priorBoot(row, ledger.loc)) && recoverable(row, ledger.loc, evidence.rows[i]),
    })),
  };
}

function sameStage(row: StageRow, root: string): boolean {
  return !!row.stage_id && probeIdentity(row.area, true) === row.area_id && probeIdentity(root, true) === row.stage_id;
}

// First inventory this bounded tree, without crossing a link. Then remove only the observed entries, in reverse order.
// If a process added anything after enumeration, rmdir fails instead of recursing into it.
function removeTree(root: string, budget: { remaining: number }) {
  const entries: { file: string; directory: boolean; identity: string }[] = [];
  const limit = () => new OpenCodeProbeCleanupError('The OpenCode probe cleanup scan reached its limit. Nothing was sent.');
  const visit = (file: string, directory: boolean, depth: number) => {
    if (budget.remaining-- <= 0 || depth > 32) throw limit();
    const identity = probeIdentity(file, directory);
    if (!identity) throw new OpenCodeProbeCleanupError('The OpenCode probe folder contains a redirected or unverified entry.');
    entries.push({ file, directory, identity });
    if (!directory) return;
    const dir = fs.opendirSync(file);
    try {
      while (budget.remaining > 0) {
        const entry = dir.readSync();
        if (!entry) return;
        visit(path.join(file, entry.name), entry.isDirectory(), depth + 1);
      }
      throw limit();
    } finally { dir.closeSync(); }
  };
  visit(root, true, 0);
  for (const { file, directory, identity } of entries.reverse()) {
    if (probeIdentity(file, directory) !== identity) throw new OpenCodeProbeCleanupError('The OpenCode probe folder changed during cleanup.');
    if (directory) fs.rmdirSync(file);
    else fs.unlinkSync(file);
  }
}

async function sweep(ledger: Ledger, candidates: ObservedStage[], budget: { remaining: number }) {
  const { loc } = ledger;
  if (!safeStorageBase(loc)) return;
  const work = candidates.flatMap(({ row }) => {
    const root = stagePath(row, loc);
    if (!root) return [];
    // Rotate past locked/damaged entries so later passes can also try the others.
    ledger.write(db => db.prepare('UPDATE stages SET swept = ? WHERE id = ?').run(Date.now(), row.id));
    if (probeIdentity(row.area, true) !== row.area_id) return [];
    const absent = missing(root);
    return absent || sameStage(row, root) ? [{ row, root, absent }] : [];
  });
  if (!work.length) return;
  const accepted = new Set(await checkProbeAccess(loc, { kind: 'stages', roots: work.filter(item => !item.absent).map(item => item.root) }));
  for (const { row, root, absent } of work) {
    if (budget.remaining <= 0) break;
    if (!absent && !accepted.has(root)) continue;
    try {
      ledger.write(db => {
        const latest = db.prepare('SELECT * FROM stages WHERE id = ?').get(row.id) as StageRow | undefined;
        if (!latest || !sameRow(latest, row)) return;
        if (probeIdentity(row.area, true) !== row.area_id) return;
        if (!missing(root)) {
          if (absent || !sameStage(row, root)) return;
          removeTree(root, budget);
        }
        db.prepare('DELETE FROM stages WHERE id = ?').run(row.id);
      });
    } catch { /* Leave the proof for a future pass. */ }
  }
}

async function sweepObserved(evidence: Awaited<ReturnType<typeof observeRows>>) {
  const candidates = evidence.rows.filter(item => item.safe).slice(0, SWEEP_STAGES);
  const budget = { remaining: SWEEP_ENTRIES };
  for (const ledger of new Set(candidates.map(item => item.ledger))) {
    if (budget.remaining <= 0) break;
    await sweep(ledger, candidates.filter(item => item.ledger === ledger), budget).catch(() => undefined);
    ledger.clearIdleSignal();
  }
}

let admission: { agent?: OpenCodeProbeAgent } | undefined;

async function coordinate<T>(scope: string, run: () => Promise<T>, agent?: OpenCodeProbeAgent): Promise<T> {
  if (admission) throw probeOwnerRefusal(admission.agent, 'active');
  admission = { agent };
  let lock: net.Server | undefined;
  try {
    if (process.platform === 'win32') {
      // Exclusive OS name binding, with no protocol or clients. A crash releases the binding.
      // The stable SID scope covers both locations and every service process for this account.
      const name = createHash('sha256').update(scope.toLowerCase()).digest('hex');
      const server = lock = net.createServer({ pauseOnConnect: true }, socket => socket.destroy());
      await new Promise<void>((resolve, reject) => {
        server.on('error', reject);
        server.listen(`\\\\.\\pipe\\lattice-aspect-opencode-probes-${name}`, resolve);
      }).catch(() => { throw new OpenCodeProbeBlocked('Lattice Aspect could not reserve access to the OpenCode probe ledgers. Wait for the other service or cleanup to finish and retry. Nothing was sent.'); });
    }
    return await run();
  } finally {
    if (lock?.listening) await new Promise<void>(resolve => { lock!.close(() => resolve()); });
    admission = undefined;
  }
}

async function existingLedger(loc: ProbeLocations | undefined, expectedFile?: string, startup = false): Promise<Ledger | undefined> {
  if (!loc) return undefined;
  const stat = probePath(loc.file, false)?.stat;
  if (!stat || (startup && (stat.size < 100n || stat.size > MAX_STARTUP_LEDGER_BYTES))) return undefined;
  const refused = (error: unknown) => error instanceof OpenCodeProbeStorageAccessRefusal || (error as NodeJS.ErrnoException)?.code === 'UNSUPPORTED';
  try { return await Ledger.qualify(loc, { kind: 'storage', create: false }, expectedFile); }
  catch (error) {
    if (startup) return undefined;
    if (!refused(error)) throw error;
    // An inaccessible or replaced stage area cannot hide an independently authenticated ledger.
    return Ledger.qualify(loc, { kind: 'storage', create: false, ledgerOnly: true }, expectedFile).catch(error => {
      if (!refused(error)) throw error;
      return undefined;
    });
  }
}

function prepareExisting(ledger: Ledger): boolean {
  let pending: boolean;
  try { pending = ledger.hasRows(); }
  catch (error) {
    // An authenticated rollback journal may require recovery before a read-only connection can open it.
    if (!ledger.writable || missing(`${ledger.loc.file}-journal`)) throw error;
    ledger.initialize(false);
    return ledger.hasRows();
  }
  if (pending && ledger.writable) ledger.initialize(false);
  return pending;
}

let sweeping: Promise<void> | undefined;

/** Best-effort recovery for the current account. Fresh startup needs neither a helper nor a write. */
export function sweepOpenCodeProbeStages(dataDir?: string, priorProbeCustody = false): Promise<void> {
  if (dataDir && !sandbox && productionStorageAllowed()) {
    const id = probeIdentity(dataDir, true);
    serviceData = id ? { root: dataDir, id } : undefined;
  }
  if (sweeping) return sweeping;
  if (admission) return Promise.resolve();
  return sweeping = withProbeHelperBudget('startup', async () => {
    const hint = startupLedger();
    const commonHint = priorProbeCustody || commonStartupHint();
    if (!hint && !commonHint) return;
    const stores = await locations();
    if (!stores) return;
    await coordinate(stores.scope, async () => {
      const snapshot: LedgerStage[] = [];
      const localHint = hint && stores.local && sameProbePath(hint.file, stores.local.file) ? hint : undefined;
      for (const [loc, expected] of [[stores.common, undefined], [localHint || commonHint ? stores.local : undefined, localHint?.identity]] as const) {
        try {
          const ledger = await existingLedger(loc, expected, true);
          if (ledger && prepareExisting(ledger)) snapshot.push(...ledgerRows(ledger));
          else ledger?.clearIdleSignal();
        } catch { /* A damaged ledger cannot prevent recovery in the other namespace. */ }
      }
      if (snapshot.length) await sweepObserved(await observeRows(snapshot));
    });
  }).catch(() => undefined).finally(() => { sweeping = undefined; });
}

export interface OpenCodeProbeStage {
  readonly id: string;
  readonly root: string;
  /** Verify storage and executable discovery before launching a leg. */
  check(leg?: OpenCodeProbeLeg): Promise<boolean>;
  /** Durable before spawn. This generation remains quarantined across crashes until positively cleared. */
  quarantine(generation: string): void;
  bindBroker(generation: string, broker: ProbeProcessIdentity): void;
  /** Call only after the identified job is confirmed gone, or the starter proves it never launched. */
  confirmEnded(generation: string): void;
  dispose(): Promise<void>;
}

export async function allocateOpenCodeProbeStage(workspace: string, options: OpenCodeIsolationOptions, bin: ResolvedBinary, agent?: OpenCodeProbeAgent): Promise<OpenCodeProbeStage> {
  if (sandbox) {
    const directFixture = !bin.prefixArgs?.length && sandbox.nativeStandIn === bin.path;
    const scriptedFixture = options.standIn && bin.path === process.execPath && sandbox.fixtures.has(bin.prefixArgs?.[0] ?? '');
    if (bin.needsShell || (!directFixture && !scriptedFixture)) throw probeDirectoryRefusal();
  }
  if (sweeping) await sweeping;
  return withProbeHelperBudget('allocation', async () => {
    const stores = await locations().catch(() => undefined);
    if (!stores) throw probeDirectoryRefusal(`${COMMON_STORAGE} and ${LOCAL_STORAGE} could not be resolved for this Windows account.`);
    return coordinate(stores.scope, () => reserveStage(stores, workspace, agent, options.onLocation), agent);
  });
}

type Candidate = { ledger: Ledger } | { reason: string; discovery?: OpenCodeProbeLaunchRefusal };

async function qualifyCandidate(loc: ProbeLocations | undefined, workspace: string): Promise<Candidate> {
  if (!loc) return { reason: 'the Windows known folder is unavailable or redirected' };
  for (const [candidate, directory] of [[loc.area, true], [loc.file, false]] as const) {
    let invalid: string | undefined;
    if (!probePath(candidate, directory, true, at => { invalid = at; })) return { reason: `“${invalid ?? candidate}” is redirected, inaccessible, or has an unexpected file type` };
  }
  if (!safeStorageBase(loc, workspace, true)) return { reason: `“${overlappingStorage(loc, workspace) ?? loc.area}” overlaps the project or Windows` };
  try { return { ledger: await Ledger.qualify(loc, { kind: 'storage', create: true, verifyLaunch: true }) }; }
  catch (error) {
    if (error instanceof OpenCodeProbeLedgerRefusal) throw error;
    if (error instanceof OpenCodeProbeLaunchRefusal) return { discovery: error, reason: error.locationReason };
    if (error instanceof OpenCodeProbeStorageAccessRefusal) {
      if (error.discoveryAt) return { reason: `Windows could not safely check OpenCode discovery at “${error.discoveryAt}”` };
      if (error.detail) return { reason: error.detail };
    }
    return { reason: `Windows could not verify the probe storage or ledger at “${loc.area}” and “${loc.ledger}”` };
  }
}

async function reserveStage(stores: NonNullable<Awaited<ReturnType<typeof locations>>>, workspace: string, agent?: OpenCodeProbeAgent, onLocation?: (message: string) => void) {
  const first = await qualifyCandidate(stores.common, workspace);
  let ledger: Ledger, other: ProbeLocations | undefined;
  if ('ledger' in first) {
    ledger = first.ledger;
    other = stores.local;
  } else {
    if (!sandbox || sandbox.folders?.common) console.warn(`[opencode] Skipping ${COMMON_STORAGE} for probe storage. ${first.reason}`);
    const second = await qualifyCandidate(stores.local, workspace);
    if ('reason' in second) {
      if (sandbox && !sandbox.folders?.common && second.discovery) throw second.discovery;
      const detail = `${COMMON_STORAGE}: ${first.reason} Local AppData: ${second.reason}`;
      onLocation?.('Neither check folder qualified. ' + detail);
      if (first.discovery || second.discovery) throw new OpenCodeProbeLaunchRefusal(`Lattice Aspect could not select a private OpenCode check folder. ${detail} ${openCodeStorageRemedy} Nothing was sent.`);
      throw probeDirectoryRefusal(detail);
    }
    if (!sandbox || sandbox.folders?.common) onLocation?.('Lattice Aspect skipped ProgramData. ' + first.reason + ' The check will use Local AppData.');
    ledger = second.ledger;
    other = stores.common;
  }

  const { loc } = ledger;
  // The candidate is now selected. SQLite errors, custody and stage creation are terminal for this attempt.
  let ledgers: Ledger[], snapshot: LedgerStage[];
  try {
    ledger.initialize(true);
    ledgers = [ledger];
    const alternate = await existingLedger(other);
    if (alternate && overlappingStorage(alternate.loc, workspace)) {
      if (alternate.hasRows()) throw new OpenCodeProbeBlocked('The project overlaps private OpenCode storage that still records unfinished work. Choose a different project folder or finish the prior check, then retry. Nothing was sent.');
    } else if (alternate && prepareExisting(alternate)) {
      if (!alternate.writable) throw new OpenCodeProbeBlocked(`An OpenCode ledger in ${other?.common ? COMMON_STORAGE : LOCAL_STORAGE} still records unfinished stages. Restore access to its private probe area before retrying. Nothing was sent.`);
      ledgers.push(alternate);
    }
    snapshot = ledgers.flatMap(ledgerRows);
  } catch (error) {
    if (error instanceof OpenCodeProbeBlocked) throw error;
    throw probeDirectoryRefusal('A private probe ledger is unavailable.');
  }
  const evidence = await observeRows(snapshot);
  const createdAt = evidence.createdAt;
  if (!createdAt) {
    const unresolved = evidence.rows.find(entry => !entry.safe);
    if (unresolved) throw probeOwnerRefusal(recordedAgent(unresolved.row), 'prior');
    throw new OpenCodeProbeBlocked('Windows could not verify the process creation identity for the OpenCode safety check. Reopen Lattice Aspect and retry. Nothing was sent.');
  }
  await sweepObserved(evidence);
  const { area } = loc;
  const areaId = probeIdentity(area, true);
  if (!areaId || !safeStorageBase(loc, workspace)) throw probeDirectoryRefusal();
  const row: StageRow = { id: randomUUID(), area, area_id: areaId, stage_id: null, owner_pid: process.pid, owner_created: createdAt,
    pending_job: null, broker_pid: null, broker_created: null, boot_id: isProbeBootId(loc.bootId) ? loc.bootId : null,
    agent_id: agent?.id.slice(0, 128) ?? null, agent_name: agent?.name?.slice(0, 160) ?? null, swept: 0 };
  const root = stagePath(row, loc)!;
  // The account lock protects cross-ledger admissions. The selected ledger's transaction also protects
  // the final recheck and insert against same-ledger callers. Stage owners make only release/receipt updates.
  const elsewhere = ledgers.filter(item => item !== ledger).flatMap(ledgerRows);
  ledger.write(db => {
    const current = [...rows(db).map(row => ({ ledger, row })), ...elsewhere];
    for (const { ledger: source, row: other } of current) {
      if (priorBoot(other, source.loc) || other.owner_pid === 0 && other.pending_job === null) continue;
      // Evidence for an earlier row version cannot authorize an allocation against a later reservation.
      const observed = evidence.rows.find(entry => entry.ledger === source && sameRow(entry.row, other));
      if (!observed?.safe) throw probeOwnerRefusal(recordedAgent(other), observed?.seen?.creator === 'live' && other.pending_job === null ? 'active' : 'prior');
    }
    if (current.length >= MAX_PROBE_STAGES) throw capacityRefusal(recordedAgent(current[0]!.row));
    ledger.markPending();
    db.prepare('INSERT INTO stages (id, area, area_id, owner_pid, owner_created, boot_id, agent_id, agent_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, area, areaId, row.owner_pid, row.owner_created, row.boot_id, row.agent_id, row.agent_name);
  });
  try {
    if (probeIdentity(area, true) !== areaId || !missing(root)) throw probeDirectoryRefusal();
    const accepted = await checkProbeAccess(loc, { kind: 'stages', roots: [root], create: true });
    const identity = probeIdentity(root, true);
    if (!accepted.includes(root) || !identity || probeIdentity(area, true) !== areaId) throw probeDirectoryRefusal();
    const dir = fs.opendirSync(root);
    try { if (dir.readSync()) throw probeDirectoryRefusal(); } finally { dir.closeSync(); }
    ledger.write(db => db.prepare('UPDATE stages SET stage_id = ? WHERE id = ?').run(identity, row.id));
    row.stage_id = identity;
    return ownedStage(ledger, loc, row, root, workspace);
  } catch {
    // The reservation counts against the limit even if we crashed after mkdir but before persisting its identity.
    ledger.write(db => db.prepare('UPDATE stages SET owner_pid = 0 WHERE id = ?').run(row.id));
    throw probeDirectoryRefusal();
  }
}

function ownedStage(ledger: Ledger, loc: ProbeLocations, row: StageRow, root: string, workspace: string): OpenCodeProbeStage {
  const stillOwnsStage = () => ledger.isCurrent() && sameStage(row, root) && safeStorageBase(loc, workspace);
  const verify = async (verifyLaunch: boolean, leg?: OpenCodeProbeLeg) => {
    if (!stillOwnsStage()) return false;
    try {
      const accepted = await checkProbeAccess(loc, { kind: 'stages', roots: [root], ...(verifyLaunch ? { verifyLaunch, leg } : {}) });
      return accepted.includes(root) && stillOwnsStage();
    } catch (error) {
      if (verifyLaunch && error instanceof OpenCodeProbeLaunchRefusal) throw error;
      return false;
    }
  };
  const job = (expected: string | null, next: string | null) => ledger.write(db => {
    if (!sameStage(row, root) || (next !== null && (!isProbeGeneration(next) || !safeStorageBase(loc, workspace))) ||
      db.prepare('UPDATE stages SET pending_job = ?, broker_pid = NULL, broker_created = NULL WHERE id = ? AND owner_pid = ? AND owner_created = ? AND stage_id = ? AND pending_job IS ?')
        .run(next, row.id, row.owner_pid, row.owner_created, row.stage_id, expected).changes !== 1) throw probeDirectoryRefusal();
    row.pending_job = next;
  });
  return {
    id: row.id,
    root,
    check: leg => verify(true, leg),
    quarantine: generation => job(null, generation),
    bindBroker: (generation, broker) => ledger.write(db => {
      if (!isProbePid(broker.pid) || !isProbeProcessCreation(broker.createdAt) || !sameStage(row, root) ||
        db.prepare('UPDATE stages SET broker_pid = ?, broker_created = ? WHERE id = ? AND owner_pid = ? AND owner_created = ? AND stage_id = ? AND pending_job = ? AND broker_pid IS NULL AND broker_created IS NULL')
          .run(broker.pid, broker.createdAt, row.id, row.owner_pid, row.owner_created, row.stage_id, generation).changes !== 1) throw probeDirectoryRefusal();
    }),
    confirmEnded: generation => job(generation, null),
    async dispose() {
      if (row.pending_job !== null) return;
      try {
        // After the job ends, check the private ACL once. Each retry still checks the exact identities.
        if (!await verify(false)) throw new OpenCodeProbeCleanupError(`Lattice Aspect could not confirm ownership of the disposable OpenCode safety check folder. Check the private probe folder in ${loc.common ? COMMON_STORAGE : LOCAL_STORAGE} and retry. Nothing was sent.`);
        await removeOpenCodeProbeStage(root, stillOwnsStage, () => {
          if (!sameStage(row, root)) throw new OpenCodeProbeCleanupError('The OpenCode probe folder changed before cleanup. Nothing was sent.');
          removeTree(root, { remaining: SWEEP_ENTRIES });
        });
        ledger.write(db => db.prepare('DELETE FROM stages WHERE id = ? AND owner_pid = ? AND owner_created = ? AND pending_job IS NULL').run(row.id, row.owner_pid, row.owner_created));
        ledger.clearIdleSignal();
      } finally {
        ledger.write(db => db.prepare('UPDATE stages SET owner_pid = 0 WHERE id = ? AND owner_pid = ? AND owner_created = ? AND pending_job IS NULL').run(row.id, row.owner_pid, row.owner_created));
      }
    },
  };
}
