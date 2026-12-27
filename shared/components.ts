import { z } from 'zod';
import type { Backend, DeliveryState } from './unified.js';
// components-studio.ts imports only types from this file, so this import is no cycle at run time
import { APP_ACTION } from './components-app-action.js';
import { STUDIO_RESULT } from './components-studio.js';
import { PLAN_REVIEW, echo } from './components-plan.js';
import { MODEL_CHOICE, MODEL_COMPARE } from './components-model.js';

/**
 * Interactive conversation components (Phase 1, 2026-11-25; docs/COMPONENTS.md): a durable record the service keeps for
 * one thing drawn in a managed conversation (Phase 1 has one kind, a typed question), placed there by a pointer event and
 * answered by the person through a guarded route, the answer reaching the agent as the person's own message. This file
 * holds what the service and the page both read: the record, its view, the pointer, the one type's definition and the
 * pure functions over them. Nothing here reads or writes anything.
 *
 * Who wrote what is the service's to say, never the agent's: `sources` is copied from the type definition and `origin`
 * from the session, turn and tool call the request came through. An agent's request is a strict object of the type's
 * own fields, so it cannot name a source, a state, an origin or another conversation.
 *
 * Phase 2 (2026-11-25, the Creative Studio result; docs/COMPONENTS.md "Phase 2"): a record may link up to four things Lattice
 * owns (refs, from the type, never from a caller), keep up to two evidence snapshots in files of their own (evidence: each
 * entry names one by its size and SHA-256), and hold the person's presses of its actions beside their replies. A type says
 * whether an open one waits for the person (waits), how many interactions one holds, its evidence cap and its actions. A
 * question's record is written exactly as Phase 1 wrote it.
 */

export const COMPONENT_SCHEMA = 1;
/** The key of a pointer in a `state` event's detail. Only the service writes it: event() takes it out of every runtime's. */
export const COMPONENT_KEY = 'aosComponent';
/**
 * requestBytes: an agent's request, serialized. recordBytes: a record when it is made (a reply may grow it, up to
 * COMPONENT_FILE_MAX). perTurn: made by one turn. openPerConversation and perConversation: what a conversation may hold
 * open, and in all. interactions: replies one record may hold.
 */
export const COMPONENT_LIMITS = { requestBytes: 8_000, recordBytes: 16_000, perTurn: 3, openPerConversation: 50, perConversation: 500, interactions: 8 } as const;
/** The most a component file may hold to be read at all; a larger one is skipped, never rewritten. */
export const COMPONENT_FILE_MAX = 64 * 1024;
export const COMPONENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const COMPONENT_SESSION_RE = /^[a-f0-9]{32}$/;
/** An interaction's id, minted by the page for one press, so a retry of that press is the same interaction. */
export const INTERACTION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const COMPONENT_TYPE_RE = /^[a-z][a-z0-9-]{0,39}$/;
/** An action's name, and a ref's kind: the same form as a type's. */
export const COMPONENT_ACTION_RE = COMPONENT_TYPE_RE;
/** The most interactions any type's record may hold (a type's own `interactions` is at most this). */
export const COMPONENT_INTERACTIONS_MAX = 32;
/** The largest choice a press may carry (a window of 4,194,304 tokens, the one-press setup's own ceiling). */
export const COMPONENT_OPTION_MAX = 4_194_304;
/** The links to Lattice's own data one record may hold. */
export const COMPONENT_REFS_MAX = 4;
/** Evidence (Phase 2): two snapshots a record at most; one snapshot's ceiling, whatever its type says (a type's own cap is
 * its `evidenceBytes`, at most this). */
export const COMPONENT_EVIDENCE_PER_RECORD = 2;
export const COMPONENT_EVIDENCE_MAX = 262_144;

