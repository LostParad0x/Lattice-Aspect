import type { PendingRequest, RequestParts, RuntimeAnswer, RuntimeDecision, RuntimeQuestion } from '@shared/unified';
import { lineDiff, type DiffTone } from '../work';
import { parsePatchText } from '@shared/patch-text';
import type { QuestionPick } from './model';

// Display only. Keep ordinary newlines and tabs legible, and never rewrite the
// provider's request, binding or option values when showing formatting controls.
const invisible = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zl}\p{Zp}]|(?! )\p{Zs}|(?!\t|\n|\r\n)\p{Cc}/u;
const allInvisible = new RegExp(invisible.source, 'gu');
const markRuns = new RegExp('((?:' + invisible.source + ')+)', 'gu');
export const requestTextRuns = (text: string) => text.split(markRuns);
export const hasInvisibleText = (text: string) => invisible.test(text);
export function visibleRequestText(text: string): string {
  return text.replace(allInvisible, (mark) => {
    const code = mark.codePointAt(0)!.toString(16).toUpperCase();
    return '\\u' + (code.length > 4 ? '{' + code + '}' : code.padStart(4, '0'));
  });
}

// When there is an invisible character, include even the fields a normal file
// preview can fold, shorten or leave out in favour of the structured command.
export function requestFields(r: Pick<PendingRequest, 'detail' | 'parts'>): [string, string][] {
  const fields: [string, string][] = [];
  const add = (name: string, text?: string) => { if (text !== undefined && text !== '') fields.push([name, text]); };
  const p = r.parts;
  add('Description', p?.about);
  add('Command', p?.command);
  add('File', p?.file);
  for (const edit of p?.changes ?? []) {
    fields.push([edit.all ? 'Replace all occurrences' : 'Replace', edit.old], ['With', edit.new]);
  }
  add('Contents', p?.content);
  for (const note of p?.notes ?? []) add('Note', note);
  if (!fields.some(([, text]) => text === r.detail)) add('Request details', r.detail);
  return fields;
}


/**
 * The in-turn request card's pure parts (Phase 2, 2026-11-25, docs/COMPONENTS.md, "The request card's face"), kept here so
 * they are tested without a browser. A request (`PendingRequest`) is a runtime's own question or approval inside a turn
 * that is paused waiting on it; the card draws its questions with the question component's form elements, and what it
 * sends is exactly what the request card sent before: `{ decision, answers }` through managedApi.answer with the request's
 * binding, one string per question the person touched, in the order touched. Nothing here fetches or renders.
 */

/** What the person has done on each of a request's questions, by question id, in the order they first touched them. */
export type RequestPicks = Record<string, QuestionPick>;
const NONE: QuestionPick = { choices: [], own: false, other: '' };

/**
 * The one string a question sends, as the person would have typed it into the request card's text box before Phase 2: a
 * question with no options sends their words as typed; one option sends its label; several (a question that takes several)
 * send their labels in the request's order joined by ", ", with their own words last; their own words alone send those words.
 * A single-choice question sends the option or their own words, never both. Empty when nothing is picked or written.
 */
export function requestValue(q: RuntimeQuestion, pick: QuestionPick | undefined): string {
  const p = pick ?? NONE;
  if (!q.options.length) return p.other;
  const own = p.own && p.other.trim() ? p.other : '';
  const picked = [...new Set(p.choices)].filter((i) => Number.isInteger(i) && i >= 0 && i < q.options.length).sort((a, b) => a - b);
  if (!q.multiple) return own || (picked.length ? q.options[picked[0]!]! : '');
  return [...picked.map((i) => q.options[i]!), ...(own ? [own] : [])].join(', ');
}

/**
 * The answers a decision carries: for each question the person touched, in the order touched, `[its one string]`; a question
 * never touched is left out, and one touched and then emptied sends `['']`, as the text box did.
 */
export function requestAnswers(questions: readonly RuntimeQuestion[], picks: RequestPicks): Record<string, string[]> {
  return Object.fromEntries(Object.entries(picks).map(([id, pick]) => { const q = questions.find((item) => item.id === id); return [id, [q ? requestValue(q, pick) : pick.other]]; }));
}

/** The arguments of the one call a decision makes: managedApi.answer(request id, its binding, { decision, answers }). */
export const answerCall = (r: Pick<PendingRequest, 'id' | 'binding' | 'questions'>, picks: RequestPicks, decision: RuntimeDecision): [string, string, RuntimeAnswer] => [r.id, r.binding, { decision, answers: requestAnswers(r.questions, picks) }];
/** Sends a decision through `answer` (managedApi.answer on the page). */
export const submitAnswer = (answer: (id: string, binding: string, value: RuntimeAnswer) => Promise<unknown>, r: Pick<PendingRequest, 'id' | 'binding' | 'questions'>, picks: RequestPicks, decision: RuntimeDecision): Promise<unknown> => answer(...answerCall(r, picks, decision));

