import { useEffect, useRef, useState } from 'react';
import { AppWindow } from 'lucide-react';
import type { HeldBy, KeptProcess, KeptProcessesView, ManagedSession, ManagedSnapshot, RuntimeTree, RuntimeTreeProcess } from '@shared/unified';
import { useApp } from '../store';
import { approvalToken, request } from '../api';
import { managedApi, sessionQuery } from './managed-api';
import { providerName } from './capability';
import { managedStatusQuery } from '../workspaces/ideQueries';

// One session, two front ends (wave 5 P1, 2026-11-05; docs/NATIVE-AGENTS-EXPERIMENTS.md): Open in Claude app and take-back.
// Each is one POST from the user's own click after a confirmation; nothing here opens, sends or takes back on its own.
let desktopToken: string | undefined;
async function desktopChange<T>(url: string, data: unknown): Promise<T> {
  if (!desktopToken) desktopToken = await approvalToken();
  try { return await request<T>('POST', url, data, { 'x-agentic-os-approval': desktopToken }); }
  catch (error) { desktopToken = undefined; throw error; }
}
export const desktopApi = {
  open: (id: string) => desktopChange<{ command: string; via: 'windows-terminal' | 'console'; heldBy?: HeldBy; session: ManagedSession }>(`/api/managed/sessions/${encodeURIComponent(id)}/desktop/open`, { confirm: 'open-in-claude-app' }),
  takeBack: (id: string) => desktopChange<{ restored: boolean; heldBy?: HeldBy; session: ManagedSession }>(`/api/managed/sessions/${encodeURIComponent(id)}/desktop/take-back`, { acceptContextCost: true }),
};

const size = (n: number) => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
const ACTIVE_STATES = ['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested'];

/** Whether the header offers Open in Claude app: a managed Claude agent with a session, not running, not held by some
 * other Claude Code process, not archived. */
export function canOpenInClaudeApp(s: ManagedSession, pending = false): boolean {
  return s.provider === 'claude' && !!s.binding.nativeId && !s.archivedAt && !ACTIVE_STATES.includes(s.execution) && !pending && s.heldBy?.holder !== 'claude-code';
}

/** The confirmation Open in Claude app shows first: what is copied, what is started and whose permissions apply. */
export function openMessage(s: ManagedSession): string {
  return `Lattice Aspect first saves a copy of this conversation, then runs “claude --desktop --resume ${s.binding.nativeId}” in a terminal window, and the Claude app takes the same conversation over. While it’s there, the Claude app’s own permissions and tools apply, not this agent’s ${s.config.policy === 'workspace' ? 'edit' : 'review'} limits, and Lattice Aspect sends nothing into it. To bring it back, archive it in the Claude app, then click Take back here. Deleting it in the Claude app erases it there, but Lattice Aspect keeps its copy.`;
}

/** The context-cost warning take-back shows first (E4: after one app turn, each outside turn replayed about 92k tokens). */
export function takeBackMessage(h: HeldBy): string {
  const t = h.takeBack;
  const growth = !t ? '' : t.addedBytes > 0 ? ` The Claude app added ${size(t.addedBytes)} to its history since it was opened there (${size(t.transcriptBytes)} now).` : ' Its history has not grown since it was opened there.';
  const restore = h.released?.transcriptGone && t ? ` The Claude app deleted the conversation, so Lattice Aspect restores its copy from ${new Date(t.copyAt).toLocaleString()} (${size(t.copyBytes)}). Anything said in the Claude app after that is lost.` : '';
  return `Taking it back continues the same conversation here, with this agent’s own permissions.${growth} Every reply from here re-reads that whole history, so each one uses more of your plan than before. In one test, after a single reply in the Claude app, a one-word message re-read about 92,000 tokens.${restore}`;
}

