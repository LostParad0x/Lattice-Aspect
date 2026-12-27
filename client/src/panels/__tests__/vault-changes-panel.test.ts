import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { VaultChangeRow, VaultChangesView as ViewData, VaultDiff, VaultHistoryEntry, VaultNoteGroup } from '@shared/vault-changes';
import { approveChord, approveCountWords, CommitBox, CommitChip, DiffView, GitLine, nextTicks, pushWords, sameTextWords, untickable, VaultChangesView, type VaultChangesViewProps } from '../VaultChangesPanel';
import type { ReactElement } from 'react';
import { panelType } from '../registry';
import { directWords, type VaultDirect } from '@shared/vault-changes';
import { RUNTIME_NAME, runtimeLabel } from '@shared/identity';
import type { Backend } from '@shared/unified';
import { filedBy } from '../../components/MemoryProposal';

// Vault changes (2026-11-10): the panel drawn from props, like GitHub Desktop: notes left with ticks and the commit box,
// the diff right, History as commits; each state's actions; the empty states.
const at = new Date(Date.now() - 5 * 60_000).toISOString();
const BY = { kind: 'agent' as const, id: 'ag_builder_0001', runtime: 'claude', title: 'Builder' };
const row = (extra: Partial<VaultChangeRow>): VaultChangeRow => ({ id: 'mp_1', path: '03 - Projects/Project A.md', title: 'Project A', folder: '03 - Projects', kind: 'section', who: BY, at, reason: 'The router landed.', state: 'applied-at-once', status: 'applied', section: 'Status', versionId: 'v1', written: true, approved: false, ...extra });
const group = (extra: Partial<VaultNoteGroup> = {}): VaultNoteGroup => ({ path: '03 - Projects/Project A.md', title: 'Project A', folder: '03 - Projects', mark: 'changed', changes: [row({}), row({ id: 'mp_2', kind: 'append', section: null, who: { ...BY, id: 'ag_rev_0002', runtime: 'codex', title: 'Reviewer' }, reason: 'A follow-up.' })], baseline: { versionId: 'v1', hash: 'a'.repeat(64), existed: true }, current: { hash: 'b'.repeat(64), exists: true }, at, source: 'app', ...extra });
const data = (extra: Partial<ViewData> = {}): ViewData => ({ at, mode: 'app', vault: { available: true, history: true }, counts: { proposed: 1, notes: 3, changes: 4, approvals: 0 }, proposed: [row({ id: 'mp_w', path: 'Inbox/Idea.md', title: 'Idea', folder: 'Inbox', state: 'waiting', status: 'proposed', written: false, versionId: undefined })], notes: [group(), group({ path: '03 - Projects/New idea.md', title: 'New idea', mark: 'new', changes: [row({ id: 'mp_3', kind: 'new-note' })] }), group({ path: '05 - Timeline/2026-11.md', title: '2026-11', folder: '05 - Timeline', mark: 'removed', changes: [row({ id: 'mp_4', kind: 'removed' })] })], rows: [], truncated: false, unreadable: 0, ...extra });
const noop = () => undefined;
const props = (extra: Partial<VaultChangesViewProps> = {}): VaultChangesViewProps => ({
  tab: 'changes', view: data(), git: { repo: true, branch: 'main', upstream: 'origin/main', ahead: 2, behind: 0 }, entries: [], filter: '', time: 'any', checked: new Set(['03 - Projects/Project A.md', '03 - Projects/New idea.md']), summary: '', description: '', mode: 'unified', expanded: [],
  onTab: noop, onFilter: noop, onTime: noop, onSelect: noop, onCheck: noop, onCheckAll: noop, onSummary: noop, onDescription: noop, onApprove: noop, onPush: noop, onMode: noop, onExpand: noop, onOpen: noop, onDiscard: noop, onApply: noop, onReject: noop, onRebase: noop, onEntryNote: noop, onCommitAgain: noop, onDiscardApproved: noop, ...extra,
});
const render = (p: VaultChangesViewProps) => renderToStaticMarkup(createElement(VaultChangesView, p));
const diff = (before: string | null, after: string | null, extra: Partial<VaultDiff> = {}): VaultDiff => ({ path: '03 - Projects/Project A.md', title: 'Project A', before: before === null ? null : { text: before, exists: before !== '', truncated: false }, after: after === null ? null : { text: after, exists: after !== '', truncated: false }, ...extra });

