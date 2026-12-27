import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GrantView } from '@shared/trust';
import { WHOLE_VAULT_FOR_AGENTS } from '@shared/trust';
import { useApp } from '../../store';
import { draftOf, newDraft } from '../../teams/permissions';
import { AgentAccessView, WHOLE_VAULT_SENTENCE, approvalsLine, assistantGrant, assistantReach, reachOf, type AgentAccessViewProps } from '../AgentAccessSettings';
import { trustApi } from '../api';
import { CATEGORIES } from '../../workspaces/settings/catalog';

/** Settings, "Your agents" (2026-11-10): the standing choice read from the grants, the new-agent starting point in every form's draft, and the routes its two acts use. */

const grant = (over: Partial<GrantView>): GrantView => ({ id: 'tg_0000000000000001', revision: 1, subject: { level: 'agents' }, scopes: [{ area: 'all' }], actions: ['read', 'search', 'propose'], network: true, givenBy: { kind: 'user' }, givenAt: '2026-11-10T12:00:00.000Z', history: [], state: 'live', summary: 'Every agent Lattice Aspect runs may read, search, propose: all your notes, also with the network on.', ...over });
const withDefaults = (agentDefaults: unknown) => useApp.setState({ ws: { preferences: { reducedMotion: 'system', ...(agentDefaults ? { agentDefaults } : {}) } } as never });

afterEach(() => { vi.restoreAllMocks(); useApp.setState({ ws: undefined as never }); });

describe('the standing choice, read from the grants', () => {
  it('is the default with no grant for every agent, whatever other grants there are', () => {
    expect(reachOf([])).toEqual({ reach: 'default', standing: [], others: [] });
    const one = grant({ id: 'tg_0000000000000002', subject: { level: 'project', projectId: 'p' }, summary: 'A project grant.' });
    expect(reachOf([one])).toMatchObject({ reach: 'default', standing: [], others: [one] });
  });

  it('is the whole vault only while that grant is in force', () => {
    expect(reachOf([grant({})]).reach).toBe('whole');
    expect(reachOf([grant({ state: 'withdrawn', withdrawnAt: '2026-11-10T13:00:00.000Z' })]).reach).toBe('default');
    expect(reachOf([grant({ state: 'expired' })]).reach).toBe('default');
  });

  it('names a narrower grant for every agent as its own thing, never as the whole vault', () => {
    const narrow = grant({ scopes: [{ area: 'other' }], actions: ['read'], network: false, summary: 'Every agent Lattice Aspect runs may read: notes outside the essentials and the projects, not with the network on.' });
    expect(reachOf([narrow])).toMatchObject({ reach: 'custom', standing: [narrow] });
  });

  it('reads the whole-vault grant back as one sentence before it is given', () => {
    expect(WHOLE_VAULT_SENTENCE).toBe('Every agent Lattice Aspect runs may read, search, propose: all your notes, also with the network on.');
  });
});

