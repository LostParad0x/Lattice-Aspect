import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Package 3E: the shared project's workspace and its Room tab. The client tests run in Node with no DOM (the repository
 * has no jsdom), so, as package 3A does, each flow is driven through its step functions with the routes stood in at the
 * request boundary (client/src/api.ts), and each state's screen is rendered as markup.
 */
const h = vi.hoisted(() => {
  const calls: Array<{ method: string; url: string; body: unknown; headers?: Record<string, string> }> = [];
  const answers: Array<(c: { method: string; url: string; body: unknown }) => unknown> = [];
  return { calls, answers };
});
vi.mock('../../../api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../api');
  return {
    ...actual,
    approvalToken: async () => 'tok-3e',
    request: async (method: string, url: string, body?: unknown, headers?: Record<string, string>) => {
      const c = { method, url, body, ...(headers ? { headers } : {}) };
      h.calls.push(c);
      const next = h.answers.shift();
      if (!next) throw new Error(`no stand-in answer for ${method} ${url}`);
      return next(c);
    },
  };
});

import { ApiError } from '../../../api';
import type { CollabProjectDetail, CollabPersonView } from '@shared/collab/api';
import type { RoomConversationView, RoomDecisionView, RoomMessageView, RoomPresenceView, RoomTaskView } from '@shared/collab/room';
import { DELIVERY_STATES } from '@shared/collab/room';
import { COLLAB_DURABILITY_STATES } from '@shared/collab/api';
import { roomApi } from '../api';
import { pendingPosts } from '../data';
import { newPost, readMarkerFor, reactionOn, runChange, sendPost } from '../flows';
import {
  DELIVERY_WORDS, HISTORY_PARTIAL, WRITTEN_WORDS, changeWords, claimable, directory, hereNow, insertMention, mayDecide, mentionAt, mentionMatches, mentionsInBody, ownsTask, pendingWords, roomProblem, safeHref,
  scopeChoices, segments, visiblePending, type ChangeState, type PendingPost,
} from '../model';
import { ChangeLine, ProblemNote, ReadView, TextBody } from '../parts';
import { Composer, MessageItem, PendingItem } from '../Messages';
import { TaskDetail, TaskList } from '../Tasks';
import { DecisionDetail, DecisionList } from '../Decisions';
import { ConversationList, Glance, RoomNotes, offlineWords, type RoomCtx } from '../RoomTab';
import { ProjectWorkspace, presentPeople } from '../../project/ProjectWorkspace';
import { PROJECT_TABS, type ProjectTabProps } from '../../project/tabs';

const PROJECT = 'sp_' + 'ab'.repeat(16);
const DEV = '12D3KooW' + 'D'.repeat(44);
const DEV2 = '12D3KooW' + 'E'.repeat(44);
const ME = 'pid1_' + 'M'.repeat(43);
const ADA = 'pid1_' + 'A'.repeat(43);
const GRACE = 'pid1_' + 'G'.repeat(43);
const MSG = (n: number) => `${DEV2}:cmd-message-${String(n).padStart(4, '0')}`;
const TASK = (n: number) => `${DEV2}:cmd-task-${String(n).padStart(4, '0')}`;
const DEC = (n: number) => `${DEV2}:cmd-decision-${String(n).padStart(4, '0')}`;
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const reply = (v: unknown) => () => v;
const changes = () => h.calls.filter((c) => c.method !== 'GET' && !c.url.endsWith('/api/page/approval'));

