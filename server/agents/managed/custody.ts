import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CustodyRecord, ManagedAction, ManagedSession, ManagedState, OwnedProcessIdentity, RuntimeTree } from '../../../shared/unified.js';
import { writeDurable, type DurableWriter } from '../../orchestration/store.js';
import { coded } from '../../lib/http.js';
import { isInside } from '../../lib/paths.js';
import { inspectWindowsProcess, type ProcessObservation } from './windows-process.js';
import type { AgentTurn } from '../../../shared/types.js';

const settled = (record: CustodyRecord) => ['released', 'attested'].includes(record.state);
/** Bounded, identity-only evidence of a generation's process tree (runtime-job.ts). */
function validTree(tree: RuntimeTree | undefined): boolean {
  if (tree === undefined) return true;
  const entry = (p: any) => Number.isSafeInteger(p?.pid) && p.pid > 0 && /^\d{1,20}$/.test(p.createdAt) && ['fs-helper', 'mxc-launcher', 'other'].includes(p.role) && (p.executable === undefined || typeof p.executable === 'string' && p.executable.length < 32768) && (p.reason === undefined || typeof p.reason === 'string' && p.reason.length <= 300) && (p.ended === undefined || ['agentic-os', 'user'].includes(p.ended.by) && typeof p.ended.at === 'string' && typeof p.ended.result === 'string');
  const exit = tree?.atExit;
  return !!tree && ['attached', 'unavailable'].includes(tree.job) && [tree.helpers, tree.blockers].every(list => list === undefined || Array.isArray(list) && list.length <= 16 && list.every(entry)) && (tree.checkedAt === undefined || typeof tree.checkedAt === 'string') && (tree.endedJob === undefined || typeof tree.endedJob === 'boolean')
    && (exit === undefined || Number.isSafeInteger(exit.live) && exit.live >= 0 && typeof exit.at === 'string' && (exit.survivors === undefined || Array.isArray(exit.survivors) && exit.survivors.length <= 16 && exit.survivors.every(entry)));
}
/** Herdr H1 (2026-11-06): the generation's own Windows job was readable and had no live member when its runtime exited. */
const jobEmpty = (tree: RuntimeTree | undefined) => !!tree && validTree(tree) && tree.job === 'attached' && tree.atExit?.live === 0;
const JOB_EMPTY = 'Windows showed none of the programs it started still running. A program that broke away on purpose, or was started through a Windows service, COM or WMI, wouldn\'t show up in this check.';
const now = () => new Date().toISOString();
export type ProcessInspector = (
  pid: number,
  expected?: OwnedProcessIdentity,
  end?: boolean,
  backend?: CustodyRecord['custodyBackend'],
) => Promise<ProcessObservation>;

/** One pairing rule for ordinary boot, legacy import and offline copy validation. A pending
 * reservation can precede the operational generation write, but never a process/input effect. */
export function custodyPairing(session: ManagedSession, actions: ManagedAction[], record: CustodyRecord): 'matched' | 'reservation-ahead' | 'invalid' | 'warm' {
  if (record.provider !== session.provider || path.resolve(record.cwd).toLowerCase() !== path.resolve(session.cwd).toLowerCase() || record.nativeId && session.binding.nativeId && record.nativeId !== session.binding.nativeId) return 'invalid';
  const sends = actions.filter(a => a.sessionId === session.id && a.kind === 'send');
  // A runtime started ahead of a send (package C): reserved under the id its send will have, before that send exists. Until
  // an action with that id carries its generation it belongs to no turn, so it pairs as warm (ended and put back at boot);
  // once one does, it is that action's record and pairs by the rule below like any other.
  if (record.warm && !record.submitted && !sends.some(a => a.id === record.actionId && a.generation === record.generation)) return 'warm';
  const latest = [...sends].reverse().find(a => a.generation || ['transmitting', 'unknown', 'acknowledged'].includes(a.delivery));
  const recorded = sends.find(a => a.id === record.actionId), active = sends.find(a => a.id === session.activeAction && a.generation);
  const ahead = recorded && !recorded.generation && ['pending', 'held', 'failed', 'cancelled'].includes(recorded.delivery) && !record.submitted && !record.processes.length && !active && (!latest || sends.indexOf(recorded) > sends.indexOf(latest)) && (!session.binding.generation || session.binding.generation === latest?.generation);
  if (ahead) return 'reservation-ahead';
  if (latest && (latest.id !== record.actionId || latest.generation && latest.generation !== record.generation) || active && active.id !== record.actionId || session.binding.generation && session.binding.generation !== record.generation) return 'invalid';
  return 'matched';
}
function importAction(session: ManagedSession, actions: ManagedAction[]) {
  const latest = [...actions].reverse().find(a => a.sessionId === session.id && a.kind === 'send' && (a.generation || ['transmitting', 'unknown', 'acknowledged'].includes(a.delivery)));
  if (!latest || latest.custody && settled(latest.custody) || session.exitConfirmedFor === latest.id || session.recovery?.actionId === latest.id && !['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested', 'unknown'].includes(session.execution)) return;
  return ['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested', 'unknown'].includes(session.execution) || !latest.terminalResult && ['transmitting', 'unknown'].includes(latest.delivery) ? latest : undefined;
}

