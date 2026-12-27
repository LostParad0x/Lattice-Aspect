import { describe, expect, it } from 'vitest';
import { call, testApp } from './helpers.js';

// What a new agent's form starts with (Settings, "Your agents", 2026-11-10; shared/access.ts AgentDefaults): a
// preference of the app's own page. It is only a starting point for a form, so it starts, changes and grants nothing.
describe('the new-agent starting point', () => {
  it('is absent until chosen, keeps each choice by itself, and goes back to the runtime\'s own start', async () => {
    const { app, ctx } = testApp();
    expect(ctx.store.state.preferences.agentDefaults).toBeUndefined();
    expect((await call(app, 'PATCH', '/api/preferences', { agentDefaults: { network: 'on' } })).json.agentDefaults).toEqual({ network: 'on' });
    expect((await call(app, 'PATCH', '/api/preferences', { agentDefaults: { access: 'standard' } })).json.agentDefaults).toEqual({ access: 'standard', network: 'on' });
    expect(ctx.store.state.preferences.agentDefaults).toEqual({ access: 'standard', network: 'on' });
    // another preference leaves it as it is
    expect((await call(app, 'PATCH', '/api/preferences', { reducedMotion: 'on' })).json.agentDefaults).toEqual({ access: 'standard', network: 'on' });
    expect((await call(app, 'PATCH', '/api/preferences', { agentDefaults: { network: 'runtime' } })).json.agentDefaults).toEqual({ access: 'standard' });
    const back = await call(app, 'PATCH', '/api/preferences', { agentDefaults: { access: 'runtime' } });
    expect(back.status).toBe(200);
    expect('agentDefaults' in back.json).toBe(false);
    expect(ctx.store.state.preferences.agentDefaults).toBeUndefined();
  });

  it('approvals (the owner, 2026-11-10): Trusted kept by itself and with the others, and back to each runtime\'s own asking', async () => {
    const { app, ctx } = testApp();
    expect((await call(app, 'PATCH', '/api/preferences', { agentDefaults: { approvals: 'trusted' } })).json.agentDefaults).toEqual({ approvals: 'trusted' });
    expect((await call(app, 'PATCH', '/api/preferences', { agentDefaults: { access: 'standard', network: 'on' } })).json.agentDefaults).toEqual({ access: 'standard', network: 'on', approvals: 'trusted' });
    expect((await call(app, 'PATCH', '/api/preferences', { agentDefaults: { approvals: 'runtime' } })).json.agentDefaults).toEqual({ access: 'standard', network: 'on' });
    expect(ctx.store.state.preferences.agentDefaults).toEqual({ access: 'standard', network: 'on' });
    // it gives no grant either
    expect(ctx.trust.grants.all()).toEqual([]);
  });

  it('takes nothing but the three choices', async () => {
    const { app, ctx } = testApp();
    for (const bad of [{ access: 'restricted' }, { network: 'ask' }, { approvals: 'scoped' }, { approvals: 'ask' }, { access: 'standard', approvals: true }, { policy: 'workspace' }, { network: true }, 'standard']) {
      expect((await call(app, 'PATCH', '/api/preferences', { agentDefaults: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect(ctx.store.state.preferences.agentDefaults).toBeUndefined();
  });

  it('gives no grant and writes nothing to the trust model\'s state', async () => {
    const { app, ctx } = testApp();
    await call(app, 'PATCH', '/api/preferences', { agentDefaults: { access: 'standard', network: 'on' } });
    expect(ctx.trust.grants.all()).toEqual([]);
    expect((await call(app, 'GET', '/api/trust/grants')).json.grants).toEqual([]);
  });
});