const person = (personId: string, label: string, you = false, connection: 'connected' | 'away' | 'disconnected' = 'connected'): CollabPersonView => ({
  personId, role: you ? 'owner' : 'contributor', status: 'active', label, labelChosenBy: 'self', labelHint: {}, you, devices: [{ deviceId: you ? DEV : DEV2, connection, thisDevice: you }],
});
const PEOPLE = [person(ME, 'Robin', true), person(ADA, 'Ada Lovelace'), person(GRACE, 'Grace Hopper', false, 'away')];
const PRESENCE: RoomPresenceView = {
  focusShared: false,
  people: [{ personId: ADA, label: 'Ada Lovelace', devices: [{ deviceId: DEV2, connection: 'connected', focus: null }] }, { personId: GRACE, label: 'Grace Hopper', devices: [{ deviceId: DEV2, connection: 'away', focus: null }] }],
  agents: [{ ref: { personId: ADA, deviceId: DEV2, localAgentId: 'orion' }, label: 'Orion', state: 'available' }],
};
const DIR = directory(PEOPLE, PRESENCE);
const ctx = (over: Partial<RoomCtx> = {}): RoomCtx => ({ projectId: PROJECT, visible: true, dir: DIR, role: 'owner', canDiscuss: true, settings: { readReceipts: false, presenceFocus: false, decisionsBy: 'maintainers' }, history: 'complete', confirm: async () => true, ...over });
const message = (over: Partial<RoomMessageView> = {}): RoomMessageView => ({
  messageId: MSG(1), conversationId: 'main', parentId: null, author: { personId: ADA, deviceId: DEV2, agent: null }, body: 'Hello', mentions: { people: [], agents: [] }, refs: [], reactions: [],
  at: Date.UTC(2026, 10, 22, 12), edited: 0, deleted: false, replies: 0, lastReplyAt: null, mentionsMe: false, delivery: null, reason: null, ...over,
});
const task = (over: Partial<RoomTaskView> = {}): RoomTaskView => ({
  taskId: TASK(1), scopeId: 'project', title: 'Write the room tests', body: '', status: 'open', priority: 'normal', review: 'none', owner: null, dependsOn: [], criteria: [], links: [],
  createdBy: { personId: ADA, deviceId: DEV2, agent: null }, at: Date.UTC(2026, 10, 22, 9), updatedAt: Date.UTC(2026, 10, 22, 9), revision: 7, ...over,
});
const decision = (over: Partial<RoomDecisionView> = {}): RoomDecisionView => ({
  decisionId: DEC(1), scopeId: 'project', statement: 'Messages are plain text', links: [], status: 'proposed', proposedBy: { personId: ADA, deviceId: DEV2, agent: null }, acceptedBy: null, acceptedAt: null,
  supersededBy: null, supersedes: [], at: Date.UTC(2026, 10, 22, 10), revision: 3, ...over,
});
const conversation = (over: Partial<RoomConversationView> = {}): RoomConversationView => ({ conversationId: 'main', scopeId: 'project', title: 'Project conversation', restricted: false, unread: 0, mentions: 0, messages: 4, lastAt: 1, ...over });

beforeEach(() => { h.calls.length = 0; h.answers.length = 0; pendingPosts.clear(); });
afterEach(() => { expect(h.answers.length, 'every stand-in answer was used').toBe(0); });

describe('the words: pending, sent and accepted are never one state, and nothing says saved before the route does', () => {
  it('every delivery and durability state has its own words and tone', () => {
    for (const s of DELIVERY_STATES) expect(DELIVERY_WORDS[s].label).toBeTruthy();
    for (const s of COLLAB_DURABILITY_STATES) expect(WRITTEN_WORDS[s].label).toBeTruthy();
    const labels = [WRITTEN_WORDS.queued.label, WRITTEN_WORDS.sent.label, WRITTEN_WORDS.accepted.label];
    expect(new Set(labels).size).toBe(3);
    for (const l of [...Object.values(DELIVERY_WORDS), ...Object.values(WRITTEN_WORDS)].map((w) => w.label)) expect(l.toLowerCase()).not.toContain('saved');
    expect(WRITTEN_WORDS.accepted.tone).toBe('ok');
    expect(WRITTEN_WORDS.sent.tone).toBe('busy');
    expect(DELIVERY_WORDS.queued.tone).toBe('busy');
  });

  it('a change says sending, then the route\'s answer, then why not', () => {
    const states: ChangeState[] = [
      { step: 'sending', what: 'Status' },
      { step: 'answered', what: 'Status', durability: 'sent' },
      { step: 'answered', what: 'Status', durability: 'accepted' },
      { step: 'answered', what: 'Status', durability: 'reconcile' },
      { step: 'failed', what: 'Status', problem: roomProblem(new TypeError('fetch failed')) },
      { step: 'failed', what: 'Status', problem: roomProblem(new ApiError('It changed since you read it; here it is as it is now.', 409, 'CONFLICT', undefined, { current: task() })) },
    ];
    const words = states.map((s) => changeWords(s).label);
    expect(words[0]).toBe('Status: sending…');
    expect(words[1]).toBe('Status: Sent: waiting for the host to accept it');
    expect(words[2]).toBe('Status: Accepted by the host');
    expect(words[3]).toContain('May have been accepted');
    expect(words[4]).toContain('not sent');
    expect(words[5]).toContain('changed since you read it');
    const out = html(createElement(ChangeLine, { state: states[1]! }));
    expect(out).toContain('role="status"');
    expect(out).toContain('aria-live="polite"');
    expect(out).not.toContain('Accepted');
  });

  it('a post this page sent is "Sending…" until the route answers, then the route\'s words', () => {
    const base = newPost({ projectId: PROJECT, conversationId: 'main', parentId: null, text: '  hi  ', picked: [] })!;
    expect(base.body).toBe('hi');
    expect(pendingWords(base).label).toBe('Sending…');
    expect(pendingWords({ ...base, state: 'answered', durability: 'queued' }).label).toBe('Pending: waiting to send');
    expect(pendingWords({ ...base, state: 'answered', durability: 'accepted' }).label).toBe('Accepted by the host');
    expect(pendingWords({ ...base, state: 'failed', problem: roomProblem(new TypeError('x')) }).label).toBe('Not sent: no answer');
    expect(newPost({ projectId: PROJECT, conversationId: 'main', parentId: null, text: '   ', picked: [] })).toBeNull();
  });
});