/** Restore and startup must accept exactly the same evidence before classifying a record as settled. */
export function readCustodyRecords(file: string): CustodyRecord[] {
  if (fs.statSync(file).size > 8_000_000) throw new Error('Custody ledger exceeds its bounded schema');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (value.version !== 1 || !Array.isArray(value.records) || value.records.length > 1500) throw new Error('Unsupported custody ledger');
  const sessions = new Set<string>();
  for (const record of value.records as CustodyRecord[]) {
    if (record.origin === 'recovery') {
      if (!/^recovery_[0-9a-f-]{36}$/.test(record.sessionId) || typeof record.recoverySessionId !== 'string' || !record.recoverySessionId) throw new Error('Invalid recovery custody identity');
    } else if (record.origin !== undefined && (record.origin !== 'legacy' || record.sessionId !== record.actionId || !/^turn_[a-z0-9_-]+$/i.test(record.actionId))) throw new Error('Invalid legacy custody identity');
    if (record.version !== 1 || typeof record.sessionId !== 'string' || typeof record.actionId !== 'string' || typeof record.cwd !== 'string' || typeof record.generation !== 'string' || !['claude', 'codex', 'antigravity', 'grok', 'cursor', 'local', 'opencode'].includes(record.provider) || !Number.isSafeInteger(record.revision) || !['reserved', 'owned', 'cleanup-pending', 'released', 'attested'].includes(record.state) || !Array.isArray(record.processes) || record.processes.length > 4 || sessions.has(record.sessionId)) throw new Error('Invalid custody identity');
    for (const p of record.processes) if (!Number.isSafeInteger(p.pid) || p.pid < 1 || !/^\d{1,20}$/.test(p.createdAt) || typeof p.executable !== 'string' || !['same', 'gone', 'reused', 'inaccessible'].includes(p.observed)) throw new Error('Invalid recorded process identity');
    if (!path.isAbsolute(record.cwd) || typeof record.submitted !== 'boolean' || !['not-submitted', 'runtime-cleanup', 'unresolved', 'user-attested'].includes(record.descendants) || record.state === 'attested' && (record.attestation?.source !== 'user' || record.attestation.acceptedUncertainty !== true || !record.attestation.note || record.descendants !== 'user-attested') || record.state === 'released' && (record.processes.some(p => p.observed === 'same') || record.submitted && record.descendants !== 'runtime-cleanup')) throw new Error('Invalid custody resolution evidence');
    if (record.nativeIdentityReserved !== undefined && (record.nativeIdentityReserved !== true || record.provider !== 'claude' || !record.nativeId || record.submitted)) throw new Error('Invalid reserved native identity evidence');
    if (record.access !== undefined && record.access !== 'read' && record.access !== 'write') throw new Error('Invalid custody access');
    if (record.openCodeProbe !== undefined && (record.provider !== 'opencode' || record.warm || record.submitted || record.processes.length || !/^[0-9a-f-]{36}$/.test(record.openCodeProbe))) throw new Error('Invalid OpenCode safety check custody');
    if (!validTree(record.tree)) throw new Error('Invalid runtime process tree evidence');
    if (record.custodyBackend !== undefined && record.custodyBackend !== 'rust-broker' && record.custodyBackend !== 'runtime-jobs') throw new Error('Invalid custody backend');
    if (record.ending && (typeof record.ending.key !== 'string' || record.ending.key.length < 8 || !['requested', 'completed', 'unconfirmed'].includes(record.ending.state))) throw new Error('Invalid runtime ending intent');
    if (record.detachedAtQuit && (record.detachedAtQuit.source !== 'user' || record.detachedAtQuit.actionId !== record.actionId || record.detachedAtQuit.generation !== record.generation || record.detachedAtQuit.scope !== record.cwd || typeof record.detachedAtQuit.boot !== 'string' || !Number.isFinite(Date.parse(record.detachedAtQuit.at)))) throw new Error('Invalid explicit Quit custody record');
    // a runtime started ahead of a send (package C): never submitted, never legacy, read-only, and the record it replaced
    // (put back when it ends unused) was a settled one of the same session
    if (record.warm !== undefined && (typeof record.warm !== 'object' || record.warm === null || !Number.isFinite(Date.parse(record.warm.at)) || record.submitted || record.origin !== undefined || record.access !== 'read' || record.warm.prior !== undefined && (typeof record.warm.prior !== 'object' || record.warm.prior === null || record.warm.prior.sessionId !== record.sessionId || !settled(record.warm.prior) || record.warm.prior.warm !== undefined))) throw new Error('Invalid warm runtime custody record');
    sessions.add(record.sessionId);
  }
  return value.records;
}

/** A durable ownership journal belonging to the existing dispatcher. It records no command payloads,
 * secrets or environment. One latest custody record per managed session; prior resolved records are
 * copied to their immutable action history before the next reservation replaces them. */
