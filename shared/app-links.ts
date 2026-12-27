/**
 * Links that open a conversation in a provider's desktop app. Only these exact shapes are ever built or rendered, so a
 * link can never carry another scheme, host or argument.
 *  - Claude: the app's own session tools give claude://claude.ai/epitaxy/<local id> as the link that opens a session
 *    "in this app from outside it".
 *  - Codex: the app's deep-link router opens codex://threads/<thread id> as a local conversation, and the app uses the
 *    same form as its own thread URL (inspected in the installed app on 2026-10-02).
 */
export const CLAUDE_APP_LINK_RE = /^claude:\/\/claude\.ai\/epitaxy\/local_[0-9a-f-]+$/;
export const CODEX_APP_LINK_RE = /^codex:\/\/threads\/[0-9a-f][0-9a-f-]{7,63}$/;

/** The Claude app's link for one of its conversations (local_<uuid>), or undefined when the id is not that shape. */
export function claudeAppLink(localId: string): string | undefined {
  const link = `claude://claude.ai/epitaxy/${localId}`;
  return CLAUDE_APP_LINK_RE.test(link) ? link : undefined;
}

/** The Codex app's link for a thread (its lower-case UUID), or undefined when the id is not that shape. */
export function codexAppLink(threadId: string): string | undefined {
  const link = `codex://threads/${threadId}`;
  return CODEX_APP_LINK_RE.test(link) ? link : undefined;
}

/** True for a link of either app's exact shape. */
export function isAppLink(link: string): boolean {
  return CLAUDE_APP_LINK_RE.test(link) || CODEX_APP_LINK_RE.test(link);
}