describe('Vault changes panel', () => {
  it('is in the Panel Library under Knowledge', () => {
    expect(panelType('vault-changes')).toMatchObject({ title: 'Note changes', category: 'Knowledge', multiplicity: 'directory' });
    expect(panelType('vault-changes')!.parse({ tab: 'history', view: 'split', other: 1 })).toEqual({ tab: 'history', view: 'split' });
  });

  it('Changes: the proposals not applied, one row per changed note with its mark, ticks and the commit box', () => {
    const html = render(props());
    for (const text of ['Proposed, not applied', 'Idea', 'waiting for you', 'Changed notes', 'Project A', 'New idea', '2026-11', '03 - Projects', 'title="New"', 'title="Removed"', 'title="Changed"', 'Approve 2 notes', 'placeholder="Update 2 notes"', 'Commits to <b>main</b> exactly what you see for these notes', 'Description (optional)', 'Push origin', '>2<', 'Space tick and next'])
      expect(html, text).toContain(text);
    expect(html).toContain('aria-label="Approve Project A"');
    // two of three ticked: the "tick every note" box is not checked
    expect(/aria-label="Tick every note"[^>]*checked/.test(html)).toBe(false);
    expect(html.split('Changes <span class="vc-count">4</span>').length).toBe(2);
  });

  it('a note: its changes (who, what, why) above the diff, with line numbers, and Discard only when the note can be put back', () => {
    const d = diff('# A\n\n## Status\n\nGreen.\n', '# A\n\n## Status\n\nAmber.\n\n- A follow-up\n', { discard: { ok: false, why: 'The note changed after the last of these changes.' } });
    const html = render(props({ selected: { kind: 'note', path: '03 - Projects/Project A.md' }, diff: d }));
    for (const text of ['2 changes since your last approval', 'Claude · Builder', 'Codex · Reviewer', 'a section replaced · Status', 'added at the end', 'The router landed.', 'A follow-up.', 'Green.', 'Amber.', '+3', '−1', 'Unified', 'Side by side', 'Open note', 'Discard is not available: The note changed after the last of these changes.'])
      expect(html, text).toContain(text);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="The note changed after the last of these changes\."[^>]*>.*Discard changes/);
    expect(html).toContain('class="vc-line del"><span class="vc-no">5</span><span class="vc-no"></span>');
    expect(html).toContain('class="vc-line add"><span class="vc-no"></span><span class="vc-no">5</span>');
    const ok = render(props({ selected: { kind: 'note', path: '03 - Projects/Project A.md' }, diff: { ...d, discard: { ok: true } } }));
    expect(ok).not.toMatch(/disabled=""[^>]*title="Put the note back/);
    const split = render(props({ selected: { kind: 'note', path: '03 - Projects/Project A.md' }, diff: d, mode: 'split' }));
    expect(split).toContain('<span>Before</span><span>After</span>');
    expect(split).toContain('class="vc-pair"');
  });

  it('a proposal waiting: Apply and Reject; one the note changed under: Re-base, marked', () => {
    const html = render(props({ selected: { kind: 'proposal', id: 'mp_w' }, diff: diff('a\n', 'a\nb\n') }));
    for (const text of ['Not written yet', '> Apply', '> Reject']) expect(html, text).toContain(text);
    expect(html).not.toContain('Re-base');
    const stale = render(props({ selected: { kind: 'proposal', id: 'mp_w' }, diff: diff('a\n', 'a\nb\n', { stale: true, path: 'Inbox/Idea.md' }) }));
    expect(stale).toContain('Re-base');
    expect(stale).toContain('badge warn">the note changed under it');
    expect(stale).not.toContain('> Apply');
  });

  it('draws a diff only under the note it is of: a late answer for the last row is not shown under this one', () => {
    const late = render(props({ selected: { kind: 'note', path: '03 - Projects/New idea.md' }, diff: diff('old row\n', 'old row, changed\n') }));
    expect(late).toContain('Loading the diff');
    expect(late).not.toContain('old row');
  });

  it('History: approvals like commits, the hash beside each, "not committed" with git\'s message and Commit again; Discard only for an approval', () => {
    const entries: VaultHistoryEntry[] = [
      { id: 'vca_1', kind: 'approval', at, summary: 'Update 2 notes', description: 'Reviewed the router.', notes: [{ path: 'a/One.md', title: 'One', mark: 'changed' }, { path: 'a/Two.md', title: 'Two', mark: 'new' }], agents: ['Claude · Builder'], commit: { state: 'committed', at, hash: '1234567890abcdef1234567890abcdef12345678', paths: ['a/One.md'] } },
      { id: 'vca_2', kind: 'approval', at, summary: 'Timeline', notes: [{ path: 't.md', title: 't', mark: 'changed' }], agents: [], commit: { state: 'failed', at, message: 'pre-commit hook says no' } },
      { id: 'vcd_1', kind: 'discard', at, summary: 'Discarded the changes to One', notes: [{ path: 'a/One.md', title: 'One', mark: 'changed' }], agents: [] },
    ];
    const list = render(props({ tab: 'history', entries, selected: { kind: 'entry', id: 'vca_1' }, diff: diff('x\n', 'y\n') }));
    for (const text of ['Update 2 notes', 'Reviewed the router.', '1234567', 'not committed', 'Discarded the changes to One', '2 notes · Claude · Builder', 'role="tab"', '> Discard'])
      expect(list, text).toContain(text);
    expect(list).not.toContain('Approve 2 notes');
    const failed = render(props({ tab: 'history', entries, selected: { kind: 'entry', id: 'vca_2' }, diff: diff('x\n', 'y\n') }));
    for (const text of ['Not committed. Git said:', 'pre-commit hook says no', 'Commit again']) expect(failed, text).toContain(text);
    const discard = render(props({ tab: 'history', entries, selected: { kind: 'entry', id: 'vcd_1' }, diff: diff('x\n', 'y\n') }));
    expect(discard).not.toContain('> Discard<');
  });

  it('the empty states say what would appear, with no tool names', () => {
    const none = render(props({ view: data({ proposed: [], notes: [], counts: { proposed: 0, notes: 0, changes: 0, approvals: 0 } }) }));
    for (const text of ['No changes to review.', 'When an agent changes a note, it shows here.']) expect(none, text).toContain(text);
    expect(none).not.toContain('vault_propose');
    expect(render(props({ view: data({ vault: { available: false, history: false } }) }))).toContain('Your notes folder isn’t available here.');
    expect(render(props({ tab: 'history', entries: [] }))).toContain('No approvals yet.');
    expect(render(props({ filter: 'zzz' }))).toContain('Nothing matches the filter.');
    expect(render(props())).toContain('Pick a note from the list');
  });

  it('approves on Ctrl+Enter exactly: never on the app\'s own Ctrl+Shift+Enter (focus a panel) or with Alt', () => {
    const k = (extra: Partial<Parameters<typeof approveChord>[0]>) => approveChord({ key: 'Enter', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...extra });
    expect(k({ ctrlKey: true })).toBe(true);
    expect(k({ metaKey: true })).toBe(true);
    expect(k({ ctrlKey: true, shiftKey: true })).toBe(false);
    expect(k({ ctrlKey: true, altKey: true })).toBe(false);
    expect(k({})).toBe(false);
    expect(approveChord({ key: 'a', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })).toBe(false);
  });

  it('the repository line: not one, inside one it does not commit to, an upstream to push to, none', () => {
    const r = (git: Parameters<typeof GitLine>[0]['git']) => renderToStaticMarkup(createElement(GitLine, { git }));
    expect(r({ repo: false })).toContain('Your notes folder isn’t a git repository, so approvals are kept in Lattice Aspect only.');
    expect(r({ repo: false, outside: 'C:\\Users\\x' })).toContain('inside the git repository at C:\\Users\\x');
    expect(r({ repo: true, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0 })).toContain('Up to date');
    const none = r({ repo: true, branch: 'main' });
    expect(none).toContain('main');
    expect(none).not.toContain('Push');
    expect(none).not.toContain('Up to date');
    expect(r({ repo: true, branch: 'main', inProgress: 'a merge' })).toContain('a merge is in progress');
  });
});

