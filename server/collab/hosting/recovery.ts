import type { DeviceId } from '../../../shared/collab/ids.js';
import type { LogEvent, SignedStatement } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import { recoverPayload, type LaneRequest, type RecoverPayload, type RecoveryReport } from '../../../shared/collab/hosting.js';
import { memberCapabilities } from '../core/access.js';
import { fromB64url, parseBoundedJson, toB64url, type RandomSource } from '../core/bytes.js';
import { agentsExt } from '../core/commands-agents.js';
import { holderProblem } from '../core/commands-hosting.js';
import { signCommand, verifyEnvelope } from '../core/envelope.js';
import { ProjectLog } from '../core/log.js';
import { own } from '../core/maps.js';
import type { CollabLogStore } from '../core/store.js';
import { buildCommand, type LocalIdentity } from '../session/local.js';
import { eventAt, storeHead } from './log-copy.js';
import type { HostingRecord } from './store.js';

/**
 * Recovery after a lost host (package 7A; BRIEF.md 13.4). "Recover this project from this replica" runs on the device
 * that holds a copy of the whole log (the standby, or a device a move had copied it to): it checks the copy (every link
 * and every reduce, from the first event), what the old host was last known to hold beyond it, who may recover, and the
 * work whose outcome is uncertain, and shows all of that before anything is done.
 *
 * Whether the old host stopped cannot be known from a replica: two devices cannot tell a crash from a partition by
 * silence. So a recovery always starts a new incarnation of the lineage (a recovered continuation, said to be one), never
 * a claim that the old host is gone. Commands of the old incarnation are refused there (`stale-incarnation`), agent work
 * accepted in it is never claimed in the new one (the core's claim check), and members take the new host only once their
 * person recognises it. Nothing is promoted on a timeout: a person asks for it.
 *
 * When the old host is reached again, the owner's signed recovery command is its proof: the old host checks the
 * signature, the person's permission and that the recovery continues its own history, stops hosting, and hands over what
 * it accepted after that point as reconciliation input, which a person compares and accepts or dismisses item by item.
 */

const UNCERTAIN = new Set(['starting', 'running', 'waiting', 'outcome-unknown']);

/** The copy's log, opened as the core opens a host's, or why it cannot be. */
function openCopy(store: CollabLogStore, local: DeviceId): { log: ProjectLog | null; error: string | null } {
  try {
    const log = ProjectLog.open(store, { localDeviceId: local });
    return { log, error: log.readOnlyReason };
  } catch (error) {
    return { log: null, error: (error as Error).message };
  }
}

export function inspectReplica(o: { store: CollabLogStore; local: LocalIdentity; record: HostingRecord; projectId: string }): RecoveryReport {
  const device = o.local.device.deviceId;
  const base: RecoveryReport = {
    projectId: o.projectId, canRecover: false, reasons: [], lastConfirmed: null, integrity: 'empty', coverage: 'partial', knownMissing: 0,
    lastHeardFromHostAt: o.record.standby?.heardAt ?? null, uncertainWork: [], oldHostFenced: false,
  };
  const head = storeHead(o.store);
  if (head.seq === 0) return { ...base, reasons: ['This device holds no copy of the project\'s history: only the standby, or a device a move copied it to, can recover it.'] };
  const { log, error } = openCopy(o.store, device);
  const state = log?.state ?? null;
  const first = eventAt(o.store, 1);
  const coverage = first && first.type === 'project.create' ? 'complete' : 'partial';
  if (!state || error) return { ...base, integrity: 'broken', coverage, reasons: [`This copy cannot be verified: ${error ?? 'it holds no project'}`] };
  const reasons: string[] = [];
  if (state.projectId !== o.projectId) reasons.push('This copy is of another project.');
  if (state.authority.hostDeviceId === device) reasons.push('This device already hosts the project.');
  const problem = holderProblem(state, device);
  if (problem) reasons.push(problem.replace('That device', 'This device'));
  if (!memberCapabilities(state as ProjectState, o.local.personId).has('hosting.manage')) reasons.push('Only the owner, or someone the owner allowed to manage hosting, can recover the project.');
  if (coverage !== 'complete') reasons.push('This copy does not start at the project\'s first event.');
  const knownMissing = Math.max(0, (o.record.standby?.hostHead ?? head.seq) - head.seq);
  const uncertainWork = Object.entries(agentsExt(state).runs).filter(([, r]) => UNCERTAIN.has(r.status)).map(([runId, r]) => ({ runId, status: r.status, agentDeviceId: r.agent.deviceId }));
  return {
    ...base, canRecover: reasons.length === 0, reasons, integrity: 'verified', coverage, knownMissing, uncertainWork,
    lastConfirmed: { seq: state.head.seq, hash: state.head.hash, epoch: state.authority.epoch, incarnationId: state.authority.incarnationId, hostDeviceId: state.authority.hostDeviceId },
  };
}

export interface RecoveryProof { command: string; signature: string; delegation: SignedStatement }

/**
 * Starts the recovered continuation on this device: one `hosting.recover` command, signed by this device for its person,
 * checked and appended by the core's log on the copy (the one command a log takes on a device that is not the host).
 * Returns the proof for the old host, or why it was not done (nothing is written then).
 */
