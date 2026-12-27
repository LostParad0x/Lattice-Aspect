import { useEffect, useId, useState } from 'react';
import { RefreshCw, ShieldCheck } from 'lucide-react';
import { DEFAULT_RETENTION, type ExportInfo, type ImportInfo, type RetentionPolicy } from '@shared/collab/lifecycle';
import { Modal } from '../../components/ui';
import { useShared } from '../../queries/shared';
import { newRequestKey } from '../api';
import { detailQuery, refreshAfterChange } from '../data';
import { refusalOf, type Refusal } from '../flows';
import { useProjectRead } from '../tabkit/reads';
import { DangerDialog, ReadState, RefusalBanner, Standing, peopleOf } from '../tabkit/ui';
import { plural } from '../tabkit/words';
import { adminApi, adminRead, auditRead, ownershipRead, retentionRead, type AuditEntry } from './api';
import { ActionRow, AdminWho, AuditList, BackupList, ConnectionFacts, ExportResult, GrantsList, ImportResult, MembersList, OfferedAgents, ProjectSummary, RetentionForm, RetentionState, StorageFacts, deviceShort } from './AdminViews';
import { backupPassphraseProblems, deleteProblems, fileProblem, hosts, isOwner, lastOwner, meIn, removeCopy, retentionProblems } from './flows';
import { WhoCanAccess } from './WhoCanAccess';
import { ACTION_WORDS, BACKUP_ABOUT, EXPORT_ABOUT, IMPORT_ABOUT } from './words';

/**
 * The shared project's Administration tab (package P3, feature F15): members and devices, roles, offered agents, effective
 * grants, connection, storage and retention, backups, export and import, the audit history, "who can access this?", and
 * the seven lifecycle actions, each told apart in plain words. A destructive action asks once, says what will happen and
 * what it will not, starts on Cancel, and has no key that confirms it. Mounted with `{ projectId }`.
 */

type Dialog =
  | { kind: 'leave'; keepDrafts: boolean; outcome: 'archive' | 'delete' | null }
  | { kind: 'stop-hosting'; mode: 'unavailable' | 'archive' }
  | { kind: 'transfer'; to: string }
  | { kind: 'archive' }
  | { kind: 'delete'; retainDays: number; exportFirst: boolean }
  | { kind: 'remove-copy'; keepDrafts: boolean }
  | { kind: 'strand'; devices: string[]; resolve: (ok: boolean) => void }
  | { kind: 'backup'; pass: string; again: string }
  | { kind: 'restore-backup'; file: File | null; pass: string };

