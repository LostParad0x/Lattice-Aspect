import { describe, expect, it } from 'vitest';
import { SEARCH_CAPS, type ConversationResults } from '@shared/conversation-search';
import { checkArgs, conversationEntries } from '../commands';

/**
 * The palette's matches inside conversations (upgrade plan 2.5): their own group after the other results, who said it and
 * the piece around the words, each opening its conversation at the record, and a plain line when the scan stopped at a cap.
 */
const caps = { sessions: SEARCH_CAPS.sessions, bytesPerSession: SEARCH_CAPS.bytesPerSession, totalMs: SEARCH_CAPS.totalMs, hits: SEARCH_CAPS.hits };
const results = (hits: ConversationResults['hits'], scan: Partial<ConversationResults['scan']> = {}): ConversationResults => ({ q: 'orchid', hits, scan: { searched: 3, total: 3, partial: 0, caps, ms: 12, ...scan } });

describe('matches inside conversations in the palette', () => {
  it('lists who said it and the snippet, and opens the conversation at that record', () => {
    const rows = conversationEntries(results([
      { key: 'claude:abc', provider: 'claude', title: 'Orchid release', role: 'assistant', snippet: 'Working on the orchid notes.', locator: { offset: 4096, eventId: '4096:0' } },
      { key: 'codex:def', provider: 'codex', title: 'Handoff', role: 'user', from: 'Lattice Aspect', snippet: '…the orchid plan…', locator: { offset: 0, eventId: '0:1' } },
      { key: 'claude:ghi', provider: 'claude', title: 'Mine', role: 'user', snippet: 'orchid?', locator: { offset: 12, eventId: '12:0' } },
    ]));
    expect(rows.map((r) => [r.group, r.label, r.hint])).toEqual([
      ['In conversations', 'Agent: Working on the orchid notes.', 'Orchid release'],
      ['In conversations', 'Lattice Aspect: …the orchid plan…', 'Handoff'],
      ['In conversations', 'You: orchid?', 'Mine'],
    ]);
    expect(rows[0]).toMatchObject({ cmd: 'app.open-conversation-at', args: { session: 'claude:abc', offset: 4096, event: '4096:0' } });
    for (const r of rows) expect(checkArgs(r.cmd, r.args ?? {})).toEqual({ ok: true, args: expect.any(Object) });
  });

  it('says plainly when the scan stopped at a cap, or that nothing matched', () => {
    const capped = conversationEntries(results([], { searched: 40, total: 112, stopped: 'sessions' }));
    expect(capped).toEqual([expect.objectContaining({ id: 'fc-scan', disabled: true, label: 'Nothing said in the 40 conversations searched matches. Searched the 40 most recent conversations of 112.' })]);
    expect(conversationEntries(results([]))[0]!.label).toBe('Nothing said in the 3 conversations searched matches.');
    // UI package 2: no section at all when no conversation was searched, and no "nothing said" for a query under three letters
    expect(conversationEntries(results([], { searched: 0, total: 0 }))).toEqual([]);
    expect(conversationEntries({ ...results([]), q: 'zq' })).toEqual([]);
    expect(conversationEntries({ ...results([], { searched: 40, total: 112, stopped: 'sessions' }), q: 'zq' })[0]!.label).toBe('Searched the 40 most recent conversations of 112.');
    expect(conversationEntries(undefined)).toEqual([]);
  });
});
