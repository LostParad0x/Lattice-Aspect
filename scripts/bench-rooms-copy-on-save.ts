import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Room, RoomDelivery, RoomMessage } from '../shared/rooms.js';
import { LatticePersistenceOwner } from '../server/db/persistence-owner.js';
import { buildRoomShadowSnapshot } from '../server/orchestration/rooms-shadow-adapter.js';
import type { LegacyRoomsStateLike } from '../server/orchestration/rooms-sqlite.js';

const ROOM_COUNT = 20;
const MESSAGES_PER_ROOM = 100;
const INCREMENTAL_APPENDS = 25;
const BASE_TIME_MS = Date.parse('2026-12-05T12:00:00.000Z');

function makeFixtureState(): {
  rooms: Array<Room & { key?: string }>;
  messages: RoomMessage[];
  deliveries: RoomDelivery[];
  nextSeq: Record<string, number>;
} {
  const rooms: Array<Room & { key?: string }> = [];
  const messages: RoomMessage[] = [];
  const deliveries: RoomDelivery[] = [];
  const nextSeq: Record<string, number> = {};

  for (let r = 0; r < ROOM_COUNT; r += 1) {
    const roomId = `bench_room_${String(r).padStart(2, '0')}`;
    const createdAt = new Date(BASE_TIME_MS + r * 1000).toISOString();
    rooms.push({
      id: roomId,
      key: `key_${roomId}`,
      version: 2,
      title: `Benchmark Room ${r}`,
      cwd: `C:/workspace/bench/project-${r}`,
      projectId: `proj_bench_${r}`,
      floor: 'open',
      ordering: 'parallel',
      revision: MESSAGES_PER_ROOM,
      defaultRecipients: [`p_${r}_a`],
      createdAt,
      updatedAt: createdAt,
      participants: [
        { id: `p_${r}_a`, handle: 'claude', provider: 'claude', sessionId: `sess_${r}_a`, cursor: MESSAGES_PER_ROOM },
        { id: `p_${r}_b`, handle: 'codex', provider: 'codex', sessionId: `sess_${r}_b`, cursor: MESSAGES_PER_ROOM },
        { id: `p_${r}_c`, handle: 'local', provider: 'local', sessionId: `sess_${r}_c`, cursor: MESSAGES_PER_ROOM },
      ],
    });

    for (let s = 1; s <= MESSAGES_PER_ROOM; s += 1) {
      const at = new Date(BASE_TIME_MS + r * 100_000 + s * 100).toISOString();
      const isUser = s % 2 === 1;
      messages.push({
        roomId,
        seq: s,
        author: isUser ? 'user' : `p_${r}_a`,
        text: isUser
          ? `Benchmark prompt #${s} in ${roomId}: review the architecture diff, check edge cases, and confirm test coverage across modules.`
          : `Benchmark reply #${s} in ${roomId}: inspected all modified call sites, verified deterministic ordering, and confirmed zero regressions.`,
        at,
        ...(isUser ? { recipients: [`p_${r}_a`, `p_${r}_b`], key: `msg_${roomId}_${s}` } : { replyTo: s - 1, deliveryId: `deliv_${roomId}_${s - 1}`, outcome: 'finished' as const }),
      });
      if (isUser) {
        deliveries.push({
          id: `deliv_${roomId}_${s}`,
          roomId,
          messageSeq: s,
          participantId: `p_${r}_a`,
          sessionId: `sess_${r}_a`,
          key: `room:${roomId}:deliv_${roomId}_${s}`,
          state: 'finished',
          replySeq: s + 1,
          choice: true,
          createdAt: at,
          updatedAt: at,
        });
      }
    }
    nextSeq[roomId] = MESSAGES_PER_ROOM + 1;
  }

  return { rooms, messages, deliveries, nextSeq };
}

function stats(samples: readonly number[]): { minMs: number; p50Ms: number; p95Ms: number; meanMs: number; totalMs: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const total = sorted.reduce((acc, v) => acc + v, 0);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))] ?? 0;
  const round = (v: number) => Math.round(v * 100) / 100;
  return {
    minMs: round(sorted[0] ?? 0),
    p50Ms: round(pick(0.5)),
    p95Ms: round(pick(0.95)),
    meanMs: round(sorted.length ? total / sorted.length : 0),
    totalMs: round(total),
  };
}

