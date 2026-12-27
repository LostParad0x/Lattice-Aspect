import type { ManagedAction, ManagedEvent } from '@shared/unified';
import type { AttachmentInfo } from '@shared/attachments';

/**
 * The user's messages on their way (package A of the speed work, 2026-11-12). Enter shows the message in the transcript in
 * the same frame, before anything is saved or sent: an echo, held here until the journal's own record of it (its `user`
 * event) arrives, which then takes its place. One store for the page and its windows, so a panel that moves keeps them.
 *
 * An echo is sending (its draft save and its POST are on their way, one after another per conversation, in order),
 * accepted (the service took it: its action id is known), refused (the service said no before taking it, with its reason;
 * the text is offered back to the composer) or lost (no answer came; Retry sends the same request again, which the service
 * recognises, so it never goes twice). Pure functions decide what shows; the store only keeps the list.
 */
export interface Echo {
  localId: string;
  sessionId: string;
  text: string;
  attachments: AttachmentInfo[];
  createdAt: string;
  state: 'sending' | 'accepted' | 'refused' | 'lost';
  /** The journal cursor when it was sent: only a newer `user` event can be its record. */
  after: number;
  actionId?: string;
  error?: string;
}

const echoes = new Map<string, Echo[]>();
const listeners = new Set<() => void>();
const EMPTY: Echo[] = [];
/** Actions whose text went back to the composer this session of the page (a row stops offering it again). */
let putBack: ReadonlySet<string> = new Set();
const emit = () => { for (const l of listeners) l(); };

export const outbox = {
  list: (sessionId: string): Echo[] => echoes.get(sessionId) ?? EMPTY,
  putBack: (): ReadonlySet<string> => putBack,
  markPutBack(actionId: string) { if (putBack.has(actionId)) return; putBack = new Set([...putBack, actionId]); emit(); },
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  add(echo: Omit<Echo, 'localId' | 'createdAt' | 'state'>): Echo {
    const value: Echo = { ...echo, localId: crypto.randomUUID(), createdAt: new Date().toISOString(), state: 'sending' };
    echoes.set(echo.sessionId, [...outbox.list(echo.sessionId), value]); emit();
    return value;
  },
  update(sessionId: string, localId: string, patch: Partial<Echo>) {
    const list = outbox.list(sessionId);
    if (!list.some((e) => e.localId === localId)) return;
    echoes.set(sessionId, list.map((e) => (e.localId === localId ? { ...e, ...patch } : e))); emit();
  },
  remove(sessionId: string, localIds: readonly string[]) {
    const list = outbox.list(sessionId), next = list.filter((e) => !localIds.includes(e.localId));
    if (next.length === list.length) return;
    if (next.length) echoes.set(sessionId, next); else echoes.delete(sessionId);
    emit();
  },
};

/**
 * What of the echoes still shows, given the conversation's events (journal and provisional): an echo whose record is
 * there is replaced by it. Its record is the `user` event of its action once the service named the action; before that
 * (the stream can bring the record before the POST answers), the first newer `user` event of the owner's with the same
 * text that no other echo claims, in order. settled: echoes whose record is in and whose POST has answered, to forget.
 */
export function reconcile(list: readonly Echo[], events: readonly ManagedEvent[]): { shown: Echo[]; settled: string[] } {
  if (!list.length) return { shown: [], settled: [] };
  const records = events.filter((e) => e.kind === 'user' && e.actionId);
  const claimed = new Set<string>(list.flatMap((e) => (e.actionId ? [e.actionId] : [])));
  const shown: Echo[] = [], settled: string[] = [];
  for (const echo of list) {
    let record: ManagedEvent | undefined;
    if (echo.actionId) record = records.find((e) => e.actionId === echo.actionId);
    else {
      record = records.find((e) => e.seq > echo.after && !claimed.has(e.actionId!) && (e.detail?.provenance ?? 'user') === 'user' && e.text.trim() === echo.text);
      if (record) claimed.add(record.actionId!);
    }
    if (!record) { shown.push(echo); continue; }
    if (echo.state !== 'sending') settled.push(echo.localId);
  }
  return { shown, settled };
}

/** Delivery states in which the message did not reach its agent and its text can go back to the composer. */
export const NOT_DELIVERED: ReadonlyArray<ManagedAction['delivery']> = ['failed', 'cancelled', 'held'];

/**
 * What a user row says about its send, from its action: queued behind another turn, starting (taken, its turn not begun yet:
 * the service answers a send before its checks have run, package B), held by the pause, not delivered (with why), or nothing.
 */
export function sendNote(action: Pick<ManagedAction, 'delivery' | 'failureCode' | 'error' | 'stage'> | undefined, queued = true): { tone: 'quiet' | 'warn'; text: string; recover?: true } | undefined {
  if (!action) return undefined;
  if (action.delivery === 'pending') return { tone: 'quiet', text: action.failureCode === 'PAUSED' ? 'Held by the pause' : action.failureCode === 'UPDATING' ? 'Sent when the update finishes' : action.failureCode === 'EVIDENCE_UNAVAILABLE' ? 'Waiting while Lattice Aspect checks the repository again before the reply' : queued ? 'Waiting for the next reply' : 'Starting the reply…' };
  if (NOT_DELIVERED.includes(action.delivery)) return { tone: 'warn', text: `Not delivered${action.error ? `: ${action.error}` : action.delivery === 'cancelled' ? ': cancelled' : ''}`, recover: true };
  if (action.delivery === 'unknown') return { tone: 'warn', text: `Delivery unknown${action.error ? `: ${action.error}` : ''}. The text is kept; reconcile this turn before sending it again.` };
  return undefined;
}

/** Whether a send that is waiting waits behind another of its conversation (a turn under way, or an earlier send not yet
 * delivered), rather than for its own turn to start. */
export function queuedBehind(action: Pick<ManagedAction, 'id' | 'createdAt'>, session: { activeAction?: string; execution: string }, actions: ReadonlyArray<Pick<ManagedAction, 'id' | 'kind' | 'delivery' | 'createdAt'>>): boolean {
  if (session.activeAction && session.activeAction !== action.id && ['starting', 'running', 'awaiting-approval', 'awaiting-input', 'interrupt-requested'].includes(session.execution)) return true;
  return actions.some((b) => b.kind === 'send' && b.id !== action.id && b.createdAt < action.createdAt && (b.delivery === 'pending' || b.delivery === 'transmitting'));
}

/** The composer's text with a message put back: on its own when the composer is empty, else after what is there. */
export const withPutBack = (current: string, text: string): string => (current.trim() ? `${current.replace(/\s+$/, '')}\n${text}` : text);