describe('a new agent\'s draft', () => {
  it('starts as its runtime does until the owner chooses otherwise', () => {
    withDefaults(undefined);
    for (const provider of ['claude', 'codex', 'antigravity', 'local', 'grok', 'cursor'] as const) expect(newDraft(provider)).toEqual(draftOf(provider));
    expect(newDraft('claude', { policy: 'workspace' })).toEqual(draftOf('claude', { policy: 'workspace' }));
  });

  it('starts open where the runtime can run it, once chosen', () => {
    withDefaults({ access: 'standard', network: 'on' });
    expect(newDraft('claude')).toMatchObject({ access: 'standard', network: 'on', role: 'review', approvals: 'ask' });
    expect(newDraft('antigravity')).toMatchObject({ access: 'standard', network: 'on' });
    expect(newDraft('codex', { policy: 'review' })).toMatchObject({ access: 'standard', network: 'on', role: 'review' });
    // Strata offers Standard Local since 2026-11-11 (its command tool), its network On there, said to be Strata; Hermes
    // states its own
    expect(newDraft('local')).toMatchObject({ access: 'standard', network: 'on', localRuntime: 'strata' });
    expect(newDraft('local', { localRuntime: 'hermes', network: 'on' })).toMatchObject({ access: 'standard', network: 'on' });
  });

  it('never touches an existing agent\'s draft', () => {
    withDefaults({ access: 'standard', network: 'on' });
    const stored = { model: 'm', policy: 'review' as const, access: 'restricted' as const, trustRuntime: true as const };
    expect(draftOf('claude', stored, true)).toMatchObject({ access: 'restricted', network: 'off' });
    // nor with Trusted chosen as the starting point (2026-11-10): an agent that exists keeps its own approvals
    withDefaults({ access: 'standard', network: 'on', approvals: 'trusted' });
    expect(draftOf('claude', stored, true)).toMatchObject({ access: 'restricted', network: 'off', approvals: 'ask' });
    for (const provider of ['grok', 'cursor'] as const) expect(draftOf(provider, { model: 'm', policy: 'workspace', access: 'standard', trustRuntime: true }, true).approvals).toBe(provider === 'grok' ? 'ask' : 'scoped');
    expect(draftOf('local', { model: 'hermes:default', policy: 'workspace', access: 'standard', network: 'on', localRuntime: 'hermes', trustRuntime: true }, true).approvals).toBe('ask');
    // Codex and Strata offer Trusted since 2026-11-10: an existing one keeps its own approvals all the same
    expect(draftOf('codex', { model: 'm', policy: 'workspace', access: 'standard', network: 'on', trustRuntime: true }, true).approvals).toBe('scoped');
    expect(draftOf('local', { model: 'strata:m', policy: 'workspace', access: 'restricted', trustRuntime: true }, true).approvals).toBe('ask');
  });

  it('ignores a stored starting point this build does not know', () => {
    withDefaults({ access: 'everything', network: 'ask', approvals: 'yolo' });
    expect(newDraft('claude')).toEqual(draftOf('claude'));
  });

  it('starts on Trusted where its runtime offers it for the role, once the owner chose it (the owner, 2026-11-10)', () => {
    withDefaults({ approvals: 'trusted' });
    // an Edit agent of a runtime that offers Trusted where it starts
    expect(newDraft('grok', { policy: 'workspace' })).toMatchObject({ role: 'edit', access: 'standard', network: 'off', approvals: 'trusted' });
    expect(newDraft('local', { policy: 'workspace', localRuntime: 'hermes', network: 'on' })).toMatchObject({ access: 'standard', network: 'on', approvals: 'trusted' });
    // Codex in Standard Local and Strata offer it since 2026-11-10 (the owner: "Why don't they have a Trusted level?!")
    expect(newDraft('codex', { policy: 'workspace' })).toMatchObject({ access: 'standard', approvals: 'trusted' });
    expect(newDraft('local', { policy: 'workspace' })).toMatchObject({ access: 'restricted', approvals: 'trusted' });
    // where the runtime does not offer it in the mode it starts in: as it starts
    expect(newDraft('codex', { policy: 'workspace', access: 'restricted' })).toMatchObject({ access: 'restricted', approvals: 'scoped' });
    expect(newDraft('claude', { policy: 'workspace' })).toMatchObject({ access: 'restricted', approvals: 'ask' });
    expect(newDraft('antigravity', { policy: 'workspace' })).toMatchObject({ access: 'restricted', approvals: 'scoped' });
    // a Review agent too, in every runtime that offers Trusted (the owner, 2026-11-10)
    expect(newDraft('grok')).toMatchObject({ role: 'review', approvals: 'trusted' });
    expect(newDraft('codex', { policy: 'review' })).toMatchObject({ role: 'review', approvals: 'trusted' });
    expect(newDraft('local', { policy: 'review' })).toMatchObject({ role: 'review', approvals: 'trusted' });
    // only the approvals move: the rest of the draft is the runtime's own
    const { approvals: _a, ...rest } = newDraft('grok', { policy: 'workspace' }); void _a;
    const { approvals: _b, ...own } = draftOf('grok', { policy: 'workspace' }); void _b;
    expect(rest).toEqual(own);
    // with Standard Local chosen too, Claude and Gemini end where Trusted is offered
    withDefaults({ access: 'standard', network: 'on', approvals: 'trusted' });
    expect(newDraft('claude', { policy: 'workspace' })).toMatchObject({ access: 'standard', network: 'on', approvals: 'trusted' });
    expect(newDraft('antigravity', { policy: 'workspace' })).toMatchObject({ access: 'standard', network: 'on', approvals: 'trusted' });
    expect(newDraft('codex', { policy: 'workspace' })).toMatchObject({ access: 'standard', network: 'on', approvals: 'trusted' });
  });
});

