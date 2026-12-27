import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { CircleAlert, Hash, Lock, Plus, WifiOff } from 'lucide-react';
import type { Role } from '@shared/collab/access';
import { MAIN_CONVERSATION, type RoomDecisionView, type RoomPresenceView, type RoomSettings, type RoomTaskView } from '@shared/collab/room';
import { COLLAB_LIMITS } from '@shared/collab/limits';
import { Modal } from '../../components/ui';
import { useShared } from '../../queries/shared';
import { useApp } from '../../store';
import { newRequestKey } from '../api';
import { StateTag } from '../ProjectsView';
import { shortId } from '../words';
import type { ProjectTabProps } from '../project/tabs';
import { roomApi, type RoomConversationsAnswer } from './api';
import { conversationsQuery, decisionsQuery, presenceQuery, refreshRoom, tasksQuery } from './data';
import { runChange } from './flows';
import { DecisionDetail, DecisionList, ProposeDialog } from './Decisions';
import { ConversationView, ThreadView } from './Messages';
import { HISTORY_PARTIAL, PRESENCE_STATE_WORDS, TASK_STATUS_TONE, TASK_STATUS_WORDS, directory, hereNow, ownerWords, personLabel, mayDiscuss, scopeChoices, type ChangeState, type RoomProblem, type ScopeChoice } from './model';
import { ChangeLine, ProblemNote, ReadView, WhoName, onRowsKeyDown } from './parts';
import { TaskDetail, TaskDialog, TaskList } from './Tasks';

/**
 * The shared project's Room tab (package 3E, feature F03): conversations, messages and threads, who is here, tasks and
 * decisions, over 3B's routes. Three columns where the panel is wide (the room's parts, the open conversation or list,
 * and the thread or the open task or decision beside it), two at medium widths and one in a narrow panel. Every read has
 * its loading, empty, refused, disconnected and retry states; every change says sending, then what the route answered.
 */

export interface RoomCtx {
  projectId: string;
  visible: boolean;
  dir: ReturnType<typeof directory>;
  role: Role | null;
  canDiscuss: boolean;
  settings: RoomSettings | undefined;
  history: 'complete' | 'partial';
  confirm: (q: { title: string; message: string; confirmLabel: string; danger?: boolean }) => Promise<boolean>;
}

type Sub = 'conversations' | 'tasks' | 'decisions';

/** Not connected to the host now (a replica between connections): what the person does waits on this PC. */
export function offlineWords(p: ProjectTabProps['detail'] | ProjectTabProps['summary']): string | null {
  if (!p || p.role === 'host' || p.ended) return null;
  if (p.state === 'connected' || p.state === 'synchronising') return null;
  return 'Not connected to the host now: the room shows what this PC holds, and what you post or change waits here and is sent when it reconnects.';
}