describe('refusals and the connection: what each means and what to do next', () => {
  it('no answer, the engine stopped and a project not open are disconnected; the host\'s refusals are refused', () => {
    expect(roomProblem(new TypeError('Failed to fetch')).kind).toBe('disconnected');
    expect(roomProblem(new ApiError('not running', 503, 'ENGINE_NOT_RUNNING')).kind).toBe('disconnected');
    expect(roomProblem(new ApiError('not open', 409, 'NOT_OPEN')).kind).toBe('disconnected');
    const denied = roomProblem(new ApiError('The host did not allow this.', 403, 'NOT_ALLOWED'));
    expect(denied).toMatchObject({ kind: 'refused', message: 'The host did not allow this.' });
    expect(denied.next).toContain('role');
    expect(roomProblem(new ApiError('There is no such thing you can see.', 404, 'NOT_FOUND')).next).toContain('cannot see');
    const conflict = roomProblem(new ApiError('changed', 409, 'CONFLICT', undefined, { current: task({ revision: 9 }) }));
    expect(conflict.kind).toBe('conflict');
    expect((conflict.current as RoomTaskView).revision).toBe(9);
    expect(roomProblem(new ApiError('slow', 504, 'ENGINE_TIMEOUT')).kind).toBe('failed');
  });

  it('a read shows loading, then its problem with Try again, and keeps what it read last beside a newer problem', () => {
    const child = (v: { items: string[] }) => createElement('p', null, v.items.length ? v.items.join(',') : 'Nothing yet');
    expect(html(createElement(ReadView<{ items: string[] }>, { state: undefined, what: 'the tasks', onRetry: () => undefined, children: child }))).toContain('Reading the tasks…');
    const off = html(createElement(ReadView<{ items: string[] }>, { state: { problem: roomProblem(new ApiError('The Shared projects engine is not running.', 503, 'ENGINE_NOT_RUNNING')) }, what: 'the tasks', onRetry: () => undefined, children: child }));
    expect(off).toContain('The tasks cannot be read now.');
    expect(off).toContain('Try again');
    expect(off).toContain('role="alert"');
    const refused = html(createElement(ProblemNote, { problem: roomProblem(new ApiError('Not allowed.', 403, 'NOT_ALLOWED')), what: 'the tasks', onRetry: () => undefined }));
    expect(refused).toContain('The tasks could not be read.');
    const stale = html(createElement(ReadView<{ items: string[] }>, { state: { value: { items: ['a', 'b'] }, problem: roomProblem(new TypeError('x')) }, what: 'the tasks', onRetry: () => undefined, children: child }));
    expect(stale).toContain('Showing what was read last');
    expect(stale).toContain('a,b');
    expect(html(createElement(ReadView<{ items: string[] }>, { state: { value: { items: [] } }, what: 'the tasks', onRetry: () => undefined, children: child }))).toContain('Nothing yet');
  });

  it('a replica between connections says what waits; history this PC does not hold is said in plain words', () => {
    expect(offlineWords({ role: 'replica', state: 'waiting-for-host', ended: null } as unknown as CollabProjectDetail)).toContain('waits here');
    expect(offlineWords({ role: 'replica', state: 'connected', ended: null } as unknown as CollabProjectDetail)).toBeNull();
    expect(offlineWords({ role: 'host', state: 'hosting', ended: null } as unknown as CollabProjectDetail)).toBeNull();
    const out = html(createElement(RoomNotes, { offline: offlineWords({ role: 'replica', state: 'reconnecting', ended: null } as unknown as CollabProjectDetail), history: 'partial' }));
    expect(out).toContain('Not connected to the host now');
    expect(out).toContain('Earlier room history is not on this PC');
    expect(HISTORY_PARTIAL).toContain('still with the host');
    expect(html(createElement(RoomNotes, { offline: null, history: 'complete' }))).toBe('');
  });
});