describe('the diff', () => {
  const r = (d: VaultDiff, extra: Partial<Parameters<typeof DiffView>[0]> = {}) => renderToStaticMarkup(createElement(DiffView, { diff: d, mode: 'unified', ...extra }));
  it('a new note is all added, a removed one all removed', () => {
    const made = r(diff('', 'one\ntwo\n'));
    expect(made.match(/vc-line add/g)?.length).toBe(2);
    expect(made).not.toContain('vc-line del');
    const gone = r(diff('one\ntwo\n', ''));
    expect(gone.match(/vc-line del/g)?.length).toBe(2);
  });

  it('only the changed parts with context, and the folded lines expand', () => {
    const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
    const after = before.replace('line 15', 'line fifteen');
    const folded = r(diff(before, after));
    expect(folded).toContain('Show 11 unchanged lines');
    expect(folded).not.toContain('line 2<');
    const open = r(diff(before, after), { expanded: [0, 1] });
    expect(open).not.toContain('unchanged line');
    expect(open).toContain('line 2<');
  });

  it('without an earlier version, the note as it is and why; the same text says there is no difference', () => {
    const plain = r(diff(null, 'only now\n', { note: 'No earlier version of this note was kept, so there is nothing to compare with.' }));
    expect(plain).toContain('No earlier version of this note was kept');
    expect(plain).toContain('only now');
    expect(plain).not.toContain('vc-line add');
    expect(r(diff('same\n', 'same\n'))).toContain('No difference');
  });

  it('a change of line endings only, or of the last line break, says so rather than "No difference"', () => {
    expect(sameTextWords('a\nb\n', 'a\r\nb\r\n')).toMatch(/Only the line endings changed \(Unix to Windows\)/);
    expect(sameTextWords('a\nb\n', 'a\nb')).toMatch(/Only the line break at the end/);
    expect(r(diff('a\r\nb\r\n', 'a\nb\n'))).toContain('Only the line endings changed (Windows to Unix)');
    expect(r(diff('a\r\nb\r\n', 'a\nb\n'))).not.toContain('No difference');
  });
});

