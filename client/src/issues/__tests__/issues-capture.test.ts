import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IssueCreateInput, IssueDetail } from '@shared/issues';
import { ApiError } from '../../api';
import { filedIssueTarget } from '../../panels/IssuesPanel';
import { CaptureView, type CaptureViewProps } from '../QuickCapture';
import { draftNow, editDraft, flushDrafts, forgetMemory, listDraftIds, loadDraft, messageSource, newDraft, runningBuild, saveState, setDraftDeps, submitDraft, type DraftPort } from '../drafts';

/**
 * Quick capture and retry (assignment section 12; docs/issues/notes/B1.md "Tests"): a draft survives a closed panel, a
 * reload and a failed request; one request key per draft, so a create that timed out and is tried again sends the same key
 * and payload (the service replays the first result: one issue); what was typed after an uncertain try is applied to the
 * issue that try made; an outright refusal lets the next try send the fields as they are now; the message excerpt and the
 * task link are added once each, with their own key or as an idempotent link.
 */

const stored = new Map<string, string>();
const port: DraftPort = {
  get: async (k) => stored.get(k),
  put: async (k, t) => { stored.set(k, t); },
  remove: async (k) => { stored.delete(k); },
  list: async () => [...stored.keys()],
};
type Call = { op: string; args: unknown[] };
let calls: Call[] = [];
const detail = (revision: number, key = 'AOS-7'): IssueDetail => ({ issue: { id: 'iss_one', projectId: 'agentic-os', revision }, key } as unknown as IssueDetail);
/** A stand-in client: each operation answers from a queue of outcomes (an error, or a value). */
function api(plan: Partial<Record<'create' | 'update' | 'evidenceText' | 'link' | 'upload', Array<unknown>>>) {
  const next = (op: string) => { const q = plan[op as keyof typeof plan] ?? []; const v = q.length ? q.shift() : undefined; if (v instanceof Error) throw v; return v; };
  return {
    create: async (input: IssueCreateInput) => { calls.push({ op: 'create', args: [structuredClone(input)] }); return next('create') ?? { detail: detail(1), replayed: false }; },
    update: async (...args: unknown[]) => { calls.push({ op: 'update', args }); return next('update') ?? detail(2); },
    evidenceText: async (...args: unknown[]) => { calls.push({ op: 'evidenceText', args }); return next('evidenceText') ?? { evidence: {}, revision: 3, replayed: false }; },
    link: async (...args: unknown[]) => { calls.push({ op: 'link', args }); return next('link') ?? detail(4); },
    upload: (...args: unknown[]) => { calls.push({ op: 'upload', args }); return { done: Promise.resolve(next('upload') ?? { evidence: {}, revision: 5, replayed: false }), abort: () => undefined }; },
  } as never;
}
const timeout = () => new ApiError('The service did not answer in time.', 0);

beforeEach(() => { stored.clear(); calls = []; forgetMemory(); });
afterEach(() => forgetMemory());

