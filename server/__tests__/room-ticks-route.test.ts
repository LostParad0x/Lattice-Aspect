import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN ROOM FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RoomService } from '../orchestration/rooms.js';
import { USER_REQUEST } from '../../shared/rooms.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, OwnedProcessIdentity } from '../../shared/unified.js';
import { call, createApp, submitLikeARuntime, testApp, waitFor } from './helpers.js';

// The page's send with the tick boxes (the owner, 2026-11-13: check boxes in place of @), through POST /api/rooms/:id/send.
const identity: OwnedProcessIdentity = { pid: 700301, createdAt: '133700000000000301', executable: 'C:\\synthetic\\runtime.exe' };
/** A stand-in runtime: records what it was sent and finishes. Never a real CLI. */
class Recorder implements RuntimeAdapter {
  id = 'ticks-recorder'; received: RuntimeSpec[] = [];
  constructor(readonly provider: Backend) {}
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    sink.process?.(identity);
    // as every real adapter does: submitted after beforeSubmit; the reply waits for that submission
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    setTimeout(() => void submitted.then((ok) => { if (!ok) return; sink.event({ kind: 'text', text: `${this.provider} read it`, nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); }), 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
function fixture() {
  const h = testApp(); h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'ticks-project', name: 'Ticks', rootPath: cwd, archived: false } as any);
  const claude = new Recorder('claude'), codex = new Recorder('codex');
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude, codex }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  // addressed: a stand-in's reply wakes nobody, so each test sees only the turns it asked for
  const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, custodyWaitMs: 1500 }); rooms.start();
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  h.ctx.rooms = rooms;
  const app = createApp(h.ctx);
  const config = { model: 'fixture', policy: 'review' as const, trustRuntime: true as const };
  const cs = managed.create({ provider: 'claude', projectId: 'ticks-project', idempotencyKey: randomUUID(), config });
  const xs = managed.create({ provider: 'codex', projectId: 'ticks-project', idempotencyKey: randomUUID(), config });
  const room = rooms.create({ idempotencyKey: randomUUID(), title: 'Ticks', participants: [{ sessionId: cs.id, handle: 'orion' }, { sessionId: xs.id, handle: 'kepler' }] }).room;
  const page = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
  const send = (input: Record<string, unknown>) => call(app, 'POST', `/api/rooms/${room.id}/send`, { idempotencyKey: randomUUID(), ...input }, page);
  return { rooms, room, claude, codex, send };
}

describe('the page sends with tick boxes (2026-11-13)', () => {
  it('the ticked agents get the text as written: a typed @handle reaches nobody else', async () => {
    const f = fixture();
    const sent = await f.send({ text: '@orion and @all, have a look', recipients: ['kepler'], literal: true });
    expect(sent.status).toBe(200);
    const m = (sent.json as { messages: Array<{ author: string; text: string; recipients?: string[] }> }).messages.find(x => x.author === 'user')!;
    expect(m.text).toBe('@orion and @all, have a look');
    expect(m.recipients).toEqual([f.room.participants.find(p => p.handle === 'kepler')!.id]);
    await waitFor(() => f.rooms.snapshot(f.room.id).deliveries.every(d => d.state === 'finished') && f.codex.received.length === 1, 10000);
    expect(f.codex.received[0]!.text.endsWith(`${USER_REQUEST}\n@orion and @all, have a look`)).toBe(true);
    expect(f.claude.received).toHaveLength(0);
  });

  it("Aura's box alone: no recipients, Aura named, nothing delivered; nobody at all, or an empty list without it, is refused", async () => {
    const f = fixture();
    const aura = await f.send({ text: 'Status for Aura.', recipients: [], externalMentions: ['aura'], literal: true });
    expect(aura.status).toBe(200);
    expect(f.rooms.snapshot(f.room.id).messages.at(-1)).toMatchObject({ text: 'Status for Aura.', recipients: [], externalMentions: ['aura'] });
    expect(f.rooms.snapshot(f.room.id).deliveries).toHaveLength(0);
    for (const input of [{ text: 'x', recipients: [], literal: true }, { text: 'x', recipients: [], externalMentions: ['aura'] }, { text: 'x', recipients: [] }, { text: 'x', literal: false }, { text: 'x', recipients: ['kepler'], other: 1 }]) {
      const r = await f.send(input);
      expect(r.status, JSON.stringify(input)).toBe(400);
    }
    expect(f.rooms.snapshot(f.room.id).messages).toHaveLength(1);
    expect(f.claude.received).toHaveLength(0); expect(f.codex.received).toHaveLength(0);
  });

  it('a send without the flag (an older page) keeps reading leading @handles, as before', async () => {
    const f = fixture();
    const r = await f.send({ text: '@orion only you' });
    expect(r.status).toBe(200);
    expect(f.rooms.snapshot(f.room.id).messages.find(x => x.author === 'user')).toMatchObject({ text: 'only you', recipients: [f.room.participants.find(p => p.handle === 'orion')!.id] });
    await waitFor(() => f.claude.received.length === 1 && f.rooms.snapshot(f.room.id).deliveries.every(d => d.state === 'finished'), 10000);
    expect(f.codex.received).toHaveLength(0);
  });
});
