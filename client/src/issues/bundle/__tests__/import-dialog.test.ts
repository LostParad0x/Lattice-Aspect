import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ImportPreviewRow } from '@shared/issue-bundle';
import { ImportOutcomeView, ResultRow } from '../ImportResultsDialog';

/** The import dialog's rows as drawn (package F, 2026-11-19): decisions only on ready rows, reconciliation on stale ones, reasons on invalid ones. */
const none = () => undefined;
const row = (over: Partial<ImportPreviewRow>): ImportPreviewRow => ({ index: 0, resultId: 'r1', issueId: 'iss_1', key: 'AOS-1', title: 'Drop-down closes', outcome: 'fixed', status: 'ready', problems: [], warnings: [], changes: ['Record an imported fix report on AOS-1.'], against: 3, ...over });
const draw = (r: ImportPreviewRow, accept?: boolean) => renderToStaticMarkup(createElement(ResultRow, { row: r, accept, busy: false, onDecide: none, onReconcile: none }));

describe('a result row', () => {
  it('a ready result offers Accept and Reject, named for the result, and lists what applying it changes', () => {
    const html = draw(row({}), true);
    expect(html).toContain('role="radiogroup" aria-label="Decide r1"');
    expect(html).toMatch(/<input type="radio" name="ib-0" checked=""\/>Accept/);
    expect(html).toContain('aria-label="What applying it changes"');
    expect(html).toContain('Record an imported fix report on AOS-1.');
    expect(html).toContain('class="ib-chip ok">Ready');
  });

  it('a stale result offers only a reconciliation (a fresh preview), with what changed; no decision', () => {
    const html = draw(row({ status: 'stale', problems: ['AOS-1 changed since the export.'], changedSince: ['Title is now "x"'], changes: [] }));
    expect(html).not.toContain('radiogroup');
    expect(html).toContain('>Compare with the latest version</button>');
    expect(html).toContain('Title is now &quot;x&quot;');
    expect(html).toContain('class="ib-chip warn">Changed since export');
  });

  it('an invalid result lists its reasons and offers nothing; the outcome says what was and was not applied', () => {
    const html = draw(row({ status: 'invalid', problems: ['A result cannot claim "verified".'], changes: [] }));
    expect(html).not.toContain('radiogroup');
    expect(html).not.toContain('Reconcile');
    expect(html).toContain('aria-label="Why it cannot be applied"');
    expect(html).toContain('class="ib-chip danger">Invalid');
    const out = renderToStaticMarkup(createElement(ImportOutcomeView, { outcome: { applied: [{ resultId: 'r1', issueId: 'iss_1', key: 'AOS-1', revision: 5 }], skipped: [{ resultId: 'r2', key: 'AOS-2', reason: 'Rejected: left as it was.' }], failed: [{ resultId: 'r3', key: 'AOS-3', reason: 'AOS-3 changed again since your preview.' }], untouched: [] } }));
    expect(out).toContain('Applied AOS-1, stored as imported.');
    expect(out).toContain('AOS-2: Rejected: left as it was.');
    expect(out).toContain('class="ib-lines danger"><li>AOS-3: AOS-3 changed again since your preview.</li>');
  });
});