/** lattice: the app's own words; runtime: what a runtime reported; agent: what an agent wrote; person: what the person did. */
export type ComponentSource = 'lattice' | 'runtime' | 'agent' | 'person';
export const COMPONENT_SOURCES: readonly ComponentSource[] = ['lattice', 'runtime', 'agent', 'person'];
export type ComponentState = 'open' | 'answered' | 'acted' | 'superseded' | 'expired' | 'withdrawn';
export const COMPONENT_STATES: readonly ComponentState[] = ['open', 'answered', 'acted', 'superseded', 'expired', 'withdrawn'];
const BACKENDS = ['claude', 'codex', 'antigravity', 'grok', 'cursor', 'opencode', 'local'] as const satisfies readonly Backend[];

/** Where a component came from: an agent's tool call in one turn of one conversation, or the service itself. */
export type ComponentOrigin =
  | { kind: 'agent'; sessionId: string; actionId: string; callId: string; tool: string; provider: Backend; nativeTurnId?: string }
  | { kind: 'service'; source: ComponentSource };
export interface ComponentScope { projectId?: string; teamId?: string; taskId?: string; runId?: string }
/** A link to data Lattice owns (a Studio run, say), made by the type from the body (ComponentTypeDef.refs), never taken
 * from a caller. Up to COMPONENT_REFS_MAX; a question has none. */
export interface ComponentRef { kind: string; id: string }
/**
 * One evidence snapshot a record keeps (Phase 2): the file managed-components/<session>/evidence/<component>.<n>.json,
 * id `e<n>`, written once, its size and SHA-256 checked on every read. The page never sees the hash (ComponentEvidenceView).
 */
export interface ComponentEvidence { id: string; kind: string; at: string; bytes: number; sha256: string }
export type ComponentEvidenceView = Omit<ComponentEvidence, 'sha256'>;
/**
 * One reply of the person's. text: the exact message that is (or was) sent to the agent for it. status: recorded, saved
 * and not yet handed to the send path; unsent, the send path refused it (reason); sent, handed to it (actionId). What
 * became of the message is read from that action, never stored here.
 */
export interface ComponentReplyInteraction {
  id: string; kind: 'reply'; reply: string; by: 'person'; at: string; value: unknown; text: string;
  status: 'recorded' | 'unsent' | 'sent'; actionKey: string; actionId?: string; reason?: string;
  action?: undefined; outcome?: undefined;
}
/**
 * One press of an action of the type's (Phase 2), recorded before it is done: status recorded (saved; what became of it not
 * yet known), then done (outcome: what it made, from the service) or refused (reason). A press found recorded after a
 * restart was never repeated by the app (ComponentView.acting says which press runs in this process). Its arguments are
 * never stored here: they come from the record when it runs. text: the press in words.
 */
export interface ComponentActionInteraction {
  id: string; kind: 'action'; action: string; by: 'person'; at: string; text: string;
  status: 'recorded' | 'done' | 'refused'; outcome?: ComponentActionOutcome; reason?: string;
  /** The record's revision the press was made on (review M1, 2026-11-25): a retry of a press that is not repeatable, made on
   * that revision or an earlier one under a new press id, is answered with this press, never run again. */
  rev?: number;
  /** The one choice a press may carry (the model card's window, in tokens; 2026-11-26): valid only when the record offers that
   * exact value for that action (ComponentActionDef.option). Absent on every other press. */
  option?: number;
  reply?: undefined; value?: undefined; actionKey?: undefined; actionId?: undefined;
}
/** What a done press made, flat and small: ids and names only (a new run's id, a new card's id, a project's name). */
export type ComponentActionOutcome = Record<string, string | number | boolean>;
export type ComponentInteraction = ComponentReplyInteraction | ComponentActionInteraction;
/** The durable record (one file, managed-components/<session>/<id>.json); rev goes up by one at every stored change. */
export interface ComponentRecord {
  schema: 1; id: string; type: string; v: number; rev: number; sessionId: string; scope?: ComponentScope;
  origin: ComponentOrigin; state: ComponentState; createdAt: string; updatedAt: string;
  body: unknown; sources: Record<string, ComponentSource>; refs: ComponentRef[]; evidence?: ComponentEvidence[];
  interactions: ComponentInteraction[];
  /** Its plain text form and its spoken form at this revision. */
  text: string; speech: string;
  expiresAt?: string; supersededBy?: string;
}
/**
 * A record this build cannot read whole (a newer schema, or a type or version it does not know): only its id, session,
 * type, state, times and text are meaningful; it is shown as text, its origin only when that reads as one, and it is never
 * rewritten by this build.
 */