async function main(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-rooms-bench-'));
  let owner: LatticePersistenceOwner | undefined;
  try {
    const state = makeFixtureState();
    owner = await LatticePersistenceOwner.open(tmpDir, { now: () => new Date(BASE_TIME_MS) });

    // 1. Cold initial copy-on-save
    const t0 = performance.now();
    const initialSnap = buildRoomShadowSnapshot(state);
    const tSnap0 = performance.now();
    const initialRes = owner.mirrorRooms(initialSnap);
    const tEnd0 = performance.now();
    if (!initialRes.mirrored) throw new Error(`Initial mirror failed: ${initialRes.error}`);

    // 2. Single-message incremental appends on room 0
    const buildSamples: number[] = [];
    const mirrorSamples: number[] = [];
    const totalSamples: number[] = [];

    for (let i = 1; i <= INCREMENTAL_APPENDS; i += 1) {
      const room = state.rooms[0]!;
      const seq = state.nextSeq[room.id]!;
      const at = new Date(BASE_TIME_MS + 9_000_000 + i * 1000).toISOString();
      state.messages.push({
        roomId: room.id,
        seq,
        author: 'user',
        text: `Incremental append message #${i} in ${room.id}: verify incremental copy-on-save latency.`,
        at,
        recipients: [room.participants[0]!.id],
        key: `inc_msg_${i}`,
      });
      state.deliveries.push({
        id: `inc_deliv_${i}`,
        roomId: room.id,
        messageSeq: seq,
        participantId: room.participants[0]!.id,
        sessionId: room.participants[0]!.sessionId,
        key: `room:${room.id}:inc_deliv_${i}`,
        state: 'queued',
        createdAt: at,
        updatedAt: at,
      });
      state.nextSeq[room.id] = seq + 1;
      room.revision += 1;
      room.updatedAt = at;

      const s0 = performance.now();
      const snap = buildRoomShadowSnapshot(state);
      const s1 = performance.now();
      const res = owner.mirrorRooms(snap);
      const s2 = performance.now();
      if (!res.mirrored) throw new Error(`Append #${i} mirror failed: ${res.error}`);

      buildSamples.push(s1 - s0);
      mirrorSamples.push(s2 - s1);
      totalSamples.push(s2 - s0);
    }

    // 3. Delete 1 room and prune 10 oldest messages from room 1, then compare
    const deletedRoomId = state.rooms[state.rooms.length - 1]!.id;
    state.rooms = state.rooms.filter((r) => r.id !== deletedRoomId);
    state.messages = state.messages.filter((m) => m.roomId !== deletedRoomId && !(m.roomId === state.rooms[1]!.id && m.seq <= 10));
    state.deliveries = state.deliveries.filter((d) => d.roomId !== deletedRoomId && !(d.roomId === state.rooms[1]!.id && d.messageSeq <= 10));
    delete state.nextSeq[deletedRoomId];

    const d0 = performance.now();
    const delSnap = buildRoomShadowSnapshot(state);
    const delRes = owner.mirrorRooms(delSnap);
    const d1 = performance.now();
    if (!delRes.mirrored) throw new Error(`Delete/prune mirror failed: ${delRes.error}`);

    const cmp = owner.compareRooms(state as LegacyRoomsStateLike);

    const output = {
      fixture: {
        rooms: ROOM_COUNT,
        messagesPerRoom: MESSAGES_PER_ROOM,
        initialMessages: ROOM_COUNT * MESSAGES_PER_ROOM,
        incrementalAppends: INCREMENTAL_APPENDS,
      },
      initialCopy: {
        snapshotMs: Math.round((tSnap0 - t0) * 100) / 100,
        mirrorMs: Math.round((tEnd0 - tSnap0) * 100) / 100,
        totalMs: Math.round((tEnd0 - t0) * 100) / 100,
      },
      incrementalAppend: {
        snapshot: stats(buildSamples),
        mirror: stats(mirrorSamples),
        total: stats(totalSamples),
      },
      deleteAndPrune: {
        totalMs: Math.round((d1 - d0) * 100) / 100,
        compareEquivalent: cmp.equivalent,
        extraInShadowRooms: cmp.extraInShadowRooms.length,
        extraInShadowMessages: cmp.extraInShadowMessages.length,
      },
    };
    console.log(JSON.stringify(output, null, 2));
  } finally {
    await owner?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
