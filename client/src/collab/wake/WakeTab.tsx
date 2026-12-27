import { useState } from 'react';
import { AlarmClock, Pause, Play, RefreshCw } from 'lucide-react';
import { MEMBERS_SWITCH_WORDS, type WakeAgentView, type WakeEntry, type WakeView } from '@shared/collab/wake';
import { RUNTIME_NAME } from '@shared/identity';
import type { Backend } from '@shared/unified';
import { refusalOf, type Refusal } from '../flows';
import { StateTag } from '../ProjectsView';
import { shortId, whenWords } from '../words';
import { Device, ReadState, RefusalBanner, Who, usePeople } from '../tabkit/ui';
import { useProjectRead } from '../tabkit/reads';
import { entryWords, wakeApi, wakeRead, type WakeApi } from './api';
import './wake.css';

/**
 * The shared project's Wake-ups tab (list 2, 2026-11-23; docs/collab/WAKE.md): what may wake this PC's agents from the
 * project's room. The rules in plain words; each of this PC's offered agents with who can wake it now and its two switches
 * (members' messages, which also gives members the owner's grant to run it, and Creative Studio results); the limits as
 * they hold; one press to pause every wake-up in this project; and the record of what woke what, from whom and why.
 * Mounted by the shared project's workspace with `{ projectId }`. Everything here is this PC's own choice: nothing of it is
 * shared with the project but the grant the members switch gives.
 */
export function WakeTab({ projectId, api = wakeApi }: { projectId: string; api?: WakeApi }) {
  const read = useProjectRead(wakeRead, projectId);
  const { people, me } = usePeople(projectId);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<WakeView>) => {
    setBusy(key); setRefusal(null);
    try { await fn(); wakeRead.refresh(projectId); } catch (error) { setRefusal(refusalOf(error)); } finally { setBusy(null); }
  };
  return <div className="shp p3-tab wk-tab" aria-label="Wake-ups in this shared project">
    <div className="shp-scroll">
      <div className="shp-page p3-page">
        <div className="p3-head">
          <h3><AlarmClock size={15} aria-hidden /> Wake-ups</h3>
          <span className="grow" />
          {read.data ? <button className={`btn sm ${read.data.settings.paused ? 'primary' : ''}`} disabled={busy === 'pause'} aria-pressed={read.data.settings.paused}
            onClick={() => void act('pause', () => api.pause(projectId, !read.data!.settings.paused))}>
            {read.data.settings.paused ? <><Play size={12} aria-hidden /> Resume wake-ups</> : <><Pause size={12} aria-hidden /> Pause wake-ups</>}
          </button> : null}
          <button className="btn sm ghost" onClick={() => wakeRead.refresh(projectId)} aria-label="Read wake-ups again"><RefreshCw size={12} aria-hidden /> Refresh</button>
        </div>
        <RefusalBanner refusal={refusal} onDismiss={() => setRefusal(null)} />
        <ReadState read={read} what="wake-ups" onRetry={() => wakeRead.refresh(projectId)}>
          {(v) => <WakeBody view={v} busy={busy} people={people} me={me}
            onAgent={(a, set) => void act(`agent-${a.localAgentId}`, () => api.agent(projectId, a.localAgentId, set))} />}
        </ReadState>
      </div>
    </div>
  </div>;
}

