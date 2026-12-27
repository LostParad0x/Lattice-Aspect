import type { AgentSummary, AgentTurn } from '../../shared/types.js';
import type { ExecutionState } from '../../shared/unified.js';
import { DIGEST_LIMITS, DIGEST_ORDER, type Digest, type DigestEntry, type DigestState } from '../../shared/digest.js';
import { parseLines, readWindowBeforeAsync, type FileFacts, type TranscriptFile } from '../agents/transcripts.js';

/**
 * Home's "Since you were last here" (upgrade plan 2.5, 2026-11-10): per agent or thread, what happened after `since`, from
 * what the app already records and nothing new: the agents list and the transcript facts it read (state, last activity,
 * title, project, the tail's signals), the app's own turn log, the managed sessions' records (digestFacts) and the teams'
 * recorded changes and reported tests (workSince). Read only.
 *
 * Each entry's state comes from one source and says which (shared/digest.ts): a managed session's own record, the turns
 * the app ran, or, for a session the app only watches, its transcript and no more. A figure that cannot be known is left
 * out: a watched session's turn count is given only when the transcript read reaches back to `since`. Sessions with nothing
 * after `since` are left out. Bounded: DIGEST_LIMITS entries, each text cut to its limit.
 */

/** A watched session whose transcript stops mid-step and has not been written for this long went quiet. */
export const QUIET_MS = 10 * 60_000;
/** How much of a watched transcript's end is read to count its prompts after `since`. */
export const PROMPT_READ_BYTES = 256 * 1024;

export interface ManagedDigestFacts { execution: ExecutionState; sends: number; said?: { text: string; at: string }; error?: string }
export interface TeamWork { sessionKey: string; team: string; changes: string[]; tests: Array<{ command: string; result: string }> }

export interface DigestInput {
  since: string;
  sinceFrom: Digest['sinceFrom'];
  agents: AgentSummary[];
  /** The transcript facts the list read, by session key. */
  facts: Map<string, FileFacts>;
  /** The app's own turns (the newest record of each), running ones included. */
  turns: AgentTurn[];
  managed?: (a: AgentSummary) => ManagedDigestFacts | undefined;
  teamWork?: TeamWork[];
  /** The prompts after `since` in a watched session's transcript, or undefined when that cannot be known. */
  promptsSince?: (a: AgentSummary) => Promise<number | undefined>;
  /** Sessions never shown (the app's own summary runs). */
  skip?: (a: AgentSummary) => boolean;
  now?: number;
}

