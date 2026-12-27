import {
  CONFIDENCES, DECISION_CHANGES, DRAFT_STATUSES, ITEM_KINDS, KNOWLEDGE_LIMITS, KNOWLEDGE_REF_TYPES, STALE_REASONS, referenceUrlSchema,
  type Confidence, type DraftStatus, type ItemKind, type ItemSource, type KnowledgeRefType, type StaleReason,
} from '@shared/collab/knowledge';
import { DECISION_STATUSES, type DecisionStatus } from '@shared/collab/room';
import { shortId } from '../words';

/**
 * Shared knowledge and decisions in plain words (package P1). Every kind, mark and state the routes can report has its
 * words here, in tables the tests walk, so a new value without wording fails a test rather than reaching the page raw.
 */

export const ITEM_KIND_LABEL: Record<ItemKind, string> = {
  document: 'From a shared document', conversation: 'From a conversation', reference: 'A reference', decision: 'From a decision', evidence: 'From evidence', note: 'A note',
};
/** What contributing each kind does, said before it is sent: the words are copied in and shared with the project. */
export const CONTRIBUTE_ABOUT: Record<ContributeKind, string> = {
  conversation: 'The messages you name are cited, and the text you write here is copied into the knowledge set and shared with the project.',
  reference: 'The address and your note are copied in. Lattice Aspect never fetches the address. Members see it as text.',
  note: 'What you type or paste is copied into the shared project as it is. Nothing links back to where it came from, not a file and not your notes folder. Everyone who can see this part of the project can read it.',
  document: 'The part you select of a shared document, or the whole text, is copied in as the document reads now, and the item names the document it came from. If the document changes later, the item says so and can be taken again.',
};

export const STALE_WORDS: Record<StaleReason, string> = {
  'source-changed': 'Its source changed after it was taken',
  'source-deleted': 'Its source was deleted or withdrawn',
};
export const SUPERSEDED_WORDS = 'Cites a decision that was superseded';

export const CONFIDENCE_LABEL: Record<Confidence, string> = { low: 'Low confidence', medium: 'Medium confidence', high: 'High confidence' };
export const DRAFT_STATUS_LABEL: Record<DraftStatus, string> = { draft: 'Draft: not accepted', accepted: 'Accepted', declined: 'Declined' };
export const DECISION_STATUS_LABEL: Record<DecisionStatus, string> = { proposed: 'Proposed: not accepted', accepted: 'Accepted', superseded: 'Superseded' };
export const DECISION_CHANGE_LABEL: Record<(typeof DECISION_CHANGES)[number], string> = { proposed: 'Proposed', accepted: 'Accepted', superseded: 'Superseded', linked: 'Linked', unlinked: 'Unlinked' };
export const REF_TYPE_LABEL: Record<KnowledgeRefType, string> = { message: 'Message', conversation: 'Conversation', task: 'Task', decision: 'Decision', document: 'Document', item: 'Knowledge item', draft: 'Draft' };

/** Every table above covers its whole vocabulary (the tests walk these). */
export const VOCABULARIES = { ITEM_KINDS, STALE_REASONS, CONFIDENCES, DRAFT_STATUSES, DECISION_STATUSES, DECISION_CHANGES, KNOWLEDGE_REF_TYPES } as const;

/** Where an item came from, in one line (ids short; a reference's address as text, never a link). */
export function sourceWords(source: ItemSource): string {
  switch (source.kind) {
    case 'document': return `Shared document ${shortId(source.docId)}${source.range ? `, characters ${source.range.from} to ${source.range.to}` : ', the whole text'}`;
    case 'conversation': return `${source.messageIds.length} message${source.messageIds.length === 1 ? '' : 's'} in conversation ${source.conversationId === 'main' ? 'Main' : shortId(source.conversationId)}`;
    case 'reference': return `Reference: ${source.url}`;
    case 'decision': return `Decision ${shortId(source.decisionId)}`;
    case 'evidence': return `Evidence: ${source.label}${source.taskId ? ` (task ${shortId(source.taskId)})` : ''}`;
    case 'note': return 'A note its contributor wrote or pasted';
  }
}

/** The tone of an item's or passage's mark: stale and superseded are warnings, withdrawn is quiet. */
export function itemMarks(i: { stale: StaleReason | null; superseded: string | null; status?: string; passage?: string }): Array<{ label: string; tone: 'warn' | 'idle' }> {
  const out: Array<{ label: string; tone: 'warn' | 'idle' }> = [];
  if (i.status === 'withdrawn') out.push({ label: 'Withdrawn', tone: 'idle' });
  if (i.stale) out.push({ label: STALE_WORDS[i.stale], tone: 'warn' });
  // a decision's own passage was superseded itself; any other record cites one that was
  if (i.superseded) out.push(i.passage === 'decision' ? { label: 'Superseded: kept as it was', tone: 'idle' } : { label: SUPERSEDED_WORDS, tone: 'warn' });
  return out;
}