/** A card's picks, held with the request they belong to: another request in the card's place starts with none. */
export interface CardPicks { id: string; picks: RequestPicks }
export const picksOf = (held: CardPicks, requestId: string): RequestPicks => (held.id === requestId ? held.picks : {});
/** The card's picks after one change on one of the request's questions. */
export function changed(held: CardPicks, r: Pick<PendingRequest, 'id'>, q: RuntimeQuestion, change: PickChange): CardPicks {
  const picks = picksOf(held, r.id);
  return { id: r.id, picks: { ...picks, [q.id]: pickAfter(q, picks[q.id], change) } };
}

/** Which question a card shows (with several), held with the request it belongs to, and which way the step last went. */
export interface CardStep { id: string; step: number; dir: 'up' | 'down' }
/** The shown question's place: another request in the card's place starts at its first question. */
export const stepOf = (at: CardStep, requestId: string): number => (at.id === requestId ? at.step : 0);
/**
 * Whether a change moves the card to the next question by itself (2026-12-01, slice 2, after Beautiful UI's ApprovalCard):
 * only an option chosen (not cleared) on a single-choice question with options, the one shown, when a question follows it.
 * Several picks, an own answer, a text question and the last question wait for Continue. The caller also holds it back
 * under reduced motion.
 */
export function autoAdvance(questions: readonly RuntimeQuestion[], q: RuntimeQuestion, change: PickChange, shown: number): boolean {
  const i = questions.indexOf(q);
  return 'option' in change && change.on && !q.multiple && q.options.length > 0 && i === shown && i < questions.length - 1;
}

/**
 * What the card's live region says, once per request and state however many places draw it (inline and in the Requests
 * panel): `seen` holds what was said. A waiting request is said in a short line that does not repeat the group's label;
 * a change of state in its card's words. '' when it was said already.
 */
export function announcement(r: Pick<PendingRequest, 'id' | 'kind'>, shown: PendingRequest['state'], seen: Set<string>): string {
  const key = `${r.id}:${shown}`;
  if (seen.has(key)) return '';
  seen.add(key);
  if (seen.size > 500) seen.delete(seen.values().next().value!);
  return shown === 'pending' ? (r.kind === 'approval' ? 'An agent is waiting for your decision.' : 'An agent is waiting for your answer.') : `Request ${requestStateWord(shown).toLowerCase()}.`;
}

/** Whether "Send answer" can be pressed: every question that is not optional has something in it (the service checks again). */
export const requestReady = (questions: readonly RuntimeQuestion[], picks: RequestPicks): boolean => !questions.some((q) => !q.optional && !requestValue(q, picks[q.id]).trim());

/** One change on a question: an option ticked or cleared, the own-answer row chosen, or the person's words changed. */
export type PickChange = { option: number; on: boolean } | { own: boolean } | { text: string };
/** A pick after one change. */
export function pickAfter(q: RuntimeQuestion, p: QuestionPick | undefined, change: PickChange): QuestionPick {
  const cur = p ?? NONE;
  if ('option' in change) return q.multiple ? { ...cur, choices: change.on ? [...cur.choices.filter((c) => c !== change.option), change.option] : cur.choices.filter((c) => c !== change.option) } : change.on ? { ...cur, choices: [change.option], own: false } : cur;
  if ('own' in change) return { ...cur, own: change.own, choices: !q.multiple && change.own ? [] : cur.choices };
  // no options: the words are the answer; with options, words typed choose the own-answer row (a single question drops its option)
  if (!q.options.length) return { choices: [], own: true, other: change.text };
  return { ...cur, other: change.text, ...(change.text.trim() ? { own: true, choices: q.multiple ? cur.choices : [] } : {}) };
}

/** The hint under a request's question: how to answer it, and whether it may be left empty. */
export function requestHint(q: RuntimeQuestion): string {
  const how = !q.options.length ? '' : `${q.multiple ? (q.optional ? 'Pick any that apply' : 'Pick at least one') : 'Pick one'}, or write your own answer.`;
  return [how, q.optional ? 'You may leave it empty.' : ''].filter(Boolean).join(' ');
}

const DECISION: Readonly<Record<RuntimeDecision, string>> = { 'allow-once': 'Allow once', 'allow-turn': 'Allow for this reply', 'allow-task': 'Allow for this task', 'allow-run': 'Allow for this Team Run', 'allow-agent': 'Always allow for this agent', answer: 'Send answer', deny: 'Deny', cancel: 'Cancel request' };
/** A decision's button label, unchanged from the request card before Phase 2. */
export const decisionLabel = (d: RuntimeDecision): string => DECISION[d] ?? 'Cancel request';