export function RoomTab({ projectId, detail, summary, visible }: ProjectTabProps) {
  const ask = useApp((s) => s.ask);
  const root = useRef<HTMLDivElement>(null);
  const convQ = conversationsQuery(projectId), presQ = presenceQuery(projectId), taskQ = tasksQuery(projectId), decQ = decisionsQuery(projectId);
  const conv = useShared(convQ, visible).data;
  const pres = useShared(presQ, visible).data;
  const [sub, setSub] = useState<Sub>('conversations');
  // tasks and decisions are read while the room is shown: their list, or the glance beside a conversation on a wide panel
  const tasks = useShared(taskQ, visible).data;
  const decisions = useShared(decQ, visible).data;
  const [conversationId, setConversation] = useState<string>(MAIN_CONVERSATION);
  const [threadId, setThread] = useState<string | null>(null);
  const [taskId, setTask] = useState<string | null>(null);
  const [decisionId, setDecision] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'conversation' | 'task' | 'decision' | null>(null);
  const p = detail ?? summary;
  const role = p?.memberRole ?? null;
  const dir = useMemo(() => directory(detail?.people, pres?.value), [detail?.people, pres?.value]);
  const answer = conv?.value;
  const ctx: RoomCtx = useMemo(() => ({
    projectId, visible, dir, role, canDiscuss: mayDiscuss(role), settings: answer?.settings, history: answer?.history ?? 'complete',
    confirm: async (q) => (await ask({ ...q, doc: root.current?.ownerDocument ?? document })).ok,
  }), [projectId, visible, dir, role, answer?.settings, answer?.history, ask]);
  const scopes = useMemo(() => scopeChoices(answer?.conversations ?? []), [answer?.conversations]);
  const current = answer?.conversations.find((c) => c.conversationId === conversationId) ?? answer?.conversations.find((c) => c.conversationId === MAIN_CONVERSATION) ?? answer?.conversations[0];
  useEffect(() => { setThread(null); }, [conversationId]);

  // this device's presence while the room is on screen: here when shown, away when hidden (the session layer expires it)
  useEffect(() => {
    if (!answer) return;
    let sent: 'active' | 'away' | null = null;
    const say = (state: 'active' | 'away') => { if (sent === state) return; sent = state; roomApi.presenceSet(projectId, state).catch(() => { sent = null; }); };
    say(visible ? 'active' : 'away');
    return () => { if (sent === 'active') say('away'); };
  }, [projectId, visible, !!answer]); // eslint-disable-line react-hooks/exhaustive-deps

  const offline = offlineWords(p);
  const selectedTask = tasks?.value?.tasks.find((t) => t.taskId === taskId) ?? null;
  const selectedDecision = decisions?.value?.decisions.find((d) => d.decisionId === decisionId) ?? null;
  const side = sub === 'conversations' ? (threadId && current ? 'thread' : null) : sub === 'tasks' ? (selectedTask ? 'task' : null) : selectedDecision ? 'decision' : null;

  return <div className="rm" ref={root}>
    <div className={`rm-grid${side ? ' has-side' : ''}`}>
      <aside className="rm-rail" aria-label="Room">
        <div className="seg small rm-subs" role="radiogroup" aria-label="Show in the room">
          {(['conversations', 'tasks', 'decisions'] as const).map((s) => <button key={s} type="button" role="radio" aria-checked={sub === s} aria-pressed={sub === s} onClick={() => setSub(s)}>{s === 'conversations' ? 'Conversations' : s === 'tasks' ? 'Tasks' : 'Decisions'}</button>)}
        </div>
        <RoomNotes offline={offline} history={answer?.history ?? 'complete'} />
        <ReadView state={conv} what="the room" onRetry={() => convQ.refresh()} compact>
          {(a) => <ConversationList answer={a} selected={current?.conversationId ?? null} onSelect={(id) => { setConversation(id); setSub('conversations'); }} canCreate={mayDiscuss(role)} onNew={() => setDialog('conversation')} />}
        </ReadView>
        <div className="rm-rail-presence"><Presence state={pres} dir={dir} onRetry={() => presQ.refresh()} /></div>
      </aside>
      <main className="rm-main" aria-label={sub === 'conversations' ? 'Conversation' : sub === 'tasks' ? 'Tasks' : 'Decisions'}>
        {sub === 'conversations' ? (
          !conv ? <p className="rm-quiet" role="status">Reading the room…</p>
            : !answer ? (conv.problem ? <ProblemNote problem={conv.problem} onRetry={() => convQ.refresh()} what="the room" /> : null)
            : current ? <ConversationView key={current.conversationId} ctx={ctx} conversation={current} threadId={threadId} onThread={setThread} />
            : <div className="rm-empty"><b>No conversation you can see</b><p className="faint">Start one. Everyone in the scope you choose can read it.</p></div>
        ) : sub === 'tasks' ? (
          <ReadView state={tasks} what="the tasks" onRetry={() => taskQ.refresh()}>
            {(page) => <TaskList ctx={ctx} page={page} selected={taskId} onSelect={setTask} onNew={() => setDialog('task')} />}
          </ReadView>
        ) : (
          <ReadView state={decisions} what="the decisions" onRetry={() => decQ.refresh()}>
            {(page) => <DecisionList ctx={ctx} page={page} selected={decisionId} onSelect={setDecision} onNew={() => setDialog('decision')} />}
          </ReadView>
        )}
      </main>
      {side ? <aside className="rm-side" aria-label={side === 'thread' ? 'Thread' : side === 'task' ? 'Task' : 'Decision'}>
        {side === 'thread' && current && threadId ? <ThreadView key={threadId} ctx={ctx} conversationId={current.conversationId} messageId={threadId} onClose={() => setThread(null)} />
          : side === 'task' && selectedTask ? <TaskDetail key={selectedTask.taskId} ctx={ctx} task={selectedTask} tasks={tasks?.value?.tasks ?? []} onClose={() => setTask(null)} />
          : side === 'decision' && selectedDecision ? <DecisionDetail key={selectedDecision.decisionId} ctx={ctx} decision={selectedDecision} decisions={decisions?.value?.decisions ?? []} onSelect={setDecision} onClose={() => setDecision(null)} />
          : null}
      </aside> : <aside className="rm-side rm-side-idle" aria-label="Who is here and what is open">
        {/* a wide panel with nothing open beside the conversation: who is here, and the room's open work (a narrower one keeps who is here in the rail) */}
        <div className="rm-scroll">
          <Presence state={pres} dir={dir} onRetry={() => presQ.refresh()} />
          <Glance tasks={tasks?.value?.tasks ?? (tasks?.problem ? 'failed' : null)} decisions={decisions?.value?.decisions ?? (decisions?.problem ? 'failed' : null)} dir={dir} onTask={(id) => { setSub('tasks'); setTask(id); }} onDecision={(id) => { setSub('decisions'); setDecision(id); }} />
        </div>
      </aside>}
    </div>
    {dialog === 'conversation' ? <ConversationDialog ctx={ctx} scopes={scopes} onClose={() => setDialog(null)} onDone={(id) => { setDialog(null); setConversation(id); }} /> : null}
    {dialog === 'task' ? <TaskDialog ctx={ctx} scopes={scopes} onClose={() => setDialog(null)} onDone={(id) => { setDialog(null); if (id) setTask(id); }} /> : null}
    {dialog === 'decision' ? <ProposeDialog ctx={ctx} scopes={scopes} onClose={() => setDialog(null)} onDone={(id) => { setDialog(null); setDecision(id); }} /> : null}
  </div>;
}

