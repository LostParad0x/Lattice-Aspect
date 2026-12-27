import { ApiError } from '../../api';
import type { Role } from '@shared/collab/access';
import type { CollabDurabilityState, CollabPersonView } from '@shared/collab/api';
import { PROJECT_SCOPE, type AgentRef } from '@shared/collab/ids';
import type {
  DecisionStatus, DeliveryState, Mentions, RoomConversationView, RoomMessageView, RoomPresenceView, RoomSettings, RoomTaskView, TaskOwner, TaskPriority, TaskReview, TaskStatus,
} from '@shared/collab/room';
import { shortId, type Tone } from '../words';

/**
 * The shared room's words and the page's own logic (package 3E), pure so the tests drive them without a page: what a
 * refusal means and what to do next, where a message or a change stands (pending, sent and accepted are never one word,
 * and nothing says "saved" before the route says accepted), who is who (names come from the routes, never from here), the
 * mention list, and how untrusted text is cut into plain text, mentions and links.
 */

// ---------------------------------------------------------------- refusals and connection

export type ProblemKind = 'refused' | 'disconnected' | 'conflict' | 'failed';
export interface RoomProblem { kind: ProblemKind; message: string; next: string | null; code?: string; status?: number; current?: unknown }

/**
 * What a failed room request means for the person. `disconnected`: the service, the engine or the project is not
 * reachable now (try again later, nothing was changed); `refused`: the host or the service said no (with why);
 * `conflict`: it changed since it was read (the answer carries it as it is now); `failed`: anything else (try again).
 */
export function roomProblem(error: unknown): RoomProblem {
  if (!(error instanceof ApiError)) return { kind: 'disconnected', message: 'Lattice Aspect’s service did not answer.', next: 'Nothing was changed that Lattice Aspect knows of. Try again in a moment.' };
  const base = { message: error.message, code: error.code, status: error.status };
  const current = error.payload && typeof error.payload === 'object' && 'current' in error.payload ? (error.payload as { current: unknown }).current : undefined;
  switch (error.code) {
    case 'ENGINE_NOT_RUNNING': return { ...base, kind: 'disconnected', next: 'The room comes back when the Shared projects engine runs again. Connection › Diagnostics says why it stopped.' };
    case 'ENGINE_TIMEOUT': return { ...base, kind: 'failed', next: 'Try again: the same request is not made twice.' };
    case 'NOT_OPEN': return { ...base, kind: 'disconnected', next: 'This project is not syncing on this PC. Open it again from People and connection.' };
    case 'NOT_JOINED': return { ...base, kind: 'refused', next: 'The join has not finished on this PC yet. People and connection says where it stands.' };
    case 'ACCESS_REMOVED': return { ...base, kind: 'refused', next: 'Your access to this project was removed. People and connection says what is left to do.' };
    case 'IDENTITY_NEEDED': return { ...base, kind: 'refused', next: 'Set up or unlock your identity first: Identity, at the top of Shared projects.' };
    case 'NOT_ALLOWED': return { ...base, kind: 'refused', next: 'Your role in this project does not allow this. An owner can change roles.' };
    case 'NOT_FOUND': return { ...base, kind: 'refused', next: 'It is not there, or it is in a part of the project you cannot see.' };
    case 'CONFLICT': return { ...base, kind: 'conflict', next: 'Look at it as it is now, then make your change again.', ...(current !== undefined ? { current } : {}) };
    case 'LIMIT': return { ...base, kind: 'refused', next: null };
    case 'READ_ONLY': return { ...base, kind: 'refused', next: 'A newer version of Lattice Aspect wrote this project. Update to change it.' };
    case 'IN_DOUBT': return { ...base, kind: 'failed', next: 'It may have been made. Look before trying again.' };
    case 'KEY_REUSED': return { ...base, kind: 'refused', next: 'Start it again: a new request is made fresh.' };
    case 'MODULE_OFF': return { ...base, kind: 'refused', next: 'Turn Shared projects on in Settings.' };
    case 'FORBIDDEN': return { ...base, kind: 'refused', next: 'Reload the page, then try again.' };
    case 'TOO_LARGE': case 'BAD_REQUEST': return { ...base, kind: 'refused', next: 'Shorten it or change it, then send it again.' };
    default:
      if (error.status === 503 || error.status === 502 || error.status === 0) return { ...base, kind: 'disconnected', next: 'Try again in a moment.' };
      return { ...base, kind: error.status >= 500 ? 'failed' : 'refused', next: error.status >= 500 ? 'Try again in a moment.' : null };
  }
}

