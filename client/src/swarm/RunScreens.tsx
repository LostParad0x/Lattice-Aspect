import { useState } from 'react';
import { ReplyMarkdown } from '../components/ReplyMarkdown';
import { CheckCircle2, MessageSquare, Pause, Play, Square } from 'lucide-react';
import {
  activityOf,
  projectIdOf,
  custodyConfirmed,
  GOAL_MAX,
  goalOf,
  latestReview,
  memberOfTask,
  memberState,
  minutesWords,
  needsYou,
  plural,
  projectName,
  swarmStatus,
  taskColumn,
  TASK_COLUMNS,
  teamOf,
  timeUse,
  usageWords,
  waitingSessions,
  type NeedsItem,
  type SwarmRunView,
  type SwarmUsage,
  type SwarmState,
  type SwarmTaskView,
  type TeamMember,
  workerOf,
} from './model';
import type { NetworkRequest } from '@shared/network';
import type { SwarmLanding } from '../api';
import { sessionQuery, useManaged } from '../agents/managed-api';
import { RequestCard } from '../agents/components/RequestCard';
import { tokenText } from '../platform/usage-activity-view';
import { Bar, Mark, Notice, StatusChip, StepHeader } from './parts';

/**
 * The two screens of a started swarm (2026-12-09): watching it work, and reviewing it at the end. Every button here is
 * one press on one of the engine's routes, handled by SwarmView; Stop everything is on screen whenever anything of the
 * swarm can still run.
 */

export interface NeedsActions {
  readonly reply: (item: Extract<NeedsItem, { kind: 'mail' }>, text: string) => void;
  readonly dismiss: (item: Extract<NeedsItem, { kind: 'mail' }>) => void;
  readonly sendBack: (item: Extract<NeedsItem, { kind: 'finding' }>) => void;
  readonly makeIssue: (item: Extract<NeedsItem, { kind: 'finding' }>) => void;
  readonly accept: (item: Extract<NeedsItem, { kind: 'finding' }>) => void;
  readonly network: (item: Extract<NeedsItem, { kind: 'network' }>, allow: boolean) => void;
  readonly more: (item: Extract<NeedsItem, { kind: 'limit' }>) => void;
  readonly stopAgain: (agentId?: string) => void;
  /** Opens the conversation of an agent whose reply is paused on the person. */
  readonly open: (item: Extract<NeedsItem, { kind: 'request' }>) => void;
}

/** A paused agent's own card (the one its conversation shows), so the person decides here without opening it. */
function PausedAgent({ item, onOpen }: { item: Extract<NeedsItem, { kind: 'request' }>; onOpen: () => void }) {
  const { data } = useManaged(item.sessionId);
  const waiting = (data?.requests ?? []).filter((r) => r.state === 'pending');
  return (
    <div className="swm-need">
      <p><b>{item.from}</b> {item.text}</p>
      {waiting.map((r) => <RequestCard key={r.id} request={r} refresh={() => sessionQuery(item.sessionId).refresh()} />)}
      <div className="swm-row-acts"><button type="button" className="btn sm ghost" onClick={onOpen}>Open its conversation</button></div>
    </div>
  );
}

export interface LiveScreenProps {
  readonly run: SwarmRunView;
  readonly state: SwarmState;
  readonly network: readonly NetworkRequest[];
  readonly nowMs: number;
  readonly busy?: string;
  readonly notice?: { readonly tone: 'ok' | 'bad' | 'warn'; readonly text: string };
  readonly issuesEnabled: boolean;
  readonly onHome: () => void;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onStopAll: () => void;
  readonly onTalk: (m: TeamMember) => void;
  readonly onStopAgent: (m: TeamMember) => void;
  readonly onRemoveAgent: (m: TeamMember) => void;
  readonly onPreviewLead?: (agentId: string) => Promise<{ scope: string; fingerprint: string }>;
  readonly onReplaceLead?: (agentId: string, fingerprint: string) => void;
  readonly onReview: () => void;
  readonly needs: NeedsActions;
  /** This swarm's tokens per runtime, read from its agents' turns (model.ts swarmUsage); undefined while counting. */
  readonly usage?: SwarmUsage;
  /** The swarm's agents whose last turn failed: session id to its reason (empty when none was given). */
  readonly failedTurns?: ReadonlyMap<string, string>;
}

