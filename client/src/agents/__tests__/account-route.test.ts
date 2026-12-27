import { managedApi } from '../managed-api';
import { runtimesApi } from '../runtimes';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AccountRouteState } from '@shared/unified';
import { AccountRouteChoices, NativeClaudeCode, accountRouteActionLabel, accountRouteConfirmation, accountRouteCurrentSays, firstSubscriptionRoute, readAccountChoice } from '../AccountRoute';

/** What a person sees where a managed agent is blocked for want of an account (2026-10-31). */
const src = path.resolve(__dirname, '../..');
const codex: AccountRouteState = {
  provider: 'codex',
  current: null,
  note: 'Lattice Aspect runs only the Codex version it was checked against.',
  choices: [
    { id: 'chatgpt', label: 'My ChatGPT sign-in', note: 'The account you signed in to Codex with.', available: true },
    { id: 'apiKey', label: 'An OpenAI API key', note: 'OpenAI bills that key.', available: false, reason: 'Set OPENAI_API_KEY first.' },
  ],
};
const claude: AccountRouteState = {
  provider: 'claude',
  current: null,
  choices: [
    { id: 'subscription', label: 'Use my Claude subscription', note: 'Claude Pro pays for the agent\'s turns.', available: true },
    { id: 'api-key', label: 'An Anthropic API key', note: 'Anthropic bills it separately from any Claude subscription.', available: true },
  ],
};
const render = (state: AccountRouteState, chosen = '') => renderToStaticMarkup(createElement(AccountRouteChoices, { state, chosen, busy: false, onChoose: () => undefined, onUse: () => undefined }));

describe('choosing an account in the form', () => {
  it('offers a cold Claude subscriber their plan when New agent opens before Start here', async () => {
    const cold = { ...claude, claudeSubscription: { state: 'not-checked' as const, reason: 'Check again' } };
    const read = vi.spyOn(managedApi, 'accountRoutes').mockResolvedValue({ claude, codex });
    const detection = vi.spyOn(runtimesApi, 'detection').mockResolvedValue({ checkedAt: '', freshUntil: '', runtimes: [] });
    try {
      read.mockResolvedValueOnce({ claude: cold, codex });
      expect(await readAccountChoice('claude', false)).toBe(claude);
      expect(detection).toHaveBeenCalledTimes(1);
      read.mockResolvedValueOnce({ claude: cold, codex });
      expect(await readAccountChoice('claude', true)).toBe(cold);
      expect(detection).toHaveBeenCalledTimes(1);
    } finally { read.mockRestore(); detection.mockRestore(); }
  });

  it('asks in plain words and offers each choice, with why one is off', () => {
    const html = render(codex);
    expect(html).toContain('Choose the account Codex runs on');
    expect(html).toContain('My ChatGPT sign-in');
    expect(html).toContain('An OpenAI API key');
    expect(html).not.toContain('Set OPENAI_API_KEY first.');
    expect(render(codex, 'apiKey')).toContain('Set OPENAI_API_KEY first.');
    expect(html).toContain('Lattice Aspect runs only the Codex version it was checked against.');
    // no provider jargon where a person decides
    expect(html).not.toMatch(/activation|billing route|runtime metadata/i);
  });

  it('has nothing to press until an available choice is made', () => {
    expect(render(codex)).toMatch(/<button[^>]*disabled[^>]*>Use this account/);
    expect(render(codex, 'chatgpt')).not.toMatch(/<button[^>]*disabled[^>]*>Use my ChatGPT sign-in/);
    expect(render(codex, 'chatgpt')).toContain('Agent replies count against that plan.');
    expect(render(codex, 'apiKey')).toMatch(/<button[^>]*disabled[^>]*>Use this account/);
  });

  it('makes first-time ChatGPT consent one explicit action, while retaining confirmation paths for other changes', () => {
    expect(firstSubscriptionRoute(codex, 'chatgpt')).toBe(true);
    expect(accountRouteActionLabel(codex, 'chatgpt')).toBe('Use my ChatGPT sign-in');
    expect(firstSubscriptionRoute(codex, 'apiKey')).toBe(false);
    expect(firstSubscriptionRoute({ ...codex, current: { id: 'chatgpt', label: 'My ChatGPT sign-in', fixed: false } }, 'chatgpt')).toBe(false);
  });

  it('puts a supported Claude subscription before a separately billed key, with the first labelled press as consent', () => {
    const html = render(claude, 'subscription');
    expect(html.indexOf('Use my Claude subscription')).toBeLessThan(html.indexOf('An Anthropic API key'));
    expect(html).toContain('Claude Pro pays for the agent&#x27;s turns.');
    expect(html).toContain('Agent replies count against your Claude plan. Claude Code handles the sign-in.');
    expect(firstSubscriptionRoute(claude, 'subscription')).toBe(true);
    expect(accountRouteActionLabel(claude, 'subscription')).toBe('Use my Claude subscription');
    expect(firstSubscriptionRoute(claude, 'api-key')).toBe(false);
    expect(accountRouteActionLabel(claude, 'api-key')).toBe('Use this account');
    expect(accountRouteConfirmation(claude.choices[1]!)).toContain('separately from any Claude subscription');
    expect(firstSubscriptionRoute({ ...claude, current: { id: 'subscription', label: 'Claude Pro subscription', fixed: false } }, 'subscription')).toBe(false);
  });

  it('says API-key billing is separate from a subscription both where it is chosen and confirmed', () => {
    const apiKey = { id: 'apiKey', label: 'An OpenAI API key', note: 'Codex uses OPENAI_API_KEY. OpenAI bills it separately from any ChatGPT subscription.', available: true };
    expect(render({ ...codex, choices: [apiKey] }, 'apiKey')).toContain('bills it separately from any ChatGPT subscription');
    expect(accountRouteConfirmation(apiKey)).toContain('bills it separately from any ChatGPT subscription');
  });

  it('describes a route set outside the app without exposing a configuration filename', () => {
    expect(accountRouteCurrentSays({ id: null, label: 'Claude Ultra subscription', fixed: true })).toBe('Runs on: Claude Ultra subscription, set up on this PC.');
    expect(accountRouteCurrentSays({ id: null, label: 'Claude Ultra subscription', fixed: true })).not.toContain('config.json');
  });

  it('uses the catalog’s typed missing-program state before it offers a fresh account choice', () => {
    const route = fs.readFileSync(path.join(src, 'agents/AccountRoute.tsx'), 'utf8');
    expect(route).toContain("if (!state.current) return unavailableKind === 'program-missing' ? note");
    expect(route).toContain("unavailableKind?: RuntimeCatalog['unavailableKind']");
  });

  it('keeps native Claude Code as an optional terminal path without claiming the app launches it', () => {
    const noProject = renderToStaticMarkup(createElement(NativeClaudeCode, {}));
    expect(noProject).toContain('Use Claude Code in a terminal');
    expect(noProject).toContain('Open Windows Terminal in the folder you want to work in and run');
    expect(noProject).toContain('<code>claude</code>');
    expect(noProject).not.toContain('Open Terminal</button>');
    const project = renderToStaticMarkup(createElement(NativeClaudeCode, { canOpenTerminal: true, onOpenTerminal: () => undefined }));
    expect(project).toContain('Open Terminal, choose your project folder and click Start.');
    expect(project).toContain('Open Terminal</button>');
  });
});

