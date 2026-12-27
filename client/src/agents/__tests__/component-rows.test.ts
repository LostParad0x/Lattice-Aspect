import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedEvent } from '@shared/unified';
import { continueRows, isComponentRow, managedRows, rowState, shownRows, stepLabel, type ComponentRowItem } from '../steps';
import { managedApi } from '../managed-api';

/**
 * Interactive components in the transcript (2026-11-25, docs/COMPONENTS.md): a pointer event becomes one row per component,
 * where its first pointer arrived, keyed c:<id>; later revisions add no row; everything else is folded as before. And the
 * page's three calls to the component routes, typed from @shared/components.
 */
let seq = 0;
const ev = (kind: ManagedEvent['kind'], text: string, extra: Partial<ManagedEvent> = {}): ManagedEvent => ({ seq: ++seq, id: `e${seq}`, sessionId: 's', generation: 'g', kind, text, observedAt: '2026-11-25T10:00:00Z', ...extra });
it('splits streamed text at a database restore boundary within a turn', () => {
  const rows = managedRows([ev('text', 'Before', { actionId: 'a' }), ev('text', 'Outside', { actionId: 'a', outsideRestore: true }), ev('text', ' copy', { actionId: 'a', outsideRestore: true })], true);
  expect(rows).toHaveLength(2);
  expect(rows[0]).not.toHaveProperty('outsideRestore');
  expect(rows[1]).toMatchObject({ text: 'Outside copy', outsideRestore: true });
});

const A = '0b5e7f1c-1111-4222-8333-444455556666', B = '9a8b7c6d-aaaa-4bbb-8ccc-ddddeeeeffff';
const pointer = (id: string, rev: number, state: 'open' | 'answered' = 'open', extra: Partial<ManagedEvent> = {}) => ev('state', '', { sourceId: `aos-component:${id}:${rev}`, detail: { aosComponent: { id, rev, type: 'question', state } }, ...extra });
const shape = (rows: ReturnType<typeof managedRows>) => rows.map((r) => ('steps' in r ? 'steps' : isComponentRow(r) ? r.key : `${r.kind}:${r.text}`));