describe('untrusted text is text: no markup runs, only web links become links', () => {
  it('cuts a body into text, links and mentions', () => {
    expect(segments('see https://example.org/a_(b). ok')).toEqual([{ kind: 'text', text: 'see ' }, { kind: 'link', text: 'https://example.org/a_(b)', href: 'https://example.org/a_(b)' }, { kind: 'text', text: '. ok' }]);
    expect(segments('javascript:alert(1) and file:///C:/x')).toEqual([{ kind: 'text', text: 'javascript:alert(1) and file:///C:/x' }]);
    expect(safeHref('javascript:alert(1)')).toBeNull();
    expect(safeHref('http://localhost:4871/api')).toBe('http://localhost:4871/api');
    const ada = DIR.people.get(ADA)!;
    expect(segments('thanks @Ada Lovelace!', [ada])).toEqual([{ kind: 'text', text: 'thanks ' }, { kind: 'mention', text: '@Ada Lovelace', who: ada }, { kind: 'text', text: '!' }]);
  });

  it('renders markup in a message, a name or a title as text', () => {
    const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    const body = html(createElement(TextBody, { text: `${evil} https://example.org` }));
    expect(body).not.toContain('<img');
    expect(body).not.toContain('<script');
    expect(body).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(body).toContain('<a href="https://example.org/" target="_blank" rel="noreferrer noopener"');
    const named = directory([person(ADA, evil)], undefined);
    const item = html(createElement(MessageItem, { ctx: ctx({ dir: named }), m: message({ body: evil }), touched: { conversationId: 'main' } }));
    expect(item).not.toContain('<script');
    expect(item).not.toContain('<img');
    const list = html(createElement(ConversationList, { answer: { conversations: [conversation({ conversationId: 'cv_' + 'c'.repeat(32), title: evil })], history: 'complete', settings: ctx().settings! }, selected: null, onSelect: () => undefined, canCreate: true, onNew: () => undefined }));
    expect(list).not.toContain('<script');
  });
});

describe('mentions come from the routes: members, the room\'s presence and offered agents; nothing is hard-coded', () => {
  it('lists people and offered agents by what is typed, never yourself', () => {
    expect(mentionAt('hello @gr', 9)).toEqual({ start: 6, query: 'gr' });
    expect(mentionAt('mail a@b', 8)).toBeNull();
    expect(mentionMatches(DIR, 'gr').map((w) => w.label)).toEqual(['Grace Hopper']);
    expect(mentionMatches(DIR, '').map((w) => w.label)).toEqual(['Ada Lovelace', 'Grace Hopper', 'Orion']);
    expect(mentionMatches(DIR, 'or')[0]).toMatchObject({ kind: 'agent', label: 'Orion', ownerLabel: 'Ada Lovelace' });
    expect(mentionMatches(directory(PEOPLE, undefined), 'or')).toEqual([]);
    const ins = insertMention('hi @gr', 3, 6, 'Grace Hopper');
    expect(ins).toEqual({ text: 'hi @Grace Hopper ', caret: 17 });
  });

  it('sends the mentions the text still names, people by id and agents by their owner, device and id', () => {
    const grace = DIR.people.get(GRACE)!, orion = DIR.agents.get(`${DEV2}:orion`)!, ada = DIR.people.get(ADA)!;
    expect(mentionsInBody('@Grace Hopper and @Orion please', [grace, orion, ada])).toEqual({ people: [GRACE], agents: [{ personId: ADA, deviceId: DEV2, localAgentId: 'orion' }] });
  });

  it('the composer is replaced by a sentence for a viewer', () => {
    const out = html(createElement(Composer, { ctx: ctx({ canDiscuss: false, role: 'viewer' }), label: 'Message the project', blocked: 'Viewers read the room; they do not post.', onSend: () => true }));
    expect(out).toContain('Viewers read the room');
    expect(out).not.toContain('<textarea');
    const open = html(createElement(Composer, { ctx: ctx(), label: 'Message the project', onSend: () => true }));
    expect(open).toContain('<label class="sr-only"');
    expect(open).toContain('Enter sends');
    expect(open).toContain('aria-autocomplete="list"');
  });
});