function NeedsCard({ item, busy, issuesEnabled, actions }: { item: NeedsItem; busy: boolean; issuesEnabled: boolean; actions: NeedsActions }) {
  const [reply, setReply] = useState('');
  if (item.kind === 'mail') {
    return (
      <div className="swm-need">
        <p><b>{item.from}</b> {item.ask}: {item.text}</p>
        {item.toOwner || item.ask !== 'could not finish' ? (
          <div className="swm-need-reply">
            <input className="input" aria-label={`Answer ${item.from}`} placeholder="Your answer" value={reply} maxLength={2000} onChange={(e) => setReply(e.target.value)} />
            <button type="button" className="btn sm primary" disabled={busy || !reply.trim()} onClick={() => actions.reply(item, reply.trim())}>Send</button>
            {item.ask === 'asks for your OK' ? <button type="button" className="btn sm" disabled={busy} onClick={() => actions.reply(item, 'Yes, go ahead.')}>OK</button> : null}
            <button type="button" className="btn sm ghost" disabled={busy} onClick={() => actions.dismiss(item)}>Dismiss</button>
          </div>
        ) : (
          <div className="swm-row-acts"><button type="button" className="btn sm ghost" disabled={busy} onClick={() => actions.dismiss(item)}>Got it</button></div>
        )}
      </div>
    );
  }
  if (item.kind === 'finding') {
    return (
      <div className="swm-need">
        <p><b>{item.from}</b> found a problem in “{item.taskTitle}”: {item.text}</p>
        <div className="swm-row-acts">
          <button type="button" className="btn sm primary" disabled={busy || !item.fixer} title={item.fixer ? `Sends it back to ${item.fixerLabel} and wakes it.` : 'Nobody is assigned to this task.'} onClick={() => actions.sendBack(item)}>Send back to fix</button>
          {issuesEnabled ? <button type="button" className="btn sm" disabled={busy} onClick={() => actions.makeIssue(item)}>Make an issue</button> : null}
          <button type="button" className="btn sm ghost" disabled={busy} onClick={() => actions.accept(item)}>Accept as is</button>
        </div>
      </div>
    );
  }
  if (item.kind === 'network') {
    return (
      <div className="swm-need">
        <p><b>{item.from}</b> {item.text}</p>
        <div className="swm-row-acts">
          <button type="button" className="btn sm primary" disabled={busy} onClick={() => actions.network(item, true)}>Allow this once</button>
          <button type="button" className="btn sm" disabled={busy} onClick={() => actions.network(item, false)}>No</button>
        </div>
      </div>
    );
  }
  if (item.kind === 'request') return <PausedAgent item={item} onOpen={() => actions.open(item)} />;
  if (item.kind === 'limit') {
    return (
      <div className="swm-need">
        <p>{item.text}</p>
        <div className="swm-row-acts"><button type="button" className="btn sm primary" disabled={busy} onClick={() => actions.more(item)}>{item.reason === 'time' ? 'Give it 1 more hour' : 'Let it hand out 10 more'}</button></div>
      </div>
    );
  }
  return (
    <div className="swm-need t-bad">
      <p>{item.text}</p>
      <div className="swm-row-acts"><button type="button" className="btn sm danger" disabled={busy} onClick={() => actions.stopAgain(item.agentId)}>{item.agentId ? 'Retry stopping this agent' : 'Retry stopping the whole swarm'}</button></div>
    </div>
  );
}

const VERDICT_WORDS: Record<string, string> = { approved: 'Approved', changes_requested: 'Changes asked for', blocked: 'Blocked' };

