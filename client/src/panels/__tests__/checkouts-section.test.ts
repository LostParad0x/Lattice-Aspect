import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Checkout, CheckoutInventory, CheckoutSession, SnapshotReport } from '@shared/checkouts';
import { CheckoutsView, SnapshotsLine, mergedWords } from '../CheckoutsSection';

/** System › Checkouts (upgrade plan 1.6, 2026-11-10): each project's checkouts, the two-writers warning, Remove only where it is safe, and the install snapshots as text. */
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const session = (name: string, extra: Partial<CheckoutSession> = {}): CheckoutSession => ({ key: `claude:${name}`, title: name, provider: 'claude', runs: 'observed', state: 'idle', live: true, writes: 'yes', ...extra });
const checkout = (name: string, extra: Partial<Checkout> = {}): Checkout => ({ path: `C:\\Dev\\App\\.claude\\worktrees\\${name}`, main: false, branch: `claude/${name}`, head: 'a'.repeat(40), dirty: 0, ignored: [], ahead: 0, own: 0, lastCommit: { hash: 'abc1234', at: at(60 * 24 * 3), subject: `The last commit of ${name}` }, lastWriteAt: at(120), sessions: [], endedMore: 0, writers: 0, blockers: [], ...extra });
const inventory: CheckoutInventory = {
  at: at(0), refreshing: false,
  shared: [{ path: 'C:\\Dev\\App', projectId: 'p1', projectName: 'App', sessions: [session('Orion'), session('Builder', { state: 'working', runs: 'app-run' })] }],
  projects: [{
    projectId: 'p1', name: 'App', root: 'C:\\Dev\\App', defaultBranch: 'main', checkedAt: at(1),
    checkouts: [
      checkout('main', { path: 'C:\\Dev\\App', main: true, branch: 'main', dirty: 3, ahead: undefined, own: undefined, sessions: [session('Orion'), session('Builder', { state: 'working', runs: 'app-run' }), session('Old one', { state: 'ended', live: false })], endedMore: 4, writers: 2, blockers: ['It is the project\'s main checkout.'] }),
      checkout('finished', { ignored: [{ path: 'node_modules', link: true }] }),
      checkout('in-progress', { dirty: 2, ahead: 5, own: 5, ignored: [{ path: 'dist', link: false }, { path: 'node_modules', link: true }], sessions: [session('Reviewer', { writes: 'no' })], writers: 0, blockers: ['2 files in it are changed or not committed.', 'Its branch has 5 commits that no other branch has.', 'Reviewer has it as its working folder.'] }),
      checkout('team-left', { branch: 'agentic-os/1a2b3c4d/builder', ahead: 1, own: 1, team: { exists: false, startingSnapshot: true } }),
      checkout('team-here', { branch: 'agentic-os/5e6f7a8b/reviewer', ahead: 1, own: 1, team: { exists: true, teamId: 't'.repeat(32), name: 'Lodestone', handle: 'reviewer', startingSnapshot: true }, blockers: ['It is @reviewer\'s worktree in the team "Lodestone"; it stays while the team exists.'] }),
      checkout('unasked', { unchecked: 'Repository observation deadline exceeded', dirty: undefined, ignored: undefined, ahead: undefined, own: undefined, blockers: ['Git could not be asked about it (Repository observation deadline exceeded).'] }),
    ],
    leftovers: [
      { path: 'C:\\Dev\\App\\.claude\\worktrees\\gone-wrong', root: 'C:\\Dev\\App\\.claude\\worktrees', entries: 3, links: ['node_modules'], removable: false, lastWriteAt: at(60 * 24 * 9) },
      { path: 'C:\\Dev\\App\\.claude\\worktrees\\left-empty', root: 'C:\\Dev\\App\\.claude\\worktrees', entries: 0, links: [], removable: true },
      { path: 'C:\\Dev\\App\\.claude\\worktrees\\left-linked', root: 'C:\\Dev\\App\\.claude\\worktrees', entries: 1, links: ['node_modules'], removable: true },
    ],
  }],
};
const snapshots: SnapshotReport = { available: true, at: at(0), dir: 'C:\\Dev\\App-Backups', keep: 10, snapshots: 122, automatic: 93, named: 29, bytes: 15.2 * 1024 ** 3, otherEntries: 7, otherBytes: 300 * 1024 ** 2, measured: true, prune: { count: 61, bytes: 9.5 * 1024 ** 3 }, kept: { newest: 10, named: 29, pinned: 2, rollback: 1, uncommitted: 19, otherCheckout: 0, link: 0 }, command: 'node scripts/release.mjs prune --keep 10' };
const render = (props: Parameters<typeof CheckoutsView>[0]) => renderToStaticMarkup(createElement(CheckoutsView, props));
const count = (html: string, text: string) => html.split(text).length - 1;

