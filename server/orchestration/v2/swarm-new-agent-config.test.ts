import { describe, expect, it } from 'vitest';
import { permissionProblem, type AgentDefaults } from '../../../shared/access.js';
import { nebulaConfigProblem } from '../../agents/managed/antigravity.js';
import { scopedAgentConfig } from './live-bridges.js';

/**
 * A swarm's new agents are configured as the app configures any new managed agent (the Swarm redesign, 2026-12-09): the
 * runtime's own start with the owner's starting point applied, or the filesystem mode the person chose on Ground rules.
 * Until then every new swarm agent was forced to Project Restricted with its network off.
 */
const OWNER: AgentDefaults = { access: 'standard', network: 'on', approvals: 'trusted' };
const RUNTIMES = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local'] as const;

describe('a swarm agent starts where any new agent starts', () => {
  it('with no starting point each runtime keeps its own start, and every configuration is one its runtime accepts', () => {
    for (const provider of RUNTIMES) {
      for (const role of ['edit', 'review', 'test', 'coordinate'] as const) {
        const config = scopedAgentConfig(provider, 'm', role, {}, undefined);
        expect(permissionProblem(provider, config), `${provider} ${role}`).toBeUndefined();
      }
    }
    expect(scopedAgentConfig('claude', 'm', 'edit', {}, undefined)).toMatchObject({ access: 'restricted', network: 'off', role: 'edit', policy: 'workspace' });
    expect(scopedAgentConfig('codex', 'm', 'edit', {}, undefined)).toMatchObject({ access: 'standard' });
    expect(scopedAgentConfig('grok', 'm', 'edit', {}, undefined)).toMatchObject({ access: 'standard' });
    expect(scopedAgentConfig('opencode', 'm', 'edit', {}, undefined)).toMatchObject({ access: 'standard', network: 'on' });
    expect(scopedAgentConfig('claude', 'm', 'edit', {}, undefined).approvals).toBeUndefined();
  });

  it('with the owner\'s starting point (Standard Local, network on, Trusted) a new swarm agent gets exactly that, on every runtime that offers it', () => {
    for (const provider of RUNTIMES) {
      const config = scopedAgentConfig(provider, 'm', 'edit', {}, OWNER);
      expect(permissionProblem(provider, config), provider).toBeUndefined();
      expect(config.access, provider).toBe('standard');
    }
    expect(scopedAgentConfig('claude', 'm', 'review', {}, OWNER)).toMatchObject({ access: 'standard', network: 'on', approvals: 'trusted' });
    expect(scopedAgentConfig('codex', 'm', 'coordinate', {}, OWNER)).toMatchObject({ access: 'standard', approvals: 'trusted' });
  });

  it('the person\'s choice on Ground rules wins: kept to their copies is Project Restricted, with what that mode holds', () => {
    const config = scopedAgentConfig('claude', 'm', 'edit', { access: 'restricted' }, OWNER);
    expect(config).toMatchObject({ access: 'restricted' });
    expect(config.approvals).toBeUndefined();
    expect(permissionProblem('claude', config)).toBeUndefined();
    expect(scopedAgentConfig('claude', 'm', 'edit', { access: 'restricted' }, undefined)).toMatchObject({ access: 'restricted', network: 'off' });
    // and the other way: Standard Local chosen for a runtime that starts confined, with no starting point of the owner's
    const open = scopedAgentConfig('claude', 'm', 'edit', { access: 'standard' }, undefined);
    expect(open.access).toBe('standard');
    expect(permissionProblem('claude', open)).toBeUndefined();
  });

  it('a runtime that cannot be kept to its copy is refused, in plain words, when the person chose that; never silently widened', () => {
    for (const provider of ['grok', 'opencode'] as const) {
      let caught: unknown;
      try { scopedAgentConfig(provider, 'm', 'edit', { access: 'restricted' }, undefined); } catch (err) { caught = err; }
      expect(caught).toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/can’t be kept to its own copy on this PC/) });
    }
  });

  it('a Gemini Coordinator takes the Review role, as a team\'s does, and agy accepts it in both modes', () => {
    const restricted = scopedAgentConfig('antigravity', 'm', 'coordinate', {}, undefined);
    expect(restricted).toMatchObject({ role: 'review', policy: 'review', access: 'restricted' });
    expect(nebulaConfigProblem(restricted)).toBeUndefined();
    const standard = scopedAgentConfig('antigravity', 'm', 'coordinate', {}, OWNER);
    expect(standard).toMatchObject({ role: 'review', access: 'standard', approvals: 'trusted' });
    expect(nebulaConfigProblem(standard)).toBeUndefined();
    // a Coordinator on another runtime keeps the Coordinate role; Grok and Local lead from Review too, and test from Edit
    expect(scopedAgentConfig('claude', 'm', 'coordinate', {}, undefined).role).toBe('coordinate');
    expect(scopedAgentConfig('grok', 'm', 'coordinate', {}, undefined).role).toBe('review');
    expect(scopedAgentConfig('local', 'm', 'coordinate', {}, undefined).role).toBe('review');
    expect(scopedAgentConfig('grok', 'm', 'test', {}, undefined).role).toBe('edit');
  });
});