describe('the section as drawn', () => {
  const none = () => undefined;
  const draw = (over: Partial<AgentAccessViewProps> = {}) => renderToStaticMarkup(createElement(AgentAccessView, { defaults: {}, onWhole: none, onDefault: none, onWithdraw: none, onStart: none, ...over }));
  const status = (grants: GrantView[] = [], over: object = {}) => ({ schemaVersion: 2, defaults: { actions: ['read', 'search'], areas: '' }, grants, ...over });

  it('before the grants are read: both choices are there and neither reach choice can be clicked', () => {
    const html = draw();
    // Settings' two panes (2026-11-12): the section is the Agents and access page, whose lead says what the paragraph said
    expect(html).toContain('<h4 class="set-label">Your agents</h4>');
    expect(CATEGORIES.find((c) => c.id === 'agents')?.lead).toContain('Agents you already have don’t change.');
    expect(html).toMatch(/aria-pressed="true" disabled=""[^>]*>Essentials and their project/);
    expect(html).toMatch(/aria-pressed="false" disabled=""[^>]*>All your notes/);
    expect(html).toContain('Checking…');
    // the starting point needs no grant to be read: it can be set at once
    expect(html).toMatch(new RegExp('<button aria-pressed="true" title="[^"]*">As its AI tool starts</button><button aria-pressed="false" title="[^"]*">Standard Local'));
  });

  it('with nothing given: the default is in force, and says what it does not stop', () => {
    const html = draw({ status: status() });
    expect(html).toMatch(/aria-pressed="true" title="[^"]*">Essentials and their project/);
    expect(html).toContain('It doesn’t stop a command that an agent without limits runs on this PC.');
    expect(html).not.toContain('Other permissions you gave');
  });

  it('with the whole vault given: says so, with the network and the record', () => {
    const html = draw({ status: status([grant({})]), defaults: { access: 'standard', network: 'on' } });
    expect(html).toMatch(/aria-pressed="true" title="[^"]*">All your notes/);
    expect(html).toContain('every agent the app runs can read, search and suggest changes to all your notes, even with the network on');
    expect(html).toMatch(/aria-pressed="true" title="[^"]*">Standard Local/);
    expect(html).toMatch(/aria-pressed="true" title="[^"]*">Network on/);
    expect(html).toContain('starts with Standard Local where its AI tool offers it and the network on where its AI tool offers it');
  });

  it('the approvals row (2026-11-10): as each runtime starts until the owner chooses Trusted, and what stays closed either way', () => {
    const plain = draw({ status: status() });
    expect(plain).toMatch(/aria-label="A new agent&#x27;s approvals"><button aria-pressed="true" title="[^"]*">As its AI tool starts<\/button><button aria-pressed="false" title="[^"]*">Trusted<\/button>/);
    expect(plain).toContain('A new agent asks as its AI tool normally does. You set Trusted for each agent in its form.');
    const html = draw({ status: status(), defaults: { approvals: 'trusted' } });
    expect(html).toMatch(/aria-label="A new agent&#x27;s approvals"><button aria-pressed="false" title="[^"]*">As its AI tool starts<\/button><button aria-pressed="true" title="[^"]*">Trusted<\/button>/);
    expect(html).toContain('starts on Trusted wherever its AI tool offers it for the agent’s role: its edits and commands run without asking you');
    // the files and network rows are untouched by it
    expect(html).toMatch(/aria-label="A new agent&#x27;s files"><button aria-pressed="true"/);
    // the line says what is enforced whatever this is set to, and what is not
    for (const d of [{}, { approvals: 'trusted' as const }]) {
      const line = approvalsLine(d);
      expect(line).toContain('Whatever this is set to, the app refuses every edit it checks in its protected folders');
      // the vault (the owner, 2026-11-10): a Trusted agent with the grant changes notes directly, each listed with an Undo
      expect(line).toContain('an agent set to Trusted (in Standard Local in any role, because Trusted gives every tool there, or in Project Restricted in a role that edits) that you let change your notes (all your notes, above) changes notes directly');
      expect(line).toContain('Each change made during its reply is listed in Memory > Review with an Undo. Any other agent, including a Review agent that isn’t Trusted, suggests a change.');
      expect(line).toContain('The app can’t check a command an agent runs as you, what Gemini allows itself under Trusted, or anything a Trusted Codex does (full access, with no sandbox), so it can’t keep those out.');
      expect(line).toContain('(Claude’s, Grok’s, Hermes’ and Strata’s file edits, and Codex in Within scope)');
    }
  });

  it('lists every other grant in force as its sentence, with Withdraw; a withdrawn one is not listed', () => {
    const one = grant({ id: 'tg_0000000000000002', subject: { level: 'project', projectId: 'p' }, summary: 'Every agent working on project p may read: all your notes, not with the network on.', note: 'for the migration' });
    const gone = grant({ id: 'tg_0000000000000003', subject: { level: 'project', projectId: 'q' }, state: 'withdrawn', summary: 'GONE' });
    const html = draw({ status: status([one, gone]) });
    expect(html).toContain('Other permissions you gave');
    expect(html).toContain('Every agent working on project p may read: all your notes, not with the network on.');
    expect(html).toContain('for the migration');
    expect(html).toContain('>Withdraw</button>');
    expect(html).not.toContain('GONE');
  });

  it('a grants file from a newer build: says so, and nothing can be changed', () => {
    const html = draw({ status: status([], { unavailable: 'The vault grants were saved by a newer Lattice Aspect (schema 3).' }) });
    expect(html).toContain('saved by a newer Lattice Aspect (schema 3)');
    expect(html).toMatch(/disabled=""[^>]*>All your notes/);
  });
});