export function recoverFromReplica(o: { store: CollabLogStore; local: LocalIdentity; record: HostingRecord; projectId: string; random: RandomSource; now: number; addrs: string[] }):
  { ok: true; incarnationId: string; proof: RecoveryProof; payload: RecoverPayload } | { ok: false; reasons: string[] } {
  const report = inspectReplica(o);
  if (!report.canRecover) return { ok: false, reasons: report.reasons };
  const { log } = openCopy(o.store, o.local.device.deviceId);
  const state = log!.state!;
  const payload: RecoverPayload = {
    newIncarnationId: `inc_${Buffer.from(o.random(16)).toString('hex')}`,
    from: { incarnationId: state.authority.incarnationId, epoch: state.authority.epoch, hostDeviceId: state.authority.hostDeviceId },
    checkpoint: { seq: state.head.seq, hash: state.head.hash! }, fenced: false, knownMissing: report.knownMissing, addrs: o.addrs.slice(0, 8),
  };
  const command = buildCommand(log!.registry, {
    local: o.local, projectId: state.projectId, authority: state.authority, basisSeq: Math.max(log!.dedupFloorSeq, Math.min(state.head.seq, log!.dedupFloorSeq + 1)),
    type: 'hosting.recover', payload, now: o.now, random: o.random,
  });
  const envelope = signCommand(command, o.local.device, o.local.delegation);
  const result = log!.submit({ envelope, transportPeer: o.local.device.deviceId, now: o.now });
  if (result.kind !== 'outcome' || result.outcome.status !== 'accepted') {
    const why = result.kind === 'refused' ? result.refusal.detail : result.outcome.status === 'rejected' ? result.outcome.detail : 'unknown';
    return { ok: false, reasons: [`The recovery was not recorded: ${why}`] };
  }
  return { ok: true, incarnationId: payload.newIncarnationId, payload, proof: { command: toB64url(envelope.command), signature: toB64url(envelope.signature), delegation: o.local.delegation } };
}

/**
 * On an old host told it was superseded: whether the proof is the owner's signed recovery of this very lineage from a
 * point in this device's own history. Its delegation is judged as of when the recovery was signed.
 */
export function checkSuperseded(o: { state: Readonly<ProjectState>; store: CollabLogStore; local: DeviceId; peer: DeviceId; req: Extract<LaneRequest, { t: 'superseded' }> }):
  { ok: true; payload: RecoverPayload; byDevice: DeviceId } | { ok: false; code: string; detail: string } {
  const bytes = fromB64url(o.req.command), signature = fromB64url(o.req.signature);
  if (!bytes || !signature) return { ok: false, code: 'malformed', detail: 'The proof is not in the expected form.' };
  const parsed = parseBoundedJson(bytes, 64 * 1024, 16);
  const issuedAt = parsed.ok ? (parsed.value as { issuedAt?: unknown })?.issuedAt : undefined;
  if (typeof issuedAt !== 'number') return { ok: false, code: 'malformed', detail: 'The proof is not a command.' };
  const verified = verifyEnvelope({ command: bytes, signature, delegation: o.req.delegation }, {
    transportPeer: o.peer, now: issuedAt, revocationOf: (p) => own(o.state.revocations, p),
  });
  if (!verified.ok) return { ok: false, code: verified.refusal.code, detail: verified.refusal.detail };
  const c = verified.command;
  if (c.type !== 'hosting.recover' || c.projectId !== o.state.projectId) return { ok: false, code: 'not-a-recovery', detail: 'The proof is not a recovery of this project.' };
  const payload = recoverPayload.safeParse(c.payload);
  if (!payload.success) return { ok: false, code: 'malformed', detail: 'The recovery\'s details are not valid.' };
  const p = payload.data;
  if (c.incarnationId !== o.state.authority.incarnationId || p.from.incarnationId !== o.state.authority.incarnationId) return { ok: false, code: 'other-lineage', detail: 'The recovery continues another lineage than the one this device holds.' };
  if (p.from.hostDeviceId !== o.local) return { ok: false, code: 'other-host', detail: 'The recovery names another device as the host it continues from.' };
  if (p.checkpoint.seq > o.state.head.seq || eventAt(o.store, p.checkpoint.seq)?.hash !== p.checkpoint.hash) return { ok: false, code: 'other-history', detail: 'The recovery does not continue from this device\'s own history.' };
  if (!memberCapabilities(o.state as ProjectState, c.actor.personId).has('hosting.manage')) return { ok: false, code: 'not-allowed', detail: 'The person who recovered the project may not manage its hosting.' };
  return { ok: true, payload: p, byDevice: c.actor.deviceId };
}

/** What a superseded host kept accepting after the point the recovery continued from, for reconciliation. */
export function divergentAfter(store: CollabLogStore, checkpointSeq: number, max: number): { events: LogEvent[]; truncated: boolean } {
  const events = store.readEvents(checkpointSeq, max + 1);
  return { events: events.slice(0, max), truncated: events.length > max };
}
