import { FILE_CHANGES, type FileChange, type SourceFile } from '@shared/collab/source';
import type { DurabilityState } from '@shared/collab/protocol';
import type { SourceProposalSummary } from '@shared/collab/source';
import type { Tone } from '../words';
import type { CheckoutState } from './api';

/**
 * The source tab's words (package P2): every state a proposal can be in, every refusal the source routes give, and what a
 * person can do next, table-driven so a state or code added to the routes without words fails a test first.
 */

// ---------------------------------------------------------------- a proposal's state

/** What the queue says a proposal is: the log's status, and for an open one where it stands against the policy. */
export const PROPOSAL_STATES = ['open', 'approved', 'changes', 'stale', 'integrated', 'rejected', 'withdrawn'] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

export const PROPOSAL_WORDS: Record<ProposalState, { label: string; tone: Tone; about: string }> = {
  open: { label: 'Open', tone: 'busy', about: 'Waiting for review.' },
  approved: { label: 'Approved', tone: 'ok', about: 'Meets the project’s review rule for its current revision: it can be integrated on the host.' },
  changes: { label: 'Changes requested', tone: 'warn', about: 'A reviewer asked for changes to the current revision. It is not integrated until it is revised and reviewed again.' },
  stale: { label: 'Stale: needs a rebase', tone: 'warn', about: 'The accepted source moved on since this was proposed. It has to be rebased onto the accepted revision, and reviewed again, before it can be integrated.' },
  integrated: { label: 'Integrated', tone: 'ok', about: 'Part of the accepted source.' },
  rejected: { label: 'Rejected', tone: 'bad', about: 'Not integrated. It is kept, with its reviews and content.' },
  withdrawn: { label: 'Withdrawn', tone: 'idle', about: 'Withdrawn by its author. It is kept, with its reviews and content.' },
};

export function proposalState(p: Pick<SourceProposalSummary, 'status' | 'stale' | 'ready' | 'changesRequested'>): ProposalState {
  if (p.status !== 'open') return p.status;
  if (p.stale) return 'stale';
  if (p.changesRequested > 0) return 'changes';
  if (p.ready) return 'approved';
  return 'open';
}

/** The approvals line: how many of how many the project asks for, on the current revision. */
export function approvalWords(approvals: number, required: number): string {
  if (required === 0) return approvals ? `${approvals} approval${approvals === 1 ? '' : 's'} (none required)` : 'No approval required';
  return `${Math.min(approvals, 99)} of ${required} approval${required === 1 ? '' : 's'}`;
}

/** The filter chips over the queue. */
export const QUEUE_FILTERS = [
  { id: 'open', label: 'Open' },
  { id: 'integrated', label: 'Integrated' },
  { id: 'closed', label: 'Rejected and withdrawn' },
  { id: 'all', label: 'All' },
] as const;
export type QueueFilter = (typeof QUEUE_FILTERS)[number]['id'];
export function inFilter(p: Pick<SourceProposalSummary, 'status'>, f: QueueFilter): boolean {
  return f === 'all' || (f === 'closed' ? p.status === 'rejected' || p.status === 'withdrawn' : p.status === f);
}

// ---------------------------------------------------------------- files

export const CHANGE_LETTER: Record<FileChange, string> = { add: 'A', delete: 'D', modify: 'M', rename: 'R', mode: 'X' };
export const CHANGE_WORDS: Record<FileChange, string> = { add: 'added', delete: 'deleted', modify: 'changed', rename: 'renamed', mode: 'mode changed' };
const MODE_WORDS: Record<string, string> = { '100644': 'a regular file', '100755': 'executable' };

/** A file's change in words, a rename's old path and a mode change included. */
export function fileWords(f: Pick<SourceFile, 'path' | 'from' | 'change' | 'mode' | 'oldMode'>): string {
  const parts = [CHANGE_WORDS[f.change]];
  if (f.from && f.from !== f.path) parts.push(`from ${f.from}`);
  if (f.oldMode && f.mode && f.oldMode !== f.mode) parts.push(`${MODE_WORDS[f.oldMode] ?? f.oldMode} → ${MODE_WORDS[f.mode] ?? f.mode} (${f.oldMode} → ${f.mode})`);
  return parts.join(', ');
}
export { FILE_CHANGES };

// ---------------------------------------------------------------- a change's durability

/** After the person changed something: accepted by the host, or still on its way. Never "saved" before the host says so. */
export function durabilityWords(d: DurabilityState): { text: string; pending: boolean } {
  switch (d) {
    case 'accepted': return { text: 'Accepted by the host.', pending: false };
    case 'rejected': return { text: 'The host did not accept it.', pending: false };
    case 'local': case 'queued': return { text: 'Kept on this PC. It goes to the host when it is reachable. Not accepted yet.', pending: true };
    case 'sent': return { text: 'Sent to the host. Waiting for it to accept. Not accepted yet.', pending: true };
    case 'reconcile': return { text: 'The host is checking it against what it has. Not accepted yet.', pending: true };
  }
}