describe('posting: one request key per post, retried with the same key; states from the route', () => {
  it('sends the post with the approval token and its key, and shows the route\'s durability', async () => {
    const post = newPost({ projectId: PROJECT, conversationId: 'main', parentId: null, text: 'Hello @Ada Lovelace', picked: [DIR.people.get(ADA)!] })!;
    const seen: string[] = [];
    const store = { put: (p: PendingPost) => { seen.push(p.state + (p.durability ? `:${p.durability}` : '')); }, drop: () => undefined };
    h.answers.push(reply({ messageId: MSG(5), commandKey: 'k', durability: 'sent', code: null }));
    const done = await sendPost(roomApi, store, post);
    expect(seen).toEqual(['sending', 'answered:sent']);
    expect(done.messageId).toBe(MSG(5));
    const c = changes()[0]!;
    expect(c.url).toBe(`/api/collab/projects/${PROJECT}/room/conversations/main/messages`);
    expect(c.headers?.['x-agentic-os-approval']).toBe('tok-3e');
    expect(c.body).toEqual({ parentId: null, body: 'Hello @Ada Lovelace', mentions: { people: [ADA], agents: [] }, refs: [], requestKey: post.key });
  });

  it('a post with no answer fails as not sent, and Try again sends the same request key', async () => {
    const post = newPost({ projectId: PROJECT, conversationId: 'main', parentId: MSG(1), text: 'reply', picked: [] })!;
    h.answers.push(() => { throw new TypeError('Failed to fetch'); });
    const failed = await sendPost(roomApi, pendingPosts, post);
    expect(failed.state).toBe('failed');
    expect(failed.problem?.kind).toBe('disconnected');
    expect(pendingPosts.get()).toHaveLength(1);
    const shown = html(createElement(PendingItem, { ctx: ctx(), post: failed }));
    expect(shown).toContain('Not sent: no answer');
    expect(shown).toContain('Try again');
    expect(shown).toContain('Discard');
    h.answers.push(reply({ messageId: MSG(6), commandKey: 'k', durability: 'accepted', code: null }));
    const again = await sendPost(roomApi, pendingPosts, failed);
    expect(again.state).toBe('answered');
    const keys = changes().map((c) => (c.body as { requestKey: string }).requestKey);
    expect(keys).toEqual([post.key, post.key]);
    // once the conversation's page holds it, it is no longer shown as waiting, and it is forgotten
    expect(visiblePending(pendingPosts.get(), [message({ messageId: MSG(6) })], { conversationId: 'main', parentId: MSG(1) })).toEqual([]);
    pendingPosts.settle(new Set([MSG(6)]));
    expect(pendingPosts.get()).toEqual([]);
  });

  it('a refused post says why and offers Discard, not Try again', async () => {
    const post = newPost({ projectId: PROJECT, conversationId: 'main', parentId: null, text: 'x', picked: [] })!;
    h.answers.push(() => { throw new ApiError('The host did not allow this.', 403, 'NOT_ALLOWED'); });
    const failed = await sendPost(roomApi, pendingPosts, post);
    const shown = html(createElement(PendingItem, { ctx: ctx(), post: failed }));
    expect(shown).toContain('The host did not allow this.');
    expect(shown).not.toContain('Try again');
  });
});

describe('a message: who, where it stands, reactions, threads, own edits and deletes', () => {
  it('one of this device\'s own messages says pending, accepted, delivered or read as the route says, never saved', () => {
    for (const d of DELIVERY_STATES) {
      const out = html(createElement(MessageItem, { ctx: ctx(), m: message({ author: { personId: ME, deviceId: DEV, agent: null }, delivery: d }), touched: { conversationId: 'main' } }));
      expect(out).toContain(DELIVERY_WORDS[d].label);
      expect(out.toLowerCase()).not.toContain('saved');
      expect(out).toContain('aria-label="Edit your message"');
    }
    const theirs = html(createElement(MessageItem, { ctx: ctx(), m: message(), touched: { conversationId: 'main' } }));
    expect(theirs).not.toContain('Edit your message');
    expect(theirs).toContain('Ada Lovelace');
  });

  it('reactions say how many and whether yours is among them; a thread shows its replies; a mention of you is said in words', () => {
    const m = message({ reactions: [{ emoji: '👍', people: [ADA, ME], mine: true }], replies: 3, mentionsMe: true, mentions: { people: [ME], agents: [] }, body: 'over to @Robin' });
    const out = html(createElement(MessageItem, { ctx: ctx(), m, onThread: () => undefined, touched: { conversationId: 'main' } }));
    expect(out).toContain('aria-pressed="true"');
    expect(out).toContain('2 people, you among them. Remove yours');
    expect(out).toContain('3 replies');
    expect(out).toContain('mentions you');
    expect(out).toContain('class="rm-mention me"');
    expect(reactionOn(m.reactions, '👍')).toBe(false);
    expect(reactionOn(m.reactions, '🎉')).toBe(true);
  });

  it('a deleted message keeps its place and loses its text; a viewer has no actions', () => {
    const out = html(createElement(MessageItem, { ctx: ctx(), m: message({ deleted: true, body: '' }), touched: { conversationId: 'main' } }));
    expect(out).toContain('This message was deleted.');
    expect(out).not.toContain('React');
    const viewer = html(createElement(MessageItem, { ctx: ctx({ canDiscuss: false, role: 'viewer' }), m: message(), onThread: () => undefined, touched: { conversationId: 'main' } }));
    expect(viewer).not.toContain('aria-label="React"');
  });

  it('read markers go once per newest message from the host, only while something is unread', () => {
    expect(readMarkerFor({ conversationId: 'main', unread: 2 }, MSG(3), undefined)).toBe(MSG(3));
    expect(readMarkerFor({ conversationId: 'main', unread: 2 }, MSG(3), MSG(3))).toBeNull();
    expect(readMarkerFor({ conversationId: 'main', unread: 0 }, MSG(3), undefined)).toBeNull();
    expect(readMarkerFor({ conversationId: 'main', unread: 1 }, null, undefined)).toBeNull();
  });
});