const clip = (s: string, max: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const offsetOf = (id: string | undefined) => (id ? Number(id.split(':')[0]) : -1);

type Draft = Omit<DigestEntry, 'key' | 'provider' | 'title' | 'projectId'>;

export async function buildDigest(input: DigestInput): Promise<Digest> {
  const now = input.now ?? Date.now();
  const sinceMs = Date.parse(input.since);
  const after = (iso: string | undefined) => !!iso && Date.parse(iso) > sinceMs;
  const drafts: Array<{ a: AgentSummary; d: Draft }> = [];
  for (const a of input.agents) {
    if (input.skip?.(a)) continue;
    const d = a.managedId ? fromManaged(a, input.managed?.(a), after) : (fromAppTurns(a, input.turns, after) ?? fromTranscript(a, input.facts.get(a.key), after, now));
    if (d) drafts.push({ a, d });
  }
  drafts.sort((x, y) => DIGEST_ORDER[x.d.state] - DIGEST_ORDER[y.d.state] || y.d.at.localeCompare(x.d.at));
  const counts: Digest['counts'] = {};
  for (const { d } of drafts) counts[d.state] = (counts[d.state] ?? 0) + 1;
  const kept = drafts.slice(0, DIGEST_LIMITS.entries);
  const work = new Map((input.teamWork ?? []).map((w) => [w.sessionKey.toLowerCase(), w]));
  const entries: DigestEntry[] = [];
  for (const { a, d } of kept) {
    // a watched session's prompts are counted only for the entries shown, one transcript at a time
    if (d.source === 'transcript' && input.promptsSince) {
      const n = await input.promptsSince(a).catch(() => undefined);
      if (n !== undefined) d.turns = n;
    }
    const w = work.get(a.key.toLowerCase());
    entries.push({ key: a.key, provider: a.provider, title: clip(a.title, DIGEST_LIMITS.title), ...(a.projectId ? { projectId: a.projectId } : {}), ...d, ...(w && (w.changes.length || w.tests.length) ? { team: teamPart(w) } : {}) });
  }
  return { since: new Date(sinceMs).toISOString(), sinceFrom: input.sinceFrom, checkedAt: new Date(now).toISOString(), entries, more: drafts.length - kept.length, counts };
}

function teamPart(w: TeamWork): NonNullable<DigestEntry['team']> {
  const changes = w.changes.slice(-DIGEST_LIMITS.changes).map((p) => clip(p, DIGEST_LIMITS.path));
  const tests = w.tests.slice(-DIGEST_LIMITS.tests).map((t) => ({ command: clip(t.command, DIGEST_LIMITS.test), result: clip(t.result, DIGEST_LIMITS.test) }));
  return { name: clip(w.team, DIGEST_LIMITS.title), changes, moreChanges: w.changes.length - changes.length, tests, moreTests: w.tests.length - tests.length };
}

const MANAGED_STATE: Record<ExecutionState, DigestState> = { idle: 'finished', finished: 'finished', starting: 'working', running: 'working', 'interrupt-requested': 'working', 'awaiting-approval': 'waiting', 'awaiting-input': 'waiting', interrupted: 'stopped', failed: 'failed', unknown: 'quiet' };

/** A managed session: its own record says how it stands, how many messages it took and what it said. */
function fromManaged(a: AgentSummary, m: ManagedDigestFacts | undefined, after: (iso?: string) => boolean): Draft | undefined {
  const at = a.lastActivityAt;
  if (!at || !after(at)) return undefined;
  const state: DigestState = m ? MANAGED_STATE[m.execution] : a.needs ? 'waiting' : a.state === 'working' ? 'working' : 'finished';
  const why = m?.execution === 'awaiting-approval' || a.needs === 'approval' ? 'It waits for your approval.'
    : m?.execution === 'awaiting-input' || a.needs === 'input' ? 'It waits for your answer.'
    : state === 'failed' && m?.error ? clip(m.error, DIGEST_LIMITS.why)
    : m?.execution === 'unknown' ? 'Lattice Aspect couldn’t tell how its last turn ended.' : undefined;
  return { state, source: 'managed', at, ...(m ? { turns: m.sends } : {}), ...(m?.said && after(m.said.at) ? { said: { text: clip(m.said.text, DIGEST_LIMITS.said), at: m.said.at } } : {}), ...(why ? { why } : {}) };
}

/** A session the app ran turns in after `since`: the newest turn says how it stands; the count is the app's own. */
function fromAppTurns(a: AgentSummary, turns: AgentTurn[], after: (iso?: string) => boolean): Draft | undefined {
  const id = a.sessionId.toLowerCase();
  const mine = new Map<string, AgentTurn>();
  for (const t of [...turns, ...(a.turn ? [a.turn] : [])]) {
    if (t.provider !== a.provider || !(t.sessionId?.toLowerCase() === id || t.targetSessionId?.toLowerCase() === id || t.id === a.sessionId)) continue;
    // a turn that began before `since` and still runs counts when the session has written since
    if (after(t.startedAt) || after(t.endedAt) || (t.state === 'running' && after(a.lastActivityAt))) mine.set(t.id, t);
  }
  if (!mine.size) return undefined;
  const recent = [...mine.values()].sort((x, y) => y.startedAt.localeCompare(x.startedAt));
  const newest = recent.find((t) => t.state === 'running') ?? recent[0]!;
  const state: DigestState = newest.state === 'running' ? 'working' : newest.state === 'failed' ? 'failed' : newest.state === 'stopped' ? 'stopped' : 'finished';
  const ended = recent.find((t) => t.state === 'done' && t.resultText && after(t.endedAt));
  const at = [a.lastActivityAt, newest.endedAt, newest.startedAt].filter((x): x is string => !!x).sort().at(-1)!;
  return { state, source: 'app-turn', at, turns: recent.length, ...(ended ? { said: { text: clip(ended.resultText!, DIGEST_LIMITS.said), at: ended.endedAt } } : {}), ...(state === 'failed' && newest.error ? { why: clip(newest.error, DIGEST_LIMITS.why) } : {}) };
}

/** A session the app only watches: what the end of its transcript shows, and no more. */
function fromTranscript(a: AgentSummary, f: FileFacts | undefined, after: (iso?: string) => boolean, now: number): Draft | undefined {
  const at = a.lastActivityAt;
  if (!at || !after(at)) return undefined;
  const tail = f?.tail ?? {};
  const said = tail.lastAssistantText && after(tail.lastAssistantText.at ?? at) ? { text: clip(tail.lastAssistantText.text, DIGEST_LIMITS.said), ...(tail.lastAssistantText.at ? { at: tail.lastAssistantText.at } : {}) } : undefined;
  const base = { source: 'transcript' as const, at, ...(said ? { said } : {}) };
  if (a.state === 'working') return { ...base, state: 'working' };
  if (tail.blockedAsk && after(tail.blockedAsk.at ?? at)) return { ...base, state: 'waiting', why: clip(tail.blockedAsk.text, DIGEST_LIMITS.why) };
  if (f?.meta.approvalRequest) return { ...base, state: 'waiting', why: 'It asked for your approval or an answer.' };
  if (tail.error && after(tail.error.at ?? at)) return { ...base, state: 'failed', why: clip(tail.error.text || 'An error ended its turn.', DIGEST_LIMITS.why) };
  const answered = offsetOf(tail.lastAssistantText?.id);
  if (tail.stopped && offsetOf(tail.stopped.id) > answered) return { ...base, state: 'stopped', why: clip(tail.stopped.text, DIGEST_LIMITS.why) };
  // mid-step: a tool call with no result after it, or a prompt with no answer after it
  const open = tail.openTool, unanswered = !!tail.lastUser && offsetOf(tail.lastUser.id) > answered;
  if (open || unanswered) {
    const quiet = now - Date.parse(at) >= QUIET_MS || a.state === 'idle';
    return { ...base, state: quiet ? 'quiet' : 'working', why: quiet ? (open ? 'It started a step and nothing has come since.' : 'It hasn’t answered your last message.') : open ? 'It is working on a step.' : 'It is working on your last message.' };
  }
  return { ...base, state: 'finished' };
}

/**
 * The prompts after `since` in the newest PROMPT_READ_BYTES of a transcript, or undefined when the read does not reach
 * back to `since` (the count would be short) or the file cannot be read. One record with text and an image counts once.
 */
export async function promptsInTranscript(file: TranscriptFile | undefined, since: string, maxBytes = PROMPT_READ_BYTES): Promise<number | undefined> {
  if (!file) return undefined;
  try {
    const win = await readWindowBeforeAsync(file.file, file.size, maxBytes);
    const events = parseLines(file.provider, win.lines, {});
    const sinceMs = Date.parse(since);
    const first = events.find((e) => e.at);
    if (win.start > 0 && !(first?.at && Date.parse(first.at) <= sinceMs)) return undefined;
    const prompts = new Set<number>();
    for (const e of events) if (e.role === 'user' && e.kind === 'text' && !e.sidechain && e.at && Date.parse(e.at) > sinceMs) prompts.add(offsetOf(e.id));
    return prompts.size;
  } catch {
    return undefined;
  }
}
