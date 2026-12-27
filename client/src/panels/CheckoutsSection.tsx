import { useCallback, useEffect, useState } from 'react';
import { GitBranch, TriangleAlert } from 'lucide-react';
import type { Checkout, CheckoutInventory, CheckoutLeftover, CheckoutSession, ProjectCheckouts, SnapshotReport } from '@shared/checkouts';
import { sharedWords } from '@shared/checkouts';
import { wsApi } from '../workspaces/api';
import { relTime } from '../components/ui';
import { useApp } from '../store';
import { fmtBytes } from './util';

/**
 * System › Checkouts (upgrade plan 1.6, 2026-11-10): every project's checkouts (its main folder and each git worktree)
 * with the branch, what is changed, the last commit and last write, who has it as a working folder, and whether it is a
 * team's worktree. Two or more live sessions that can write in one checkout are said at the top; nothing is stopped.
 * Remove is offered only where the service finds no reason against it, asks first with the folder named, and is checked
 * again on the service at that moment. A folder git no longer lists is listed too, with Remove only when it is empty or
 * holds nothing but links. Below it, the install snapshots: how many, how much room, and what the prune
 * command would free. Snapshots are shown only: nothing in this section deletes one.
 */
const POLL_MS = 20_000;
const SNAPSHOT_POLL_MS = 10 * 60_000;
const MEASURING_POLL_MS = 5000;