describe('a draft', () => {
  it('restores the filed issue, but keeps the draft throughout an incomplete filing', async () => {
    setDraftDeps({ port, api: api({}) });
    const d = newDraft({ projectId: 'agentic-os', title: 'Return to the saved issue' });
    expect(filedIssueTarget(d)).toBeUndefined();
    const saved = await submitDraft(d.id);
    expect(filedIssueTarget({ ...saved!, state: 'failed' })).toBeUndefined();
    expect(filedIssueTarget({ ...saved!, state: 'saving' })).toBeUndefined();
    const next = { capture: d.id, view: 'board', ...filedIssueTarget(saved) };
    await flushDrafts();
    forgetMemory();
    expect(await loadDraft(d.id)).toBeUndefined();
    expect(JSON.parse(JSON.stringify(next))).toEqual({ issueProject: 'agentic-os', issueId: 'iss_one', key: 'AOS-7', view: 'board' });
  });

  it('is kept as it is typed, and comes back after a reload (memory gone) with the same request key', async () => {
    setDraftDeps({ port, api: api({}) });
    const d = newDraft({ projectId: 'agentic-os' });
    editDraft(d.id, { title: 'The board forgets its filter', type: 'bug', priority: 'high', description: 'After a restart.' });
    await flushDrafts();
    expect([...stored.keys()]).toEqual([`issue:${d.id}`]);
    forgetMemory();
    expect(draftNow(d.id)).toBeUndefined();
    const back = await loadDraft(d.id);
    expect(back).toMatchObject({ id: d.id, key: d.key, evidenceKey: d.evidenceKey, fields: { projectId: 'agentic-os', title: 'The board forgets its filter', type: 'bug', priority: 'high', description: 'After a restart.' }, state: 'editing' });
    expect(await listDraftIds()).toEqual([d.id]);
  });

  it('a timeout and a retry send one key and the same payload: the service replays the first result, one issue', async () => {
    setDraftDeps({ port, api: api({ create: [timeout(), { detail: detail(1), replayed: true }] }) });
    const d = newDraft({ projectId: 'agentic-os' });
    editDraft(d.id, { title: 'Upload stalls at 99%' });
    const failed = await submitDraft(d.id);
    expect(failed?.state).toBe('failed');
    expect(saveState(failed!)).toMatchObject({ tone: 'bad' });
    expect(saveState(failed!).text).toContain('The draft is kept');
    // the failed draft is still kept by the service, with what was sent
    const kept = JSON.parse(stored.get(`issue:${d.id}`)!);
    expect(kept.sent).toMatchObject({ idempotencyKey: d.key, title: 'Upload stalls at 99%' });
    const done = await submitDraft(d.id);
    expect(done?.state).toBe('saved');
    expect(saveState(done!)).toEqual({ tone: 'ok', text: 'Saved as AOS-7' });
    const creates = calls.filter((c) => c.op === 'create').map((c) => c.args[0] as IssueCreateInput);
    expect(creates).toHaveLength(2);
    expect(creates[0]!.idempotencyKey).toBe(d.key);
    expect(creates[1]).toEqual(creates[0]);
    // filed: the service's copy is gone
    expect(stored.size).toBe(0);
  });

  it('the page closing while it saved: the reloaded draft says so, and its retry sends the same key', async () => {
    setDraftDeps({ port, api: api({ create: [timeout()] }) });
    const d = newDraft({ projectId: 'agentic-os' });
    editDraft(d.id, { title: 'Crash on paste' });
    await submitDraft(d.id);
    forgetMemory();
    const back = await loadDraft(d.id);
    expect(back?.state).toBe('failed');
    setDraftDeps({ api: api({}) });
    await submitDraft(d.id);
    const creates = calls.filter((c) => c.op === 'create').map((c) => c.args[0] as IssueCreateInput);
    expect(creates.map((c) => c.idempotencyKey)).toEqual([d.key, d.key]);
    expect(draftNow(d.id)?.state).toBe('saved');
  });

  it('typed after an uncertain try: the retry sends what was sent, then applies the new text to that issue', async () => {
    setDraftDeps({ port, api: api({ create: [timeout()] }) });
    const d = newDraft({ projectId: 'agentic-os' });
    editDraft(d.id, { title: 'First words' });
    await submitDraft(d.id);
    editDraft(d.id, { title: 'Better words', priority: 'urgent' });
    await submitDraft(d.id);
    const creates = calls.filter((c) => c.op === 'create').map((c) => c.args[0] as IssueCreateInput);
    expect(creates.map((c) => c.title)).toEqual(['First words', 'First words']);
    const update = calls.find((c) => c.op === 'update')!;
    expect(update.args.slice(0, 2)).toEqual(['agentic-os', 'iss_one']);
    expect(update.args[2]).toEqual({ expectedRevision: 1, title: 'Better words', priority: 'urgent' });
  });

  it('an outright refusal changes nothing and frees the key: the next try sends the fields as they are now, same key', async () => {
    setDraftDeps({ port, api: api({ create: [new ApiError('Give the issue a title.', 400, 'BAD_REQUEST')] }) });
    const d = newDraft({ projectId: 'agentic-os' });
    editDraft(d.id, { title: 'x' });
    await submitDraft(d.id);
    editDraft(d.id, { title: 'A real title' });
    await submitDraft(d.id);
    const creates = calls.filter((c) => c.op === 'create').map((c) => c.args[0] as IssueCreateInput);
    expect(creates.map((c) => [c.idempotencyKey, c.title])).toEqual([[d.key, 'x'], [d.key, 'A real title']]);
    expect(calls.some((c) => c.op === 'update')).toBe(false);
  });

  it('only a title and a project are needed; without them nothing is sent', async () => {
    setDraftDeps({ port, api: api({}) });
    const d = newDraft({});
    editDraft(d.id, { title: 'No project yet' });
    const r = await submitDraft(d.id);
    expect(r).toMatchObject({ state: 'failed', error: 'Choose a project.' });
    expect(calls).toEqual([]);
  });
});