/** The card's kind, in its header. */
export const requestKind = (r: Pick<PendingRequest, 'kind'>): string => (r.kind === 'approval' ? 'Approval needed' : 'Answer needed');
const STATE: Readonly<Record<PendingRequest['state'], string>> = { pending: 'Needs you', responding: 'Sending', sent: 'Sent', resolved: 'Done', expired: 'Ended', cancelled: 'Cancelled', unknown: 'Unknown' };
/** The one word or two its state chip says. */
export const requestStateWord = (state: PendingRequest['state']): string => STATE[state] ?? state;
/** The plain sentence a waiting request's card says: the agent's turn is paused on it. */
export const pausedWords = (r: Pick<PendingRequest, 'kind'>): string => (r.kind === 'approval' ? 'The agent is paused until you decide.' : 'The agent is paused until you answer.');

const ALLOWED: Readonly<Partial<Record<RuntimeDecision, string>>> = { 'allow-once': 'once', 'allow-turn': 'for this turn', 'allow-task': 'for this task', 'allow-run': 'for this Team Run', 'allow-agent': 'for this agent, and it is saved' };
/** What the person decided, in their terms, from the record's response, or '' when it holds none. */
function decided(r: Pick<PendingRequest, 'response'>): string {
  const d = r.response?.decision;
  if (!d) return '';
  if (d === 'answer') return 'You answered.';
  if (d === 'deny') return 'You denied it.';
  if (d === 'cancel') return 'You cancelled the request.';
  return `You allowed it ${ALLOWED[d] ?? 'once'}.`;
}
/**
 * What became of a request that is no longer waiting, in plain words for the card: what the person decided (from the
 * record's response) and where it stands. No raw state names; the record and what other code reads are unchanged.
 */
export function outcomeWords(r: Pick<PendingRequest, 'state' | 'response'>): string {
  const what = decided(r), shown = r.state;
  // expired: since 2026-11-25 only a request left waiting when the service stopped (its turn ended with it), or a record
  // from before, when the app gave a request 15 minutes
  if (shown === 'expired') return 'It ended without an answer, and its reply is over, so it can’t be answered now.';
  if (shown === 'responding') return `${what || 'Your response is going to the agent.'} Sending it now.`.trim();
  if (shown === 'sent') return `${what} Sent. Waiting for the agent to confirm it has it.`.trim();
  if (shown === 'resolved') return what ? `${what} The agent has it.` : 'The agent went on. No answer from this card was recorded.';
  if (shown === 'cancelled') return 'The request ended before it was answered, because its reply stopped.';
  if (shown === 'unknown') return `${what} Whether the agent received it is not known, and it is not sent again.`.trim();
  return '';
}

/** One line of a file request's block: a diff line (the thread's rows' own tones), or a quiet note between changes. */
export interface FaceLine { t: DiffTone | 'note'; s: string }
/** A file tool's request as its card draws it (fileFace). */
export interface FileFace { path: string; name: string; folder: string; lines: FaceLine[]; more: number; notes: string[] }
/** The most lines a file request's block draws (it scrolls in place); the rest are counted. */
export const FACE_LINES = 200;
/** A Write's content: its first lines only. */
export const WRITE_SHOWN = 12;
const trimSep = (p: string) => p.replace(/[\\/]+$/, '');
const plainPath = (p: string) => trimSep(p).replace(/\\/g, '/').toLowerCase();
const textLines = (s: string) => { const l = s.replace(/\r\n/g, '\n').split('\n'); if (l.length > 1 && l.at(-1) === '') l.pop(); return l; };

/**
 * A file tool's request from its parts (2026-12-01, after the third real turn drew an Edit's arguments as raw JSON on its
 * card; pure): the file's name, its folder relative to the conversation's project (scope) when inside it, else whole, and
 * blank for the project's own top folder; the change as diff lines by the thread's own diff (work.ts lineDiff), each change
 * of several under a quiet "Change 2 of 3"; a Write's content as its first WRITE_SHOWN lines with its line count; and the
 * notes under the block: that every occurrence is replaced, that a text was cut, and the request's own notes. Undefined for
 * a request whose parts name no file: the card then draws what it drew before. Never reads detail.
 */
/** A path's name and its folder relative to the conversation's project (blank for the project's own top folder). */
function placed(path: string, scope: string): { name: string; folder: string } {
  const bare = trimSep(path), at = Math.max(bare.lastIndexOf('/'), bare.lastIndexOf('\\'));
  const name = at >= 0 ? bare.slice(at + 1) : bare, whole = at > 0 ? bare.slice(0, at) : '';
  const root = scope ? plainPath(scope) : '', dir = plainPath(whole);
  return { name, folder: root && dir === root ? '' : root && dir.startsWith(`${root}/`) ? whole.slice(trimSep(scope).length + 1) : whole };
}
/** A path as people read it in a sentence: relative to the project when inside it, else whole. */
export function projectRelative(path: string, scope: string): string {
  const { name, folder } = placed(path, scope);
  if (!scope || !plainPath(path).startsWith(`${plainPath(scope)}/`)) return path;
  return folder ? `${folder}${path.includes('\\') ? '\\' : '/'}${name}` : name;
}

