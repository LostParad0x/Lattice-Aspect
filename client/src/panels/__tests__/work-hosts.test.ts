import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { IntegrateInput } from '../../teams/teams-api';
import { panelType } from '../registry';
import { ConversationTabsView, type ConversationTabsViewProps } from '../ConversationTabs';
import { WorkPane } from '../WorkChanges';
import { integrateTicked } from '../work-apply';
import { initialPicks, integrationSet, sideBeside, toggleFile, toggleHunk, transcriptSet, workFits, workInit, workShown, workStep, type WorkModel } from '../changes-work';
import { sideInit, sideShown, sideStep, type SideState } from '../side-work';
import { APPLIED, DIFFS, ENTRIES, MANIFEST, TASK, TEAM, reviewTask, teamWith } from './work-fixtures';

/**
 * The work view in its hosts (slice 4). Lesson of slice 3: a saved choice the panel registry's parser does not allow is
 * silently dropped, so each host is driven the way the dock drives it (each write through the panel type's parser), with
 * changes arriving after a reading that had none, and the tabs' markup drawn from the result (the client tests have no
 * DOM, so the view is drawn by itself, ConversationTabsView, from the state the reducers hold). Then the one action: the
 * Integrate button sends exactly the inspector's own calls for exactly the ticked selection.
 */
const src = path.resolve(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(src, rel), 'utf8');

interface Host { file: string; type: string; params: Record<string, unknown>; write: (params: Record<string, unknown>, s: SideState) => Record<string, unknown>; work: (params: Record<string, unknown>) => SideState | undefined; code: string[] }
const ROOM = 'b'.repeat(32);
const HOSTS: Host[] = [
  { file: 'panels/ConversationPanel.tsx', type: 'conversation', params: { sessionKey: 'claude:abc' }, write: (_p, work) => ({ work }), work: (p) => p.work as SideState | undefined, code: ['setParams({ work })', 'work={params.work} onWork={onWork}', 'managedId={agent.managedId}'] },
  { file: 'panels/SharedConversationPanel.tsx', type: 'shared-conversation', params: { roomId: ROOM }, write: (p, work) => ({ works: { ...(p.works as object | undefined), [ROOM]: work } }), work: (p) => (p.works as Record<string, SideState> | undefined)?.[ROOM], code: ['work={params.works?.[roomId]} onWork={(work) => setParams({ works: { ...params.works, [roomId]: work } })}', 'work={work} onWork={onWork}'] },
];
const persist = (type: string, params: Record<string, unknown>, change: Record<string, unknown>) => panelType(type)!.parse({ ...params, ...change }) as Record<string, unknown>;

const pane = createElement('section', { className: 'wv-pane' }, 'the changes');
const view = (over: Partial<ConversationTabsViewProps>): ConversationTabsViewProps => ({
  tabs: [{ id: 'conversation', label: 'Conversation', icon: null }, { id: 'tasks', label: 'Tasks', icon: null, count: 2 }, { id: 'sources', label: 'Sources', icon: null, count: 3 }],
  tab: 'conversation', wide: true, sideOpen: false, section: 'tasks', sections: ['tasks', 'sources'], tasksBody: createElement('p', null, 'the plan'), sourcesBody: createElement('p', null, 'the files'),
  voiceOn: false, calling: false, sideId: 'side-1', onTab: () => undefined, onShow: () => undefined, onClose: () => undefined, onInView: () => undefined, onSeen: () => undefined, goto: 0, inView: 'tasks', unseen: [],
  children: createElement('div', { className: 'managed-conversation' }), ...over,
});
const reading = (m: WorkModel, count: number | undefined, stored?: SideState, wide = true) => workStep(m, { type: 'reading', count, fresh: false, stored, wide, typing: false });