describe('System › Checkouts', () => {
  it('lists each project\'s checkouts with the branch, what is changed, the last commit and write, and who is in each', () => {
    const html = render({ inventory, snapshots });
    for (const text of ['Checkouts', 'App: 6 checkouts, compared with main', 'git asked 1m ago', 'main checkout, 3 files changed', 'claude/finished', 'clean; its commits are all in main', 'C:\\Dev\\App\\.claude\\worktrees\\finished', 'Last commit abc1234 3d ago: The last commit of finished', 'last write 2h ago', 'node_modules is a link',
      '2 files changed; 5 commits on it are on no other branch', 'holds files git ignores: dist', 'In it: Reviewer (observed, idle, read-only).', 'No conversation is working in it now.',
      'In it: Orion (observed, idle, can write); Builder (run by Lattice Aspect, working, can write). 5 ended conversations worked in it. 2 of them can write here at once.',
      'not checked', 'Repository observation deadline exceeded']) expect(html).toContain(text);
  });

  it('says two writers in one checkout at the top, with who they are, and stops nobody', () => {
    const html = render({ inventory, snapshots });
    expect(html).toContain('role="alert"');
    expect(html).toContain('Two agents can write in App (App): Orion (observed, idle, can write); Builder (run by Lattice Aspect, working, can write). Folder C:\\Dev\\App. Nothing was stopped. Only one agent at a time should change a checkout.');
    expect(render({ inventory: { ...inventory, shared: [] }, snapshots })).not.toContain('Nothing was stopped');
  });

  it('never offers a spare for removal and keeps the normal team and orphan actions', () => {
    const row = (c: Checkout) => render({ inventory: { ...inventory, projects: [{ ...inventory.projects[0]!, checkouts: [c], leftovers: [] }] }, onRemove: () => undefined });
    const spare = row(checkout('spare', { pool: 'spare' }));
    expect(spare).toContain('ready for the next agent');
    expect(spare).not.toContain('team was deleted');
    expect(spare).not.toContain('Remove this worktree');
    expect(row(checkout('held', { pool: 'held' }))).not.toContain('Remove this worktree');
    const recovery = row(checkout('recovery', { pool: 'held', recovery: true }));
    expect(recovery).toContain('Working copy needs review');
    expect(recovery).toContain('back up the folder');
    expect(recovery).not.toContain('Remove this worktree');
    const claimed = row(checkout('claimed', { team: { exists: true, name: 'Harbor', handle: 'reader', startingSnapshot: true }, blockers: ['In use by Harbor'] }));
    expect(claimed).toContain('Team worktree: @reader');
    expect(claimed).not.toContain('Remove this worktree');
    const orphan = row(checkout('orphan', { team: { exists: false, startingSnapshot: true } }));
    expect(orphan).toContain('Its team was deleted.');
    expect(orphan).toContain('Remove this worktree');
  });

  it('offers Remove only where nothing stands against it, and says why everywhere else', () => {
    const html = render({ inventory, snapshots, onRemove: () => undefined, onRefresh: () => undefined });
    // the clean merged worktree, and the deleted team's untouched one: two buttons, and none for the main checkout
    expect(count(html, 'Remove this worktree…')).toBe(2);
    expect(html).toContain('Nothing in it is changed, its commits are all in main, and nobody is in it. Its branch is kept.');
    expect(html).toContain('Team worktree. Its team was deleted. No new commits since the starting snapshot.');
    expect(html).toContain('only the starting snapshot is unique to this branch');
    expect(html).toContain('Starting snapshot abc1234 · 3d ago');
    expect(html).toContain('No uncommitted changes or active conversations. You can remove the folder. Its branch is kept.');
    expect(html).toContain('Not offered for removal: 2 files in it are changed or not committed. Its branch has 5 commits that no other branch has. Reviewer has it as its working folder.');
    expect(html).toContain('Team worktree: @reviewer in “Lodestone”. No new commits since the starting snapshot.');
    expect(html).toContain('Not offered for removal: It is @reviewer&#x27;s worktree in the team &quot;Lodestone&quot;; it stays while the team exists.');
    expect(html).toContain('Not offered for removal: Git could not be asked about it (Repository observation deadline exceeded).');
    expect(html).not.toContain('Not offered for removal: It is the project');
    // while one is being removed every Remove is off (the two worktrees' and the two leftover folders'), and that one says so
    const busy = render({ inventory, snapshots, onRemove: () => undefined, onRemoveLeftover: () => undefined, busy: 'C:\\Dev\\App\\.claude\\worktrees\\finished' });
    expect(count(busy, 'disabled=""')).toBe(4);
    expect(count(busy, 'Removing…')).toBe(1);
    // a page that cannot remove (no handler) shows the buttons off
    expect(count(render({ inventory, snapshots }), 'disabled=""')).toBe(4);
    expect(count(render({ inventory, snapshots, onRemove: () => undefined, onRemoveLeftover: () => undefined }), 'disabled=""')).toBe(0);
    expect(render({ inventory, snapshots, note: { text: 'Removed C:\\Dev\\App\\.claude\\worktrees\\finished. Its branch claude/finished is kept.' } })).toContain('Its branch claude/finished is kept.');
  });

  it('lists the folders git no longer knows, with Remove only for one that is empty or holds nothing but links', () => {
    const html = render({ inventory, snapshots, onRemoveLeftover: () => undefined });
    expect(html).toContain('Folders git no longer lists as worktrees (3). You can remove one here if it’s empty or holds only links. If it holds files, look inside before you delete it yourself, and remove any link in it as a link.');
    expect(html).toContain('C:\\Dev\\App\\.claude\\worktrees\\gone-wrong');
    expect(html).toContain('3 entries, of which node_modules is a link · last write 9d ago');
    expect(count(html, 'Remove this folder…')).toBe(2);
    expect(html).toContain('Nothing is in it.');
    expect(html).toContain('1 entry, of which node_modules is a link');
    expect(html).toContain('It holds only links, which are removed as links.');
    // the one with files in it has no button: its lines end with what it holds
    const withFiles = html.slice(html.indexOf('gone-wrong'), html.indexOf('left-empty'));
    expect(withFiles).not.toContain('<button');
  });

  it('says the install snapshots as text with the command to run, and has no control that deletes one', () => {
    const html = render({ inventory, snapshots, onRemove: () => undefined, onRefresh: () => undefined });
    expect(html).toContain('Install snapshots: 122 in <span title="C:\\Dev\\App-Backups">C:\\Dev\\App-Backups</span> (93 taken by installs, 29 named), 15.2 GB, beside 7 other entries (300.0 MB) that are never touched.');
    expect(html).toContain('Pruning to the newest 10 would delete 61 and free 9.5 GB. It keeps the newest 10 taken by installs, every named one, 2 pinned, the one the current build rolls back to, 19 holding uncommitted work found nowhere else.');
    expect(html).toContain('<code>node scripts/release.mjs prune --keep 10</code>');
    expect(html).toContain('It lists what would go, and deletes nothing until you add <code>--apply</code>. Nothing on this screen deletes a saved copy.');
    // the only buttons are the two worktrees' Remove, the two leftover folders' Remove and Check again: none is about a snapshot
    expect(count(html, '<button')).toBe(5);
    expect(html.slice(html.indexOf('Install snapshots:'))).not.toContain('<button');
    const line = (report?: SnapshotReport, error?: string) => renderToStaticMarkup(createElement(SnapshotsLine, { report, error }));
    expect(line()).toContain('Install snapshots: reading…');
    const installed = line({ ...snapshots, command: undefined });
    expect(installed).toContain('Install snapshots:');
    expect(installed).not.toContain('Run <code>');
    expect(installed).not.toContain('--apply');
    expect(line({ available: false, at: at(0), measuring: true, reason: 'Measuring the install snapshots…' })).toContain('Measuring the saved install copies…');
    expect(line({ available: false, at: at(0), folderMissing: true, reason: 'No backups yet.' })).toBe('');
    expect(line({ available: false, at: at(0), reason: 'Could not read the folder ENOENT (EACCES).' })).toContain('Couldn’t read the saved install copies.');
    expect(line(undefined, 'Not reachable')).toContain('Couldn’t check the saved install copies. Try again later.');
    const partial = line({ ...snapshots, measured: false, measuring: true, prune: { count: 61, bytes: 2 * 1024 ** 3 } });
    expect(partial).toContain('15.2 GB measured so far');
    expect(partial).toContain('Still measuring…');
    expect(partial).toContain('free 2.0 GB or more');
    expect(line({ ...snapshots, prune: { count: 0, bytes: 0 }, kept: { newest: 10, named: 29, pinned: 0, rollback: 0, uncommitted: 0, otherCheckout: 0, link: 0 } })).toContain('Pruning to the newest 10 would delete none. It keeps the newest 10 taken by installs, every named one.');
  });

  it('says how a checkout stands against the default branch', () => {
    expect(mergedWords({ ahead: 0, own: 0 }, 'main')).toBe('its commits are all in main');
    expect(mergedWords({ ahead: 3, own: 0 }, 'main')).toBe('3 commits on it are not in main, but on another branch');
    expect(mergedWords({ own: 0 })).toBe('every commit on it is on another branch too');
    expect(mergedWords({ ahead: 1, own: 1 }, 'main')).toBe('1 commit on it is on no other branch');
    expect(mergedWords({ ahead: 2 })).toBe('2 commits on it are not in the default branch');
    expect(mergedWords({})).toBe('whether it is merged is not known');
  });

  it('says when it is still asking, when nothing is a repository, and when the service cannot be reached', () => {
    expect(render({})).toContain('Asking git…');
    expect(render({ inventory: { at: at(0), refreshing: true, projects: [], shared: [] } })).toContain('No registered project is a git repository.');
    expect(render({ inventory: { at: at(0), refreshing: true, projects: [], shared: [] } })).toContain('Asking git again…');
    expect(render({ error: 'Not reachable' })).toContain('Not reachable');
    expect(render({ inventory: { ...inventory, projects: [{ ...inventory.projects[0]!, error: 'Repository evidence queue is full' }] } })).toContain('not asked again since: Repository evidence queue is full');
  });
});