export function WakeBody({ view, busy, people, me, onAgent }: { view: WakeView; busy: string | null; people: Parameters<typeof Who>[0]['people']; me: string | null; onAgent: (a: WakeAgentView, set: { members?: boolean; studio?: boolean }) => void }) {
  const l = view.limits;
  return <>
    {view.settings.paused ? <p className="shp-banner warn wk-paused" role="status"><StateTag tone="warn" label="Paused" /> Wake-ups are paused in this project: no message wakes any of your agents here, yours included, until you resume them.</p> : null}
    {view.problems?.map((p) => <p key={p} className="shp-stale" role="status">{p}</p>)}
    <div className="shp-cols p3-cols">
      <div className="shp-col">
        <section className="shp-card" aria-labelledby="wk-agents-h">
          <h4 id="wk-agents-h">Your agents here</h4>
          {view.agents.length ? <ul className="p3-offers wk-agents">{view.agents.map((a) => <AgentRow key={a.localAgentId} agent={a} paused={view.settings.paused} busy={busy === `agent-${a.localAgentId}`} onAgent={onAgent} />)}</ul>
            : <p className="faint">You have not offered an agent of this PC to this project, so nothing here wakes one. Offer one in Agents.</p>}
        </section>
        <section className="shp-card" aria-labelledby="wk-rules-h">
          <h4 id="wk-rules-h">How a message wakes them</h4>
          <ul className="wk-rules">
            <li>A message wakes only the agents it names with @, each on the PC where it lives. Never everyone.</li>
            <li>Your own messages wake your agents. Another member’s wake only the agents you let members wake, kept inside this project’s folder, and only while that member holds your grant to run it.</li>
            <li>A wake-up is a discussion: the agent reads what this project lets it read and answers in the room. It changes nothing, and nothing of this PC beyond its tools here reaches it.</li>
            <li>Agents are not kept running: each wake-up is one run that ends. A message an agent wrote wakes nobody.</li>
          </ul>
        </section>
      </div>
      <div className="shp-col">
        <section className="shp-card" aria-labelledby="wk-limits-h">
          <h4 id="wk-limits-h">Limits</h4>
          <dl className="sy-dl wk-limits">
            <dt>Last hour</dt><dd>{view.lastHour.started} of {l.perProjectPerHour} wake-ups in this project{view.lastHour.senders.length ? ` (${view.lastHour.senders.map((s) => `${people.get(s.personId)?.label ?? (s.personId === me ? 'you' : shortId(s.personId))} ${s.started}`).join(', ')})` : ''}</dd>
            <dt>Each person</dt><dd>At most {l.perSenderPerHour} wake-ups an hour from one person’s messages</dd>
            <dt>Repeats</dt><dd>A message to an agent already woken in that conversation joins that run</dd>
            <dt>Each run</dt><dd>At most {l.turns} turns, and never more than you allow it in Agents</dd>
            <dt>Old messages</dt><dd>Wake nobody once they reach this PC {l.staleMinutes} minutes after they were written</dd>
            <dt>Lines in the room</dt><dd>A refusal is said once per person, agent and reason in ten minutes, at most {l.noticesPerProjectPerHour} an hour. Every one is kept below</dd>
          </dl>
        </section>
        <section className="shp-card" aria-labelledby="wk-record-h">
          <h4 id="wk-record-h">What woke what</h4>
          {view.record.length ? <ul className="wk-record">{view.record.map((e) => <EntryRow key={`${e.at}-${e.messageId}-${e.agent}`} entry={e} label={view.agents.find((a) => a.localAgentId === e.agent)?.label ?? e.agentLabel} people={people} me={me} />)}</ul>
            : <p className="faint">Nothing has asked to wake your agents here yet. Each message that does is kept here: who sent it, from which device, which agent, and what happened.</p>}
        </section>
      </div>
    </div>
  </>;
}

function AgentRow({ agent: a, paused, busy, onAgent }: { agent: WakeAgentView; paused: boolean; busy: boolean; onAgent: (a: WakeAgentView, set: { members?: boolean; studio?: boolean }) => void }) {
  const membersOff = !a.confined && !a.members;
  return <li className="wk-agent">
    <div className="p3-row-head"><span className="p3-agent"><b>{a.label}</b></span><span className="faint">{RUNTIME_NAME[a.runtime as Backend] ?? a.runtime}</span><span className="grow" />
      {paused ? <StateTag tone="warn" label="Paused" /> : !a.present ? <StateTag tone="bad" label="Not on this PC" /> : null}
    </div>
    <p className="wk-wakers">{a.wakers}</p>
    <label className={`shp-choice${membersOff ? ' off' : ''}`}>
      <input type="checkbox" checked={a.members} disabled={busy || membersOff} onChange={(e) => onAgent(a, { members: e.target.checked })} />
      <span><b>Members’ messages wake it</b>
        <span className="p3-detail">{membersOff ? `Only an agent kept inside this project’s folder can be woken by a member. ${a.confinedWhy ?? ''}` : MEMBERS_SWITCH_WORDS}</span>
        {a.members && !a.confined ? <span className="p3-detail wk-warn">It reaches beyond this project’s folder now ({a.confinedWhy}), so members’ messages are refused until that changes.</span> : null}
      </span>
    </label>
    <label className="shp-choice">
      <input type="checkbox" checked={a.studio} disabled={busy} onChange={(e) => onAgent(a, { studio: e.target.checked })} />
      <span><b>Creative Studio results posted here wake it</b><span className="p3-detail">When a picture or video is shared to this project from Creative Studio, it reads the message and can look at the artifact.</span></span>
    </label>
  </li>;
}

function EntryRow({ entry: e, label, people, me }: { entry: WakeEntry; label: string; people: Parameters<typeof Who>[0]['people']; me: string | null }) {
  const w = entryWords(e);
  return <li className={`wk-entry o-${e.outcome}`}>
    <div className="p3-row-head">
      <StateTag tone={w.tone} label={w.label} />
      <b className="p3-label">{label}</b>
      <span className="faint">{w.reason}</span>
      <span className="grow" />
      <span className="faint p3-when">{whenWords(e.at)}</span>
    </div>
    <div className="wk-from">From {e.from.owner ? 'you' : <Who personId={e.from.personId} people={people} me={me} compact />} on <Device deviceId={e.from.deviceId} />{e.runId ? <span className="faint"> · run {shortId(e.runId)}</span> : null}{e.said ? <span className="faint"> · said in the room</span> : null}</div>
    {w.why ? <p className="p3-detail wk-why">{w.why}</p> : null}
  </li>;
}
