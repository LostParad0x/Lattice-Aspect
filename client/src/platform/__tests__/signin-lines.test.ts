import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { StoredSignInReport, StoredSignInStatus } from '@shared/usage-signin';
import { SignInUsageLinesView, statusText } from '../SignInUsage';

/**
 * A reading with nothing to read and no fault in that (2026-11-12): the tool is not signed in on this PC, a company
 * sign-in, an account with no subscription. The owner's block once said, with the warning sign, "Grok CLI: Grok CLI's
 * sign-in file was found but holds no sign-in this app can use. (5m ago)"; a skip is a plain note, with no warning sign.
 */
const NOW = Date.parse('2026-11-12T18:00:00.000Z');
const iso = (t: number) => new Date(t).toISOString();
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
// the server's sentence (server/platform/signin/core.ts, the 'none' state), as the report carries it
const SIGNED_OUT = 'Grok CLI has no sign-in on this PC. Sign in with Grok CLI itself.';
const grok = (over: Partial<StoredSignInStatus>): StoredSignInStatus => ({ provider: 'grok', tool: 'Grok CLI', company: 'xAI', via: 'sign-in', on: true, state: 'skipped', explain: 'x', ...over });
const report = (...providers: StoredSignInStatus[]): StoredSignInReport => ({ checkedAt: iso(NOW), providers });

describe('a skipped reading\'s line', () => {
  it('nothing to read and no fault is one quiet note in System, never a warning; the navigation leaves it to the runtime\'s own line', () => {
    const r = report(grok({ lastAttemptAt: iso(NOW - 5 * 60_000), reason: SIGNED_OUT }));
    const html = renderToStaticMarkup(createElement(SignInUsageLinesView, { report: r, now: NOW }));
    expect(text(html)).toBe(`Grok CLI: ${SIGNED_OUT}`);
    expect(html).toContain('fr-usage-switch');
    expect(html).not.toContain('fr-usage-warn');
    expect(html).not.toMatch(/sign-in file|ago\)/);
    // the navigation: its row's line says it in a few words ("not signed in to Grok CLI"), so the note is not said twice
    expect(text(renderToStaticMarkup(createElement(SignInUsageLinesView, { report: r, now: NOW, navigation: true })))).toBe('');
    expect(statusText(r.providers[0]!, NOW)).toBe(SIGNED_OUT);
  });

  it('switched off, it says the reading through its own sign-in is off; a report from the evening\'s command route keeps its words', () => {
    const html = renderToStaticMarkup(createElement(SignInUsageLinesView, { report: report(grok({ on: false, state: 'off' }), { provider: 'claude', tool: 'Claude Code', company: 'Anthropic', via: 'sign-in', on: false, state: 'off', explain: 'x' }), now: NOW }));
    expect(text(html)).toContain('Grok CLI: live usage through its own sign-in is off. It can be turned on in Settings.');
    expect(text(html)).toContain('Claude Code: live usage through its own sign-in is off. It can be turned on in Settings.');
    // a report from a service of 2026-11-12, when the Grok CLI was read through its own usage command
    const command = renderToStaticMarkup(createElement(SignInUsageLinesView, { report: report(grok({ on: false, state: 'off', via: 'command' })), now: NOW }));
    expect(text(command)).toBe('Grok CLI: live usage through its own usage command is off. It can be turned on in Settings.');
    // a report from an older service, with no via, reads as a sign-in reading
    const older = renderToStaticMarkup(createElement(SignInUsageLinesView, { report: report({ provider: 'codex', tool: 'Codex', company: 'OpenAI', on: false, state: 'off', explain: 'x' }), now: NOW }));
    expect(text(older)).toBe('Codex: live usage through its own sign-in is off. It can be turned on in Settings.');
  });
});

describe('Claude asked through its own CLI first (the owner, 2026-11-19)', () => {
  const claude = (over: Partial<StoredSignInStatus>): StoredSignInStatus => ({ provider: 'claude', tool: 'Claude Code', company: 'Anthropic', via: 'cli', on: true, state: 'ok', explain: 'x', lastReadingAt: iso(NOW - 2 * 60_000), ...over });
  it('off, it says the reading through its CLI and its sign-in is off', () => {
    const html = renderToStaticMarkup(createElement(SignInUsageLinesView, { report: report(claude({ on: false, state: 'off' })), now: NOW }));
    expect(text(html)).toBe('Claude Code: live usage through its own CLI and its sign-in is off. It can be turned on in Settings.');
  });
  it('the switch\'s line says which of the two gave the newest reading', () => {
    expect(statusText(claude({ lastReadVia: 'cli' }), NOW)).toBe('Last read 2m ago from its CLI.');
    expect(statusText(claude({ lastReadVia: 'sign-in' }), NOW)).toBe('Last read 2m ago through its sign-in (its CLI gave none).');
    // a reading of the sign-in alone says nothing more, as before
    expect(statusText(claude({ via: 'sign-in', lastReadVia: undefined }), NOW)).toBe('Last read 2m ago.');
  });
});
