import { describe, expect, it } from 'vitest';
import type { HeldBy, ManagedSession } from '@shared/unified';
import type { AgentSummary } from '@shared/types';
import { canOpenInClaudeApp, openMessage, takeBackMessage } from '../RuntimeCustody';
import { sendBadge, sessionHome } from '../capability';

const id = '6f1e2d3c-4b5a-4968-8776-655443322110';
const session = (over: Partial<ManagedSession> = {}): ManagedSession => ({ id: 'a'.repeat(32), key: 'k', version: 1, provider: 'claude', title: 'Probe', cwd: 'C:\\work', createdBy: 'user', kind: 'managed', binding: { nativeId: id, executor: 'owned-process', writer: 'unknown' }, config: { model: 'claude-haiku-5-5', policy: 'review', trustRuntime: true }, configVersion: 1, connection: 'disconnected', execution: 'finished', outcome: 'unreviewed', createdAt: '', updatedAt: '', ...over } as ManagedSession);
const held = (over: Partial<HeldBy>): HeldBy => ({ holder: 'claude-app', state: 'open', blocksSend: true, label: 'Lives in the Claude app · its permissions apply', detail: 'd', checkedAt: '', ...over });

describe('Open in Claude app on a managed agent’s header (wave 5 P1)', () => {
  it('is offered for a settled managed Claude agent that has a session, and not otherwise', () => {
    expect(canOpenInClaudeApp(session())).toBe(true);
    expect(canOpenInClaudeApp(session({ heldBy: held({ state: 'holding' }) }))).toBe(true); // open it there again
    expect(canOpenInClaudeApp(session({ provider: 'codex' }))).toBe(false);
    expect(canOpenInClaudeApp(session({ binding: { executor: 'owned-process', writer: 'unknown' } }))).toBe(false);
    expect(canOpenInClaudeApp(session({ execution: 'running' }))).toBe(false);
    expect(canOpenInClaudeApp(session(), true)).toBe(false); // a send is queued
    expect(canOpenInClaudeApp(session({ archivedAt: '2026-11-05T00:00:00Z' }))).toBe(false);
    expect(canOpenInClaudeApp(session({ heldBy: held({ holder: 'claude-code', state: 'holding' }) }))).toBe(false);
  });

  it('asks first, saying what is copied, what starts and whose permissions apply', () => {
    const m = openMessage(session());
    expect(m).toContain(`claude --desktop --resume ${id}`);
    expect(m).toMatch(/first saves a copy of this conversation/);
    expect(m).toMatch(/the Claude app’s own permissions and tools apply, not this agent’s review limits/);
    expect(m).toMatch(/archive it in the Claude app, then click Take back here/);
    expect(m).toMatch(/Deleting it in the Claude app erases it there, but Lattice Aspect keeps its copy/);
  });

  it('take-back warns about the context cost first, and about what a Delete lost', () => {
    const archived = takeBackMessage(held({ state: 'released', released: { reason: 'archive', transcriptGone: false }, takeBack: { transcriptBytes: 658 * 1024, addedBytes: 600 * 1024, copyBytes: 58 * 1024, copyAt: '2026-11-05T10:00:00Z' } }));
    expect(archived).toMatch(/added 600 KB to its history since it was opened there \(658 KB now\)/);
    expect(archived).toMatch(/re-read about 92,000 tokens/);
    expect(archived).not.toMatch(/restores its copy/);
    const deleted = takeBackMessage(held({ state: 'released', released: { reason: 'delete', transcriptGone: true }, takeBack: { transcriptBytes: 0, addedBytes: 0, copyBytes: 2 * 1024 * 1024, copyAt: '2026-11-05T10:00:00Z' } }));
    expect(deleted).toMatch(/restores its copy from .* \(2\.0 MB\)\. Anything said in the Claude app after that is lost/);
  });

  it('the Agents row reads the server’s summary: home "Claude app", nothing to send, the "Lives in" words as its reason', () => {
    const row: AgentSummary = { key: 'k', provider: 'claude', sessionId: 'a'.repeat(32), managedId: 'a'.repeat(32), title: 'Probe', origin: 'agentic-os', state: 'ended', stateSource: 'agentic-os', send: [], canOpenTerminal: false, sendBlockedReason: 'Lives in the Claude app · its permissions apply. Handed to the Claude app…', app: { sessionId: `local_${id}`, archived: false, link: `claude://claude.ai/epitaxy/local_${id}`, current: true } };
    expect(sessionHome(row)).toBe('Claude app');
    expect(sendBadge(row)).toEqual({ label: 'Read only', title: row.sendBlockedReason });
  });
});
