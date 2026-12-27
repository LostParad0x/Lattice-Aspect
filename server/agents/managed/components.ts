import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeFileDurable } from '../../lib/durable-write.js';
import { coded } from '../../lib/http.js';
import type { HostTool } from './host-tools.js';
import type { ManagedSessions } from './service.js';
import type { ManagedAction, ManagedSession } from '../../../shared/unified.js';
import { PLAN_REVIEW_TYPE } from '../../../shared/components-plan.js';
import { ASK_QUESTION_DESCRIPTION, ASK_QUESTION_TOOL, COMPONENT_EVIDENCE_MAX, COMPONENT_EVIDENCE_PER_RECORD, COMPONENT_FILE_MAX, COMPONENT_ID_RE, COMPONENT_LIMITS, COMPONENT_SCHEMA, COMPONENT_SESSION_RE, COMPONENT_STATES, COMPONENT_TYPE_RE, componentOriginSchema, componentRecordSchema, componentShortId, componentType, questionRequest, type ComponentEvidence, type ComponentRecord, type ComponentState, type DegradedComponent } from '../../../shared/components.js';

/**
 * Interactive components on disk (2026-11-25, Phase 1; docs/COMPONENTS.md): one JSON file per component,
 * <data>/managed-components/<session>/<component>.json, written whole at each revision with the crash-safe write
 * (lib/durable-write.ts: a flushed temporary file renamed over the old one, so a crash leaves the old revision or the new).
 *
 * Why here and not in orchestration/managed-history/: the census an older build runs there at every start
 * (history-capacity.ts start) refuses any folder it does not know ("Unexpected managed history entry"), so a rollback
 * would fence every send. Why not in state.json: that file is rewritten whole on every change of the outbox, and a
 * record a person answers days later has no reason to ride every one of those writes.
 *
 * Reading is defensive and changes nothing: a file that is missing, larger than COMPONENT_FILE_MAX, unparsable, names
 * another id or session, or fails the record's schema is skipped and counted, never thrown, rewritten or deleted. One of
 * a newer schema, or of a type or version this build does not know, is still listed, as text (drawable false), when its
 * id, session, type, state, creation time and text read; this build never rewrites it.
 *
 * Evidence (Phase 2, 2026-11-25): <data>/managed-components/<session>/evidence/<component>.<n>.json, n 1 or 2, written with
 * the same crash-safe write before the revision that names it, its size and SHA-256 (held in the record) checked on every
 * read. The loader reads only <uuid>.json in the session folder, so the evidence folder is invisible to it, in the Phase 1
 * build too, and removeSession takes it with the conversation. Not in managed-history's payload store: an older build's census
 * refuses a folder it does not know there, and its reclaim would take what it does not know is referenced.
 */

/** A component as this build holds it: whole (drawable), or one it can show only as text. */
export type StoredComponent = { drawable: true; record: ComponentRecord } | { drawable: false; record: DegradedComponent };

/** How many files of one conversation are read at most (twice what a conversation may make); the rest are counted as skipped. */
const READ_MAX = COMPONENT_LIMITS.perConversation * 2;

export class ManagedComponents {
  readonly root: string;
  private readonly sessions = new Map<string, { items: Map<string, StoredComponent>; skipped: number }>();

  constructor(dataDir: string, private readonly write: (file: string, text: string) => void = writeFileDurable) {
    this.root = path.join(dataDir, 'managed-components');
  }

  /** A conversation's folder, from its id only after the id's form is checked (path scoping, AGENTS.md rule 6). */
  private folder(sessionId: string): string {
    if (!COMPONENT_SESSION_RE.test(sessionId)) throw coded('Invalid managed session.', 'BAD_REQUEST');
    return path.join(this.root, sessionId);
  }
  private file(sessionId: string, id: string): string {
    if (!COMPONENT_ID_RE.test(id)) throw coded('Invalid component.', 'BAD_REQUEST');
    return path.join(this.folder(sessionId), `${id}.json`);
  }
  /** Evidence snapshot n (1 or 2) of a component, from ids of their form only. */
  private evidenceFile(sessionId: string, id: string, n: number): string {
    if (!COMPONENT_ID_RE.test(id) || !Number.isSafeInteger(n) || n < 1 || n > COMPONENT_EVIDENCE_PER_RECORD) throw coded('Invalid component evidence.', 'BAD_REQUEST');
    return path.join(this.folder(sessionId), 'evidence', `${id}.${n}.json`);
  }

  /** Read once per conversation per start, on first use; afterwards the cache is what this service saved. */
  private load(sessionId: string) {
    const held = this.sessions.get(sessionId);
    if (held) return held;
    const dir = this.folder(sessionId), items = new Map<string, StoredComponent>();
    let skipped = 0, names: string[] = [];
    try { if (fs.lstatSync(dir).isDirectory()) names = fs.readdirSync(dir); } catch { names = []; }
    // only <uuid>.json: a leftover temporary file of an interrupted write is no component, and is left where it is
    const files = names.filter((n) => n.endsWith('.json') && COMPONENT_ID_RE.test(n.slice(0, -5)));
    for (const name of files.slice(0, READ_MAX)) {
      const id = name.slice(0, -5), stored = readComponent(path.join(dir, name), sessionId, id);
      if (stored) items.set(id, stored); else skipped++;
    }
    skipped += Math.max(0, files.length - READ_MAX);
    const entry = { items, skipped };
    this.sessions.set(sessionId, entry);
    return entry;
  }