/** Open in Claude app, from the chat's More menu (rule 2: the user's click, confirmed, one POST). */
export async function openInClaudeApp(s: ManagedSession, onIssue: (message: string) => void, doc: Document): Promise<void> {
  const again = s.heldBy?.holder === 'claude-app' && s.heldBy.state !== 'released';
  const answer = await useApp.getState().ask({ title: again ? 'Open it in the Claude app again?' : 'Open in the Claude app?', message: openMessage(s), confirmLabel: 'Open in Claude app', doc });
  if (!answer.ok) return;
  onIssue('');
  try { const r = await desktopApi.open(s.id); useApp.getState().toast(`Started ${r.command} ${r.via === 'windows-terminal' ? 'in Windows Terminal' : 'in a console window'}. The Claude app should show the conversation now.`, 'info'); }
  catch (error) { onIssue((error as Error).message); }
  finally { sessionQuery(s.id).refresh(); managedStatusQuery.refresh(); }
}

/** "Lives in the Claude app · its permissions apply" (and the Codex app's equivalent), with take-back once released. */
export function DesktopCustody({ session: s }: { session: ManagedSession }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const h = s.heldBy;
  if (!h) return null;
  const take = (doc: Document) => void (async () => {
    const answer = await useApp.getState().ask({ title: 'Take it back from the Claude app?', message: takeBackMessage(h), confirmLabel: 'Take it back', doc });
    if (!answer.ok) return;
    setBusy(true); setError('');
    try { const r = await desktopApi.takeBack(s.id); useApp.getState().toast(r.restored ? 'Taken back. Lattice Aspect restored its copy of the conversation.' : 'Taken back. Its next reply runs here.', 'info'); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); sessionQuery(s.id).refresh(); managedStatusQuery.refresh(); }
  })();
  return <div className="managed-waiting managed-held" role="status" data-held={`${h.holder} ${h.state}`}>
    <AppWindow size={14} />
    <span><strong>{h.label}</strong>{h.permissions && h.holder.startsWith('codex') ? ` (${h.permissions})` : ''}<br /><span className="faint">{h.detail}</span></span>
    {h.state === 'released' && h.holder === 'claude-app' ? <button className="btn sm" disabled={busy} onClick={e => take(e.currentTarget.ownerDocument)}>{busy ? 'Taking back…' : 'Take back…'}</button> : null}
    {error ? <p className="err" role="alert">{error}</p> : null}
  </div>;
}

/** A Windows creation identity (100 ns ticks since 1601, UTC) as a local time for people; the identity stays exact. */
export function startedAt(createdAt: string): string {
  try { return new Date(Number(BigInt(createdAt) / 10000n) - 11644473600000).toLocaleTimeString(); } catch { return createdAt; }
}
const ROLE_LABEL: Record<RuntimeTreeProcess['role'], string> = { 'fs-helper': 'Codex file helper', 'mxc-launcher': 'Codex sandbox launcher', other: 'Process' };
const fileName = (p?: string) => p ? p.split(/[\\/]/).pop() : undefined;

/**
 * What a runtime's own Windows job showed after its turn (runtime-job.ts): helpers Agentic OS ended by itself (only
 * orphaned, idle, exact Codex file helpers), and anything still holding the runtime open with the reason it was not
 * ended. Ending a blocker is one exact process (PID + creation time), confirmed first; the turn's result is kept and
 * nothing is resent. Shown in Runtime custody and on a blocked teammate's card.
 */