describe('the commit box and the ticks', () => {
  /** The box's own handlers, as the browser would call them (no DOM here). */
  const box = (extra: Partial<Parameters<typeof CommitBox>[0]> = {}) => {
    let approved = 0;
    const el = CommitBox({ count: 2, summary: '', placeholder: 'Update 2 notes', description: '', git: { repo: true, branch: 'main' }, onSummary: () => undefined, onDescription: () => undefined, onApprove: () => { approved++; }, ...extra }) as ReactElement<{ onSubmit: (e: unknown) => void; onKeyDown: (e: unknown) => void; children: ReactElement<{ type?: string; onClick?: () => void; disabled?: boolean }>[] }>;
    const button = (el.props.children as ReactElement<{ type?: string; onClick?: () => void; disabled?: boolean; className?: string }>[]).find((c) => c?.props?.className?.includes('vc-approve'))!;
    const key = (k: Partial<{ key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }>) => el.props.onKeyDown({ key: 'Enter', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, preventDefault: () => undefined, ...k });
    return { el, button, key, approved: () => approved };
  };

  it('plain Enter in the summary submits nothing that approves; only Ctrl+Enter and the button approve', () => {
    const b = box();
    expect(b.button.props.type).toBe('button');
    b.el.props.onSubmit({ preventDefault: () => undefined });
    b.key({});
    b.key({ ctrlKey: true, shiftKey: true });
    expect(b.approved()).toBe(0);
    b.key({ ctrlKey: true });
    b.button.props.onClick!();
    expect(b.approved()).toBe(2);
    expect(renderToStaticMarkup(b.el)).not.toContain('type="submit"');
  });

  it('while a merge is in progress Approve is disabled and says why in words', () => {
    const b = box({ git: { repo: true, branch: 'main', inProgress: 'a merge' } });
    expect(b.button.props.disabled).toBe(true);
    b.key({ ctrlKey: true });
    expect(b.approved()).toBe(0);
    expect(renderToStaticMarkup(b.el)).toContain('A merge is in progress in the repository: finish or abort it in your git tool, then approve.');
  });

  it('a fresh list ticks what can be approved; once he has chosen, a note that arrives or changes is not ticked for him', () => {
    const n = (path: string, hash: string, extra: Partial<VaultNoteGroup> = {}) => group({ path, current: { hash, exists: true }, ...extra });
    const first = nextTicks(new Map(), [n('a.md', 'h1'), n('b.md', 'h2'), n('c.md', 'h3', { pending: 'vca_1' }), n('d.md', 'h4', { mark: 'unreadable', current: { hash: null, exists: false, unreadable: true } })], true);
    expect([...first.keys()]).toEqual(['a.md', 'b.md']);
    const chosen = new Map(first); chosen.delete('b.md');
    const later = nextTicks(chosen, [n('a.md', 'h1'), n('b.md', 'h2'), n('e.md', 'h5')], false);
    expect([...later.keys()]).toEqual(['a.md']);
    expect([...nextTicks(later, [n('a.md', 'h1-changed')], false).keys()]).toEqual([]);
  });
});

