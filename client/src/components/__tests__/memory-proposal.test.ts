import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryProposal } from '@shared/types';
import { setCrewNames } from '@shared/identity';
import { api } from '../../api';
import { AppliedChangeRow, ProposalDetail, ProposalListRow, appliedChanges, appliedHow, canUndo, filedBy, reviewProposals, undoableIds, waitingProposals, type ProposalDetailProps } from '../MemoryProposal';

/** The memory review queue (upgrade plan 2.4, interface): who filed a proposal, a new note, applying to the vault and its refusal, and the approval token. */

const proposal = (over: Partial<MemoryProposal> = {}): MemoryProposal => ({
  id: 'mp_1',
  targetNotePath: '03 - Projects/Lattice Aspect.md',
  baseHash: 'abcdef0123456789',
  section: '## Status',
  originalExcerpt: '## Status\nold',
  proposedText: '## Status\nnew',
  reason: 'The build landed today.',
  source: { origin: 'agent', name: 'builder' },
  status: 'proposed',
  createdAt: '2026-11-10T12:00:00.000Z',
  updatedAt: '2026-11-10T12:00:00.000Z',
  ...over,
});
const agent = { kind: 'agent' as const, id: 'ag_1', runtime: 'claude', title: 'Builder' };
const none = () => undefined;
const draw = (over: Partial<ProposalDetailProps> = {}) => renderToStaticMarkup(createElement(ProposalDetail, { p: proposal(), onApprove: none, onReject: none, onApplyVault: none, onApplyScratch: none, onUnapprove: none, onRebase: none, exportUrl: '/api/memory/mp_1/export', ...over }));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); setCrewNames(false); });

describe('a proposal as drawn', () => {
  it('an agent\'s proposal says who filed it and why', () => {
    const html = draw({ p: proposal({ by: agent }) });
    expect(html).toContain('Filed by Claude · Builder');
    expect(html).toContain('The build landed today.');
    expect(html).toContain('</svg> Approve</button>');
    expect(html).toContain('>Reject</button>');
    expect(html).not.toContain('Apply to your notes');
    const row = renderToStaticMarkup(createElement(ProposalListRow, { p: proposal({ by: agent }), selected: true, onSelect: none }));
    expect(row).toContain('Filed by Claude · Builder');
  });

  it('names the runtime by its callsign when the crew is on, and an unknown runtime as given', () => {
    setCrewNames(true);
    expect(filedBy({ by: agent })).toBe('Filed by Orion · Builder');
    expect(filedBy({ by: { ...agent, runtime: 'other' } })).toBe('Filed by other · Builder');
    // a Codex subagent's own file change named the note (second review of the Trusted work, 2026-11-11)
    const turn = { id: 's1', runtime: 'codex', title: 'Builder', actionId: 'a1' };
    expect(filedBy({ direct: { change: 'changed', during: [turn], by: [{ ...turn, through: 'subagent' }], replacedBy: null } })).toBe('Changed directly by Kepler · Builder through a subagent');
    expect(filedBy({})).toBeUndefined();
  });

  it('the owner\'s own proposal stays as it was', () => {
    const html = draw({ p: proposal({ source: { origin: 'user', name: 'user' } }) });
    expect(html).not.toContain('Filed by');
    expect(html).toContain('proposed by user/user');
  });

  it('a new note says so, in the detail and the list', () => {
    const p = proposal({ create: true, section: null, by: agent });
    expect(draw({ p })).toContain('New note');
    expect(renderToStaticMarkup(createElement(ProposalListRow, { p, selected: false, onSelect: none }))).toContain('New note');
    expect(draw()).not.toContain('New note');
  });

  it('an approved proposal offers Apply to your notes first, with the scratch copy beside it', () => {
    const html = draw({ p: proposal({ status: 'approved' }) });
    expect(html).toMatch(/<button class="btn primary sm"[^>]*>Apply to your notes<\/button><button class="btn sm"[^>]*>Apply to scratch copy<\/button>/);
    expect(html).toContain('Settings &gt; Note editing');
    expect(html).not.toContain('canonical');
  });

  it('a refusal is shown as the service gave it', () => {
    const text = 'The note 03 - Projects/Lattice Aspect.md is not in a folder you made editable in Settings > Note editing.';
    const html = draw({ p: proposal({ status: 'approved' }), refusal: text });
    expect(html).toContain('role="alert"');
    expect(html).toContain('The note 03 - Projects/Lattice Aspect.md is not in a folder you made editable in Settings &gt; Note editing.');
    // the service keeps the same sentence as the proposal's detail: it is said once
    const once = draw({ p: proposal({ status: 'approved', statusDetail: text }), refusal: text });
    expect(once.split('not in a folder you made editable').length).toBe(2);
  });

  it('a stale proposal offers Re-base', () => {
    expect(draw({ p: proposal({ status: 'stale' }) })).toContain('Re-base onto current note');
  });

  it('counts proposed and stale as waiting', () => {
    expect(waitingProposals([proposal(), proposal({ status: 'stale' }), proposal({ status: 'approved' }), proposal({ status: 'applied' })])).toBe(2);
    expect(waitingProposals(undefined)).toBe(0);
  });
});

