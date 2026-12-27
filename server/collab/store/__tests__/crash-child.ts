import { createHash } from 'node:crypto';
import type { LogEvent } from '../../../../shared/collab/protocol.js';
import { SqliteLogStore } from '../log-store.js';

/**
 * The child process of the crash test in store.test.ts. It opens a project's log store and commits events (and now and
 * then a rejection) as fast as it can, saying each committed sequence on stdout, until the test kills it mid-write. Each
 * event carries a large payload so the kill is likely to land inside a transaction. It ends itself after 20 seconds, so
 * it can never be left running.
 */
const [root, projectId] = process.argv.slice(-2) as [string, string];
setTimeout(() => process.exit(9), 20_000).unref();

const hex = (s: string) => createHash('sha256').update(s).digest('hex');
const filler = 'x'.repeat(48 * 1024);
const store = SqliteLogStore.open(root, projectId);
let seq = store.lastSeq();
let n = 0;

function event(s: number, key: string): LogEvent {
  return {
    seq: s, projectId, incarnationId: `inc_${'cd'.repeat(16)}`, epoch: 1, type: 'test.event', commandKey: key, commandHash: hex(key), causationId: null,
    prevHash: s > 1 ? hex(`e${s - 1}`) : null, actor: { personId: 'pid1_person', deviceId: '12D3KooWdevice', delegationSeq: 1, delegationNotAfter: null },
    target: { type: 'resource', id: `r${s}` }, revision: s, scopeId: 'project', audience: null, withdrawFrom: null, issuedAt: 1_700_000_000_000 + s,
    payload: { s, filler }, hash: hex(`e${s}`),
  };
}

function burst(): void {
  for (let i = 0; i < 20; i++) {
    n += 1;
    if (n % 7 === 0) {
      const key = `dev/r${n}`;
      store.commit({ outcome: { commandKey: key, commandHash: hex(key), basisSeq: seq, outcome: { status: 'rejected', commandKey: key, code: 'exists', detail: 'already there' } }, event: null });
      process.stdout.write(`r ${key}\n`);
      continue;
    }
    const s = seq + 1, key = `dev/c${s}`;
    store.commit({ outcome: { commandKey: key, commandHash: hex(key), basisSeq: seq, outcome: { status: 'accepted', commandKey: key, seq: s, eventHash: hex(`e${s}`), target: { type: 'resource', id: `r${s}` }, revision: s } }, event: event(s, key) });
    seq = s;
    process.stdout.write(`c ${s}\n`);
  }
  setImmediate(burst);
}
burst();
