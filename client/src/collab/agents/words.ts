import { RUN_STATE_LABEL, WORK_CATEGORY_LABEL, type OfferView, type PlanAnswer, type RunState, type RunView, type UsageShare, type UsageView } from '@shared/collab/agents';
import { PROJECT_SCOPE } from '@shared/collab/ids';
import { shortId, type Tone } from '../words';
import { plural } from '../tabkit/words';

/**
 * The agents tab's words (package P3): every run state the engine shows (5A's RUN_STATES) with a tone and a sentence of
 * what it means now, the plan's answers, usage as measured, estimated or unavailable (never a made-up total), and what an
 * unknown outcome means and what can be checked before a retry.
 */

export const RUN_TONE: Record<RunState, Tone> = {
  queued: 'idle', accepted: 'busy', starting: 'busy', running: 'busy', waiting: 'warn', 'cancel-requested': 'warn', stopped: 'idle',
  completed: 'ok', failed: 'bad', disconnected: 'warn', 'outcome-unknown': 'bad',
};

/** One sentence per state: what it means now. `device` is how the run's device is named ("this PC", "device 12ab…"). */
export function runMeaning(run: Pick<RunView, 'state' | 'waiting' | 'reason' | 'cancellation'>, device: string): string {
  switch (run.state) {
    case 'queued': return run.waiting ? `Accepted, waiting: ${run.waiting}` : 'Accepted, waiting for the agent’s capacity.';
    case 'accepted': return `Accepted by the host; ${device} has not started it yet.`;
    case 'starting': return `${cap(device)} has claimed it and is starting it.`;
    case 'running': return `Running on ${device}.`;
    case 'waiting': return `Waiting on ${device} (for input or a step outside the agent).`;
    case 'cancel-requested': return `Stop requested. It stays “Stop requested” until ${device} confirms the agent stopped.`;
    case 'stopped': return run.cancellation === 'before-start' ? 'Stopped before it started.' : run.cancellation === 'confirmed' ? `Stopped; ${device} confirmed it.` : 'Stopped.';
    case 'completed': return 'Completed.';
    case 'failed': return run.reason ? `Failed (${reasonWords(run.reason)}).` : 'Failed.';
    case 'disconnected': return `${cap(device)} cannot be reached. The run may still be going there. Nothing was started again.`;
    case 'outcome-unknown': return 'Outcome unknown: the work may or may not have been done.';
  }
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Why a run failed or was declined, from its code. */
export function reasonWords(code: string): string {
  switch (code) {
    case 'access': return 'the requester’s access no longer allows it';
    case 'dependency': return 'a run it depended on did not complete';
    case 'provider-unavailable': return 'the agent’s provider was not available on its device';
    case 'local-authorization': return 'its owner’s PC did not allow it';
    default: return code.replace(/-/g, ' ');
  }
}

/** The run states a stop can be asked for in (not finished, no stop asked yet). */
export const CANCELLABLE: ReadonlySet<RunState> = new Set<RunState>(['queued', 'accepted', 'starting', 'running', 'waiting', 'disconnected']);
/** Whether a retry is offered: failed or stopped, or an unknown outcome whose destination takes the operation id as a key. */
export const retryOffered = (run: Pick<RunView, 'state' | 'idempotent'>): boolean => run.state === 'failed' || run.state === 'stopped' || (run.state === 'outcome-unknown' && run.idempotent);

/**
 * An unknown outcome, explained: what happened, what can be checked before trying again, and whether a retry is offered.
 * BRIEF 9.3: an accepted command, a started process and a completed effect are different facts; nothing is retried by
 * itself, and a retry keeps the same operation id.
 */
export function unknownOutcome(run: Pick<RunView, 'idempotent' | 'output' | 'externalId' | 'receipts' | 'operationId' | 'agentLabel'>, device: string): { what: string; check: string[]; retry: string } {
  const check = [
    `The records below: the last step ${device} recorded before it went quiet.`,
    run.output.kind === 'conversation' ? 'The project’s conversation, for an answer from this run.' : run.output.kind === 'task' ? 'The task it was to update, for a change from this run.' : 'Drafts, for a draft from this run.',
    ...(run.externalId ? [`The destination’s own record ${run.externalId}.`] : []),
    `Ask the owner of ${run.agentLabel} to look on ${device}: its result is kept there and arrives when it reconnects.`,
  ];
  return {
    what: `${cap(device)} said it could not tell, or has been out of reach too long, so whether the work was done is not known. Nothing was started again.`,
    check,
    retry: run.idempotent
      ? `Retry is offered: the destination recognises this request (${shortId(run.operationId)}), so a second attempt can’t do the work twice.`
      : 'Retry is not offered: the destination may have done the work already, and a second attempt could do it twice. Check first. If it wasn’t done, ask for the work again.',
  };
}

/** A scope as a person reads it. */
export const scopeWords = (scopeId: string): string => (scopeId === PROJECT_SCOPE ? 'The whole project' : `Scope ${shortId(scopeId)}`);
export const categoryWords = (c: keyof typeof WORK_CATEGORY_LABEL): string => WORK_CATEGORY_LABEL[c];
export const stateLabel = (s: RunState): string => RUN_STATE_LABEL[s];

/** An offered agent's availability in words. */
export function offerState(o: Pick<OfferView, 'termsSet' | 'paused' | 'available' | 'active' | 'capacity' | 'queued'>): { label: string; tone: Tone; detail: string } {
  if (!o.termsSet) return { label: 'Not set up', tone: 'idle', detail: 'Its owner has not said what it may do here yet, so it takes no work.' };
  if (o.paused) return { label: 'Paused', tone: 'warn', detail: 'Its owner paused it: requests wait until it is resumed.' };
  if (!o.available) return { label: 'Busy', tone: 'busy', detail: `${o.active} of ${o.capacity} running${o.queued ? `, ${o.queued} queued` : ''}.` };
  return { label: 'Available', tone: 'ok', detail: `${o.active} of ${o.capacity} running${o.queued ? `, ${o.queued} queued` : ''}.` };
}

export const PLAN_WORDS: Record<PlanAnswer, { label: string; tone: Tone; sends: boolean }> = {
  available: { label: 'Will answer now', tone: 'ok', sends: true },
  queued: { label: 'Will answer when free', tone: 'busy', sends: true },
  paused: { label: 'Paused by its owner', tone: 'warn', sends: false },
  'not-offered': { label: 'Not offered here', tone: 'bad', sends: false },
  'no-terms': { label: 'Not set up yet', tone: 'idle', sends: false },
  'not-for-this': { label: 'Not offered for this', tone: 'bad', sends: false },
  'no-grant': { label: 'Needs its owner’s grant', tone: 'bad', sends: false },
};

export const USAGE_SHARE_WORDS: Record<UsageShare, string> = {
  none: 'Its owner shares no usage figures.',
  summary: 'Its owner shares run counts and time, not tokens.',
  detail: 'Its owner shares run counts, time and tokens.',
};

const time = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
const tokens = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));