describe('component rows (2026-11-25)', () => {
  it('folds a component into one row, keyed by its id, where its first pointer arrived', () => {
    const rows = managedRows([ev('user', 'Plan the cache', { actionId: 'a1' }), ev('text', 'Which way?', { actionId: 'a1' }), pointer(A, 1, 'open', { actionId: 'a1' }), ev('text', 'Asked.', { actionId: 'a1' })], true);
    expect(shape(rows)).toEqual(['user:Plan the cache', 'text:Which way?', `c:${A}`, 'text:Asked.']);
    const row = rows[2] as ComponentRowItem;
    expect(row.component).toBe(A);
    expect(isComponentRow(rows[1]!)).toBe(false);
  });

  it('adds no row for a later revision, wherever its pointer lands, and keeps the first row’s place and key', () => {
    const events = [pointer(A, 1), ev('text', 'Waiting for you.', { actionId: 'a1' }), ev('user', 'Answer to your question', { actionId: 'a2' }), ev('text', 'Thanks', { actionId: 'a2' }), pointer(A, 2, 'answered'), pointer(A, 3, 'answered'), pointer(B, 1)];
    const rows = managedRows(events, true);
    expect(shape(rows)).toEqual([`c:${A}`, 'text:Waiting for you.', 'user:Answer to your question', 'text:Thanks', `c:${B}`]);
    expect(rows.filter(isComponentRow).map((r) => r.component)).toEqual([A, B]);
  });

  it('keeps the same rows and keys when the journal arrives in pieces or the stream brings a pointer first', () => {
    const events = [ev('user', 'go', { actionId: 'a1' }), pointer(A, 1, 'open', { actionId: 'a1' }), ev('text', 'ok', { actionId: 'a1' }), pointer(A, 2, 'answered'), pointer(B, 1)];
    for (let cut = 0; cut <= events.length; cut++) expect(shownRows(continueRows(rowState(events.slice(0, cut), true), events.slice(cut), true))).toEqual(managedRows(events, true));
    // a provisional pointer (seq 0) on top of a journal that already has the component adds nothing
    const base = rowState(events, true), live = { ...pointer(A, 3, 'answered'), seq: 0, id: 'live:b:9' };
    expect(shownRows(continueRows(base, [live], true)).map((r) => r.key)).toEqual(shownRows(base).map((r) => r.key));
    // and continuing never touches the state it continues
    expect(base.components.has(B)).toBe(true);
  });

  it('finishes the asking call’s step in the card above the component, rather than a second card for the same call', () => {
    const ask = { phase: 'proposed', name: 'mcp__agentic_os__show_question' };
    const rows = managedRows([
      ev('user', 'Plan the cache', { actionId: 'a1' }),
      ev('tool', 'Read', { actionId: 'a1', itemId: 't1', detail: { phase: 'proposed', name: 'Read', arguments: { file_path: 'src/lookup.ts' } } }),
      ev('tool', 'ok', { actionId: 'a1', itemId: 't1', detail: { phase: 'completed', name: 'Read', error: false } }),
      ev('tool', 'ask', { actionId: 'a1', itemId: 't2', detail: ask }),
      pointer(A, 1, 'open', { actionId: 'a1' }),
      ev('tool', 'Shown to the person', { actionId: 'a1', itemId: 't2', detail: { ...ask, phase: 'completed', error: false } }),
      ev('tool', 'Grep', { actionId: 'a1', itemId: 't3', detail: { phase: 'proposed', name: 'Grep' } }),
      ev('text', 'Asked.', { actionId: 'a1' }),
    ], true);
    expect(shape(rows)).toEqual(['user:Plan the cache', 'steps', `c:${A}`, 'steps', 'text:Asked.']);
    const [first, , second] = rows.slice(1) as Array<{ steps: Array<{ id: string; done: boolean }>; key: string }>;
    expect(first!.steps.map((s) => [s.id, s.done])).toEqual([['t1', true], ['t2', true]]);
    // a call that starts after the component is a new card below it
    expect(second!.steps.map((s) => s.id)).toEqual(['t3']);
    expect(first!.key).not.toBe(second!.key);
  });

  it('labels the app’s own show_question step plainly, under any runtime’s prefix, and leaves the step’s name as it was', () => {
    expect(['show_question', 'mcp__agentic_os__show_question', 'mcp__agentic_os_tools__show_question'].map((n) => stepLabel(n))).toEqual(Array(3).fill('Asked a question'));
    expect(['Read', 'my_show_question', 'show_question_v2', 'mcp__agentic_os__vault_read'].map((n) => stepLabel(n))).toEqual(['Read', 'my_show_question', 'show_question_v2', 'mcp__agentic_os__vault_read']);
    // a user's own MCP server with a tool called show_question keeps its own name (review L6)
    expect(['mcp__lattice__show_question', 'mcp__my_server__show_question', 'agentic_os.show_question', 'app/show_question', 'Other App: show_question'].map((n) => stepLabel(n))).toEqual(['mcp__lattice__show_question', 'mcp__my_server__show_question', 'agentic_os.show_question', 'app/show_question', 'Other App: show_question']);
    const [run] = managedRows([ev('tool', 'ask', { itemId: 't1', detail: { phase: 'proposed', name: 'mcp__agentic_os__show_question' } }), ev('tool', 'Read', { itemId: 't2', detail: { phase: 'proposed', name: 'Read' } })], true) as Array<{ steps: Array<{ name: string }> }>;
    expect(run!.steps.map((s) => s.name)).toEqual(['mcp__agentic_os__show_question', 'Read']);
  });

  it('labels Codex’s and agy’s names for show_question as Claude’s reads, from a real turn’s names', () => {
    // a real Codex turn (2026-11-25) emitted its dynamic tool's name and its own event text; Claude's is the MCP name
    expect(['agentic_os_show_question', 'mcp__agentic_os__show_question', 'Lattice Aspect: show_question'].map((n) => stepLabel(n))).toEqual(Array(3).fill('Asked a question'));
    expect(['agentic_os_vault_read', 'Lattice Aspect: vault_read', 'agentic_os_show_question_v2', 'my_agentic_os_show_question', 'Lattice Aspect: my_show_question'].map((n) => stepLabel(n))).toEqual(['agentic_os_vault_read', 'Lattice Aspect: vault_read', 'agentic_os_show_question_v2', 'my_agentic_os_show_question', 'Lattice Aspect: my_show_question']);
    // agy's call_mcp_tool: named for show_question only when its event names that tool on the app's tool bridge
    const agy = (id: string, phase: string, info?: unknown) => ev('tool', 'call_mcp_tool', { itemId: id, detail: { phase, tool: 'call_mcp_tool', stepType: 'TOOL', ...(info ? { info } : {}) } });
    const asks = { parameters: { ServerName: 'agentic_os_tools', ToolName: 'show_question', Arguments: '{}' } };
    const [run] = managedRows([agy('s1', 'started', asks), agy('s1', 'completed'), agy('s2', 'started', { parameters: { ServerName: 'agentic_os_tools', ToolName: 'vault_read' } }), agy('s3', 'started', { parameters: { ServerName: 'other', ToolName: 'show_question' } }), agy('s4', 'started')], true) as Array<{ steps: Array<{ name: string; via?: string; done: boolean }> }>;
    expect(run!.steps.map((s) => [s.name, s.via, s.done])).toEqual([['call_mcp_tool', 'agentic_os_tools/show_question', true], ['call_mcp_tool', 'agentic_os_tools/vault_read', false], ['call_mcp_tool', 'other/show_question', false], ['call_mcp_tool', undefined, false]]);
    expect(run!.steps.map((s) => stepLabel(s.name, s.via))).toEqual(['Asked a question', 'call_mcp_tool', 'call_mcp_tool', 'call_mcp_tool']);
  });

  it('places a component with steps off too, and leaves an event that only looks like a pointer alone', () => {
    expect(shape(managedRows([ev('text', 'a', { actionId: 'x' }), pointer(A, 1), ev('text', 'b', { actionId: 'x' })], false))).toEqual(['text:a', `c:${A}`, 'text:b']);
    const forged = [ev('state', '', { detail: { aosComponent: { id: 'not-an-id', rev: 1, type: 'question', state: 'open' } } }), ev('state', '', { detail: { aosComponent: { id: A, rev: 0, type: 'question', state: 'open' } } }), ev('state', '', { detail: { aosComponent: { id: A, rev: 1, type: 'question', state: 'pondering' } } })];
    expect(managedRows(forged, true)).toEqual([]);
  });
});

