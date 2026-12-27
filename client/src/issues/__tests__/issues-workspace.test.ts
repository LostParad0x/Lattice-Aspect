import { Children, createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { moduleStates } from '@shared/modules';

/**
 * Workspace interactions (assignment section 12): opening an issue from anywhere, dragging, pinning or restoring its panel,
 * and switching the workspace's project start no work and send no change; each targets the right record. The dock is a
 * recording stand-in; every request the page would make is recorded with its method.
 */

const h = vi.hoisted(() => ({ opened: [] as Array<[string, Record<string, unknown>, Record<string, unknown> | undefined]>, toasts: [] as string[] }));
vi.mock('../../workspaces/dock', () => ({
  dock: { open: (type: string, params: Record<string, unknown>, opts?: Record<string, unknown>) => { h.opened.push([type, params, opts]); return 'p_issue'; } },
}));

// a workspace is up (openNotice opens panels only then)
vi.mock('../../store', async (original) => ({ ...(await original<object>()), shellNavigator: () => ({}) }));

import { setModules } from '../../modules';
import { panelType } from '../../panels/registry';
import { issuesApi } from '../api';
import { READS } from '../data';
import { openIssue, openRelease } from '../open';
import { openNotice } from '../../notifications/open';
import { useApp } from '../../store';

const requests: Array<{ method: string; url: string }> = [];
beforeEach(() => {
  h.opened.length = 0; h.toasts.length = 0; requests.length = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => { requests.push({ method: init?.method ?? 'GET', url }); return new Response(JSON.stringify({}), { status: 200 }); });
  useApp.setState({ toast: (text: string) => { h.toasts.push(text); } } as never);
});
afterEach(() => { vi.unstubAllGlobals(); setModules(undefined); });

describe('opening an issue', () => {
  it('from a task chip, a link or the palette: the same record, by its project and id, and nothing sent', () => {
    expect(openIssue('agentic-os', 'iss_142', { key: 'AOS-142' })).toBe('p_issue');
    expect(h.opened).toEqual([['issues', { issueProject: 'agentic-os', issueId: 'iss_142', key: 'AOS-142' }, { context: { mode: 'pinned', projectId: 'agentic-os' } }]]);
    const def = panelType('issues')!;
    // the panel's resource identity: opening it again focuses the panel already showing it
    expect(def.multiplicity).toBe('resource');
    expect(def.resourceKey!(def.parse(h.opened[0]![1]))).toBe('issue:agentic-os:iss_142');
    expect(requests).toEqual([]);
  });

  it('refuses ids that are not ids, and opens nothing while the module is off', () => {
    expect(openIssue('agentic os', 'iss_1')).toBeUndefined();
    expect(openIssue('agentic-os', '../x/y')).toBeUndefined();
    setModules(moduleStates({ issues: false }));
    expect(openIssue('agentic-os', 'iss_142')).toBeUndefined();
    expect(h.opened).toEqual([]);
  });

  it('openRelease (package B2 registered "releases"): the same record by project and ref, nothing sent; module off: nothing opens', () => {
    expect(panelType('releases')).toBeDefined();
    expect(openRelease('agentic-os', { buildRef: 'bld_105' })).toBe('p_issue');
    expect(h.opened).toEqual([['releases', { projectId: 'agentic-os', buildRef: 'bld_105' }, { context: { mode: 'pinned', projectId: 'agentic-os' } }]]);
    expect(openRelease('agentic os', { buildRef: 'bld_105' })).toBeUndefined();
    expect(h.toasts).toEqual(['The Releases panel isn’t available in this version.']);
    setModules(moduleStates({ issues: false }));
    expect(openRelease('agentic-os', { releaseId: 'rel_1' })).toBeUndefined();
    expect(h.opened).toHaveLength(1);
    expect(requests).toEqual([]);
  });
});