function TaskCard({ task, n, who, review, reviewer }: { task: SwarmTaskView; n: number; who?: TeamMember | undefined; review?: string | undefined; reviewer?: string | undefined }) {
  const done = task.status === 'completed', failed = task.status === 'failed' || task.status === 'cancelled';
  const verdict = review ? `${VERDICT_WORDS[review] ?? review}${reviewer ? ` by ${reviewer}` : ''}` : '';
  const words = failed ? (task.status === 'failed' ? 'Could not finish' : 'Cancelled') : task.status === 'blocked' ? 'Blocked' : task.status === 'in_review' ? `${plural(task.acceptanceCriteria.length, '“done when” item')} to check` : task.dependsOnTaskIds.length && taskColumn(task.status) === 'waiting' ? 'Starts after an earlier task' : '';
  return (
    <div className={`swm-task${failed ? ' t-bad' : ''}`}>
      <b><span className="swm-faint">{n}.</span> {task.title}</b>
      <span className="swm-faint">{who ? who.label : 'Not handed out yet'}{words ? ` · ${words}` : ''}{done && !verdict ? ' · Done' : ''}</span>
      {verdict && (done || task.status === 'in_review') ? <span className={`swm-faint ${review === 'approved' ? 't-ok' : 't-warn'}`}>{verdict}</span> : null}
    </div>
  );
}

function CoordinatorReview({ run, state, busy, onPreviewLead, onReplaceLead }: LiveScreenProps) {
  const [agentId, choose] = useState('');
  const [preview, show] = useState<{ scope: string; fingerprint: string }>();
  const [problem, report] = useState('');
  const [loading, setLoading] = useState(false);
  const candidates = state.agents.filter(a => a.managedSessionId && a.execution === 'idle'
    && (!run.projectId || projectIdOf(state, run.projectId) === a.projectId || run.projectId === a.projectId)
    && !run.removedAgentIds?.includes(a.agentId) && !run.bindings?.some(b => b.managedSessionId === a.managedSessionId));
  const selected = candidates.find(a => a.agentId === agentId);
  const review = async () => {
    setLoading(true);
    report('');
    show(undefined);
    try { show(await onPreviewLead?.(agentId)); }
    catch (error) { report(error instanceof Error ? error.message : 'Could not review this agent.'); }
    finally { setLoading(false); }
  };
  return (
    <section className="swm-glass swm-need" aria-label="Replace the Coordinator">
      <b>Choose a replacement Coordinator</b>
      {run.status === 'running' ? <p>Pause this swarm before choosing another Coordinator.</p>
        : !run.canReassignLead ? <p>Confirm outstanding work has stopped before replacing the Coordinator.</p>
        : !candidates.length ? <p>No idle agent is available. Create a conversation in this project or wait for an agent to finish.</p>
        : <>
          <label>Existing agent <select value={agentId} disabled={loading || Boolean(busy)} onChange={e => { choose(e.target.value); show(undefined); report(''); }}>
            <option value="">Choose an agent</option>
            {candidates.map(a => <option key={a.agentId} value={a.agentId}>{a.title} · {a.provider}</option>)}
          </select></label>
          <button type="button" className="btn sm" disabled={!selected || loading || Boolean(busy)} onClick={() => void review()}>Review permissions</button>
          {problem && <p role="alert">{problem}</p>}
          {preview && selected && <>
            <p role="status">{selected.title} {preview.scope}. The rest of the team keeps its settings. This sends no message.</p>
            <button type="button" className="btn primary" disabled={Boolean(busy)} onClick={() => onReplaceLead?.(agentId, preview.fingerprint)}>Approve and replace Coordinator</button>
          </>}
        </>}
    </section>
  );
}