describe('the component routes from the page', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const calls: Array<{ url: string; method: string; body?: unknown; approval?: string }> = [];
  const stub = (answers: Record<string, unknown>) => vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init.method ?? 'GET', ...(init.body ? { body: JSON.parse(String(init.body)) } : {}), ...(headers['x-agentic-os-approval'] ? { approval: headers['x-agentic-os-approval'] } : {}) });
    const hit = Object.entries(answers).find(([k]) => url.startsWith(k));
    return new Response(JSON.stringify(hit?.[1] ?? {}), { status: 200 });
  }));

  it('lists a page, reads one, and posts a reply with the approval token Send uses', async () => {
    calls.length = 0;
    stub({ '/api/page/approval': { token: 'tok' }, [`/api/managed/sessions/s1/components/${A}/reply`]: { id: A, rev: 2 }, [`/api/managed/sessions/s1/components/${A}`]: { id: A, rev: 1 }, '/api/managed/sessions/s1/components': { components: [], total: 0 } });
    expect(await managedApi.components('s1')).toEqual({ components: [], total: 0 });
    await managedApi.components('s1', B);
    await managedApi.component('s1', A);
    expect(await managedApi.replyComponent('s1', A, { rev: 1, interactionId: 'press1234', reply: 'answer', value: { choices: [1] } })).toEqual({ id: A, rev: 2 });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /api/managed/sessions/s1/components', `GET /api/managed/sessions/s1/components?before=${B}`, `GET /api/managed/sessions/s1/components/${A}`,
      'GET /api/page/approval', `POST /api/managed/sessions/s1/components/${A}/reply`,
    ]);
    expect(calls.at(-1)).toMatchObject({ approval: 'tok', body: { rev: 1, interactionId: 'press1234', reply: 'answer', value: { choices: [1] } } });
  });
});
