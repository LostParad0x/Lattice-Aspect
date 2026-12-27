import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { moduleStates } from '@shared/modules';

/**
 * The Releases panel in the workspace (assignment section 12 "Workspace interactions"; docs/issues/notes/B2.md "Tests"):
 * opening it at a build, version or release targets that record and focuses the panel already showing it; pinning,
 * restoring and drawing it in several arrangements sends no change; everything it reads on its own is a GET; with the
 * issues module off it is not offered, a saved one says its module is off, and openRelease opens nothing.
 */

const h = vi.hoisted(() => ({ opened: [] as Array<[string, Record<string, unknown>, Record<string, unknown> | undefined]> }));
vi.mock('../../workspaces/dock', () => ({
  dock: { open: (type: string, params: Record<string, unknown>, opts?: Record<string, unknown>) => { h.opened.push([type, params, opts]); return 'p_rel'; } },
}));

import { setModules } from '../../modules';
import { offeredPanelTypes, panelModuleOff, panelType, PANEL_TYPES } from '../../panels/registry';
import { issueNotesApi, issuesApi } from '../../issues/api';
import { openRelease } from '../../issues/open';
import { NOTES_READS, RELEASE_READS } from '../data';

const requests: Array<{ method: string; url: string }> = [];
beforeEach(() => {
  h.opened.length = 0; requests.length = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => { requests.push({ method: init?.method ?? 'GET', url }); return new Response(JSON.stringify({}), { status: 200 }); });
});
afterEach(() => { vi.unstubAllGlobals(); setModules(undefined); });

