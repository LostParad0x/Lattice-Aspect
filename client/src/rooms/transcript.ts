import type { RoomDelivery, RoomMessage } from '@shared/rooms';

/**
 * The transcript as the reader follows it (2026-10-10): each request (the user's message or an assignment) with the
 * replies it received gathered under it, even when other messages arrived between them; notices on their own; a reply
 * whose request is no longer in view stands alone. Groups keep the order of their first message. Display only.
 */
export interface TranscriptGroup { key: string; request?: RoomMessage; replies: RoomMessage[]; notice?: RoomMessage; orphan?: boolean }

const isRequest = (m: RoomMessage) => m.author === 'user' || m.kind === 'assignment';

export function groupTranscript(messages: RoomMessage[]): TranscriptGroup[] {
  const out: TranscriptGroup[] = [], bySeq = new Map<number, TranscriptGroup>();
  for (const m of [...messages].sort((a, b) => a.seq - b.seq)) {
    if (isRequest(m)) { const g: TranscriptGroup = { key: `r${m.seq}`, request: m, replies: [] }; bySeq.set(m.seq, g); out.push(g); continue; }
    if (m.author === 'system') { out.push({ key: `n${m.seq}`, notice: m, replies: [] }); continue; }
    // Open floor (2026-11-07): a reply to another participant's reply joins the request that started the exchange.
    const g = m.replyTo !== undefined ? bySeq.get(m.replyTo) : undefined;
    if (g) { g.replies.push(m); bySeq.set(m.seq, g); } else out.push({ key: `o${m.seq}`, replies: [m], orphan: true });
  }
  return out;
}

/** Only what concerns one participant: requests addressed to it (with its own replies), its other replies, and notices
 * addressed to it. */
export function forParticipant(groups: TranscriptGroup[], id: string): TranscriptGroup[] {
  const out: TranscriptGroup[] = [];
  for (const g of groups) {
    if (g.notice) { if (g.notice.recipients?.includes(id)) out.push(g); continue; }
    const replies = g.replies.filter(r => r.author === id);
    if (g.request ? g.request.recipients?.includes(id) || replies.length : replies.length) out.push({ ...g, replies });
  }
  return out;
}

/** Replies written by each participant, for the roster's counts. */
export function replyCounts(messages: RoomMessage[]): Map<string, number> {
  const n = new Map<string, number>();
  for (const m of messages) if (!isRequest(m) && m.author !== 'system') n.set(m.author, (n.get(m.author) ?? 0) + 1);
  return n;
}

/**
 * The replies being written now under one group (package A, 2026-11-12): turns in progress (sending, with their managed
 * action known and no reply posted yet) of the group's request, or of a reply in it (an open-floor wake-up), and only the
 * chosen participant's while the transcript is filtered to one. Each shows as a live row until its settled reply lands.
 */
export function writingDeliveries(deliveries: readonly RoomDelivery[], group: Pick<TranscriptGroup, 'request' | 'replies'>, filter?: string): RoomDelivery[] {
  if (!group.request) return [];
  const seqs = new Set([group.request.seq, ...group.replies.map((r) => r.seq)]);
  return deliveries.filter((d) => d.state === 'sending' && !!d.actionId && d.replySeq === undefined && seqs.has(d.messageSeq) && (!filter || d.participantId === filter));
}
