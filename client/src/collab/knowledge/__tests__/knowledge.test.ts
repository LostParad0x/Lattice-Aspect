import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Package P1's knowledge and decisions tabs, with the routes stood in at the request boundary (client/src/api.ts request
 * and approvalToken): what each change sends (the approval token, the revision or version it was made against, a
 * contribution's source carrying nothing that links back), how refusals read (a stale edit keeps the current value), and
 * what each view shows (marks, citations, uncertainty, policy, untrusted text as text). Node, no DOM: views render as
 * markup (the repository has no jsdom).
 */
const h = vi.hoisted(() => ({ calls: [] as Array<{ method: string; url: string; body: unknown; headers?: Record<string, string> }>, answers: [] as Array<(c: { method: string; url: string; body: unknown }) => unknown> }));
vi.mock('../../../api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../api');
  return {
    ...actual,
    approvalToken: async () => 'tok-1',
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
import { knowledgeApi } from '../api';
import { ProjectBanners, Marked, durabilityWords, meOf, readRefusal, refusalOf } from '../common';
import { scopesOf } from '../data';
import { ConflictBox, DraftDetail, InstructionsCard, ItemDetail, ItemList, SearchResults } from '../KnowledgeTab';
import { DecisionDetail, DecisionList } from '../DecisionsTab';
import { CONFIDENCE_LABEL, CONTRIBUTE_ABOUT, CONTRIBUTE_KINDS, DECISION_CHANGE_LABEL, DECISION_STATUS_LABEL, DRAFT_STATUS_LABEL, ITEM_KIND_LABEL, REF_TYPE_LABEL, STALE_WORDS, VOCABULARIES, contributeBody, contributeProblems, documentOffset, itemMarks, sourceWords, type ContributeForm } from '../words';
import { KNOWLEDGE_TABS } from '..';
import { ADA, DEV, ME, PROJECT, decision, detail, docItem, draft, instructions, item, me, result, rid } from './fixtures';

const reply = (v: unknown) => () => v;
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const noop = () => undefined;
const SCOPES = [{ id: 'project', label: 'The whole project', restricted: false }, { id: 'design', label: 'Design (restricted)', restricted: true }];
const form = (o: Partial<ContributeForm> = {}): ContributeForm => ({ kind: 'note', scopeId: 'project', title: 'A title', text: 'Some text', url: '', conversationId: '', messageIds: [], tags: '', ...o });

beforeEach(() => { h.calls.length = 0; h.answers.length = 0; });
afterEach(() => { expect(h.answers.length, 'every stand-in answer was used').toBe(0); });

describe('every word table covers its whole vocabulary', () => {
  it('item kinds, stale reasons, confidences, draft and decision states, history changes, reference types', () => {
    expect(Object.keys(ITEM_KIND_LABEL).sort()).toEqual([...VOCABULARIES.ITEM_KINDS].sort());
    expect(Object.keys(STALE_WORDS).sort()).toEqual([...VOCABULARIES.STALE_REASONS].sort());
    expect(Object.keys(CONFIDENCE_LABEL).sort()).toEqual([...VOCABULARIES.CONFIDENCES].sort());
    expect(Object.keys(DRAFT_STATUS_LABEL).sort()).toEqual([...VOCABULARIES.DRAFT_STATUSES].sort());
    expect(Object.keys(DECISION_STATUS_LABEL).sort()).toEqual([...VOCABULARIES.DECISION_STATUSES].sort());
    expect(Object.keys(DECISION_CHANGE_LABEL).sort()).toEqual([...VOCABULARIES.DECISION_CHANGES].sort());
    expect(Object.keys(REF_TYPE_LABEL).sort()).toEqual([...VOCABULARIES.KNOWLEDGE_REF_TYPES].sort());
    for (const k of CONTRIBUTE_KINDS) expect(CONTRIBUTE_ABOUT[k]).toMatch(/copied|cited/);
    // a pending draft and a proposed decision never read as accepted
    expect(DRAFT_STATUS_LABEL.draft).toMatch(/not accepted/);
    expect(DECISION_STATUS_LABEL.proposed).toMatch(/not accepted/);
    expect(durabilityWords('sent').label).not.toMatch(/accepted by/i);
    expect(durabilityWords('accepted')).toEqual({ label: 'Accepted by the host', tone: 'ok' });
  });

  it('the registry entries the shell takes: id, label and a component taking the project id', () => {
    expect(KNOWLEDGE_TABS.map((t) => [t.id, t.label])).toEqual([['knowledge', 'Knowledge'], ['decisions', 'Decisions']]);
    for (const t of KNOWLEDGE_TABS) expect(typeof t.component).toBe('function');
  });
});

describe('contributing: checked as typed, said to be copied in, carrying nothing that links back', () => {
  it('a note says it is copied in and shared, and its source is the bare note kind', () => {
    expect(CONTRIBUTE_ABOUT.note).toMatch(/copied into the shared project/);
    expect(CONTRIBUTE_ABOUT.note).toMatch(/not a file and not your notes folder/);
    expect(contributeProblems(form())).toEqual([]);
    const b = contributeBody(form({ tags: 'release  qa, release' }), 'key-12345678');
    expect(b).toEqual({ scopeId: 'project', title: 'A title', tags: ['release', 'qa'], requestKey: 'key-12345678', text: 'Some text', source: { kind: 'note' } });
  });

  it('refuses what the host would: no title, no text, an address with user details, a segment with no message, too many tags, control characters', () => {
    expect(contributeProblems(form({ title: ' ' }))).toContain('Give it a title.');
    expect(contributeProblems(form({ text: '' }))).toContain('Write or paste the text to share.');
    expect(contributeProblems(form({ kind: 'reference', url: 'https://user:pw@example.com/x' })).join(' ')).toMatch(/no user name or password/);
    expect(contributeProblems(form({ kind: 'reference', url: 'javascript:alert(1)' })).join(' ')).toMatch(/http or https/);
    expect(contributeProblems(form({ kind: 'reference', url: 'https://example.com/spec' }))).toEqual([]);
    expect(contributeProblems(form({ kind: 'conversation', conversationId: 'main' }))).toContain('Name at least one message of the conversation.');
    expect(contributeProblems(form({ tags: 'a b c d e f g h i' })).join(' ')).toMatch(/At most 8 tags/);
    expect(contributeProblems(form({ text: 'bad\u0007bell' })).join(' ')).toMatch(/control characters/);
  });

  it('a conversation segment names its messages once; a reference keeps the address and its note', () => {
    expect(contributeBody(form({ kind: 'conversation', conversationId: 'main', messageIds: [rid(1), rid(1), rid(2)] }), 'key-12345678').source).toEqual({ kind: 'conversation', conversationId: 'main', messageIds: [rid(1), rid(2)] });
    expect(contributeBody(form({ kind: 'reference', url: ' https://example.com/spec ', text: 'The spec' }), 'key-12345678').source).toEqual({ kind: 'reference', url: 'https://example.com/spec', note: 'The spec' });
  });

  it('package W1: a part of a shared document names only the document and the range (or the whole text), never its words', async () => {
    const DOC = `doc_${'c'.repeat(32)}`;
    expect(CONTRIBUTE_KINDS).toContain('document');
    expect(CONTRIBUTE_ABOUT.document).toMatch(/copied in/);
    expect(contributeProblems(form({ kind: 'document', text: '' }))).toContain('Choose the shared document.');
    expect(contributeProblems(form({ kind: 'document', text: '', docId: DOC, range: { from: 4, to: 4 } })).join(' ')).toMatch(/Select some/);
    expect(contributeProblems(form({ kind: 'document', text: '', docId: DOC, range: null }))).toEqual([]);
    const part = contributeBody(form({ kind: 'document', text: 'typed text is not sent', docId: DOC, range: { from: 2, to: 9 } }), 'key-12345678');
    expect(part).toEqual({ scopeId: 'project', title: 'A title', tags: [], requestKey: 'key-12345678', source: { kind: 'document', docId: DOC, range: { from: 2, to: 9 } } });
    expect(part).not.toHaveProperty('text');
    expect(contributeBody(form({ kind: 'document', docId: DOC, range: null }), 'key-12345678').source).toEqual({ kind: 'document', docId: DOC, range: null });
    // a text area counts a line end as one character; the range is in the document's own positions
    expect(documentOffset('a\r\nbc', 2)).toBe(3);
    expect(documentOffset('a\r\nbc', 4)).toBe(5);
    expect(documentOffset('plain', 3)).toBe(3);
    h.answers.push(reply({ docs: [] }), reply({ text: 'x', hash: 'a'.repeat(64) }));
    await knowledgeApi.documents(PROJECT);
    await knowledgeApi.documentText(PROJECT, DOC);
    expect(h.calls.map((c) => [c.method, c.url])).toEqual([['GET', `/api/collab/projects/${PROJECT}/docs`], ['GET', `/api/collab/projects/${PROJECT}/docs/${DOC}/text`]]);
  });
});

describe('what each change sends', () => {
  it('a contribution carries the approval token and the body; a read needs none', async () => {
    h.answers.push(reply({ ok: true, itemId: rid(3), commandKey: 'k', durability: 'sent', code: null }), reply({ items: [], next: null }));
    await knowledgeApi.contribute(PROJECT, contributeBody(form(), 'key-12345678'));
    await knowledgeApi.items(PROJECT, { limit: 100 });
    expect(h.calls[0]).toMatchObject({ method: 'POST', url: `/api/collab/projects/${PROJECT}/knowledge/items`, headers: { 'x-agentic-os-approval': 'tok-1' } });
    expect((h.calls[0]!.body as { source: unknown }).source).toEqual({ kind: 'note' });
    expect(h.calls[1]).toMatchObject({ method: 'GET', url: `/api/collab/projects/${PROJECT}/knowledge/items?limit=100` });
    expect(h.calls[1]!.headers).toBeUndefined();
  });

  it('a revision names the revision read; instructions name the version read; ids are encoded in the path', async () => {
    h.answers.push(reply({ ok: true, commandKey: 'k', durability: 'accepted', code: null, current: null }), reply({ ok: true, commandKey: 'k', durability: 'accepted', code: null, current: null }));
    await knowledgeApi.revise(PROJECT, rid(1), { expectedRevision: 3, title: 'New', requestKey: 'key-12345678' });
    await knowledgeApi.setInstructions(PROJECT, { scopeId: 'project', text: 'x', note: '', expectedVersion: 2, requestKey: 'key-87654321' });
    expect(h.calls[0]!.url).toBe(`/api/collab/projects/${PROJECT}/knowledge/items/${encodeURIComponent(rid(1))}/revise`);
    expect(h.calls[0]!.body).toEqual({ expectedRevision: 3, title: 'New', requestKey: 'key-12345678' });
    expect(h.calls[1]!.body).toMatchObject({ expectedVersion: 2, scopeId: 'project' });
  });

  it('search asks with the options as the route reads them', async () => {
    h.answers.push(reply({ results: [], history: 'complete' }));
    await knowledgeApi.search(PROJECT, 'smoke test & map', { drafts: true, superseded: false, limit: 50 });
    expect(h.calls[0]!.url).toBe(`/api/collab/projects/${PROJECT}/knowledge/search?q=smoke%20test%20%26%20map&drafts=1&superseded=0&limit=50`);
  });

  it('a decision link names its refs and whether it is added or taken away', async () => {
    h.answers.push(reply({ ok: true, commandKey: 'k', durability: 'accepted', code: null, current: null }));
    await knowledgeApi.link(PROJECT, rid(9), [{ type: 'task', id: rid(20) }], false, 'key-12345678');
    expect(h.calls[0]!.body).toEqual({ refs: [{ type: 'task', id: rid(20) }], on: false, requestKey: 'key-12345678' });
  });
});

describe('refusals in words', () => {
  it('a stale edit keeps the record as it is now; the engine off, not open and offline each say what to do', () => {
    const now = item({ title: 'Changed by Ada', revision: 4 });
    const r = refusalOf(new ApiError('It changed since you read it; here it is as it is now.', 409, 'CONFLICT', undefined, { current: now }));
    expect(r.title).toBe('It changed since you read it');
    expect(r.current).toEqual(now);
    expect(r.next).toMatch(/make your change again/);
    expect(refusalOf(new ApiError('The Shared projects engine is not running.', 503, 'ENGINE_NOT_RUNNING')).next).toMatch(/Diagnostics/);
    expect(refusalOf(new TypeError('Failed to fetch')).title).toBe('Not connected to Lattice Aspect');
    expect(readRefusal('The Shared projects engine is not running. Lattice Aspect starts it…')?.code).toBe('ENGINE_NOT_RUNNING');
    expect(readRefusal('That shared project is not open in this engine.')?.code).toBe('NOT_OPEN');
    expect(readRefusal(undefined)).toBeNull();
  });

  it('a conflict box shows the value now and offers to redo the change on top of it', () => {
    const out = html(createElement(ConflictBox, { what: 'item', current: 'Changed by Ada', onRedo: noop }));
    expect(out).toContain('role="alert"');
    expect(out).toContain('Changed by Ada');
    expect(out).toContain('Make my change on top of this');
    expect(out).toContain('What you wrote is kept in the form');
  });
});

describe('who this person is, and the states above every tab', () => {
  it('disconnected from the host, not open here, and history that starts at this PC’s first catch-up', () => {
    expect(meOf(detail({ state: 'reconnecting' })).disconnected).toBe(true);
    expect(meOf(detail({ state: 'connected' })).disconnected).toBe(false);
    expect(meOf(detail({ thisDeviceHosts: true, state: 'hosting' })).disconnected).toBe(false);
    expect(meOf(detail({ open: false })).closed).toBe(true);
    expect(html(createElement(ProjectBanners, { me: me({ state: 'waiting-for-host' }) }))).toMatch(/Not connected to the host just now.*marked as waiting/);
    expect(html(createElement(ProjectBanners, { me: me({ open: false }) }))).toMatch(/not open on this PC/);
    expect(html(createElement(ProjectBanners, { me: me(), partial: true }))).toMatch(/earlier records are with the host/);
    expect(html(createElement(ProjectBanners, { me: me() }))).toBe('');
  });

  it('roles decide what is offered; the people map names actors', () => {
    const m = me();
    expect(m.role).toBe('contributor');
    expect(m.personId).toBe(ME);
    expect(m.can('edit')).toBe(true);
    expect(me({ memberRole: 'viewer' }).can('discuss')).toBe(false);
    expect(m.people.get(ADA)?.label).toBe('Ada');
  });

  it('scopes come from the room’s conversations, the whole project first', () => {
    expect(scopesOf({ conversations: [{ scopeId: 'design', title: 'Design', restricted: true }, { scopeId: 'project', title: 'Main', restricted: false }] })).toEqual([
      { id: 'project', label: 'The whole project', restricted: false }, { id: 'design', label: 'Design (restricted)', restricted: true },
    ]);
    expect(scopesOf(undefined)).toEqual([{ id: 'project', label: 'The whole project', restricted: false }]);
  });
});

describe('the knowledge set', () => {
  it('an empty set says what belongs in it; items show kind, contributor, scope and their marks in words', () => {
    expect(html(createElement(ItemList, { items: [], people: me().people, scopes: SCOPES, selected: null, onSelect: noop, empty: true }))).toContain('Nothing in the knowledge set yet');
    const out = html(createElement(ItemList, { items: [item(), docItem({ stale: 'source-changed', superseded: rid(10), scopeId: 'design' })], people: me().people, scopes: SCOPES, selected: rid(2), onSelect: noop, empty: false }));
    expect(out).toContain('A note');
    expect(out).toContain('From a shared document');
    expect(out).toContain('Its source changed after it was taken');
    expect(out).toContain('Cites a decision that was superseded');
    expect(out).toContain('Design (restricted)');
    expect(out).toContain('aria-current="true"');
    expect(itemMarks({ stale: null, superseded: null, status: 'withdrawn' })).toEqual([{ label: 'Withdrawn', tone: 'idle' }]);
  });

  it('an item shows its source, citation with revision, contributor, scope and versions; revise and withdraw only for its contributor or an owner', () => {
    const mine = html(createElement(ItemDetail, { projectId: PROJECT, item: docItem({ stale: 'source-changed' }), versions: [{ title: 'Map export rules', text: 'old', at: 1, revision: 1, by: { personId: ME, deviceId: DEV, agent: null } }], me: me(), scopes: SCOPES }));
    expect(mine).toContain('Shared document');
    expect(mine).toContain('characters 10 to 220');
    expect(mine).toContain('revision <code>ffffffffffff…</code>');
    expect(mine).toContain('Sam');
    expect(mine).toContain('The whole project');
    expect(mine).toContain('Revise…');
    expect(mine).toContain('Take again from the document');
    expect(mine).toContain('Withdraw');
    expect(mine).toContain('r1');
    const theirs = html(createElement(ItemDetail, { projectId: PROJECT, item: item({ contributor: { personId: ADA, deviceId: DEV, agent: null } }), versions: [], me: me(), scopes: SCOPES }));
    expect(theirs).not.toContain('Revise…');
    expect(theirs).toContain('This is its first version.');
    const withdrawn = html(createElement(ItemDetail, { projectId: PROJECT, item: item({ status: 'withdrawn', text: '' }), versions: null, me: me(), scopes: SCOPES }));
    expect(withdrawn).toContain('This item was withdrawn');
    expect(withdrawn).not.toContain('Revise…');
  });

  it('a reference is shown as text, never a link', () => {
    expect(sourceWords({ kind: 'reference', url: 'https://example.com/spec', note: '' })).toBe('Reference: https://example.com/spec');
    const out = html(createElement(ItemDetail, { projectId: PROJECT, item: item({ kind: 'reference', source: { kind: 'reference', url: 'https://example.com/spec', note: 'x' } }), versions: [], me: me(), scopes: SCOPES }));
    expect(out).not.toContain('href=');
    expect(out).toContain('never fetched');
  });
});

describe('search, drafts, instructions and decisions', () => {
  it('a passage is cited, its matched words marked, and its text never interpreted', () => {
    const out = html(createElement(SearchResults, { results: [result(), result({ passageId: 'p2', kind: 'draft', draft: true, title: 'Tuesday', uncertainty: 'Unsure of the time', confidence: 'low' })], history: 'partial', people: me().people, scopes: SCOPES, query: 'smoke' }));
    expect(out).toContain('<mark>smoke</mark>');
    expect(out).not.toContain('<script>');
    expect(out).toContain('&lt;script&gt;');
    expect(out).toContain('Cited: A note by Sam');
    expect(out).toContain('Draft: not accepted');
    expect(out).toContain('What its drafter is unsure of:</b> Unsure of the time');
    expect(out).toContain('Records from before this PC first caught up are not searched here.');
    expect(html(createElement(Marked, { text: 'no marks [] here' }))).not.toContain('<mark>');
  });

  it('a draft keeps its uncertainty and sources; accept is offered only under the room’s policy', () => {
    const asContributor = html(createElement(DraftDetail, { projectId: PROJECT, draft: draft(), me: me(), scopes: SCOPES, mayAccept: false }));
    expect(asContributor).toContain('Draft: not accepted');
    expect(asContributor).toContain('Not sure whether Ada agreed');
    expect(asContributor).toContain('Changed since');
    expect(asContributor).toContain('Agent <code>builder-1</code>');
    expect(asContributor).not.toContain('>Accept<');
    expect(asContributor).toContain('cannot accept drafts');
    const asOwner = html(createElement(DraftDetail, { projectId: PROJECT, draft: draft(), me: me({ memberRole: 'owner' }), scopes: SCOPES, mayAccept: true }));
    expect(asOwner).toContain('>Accept<');
    const accepted = html(createElement(DraftDetail, { projectId: PROJECT, draft: draft({ status: 'accepted', decidedBy: ADA, decidedAt: 5, uncertainty: '' }), me: me(), scopes: SCOPES, mayAccept: true }));
    expect(accepted).toContain('Accepted by');
    expect(accepted).toContain('not unsure of anything');
    expect(accepted).not.toContain('>Accept<');
  });

  it('instructions show their version and who set it; editing is offered to an owner or maintainer only', () => {
    const view = html(createElement(InstructionsCard, { projectId: PROJECT, record: instructions(), me: me(), label: 'The whole project', may: false }));
    expect(view).toContain('Version 2');
    expect(view).toContain('Ada');
    expect(view).toContain('Never run a formatter.');
    expect(view).toContain('Earlier versions (1)');
    expect(view).not.toContain('Edit…');
    expect(html(createElement(InstructionsCard, { projectId: PROJECT, record: instructions(), me: me({ memberRole: 'maintainer' }), label: 'x', may: true }))).toContain('Edit…');
    expect(html(createElement(InstructionsCard, { projectId: PROJECT, record: { scopeId: 'design', current: null, versions: [] }, me: me(), label: 'Design', may: true }))).toContain('Set instructions…');
  });

  it('the decision log: a superseded decision is marked, never rewritten, with its links, cited-by and history', () => {
    const titles = new Map([[`task:${rid(20)}`, 'Move the export job'], [`item:${rid(1)}`, 'Release checklist'], [`decision:${rid(10)}`, 'Map exports run hourly.']]);
    const out = html(createElement(DecisionDetail, { projectId: PROJECT, decision: decision(), all: [decision(), decision({ decisionId: rid(10), statement: 'Map exports run hourly.', status: 'accepted', supersededBy: null, supersedes: [rid(9)] })], me: me(), scopeText: 'The whole project', onOpen: noop, titles }));
    expect(out).toContain('Map exports run nightly.');
    expect(out).toContain('Superseded by');
    expect(out).toContain('Map exports run hourly.');
    expect(out).toContain('kept as it was');
    expect(out).toContain('Move the export job');
    expect(out).toContain('from its proposal');
    expect(out).toContain('linked later');
    expect(out).toContain('Unlink Release checklist');
    expect(out).toContain('Cited by');
    expect(out.indexOf('Proposed</b>')).toBeLessThan(out.indexOf('Superseded</b>'));
    expect(out).toContain('by the hourly decision');
    const list = html(createElement(DecisionList, { decisions: [decision()], people: me(), selected: null, onSelect: noop, empty: false }));
    expect(list).toContain('Superseded');
    expect(list).toContain('cited by 1');
  });
});
