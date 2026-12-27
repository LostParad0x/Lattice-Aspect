import { describe, expect, it } from 'vitest';
import type { KeptProcess } from '@shared/unified';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ManagedSnapshot, PendingRequest } from '@shared/unified';
import { keptFor, keptLabel, keptStopMessage, RuntimeCustody } from '../RuntimeCustody';
import { WaitingDecision, waitingApproval } from '../components/RequestCard';

const approval = {
  id: 'request', title: 'Run command?', kind: 'approval', state: 'pending', questions: [], scope: '', detail: '',
  parts: { command: 'git status' }, decisions: ['allow-once', 'allow-turn', 'allow-task', 'allow-run', 'allow-agent', 'deny'],
} as unknown as PendingRequest;
const drawWaiting = (request: PendingRequest) => renderToStaticMarkup(createElement(WaitingDecision, { request, refresh: () => undefined }));

it('OR-17 OR-28 waits for the complete text to be visible before offering Allow once, and never offers a standing grant', () => {
  expect(waitingApproval(approval)).toMatchObject({ once: true, deny: true, summary: 'Run command? · git status' });
  const html = drawWaiting(approval);
  expect(html).toContain('git status');
  expect(html).toContain('Deny');
  expect(html).toContain('Review');
  expect(html).not.toContain('Allow');
  expect(waitingApproval({ ...approval, decisions: ['deny'] }).once).toBe(false);
  expect(waitingApproval({ ...approval, decisions: ['allow-turn'] })).toMatchObject({ once: false, deny: false });
  const withFields = drawWaiting({ ...approval, questions: [{ id: 'why', question: 'Reason', options: [] }] });
  expect(withFields).toContain('Review');
  expect(withFields).not.toMatch(/Allow|Deny/);
  expect(drawWaiting({ ...approval, state: 'sent' })).toBe('');
  expect(drawWaiting({ ...approval, kind: 'input', decisions: ['answer'] })).not.toMatch(/Send answer|Allow|Deny/);
});

it('OR-28 preserves the end of a long chained command and routes edits, warnings and cut content to Review', () => {
  const command = 'git status && echo ' + 'more '.repeat(180) + 'last argument';
  const r = { ...approval, parts: { command }, scope: 'C:\\work', detail: 'Additional arguments' };
  expect(waitingApproval(r).summary).toContain(command);
  const html = drawWaiting(r);
  expect(html).toContain('last argument');
  expect(html).toContain('Additional arguments');
  expect(html).toContain('Review');
  expect(html).not.toContain('Allow');
  for (const parts of [{ command, notes: ['No network limit'] }, { command, cut: true as const }, { file: 'idea', changes: [{ old: 'a', new: 'b' }] }, { file: 'idea', content: '' }]) {
    expect(waitingApproval({ ...approval, parts }).once).toBe(false);
  }
});

it('shows unavailable recovery even when there is no active turn or other warning', () => {
  const html = renderToStaticMarkup(createElement(RuntimeCustody, { snapshot: {
    session: { execution: 'finished', provider: 'codex' }, actions: [], custodyRecoveryAvailable: false,
  } as unknown as ManagedSnapshot }));
  expect(html).toContain('safely recover this conversation right now');
  expect(html).not.toMatch(/Check again|Try again|Recovery controls remain available/);
});

it('keeps the host error in Details with one readable recovery action', () => {
  const error = 'Pooled Codex app-server exited unexpectedly (code=1, signal=null).';
  const html = renderToStaticMarkup(createElement(RuntimeCustody, { snapshot: {
    session: { execution: 'unknown', provider: 'codex', error }, actions: [],
    custody: { state: 'cleanup-pending', descendants: 'unresolved', processes: [], detail: 'Pending exit check' },
  } as unknown as ManagedSnapshot }));
  const [notice, details] = html.split('<details');
  expect(notice).toContain('Codex stopped responding');
  expect(notice).toContain('Check again');
  expect(notice).not.toContain('app-server');
  expect(details).toContain(error);
  expect(html.split(error)).toHaveLength(2);
});

it('OR-18 leaves a working or released conversation quiet, with crash diagnostics under Details', () => {
  const draw = (state: string, execution: string) => renderToStaticMarkup(createElement(RuntimeCustody, { snapshot: {
    session: { execution, provider: 'codex' }, actions: [], custody: { state, actionId: 'internal-id', cwd: 'D:\\Project', descendants: 'unresolved', processes: [], detail: 'Internal diagnostic' },
  } as unknown as ManagedSnapshot }));
  expect(draw('released', 'finished')).toBe('');
  expect(draw('owned', 'running')).toBe('');
  const html = draw('cleanup-pending', 'unknown');
  expect(html).toContain('Codex');
  expect(html).toContain('Check again');
  expect(html).toMatch(/<details[^>]*><summary>Details<\/summary>[\s\S]+Internal diagnostic/);
  expect(html.split('<details')[0]).not.toMatch(/internal-id|custody ledger|Internal diagnostic/);
});

// Kept processes (2026-11-20, the owner's "Keep it, free folder"): how Runtime custody and the conversation name one, how
// long it has run, and what its Stop says it ends before it is pressed.
const kept = (over: Partial<KeptProcess> = {}): KeptProcess => ({ version: 1, id: 'k', sessionId: 's', actionId: 'a', generation: 'g', provider: 'claude', agent: 'Orion', cwd: 'C:\\work\\site', commands: ['npm run dev'], keys: ['g'], processes: [{ pid: 1, createdAt: '1', executable: 'C:\\Program Files\\nodejs\\node.exe' }], live: 1, startedAt: '2026-11-20T10:00:00.000Z', keptAt: '2026-11-20T10:00:05.000Z', checkedAt: '2026-11-20T10:00:05.000Z', boot: 'b', state: 'kept', ...over });

describe('a kept process as people read it', () => {
  it('is named by the command the agent gave, else by its programs', () => {
    expect(keptLabel(kept())).toBe('npm run dev');
    expect(keptLabel(kept({ commands: [], processes: [{ pid: 1, createdAt: '1', executable: 'C:\\Windows\\System32\\PING.EXE' }, { pid: 2, createdAt: '2', executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' }] }))).toBe('PING.EXE, powershell.exe');
  });
  it('says how long it has run', () => {
    const start = Date.parse('2026-11-20T10:00:00.000Z');
    expect(keptFor('2026-11-20T10:00:00.000Z', start + 4 * 60_000)).toBe('running 4 min');
    expect(keptFor('2026-11-20T10:00:00.000Z', start + 125 * 60_000)).toBe('running 2 h 5 min');
    expect(keptFor('2026-11-20T10:00:00.000Z', start + 120 * 60_000)).toBe('running 2 h');
  });
  it('its Stop says it ends the whole job its turn left, and nothing else', () => {
    expect(keptStopMessage(kept())).toBe('Lattice Aspect ends this program and everything it started (1 program when last checked, in C:\\work\\site). Later replies, other conversations and other programs aren\'t affected.');
    expect(keptStopMessage(kept({ commands: ['npm run dev', 'npm run watch'], live: 3 }))).toMatch(/\(3 programs when last checked, in C:\\work\\site\)\..* The same reply also left “npm run watch” running, and they end with it\.$/);
  });
});