describe('the panel in a saved layout', () => {
  it('restoring a pinned issue detail keeps exactly its record; unknown or malformed parameters are dropped', () => {
    const def = panelType('issues')!;
    const saved = { issueProject: 'agentic-os', issueId: 'iss_142', key: 'AOS-142', view: 'board', all: true, status: 'testing,blocked', sort: 'priority', capture: 'dabc123xyz9' };
    const restored = def.parse(JSON.parse(JSON.stringify(saved)));
    expect(restored).toEqual(saved);
    expect(def.parse(restored)).toEqual(restored);
    expect(def.titleFor!(restored)).toBe('AOS-142');
    // an id without its project, a script in a key, a status that is not one: dropped, never guessed
    expect(def.parse({ issueId: 'iss_142', key: 'AOS-142', status: 'open,nope', view: 'grid', capture: '../draft', evil: 1 })).toEqual({});
    expect(def.parse({ issueProject: 'p', issueId: 'iss_1', key: '<b>' })).toEqual({ issueProject: 'p', issueId: 'iss_1' });
    // with no issue it is the list (no resource): "Open Issues" focuses an empty one instead of opening another
    expect(def.resourceKey!(def.parse({ view: 'board' }))).toBeUndefined();
    expect(def.module).toBe('issues');
    expect(def.contexts).toEqual(['follow', 'pinned']);
    expect(requests).toEqual([]);
  });

  it('switches from a list detail to the board without losing the search, filters or sort', async () => {
    const Panel = (await import('../../panels/IssuesPanel')).default;
    const keep = { q: 'ferry', status: 'testing,blocked', priority: 'high', sort: 'priority' };
    const params = { ...keep, issueProject: 'agentic-os', issueId: 'iss_142', key: 'AOS-142' };
    const setParams = vi.fn();
    let click: (() => void) | undefined;
    function findBoard(node: ReactNode) {
      Children.forEach(node, child => {
        if (!isValidElement<{ 'aria-label'?: string; onClick?: () => void; children?: ReactNode }>(child)) return;
        if (child.props['aria-label'] === 'Board by status') click = child.props.onClick;
        else findBoard(child.props.children);
      });
    }
    function InspectPanel() {
      const tree = Panel({ params, setParams, panelId: 'p_issue', visible: true, active: true, popout: false,
        setTitle: () => undefined, context: { mode: 'pinned', projectId: 'agentic-os' } } as never);
      findBoard(tree);
      return tree;
    }
    renderToStaticMarkup(createElement(InspectPanel));
    expect(click).toBeDefined();
    click!();
    expect(setParams).toHaveBeenCalledTimes(1);
    expect(panelType('issues')!.parse({ ...params, ...setParams.mock.calls[0]![0] })).toEqual({ ...keep, view: 'board' });
  });

  it('drawing the panel (opened, dragged to a new group, floated, restored, project switched) sends nothing', async () => {
    const Panel = (await import('../../panels/IssuesPanel')).default;
    const base = { panelId: 'p_issue', setParams: () => undefined, visible: true, active: true, setTitle: () => undefined, popout: false };
    for (const [params, context] of [
      [{}, { mode: 'follow', projectId: 'agentic-os', workspaceProjectId: 'agentic-os' }],
      [{ view: 'board', all: true }, { mode: 'follow', projectId: undefined, workspaceProjectId: undefined }],
      [{ issueProject: 'agentic-os', issueId: 'iss_142', key: 'AOS-142' }, { mode: 'pinned', projectId: 'agentic-os', workspaceProjectId: 'harbor-echo' }],
      [{ capture: 'dabc123xyz9' }, { mode: 'follow', projectId: 'harbor-echo', workspaceProjectId: 'harbor-echo' }],
    ] as const) renderToStaticMarkup(createElement(Panel as never, { ...base, params, context }));
    await new Promise((r) => setTimeout(r, 20));
    expect(requests.filter((r) => r.method !== 'GET')).toEqual([]);
  });

  it('what the panel reads on its own is reads only: every one is a GET', async () => {
    const sample: Record<(typeof READS)[number], () => Promise<unknown>> = {
      projects: () => issuesApi.projects(), list: () => issuesApi.list({ projectId: 'agentic-os', text: 'filter', limit: 50 }), get: () => issuesApi.get('agentic-os', 'iss_142'),
      byKey: () => issuesApi.byKey('AOS-142'), evidence: () => issuesApi.evidence('agentic-os', 'iss_142'), excerpt: () => issuesApi.excerpt('agentic-os', 'iss_142', 'ev_1'),
      activity: () => issuesApi.activity('agentic-os', 'iss_142'), versions: () => issuesApi.versions('agentic-os'), brief: () => issuesApi.brief('agentic-os', 'iss_142'),
    };
    for (const name of READS) await sample[name]();
    expect(requests).toHaveLength(READS.length);
    expect(requests.every((r) => r.method === 'GET' && r.url.startsWith('/api/issues'))).toBe(true);
  });

  it('a board move is one status change through the transition route, and nothing else', async () => {
    await issuesApi.transition('agentic-os', 'iss_142', { expectedRevision: 5, to: 'in-progress' });
    const changes = requests.filter((r) => r.method !== 'GET');
    expect(changes).toEqual([{ method: 'POST', url: '/api/issues/agentic-os/iss_142/transition' }]);
  });
});

