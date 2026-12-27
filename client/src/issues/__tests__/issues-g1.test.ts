import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { IngestKindResult, IngestStatus } from '@shared/issues-ingest';
import { ListRows } from '../Triage';
import { changesOf, fixReportInput, sourceInput } from '../ResolutionForms';
import { messageReferable } from '../MessageIssue';
import { recordsPassWords } from '../../releases/view';
import { namedBuilds } from '../../releases/data';
import type { BuildRecord } from '@shared/issues';

/**
 * G1 (2026-11-20; docs/issues/notes/G1.md), the page's side: the owner's fix report carries his words and never a check;
 * the source form sends the attempt's form; an observed session's message can be referenced; the last read of the release
 * records is said in plain words; a runtime view's labels name builds outside the page read.
 */

describe('the owner\'s fix report and source', () => {
  it('sends his words only, with no check, so nothing of it can read as a pass', () => {
    const input = fixReportInput({ cause: ' Mouse-down closed it. ', changes: '4e1a9c2\nclient/src/Picker.tsx\nMoved the close to mouse-up', limitations: '', proposedVerification: 'Open the picker.', releaseNote: '' }, 3, 'page:k1');
    expect(input).toEqual({ expectedRevision: 3, idempotencyKey: 'page:k1', cause: 'Mouse-down closed it.', changes: [{ kind: 'commit', sha: '4e1a9c2' }, { kind: 'file', path: 'client/src/Picker.tsx' }, { kind: 'manual', text: 'Moved the close to mouse-up' }], proposedVerification: 'Open the picker.', checks: [], taskIds: [] });
    expect(changesOf('README.md\n\n  ')).toEqual([{ kind: 'file', path: 'README.md' }]);
  });
  it('the source is the attempt\'s form; nothing named is nothing sent', () => {
    expect(sourceInput({ commit: 'ABCDEF1', state: 'dirty', fingerprint: ' fp-1234567 ' })).toEqual({ commit: 'abcdef1', dirty: true, fingerprint: 'fp-1234567' });
    expect(sourceInput({ commit: '', state: 'clean', fingerprint: '' })).toBeUndefined();
    expect(sourceInput({ commit: 'abcdef1', state: 'unknown', fingerprint: '' })).toEqual({ commit: 'abcdef1' });
  });
});

describe('an observed session\'s message', () => {
  it('is referable by provider, session and event; a managed one still needs its 32-hex id and number', () => {
    expect(messageReferable({ conversationKind: 'observed', conversationId: '5b0c2a9e-7d41-4c55-9a7e-2f1e0d3c4b5a', seq: 0, provider: 'claude', event: '18342:1' })).toBe(true);
    expect(messageReferable({ conversationKind: 'observed', conversationId: '5b0c2a9e-7d41', seq: 0, event: '18342:1' })).toBe(false);
    expect(messageReferable({ conversationKind: 'observed', conversationId: 'a b', seq: 0, provider: 'codex', event: '1' })).toBe(false);
    expect(messageReferable({ conversationKind: 'managed', conversationId: 'a'.repeat(32), seq: 4 })).toBe(true);
    expect(messageReferable({ conversationKind: 'managed', conversationId: 'a'.repeat(32), seq: 0 })).toBe(false);
  });
});

describe('reading the release records', () => {
  const k = (o: Partial<IngestKindResult> = {}): IngestKindResult => ({ read: 0, recorded: 0, already: 0, unassigned: 0, skipped: 0, newer: 0, refused: 0, truncated: false, ...o });
  const pass = (o: Partial<NonNullable<IngestStatus['lastPass']>> = {}): IngestStatus => ({ running: false, selfEveryMs: null, lastPass: { id: 'p1', trigger: 'request', startedAt: '2026-11-20T10:00:00.000Z', endedAt: '2026-11-20T10:00:01.000Z', recordsFound: true, builds: k({ recorded: 1 }), receipts: k({ recorded: 2, already: 1 }), checks: k(), unassigned: [], problems: [], self: { at: '2026-11-20T10:00:01.000Z', recorded: false, known: false }, ...o } });
  it('says when, what was taken in, what was skipped and what matched no project, from the service\'s own status', () => {
    expect(recordsPassWords(undefined).line).toMatch(/^Reading when/);
    expect(recordsPassWords({ running: true, selfEveryMs: null }).line).toBe('Reading the release records now…');
    expect(recordsPassWords({ running: false, selfEveryMs: null }).line).toBe('The release records have not been read since this service started.');
    const w = recordsPassWords(pass());
    expect(w.line).toMatch(/^Last read .+: 1 new build, 2 new receipts \(1 already recorded\), 0 new checks\.$/);
    expect(w.detail).toEqual([]);
    const busy = recordsPassWords(pass({ builds: k({ skipped: 2, unassigned: 1 }), receipts: k({ truncated: true }) }));
    expect(busy.detail).toEqual(['2 records were skipped (unreadable or of a newer format).', '1 matched no registered project and waits in the controller\'s folder.', 'More records wait for the next read.']);
    expect(recordsPassWords(pass({ recordsFound: false })).line).toMatch(/no files to import/);
  });
});

describe('an issue row\'s attempt word (package G)', () => {
  it('an open attempt says it is open, never that someone works on it: a reopen or an unstarted task makes one', () => {
    const row = { id: 'iss_1', projectId: 'p', projectName: 'Lattice Aspect', key: 'AOS-1', number: 1, title: 'Title says build 2', type: 'bug' as const, priority: 'medium' as const, labels: [], status: 'inbox' as const, teamIds: [], owners: [], archived: false, createdAt: '2026-11-20T08:00:00.000Z', updatedAt: '2026-11-20T08:44:00.000Z', revision: 8, evidence: 1 };
    const html = (attempt: 'open' | 'reported') => renderToStaticMarkup(createElement(ListRows, { items: [{ ...row, attempt }] as never, showProject: false, onOpen: () => undefined }));
    expect(html('open')).toContain('Attempt open');
    expect(html('open')).not.toContain('worked on');
    expect(html('reported')).toContain('Fix reported');
  });
});

describe('builds outside the page read', () => {
  it('are named from the runtime view\'s labels', () => {
    const b2 = { buildId: 'bid-2', label: 'B2', number: 2 } as BuildRecord;
    const named = namedBuilds([b2], { instances: [], receipts: [], observations: [], labels: { 'bid-1': 'B1', 'bid-2': 'B2' } });
    expect(named.map((b) => [b.buildId, b.label, b.number])).toEqual([['bid-2', 'B2', 2], ['bid-1', 'B1', 1]]);
  });
});
