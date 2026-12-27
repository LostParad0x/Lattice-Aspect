import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from '../voice/commands';
import { workspaceCommandDeps } from './command-deps';

const page = vi.hoisted(() => ({
  ws: { projects: [] as { id: string; archived?: boolean }[] },
  refresh: vi.fn<() => Promise<void>>(),
  selectProject: vi.fn(),
  openProject: vi.fn(),
  activeId: 'a',
  activePanelId: 'voice',
  active: () => ({ id: page.activeId }),
  api: {},
  open: vi.fn<() => string | undefined>(),
}));
vi.mock('../store', () => ({ useApp: { getState: () => page } }));
vi.mock('./store', () => ({ useWorkspaces: { getState: () => page } }));
vi.mock('./dock', () => ({ dock: page }));

describe('a project requested by voice or agent navigation', () => {
  const show = () => runCommand({ id: 'command', type: 'open-project', projectId: 'blue' }, workspaceCommandDeps);
  beforeEach(() => {
    vi.resetAllMocks();
    page.activeId = 'a';
    page.api = {};
    page.ws.projects = [{ id: 'harbor' }];
    page.open.mockReturnValue('projects');
  });

  it('loads a project added elsewhere before pinning its detail page and selecting it', async () => {
    page.refresh.mockImplementation(async () => { page.ws.projects.push({ id: 'blue' }); });
    expect(await show()).toEqual({ ok: true });
    expect(page.refresh).toHaveBeenCalledOnce();
    expect(page.open).toHaveBeenCalledWith('projects', { projectId: 'blue' }, { from: 'voice' });
    expect(page.selectProject).toHaveBeenCalledWith('blue');
    expect(await show()).toEqual({ ok: true });
    expect(page.refresh).toHaveBeenCalledOnce();
  });

  it('does not acknowledge a missing or archived project or a dock refusal', async () => {
    expect(await show()).toMatchObject({ ok: false });
    page.ws.projects.push({ id: 'blue', archived: true });
    expect(await show()).toMatchObject({ ok: false });
    expect(page.open).not.toHaveBeenCalled();
    page.ws.projects[1]!.archived = false;
    page.open.mockReturnValue(undefined);
    expect(await show()).toMatchObject({ ok: false });
    expect(page.selectProject).not.toHaveBeenCalled();
  });

  it('never redirects a delayed open into a different workspace or window', async () => {
    for (const change of [() => { page.activeId = 'b'; }, () => { page.api = {}; }]) {
      page.ws.projects = [];
      page.refresh.mockImplementation(async () => { page.ws.projects.push({ id: 'blue' }); change(); });
      expect(await show()).toMatchObject({ ok: false });
    }
    expect(page.open).not.toHaveBeenCalled();
    expect(page.selectProject).not.toHaveBeenCalled();
  });
});