describe('conversations and who is here', () => {
  it('the list says unread and mentions in words, the project\'s conversation first, and whether read receipts are on', () => {
    const out = html(createElement(ConversationList, {
      answer: { conversations: [conversation({ conversationId: 'cv_' + 'd'.repeat(32), title: 'Design', restricted: true, unread: 3, mentions: 1, lastAt: 9 }), conversation({ unread: 0 })], history: 'complete', settings: { readReceipts: false, presenceFocus: false, decisionsBy: 'maintainers' } },
      selected: 'main', onSelect: () => undefined, canCreate: true, onNew: () => undefined,
    }));
    expect(out.indexOf('Project conversation')).toBeLessThan(out.indexOf('Design'));
    expect(out).toContain('aria-label="Design, only some members see it, 3 unread, 1 mention of you"');
    expect(out).toContain('aria-current="true"');
    expect(out).toContain('Read receipts are off');
    expect(out).toContain('New…');
    const viewer = html(createElement(ConversationList, { answer: { conversations: [], history: 'complete', settings: { readReceipts: true, presenceFocus: false, decisionsBy: 'owners' } }, selected: null, onSelect: () => undefined, canCreate: false, onNew: () => undefined }));
    expect(viewer).toContain('No conversations you can see yet.');
    expect(viewer).not.toContain('New…');
    expect(viewer).toContain('Read receipts are on');
  });

  it('who is here: connected first, then away, in words; focus only where the room shares it', () => {
    expect(hereNow(PRESENCE).map((p) => `${p.label}:${p.state}`)).toEqual(['Ada Lovelace:connected', 'Grace Hopper:away']);
    const shared = hereNow({ ...PRESENCE, focusShared: true, people: [{ personId: ADA, label: 'Ada', devices: [{ deviceId: DEV2, connection: 'connected', focus: { kind: 'document', id: 'doc_1' } }] }] });
    expect(shared[0]!.focus).toBe('doc_1');
    expect(hereNow({ ...PRESENCE, focusShared: false, people: [{ personId: ADA, label: 'Ada', devices: [{ deviceId: DEV2, connection: 'connected', focus: { kind: 'document', id: 'doc_1' } }] }] })[0]!.focus).toBeNull();
  });

  it('the glance lists open tasks and proposed decisions; a compact problem says only that it could not be read', () => {
    const out = html(createElement(Glance, { tasks: [task(), task({ taskId: TASK(2), title: 'Finished', status: 'done' })], decisions: [decision(), decision({ decisionId: DEC(2), statement: 'Old', status: 'accepted' })], dir: DIR, onTask: () => undefined, onDecision: () => undefined }));
    expect(out).toContain('Open tasks · 1');
    expect(out).toContain('Write the room tests');
    expect(out).not.toContain('Finished');
    expect(out).toContain('Proposed decisions · 1');
    expect(out).not.toContain('>Old<');
    expect(html(createElement(Glance, { tasks: null, decisions: [], dir: DIR, onTask: () => undefined, onDecision: () => undefined }))).toContain('Reading the tasks…');
    expect(html(createElement(Glance, { tasks: 'failed', decisions: 'failed', dir: DIR, onTask: () => undefined, onDecision: () => undefined }))).toContain('The tasks cannot be read now.');
    const compact = html(createElement(ProblemNote, { problem: roomProblem(new ApiError('The engine is not running.', 503, 'ENGINE_NOT_RUNNING')), what: 'the room', onRetry: () => undefined, compact: true }));
    expect(compact).toContain('The room cannot be read now.');
    expect(compact).not.toContain('The engine is not running.');
    expect(compact).toContain('Try again');
  });

  it('scopes to start something in are the whole project and the restricted ones a person sees', () => {
    expect(scopeChoices([conversation(), conversation({ conversationId: 'cv_' + 'e'.repeat(32), scopeId: 'sc_' + 'f'.repeat(32), title: 'Leads', restricted: true })]).map((s) => s.label)).toEqual(['Everyone in the project', 'Only those who can see “Leads”']);
  });
});

