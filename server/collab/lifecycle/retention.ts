import type { RetentionPolicy } from '../../../shared/collab/lifecycle.js';
import { docEpochs, referencedCount } from '../store/archive-rows.js';
import type { ProjectStore } from '../store/project-store.js';

/**
 * Retention (Shared projects package 7B; BRIEF.md 14): what a device removes from its own copy of a project under the
 * project's policy, and what it never removes.
 *
 * Applied here, each through the store's own call:
 * - content no record references any more, committed longer ago than `artifactHistoryDays` (the blob store's collector,
 *   which never takes referenced or pinned content, and removes files no row names);
 * - transfers that stopped part way, idle longer than `incompleteTransferHours` (the blob store's expiry);
 * - document epochs older than the newest `snapshotsKept`, and only where none of the older epochs holds this device's
 *   unsent work (that is a draft, never removed by retention).
 *
 * Not applied, and said so in the report: run output and media (a shared run's results are project records, and a call's
 * media goes device to device, so the store keeps neither apart from the log);
 * tombstones (deleted messages and documents are events in the log, and the log is never rewritten); and the log's own
 * deduplication history, which the host's session compacts on its own schedule of generations (one a day): a member
 * offline for longer than about two generations has its waiting commands answered "too old"; its copy then needs a fresh
 * snapshot and those commands are kept on it as drafts (the replica's `reconcile`), so compaction never loses work and
 * retention here never compacts the log itself.
 */

export interface RetentionReport {
  at: number;
  removed: { content: number; untracked: number; transfers: number; documentEpochs: number };
  kept: { referenced: number };
  notApplied: Array<{ field: string; reason: string }>;
}

const DAY = 24 * 3600_000, HOUR = 3600_000;

export const NOT_APPLIED: RetentionReport['notApplied'] = [
  { field: 'runOutputDays', reason: 'A shared run\'s results come back as project records (messages, tasks, document suggestions, knowledge), kept with the project\'s history; no separate run output is kept to remove.' },
  { field: 'mediaDays', reason: 'A shared call\'s sound and video go device to device and the project keeps none; a recording stays on the PC that made it, and no transcript is made.' },
  { field: 'tombstoneDays', reason: 'Deleted messages and documents are events in the project log, which is never rewritten.' },
];

/** Runs the policy on one store. A read-only store is refused by the store's own calls (`read-only`). */
export function applyRetention(store: ProjectStore, policy: RetentionPolicy, now: number): RetentionReport {
  const transfers = store.blobs.expireTransfers(policy.incompleteTransferHours * HOUR).expired;
  const gc = store.blobs.collectGarbage({ graceMs: policy.artifactHistoryDays * DAY });
  let documentEpochs = 0;
  for (const [docId, epochs] of docEpochs(store.database)) {
    if (epochs.length <= policy.snapshotsKept) continue;
    const sorted = [...epochs].sort((a, b) => a.epoch - b.epoch);
    const keepFrom = sorted[sorted.length - policy.snapshotsKept]!.epoch;
    // an older epoch with unsent work is a draft: nothing of this document is dropped until it is settled
    if (sorted.some((e) => e.epoch < keepFrom && e.pending > 0)) continue;
    documentEpochs += store.docEntries.dropEpochsBefore(docId, keepFrom);
  }
  return {
    at: now,
    removed: { content: gc.deleted, untracked: gc.untracked, transfers, documentEpochs },
    kept: { referenced: referencedCount(store.database) },
    notApplied: NOT_APPLIED,
  };
}

export const OFFLINE_SUPPORTED = 'A member\'s device can be offline for at least a day and still send what it made while away (the host keeps two daily generations of its record of commands); after longer, its copy needs a fresh snapshot and anything the host could not place is kept on it as a draft.';