export function CheckoutsSection({ visible, showSnapshots }: { visible: boolean; showSnapshots: boolean }) {
  const ask = useApp((s) => s.ask);
  const [inventory, setInventory] = useState<CheckoutInventory>();
  const [error, setError] = useState<string>();
  const [snapshots, setSnapshots] = useState<SnapshotReport>();
  const [snapshotsError, setSnapshotsError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [note, setNote] = useState<{ text: string; bad?: boolean }>();

  const load = useCallback((fresh = false) => wsApi.checkouts(fresh).then((r) => { setInventory(r); setError(undefined); }, (err) => setError((err as Error).message)), []);
  useEffect(() => {
    if (!visible) return;
    const read = () => { if (document.visibilityState === 'visible') void load(); };
    read();
    const t = window.setInterval(read, POLL_MS);
    return () => window.clearInterval(t);
  }, [visible, load]);

  // the snapshots are measured on the service, in the background: asked for while that runs, then only now and again
  const measuring = !snapshots || !!snapshots.measuring || (snapshots.available && !snapshots.measured);
  useEffect(() => {
    if (!visible || !showSnapshots) return;
    let live = true;
    const read = () => { if (document.visibilityState === 'visible') void wsApi.snapshots().then((r) => live && (setSnapshots(r), setSnapshotsError(undefined)), (err) => live && setSnapshotsError((err as Error).message)); };
    read();
    const t = window.setInterval(read, measuring ? MEASURING_POLL_MS : SNAPSHOT_POLL_MS);
    return () => { live = false; window.clearInterval(t); };
  }, [visible, measuring, showSnapshots]);

  const remove = async (project: ProjectCheckouts, c: Checkout) => {
    if (!c.head || busy) return;
    const links = (c.ignored ?? []).filter((i) => i.link).map((i) => i.path);
    const answer = await ask({ title: `Remove the worktree ${folderName(c.path)}?`, danger: true, confirmLabel: 'Remove', message: `${c.path}\n\nGit removes this folder (git worktree remove, without force). It holds no changed or untracked file, and ${mergedWords(c, project.defaultBranch)}. ${c.branch ? `Its branch ${c.branch} is kept, so nothing committed is lost.` : 'Its commits are on another branch, so nothing committed is lost.'}${links.length ? ` ${links.join(', ')} in it ${links.length === 1 ? 'is a link and is' : 'are links and are'} removed as ${links.length === 1 ? 'a link' : 'links'}: what ${links.length === 1 ? 'it points' : 'they point'} to is not touched.` : ''}` });
    if (!answer.ok) return;
    setBusy(c.path); setNote(undefined);
    try {
      const done = await wsApi.removeCheckout({ projectId: project.projectId, path: c.path, head: c.head });
      setNote({ text: `Removed ${done.removed}.${done.branch ? ` Its branch ${done.branch} is kept.` : ''}` });
    } catch (err) { setNote({ text: (err as Error).message, bad: true }); }
    finally { setBusy(undefined); await load(true); }
  };

  const removeLeftover = async (project: ProjectCheckouts, l: CheckoutLeftover) => {
    if (busy) return;
    const answer = await ask({ title: `Remove the folder ${folderName(l.path)}?`, danger: true, confirmLabel: 'Remove', message: `${l.path}\n\nGit does not list it as a worktree any more. ${l.links.length ? `It holds only ${l.links.join(', ')}, ${l.links.length === 1 ? 'a link that is' : 'links that are'} removed as ${l.links.length === 1 ? 'a link' : 'links'}: what ${l.links.length === 1 ? 'it points' : 'they point'} to is not touched.` : 'It is empty.'} The folder goes only if nothing else is in it at that moment.` });
    if (!answer.ok) return;
    setBusy(l.path); setNote(undefined);
    try { setNote({ text: `Removed ${(await wsApi.removeLeftover({ projectId: project.projectId, path: l.path })).removed}.` }); }
    catch (err) { setNote({ text: (err as Error).message, bad: true }); }
    finally { setBusy(undefined); await load(true); }
  };

  return <CheckoutsView showSnapshots={showSnapshots} inventory={inventory} error={error} snapshots={snapshots} snapshotsError={snapshotsError} busy={busy} note={note} onRemove={remove} onRemoveLeftover={removeLeftover} onRefresh={() => void load(true)} />;
}

const folderName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** How a checkout's commits stand against the default branch, in words. */
export function mergedWords(c: Pick<Checkout, 'ahead' | 'own' | 'team'>, defaultBranch?: string): string {
  const into = defaultBranch ?? 'the default branch';
  if (c.ahead === 0) return `its commits are all in ${into}`;
  if (c.own === 0) return c.ahead === undefined ? 'every commit on it is on another branch too' : `${plural(c.ahead, 'commit')} on it ${c.ahead === 1 ? 'is' : 'are'} not in ${into}, but on another branch`;
  if (c.team?.startingSnapshot && c.own === 1) return 'only the starting snapshot is unique to this branch';
  if (c.own !== undefined) return `${plural(c.own, 'commit')} on it ${c.own === 1 ? 'is' : 'are'} on no other branch`;
  if (c.ahead !== undefined) return `${plural(c.ahead, 'commit')} on it ${c.ahead === 1 ? 'is' : 'are'} not in ${into}`;
  return 'whether it is merged is not known';
}

function stateWords(c: Checkout, defaultBranch?: string): { text: string; cls?: string } {
  if (c.missing) return { text: 'its folder is gone', cls: 'sy-warn' };
  if (c.unchecked) return { text: 'not checked', cls: 'sy-warn' };
  const changed = c.dirty ? `${plural(c.dirty, 'file')} changed` : 'clean';
  if (c.main) return { text: `main checkout, ${changed}` };
  return { text: `${changed}; ${mergedWords(c, defaultBranch)}` };
}

const WRITES: Record<CheckoutSession['writes'], string> = { yes: 'can write', no: 'read-only', unknown: 'may write' };
const sessionWords = (s: CheckoutSession): string => `${s.title} (${s.runs === 'app-run' ? 'run by Lattice Aspect' : 'observed'}, ${s.state === 'active' ? 'recently active' : s.state}${s.state === 'ended' ? '' : `, ${WRITES[s.writes]}`})`;

/** The section as drawn from what the service answered (tests render it directly). */
export function CheckoutsView({ showSnapshots = true, inventory, error, snapshots, snapshotsError, busy, note, onRemove, onRemoveLeftover, onRefresh }: {
  showSnapshots?: boolean; inventory?: CheckoutInventory; error?: string; snapshots?: SnapshotReport; snapshotsError?: string; busy?: string; note?: { text: string; bad?: boolean };
  onRemove?: (project: ProjectCheckouts, checkout: Checkout) => void; onRemoveLeftover?: (project: ProjectCheckouts, leftover: CheckoutLeftover) => void; onRefresh?: () => void;
}) {
  if (!showSnapshots && !error && !inventory?.projects.length && !inventory?.shared.length && !inventory?.recoveries?.length) return null;
  return (
    <section className="sy-sec sy-checkouts" aria-label="Checkouts">
      <h3>
        <GitBranch size={13} aria-hidden /> Checkouts
      </h3>
      {error ? <p className="sy-bad" role="alert">{error}</p> : null}
      {!inventory && !error ? <p className="faint">Asking git…</p> : null}
      {note ? <p className={note.bad ? 'sy-bad' : 'sy-ok'} role="status">{note.text}</p> : null}
      {inventory?.shared.map((s) => {
        const words = sharedWords(s);
        return (
          <p key={s.path} className="pf-warn" role="alert">
            <TriangleAlert size={12} aria-hidden /> <span>{words.title}{s.projectName ? ` (${s.projectName})` : ''}: {s.sessions.map(sessionWords).join('; ')}. Folder {s.path}. Nothing was stopped. Only one agent at a time should change a checkout.</span>
          </p>
        );
      })}
      {inventory && !inventory.projects.length ? <p className="faint">No registered project is a git repository.</p> : null}
      {inventory?.recoveries?.map((r, i) => (
        <p key={i} className="pf-warn"><TriangleAlert size={12} aria-hidden /><span>
          Working copy needs review. Git didn’t list this copy. Check branch <b>{r.branch}</b> for commits and back up any files at {r.path} before making changes.
        </span></p>
      ))}
      {inventory?.projects.map((p) => (
        <div key={p.projectId} className="sy-checkout-project">
          <p className="faint tiny">
            {p.name}: {plural(p.checkouts.length, 'checkout')}{p.defaultBranch ? `, compared with ${p.defaultBranch}` : ''}{p.checkedAt ? ` · git asked ${relTime(p.checkedAt)}` : ''}{p.error ? ` · not asked again since: ${p.error}` : ''}
          </p>
          <ul className="pf-crew" aria-label={`Checkouts of ${p.name}`}>
            {p.checkouts.map((c) => {
              if (c.pool) return (
                <li key={c.path} className="pf-member">
                  <b>{c.recovery ? 'Working copy needs review' : c.pool === 'spare' ? 'Spare working copy' : 'Reserved working copy'}</b>
                  <p className="faint tiny sy-path" title={c.path}>{c.path}</p>
                  {c.recovery ? (
                    <p className="faint tiny">This copy may contain work. Check {c.branch ? <b>{c.branch}</b> : 'its history'} in Git and back up the folder, including new files. Keep it if you’re unsure who owns it. If you remove the copy in Git, restart Lattice Aspect to check again.</p>
                  ) : <p className="faint tiny">{c.pool === 'spare' ? 'Lattice Aspect keeps this copy ready for the next agent.' : 'Lattice Aspect manages this copy for agents.'}</p>}
                </li>
              );
              const state = stateWords(c, p.defaultBranch), present = c.sessions.filter((s) => s.state !== 'ended'), ended = c.sessions.length - present.length + c.endedMore;
              const kept = (c.ignored ?? []).filter((i) => !i.link), links = (c.ignored ?? []).filter((i) => i.link);
              return (
                <li key={c.path} className="pf-member">
                  <div className="pf-member-head">
                    <b>{folderName(c.path)}</b>
                    <span className="faint">{c.branch ?? (c.head ? `detached at ${c.head.slice(0, 7)}` : 'no commit')}</span>
                    <span className="grow" />
                    <span className={state.cls}>{state.text}</span>
                  </div>
                  <p className="faint tiny sy-path" title={c.path}>{c.path}</p>
                  <p className="faint tiny">
                    {c.lastCommit ? <span title={new Date(c.lastCommit.at).toLocaleString()}>
                      {c.team?.startingSnapshot ? `Starting snapshot ${c.lastCommit.hash} · ${relTime(c.lastCommit.at)}` : `Last commit ${c.lastCommit.hash} ${relTime(c.lastCommit.at)}: ${c.lastCommit.subject.slice(0, 90)}`}
                    </span> : 'No commit'}
                    {c.lastWriteAt ? <span title={`${new Date(c.lastWriteAt).toLocaleString()}: the newest change to its changed files, its top-level files and folders, or git’s records for it`}> · last write {relTime(c.lastWriteAt)}</span> : null}
                    {kept.length || c.ignoredMore ? ` · holds files git ignores: ${kept.slice(0, 4).map((i) => i.path).join(', ')}${kept.length > 4 || c.ignoredMore ? ', …' : ''}` : ''}
                    {links.length ? ` · ${links.map((i) => i.path).join(', ')} ${links.length === 1 ? 'is a link' : 'are links'}` : ''}
                    {c.unchecked ? ` · ${c.unchecked}` : ''}
                  </p>
                  <p className={`tiny ${c.writers >= 2 ? 'sy-warn' : 'faint'}`}>
                    {present.length ? `In it: ${present.map(sessionWords).join('; ')}.` : 'No conversation is working in it now.'}{ended ? ` ${plural(ended, 'ended conversation')} worked in it.` : ''}{c.writers >= 2 ? ` ${c.writers} of them can write here at once.` : ''}
                  </p>
                  {c.team ? <p className="faint tiny">{c.team.exists ? `Team worktree: @${c.team.handle ?? 'a teammate'} in “${c.team.name ?? 'a team'}”${c.team.archived ? ' (archived)' : ''}.` : 'Team worktree. Its team was deleted.'}{c.team.startingSnapshot ? ' No new commits since the starting snapshot.' : ''}</p> : null}
                  {c.main ? null : c.blockers.length ? (
                    <p className="faint tiny">Not offered for removal: {c.blockers.join(' ')}</p>
                  ) : (
                    <p className="tiny">
                      <button type="button" className="btn sm" disabled={!!busy || !onRemove} onClick={() => onRemove?.(p, c)}>{busy === c.path ? 'Removing…' : 'Remove this worktree…'}</button>{' '}
                      <span className="faint">{c.team?.startingSnapshot ? 'No uncommitted changes or active conversations. You can remove the folder.' : `Nothing in it is changed, ${mergedWords(c, p.defaultBranch)}, and nobody is in it.`}{c.branch ? ' Its branch is kept.' : ''}</span>
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
          {p.leftovers.length ? (
            <>
              <p className="faint tiny">Folders git no longer lists as worktrees ({p.leftovers.length}). You can remove one here if it’s empty or holds only links. If it holds files, look inside before you delete it yourself, and remove any link in it as a link.</p>
              <ul className="pf-crew" aria-label={`Leftover folders of ${p.name}`}>
                {p.leftovers.map((l) => (
                  <li key={l.path} className="pf-member">
                    <p className="faint tiny sy-path" title={l.path}>{l.path}</p>
                    <p className="faint tiny">{l.entries ? plural(l.entries, 'entry', 'entries') : 'Empty'}{l.links.length ? `, of which ${l.links.join(', ')} ${l.links.length === 1 ? 'is a link' : 'are links'}` : ''}{l.lastWriteAt ? ` · last write ${relTime(l.lastWriteAt)}` : ''}</p>
                    {l.recovery ? <p className="faint tiny">This folder may contain work. Back it up and check who owns it before making changes. Git no longer lists it.</p> : null}
                    {l.removable ? (
                      <p className="tiny">
                        <button type="button" className="btn sm" disabled={!!busy || !onRemoveLeftover} onClick={() => onRemoveLeftover?.(p, l)}>{busy === l.path ? 'Removing…' : 'Remove this folder…'}</button>{' '}
                        <span className="faint">{l.links.length ? 'It holds only links, which are removed as links.' : 'Nothing is in it.'}</span>
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      ))}
      {inventory ? (
        <p className="faint tiny">
          A checkout is the project’s main folder or a separate Git working copy. You can remove an unused copy when it has no changes and another branch holds its commits. Lattice Aspect’s starting snapshot can stay on its own branch. Existing teams keep their copies.{inventory.refreshing ? ' Asking git again…' : ''}{' '}
          {onRefresh ? <button type="button" className="ide-link" onClick={onRefresh}>Check again</button> : null}
        </p>
      ) : null}
      {showSnapshots && <SnapshotsLine report={snapshots} error={snapshotsError} />}
    </section>
  );
}

/** The install snapshots in words, with the command that prunes them. No control: pruning is run by hand, and lists before it deletes. */
export function SnapshotsLine({ report, error }: { report?: SnapshotReport; error?: string }) {
  if (error) return <p className="faint tiny">Couldn’t check the saved install copies. Try again later.</p>;
  if (!report) return <p className="faint tiny">Install snapshots: reading…</p>;
  if (!report.available) {
    if (report.measuring) return <p className="faint tiny">Measuring the saved install copies…</p>;
    if (report.folderMissing) return null;
    return <p className="faint tiny">Couldn’t read the saved install copies. Check that you can open the backups folder.</p>;
  }
  const k = report.kept, extra = [k.pinned ? `${k.pinned} pinned` : '', k.rollback ? 'the one the current build rolls back to' : '', k.uncommitted ? `${k.uncommitted} holding uncommitted work found nowhere else` : '', k.otherCheckout ? `${k.otherCheckout} taken from another checkout` : '', k.link ? `${k.link} holding a link` : ''].filter(Boolean);
  return (
    <div className="sy-snapshots">
      <p className="faint tiny">
        Install snapshots: {report.snapshots} in <span title={report.dir}>{report.dir}</span> ({report.automatic} taken by installs, {report.named} named), {fmtBytes(report.bytes)}{report.measured ? '' : ' measured so far'}{report.otherEntries ? `, beside ${plural(report.otherEntries, 'other entry', 'other entries')} (${fmtBytes(report.otherBytes)}) that are never touched` : ''}.
        {report.measuring || !report.measured ? ' Still measuring…' : ''}
      </p>
      <p className="faint tiny">
        {report.prune.count ? `Pruning to the newest ${report.keep} would delete ${report.prune.count} and free ${fmtBytes(report.prune.bytes)}${report.measured ? '' : ' or more'}.` : `Pruning to the newest ${report.keep} would delete none.`} It keeps the newest {report.keep} taken by installs, every named one{extra.length ? `, ${extra.join(', ')}` : ''}.{report.command && <> Run <code>{report.command}</code> in the app’s folder. It lists what would go, and deletes nothing until you add <code>--apply</code>.</>} Nothing on this screen deletes a saved copy.
      </p>
    </div>
  );
}
