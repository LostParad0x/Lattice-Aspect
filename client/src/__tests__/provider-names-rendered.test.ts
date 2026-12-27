import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@shared/types';
import type { ActivityFeed } from '@shared/activity';

vi.mock('../workspaces/dock', async (original) => ({ ...(await original<object>()), dock: { open: vi.fn(), createFromTemplate: vi.fn() } }));
// the Modal portals into a host it finds after mounting; a static render gets its content straight
vi.mock('../components/ui', async (orig) => ({ ...(await orig<Record<string, unknown>>()), Modal: ({ title, children, footer }: { title: ReactNode; children: ReactNode; footer?: ReactNode }) => createElement('div', null, title, children, footer) }));

import { homeLabel, homeShort, ProviderMark } from '../agents/AgentsView';
import { GettingStarted, TOUR } from '../workspaces/GettingStarted';
import { buildOverlay } from '../activity/overlay';
import { appName, cliName, providerName, providerOfKey, runtimeList, sessionHome } from '../agents/capability';

/**
 * The names sweep, rendered (2026-11-06, finishing wave 5 P6): a Grok or Cursor agent reads as Grok or Cursor where a
 * person sees it, never as Codex, the old two-way fallback.
 */
const agent = (over: Partial<AgentSummary>): AgentSummary => ({ key: 'grok:5d6e7f80-1a2b-4c3d-8e9f-001122334455', provider: 'grok', sessionId: '5d6e7f80-1a2b-4c3d-8e9f-001122334455', title: 'Tidy the release notes', cwd: 'C:\\Dev\\Agentic-OS', origin: 'agentic-os', state: 'idle', stateSource: 'agentic-os', send: [], canOpenTerminal: false, managedId: 'm1', ...over }) as AgentSummary;

// the previous interface's Agents list (its AgentRow) went on 2026-11-10; its mark and home words are what panels show
describe('a Grok or Cursor agent is named by its runtime', () => {
  it('a Grok mark says Grok and its home is Lattice Aspect', () => {
    const html = renderToStaticMarkup(createElement(ProviderMark, { p: 'grok' }));
    expect(html).toContain('aria-label="Grok"');
    expect(html).not.toMatch(/Codex|Claude/);
    expect(homeShort(agent({}))).toBe('Lattice Aspect');
    expect(homeLabel(agent({}))).toBe('Lives in Lattice Aspect');
  });

  it('a Cursor mark says Cursor', () => {
    const html = renderToStaticMarkup(createElement(ProviderMark, { p: 'cursor' }));
    expect(html).toContain('aria-label="Cursor (removed)"');
    expect(html).not.toMatch(/Codex|Claude/);
  });

  it('an OpenCode agent is named OpenCode, not another runtime', () => {
    const html = renderToStaticMarkup(createElement(ProviderMark, { p: 'opencode' }));
    expect(html).toContain('aria-label="OpenCode"');
    expect(html).not.toMatch(/Codex|Claude/);
    expect(providerName('opencode')).toBe('OpenCode');
  });

  it('an app home is named for the runtime whose app it is', () => {
    const app = { sessionId: 's', link: 'claude://x', current: true } as AgentSummary['app'];
    expect(homeShort(agent({ provider: 'claude', app }))).toBe('Claude app');
    expect(homeLabel(agent({ provider: 'codex', app }))).toBe('Lives in the Codex app');
    expect(appName('grok')).toBe('Grok app');
    expect(sessionHome(agent({}))).toBe('Lattice Aspect');
  });
});

describe('Getting started names every runtime it can run', () => {
  const step = (id: string) => renderToStaticMarkup(createElement(GettingStarted, { step: TOUR.findIndex((s) => s.id === id), onStep: () => undefined, onClose: () => undefined, onPause: () => undefined }));

  it('the managed-agents step lists Grok, Cursor and Gemini beside Claude and Codex', () => {
    const html = step('managed');
    expect(html).toContain('start agents itself with Claude, Codex, Gemini, Grok, OpenCode or a local model');
    expect(html).not.toMatch(/Claude and Codex agents/);
  });

  it('the Agents step says managed agents of any runtime are listed too', () => {
    const html = step('talk');
    expect(html).toContain('the agents you started here with any AI tool');
    expect(html).not.toMatch(/every running and recent Claude Code and Codex session/);
  });
});

describe('a session key names its runtime', () => {
  it('reads every runtime prefix and nothing else', () => {
    expect(providerOfKey('grok:abc')).toBe('grok');
    expect(providerOfKey('cursor:abc')).toBe('cursor');
    expect(providerOfKey('antigravity:abc')).toBe('antigravity');
    expect(providerOfKey('opencode:abc')).toBe('opencode');
    expect(providerOfKey('local:abc')).toBe('local');
    expect(providerOfKey('codex:abc')).toBe('codex');
    expect(providerOfKey('answer:abc')).toBeUndefined();
    expect(providerOfKey(undefined)).toBeUndefined();
  });

  it('names lists and CLIs through the vocabulary', () => {
    expect(runtimeList(['claude', 'codex'])).toBe('Claude or Codex');
    expect(cliName('claude')).toBe('Claude Code');
    expect(cliName('cursor')).toBe('Cursor (removed)');
  });

  it("a map mark's tip names a Grok session Grok, not Claude", () => {
    const key = 'grok:5d6e7f80';
    const feed = { map: { ns: 'act-code', kind: 'graphify', marks: [{ nodeId: 'n1', match: 'file', tone: 'read', eventIds: ['e1'], sessions: [key], at: '2026-11-06T01:00:00Z' }], groups: [], unindexed: [] }, events: [{ id: 'e1', sessionKey: key, provider: 'grok', summary: 'Read notes.md', at: '2026-11-06T01:00:00Z', endedAt: '2026-11-06T01:00:01Z', status: 'succeeded', category: 'read', target: { kind: 'file', path: 'C:/x/notes.md' } }], sessions: [] } as unknown as ActivityFeed;
    const tip = buildOverlay(feed, new Set(['n1']), new Set(), { now: Date.parse('2026-11-06T01:05:00Z') }).tips.get('n1');
    expect(tip).toContain('Read notes.md · Grok ·');
  });
});
