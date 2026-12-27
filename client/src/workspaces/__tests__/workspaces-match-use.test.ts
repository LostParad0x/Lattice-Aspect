import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const marked = vi.fn();
vi.mock('../dock', () => ({ dock: { switchTo: vi.fn(), createFromTemplate: vi.fn(), openTeamLayout: vi.fn(), api: undefined }, docks: { byWorkspace: vi.fn(() => ({ markRecordsChanged: marked })) } }));
import type { WorkspaceRecord } from '@shared/workspaces';
import { dock } from '../dock';
import { MODES, modeOf, pickWorkspace, switchMode } from '../modes';
import { MAIN_STARTS, startingPoints } from '../templates';
import { useWorkspaces } from '../store';
import { useApp, type AskRequest, type AskResult } from '../../store';

/**
 * The workspaces match use (2026-11-03, the daily-use audit): a mode never makes a workspace behind the owner’s back, an
 * arrangement he built can be the mode's, and his saved starting points come first.
 */
const ws = (id: string, templateId: string, extra: Partial<WorkspaceRecord> = {}): WorkspaceRecord => ({ id, name: id, templateId, projectId: null, layout: null, panels: {}, createdAt: '2026-11-03T00:00:00Z', updatedAt: '2026-11-03T00:00:00Z', revision: 1, ...extra });
const mode = (id: string) => MODES.find((m) => m.id === id)!;
let asked: AskRequest[] = [];
const answer = (r: AskResult) => useApp.setState({ ask: async (req: AskRequest) => (asked.push(req), r) });

beforeEach(() => {
  asked = [];
  vi.mocked(dock.createFromTemplate).mockClear();
  vi.mocked(dock.switchTo).mockClear();
  marked.mockClear();
  useApp.setState({ toast: vi.fn() });
  // The owner’s own: an Empty workspace with tools he placed by hand, and nothing of the Build mode
  useWorkspaces.setState({ workspaces: [ws('mine', 'empty', { name: 'Mine' }), ws('res', 'research')], activeId: 'mine' });
});
afterEach(() => vi.unstubAllGlobals());

describe('picking a mode with no workspace of it', () => {
  it('asks first, and Cancel makes nothing (the old switchMode made one at once)', async () => {
    answer({ ok: false });
    await switchMode('build');
    expect(asked).toHaveLength(1);
    expect(asked[0]!.choices!.map((c) => c.label)).toEqual(['Use this workspace as Build', 'Open a new Build workspace']);
    expect(dock.createFromTemplate).not.toHaveBeenCalled();
    expect(useWorkspaces.getState().workspaces.find((w) => w.id === 'mine')?.modeId).toBeUndefined();
  });

  it('"Use this workspace as Build" records the mode and moves nothing', async () => {
    answer({ ok: true, choice: 'use' });
    const before = useWorkspaces.getState().workspaces.find((w) => w.id === 'mine')!;
    await switchMode('build');
    const after = useWorkspaces.getState().workspaces.find((w) => w.id === 'mine')!;
    expect(after.modeId).toBe('build');
    expect({ ...after, modeId: undefined }).toEqual({ ...before, modeId: undefined });
    expect(marked).toHaveBeenCalledTimes(1);
    expect(dock.createFromTemplate).not.toHaveBeenCalled();
    expect(modeOf(after)?.id).toBe('build');
    // and the next time Build is picked from elsewhere, it is the one opened, without asking
    useWorkspaces.setState({ activeId: 'res' });
    asked = [];
    await switchMode('build');
    expect(asked).toHaveLength(0);
    expect(dock.switchTo).toHaveBeenCalledWith('mine');
  });

  it('"Open a new Build workspace" makes one only then', async () => {
    answer({ ok: true, choice: 'new' });
    await switchMode('build');
    expect(dock.createFromTemplate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(dock.createFromTemplate).mock.calls[0]![0]).toMatch(/^build-ide/);
  });

  it('a chosen mode outranks the template’s and counts as one of the mode’s own', () => {
    expect(modeOf(ws('a', 'research', { modeId: 'monitor' }))?.id).toBe('monitor');
    expect(modeOf(ws('a', 'empty', { modeId: 'not-a-mode' }))).toBeUndefined();
    const chosen = ws('c', 'empty', { modeId: 'build' });
    expect(pickWorkspace(mode('build'), [ws('old', 'build'), chosen], undefined, { old: 5 })?.id).toBe('c');
  });
});

describe('starting points', () => {
  const mine = { id: 'ut_a', name: 'My cockpit', panels: [{ key: 'p_t1', type: 'canvas', context: 'follow' as const }], layout: null, createdAt: 'x', updatedAt: 'x' };
  it('list Robin’s own first, then Coordinate, Build and Empty; Team only when a team exists', () => {
    const none = startingPoints([], false);
    expect(none.main.map((t) => t.id)).toEqual(MAIN_STARTS);
    expect(none.main.map((t) => t.name)).toEqual(['Coordinate', 'Build', 'Empty']);
    expect(none.more.some((t) => t.id === 'team')).toBe(false);
    expect(startingPoints([], true).more.some((t) => t.id === 'team')).toBe(true);
    const withMine = startingPoints([mine], false);
    expect(withMine.main[0]).toMatchObject({ id: 'ut_a', name: 'My cockpit', user: true, count: 1 });
    expect([...withMine.main, ...withMine.more].filter((t) => t.id === 'coordinate')).toHaveLength(1);
  });
  it('Coordinate is the arrangement Robin built: Canvas | Conversation | Live Activity', async () => {
    const { template } = await import('../templates');
    expect(template('coordinate')!.panels.map((p) => p.type)).toEqual(['canvas', 'conversation', 'activity']);
  });
});