describe('changes applied, and undo (2026-11-10)', () => {
  const atOnce = proposal({ id: 'mp_2', status: 'applied', appliedTo: 'canonical', appliedBy: 'standing', appliedAt: '2026-11-10T14:00:00.000Z', versionId: 'v2', by: agent });
  const byHand = proposal({ id: 'mp_3', status: 'applied', appliedTo: 'canonical', appliedBy: 'owner', appliedAt: '2026-11-10T13:00:00.000Z', versionId: 'v3' });
  const older = proposal({ id: 'mp_4', status: 'applied', appliedTo: 'canonical', appliedAt: '2026-11-09T09:00:00.000Z', versionId: 'v4' });
  const undone = proposal({ id: 'mp_5', status: 'undone', appliedTo: 'canonical', appliedBy: 'standing', appliedAt: '2026-11-10T15:00:00.000Z', undoneAt: '2026-11-10T15:30:00.000Z', versionId: 'v5', by: agent });
  const scratch = proposal({ id: 'mp_6', status: 'applied', appliedTo: 'scratch', appliedAt: '2026-11-08T09:00:00.000Z' });
  const row = (p: MemoryProposal, onUndo?: () => void) => renderToStaticMarkup(createElement(AppliedChangeRow, { p, selected: false, onSelect: none, onUndo }));

  it('lists them apart from the queue, newest first', () => {
    const all = [proposal(), older, atOnce, proposal({ id: 'mp_7', status: 'stale' }), byHand, undone, scratch];
    expect(appliedChanges(all).map((p) => p.id)).toEqual(['mp_5', 'mp_2', 'mp_3', 'mp_4', 'mp_6']);
    expect(reviewProposals(all).map((p) => p.id)).toEqual(['mp_1', 'mp_7']);
  });

  it('each says who filed it, when, and "applied at once" or "applied by you"', () => {
    const html = row(atOnce, none);
    expect(html).toContain('Filed by Claude · Builder');
    expect(html).toContain('applied at once');
    expect(row(byHand, none)).toContain('applied by you');
    // applied before the choice existed: only the owner applied then
    expect(appliedHow(older)).toBe('applied by you');
    expect(row(scratch, none)).toContain('applied by you (scratch copy)');
    // the state reads "Undone" on its grey label since 2026-11-12 (told apart at a glance), and the line under it still says when
    expect(row(undone, none)).toMatch(/>Undone<\/span>.*undone /);
  });

  it('offers Undo only for a change in the vault that kept the version it replaced, and not once undone', () => {
    expect(canUndo(atOnce)).toBe(true);
    expect(canUndo(byHand)).toBe(true);
    expect(canUndo(undone)).toBe(false);
    expect(canUndo(scratch)).toBe(false);
    expect(canUndo(proposal({ status: 'applied', appliedTo: 'canonical', versionId: null }))).toBe(false);
    expect(row(atOnce, none)).toContain('</svg> Undo</button>');
    for (const p of [undone, scratch]) expect(row(p, none)).not.toContain('Undo</button>');
    expect(row(atOnce)).not.toContain('Undo</button>');
    // the detail too, and an undone change offers no re-base
    expect(draw({ p: atOnce, onUndo: none })).toContain('</svg> Undo</button>');
    expect(draw({ p: undone, onUndo: none, preview: { current: 'a', next: 'b', stale: true } })).not.toMatch(/Undo<\/button>|Re-base/);
    expect(draw({ p: atOnce })).not.toContain('Undo</button>');
  });

  it('offers Undo per note only for its newest change still applied, since an older one is refused while a newer stands', () => {
    // atOnce, byHand and older are changes to one note; undone is newest but was undone; another note has its own
    const elsewhere = proposal({ id: 'mp_8', targetNotePath: '05 - Timeline/2026-11.md', status: 'applied', appliedTo: 'canonical', appliedAt: '2026-11-01T09:00:00.000Z', versionId: 'v8' });
    expect([...undoableIds([older, atOnce, byHand, undone, scratch, elsewhere])].sort()).toEqual(['mp_2', 'mp_8']);
    // once the newest is undone, the one before it is offered
    expect([...undoableIds([older, { ...atOnce, status: 'undone' }, byHand])]).toEqual(['mp_3']);
    // a newest change that kept no version offers none, rather than an older one
    expect([...undoableIds([byHand, { ...atOnce, versionId: null }])]).toEqual([]);
  });

  it('an undo that is refused is shown as the service said it', () => {
    const text = '05 - Timeline/2026-11.md changed since this change was applied, so undoing it would lose what happened since. Nothing was written.';
    const html = draw({ p: atOnce, onUndo: none, refusal: text });
    expect(html).toContain('role="alert"');
    expect(html).toContain(text);
  });

  it('sends this start\'s approval token, and fetches a fresh one after a refusal', async () => {
    const calls: Array<{ url: string; approval: string | null }> = [];
    let refuse = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), approval: new Headers(init?.headers).get('x-agentic-os-approval') });
      if (String(url).endsWith('/api/page/approval')) return new Response(JSON.stringify({ token: `tok-${calls.length}` }), { status: 200 });
      if (refuse) return new Response(JSON.stringify({ error: 'The note changed since this change was applied.' }), { status: 409 });
      return new Response(JSON.stringify({ action: 'restore', proposal: proposal({ status: 'undone' }) }), { status: 200 });
    }));
    // a module of its own, so the token this leaves held is not the one the tests below start from
    vi.resetModules();
    const fresh = (await import('../../api')).api;
    await expect(fresh.undoMemory('mp_2')).rejects.toThrow('The note changed since this change was applied.');
    refuse = false;
    await expect(fresh.undoMemory('mp_2')).resolves.toMatchObject({ action: 'restore' });
    expect(calls).toEqual([{ url: '/api/page/approval', approval: null }, { url: '/api/memory/mp_2/undo', approval: 'tok-1' }, { url: '/api/page/approval', approval: null }, { url: '/api/memory/mp_2/undo', approval: 'tok-3' }]);
  });
});

