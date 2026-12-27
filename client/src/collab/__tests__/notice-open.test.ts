import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Package 3A: a collaboration notification opens the shared project in its panel; a record the page does not name opens
 * nothing (it used to fall through to Releases); with the collaboration module off nothing of Shared projects is offered
 * or opened, and the join-link listener is not even mounted.
 */
const h = vi.hoisted(() => ({ calls: [] as Array<[string, ...unknown[]]> }));
vi.mock('../../workspaces/dock', () => {
  const open = (...a: unknown[]) => { h.calls.push(['dock.open', ...a]); return 'p_1'; };
  const focus = (id: string) => { h.calls.push(['dock.focus', id]); };
  return { dock: { open, focus, setContext: () => undefined, api: undefined }, docks: { main: { open, focus, ws: () => undefined, setParams: () => undefined } } };
});
vi.mock('../../issues/open', () => ({ openIssue: (...a: unknown[]) => h.calls.push(['openIssue', ...a]), openIssues: (...a: unknown[]) => h.calls.push(['openIssues', ...a]), openRelease: (...a: unknown[]) => h.calls.push(['openRelease', ...a]), openIssuesBoardFromHome: async () => undefined, openCapture: () => undefined, fileFromMessage: () => undefined, fileFromTask: () => undefined }));

import { setShellNavigator } from '../../store';
import { parseTarget } from '@shared/notifications';
import { moduleStates } from '@shared/modules';
import { openNotice } from '../../notifications/open';
import { setModules, whereModuleOn } from '../../modules';
import { offeredPanelTypes, panelModuleOff } from '../../panels/registry';
import { FRAME_PLACES, SHARED_PLACE } from '../../workspaces/NavRail';
import { paletteEntries } from '../../workspaces/commands';
import { takeCollabRequest } from '../requests';

const SP = 'sp_' + 'c'.repeat(32);
const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel: string) => readFileSync(path.join(here, '..', '..', rel), 'utf8');

// a notification opens a panel only once the workspace is up (the shell has registered its navigator)
beforeEach(() => { h.calls.length = 0; setShellNavigator({} as never); });
afterEach(() => { setModules(undefined); setShellNavigator(undefined); });