  /** Every component of a conversation this build lists, oldest first. */
  list(sessionId: string): StoredComponent[] {
    return [...this.load(sessionId).items.values()].sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt) || a.record.id.localeCompare(b.record.id));
  }
  get(sessionId: string, id: string): StoredComponent | undefined {
    if (!COMPONENT_ID_RE.test(id)) return undefined;
    return this.load(sessionId).items.get(id);
  }
  /** How many of its files were skipped as unreadable (they stay on disk as they are). */
  skipped(sessionId: string): number { return this.load(sessionId).skipped; }
  /** A short string that changes with every save in the conversation (the stream's liveRevision). */
  revision(sessionId: string): string {
    let revs = 0;
    const { items } = this.load(sessionId);
    for (const c of items.values()) revs += c.record.rev;
    return `${items.size}:${revs}`;
  }

  /**
   * Writes one revision whole, then holds it. Refused: a record that is not a whole record of this schema, one larger
   * than a file may be read at, one this build holds only as text, and a new id whose file already exists unread.
   */
  save(record: ComponentRecord): void {
    const { items } = this.load(record.sessionId), file = this.file(record.sessionId, record.id), held = items.get(record.id);
    if (held && !held.drawable) throw coded('This build does not rewrite a component it can show only as text.', 'UNSUPPORTED');
    if (!held && fs.existsSync(file)) throw coded('A component file of this id is there and could not be read; it is left as it is.', 'CONFLICT');
    const def = componentType(record.type);
    if (!def || def.v !== record.v || !componentRecordSchema.safeParse(record).success || !def.body.safeParse(record.body).success || !recordFits(record)) throw coded('The component is not a whole record of this build; nothing was written.', 'BAD_REQUEST');
    const text = JSON.stringify(record);
    if (Buffer.byteLength(text) > COMPONENT_FILE_MAX) throw coded(`The component would be larger than the ${COMPONENT_FILE_MAX} bytes a component file may be; nothing was written.`, 'TOO_LARGE');
    this.write(file, text);
    items.set(record.id, { drawable: true, record: structuredClone(record) });
  }

  /**
   * Writes evidence snapshot n of a component (Phase 2), before the revision that names it: the value serialized once, at
   * most `cap` bytes (never more than COMPONENT_EVIDENCE_MAX), with the crash-safe write. A file at n that no record names
   * (an attempt a crash interrupted before its revision) is written over. Answers what the record keeps of it.
   */
  saveEvidence(sessionId: string, id: string, n: number, value: unknown, cap: number): { bytes: number; sha256: string } {
    const file = this.evidenceFile(sessionId, id, n), max = Math.min(cap, COMPONENT_EVIDENCE_MAX);
    let text: string | undefined;
    try { text = JSON.stringify(value); } catch { text = undefined; }
    if (text === undefined) throw coded('The snapshot is not JSON; nothing was kept.', 'BAD_REQUEST');
    const bytes = Buffer.byteLength(text);
    if (bytes > max) throw coded(`The snapshot is ${bytes} bytes, more than the ${max} one may be; nothing was kept.`, 'TOO_LARGE');
    this.write(file, text);
    return { bytes, sha256: createHash('sha256').update(text).digest('hex') };
  }
  /** Evidence as the record names it, read only when its size and SHA-256 match; else undefined. Changes nothing on disk. */
  readEvidence(sessionId: string, id: string, entry: Pick<ComponentEvidence, 'id' | 'bytes' | 'sha256'>): { value: unknown } | undefined {
    const n = Number(entry.id.slice(1));
    let buf: Buffer;
    try {
      const file = this.evidenceFile(sessionId, id, n), st = fs.lstatSync(file);
      if (!st.isFile() || st.size !== entry.bytes || st.size > COMPONENT_EVIDENCE_MAX) return undefined;
      buf = fs.readFileSync(file);
    } catch { return undefined; }
    if (buf.length !== entry.bytes || createHash('sha256').update(buf).digest('hex') !== entry.sha256) return undefined;
    try { return { value: JSON.parse(buf.toString('utf8')) }; } catch { return undefined; }
  }

  /** The conversation's folder goes with the conversation (ManagedSessions.withdraw), as its managed-context folder does. */
  removeSession(sessionId: string): void {
    const dir = this.folder(sessionId);
    this.sessions.delete(sessionId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** What show_question with plan true answers (Phase 2): the plan review's short id, where the review will come, and that
 * held work waits. It reads as no permission: approving a plan grants nothing. */
export const planReviewShown = (id: string): string => `Shown to the person as plan review ${componentShortId(id)}. Their review will arrive later as a message from them; do not wait for it, and do not start held work.`;
/** What show_question answers when the question was shown: one line, the short id, and where the answer will come. */
export const askQuestionShown = (id: string): string => `Shown to the person as question ${componentShortId(id)}. Their answer will arrive later as a message from them; do not wait for it.`;

/**
 * show_question (2026-11-25): a question with options shown in the calling conversation, answered later by the person as a
 * message of their own. Decided by the service for this session and this turn only (the session and action are bound when
 * the turn starts; no argument names either). Every role and permission level has it: asking changes nothing on the PC.
 * It returns at once, so it is no way to wait for an answer or to ask permission to run something.
 */
export function askQuestionTool(managed: Pick<ManagedSessions, 'createComponent'>, session: ManagedSession, action: Pick<ManagedAction, 'id'>): HostTool {
  const tool: HostTool<typeof questionRequest> = {
    name: ASK_QUESTION_TOOL, description: ASK_QUESTION_DESCRIPTION, input: questionRequest,
    // plan true (Phase 2, 2026-11-25): the options are a plan's steps, and the service makes a plan review in place of a
    // question; absent or false, a question exactly as before, its record and its answer here unchanged
    run: (args, ctx) => {
      const plan = args.plan === true, made = managed.createComponent({ sessionId: session.id, actionId: action.id, callId: ctx.callId, ...(ctx.nativeTurnId ? { nativeTurnId: ctx.nativeTurnId } : {}), tool: ASK_QUESTION_TOOL, type: plan ? PLAN_REVIEW_TYPE : 'question', request: args });
      return plan ? planReviewShown(made.id) : askQuestionShown(made.id);
    },
  };
  return tool as unknown as HostTool;
}

/** One file as this build reads it, or undefined (skipped). Changes nothing on disk. */
export function readComponent(file: string, sessionId: string, id: string): StoredComponent | undefined {
  let raw: unknown;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > COMPONENT_FILE_MAX) return undefined;
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return undefined; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.id !== id || r.sessionId !== sessionId) return undefined;
  if (typeof r.type !== 'string' || !COMPONENT_TYPE_RE.test(r.type) || !COMPONENT_STATES.includes(r.state as ComponentState) || typeof r.createdAt !== 'string' || typeof r.text !== 'string') return undefined;
  const def = componentType(r.type), newer = typeof r.schema === 'number' && r.schema > COMPONENT_SCHEMA;
  if (newer || !def || r.v !== def.v) return textOnly(r, id, sessionId);
  const parsed = componentRecordSchema.safeParse(raw);
  if (!parsed.success || !def.body.safeParse(parsed.data.body).success) return undefined;
  // a reply this build cannot read (review L8: a value its type's reply schema refuses, or a reply the type does not take)
  // would break whatever reads it: the record is shown as its text, never drawn or answered. So would a press of an action
  // the type does not have, more interactions or evidence than the type takes, or links the type would not make.
  if (!recordFits(parsed.data as ComponentRecord)) return textOnly(r, id, sessionId);
  return { drawable: true, record: parsed.data as ComponentRecord };
}