describe('git in the panel', () => {
  it('a note changed outside Lattice Aspect, one approved but not committed, a conflicted one and one that could not be read', () => {
    const notes = [
      group({ path: 'a/Outside.md', title: 'Outside', source: 'git', outside: 'all', changes: [] }),
      group({ path: 'a/Waiting.md', title: 'Waiting', source: 'git', pending: 'vca_1' }),
      group({ path: 'a/Merge.md', title: 'Merge', source: 'git', conflicted: true }),
      group({ path: 'a/Locked.md', title: 'Locked', source: 'git', mark: 'unreadable', current: { hash: null, exists: false, unreadable: true } }),
    ];
    const html = render(props({ view: data({ mode: 'git', notes, proposed: [] }), checked: new Set(notes.map((x) => x.path)) }));
    for (const text of ['changed outside Lattice Aspect', 'approved, not committed', 'conflicted', 'could not be read', 'title="Outside Lattice Aspect"']) expect(html, text).toContain(text);
    expect(html.match(/disabled=""[^>]*aria-label="Approve (Waiting|Merge|Locked)"/g)?.length ?? html.match(/aria-label="Approve (Waiting|Merge|Locked)"[^>]*disabled=""/g)?.length).toBe(3);
    const d = render(props({ view: data({ mode: 'git', notes, proposed: [] }), selected: { kind: 'note', path: 'a/Outside.md' }, diff: diff('x\n', 'y\n', { path: 'a/Outside.md', note: 'Changed outside Lattice Aspect: no change the app recorded explains this.' }) }));
    expect(d).toContain('Changed since the last commit · no change the app recorded');
    expect(d).toContain('Changed outside Lattice Aspect: no change the app recorded explains this.');
  });

  it('History: kept in the app, not committed yet with Commit, refused with Commit again, committed with its hash', () => {
    const chip = (commit?: VaultHistoryEntry['commit']) => renderToStaticMarkup(createElement(CommitChip, { entry: { kind: 'approval', commit } }));
    expect(chip({ state: 'kept', at })).toContain('kept in Lattice Aspect');
    expect(chip(undefined)).toContain('kept in Lattice Aspect');
    expect(chip({ state: 'pending', at })).toContain('not committed yet');
    expect(chip({ state: 'failed', at, message: 'no' })).toContain('not committed');
    expect(chip({ state: 'committed', at, hash: 'abcdef1234567', paths: [] })).toContain('abcdef1');
    const entries: VaultHistoryEntry[] = [{ id: 'vca_p', kind: 'approval', at, summary: 'Saved, not committed', notes: [{ path: 't.md', title: 't', mark: 'changed' }], agents: [], commit: { state: 'pending', at } }];
    const html = render(props({ tab: 'history', entries, selected: { kind: 'entry', id: 'vca_p' }, diff: diff('x\n', 'y\n') }));
    expect(html).toContain('the commit has not been made yet');
    expect(html).toMatch(/>\s*Commit<\/button>|<\/svg> Commit<\/button>/);
  });

  it('the repository line says why it does not commit, and what Push would send', () => {
    const line = (git: Parameters<typeof GitLine>[0]['git']) => renderToStaticMarkup(createElement(GitLine, { git }));
    expect(line({ repo: false, outside: 'C:\\Dev', outsideWhy: 'it has no commit yet' })).toContain('inside the git repository at C:\\Dev, but it has no commit yet');
    expect(pushWords({ ahead: 3, upstream: 'origin/main', pushForeign: 2, topIsVault: false })).toBe('Push sends 3 commits to origin/main, 2 of them made outside this panel (the repository holds more than your notes, and the whole branch goes).');
    expect(pushWords({ ahead: 1, upstream: 'origin/main' })).toBe('Push sends 1 commit to origin/main.');
    expect(line({ repo: true, branch: 'main', upstream: 'origin/main', ahead: 2, pushForeign: 2, topIsVault: true })).toContain('all of them made outside this panel');
  });
});

