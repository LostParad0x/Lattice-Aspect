import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { useApp } from '../../store';
import { configFrom, newDraft } from '../../teams/permissions';
import { agentDefaultsOf, type AgentDefaults } from '@shared/access';
import { localTeammateConfig } from '@shared/local-team';
import { AddToTeamView } from '../LocalTeam';
import { localServerView } from '../../agents/local-server';
import { modelDown } from '../../workspaces/AgentStrip';

/**
 * Add it to my team (2026-11-23): the agent it makes has exactly the configuration New agent's own form makes for a new
 * Local · Strata agent with nothing changed, under every starting point the owner can set in Settings, "Your agents"; and
 * the button's states as drawn.
 */

const before = useApp.getState().ws;
afterEach(() => useApp.setState({ ws: before }));
const withDefaults = (agentDefaults: AgentDefaults | undefined) => useApp.setState({ ws: { ...(before ?? {}), preferences: { ...(before?.preferences ?? {}), ...(agentDefaults ? { agentDefaults } : {}) } } as never });

describe('Add it to my team: the agent New agent would make', () => {
  const STARTS: Array<AgentDefaults | undefined> = [undefined, { network: 'on' }, { access: 'standard' }, { approvals: 'trusted' }, { access: 'standard', network: 'on', approvals: 'trusted' }, { access: 'standard', network: 'on', approvals: 'trusted', connections: 'all' }, { connections: 'all' }];
  for (const start of STARTS) {
    it(`the same configuration as New agent's form with ${start ? JSON.stringify(start) : 'no starting point'}`, () => {
      withDefaults(start);
      const form = { ...configFrom('local', { model: 'strata:qwen3.5-9b' }, newDraft('local')), localEndpoint: 'profile-abc12345' };
      expect(localTeammateConfig('qwen3.5-9b', 'profile-abc12345', agentDefaultsOf(start))).toEqual(form);
    });
  }
});

describe('an agent whose model is stopped', () => {
  it('its conversation says so plainly with the profile\'s own Start; its card in the strip says so too', () => {
    const stopped = { id: 'profile-abc12345', label: 'Qwen3.5 9B', host: '127.0.0.1:9931', state: 'not-running' as const, canStart: true, canStop: false, timeoutSec: 60, contextTokens: 131072, profile: true as const };
    expect(localServerView(stopped)).toMatchObject({ tone: 'warn', text: 'Qwen3.5 9B is not running, so this model cannot reply. It is set up for 131,072 tokens. Start it, then send.', start: 'Start Qwen3.5 9B', sendBlocked: true });
    const member = { session: { provider: 'local', config: { model: 'strata:qwen3.5-9b', localEndpoint: 'profile-abc12345' } } } as never;
    expect(modelDown(member, [stopped])).toBe('Its model, Qwen3.5 9B, isn’t running. Open it to start it.');
    expect(modelDown(member, [{ ...stopped, state: 'running' }])).toBeUndefined();
    expect(modelDown({ session: { provider: 'codex', config: { model: 'x' } } } as never, [stopped])).toBeUndefined();
  });
});

describe('Add it to my team: the button', () => {
  const html = (p: Parameters<typeof AddToTeamView>[0]) => renderToStaticMarkup(createElement(AddToTeamView, p));
  it('offers to add the model, says nothing is sent, and once one is on the team opens it instead', () => {
    const add = html({ endpoint: 'profile-abc12345', name: 'Qwen3.5 9B' });
    expect(add).toContain('aria-label="Add it to my team: Qwen3.5 9B"');
    expect(add).toContain('title="One click makes it an agent of yours and opens its conversation. Nothing is sent until you write the first message."');
    expect(add).toContain('Add it to my team</button>');
    const quiet = html({ endpoint: 'profile-abc12345', name: 'Qwen3.5 9B', look: 'quiet' });
    expect(quiet).toContain('class="ide-link lt-add"');
    expect(quiet).not.toContain('<svg');
    const team = [{ endpoint: 'profile-other000', id: 'o'.repeat(32), key: 'local:o', title: 'Other' }, { endpoint: 'profile-abc12345', id: 'a'.repeat(32), key: 'local:a', title: 'Qwen3.5 9B' }];
    const open = html({ endpoint: 'profile-abc12345', name: 'Qwen3.5 9B', team });
    expect(open).toContain('>Talk to Qwen3.5 9B</button>');
    expect(open).toContain('>Add another agent on it</button>');
    expect(html({ endpoint: 'profile-abc12345', name: 'Qwen3.5 9B', busy: true })).toMatch(/disabled=""[^>]*>.*Adding…<\/button>/);
    expect(html({ endpoint: 'profile-abc12345', name: 'Qwen3.5 9B', refusal: 'Qwen3.5 9B is not running, so it cannot join your team yet. Start it, then add it. Nothing was created.' })).toContain('role="alert">Qwen3.5 9B is not running');
  });
});
