import { randomUUID } from 'node:crypto';
import type { AppContext } from '../../app.js';
import { coded } from '../../lib/http.js';
import { managedDraft } from '../../drafts/managed.js';

/**
 * Sending into a managed conversation, as the Send button does (moved out of routes.ts on 2026-10-29 so voice runs the
 * same checks rather than a copy): a draft-backed send keys on the draft version; restored handoff text is refused until
 * it is reviewed again; a draft that changed underneath is refused; a delivered draft is cleared, a failed one kept.
 * answer 'recorded' (send speed, 2026-11-12; the page's Send): it answers once the message is validated, recorded and
 * journaled; its launch goes on after the answer, and a refusal or failure found there is recorded on the action with its
 * reason (its text kept for restore), as a queued message's later failure always was. So a recorded message clears the
 * draft. Without it (voice, review of 2026-11-13) the answer waits for the launch's first half as before, so a launch that
 * fails before its runtime starts comes back in the answer, where voice says it.
 */
export async function sendManaged(ctx: AppContext, sessionId: string, input: { idempotencyKey: string; text: string; draftVersion?: string; images?: Array<{ root: string; path: string }>; attachments?: string[] }, opts: { answer?: 'recorded'; messageOrigin?: 'agent-review' } = {}) {
  const managed = ctx.agents.managed!;
  const s = managed.get(sessionId);
  const draft = () => managedDraft(ctx.drafts, s.key);
  const sharedKey = input.draftVersion ? `draft:${s.id}:${input.draftVersion}` : input.idempotencyKey;
  const prior = ctx.orchestration.store.state.managed.actions.find((a) => a.key === sharedKey) ?? ctx.orchestration.store.managedHistory.action(sharedKey);
  if (!prior && draft().handoffDispatchId) throw coded('Restored handoff text needs a fresh handoff review and approval. Open Review restored handoff.', 'STALE');
  if (!prior && input.draftVersion && (draft().version !== input.draftVersion || draft().text.trim() !== input.text)) throw coded('The shared draft changed before send. Nothing was sent.', 'STALE');
  const sent = await managed.send(s.id, { ...input, idempotencyKey: sharedKey }, opts);
  if (input.draftVersion && draft().version === input.draftVersion) {
    if (['failed', 'cancelled'].includes(sent.delivery)) ctx.drafts.put(`conversation:${s.key}`, 'conversation', input.text, { managedAttempt: randomUUID() });
    else if (sent.delivery !== 'unknown') ctx.drafts.remove(`conversation:${s.key}`);
  }
  return { ...sent, draft: draft() };
}