describe('opening and the resource identity', () => {
  it('openRelease targets one build, version or release by project and id; the panel’s key focuses the same record', () => {
    const def = panelType('releases')!;
    expect(def).toMatchObject({ title: 'Releases', category: 'Work', module: 'issues', multiplicity: 'resource', contexts: ['follow', 'pinned'] });
    openRelease('agentic-os', { buildRef: 'B105' });
    openRelease('agentic-os', { versionId: 'ver_1' });
    openRelease('agentic-os', { releaseId: 'rel_2' });
    openRelease('agentic-os', { buildRef: 'B105', versionId: 'ver_1' });
    expect(h.opened.map(([type, params]) => [type, def.resourceKey!(def.parse(params))])).toEqual([
      ['releases', 'release-build:agentic-os:B105'],
      ['releases', 'release-version:agentic-os:ver_1'],
      ['releases', 'release:agentic-os:rel_2'],
      // a build named with its version: the build is the record shown
      ['releases', 'release-build:agentic-os:B105'],
    ]);
    expect(h.opened.every(([, , opts]) => JSON.stringify(opts) === JSON.stringify({ context: { mode: 'pinned', projectId: 'agentic-os' } }))).toBe(true);
    // with no record it is the project's lists (or the overview): not a resource, so "Open Releases" focuses that one
    expect(def.resourceKey!(def.parse({ projectId: 'agentic-os', tab: 'running' }))).toBeUndefined();
    expect(def.resourceKey!(def.parse({ all: true }))).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it('a saved pinned detail restores exactly its record; a record without its project and malformed values are dropped', () => {
    const def = panelType('releases')!;
    const saved = { projectId: 'lodestone', buildRef: 'B7', tab: 'builds' };
    const restored = def.parse(JSON.parse(JSON.stringify(saved)));
    expect(restored).toEqual(saved);
    expect(def.parse(restored)).toEqual(restored);
    expect(def.titleFor!(restored)).toBe('Build B7');
    expect(def.parse({ buildRef: 'B7', releaseId: 'rel_1', tab: 'everything', all: 'yes', evil: 1 })).toEqual({});
    expect(def.parse({ projectId: 'agentic os', releaseId: '../x' })).toEqual({});
    expect(def.parse({ projectId: 'agentic-os', releaseId: '<b>' })).toEqual({ projectId: 'agentic-os' });
  });
});

describe('opening, pinning and restoring send nothing', () => {
  it('drawing the panel (overview, each tab, each detail, pinned to another project, floated) sends no change', async () => {
    const Panel = (await import('../../panels/ReleasesPanel')).default;
    const base = { panelId: 'p_rel', setParams: () => undefined, visible: true, active: true, setTitle: () => undefined, popout: false };
    for (const [params, context] of [
      [{}, { mode: 'follow', projectId: undefined, workspaceProjectId: undefined }],
      [{ tab: 'versions' }, { mode: 'follow', projectId: 'agentic-os', workspaceProjectId: 'agentic-os' }],
      [{ tab: 'running' }, { mode: 'follow', projectId: 'agentic-os', workspaceProjectId: 'agentic-os' }],
      [{ projectId: 'agentic-os', buildRef: 'B105' }, { mode: 'pinned', projectId: 'agentic-os', workspaceProjectId: 'harbor-echo' }],
      [{ projectId: 'agentic-os', versionId: 'ver_1' }, { mode: 'pinned', projectId: 'agentic-os', workspaceProjectId: 'agentic-os' }],
      [{ projectId: 'lodestone', releaseId: 'rel_2' }, { mode: 'pinned', projectId: 'lodestone', workspaceProjectId: 'agentic-os' }],
      [{ all: true }, { mode: 'follow', projectId: 'agentic-os', workspaceProjectId: 'agentic-os' }],
    ] as const) renderToStaticMarkup(createElement(Panel as never, { ...base, params, context }));
    await new Promise((r) => setTimeout(r, 20));
    expect(requests.filter((r) => r.method !== 'GET')).toEqual([]);
  });

  it('what the panel reads on its own is reads only: every one is a GET', async () => {
    const sample: Record<(typeof RELEASE_READS)[number], () => Promise<unknown>> = {
      projects: () => issuesApi.projects(), versions: () => issuesApi.versions('agentic-os'), version: () => issuesApi.version('agentic-os', 'ver_1'),
      builds: () => issuesApi.builds('agentic-os'), build: () => issuesApi.build('agentic-os', 'B105'), releases: () => issuesApi.releases('agentic-os'),
      runtime: () => issuesApi.runtime('agentic-os'), get: () => issuesApi.get('agentic-os', 'iss_142'), list: () => issuesApi.list({ projectId: 'agentic-os' }),
    };
    const notes: Record<(typeof NOTES_READS)[number], () => Promise<unknown>> = {
      draft: () => issueNotesApi.draft('agentic-os', 'rel_1'), revisions: () => issueNotesApi.revisions('agentic-os', 'rel_1'), preview: () => issueNotesApi.preview('agentic-os', 'ver_1'),
    };
    for (const name of RELEASE_READS) await sample[name]();
    for (const name of NOTES_READS) await notes[name]();
    expect(requests).toHaveLength(RELEASE_READS.length + NOTES_READS.length);
    expect(requests.every((r) => r.method === 'GET' && r.url.startsWith('/api/issues'))).toBe(true);
  });
});

describe('the issues module off', () => {
  it('no Releases panel offered; a saved one is known and says its module is off; openRelease opens nothing', () => {
    setModules(moduleStates({ issues: false }));
    expect(offeredPanelTypes().map((t) => t.type)).not.toContain('releases');
    expect(PANEL_TYPES.map((t) => t.type)).toContain('releases');
    expect(panelModuleOff('releases', { projectId: 'agentic-os', buildRef: 'B105' })).toBe('issues');
    expect(openRelease('agentic-os', { buildRef: 'B105' })).toBeUndefined();
    expect(h.opened).toEqual([]);
    setModules(moduleStates({ issues: true }));
    expect(offeredPanelTypes().map((t) => t.type)).toContain('releases');
    expect(panelModuleOff('releases')).toBeUndefined();
  });
});
