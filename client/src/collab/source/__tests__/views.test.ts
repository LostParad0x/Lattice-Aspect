import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Queue } from '../Queue';
import { ProposalView, type ProposalViewProps } from '../ProposalView';
import { DiffView } from '../DiffView';
import { IntegrateBody } from '../dialogs';
import { parseDiff } from '../diff';
import { rightsOf } from '../flows';
import { ADA, BEN, DIFF, oid, people, pid, summary, view } from './fixtures';

/**
 * The source tab's screens (package P2), rendered as markup (the client tests run in Node with no DOM, as 3A's): the queue
 * says each state in words, the proposal says who may integrate and where, older approvals do not count, untrusted text is
 * text, and the diff reads out every line and places each thread under its line.
 */

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const noop = () => undefined;
const asyncNull = async () => null;
const asyncTrue = async () => true;

const props = (over: Partial<ProposalViewProps> = {}): ProposalViewProps => ({
  view: view(), shownRev: 2, people: people(ADA), me: ADA, rights: rightsOf({ memberRole: 'owner', thisDeviceHosts: true }), attached: true, requiredApprovals: 1, journal: false, busy: null,
  acceptedCommit: oid('a'), diff: { rev: 2, files: parseDiff(DIFF), partial: false, loading: false, binary: 1, error: null, pages: 1 }, more: false, mode: 'unified', conflicts: null,
  onMode: noop, onRev: noop, onMore: noop, onRetryDiff: noop, onIntegrate: noop, onReject: noop, onWithdraw: noop, onRebase: noop, onRevise: noop, onFetch: noop, onDismissConflicts: noop,
  onReview: asyncNull, onComment: asyncTrue, onReply: asyncTrue, onResolve: noop, ...over,
});

describe('the queue', () => {
  const list = [
    summary({ proposalId: pid(1), title: 'Approved one', ready: true }),
    summary({ proposalId: pid(2), title: 'Stale one', stale: true, ready: false, updatedAt: 2 }),
    summary({ proposalId: pid(3), title: 'Changes one', changesRequested: 1, ready: false, updatedAt: 3 }),
    summary({ proposalId: pid(4), title: 'Done one', status: 'integrated', updatedAt: 4 }),
  ];
  it('says each proposal\'s state, revision, approvals and author in words', () => {
    const out = html(createElement(Queue, { proposals: list, filter: 'all', selected: pid(1), requiredApprovals: 2, people: people(ADA), replica: false, truncated: false, onFilter: noop, onSelect: noop }));
    for (const w of ['Approved', 'Stale: needs a rebase', 'Changes requested', 'Integrated', 'revision 2', '1 of 2 approvals', 'Ben Okafor']) expect(out).toContain(w);
    expect(out).toContain('role="listbox"');
    expect(out.match(/aria-selected="true"/g)).toHaveLength(1);
    // one tab stop in the list: the selected proposal
    expect(out.match(/tabindex="0"/g)).toHaveLength(1);
  });
  it('the open filter leaves the integrated one out and counts each filter', () => {
    const out = html(createElement(Queue, { proposals: list, filter: 'open', selected: null, requiredApprovals: 1, people: null, replica: true, truncated: false, onFilter: noop, onSelect: noop }));
    expect(out).not.toContain('Done one');
    expect(out).toMatch(/Open <span class="src-count">3<\/span>/);
    expect(out).toContain('Older ones, and anything from before a fresh copy, are on the host');
  });
  it('empty: says how the queue starts', () => {
    expect(html(createElement(Queue, { proposals: [], filter: 'open', selected: null, requiredApprovals: 1, people: null, replica: false, truncated: false, onFilter: noop, onSelect: noop }))).toContain('No proposals yet');
  });
});