export function RuntimeTreeView({ sessionId, actionId, revision, tree, held, onChanged }: { sessionId: string; actionId: string; revision: number; tree?: RuntimeTree; held: boolean; onChanged?: () => void }) {
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  if (!tree) return null;
  const end = async (b: RuntimeTreeProcess, doc: Document) => {
    const name = `${ROLE_LABEL[b.role]}${b.role === 'other' && b.executable ? ` ${fileName(b.executable)}` : ''}`;
    const answer = await useApp.getState().ask({ title: `End ${name} (PID ${b.pid})?`, message: `Only this one program is ended: ${b.executable ?? 'its file name couldn\'t be read'}, started ${startedAt(b.createdAt)}.${b.reason ? ` Lattice Aspect didn't end it on its own because ${b.reason}.` : ''} The reply is kept and nothing is sent again. Its folder is freed once the AI tool has closed.`, confirmLabel: 'End this program', doc });
    if (!answer.ok) return;
    setBusy(`${b.pid}:${b.createdAt}`); setError('');
    try { const r = await managedApi.endCustodyProcess(sessionId, actionId, revision, b.pid, b.createdAt); if (r.result !== 'gone') setError(`The process was not confirmed ended (${r.result}). Nothing else was touched.`); }
    catch (e) { setError((e as Error).message); } finally { setBusy(''); onChanged?.(); }
  };
  return <div className="managed-tree">
    <p className="faint">{tree.job === 'attached' ? 'Lattice Aspect tracked this AI tool, so every program it started is listed exactly.' : 'Lattice Aspect couldn\'t track this AI tool, so it can\'t tell which leftover programs are its.'}{tree.checkedAt ? ` Checked ${new Date(tree.checkedAt).toLocaleTimeString()}.` : ''}</p>
    {tree.helpers?.map(h => <div key={`${h.pid}:${h.createdAt}`} className="managed-custody-process ended"><strong>Ended {h.ended?.by === 'user' ? 'by you' : 'by Lattice Aspect'} · {ROLE_LABEL[h.role]} · PID {h.pid}</strong><div className="faint">Started {startedAt(h.createdAt)}{h.appContainer ? ' · inside its sandbox container' : ''}{h.parentAlive === false ? ' · its launcher was already gone' : ''}{h.ended ? ` · ended ${new Date(h.ended.at).toLocaleTimeString()}` : ''}</div></div>)}
    {tree.blockers?.map(b => <div key={`${b.pid}:${b.createdAt}`} className="managed-custody-process blocker"><strong>{ROLE_LABEL[b.role]}{b.role === 'other' && b.executable ? ` ${fileName(b.executable)}` : ''} · PID {b.pid} · started {startedAt(b.createdAt)}</strong>{b.executable ? <div>{b.executable}</div> : null}<div className="faint">Still keeps the AI tool open. Not ended on its own: {b.reason ?? 'not confirmed'}.</div>
      {held ? <button className="btn sm" disabled={!!busy} onClick={e => void end(b, e.currentTarget.ownerDocument)}>{busy === `${b.pid}:${b.createdAt}` ? 'Ending…' : 'End this process'}</button> : null}</div>)}
    {error ? <p className="err" role="alert">{error}</p> : null}
  </div>;
}

const ACTIVE = ['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested'];
/** How long a finished turn's runtime may take to exit before custody is presented as needing recovery. */
export const CLOSING_GRACE_MS = 60_000;
/** A finished turn whose owned runtime is still exiting: the normal moment between a turn's result and its custody
 * release. It is not a stuck writer, so it shows no recovery controls unless it lasts past the grace period. */
export function custodyClosing(snapshot: ManagedSnapshot, at = Date.now()): boolean {
  const r = snapshot.custody;
  return !!r && r.state === 'owned' && !!r.turn && r.turn.state !== 'unknown' && !r.ending && !ACTIVE.includes(snapshot.session.execution) && !snapshot.shuttingDown && at - Date.parse(r.updatedAt) < CLOSING_GRACE_MS;
}

function needsRuntimeCheck(snapshot: ManagedSnapshot) {
  const r = snapshot.custody;
  return !!r && !['released', 'attested'].includes(r.state) && !custodyClosing(snapshot)
    && (r.state === 'cleanup-pending' || !ACTIVE.includes(snapshot.session.execution) || snapshot.shuttingDown);
}

/** Only the matching failed turn's warning moves into the recovery details. */
export function recoveryDiagnostic(snapshot: ManagedSnapshot) {
  return (snapshot.session.execution === 'unknown' || snapshot.session.execution === 'failed') && needsRuntimeCheck(snapshot)
    ? snapshot.session.error : undefined;
}

export function RuntimeCustody({ snapshot }: { snapshot: ManagedSnapshot }) {
  const r = snapshot.custody, [busy, setBusy] = useState(false), [error, setError] = useState('');
  const endKey = useRef<string | undefined>(undefined);
  const held = r && !['released', 'attested'].includes(r.state), closing = custodyClosing(snapshot);
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setError(''); try { await fn(); } catch (e) { setError((e as Error).message); } finally { sessionQuery(snapshot.session.id).refresh(); setBusy(false); } };
  const recovering = needsRuntimeCheck(snapshot);
  const diagnostic = recoveryDiagnostic(snapshot);
  const recoveryUnavailable = snapshot.custodyRecoveryAvailable === false;
  if (!recoveryUnavailable && !recovering && !snapshot.custodyUnavailable && !snapshot.availability && !snapshot.maintenanceWarning && !snapshot.shuttingDown) return null;
  const name = providerName(snapshot.session.provider);
  const message = snapshot.custodyUnavailable ? 'Lattice Aspect can\'t check which programs are still running.'
    : recoveryUnavailable ? 'Lattice Aspect can\'t safely recover this conversation right now. Don\'t change its data folder, and check Details.'
    : recovering ? (snapshot.session.execution === 'unknown' || snapshot.session.execution === 'failed'
      ? name + ' stopped responding. Check before sending again.'
      : 'A program from this reply may still be running. Check again before sending another message.')
    : snapshot.shuttingDown ? 'Lattice Aspect is closing. Check the remaining work before quitting.'
    : snapshot.availability || snapshot.maintenanceWarning;
  return <section className="managed-custody" aria-label="Unfinished programs">
    <p role="status">{message}</p>
    {recovering && r && !recoveryUnavailable && !snapshot.custodyUnavailable ?
      <button className="btn sm" disabled={busy} onClick={() => void act(async () => { await managedApi.inspectCustody(r.sessionId, r.actionId, r.revision); endKey.current = undefined; })}>Check again</button> : null}
    {snapshot.custodyUnavailable && !recoveryUnavailable ? <button className="btn sm" disabled={busy} onClick={() => void act(() => managedApi.retryCustodyPersistence())}>Try again</button> : null}
    {error ? <p className="err" role="alert">{error}</p> : null}
    <details className="managed-record"><summary>Details</summary>
    {diagnostic && diagnostic !== r?.detail && diagnostic !== snapshot.availability && diagnostic !== snapshot.custodyUnavailable && diagnostic !== snapshot.maintenanceWarning ? <p>{diagnostic}</p> : null}
    {snapshot.custodyUnavailable ? <p role="alert">{snapshot.custodyUnavailable}</p> : null}
    {snapshot.availability && snapshot.availability !== snapshot.custodyUnavailable ? <p role="alert">{snapshot.availability}</p> : null}
    {snapshot.maintenanceWarning ? <p role="status">{snapshot.maintenanceWarning}</p> : null}
    {recoveryUnavailable ? <p>Lattice Aspect can’t verify which programs it can safely stop. Keep the entire data folder intact and recover a matching offline backup before restarting.</p> : null}
    {snapshot.shuttingDown && !recoveryUnavailable ? <p>New work is paused while the app closes. Check the programs below, then choose Quit again. If you quit before they stop, the app will keep a record for you to check next time.</p> : null}
    {r ? <>
      <p>Reply: <strong>{r.turn?.state ?? 'not known yet'}</strong>. Delivery: <strong>{snapshot.actions.find(a => a.id === r.actionId)?.delivery ?? 'check the saved history'}</strong>.</p>
      <p>{r.detail}</p>
      <dl className="managed-custody-facts"><dt>Work location</dt><dd>{r.cwd}</dd><dt>Conversation ID</dt><dd>{r.nativeId ?? 'not recorded'}</dd><dt>Action</dt><dd>{r.actionId}</dd><dt>Generation</dt><dd>{r.generation}</dd><dt>Programs it started</dt><dd>{r.descendants.replaceAll('-', ' ')}</dd></dl>
      {r.processes.length ? r.processes.map(p => <div key={`${p.pid}:${p.createdAt}`} className="managed-custody-process"><strong>PID {p.pid} · {p.observed}</strong><div>{p.executable}</div><div className="faint">Started {p.createdAt} · checked {new Date(p.observedAt).toLocaleString()}</div></div>) : <p>This program wasn’t identified exactly, so Lattice Aspect won’t end it by its number alone.</p>}
      <RuntimeTreeView sessionId={r.sessionId} actionId={r.actionId} revision={r.revision} tree={r.tree} held={!!held && !closing && !recoveryUnavailable} onChanged={() => sessionQuery(snapshot.session.id).refresh()} />
      {r.attestation ? <p>User statement · {new Date(r.attestation.at).toLocaleString()}: {r.attestation.note}</p> : null}
      {held && !closing ? <div className="managed-actions">
        <button className="btn sm" disabled={busy || recoveryUnavailable || r.ending?.state === 'completed' || !snapshot.ownedRuntimeAvailable && (!r.processes.length || r.processes.every(p => ['gone', 'reused'].includes(p.observed)))} onClick={e => { const doc = e.currentTarget.ownerDocument; void act(async () => { const answer = await useApp.getState().ask({ title: 'Stop this program?', message: `Stops only the AI tool program Lattice Aspect confirmed for this reply (${r.actionId}) in ${r.cwd}. Programs its tools started and shared background programs keep running. The message isn't marked delivered or sent again.`, confirmLabel: 'Stop this program', doc }); if (!answer.ok) return; endKey.current ??= r.ending?.state === 'requested' ? r.ending.key : crypto.randomUUID(); await managedApi.endCustody(r.sessionId, r.actionId, r.revision, endKey.current); }); }}>Stop this program</button>
        <button className="btn ghost sm" disabled={busy || recoveryUnavailable || r.processes.some(p => p.observed === 'same')} onClick={e => { const doc = e.currentTarget.ownerDocument; void act(async () => { const answer = await useApp.getState().ask({ title: 'Have this program and its tools stopped writing?', message: `Check that the program and every tool it started have stopped writing in ${r.cwd}. By confirming, you accept that Lattice Aspect can't be sure which programs are still running. Your answer is saved on its own, apart from delivery and exit checks. Nothing is sent again.`, input: { label: 'What did you check? (at least 10 characters)', required: true }, confirmLabel: 'Confirm, knowing it\'s not certain', doc }); if (answer.ok) await managedApi.attestCustody(r.sessionId, r.actionId, r.revision, answer.value ?? ''); }); }}>Confirm programs stopped</button>
      </div> : null}
    </> : null}
    </details>
  </section>;
}

/** How long a kept process has run, for people ("running 4 min", "running 2 h 5 min"). */
export function keptFor(startedAt: string, at = Date.now()): string {
  const min = Math.max(0, Math.round((at - Date.parse(startedAt)) / 60_000));
  return Number.isFinite(min) ? `running ${min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`}` : 'running';
}
/** A kept process named as the agent gave it: its first command, else its programs. */
export function keptLabel(k: Pick<KeptProcess, 'commands' | 'processes'>): string {
  if (k.commands[0]) return k.commands[0];
  const names = [...new Set(k.processes.map(p => fileName(p.executable) ?? p.executable))];
  return names.length ? names.slice(0, 3).join(', ') : 'its processes';
}
/** The confirmation each Stop shows first: what is ended and what is not. */
export function keptStopMessage(k: KeptProcess): string {
  return `Lattice Aspect ends this program and everything it started (${k.live} program${k.live === 1 ? '' : 's'} when last checked, in ${k.cwd}). Later replies, other conversations and other programs aren't affected.${k.commands.length > 1 ? ` The same reply also left ${k.commands.slice(1).map(c => `“${c}”`).join(', ')} running, and they end with it.` : ''}`;
}