describe('where it appears', () => {
  const read = (f: string) => fs.readFileSync(path.join(src, f), 'utf8');

  it('replaces the dead end in every form that picks a runtime', () => {
    expect(read('agents/ModelControls.tsx')).toContain('<AccountRouteCard');
    expect(read('agents/ModelControls.tsx')).toContain('unavailableKind={catalog.unavailableKind}');
    expect(read('panels/ManagedPanels.tsx')).toContain('<AccountRouteCard');
    expect(read('panels/ManagedPanels.tsx')).not.toContain('A local session record can be prepared; execution stays blocked.</div>');
  });

  it('refreshes what the form knows once an account is chosen', () => {
    expect(read('agents/ModelControls.tsx')).toMatch(/\}, \[provider, epoch, attempt, controlled\]\);/);
    expect(read('panels/ManagedPanels.tsx')).toContain('discovery={{ catalog, error: catalogError, refresh: refreshModels, servers }}');
    const forms = read('panels/ManagedPanels.tsx');
    expect(forms).toContain('useModelCatalog(provider, epoch)');
    expect(forms).toContain("useModelCatalog(s.provider, epoch, s.provider === 'local' && runtime === 'hermes' && active)");
    expect(forms).toMatch(/\}, \[provider, epoch, attempt, hermesRunning\]\);/);
    expect(read('panels/ManagedPanels.tsx')).toContain('managedApi.catalog(provider, force)');
    expect(read('teams/access.tsx')).toContain('useAccountRouteEpoch');
    expect(read('agents/AccountRoute.tsx')).toContain('await runtimesApi.checkAgain(); accountRouteChanged();');
    expect(read('agents/runtimes.ts')).toContain('runtimesApi.checkAgain().then(r => { setDetection(r); setError(undefined); accountRouteChanged(); onRechecked?.(); })');
    expect(read('agents/AccountRoute.tsx')).toContain('e instanceof ApiError && e.status === 409');
    expect(read('agents/AccountRoute.tsx')).toContain('setConflict(message); setChanging(true); accountRouteChanged();');
  });

  it('keeps a current Codex subscription route reachable from New agent after its catalog succeeds, while an account-route read failure leaves the catalog path alone', () => {
    const panel = read('panels/ManagedPanels.tsx'), route = read('agents/AccountRoute.tsx');
    expect(panel).toContain("catalog?.unavailable || provider === 'claude' || provider === 'codex'");
    expect(panel).toContain('unavailableKind={catalog?.unavailableKind}');
    expect(route).toContain("if (!state.current) return unavailableKind === 'program-missing' ? note");
    expect(route).toContain('Lattice Aspect could not read your account choices.');
    expect(panel).toContain('catalog?.unavailable');
  });

  it('the tour no longer promises agents on your sign-in without the step before them', () => {
    const tour = read('workspaces/GettingStarted.tsx');
    expect(tour).not.toContain('run its own Claude and Codex agents on your sign-in');
    expect(tour).toContain('you choose which account each one runs on');
  });
});