/** A room read's state for a view: loading, the problem in words, or ready (with whether what is shown is older than the problem). */
export interface ReadState<T> { value?: T; problem?: RoomProblem }

// ---------------------------------------------------------------- where a message or a change stands

/** One of this device's own messages, as the route says it stands (3B: draft, queued, accepted, delivered, read). */
export const DELIVERY_WORDS: Record<DeliveryState, { label: string; tone: Tone }> = {
  draft: { label: 'Not accepted: kept as a draft', tone: 'bad' },
  queued: { label: 'Pending: not yet accepted by the host', tone: 'busy' },
  accepted: { label: 'Accepted by the host', tone: 'ok' },
  delivered: { label: 'Delivered', tone: 'ok' },
  read: { label: 'Read', tone: 'ok' },
};

/** A change's answer, as the route says it stands. Pending, sent and accepted are three words; none of them is "saved". */
export const WRITTEN_WORDS: Record<CollabDurabilityState, { label: string; tone: Tone }> = {
  local: { label: 'Pending: on this PC only, not sent yet', tone: 'busy' },
  queued: { label: 'Pending: waiting to send', tone: 'busy' },
  sent: { label: 'Sent: waiting for the host to accept it', tone: 'busy' },
  accepted: { label: 'Accepted by the host', tone: 'ok' },
  rejected: { label: 'Not accepted by the host', tone: 'bad' },
  reconcile: { label: 'May have been accepted: look before doing it again', tone: 'warn' },
};

/** A change the page made, while it waits and after: sending (no answer yet), the route's answer, or no answer at all. */
export type ChangeState = { step: 'sending'; what: string } | { step: 'answered'; what: string; durability: CollabDurabilityState } | { step: 'failed'; what: string; problem: RoomProblem };
export function changeWords(c: ChangeState): { label: string; tone: Tone; next: string | null } {
  if (c.step === 'sending') return { label: `${c.what}: sending…`, tone: 'busy', next: null };
  // a conflict's own sentence says the same as its words here, so it is not repeated
  if (c.step === 'failed' && c.problem.kind === 'conflict') return { label: `${c.what}: not done, it changed since you read it`, tone: 'warn', next: c.problem.next };
  if (c.step === 'failed') return { label: `${c.what}: ${c.problem.kind === 'disconnected' ? 'not sent' : 'not done'}. ${c.problem.message}`, tone: 'bad', next: c.problem.next };
  const w = WRITTEN_WORDS[c.durability];
  return { label: `${c.what}: ${w.label}`, tone: w.tone, next: null };
}

// ---------------------------------------------------------------- posts waiting on this page

/**
 * A post this page sent and has not yet seen in the conversation's page: `sending` while the route has not answered,
 * `answered` with the route's durability (the message then also shows in the page, from the device's outbox, and this
 * goes), `failed` with why. Retrying sends the same request key, so a post whose answer was lost is made once.
 */
export interface PendingPost {
  key: string;
  projectId: string;
  conversationId: string;
  parentId: string | null;
  body: string;
  mentions: Mentions;
  at: number;
  state: 'sending' | 'answered' | 'failed';
  durability?: CollabDurabilityState;
  messageId?: string;
  problem?: RoomProblem;
}

export function pendingWords(p: PendingPost): { label: string; tone: Tone } {
  if (p.state === 'sending') return { label: 'Sending…', tone: 'busy' };
  if (p.state === 'failed') return { label: p.problem?.kind === 'disconnected' ? 'Not sent: no answer' : 'Not sent', tone: 'bad' };
  return WRITTEN_WORDS[p.durability ?? 'queued'];
}

