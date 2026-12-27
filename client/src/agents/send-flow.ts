import { ApiError } from '../api';
import { withAttachments } from '../attachments/attachments-api';
import type { ManagedAction } from '@shared/unified';
import type { ManagedDraft } from './managed-api';
import { outbox, type Echo } from './outbox';

/**
 * A managed send after Enter (package A of the speed work, 2026-11-12). The message is already on screen (an echo, outbox.ts)
 * and the composer empty; this is what follows, off the keypress: the draft saved with exactly the message's text (the
 * compare-and-swap that refuses a save over another window's draft), then the POST with that draft version, which the
 * service turns into this send's identity (`draft:<session>:<version>`), so a repeat of the same request is the same send.
 *
 * Each conversation's sends run one after another, in the order they were made: the next one's save needs the version the
 * previous left, and the service queues them in that order. The chain lives outside the panel, so a panel that moves or
 * closes does not stop a send on its way.
 */
export type SendInput = { idempotencyKey: string; text: string; draftVersion: string; attachments?: string[] };
export interface SendDeps {
  /** Saves exactly this text as the shared draft against the version the editor holds. */
  commit(text: string): Promise<Pick<ManagedDraft, 'version'>>;
  post(input: SendInput): Promise<ManagedAction & { draft: ManagedDraft }>;
  /** The draft the answer carries, under whatever was typed since. */
  afterSend(draft: ManagedDraft): void;
  /** What the editor holds now. */
  editorText(): string;
  refreshAttachments(): void;
  refreshSnapshot(): void;
}

const chains = new Map<string, Promise<void>>();
export function enqueueSend(sessionId: string, work: () => Promise<void>): Promise<void> {
  const next = (chains.get(sessionId) ?? Promise.resolve()).then(work, work);
  chains.set(sessionId, next);
  void next.finally(() => { if (chains.get(sessionId) === next) chains.delete(sessionId); });
  return next;
}
/** The exact request of a send whose answer was lost, for Retry: the same key and version, which the service recognises. */
const lost = new Map<string, SendInput>();
export const lostRequest = (localId: string): SendInput | undefined => lost.get(localId);

export const LOST_TEXT = 'Lattice Aspect did not answer, so whether it took this is not known. Retry sends this same request again, which it recognises: it is never sent twice.';

/**
 * One send. Accepted: the echo learns its action (its journal record then replaces it). Refused (the service answered
 * no, before taking it): the echo says why and offers the text back. No answer at all (lost): the request is kept for Retry,
 * and the echo blocks the draft's autosave meanwhile, so the draft version that request names stays as it was.
 */
export async function deliverSend(sessionId: string, echo: Echo, ids: readonly string[], deps: SendDeps, retry?: SendInput): Promise<void> {
  let input = retry;
  try {
    if (!input) { const saved = await deps.commit(echo.text); input = withAttachments({ text: echo.text, draftVersion: saved.version, idempotencyKey: crypto.randomUUID() }, [...ids]); }
    const result = await deps.post(input);
    lost.delete(echo.localId);
    outbox.update(sessionId, echo.localId, { state: 'accepted', actionId: result.id, error: undefined });
    const editorEmpty = !deps.editorText().trim();
    deps.afterSend(result.draft);
    // with nothing typed since, a send that failed at once has its text back in the editor, as before; its row says why
    if (editorEmpty && ['failed', 'cancelled'].includes(result.delivery)) outbox.markPutBack(result.id);
    deps.refreshAttachments(); deps.refreshSnapshot();
  } catch (error) {
    if (error instanceof ApiError || !input) {
      lost.delete(echo.localId);
      outbox.update(sessionId, echo.localId, { state: 'refused', error: (error as Error).message });
      deps.refreshAttachments();
    } else {
      lost.set(echo.localId, input);
      outbox.update(sessionId, echo.localId, { state: 'lost', error: LOST_TEXT });
    }
  }
}
