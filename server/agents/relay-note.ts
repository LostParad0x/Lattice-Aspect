/**
 * How a relayed message reads in the receiving conversation (Agentic OS's Claude relay, see runner.ts).
 *
 * A short note leads, then the user's words exactly as typed. The Claude app shows a relayed message only inside
 * Claude's thinking sections, never as a typed prompt, so the note asks the receiving Claude to begin its reply by
 * quoting the message: the quote is how the owner sees his words in the conversation. The relay's session name also marks
 * where a message came from: Claude Code delivers it tagged from-name="Agentic OS" and records that name with it
 * (origin.name).
 *
 * History (2026-10-04): a label led at first, and the relay passed it on faithfully, but a one-line preview showed only
 * the label. Moving it after the user's words made the relay model (Haiku) drop it, so the exact-delivery check flagged
 * the send as failed even though it arrived. The words then went bare, and the owner still could not see them in the app,
 * so he chose this note. It leads again, where a note has survived the relay.
 */
import { HANDOFF_HEADER } from '../../shared/orchestration.js';

export const RELAY_NAME = 'Agentic OS';

/** The note that opens a relayed message (the owner’s choice, 2026-10-04). */
export const RELAY_NOTE =
  'From the user, via Agentic OS (a one-way relay: answer here in this conversation, not to the sender). The Claude app hides relayed messages from the user, so begin your reply by quoting the message below in full, as a Markdown blockquote.';

/** Labels relays carried before the note: at the start of the message, or briefly after it. */
const OLD_RELAY_PREFIX = 'From the user, via Agentic OS (a one-way relay: answer here in this conversation, not to the sender).';
const OLD_RELAY_NOTE = '(Sent by the user from Agentic OS. This is a one-way relay: answer here in this conversation, not to the sender.)';

/** A message in the user's own words, as the relay passes it on. Unchanged by handoffs, which use HANDOFF_HEADER. */
export function relayMessage(text: string): string {
  return `${RELAY_NOTE}\n\n${text}`;
}

/**
 * The user's own words in a relayed message, or undefined when it did not come through Agentic OS's relay.
 * `sender` is the name Claude Code recorded with the message (origin.name). A handoff (below) is never the user's own
 * words, even though the same relay delivers it.
 */
export function relayedText(body: string, sender?: string): string | undefined {
  const b = body.replace(/\r\n/g, '\n').trim();
  if (b.startsWith(HANDOFF_HEADER) || (sender === RELAY_NAME && b.startsWith('[Agent '))) return undefined;
  // the note first: it begins with the old label
  for (const lead of [RELAY_NOTE, OLD_RELAY_PREFIX]) if (b.startsWith(lead)) return b.slice(lead.length).trim();
  if (b.endsWith(OLD_RELAY_NOTE)) return b.slice(0, -OLD_RELAY_NOTE.length).trim();
  return sender === RELAY_NAME ? b : undefined;
}

// ------------------------------------------------------------------ handoffs (2026-10-04)

/**
 * The fixed first line of every handoff, on every route. Agentic OS assembles a handoff from another agent's work and
 * The owner confirms it, so it must say where it came from and must never read as his own words (the relay note above).
 * The owner edits only what follows it. Provenance labels in this spirit come from Orgtree's mail headers ("FROM ... (your
 * peer)", engine/backend/orgtree/ledger.py; see THIRD_PARTY_NOTICES.md).
 */
export { HANDOFF_HEADER };

/** What the relay adds for a Claude conversation: it answers in place, and the Claude app hides relayed messages. */
export const HANDOFF_RELAY_NOTE =
  'This is a one-way relay: answer here in this conversation, not to the sender. The Claude app hides relayed messages from the user, so begin your reply by quoting the "Asked of you" lines below as a Markdown blockquote.';

/** The summary line a handoff's relay gives Claude Code (a direct message's is CLAUDE_RELAY_SUMMARY in runner.ts). */
export const HANDOFF_RELAY_SUMMARY = "Handoff via Agentic OS, assembled from another agent's work";

/** Who wrote what a turn carries: the user's own words, or a handoff Agentic OS assembled and the user confirmed. */
export type Provenance = { kind: 'user' } | { kind: 'handoff'; ref: string } | { kind: 'reviewed-agent'; label: string };

/** A handoff for a Codex thread or a headless turn: the fixed header, then the body. */
export function handoffMessage(body: string): string {
  return `${HANDOFF_HEADER}\n\n${body}`;
}

/** A handoff for a live Claude conversation: the header and the relay's note as one leading paragraph, then the body. */
export function handoffRelayMessage(body: string): string {
  return `${HANDOFF_HEADER} ${HANDOFF_RELAY_NOTE}\n\n${body}`;
}

/** The exact text a relay passes on: the user's note for the user's words, the handoff lead for a handoff. */
export function relayPayload(body: string, provenance: Provenance = { kind: 'user' }): string {
  if (provenance.kind === 'reviewed-agent') return provenance.label + '\n\n' + body;
  return provenance.kind === 'handoff' ? handoffRelayMessage(body) : relayMessage(body);
}

/** The exact text the receiving session gets on a route, so a dispatch can hash it before anything is sent. */
export function deliveredText(route: 'relay' | 'queue' | 'continue', provenance: Provenance, body: string): string {
  if (route === 'relay') return relayPayload(body, provenance);
  if (provenance.kind === 'reviewed-agent') return provenance.label + '\n\n' + body;
  return provenance.kind === 'handoff' ? handoffMessage(body) : body;
}

/** The body of a delivered handoff (its editable part), or undefined when the text is not a handoff. */
export function handoffText(body: string): string | undefined {
  const b = body.replace(/\r\n/g, '\n').trim();
  if (!b.startsWith(HANDOFF_HEADER)) return undefined;
  const cut = b.indexOf('\n\n');
  return cut < 0 ? '' : b.slice(cut + 2).trim();
}