// ---------------------------------------------------------------- the rail

/** What the person should know before reading the room: not connected to the host now, and history this PC does not hold. */
export function RoomNotes({ offline, history }: { offline: string | null; history: 'complete' | 'partial' }) {
  return <>
    {offline ? <p className="rm-note off" role="status"><WifiOff size={13} aria-hidden /> <span>{offline}</span></p> : null}
    {history === 'partial' ? <p className="rm-note stale" role="note"><CircleAlert size={13} aria-hidden /> <span>{HISTORY_PARTIAL}</span></p> : null}
  </>;
}

/** The conversations this person can see, the project's own first, each with its unread messages and mentions in words. */
export function ConversationList({ answer, selected, onSelect, canCreate, onNew }: { answer: RoomConversationsAnswer; selected: string | null; onSelect: (id: string) => void; canCreate: boolean; onNew: () => void }) {
  const list = [...answer.conversations].sort((a, b) => Number(b.conversationId === MAIN_CONVERSATION) - Number(a.conversationId === MAIN_CONVERSATION) || (b.lastAt ?? 0) - (a.lastAt ?? 0));
  return <section className="rm-convs" aria-label="Conversations">
    <header className="rm-rail-head"><h4>Conversations</h4><span className="grow" />{canCreate ? <button className="btn sm ghost" onClick={onNew}><Plus size={12} aria-hidden /> New…</button> : null}</header>
    {list.length ? <ul className="rm-conv-list" onKeyDown={onRowsKeyDown}>
      {list.map((c) => {
        const name = c.conversationId === MAIN_CONVERSATION ? c.title || 'Project conversation' : c.title;
        const counts = [c.unread ? `${c.unread} unread` : '', c.mentions ? `${c.mentions} mention${c.mentions === 1 ? '' : 's'} of you` : ''].filter(Boolean).join(', ');
        return <li key={c.conversationId}>
          <button data-row className={`rm-conv-row${c.conversationId === selected ? ' on' : ''}${c.unread ? ' unread' : ''}`} aria-current={c.conversationId === selected ? 'true' : undefined}
            aria-label={`${name}${c.restricted ? ', only some members see it' : ''}${counts ? `, ${counts}` : ''}`} onClick={() => onSelect(c.conversationId)}>
            {c.restricted ? <Lock size={12} aria-hidden /> : <Hash size={12} aria-hidden />}
            <span className="rm-conv-name">{name}</span>
            <span className="grow" />
            {c.mentions ? <span className="rm-count accent">{`@${c.mentions}`}</span> : null}
            {c.unread ? <span className="rm-count">{c.unread}</span> : null}
          </button>
        </li>;
      })}
    </ul> : <p className="faint tiny rm-pad">No conversations you can see yet.</p>}
    <p className="faint tiny rm-pad">{answer.settings.readReceipts ? 'Read receipts are on: others see when you have read their messages.' : 'Read receipts are off: what you have read stays on this PC.'}</p>
  </section>;
}

