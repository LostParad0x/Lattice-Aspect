import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appFor, testApp, testConfig } from './helpers.js';
import { hostTools } from '../agents/managed/host-tools.js';
import { usableVaultTools, VAULT_TOOLS } from '../vault/agent-tools.js';
import { vaultProposeFor } from '../vault/propose-tool.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../shared/trust.js';
import type { ManagedAction, ManagedConfig, ManagedSession } from '../../shared/unified.js';
import type { AppContext } from '../app.js';

// Lean deliveries (2026-11-13), item D: the vault tools go only to an agent that can use them; a Trusted agent keeps all
// four; vault_propose's words are shorter and keep every rule they carried. A disposable app with a temporary vault; no
// runtime is started.
const USER = { kind: 'user' as const };
const FILES = { '00 - Start Here/Home.md': '# Home\n\nStart here.\n', '05 - Timeline/2026-11.md': '# November\n\nNot for every agent.\n' };
const BASE: ManagedConfig = { model: 'fixture', policy: 'review', trustRuntime: true };

/** What the app hands a turn of this session, through the same function a turn uses (app.ts turnTools); the Image and video
 * and Local models tools (2026-11-23) and show_question (2026-11-25) left out, as their own tests' (local-agent-tools.test.ts,
 * components-service.test.ts). */
const turnToolNames = (ctx: AppContext, s: ManagedSession): string[] => {
  const deps = (ctx.agents.managed as unknown as { deps: { hostTools?: (s: ManagedSession, a: ManagedAction) => { specs: Array<{ name: string }> } | undefined } }).deps;
  return (deps.hostTools?.(s, { id: randomUUID() } as ManagedAction)?.specs.map((t) => t.name) ?? []).filter((n) => !/^(media_|local_models_)/.test(n) && n !== 'show_question' && n !== 'lattice_app');
};

describe('lean deliveries: the vault tools an agent is offered', () => {
  it('an agent below Trusted with its default scope gets the three reading tools and no vault_propose; a grant to propose adds it, once', () => {
    const h = testApp({ vault: true, vaultFiles: FILES });
    h.config.vault = { ...h.config.vault!, contextPack: false };
    const s = h.ctx.agents.managed!.create({ provider: 'claude', idempotencyKey: randomUUID(), config: BASE });
    expect([...usableVaultTools(h.ctx.trust, s)].sort()).toEqual(['vault_list', 'vault_read', 'vault_search']);
    const before = turnToolNames(h.ctx, s);
    expect(before).toEqual([...VAULT_TOOLS]);
    // the same list, in the same order and words, on the next turn while nothing changed (a provider's cache keeps it)
    const words = () => { const d = (h.ctx.agents.managed as unknown as { deps: { hostTools: (s: ManagedSession, a: ManagedAction) => { specs: Array<{ name: string; description: string }> } } }).deps; return JSON.stringify(d.hostTools(s, { id: randomUUID() } as ManagedAction).specs.map((t) => [t.name, t.description])); };
    expect(words()).toBe(words());
    // the owner's standing grant to his agents (read, search and propose): vault_propose comes, at the end of the list
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    expect(turnToolNames(h.ctx, s)).toEqual([...VAULT_TOOLS, 'vault_propose']);
  }, 30_000);

  it('a Trusted agent in Standard Local keeps all four, on every runtime that takes the app\'s tools, with no grant', () => {
    const h = testApp({ vault: true, vaultFiles: FILES });
    h.config.vault = { ...h.config.vault!, contextPack: false };
    const trusted: Array<[ManagedSession['provider'], Partial<ManagedConfig>]> = [['claude', {}], ['codex', {}], ['antigravity', {}], ['grok', {}], ['local', {}], ['local', { localRuntime: 'hermes' }]];
    // a stored record of each (made without the form's checks, which want a real model list for Local): only what the
    // turn's tools are decided from matters here
    const base = h.ctx.agents.managed!.create({ provider: 'claude', idempotencyKey: randomUUID(), config: BASE });
    for (const [provider, extra] of trusted) {
      const s: ManagedSession = { ...base, id: randomUUID().replace(/-/g, ''), provider, config: { ...BASE, access: 'standard', approvals: 'trusted', network: 'on', ...extra } };
      expect(turnToolNames(h.ctx, s), `${provider} ${extra.localRuntime ?? ''}`).toEqual(expect.arrayContaining([...VAULT_TOOLS, 'vault_propose']));
    }
  }, 30_000);

  it('an agent that can reach no note at all (a layout with no essentials, no project, no grant) gets none of them', () => {
    const { config } = testConfig({ vault: true, vaultFiles: FILES });
    config.vaultLayout = { essentials: [], projects: [] };
    config.vault = { ...config.vault!, contextPack: false };
    const { ctx } = appFor(config);
    const s = ctx.agents.managed!.create({ provider: 'claude', idempotencyKey: randomUUID(), config: BASE });
    expect([...usableVaultTools(ctx.trust, s)]).toEqual([]);
    expect(turnToolNames(ctx, s)).toEqual([]);
    // a grant of the rest of the vault to read brings the reading tools, and still no vault_propose
    ctx.trust.give(USER, { subject: { level: 'agents' }, scopes: [{ area: 'other' }], actions: ['read', 'search'], network: true });
    expect(turnToolNames(ctx, s)).toEqual([...VAULT_TOOLS]);
  }, 30_000);

  it('vault_propose\'s description is shorter and still says each rule: what it does, whether it writes, read first, the version, no secrets, direct edits when allowed', () => {
    const h = testApp({ vault: true, vaultFiles: FILES });
    h.config.vault = { ...h.config.vault!, contextPack: false };
    fs.mkdirSync(path.join(h.root, 'application'), { recursive: true });
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    const deps = { vault: h.ctx.vault, trust: h.ctx.trust, files: h.ctx.files, memory: h.ctx.memory, store: h.ctx.store, enabled: true };
    const scoped = h.ctx.agents.managed!.create({ provider: 'grok', idempotencyKey: randomUUID(), config: { ...BASE, policy: 'workspace', access: 'standard', approvals: 'scoped', network: 'on' } });
    const spec = hostTools(vaultProposeFor(deps, scoped)).specs[0]!;
    expect(spec.description).toMatch(/add text at the end, replace one section, or a new note/);
    expect(spec.description).toMatch(/Nothing is written by this/);
    expect(spec.description).toMatch(/vault_read the note first/);
    expect(spec.description).toMatch(/A section replacement needs the version from your last vault_read of the note/);
    expect(spec.description).toMatch(/Never put a password, token or key in a proposal/);
    expect(spec.description).not.toMatch(/directly/);
    expect(spec.description.length).toBeLessThan(560);
    const trusted = h.ctx.agents.managed!.create({ provider: 'grok', idempotencyKey: randomUUID(), config: { ...BASE, policy: 'workspace', access: 'standard', approvals: 'trusted', network: 'on' } });
    const direct = hostTools(vaultProposeFor(deps, trusted)).specs[0]!.description;
    expect(direct).toMatch(/You may also change a note directly with your own file tools/);
    expect(direct.length).toBeLessThan(760);
  }, 30_000);
});
