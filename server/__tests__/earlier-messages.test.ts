import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { testApp } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { ManagedEvent } from '../../shared/unified.js';

/**
 * Whether a conversation has messages older than the ones its snapshot holds (2026-12-23). Event numbers are counted across
 * every conversation, so the page read a first number above 1 as "there are earlier messages" and offered them in chats
 * that had none. The service says so itself, from what it let go of.
 */
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

it('says a conversation has earlier messages only when some were let go of', () => {
  const h = testApp({ vault: true });
  const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map((key) => { const dir = path.join(h.root, 'providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
  Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
  const store = h.ctx.orchestration.store;
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: {} });
  cleanups.push(() => managed.shutdown());
  const make = (title: string) => managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title, config: { model: 'one', policy: 'review', trustRuntime: true } });
  const first = make('First'), second = make('Second');
  const say = (sessionId: string): ManagedEvent => { const seq = store.state.managed.nextSeq, event: ManagedEvent = { seq, id: `event-${seq}`, sessionId, kind: 'text', observedAt: new Date().toISOString(), text: `line ${seq}` }; store.appendManagedEvents([event]); return event; };
  for (let i = 0; i < 5; i++) say(first.id);
  const own = say(second.id);

  // its first message ever has a high number, and nothing comes before it
  const snap = managed.snapshot(second.id);
  expect(own.seq).toBeGreaterThan(1);
  expect(snap.events[0]!.seq).toBe(own.seq);
  expect(snap.earlier).toBeUndefined();

  store.managedHistory.cursors[first.id]!.trimmedThrough = 2;
  expect(managed.snapshot(first.id).earlier).toBe(true);
  expect(managed.snapshot(second.id).earlier).toBeUndefined();
});