// ---------------------------------------------------------------- refusals

/**
 * Every code the source routes answer (server/collab/source/routes.ts REFUSAL and REJECTED, plus the route's own and the
 * service's), each with what it means and what the person can do next. Tested against the routes file.
 */
export const REFUSAL_WORDS: Record<string, { title: string; next: string }> = {
  NOT_ATTACHED: { title: 'This shared project is not attached to a folder on this PC.', next: 'Attach it to a local project from the project’s page, then try again.' },
  NOT_A_REPO: { title: 'The project’s folder is not a Git checkout.', next: 'Source proposals need a Git checkout of the project. Make the folder a clone of the project’s repository.' },
  BAD_ROOT: { title: 'The project’s folder cannot be used for source work.', next: 'It has to be the top of a Git checkout, and not inside Lattice Aspect’s own data. Attach the checkout’s top folder.' },
  MISSING_HISTORY: { title: 'This checkout does not have the history this needs.', next: 'Pull or fetch the project’s repository so this checkout holds the accepted revision, then try again. A shallow clone needs its full history.' },
  LFS_REFUSED: { title: 'A changed file is stored with Git LFS.', next: 'Files stored with LFS can’t be proposed here. Leave them out of the change, or share them as a result.' },
  SUBMODULE_REFUSED: { title: 'The change touches a submodule.', next: 'Submodules can’t be proposed here. Propose the submodule’s change in its own repository, and leave the pointer out.' },
  SYMLINK_REFUSED: { title: 'The change holds a symbolic link.', next: 'Links cannot be proposed here, since not every member’s computer can hold them. Replace the link with a file, or leave it out.' },
  BAD_PATH: { title: 'A path in the change cannot be held on every member’s computer.', next: 'Rename it: no reserved Windows names (CON, NUL, AUX…), no characters Windows refuses, no trailing dots or spaces, and nothing named .git.' },
  CASE_COLLISION: { title: 'Two paths differ only in letter case.', next: 'Windows and macOS would hold them as one file. Rename one of them.' },
  TOO_LARGE: { title: 'The change is too large.', next: 'A proposal holds at most 256 files and a 64 MiB patch. Split it into smaller proposals.' },
  EMPTY: { title: 'There is nothing to propose.', next: 'The branch or working tree is the same as the accepted revision. Make a change first.' },
  STALE: { title: 'The accepted source moved on since this was proposed.', next: 'Rebase it onto the accepted revision (it is then reviewed again), or fetch it into a local branch and revise it from there.' },
  NOT_READY: { title: 'It does not meet the project’s review rule yet.', next: 'It needs the approvals the project asks for on its current revision, and no open request for changes.' },
  CONTENT_MISSING: { title: 'This PC does not have the proposal’s content yet.', next: 'It comes from the author’s device (or the host) when that device is connected. Try again once it is.' },
  MISMATCH: { title: 'What this checkout holds does not match the project’s record.', next: 'The accepted reference in this checkout was moved by something else, or the content did not check out. Nothing was changed. Look at the checkout, then try again.' },
  EXISTS: { title: 'A branch or folder with that name already exists and holds something else.', next: 'Choose another name.' },
  BUSY: { title: 'Another source change is running.', next: 'Wait for it to finish, then try again.' },
  GIT_FAILED: { title: 'Git could not do it.', next: 'Nothing was changed. Look at the checkout (a lock file, a full disk), then try again.' },
  NOT_OPEN_PROPOSAL: { title: 'This proposal is no longer open.', next: 'It was integrated, rejected or withdrawn meanwhile. Read it again.' },
  HOST_ONLY: { title: 'Only the host does this.', next: 'This PC is not the project’s host. The host’s owner or a maintainer there does it.' },
  NO_ACCEPTED: { title: 'The project has no accepted source revision yet.', next: 'The host names one first, from its checkout.' },
  ALREADY_INITIALISED: { title: 'The project already has an accepted source revision.', next: 'Read the tab again.' },
  IDENTITY_NEEDED: { title: 'Your identity is not ready.', next: 'Set it up or unlock it in Identity, then try again.' },
  NOT_OPEN: { title: 'The project is not open on this PC.', next: 'Open it from the project’s page, then try again.' },
  NOT_JOINED: { title: 'This PC has not finished joining the project.', next: 'Wait for the join to finish.' },
  ACCESS_REMOVED: { title: 'Your access to this project was removed.', next: 'Nothing more can be done here.' },
  NOT_FOUND: { title: 'There is no such proposal you can see.', next: 'Read the queue again.' },
  NOT_ALLOWED: { title: 'Your role does not allow this.', next: 'An owner or maintainer can change your role or do it for you.' },
  FORBIDDEN: { title: 'This page could not prove it is the current Lattice Aspect page.', next: 'Reload the page (after a service restart, the page needs reloading), then try again.' },
  BAD_REQUEST: { title: 'The details were not valid.', next: 'Check what you entered, then try again.' },
  LIMIT: { title: 'The project holds as many of these as it may.', next: 'Close older ones first.' },
  CONFLICT: { title: 'It changed since you read it.', next: 'Read it again, then decide.' },
  READ_ONLY: { title: 'This project is read-only on this PC.', next: 'A newer version of Lattice Aspect wrote it. Update, then try again.' },
  KEY_REUSED: { title: 'That request was already used for something else.', next: 'Close this and start again.' },
  IN_DOUBT: { title: 'It is not known yet whether the host accepted it.', next: 'Wait a moment and read the tab again before trying again.' },
  ENGINE_FAILED: { title: 'The Shared projects engine could not do it.', next: 'Try again. If it keeps failing, Diagnostics in Connection says why.' },
  ENGINE_TIMEOUT: { title: 'The Shared projects engine did not answer in time.', next: 'Try again: the same request makes nothing twice.' },
  ENGINE_NOT_RUNNING: { title: 'The Shared projects engine is not running.', next: 'Its status on the Shared projects page says why. It restarts automatically.' },
  MODULE_OFF: { title: 'Shared projects is turned off.', next: 'Turn it on in Settings, under Modules.' },
  NO_CHANGE: { title: 'That changes nothing.', next: 'Nothing was sent.' },
  REJECTED: { title: 'The host did not accept this.', next: 'Read the proposal again.' },
};

