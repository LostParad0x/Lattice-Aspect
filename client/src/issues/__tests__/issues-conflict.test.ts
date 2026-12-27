import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api';
import { issuesApi } from '../api';
import { ConflictView } from '../DetailSections';
import { changedFields, conflictOf, conflictRows, fieldsOf, reapply, updateFor } from '../edit';
import { detailOf, issue } from './issues-fixtures';

/**
 * Concurrent edits (assignment section 12): a save names the revision it was opened at; a stale one is refused with the
 * current record; the panel shows the person's text beside it, field by field, and applies it again only on their word,
 * on the current revision and only for the fields they changed, so neither side silently loses a change.
 */

afterEach(() => vi.unstubAllGlobals());

describe('a stale edit', () => {
  const opened = issue({ revision: 3 });
  const base = fieldsOf(opened);
  const mine = { ...base, title: 'Filter is reset on restart (board and list)', description: 'Both views.' };
  // meanwhile, elsewhere: the title and the release note changed (revision 4)
  const current = issue({ revision: 4, title: 'Filter lost after restart', releaseNote: 'The board keeps its filter.' });

  it('sends only the changed fields against the revision it was opened at', () => {
    expect(changedFields(base, mine)).toEqual(['title', 'description']);
    expect(updateFor(mine, changedFields(base, mine), 3)).toEqual({ expectedRevision: 3, title: 'Filter is reset on restart (board and list)', description: 'Both views.' });
  });

  it('a refusal comes back as a conflict carrying the current record, through the real client', async () => {
    const sent: Array<{ method: string; url: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({ method: init.method ?? 'GET', url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url === '/api/page/approval') return new Response(JSON.stringify({ token: 't' }), { status: 200 });
      return new Response(JSON.stringify({ error: 'AOS-142 was changed elsewhere since it was opened (now revision 4).', code: 'CONFLICT', current: detailOf(current) }), { status: 409 });
    });
    const err = await issuesApi.update('agentic-os', 'iss_142', updateFor(mine, changedFields(base, mine), 3)).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    const cur = conflictOf(err);
    expect(cur?.issue.revision).toBe(4);
    expect(sent.at(-1)).toEqual({ method: 'PATCH', url: '/api/issues/agentic-os/iss_142', body: { expectedRevision: 3, title: 'Filter is reset on restart (board and list)', description: 'Both views.' } });
    // a refusal that is not a conflict is not mistaken for one
    expect(conflictOf(new ApiError('nope', 400, 'BAD_REQUEST'))).toBeUndefined();
  });

  it('shows, field by field, what is yours and what is on the record now', () => {
    const rows = conflictRows(base, mine, current);
    expect(rows.map((r) => [r.field, r.iChanged, r.theyChanged, r.clash])).toEqual([
      ['title', true, true, true],
      ['description', true, false, false],
      ['releaseNote', false, true, false],
    ]);
    const out = renderToStaticMarkup(createElement(ConflictView, { rows, current, onReapply: () => undefined, onDiscard: () => undefined })).replace(/&#x27;/g, "'");
    for (const t of ['This issue changed elsewhere since you started editing', 'now revision 4', 'Nothing was saved. Your text is kept here.', 'Both changed', 'Changed elsewhere', 'Filter is reset on restart (board and list)', 'Filter lost after restart', 'The board keeps its filter.', 'not changed by you', 'Apply my changes on the current record', 'Drop mine, keep the record']) expect(out, t).toContain(t);
  });

  it('re-applying sends your fields on the current revision and leaves the other side’s change alone', () => {
    const input = reapply(base, mine, current);
    expect(input).toEqual({ expectedRevision: 4, title: 'Filter is reset on restart (board and list)', description: 'Both views.' });
    expect('releaseNote' in input).toBe(false);
  });

  it('acceptance criteria compare line by line, ignoring blank lines and spacing', () => {
    expect(changedFields(base, { ...base, acceptance: `${base.acceptance}\n\n  ` })).toEqual([]);
    expect(updateFor({ ...base, acceptance: 'One\n\nTwo ' }, ['acceptance'], 3)).toEqual({ expectedRevision: 3, acceptance: ['One', 'Two'] });
    // an emptied optional field is cleared, not sent as empty text
    expect(updateFor({ ...base, expected: '  ' }, ['expected'], 3)).toEqual({ expectedRevision: 3, expected: null });
  });
});