describe('a collaboration notification', () => {
  it('its record is kept only with a shared project id; an older or malformed one still brings the window forward', () => {
    expect(parseTarget({ kind: 'app', open: { kind: 'shared-project', projectId: SP } })).toEqual({ kind: 'app', open: { kind: 'shared-project', projectId: SP } });
    expect(parseTarget({ kind: 'app', open: { kind: 'shared-project', projectId: 'proj_1' } })).toEqual({ kind: 'app' });
    expect(parseTarget({ kind: 'app', open: { kind: 'something-new', projectId: SP } })).toEqual({ kind: 'app' });
  });
  it('opens the project in the Shared projects panel and focuses it', () => {
    setModules(moduleStates({}));
    openNotice({ kind: 'app', open: { kind: 'shared-project', projectId: SP } });
    expect(h.calls).toEqual([['dock.open', 'shared-projects', { view: 'projects', projectId: SP }], ['dock.focus', 'p_1']]);
  });
  it('a record naming an invitation or a member keeps it; one with a malformed entity is dropped whole', () => {
    const person = 'pid1_' + 'P'.repeat(43);
    expect(parseTarget({ kind: 'app', open: { kind: 'shared-project', projectId: SP, invitationId: 'inv_used_1' } })).toEqual({ kind: 'app', open: { kind: 'shared-project', projectId: SP, invitationId: 'inv_used_1' } });
    expect(parseTarget({ kind: 'app', open: { kind: 'shared-project', projectId: SP, personId: person } })).toEqual({ kind: 'app', open: { kind: 'shared-project', projectId: SP, personId: person } });
    expect(parseTarget({ kind: 'app', open: { kind: 'shared-project', projectId: SP, invitationId: 'no spaces allowed' } })).toEqual({ kind: 'app' });
    expect(parseTarget({ kind: 'app', open: { kind: 'shared-project', projectId: SP, personId: 'pid1_short' } })).toEqual({ kind: 'app' });
  });
  it('the service\'s notice, read as the page reads it, opens the project and points at the invitation it was about', () => {
    setModules(moduleStates({}));
    // the target exactly as server/collab/projects/notices.ts and the notification center send it (integration.test.ts proves that end)
    const target = parseTarget(JSON.parse(JSON.stringify({ kind: 'app', open: { kind: 'shared-project', projectId: SP, invitationId: 'inv_used_1' } })));
    openNotice(target);
    expect(h.calls).toEqual([['dock.open', 'shared-projects', { view: 'projects', projectId: SP }], ['dock.focus', 'p_1']]);
    // the invitation goes to the panel through its request slot, never into the layout's parameters
    expect(takeCollabRequest()).toEqual({ kind: 'project', projectId: SP, focus: { invitationId: 'inv_used_1' } });
    expect(takeCollabRequest()).toBeUndefined();
  });
  it('opens nothing while the collaboration module is off', () => {
    setModules(moduleStates({ collaboration: false }));
    openNotice({ kind: 'app', open: { kind: 'shared-project', projectId: SP } });
    openNotice({ kind: 'app', open: { kind: 'shared-project', projectId: SP, invitationId: 'inv_1' } });
    expect(h.calls).toEqual([]);
    expect(takeCollabRequest()).toBeUndefined();
  });
  it('Releases opens only for a build or releases record, never for a record the page does not name', () => {
    setModules(moduleStates({}));
    openNotice({ kind: 'app', open: { kind: 'releases', projectId: 'proj_1' } });
    openNotice({ kind: 'app', open: { kind: 'build', projectId: 'proj_1', buildRef: 'B7' } });
    expect(h.calls.map((c) => c[0])).toEqual(['openRelease', 'openRelease']);
    h.calls.length = 0;
    openNotice({ kind: 'app' });
    openNotice({ kind: 'app', open: { kind: 'unknown', projectId: 'proj_1' } });
    expect(h.calls).toEqual([]);
  });
});

describe('with the collaboration module off, the page offers none of Shared projects', () => {
  it('no tool, no place, no palette row; a panel already in a workspace says the module is off', () => {
    setModules(moduleStates({ collaboration: false }));
    expect(offeredPanelTypes().map((t) => t.type)).not.toContain('shared-projects');
    expect(panelModuleOff('shared-projects')).toBe('collaboration');
    expect(whereModuleOn(FRAME_PLACES)).not.toContain(SHARED_PLACE);
    const input = { workspaces: [{ id: 'ws_a', name: 'A', projectId: null }], activeId: 'ws_a', snapshots: [], history: { canUndo: false, canRedo: false }, closed: [], presets: [], starts: [], projects: [], servers: [], panelTypes: [], isMain: true, arrangement: 'landscape' as const, hasActivePanel: false, windowOf: () => undefined };
    expect(paletteEntries({ ...input, shared: false }).some((e) => e.group === 'Shared projects')).toBe(false);
    expect(paletteEntries({ ...input, shared: true }).filter((e) => e.group === 'Shared projects').map((e) => e.cmd)).toEqual(['shared.share', 'shared.join']);
    setModules(moduleStates({}));
    expect(offeredPanelTypes().map((t) => t.type)).toContain('shared-projects');
    expect(whereModuleOn(FRAME_PLACES)).toContain(SHARED_PLACE);
  });
  it('the join-link listener is mounted only once the page knows the module is on, and every command asks first', () => {
    expect(source('workspaces/Shell.tsx')).toContain("{ready && moduleOn('collaboration') ? <Suspense fallback={null}><JoinLinks /></Suspense> : null}");
    expect(source('workspaces/Shell.tsx')).toContain("const JoinLinks = lazy(() => import('../collab/JoinLinks'));");
    const commands = source('workspaces/commands.ts');
    expect(commands.match(/if \(!moduleOn\('collaboration'\)\) return false;/g)).toHaveLength(2);
    expect(source('notifications/open.ts')).toContain("if (!moduleOn('collaboration')) return;");
  });
});