/**
 * Kept processes (the owner, 2026-11-20; server/agents/managed/kept-processes.ts): what a turn left
 * running at its normal end, held in that turn's own job, named, holding no folder. One row each, with Stop (its whole job,
 * confirmed first). An unproven one (its end could not be proven after a restart) holds its folder until the owner confirms.
 * compact: the line a conversation shows for its own; otherwise the full list Runtime custody shows for every conversation.
 */
export function KeptProcessesList({ processes, compact, onChanged, sessionTitle }: { processes: KeptProcess[]; compact?: boolean; onChanged?: () => void; sessionTitle?: (id: string) => string | undefined }) {
  const [busy, setBusy] = useState(''), [said, setSaid] = useState<{ id: string; text: string; ok: boolean }>();
  if (!processes.length) return null;
  const stop = async (k: KeptProcess, doc: Document) => {
    const answer = await useApp.getState().ask({ title: `Stop “${keptLabel(k).slice(0, 80)}”?`, message: keptStopMessage(k), confirmLabel: 'Stop it', doc });
    if (!answer.ok) return;
    setBusy(k.id); setSaid(undefined);
    try { const r = await managedApi.stopKept(k.id); setSaid({ id: k.id, text: r.text, ok: r.ended }); }
    catch (e) { setSaid({ id: k.id, text: (e as Error).message, ok: false }); }
    finally { setBusy(''); onChanged?.(); }
  };
  const confirm = async (k: KeptProcess, doc: Document) => {
    const answer = await useApp.getState().ask({ title: 'Confirm it has stopped?', message: `Lattice Aspect couldn't confirm that “${keptLabel(k).slice(0, 80)}” stopped (${k.note ?? 'after a restart'}). Check that none of its programs is still running, then say what you checked. Its folder ${k.cwd} is free once you confirm.`, input: { label: 'What did you check? (at least 10 characters)', required: true }, confirmLabel: 'Confirm it has stopped', doc });
    if (!answer.ok) return;
    setBusy(k.id); setSaid(undefined);
    try { const r = await managedApi.attestKept(k.id, answer.value ?? ''); setSaid({ id: k.id, text: r.text, ok: true }); }
    catch (e) { setSaid({ id: k.id, text: (e as Error).message, ok: false }); }
    finally { setBusy(''); onChanged?.(); }
  };
  return <div className={compact ? 'managed-waiting managed-kept' : 'managed-kept-list'} role="status" data-kept={processes.length}>
    {processes.map(k => <div key={k.id} className="managed-custody-process kept" data-state={k.state}>
      <strong>{compact ? 'Left running: ' : ''}<code>{keptLabel(k)}</code></strong>
      <div className="faint">{compact ? '' : `${sessionTitle?.(k.sessionId) ?? k.agent} · `}{keptFor(k.startedAt)} · {k.live} process{k.live === 1 ? '' : 'es'}{compact ? '' : ` · ${k.cwd}`}{k.state === 'unproven' ? ' · not confirmed stopped, so its folder is locked' : ' · folder not locked'}</div>
      {k.note && k.state !== 'unproven' ? <div className="faint">{k.note}</div> : null}
      {k.state === 'unproven'
        ? <><button className="btn sm" disabled={!!busy} onClick={e => void stop(k, e.currentTarget.ownerDocument)}>{busy === k.id ? 'Looking…' : 'Look again'}</button><button className="btn ghost sm" disabled={!!busy} onClick={e => void confirm(k, e.currentTarget.ownerDocument)}>Confirm it has ended…</button></>
        : <button className="btn sm" disabled={!!busy} onClick={e => void stop(k, e.currentTarget.ownerDocument)}>{busy === k.id ? 'Stopping…' : 'Stop'}</button>}
      {said?.id === k.id ? <p className={said.ok ? 'faint' : 'err'} role={said.ok ? 'status' : 'alert'}>{said.text}</p> : null}
    </div>)}
    {said && !processes.some(k => k.id === said.id) ? <p className={said.ok ? 'faint' : 'err'} role={said.ok ? 'status' : 'alert'}>{said.text}</p> : null}
  </div>;
}

