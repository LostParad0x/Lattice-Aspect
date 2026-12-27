import { useEffect, useRef, useState } from 'react';
import { BellRing, CirclePause, CirclePlay, Plus, Eye, RefreshCw, SlidersHorizontal, UserMinus } from 'lucide-react';
import { PARTICIPANT_STATE_LABEL, type TeamSnapshot } from '@shared/teams';
import { WATCH_CAP_BOUNDS, WATCH_FILES_MAX, type WatchCaps, type WatcherStatus, type WatchSource } from '@shared/watchers';
import { useApp } from '../store';
import { dock } from '../workspaces/dock';
import { AgentLabel, identStyle } from './identity';
import { adopt, teamsApi, type WatcherChange } from './teams-api';
import { WatcherOutsideSettings } from './WatcherOutsideSettings';

/**
 * The Watcher (2026-11-23; shared/watchers.ts has the owner's words): a team role that tells the teammates whom an event
 * concerns, by a message in the team's conversation the app writes itself. One press adds one with sensible defaults; the
 * settings say what it watches, whom each kind of event concerns, and its limits. Every change here takes effect at once and
 * starts nothing: only an event it watches (or Send a test notice) writes a message, which wakes the teammates it names.
 */
const CAP_WORDS: Record<keyof WatchCaps, string> = { messagesPerHour: 'Messages an hour', wakesPerHour: 'Wake-ups an hour', coalesceSec: 'Group events of one kind within (seconds)' };