/** The words for a refusal: its code's when known, otherwise the service's sentence with a general next step. */
export function refusalWords(code: string | undefined, message: string): { title: string; next: string } {
  const known = code ? REFUSAL_WORDS[code] : undefined;
  return known ?? { title: message || 'That did not work.', next: 'Try again.' };
}

// ---------------------------------------------------------------- the checkout, before proposing

/** What stands in the way of proposing from this checkout, or is worth knowing, in words (empty when nothing). */
export function checkoutWarnings(c: CheckoutState | null, attached: boolean, accepted: { commit: string } | null, from: 'branch' | 'working'): Array<{ text: string; blocks: boolean }> {
  if (!attached) return [{ text: REFUSAL_WORDS.NOT_ATTACHED!.title + ' ' + REFUSAL_WORDS.NOT_ATTACHED!.next, blocks: true }];
  if (!c || !c.repo) return [{ text: REFUSAL_WORDS.NOT_A_REPO!.title + ' ' + REFUSAL_WORDS.NOT_A_REPO!.next, blocks: true }];
  const out: Array<{ text: string; blocks: boolean }> = [];
  if (!accepted) out.push({ text: REFUSAL_WORDS.NO_ACCEPTED!.title + ' ' + REFUSAL_WORDS.NO_ACCEPTED!.next, blocks: true });
  else if (!c.hasAccepted) out.push({ text: `This checkout does not have the accepted revision ${shortOid(accepted.commit)}. Pull or fetch the project’s repository first (or use Fetch the accepted revision), then propose.`, blocks: true });
  if (c.shallow) out.push({ text: 'This checkout is a shallow clone: older history is missing, so a proposal may be refused for missing history.', blocks: false });
  if (c.lfs) out.push({ text: 'This repository uses Git LFS. Files stored with LFS are refused if the change touches them.', blocks: false });
  if (c.submodules) out.push({ text: 'This repository has submodules. A change to a submodule is refused.', blocks: false });
  if (from === 'branch' && c.dirty > 0) out.push({ text: `${c.dirty} uncommitted change${c.dirty === 1 ? ' is' : 's are'} in the checkout. A proposal from a branch carries only its commits: commit them first, or propose the working changes instead.`, blocks: false });
  if (from === 'working' && c.dirty === 0) out.push({ text: 'The checkout has no uncommitted changes to propose.', blocks: true });
  return out;
}

/** A Git object id, short: the first 10 characters (never mistaken for a whole id: the whole one is in the tooltip). */
export const shortOid = (oid: string | null | undefined): string => (oid ? oid.slice(0, 10) : 'none');

/** A branch name for a fetched proposal: the proposal's short id and revision, valid for Git. */
export function fetchBranchName(proposalId: string, rev: number): string {
  const tail = proposalId.split(':').pop() ?? 'proposal';
  return `lattice/proposal-${tail.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12).toLowerCase() || 'p'}-r${rev}`;
}

/** The keys the diff answers to, said once beside it. */
export const DIFF_KEYS: ReadonlyArray<[string, string]> = [
  ['↑ ↓ or J K', 'move between lines'],
  ['N / P', 'next or previous file'],
  ['] / [', 'next or previous change'],
  ['← →', 'old or new side (side by side)'],
  ['C or Enter', 'comment on the line'],
  ['V', 'unified or side by side'],
];