// The second review (cd1f20a): a git read that failed or was cut, notes git does not track, an approval refused as stale,
// a commit a hook changed or whose index could not be set, a detached HEAD, and what Approve takes.
describe('the second review in the panel', () => {
  it('N6: a git read that failed is said and never shown as a clean list; a cut list says how many it leaves out', () => {
    const problem = 'Git could not list what changed (git did not finish within 8 s and was stopped.), so nothing is shown here; refresh to try again.';
    const empty = render(props({ view: data({ mode: 'git', notes: [], proposed: [], gitProblem: problem, counts: { proposed: 0, notes: 0, changes: 0, approvals: 0 } }) }));
    for (const text of [problem, 'Nothing is listed while git cannot be read.', 'this list is not a clean state']) expect(empty, text).toContain(text);
    for (const text of ['No changes to review.', 'Every note reads as the last commit holds it.']) expect(empty, text).not.toContain(text);
    const withProposal = render(props({ view: data({ mode: 'git', notes: [], gitProblem: problem }) }));
    expect(withProposal).toContain('Nothing is listed while git cannot be read.');
    expect(withProposal).not.toContain('Every note reads as the last commit holds it.');
    const cut = render(props({ view: data({ mode: 'git', cut: { shown: 200, total: 251 } }) }));
    expect(cut).toContain('Showing the 200 most recently changed notes of 251.');
    expect(cut).toContain('git status');
    expect(render(props())).not.toContain('most recently changed notes');
  });

  it('N6, N7: a note whose last-commit side could not be read cannot be ticked; one git does not track says it is kept in Lattice Aspect', () => {
    const notes = [group({ path: 'a/Unknown.md', title: 'Unknown', source: 'git', headUnknown: true }), group({ path: 'a/Private.md', title: 'Private', untracked: true })];
    const html = render(props({ view: data({ mode: 'git', notes, proposed: [] }), checked: new Set(notes.map((x) => x.path)) }));
    for (const text of ['last commit could not be read', 'not tracked by git, kept in Lattice Aspect']) expect(html, text).toContain(text);
    expect(/aria-label="Approve Unknown"[^>]*disabled=""|disabled=""[^>]*aria-label="Approve Unknown"/.test(html)).toBe(true);
    expect(/aria-label="Approve Private"[^>]*disabled=""|disabled=""[^>]*aria-label="Approve Private"/.test(html)).toBe(false);
    expect(untickable(notes[0]!)).toMatch(/could not read the last commit/);
    expect(untickable(notes[1]!)).toBeUndefined();
    const d = render(props({ view: data({ mode: 'git', notes, proposed: [] }), selected: { kind: 'note', path: 'a/Private.md' }, diff: diff('', 'x\n', { path: 'a/Private.md' }) }));
    expect(d).toContain('badge">not tracked by git');
  });

  it('N10: beside Approve, how many notes it takes of those listed', () => {
    expect(approveCountWords(2, 3)).toBe('Approves 2 notes of the 3 that can be approved.');
    expect(approveCountWords(3, 3)).toBe('All 3 notes that can be approved are ticked: untick any you have not looked at.');
    expect(approveCountWords(1, 1)).toBe('The one note that can be approved is ticked: untick it if you have not looked at it.');
    expect(approveCountWords(0, 3)).toBe('');
    expect(render(props())).toContain('Approves 2 notes of the 3 that can be approved.');
    expect(render(props({ checked: new Set() }))).not.toContain('can be approved');
  });

  it('N4: on a detached HEAD Approve is disabled and says why; the repository line says it too', () => {
    const git = { repo: true, detached: true, head: 'abcdef123456' };
    const el = CommitBox({ count: 2, summary: 'S', placeholder: '', description: '', git, onSummary: () => undefined, onDescription: () => undefined, onApprove: () => undefined }) as ReactElement<{ children: ReactElement<{ className?: string; disabled?: boolean }>[] }>;
    expect(el.props.children.find((c) => c?.props?.className?.includes('vc-approve'))!.props.disabled).toBe(true);
    expect(renderToStaticMarkup(el)).toContain('HEAD is detached (on no branch), so a commit would belong to no branch: check out your branch in your git tool, then approve.');
    expect(renderToStaticMarkup(el)).not.toContain('can be approved');
    expect(renderToStaticMarkup(createElement(GitLine, { git }))).toContain('HEAD is detached (on no branch), so nothing can be approved');
  });

  it('N1, N2, N3: History says an approval was refused as stale (no Discard), a commit a hook changed, and an index left to finish with Finish', () => {
    const chip = (commit: VaultHistoryEntry['commit']) => renderToStaticMarkup(createElement(CommitChip, { entry: { kind: 'approval', commit } }));
    const stale = 'Timeline.md was committed elsewhere since you approved it, so this commit would take it back to what you approved then and remove what was committed since. Nothing was committed; it is listed under Changes for you to look at again.';
    expect(chip({ state: 'stale', at, message: stale, paths: ['t.md'] })).toContain('badge warn" title="Timeline.md was committed elsewhere since you approved it');
    expect(chip({ state: 'stale', at, message: stale, paths: ['t.md'] })).toContain('>committed elsewhere</span>');
    expect(chip({ state: 'committed', at, hash: 'abcdef1234567', paths: ['t.md'], differs: ['t.md'], warning: 'w' })).toContain('a hook changed it');
    expect(chip({ state: 'committed', at, hash: 'abcdef1234567', paths: ['t.md'], indexPending: ['t.md'], warning: 'w' })).toContain('index not set');
    const pendingWords = 'Git\'s index could not be set for t.md (another program held it: index.lock exists). Until it is, a commit made in GitHub Desktop or a terminal would take that note back to the version before this commit. Finish it from History.';
    const entries: VaultHistoryEntry[] = [
      { id: 'vca_s', kind: 'approval', at, summary: 'Stale', notes: [{ path: 't.md', title: 't', mark: 'changed' }], agents: [], commit: { state: 'stale', at, message: stale, paths: ['t.md'] } },
      { id: 'vca_i', kind: 'approval', at, summary: 'Index', notes: [{ path: 't.md', title: 't', mark: 'changed' }], agents: [], commit: { state: 'committed', at, hash: 'abcdef1234567', paths: ['t.md'], indexPending: ['t.md'], warning: pendingWords } },
    ];
    const s = render(props({ tab: 'history', entries, selected: { kind: 'entry', id: 'vca_s' }, diff: diff('x\n', 'y\n', { path: 't.md' }) }));
    expect(s).toContain(`Not committed: ${stale}`);
    expect(s).not.toContain('> Discard<');
    expect(s).not.toContain('Commit again');
    const i = render(props({ tab: 'history', entries, selected: { kind: 'entry', id: 'vca_i' }, diff: diff('x\n', 'y\n', { path: 't.md' }) }));
    expect(i).toContain(pendingWords.replace(/'/g, '&#x27;'));
    expect(i).toMatch(/<\/svg> Finish<\/button>/);
  });
});

describe('changes made directly while a Trusted agent\'s turn ran', () => {
  const A = { id: 'ag_a', runtime: 'claude', title: 'Builder' }, B = { id: 'ag_b', runtime: 'grok', title: 'Scout' };
  const withAction = (t: typeof A, actionId: string) => ({ ...t, actionId });
  const cases: Array<[string, VaultDirect]> = [
    ['by one agent', { change: 'changed', during: [A], by: [A] }],
    ['two at once, both named', { change: 'changed', during: [A, B], by: [A, B], together: true }],
    ['during one turn, no author', { change: 'created', during: [B], by: [] }],
    ['two at once, no author', { change: 'changed', during: [A, B], by: [], together: true }],
    ['since a turn that did not finish', { change: 'removed', during: [A], by: [], unfinished: true }],
  ];
  const name = (r: string) => (r in RUNTIME_NAME ? runtimeLabel(r as Backend) : r);

  it('says it in the very words Memory review uses, for every case the record can hold', () => {
    for (const [what, d] of cases) {
      const record = { change: d.change, during: d.during.map((t, i) => withAction(t, `act_${i}`)), by: d.by.map((t, i) => withAction(t, `act_${i}`)), replacedBy: null, ...(d.together ? { together: true as const } : {}), ...(d.unfinished ? { unfinished: true as const } : {}) };
      expect(directWords(d, name), what).toBe(filedBy({ direct: record }));
    }
  });

  it('draws a mark for every agent the record names and credits no one it does not', () => {
    const rowOf = (id: string, d: VaultDirect, who: VaultChangeRow['who']) => row({ id, kind: d.change === 'created' ? 'new-note' : d.change === 'removed' ? 'removed' : 'changed', section: null, state: d.by.length && !d.unfinished ? 'edited-directly' : 'during-turn', direct: d, who, reason: 'the record\'s own sentence' });
    const both = rowOf('mp_both', cases[1]![1], { kind: 'other', name: directWords(cases[1]![1], name) });
    const none = rowOf('mp_none', cases[3]![1], { kind: 'other', name: directWords(cases[3]![1], name) });
    const gone = rowOf('mp_gone', cases[4]![1], { kind: 'other', name: directWords(cases[4]![1], name) });
    const g = group({ changes: [both, none, gone] });
    const html = render(props({ view: data({ notes: [g], proposed: [] }), selected: { kind: 'note', path: g.path }, diff: diff('a\n', 'b\n') }));
    for (const text of ['Changed directly while Claude · Builder and Grok · Scout ran at once (which one cannot be told)', 'Changed while Claude · Builder and Grok · Scout ran at once (who changed it cannot be told)', 'Changed since the turn of Claude · Builder that did not finish (who changed it cannot be told)', 'changed directly', 'changed during a turn', 'removed', 'title="Claude · Builder"', 'title="Grok · Scout"'])
      expect(html, text).toContain(text);
    expect(html).not.toContain('the record&#x27;s own sentence');
    expect(html).not.toContain('Changed directly by');
  });
});