describe('applying', () => {
  const stub = (refuse = false) => {
    const calls: Array<{ url: string; method: string; approval: string | null; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(url), method: init?.method ?? 'GET', approval: headers.get('x-agentic-os-approval'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (String(url).endsWith('/api/page/approval')) return new Response(JSON.stringify({ token: `tok-${calls.length}` }), { status: 200 });
      if (refuse) return new Response(JSON.stringify({ error: 'Not in a folder you made editable.' }), { status: 501 });
      return new Response(JSON.stringify({ proposal: proposal({ status: 'applied' }) }), { status: 200 });
    }));
    return calls;
  };

  it('to the vault sends this start\'s approval token; to the scratch copy does not', async () => {
    const calls = stub();
    await api.applyMemory('mp_1', 'canonical');
    await api.applyMemory('mp_1', 'scratch');
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      { url: '/api/memory/mp_1/apply', method: 'POST', approval: 'tok-1', body: { target: 'canonical' } },
      { url: '/api/memory/mp_1/apply', method: 'POST', approval: null, body: { target: 'scratch' } },
    ]);
  });

  it('a refusal comes back with the service\'s sentence, and the next apply fetches a fresh token', async () => {
    stub(true);
    await expect(api.applyMemory('mp_1', 'canonical')).rejects.toThrow('Not in a folder you made editable.');
    const calls = stub();
    await api.applyMemory('mp_1', 'canonical');
    expect(calls.map((c) => c.url)).toEqual(['/api/page/approval', '/api/memory/mp_1/apply']);
  });
});