describe('every host of the conversation tabs keeps the work view’s choice', () => {
  it('each passes its kept choice and a way to keep it', () => {
    for (const h of HOSTS) for (const c of h.code) expect(read(h.file), h.file).toContain(c);
  });
  for (const h of HOSTS) {
    it(`${h.file}: changes after an empty reading open the work view, the choice survives the panel's parser, and a reopened panel shows it`, () => {
      let params = persist(h.type, {}, h.params);
      let m = reading(workInit(0), 0, h.work(params));
      expect(m.own).toBeUndefined();
      expect(renderToStaticMarkup(createElement(ConversationTabsView, view({ workOpen: workShown(m, h.work(params), true), workPane: pane })))).not.toContain('wv-open');
      m = reading(m, 4, h.work(params));
      expect(m.own).toBe('open');
      const html = renderToStaticMarkup(createElement(ConversationTabsView, view({ workOpen: workShown(m, h.work(params), true), workPane: pane })));
      expect(html).toContain('class="fr-convo sp-wide wv-open"');
      expect(html).toContain('<section class="wv-pane">the changes</section>');
      // the thread stays mounted and shown beside it
      expect(html).toMatch(/<div class="fr-ctab-body" role="tabpanel"><div class="managed-conversation">/);
      params = persist(h.type, params, h.write(params, m.own!));
      expect(h.work(params)).toBe('open');
      expect(workShown(workInit(0), h.work(params), true)).toBe(true);
      const closed = workStep(m, { type: 'close' });
      params = persist(h.type, params, h.write(params, closed.own!));
      expect(h.work(params)).toBe('closed');
      expect(reading(reading(workInit(0), 0, 'closed'), 4, 'closed').own).toBeUndefined();
    });
    it(`${h.file}: below 964px there is no work view`, () => {
      const m = reading(reading(workInit(0), 0, undefined, workFits(900)), 4, undefined, workFits(900));
      expect(m.own).toBeUndefined();
      expect(renderToStaticMarkup(createElement(ConversationTabsView, view({ wide: workFits(900), workOpen: workShown(workStep(m, { type: 'show' }), undefined, workFits(900)), workPane: pane })))).not.toContain('wv-');
    });
  }
  it('drops what is not a choice', () => {
    expect(persist('conversation', {}, { sessionKey: 'claude:abc', work: 'wide' })).not.toHaveProperty('work');
    expect(persist('shared-conversation', {}, { roomId: ROOM, works: { [ROOM]: 'nope', notaroom: 'open' } })).not.toHaveProperty('works');
  });
});

describe('the work view and the side panel never both claim the space', () => {
  it('while the work view is open the side panel is not drawn; it comes back when the work view closes', () => {
    const side = sideStep(sideInit(0), { type: 'show', section: 'tasks' });
    const work = workStep(workInit(0), { type: 'show' });
    const both = renderToStaticMarkup(createElement(ConversationTabsView, view({ sideOpen: sideBeside(sideShown(side, undefined, true), workShown(work, undefined, true)), workOpen: workShown(work, undefined, true), workPane: pane })));
    expect(both).toContain('class="fr-convo sp-wide wv-open"');
    expect(both).not.toContain('sp-side');
    expect(both).not.toContain('sp-open');
    const after = workStep(work, { type: 'close' });
    const back = renderToStaticMarkup(createElement(ConversationTabsView, view({ sideOpen: sideBeside(sideShown(side, undefined, true), workShown(after, undefined, true)), workOpen: workShown(after, undefined, true), workPane: pane })));
    expect(back).toContain('class="fr-convo sp-wide sp-open"');
    expect(back).toContain('<aside class="sp-side"');
  });
  it('the tabs close the work view before opening the side panel', () => {
    expect(read('panels/ConversationTabs.tsx')).toContain("if (workLive.current.open) dispatchWork({ type: 'close' }); dispatch({ type: 'show', section: s });");
  });
  it('the typing offer is drawn in the tab bar while the work view is shut', () => {
    const html = renderToStaticMarkup(createElement(ConversationTabsView, view({ workOffer: 4, onWorkShow: () => undefined })));
    expect(html).toContain('class="fr-work-offer"');
    expect(html).toContain('Changes · 4');
  });
});