// ---------------------------------------------------------------- checks on what the person typed, before it is sent

export const parseTags = (raw: string): string[] => [...new Set(raw.split(/[\s,]+/).map((t) => t.trim()).filter(Boolean))];

// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * What the page offers to contribute. A part of a shared document (package W1) names only the document and the range
 * chosen, or the whole text: the route reads the text and its hash from the engine itself (3D), so the page sends no text.
 */
export const CONTRIBUTE_KINDS = ['note', 'reference', 'conversation', 'document'] as const;
export type ContributeKind = (typeof CONTRIBUTE_KINDS)[number];
export interface ContributeForm {
  kind: ContributeKind; scopeId: string; title: string; text: string; url: string; conversationId: string; messageIds: string[]; tags: string;
  /** A shared document, and the part chosen of it (null: the whole text). */
  docId?: string; range?: { from: number; to: number } | null;
}

/**
 * A position in a text area's value back to the same position in the document's own text (package W1). A text area holds
 * line ends as a single line feed, so a document with carriage returns is counted differently there; the range sent is
 * always in the document's own UTF-16 positions, which the route slices.
 */
export function documentOffset(text: string, shown: number): number {
  if (!text.includes('\r')) return Math.min(shown, text.length);
  let i = 0, seen = 0;
  while (i < text.length && seen < shown) {
    i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1;
    seen += 1;
  }
  return i;
}

/** What stops a contribution from being sent, each in a sentence (empty when it may be sent). */
export function contributeProblems(f: ContributeForm): string[] {
  const out: string[] = [];
  if (!f.scopeId) out.push('Choose where it is shared.');
  if (!f.title.trim()) out.push('Give it a title.');
  if (f.title.length > KNOWLEDGE_LIMITS.titleChars) out.push(`A title is at most ${KNOWLEDGE_LIMITS.titleChars} characters.`);
  if (f.kind === 'document') {
    // the document's own words are taken by the route; the page only names the document and the part
    if (!f.docId) out.push('Choose the shared document.');
    if (f.range && (f.range.from >= f.range.to || f.range.from < 0)) out.push('Select some of the document\'s text, or take the whole document.');
    if (f.range && f.range.to - f.range.from > KNOWLEDGE_LIMITS.textChars) out.push(`An item holds at most ${KNOWLEDGE_LIMITS.textChars.toLocaleString()} characters. Select a shorter part.`);
  } else {
    if (!f.text.trim()) out.push('Write or paste the text to share.');
    if (f.text.length > KNOWLEDGE_LIMITS.textChars) out.push(`The text is at most ${KNOWLEDGE_LIMITS.textChars.toLocaleString()} characters. This has ${f.text.length.toLocaleString()}.`);
  }
  if (CONTROL_RE.test(f.text) || CONTROL_RE.test(f.title)) out.push('The text holds control characters that cannot be shared.');
  if (f.kind === 'reference' && !referenceUrlSchema.safeParse(f.url.trim()).success) out.push('A reference is an http or https address with no spaces and no user name or password in it.');
  if (f.kind === 'conversation') {
    if (!f.conversationId) out.push('Choose the conversation.');
    const ids = f.messageIds;
    if (!ids.length) out.push('Name at least one message of the conversation.');
    if (ids.length > KNOWLEDGE_LIMITS.segmentMessages) out.push(`A segment names at most ${KNOWLEDGE_LIMITS.segmentMessages} messages.`);
  }
  const tags = parseTags(f.tags);
  if (tags.length > KNOWLEDGE_LIMITS.tags) out.push(`At most ${KNOWLEDGE_LIMITS.tags} tags.`);
  if (tags.some((t) => t.length > KNOWLEDGE_LIMITS.tagChars)) out.push(`A tag is at most ${KNOWLEDGE_LIMITS.tagChars} characters.`);
  return out;
}

/** The body a contribution form sends (only after contributeProblems is empty). */
export function contributeBody(f: ContributeForm, requestKey: string) {
  const tags = parseTags(f.tags);
  const base = { scopeId: f.scopeId, title: f.title.trim(), tags, requestKey };
  switch (f.kind) {
    case 'note': return { ...base, text: f.text, source: { kind: 'note' as const } };
    case 'reference': return { ...base, text: f.text, source: { kind: 'reference' as const, url: f.url.trim(), note: f.text.slice(0, KNOWLEDGE_LIMITS.noteChars) } };
    case 'conversation': return { ...base, text: f.text, source: { kind: 'conversation' as const, conversationId: f.conversationId, messageIds: [...new Set(f.messageIds)] } };
    // no text: the route reads the document's words and hash from the engine
    case 'document': return { ...base, source: { kind: 'document' as const, docId: f.docId ?? '', range: f.range ? { from: f.range.from, to: f.range.to } : null } };
  }
}
