import { describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN CUSTODY FIXTURES'); } }));
import { RuntimeCustody } from '../agents/managed/custody.js';
import { writeDurable } from '../orchestration/store.js';
import type { ManagedSession, OwnedProcessIdentity } from '../../shared/unified.js';
import { emptyManaged } from '../../shared/unified.js';
import { tmpDir } from './helpers.js';

/**
 * A native identity the custody record already holds is not written again (package G, item 10). A resumed turn reports
 * the identity it was started with (custody.reserve copies it from the session's binding), and each report wrote the whole
 * custody ledger durably. A new or different identity is still written first, and so is any report while a write has
 * failed or the authority was released: there the write itself retries or refuses, as before.
 */
const identity: OwnedProcessIdentity = { pid: 700001, createdAt: '133700000000000001', executable: 'C:\\synthetic\\runtime.exe' };
const session = (nativeId?: string): ManagedSession => ({ id: 'a'.repeat(32), key: `codex:${'a'.repeat(32)}`, version: 1, provider: 'codex', title: 'fixture', cwd: 'C:\\synthetic\\repository', createdBy: 'user', kind: 'managed', binding: { executor: 'owned-process', writer: 'unknown', ...(nativeId ? { nativeId } : {}) }, config: { model: 'fixture', policy: 'workspace', trustRuntime: true }, configVersion: 1, connection: 'disconnected', execution: 'unknown', createdAt: 'fixture', updatedAt: 'fixture', outcome: 'unreviewed' });
/** A custody authority whose durable writes are counted, and can be made to fail. */
function fixture(nativeId?: string) {
  const state = emptyManaged(), s = session(nativeId); state.sessions.push(s);
  const writes = { count: 0, fail: false };
  const custody = new RuntimeCustody(tmpDir(), state, (file, text) => { writes.count++; if (writes.fail) throw new Error('synthetic write failure'); writeDurable(file, text); });
  return { s, custody, writes };
}

describe('the custody record of a native identity', () => {
  it('a resumed turn reporting the identity it was started with writes nothing; the record is as it was', () => {
    const f = fixture('native-1');
    f.custody.reserve(f.s, 'action-2', 'generation-2'); f.custody.identified(f.s.id, 'action-2', identity); f.custody.submitted(f.s.id, 'action-2');
    const before = structuredClone(f.custody.get(f.s.id)), count = f.writes.count;
    expect(before?.nativeId).toBe('native-1');
    f.custody.native(f.s.id, 'action-2', 'native-1');
    f.custody.native(f.s.id, 'action-2', 'native-1');
    expect(f.writes.count).toBe(count);
    expect(f.custody.get(f.s.id)).toEqual(before);
  });

  it('a new identity, and a change of its reserved mark, are written durably before anything else', () => {
    const f = fixture();
    f.custody.reserve(f.s, 'action-1', 'generation-1');
    let count = f.writes.count;
    f.custody.native(f.s.id, 'action-1', 'native-1', true);
    expect(f.writes.count).toBe(count + 1);
    expect(f.custody.get(f.s.id)).toMatchObject({ nativeId: 'native-1', nativeIdentityReserved: true });
    count = f.writes.count;
    f.custody.native(f.s.id, 'action-1', 'native-1', true);
    expect(f.writes.count).toBe(count);
    // the same identity, no longer only reserved: that is a change, and it is written
    f.custody.native(f.s.id, 'action-1', 'native-1');
    expect(f.writes.count).toBe(count + 1);
    expect(f.custody.get(f.s.id)?.nativeIdentityReserved).toBeUndefined();
    // another identity is refused, as before, and nothing is written
    count = f.writes.count;
    expect(() => f.custody.native(f.s.id, 'action-1', 'native-2')).toThrow(/Custody native identity changed/);
    expect(f.writes.count).toBe(count);
  });

  it('while a write has failed, or once the authority is released, the unchanged identity is written (or refused) as before', () => {
    const f = fixture('native-1');
    f.custody.reserve(f.s, 'action-2', 'generation-2');
    f.writes.fail = true;
    expect(() => f.custody.identified(f.s.id, 'action-2', identity)).toThrow(/synthetic write failure/);
    expect(f.custody.unavailable).toMatch(/Custody persistence failed/);
    // the report tries the write again: it fails again and says so
    let count = f.writes.count;
    expect(() => f.custody.native(f.s.id, 'action-2', 'native-1')).toThrow(/synthetic write failure/);
    expect(f.writes.count).toBe(count + 1);
    // and once a write goes through, the authority is available again
    f.writes.fail = false;
    f.custody.native(f.s.id, 'action-2', 'native-1');
    expect(f.custody.unavailable).toBeUndefined();
    f.custody.detachAuthority();
    count = f.writes.count;
    expect(() => f.custody.native(f.s.id, 'action-2', 'native-1')).toThrow(/released its durable custody authority/);
    expect(f.writes.count).toBe(count);
  });
});
