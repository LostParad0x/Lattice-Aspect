import { expect, it, vi } from 'vitest';
import GraphPanel from '../GraphPanel';

const maps = vi.hoisted(() => [
  { namespace: 'vault', kind: 'markdown-links', importedAt: 'first', status: 'ready', nodeCount: 2, edgeCount: 1 },
  { namespace: 'pier', kind: 'graphify', projectId: 'p', importedAt: 'first', status: 'ready', nodeCount: 2, edgeCount: 1 },
]);
vi.mock('../../workspaces/hooks', () => ({
  useGraphs: () => maps,
  useProjects: () => [{ id: 'p' }, { id: 'q' }],
}));

it('keeps a hidden map mounted but discards the selection and its file action across map, project and revision changes', () => {
  // The outer panel resolves the map. React keeps the inner view only while its key is unchanged.
  const view = (projectId: string, ns?: string, visible = true) => GraphPanel({
    panelId: 'graph', params: { ns }, context: { mode: 'follow', projectId, workspaceProjectId: projectId },
    active: visible, visible, popout: false, setParams: vi.fn(), setTitle: vi.fn(),
  });
  const code = view('p');
  expect(code.key).not.toBeNull();
  expect(view('p', 'pier', false).key).toBe(code.key);
  expect(view('p', 'vault').key).not.toBe(code.key);
  expect(view('q').key).toBe(view('p', 'vault').key);
  expect(view('p', 'removed').key).not.toBe(code.key);
  maps[1]!.importedAt = 'rebuilt';
  expect(view('p').key).not.toBe(code.key);
});