/** The posts still to show beside a page: those this page made that the page does not hold yet, for that thread or conversation. */
export function visiblePending(pending: readonly PendingPost[], messages: readonly RoomMessageView[], where: { conversationId: string; parentId: string | null }): PendingPost[] {
  const held = new Set(messages.map((m) => m.messageId));
  return pending.filter((p) => p.conversationId === where.conversationId && p.parentId === where.parentId && !(p.messageId && held.has(p.messageId)));
}

// ---------------------------------------------------------------- words for records

export const HISTORY_PARTIAL = 'Earlier room history is not on this PC: it joined, or its copy was replaced, after those messages, tasks and decisions were made. They are still with the host. What happens from now on arrives here.';

export const TASK_STATUS_WORDS: Record<TaskStatus, string> = { open: 'Open', 'in-progress': 'In progress', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled' };
export const TASK_STATUS_TONE: Record<TaskStatus, Tone> = { open: 'idle', 'in-progress': 'busy', blocked: 'warn', done: 'ok', cancelled: 'idle' };
export const TASK_PRIORITY_WORDS: Record<TaskPriority, string> = { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' };
export const TASK_REVIEW_WORDS: Record<TaskReview, string> = { none: 'No review asked', requested: 'Review requested', approved: 'Approved', 'changes-requested': 'Changes requested' };
export const DECISION_STATUS_WORDS: Record<DecisionStatus, string> = { proposed: 'Proposed', accepted: 'Accepted', superseded: 'Superseded' };
export const DECISION_STATUS_TONE: Record<DecisionStatus, Tone> = { proposed: 'busy', accepted: 'ok', superseded: 'idle' };

/** Who may accept and supersede decisions under the room's setting (3B: owners, or owners and maintainers). */
export function mayDecide(role: Role | null | undefined, settings: Pick<RoomSettings, 'decisionsBy'> | undefined): boolean {
  if (role === 'owner') return true;
  return role === 'maintainer' && (settings?.decisionsBy ?? 'maintainers') === 'maintainers';
}
/** Whether a role may manage tasks or discuss at all (the host checks again; this only hides what would be refused). */
export const mayDiscuss = (role: Role | null | undefined) => role !== 'viewer';
export const mayManageTasks = (role: Role | null | undefined) => role === 'owner' || role === 'maintainer' || role === 'contributor';
export const mayReview = (role: Role | null | undefined) => role !== 'viewer';

/** The scopes this person may start something in: the whole project, and each restricted scope a conversation they see is in. */
export interface ScopeChoice { scopeId: string; label: string }
export function scopeChoices(conversations: readonly RoomConversationView[]): ScopeChoice[] {
  const out = [{ scopeId: PROJECT_SCOPE, label: 'Everyone in the project' }];
  const seen = new Set([PROJECT_SCOPE]);
  for (const c of conversations) {
    if (seen.has(c.scopeId)) continue;
    seen.add(c.scopeId);
    out.push({ scopeId: c.scopeId, label: `Only those who can see “${c.title}”` });
  }
  return out;
}

// ---------------------------------------------------------------- who is who

/** A person or an agent the room can name, by the label the routes gave (never made up here) and always the short id beside it. */
export interface Who { kind: 'person' | 'agent'; id: string; label: string; short: string; you: boolean; ref?: AgentRef; ownerLabel?: string }

/**
 * Everyone the room can name: the project's members (3A's detail, each with the name they chose) and the room's presence
 * (people and offered agents). An agent is told apart from another with the same name by its owner.
 */
export function directory(people: readonly Pick<CollabPersonView, 'personId' | 'label' | 'you' | 'status'>[] | null | undefined, presence: RoomPresenceView | undefined): { people: Map<string, Who>; agents: Map<string, Who>; me: string | null } {
  const ppl = new Map<string, Who>();
  let me: string | null = null;
  for (const p of people ?? []) {
    if (p.you) me = p.personId;
    ppl.set(p.personId, { kind: 'person', id: p.personId, label: p.label || `Person ${shortId(p.personId)}`, short: shortId(p.personId), you: p.you });
  }
  for (const p of presence?.people ?? []) {
    if (!ppl.has(p.personId)) ppl.set(p.personId, { kind: 'person', id: p.personId, label: p.label || `Person ${shortId(p.personId)}`, short: shortId(p.personId), you: p.personId === me });
  }
  const agents = new Map<string, Who>();
  for (const a of presence?.agents ?? []) {
    const id = agentId(a.ref);
    agents.set(id, { kind: 'agent', id, label: a.label || `Agent ${a.ref.localAgentId}`, short: shortId(a.ref.deviceId), you: false, ref: a.ref, ownerLabel: ppl.get(a.ref.personId)?.label ?? `Person ${shortId(a.ref.personId)}` });
  }
  return { people: ppl, agents, me };
}
export const agentId = (ref: AgentRef) => `${ref.deviceId}:${ref.localAgentId}`;

export function personLabel(dir: ReturnType<typeof directory>, personId: string | null | undefined): string {
  if (!personId) return 'Someone';
  return dir.people.get(personId)?.label ?? `Person ${shortId(personId)}`;
}
export function authorLabel(dir: ReturnType<typeof directory>, author: RoomMessageView['author']): string {
  if (author.agent) return dir.agents.get(agentId(author.agent))?.label ?? `Agent ${author.agent.localAgentId}`;
  return personLabel(dir, author.personId);
}
export function ownerWords(dir: ReturnType<typeof directory>, owner: TaskOwner | null): string {
  if (!owner) return 'No one';
  if (owner.kind === 'person') return `${personLabel(dir, owner.personId)}${owner.personId === dir.me ? ' (you)' : ''}`;
  const a = dir.agents.get(agentId(owner.agent));
  return `${a?.label ?? `Agent ${owner.agent.localAgentId}`}, ${personLabel(dir, owner.agent.personId)}’s agent`;
}

/** Whether this person (or one of their agents) holds the task: only the owner releases it. */
export function ownsTask(task: Pick<RoomTaskView, 'owner'>, me: string | null): boolean {
  if (!me || !task.owner) return false;
  return task.owner.kind === 'person' ? task.owner.personId === me : task.owner.agent.personId === me;
}
/** A task can be claimed while it has no owner and is not done or cancelled. */
export const claimable = (task: Pick<RoomTaskView, 'owner' | 'status'>) => !task.owner && task.status !== 'done' && task.status !== 'cancelled';

/** Who is here now: people with a device connected or away, each once, connected first; and the offered agents. */
export function hereNow(presence: RoomPresenceView | undefined): Array<{ personId: string; label: string; state: 'connected' | 'away' | 'disconnected'; focus: string | null }> {
  const rank = { connected: 0, away: 1, disconnected: 2 } as const;
  return (presence?.people ?? []).map((p) => {
    const best = p.devices.reduce<'connected' | 'away' | 'disconnected'>((b, d) => (rank[d.connection] < rank[b] ? d.connection : b), 'disconnected');
    const focus = presence?.focusShared ? p.devices.find((d) => d.focus)?.focus?.id ?? null : null;
    return { personId: p.personId, label: p.label, state: best, focus };
  }).sort((a, b) => rank[a.state] - rank[b.state] || a.label.localeCompare(b.label));
}
export const PRESENCE_STATE_WORDS = { connected: 'Here', away: 'Away', disconnected: 'Not connected' } as const;

// ---------------------------------------------------------------- mentions

/** The `@word` being typed at the caret, if any: where it starts and what is typed so far. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|[\s(])@([^\s@]{0,40})$/.exec(before);
  if (!m) return null;
  return { start: caret - m[2]!.length - 1, query: m[2]! };
}

/** Who matches what is typed after `@`: by the start of a word in their name, or their short id; people first, at most eight. */
export function mentionMatches(dir: ReturnType<typeof directory>, query: string): Who[] {
  const q = query.toLowerCase();
  const hit = (w: Who) => !q || w.label.toLowerCase().split(/\s+/).some((part) => part.startsWith(q)) || w.label.toLowerCase().startsWith(q) || w.short.toLowerCase().startsWith(q);
  const people = [...dir.people.values()].filter((w) => !w.you && hit(w)).sort((a, b) => a.label.localeCompare(b.label));
  const agents = [...dir.agents.values()].filter(hit).sort((a, b) => a.label.localeCompare(b.label));
  return [...people, ...agents].slice(0, 8);
}

/** The text with the `@query` at `start` replaced by `@Label ` and where the caret goes after it. */
export function insertMention(text: string, start: number, caret: number, label: string): { text: string; caret: number } {
  const token = `@${label} `;
  return { text: text.slice(0, start) + token + text.slice(caret), caret: start + token.length };
}

/** The mentions a body carries: of those the person picked, the ones whose `@Label` is still in the text when it is sent. */
export function mentionsInBody(body: string, picked: readonly Who[]): Mentions {
  const people: string[] = [], agents: AgentRef[] = [], seen = new Set<string>();
  for (const w of picked) {
    if (seen.has(w.id) || !body.includes(`@${w.label}`)) continue;
    seen.add(w.id);
    if (w.kind === 'person') people.push(w.id);
    else if (w.ref) agents.push(w.ref);
  }
  return { people: people.slice(0, 32), agents: agents.slice(0, 16) };
}

// ---------------------------------------------------------------- untrusted text

export type Segment = { kind: 'text'; text: string } | { kind: 'link'; text: string; href: string } | { kind: 'mention'; text: string; who: Who };

const URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi;
/** A web address as written, without the punctuation that usually ends a sentence after it. */
function trimUrl(raw: string): string {
  let url = raw.replace(/[.,;:!?]+$/, '');
  // a closing bracket belongs to the address only when it opened one
  while (url.endsWith(')') && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) url = url.slice(0, -1);
  return url;
}
/** Only http and https addresses become links; anything else stays text. */
export function safeHref(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * A message's body as plain text, web links and mentions, for rendering as text nodes (never as markup): the people and
 * agents the message mentions by id are shown where their `@Label` appears.
 */
export function segments(body: string, mentioned: readonly Who[] = []): Segment[] {
  const out: Segment[] = [];
  const pushText = (text: string) => {
    if (!text) return;
    if (!mentioned.length) { out.push({ kind: 'text', text }); return; }
    const labels = [...mentioned].sort((a, b) => b.label.length - a.label.length);
    let rest = text;
    while (rest) {
      let at = -1, who: Who | null = null;
      for (const w of labels) {
        const i = rest.indexOf(`@${w.label}`);
        if (i >= 0 && (at < 0 || i < at)) { at = i; who = w; }
      }
      if (!who || at < 0) { out.push({ kind: 'text', text: rest }); break; }
      if (at > 0) out.push({ kind: 'text', text: rest.slice(0, at) });
      out.push({ kind: 'mention', text: `@${who.label}`, who });
      rest = rest.slice(at + who.label.length + 1);
    }
  };
  let last = 0;
  for (const m of body.matchAll(URL_RE)) {
    const url = trimUrl(m[0]);
    const href = safeHref(url);
    if (!href) continue;
    pushText(body.slice(last, m.index));
    out.push({ kind: 'link', text: url, href });
    last = m.index! + url.length;
  }
  pushText(body.slice(last));
  return out;
}

/** When something was written, as the author's clock said (shown only; order is the log's). */
export function timeWords(at: number, now = Date.now()): string {
  const d = new Date(at), today = new Date(now);
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === today.toDateString()) return time;
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${time}`;
}

/** The quick reactions offered beside a message (a person may react with any other symbol through the route; these are offered). */
export const QUICK_REACTIONS = ['👍', '✅', '👀', '🎉', '❓'] as const;
