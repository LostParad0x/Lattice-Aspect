import { describe, expect, it } from 'vitest';
import type { AgentSendOption, AgentSummary } from '@shared/types';
import { sendBadge, sessionHome, startMissing } from '../capability';

const opt = (mode: AgentSendOption['mode']): AgentSendOption => ({ mode, label: mode, detail: `${mode} detail`, status: 'verified', permissions: [] });
const row = (extra: Partial<AgentSummary>): AgentSummary => ({ key: 'claude:s', provider: 'claude', sessionId: 's', title: 't', origin: 'claude-cli', state: 'ended', stateSource: 'transcript', send: [], canOpenTerminal: false, ...extra });
const app = { id: 'a', title: 'x', link: 'claude://x', current: true, archived: false } as unknown as AgentSummary['app'];

describe('a list row’s send badge, from the server’s send options (2026-11-03)', () => {
  it('says Message here for an unblocked continue', () => {
    expect(sendBadge(row({ send: [opt('continue'), opt('fork')] }))).toEqual({ label: 'Message here', title: 'continue detail' });
    expect(sendBadge(row({ provider: 'codex', send: [opt('continue'), opt('queue')] })).label).toBe('Message here');
  });

  it('says Relay when the server offers a queue into a live session, with its blocked reason in the tooltip', () => {
    const b = sendBadge(row({ send: [opt('queue'), opt('fork')], sendBlockedReason: 'Lives in the Claude app.' }));
    expect(b.label).toBe('Relay');
    expect(b.title).toContain('queue detail');
    expect(b.title).toContain('Lives in the Claude app.');
    expect(sendBadge(row({ provider: 'codex', send: [opt('queue')], sendBlockedReason: 'mid-turn' })).label).toBe('Relay');
  });

  it('says Fork only when fork is all there is', () => {
    expect(sendBadge(row({ send: [opt('fork')], sendBlockedReason: 'Open in another app.' }))).toEqual({ label: 'Fork only', title: 'Open in another app.\n\nfork detail' });
  });

  it('says Read only with the blocked reason when there is nothing, or a continue the server blocked', () => {
    expect(sendBadge(row({ sendBlockedReason: 'Folder not on this machine.' }))).toEqual({ label: 'Read only', title: 'Folder not on this machine.' });
    expect(sendBadge(row({ send: [opt('continue')], sendBlockedReason: 'A turn is running.' })).label).toBe('Read only');
    expect(sendBadge(row({})).title).toMatch(/can't send messages to this conversation/);
  });

  it('lets a managed conversation take a message, even mid-turn, unless the server gave it no options for another reason', () => {
    expect(sendBadge(row({ managedId: 'm', send: [opt('continue'), opt('queue')] })).label).toBe('Message here');
    expect(sendBadge(row({ managedId: 'm', turn: { id: 't' } as AgentSummary['turn'], sendBlockedReason: 'A turn is running.' })).label).toBe('Message here');
    expect(sendBadge(row({ managedId: 'm', sendBlockedReason: 'Outside the managed scope.' })).label).toBe('Read only');
  });
});

describe('where a session lives (2026-11-03)', () => {
  it('names the app, Lattice Aspect or the CLI', () => {
    expect(sessionHome(row({ app }))).toBe('Claude app');
    expect(sessionHome(row({ provider: 'codex', app }))).toBe('Codex app');
    expect(sessionHome(row({ origin: 'codex-desktop', provider: 'codex' }))).toBe('Codex app');
    expect(sessionHome(row({ origin: 'agentic-os' }))).toBe('Lattice Aspect');
    expect(sessionHome(row({ managedId: 'm', origin: 'unknown' }))).toBe('Lattice Aspect');
    expect(sessionHome(row({ origin: 'claude-cli' }))).toBe('CLI');
    expect(sessionHome(row({ origin: 'codex-cli', provider: 'codex' }))).toBe('CLI');
  });
});

describe('what stops New agent’s Start (2026-11-03)', () => {
  const ok = { providerLabel: 'Codex', catalogLoaded: true, model: 'gpt', message: 'Fix the bug' };
  it('starts with a model and a first message', () => expect(startMissing(ok)).toBeUndefined());
  it('says the one thing that is missing, in order', () => {
    expect(startMissing({ ...ok, catalogLoaded: false })).toMatch(/Checking Codex/);
    expect(startMissing({ ...ok, unavailable: 'signed out' })).toBe('Codex can\'t run here right now: signed out');
    expect(startMissing({ ...ok, model: ' ' })).toMatch(/model/);
    expect(startMissing({ ...ok, message: '' })).toBe('Write the first message.');
  });
});