describe('tasks', () => {
  it('lists tasks with status, priority and owner in words; empty says what a task is, and a viewer gets no New task', () => {
    const page = { tasks: [task({ owner: { kind: 'person', personId: ADA }, status: 'in-progress', priority: 'high', review: 'requested', criteria: ['a'] }), task({ taskId: TASK(2), title: 'Done one', status: 'done' })], next: null };
    const out = html(createElement(TaskList, { ctx: ctx(), page, selected: TASK(1), onSelect: () => undefined, onNew: () => undefined }));
    expect(out).toContain('In progress');
    expect(out).toContain('Priority: High');
    expect(out).toContain('Owner: Ada Lovelace');
    expect(out).toContain('Review requested');
    expect(out).toContain('All · 2');
    expect(out).toContain('New task…');
    const empty = html(createElement(TaskList, { ctx: ctx({ role: 'viewer' }), page: { tasks: [], next: null }, selected: null, onSelect: () => undefined, onNew: () => undefined }));
    expect(empty).toContain('No tasks yet');
    expect(empty).not.toContain('New task…');
  });

  it('one task: claim while no one owns it, release only by its owner, review for reviewers, nothing for viewers', () => {
    const open = html(createElement(TaskDetail, { ctx: ctx(), task: task(), tasks: [], onClose: () => undefined }));
    expect(open).toContain('Claim it');
    expect(open).not.toContain('Release it');
    expect(open).toContain('Set status');
    const mine = task({ owner: { kind: 'person', personId: ME } });
    expect(ownsTask(mine, ME)).toBe(true);
    expect(claimable(mine)).toBe(false);
    const held = html(createElement(TaskDetail, { ctx: ctx(), task: mine, tasks: [], onClose: () => undefined }));
    expect(held).toContain('Release it');
    expect(held).not.toContain('Claim it');
    expect(held).toContain('Robin (you)');
    const reviewer = html(createElement(TaskDetail, { ctx: ctx({ role: 'reviewer' }), task: task(), tasks: [], onClose: () => undefined }));
    expect(reviewer).toContain('Set review');
    expect(reviewer).not.toContain('Set status');
    const viewer = html(createElement(TaskDetail, { ctx: ctx({ role: 'viewer' }), task: task(), tasks: [], onClose: () => undefined }));
    expect(viewer).toContain('Your role reads tasks. It does not change them.');
    expect(claimable(task({ status: 'done' }))).toBe(false);
  });

  it('a change names the task\'s revision; a stale one is answered with the task as it is now', async () => {
    const states: ChangeState[] = [];
    h.answers.push(() => { throw new ApiError('It changed since you read it; here it is as it is now.', 409, 'CONFLICT', undefined, { error: 'x', code: 'CONFLICT', current: task({ revision: 8, status: 'blocked' }) }); });
    const r = await runChange('Status', () => roomApi.updateTask(PROJECT, TASK(1), 7, { status: 'done' }, 'key-12345678'), (s) => states.push(s));
    expect(states.map((s) => s.step)).toEqual(['sending', 'failed']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r.problem.current as RoomTaskView).status).toBe('blocked');
    expect(changes()[0]!.body).toEqual({ expectedRevision: 7, set: { status: 'done' }, requestKey: 'key-12345678' });
    expect(changes()[0]!.url).toBe(`/api/collab/projects/${PROJECT}/room/tasks/${encodeURIComponent(TASK(1))}/update`);
  });
});

