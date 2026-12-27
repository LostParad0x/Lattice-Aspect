import { describe, expect, it, vi } from 'vitest';
import { builtinRevision, builtinTheme } from '@shared/themes';

const sent = vi.hoisted(() => [] as Array<{ method: string; url: string; body: Record<string, unknown> }>);
vi.mock('../../api', () => ({ request: async (method: string, url: string, body: Record<string, unknown>) => { sent.push({ method, url, body }); return {}; } }));

/**
 * The bodies the page sends match the routes' strict schemas (server/themes/routes.ts): a scope's fields sit at the top of
 * the body (`scope: 'workspace', workspaceId`), never nested. The walkthrough found every Save & apply refused with
 * "Validation failed" because the studio sent `scope: { scope, workspaceId }` (2026-11-21).
 */
describe('the theme routes’ bodies', () => {
  const appearance = builtinTheme('signal')!.appearance;
  const base = { themeId: 'signal', revision: builtinRevision(builtinTheme('signal')!) };

  it('puts the scope’s fields at the top for Save & apply and for an assignment', async () => {
    const { themesApi } = await import('../api');
    sent.length = 0;
    await themesApi.saveAndApply({ name: 'Mine', appearance, base, scope: { scope: 'workspace', workspaceId: 'ws_a' }, assignmentsRev: 3 });
    await themesApi.saveAndApply({ name: 'Mine', appearance, base, scope: { scope: 'app' }, assignmentsRev: 3 });
    await themesApi.assign({ scope: 'client' }, null, 4);
    const [ws, app, client] = sent;
    expect(ws!.body).toMatchObject({ scope: 'workspace', workspaceId: 'ws_a', assignmentsRev: 3, name: 'Mine' });
    expect(app!.body.scope).toBe('app');
    expect('workspaceId' in app!.body).toBe(false);
    expect(client!.body).toMatchObject({ scope: 'client', binding: null, baseRev: 4 });
    for (const s of sent) expect(typeof s.body.scope).toBe('string');
  });
});