function useWatcher(data: TeamSnapshot) {
  const [status, setStatus] = useState<WatcherStatus>(), [busy, setBusy] = useState(false), [error, setError] = useState(''), [note, setNote] = useState('');
  const teamId = data.team.id;
  useEffect(() => { let live = true; void teamsApi.watcher(teamId).then(s => { if (live) setStatus(s); }).catch(e => { if (live) setError((e as Error).message); }); return () => { live = false; }; }, [teamId, data.team.updatedAt, data.team.watcher?.updatedAt]);
  const outsideActive = Object.values(status?.outside ?? {}).some(s => !!s.armedAt);
  useEffect(() => {
    if (!outsideActive || busy) return;
    let current = true;
    const timer = setInterval(() => { void teamsApi.watcher(teamId).then(s => { if (current) setStatus(s); }).catch(() => undefined); }, 3000);
    return () => { current = false; clearInterval(timer); };
  }, [teamId, outsideActive, busy]);
  const act = async (work: () => Promise<WatcherChange & { sent?: boolean; to?: string[]; secret?: string }>, reveal?: (secret: string) => void) => {
    setBusy(true); setError(''); setNote('');
    try { const r = await work(); if (r.secret) reveal?.(r.secret); adopt(r.team); setStatus(r.status); if (r.sent !== undefined) setNote(r.sent ? `Sent: it ${r.to?.length ? `woke ${r.to.join(', ')}` : 'woke nobody (no active teammate holds the roles it tells)'}.` : 'Nothing was sent: a limit was reached, and the Watcher paused itself.'); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return { status, busy, error, note, act };
}

export function WatcherCard({ data }: { data: TeamSnapshot }) {
  const { status, busy, error, note, act } = useWatcher(data);
  const [limits, setLimits] = useState(false), key = useRef(crypto.randomUUID());
  const w = data.team.watcher, me = w ? data.participants.find(p => p.id === w.participantId && p.state !== 'removed') : undefined;
  if (!w || !me) return <AddWatcher data={data} busy={busy} error={error} add={(participantId) => void act(async () => { const r = await teamsApi.addWatcher(data.team.id, { key: key.current, ...(participantId ? { participantId } : {}) }); key.current = crypto.randomUUID(); return r; })} />;
  const set = (input: Parameters<typeof teamsApi.updateWatcher>[1]) => void act(() => teamsApi.updateWatcher(data.team.id, input));
  const roles = status?.roles.filter(r => r !== 'Watcher') ?? [];
  const toggleRole = (s: WatchSource, role: string) => { const now = w.sources[s]?.roles ?? [], has = now.some(r => r.toLowerCase() === role.toLowerCase()); set({ sources: { [s]: { roles: has ? now.filter(r => r.toLowerCase() !== role.toLowerCase()) : [...now, role] } } }); };
  const paused = w.paused;
  return <section className={`watch-card${paused ? ' paused' : ''}`} aria-label="Watcher" style={identStyle(me.color)}>
    <header className="orch-head">
      <Eye size={15} aria-hidden className="watch-mark" />
      <AgentLabel handle={me.handle} slot={me.color} role="Watcher" provider={me.provider} model={me.model} effort={me.effort} />
      <span className={`watch-state${paused ? ' is-paused' : ''}`} title={paused?.why}><i aria-hidden />{paused ? (paused.by === 'cap' ? 'Paused itself' : 'Paused') : 'Watching'}</span>
      {w.judgement ? <span className={`team-state s-${me.state}`} title={me.detail}><i aria-hidden />{PARTICIPANT_STATE_LABEL[me.state]}</span> : null}
      <span className="grow" />
      {paused ? <button className="btn primary sm" disabled={busy} onClick={() => void act(() => teamsApi.pauseWatcher(data.team.id, false))}><CirclePlay size={13} /> Resume</button>
        : <button className="btn sm" disabled={busy} onClick={() => void act(() => teamsApi.pauseWatcher(data.team.id, true))}><CirclePause size={13} /> Pause</button>}
      <button className="btn ghost sm" disabled={busy || !!paused} title="Writes one notice now, to the teammates the first source it watches tells: it wakes them, as any message does" onClick={() => void act(() => teamsApi.testWatcher(data.team.id))}><BellRing size={12} /> Send a test notice</button>
      <button className="btn ghost sm" aria-expanded={limits} onClick={() => setLimits(!limits)}><SlidersHorizontal size={12} /> Limits</button>
      <button className="btn ghost sm" onClick={() => dock.open('conversation', { sessionKey: `${me.provider}:${me.sessionId}`, title: `${data.team.name} · @${me.handle} (Watcher)` })}>Open</button>
      <button className="btn ghost sm" disabled={busy} onClick={e => { const doc = e.currentTarget.ownerDocument; void (async () => { const answer = await useApp.getState().ask({ title: 'Remove the Watcher?', message: w.made ? `Nothing is watched for this team any more, and @${me.handle} leaves the team. Its conversation and history are kept.` : `Nothing is watched for this team any more. @${me.handle} stays on the team with the role it had before.`, confirmLabel: 'Remove the Watcher', doc }); if (answer.ok) await act(() => teamsApi.removeWatcher(data.team.id)); })(); }}><UserMinus size={12} /> Remove</button>
    </header>
    {paused ? <div className="watch-paused" role="status">{paused.by === 'cap' ? 'It paused itself: ' : ''}{paused.why}</div> : null}
    <div className="watch-status faint">
      <span>{status ? `${status.messages} of ${w.caps.messagesPerHour} messages` : '…'} · {status ? `${status.wakes} of ${w.caps.wakesPerHour} wake-ups` : '…'} in the last hour</span>
      <span>events of one kind within {w.caps.coalesceSec} s go out together</span>
      {status && Object.keys(status.pending).length ? <span>{Object.entries(status.pending).map(([s, n]) => `${n} waiting (${status.sources.find(x => x.id === s)?.label.toLowerCase()})`).join(' · ')}</span> : null}
    </div>
    <ul className="watch-sources" aria-label="What it watches">{(status?.sources ?? []).map(src => {
      const setting = w.sources[src.id] ?? { on: false, roles: [] }, on = setting.on && src.available;
      return <li key={src.id} className={`watch-source${on ? ' on' : ''}${src.available ? '' : ' unavailable'}`}>
        <label className="managed-check" title={src.why ?? src.about}><input type="checkbox" checked={on} disabled={busy || !src.available} onChange={e => set({ sources: { [src.id]: { on: e.target.checked } } })} /> {src.label}</label>
        <span className="watch-about faint">{src.available ? src.about : src.why}</span>
        {on ? <span className="watch-roles" aria-label={`Whom it tells: ${setting.roles.length ? setting.roles.join(', ') : 'every teammate'}`}><span className="faint">tells</span>
          <button className={`watch-role${setting.roles.length ? '' : ' picked'}`} disabled={busy} aria-pressed={!setting.roles.length} onClick={() => set({ sources: { [src.id]: { roles: [] } } })}>Everyone</button>
          {roles.map(r => { const picked = setting.roles.some(x => x.toLowerCase() === r.toLowerCase()); return <button key={r} className={`watch-role${picked ? ' picked' : ''}`} disabled={busy} aria-pressed={picked} onClick={() => toggleRole(src.id, r)}>{r}</button>; })}
        </span> : null}
        {on && src.id === 'files' && status ? <span className="watch-files faint">{status.files.state === 'watching' ? 'Watching the project folder' : status.files.detail ?? status.files.state}
          {status.files.state === 'failed' ? <button className="btn ghost sm" disabled={busy} onClick={() => set({ watchFilesAgain: true })}><RefreshCw size={11} /> Retry folder watch</button> : null}</span> : null}
      </li>;
    })}</ul>
    {status?.outside ? <WatcherOutsideSettings key={data.team.id + me.id} teamId={data.team.id} roles={status.outsideRoles ?? []} status={status.outside} webhookUrl={status.webhookUrl}
      busy={busy} paused={!!paused} change={(input, reveal) => void act(() => teamsApi.outsideWatcher(data.team.id, input), reveal)} /> : null}
    <label className="managed-check watch-judgement" title="Each event goes to the Watcher agent first (one reply of its own). Its reply names who needs to know, never anyone the roles above leave out"><input type="checkbox" checked={w.judgement} disabled={busy} onChange={e => set({ judgement: e.target.checked })} /> Ask @{me.handle} to summarise internal events and decide who needs them <span className="faint">(one reply from its model each time. When off, the app tells the roles directly and no model runs)</span></label>
    {limits ? <div className="watch-limits">{(Object.keys(CAP_WORDS) as Array<keyof WatchCaps>).map(k => <label key={k}>{CAP_WORDS[k]}<input type="number" min={WATCH_CAP_BOUNDS[k][0]} max={WATCH_CAP_BOUNDS[k][1]} defaultValue={w.caps[k]} disabled={busy} onBlur={e => { const v = Math.round(Number(e.target.value)); if (Number.isFinite(v) && v !== w.caps[k]) set({ caps: { [k]: v } }); }} /></label>)}</div> : null}
    <p className="faint watch-rules">It writes in the team's main conversation as the Watcher, just as if you'd sent the message. It only wakes the teammates it names, with their own permissions, and starts nothing your own message couldn't. If it reaches a limit, it pauses and tells you. Folder watches stay on until you turn them off. The app watches up to {WATCH_FILES_MAX} folders at a time.</p>
    {note ? <div className="watch-note" role="status">{note}</div> : null}
    {error ? <div className="err" role="alert">{error}</div> : null}
  </section>;
}

function AddWatcher({ data, busy, error, add }: { data: TeamSnapshot; busy: boolean; error: string; add: (participantId?: string) => void }) {
  const [choosing, setChoosing] = useState(false);
  const mates = data.participants.filter(p => p.state !== 'removed' && !p.orchestrator);
  const [pick, setPick] = useState('');
  const first = mates[0];
  return <div className="orch-add watch-add" title="A Watcher posts in the team's conversation to tell the teammates an event concerns, so nobody has to stay awake to watch. The app writes the message, and no model runs unless you ask for the Watcher's judgement.">
    <Eye size={14} aria-hidden /><span>No Watcher</span>
    <button className="btn ghost sm" disabled={busy || !first} title={first ? `A new conversation on ${first.provider === 'local' ? 'Local' : first.provider} · ${first.model} (the AI tool and model of @${first.handle}), in the Review role with its network off. It's created but not started. It watches for replies that fail, Team Runs that stop, teammates waiting for you and issues, and tells every teammate.` : 'Add a teammate first'} onClick={() => add()}><Plus size={12} /> Add a watcher</button>
    {mates.length ? choosing ? <span className="watch-choose"><select value={pick} onChange={e => setPick(e.target.value)} aria-label="The teammate who watches"><option value="">Choose a teammate…</option>{mates.map(p => <option key={p.id} value={p.id}>@{p.handle} · {p.role}</option>)}</select><button className="btn ghost sm" disabled={busy || !pick} onClick={() => add(pick)}>Make it the Watcher</button></span>
      : <button className="btn ghost sm" onClick={() => setChoosing(true)}>or give the role to a teammate…</button> : null}
    {error ? <div className="err" role="alert">{error}</div> : null}
  </div>;
}