/** Who is here: people by their state in words (the mark never alone), what they look at where the room shares it, and the offered agents. */
function Presence({ state, dir, onRetry }: { state: { value?: RoomPresenceView; problem?: RoomProblem } | undefined; dir: RoomCtx['dir']; onRetry: () => void }) {
  return <section className="rm-presence" aria-label="Who is here">
    <header className="rm-rail-head"><h4>Here now</h4></header>
    <ReadView state={state} what="who is here" onRetry={onRetry} compact>
      {(v) => {
        const people = hereNow(v);
        return <>
          {people.length ? <ul className="rm-here">
            {people.map((p) => {
              const who = dir.people.get(p.personId) ?? { kind: 'person' as const, id: p.personId, label: p.label, short: shortId(p.personId), you: false };
              return <li key={p.personId}><WhoName who={who} quiet /><span className="grow" /><StateTag tone={p.state === 'connected' ? 'ok' : p.state === 'away' ? 'warn' : 'idle'} label={PRESENCE_STATE_WORDS[p.state]} />
                {p.focus ? <span className="faint tiny rm-focus">{`looking at a document (${p.focus.slice(0, 10)})`}</span> : null}</li>;
            })}
          </ul> : <p className="faint tiny rm-pad">No one else is listed yet.</p>}
          {v.agents.length ? <>
            <h5 className="rm-subhead">Offered agents</h5>
            <ul className="rm-here">{v.agents.map((a) => { const w = dir.agents.get(`${a.ref.deviceId}:${a.ref.localAgentId}`); return w ? <li key={w.id}><WhoName who={w} quiet /><span className="grow" /><StateTag tone="ok" label="Available" /></li> : null; })}</ul>
          </> : null}
          {!v.focusShared ? <p className="faint tiny rm-pad">This room does not share what people are looking at.</p> : null}
        </>;
      }}
    </ReadView>
  </section>;
}

const listOf = <T,>(v: readonly T[] | null | 'failed'): readonly T[] => (v && v !== 'failed' ? v : []);

