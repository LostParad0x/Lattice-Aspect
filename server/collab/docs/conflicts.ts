import { createHash } from 'node:crypto';
import type { ConflictChoice, ConflictOrigin, ConflictProposal, DocActor, DocumentId } from '../../../shared/collab/documents.js';
import { merge3, type MergeResult } from './diff.js';
import { textHash } from './text.js';

/**
 * Conflict proposals as data (BRIEF 7.3): base, current and proposed in full, who or what proposed it, the affected
 * line ranges and the linked task. A resolution is an attributed change that keeps everything it replaced, so it can be
 * recovered; nothing is discarded by resolving.
 */

export function conflictId(docId: DocumentId, epoch: number, base: string, current: string, proposed: string): string {
  return `cf_${createHash('sha256').update(`${docId}\0${epoch}\0${textHash(base)}\0${textHash(current)}\0${textHash(proposed)}`).digest('hex').slice(0, 32)}`;
}

export interface ProposalInput {
  docId: DocumentId;
  epoch: number;
  base: string;
  current: string;
  proposed: string;
  origin: ConflictOrigin;
  taskId?: string | null;
  merge?: MergeResult;
  reason?: ConflictProposal['reason'];
}

/**
 * A proposal for texts that did not merge cleanly. Its id is derived from the three texts, so the same conflict reported
 * twice (a save-by-rename that notifies twice) is one proposal, not two.
 */
export function conflictProposal(input: ProposalInput): ConflictProposal {
  const merge = input.merge ?? merge3(input.base, input.current, input.proposed);
  return {
    id: conflictId(input.docId, input.epoch, input.base, input.current, input.proposed),
    docId: input.docId,
    epoch: input.epoch,
    base: { text: input.base, hash: textHash(input.base) },
    current: { text: input.current, hash: textHash(input.current) },
    proposed: { text: input.proposed, hash: textHash(input.proposed) },
    origin: input.origin,
    ranges: merge.conflicts.map((c) => ({ base: c.base, current: c.current, proposed: c.proposed })),
    taskId: input.taskId ?? null,
    reason: input.reason ?? 'overlap',
    status: 'open',
  };
}

export interface ConflictResolution {
  proposalId: string;
  docId: DocumentId;
  choice: ConflictChoice;
  by: DocActor;
  /** The text the document should hold after the resolution, computed against `proposal.current`; null when the document keeps its text. */
  resultText: string | null;
  /** The proposed text kept as the deciding person's local draft (save-draft). */
  draftText: string | null;
  /** Everything the resolution replaced, in full: how it is recovered. */
  recovery: { base: string; current: string; proposed: string };
  proposal: ConflictProposal;
}

/**
 * Resolves a proposal. Take one side, keep both (both versions of each conflicting region, marked, with the clean
 * changes applied), save the proposal as a local draft, or withdraw it. The caller applies `resultText` as one attributed
 * transaction against `proposal.current` (DocumentSession.applyResolution), which merges again if the text moved since.
 */
export function resolveConflict(proposal: ConflictProposal, choice: ConflictChoice, by: DocActor): ConflictResolution {
  if (proposal.status !== 'open') throw new Error(`the proposal is already ${proposal.status}`);
  const recovery = { base: proposal.base.text, current: proposal.current.text, proposed: proposal.proposed.text };
  let resultText: string | null = null, draftText: string | null = null, status: ConflictProposal['status'] = 'resolved';
  switch (choice) {
    case 'take-current': resultText = null; break;
    case 'take-proposed': resultText = proposal.proposed.text; break;
    case 'keep-both': {
      const label = proposal.origin.tool ?? proposal.origin.kind;
      resultText = merge3(proposal.base.text, proposal.current.text, proposal.proposed.text, { current: 'shared text', proposed: `proposed by ${label}` }).both;
      break;
    }
    case 'save-draft': draftText = proposal.proposed.text; status = 'drafted'; break;
    case 'withdraw': status = 'withdrawn'; break;
  }
  return { proposalId: proposal.id, docId: proposal.docId, choice, by, resultText, draftText, recovery, proposal: { ...proposal, status } };
}

/** The change that undoes a resolution: from the text it produced back to the text it replaced. */
export function recoveryOf(resolution: ConflictResolution): { base: string; proposed: string } | null {
  if (resolution.resultText === null) return null;
  return { base: resolution.resultText, proposed: resolution.recovery.current };
}
