import { useId, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { ROOM_LIMITS, TASK_PRIORITIES, TASK_REVIEWS, TASK_STATUSES, type RoomTaskView, type TaskOwner, type TaskPriority, type TaskReview, type TaskStatus } from '@shared/collab/room';
import { Modal } from '../../components/ui';
import { newRequestKey } from '../api';
import { StateTag } from '../ProjectsView';
import { roomApi, type TaskFields, type TaskWritten, type TasksPage } from './api';
import { refreshRoom } from './data';
import { runChange } from './flows';
import {
  TASK_PRIORITY_WORDS, TASK_REVIEW_WORDS, TASK_STATUS_TONE, TASK_STATUS_WORDS, WRITTEN_WORDS, agentId, claimable, mayManageTasks, mayReview, ownerWords, ownsTask, personLabel, timeWords,
  type ChangeState, type RoomProblem, type ScopeChoice,
} from './model';
import { ChangeLine, TextBody, onRowsKeyDown } from './parts';
import type { RoomCtx } from './RoomTab';

/**
 * The room's tasks (package 3E): the list with its status filter, one task with what this person may do to it, and the
 * new-task and edit dialogs. Every change names the revision it was made against; one made against an older revision is
 * refused by the host and the task is shown as it is now, with the person's change to make again.
 */

type Filter = 'all' | TaskStatus;

export function TaskList({ ctx, page, selected, onSelect, onNew }: { ctx: RoomCtx; page: TasksPage; selected: string | null; onSelect: (taskId: string) => void; onNew: () => void }) {
  const [filter, setFilter] = useState<Filter>('all');
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: page.tasks.length };
    for (const t of page.tasks) c[t.status] = (c[t.status] ?? 0) + 1;
    return c;
  }, [page]);
  const shown = filter === 'all' ? page.tasks : page.tasks.filter((t) => t.status === filter);
  const canManage = mayManageTasks(ctx.role);
  return <section className="rm-list-view" aria-label="Tasks">
    <header className="rm-conv-head">
      <h4>Tasks</h4>
      <span className="grow" />
      {canManage ? <button className="btn sm primary" onClick={onNew}><Plus size={12} aria-hidden /> New task…</button> : null}
    </header>
    <div className="seg small rm-filter" role="radiogroup" aria-label="Show tasks">
      {(['all', ...TASK_STATUSES] as const).map((f) => <button key={f} type="button" role="radio" aria-checked={filter === f} aria-pressed={filter === f} onClick={() => setFilter(f)}>{`${f === 'all' ? 'All' : TASK_STATUS_WORDS[f]} · ${counts[f] ?? 0}`}</button>)}
    </div>
    <div className="rm-scroll">
      {shown.length ? <ul className="rm-rows" onKeyDown={onRowsKeyDown} aria-label={filter === 'all' ? 'All tasks' : `${TASK_STATUS_WORDS[filter]} tasks`}>
        {shown.map((t) => <li key={t.taskId}>
          <button data-row className={`rm-row${t.taskId === selected ? ' on' : ''}`} aria-current={t.taskId === selected ? 'true' : undefined} onClick={() => onSelect(t.taskId)}>
            <span className="rm-row-head"><b>{t.title}</b><span className="grow" /><StateTag tone={TASK_STATUS_TONE[t.status]} label={TASK_STATUS_WORDS[t.status]} /></span>
            <span className="rm-row-meta">
              <span>{`Priority: ${TASK_PRIORITY_WORDS[t.priority]}`}</span>
              <span>{`Owner: ${ownerWords(ctx.dir, t.owner)}`}</span>
              {t.review !== 'none' ? <span>{TASK_REVIEW_WORDS[t.review]}</span> : null}
              {t.criteria.length ? <span>{`${t.criteria.length} acceptance criteri${t.criteria.length === 1 ? 'on' : 'a'}`}</span> : null}
            </span>
          </button>
        </li>)}
      </ul> : <div className="rm-empty"><b>{page.tasks.length ? 'No tasks with this status' : 'No tasks yet'}</b>
        <p className="faint">{page.tasks.length ? 'Choose another status above.' : canManage ? 'A task says what needs doing, who owns it and when it is done. Everyone the task’s scope includes sees it.' : 'Tasks the project’s members make show here.'}</p>
        {!page.tasks.length && canManage ? <div className="tl-row"><button className="btn sm" onClick={onNew}><Plus size={12} aria-hidden /> New task…</button></div> : null}
      </div>}
    </div>
  </section>;
}