/**
 * Whether a record holds only what its type takes: every reply one the type takes, with a value its reply schema reads;
 * every press one of its actions; no more interactions than the type's own cap; evidence only for a type that keeps it, each
 * snapshot within the type's cap and numbered e1, e2 in order; and exactly the links the type makes from the body.
 */
function recordFits(record: ComponentRecord): boolean {
  const def = componentType(record.type);
  if (!def || record.interactions.length > def.interactions) return false;
  const interactionsRead = record.interactions.every((i) => (i.kind === 'reply' ? Object.hasOwn(def.replies, i.reply) && def.replies[i.reply]!.value.safeParse(i.value).success : !!def.actions && Object.hasOwn(def.actions, i.action)));
  const evidence = record.evidence ?? [];
  const evidenceRead = evidence.every((e, n) => !!def.evidenceBytes && e.id === `e${n + 1}` && e.bytes <= Math.min(def.evidenceBytes, COMPONENT_EVIDENCE_MAX));
  return interactionsRead && evidenceRead && JSON.stringify(record.refs) === JSON.stringify(def.refs?.(record.body) ?? []);
}

/** A record shown as its text, never interpreted further: no body, sources or replies of a shape this build does not read. */
function textOnly(r: Record<string, unknown>, id: string, sessionId: string): StoredComponent {
  const origin = componentOriginSchema.safeParse(r.origin);
  const createdAt = String(r.createdAt).slice(0, 40), text = String(r.text).slice(0, COMPONENT_FILE_MAX);
  return { drawable: false, record: {
    schema: typeof r.schema === 'number' ? r.schema : 0, id, type: String(r.type), v: Number.isSafeInteger(r.v) ? r.v as number : 0, rev: Number.isSafeInteger(r.rev) && (r.rev as number) > 0 ? r.rev as number : 1, sessionId,
    ...(origin.success ? { origin: origin.data } : {}), state: r.state as ComponentState, createdAt, updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt.slice(0, 40) : createdAt,
    body: null, sources: {}, refs: [], interactions: [], text, speech: typeof r.speech === 'string' ? r.speech.slice(0, COMPONENT_FILE_MAX) : text,
  } };
}