describe('what a draft brings along', () => {
  it('a message: the selected words become evidence once, with the message reference, and a failed step is retried alone', async () => {
    setDraftDeps({ port, api: api({ evidenceText: [timeout()] }) });
    const src = messageSource({ conversationKind: 'managed', conversationId: 'a'.repeat(32), seq: 14, label: 'Builder', who: 'Codex', text: 'Long reply…\nTypeError: x is undefined\nmore', selected: 'TypeError: x is undefined' });
    const d = newDraft({ projectId: 'agentic-os', source: src });
    editDraft(d.id, { title: 'TypeError in the builder' });
    const first = await submitDraft(d.id);
    expect(first).toMatchObject({ state: 'failed', created: { key: 'AOS-7' } });
    expect(saveState(first!).text).toContain('Filed as AOS-7, but not all of it');
    await submitDraft(d.id);
    expect(calls.filter((c) => c.op === 'create')).toHaveLength(1);
    const create = calls.find((c) => c.op === 'create')!.args[0] as IssueCreateInput;
    expect(create.conversation).toEqual({ kind: 'managed', id: 'a'.repeat(32), seq: 14 });
    const ev = calls.filter((c) => c.op === 'evidenceText');
    expect(ev).toHaveLength(2);
    expect(ev[0]!.args[2]).toEqual(ev[1]!.args[2]);
    expect(ev[0]!.args[2]).toMatchObject({ idempotencyKey: d.evidenceKey, kind: 'message-excerpt', text: 'TypeError: x is undefined', message: { conversationKind: 'managed', id: 'a'.repeat(32), seq: 14 } });
    expect(draftNow(d.id)?.state).toBe('saved');
  });

  it('a task: linked after the create, against the revision the create returned', async () => {
    setDraftDeps({ port, api: api({}) });
    const d = newDraft({ projectId: 'agentic-os', source: { kind: 'task', teamId: 'b'.repeat(32), taskId: 't0000abcd', number: 3, title: 'Wire the board', teamName: 'Builders' } });
    editDraft(d.id, { title: 'Board drops cards' });
    await submitDraft(d.id);
    expect(calls.map((c) => c.op)).toEqual(['create', 'link']);
    expect(calls[1]!.args[2]).toEqual({ kind: 'task', expectedRevision: 1, teamId: 'b'.repeat(32), taskId: 't0000abcd' });
    expect((calls[0]!.args[0] as IssueCreateInput).description).toContain('Filed from T3 “Wire the board” in Builders.');
  });
});

describe('the capture form', () => {
  const props = (over: Partial<CaptureViewProps> = {}): CaptureViewProps => ({ draft: newDraft({ projectId: 'agentic-os' }), projects: [{ id: 'agentic-os', name: 'Lattice Aspect', prefix: 'AOS' }], onEdit: () => undefined, onFiles: () => undefined, onRemoveFile: () => undefined, onSubmit: () => undefined, onDiscard: () => undefined, onOpen: () => undefined, onBack: () => undefined, onAnother: () => undefined, ...over });
  it('is title first, says what is imported from a message, and says the save state', () => {
    setDraftDeps({ port, api: api({}) });
    const src = messageSource({ conversationKind: 'room', conversationId: 'c'.repeat(32), seq: 9, label: 'Builders’ conversation', who: '@reviewer', text: 'The whole message here' });
    const html = renderToStaticMarkup(createElement(CaptureView, props({ draft: newDraft({ projectId: 'agentic-os', source: src }) })));
    expect(html.indexOf('Title')).toBeLessThan(html.indexOf('Project'));
    for (const t of ['File an issue', 'Lattice Aspect (AOS)', 'From message #9 by @reviewer', 'The whole message here', 'The whole message', 'is imported, kept as evidence text with a reference to the message', 'Draft kept as you type', 'Filing an issue starts nothing']) expect(html, t).toContain(t);
  });
  it('starts the affected build as the running app, and keeps what the person makes of it', async () => {
    setDraftDeps({ port, api: api({}) });
    const d = newDraft({ projectId: 'agentic-os', title: 'It froze' }, runningBuild('1.0.0-beta.99'));
    expect(renderToStaticMarkup(createElement(CaptureView, props({ draft: d })))).toContain('value="Lattice Aspect 1.0.0-beta.99"');
    editDraft(d.id, { buildLabel: '' });
    await submitDraft(d.id);
    expect((calls.find((c) => c.op === 'create')!.args[0] as IssueCreateInput).affected).toBeUndefined();
    expect(runningBuild('')).toBe('');
  });
  it('a failed save offers Try again; a saved one offers to open it', () => {
    setDraftDeps({ port, api: api({}) });
    const d = newDraft({ projectId: 'agentic-os' });
    const failed = renderToStaticMarkup(createElement(CaptureView, props({ draft: { ...d, state: 'failed', error: 'The service did not answer in time.' } })));
    expect(failed).toContain('Try again');
    expect(failed).toContain('Not saved: The service did not answer in time. The draft is kept.');
    const saved = renderToStaticMarkup(createElement(CaptureView, props({ draft: { ...d, state: 'saved', created: { projectId: 'agentic-os', issueId: 'iss_one', key: 'AOS-7', revision: 1 } } })));
    expect(saved).toContain('Open AOS-7');
    expect(saved).toContain('Saved as AOS-7');
  });
});