/** The person's own agents (offered to the project), for claiming a task for one of them. */
const myAgents = (ctx: RoomCtx) => [...ctx.dir.agents.values()].filter((a) => a.ref && a.ref.personId === ctx.dir.me);

export function TaskDetail({ ctx, task, tasks, onClose }: { ctx: RoomCtx; task: RoomTaskView; tasks: readonly RoomTaskView[]; onClose: () => void }) {
  const uid = useId();
  const [current, setCurrent] = useState<RoomTaskView | null>(null);
  const [conflict, setConflict] = useState(false);
  const [change, setChange] = useState<ChangeState | null>(null);
  const [again, setAgain] = useState<(() => void) | null>(null);
  const [editing, setEditing] = useState(false);
  // a conflict's answer is the task as it is now: shown until the list holds that revision or a later one
  const t = current && current.taskId === task.taskId && current.revision > task.revision ? current : task;
  const [status, setStatus] = useState<TaskStatus>(t.status);
  const [priority, setPriority] = useState<TaskPriority>(t.priority);
  const [review, setReview] = useState<TaskReview>(t.review);
  const ownerKey = (o: TaskOwner | null) => (!o ? '' : o.kind === 'person' ? `p:${o.personId}` : `a:${agentId(o.agent)}`);
  const [owner, setOwner] = useState(ownerKey(t.owner));
  const [claimFor, setClaimFor] = useState('');
  // the choices follow the task when another revision of it arrives (state adjusted while rendering, as React describes)
  const [seen, setSeen] = useState(t.revision);
  if (seen !== t.revision) { setSeen(t.revision); setStatus(t.status); setPriority(t.priority); setReview(t.review); setOwner(ownerKey(t.owner)); }

  const canManage = mayManageTasks(ctx.role), canReview = mayReview(ctx.role), mine = ownsTask(t, ctx.dir.me), agents = myAgents(ctx);
  const busy = change?.step === 'sending';
  const act = (what: string, work: (key: string) => Promise<TaskWritten>) => {
    const key = newRequestKey();
    const go = async () => {
      setAgain(null); setConflict(false);
      const r = await runChange(what, () => work(key), setChange);
      if (r.ok && r.answer.current) setCurrent(r.answer.current);
      if (!r.ok && r.problem.kind === 'conflict' && isTask(r.problem.current)) { setCurrent(r.problem.current); setConflict(true); }
      if (!r.ok && (r.problem.kind === 'disconnected' || r.problem.kind === 'failed')) setAgain(() => () => void go());
      refreshRoom(ctx.projectId, { tasks: true });
    };
    void go();
  };
  const ownerOf = (k: string): TaskOwner | null => {
    if (k.startsWith('p:')) return { kind: 'person', personId: k.slice(2) };
    if (k.startsWith('a:')) { const a = ctx.dir.agents.get(k.slice(2)); return a?.ref ? { kind: 'agent', agent: a.ref } : null; }
    return null;
  };
  const deps = t.dependsOn.map((id) => tasks.find((x) => x.taskId === id)?.title ?? 'A task you cannot see here');
  const created = t.createdBy.agent ? `${ctx.dir.agents.get(agentId(t.createdBy.agent))?.label ?? 'An agent'} (${personLabel(ctx.dir, t.createdBy.personId)}’s agent)` : personLabel(ctx.dir, t.createdBy.personId);

  return <section className="rm-detail" aria-labelledby={`${uid}-title`}>
    <header className="rm-conv-head">
      <h4 id={`${uid}-title`} tabIndex={-1}>Task</h4>
      <span className="grow" />
      <button className="btn sm ghost" onClick={onClose}>Close</button>
    </header>
    <div className="rm-scroll rm-detail-body">
      <h3 className="rm-detail-title">{t.title}</h3>
      <p className="rm-detail-tags"><StateTag tone={TASK_STATUS_TONE[t.status]} label={TASK_STATUS_WORDS[t.status]} /><span>{`Priority: ${TASK_PRIORITY_WORDS[t.priority]}`}</span><span>{TASK_REVIEW_WORDS[t.review]}</span></p>
      {conflict ? <p className="rm-note stale" role="status">It changed since you read it: this is the task as it is now. Make your change again if it still applies.</p> : null}
      <dl className="sy-dl">
        <dt>Owner</dt><dd>{ownerWords(ctx.dir, t.owner)}</dd>
        <dt>Made by</dt><dd>{`${created}, ${timeWords(t.at)}`}</dd>
        <dt>Changed</dt><dd>{timeWords(t.updatedAt)}</dd>
        {deps.length ? <><dt>Waits on</dt><dd>{deps.join(' · ')}</dd></> : null}
      </dl>
      {t.body ? <div className="rm-detail-text"><TextBody text={t.body} /></div> : <p className="faint">No description.</p>}
      {t.criteria.length ? <><h5>Done when</h5><ul className="rm-criteria">{t.criteria.map((c, i) => <li key={i}><TextBody text={c} /></li>)}</ul></> : null}

      {canManage || canReview ? <div className="rm-actions" aria-label="Change this task">
        {canManage ? <>
          <div className="rm-act"><label className="label" htmlFor={`${uid}-status`}>Status</label><select id={`${uid}-status`} className="input" value={status} onChange={(e) => setStatus(e.target.value as TaskStatus)}>{TASK_STATUSES.map((s) => <option key={s} value={s}>{TASK_STATUS_WORDS[s]}</option>)}</select>
            <button className="btn sm" disabled={busy || status === t.status} onClick={() => act('Status', (key) => roomApi.updateTask(ctx.projectId, t.taskId, t.revision, { status }, key))}>Set status</button></div>
          <div className="rm-act"><label className="label" htmlFor={`${uid}-prio`}>Priority</label><select id={`${uid}-prio`} className="input" value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)}>{TASK_PRIORITIES.map((p) => <option key={p} value={p}>{TASK_PRIORITY_WORDS[p]}</option>)}</select>
            <button className="btn sm" disabled={busy || priority === t.priority} onClick={() => act('Priority', (key) => roomApi.updateTask(ctx.projectId, t.taskId, t.revision, { priority }, key))}>Set priority</button></div>
          <div className="rm-act"><label className="label" htmlFor={`${uid}-owner`}>Owner</label><select id={`${uid}-owner`} className="input" value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">No one</option>
            {[...ctx.dir.people.values()].map((p) => <option key={p.id} value={`p:${p.id}`}>{`${p.label}${p.you ? ' (you)' : ''} · ${p.short}`}</option>)}
            {[...ctx.dir.agents.values()].map((a) => <option key={a.id} value={`a:${a.id}`}>{`${a.label}, ${a.ownerLabel}’s agent`}</option>)}
          </select>
            <button className="btn sm" disabled={busy || owner === ownerKey(t.owner)} onClick={() => act('Owner', (key) => roomApi.assignTask(ctx.projectId, t.taskId, t.revision, ownerOf(owner), key))}>Assign</button></div>
        </> : null}
        {canReview ? <div className="rm-act"><label className="label" htmlFor={`${uid}-review`}>Review</label><select id={`${uid}-review`} className="input" value={review} onChange={(e) => setReview(e.target.value as TaskReview)}>{TASK_REVIEWS.map((r) => <option key={r} value={r}>{TASK_REVIEW_WORDS[r]}</option>)}</select>
          <button className="btn sm" disabled={busy || review === t.review} onClick={() => act('Review', (key) => roomApi.reviewTask(ctx.projectId, t.taskId, t.revision, review, key))}>Set review</button></div> : null}
        {canManage ? <div className="tl-row rm-act-row">
          {claimable(t) ? <>
            {agents.length ? <><label className="sr-only" htmlFor={`${uid}-claim`}>Claim for</label><select id={`${uid}-claim`} className="input rm-claim-for" value={claimFor} onChange={(e) => setClaimFor(e.target.value)}>
              <option value="">For you</option>
              {agents.map((a) => <option key={a.id} value={a.id}>{`For ${a.label}, your agent`}</option>)}
            </select></> : null}
            <button className="btn sm primary" disabled={busy} onClick={() => act('Claim', (key) => roomApi.claimTask(ctx.projectId, t.taskId, t.revision, claimFor ? ctx.dir.agents.get(claimFor)?.ref ?? null : null, key))}>Claim it</button>
          </> : null}
          {mine ? <button className="btn sm" disabled={busy} onClick={() => act('Release', (key) => roomApi.releaseTask(ctx.projectId, t.taskId, t.revision, key))}>Release it</button> : null}
          <button className="btn sm ghost" disabled={busy} onClick={() => setEditing(true)}>Edit…</button>
        </div> : null}
        <ChangeLine state={change} onDismiss={() => { setChange(null); setAgain(null); }} />
        {again ? <div className="tl-row"><button className="btn sm" onClick={again}>Try again</button></div> : null}
      </div> : <p className="faint tiny">Your role reads tasks. It does not change them.</p>}
    </div>
    {editing ? <TaskDialog ctx={ctx} task={t} onClose={() => setEditing(false)} onDone={() => setEditing(false)} /> : null}
  </section>;
}

