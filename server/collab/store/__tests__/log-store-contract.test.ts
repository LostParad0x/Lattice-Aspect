import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandKey, PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import { COLLAB_LIMITS } from '../../../../shared/collab/limits.js';
import type { LogEvent } from '../../../../shared/collab/protocol.js';
import { PROJECT_STATE_VERSION, type ProjectState } from '../../../../shared/collab/records.js';
import { ProjectLog } from '../../core/log.js';
import { MemoryLogStore, type CollabLogStore, type StoredOutcome } from '../../core/store.js';
import { as, brief, Harness, makePerson, seededRandom } from '../../core/__tests__/fixtures.js';
import { SqliteLogStore } from '../log-store.js';

/**
 * The storage contract of server/collab/core/store.ts, run on both stores that keep it: MemoryLogStore (the core's tests
 * and stand-ins) and SqliteLogStore (the engine). One file, the same tests, so the two cannot drift. Each subject can be
 * "reopened" (the memory store is the same object; the SQLite store is closed and opened again from its file) and made
 * to fail its next commit between checking and storing, as a crash would.
 */

// the core remembers accepted command ids for COLLAB_LIMITS.replayHorizonEvents (10 000) events; this file shortens it to 6
// so a command beyond the horizon can be reached with a handful of events, and changes no other bound
vi.mock('../../../../shared/collab/limits.js', async (importOriginal) => {
  const real = await importOriginal<{ COLLAB_LIMITS: Record<string, unknown> }>();
  return { ...real, COLLAB_LIMITS: { ...real.COLLAB_LIMITS, replayHorizonEvents: 6 } };
});

const PID = `sp_${'ab'.repeat(16)}`;
const hex = (s: string) => createHash('sha256').update(s).digest('hex');

function ev(seq: number, key: string | null = `dev/c${seq}`): LogEvent {
  return {
    seq, projectId: PID, incarnationId: `inc_${'cd'.repeat(16)}`, epoch: 1, type: 'test.event', commandKey: key, commandHash: key ? hex(key) : null,
    causationId: null, prevHash: seq > 1 ? hex(`e${seq - 1}`) : null,
    actor: { personId: 'pid1_person', deviceId: '12D3KooWdevice', delegationSeq: 1, delegationNotAfter: null },
    target: { type: 'resource', id: `r${seq}` }, revision: seq, scopeId: PROJECT_SCOPE, audience: null, withdrawFrom: null, issuedAt: 1_700_000_000_000 + seq,
    payload: { n: seq, text: 'zażółć "quotes" \\ ', nested: { list: [1, 'a', null, true, { deep: [0.5] }] } }, hash: hex(`e${seq}`),
  };
}
const accepted = (seq: number, key = `dev/c${seq}`, basisSeq = seq - 1): StoredOutcome => ({
  commandKey: key, commandHash: hex(key), basisSeq,
  outcome: { status: 'accepted', commandKey: key, seq, eventHash: hex(`e${seq}`), target: { type: 'resource', id: `r${seq}` }, revision: seq },
});
const rejected = (key: string, basisSeq: number): StoredOutcome => ({ commandKey: key, commandHash: hex(key), basisSeq, outcome: { status: 'rejected', commandKey: key, code: 'exists', detail: 'It is already there.' } });
const state = (headSeq: number, name = 'Project'): ProjectState => ({ version: 1, projectId: PID, name, head: { seq: headSeq, hash: headSeq ? hex(`e${headSeq}`) : null }, ext: { note: { at: headSeq } } } as unknown as ProjectState);

interface Live { store: CollabLogStore; reopen(): CollabLogStore; failNextCommit(): void; done(): void }
interface Subject { name: string; make(): Live }

const subjects: Subject[] = [
  {
    name: 'MemoryLogStore',
    make: () => {
      const s = new MemoryLogStore();
      return { store: s, reopen: () => s, failNextCommit: () => { s.failNextCommit = true; }, done: () => undefined };
    },
  },
  {
    name: 'SqliteLogStore',
    make: () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-contract-'));
      let armed = false;
      const faults = { beforeOutcome: () => { if (armed) { armed = false; throw new Error('the store failed before writing'); } } };
      let s = SqliteLogStore.open(root, PID, { faults });
      const live: Live = {
        store: s,
        reopen: () => { s.close(); s = SqliteLogStore.open(root, PID, { faults }); live.store = s; return s; },
        failNextCommit: () => { armed = true; },
        done: () => { s.close(); fs.rmSync(root, { recursive: true, force: true }); },
      };
      return live;
    },
  },
];

