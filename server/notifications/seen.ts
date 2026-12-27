import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../store.js';

/**
 * Done until seen (2026-11-06, Herdr H4; pattern after herdr-app 207dbdc (Apache-2.0), model.rs and docs/labels.md). A
 * session's turn that ended stays "new" until the owner has looked at it: `turn` rises when an Agentic OS turn ends (the
 * managed service's `turnEnded` hook, connectNotifications), and `seenTurn` rises to it, never down, when the page reports
 * that a Conversation panel showing that session is drawn in a focused, visible window (POST /api/seen, about every 4 s
 * while it is). The marks are presentation only, kept here and nowhere else: they never touch a provider's own read state,
 * send nothing and start nothing. A session the app only observes (the Claude and Codex desktop apps, the CLIs) gets no
 * mark: nothing here evidences that its turn ended, and Live Activity's rule holds, a quiet source says nothing.
 */

/** A conversation reported looked at within this long counts as being looked at now (its "replied" notice is skipped). */
export const LOOKING_MS = 10_000;
/** How many sessions keep a mark (the oldest turn ends go first). */
export const SEEN_MARKS_MAX = 500;
/** "provider:id", as the conversation panels and the crew name a session. */
export const SEEN_KEY_RE = /^[a-z][a-z0-9-]{0,23}:[\w.:-]{1,200}$/;

export interface SeenMark {
  /** Turns of this session that ended (done or failed) since the mark was made. */
  turn: number;
  /** The last of them the owner has seen; never more than `turn`. */
  seenTurn: number;
  /** How the last turn ended. */
  state?: 'done' | 'failed';
  endedAt?: string;
}

interface SeenFile {
  version: 1;
  marks: Record<string, SeenMark>;
}

export class SeenMarks {
  private readonly file: string;
  private marks: Record<string, SeenMark>;
  /** When each conversation was last reported looked at (kept in memory only). */
  private readonly lookedAt = new Map<string, number>();
  private readonly now: () => number;

  constructor(dataDir: string, opts: { now?: () => number } = {}) {
    this.file = path.join(dataDir, 'notifications', 'seen.json');
    this.now = opts.now ?? Date.now;
    this.marks = this.load();
  }

  private load(): Record<string, SeenMark> {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<SeenFile>;
      if (v?.version !== 1 || !v.marks || typeof v.marks !== 'object') return {};
      const out: Record<string, SeenMark> = {};
      for (const [k, m] of Object.entries(v.marks).slice(0, SEEN_MARKS_MAX)) {
        if (!SEEN_KEY_RE.test(k) || !m || typeof m.turn !== 'number' || typeof m.seenTurn !== 'number' || !Number.isInteger(m.turn) || m.turn < 0) continue;
        const seenTurn = Math.max(0, Math.min(m.turn, Math.floor(m.seenTurn)));
        out[k] = { turn: m.turn, seenTurn, ...(m.state === 'done' || m.state === 'failed' ? { state: m.state } : {}), ...(typeof m.endedAt === 'string' && m.endedAt.length <= 40 ? { endedAt: m.endedAt } : {}) };
      }
      return out;
    } catch {
      // missing or unreadable: no marks, which only means nothing shows as new
      return {};
    }
  }

  private save(): void {
    const keys = Object.keys(this.marks);
    if (keys.length > SEEN_MARKS_MAX) this.marks = Object.fromEntries(Object.entries(this.marks).sort((a, b) => (b[1].endedAt ?? '').localeCompare(a[1].endedAt ?? '')).slice(0, SEEN_MARKS_MAX));
    try { writeJsonAtomic(this.file, { version: 1, marks: this.marks } satisfies SeenFile); }
    catch (err) { console.error('[agentic-os] seen marks could not be saved:', (err as Error).message); }
  }

  /** Whether the page reported this conversation looked at within LOOKING_MS. */
  lookingAt(key: string): boolean {
    const at = this.lookedAt.get(key.toLowerCase());
    return at !== undefined && this.now() - at < LOOKING_MS;
  }

  /** A turn of this session ended. Ending while it is looked at, it is seen as it ends and never shows as new. */
  turnEnded(key: string, state: 'done' | 'failed'): SeenMark | undefined {
    if (!SEEN_KEY_RE.test(key)) return undefined;
    const k = key.toLowerCase();
    const cur = this.marks[k] ?? { turn: 0, seenTurn: 0 };
    const turn = cur.turn + 1;
    const mark: SeenMark = { turn, seenTurn: this.lookingAt(k) ? turn : cur.seenTurn, state, endedAt: new Date(this.now()).toISOString() };
    this.marks[k] = mark;
    this.save();
    return mark;
  }

  /** The page reports this conversation drawn in a focused, visible window: everything that ended so far is seen. */
  look(key: string): SeenMark | undefined {
    if (!SEEN_KEY_RE.test(key)) return undefined;
    const k = key.toLowerCase();
    this.lookedAt.set(k, this.now());
    if (this.lookedAt.size > SEEN_MARKS_MAX) this.lookedAt.delete(this.lookedAt.keys().next().value!);
    const cur = this.marks[k];
    if (!cur || cur.seenTurn >= cur.turn) return cur;
    this.marks[k] = { ...cur, seenTurn: cur.turn };
    this.save();
    return this.marks[k];
  }

  /** Every mark, by session key (lower case). */
  all(): Record<string, SeenMark> {
    return Object.fromEntries(Object.entries(this.marks).map(([k, m]) => [k, { ...m }]));
  }
}