describe('the work view’s pane', () => {
  const set = integrationSet(reviewTask())!;
  it('draws a row per file with its kind, +A −D and a tick, and the foot’s count and Integrate', () => {
    const html = renderToStaticMarkup(createElement(WorkPane, { set, entries: ENTRIES, goto: 0, onClose: () => undefined }));
    expect(html).toContain('<span class="wv-title"');
    expect(html).toContain('Proposed changes');
    expect(html.match(/<li data-row=/g)).toHaveLength(4);
    expect(html).toContain('class="wv-row k-added is-on"');
    expect(html).toContain('class="wv-row k-removed is-on"');
    expect(html.match(/role="checkbox"/g)).toHaveLength(4);
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('<span class="wv-del" aria-hidden="true">−27</span><span class="sr-only">27 lines removed</span>');
    expect(html).toContain('<span class="wv-add" aria-hidden="true">+42</span><span class="sr-only">42 lines added</span>');
    // a zero side is not drawn, in the row or its title
    expect(html).not.toMatch(/>[+−]0</);
    expect(html).not.toMatch(/[+−]0\b/);
    expect(html).toContain('4 files · 1 added, 2 changed, 1 removed');
    expect(html).toContain('aria-label="Integrate 4 changes"');
    // the label is one text run inside the button (a flex box with a gap), so the digit sits in the words' own spacing
    expect(html).toMatch(/<span class="wv-apply-words">Integrate <span class="wv-roll-box"><span class="wv-roll" data-dir="up">4<\/span><\/span> changes<\/span><\/button>/);
    expect(html).toMatch(/class="btn primary wv-apply"/);
  });
  it('marks a file with only some hunks taken as mixed', () => {
    const entries = ENTRIES.map((e, i) => (i === 1 ? { ...e, hunks: ['h2'] } : e));
    const html = renderToStaticMarkup(createElement(WorkPane, { set: integrationSet(reviewTask(entries))!, entries, goto: 0, onClose: () => undefined }));
    expect(html).toContain('aria-checked="mixed"');
  });
  it('where the changes are already in the project: no ticks, no primary, a plain sentence and the way to open each file', () => {
    const html = renderToStaticMarkup(createElement(WorkPane, { set: transcriptSet(APPLIED, { mode: 'applied', who: 'Claude', sessionId: 's1' }), goto: 0, roots: new Map([['proj1', 'C:\\Projects\\demo']]), onClose: () => undefined }));
    expect(html).not.toContain('role="checkbox"');
    expect(html).not.toContain('wv-apply');
    expect(html).toContain('Already in the project: Claude edited these files directly, so there is nothing to integrate.');
    expect(html.match(/aria-label="Open [^"]+ in the Editor"/g)).toHaveLength(2);
  });
  it('a conflict sends the person to the inspector, whose three choices this view does not offer', () => {
    const html = renderToStaticMarkup(createElement(WorkPane, { set: integrationSet(reviewTask(ENTRIES, 'conflict'))!, entries: ENTRIES, goto: 0, onClose: () => undefined }));
    expect(html).not.toContain('role="checkbox"');
    expect(html).toContain('Resolve in the Changes inspector');
  });
});

describe('Integrate sends exactly the ticked selection through the inspector’s own calls', () => {
  const call = () => {
    const calls: Array<{ teamId: string; taskId: string; input: IntegrateInput }> = [];
    const integrate = vi.fn(async (teamId: string, taskId: string, input: IntegrateInput) => { calls.push({ teamId, taskId, input }); return teamWith(reviewTask()); });
    return { calls, integrate };
  };
  it('with the decisions as they stand: only the Integrate call, with the manifest’s id', async () => {
    const { calls, integrate } = call();
    await integrateTicked(integrate, { teamId: TEAM, taskId: TASK, manifestId: MANIFEST, entries: ENTRIES, picks: initialPicks(ENTRIES) });
    expect(calls).toEqual([{ teamId: TEAM, taskId: TASK, input: { integrate: true, expect: MANIFEST } }]);
  });
  it('with ticks changed: first the decisions that differ, then Integrate, nothing else', async () => {
    const { calls, integrate } = call();
    const all = DIFFS['client/src/panels/ConversationTabs.tsx']!.hunks.map((h) => h.id);
    let picks = toggleFile(initialPicks(ENTRIES), 'client/src/old/Legacy.tsx');
    picks = toggleHunk(picks, 'client/src/panels/ConversationTabs.tsx', 'h1', all);
    await integrateTicked(integrate, { teamId: TEAM, taskId: TASK, manifestId: MANIFEST, entries: ENTRIES, picks });
    expect(calls).toEqual([
      { teamId: TEAM, taskId: TASK, input: { decide: { 'client/src/panels/ConversationTabs.tsx': { decision: 'include', hunks: ['h2'] }, 'client/src/old/Legacy.tsx': { decision: 'review', hunks: null } }, expect: MANIFEST } },
      { teamId: TEAM, taskId: TASK, input: { integrate: true, expect: MANIFEST } },
    ]);
  });
  it('a refused decision call stops before Integrate', async () => {
    const integrate = vi.fn(async () => { throw new Error('@kepler\'s worktree was rescanned since you looked. Review the changes again; nothing was changed.'); });
    await expect(integrateTicked(integrate, { teamId: TEAM, taskId: TASK, manifestId: MANIFEST, entries: ENTRIES, picks: toggleFile(initialPicks(ENTRIES), 'shared/teams.ts') })).rejects.toThrow(/rescanned/);
    expect(integrate).toHaveBeenCalledTimes(1);
  });
  it('the pane sends through the existing service call and nothing else', () => {
    const pane = read('panels/WorkChanges.tsx');
    expect(pane).toContain('integrateTicked(teamsApi.integrate, { teamId: team.teamId, taskId: team.taskId, manifestId: team.manifestId, entries, picks })');
    // the only other request it makes is the inspector's read of a file's diff
    expect(pane.match(/teamsApi\.\w+/g)!.sort()).toEqual(['teamsApi.integrate', 'teamsApi.integrationDiff']);
    expect(pane).not.toMatch(/\bfetch\(|request\(|managedApi/);
    expect(read('panels/work-apply.ts')).not.toMatch(/\bfetch\(|request\(/);
  });
});