describe.each(subjects)('the log store contract: $name', (subject) => {
  let live: Live;
  beforeEach(() => { live = subject.make(); });
  afterEach(() => { live.done(); });
  const store = () => live.store;
  const seqs = (events: LogEvent[]) => events.map((e) => e.seq);

  it('starts empty: no snapshot, floor 0, no events, no outcomes', () => {
    expect(store().load()).toEqual({ snapshot: null, dedupFloorSeq: 0 });
    expect(store().readEvents(0, 100)).toEqual([]);
    expect(store().readOutcome('dev/none')).toBeNull();
  });

  it('commits an event and its outcome together and returns both as written', () => {
    store().commit({ outcome: accepted(1), event: ev(1) });
    expect(store().readEvents(0, 10)).toEqual([ev(1)]);
    expect(store().readOutcome('dev/c1')).toEqual(accepted(1));
  });

  it('keeps sequences contiguous from 1, writing nothing for an event out of sequence', () => {
    expect(() => store().commit({ outcome: accepted(2), event: ev(2) })).toThrow(/in sequence/);
    expect(store().readOutcome('dev/c2')).toBeNull();
    store().commit({ outcome: accepted(1), event: ev(1) });
    expect(() => store().commit({ outcome: accepted(3), event: ev(3) })).toThrow(/in sequence/);
    expect(() => store().commit({ outcome: accepted(1, 'dev/again'), event: ev(1, 'dev/again') })).toThrow(/in sequence/);
    expect(store().readOutcome('dev/c3')).toBeNull();
    expect(store().readOutcome('dev/again')).toBeNull();
    expect(seqs(store().readEvents(0, 10))).toEqual([1]);
  });

  it('refuses a second outcome under one key, leaving the first unchanged and appending nothing', () => {
    store().commit({ outcome: accepted(1), event: ev(1) });
    expect(() => store().commit({ outcome: accepted(2, 'dev/c1'), event: ev(2, 'dev/c1') })).toThrow(/already stored/);
    expect(store().readOutcome('dev/c1')).toEqual(accepted(1));
    expect(seqs(store().readEvents(0, 10))).toEqual([1]);
  });

  it('stores a rejection without appending an event', () => {
    store().commit({ outcome: accepted(1), event: ev(1) });
    store().commit({ outcome: rejected('dev/no', 1), event: null });
    expect(store().readOutcome('dev/no')).toEqual(rejected('dev/no', 1));
    expect(seqs(store().readEvents(0, 10))).toEqual([1]);
    store().commit({ outcome: accepted(2), event: ev(2) });
    expect(seqs(store().readEvents(0, 10))).toEqual([1, 2]);
  });

  it('a commit that fails between checking and storing writes neither the event nor the outcome', () => {
    store().commit({ outcome: accepted(1), event: ev(1) });
    live.failNextCommit();
    expect(() => store().commit({ outcome: accepted(2), event: ev(2) })).toThrow(/failed before writing/);
    expect(store().readOutcome('dev/c2')).toBeNull();
    expect(seqs(store().readEvents(0, 10))).toEqual([1]);
    // and the same write goes through afterwards: nothing half-written blocks it
    store().commit({ outcome: accepted(2), event: ev(2) });
    expect(seqs(store().readEvents(0, 10))).toEqual([1, 2]);
  });

  it('reads events after a sequence, oldest first, at most the limit', () => {
    for (let i = 1; i <= 10; i++) store().commit({ outcome: accepted(i), event: ev(i) });
    expect(seqs(store().readEvents(3, 4))).toEqual([4, 5, 6, 7]);
    expect(seqs(store().readEvents(8, 100))).toEqual([9, 10]);
    expect(store().readEvents(10, 5)).toEqual([]);
    expect(store().readEvents(0, 0)).toEqual([]);
    expect(seqs(store().readEvents(-5, 2))).toEqual([1, 2]);
  });

  it('hands out copies: changing what was read or saved changes nothing stored', () => {
    store().commit({ outcome: accepted(1), event: ev(1) });
    const read = store().readEvents(0, 1)[0]!;
    (read.payload as { n: number }).n = 99;
    const o = store().readOutcome('dev/c1')!;
    o.basisSeq = 42;
    const s = state(1);
    store().saveSnapshot(s);
    (s.ext as { note: { at: number } }).note.at = 77;
    const loaded = store().load().snapshot!;
    (loaded.ext as { note: { at: number } }).note.at = 55;
    expect(store().readEvents(0, 1)[0]).toEqual(ev(1));
    expect(store().readOutcome('dev/c1')).toEqual(accepted(1));
    expect(store().load().snapshot).toEqual(state(1));
  });

  it('a snapshot replaces the one before and leaves the floor alone', () => {
    store().saveSnapshot(state(0, 'first'));
    store().saveSnapshot(state(0, 'second'));
    expect(store().load()).toEqual({ snapshot: state(0, 'second'), dedupFloorSeq: 0 });
  });

  it('compact drops only outcomes whose basis is below the floor, keeps every event, and writes snapshot and floor together', () => {
    for (let i = 1; i <= 6; i++) store().commit({ outcome: accepted(i), event: ev(i) });
    store().commit({ outcome: rejected('dev/r', 2), event: null });
    store().compact(state(6), 3);
    // basis 0, 1, 2 are below 3; basis 3, 4, 5 stay; the rejection with basis 2 goes too
    for (const i of [1, 2, 3]) expect(store().readOutcome(`dev/c${i}`)).toBeNull();
    expect(store().readOutcome('dev/r')).toBeNull();
    for (const i of [4, 5, 6]) expect(store().readOutcome(`dev/c${i}`)).toEqual(accepted(i));
    expect(seqs(store().readEvents(0, 100))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(store().load()).toEqual({ snapshot: state(6), dedupFloorSeq: 3 });
  });

  it('never lowers the floor, and a later compaction still drops what is below the higher one', () => {
    for (let i = 1; i <= 6; i++) store().commit({ outcome: accepted(i), event: ev(i) });
    store().compact(state(6), 4);
    store().compact(state(6, 'again'), 2);
    expect(store().load().dedupFloorSeq).toBe(4);
    store().commit({ outcome: accepted(7, 'dev/c7', 1), event: ev(7, 'dev/c7') });
    store().compact(state(7), 1);
    expect(store().readOutcome('dev/c7')).toBeNull();
    expect(store().readOutcome('dev/c6')).toEqual(accepted(6));
  });

  it('keeps everything across a reopen: events, outcomes, snapshot and floor', () => {
    for (let i = 1; i <= 5; i++) store().commit({ outcome: accepted(i), event: ev(i) });
    store().commit({ outcome: rejected('dev/r', 4), event: null });
    store().compact(state(5), 2);
    const reopened = live.reopen();
    expect(reopened.readEvents(0, 100)).toEqual([1, 2, 3, 4, 5].map((i) => ev(i)));
    expect(reopened.readOutcome('dev/c1')).toBeNull();
    expect(reopened.readOutcome('dev/c3')).toEqual(accepted(3));
    expect(reopened.readOutcome('dev/r')).toEqual(rejected('dev/r', 4));
    expect(reopened.load()).toEqual({ snapshot: state(5), dedupFloorSeq: 2 });
    expect(() => reopened.commit({ outcome: accepted(5, 'dev/x'), event: ev(5, 'dev/x') })).toThrow(/in sequence/);
  });

  it('runs the real project log: within the replay horizon a retry gets its outcome, beyond it too-old, other bytes reused; after compaction and a reopen (A28, A29)', () => {
    expect(COLLAB_LIMITS.replayHorizonEvents).toBe(6);
    const random = seededRandom(`contract-${subject.name}`);
    const alice = makePerson(random, 'Alice');
    const a = as(alice);
    const h = new Harness(random, a);
    const open = (s: CollabLogStore) => ProjectLog.open(s, { localDeviceId: a.device.deviceId, snapshotEvery: 3 });
    h.log = open(store());
    expect(brief(h.create())).toBe('accepted');
    // a new resource needs an opaque id (the core, second fix pass); this makes one from the test's short name, the same every run
    const opaque = (id: string) => `res_${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
    const declare = (id: string) => ({ resourceId: opaque(id), kind: 'doc', name: `Doc ${id}`, scopeId: PROJECT_SCOPE });
    const make = (id: string) => { const c = h.command(a, 'resource.declare', declare(id)); return { c, e: h.envelope(a, c), key: commandKey(a.device.deviceId, c.commandId) }; };
    const first = make('first');
    expect(brief(h.submit(first.e, a.device.deviceId))).toBe('accepted');                       // seq 2
    const delayed = make('delayed');                                                              // never sent, basis 2
    for (const id of ['n0', 'n1']) expect(brief(h.send(a, 'resource.declare', declare(id)))).toBe('accepted');
    const mid = make('mid');
    expect(brief(h.submit(mid.e, a.device.deviceId))).toBe('accepted');                         // seq 5, basis 4
    for (const id of ['n2', 'n3']) expect(brief(h.send(a, 'resource.declare', declare(id)))).toBe('accepted');
    const recent = make('recent');
    expect(brief(h.submit(recent.e, a.device.deviceId))).toBe('accepted');                      // seq 8, basis 7
    const head = h.log.state!.head.seq;
    expect(head).toBe(8);
    // seq 8 with a horizon of 6 forgets ids accepted at seq 2 or before; compaction to 7 drops outcomes with basis below 7
    h.log.compact(head - 1);
    expect(live.store.readOutcome(first.key)).toBeNull();
    expect(live.store.readOutcome(mid.key)).toBeNull();
    expect(live.store.readOutcome(recent.key)).not.toBeNull();
    const answers = () => {
      // identical bytes, outcome stored: the stored outcome
      expect(h.submit(recent.e, a.device.deviceId)).toMatchObject({ kind: 'outcome', duplicate: true, event: null, outcome: { status: 'accepted', seq: 8 } });
      // identical bytes, outcome compacted, id within the horizon: the outcome rebuilt from its event
      expect(h.submit(mid.e, a.device.deviceId)).toMatchObject({ kind: 'outcome', duplicate: true, event: null, outcome: { status: 'accepted', seq: 5, commandKey: mid.key } });
      // accepted beyond the horizon, and never accepted with a basis below the floor: too old, never run again
      expect(h.submit(first.e, a.device.deviceId)).toMatchObject({ kind: 'refused', refusal: { code: 'too-old', reconcile: true } });
      expect(h.submit(delayed.e, a.device.deviceId)).toMatchObject({ kind: 'refused', refusal: { code: 'too-old', reconcile: true } });
      // the same id with other bytes, whether its outcome is stored or only its id is remembered: reused
      for (const was of [recent, mid]) expect(brief(h.submit(h.envelope(a, h.command(a, 'resource.declare', declare('other'), { commandId: was.c.commandId })), a.device.deviceId))).toBe('refused:command-id-reused');
      // nothing was appended by any of it
      expect(h.log.state!.head.seq).toBe(head);
      expect(live.store.readEvents(0, 1000)).toHaveLength(head);
      for (const id of ['delayed', 'other']) expect(h.log.state!.resources[id]).toBeUndefined();
    };
    answers();
    const before = JSON.stringify(h.log.state);
    // the store keeps what the core remembers: recentCommands goes through compact and the snapshot
    const saved = live.store.load().snapshot!;
    expect(saved.version).toBe(PROJECT_STATE_VERSION);
    expect(saved.recentCommands).toEqual(JSON.parse(JSON.stringify(h.log.state!.recentCommands)));
    expect(saved.recentCommands[mid.key]?.seq).toBe(5);
    expect(saved.recentCommands[recent.key]?.seq).toBe(8);
    // the core drops entries past the horizon every so many events, not at once, and never answers from one that is past it
    // (answers() above shows `first` is too old); so the entry may still be there, but only as one beyond the horizon
    expect((saved.recentCommands[first.key]?.seq ?? -Infinity) <= head - COLLAB_LIMITS.replayHorizonEvents).toBe(true);
    // a restart: same state, same answers
    h.log = open(live.reopen());
    expect(h.log.readOnlyReason).toBeNull();
    expect(JSON.stringify(h.log.state)).toBe(before);
    answers();
    // a version-1 snapshot (before recentCommands) on disk is ignored and the log replayed, as the core intends
    const old = { ...JSON.parse(before), version: 1, name: 'stale snapshot' } as Record<string, unknown>;
    delete old.recentCommands;
    live.store.saveSnapshot(old as unknown as ProjectState);
    h.log = open(live.reopen());
    expect(h.log.state!.name).not.toBe('stale snapshot');
    expect(JSON.stringify(h.log.state)).toBe(before);
    answers();
    // replaying every event with no snapshot gives the same state
    const replay = new MemoryLogStore();
    for (const e of live.store.readEvents(0, 1000)) replay.appendRaw(e);
    expect(JSON.stringify(open(replay).state)).toBe(before);
  });
});
