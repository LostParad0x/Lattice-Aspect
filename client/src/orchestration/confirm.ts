import type { DispatchView } from '@shared/orchestration';
import { api, approvalToken, type ApiError } from '../api';
import { useApp } from '../store';
import { providerName } from '../agents/capability';

/**
 * The owner’s confirmation of one outbox entry. The server binds it to this entry's exact words, target identity, permissions
 * and repository state, and to this service start; when any of those changed it refuses and returns the refreshed entry,
 * and the dialog asks again with what is true now. Nothing is sent without a fresh "Send".
 */

// How it reaches the other agent, for the folded details only: route names stay out of labels (2026-11-03, one vocabulary).
const ROUTE_DETAIL: Record<DispatchView['route'], string> = {
  relay: 'It arrives in the open conversation.',
  queue: 'It waits its turn in the same conversation.',
  continue: 'Lattice Aspect asks for one reply that can only read.',
};

const whoOf = (rec: Pick<DispatchView, 'target'>) => `${providerName(rec.target.provider)} · ${rec.target.title}`;

/**
 * A review request and a handoff are two things with two names (2026-11-03). Both go out as kind "handoff"; the drafted
 * body of a review request opens with "Review request" (server/orchestration/handoff.ts), which is how it is told apart.
 */
export function isReviewRequest(rec: Pick<DispatchView, 'kind' | 'text'>): boolean {
  return rec.kind === 'handoff' && /^\s*Review request\b/m.test(rec.text.slice(0, 2000));
}
/** "Review request", "Handoff" or "Follow-up". */
export function entryName(rec: Pick<DispatchView, 'kind' | 'text'>): string {
  return rec.kind !== 'handoff' ? 'Follow-up' : isReviewRequest(rec) ? 'Review request' : 'Handoff';
}

/** The confirmation's one line: whether the recipient can change files. */
export function writeLine(rec: Pick<DispatchView, 'writeCapable'>): string {
  return rec.writeCapable === true ? 'It can change files.' : rec.writeCapable === false ? 'It cannot change files.' : 'Whether it can change files is not known.';
}

/** How many unsaved changes the message mentions, and only what was really read: nothing for a follow-up without them. */
export function changesLine(rec: Pick<DispatchView, 'kind' | 'text' | 'refs'>): string {
  const n = rec.refs?.dirty;
  if (n === undefined) return rec.kind === 'handoff' ? 'It says nothing about the project’s files: they couldn’t be read.' : '';
  if (!n) return 'The project has no unsaved changes.';
  const missed = rec.refs?.omittedFiles || rec.refs?.files?.some((f) => f.omission || f.strength !== 'content');
  return `It mentions ${n} file${n === 1 ? '' : 's'} with changes that aren’t committed yet.${missed ? ' Not every one could be checked in full.' : ''}`;
}

/** The fold: who gets it, how it arrives, what that agent may do, then the exact words. */
export function describeEntry(rec: DispatchView): string {
  return [
    `${entryName(rec)} to ${whoOf(rec)}, from ${rec.source.label}.`,
    rec.objective ? `Goal: ${rec.objective}` : '',
    ROUTE_DETAIL[rec.route],
    `What that agent may do: ${rec.permissions}.`,
    rec.origin === 'agent-assisted' ? 'It opens with a line saying it is a handoff, so it never reads as your own words.' : 'It goes in your words.',
    '',
    'The whole message:',
    rec.text,
  ].filter((line, i, all) => line || all[i + 1] === 'The whole message:').join('\n');
}

export async function confirmDispatch(start: DispatchView): Promise<DispatchView | undefined> {
  const { ask, toast } = useApp.getState();
  let rec = start;
  for (let round = 0; round < 3; round++) {
    const r = await ask({ title: `Send to ${whoOf(rec)}?`, message: [changesLine(rec), writeLine(rec)].filter(Boolean).join(' '), details: { summary: 'Read the whole message', text: describeEntry(rec) }, confirmLabel: 'Send', danger: rec.writeCapable !== false });
    if (!r.ok) return undefined;
    let token: string;
    try {
      token = await approvalToken();
    } catch (e) {
      toast((e as ApiError).message, 'danger');
      return undefined;
    }
    try {
      return await api.dispatchApprove(rec.id, rec.approval.bindingHash, token);
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'STALE' && err.payload?.proposal) {
        rec = err.payload.proposal as DispatchView;
        toast(err.message, 'warn');
        if (rec.state !== 'pending-approval') return rec;
        continue;
      }
      if (err.status === 403) {
        // a token from an earlier start of the service: ask again, and the next round fetches this start's
        toast(err.message, 'warn');
        continue;
      }
      toast(err.message, 'danger');
      return undefined;
    }
  }
  return undefined;
}

/** The one question before a pending send is cancelled, the same from the Outbox and the Canvas (2026-11-03). */
export async function confirmCancelPending(): Promise<boolean> {
  const r = await useApp.getState().ask({ title: 'Cancel before it is sent?', message: 'It has not been sent, and nothing will be sent. The cancellation is recorded in the outbox history.', confirmLabel: 'Cancel it', danger: true });
  return r.ok;
}

export function newIdempotencyKey(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `ui_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export const OUTCOME_LABEL: Record<DispatchView['outcome'], string> = {
  offered: 'offered',
  dispatched: 'delivered',
  'awaiting-response': 'awaiting response',
  'response-ready': 'response ready',
  resolved: 'resolved',
  blocked: 'blocked',
  cancelled: 'cancelled',
};