describe('one proposal', () => {
  it('on the host, an approved proposal offers Integrate; reviews on an older revision are said not to count', () => {
    const out = html(createElement(ProposalView, props()));
    expect(out).toContain('Integrate revision 2');
    expect(out).toContain('On revision 1, an older one: it does not count for revision 2.');
    expect(out).toContain('Agent <code>codex-builder</code> for');
    expect(out).toContain('LA-42');
  });
  it('on a member\'s device, a maintainer is told plainly that only the host integrates, and no Integrate is shown', () => {
    const out = html(createElement(ProposalView, props({ rights: rightsOf({ memberRole: 'maintainer', thisDeviceHosts: false }) })));
    expect(out).not.toContain('Integrate revision');
    expect(out).toContain('Only the host integrates.');
  });
  it('a stale proposal says it needs a rebase, offers it to an integrator, and offers fetching into a local branch', () => {
    const out = html(createElement(ProposalView, props({ view: view({ stale: true, ready: false }) })));
    expect(out).toContain('Stale: needs a rebase');
    expect(out).toContain('Rebase onto the accepted revision');
    expect(out).toContain('Fetch into a local branch');
    expect(out).toMatch(/Integrate revision 2<\/button>/);
    expect(out).toMatch(/disabled=""[^>]*><svg[^>]*>.*?Integrate revision 2/);
    expect(out).toContain('Not ready to integrate: It needs a rebase onto the accepted revision first.');
  });
  it('while an integration is being finished, every action waits and the reason is said', () => {
    const out = html(createElement(ProposalView, props({ journal: true })));
    expect(out).toContain('An integration is being finished on this PC');
    expect(out).not.toMatch(/<button[^>]*class="btn sm"(?![^>]*disabled)[^>]*>.*?Fetch into a local branch/);
  });
  it('your own proposal cannot be approved by you; Withdraw and Update are yours', () => {
    const out = html(createElement(ProposalView, props({ me: BEN, people: people(BEN), rights: rightsOf({ memberRole: 'contributor', thisDeviceHosts: false }) })));
    expect(out).toContain('You cannot approve your own proposal');
    expect(out).toContain('Withdraw…');
    expect(out).toContain('Update from my checkout…');
  });
  it('a conflicting rebase shows each file\'s base, current and proposed versions', () => {
    const out = html(createElement(ProposalView, props({ conflicts: [{ path: 'src/routes/table.ts', base: { blob: oid('1'), kept: 'f'.repeat(64) }, current: { blob: oid('2'), kept: 'e'.repeat(64) }, proposed: null }] })));
    expect(out).toContain('The rebase did not apply cleanly');
    expect(out).toContain('Base (what the proposal started from)');
    expect(out).toContain('Current (accepted now)');
    expect(out).toContain('no file');
    expect(out).toContain('kept on this PC');
  });
  it('untrusted text is text: a title, body or comment holding markup is escaped', () => {
    const v = view({ title: '<img src=x onerror=alert(1)>', body: '<script>alert(2)</script>' });
    v.threadList[0]!.body = '<b onclick=x>bold</b>';
    const out = html(createElement(ProposalView, props({ view: v })));
    expect(out).not.toContain('<img src=x');
    expect(out).not.toContain('<script>');
    expect(out).not.toContain('<b onclick');
    expect(out).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
  it('reading an older revision says so and sends reviews to the current one', () => {
    const out = html(createElement(ProposalView, props({ shownRev: 1 })));
    expect(out).toContain('You are reading revision 1. The current one is 2.');
    expect(out).not.toContain('Your review of revision');
  });
  it('loading, a refused diff and a partly read diff are each said', () => {
    expect(html(createElement(ProposalView, props({ view: view({ content: 'missing' }), diff: { rev: 2, files: [], partial: true, loading: true, binary: 0, error: null, pages: 0 } })))).toContain('Getting the content from the host');
    expect(html(createElement(ProposalView, props({ diff: { rev: 2, files: [], partial: false, loading: false, binary: 0, error: { code: 'CONTENT_MISSING', message: 'not here', title: 'This PC does not have the proposal’s content yet.', next: 'Try again once it is.' }, pages: 1 } })))).toContain('Try again');
    expect(html(createElement(ProposalView, props({ more: true })))).toContain('Read more of the changes');
  });
});

describe('the diff', () => {
  const base = { files: view().fileList, diffs: parseDiff(DIFF), rev: 2, threads: view().threadList, people: people(ADA), canDiscuss: true, busy: false, partial: false, onMode: noop, onComment: asyncTrue, onReply: asyncTrue, onResolve: noop };
  it('unified: every line is a row read out with its number and change; one tab stop for the whole diff', () => {
    const out = html(createElement(DiffView, { ...base, mode: 'unified' }));
    expect(out).toContain('aria-label="added, new line 13:     const hit = this.cache.get(name);"');
    expect(out).toContain('aria-label="removed, old line 11:   lookup(name: string): Route | undefined {"');
    expect(out.match(/data-row="\d+" tabindex="0"/g)).toHaveLength(1);
    expect(out).toContain('role="region" aria-label="Changes in revision 2"');
  });
  it('the file list names renames and mode changes; binary and mode-only files say why there are no lines', () => {
    const out = html(createElement(DiffView, { ...base, mode: 'unified' }));
    expect(out).toContain('renamed, from src/util/old-name.ts');
    expect(out).toContain('mode changed, a regular file → executable (100644 → 100755)');
    expect(out).toContain('Only its mode changed.');
    expect(out).toContain('A binary file changed.');
  });
  it('a thread on the shown revision sits under its line, with its suggested edit drawn; one from another revision is listed apart', () => {
    const out = html(createElement(DiffView, { ...base, mode: 'unified' }));
    const line = out.indexOf('added, new line 13:'), thread = out.indexOf('Comment thread on new line 13 of src/routes/table.ts, 1 reply, open');
    expect(line).toBeGreaterThan(0);
    expect(thread).toBeGreaterThan(line);
    expect(out).toContain('Suggested edit');
    expect(out).toContain('comment thread on lines not shown here or on other revisions');
    expect(out).toContain('on revision 1');
  });
  it('side by side: a removed and an added line share a row, each half with its own number', () => {
    const out = html(createElement(DiffView, { ...base, mode: 'split' }));
    expect(out).toContain('aria-label="removed, old line 11:   lookup(name: string): Route | undefined {; added, new line 11:   private cache = new Map&lt;string, Route&gt;();"');
    expect(out).toContain('class="src-half l-none"');
  });
  it('without the right to discuss, threads show but no Reply or Resolve is offered', () => {
    const out = html(createElement(DiffView, { ...base, mode: 'unified', canDiscuss: false }));
    expect(out).toContain('Should the cache be cleared');
    expect(out).not.toContain('>Reply<');
    expect(out).not.toMatch(/Resolve<\/button>/);
  });
});

describe('the integration\'s confirmation', () => {
  it('says what moves, that nobody\'s working tree is written, and that it is all or nothing', () => {
    const out = html(createElement(IntegrateBody, { title: 'Cache', rev: 2, accepted: oid('a') }));
    expect(out).toContain('working tree');
    expect(out).toContain('all or nothing');
    expect(out).toContain('aaaaaaaaaa');
  });
});