export type DegradedComponent = Omit<ComponentRecord, 'schema' | 'origin'> & { schema: number; origin?: ComponentOrigin };
export type ComponentDeliveryState = 'recorded' | 'unsent' | 'queued' | 'submitted' | 'acknowledged' | 'failed' | 'unknown' | 'held' | 'cancelled';
export interface ComponentDelivery { state: ComponentDeliveryState; note?: string }
/** What routes and snapshots return: the record (its evidence without hashes), its newest reply's delivery derived on read,
 * the press of an action that runs now in this process (acting: its interaction id), and whether this build can draw it
 * (false: the page shows `text`). */
export type ComponentView =
  | (Omit<ComponentRecord, 'evidence'> & { evidence?: ComponentEvidenceView[]; delivery?: ComponentDelivery; acting?: string; drawable: true })
  | (DegradedComponent & { delivery?: undefined; acting?: undefined; drawable: false });
/** A reply as its message's action and `user` event carry it (ManagedAction.reply; the event's detail.reply). */
export interface ComponentReplyRef { componentId: string; interactionId: string; reply: string; value: unknown; labels: string[] }
/** What a pointer event carries: which record, at which revision, of which type, in which state. */
export interface ComponentPointer { id: string; rev: number; type: string; state: ComponentState }

/** The first eight hex digits of a component's id: how the agent and the person name it. */
export const componentShortId = (id: string): string => id.replace(/-/g, '').slice(0, 8);

/** The pointer an event carries, read field by field, or undefined (as mediaNoteOf, shared/local-media-note.ts). */
export function componentPointerOf(detail: unknown): ComponentPointer | undefined {
  const p = detail && typeof detail === 'object' ? (detail as Record<string, unknown>)[COMPONENT_KEY] : undefined;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return undefined;
  const v = p as Record<string, unknown>;
  if (typeof v.id !== 'string' || !COMPONENT_ID_RE.test(v.id) || !Number.isSafeInteger(v.rev) || (v.rev as number) < 1 || typeof v.type !== 'string' || !COMPONENT_TYPE_RE.test(v.type) || !COMPONENT_STATES.includes(v.state as ComponentState)) return undefined;
  return { id: v.id, rev: v.rev as number, type: v.type, state: v.state as ComponentState };
}

/** How each delivery of the message's action reads on its component. */
const ACTION_DELIVERY: Readonly<Record<DeliveryState, ComponentDeliveryState>> = { pending: 'queued', transmitting: 'submitted', acknowledged: 'acknowledged', failed: 'failed', unknown: 'unknown', held: 'held', cancelled: 'cancelled' };
/**
 * The delivery of a reply, derived on read: from its message's action when there is one (found by its id, or by its key
 * when it was never linked, as after a restart between the reservation and the link), else its own status. A reply marked
 * sent whose action is not kept any more reads as unknown, never as delivered.
 */
export function componentDelivery(interaction: Pick<ComponentReplyInteraction, 'status' | 'reason'> | undefined, action: { delivery: DeliveryState; error?: string } | undefined): ComponentDelivery | undefined {
  if (!interaction) return undefined;
  if (action) return { state: ACTION_DELIVERY[action.delivery], ...(action.error ? { note: action.error.slice(0, 300) } : {}) };
  if (interaction.status === 'sent') return { state: 'unknown', note: 'The message this answer went out as is not kept any more.' };
  return { state: interaction.status, ...(interaction.status === 'unsent' && interaction.reason ? { note: interaction.reason.slice(0, 300) } : {}) };
}

