import { describe, expect, it } from 'vitest';
import { agentDefaultsOf, effectiveApprovals, permissionOptions, permissionProblem, startingPermissions } from './access.js';
import { WHOLE_VAULT_FOR_AGENTS, describeGrant, givesAgentsWholeVault, grantProblem, grantsSchemaFor } from './trust.js';

// The owner's two standing choices (Settings, "Your agents", 2026-11-10): what a new agent's form starts with, and the
// one grant that lets every agent the app runs read the whole vault.
describe('what a new agent starts with', () => {
  it('reads only the three keys, each with its one value', () => {
    expect(agentDefaultsOf(undefined)).toBeUndefined();
    expect(agentDefaultsOf({})).toBeUndefined();
    expect(agentDefaultsOf({ access: 'runtime', network: 'runtime', approvals: 'runtime' })).toBeUndefined();
    expect(agentDefaultsOf({ access: 'restricted', network: 'ask', approvals: 'scoped' })).toBeUndefined();
    expect(agentDefaultsOf({ access: 'standard' })).toEqual({ access: 'standard' });
    // approvals (the owner, 2026-11-10): Trusted is the one value it takes
    expect(agentDefaultsOf({ approvals: 'trusted' })).toEqual({ approvals: 'trusted' });
    expect(agentDefaultsOf({ access: 'standard', network: 'on', approvals: 'trusted', policy: 'workspace' })).toEqual({ access: 'standard', network: 'on', approvals: 'trusted' });
    expect(agentDefaultsOf('standard')).toBeUndefined();
  });

  it('with no choice made, every runtime starts as it always did', () => {
    for (const provider of ['claude', 'codex', 'antigravity', 'local', 'grok', 'cursor'] as const) {
      expect(startingPermissions(provider, { access: 'restricted', network: 'off', approvals: 'ask' }, undefined)).toEqual({ access: 'restricted', network: 'off', approvals: 'ask' });
      // without a stated approval, the runtime's own (shared/access.ts effectiveApprovals)
      expect(startingPermissions(provider, { access: 'restricted', network: 'off' }, undefined)).toEqual({ access: 'restricted', network: 'off', approvals: effectiveApprovals(provider, {}) });
    }
  });

  it('Standard Local only for a runtime that offers both modes; the network on only where the runtime offers it', () => {
    const open = { access: 'standard', network: 'on' } as const;
    // Claude and Gemini start confined and can be chosen open
    // approvals are left as each runtime starts while the owner has not chosen Trusted
    expect(startingPermissions('claude', { access: 'restricted', network: 'off' }, open)).toEqual({ access: 'standard', network: 'on', approvals: 'ask' });
    expect(startingPermissions('antigravity', { access: 'restricted', network: 'off' }, open)).toEqual({ access: 'standard', network: 'on', approvals: 'scoped' });
    // Codex starts in Standard Local already; its network goes on
    expect(startingPermissions('codex', { access: 'standard', network: 'off' }, open)).toEqual({ access: 'standard', network: 'on', approvals: 'scoped' });
    // Local follows its sub-runtime: Strata offers Standard Local since 2026-11-11 (its command tool), so the owner's
    // starting point opens it there, its network On; a new user (no starting point) stays in Project Restricted
    expect(startingPermissions('local', { access: 'restricted', network: 'off' }, open)).toEqual({ access: 'standard', network: 'on', approvals: 'ask' });
    expect(startingPermissions('local', { access: 'restricted', network: 'off' }, undefined)).toEqual({ access: 'restricted', network: 'off', approvals: 'ask' });
    // the network alone: Claude stays confined with its web tools on; Gemini confined has no network setting
    expect(startingPermissions('claude', { access: 'restricted', network: 'off' }, { network: 'on' })).toEqual({ access: 'restricted', network: 'on', approvals: 'ask' });
    expect(startingPermissions('antigravity', { access: 'restricted', network: 'off' }, { network: 'on' })).toEqual({ access: 'restricted', network: 'off', approvals: 'scoped' });
    // the files alone: the network is left as the runtime starts
    expect(startingPermissions('claude', { access: 'restricted', network: 'off' }, { access: 'standard' })).toEqual({ access: 'standard', network: 'off', approvals: 'ask' });
  });

  it('reaches every runtime that can honour it, including Grok (2026-11-10: Grok\'s network On is offered now)', () => {
    const open = { access: 'standard', network: 'on' } as const;
    // each runtime's own start, as its form drafts it (shared/crew-runtimes.ts crewDefaultNetwork; Local by sub-runtime)
    const starts = {
      claude: { access: 'restricted', network: 'off' },
      codex: { access: 'standard', network: 'off' },
      antigravity: { access: 'restricted', network: 'off' },
      grok: { access: 'standard', network: 'off' },
      strata: { access: 'restricted', network: 'off' },
      hermes: { access: 'standard', network: 'on' },
    } as const;
    const got = Object.fromEntries(Object.entries(starts).map(([name, start]) => {
      const provider = name === 'strata' || name === 'hermes' ? 'local' : name as 'claude' | 'codex' | 'antigravity' | 'grok';
      // a Hermes form states its mode and network (the model chose them); a Strata form states nothing
      return [name, startingPermissions(provider, start, open, name === 'hermes' ? { access: 'standard', network: 'on' } : {})];
    }));
    expect(got).toEqual({
      claude: { access: 'standard', network: 'on', approvals: 'ask' },
      codex: { access: 'standard', network: 'on', approvals: 'scoped' },
      antigravity: { access: 'standard', network: 'on', approvals: 'scoped' },
      grok: { access: 'standard', network: 'on', approvals: 'ask' },
      // Strata honours both since 2026-11-11: Standard Local (its command tool), with its network On
      strata: { access: 'standard', network: 'on', approvals: 'ask' },
      hermes: { access: 'standard', network: 'on', approvals: 'ask' },
    });
    // every one it yields is a configuration the server accepts as it stands
    for (const [name, p] of Object.entries(got)) {
      const provider = name === 'strata' || name === 'hermes' ? 'local' : name as 'claude' | 'codex' | 'antigravity' | 'grok';
      const model = name === 'hermes' ? 'hermes:default' : name === 'strata' ? 'strata:m' : 'm';
      expect(permissionProblem(provider, { model, policy: 'workspace', trustRuntime: true, access: p.access, ...(p.network !== 'off' ? { network: p.network } : {}), ...(name === 'hermes' ? { localRuntime: 'hermes' as const } : {}) }), name).toBeUndefined();
    }
  });

  it('keeps what the form stated for a reason', () => {
    const open = { access: 'standard', network: 'on' } as const;
    expect(startingPermissions('claude', { access: 'restricted', network: 'ask' }, open, { access: 'restricted', network: 'ask' })).toEqual({ access: 'restricted', network: 'ask', approvals: 'ask' });
    expect(startingPermissions('claude', { access: 'restricted', network: 'off' }, open, { access: 'restricted' })).toEqual({ access: 'restricted', network: 'on', approvals: 'ask' });
    // approvals the form stated are kept too
    expect(startingPermissions('grok', { access: 'standard', network: 'off', approvals: 'scoped', policy: 'workspace' }, { approvals: 'trusted' }, { approvals: 'scoped' })).toEqual({ access: 'standard', network: 'off', approvals: 'scoped' });
  });

  it('approvals Trusted (the owner, 2026-11-10): Trusted wherever the runtime offers it for the role, left as it starts elsewhere', () => {
    const trusted = { approvals: 'trusted' } as const, all = { access: 'standard', network: 'on', approvals: 'trusted' } as const;
    // each runtime's own start for an Edit agent and a Review agent, as its form drafts it
    const starts = {
      claude: { access: 'restricted', network: 'off', approvals: 'ask' },
      codex: { access: 'standard', network: 'off', approvals: 'scoped' },
      antigravity: { access: 'restricted', network: 'off', approvals: 'scoped' },
      grok: { access: 'standard', network: 'off', approvals: 'ask' },
      strata: { access: 'restricted', network: 'off', approvals: 'ask' },
      hermes: { access: 'standard', network: 'on', approvals: 'ask' },
    } as const;
    const providerOf = (name: string) => (name === 'strata' || name === 'hermes' ? 'local' : name as 'claude' | 'codex' | 'antigravity' | 'grok');
    const run = (defaults: typeof trusted | typeof all, policy: 'workspace' | 'review') => Object.fromEntries(Object.entries(starts).map(([name, start]) => [name, startingPermissions(providerOf(name), { ...start, policy }, defaults, name === 'hermes' ? { access: 'standard', network: 'on' } : {}).approvals]));
    // approvals alone: Claude confined has no Trusted (no shell), nor Gemini confined; Codex Standard Local and Strata offer
    // it since 2026-11-10 (the owner: "Why don't they have a Trusted level?!")
    expect(run(trusted, 'workspace')).toEqual({ claude: 'ask', codex: 'trusted', antigravity: 'scoped', grok: 'trusted', strata: 'trusted', hermes: 'trusted' });
    // with Standard Local too: Claude and Gemini end in Standard Local, which offers Trusted
    expect(run(all, 'workspace')).toEqual({ claude: 'trusted', codex: 'trusted', antigravity: 'trusted', grok: 'trusted', strata: 'trusted', hermes: 'trusted' });
    // a Review agent: every runtime takes Trusted in every role since 2026-11-10, as Claude always did (the owner: "Why do we keep
    // limiting Codex?!"); what each does with it there its card says
    expect(run(all, 'review')).toEqual({ claude: 'trusted', codex: 'trusted', antigravity: 'trusted', grok: 'trusted', strata: 'trusted', hermes: 'trusted' });
    expect(run(trusted, 'review')).toEqual({ claude: 'ask', codex: 'trusted', antigravity: 'scoped', grok: 'trusted', strata: 'trusted', hermes: 'trusted' });
    // never a choice the runtime does not offer in the mode it ends in, and every result the server accepts as it stands
    for (const policy of ['workspace', 'review'] as const) for (const [name, start] of Object.entries(starts)) {
      const provider = providerOf(name), p = startingPermissions(provider, { ...start, policy }, all, name === 'hermes' ? { access: 'standard', network: 'on' } : {});
      expect(permissionOptions(provider, p.access).approvals.find(c => c.value === p.approvals)?.available, `${name} ${policy}`).toBe(true);
      const model = name === 'hermes' ? 'hermes:default' : name === 'strata' ? 'strata:m' : 'm';
      expect(permissionProblem(provider, { model, policy, trustRuntime: true, access: p.access, ...(p.network !== 'off' ? { network: p.network } : {}), ...(p.approvals !== effectiveApprovals(provider, {}) ? { approvals: p.approvals } : {}), ...(name === 'hermes' ? { localRuntime: 'hermes' as const } : {}) }), `${name} ${policy}`).toBeUndefined();
    }
  });
});

