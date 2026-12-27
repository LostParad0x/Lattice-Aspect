import fs from 'node:fs';
import type { AgentEvent, AgentProvider } from '../../shared/types.js';
import type { WorkState } from '../../shared/orchestration.js';
import { parseLines, readLines } from '../agents/transcripts.js';

/**
 * Read-only evidence from the receiving session's own transcript: did the message arrive, and what has the session
 * done since. A provider accepting a message is not proof of either, and "done" in prose is a claim; a reply is reported
 * as a reply for the owner to review, never as verified completion. As in Orgtree's inbox, serving a message is not proof it
 * was received: receipt is the message itself appearing in the session's record (engine/backend/orgtree/inbox.py; see
 * THIRD_PARTY_NOTICES.md). Reads are bounded and start where the last look stopped.
 */

const WINDOW = 4 * 1024 * 1024;

export interface Cursor {
  /** Where to read from next: the end of the transcript when the message was sent, then where the last look stopped. */
  offset: number;
  /** Where the delivered message was found, once it was. */
  deliveredAt?: number;
}

function inputTexts(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.filter((c) => c && typeof c === 'object' && typeof (c as any).text === 'string' && ((c as any).type === 'text' || (c as any).type === 'input_text')).map((c) => (c as any).text as string);
}

/** True when a raw transcript record is the delivered message itself, byte for byte (trimmed). */
export function isDelivered(provider: AgentProvider, rec: any, payload: string): boolean {
  const want = payload.trim();
  if (provider === 'claude') {
    if (rec?.type !== 'user') return false;
    if (rec.isMeta && rec.origin?.kind === 'peer' && typeof rec.origin.body === 'string') return rec.origin.body.trim() === want;
    return !rec.isMeta && inputTexts(rec.message?.content).some((t) => t.trim() === want);
  }
  return rec?.type === 'response_item' && rec.payload?.type === 'message' && rec.payload.role === 'user' && inputTexts(rec.payload.content).some((t) => t.trim() === want);
}

/** The size of a transcript right now (where to start looking after a send), or 0 when it cannot be read. */
export function transcriptSize(file: string | undefined): number {
  if (!file) return 0;
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** Look for the delivered message after the cursor. Returns the updated cursor and where (and when) it was found. */
export function findDelivered(provider: AgentProvider, file: string | undefined, cursor: Cursor, payload: string): { cursor: Cursor; found?: { at?: string } } {
  if (!file || cursor.deliveredAt !== undefined) return { cursor };
  const size = transcriptSize(file);
  if (size <= cursor.offset) return { cursor: { offset: Math.min(cursor.offset, size) } };
  let win: ReturnType<typeof readLines>;
  try {
    win = readLines(file, cursor.offset, Math.min(size, cursor.offset + WINDOW));
  } catch {
    return { cursor };
  }
  for (const line of win.lines) {
    if (!line.text.startsWith('{')) continue;
    let rec: any;
    try {
      rec = JSON.parse(line.text);
    } catch {
      continue;
    }
    if (isDelivered(provider, rec, payload)) return { cursor: { offset: line.offset, deliveredAt: line.offset }, found: { at: typeof rec.timestamp === 'string' ? rec.timestamp : undefined } };
  }
  return { cursor: { offset: win.end } };
}

export interface WorkSeen {
  state: WorkState;
  at?: string;
  detail?: string;
  /** The newest reply after the message, redacted and short, for the owner to review. */
  reply?: string;
}

/**
 * What the session did after the delivered message, from its own records. `live` is what the Agents view says right now
 * (working, idle...), so a reply is only called a reply once the session has stopped working on it.
 */
export function workAfter(provider: AgentProvider, file: string | undefined, cursor: Cursor, live: 'working' | 'idle' | 'active' | 'ended' | 'unknown'): WorkSeen {
  if (!file || cursor.deliveredAt === undefined) return { state: 'not-observed' };
  const size = transcriptSize(file);
  let events: AgentEvent[] = [];
  try {
    const win = readLines(file, cursor.deliveredAt, Math.min(size, cursor.deliveredAt + WINDOW));
    events = parseLines(provider, win.lines, {}).filter((e) => !e.sidechain);
  } catch {
    return { state: 'unknown', detail: 'The transcript could not be read just now.' };
  }
  // the first event is the delivered message itself
  const after = events.slice(1);
  const stopped = [...after].reverse().find((e) => e.kind === 'status' && /interrupted|aborted/i.test(e.text ?? ''));
  const error = [...after].reverse().find((e) => e.kind === 'error');
  const reply = [...after].reverse().find((e) => e.role === 'assistant' && e.kind === 'text' && e.text?.trim());
  const busy = after.some((e) => e.role === 'assistant' || (e.kind === 'status' && /turn started/i.test(e.text ?? '')));
  const turnDone = provider === 'codex' ? after.some((e) => e.kind === 'status' && /turn complete/i.test(e.text ?? '')) : undefined;
  const lastIdx = after.length - 1;
  if (stopped && after.indexOf(stopped) >= after.indexOf(reply ?? stopped)) return { state: 'stopped', at: stopped.at, detail: stopped.text };
  if (error && after.indexOf(error) === lastIdx) return { state: 'stopped', at: error.at, detail: error.text?.slice(0, 200) };
  if (reply && (turnDone || (provider === 'claude' && live !== 'working'))) return { state: 'replied', at: reply.at, reply: reply.text!.replace(/\s+/g, ' ').trim().slice(0, 600) };
  if (busy) return { state: 'working', at: after[lastIdx]?.at };
  return { state: 'received', at: events[0]?.at };
}