describe('a change a Trusted agent made directly (the owner, 2026-11-10)', () => {
  const turn = { id: 'ag_1', runtime: 'grok', title: 'Builder', actionId: 'act_1' };
  const direct = (over: Partial<MemoryProposal> = {}) => proposal({ status: 'applied', appliedTo: 'canonical', appliedBy: 'direct', appliedAt: '2026-11-10T13:00:00.000Z', versionId: 'v1', section: null, proposedText: '', reason: 'Changed directly by Grok · Builder.', by: { ...agent, runtime: 'grok', actionId: 'act_1' }, direct: { change: 'changed', during: [turn], by: [turn], replacedBy: 'h' }, ...over });
  it('is listed among the applied changes as changed directly by its agent, with Undo while it can be undone', () => {
    const p = direct();
    expect(appliedChanges([proposal(), p])).toEqual([p]);
    expect(filedBy(p)).toBe('Changed directly by Grok · Builder');
    expect(appliedHow(p)).toBe('changed directly');
    expect(appliedHow(direct({ create: true, direct: { change: 'created', during: p.direct!.during, by: [turn], replacedBy: 'h' } }))).toBe('created directly');
    expect(canUndo(p)).toBe(true);
    expect(canUndo(direct({ versionId: null }))).toBe(false);
    const row = renderToStaticMarkup(createElement(AppliedChangeRow, { p, selected: false, onSelect: none, onUndo: none }));
    expect(row).toContain('Changed directly by Grok · Builder');
    expect(row).toContain('</svg> Undo</button>');
    const removed = renderToStaticMarkup(createElement(AppliedChangeRow, { p: direct({ direct: { change: 'removed', during: p.direct!.during, replacedBy: null } }), selected: false, onSelect: none }));
    expect(removed).toContain('Removed');
  });
  it('says who changed it only from the turns\' own reported calls (review of 2026-11-10): no author otherwise, and since an unfinished turn', () => {
    // nothing its runtime reported named the note: no author, whatever ran
    const unnamed = direct({ by: undefined, direct: { change: 'changed', during: [turn], by: [], replacedBy: 'h' } });
    expect(filedBy(unnamed)).toBe('Changed during the turn of Grok · Builder (who changed it cannot be told)');
    expect(appliedHow(unnamed)).toBe('changed during a turn');
    expect(filedBy(direct({ by: undefined, direct: { change: 'changed', during: [turn], replacedBy: 'h' } }))).toBe('Changed during the turn of Grok · Builder (who changed it cannot be told)');
    const both = [turn, { id: 'ag_2', runtime: 'claude', title: 'B', actionId: 'y' }];
    expect(filedBy(direct({ by: undefined, direct: { change: 'changed', together: true, during: both, by: [], replacedBy: 'h' } }))).toBe('Changed while Grok · Builder and Claude · B ran at once (who changed it cannot be told)');
    // named by one of two turns at once: that one's
    expect(filedBy(direct({ direct: { change: 'changed', together: true, during: both, by: [both[1]!], replacedBy: 'h' } }))).toBe('Changed directly by Claude · B');
    const unfinished = direct({ by: undefined, direct: { change: 'removed', during: [turn], by: [], unfinished: true, replacedBy: null } });
    expect(filedBy(unfinished)).toBe('Changed since the turn of Grok · Builder that did not finish (who changed it cannot be told)');
    expect(appliedHow(unfinished)).toBe('removed during a turn');
    const row = renderToStaticMarkup(createElement(AppliedChangeRow, { p: unnamed, selected: false, onSelect: none, onUndo: none }));
    expect(row).toContain('Changed during the turn of Grok · Builder (who changed it cannot be told)');
    expect(row).toContain('</svg> Undo</button>');
  });
  it('two turns at once: says both and that which one cannot be told; the detail has no proposal buttons or export', () => {
    const during = [{ id: 'ag_1', runtime: 'grok', title: 'A', actionId: 'x' }, { id: 'ag_2', runtime: 'claude', title: 'B', actionId: 'y' }];
    const p = direct({ direct: { change: 'changed', together: true, during, by: during, replacedBy: 'h' } });
    expect(filedBy(p)).toBe('Changed directly while Grok · A and Claude · B ran at once (which one cannot be told)');
    const html = draw({ p, preview: { current: 'old', next: 'new', stale: true }, onUndo: none });
    expect(html).toContain('note changed since');
    expect(html).not.toContain('Export proposal');
    expect(html).not.toContain('Re-base');
    expect(html).not.toContain('base abcdef');
  });
});