function isTask(v: unknown): v is RoomTaskView {
  return !!v && typeof v === 'object' && typeof (v as RoomTaskView).taskId === 'string' && typeof (v as RoomTaskView).revision === 'number';
}

/** A new task, or an existing task's title, description and criteria. One request key per dialog: Create again after a lost answer makes one task. */
export function TaskDialog({ ctx, task, scopes, onClose, onDone }: { ctx: RoomCtx; task?: RoomTaskView; scopes?: ScopeChoice[]; onClose: () => void; onDone: (taskId: string | null) => void }) {
  const uid = useId();
  const key = useRef(newRequestKey());
  const [title, setTitle] = useState(task?.title ?? '');
  const [body, setBody] = useState(task?.body ?? '');
  const [criteria, setCriteria] = useState((task?.criteria ?? []).join('\n'));
  const [priority, setPriority] = useState<TaskPriority>(task?.priority ?? 'normal');
  const [scopeId, setScope] = useState(scopes?.[0]?.scopeId ?? 'project');
  const [mineToo, setMine] = useState(false);
  const [change, setChange] = useState<ChangeState | null>(null);
  const [problem, setProblem] = useState<RoomProblem | null>(null);
  const lines = criteria.split('\n').map((l) => l.trim()).filter(Boolean);
  const tooMany = lines.length > ROOM_LIMITS.criteria || lines.some((l) => l.length > ROOM_LIMITS.criterionChars);
  const ok = title.trim().length > 0 && title.length <= ROOM_LIMITS.titleChars && body.length <= ROOM_LIMITS.taskBodyChars && !tooMany;
  const busy = change?.step === 'sending';
  const done = change?.step === 'answered' && change.durability !== 'accepted';
  const submit = async () => {
    if (!ok || busy) return;
    setProblem(null);
    if (task) {
      const set: TaskFields = {};
      if (title.trim() !== task.title) set.title = title.trim();
      if (body !== task.body) set.body = body;
      if (lines.join('\n') !== task.criteria.join('\n')) set.criteria = lines;
      if (!Object.keys(set).length) return onDone(task.taskId);
      const r = await runChange('Edit', () => roomApi.updateTask(ctx.projectId, task.taskId, task.revision, set, key.current), setChange);
      refreshRoom(ctx.projectId, { tasks: true });
      if (r.ok) { if (r.answer.durability === 'accepted') onDone(task.taskId); } else setProblem(r.problem);
      return;
    }
    const owner: TaskOwner | null = mineToo && ctx.dir.me ? { kind: 'person', personId: ctx.dir.me } : null;
    const r = await runChange('New task', () => roomApi.createTask(ctx.projectId, { scopeId, title: title.trim(), body, status: 'open', priority, owner, dependsOn: [], criteria: lines, links: [], requestKey: key.current }), setChange);
    refreshRoom(ctx.projectId, { tasks: true });
    if (r.ok) { if (r.answer.durability === 'accepted') onDone(r.answer.taskId); } else setProblem(r.problem);
  };
  return <Modal title={task ? 'Edit the task' : 'New task'} onClose={onClose} footer={<>
    <span className="grow" />
    <button className="btn ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>
    {done ? null : <button className="btn primary" disabled={!ok || busy} onClick={() => void submit()}>{busy ? 'Sending…' : task ? 'Send the change' : 'Create the task'}</button>}
  </>}>
    <form className="shp-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="field"><label className="label" htmlFor={`${uid}-t`}>Title</label><input id={`${uid}-t`} className="input" value={title} maxLength={ROOM_LIMITS.titleChars} onChange={(e) => setTitle(e.target.value)} /></div>
      <div className="field"><label className="label" htmlFor={`${uid}-b`}>Description</label><textarea id={`${uid}-b`} className="textarea" rows={4} value={body} onChange={(e) => setBody(e.target.value)} /></div>
      <div className="field"><label className="label" htmlFor={`${uid}-c`}>Done when (one per line)</label><textarea id={`${uid}-c`} className="textarea" rows={3} value={criteria} onChange={(e) => setCriteria(e.target.value)} aria-describedby={`${uid}-c-note`} />
        <p id={`${uid}-c-note`} className={`tiny ${tooMany ? 'sy-warn' : 'faint'}`}>{`At most ${ROOM_LIMITS.criteria} lines of ${ROOM_LIMITS.criterionChars} characters.`}</p></div>
      {task ? null : <>
        <div className="field"><label className="label" htmlFor={`${uid}-p`}>Priority</label><select id={`${uid}-p`} className="input" value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)}>{TASK_PRIORITIES.map((p) => <option key={p} value={p}>{TASK_PRIORITY_WORDS[p]}</option>)}</select></div>
        {scopes && scopes.length > 1 ? <div className="field"><label className="label" htmlFor={`${uid}-s`}>Who sees it</label><select id={`${uid}-s`} className="input" value={scopeId} onChange={(e) => setScope(e.target.value)}>{scopes.map((s) => <option key={s.scopeId} value={s.scopeId}>{s.label}</option>)}</select></div> : null}
        <label className="shp-choice"><input type="checkbox" checked={mineToo} onChange={(e) => setMine(e.target.checked)} /><span>I own it</span></label>
      </>}
      <button type="submit" hidden aria-hidden tabIndex={-1} />
    </form>
    {problem ? <p className="rm-note bad" role="alert">{problem.message}{problem.next ? ` ${problem.next}` : ''}</p> : null}
    {change && change.step === 'answered' ? <p className="faint" role="status">{`${WRITTEN_WORDS[change.durability].label}.${change.durability !== 'accepted' ? ' It shows in the list once the host accepts it.' : ''}`}</p> : change?.step === 'sending' ? <p className="faint" role="status">Sending…</p> : null}
  </Modal>;
}
