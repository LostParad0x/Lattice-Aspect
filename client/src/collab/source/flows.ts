import { rolePreset, type Role } from '@shared/collab/access';
import { branchNameSchema, sourceConflictSchema, type SourceConflict, type SourceProposalSummary } from '@shared/collab/source';
import type { CollabProjectSummary } from '@shared/collab/api';
import { ApiError } from '../../api';
import { durabilityWords, refusalWords } from './words';
import type { Written } from './api';

/**
 * The source tab's steps, apart from the screens (package P2): who may do what here, what a refusal says, what a change's
 * answer says about whether the host has it. Pure apart from the request each step is handed, so the tests drive them with
 * the request stood in.
 */

export interface SourceRefusal { code?: string; message: string; title: string; next: string; conflicts?: SourceConflict[] }

/** A refused request in the tab's words; a rebase that did not apply cleanly carries its conflicting files' three versions. */
export function sourceRefusalOf(error: unknown): SourceRefusal {
  if (error instanceof ApiError) {
    const words = refusalWords(error.code, error.message);
    const raw = (error.payload as { conflicts?: unknown } | undefined)?.conflicts;
    const conflicts = Array.isArray(raw) ? raw.slice(0, 64).map((c) => sourceConflictSchema.safeParse(c)).filter((r) => r.success).map((r) => r.data!) : undefined;
    // an engine refusal's own sentence is kept beside the words (it names the file or the branch), shown as text only
    return { message: error.message, ...(error.code ? { code: error.code } : {}), ...words, ...(conflicts?.length ? { conflicts } : {}) };
  }
  const message = (error as Error)?.message || 'Something went wrong.';
  // a failed fetch (the service stopped, the network to it gone) is not a refusal: it is said as the page losing the service
  if (error instanceof TypeError) return { message, title: 'Lattice Aspect’s service did not answer.', next: 'It may be restarting. Try again in a moment.' };
  return { message, title: message, next: 'Try again.' };
}

/** What a change's answer says, in words, and whether it is still pending at the host. */
export function writtenWords(w: Pick<Written, 'durability'>): { text: string; pending: boolean } {
  return durabilityWords(w.durability);
}

/** What this person may do in this project's source, from their role, the project's host and the proposal. */
export interface SourceRights {
  propose: boolean;
  discuss: boolean;
  /** The role allows integrating (owner, maintainer). */
  integrateRole: boolean;
  /** This PC is the host, where integration runs. */
  hostHere: boolean;
}
export function rightsOf(project: Pick<CollabProjectSummary, 'memberRole' | 'thisDeviceHosts'> | undefined): SourceRights {
  const caps = project?.memberRole ? rolePreset(project.memberRole as Role) : [];
  return { propose: caps.includes('edit'), discuss: caps.includes('discuss'), integrateRole: caps.includes('integrate'), hostHere: !!project?.thisDeviceHosts };
}

export interface ProposalActions {
  integrate: 'yes' | 'host-only' | 'no';
  reject: boolean;
  withdraw: boolean;
  rebase: boolean;
  revise: boolean;
  approve: 'yes' | 'own' | 'no';
  review: boolean;
  fetch: boolean;
}
export function actionsFor(r: SourceRights, p: Pick<SourceProposalSummary, 'status' | 'author'>, me: string | null, attached: boolean): ProposalActions {
  const open = p.status === 'open', mine = !!me && p.author.personId === me;
  return {
    integrate: !open || !r.integrateRole ? 'no' : r.hostHere ? 'yes' : 'host-only',
    reject: open && r.integrateRole,
    withdraw: open && mine,
    rebase: open && attached && ((mine && r.propose) || r.integrateRole),
    revise: open && attached && mine && r.propose,
    approve: !open || !r.discuss ? 'no' : mine ? 'own' : 'yes',
    review: open && r.discuss,
    fetch: attached,
  };
}

/** Why Integrate is not offered yet, in words, or null when it can be pressed. */
export function integrateBlocker(p: Pick<SourceProposalSummary, 'stale' | 'ready' | 'content' | 'changesRequested'>, journal: boolean): string | null {
  if (journal) return 'An integration is being finished on this PC. The accepted revision shown is the last complete one.';
  if (p.stale) return 'It needs a rebase onto the accepted revision first.';
  if (p.changesRequested > 0) return 'A reviewer asked for changes to this revision.';
  if (!p.ready) return 'It does not have the approvals the project asks for yet.';
  if (p.content === 'missing') return 'This PC does not have its content yet: it arrives from the author’s device when that device is connected.';
  return null;
}

/** A branch name checked as typed, with Git's rules as the routes check them. */
export function branchProblem(name: string): string | null {
  if (!name.trim()) return 'Name the branch.';
  return branchNameSchema.safeParse(name.trim()).success ? null : 'Not a branch name Git accepts: letters, digits, dots, dashes, underscores and slashes. No "..", no ending in "/" or ".", not starting with "-".';
}

/** An issue key as the route takes it (the Issues board's key on the author's machine), or the problem. */
export function issueProblem(key: string): string | null {
  return !key || /^[A-Za-z0-9_.:-]{1,64}$/.test(key) ? null : 'An issue key is up to 64 letters, digits, dots, dashes, colons or underscores.';
}

/** Words of a comment or review: within the routes' bound and not empty where one is needed. */
export function textProblem(text: string, max: number, needed: boolean): string | null {
  if (needed && !text.trim()) return 'Write something first.';
  if (text.length > max) return `At most ${max.toLocaleString()} characters (${text.length.toLocaleString()} now).`;
  // eslint-disable-next-line no-control-regex -- control characters are what the routes refuse
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return 'It holds control characters. Remove them.';
  return null;
}