export class RuntimeCustody {
  readonly file: string;
  private records: CustodyRecord[] = [];
  unavailable?: string;
  private readable = true;
  private detached = false;
  private retryableReservation = false;
  private readonly endings = new Map<string, { key: string; promise: Promise<CustodyRecord> }>();
  constructor(dir: string, state: ManagedState, private readonly writer: DurableWriter = writeDurable, private readonly inspectProcess: ProcessInspector = inspectWindowsProcess) {
    this.file = path.join(dir, 'custody.json');
    if (fs.existsSync(this.file)) {
      try {
        this.records = readCustodyRecords(this.file);
      } catch (error) { this.readable = false; this.unavailable = `Custody cannot be read safely: ${(error as Error).message}. Every execution route is fenced; recover a full matching data copy.`; }
    }
    if (!this.readable) return;
    if (this.records.some(record => record.origin === 'recovery' ? state.sessions.some(s => s.id === record.sessionId) : !record.origin && !state.sessions.some(session => session.id === record.sessionId))) { this.readable = false; this.unavailable = 'Custody names a session absent from the operational ledger. Scope authority is incomplete; preserve and recover the full matching data folder.'; return; }
    // Round-1 data has no durable PID authority. Migrate uncertainty, never fabricate process exit.
    let imported = false, restoredWarm = false;
    for (const session of state.sessions) {
      const existing = this.get(session.id);
      if (existing) {
        const pairing = custodyPairing(session, state.actions, existing);
        if (pairing === 'invalid') {
          this.readable = false; this.unavailable = 'Custody and operational action/generation/scope do not match. All writers are fenced. Preserve the full folder and recover a matching data copy; an older released record is not current exit evidence.'; return;
        }
        if (existing.openCodeProbe && !settled(existing)) {
          existing.state = 'cleanup-pending';
          existing.detail = 'When Lattice Aspect last ran, it couldn’t confirm the OpenCode safety check had stopped. Check it yourself, then confirm it has stopped in this agent’s Unfinished programs.';
        }
        if (pairing === 'reservation-ahead' && !settled(existing)) existing.detail = 'Lattice Aspect stopped while it was getting ready to send a message here, and the message wasn’t sent. This folder stays locked until you check it and confirm nothing is running. Other folders aren’t affected.';
        // a runtime started ahead of a send that no send adopted before the restart (package C): already ended, its earlier
        // record goes back now; still unresolved, the service looks at its recorded processes once it has started (warmAtBoot)
        if (pairing === 'warm') { if (settled(existing)) { this.records = this.records.filter(r => r !== existing).concat(existing.warm?.prior ? [structuredClone(existing.warm.prior)] : []); restoredWarm = true; } else this.warmAtBoot.push(session.id); }
        continue;
      }
      const action = importAction(session, state.actions);
      if (!action) continue;
      this.records.push({ version: 1, sessionId: session.id, actionId: action.id, provider: session.provider, nativeId: session.binding.nativeId, cwd: session.cwd, generation: action.generation ?? session.binding.generation ?? randomUUID(), revision: 1, createdAt: now(), updatedAt: now(), submitted: true, state: 'cleanup-pending', processes: [], descendants: 'unresolved', detail: 'Lattice Aspect didn’t save exactly which program this was before it stopped, so it can’t end it on its own. Check the AI tool and the programs it started, then confirm they have stopped.' });
      imported = true;
    }
    if (restoredWarm || this.records.length && (imported || !fs.existsSync(this.file))) { try { this.save(); } catch { /* fence, retain all identity hints for recovery */ } }
  }
  /** Sessions whose runtime started ahead of a send was still unresolved when this service started (package C): the service
   * looks at each recorded process by its exact identity once it is up (reconcileWarm). */
  readonly warmAtBoot: string[] = [];
  private save() {
    if (this.detached) throw coded('This service has released its durable custody authority.', 'UNAVAILABLE');
    try { const text = JSON.stringify({ version: 1, records: this.records }); if (Buffer.byteLength(text) > 8_000_000) throw new Error('Custody ledger exceeds its finite bound'); this.writer(this.file, text); this.unavailable = undefined; }
    catch (error) { this.unavailable = `Custody persistence failed: ${(error as Error).message}. Ownership remains held; no new work is allowed.`; throw error; }
  }
  private change(record: CustodyRecord, fn: (next: CustodyRecord) => void): CustodyRecord {
    const before = structuredClone(record); fn(record); record.revision++; record.updatedAt = now();
    try { this.save(); return record; } catch (error) { Object.keys(record).forEach(key => delete (record as any)[key]); Object.assign(record, before); throw error; }
  }
  get(sessionId: string) { return this.records.find(r => r.sessionId === sessionId); }
  all() { return this.records; }
  unresolved() { return this.records.filter(r => !settled(r)); }
  reserveLegacy(turn: AgentTurn, liveLegacy: string[] = []) {
    this.assertAvailable(); this.assertWriter(turn.cwd, undefined, liveLegacy);
    if (!['claude', 'codex'].includes(turn.provider)) throw coded('No legacy custody contract is available for this provider.', 'UNSUPPORTED');
    if (this.records.length >= 1500) throw coded('The list of unfinished programs is full. Keep the whole data folder as it is. Nothing new was started.', 'UNAVAILABLE');
    const record: CustodyRecord = { version: 1, origin: 'legacy', sessionId: turn.id, actionId: turn.id, provider: turn.provider as 'claude' | 'codex', nativeId: turn.sessionId, cwd: turn.cwd, generation: randomUUID(), revision: 1, createdAt: now(), updatedAt: now(), submitted: true, state: 'reserved', processes: [], descendants: 'unresolved', detail: 'Getting ready to start the AI tool. If it doesn’t close cleanly, its folder stays locked until you check it.' };
    this.records.push(record);
    try { this.save(); } catch (error) { this.records = this.records.filter(r => r !== record); this.retryableReservation = true; throw error; }
  }
  legacyNotStarted(id: string) { this.change(this.exact(id, id), r => { r.submitted = false; r.state = 'released'; r.descendants = 'not-submitted'; r.detail = 'The AI tool couldn’t be started, so nothing is running.'; }); }
  legacyExited(turn: AgentTurn, cooperative: boolean) {
    this.outcome(turn.id, turn.id, { state: turn.state === 'done' ? 'finished' : turn.state === 'stopped' ? 'interrupted' : 'failed', error: turn.error });
    this.exited(turn.id, turn.id, cooperative, cooperative ? 'cooperative' : turn.state === 'stopped' ? 'forced' : 'unexpected');
  }
  assertAvailable() {
    // Only a failed pre-spawn reservation can retry automatically. Rewrite the rolled-back
    // ledger first, since an error may have happened after the atomic replacement reached disk.
    if (this.retryableReservation && this.readable) { try { this.save(); this.retryableReservation = false; } catch { /* explicit refusal below; no runtime was started */ } }
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
  }
  recoveryAvailable() { return this.readable && !this.detached; }
  /** The folder writer fence. A writer waits for every other unresolved writer in an overlapping folder; a runtime whose role
   * does not write (access 'read') neither waits for writers nor holds the folder against them. Below Trusted it cannot
   * change files; set to Trusted it can all the same (Codex's full access since 2026-11-10, every runtime's tools since
   * 2026-11-12), the owner's choice to run his agents open: it and an editor may write in one folder at once, and what each
   * turn changed is recorded as for any Trusted editor (docs/TRUST-MODEL.md, "Two writers"). */
  assertWriter(cwd: string, exceptAction?: string, liveLegacy: string[] = [], access: 'read' | 'write' = 'write') {
    this.assertAvailable();
    if (access === 'read') return;
    const overlaps = (other: string) => isInside(path.resolve(cwd), path.resolve(other)) || isInside(path.resolve(other), path.resolve(cwd));
    // A retained OpenCode check can only clean up its synthetic project. It receives no turn input
    // or real project path and cannot hand off to a real runtime. A live reservation still holds its writer fence.
    const held = this.unresolved().find(r => (r.origin === 'recovery' || r.actionId !== exceptAction) && !(r.openCodeProbe && r.state === 'cleanup-pending') && r.access !== 'read' && !(r.origin === 'legacy' && ['reserved', 'owned'].includes(r.state) && liveLegacy.includes(r.actionId)) && overlaps(r.cwd));
    if (held) throw coded(`A program from ${held.sessionId}/${held.actionId} may still be working in ${held.cwd}. Check it in Unfinished programs before another agent edits that folder.`, 'CONFLICT');
    // Kept processes (kept-processes.ts, 2026-11-20) hold no folder; only one whose end could not be proven after a restart or
    // a lost job holds its folder, as an unidentified leftover's custody does here, and a kept ledger that cannot be read holds
    // every folder until the owner sets it aside.
    const kept = this.keptHolds?.().find(h => h.every || overlaps(h.cwd));
    if (kept) throw coded(kept.every ? 'The list of programs your agents left running can\'t be read, so no agent that edits files starts until you look at it in Unfinished programs and set it aside.' : `A process kept from ${kept.sessionId}/${kept.actionId} couldn't be confirmed stopped, so ${kept.cwd} stays locked. Check it and confirm it in Unfinished programs before another agent edits that folder.`, 'CONFLICT');
  }
  /** The kept processes that hold a folder (service.ts sets it to KeptProcesses.holds). */
  keptHolds?: () => Array<{ sessionId: string; actionId: string; cwd: string; every?: true }>;
  reserve(session: ManagedSession, actionId: string, generation: string, liveLegacy: string[] = []): CustodyRecord {
    const access = session.config.policy === 'workspace' ? 'write' : 'read';
    this.assertAvailable(); this.assertWriter(session.cwd, undefined, liveLegacy, access);
    const prior = this.get(session.id); if (prior && !settled(prior)) throw coded('A program from this conversation may still be running. Check it in Unfinished programs.', 'CONFLICT');
    const value: CustodyRecord = { version: 1, sessionId: session.id, actionId, provider: session.provider, nativeId: session.binding.nativeId, nativeIdentityReserved: session.binding.nativeIdentityReserved, cwd: session.cwd, access, generation, revision: (prior?.revision ?? 0) + 1, createdAt: now(), updatedAt: now(), submitted: false, state: 'reserved', processes: [], descendants: 'not-submitted', detail: 'Getting ready to start the AI tool. If the app stops before it can note which program this is, you’ll need to check it and confirm it has stopped.' };
    this.records = this.records.filter(r => r.sessionId !== session.id).concat(value);
    try { this.save(); } catch (error) { this.records = this.records.filter(r => r !== value); if (prior) this.records.push(prior); this.retryableReservation = true; this.unavailable = 'Custody reservation could not be persisted. No runtime was started for this request. Retry persistence before a new send, or restart from the preserved full data folder.'; throw error; }
    return value;
  }
  /**
   * A runtime started ahead of a send (the warm runtime, package C, 2026-11-13), reserved on disk before its process exists,
   * as every owned runtime is. Under the id the send that uses it will be recorded with; read-only (no input has reached it,
   * so it cannot change files, and it holds no folder against another agent's real turn); the settled record it replaces is
   * kept in it, to be put back when it ends unused (restoreWarm). Only a session whose own record is settled.
   */
  reserveWarm(session: ManagedSession, actionId: string, generation: string): CustodyRecord {
    this.assertAvailable();
    const prior = this.get(session.id); if (prior && !settled(prior)) throw coded('A program from this conversation may still be running. Check it in Unfinished programs.', 'CONFLICT');
    if (prior?.warm) throw coded('A settled record of a runtime started ahead of a send is still in place for this session.', 'CONFLICT');
    if (this.records.length >= 1500 && !prior) throw coded('The list of unfinished programs is full. Nothing was started ahead of your message.', 'UNAVAILABLE');
    const value: CustodyRecord = { version: 1, sessionId: session.id, actionId, provider: session.provider, nativeId: session.binding.nativeId, cwd: session.cwd, access: 'read', generation, revision: (prior?.revision ?? 0) + 1, createdAt: now(), updatedAt: now(), submitted: false, state: 'reserved', processes: [], descendants: 'not-submitted', detail: 'Started early so your next message goes faster. It hasn’t been sent anything and doesn’t hold up the folder. If you don’t use it, the app closes it.', warm: { at: now(), ...(prior ? { prior: structuredClone(prior) } : {}) } };
    this.records = this.records.filter(r => r.sessionId !== session.id).concat(value);
    try { this.save(); } catch (error) { this.records = this.records.filter(r => r !== value); if (prior) this.records.push(prior); this.retryableReservation = true; this.unavailable = 'Custody reservation could not be persisted. Nothing was started ahead of a send. Retry persistence before a new send, or restart from the preserved full data folder.'; throw error; }
    return value;
  }
  /** The send recorded under a warm runtime's id adopts it (package C), once its own state carries the runtime's
   * generation: from here it is that send's record, with the access its role has, and the folder fence applies to it as to a
   * reservation made at the send. Nothing has been submitted to it. */
  adoptWarm(sessionId: string, actionId: string, access: 'read' | 'write', liveLegacy: string[] = []) {
    const r = this.exact(sessionId, actionId);
    if (!r.warm || r.submitted || !['reserved', 'owned'].includes(r.state) || r.ending) throw coded('The runtime started ahead of this send is no longer available to it. Nothing was sent.', 'STALE');
    this.assertWriter(r.cwd, actionId, liveLegacy, access);
    this.change(r, next => { next.access = access; delete next.warm; next.detail = 'Started early, then used for your message. The app noted which program it is before sending anything.'; });
  }
  /** A warm runtime that ended unused (package C): released as never submitted once its exit was observed (exited), and the
   * session's earlier record put back exactly as it was, or none when there was none. Nothing of it stays in the ledger. */
  restoreWarm(sessionId: string, actionId: string) {
    const r = this.exact(sessionId, actionId);
    if (!r.warm || r.submitted || !settled(r)) throw coded('Only an ended, never-submitted runtime started ahead of a send can be put back.', 'CONFLICT');
    const before = this.records;
    this.records = this.records.filter(x => x !== r).concat(r.warm.prior ? [structuredClone(r.warm.prior)] : []);
    try { this.save(); } catch (error) { this.records = before; throw error; }
  }
  /**
   * A warm runtime still unresolved when this service started (package C): it never had input, and the restart ended its
   * service's pipes, so it is normally gone. Each recorded process is looked at by its exact identity and ended if it is
   * still that process; when every one is gone the record is released as never submitted and the earlier one put back.
   * One that cannot be confirmed (no identity was recorded before the restart, or a process is still there) stays for
   * the owner's inspection, as any unsubmitted start does.
   */
  async reconcileWarm(sessionId: string): Promise<'restored' | 'held'> {
    let r = this.get(sessionId);
    if (!r?.warm || r.submitted) return 'held';
    if (!settled(r)) {
      if (!r.processes.length) { this.change(r, next => { next.state = 'cleanup-pending'; next.detail = 'Lattice Aspect stopped while it was starting the AI tool ahead of your message, before it could note which program it was. It hadn’t been sent anything. Check it, then confirm it has stopped.'; }); return 'held'; }
      const observations: ProcessObservation[] = [];
      for (const identity of r.processes) observations.push(await this.inspectWithBackend(identity.pid, identity, true, r.custodyBackend));
      r = this.get(sessionId);
      if (!r?.warm || r.submitted || settled(r)) return r?.warm && settled(r) ? (this.restoreWarm(sessionId, r.actionId), 'restored') : 'held';
      const gone = observations.every(o => o.state === 'gone' || o.state === 'reused');
      this.change(r, next => {
        next.processes.forEach((p, i) => { p.observed = observations[i]!.state; p.observedAt = now(); });
        if (gone) { next.state = 'released'; next.descendants = 'not-submitted'; next.detail = 'An AI tool started early, and never sent anything, was already closed (or the app closed it) when Lattice Aspect started again.'; }
        else { next.state = 'cleanup-pending'; next.detail = 'An AI tool started ahead of your message, and never sent anything, couldn’t be confirmed stopped when Lattice Aspect started again. Check it and end it, then confirm it has stopped.'; }
      });
      if (!gone) return 'held';
    }
    this.restoreWarm(sessionId, r.actionId);
    return 'restored';
  }
  exact(sessionId: string, actionId: string, revision?: number): CustodyRecord {
    if (!this.readable) throw coded(this.unavailable!, 'UNAVAILABLE');
    const record = this.get(sessionId);
    if (!record || record.actionId !== actionId || revision !== undefined && record.revision !== revision) throw coded('This changed since you looked. Check Unfinished programs again before you go on.', 'STALE');
    return record;
  }
  identified(sessionId: string, actionId: string, identity: OwnedProcessIdentity, backend?: CustodyRecord['custodyBackend']) {
    const r = this.exact(sessionId, actionId);
    if (this.detached || !['reserved', 'owned'].includes(r.state) || r.ending) return;
    if (r.processes.some(p => p.pid === identity.pid && p.createdAt === identity.createdAt)) return;
    if (r.processes.length >= 4) throw coded('Runtime spawned more owned transports than the supported custody bound.', 'UNAVAILABLE');
    this.change(r, next => {
      next.processes.push({ ...identity, observed: 'same', observedAt: now() });
      next.state = 'owned';
      if (backend === 'rust-broker') next.custodyBackend = 'rust-broker';
      next.detail = 'The app noted exactly which program this is before sending your message.';
    });
  }
  native(sessionId: string, actionId: string, nativeId: string, reserved?: true) {
    const r = this.exact(sessionId, actionId); if (r.nativeId && r.nativeId !== nativeId) throw coded('Custody native identity changed.', 'CONFLICT');
    // already held exactly so (a resumed turn reports the identity it was started with): nothing to make durable, so the
    // whole ledger is not written again (package G). A new or different identity is written as before, and so is any while
    // a write has failed or the authority was released, where the write itself is what retries or refuses.
    if (r.nativeId === nativeId && r.nativeIdentityReserved === reserved && !this.unavailable && !this.detached) return;
    this.change(r, next => { next.nativeId = nativeId; next.nativeIdentityReserved = reserved; });
  }
  /** Only an unsubmitted action may drop its exact native identity; a submitted one keeps it for recovery. */
  abandonNative(sessionId: string, actionId: string, nativeId: string) { const r = this.exact(sessionId, actionId); if (r.submitted || r.nativeId && r.nativeId !== nativeId) throw coded('Only an unsubmitted, exact native identity can be released.', 'CONFLICT'); this.change(r, next => { next.nativeId = undefined; next.nativeIdentityReserved = undefined; }); }
  retryPersistence() { if (!this.readable) throw coded(this.unavailable!, 'UNAVAILABLE'); this.save(); this.retryableReservation = false; }
  submitted(sessionId: string, actionId: string) { this.change(this.exact(sessionId, actionId), r => { r.submitted = true; r.nativeIdentityReserved = undefined; r.descendants = 'unresolved'; }); }
  outcome(sessionId: string, actionId: string, turn: NonNullable<CustodyRecord['turn']>) { this.change(this.exact(sessionId, actionId), r => { r.turn = turn; }); }
  reserveOpenCodeProbe(sessionId: string, actionId: string, key: string) {
    this.assertAvailable();
    const r = this.exact(sessionId, actionId);
    if (r.provider !== 'opencode' || r.submitted || r.state !== 'reserved' || r.warm || r.processes.length || r.openCodeProbe) throw coded('This turn cannot reserve OpenCode safety check custody. Nothing was sent.', 'UNAVAILABLE');
    this.change(r, next => { next.openCodeProbe = key; next.descendants = 'unresolved'; });
  }
  clearOpenCodeProbe(sessionId: string, actionId: string, key: string) {
    const r = this.exact(sessionId, actionId);
    if (r.state !== 'reserved' || r.openCodeProbe !== key) throw coded('This OpenCode check no longer owns the launch reservation.', 'CONFLICT');
    this.change(r, next => { delete next.openCodeProbe; next.descendants = 'not-submitted'; });
  }
  retainOpenCodeProbe(sessionId: string, actionId: string, key: string) {
    const r = this.exact(sessionId, actionId);
    if (r.openCodeProbe !== key) throw coded('This OpenCode check no longer owns the launch reservation.', 'CONFLICT');
    this.change(r, next => { next.state = 'cleanup-pending'; next.detail = 'The OpenCode safety check couldn’t be confirmed stopped. Your message wasn’t sent. Click Stop this program to try again.'; });
  }
  cleanupPending(sessionId: string, actionId: string, detail: string, tree?: RuntimeTree) { this.change(this.exact(sessionId, actionId), r => { r.state = 'cleanup-pending'; r.detail = detail; if (tree && validTree(tree)) r.tree = tree; }); }
  /** Updated process-tree evidence (after a scoped, user-chosen end of one exact process). */
  tree(sessionId: string, actionId: string, tree: RuntimeTree) { if (!validTree(tree)) throw coded('Invalid runtime process tree evidence.', 'BAD_REQUEST'); this.change(this.exact(sessionId, actionId), r => { r.tree = tree; }); }
  /** resultKnown: the turn's result is recorded (finished, failed or interrupted). Then an unclean exit whose job was
   * provably empty (jobEmpty) releases without attestation; it is recorded as runtime cleanup with the job evidence in
   * its tree, never as a new descendants value, so an older build still reads the ledger after a rollback. */
  /** kept: what the turn left running at its normal end is kept (kept-processes.ts, 2026-11-20: the owner's "Keep it, free
   * folder"): held in this generation's own job, which Agentic OS still holds and can end whole, as a named process of the
   * conversation. After a known finished result that releases an unclean exit too, recorded as runtime cleanup (never a new
   * descendants value, so an older build still reads the ledger), with what was kept named in the detail. */
  exited(sessionId: string, actionId: string, orderly: boolean, cause: CustodyRecord['cleanupCause'] = 'unknown', tree?: RuntimeTree, resultKnown = false, note?: string, kept?: { name: string; live: number }) {
    const r = this.exact(sessionId, actionId);
    if (r.openCodeProbe) return;
    this.change(r, next => {
      for (const p of next.processes) { p.observed = 'gone'; p.observedAt = now(); }
      next.cleanupCause = cause;
      if (tree && validTree(tree)) next.tree = tree;
      const empty = !orderly && resultKnown && next.submitted && jobEmpty(tree);
      const held = !orderly && !empty && !!kept && resultKnown && next.submitted;
      const live = orderly && tree && validTree(tree) ? tree.atExit?.live ?? 0 : 0;
      const keptText = kept ? `${kept.live} program${kept.live === 1 ? '' : 's'} it started (${kept.name}) ${kept.live === 1 ? 'was' : 'were'} still running when the reply ended, and ${kept.live === 1 ? 'keeps' : 'keep'} running. You can stop ${kept.live === 1 ? 'it' : 'them'} in Unfinished programs. ${kept.live === 1 ? 'It doesn’t' : 'They don’t'} hold up the folder.` : '';
      const left = kept && orderly ? ` ${keptText}` : live ? ` ${live} program${live === 1 ? '' : 's'} it started ${live === 1 ? 'was' : 'were'} still running and left running, because a normal finish stops nothing.` : '';
      // A live cooperative owner can attest its completed cleanup protocol. An orphan's missing PID cannot.
      next.state = orderly || empty || held || !next.submitted ? 'released' : 'cleanup-pending';
      next.descendants = orderly || empty || held ? 'runtime-cleanup' : next.submitted ? 'unresolved' : 'not-submitted';
      next.detail = orderly ? (cause === 'helper-cleanup' ? 'The AI tool closed by itself after the programs it left running were stopped. The app saw it disconnect and exit.' : 'The app saw the AI tool disconnect and exit normally.') + left
        : empty ? `The AI tool closed (${cause}) after its reply was saved. ${JOB_EMPTY}`
        : held ? `The AI tool closed (${cause}) after its finished reply was saved. ${keptText}`
        : !next.submitted ? 'The AI tool closed before it was sent anything.' : `The AI tool closed (${cause}), but not cleanly, so a program it started may still be running.`;
      if (note) next.detail = `${note} ${next.detail}`;
    });
  }
  notSpawned(sessionId: string, actionId: string) { this.change(this.exact(sessionId, actionId), r => { if (r.processes.length || r.submitted || r.openCodeProbe) throw coded('This AI tool was already started, so it can’t be marked as never started.', 'CONFLICT'); r.state = 'released'; r.descendants = 'not-submitted'; r.detail = 'The app refused to start the AI tool, so nothing is running.'; }); }
  private inspectWithBackend(pid: number, expected: OwnedProcessIdentity, terminate: boolean, backend?: CustodyRecord['custodyBackend']): Promise<ProcessObservation> {
    return backend ? this.inspectProcess(pid, expected, terminate, backend) : this.inspectProcess(pid, expected, terminate);
  }
  async inspect(sessionId: string, actionId: string, revision: number) {
    if (this.endings.has(actionId)) throw coded('Owned-runtime ending is in progress; wait for its bounded result before inspecting again.', 'CONFLICT');
    const r = this.exact(sessionId, actionId, revision), observations: ProcessObservation[] = [];
    if (r.openCodeProbe) return r; // An exact job receipt, rather than a process identity read, is needed.
    for (const identity of r.processes) observations.push(await this.inspectWithBackend(identity.pid, identity, false, r.custodyBackend));
    this.exact(sessionId, actionId, revision);
    return this.change(r, next => {
      next.processes.forEach((p, i) => { p.observed = observations[i]!.state; p.observedAt = now(); });
      // Quit can persist this generation's exit evidence before the final result is
      // recorded. Check both on the same revision. A missing PID alone proves nothing
      // about descendants, and a pending End or isolation probe has its own protocol.
      if (next.state === 'cleanup-pending' && next.detachedAtQuit && next.submitted && next.turn?.state === 'finished'
        && !next.ending && !next.warm && !next.origin && jobEmpty(next.tree)
        && !next.tree?.atExit?.survivors?.length && !next.tree?.blockers?.length
        && observations.every(p => p.state === 'gone' || p.state === 'reused')) {
        next.state = 'released';
        next.descendants = 'runtime-cleanup';
        next.detail = `Checked the finished reply that was saved when you quit. ${JOB_EMPTY}`;
        return;
      }
      next.detail = r.processes.length ? 'Checked the AI tool’s own programs. Even if those are gone, something they started may still be running. Check that yourself, then confirm it has stopped.' : 'No exact process identity was saved while it started, so Lattice Aspect won’t end it on its own. Check it yourself, then you can confirm it has stopped.';
    });
  }
  end(sessionId: string, actionId: string, revision: number, key: string, liveEnd?: () => Promise<RuntimeTree | void>): Promise<CustodyRecord> {
    const active = this.endings.get(actionId);
    if (active) return active.key === key ? active.promise : Promise.reject(coded('Another ending request already owns this exact runtime action.', 'CONFLICT'));
    const promise = this.endRecorded(sessionId, actionId, revision, key, liveEnd).finally(() => this.endings.delete(actionId));
    this.endings.set(actionId, { key, promise }); return promise;
  }
  private async endRecorded(sessionId: string, actionId: string, revision: number, key: string, liveEnd?: () => Promise<RuntimeTree | void>) {
    let r = this.exact(sessionId, actionId);
    if (settled(r) || r.ending?.key === key && r.ending.state !== 'requested' && !(r.openCodeProbe && r.ending.state === 'unconfirmed')) return r;
    if (r.ending?.state === 'requested' && r.ending.key !== key) throw coded('An earlier ending intent must be resumed with its original key.', 'CONFLICT');
    if (r.ending?.key !== key) this.exact(sessionId, actionId, revision);
    if (!liveEnd && !r.processes.length) throw coded('No exact process identity is available. No PID-based termination is permitted.', 'UNAVAILABLE');
    r = this.change(r, next => { next.ending = { key, at: now(), state: 'requested' }; next.state = 'cleanup-pending'; });
    let tree: RuntimeTree | undefined;
    try {
      if (r.openCodeProbe && liveEnd) {
        tree = await liveEnd() || undefined;
        if (tree && (!jobEmpty(tree) || !tree.endedJob)) throw coded('OpenCode’s safety check couldn’t be confirmed stopped.', 'UNAVAILABLE');
        return this.change(r, next => {
          next.ending!.state = 'completed';
          delete next.openCodeProbe;
          next.state = 'released';
          next.descendants = tree ? 'runtime-cleanup' : 'not-submitted';
          if (tree) next.tree = tree;
          next.detail = tree ? 'OpenCode’s safety check has stopped. Your message wasn’t sent.' : 'OpenCode’s safety check never started. Your message wasn’t sent.';
        });
      }
      if (liveEnd) { tree = await liveEnd() || undefined; r = this.exact(sessionId, actionId); this.change(r, next => { for (const p of next.processes) { p.observed = 'gone'; p.observedAt = now(); } }); }
      else {
        for (const identity of r.processes) {
          const observed = await this.inspectWithBackend(identity.pid, identity, true, r.custodyBackend);
          this.change(r, next => { const p = next.processes.find(item => item.pid === identity.pid && item.createdAt === identity.createdAt)!; p.observed = observed.state; p.observedAt = now(); });
        }
      }
      return this.change(r, next => {
        // A hosted turn can lose its live transport without recording any direct process. An
        // empty list of identities cannot establish that End owned runtime ended anything.
        const missingExit = next.submitted && !settled(next) && !next.processes.length && !(tree?.endedJob && jobEmpty(tree));
        next.ending!.state = !missingExit && next.processes.every(p => ['gone', 'reused'].includes(p.observed)) ? 'completed' : 'unconfirmed';
        // The runtime's own exit may already have released this record on its job evidence (runtimeExited).
        if (settled(next)) return;
        if (tree && validTree(tree)) next.tree = tree;
        next.descendants = next.submitted ? 'unresolved' : 'not-submitted'; if (!next.submitted && next.ending!.state === 'completed') next.state = 'released';
        const exit = tree && validTree(tree) && tree.job === 'attached' ? tree.atExit : undefined;
        // A job-backed live end ends the whole job (owned-process.ts end()); say what that does and does not establish.
        next.detail = missingExit ? 'The app couldn’t confirm that this stopped, so its folder stays locked. Check what’s still running, then confirm it has stopped.'
          : !exit ? 'The app stopped the AI tool itself. Programs its tools started, and shared programs, weren’t stopped. Check those yourself, then confirm they have stopped.'
          : exit.live ? `The app stopped the AI tool and what it started, but ${exit.live} of those programs ${exit.live === 1 ? 'was' : 'were'} still running afterwards. Check ${exit.live === 1 ? 'it' : 'them'}, then confirm ${exit.live === 1 ? 'it has' : 'they have'} stopped.`
          : `The app stopped the AI tool and what it started. ${JOB_EMPTY} The reply's result isn't known, so you still need to confirm its folder is clear.`;
      });
    } catch (error) { this.change(r, next => { next.ending!.state = 'unconfirmed'; next.detail = `The app couldn’t confirm that this stopped: ${(error as Error).message}`; }); throw error; }
  }
  attest(sessionId: string, actionId: string, revision: number, note: string, acceptUncertainty: boolean) {
    if (this.endings.has(actionId)) throw coded('Wait until the program has finished stopping before you confirm.', 'CONFLICT');
    const r = this.exact(sessionId, actionId, revision);
    if (!acceptUncertainty || note.trim().length < 10 || note.length > 1000) throw coded('A scoped statement and explicit acceptance of unresolved descendant/identity uncertainty are required.', 'BAD_REQUEST');
    if (r.processes.some(p => p.observed === 'same')) throw coded('A program it started is still running. End it, or check again, before you confirm.', 'CONFLICT');
    return this.change(r, next => { next.state = 'attested'; next.descendants = 'user-attested'; next.attestation = { source: 'user', note, at: now(), scope: `${next.provider}/${next.sessionId}/${next.actionId} at ${next.cwd}`, acceptedUncertainty: true }; next.detail = 'You confirmed the AI tool and its tools stopped writing, and accepted that this can\'t be certain. The AI tool didn\'t confirm it, and this doesn\'t say whether the message was delivered.'; });
  }
  persistUnresolvedForQuit(boot = 'unknown') {
    if (!this.readable) throw coded(this.unavailable!, 'UNAVAILABLE');
    const before = structuredClone(this.records);
    for (const r of this.unresolved()) { r.detachedAtQuit = { at: now(), boot, generation: r.generation, actionId: r.actionId, scope: r.cwd, source: 'user' }; r.state = 'cleanup-pending'; r.detail = 'You quit while a program may still have been running. Check it in Unfinished programs before another agent edits this folder.'; r.revision++; r.updatedAt = now(); }
    try { this.save(); } catch (error) { this.records = before; throw error; }
    return this.unresolved().map(r => ({ sessionId: r.sessionId, actionId: r.actionId, cwd: r.cwd, generation: r.generation }));
  }
  detachAuthority() { this.detached = true; }
}
