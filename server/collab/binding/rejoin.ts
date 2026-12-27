import type { OutboxEntry } from '../session/replica.js';
import type { ProjectStore } from '../store/project-store.js';
import { SqliteReplicaStore } from '../binding/stores.js'; // by its folder: a bare './stores.js' reads as the sign-in stores to that package's guard test

/**
 * A member removed and then invited again (Shared projects package 2D, third fix pass, item 6). Their local copy ended
 * with `access-removed`; a new join with a valid invitation for the same project replaces it instead of answering
 * `exists`, so the person does not have to forget the project (and lose their drafts) to come back.
 *
 * What is kept: every command of theirs the host never accepted (drafts the host refused, and any still waiting when
 * access ended), as drafts: what they asked for, the host's reason when there was one, never the old signed bytes, which
 * were signed under the membership that ended and could not be sent again. They are drafts of the new membership, to be
 * looked at, redone or thrown away. What is not kept: the old copy of the project (the host sends a fresh one for the new
 * membership), its cursor, and the commands the host accepted (they are in the project already).
 *
 * The replica's rows are cleared and the drafts written back in separate writes, so the drafts are first written as one
 * document (`binding.kept-drafts`) and that document is removed last: a crash in between leaves it, and the next attempt
 * to join again takes it up with whatever rows are left.
 */

const DOC = 'binding.kept-drafts';

const asDraft = (e: OutboxEntry): OutboxEntry => ({
  ...e,
  durability: 'rejected',
  command: null,
  signature: null,
  unanswered: false,
  retryAt: 0,
  reason: e.durability === 'rejected' && e.reason ? e.reason : { code: 'access-removed', detail: 'Not sent before this device lost access to the project; kept as a draft when it joined again.' },
});

/** Clears an ended copy for a new join, keeping its unaccepted commands as drafts; returns how many were kept. */
export function replaceEndedCopy(store: ProjectStore): number {
  const replica = new SqliteReplicaStore(store);
  const earlier = readKept(store);
  // the old membership's own redeem is how it joined, not something the person asked to do in the project
  const fromRows = replica.load().outbox.filter((e) => e.durability !== 'accepted' && e.type !== 'invite.redeem' && e.payload !== null && e.payload !== undefined).map(asDraft);
  const byKey = new Map<string, OutboxEntry>();
  for (const e of [...earlier, ...fromRows]) byKey.set(e.key, e);
  const drafts = [...byKey.values()].sort((a, b) => a.seq - b.seq);
  store.keyValue.set(DOC, JSON.stringify(drafts));
  store.replica.clear();
  for (const d of drafts) replica.putCommand(d);
  store.keyValue.delete(DOC);
  return drafts.length;
}

function readKept(store: ProjectStore): OutboxEntry[] {
  let raw: unknown;
  try { raw = JSON.parse(store.keyValue.get(DOC) ?? '[]'); } catch { return []; }
  return Array.isArray(raw) ? raw.filter((e): e is OutboxEntry => !!e && typeof e === 'object' && typeof (e as OutboxEntry).key === 'string' && Number.isSafeInteger((e as OutboxEntry).seq)) : [];
}