/**
 * A request whose change is patch text (2026-12-01, after a real Hermes approval drew "*** Begin Patch / *** Update File: …"
 * raw in one block under a garbled heading; shared/patch-text.ts): one face per file in the patch, each with its name, its
 * folder relative to the project and its lines as the thread's rows draw a diff ("Change 2 of 3" between hunks becomes a
 * quiet "…" line), a new file's lines, a deletion or a move said in words; the request's own notes once, after them, without
 * the "Also changes …" note the patch now shows. Undefined when the parts hold no patch text, or text that does not parse
 * (the card then draws it as before).
 */
export function patchFaces(p: RequestParts | undefined, scope: string): { faces: FileFace[]; notes: string[] } | undefined {
  const files = parsePatchText(p?.content);
  if (!files) return undefined;
  const faces = files.map((f): FileFace => {
    const lines: FaceLine[] = [], notes: string[] = [];
    let more = 0;
    for (const l of f.lines) { if (lines.length >= FACE_LINES) { more++; continue; } lines.push(l.t === 'hunk' ? { t: 'note', s: l.s ? `… ${l.s}` : '…' } : { t: l.t, s: l.s }); }
    if (f.op === 'add') notes.push(`A new file, ${f.lines.length} line${f.lines.length === 1 ? '' : 's'}.`);
    if (f.op === 'delete') notes.push('Deletes this file.');
    if (f.op === 'move' && f.to) notes.push(`Moves it to ${projectRelative(f.to, scope)}.`);
    return { path: f.path, ...placed(f.path, scope), lines, more, notes };
  });
  return { faces, notes: [...(p!.cut ? ['Part of this change was too long to keep here, so only its start is shown.'] : []), ...(p!.notes ?? []).filter((n) => !/^Also changes /.test(n) && !/names the files? but not the change/.test(n))] };
}

/**
 * A request's title as a short sentence (2026-12-01, a real Hermes request read "Hermes: Approve edit: C:\…\proj\src\app.js,
 * C:\…\proj\README.md"): every path inside the conversation's project named relative to it, and a list of files after the
 * title's own colon joined with "and". Display only: the request keeps its title.
 */
export function requestTitle(title: string, scope: string): string {
  if (!scope) return title;
  // the project's folder and a separator, in either slash, case aside, taken off wherever it begins a path
  const root = plainPath(scope), low = title.replace(/\\/g, '/').toLowerCase();
  let rel = '', at = 0;
  for (let i = low.indexOf(`${root}/`); i >= 0; i = low.indexOf(`${root}/`, i + 1)) { rel += title.slice(at, i); at = i + root.length + 1; }
  rel += title.slice(at);
  const m = /^(.*?:\s+)([^:`]+, [^:`]+)$/.exec(rel);
  if (!m) return rel;
  const parts = m[2]!.split(/,\s+/);
  return `${m[1]}${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]}`;
}

export function fileFace(p: RequestParts | undefined, scope: string): FileFace | undefined {
  if (!p?.file || parsePatchText(p.content)) return undefined;
  const path = p.file;
  const { name, folder } = placed(path, scope);
  const lines: FaceLine[] = [], notes: string[] = [];
  let more = 0;
  const push = (l: FaceLine) => { if (lines.length < FACE_LINES) lines.push(l); else more++; };
  const changes = p.changes ?? [];
  changes.forEach((c, i) => {
    if (changes.length > 1) push({ t: 'note', s: `Change ${i + 1} of ${changes.length}${c.all ? ' · replaces every occurrence' : ''}` });
    for (const l of lineDiff(c.old ?? '', c.new ?? '')) push(l);
  });
  if (changes.length === 1 && changes[0]!.all) notes.push('Replaces every occurrence.');
  if (typeof p.content === 'string') {
    const all = p.content ? textLines(p.content) : [];
    for (const s of all.slice(0, WRITE_SHOWN)) push({ t: 'ctx', s });
    notes.push(!all.length ? 'Writes an empty file.' : `${p.cut ? 'At least ' : ''}${all.length} line${all.length === 1 ? '' : 's'}${all.length > WRITE_SHOWN ? `; the first ${WRITE_SHOWN} are shown.` : '.'}`);
  }
  if (p.cut) notes.push('Part of this change was too long to keep here, so only its start is shown.');
  for (const n of p.notes ?? []) notes.push(n);
  return { path, name, folder, lines, more, notes };
}