/** Runtime custody's list of every kept process (all conversations), with what was ended lately and a ledger that cannot be read. */
export function KeptProcesses({ sessionTitle }: { sessionTitle?: (id: string) => string | undefined }) {
  const [data, setData] = useState<KeptProcessesView>(), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const load = () => { void managedApi.keptProcesses().then(value => { setData(value); setError(''); }).catch(e => setError((e as Error).message)); };
  useEffect(() => { load(); const timer = setInterval(load, 30_000); return () => clearInterval(timer); }, []);
  const setAside = async (doc: Document) => {
    const answer = await useApp.getState().ask({ title: 'Set the unreadable record aside?', message: 'Lattice Aspect renames the file (it deletes nothing) and lets agents that edit files start again. Before you do, check in Task Manager which programs your agents left running, and stop any you don\'t want.', input: { label: 'What did you check? (at least 10 characters)', required: true }, confirmLabel: 'Set it aside', doc });
    if (!answer.ok) return;
    setBusy(true); try { await managedApi.setAsideKept(answer.value ?? ''); } catch (e) { setError((e as Error).message); } finally { setBusy(false); load(); }
  };
  const count = data?.processes.length ?? 0;
  return <details className="managed-record managed-custody" open={!!count || !!data?.unavailable}>
    <summary>Unfinished programs · {data ? `${count} running${count ? '' : ' (none)'}` : 'checking'}</summary>
    <p>Programs an agent left running when its reply finished, such as a dev server or a file watcher. Lattice Aspect keeps track of them so it can end them, and their folders aren't locked. Archiving the conversation or quitting Lattice Aspect ends them. Stopping a later reply doesn't.{data ? ` Up to ${data.limits.perConversation} per conversation and ${data.limits.inAll} in all.` : ''}</p>
    {data?.unavailable ? <><p role="alert">{data.unavailable}</p><button className="btn sm" disabled={busy} onClick={e => void setAside(e.currentTarget.ownerDocument)}>Set the record aside…</button></> : null}
    <KeptProcessesList processes={data?.processes ?? []} onChanged={load} sessionTitle={sessionTitle} />
    {data?.recent.length ? <details className="managed-record"><summary>Lately</summary>{data.recent.slice(0, 8).map((r, i) => <p key={i} className="faint">{new Date(r.at).toLocaleTimeString()} · {r.text}</p>)}</details> : null}
    {error ? <p className="err" role="alert">{error}</p> : null}
  </details>;
}