// ------------------------------------------------------------------------------------------------ the stored record

const iso = z.string().min(10).max(40);
const sourceSchema = z.enum(COMPONENT_SOURCES as unknown as [ComponentSource, ...ComponentSource[]]);
export const componentOriginSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('agent'), sessionId: z.string().regex(COMPONENT_SESSION_RE), actionId: z.string().min(1).max(200), callId: z.string().max(300), tool: z.string().min(1).max(64), provider: z.enum(BACKENDS), nativeTurnId: z.string().max(512).optional() }).strict(),
  z.object({ kind: z.literal('service'), source: sourceSchema }).strict(),
]);
const replySchema = z.object({
  id: z.string().regex(INTERACTION_ID_RE), kind: z.literal('reply'), reply: z.string().min(1).max(40), by: z.literal('person'), at: iso, value: z.unknown(), text: z.string().max(COMPONENT_FILE_MAX),
  status: z.enum(['recorded', 'unsent', 'sent']), actionKey: z.string().min(1).max(180), actionId: z.string().min(1).max(200).optional(), reason: z.string().max(300).optional(),
}).strict();
/** A done press's outcome: at most 8 flat fields of ids and names. */
export const componentActionOutcomeSchema = z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,39}$/), z.union([z.string().max(300), z.number(), z.boolean()])).refine((o) => Object.keys(o).length <= 8, 'At most 8 fields.');
const actionSchema = z.object({
  id: z.string().regex(INTERACTION_ID_RE), kind: z.literal('action'), action: z.string().regex(COMPONENT_ACTION_RE), by: z.literal('person'), at: iso, text: z.string().max(300),
  status: z.enum(['recorded', 'done', 'refused']), outcome: componentActionOutcomeSchema.optional(), reason: z.string().max(300).optional(), rev: z.number().int().min(1).optional(), option: z.number().int().min(1).max(COMPONENT_OPTION_MAX).optional(),
}).strict();
const interactionSchema = z.discriminatedUnion('kind', [replySchema, actionSchema]);
export const componentEvidenceSchema = z.object({ id: z.string().regex(/^e[12]$/), kind: z.string().regex(COMPONENT_TYPE_RE), at: iso, bytes: z.number().int().min(1).max(COMPONENT_EVIDENCE_MAX), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
/** A record of this schema, its body unread (each type's own schema reads it). Strict: a field this build does not know
 * makes the file one it skips, so it is never rewritten without that field. */
export const componentRecordSchema = z.object({
  schema: z.literal(COMPONENT_SCHEMA), id: z.string().regex(COMPONENT_ID_RE), type: z.string().regex(COMPONENT_TYPE_RE), v: z.number().int().min(1).max(1000), rev: z.number().int().min(1), sessionId: z.string().regex(COMPONENT_SESSION_RE),
  scope: z.object({ projectId: z.string().max(200).optional(), teamId: z.string().max(200).optional(), taskId: z.string().max(200).optional(), runId: z.string().max(200).optional() }).strict().optional(),
  origin: componentOriginSchema, state: z.enum(COMPONENT_STATES as unknown as [ComponentState, ...ComponentState[]]), createdAt: iso, updatedAt: iso,
  body: z.unknown(), sources: z.record(z.string().max(64), sourceSchema), refs: z.array(z.object({ kind: z.string().regex(COMPONENT_TYPE_RE), id: z.string().min(1).max(200) }).strict()).max(COMPONENT_REFS_MAX),
  evidence: z.array(componentEvidenceSchema).max(COMPONENT_EVIDENCE_PER_RECORD).optional(),
  interactions: z.array(interactionSchema).max(COMPONENT_INTERACTIONS_MAX), text: z.string().max(COMPONENT_FILE_MAX), speech: z.string().max(COMPONENT_FILE_MAX),
  expiresAt: iso.optional(), supersededBy: z.string().regex(COMPONENT_ID_RE).optional(),
}).strict();

// ------------------------------------------------------------------------------------------------ the type registry

/** One kind of reply a type takes. */
export interface ComponentReplyDef<B = any, V = any> {
  value: z.ZodType<V>;
  /** The same value in one form (so a retry of the same press compares equal), after `value` has read it. */
  normal(value: V): V;
  /** Why this value cannot be taken for this body, in one sentence, or undefined. */
  problem(body: B, value: V): string | undefined;
  /** The option labels the value picks, for the message's action (ComponentReplyRef.labels). */
  labels(body: B, value: V): string[];
  /** The exact message the agent reads: one readable line and a compact structured tail on a second line. */
  message(record: ComponentRecord, value: V): string;
  /** Whether the reply closes the component (its state becomes answered). */
  closes: boolean;
}
/**
 * One action a type offers (Phase 2): something the app does when the person presses it, its arguments read from the record
 * when it runs (server/agents/managed/component-actions.ts), never from the page or an agent.
 */
export interface ComponentActionDef<B = any> {
  /** The press in words, for its interaction's text. */
  label: string;
  /**
   * Whether pressing it again does no harm (Cancel, Share): a press a restart left without an outcome can simply be pressed
   * again. False (Make again): a second press could start the work twice, so the page says what to check first. The app
   * itself never repeats a press either way.
   */
  repeatable: boolean;
  /** Whether the record, as it is, offers it (the live checks are the action port's precheck). */
  offered(body: B): boolean;
  /** The one choice the press may carry (the model card's window, 2026-11-26): why that value cannot be taken for this record,
   * or undefined when it can. Absent: the action takes no choice, and a press that carries one is refused. */
  option?(body: B, option: number): string | undefined;
  /** Whether a press of it that is done closes the record (state acted: out of what waits for the person). */
  closes?: boolean;
}
export interface ComponentTypeDef<R = any, B = any> {
  type: string; v: number;
  /** What an agent may send: flat and strict, the type's own fields only. Absent: no agent makes one; only the service
   * places it (ManagedSessions.placeComponent). */
  request?: z.ZodObject;
  body: z.ZodType<B>;
  /** Who wrote each field: copied onto every record by the service, never taken from a request. */
  sources: Readonly<Record<string, ComponentSource>>;
  limits: { requestBytes: number; recordBytes: number };
  /** Each string the agent wrote, passed through `fit` (the service's cleaning, cut to that field's length). */
  clean?(request: R, fit: (text: string, max: number) => string): R;
  build?(request: R): B;
  text(record: ComponentRecord): string;
  speech(record: ComponentRecord): string;
  replies: Readonly<Record<string, ComponentReplyDef<B>>>;
  /** Whether an open one waits for the person: counted against the open cap, kept in every snapshot and listed as waiting.
   * False (a Studio result, open because it can be made again): none of those. */
  waits: boolean;
  /** Interactions one record may hold (at most COMPONENT_INTERACTIONS_MAX). */
  interactions: number;
  /** Bytes one evidence snapshot may be (at most COMPONENT_EVIDENCE_MAX). Absent: the type keeps no evidence. */
  evidenceBytes?: number;
  /** Its actions by name (COMPONENT_ACTION_RE). Absent: none. */
  actions?: Readonly<Record<string, ComponentActionDef<B>>>;
  /** Its links to Lattice's own data, from the body alone. Absent: none. */
  refs?(body: B): ComponentRef[];
  /** A body the service placed, each string cut back to its field's length after the service's cleaning (which may lengthen
   * one: "[redacted]"). Absent: none is cut. */
  fit?(body: B): B;
  /** Lattice's own facts added to an agent's body when it is made, from the conversation's records as they are (the plan
   * review's steps approved in the newest answered review). Absent: none. */
  atCreate?(body: B, held: readonly ComponentRecord[]): B;
}
/** A type an agent's tool makes (the question). */
export type AgentComponentTypeDef<R = any, B = any> = ComponentTypeDef<R, B> & Required<Pick<ComponentTypeDef<R, B>, 'request' | 'clean' | 'build'>>;

// ------------------------------------------------------------------------------------------------ the question, v1

export const ASK_QUESTION_TOOL = 'show_question';
/** What the agent reads (kept short: it rides every turn's tool definitions; docs/COMPONENTS.md has the measured size). */
export const ASK_QUESTION_DESCRIPTION = 'Show the person in this conversation a question with options. Returns at once; their answer arrives later as a message from them. Do not wait for it, and do not use it to ask permission to run something. With plan true, the options are your plan\'s steps for them to approve, hold or annotate.';
const questionOption = z.object({ label: z.string().trim().min(1).max(80), detail: z.string().trim().max(200).optional() }).strict();
/** show_question's input: the question, 2 to 12 options, whether several may be picked, whether the person may write their own. */
/** plan (Phase 2, 2026-11-25): true makes the options a plan's steps, and the service makes a plan review (shared/components-plan.ts)
 * in place of a question; absent or false, a question exactly as before. */
export const questionRequest = z.object({ question: z.string().trim().min(1).max(600), options: z.array(questionOption).min(2).max(12), multiple: z.boolean().optional(), allow_other: z.boolean().optional(), plan: z.boolean().optional() }).strict();
export type QuestionRequest = z.infer<typeof questionRequest>;
export interface QuestionBody { question: string; options: Array<{ label: string; detail?: string }>; multiple: boolean; allowOther: boolean }
const questionBody = z.object({ question: z.string().min(1).max(600), options: z.array(z.object({ label: z.string().min(1).max(80), detail: z.string().max(200).optional() }).strict()).min(2).max(12), multiple: z.boolean(), allowOther: z.boolean() }).strict();
/** The person's answer: the options picked by place (0-based), and their own words when the question takes them. */
export const questionAnswer = z.object({ choices: z.array(z.number().int().min(0).max(11)).max(12), other: z.string().max(2000).optional() }).strict();
export type QuestionAnswer = z.infer<typeof questionAnswer>;

/** Control characters other than a line break and a tab dropped, and the ends trimmed: the person's own words otherwise as typed. */
const plain = (text: string) => [...text].filter((ch) => ch.charCodeAt(0) >= 32 || ch === '\n' || ch === '\t').join('').trim();
/** Runs of white space, line breaks included, as one space. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const answerOf = (record: ComponentRecord) => [...record.interactions].reverse().find((i) => i.reply === 'answer');
const picked = (body: QuestionBody, value: QuestionAnswer, other = 2000) => [...value.choices.map((i) => body.options[i]?.label ?? `option ${i + 1}`), ...(value.other ? [cut(oneLine(value.other), other)] : [])];
const STATE_WORDS: Readonly<Record<ComponentState, string>> = { open: 'Open.', answered: 'Answered.', acted: 'Done.', superseded: 'Replaced by a newer question.', expired: 'Expired.', withdrawn: 'Withdrawn.' };

/** The question's one reply: the person's answer, which closes it. */
const QUESTION_ANSWER: ComponentReplyDef<QuestionBody, QuestionAnswer> = {
  value: questionAnswer, closes: true,
  normal: (v) => { const other = v.other === undefined ? '' : plain(v.other); return { choices: [...v.choices].sort((x, y) => x - y), ...(other ? { other } : {}) }; },
  problem: (b, v) => {
    if (v.choices.some((i) => i >= b.options.length)) return 'That option is not one of this question\'s.';
    if (new Set(v.choices).size !== v.choices.length) return 'Each option can be picked once.';
    if (v.other !== undefined && !b.allowOther) return 'This question takes only its options.';
    if (!b.multiple && v.choices.length > 1) return 'Pick one option.';
    if (!b.multiple && v.choices.length === 1 && v.other !== undefined) return 'Pick one option, or write your own answer, not both.';
    if (!v.choices.length && v.other === undefined) return b.allowOther ? 'Pick an option or write your own answer.' : 'Pick an option.';
    return undefined;
  },
  labels: (b, v) => v.choices.map((i) => b.options[i]?.label ?? `option ${i + 1}`),
  message: (record, v) => {
    const b = record.body as QuestionBody, nums = v.choices.map((i) => i + 1).join(',');
    const tail = `[question ${componentShortId(record.id)} answered: ${[...(nums ? [`options ${nums}`] : []), ...(v.other ? ['other'] : [])].join(', ')}]`;
    // the agent's question and option labels echoed (echo, review F2); the person's own answer as typed, on one line
    const said = [...v.choices.map((i) => echo(b.options[i]?.label ?? `option ${i + 1}`, 80)), ...(v.other ? [cut(oneLine(v.other), 2000)] : [])];
    return `Answer to your question "${echo(b.question, 160)}": ${said.join('; ')}\n${tail}`;
  },
};

export const QUESTION: AgentComponentTypeDef<QuestionRequest, QuestionBody> = {
  type: 'question', v: 1, request: questionRequest, body: questionBody,
  sources: { question: 'agent', options: 'agent', answer: 'person' },
  limits: { requestBytes: COMPONENT_LIMITS.requestBytes, recordBytes: COMPONENT_LIMITS.recordBytes },
  waits: true, interactions: COMPONENT_LIMITS.interactions,
  // an option's label and detail are one line each; the question keeps its line breaks
  clean: (r, fit) => ({ ...r, question: fit(r.question, 600).trim(), options: r.options.map((o) => ({ label: oneLine(fit(o.label, 80)), ...(o.detail !== undefined ? { detail: oneLine(fit(o.detail, 200)) } : {}) })) }),
  build: (r) => ({ question: r.question, options: r.options.map((o) => ({ label: o.label, ...(o.detail ? { detail: o.detail } : {}) })), multiple: r.multiple === true, allowOther: r.allow_other === true }),
  text: (record) => {
    const b = record.body as QuestionBody, a = answerOf(record);
    return [`Question: ${b.question}`, ...b.options.map((o, i) => `${i + 1}. ${o.label}${o.detail ? ` (${o.detail})` : ''}`), `${b.multiple ? 'Pick one or more' : 'Pick one'}${b.allowOther ? ', or write your own answer' : ''}.`,
      a ? `Answered: ${picked(b, a.value as QuestionAnswer).join('; ')}` : STATE_WORDS[record.state]].join('\n');
  },
  speech: (record) => {
    const b = record.body as QuestionBody, a = answerOf(record), q = oneLine(b.question);
    if (a) return `${q} You answered: ${picked(b, a.value as QuestionAnswer, 200).join('; ')}.`;
    return `${q} ${b.options.map((o, i) => `Option ${i + 1}: ${o.label}.`).join(' ')}${b.multiple ? ' You can pick more than one.' : ''}${b.allowOther ? ' Or say your own answer.' : ''} Which would you like?`;
  },
  replies: { answer: QUESTION_ANSWER },
};

/** The types this build draws and answers, by name. */
export const COMPONENT_TYPES: Readonly<Record<string, ComponentTypeDef>> = Object.freeze({ question: QUESTION, [STUDIO_RESULT.type]: STUDIO_RESULT, [PLAN_REVIEW.type]: PLAN_REVIEW, [MODEL_CHOICE.type]: MODEL_CHOICE, [MODEL_COMPARE.type]: MODEL_COMPARE, [APP_ACTION.type]: APP_ACTION });
/** Whether a stored component waits for the person: open, and of a type that waits. A type this build does not know is taken
 * to wait, as Phase 1 took every open one. */
export const componentWaits = (record: { type: string; state: ComponentState }): boolean => record.state === 'open' && (componentType(record.type)?.waits ?? true);
export const componentType = (type: string): ComponentTypeDef | undefined => (Object.hasOwn(COMPONENT_TYPES, type) ? COMPONENT_TYPES[type] : undefined);