describe('openRelease with a Releases panel registered (package B2)', () => {
  it('opens panel type "releases" with exactly the parameters given', async () => {
    vi.resetModules();
    const opened: unknown[] = [];
    vi.doMock('../../workspaces/dock', () => ({ dock: { open: (...a: unknown[]) => { opened.push(a); return 'p_rel'; } } }));
    vi.doMock('../../panels/registry', () => ({ panelType: (t: string) => (t === 'releases' ? { type: 'releases' } : undefined) }));
    const { openRelease: open } = await import('../open');
    expect(open('agentic-os', { buildRef: 'bld_105', versionId: 'ver_1' })).toBe('p_rel');
    expect(open('agentic-os', { releaseId: 'rel_2' })).toBe('p_rel');
    expect(opened).toEqual([
      ['releases', { projectId: 'agentic-os', buildRef: 'bld_105', versionId: 'ver_1' }, { context: { mode: 'pinned', projectId: 'agentic-os' } }],
      ['releases', { projectId: 'agentic-os', releaseId: 'rel_2' }, { context: { mode: 'pinned', projectId: 'agentic-os' } }],
    ]);
    vi.doUnmock('../../workspaces/dock');
    vi.doUnmock('../../panels/registry');
  });
});

describe('a notification about an issue or a build (G1)', () => {
  it('opens that issue or build as from anywhere else, sends nothing, and opens nothing for a malformed record or with the module off', () => {
    openNotice({ kind: 'app', open: { kind: 'issue', projectId: 'agentic-os', issueId: 'iss_142' } });
    openNotice({ kind: 'app', open: { kind: 'build', projectId: 'agentic-os', buildRef: 'b_105' } });
    openNotice({ kind: 'app', open: { kind: 'releases', projectId: 'agentic-os' } });
    expect(h.opened).toEqual([
      ['issues', { issueProject: 'agentic-os', issueId: 'iss_142' }, { context: { mode: 'pinned', projectId: 'agentic-os' }, from: 'notification' }],
      ['releases', { projectId: 'agentic-os', buildRef: 'b_105' }, { context: { mode: 'pinned', projectId: 'agentic-os' }, from: 'notification' }],
      ['releases', { projectId: 'agentic-os' }, { context: { mode: 'pinned', projectId: 'agentic-os' }, from: 'notification' }],
    ]);
    openNotice({ kind: 'app' });
    openNotice({ kind: 'app', open: { kind: 'issue', projectId: '../x', issueId: 'iss_1' } });
    setModules(moduleStates({ issues: false }));
    openNotice({ kind: 'app', open: { kind: 'issue', projectId: 'agentic-os', issueId: 'iss_142' } });
    expect(h.opened).toHaveLength(3);
    expect(requests).toEqual([]);
  });

  it('the issues drop folder\'s notice (2026-11-20) opens the Issues panel for its project, sends nothing, and nothing with the module off', () => {
    openNotice({ kind: 'app', open: { kind: 'issues', projectId: 'agentic-os' } });
    expect(h.opened).toEqual([['issues', {}, { context: { mode: 'pinned', projectId: 'agentic-os' }, from: 'notification' }]]);
    openNotice({ kind: 'app', open: { kind: 'issues', projectId: '../x' } });
    setModules(moduleStates({ issues: false }));
    openNotice({ kind: 'app', open: { kind: 'issues', projectId: 'agentic-os' } });
    expect(h.opened).toHaveLength(1);
    expect(requests).toEqual([]);
  });
});