describe('decisions', () => {
  it('who may accept follows the room\'s setting', () => {
    expect(mayDecide('owner', { decisionsBy: 'owners' })).toBe(true);
    expect(mayDecide('maintainer', { decisionsBy: 'owners' })).toBe(false);
    expect(mayDecide('maintainer', { decisionsBy: 'maintainers' })).toBe(true);
    expect(mayDecide('contributor', { decisionsBy: 'maintainers' })).toBe(false);
  });

  it('the log newest first with its states; a proposal offers Accept to those who may, an accepted one Supersede', () => {
    const page = { decisions: [decision({ status: 'accepted', acceptedBy: ME }), decision({ decisionId: DEC(2), statement: 'Newer', status: 'proposed' })], next: null };
    const out = html(createElement(DecisionList, { ctx: ctx(), page, selected: null, onSelect: () => undefined, onNew: () => undefined }));
    expect(out.indexOf('Newer')).toBeLessThan(out.indexOf('Messages are plain text'));
    expect(out).toContain('Accepted by Robin');
    expect(out).toContain('Owners and maintainers accept decisions');
    const proposed = html(createElement(DecisionDetail, { ctx: ctx(), decision: decision(), decisions: page.decisions, onSelect: () => undefined, onClose: () => undefined }));
    expect(proposed).toContain('Accept it');
    const contributor = html(createElement(DecisionDetail, { ctx: ctx({ role: 'contributor' }), decision: decision(), decisions: page.decisions, onSelect: () => undefined, onClose: () => undefined }));
    expect(contributor).not.toContain('Accept it');
    const accepted = html(createElement(DecisionDetail, { ctx: ctx(), decision: decision({ status: 'accepted' }), decisions: [decision({ status: 'accepted' }), decision({ decisionId: DEC(3), statement: 'Replacement', status: 'accepted' })], onSelect: () => undefined, onClose: () => undefined }));
    expect(accepted).toContain('Mark it superseded');
    expect(accepted).toContain('Replacement');
    const empty = html(createElement(DecisionList, { ctx: ctx({ role: 'viewer' }), page: { decisions: [], next: null }, selected: null, onSelect: () => undefined, onNew: () => undefined }));
    expect(empty).toContain('No decisions yet');
    expect(empty).not.toContain('Propose a decision…');
  });
});

describe('the project\'s workspace', () => {
  const detail = { projectId: PROJECT, name: 'Lattice', localName: null, localProjectId: 'proj_1', role: 'host', memberRole: 'owner', hostDeviceId: DEV, thisDeviceHosts: true, state: 'hosting', stateLabel: 'Hosting', joined: true, open: true, active: true, ended: null, endedReason: null, endedAction: null,
    members: 3, connectedDevices: 1, connection: 'direct', pending: { commands: 0, drafts: 0 }, openInvitations: 0, needsYou: null, lastError: null, updatedAt: 1, devices: [], people: PEOPLE, peopleNext: null, invitations: [], floor: null, durability: [], content: { shared: false, note: '' } } as unknown as CollabProjectDetail;

  it('a header with name, role, state and who is connected; tabs from the registry after People and connection', () => {
    const Stub: ComponentType<ProjectTabProps> = ({ projectId }) => createElement('p', null, `room of ${projectId}`);
    const out = html(createElement(ProjectWorkspace, { projectId: PROJECT, detail, visible: true, tab: 'room', onTab: () => undefined, onBack: () => undefined, overview: createElement('p', null, 'OVERVIEW'), tabs: [{ id: 'room', label: 'Room', component: Stub }] }));
    expect(out).toContain('Lattice');
    expect(out).toContain('Owner · this PC hosts');
    expect(out).toContain('Hosting');
    expect(out).toContain('Who is connected now');
    expect(out).toContain('You');
    expect(out).toContain('Ada Lovelace');
    expect(out).toContain('Grace Hopper');
    expect(out).toContain('role="tablist"');
    expect(out).toMatch(/role="tab"[^>]*aria-selected="false"[^>]*>People and connection</);
    expect(out).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*tabindex="0"[^>]*>Room</);
    expect(out).toContain(`room of ${PROJECT}`);
    expect(out).not.toContain('OVERVIEW');
    const first = html(createElement(ProjectWorkspace, { projectId: PROJECT, detail, visible: true, tab: 'nothing-like-this', onTab: () => undefined, onBack: () => undefined, overview: createElement('p', null, 'OVERVIEW'), tabs: [{ id: 'room', label: 'Room', component: Stub }] }));
    expect(first).toContain('OVERVIEW');
  });

  it('registers only tabs that exist: the Room, and never the workspace\'s own first tab', () => {
    // the Room comes first; other packages append their own tab when it works, each id once
    expect(PROJECT_TABS[0]?.id).toBe('room');
    expect(new Set(PROJECT_TABS.map((t) => t.id)).size).toBe(PROJECT_TABS.length);
    for (const t of PROJECT_TABS) expect(t.id).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
    expect(PROJECT_TABS.some((t) => t.id === 'project')).toBe(false);
  });

  it('who is connected comes from the members; none says so in words', () => {
    expect(presentPeople(detail).named.map((n) => n.label)).toEqual(['You', 'Ada Lovelace', 'Grace Hopper']);
    expect(presentPeople({ ...detail, people: [person(ME, 'Robin', true), person(ADA, 'Ada', false, 'disconnected')] } as CollabProjectDetail).none).toBe('No one else connected');
    expect(presentPeople({ ...detail, people: null, devices: [{ deviceId: DEV2, personId: ADA, connection: 'connected', route: 'direct', thisDevice: false, seenAt: 1 }] } as CollabProjectDetail).none).toBe('1 other device connected');
  });
});
