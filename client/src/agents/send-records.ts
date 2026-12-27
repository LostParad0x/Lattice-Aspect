import type { ExecutionState, ManagedAction, ManagedSession } from '@shared/unified';

/**
 * What a managed conversation says about its sends (2026-10-30). A send that did not go through keeps its record, because its
 * text may not have been sent again, but a record is history once a later turn has started: on 2026-10-30 a first send's refusal
 * made the running second turn look failed. Pure, so the rule is tested without the panel.
 */
export const ACTIVE_EXECUTION: ExecutionState[] = ['starting', 'running', 'awaiting-approval', 'awaiting-input', 'interrupt-requested'];
const RETAINED: ManagedAction['delivery'][] = ['cancelled', 'failed', 'unknown', 'held'];
const started = (a: ManagedAction) => a.kind === 'send' && (!!a.generation || a.delivery === 'acknowledged');

/** The newest send the service launched (it has a generation from then on), if it is going out or went through. */
export function latestTurn(actions: ManagedAction[]): string | undefined {
  const last = actions.filter(started).at(-1);
  return last && ['transmitting', 'acknowledged'].includes(last.delivery) ? last.id : undefined;
}

/**
 * Open sends and failures nothing has followed stay current. A record from before the newest launched send is earlier, whatever
 * became of that send: its own failure is then the latest thing that happened. Attempts refused before launch with none launched
 * after them stay current, and interrupts and answers are not turns. `actions` is in the order they were made, as the server keeps them.
 */
export function sendRecords(actions: ManagedAction[], limit = 10): { current: ManagedAction[]; earlier: ManagedAction[] } {
  const sends = actions.filter((a) => a.kind === 'send');
  const newest = sends.map(started).lastIndexOf(true);
  const shown = sends.map((a, i) => ({ a, before: i < newest })).filter(({ a }) => a.delivery === 'pending' || a.delivery === 'transmitting' || RETAINED.includes(a.delivery)).slice(-limit);
  return { current: shown.filter((r) => !r.before || !RETAINED.includes(r.a.delivery)).map((r) => r.a), earlier: shown.filter((r) => r.before && RETAINED.includes(r.a.delivery)).map((r) => r.a) };
}

/** The session's error, unless a turn is under way: it then describes a turn that has ended. */
export function sessionWarning(s: Pick<ManagedSession, 'execution' | 'error'>): string | undefined {
  return ACTIVE_EXECUTION.includes(s.execution) ? undefined : s.error;
}