describe('the whole vault for the owner\'s agents', () => {
  it('is a grant the model accepts, and reads back as one sentence', () => {
    expect(grantProblem(WHOLE_VAULT_FOR_AGENTS, Date.now())).toBeUndefined();
    expect(describeGrant({ ...WHOLE_VAULT_FOR_AGENTS, network: true })).toBe('Every agent Lattice Aspect runs may read, search, propose: all your notes, also with the network on.');
    expect(WHOLE_VAULT_FOR_AGENTS.actions).not.toContain('write');
  });

  it('is recognised only while it is in force, for every agent, of all of it, with the network on', () => {
    const g = { state: 'live' as const, subject: { level: 'agents' as const }, scopes: [{ area: 'all' as const }], actions: ['read' as const, 'search' as const, 'propose' as const], network: true };
    expect(givesAgentsWholeVault(g)).toBe(true);
    expect(givesAgentsWholeVault({ ...g, actions: ['read', 'search'] })).toBe(true);
    expect(givesAgentsWholeVault({ ...g, state: 'withdrawn' })).toBe(false);
    expect(givesAgentsWholeVault({ ...g, state: 'expired' })).toBe(false);
    expect(givesAgentsWholeVault({ ...g, network: false })).toBe(false);
    expect(givesAgentsWholeVault({ ...g, scopes: [{ area: 'essentials' }, { area: 'other' }] })).toBe(false);
    expect(givesAgentsWholeVault({ ...g, actions: ['read'] })).toBe(false);
    expect(givesAgentsWholeVault({ ...g, subject: { level: 'project', projectId: 'p' } })).toBe(false);
  });

  it('needs schema 2 only when a file holds a grant for every agent', () => {
    expect(grantsSchemaFor([])).toBe(1);
    expect(grantsSchemaFor([{ subject: { level: 'agent' } }, { subject: { level: 'workspace' } }])).toBe(1);
    expect(grantsSchemaFor([{ subject: { level: 'agent' } }, { subject: { level: 'agents' } }])).toBe(2);
  });
});