export function LegacyCustody() {
  const [data, setData] = useState<Awaited<ReturnType<typeof managedApi.legacyCustody>>>(), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => { let alive = true; void managedApi.legacyCustody().then(value => { if (alive) setData(value); }).catch(e => { if (alive) setError(e.message); }); return () => { alive = false; }; }, []);
  const act = async (work: () => Promise<unknown>) => { setBusy(true); setError(''); try { await work(); setData(await managedApi.legacyCustody()); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  return <details className="managed-record managed-custody" open={!!data?.records.length}>
    <summary>Programs from earlier versions or restored backups · {data ? `${data.records.length} held` : 'checking'}</summary>
    <p>Tools can keep changing files after an agent stops, so these folders stay locked, even after a restart. Check each program below. Only confirm it stopped if you checked yourself that its tools also stopped writing.</p>
    <button className="btn ghost sm" disabled={busy} onClick={() => void act(async () => undefined)}>Refresh program list</button>
    {data?.unavailable ? <p role="alert">{data.unavailable}</p> : null}
    {data?.records.map(r => <div className="managed-record" key={r.sessionId}><strong>{r.provider} · {r.actionId}</strong>{r.origin === 'recovery' ? <p>This program belongs to a conversation or reply that isn’t in the restored backup.</p> : null}<p>{r.cwd}</p><p>{r.detail}</p><p>Reply: {r.turn?.state ?? 'unknown'} · programs it started: {r.descendants}</p>
      <button className="btn sm" disabled={busy || !data.recoveryAvailable} onClick={() => void act(() => managedApi.inspectLegacy(r.sessionId, r.revision))}>Check again</button>
      <button className="btn ghost sm" disabled={busy || !data.recoveryAvailable || data.activeIds.includes(r.actionId)} onClick={e => { const doc = e.currentTarget.ownerDocument; void act(async () => { const answer = await useApp.getState().ask({ title: 'Have the program and all its tools stopped writing?', message: `Check the program and every tool it started in ${r.cwd}. Confirming unlocks this folder even if Lattice Aspect couldn't check that all the tools stopped. It doesn't stop shared programs or confirm that messages were delivered.`, input: { label: 'What did you check yourself? (at least 10 characters)', required: true }, confirmLabel: 'Confirm and unlock this folder', doc }); if (answer.ok) await managedApi.attestLegacy(r.sessionId, r.revision, answer.value ?? ''); }); }}>Confirm programs stopped</button>
    </div>)}
    {error ? <p className="err" role="alert">{error}</p> : null}
  </details>;
}