export function AdminTab({ projectId }: { projectId: string }) {
  const admin = useProjectRead(adminRead, projectId);
  const ownership = useProjectRead(ownershipRead, projectId);
  const retention = useProjectRead(retentionRead, projectId);
  const audit = useProjectRead(auditRead, projectId);
  const { data: detail } = useShared(detailQuery(projectId));
  const { people } = peopleOf(detail?.people ?? null);
  const a = admin.data;
  const me = a ? meIn(a) : null;
  const owner = a ? isOwner(a, me) : false;
  const name = a?.project.name ?? detail?.name ?? 'this project';

  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [dialogRefusal, setDialogRefusal] = useState<Refusal | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [standing, setStanding] = useState<{ durability: string; what: string } | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [exported, setExported] = useState<ExportInfo | null>(null);
  const [imported, setImported] = useState<ImportInfo | null>(null);
  const [policy, setPolicy] = useState<RetentionPolicy | null>(null);
  const [olderAudit, setOlderAudit] = useState<{ entries: AuditEntry[]; next: number | null } | null>(null);
  const importId = useId();
  useEffect(() => { setPolicy(null); setExported(null); setImported(null); setOlderAudit(null); setNotes([]); }, [projectId]);

  const refreshAll = () => { adminRead.refresh(projectId); ownershipRead.refresh(projectId); retentionRead.refresh(projectId); auditRead.refresh(projectId); refreshAfterChange(projectId); };
  const close = () => { setDialog(null); setDialogRefusal(null); };
  /** Runs a change; a refusal inside a dialog stays in it, otherwise it shows above. */
  const run = async <T,>(key: string, fn: () => Promise<T>, after: (r: T) => void, inDialog = true) => {
    setBusy(key); setDialogRefusal(null); setRefusal(null);
    try { const r = await fn(); after(r); refreshAll(); return true; }
    catch (error) { if (inDialog) setDialogRefusal(refusalOf(error)); else setRefusal(refusalOf(error)); return false; }
    finally { setBusy(null); }
  };
  const written = (what: string) => (r: { durability: string; notes?: string[] }) => { setStanding({ durability: r.durability, what }); setNotes(r.notes ?? []); close(); };

  const transfer = ownership.data?.transfer ?? a?.transfer ?? null;
  const hosting = a ? hosts(a) : false;
  const archived = a?.project.lifecycle === 'archived', deleted = a?.project.lifecycle === 'deleted';
  const members = a?.members.filter((m) => m.status === 'active' && m.personId !== me) ?? [];

  return <div className="shp p3-tab" aria-label="Administration of this shared project">
    <div className="shp-scroll">
      <div className="shp-page p3-page">
        <div className="p3-head"><h3><ShieldCheck size={15} aria-hidden /> Administration</h3><span className="grow" /><button className="btn sm ghost" onClick={refreshAll} aria-label="Read the administration view again"><RefreshCw size={12} aria-hidden /> Refresh</button></div>
        {standing ? <Standing durability={standing.durability} what={standing.what} /> : null}
        {notes.length ? <ul className="shp-banner p3-notes" role="status">{notes.map((n) => <li key={n}>{n}</li>)}</ul> : null}
        <RefusalBanner refusal={refusal ?? (dialog ? null : dialogRefusal)} onDismiss={() => { setRefusal(null); setDialogRefusal(null); }} />
        <ReadState read={admin} what="the administration view" onRetry={() => adminRead.refresh(projectId)}>
          {(ad) => <div className="shp-cols p3-cols">
            <div className="shp-col">
              <section className="shp-card" aria-labelledby="p3-sum-h"><h4 id="p3-sum-h">{name}</h4><ProjectSummary admin={ad} {...(ownership.data ? { ownership: ownership.data } : {})} /></section>
              <section className="shp-card" aria-labelledby="p3-life-h">
                <h4 id="p3-life-h">What you can do with this project</h4>
                <ul className="p3-actions">
                  <ActionRow action="leave-session" offered={!deleted} busy={busy === 'leave-session'} onAct={() => void run('leave-session', () => adminApi.leaveSession(projectId), (r) => { setStanding(null); setNotes([r.presence === 'host' ? 'This PC hosts the project: it shows no presence of its own.' : 'You are shown as away. You are still a member.', ...r.notes]); }, false)} />
                  <ActionRow action="leave" offered={!deleted} onAct={() => setDialog({ kind: 'leave', keepDrafts: true, outcome: null })} />
                  {hosting ? ad.project.hosting === 'unavailable'
                    ? <ActionRow action="stop-hosting" offered={false} why="Hosting is stopped. Open the project on this PC again, then say it is available." onAct={() => undefined}><button className="btn sm" onClick={() => void run('resume', () => adminApi.resumeHosting(projectId, newRequestKey()), written('Saying the project is available again'), false)} disabled={busy === 'resume'}>Say it is available again</button></ActionRow>
                    : <ActionRow action="stop-hosting" offered={!deleted} onAct={() => setDialog({ kind: 'stop-hosting', mode: 'unavailable' })} /> : null}
                  <ActionRow action="transfer" offered={owner && !transfer && !deleted && members.length > 0} why={transfer ? null : !owner ? 'Only an owner can hand ownership on.' : !members.length ? 'There is no other member to hand it to.' : null} onAct={() => setDialog({ kind: 'transfer', to: '' })}>
                    {transfer ? <div className="p3-transfer">
                      <p>Ownership offered by <AdminWho personId={transfer.from} people={people} admin={ad} me={me} /> to <AdminWho personId={transfer.to} people={people} admin={ad} me={me} />: {transfer.to === me ? 'waiting for you to accept.' : 'waiting for them to accept on their own device.'}</p>
                      <div className="tl-row">
                        {transfer.to === me ? <button className="btn sm primary" onClick={() => void run('accept', () => adminApi.acceptOwnership(projectId, newRequestKey()), written('Accepting ownership'), false)} disabled={busy === 'accept'}>Accept ownership</button> : null}
                        {transfer.from === me || transfer.to === me ? <button className="btn sm ghost" onClick={() => void run('cancel-own', () => adminApi.cancelOwnership(projectId, newRequestKey()), written('Cancelling the hand-over'), false)} disabled={busy === 'cancel-own'}>{transfer.to === me ? 'Decline' : 'Cancel the offer'}</button> : null}
                      </div>
                    </div> : null}
                  </ActionRow>
                  {archived
                    ? <ActionRow action="restore" offered={owner} why="Only an owner can restore it." busy={busy === 'restore'} onAct={() => void run('restore', () => adminApi.restore(projectId, newRequestKey()), written('Restoring the project'), false)} />
                    : <ActionRow action="archive" offered={owner && !deleted} why={!owner ? 'Only an owner can archive it.' : null} onAct={() => setDialog({ kind: 'archive' })} />}
                  <ActionRow action="delete" offered={owner && !deleted} why={!owner ? 'Only an owner can delete it.' : null} onAct={() => setDialog({ kind: 'delete', retainDays: 30, exportFirst: true })} />
                  <ActionRow action="remove-copy" offered onAct={() => setDialog({ kind: 'remove-copy', keepDrafts: true })} />
                </ul>
              </section>
              <section className="shp-card" aria-labelledby="p3-mem-h"><h4 id="p3-mem-h">Members and devices</h4><MembersList admin={ad} people={people} me={me} /></section>
              <section className="shp-card" aria-labelledby="p3-ag-h"><h4 id="p3-ag-h">Offered agents</h4><OfferedAgents admin={ad} people={people} me={me} /></section>
              <section className="shp-card" aria-labelledby="p3-gr-h"><h4 id="p3-gr-h">Grants in effect</h4><GrantsList admin={ad} people={people} me={me} /></section>
            </div>
            <div className="shp-col">
              <section className="shp-card" aria-labelledby="p3-who-h"><h4 id="p3-who-h">Who can access this?</h4><WhoCanAccess projectId={projectId} /></section>
              <section className="shp-card" aria-labelledby="p3-conn-h"><h4 id="p3-conn-h">Connection</h4><ConnectionFacts admin={ad} /></section>
              <section className="shp-card" aria-labelledby="p3-store-h">
                <h4 id="p3-store-h">Storage and retention</h4>
                <StorageFacts admin={ad} />
                <ReadState read={retention} what="retention" onRetry={() => retentionRead.refresh(projectId)}>
                  {(ret) => { const p = policy ?? ret.policy; const problems = retentionProblems(p); return <>
                    <RetentionForm policy={p} editable={owner && !deleted} onPolicy={setPolicy} />
                    {!owner ? <p className="faint">Only an owner changes these.</p> : null}
                    {problems.length && policy ? <ul className="shp-checks">{problems.map((x) => <li key={x} className="shp-error">{x}</li>)}</ul> : null}
                    <div className="tl-row">
                      {owner && !deleted ? <button className="btn sm" disabled={!policy || !!problems.length || busy === 'retention'} onClick={() => void run('retention', () => adminApi.setRetention(projectId, p, newRequestKey()), (r) => { setStanding({ durability: r.durability, what: 'Retention settings' }); setPolicy(null); }, false)}>Save retention</button> : null}
                      {owner && policy ? <button className="btn sm ghost" onClick={() => setPolicy(null)}>Undo changes</button> : null}
                      {owner && !policy && ret.from === 'project' ? <button className="btn sm ghost" onClick={() => setPolicy({ ...DEFAULT_RETENTION })}>Use the defaults</button> : null}
                      <button className="btn sm ghost" disabled={busy === 'ret-run'} onClick={() => void run('ret-run', () => adminApi.runRetention(projectId), () => setNotes(['Retention ran on this PC. Its report is below.']), false)}>Apply on this PC now</button>
                    </div>
                    <RetentionState answer={ret} />
                  </>; }}
                </ReadState>
              </section>
              <section className="shp-card" aria-labelledby="p3-bk-h">
                <h4 id="p3-bk-h">Backups</h4>
                <p className="faint">{BACKUP_ABOUT}</p>
                {hosting ? <BackupList projectId={projectId} backups={ad.backups} urlOf={adminApi.backupUrl} /> : <p className="faint">Only the PC that hosts the project makes backups. On this PC, export instead.</p>}
                <div className="tl-row">
                  {hosting ? <button className="btn sm" onClick={() => setDialog({ kind: 'backup', pass: '', again: '' })}>Make a backup…</button> : null}
                  <button className="btn sm ghost" onClick={() => setDialog({ kind: 'restore-backup', file: null, pass: '' })}>Restore a backup…</button>
                </div>
              </section>
              <section className="shp-card" aria-labelledby="p3-ex-h">
                <h4 id="p3-ex-h">Export and import</h4>
                <p className="faint">{EXPORT_ABOUT}</p>
                <div className="tl-row"><button className="btn sm" disabled={busy === 'export'} onClick={() => void run('export', () => adminApi.export(projectId), (r) => setExported(r), false)}>{busy === 'export' ? 'Exporting…' : 'Export what I can see'}</button></div>
                {exported ? <ExportResult info={exported} url={adminApi.exportUrl(projectId, exported.exportId)} /> : null}
                <p className="faint">{IMPORT_ABOUT}</p>
                <div className="tl-row">
                  <label className="btn sm ghost" htmlFor={importId}>{busy === 'import' ? 'Checking…' : 'Import an export file…'}</label>
                  <input id={importId} className="sr-only" type="file" accept=".json,application/json" onChange={(e) => { const f = e.target.files?.[0] ?? null; e.target.value = ''; const p = fileProblem(f); if (p) setRefusal({ message: p }); else void run('import', () => adminApi.import(projectId, f!), (r) => setImported(r), false); }} />
                </div>
                {imported ? <ImportResult info={imported} people={people} me={me} /> : null}
              </section>
              <section className="shp-card" aria-labelledby="p3-au-h">
                <h4 id="p3-au-h">History</h4>
                <ReadState read={audit} what="the history" onRetry={() => auditRead.refresh(projectId)}>
                  {(au) => <>
                    <AuditList entries={[...au.entries, ...(olderAudit?.entries ?? [])]} people={people} admin={ad} me={me} />
                    {(olderAudit ? olderAudit.next : au.next) !== null ? <button className="btn sm ghost" disabled={busy === 'audit'} onClick={() => void run('audit', () => adminApi.audit(projectId, (olderAudit ? olderAudit.next : au.next)!), (r) => setOlderAudit({ entries: [...(olderAudit?.entries ?? []), ...r.entries], next: r.next }), false)}>Show more history</button> : null}
                  </>}
                </ReadState>
              </section>
            </div>
          </div>}
        </ReadState>
      </div>
    </div>

    {dialog?.kind === 'leave' && a ? <DangerDialog title={`Leave “${name}”?`} effects={ACTION_WORDS.leave.effects} limits={ACTION_WORDS.leave.limits} confirmLabel="Leave the project" busy={busy === 'leave'} refusal={dialogRefusal}
      blocked={lastOwner(a, me) && !dialog.outcome ? 'You are the last owner: choose what happens to the project.' : null}
      onClose={close} onConfirm={() => void run('leave', () => adminApi.leave(projectId, { keepDrafts: dialog.keepDrafts, ...(dialog.outcome ? { outcome: dialog.outcome } : {}) }, newRequestKey()), written(`Leaving “${name}”`))}>
      <label className="shp-choice"><input type="checkbox" checked={dialog.keepDrafts} onChange={(e) => setDialog({ ...dialog, keepDrafts: e.target.checked })} /><span><b>Keep my unsent changes</b> on this PC as drafts first</span></label>
      {lastOwner(a, me) ? <fieldset className="shp-fieldset"><legend className="label">You are the last owner. The project then is</legend>
        <label className="shp-choice"><input type="radio" name="p3-leave-outcome" checked={dialog.outcome === 'archive'} onChange={() => setDialog({ ...dialog, outcome: 'archive' })} /><span><b>Archived</b>: read-only history the others keep</span></label>
        <label className="shp-choice"><input type="radio" name="p3-leave-outcome" checked={dialog.outcome === 'delete'} onChange={() => setDialog({ ...dialog, outcome: 'delete' })} /><span><b>Deleted</b>: no one can change it again. Copies already on their devices stay until each removes theirs</span></label>
      </fieldset> : null}
    </DangerDialog> : null}

    {dialog?.kind === 'stop-hosting' && a ? <DangerDialog title={`Stop hosting “${name}”?`} effects={dialog.mode === 'archive' ? ['The project is archived: read-only for everyone, still served from this PC so members can read it.', ...ACTION_WORDS.archive.effects.slice(1)] : ACTION_WORDS['stop-hosting'].effects} limits={ACTION_WORDS['stop-hosting'].limits} confirmLabel="Stop hosting" busy={busy === 'stop-hosting'} refusal={dialogRefusal}
      onClose={close} onConfirm={() => void run('stop-hosting', () => adminApi.stopHosting(projectId, dialog.mode, newRequestKey()), (r) => { written('Stopping hosting')(r); setNotes([`${plural(r.peersConnected, 'device was', 'devices were')} connected; ${plural(r.otherMembers, 'other member holds', 'other members hold')} a copy.`, ...r.notes]); })}>
      <fieldset className="shp-fieldset"><legend className="label">How</legend>
        <label className="shp-choice"><input type="radio" name="p3-stop-mode" checked={dialog.mode === 'unavailable'} onChange={() => setDialog({ ...dialog, mode: 'unavailable' })} /><span><b>Make it unavailable</b> until this PC hosts it again</span></label>
        <label className="shp-choice"><input type="radio" name="p3-stop-mode" checked={dialog.mode === 'archive'} disabled={!owner} onChange={() => setDialog({ ...dialog, mode: 'archive' })} /><span><b>Archive it</b>: read-only{!owner ? ' (an owner’s choice)' : ''}</span></label>
      </fieldset>
    </DangerDialog> : null}

    {dialog?.kind === 'transfer' && a ? <Modal title="Hand ownership on" size="narrow" onClose={close} footer={<><span className="grow" /><button className="btn ghost" data-autofocus onClick={close}>Cancel</button><button className="btn primary" disabled={!dialog.to || busy === 'transfer'} onClick={() => void run('transfer', () => adminApi.offerOwnership(projectId, dialog.to, newRequestKey()), written('Offering ownership'))}>Offer ownership</button></>}>
      <div className="shp-form">
        <ul className="p3-effects">{ACTION_WORDS.transfer.effects.map((x) => <li key={x}>{x}</li>)}</ul>
        <ul className="p3-effects quiet">{ACTION_WORDS.transfer.limits.map((x) => <li key={x}>{x}</li>)}</ul>
        <fieldset className="shp-fieldset"><legend className="label">To</legend>
          {members.map((m) => <label key={m.personId} className="shp-choice"><input type="radio" name="p3-transfer-to" checked={dialog.to === m.personId} onChange={() => setDialog({ ...dialog, to: m.personId })} /><span><AdminWho personId={m.personId} people={people} admin={a} me={me} /></span></label>)}
        </fieldset>
        <RefusalBanner refusal={dialogRefusal} />
      </div>
    </Modal> : null}

    {dialog?.kind === 'archive' ? <DangerDialog title={`Archive “${name}”?`} effects={ACTION_WORDS.archive.effects} limits={ACTION_WORDS.archive.limits} confirmLabel="Archive" busy={busy === 'archive'} refusal={dialogRefusal}
      onClose={close} onConfirm={() => void run('archive', () => adminApi.archive(projectId, newRequestKey()), written(`Archiving “${name}”`))} /> : null}

    {dialog?.kind === 'delete' ? <DangerDialog title={`Delete “${name}” for everyone?`} effects={ACTION_WORDS.delete.effects} limits={ACTION_WORDS.delete.limits} confirmLabel="Delete the project" typeToConfirm={name} busy={busy === 'delete'} refusal={dialogRefusal}
      blocked={deleteProblems(name, name, dialog.retainDays).filter((x) => !x.startsWith('Type'))[0] ?? null}
      onClose={close} onConfirm={() => void run('delete', () => adminApi.delete(projectId, { confirmName: name, retainDays: dialog.retainDays, export: dialog.exportFirst }, newRequestKey()), (r) => { written(`Deleting “${name}”`)(r); setNotes([`${plural(r.devicesWithCopies, 'other device holds', 'other devices hold')} a copy. Those copies are not reached. Each stays until its person removes it.`, ...(r.exportId ? ['An export was written first: save it from Export and import.'] : []), ...r.notes]); if (r.exportId) setExported(null); })}>
      <div className="field"><label className="label" htmlFor="p3-retain">Days the host keeps its history before its copy may be removed</label><input id="p3-retain" className="input sm" type="number" min={0} max={3650} value={dialog.retainDays} onChange={(e) => setDialog({ ...dialog, retainDays: Number(e.target.value) })} /></div>
      <label className="shp-choice"><input type="checkbox" checked={dialog.exportFirst} onChange={(e) => setDialog({ ...dialog, exportFirst: e.target.checked })} /><span><b>Export what I can see first</b> (a readable file kept on this PC)</span></label>
    </DangerDialog> : null}

    {dialog?.kind === 'remove-copy' ? <DangerDialog title={`Remove this PC’s copy of “${name}”?`} effects={ACTION_WORDS['remove-copy'].effects} limits={ACTION_WORDS['remove-copy'].limits} confirmLabel="Remove this PC’s copy" busy={busy === 'remove-copy'} refusal={dialogRefusal}
      onClose={close} onConfirm={() => void run('remove-copy', () => removeCopy(adminApi, projectId, dialog.keepDrafts, (devices) => new Promise<boolean>((resolve) => setDialog({ kind: 'strand', devices, resolve }))), (r) => { if (!r) { close(); return; } setStanding(null); setNotes([r.removed ? 'This PC’s copy was removed.' : 'Nothing was removed.', ...(r.keptDrafts.keptId ? [`${plural(r.keptDrafts.commands, 'unsent change')} and ${plural(r.keptDrafts.documents, 'document draft')} were kept on this PC.`] : []), ...r.notes]); close(); })}>
      <label className="shp-choice"><input type="checkbox" checked={dialog.keepDrafts} onChange={(e) => setDialog({ ...dialog, keepDrafts: e.target.checked })} /><span><b>Keep my unsent changes</b> on this PC as drafts first</span></label>
    </DangerDialog> : null}

    {dialog?.kind === 'strand' ? <DangerDialog title="Your other devices hold it through this PC" effects={[`${plural(dialog.devices.length, 'device')} of yours (${dialog.devices.map(deviceShort).join(', ')}) reach this project only through this PC. Removing this copy leaves them without it until another device hosts it.`]} confirmLabel="Remove it anyway"
      onClose={() => { dialog.resolve(false); close(); }} onConfirm={() => { dialog.resolve(true); setDialog(null); }} /> : null}

    {dialog?.kind === 'backup' ? (() => { const problems = backupPassphraseProblems(dialog.pass, dialog.again); return <Modal title="Make a backup" size="narrow" onClose={close} footer={<><span className="grow" /><button className="btn ghost" onClick={close}>Cancel</button><button className="btn primary" disabled={!!problems.length || busy === 'backup'} onClick={() => { const pass = dialog.pass; setDialog({ ...dialog, pass: '', again: '' }); void run('backup', () => adminApi.backup(projectId, pass), (b) => { setNotes([`Backup made: up to entry ${b.headSeq}. Save its file from the list. Keep the passphrase somewhere safe, it is not stored.`]); close(); }); }}>{busy === 'backup' ? 'Making it…' : 'Make the backup'}</button></>}>
      <div className="shp-form">
        <p>{BACKUP_ABOUT}</p>
        <div className="field"><label className="label" htmlFor="p3-bk-pass">Passphrase</label><input id="p3-bk-pass" className="input" type="password" autoComplete="new-password" value={dialog.pass} onChange={(e) => setDialog({ ...dialog, pass: e.target.value })} /></div>
        <div className="field"><label className="label" htmlFor="p3-bk-again">The same passphrase again</label><input id="p3-bk-again" className="input" type="password" autoComplete="new-password" value={dialog.again} onChange={(e) => setDialog({ ...dialog, again: e.target.value })} /></div>
        {dialog.pass || dialog.again ? <ul className="shp-checks">{problems.map((x) => <li key={x} className="shp-error">{x}</li>)}</ul> : null}
        <RefusalBanner refusal={dialogRefusal} />
      </div>
    </Modal>; })() : null}

    {dialog?.kind === 'restore-backup' ? <Modal title="Restore a backup" size="narrow" onClose={close} footer={<><span className="grow" /><button className="btn ghost" onClick={close}>Cancel</button><button className="btn primary" disabled={!!fileProblem(dialog.file) || dialog.pass.length < 12 || busy === 'restore-backup'} onClick={() => { const pass = dialog.pass, file = dialog.file!; setDialog({ ...dialog, pass: '' }); void run('restore-backup', () => adminApi.restoreBackup(projectId, file, pass), (r) => { setNotes([`Restored on this PC: up to entry ${r.restored.headSeq}, ${plural(r.restored.documents, 'document')}. It is a record here. It is not hosted by restoring it.`, ...r.notes]); close(); }); }}>{busy === 'restore-backup' ? 'Checking…' : 'Restore'}</button></>}>
      <div className="shp-form">
        <p>The file is checked whole (its passphrase, every entry of its history and every hash) before anything is written, and only into a PC that does not hold this project yet. Restoring it gives no device access by itself.</p>
        <div className="field"><label className="label" htmlFor="p3-rb-file">Backup file</label><input id="p3-rb-file" type="file" accept=".lattice-backup,application/octet-stream" onChange={(e) => setDialog({ ...dialog, file: e.target.files?.[0] ?? null })} /></div>
        <div className="field"><label className="label" htmlFor="p3-rb-pass">Its passphrase</label><input id="p3-rb-pass" className="input" type="password" autoComplete="off" value={dialog.pass} onChange={(e) => setDialog({ ...dialog, pass: e.target.value })} /></div>
        <RefusalBanner refusal={dialogRefusal} />
      </div>
    </Modal> : null}
  </div>;
}
