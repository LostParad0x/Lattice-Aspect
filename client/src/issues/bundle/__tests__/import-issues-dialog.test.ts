import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ImportFileOutcome, ImportFileRow } from '@shared/issue-import';
import { IMPORT_PAGE, ImportFileOutcomeView, ImportFileRowView } from '../ImportIssuesDialog';

/**
 * The issue import dialog's rows and result as drawn (2026-11-20): a checkbox only on items that can be added (new and
 * likely duplicates), the existing key on an already imported item, reasons on an invalid one, ignored fields named; the
 * result says what was added with its keys, what was skipped and why, and offers a retry for failures.
 */
const none = () => undefined;
const row = (over: Partial<ImportFileRow>): ImportFileRow => ({ index: 0, ref: 'aos-001', title: 'Voice drop-down closes', status: 'new', type: 'bug', priority: 'high', issueStatus: 'ready', labels: ['voice'], problems: [], warnings: [], ignored: [], ...over });
const draw = (r: ImportFileRow, selected = false) => renderToStaticMarkup(createElement(ImportFileRowView, { row: r, selected, busy: false, onToggle: none }));

describe('an item row', () => {
  it('a new item has a named checkbox, its type, priority, landing status and labels, and its details folded', () => {
    const html = draw(row({ description: 'It closes on open.', source: 'docs/voice/README.md' }), true);
    expect(html).toContain('<input type="checkbox" aria-label="Add aos-001: Voice drop-down closes" checked=""/>');
    expect(html).toContain('aria-label="aos-001: Voice drop-down closes, New"');
    expect(html).toContain('class="ib-chip ok">New');
    expect(html).toContain('Bug · High · to Ready · voice');
    expect(html).toContain('<summary>Details</summary>');
    expect(html).toContain('Source: docs/voice/README.md');
  });

  it('a likely duplicate can still be selected and names the open issue; an already imported item has no checkbox and says its key and an edit since', () => {
    const dup = draw(row({ status: 'duplicate', duplicates: [{ issueId: 'iss_1', key: 'AOS-1', title: 'Voice drop-down closes' }], warnings: ['Looks like AOS-1: an open issue with the same title. It is still imported if you select it.'] }));
    expect(dup).toContain('type="checkbox"');
    expect(dup).toContain('class="ib-chip warn">Likely duplicate');
    expect(dup).toContain('aria-label="Worth knowing"><li>Looks like AOS-1');
    const done = draw(row({ status: 'imported', existing: { issueId: 'iss_2', key: 'AOS-2', edited: true, archived: false, importedAt: '2026-11-20T10:00:00.000Z' } }));
    expect(done).not.toContain('type="checkbox"');
    expect(done).toContain('Already imported as <b>AOS-2</b>, edited since. Importing again adds nothing.');
  });

  it('an item that names blockers says what it is blocked by, in the row\'s own meta line (2026-11-21)', () => {
    expect(draw(row({ ref: 'aos-003', blockedBy: ['aos-001', 'aos-002'] }))).toContain('<div class="ib-meta">Blocked by aos-001, aos-002</div>');
    expect(draw(row({}))).not.toContain('Blocked by');
  });

  it('an invalid item lists its reasons and offers nothing; ignored fields are named', () => {
    const html = draw(row({ status: 'invalid', title: undefined, type: undefined, priority: undefined, issueStatus: undefined, labels: undefined, problems: ['title: missing.'], ignored: ['verified', 'buildId'] }));
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain('class="ib-chip danger">Invalid');
    expect(html).toContain('An item that could not be read');
    expect(html).toContain('aria-label="Why it cannot be imported"><li>title: missing.</li>');
    expect(html).toContain('Ignored fields: verified, buildId');
  });
});

describe('the result', () => {
  const outcome = (over: Partial<ImportFileOutcome>): ImportFileOutcome => ({ projectId: 'aos', projectName: 'Lattice Aspect', added: [], skipped: [], failed: [], notSelected: 0, ...over });
  const draw = (o: ImportFileOutcome) => renderToStaticMarkup(createElement(ImportFileOutcomeView, { outcome: o, busy: false, onRetry: none }));

  it('says what was added with the keys, what was skipped and why, what was left out, and offers a retry for failures', () => {
    const html = draw(outcome({
      added: [{ ref: 'a', issueId: 'iss_a', key: 'AOS-4' }, { ref: 'b', issueId: 'iss_b', key: 'AOS-5', resumed: true }],
      skipped: [{ ref: 'c', key: 'AOS-2', reason: 'Already imported as AOS-2; nothing was added.' }],
      failed: [{ ref: 'd', reason: 'Interrupted; importing this file again finishes it without adding it twice.' }],
      notSelected: 3,
    }));
    expect(html).toContain('Added 2 issues to Lattice Aspect: AOS-4, AOS-5 (finished).');
    expect(html).toContain('<li>c (AOS-2): Already imported as AOS-2; nothing was added.</li>');
    expect(html).toContain('<li>d: Interrupted; importing this file again finishes it without adding it twice.</li>');
    expect(html).toContain('>Try it again</button>');
    expect(html).toContain('3 items were not selected and left out.');
    expect(html).toContain('aria-live="polite"');
  });

  it('says how many blocking links were made and lists each one not made with why; nothing about links when the file names none (2026-11-21)', () => {
    const html = draw(outcome({ added: [{ ref: 'b', issueId: 'iss_b', key: 'AOS-5' }], links: { made: 1, notMade: [{ ref: 'b', key: 'AOS-5', blockedBy: 'c', reason: 'c was not selected, so it was not filed.' }, { ref: 'd', blockedBy: 'b', reason: 'd was not selected, so it was not filed.' }] } }));
    expect(html).toContain('Blocking links: 1 made, 2 not made:');
    expect(html).toContain('<ul class="ib-lines warn"><li>AOS-5 blocked by c: c was not selected, so it was not filed.</li><li>d blocked by b: d was not selected, so it was not filed.</li></ul>');
    expect(draw(outcome({ links: { made: 2, notMade: [] } }))).toContain('Blocking links: 2 made.');
    expect(draw(outcome({}))).not.toContain('Blocking links');
  });

  it('nothing added says so and offers no retry when nothing failed; a long list of keys is cut short', () => {
    expect(draw(outcome({ notSelected: 1 }))).toContain('Nothing was added.');
    expect(draw(outcome({}))).not.toContain('again</button>');
    const many = draw(outcome({ added: Array.from({ length: 45 }, (_, n) => ({ ref: `r${n}`, issueId: `iss_${n}`, key: `AOS-${n + 1}` })) }));
    expect(many).toContain('AOS-40 and 5 more.');
    expect(many).not.toContain('AOS-41');
    // the preview draws a group a page at a time
    expect(IMPORT_PAGE).toBeLessThanOrEqual(50);
  });
});
