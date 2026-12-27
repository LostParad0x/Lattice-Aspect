import { beforeEach, describe, expect, it, vi } from 'vitest';
import { builtinRecords, builtinRevision, builtinTheme, type ThemeAssignments, type ThemeBinding, type ThemesPayload } from '@shared/themes';

const api = vi.hoisted(() => ({ load: vi.fn(), assign: vi.fn(), legacy: vi.fn() }));
vi.mock('../api', () => ({ themesApi: api }));
class FakeApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
vi.mock('../../api', () => ({ ApiError: FakeApiError }));

const ref = (id: string) => ({ themeId: id, revision: builtinRevision(builtinTheme(id)!) });
const fixed = (id: string): ThemeBinding => ({ mode: 'fixed', ref: ref(id) });
const payload = (a: Partial<ThemeAssignments> = {}, more: Partial<ThemesPayload> = {}): ThemesPayload => ({ schemaVersion: 1, themes: builtinRecords(), assignments: { rev: 4, workspaces: {}, clients: {}, ...a }, profile: 'desktop', ...more });

async function fresh(state: ThemesPayload | undefined, prefersDark = true) {
  vi.resetModules();
  vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined }, matchMedia: (q: string) => ({ matches: q.includes('dark') ? prefersDark : false, addEventListener: () => undefined }) });
  api.assign.mockReset();
  api.load.mockReset();
  const { useThemes } = await import('../runtime');
  useThemes.setState({ payload: state, status: state ? 'ready' : 'loading', prefersDark });
  api.assign.mockImplementation(async (scope: { scope: string; workspaceId?: string }, binding: ThemeBinding | null) => {
    const cur = useThemes.getState().payload!;
    const a = { ...cur.assignments, rev: cur.assignments.rev + 1, workspaces: { ...cur.assignments.workspaces }, clients: { ...cur.assignments.clients } };
    if (scope.scope === 'app') { if (binding) a.app = binding; else delete a.app; }
    else if (scope.scope === 'workspace') { if (binding) a.workspaces[scope.workspaceId!] = binding; else delete a.workspaces[scope.workspaceId!]; }
    else if (binding) a.clients.desktop = binding; else delete a.clients.desktop;
    return { assignments: a, state: { ...cur, assignments: a } };
  });
  return { ...(await import('../actions')), useThemes };
}

beforeEach(() => vi.unstubAllGlobals());

describe('applying a saved theme', () => {
  it('names the assignments it read, and sets one fixed theme for the scope', async () => {
    const { applySaved, useThemes } = await fresh(payload());
    const out = await applySaved({ scope: 'workspace', workspaceId: 'ws-a' }, ref('ember'));
    expect(out.ok).toBe(true);
    expect(api.assign).toHaveBeenCalledWith({ scope: 'workspace', workspaceId: 'ws-a' }, fixed('ember'), 4);
    expect(useThemes.getState().payload!.assignments.workspaces['ws-a']).toEqual(fixed('ember'));
    expect(useThemes.getState().payload!.assignments.app).toBeUndefined();
  });

  it('takes the side of its own kind where the scope follows the system, and leaves the other side', async () => {
    const { applySaved } = await fresh(payload({ app: { mode: 'system', dark: ref('signal'), light: ref('paper') } }));
    await applySaved({ scope: 'app' }, ref('ember'));
    expect(api.assign).toHaveBeenLastCalledWith({ scope: 'app' }, { mode: 'system', dark: ref('ember'), light: ref('paper') }, 4);
  });

  it('reads the choices again when another window changed them, and says to try once more', async () => {
    const { applySaved, useThemes } = await fresh(payload());
    api.assign.mockRejectedValueOnce(new FakeApiError('changed elsewhere', 409));
    api.load.mockResolvedValue(payload({ rev: 9, app: fixed('contrast') }));
    const out = await applySaved({ scope: 'app' }, ref('ember'));
    expect(out).toMatchObject({ ok: false, conflict: true });
    expect(api.load).toHaveBeenCalledTimes(1);
    // nothing of the other window's change was overwritten
    expect(useThemes.getState().payload!.assignments.app).toEqual(fixed('contrast'));
  });

  it('saves nothing while the service has not answered, or when themes are read-only', async () => {
    const waiting = await fresh(undefined);
    expect(await waiting.applySaved({ scope: 'app' }, ref('ember'))).toMatchObject({ ok: false });
    const frozen = await fresh(payload({}, { readOnly: true }));
    expect(await frozen.clearScope({ scope: 'app' })).toMatchObject({ ok: false });
    expect(api.assign).not.toHaveBeenCalled();
  });
});

describe('following the system', () => {
  it('starts with Signal for dark and Paper for light, keeping the theme the scope had on its own side', async () => {
    const { followSystem } = await fresh(payload({ app: fixed('ember') }));
    await followSystem({ scope: 'app' }, true);
    expect(api.assign).toHaveBeenLastCalledWith({ scope: 'app' }, { mode: 'system', dark: ref('ember'), light: ref('paper') }, 4);
    const light = await fresh(payload({ app: fixed('paper') }));
    await light.followSystem({ scope: 'app' }, true);
    expect(api.assign).toHaveBeenLastCalledWith({ scope: 'app' }, { mode: 'system', dark: ref('signal'), light: ref('paper') }, 4);
  });

  it('goes back to one theme: the one the system is showing now', async () => {
    const { followSystem } = await fresh(payload({ app: { mode: 'system', dark: ref('contrast'), light: ref('paper') } }), false);
    await followSystem({ scope: 'app' }, false);
    expect(api.assign).toHaveBeenLastCalledWith({ scope: 'app' }, fixed('paper'), 4);
  });

  it('clears a scope without touching the library or the other scopes', async () => {
    const { clearScope, useThemes } = await fresh(payload({ app: fixed('ember'), clients: { desktop: fixed('paper') } }));
    await clearScope({ scope: 'client' });
    const st = useThemes.getState().payload!;
    expect(st.assignments.clients).toEqual({});
    expect(st.assignments.app).toEqual(fixed('ember'));
    expect(st.themes).toHaveLength(5);
  });
});
