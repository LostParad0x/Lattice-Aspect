import type { DeviceId } from '../../../shared/collab/ids.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import { HOSTING_LIMITS, type LaneReply, type LaneRequest, type StandbyHealth } from '../../../shared/collab/hosting.js';
import { holderProblem, hostingExt } from '../core/commands-hosting.js';
import type { CollabLogStore } from '../core/store.js';
import { ask, type HostingLane } from './lane.js';
import { appendPairs, eventAt, pairsAfter, storeHead, type Head, type Pair } from './log-copy.js';

/**
 * The standby replica (package 7A; BRIEF.md 13.2). The owner picks one device (`hosting.standby.set`); it keeps the
 * whole log, exactly as the host stores it, by asking the host for the events after the last it holds. The host serves
 * only the device the log names as standby, and only while that device's person may receive every event. What the
 * standby last asked from is how far it holds the log: the host shows that, and says durability is reduced while no
 * current standby holds what it accepted. The host never waits for the standby to accept anything.
 */

/** The host's side: answers the standby's pulls and keeps its health. */
export class StandbyFeed {
  private position: number | null = null;
  private seenAt: number | null = null;
  private seenDevice: DeviceId | null = null;
  private readonly o: { store: CollabLogStore; state: () => Readonly<ProjectState>; clock: () => number; onPosition?: (seq: number | null) => void };

  constructor(o: { store: CollabLogStore; state: () => Readonly<ProjectState>; clock: () => number; onPosition?: (seq: number | null) => void }) {
    this.o = o;
  }

  /** How far the standby holds the log, as it last said (null: not heard from the standby the log names now). */
  get held(): number | null { return this.seenDevice === hostingExt(this.o.state()).standby?.deviceId ? this.position : null; }

  handlePull(peer: DeviceId, req: Extract<LaneRequest, { t: 'standby-pull' }>): LaneReply {
    const state = this.o.state();
    if (req.projectId !== state.projectId) return { t: 'refused', code: 'unknown-project', detail: 'This device does not host that project.' };
    const standby = hostingExt(state).standby;
    if (!standby || standby.deviceId !== peer) return { t: 'refused', code: 'not-standby', detail: 'This device is not the project\'s standby.' };
    const problem = holderProblem(state, peer);
    if (problem) return { t: 'refused', code: 'not-eligible', detail: problem };
    if (req.after > state.head.seq) return { t: 'refused', code: 'ahead', detail: 'The standby says it holds events this host does not.' };
    if (req.after > 0 && eventAt(this.o.store, req.after)?.hash !== req.hash) return { t: 'refused', code: 'diverged', detail: 'The standby\'s copy of the history differs from this host\'s; it needs a fresh copy.' };
    this.position = req.after;
    this.seenAt = this.o.clock();
    this.seenDevice = peer;
    this.o.onPosition?.(req.after);
    const page = pairsAfter(this.o.store, req.after, req.max);
    return { t: 'standby-batch', pairs: page.pairs, head: { seq: state.head.seq, hash: state.head.hash }, more: page.more };
  }

  health(): StandbyHealth {
    const state = this.o.state(), standby = hostingExt(state).standby, now = this.o.clock();
    if (!standby) return { deviceId: null, personId: null, state: 'none', missing: null, lastSeenAt: null, reason: null };
    const problem = holderProblem(state, standby.deviceId);
    const seen = this.seenDevice === standby.deviceId ? this.seenAt : null;
    const missing = this.held === null ? state.head.seq : state.head.seq - this.held;
    const base = { deviceId: standby.deviceId, personId: standby.personId, missing, lastSeenAt: seen };
    if (problem) return { ...base, state: 'ineligible', reason: problem };
    if (seen === null || now - seen > HOSTING_LIMITS.standbyAbsentMs) return { ...base, state: 'absent', reason: seen === null ? 'The standby has not asked this host for the project yet.' : 'The standby has not been heard from recently.' };
    if (missing > HOSTING_LIMITS.standbyLagEvents) return { ...base, state: 'lagging', reason: `The standby is ${missing} events behind.` };
    return { ...base, state: 'current', reason: null };
  }
}

/** The standby's side: asks its host for what it does not hold and stores it, link by link. */
export class StandbyCopy {
  private head: Head;
  private inFlight = false;
  private nextAt = 0;
  private stopped = false;
  lastProblem: { code: string; detail: string } | null = null;
  private readonly o: { store: CollabLogStore; lane: HostingLane; projectId: string; hostPeer: () => DeviceId | null; clock: () => number; onHeard?: (hostHead: number, at: number) => void };

  constructor(o: { store: CollabLogStore; lane: HostingLane; projectId: string; hostPeer: () => DeviceId | null; clock: () => number; onHeard?: (hostHead: number, at: number) => void }) {
    this.o = o;
    this.head = storeHead(o.store);
  }

  get held(): Head { return this.head; }

  stop(): void { this.stopped = true; }

  /** One pull at a time: soon again while the host has more, every second or so once current. */
  tick(): void {
    if (this.stopped || this.inFlight || this.o.clock() < this.nextAt) return;
    const host = this.o.hostPeer();
    if (!host) return;
    this.inFlight = true;
    void ask(this.o.lane, host, { t: 'standby-pull', projectId: this.o.projectId, after: this.head.seq, hash: this.head.hash, max: HOSTING_LIMITS.pageEvents }).then((reply) => {
      this.inFlight = false;
      if (this.stopped) return;
      const now = this.o.clock();
      if (reply.t !== 'standby-batch') {
        this.lastProblem = reply.t === 'refused' ? { code: reply.code, detail: reply.detail } : { code: 'unexpected-reply', detail: 'The host answered with something else.' };
        this.nextAt = now + HOSTING_LIMITS.pullIdleMs * (reply.t === 'refused' && reply.code !== 'unreachable' ? 5 : 1);
        return;
      }
      const result = appendPairs(this.o.store, this.head, this.o.projectId, reply.pairs as unknown as Pair[]);
      this.head = result.head;
      if (!result.ok) { this.lastProblem = { code: result.code, detail: result.detail }; this.nextAt = now + HOSTING_LIMITS.pullIdleMs * 5; return; }
      this.lastProblem = null;
      this.o.onHeard?.(reply.head.seq, now);
      this.nextAt = now + (reply.more || this.head.seq < reply.head.seq ? HOSTING_LIMITS.pullBusyMs : HOSTING_LIMITS.pullIdleMs);
    }, () => { this.inFlight = false; this.nextAt = this.o.clock() + HOSTING_LIMITS.pullIdleMs; });
  }
}