/**
 * One person's usage, said as their sharing allows: measured and estimated figures on separate lines, runs whose usage
 * the provider does not report said as unavailable. Never added up across people or providers.
 */
export function usageLines(u: UsageView): string[] {
  const out: string[] = [`${plural(u.agents, 'agent')} offered, capacity ${u.capacity}.`];
  const r = u.runs;
  out.push(`Runs: ${r.active} active, ${r.completed} completed, ${r.failed} failed, ${r.stopped} stopped${r.unknown ? `, ${r.unknown} outcome unknown` : ''}.`);
  if (u.shared === 'none') { out.push(USAGE_SHARE_WORDS.none); return out; }
  const line = (kind: 'Measured' | 'Estimated', f: NonNullable<UsageView['measured']>) => `${kind} (${plural(f.runs, 'run')}): ${time(f.durationMs)}${u.shared === 'detail' ? `, ${tokens(f.tokensIn)} tokens in, ${tokens(f.tokensOut)} out` : ''}.`;
  if (u.measured && u.measured.runs) out.push(line('Measured', u.measured));
  if (u.estimated && u.estimated.runs) out.push(line('Estimated', u.estimated));
  if (u.unavailable) out.push(`${plural(u.unavailable, 'run')} with usage unavailable: the provider does not report it.`);
  if (!(u.measured?.runs) && !(u.estimated?.runs) && !u.unavailable) out.push('No usage reported yet.');
  return out;
}

/** The run's source snapshot in words. */
export function sourceWords(s: RunView['source']): string {
  if (s.kind === 'none') return 'No source snapshot named';
  const what = s.kind === 'commit' ? 'Commit' : s.kind === 'checkpoint' ? 'Checkpoint' : 'Document';
  return `${what} ${s.ref ? shortId(s.ref) : ''}${s.hash ? ` (${s.hash.slice(0, 10)})` : ''}`.trim();
}