export function LiveScreen(p: LiveScreenProps) {
  const { run, state } = p;
  const team = teamOf(run, state);
  const items = needsYou(run, state, p.network, p.nowMs);
  const waiting = waitingSessions(items, run, state);
  const status = swarmStatus(run, state, p.network, p.nowMs);
  const where = projectName(state, run.projectId);
  const done = run.tasks.filter((t) => t.status === 'completed').length;
  const active = team.filter((m) => !m.removed);
  const working = active.filter((m) => m.running && !m.asking).length;
  const live = run.status === 'running' || run.status === 'paused';
  // a run that ended keeps the time it ended at
  const time = timeUse(run.grant, live ? p.nowMs : Date.parse(run.updatedAt) || p.nowMs);
  const custody = custodyConfirmed(run, state);
  const canStop = live || !custody.confirmed;
  const busy = Boolean(p.busy);
  const lead = team.find((m) => m.isLead);
  const activity = activityOf(run, state);
  return (
    <div className="swm-wrap wide">
      <StepHeader trail={[where ?? 'Swarm']} onCrumb={p.onHome} />
      <div className="swm-runbar">
        <h1>{run.title}</h1>
        <StatusChip kind={status.kind} label={status.label} />
        <span className="swm-grow" />
        {lead?.sessionId ? <button type="button" className="btn" onClick={() => p.onTalk(lead)}><MessageSquare size={14} aria-hidden /> Talk to the Coordinator</button> : null}
        {run.status === 'running' ? <button type="button" className="btn" disabled={busy} onClick={p.onPause}><Pause size={14} aria-hidden /> Pause</button> : null}
        {run.status === 'paused' ? <button type="button" className="btn" disabled={busy} onClick={p.onResume}><Play size={14} aria-hidden /> Resume</button> : null}
        {canStop ? <button type="button" className="btn danger" disabled={busy} onClick={p.onStopAll}><Square size={13} aria-hidden /> Stop everything</button> : null}
        {!live || status.kind === 'review' ? <button type="button" className="btn primary" onClick={p.onReview}>Review and finish</button> : null}
      </div>
      {goalOf(run.objective) ? <p className="swm-goal-line">{goalOf(run.objective)}</p> : null}
      {p.notice ? <Notice tone={p.notice.tone}>{p.notice.text}</Notice> : null}
      {p.busy ? <p className="swm-faint" role="status">{p.busy}</p> : null}
      {status.kind === 'review' ? <Notice tone="ok">Every task is finished. Stop the swarm, then review and decide what happens to the changes.</Notice> : null}
      {run.needsCoordinatorReview && p.onPreviewLead && p.onReplaceLead && (live || run.status === 'pending') ? <CoordinatorReview key={run.id} {...p} /> : null}
      <div className="swm-counters">
        <div className="swm-glass swm-counter"><span className="swm-faint">Tasks</span><b>{done} of {run.tasks.length} done</b>{run.tasks.length ? <Bar ratio={done / run.tasks.length} label="Tasks done" /> : <span className="swm-faint">The Coordinator is planning</span>}</div>
        <div className="swm-glass swm-counter"><span className="swm-faint">Agents</span><b>{active.length} · {working} working</b><span className="swm-faint">{run.grant?.maxAgents ? `Room for ${run.grant.maxAgents} in total` : ''}</span></div>
        <div className="swm-glass swm-counter"><span className="swm-faint">Time</span><b>{time ? `${minutesWords(time.usedMin)} of ${minutesWords(time.limitMin)}` : 'No limit set'}</b>{time ? <Bar ratio={time.ratio} tone={time.ratio > 0.85 ? 'warn' : 'accent'} label="Time used" /> : null}</div>
        <div className="swm-glass swm-counter"><span className="swm-faint">Usage this swarm</span><b>{usageWords(p.usage, tokenText).figure}</b><span className="swm-faint">{usageWords(p.usage, tokenText).note}</span></div>
      </div>
      <div className="swm-strip" aria-label="Agents">
        {team.map((m) => {
          const s = memberState(m, run, waiting, p.failedTurns);
          return (
            <div key={m.agentId} className={`swm-glass swm-agent${m.removed && !m.unconfirmed ? ' off' : ''}`}>
              <Mark slot={m.slot} tone={s.tone} />
              <span className="swm-agent-words"><b>{m.label}</b><span className={`swm-faint${s.tone === 'waits' ? ' t-warn' : s.tone === 'bad' ? ' t-bad' : ''}`} {...(s.why ? { title: s.why } : {})}>{s.words}</span><span className="swm-faint">{m.provider}{!m.removed && m.kind === 'existing' ? ' · your agent' : ''}</span>{m.currentPermissions && <span className="swm-faint" title={m.currentPermissions}>{m.currentPermissions}</span>}</span>
              <span className="swm-agent-acts">
                {m.sessionId ? <button type="button" className="btn sm ghost" onClick={() => p.onTalk(m)}>Open</button> : null}
                {m.unconfirmed || (!m.removed && m.running) ? <button type="button" className="btn sm" disabled={busy} aria-label={m.unconfirmed ? `Retry stopping ${m.label}` : `Stop ${m.label}`} onClick={() => p.onStopAgent(m)}>{m.unconfirmed ? 'Retry stop' : 'Stop'}</button> : null}
                {!m.removed && !m.isLead && live ? <button type="button" className="btn sm ghost" disabled={busy} title={m.kind === 'existing' ? 'Takes your agent off this swarm. The agent itself is kept.' : 'Takes it off this swarm; its conversation and copy are kept.'} onClick={() => p.onRemoveAgent(m)}>Remove</button> : null}
              </span>
            </div>
          );
        })}
      </div>
      <div className="swm-live-grid">
        <section className="swm-board" aria-label="Tasks">
          {TASK_COLUMNS.map((c) => {
            const tasks = run.tasks.filter((t) => taskColumn(t.status) === c.id);
            return (
              <div key={c.id} className={`swm-glass swm-col c-${c.id}`}>
                <h2>{c.label} · {tasks.length}</h2>
                {tasks.length ? tasks.map((t) => {
                  const r = latestReview(state, t.id);
                  return <TaskCard key={t.id} task={t} n={run.tasks.indexOf(t) + 1} who={memberOfTask(team, t)} review={r?.verdict} reviewer={r ? team.find((m) => m.agentId === r.reviewerAgentId)?.label : undefined} />;
                }) : <p className="swm-faint">Nothing here</p>}
              </div>
            );
          })}
        </section>
        <aside className="swm-side swm-live-side">
          <section className={`swm-glass swm-needs${items.length ? ' has' : ''}`} aria-label="Needs you">
            <h2>Needs you · {items.length}</h2>
            {items.length ? items.map((i) => <NeedsCard key={i.id} item={i} busy={busy} issuesEnabled={p.issuesEnabled} actions={p.needs} />) : <p className="swm-faint">Nothing waits on you. Questions, approvals and problems the reviewer finds show up here.</p>}
          </section>
          <section className="swm-glass swm-activity" aria-label="What happened">
            <h2>What happened</h2>
            <ol>
              {activity.map((a, i) => (
                <li key={i}><time className="swm-faint">{new Date(a.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time> {a.text}</li>
              ))}
            </ol>
          </section>
        </aside>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ review and finish */

export interface TaskChange {
  readonly task: SwarmTaskView;
  readonly who?: TeamMember;
  readonly files?: number;
  readonly filesNote?: string;
  readonly verdict?: string;
}

export interface ReviewScreenProps {
  readonly run: SwarmRunView;
  readonly state: SwarmState;
  readonly writeUp?: { readonly text?: string; readonly note?: string };
  readonly changes: readonly TaskChange[];
  readonly nowMs: number;
  readonly busy?: string;
  readonly notice?: { readonly tone: 'ok' | 'bad' | 'warn'; readonly text: string };
  readonly issuesEnabled: boolean;
  readonly onHome: () => void;
  readonly onBackToLive: () => void;
  readonly onStopAll: () => void;
  readonly onSeeChanges: (m: TeamMember) => void;
  readonly onLaterIssue: (findingId: string) => void;
  readonly onLaterFix: (findingId: string) => void;
  readonly onKeepAside: () => void;
  /** What the new agents' copies would bring in, merged together; undefined while it is read. */
  readonly landing?: SwarmLanding;
  readonly landingNote?: string;
  /** The person's press, after they confirm on the screen: writes the combined changes into the project folder. */
  readonly onPutIntoMain: () => void;
  /** The person's press, after they confirm: pushes a branch named for the swarm and opens a pull request. */
  readonly onOpenPullRequest: () => void;
  /** The pull request this screen opened, to show its address. */
  readonly pullRequestUrl?: string;
  /** `ask`: what the person wants changed, carried to the next swarm's goal box; nothing starts until its Start */
  readonly onAnotherRound: (ask: string) => void;
  readonly onSaveRecipe: () => void;
}

function durationWords(run: SwarmRunView): string {
  const ms = Date.parse(run.updatedAt) - Date.parse(run.createdAt);
  return Number.isFinite(ms) && ms > 0 ? minutesWords(ms / 60_000) : '';
}

export function ReviewScreen(p: ReviewScreenProps) {
  const { run, state } = p;
  const team = teamOf(run, state);
  const where = projectName(state, run.projectId);
  const custody = custodyConfirmed(run, state);
  const done = run.tasks.filter((t) => t.status === 'completed').length;
  const [ask, setAsk] = useState('');
  const busy = Boolean(p.busy);
  const finished = run.status === 'completed' || run.status === 'cancelled' || run.status === 'failed';
  const taskIds = new Set(run.tasks.map((t) => t.id));
  const later = state.reviews.filter((r) => r.taskId && taskIds.has(r.taskId)).flatMap((r) => r.findings.filter((f) => f.status === 'open' && f.severity !== 'blocking_defect').map((f) => ({ f, task: run.tasks.find((t) => t.id === r.taskId) })));
  const branches = [...new Set(team.flatMap((m) => (m.branch && !m.removed ? [m.branch] : [])))];
  const dur = durationWords(run);
  const [confirm, setConfirm] = useState<'main' | 'pr'>();
  const land = p.landing;
  // the lead choice (Nebula's review, 2026-12-10): Keep aside while the swarm runs; once it has ended, Put it into main
  // when that can be done, and no lead at all otherwise (a disabled primary reads as the way forward)
  const putInLead = finished && Boolean(land?.putIn.ok);
  const landed = land?.files.filter((f) => f.outcome !== 'unchanged') ?? [];
  const intoBranch = land?.folder?.branch ?? land?.baseBranch ?? run.baseBranch;
  return (
    <div className="swm-wrap">
      <StepHeader trail={[where ?? 'Swarm', run.title]} onCrumb={p.onHome} />
      <div className="swm-review-head">
        <div>
          <h1>{run.status === 'completed' ? `${run.title} is ready for you` : run.status === 'running' || run.status === 'paused' ? `${run.title} is still running` : `${run.title} stopped`}</h1>
          <p className="swm-muted">{done} of {plural(run.tasks.length, 'task')} done{dur ? ` in ${dur}` : ''} · {plural(team.filter((m) => !m.removed).length, 'agent')}</p>
        </div>
        <span className="swm-grow" />
        {custody.confirmed ? <span className="badge ok swm-custody"><CheckCircle2 size={13} aria-hidden /> Every agent has stopped</span> : null}
        {!finished ? <button type="button" className="btn" onClick={p.onBackToLive}>Back to watching</button> : null}
      </div>
      {!custody.confirmed ? (
        <div className="swm-notice t-warn swm-custody-warn" role="alert">
          <span>{custody.reason}</span>
          <button type="button" className="btn sm danger" disabled={busy} onClick={p.onStopAll}><Square size={12} aria-hidden /> Stop everything</button>
        </div>
      ) : null}
      {p.notice ? <Notice tone={p.notice.tone}>{p.notice.text}</Notice> : null}
      {p.busy ? <p className="swm-faint" role="status">{p.busy}</p> : null}
      <div className="swm-split">
        <section className="swm-main" aria-label="What was done">
          <div className="swm-glass swm-writeup">
            <h2>From the Coordinator</h2>
            {p.writeUp?.text ? <ReplyMarkdown className="swm-writeup-text" text={p.writeUp.text} /> : <p className="swm-faint">{p.writeUp?.note ?? 'Reading the Coordinator’s last message…'}</p>}
          </div>
          <div className="swm-glass swm-changes">
            <h2>What changed, by task</h2>
            {p.changes.length ? p.changes.map((c) => (
              <div key={c.task.id} className="swm-change">
                <span className="swm-change-name"><b>{c.task.title}</b><span className="swm-faint">{c.who?.label ?? 'Not handed out'}{c.files !== undefined ? ` · its copy: ${plural(c.files, 'changed file')}` : c.filesNote ? ` · ${c.filesNote}` : ''}</span></span>
                <span className={`swm-verdict${c.verdict === 'approved' ? ' t-ok' : c.verdict ? ' t-warn' : ''}`}>{c.verdict ? VERDICT_WORDS[c.verdict] ?? c.verdict : c.task.status === 'completed' ? 'Done, no review recorded' : c.task.status === 'failed' ? 'Could not finish' : 'Not finished'}</span>
                {c.who?.sessionId ? <button type="button" className="btn sm ghost" onClick={() => p.onSeeChanges(c.who!)}>See changes</button> : <span />}
              </div>
            )) : <p className="swm-faint">The swarm made no tasks.</p>}
            <p className="swm-faint">File counts are what each agent’s copy holds now, across all its tasks, not yet put anywhere.</p>
          </div>
          <div className="swm-glass swm-combined" aria-label="Combined changes">
            <h2>All the changes together</h2>
            {!land ? <p className="swm-faint">{p.landingNote ?? 'Combining the agents’ copies…'}</p> : (
              <>
                <p className="swm-muted">{landed.length ? `${plural(new Set(landed.map((f) => f.path)).size, 'file')} from ${plural(new Set(landed.map((f) => f.who)).size, 'agent')}, merged together${intoBranch ? ` onto ${intoBranch}` : ''}.` : 'No changes left to bring in.'}{land.conflicts.length ? ` ${plural(land.conflicts.length, 'file')} can’t be combined yet.` : ''}</p>
                {landed.length ? (
                  <ul className="swm-combined-list">
                    {landed.slice(0, 14).map((f) => (
                      <li key={`${f.who}:${f.path}`}><code>{f.path}</code><span className="swm-faint">{f.who}{f.status === 'added' ? ' · new' : f.status === 'deleted' ? ' · removed' : ''}{f.outcome === 'merged' ? ' · merged with another change' : ''}{f.adds !== undefined ? ` · +${f.adds} −${f.dels ?? 0}` : ''}</span></li>
                    ))}
                    {landed.length > 14 ? <li className="swm-faint">and {landed.length - 14} more</li> : null}
                  </ul>
                ) : null}
                {land.conflicts.map((c) => (
                  <p key={`${c.who}:${c.path}`} className="swm-combined-conflict t-warn"><code>{c.path}</code> {c.with.length ? `${[...c.with, c.who].join(' and ')} changed the same lines.` : `the project folder changed the same lines since ${c.who} started.`} Settle it in {c.with.length ? 'one agent’s copy' : `the folder or ${c.who}’s copy`}, then look again.</p>
                ))}
                {land.leftOut.length ? <p className="swm-faint">Never brought in: {land.leftOut.slice(0, 4).map((x) => `${x.path || x.who} (${x.why})`).join('; ')}{land.leftOut.length > 4 ? ` and ${land.leftOut.length - 4} more` : ''}.</p> : null}
                {land.outside.map((o) => <p key={o.who} className="swm-faint">{o.who}: {o.why}</p>)}
              </>
            )}
          </div>
          {later.length ? (
            <div className="swm-glass swm-later">
              <h2>Left for later</h2>
              {later.map(({ f, task }) => (
                <div key={f.id} className="swm-later-row">
                  <span>{f.summary}<span className="swm-faint">{task ? ` · from “${task.title}”` : ''}</span></span>
                  <span className="swm-row-acts">
                    {p.issuesEnabled ? <button type="button" className="btn sm" disabled={busy} onClick={() => p.onLaterIssue(f.id)}>Make it an issue</button> : null}
                    <button type="button" className="btn sm ghost" disabled={busy || !(task && workerOf(task))} onClick={() => p.onLaterFix(f.id)}>Fix it now</button>
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </section>
        <aside className="swm-side swm-finish">
          <div className="swm-glass swm-decide">
            <h2>What should happen to it?</h2>
            {confirm === 'main' && land?.putIn.ok ? (
              <div className="swm-confirm" role="group" aria-label="Confirm putting it into main">
                <p>Write {plural(new Set(landed.map((f) => f.path)).size, 'file')} into the project folder{land.folder?.branch ? ` on ${land.folder.branch}` : ''}? Nothing is staged or committed: you commit it as you like. Your own edits in those files are kept, merged three ways.</p>
                <span className="swm-row-acts">
                  <button type="button" className="btn sm primary" disabled={busy} onClick={() => { setConfirm(undefined); p.onPutIntoMain(); }}>Put them in</button>
                  <button type="button" className="btn sm ghost" onClick={() => setConfirm(undefined)}>Cancel</button>
                </span>
              </div>
            ) : (
              <button type="button" className={`btn${putInLead ? ' primary' : ''} swm-choice`} disabled={busy || !land?.putIn.ok} title={land?.putIn.why} onClick={() => setConfirm('main')}>
                <b>Put it into main</b><span {...(land?.putIn.ok ? {} : { className: 'swm-faint' })}>{!land ? 'Combining the copies…' : land.putIn.ok ? `Into the project folder${land.folder?.branch ? ` on ${land.folder.branch}` : ''}; you commit it` : land.putIn.why}</span>
              </button>
            )}
            {confirm === 'pr' && land?.pullRequest.ok ? (
              <div className="swm-confirm" role="group" aria-label="Confirm opening a pull request">
                <p>Push a branch named for this swarm to {land.pullRequest.remote} and open a pull request into {land.pullRequest.base}, with the Coordinator’s write-up as its description? Your project folder is not touched.</p>
                <span className="swm-row-acts">
                  <button type="button" className="btn sm primary" disabled={busy} onClick={() => { setConfirm(undefined); p.onOpenPullRequest(); }}>Push and open it</button>
                  <button type="button" className="btn sm ghost" onClick={() => setConfirm(undefined)}>Cancel</button>
                </span>
              </div>
            ) : (
              <button type="button" className="btn swm-choice" disabled={busy || !land?.pullRequest.ok} title={land?.pullRequest.why} onClick={() => setConfirm('pr')}>
                <b>Open a pull request instead</b><span {...(land?.pullRequest.ok ? {} : { className: 'swm-faint' })}>{!land ? 'Combining the copies…' : land.pullRequest.ok ? `Pushes a swarm branch to ${land.pullRequest.remote}, into ${land.pullRequest.base}` : land.pullRequest.why}</span>
              </button>
            )}
            {p.pullRequestUrl ? <p className="swm-faint">Pull request: <code className="swm-pr-url">{p.pullRequestUrl}</code></p> : null}
            <button type="button" className={`btn${finished ? '' : ' primary'} swm-choice`} disabled={busy || finished} onClick={p.onKeepAside}>
              <b>Keep it aside, decide later</b><span>{finished ? 'Kept aside: the swarm has ended' : 'Ends the swarm and stops every agent; every copy stays as it is'}</span>
            </button>
            {branches.length ? <p className="swm-faint">The work is on {branches.length === 1 ? 'branch' : 'branches'} {branches.join(', ')}. Bring {branches.length === 1 ? 'it' : 'them'} in with git, or with Changes in each agent’s conversation, when you’re ready. Nothing is deleted.</p> : <p className="swm-faint">Nothing is deleted; each agent’s copy stays until you remove it.</p>}
          </div>
          <div className="swm-glass swm-again">
            <h2>Another round?</h2>
            <textarea className="input swm-again-ask" rows={3} maxLength={GOAL_MAX} aria-label="What should change in another round" placeholder="Ask for changes, e.g. “Add rumble when a menu opens.”" value={ask} onChange={(e) => setAsk(e.target.value)} />
            <button type="button" className="btn" disabled={busy} onClick={() => p.onAnotherRound(ask.trim())}>Send to the same team</button>
            <p className="swm-faint">Sets up a new swarm with these same agents attached and your ask as its goal. You check the team and rules, and nothing starts until you click Start.</p>
            <h2>Keep this team</h2>
            <p className="swm-faint">Save the {plural(team.filter((m) => !m.removed).length, 'agent')}’ runtimes, their roles and these ground rules as a recipe for next time.</p>
            <button type="button" className="btn" disabled={busy} onClick={p.onSaveRecipe}>Save as recipe</button>
          </div>
        </aside>
      </div>
    </div>
  );
}
