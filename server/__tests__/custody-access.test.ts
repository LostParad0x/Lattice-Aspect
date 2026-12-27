import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { RuntimeCustody } from '../agents/managed/custody.js';
import type { ManagedSession, ManagedState } from '../../shared/unified.js';

/** The folder writer fence with read/write access (2026-10-10): writers stay exclusive; review-only runtimes never hold a folder. */
const session = (id: string, policy: 'review' | 'workspace', cwd = 'C:\\synthetic\\repository'): ManagedSession => ({ id: id.repeat(32).slice(0, 32), key: `codex:${id}`, version: 1, provider: 'codex', title: id, cwd, createdBy: 'user', kind: 'managed', binding: { executor: 'owned-process', writer: 'unknown' }, config: { model: 'fixture', policy, trustRuntime: true }, configVersion: 1, connection: 'disconnected', execution: 'unknown', createdAt: 'fixture', updatedAt: 'fixture', outcome: 'unreviewed' } as ManagedSession);
const state = (...sessions: ManagedSession[]) => ({ sessions, actions: [], events: [], requests: [] } as unknown as ManagedState);

it('a review-only runtime neither waits for a writer nor holds the folder; writers stay exclusive, also across a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'custody-access-'));
  const reader = session('r', 'review'), writer = session('w', 'workspace'), other = session('o', 'workspace'), nested = session('n', 'workspace', 'C:\\synthetic\\repository\\sub');
  const custody = new RuntimeCustody(dir, state(reader, writer, other, nested));
  expect(custody.reserve(reader, 'read-1', 'g1').access).toBe('read');
  // The reader holds nothing: a writer enters the same folder.
  expect(() => custody.assertWriter(writer.cwd)).not.toThrow();
  expect(custody.reserve(writer, 'write-1', 'g2').access).toBe('write');
  // Another writer in the same or an overlapping folder is fenced; a reader is not.
  expect(() => custody.reserve(other, 'write-2', 'g3')).toThrow(/Unfinished programs/);
  expect(() => custody.reserve(nested, 'write-3', 'g4')).toThrow(/Unfinished programs/);
  expect(() => custody.assertWriter(reader.cwd, undefined, [], 'read')).not.toThrow();
  // After a restart, the unresolved writer still fences; the unresolved reader still does not.
  const restored = new RuntimeCustody(dir, state(reader, writer, other, nested));
  expect(restored.get(reader.id)).toMatchObject({ access: 'read', state: 'reserved' });
  expect(() => restored.assertWriter(other.cwd)).toThrow(new RegExp(`${writer.id}/write-1`));
  // A record from before this change has no access field and is a writer.
  const saved = JSON.parse(fs.readFileSync(restored.file, 'utf8'));
  for (const r of saved.records) delete r.access;
  fs.writeFileSync(restored.file, JSON.stringify(saved));
  const legacy = new RuntimeCustody(dir, state(reader, writer, other, nested));
  expect(() => legacy.assertWriter('C:\\synthetic\\repository\\elsewhere')).toThrow(/Unfinished programs/);
});
