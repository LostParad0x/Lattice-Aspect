import { afterEach, describe, expect, it, vi } from 'vitest';
const fake = vi.hoisted(() => ({ open: vi.fn(() => 'new-panel'), setContext: vi.fn() }));
vi.mock('../dock', () => ({ dock: { ...fake, api: {} } }));
vi.mock('../store', () => ({ useWorkspaces: { getState: () => ({ active: () => ({ panels: {} }) }) } }));
import { setShellNavigator, useApp } from '../../store';
import { makeNavigator } from '../navigation';
afterEach(() => { setShellNavigator(undefined); vi.clearAllMocks(); });
describe('L15 managed creation navigation', () => {
  it('Projects/Command opens exactly one managed flow and carries provider, project and unsent brief', () => {
    const draft = { provider: 'claude' as const, projectId: 'fixture-project', text: 'Keep this as an unsent brief' };
    setShellNavigator(makeNavigator({}));
    useApp.getState().startAgentFrom(draft);
    expect(fake.open).toHaveBeenCalledExactlyOnceWith('new-managed', { provider: 'claude', projectId: 'fixture-project', brief: draft.text }, { another: true });
    expect(fake.setContext).toHaveBeenCalledExactlyOnceWith('new-panel', { mode: 'pinned', projectId: 'fixture-project' });
    // the store keeps no draft of its own (the previous interface's Agents view read one; removed 2026-11-10)
    expect(useApp.getState()).not.toHaveProperty('newAgentDraft');
  });
});