/** The room's open work at a glance: tasks not done or cancelled, and decisions still proposed; each opens in its own list. */
export function Glance({ tasks, decisions, dir, onTask, onDecision }: { tasks: readonly RoomTaskView[] | null | 'failed'; decisions: readonly RoomDecisionView[] | null | 'failed'; dir: RoomCtx['dir']; onTask: (id: string) => void; onDecision: (id: string) => void }) {
  // null: not read yet; 'failed': the read did not work (the main view says why)
  const open = listOf(tasks).filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  const proposed = listOf(decisions).filter((d) => d.status === 'proposed');
  return <>
    <section className="rm-glance" aria-label="Open tasks">
      <header className="rm-rail-head"><h4>{tasks && tasks !== 'failed' ? `Open tasks · ${open.length}` : 'Open tasks'}</h4></header>
      {tasks === 'failed' ? <p className="faint tiny rm-pad">The tasks cannot be read now.</p> : !tasks ? <p className="faint tiny rm-pad">Reading the tasks…</p> : open.length ? <ul className="rm-glance-list" onKeyDown={onRowsKeyDown}>
        {open.slice(0, 8).map((t) => <li key={t.taskId}><button data-row className="rm-glance-row" onClick={() => onTask(t.taskId)}>
          <span className="rm-glance-title">{t.title}</span>
          <span className="rm-glance-meta"><StateTag tone={TASK_STATUS_TONE[t.status]} label={TASK_STATUS_WORDS[t.status]} /><span>{ownerWords(dir, t.owner)}</span></span>
        </button></li>)}
      </ul> : <p className="faint tiny rm-pad">No open tasks.</p>}
      {open.length > 8 ? <p className="faint tiny rm-pad">{`and ${open.length - 8} more in Tasks`}</p> : null}
    </section>
    <section className="rm-glance" aria-label="Decisions waiting">
      <header className="rm-rail-head"><h4>{decisions && decisions !== 'failed' ? `Proposed decisions · ${proposed.length}` : 'Proposed decisions'}</h4></header>
      {decisions === 'failed' ? <p className="faint tiny rm-pad">The decisions cannot be read now.</p> : !decisions ? <p className="faint tiny rm-pad">Reading the decisions…</p> : proposed.length ? <ul className="rm-glance-list" onKeyDown={onRowsKeyDown}>
        {proposed.slice(0, 5).map((d) => <li key={d.decisionId}><button data-row className="rm-glance-row" onClick={() => onDecision(d.decisionId)}>
          <span className="rm-glance-title">{d.statement}</span>
          <span className="rm-glance-meta"><span>{`Proposed by ${personLabel(dir, d.proposedBy.personId)}`}</span></span>
        </button></li>)}
      </ul> : <p className="faint tiny rm-pad">None waiting to be accepted.</p>}
    </section>
  </>;
}

/** A new conversation in a scope this person holds. One request key per dialog. */
function ConversationDialog({ ctx, scopes, onClose, onDone }: { ctx: RoomCtx; scopes: ScopeChoice[]; onClose: () => void; onDone: (id: string) => void }) {
  const uid = useId();
  const key = useRef(newRequestKey());
  const [title, setTitle] = useState('');
  const [scopeId, setScope] = useState(scopes[0]?.scopeId ?? 'project');
  const [change, setChange] = useState<ChangeState | null>(null);
  const [problem, setProblem] = useState<RoomProblem | null>(null);
  const ok = title.trim().length > 0 && title.length <= COLLAB_LIMITS.label;
  const busy = change?.step === 'sending';
  const done = change?.step === 'answered' && change.durability !== 'accepted';
  const submit = async () => {
    if (!ok || busy) return;
    setProblem(null);
    const r = await runChange('New conversation', () => roomApi.createConversation(ctx.projectId, { scopeId, title: title.trim(), requestKey: key.current }), setChange);
    refreshRoom(ctx.projectId);
    if (r.ok) { if (r.answer.durability === 'accepted') onDone(r.answer.conversationId); } else setProblem(r.problem);
  };
  return <Modal title="New conversation" onClose={onClose} footer={<>
    <span className="grow" />
    <button className="btn ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>
    {done ? null : <button className="btn primary" disabled={!ok || busy} onClick={() => void submit()}>{busy ? 'Sending…' : 'Start it'}</button>}
  </>}>
    <form className="shp-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="field"><label className="label" htmlFor={`${uid}-t`}>Title</label><input id={`${uid}-t`} className="input" value={title} maxLength={COLLAB_LIMITS.label} onChange={(e) => setTitle(e.target.value)} /></div>
      <div className="field"><label className="label" htmlFor={`${uid}-s`}>Who reads it</label><select id={`${uid}-s`} className="input" value={scopeId} onChange={(e) => setScope(e.target.value)}>{scopes.map((s) => <option key={s.scopeId} value={s.scopeId}>{s.label}</option>)}</select>
        <p className="tiny faint">Who reads a conversation is settled when it starts.</p></div>
      <button type="submit" hidden aria-hidden tabIndex={-1} />
    </form>
    {problem ? <p className="rm-note bad" role="alert">{problem.message}{problem.next ? ` ${problem.next}` : ''}</p> : null}
    {change ? <ChangeLine state={change} /> : null}
    {done ? <p className="faint" role="status">It shows in the list once the host accepts it.</p> : null}
  </Modal>;
}