describe('the two acts', () => {
  it('give and withdraw through the owner\'s routes, each with this start\'s approval token', async () => {
    const calls: Array<{ url: string; method: string; approval: string | null; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(url), method: init?.method ?? 'GET', approval: headers.get('x-agentic-os-approval'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const json = String(url).endsWith('/api/page/approval') ? { token: 'tok-1' } : { id: 'tg_0000000000000001' };
      return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    await trustApi.give(WHOLE_VAULT_FOR_AGENTS);
    await trustApi.withdraw('tg_0000000000000001');
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toEqual([
      { url: '/api/trust/grants', method: 'POST', approval: 'tok-1', body: { subject: { level: 'agents' }, scopes: [{ area: 'all' }], actions: ['read', 'search', 'propose'], network: true } },
      { url: '/api/trust/grants/tg_0000000000000001/withdraw', method: 'POST', approval: 'tok-1', body: {} },
    ]);
    vi.unstubAllGlobals();
  });
});

describe('what each assistant may read (the gateway\'s vault tools, 2.3b)', () => {
  const none = () => undefined;
  const forAura = (over: Partial<GrantView> = {}): GrantView => grant({ id: 'tg_00000000000000a1', subject: { level: 'agent', holder: { kind: 'external', id: 'aura' } }, scopes: [{ area: 'essentials' }], actions: ['read', 'search'], summary: 'The external assistant aura may read, search: the essentials (personal and shared), also with the network on.', ...over });
  const status = (grants: GrantView[] = []) => ({ schemaVersion: 2, defaults: { actions: ['read', 'search'], areas: '' }, grants });
  const draw = (over: Partial<AgentAccessViewProps> = {}) => renderToStaticMarkup(createElement(AgentAccessView, { defaults: {}, onWhole: none, onDefault: none, onWithdraw: none, onStart: none, onAssistant: none, ...over }));

  it('reads an assistant\'s choice from the grants it holds by name', () => {
    expect(assistantReach([], 'aura')).toEqual({ reach: 'none', held: [] });
    expect(assistantReach([forAura()], 'aura').reach).toBe('essentials');
    expect(assistantReach([forAura({ scopes: [{ area: 'all' }] })], 'aura').reach).toBe('whole');
    expect(assistantReach([forAura()], 'nova').reach).toBe('none');
    expect(assistantReach([forAura({ state: 'withdrawn' })], 'aura').reach).toBe('none');
    // anything else it holds is its own thing: one part of the essentials, a project, or read without search
    expect(assistantReach([forAura({ scopes: [{ area: 'essentials', part: 'shared' }] })], 'aura').reach).toBe('custom');
    expect(assistantReach([forAura({ scopes: [{ area: 'project', key: 'a' }] })], 'aura').reach).toBe('custom');
    expect(assistantReach([forAura({ actions: ['read'] })], 'aura').reach).toBe('custom');
    // the grant for every agent the app runs is never an assistant's
    expect(assistantReach([grant({})], 'aura').reach).toBe('none');
  });

  it('gives read and search only, to that one assistant, and says it holds with the network on', () => {
    expect(assistantGrant('aura', 'essentials')).toEqual({ subject: { level: 'agent', holder: { kind: 'external', id: 'aura' } }, scopes: [{ area: 'essentials' }], actions: ['read', 'search'], network: true });
    expect(assistantGrant('nova', 'whole')).toMatchObject({ subject: { holder: { id: 'nova' } }, scopes: [{ area: 'all' }], actions: ['read', 'search'], network: true });
    for (const reach of ['essentials', 'whole'] as const) expect(assistantGrant('aura', reach).actions).not.toContain('propose');
  });

  it('lists each assistant with nothing chosen until the owner chooses, and shows the choice it has', () => {
    const html = draw({ status: status([forAura()]), assistants: [{ id: 'aura', name: 'Aura', tools: true }, { id: 'nova', name: 'Nova', tools: true }] });
    expect(html).toContain('Each reads nothing from your notes unless you choose it here');
    expect(html).toMatch(/aria-label="Notes Aura can read"><button aria-pressed="false">Nothing<\/button><button aria-pressed="true">Essentials<\/button><button aria-pressed="false">All your notes/);
    expect(html).toMatch(/aria-label="Notes Nova can read"><button aria-pressed="true">Nothing/);
    // its own choice is not repeated in the list of other grants
    expect(html).not.toContain('Other permissions you gave');
  });

  it('says when a key lacks the vault tools, lists an assistant Connections did not name, and keeps an unusual grant in the list', () => {
    const noTools = draw({ status: status([forAura()]), assistants: [{ id: 'aura', name: 'Aura', tools: false }] });
    expect(noTools).toContain('Its key doesn’t include the notes tools yet');
    const unnamed = draw({ status: status([forAura({ subject: { level: 'agent', holder: { kind: 'external', id: 'kepler' } } })]) });
    expect(unnamed).toContain('aria-label="Notes kepler can read"');
    const unusual = draw({ status: status([forAura({ scopes: [{ area: 'project', key: 'a' }], summary: 'The external assistant aura may read, search: project "a"\'s notes, also with the network on.' })]), assistants: [{ id: 'aura', name: 'Aura' }] });
    expect(unusual).toContain('It already has another permission, listed below');
    expect(unusual).toContain('Other permissions you gave');
    // no assistant and no grant to one: the group is not drawn
    expect(draw({ status: status() })).not.toContain('Assistants reach Lattice Aspect');
  });
});
