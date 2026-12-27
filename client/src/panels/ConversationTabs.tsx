import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, FileText, ListChecks, MessagesSquare, Mic, X } from 'lucide-react';
import { useVoice } from '../voice/store';
import { moduleOn } from '../modules';
import { openSteps } from '@shared/plan';
import { TASK_STATUS_LABEL, type TaskStatus, type TeamSnapshot } from '@shared/teams';
import { claudeOffersNoTaskList } from '@shared/tools';
import { useGlideRef } from '../ui/glide';
import { reducedMotion } from '../ui/motion';
import { useAgentPlans, useSharedActivityFeed } from '../queries/shared';
import { AgentMark } from '../teams/identity';
import { dock } from '../workspaces/dock';
import { SideWorkContext, type ChangesReport, type SideWork } from '../agents/side-context';
import { teamsApi, useTeam } from '../teams/teams-api';
import { useLiveProjects } from '../workspaces/hooks';
import { PlanCapsules, SourceCards, useWidth } from './WorkSide';
import { WorkPane } from './WorkChanges';
import { DECIDING, changeTasks, changesPointerWords, integrationSet, openingCount, rowFor, sideBeside, transcriptSet, workInit, workOfferWords, workShown, workStep, type ChangeSet } from './changes-work';
import { useManaged } from '../agents/managed-api';
import { SECTION_TITLE, collectSources, isFresh, isTyping, noPlanWords, offerWords, sectionsVisible, sideFits, sideInit, sidePointer, sideSections, sideShown, sideStep, sideTitle, type SideSection, type SideState } from './side-work';

/**
 * The conversation's tabs (2026-10-30, the workspace frame, from the reference Aura showed the owner): Conversation, Tasks
 * and Sources. Tasks is the team's board as a list (each row opens the board) and each agent's own plan, the steps it
 * wrote for itself (shared/plan.ts); Sources is the files the conversation's agents read and changed, from Live
 * Activity's evidence (each opens in the Editor). The conversation stays mounted under the other tabs, so its draft,
 * scroll and send lock are untouched. Reading a tab sends, starts or grants nothing.
 *
 * The side panel (2026-12-01, slice 3 of the agent-work experience, after Beautiful UI's harness; docs/UI-STANDARD.md,
 * "The side panel, tasks and sources"): when the panel is wide enough for the reading column and the side panel together
 * (side-work.ts SIDE_MIN, 964px; the reading column narrows to 560px at least below 1124px), Tasks and Sources open in a panel at the thread's right instead of replacing it. It opens by
 * itself, once, when a turn first produces a plan or sources where the conversation had none (never while the person types
 * in it: the header then offers it), and once the person closes it, it stays closed for that conversation until they open
 * it again (`side`, kept with the panel's parameters). Narrower, there is no side panel and the tabs work as before.
 *
 * The work view (2026-12-01, slice 4, after the harness's main pane with its chat docked beside it; docs/UI-STANDARD.md, "The
 * work view and changes"): in the same wide panel, when a turn first leaves file changes the changes open as the main pane
 * (WorkChanges.tsx) and the thread docks at its right in a 400px column, by the same rules (once, never while the person
 * types, closed stays closed: `work`, kept with the panel's parameters). It replaces the side panel while open; Tasks and
 * Sources close it and open the side panel. Narrower, the line under the run and the file chips open the Changes inspector.
 */
type Tab = 'conversation' | 'tasks' | 'sources';
const NO_PLANS: Record<string, never> = {};
const ORDER: TaskStatus[] = ['in-progress', 'review', 'blocked', 'todo', 'paused', 'proposed', 'done'];

/** Someone in a shared conversation: a team's teammate or a room's participant. */
interface Person { id: string; handle: string; provider: string; sessionId: string; color?: number; state?: string }

/** The team a managed conversation belongs to, if any (GET /api/teams/members, read once per conversation): done once known. */
function useMemberTeam(managedId: string | undefined, on: boolean): { done: boolean; teamId?: string } {
  const [found, setFound] = useState<{ id?: string; teamId?: string }>({});
  useEffect(() => {
    if (!managedId || !on || found.id === managedId) return undefined;
    let live = true;
    teamsApi.members().then((r) => { if (live) setFound({ id: managedId, teamId: r.members.find((x) => x.sessionId === managedId && !x.archived)?.teamId }); }).catch(() => { if (live) setFound({ id: managedId }); });
    return () => { live = false; };
  }, [managedId, on, found.id]);
  return { done: !managedId || found.id === managedId, ...(managedId && found.id === managedId && found.teamId ? { teamId: found.teamId } : {}) };
}
/** Whether two reports would draw the same work view (a conversation's rows are made again as its journal grows). */
const reportKey = (r: ChangesReport | undefined) => (r ? [r.sessionId, r.at ?? '', r.cwd ?? '', r.projectId ?? '', r.who ?? '', ...r.files.map((f) => `${f.path}:${f.added ?? ''}:${f.removed ?? ''}:${f.lines.length}:${f.cut}:${f.op ?? ''}:${f.edits ?? ''}`), ...(r.sources ?? []).map((x) => `src:${x.key}:${x.reads}:${x.edits}:${x.lines?.add ?? ''}:${x.lines?.del ?? ''}:${x.at}`)].join('\n') : '');

export function ConversationTabs({ team, people, sessionKey, managedId, visible, side, onSide, work, onWork, children }: { team?: TeamSnapshot; people?: Person[]; sessionKey?: string; managedId?: string; visible: boolean; side?: SideState; onSide?: (s: SideState) => void; work?: SideState; onWork?: (s: SideState) => void; children: ReactNode }) {
  const [tab, setTab] = useState<Tab>('conversation');
  // the team board's tasks share one gliding highlight (UI package 3)
  const tasksGlide = useGlideRef({ rows: '.fr-row', className: 'g-row' });
  const voiceOn = useVoice((s) => !!s.status?.settings.enabled);
  const calling = useVoice((s) => s.phase === 'live' || s.phase === 'starting');
  // the side panel: whether this panel is wide enough for it, and its state for this conversation (side-work.ts sideStep)
  const [convoRef, convoEl, width] = useWidth<HTMLDivElement>();
  const wide = sideFits(width);
  const [m, dispatch] = useReducer(sideStep, undefined, () => sideInit(Date.now()));
  // the section at the top of the side panel's scroll area: what its header names and which tab is marked
  const [inView, setInView] = useState<SideSection>('tasks');
  const sideWanted = sideShown(m, side, wide);
  const sourcesOn = moduleOn('activity');
  const tasks = useMemo(() => (team ? team.tasks.filter((t) => t.status !== 'cancelled').sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.number - b.number) : []), [team]);
  const open = tasks.filter((t) => t.status !== 'done').length;
  const crew = useMemo(() => (team?.participants ?? people ?? []).filter((p: Person) => p.state !== 'removed'), [team, people]);
  const keys = useMemo(() => new Set(crew.length ? crew.map((p) => `${p.provider}:${p.sessionId}`) : sessionKey ? [sessionKey] : []), [crew, sessionKey]);
  // the feed is read while Sources is shown, and while the side panel could be (its sources open it)
  const query = visible && (tab === 'sources' || wide) ? (team ? (team.team.projectId ? { projectId: team.team.projectId, limit: 300 } : undefined) : sessionKey ? { session: sessionKey, limit: 300 } : undefined) : undefined;
  const feed = useSharedActivityFeed(query);
  const feedSources = useMemo(() => collectSources((feed.data?.events ?? []).filter((e) => keys.has(e.sessionKey))), [feed.data, keys]);
  // one agent's plan is read while its conversation is shown, for the tab's count; a shared conversation's while Tasks is open or the side panel could be
  const planKeys = useMemo(() => [...keys].filter((k) => k.startsWith('claude:') || k.startsWith('codex:')), [keys]);
  const plansRead = useAgentPlans(visible && (tab === 'tasks' || sessionKey || wide) ? planKeys : undefined);
  // a conversation whose agents keep no plan the app reads (only Claude's and Codex's are read: shared/plan.ts) has none to
  // wait for, so its Tasks settle on the note at once (2026-12-01: finished Grok and Hermes turns said "Reading its plan…")
  const plans = plansRead.data?.plans ?? (keys.size && !planKeys.length ? NO_PLANS : undefined);
  const ownPlan = sessionKey ? plans?.[sessionKey] : undefined;
  const planned = crew.flatMap((p) => { const plan = plans?.[`${p.provider}:${p.sessionId}`]; return plan ? [{ p, plan }] : []; });
  // a managed conversation's own configuration (the shared snapshot its conversation already reads), for the no-plan note:
  // it names the "Plan and task list" permission only when this agent's grants do not hold it (side-work.ts noPlanWords)
  const managedSession = useManaged(managedId, visible).data?.session;

  // a part of the work the conversation did not hold when first read, or recorded since it was shown, opens the side panel
  // once (side-work.ts workNews); the plans, the feed and the snapshot poll at their own rates and arrive in any order
  const scope = sessionKey ?? team?.team.id ?? [...keys].join(',');
  const firstScope = useRef(scope);
  useEffect(() => { if (firstScope.current !== scope) { firstScope.current = scope; dispatch({ type: 'reset', at: Date.now() }); dispatchWork({ type: 'reset', at: Date.now() }); setReport(undefined); } }, [scope]);

  // the work view (slice 4, changes-work.ts): the changes this conversation's agents made, as rows to tick beside the thread.
  // From a teammate's own worktree: its task's integration manifest (the Changes inspector's record); from an agent that
  // edits the project directly: the files its transcript shows changed (reported by the managed conversation), already in
  // the project. A native conversation reports nothing, so it has no work view.
  const [w, dispatchWork] = useReducer(workStep, undefined, () => workInit(Date.now()));
  const [report, setReport] = useState<ChangesReport>();
  const onReport = useCallback((r: ChangesReport) => setReport((prev) => (reportKey(prev) === reportKey(r) ? prev : r)), []);
  // one managed conversation's sources come from its own transcript, by the same reader table as its rows (side-work.ts
  // transcriptSources, 2026-12-01); a team's or a native conversation's from Live Activity, as before
  const fromTranscript = !team && !!report?.sources;
  const sources = fromTranscript ? report!.sources! : feedSources;
  const member = useMemberTeam(team ? undefined : managedId, visible);
  const ownTeam = useTeam(team ? undefined : member.teamId, visible).data;
  const changeTeam = team ?? ownTeam;
  const mate = managedId ? changeTeam?.participants.find((p) => p.sessionId === managedId && p.state !== 'removed') : undefined;
  const mateIds = useMemo(() => new Set(team ? crew.map((p) => p.id) : mate ? [mate.id] : []), [team, crew, mate]);
  const tasksWithChanges = useMemo(() => (changeTeam ? changeTasks(changeTeam, mateIds) : []), [changeTeam, mateIds]);
  const [taskPick, setTaskPick] = useState<string>();
  const needing = tasksWithChanges.filter((t) => DECIDING.includes(t.integration!.state) || t.integration!.state === 'conflict');
  const shownTask = tasksWithChanges.find((t) => t.id === taskPick) ?? needing[0] ?? (report?.files.length ? undefined : tasksWithChanges[0]);
  const projects = useLiveProjects();
  const roots = useMemo(() => new Map(projects.filter((p) => p.rootPath).map((p) => [p.id, p.rootPath!])), [projects]);
  const changeSet = useMemo<ChangeSet | undefined>(() => {
    if (shownTask) return integrationSet(shownTask, changeTeam?.participants.find((p) => p.id === (shownTask.integration?.participantId ?? shownTask.ownerId)));
    if (report?.files.length) return transcriptSet(report.files, { mode: mate?.workRoot ? 'worktree' : 'applied', sessionId: report.sessionId, who: mate ? `@${mate.handle}` : report.who, cwd: report.cwd, roots });
    return undefined;
  }, [shownTask, changeTeam, report, mate, roots]);
  // read once every source this conversation has is read: its transcript's report, and its team when it is in one
  const changesRead = team ? true : managedId ? !!report && member.done && (!member.teamId || !!ownTeam) : false;
  const changeCount = changesRead ? openingCount(changeSet) : undefined;
  const changeAt = shownTask?.integration?.manifest?.builtAt ?? report?.at;
  const workOpen = workShown(w, work, wide) && !!changeSet;
  const sideOpen = sideBeside(sideWanted, workOpen);
  const liveWork = useRef({ work, wide, convoEl, shownAt: w.shownAt });
  liveWork.current = { work, wide, convoEl, shownAt: w.shownAt };
  useEffect(() => {
    const now = liveWork.current;
    dispatchWork({ type: 'reading', count: changeCount, fresh: isFresh(changeAt, now.shownAt), stored: now.work, wide: now.wide, typing: isTyping(now.convoEl?.ownerDocument.activeElement, now.convoEl) });
  }, [changeCount, changeAt]);
  const keepWork = useRef(onWork);
  keepWork.current = onWork;
  useEffect(() => { if (w.own) keepWork.current?.(w.own); }, [w.own]);
  // asked for from elsewhere (a swarm's "See changes" sets the panel's kept choice to open): a view closed here opens again
  const workAsked = useRef(work);
  useEffect(() => {
    if (workAsked.current === work) return;
    workAsked.current = work;
    if (work === 'open' && w.own === 'closed') dispatchWork({ type: 'show' });
  }, [work, w.own]);
  const hasPlan = plans ? (sessionKey ? !!ownPlan : planned.length > 0) : undefined;
  const planSteps = sessionKey ? ownPlan?.steps.length ?? 0 : planned.reduce((n, x) => n + x.plan.steps.length, 0);
  const sourceCount = fromTranscript || feed.data ? sources.length : undefined;
  const planAt = sessionKey ? ownPlan?.at : planned.map((x) => x.plan.at ?? '').sort().at(-1);
  const sourcesAt = sources.length ? sources.map((x) => x.at).sort().at(-1) : undefined;
  const live = useRef({ side, wide, planSteps, convoEl, shownAt: m.shownAt });
  live.current = { side, wide, planSteps, convoEl, shownAt: m.shownAt };
  useEffect(() => {
    const now = live.current;
    dispatch({ type: 'reading', now: { plan: hasPlan, sources: sourceCount, planFresh: isFresh(planAt, now.shownAt), sourcesFresh: isFresh(sourcesAt, now.shownAt) }, planSteps: now.planSteps, stored: now.side, wide: now.wide, typing: isTyping(now.convoEl?.ownerDocument.activeElement, now.convoEl), at: Date.now() });
  }, [hasPlan, sourceCount, planAt, sourcesAt]);
  // the choice made here is kept by the host with its panel (side, onSide), so a reopened panel restores it
  const keep = useRef(onSide);
  keep.current = onSide;
  useEffect(() => { if (m.own) keep.current?.(m.own); }, [m.own]);

  // the person's way to the side panel (a tab, the header's offer, the pointer under a turn); narrower, the tab itself
  // while the work view is open it holds the space: Tasks or Sources closes it and opens the side panel there
  const workLive = useRef({ open: workOpen, set: changeSet });
  workLive.current = { open: workOpen, set: changeSet };
  const show = useCallback((s: SideSection) => { if (live.current.wide) { if (workLive.current.open) dispatchWork({ type: 'close' }); dispatch({ type: 'show', section: s }); } else setTab(s); }, []);
  // widened while Tasks or Sources was the tab: that tab moves into the side panel and the thread comes back beside it
  useEffect(() => { if (wide && tab !== 'conversation') { show(tab); setTab('conversation'); } }, [wide, tab, show]);
  const pointer = sidePointer(m, wide);
  // the person's way to the changes (the line under the run, a file chip, the offer): the work view in a wide panel, at that
  // file's row; narrower, the line opens the existing Changes inspector for an integration, or the agent's change records,
  // and a chip opens its own record exactly as before (false: the chip does what it did)
  const review = useCallback((file?: string): boolean => {
    const set = workLive.current.set;
    if (!set) return false;
    if (live.current.wide) { dispatchWork({ type: 'show', file: rowFor(set.rows, file)?.key }); return true; }
    if (file) return false;
    if (set.team) { dock.open('integration', { teamId: set.team.teamId, taskId: set.team.taskId }); return true; }
    if (set.sessionId) { dock.open('managed-changes', { sessionId: set.sessionId }); return true; }
    return false;
  }, []);
  const changesPointer = changeSet ? changesPointerWords(changeSet.rows.length) : undefined;
  const changes = useMemo(() => ({ pointer: changesPointer, review, report: onReport }), [changesPointer, review, onReport]);
  const sideWork = useMemo<SideWork>(() => ({ pointer, show, changes }), [pointer, show, changes]);

  const tabs: TabSpec[] = [
    { id: 'conversation', label: 'Conversation', icon: <MessagesSquare size={13} aria-hidden /> },
    { id: 'tasks', label: 'Tasks', icon: <ListChecks size={13} aria-hidden />, count: team ? open : ownPlan ? openSteps(ownPlan) : undefined },
    // Sources is Live Activity's surface (upgrade plan 5.2): no tab while that module is off
    ...(moduleOn('activity') ? [{ id: 'sources' as Tab, label: 'Sources', icon: <FileText size={13} aria-hidden />, count: sourceCount }] : []),
  ];
  const sideId = useId();
  const tasksBody = (
    <>
      {team ? (
        <section className="fr-sec" aria-label="The team's board">
          <h4>Team board</h4>
          {tasks.length ? (
          <>
            <ul className="fr-rows" role="list" ref={tasksGlide}>
              {tasks.map((t) => {
                const owner = team.participants.find((p) => p.id === t.ownerId);
                return (
                  <li key={t.id}>
                    <button className="fr-row" onClick={() => dock.open('team', { teamId: team.team.id, view: 'tasks' })} title={`T${t.number} · ${t.title}: ${TASK_STATUS_LABEL[t.status]}. Opens the task board.`}>
                      <span className="fr-row-k">T{t.number}</span>
                      <span className="fr-row-main">{t.title}</span>
                      {owner ? <span className="fr-row-who"><AgentMark slot={owner.color} size={9} />@{owner.handle}</span> : null}
                      <span className={`fr-chip s-${t.status}`}>{TASK_STATUS_LABEL[t.status]}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <button className="btn sm ghost" onClick={() => dock.open('team', { teamId: team.team.id, view: 'tasks' })}>Open the task board</button>
          </>
          ) : <p className="fr-empty">The team has no tasks yet. Its Orchestrator, a Team Run or you can add them on the board.</p>}
        </section>
      ) : null}
      {sessionKey ? (
        <section className="fr-sec" aria-label="This agent's plan">
          <h4>This agent’s plan</h4>
          {ownPlan ? <PlanCapsules plan={ownPlan} /> : <p className="fr-empty">{plans ? noPlanWords(managedSession ? { provider: managedSession.provider, grants: managedSession.config.grants, noTaskList: claudeOffersNoTaskList(managedSession.effective?.runtime) } : undefined) : plansRead.error ? `Its plan could not be read: ${plansRead.error}` : 'Reading its plan…'}</p>}
        </section>
      ) : crew.length ? (
        <section className="fr-sec" aria-label="Each agent's plan">
          <h4>Agents’ plans</h4>
          {planned.length ? planned.map(({ p, plan }) => (
            <div key={p.id} className="fr-agent-plan">
              <div className="fr-agent-plan-who"><AgentMark slot={p.color} size={9} />@{p.handle}</div>
              <PlanCapsules plan={plan} />
            </div>
          )) : <p className="fr-empty">{plans ? 'No agent here has written a plan yet.' : plansRead.error ? `Their plans could not be read: ${plansRead.error}` : 'Reading their plans…'}</p>}
        </section>
      ) : null}
      {team ? null : (
        <section className="fr-sec">
          <p className="fr-empty">Your own checklists are in the Tasks tool.</p>
          <button className="btn sm ghost" onClick={() => dock.open('tasks')}>Open Tasks</button>
        </section>
      )}
    </>
  );
  // the tab draws the cards' own count line; the side panel's section heading already carries the name and the count
  const sourcesFor = (inSide: boolean) => (fromTranscript ? (sources.length ? <SourceCards sources={sources} heading={!inSide} /> : <p className="fr-empty">It has not read or changed a file in this conversation yet.</p>) : !feed.data ? <p className="fr-empty">{feed.error ? `Live Activity could not be read: ${feed.error}` : 'Reading Live Activity…'}</p> : sources.length ? <SourceCards sources={sources} heading={!inSide} /> : <p className="fr-empty">No files read or changed in the last day, as Live Activity recorded them.</p>);
  const sourcesBody = sourcesFor(false), sourcesSide = sourcesFor(true);
  // the Tasks section holds only its note (no plan, no team board with tasks): Sources goes first in the side panel and the
  // note after it, drawn small (side-work.ts sideSections)
  const tasksEmpty = hasPlan === false && !(team && tasks.length);
  const workPane = workOpen && changeSet ? (
    <WorkPane set={changeSet} entries={shownTask?.integration?.manifest?.entries} goto={w.goto} file={w.file} roots={roots} cwd={report?.cwd}
      tasks={tasksWithChanges.map((t) => ({ id: t.id, label: `T${t.number} · ${t.title}` }))} onTask={setTaskPick} onClose={() => dispatchWork({ type: 'close' })} />
  ) : null;
  return (
    <SideWorkContext.Provider value={sideWork}>
      <ConversationTabsView tabs={tabs} tab={tab} wide={wide} sideOpen={sideOpen} workOpen={workOpen} workPane={workPane} workOffer={w.offer} onWorkShow={() => dispatchWork({ type: 'show' })} section={m.section} goto={m.goto} inView={inView} unseen={m.unseen} offer={m.offer} sections={sideSections(sourcesOn, tasksEmpty)} quiet={tasksEmpty ? ['tasks'] : []}
        tasksBody={tasksBody} sourcesBody={sourcesBody} sourcesSide={sourcesSide} voiceOn={voiceOn} calling={calling} convoRef={convoRef} sideId={sideId}
        onTab={setTab} onShow={show} onClose={() => dispatch({ type: 'close' })} onInView={setInView} onSeen={(section) => dispatch({ type: 'seen', section })}>
        {children}
      </ConversationTabsView>
    </SideWorkContext.Provider>
  );
}

type TabSpec = { id: Tab; label: string; icon: ReactNode; count?: number };
export interface ConversationTabsViewProps {
  tabs: TabSpec[]; tab: Tab; wide: boolean; sideOpen: boolean; section: SideSection; goto: number; inView: SideSection; unseen: SideSection[];
  /** The work view (slice 4): open, its main pane, and the tab bar's offer when the changes came while the person typed. */
  workOpen?: boolean; workPane?: ReactNode; workOffer?: number; onWorkShow?: () => void;
  offer?: { section: SideSection; count: number }; sections: SideSection[]; tasksBody: ReactNode; sourcesBody: ReactNode;
  /** Sources as the side panel draws them (no count line of its own under the section's heading); sourcesBody when absent. */
  sourcesSide?: ReactNode;
  /** Sections that hold only a note, drawn small in the side panel. */
  quiet?: SideSection[];
  voiceOn: boolean; calling: boolean; convoRef?: (el: HTMLDivElement | null) => void; sideId: string;
  onTab: (t: Tab) => void; onShow: (s: SideSection) => void; onClose: () => void; onInView: (s: SideSection) => void; onSeen: (s: SideSection) => void; children: ReactNode;
}

/**
 * What the tabs draw, from their state (no hook: ConversationTabs holds the state, tests draw this directly). In a wide
 * panel a press on Tasks or Sources asks for that section of the side panel (onShow) and the thread stays; narrower it is
 * the tab, as before, and the conversation stays mounted under it.
 */
export function ConversationTabsView({ tabs, tab, wide, sideOpen, workOpen = false, workPane, workOffer, onWorkShow, section, goto, inView, unseen, offer, sections, tasksBody, sourcesBody, sourcesSide, quiet = [], voiceOn, calling, convoRef, sideId, onTab, onShow, onClose, onInView, onSeen, children }: ConversationTabsViewProps) {
  const working = workOpen && wide && !!workPane;
  return (
    <div className={`fr-convo${wide ? ' sp-wide' : ''}${sideOpen && !working ? ' sp-open' : ''}${working ? ' wv-open' : ''}`} ref={convoRef}>
      <div className="fr-ctabs" role="tablist" aria-label="Conversation views">
        {tabs.map((t) => {
          const inSide = sideOpen && t.id !== 'conversation';
          return (
            <button key={t.id} role="tab" className={`fr-ctab${tab === t.id ? ' on' : ''}${inSide ? ' in-side' : ''}${inSide && inView === t.id ? ' on-side' : ''}`} aria-selected={tab === t.id} aria-controls={inSide ? sideId : undefined}
              title={inSide ? `${t.label}: shown in the side panel` : wide && t.id !== 'conversation' ? `${t.label}: open in the side panel` : undefined}
              onClick={() => (t.id !== 'conversation' && wide ? onShow(t.id) : onTab(t.id))}>
              {t.icon}
              {t.label}
              {t.count !== undefined ? <span className="fr-count">{t.count}</span> : null}
            </button>
          );
        })}
        {/* the work's news came while the person typed: offered here, quietly, instead of opening over their typing */}
        {offer && wide && !sideOpen ? <button type="button" className="fr-side-offer" onClick={() => onShow(offer.section)} title={`Open the ${SECTION_TITLE[offer.section].toLowerCase()} in the side panel`}>{offerWords(offer.section, offer.count)}</button> : null}
        {workOffer && wide && !working && onWorkShow ? <button type="button" className="fr-work-offer" onClick={onWorkShow} title="Open the changes beside the thread">{workOfferWords(workOffer)}</button> : null}
        <span className="grow" />
        {/* opens the call's own controls in the top bar; a call starts only from there */}
        {voiceOn ? (
          <button className={`fr-ctab-mic${calling ? ' live' : ''}`} onClick={() => useVoice.getState().setOpen(true)} title={calling ? 'Show the voice call' : 'Voice: open the call controls'} aria-label={calling ? 'Show the voice call' : 'Voice: open the call controls'}>
            <Mic size={14} aria-hidden />
          </button>
        ) : null}
      </div>
      <div className="fr-ctab-body" role="tabpanel" hidden={tab !== 'conversation'}>{children}</div>
      {tab === 'tasks' ? <div className="fr-ctab-body fr-ctab-list" role="tabpanel">{tasksBody}</div> : null}
      {tab === 'sources' ? <div className="fr-ctab-body fr-ctab-list" role="tabpanel">{sourcesBody}</div> : null}
      {working ? workPane : null}
      {sideOpen && !working ? <SidePanel id={sideId} sections={sections} section={section} goto={goto} inView={inView} unseen={unseen} counts={{ tasks: tabs.find((t) => t.id === 'tasks')?.count, sources: tabs.find((t) => t.id === 'sources')?.count }} onInView={onInView} onSeen={onSeen} onClose={onClose} quiet={quiet} bodies={{ tasks: tasksBody, sources: sourcesSide ?? sourcesBody }} /> : null}
    </div>
  );
}

/**
 * The side panel itself (their harness's 360px pane): a header naming the section at the top of its scroll area, Previous
 * and Next between the sections when there are both (moving the title with them), and a close mark; under it the sections
 * in their order, each headed by its name and count, in one body that scrolls by itself. A section asked for (section,
 * goto) is scrolled to in this body alone (never scrollIntoView, which would move the boxes around it); news for another
 * section while it is open retitles and scrolls nothing: that section's count carries a quiet dot (unseen) until the
 * person reaches it. It never takes the focus when it opens.
 *
 * Opening at a section (after the second real turn of 2026-12-01, where "Sources in the side panel" opened a panel titled
 * Tasks at its Tasks section): the header names the section asked for at once, while the body scrolls to it (side-work.ts
 * sideTitle), and the last section is at least the body's height (side-panel.css), so any section can come to the top. The
 * person scrolling it themselves ends the ask at once.
 */
export function SidePanel({ id, sections, section, goto, inView, unseen, counts, onInView, onSeen, onClose, bodies, quiet = [] }: { id: string; sections: SideSection[]; section: SideSection; goto: number; inView: SideSection; unseen: SideSection[]; counts: Partial<Record<SideSection, number>>; onInView: (s: SideSection) => void; onSeen: (s: SideSection) => void; onClose: () => void; bodies: Record<SideSection, ReactNode>; quiet?: SideSection[] }) {
  const body = useRef<HTMLDivElement>(null);
  const at = Math.max(0, sections.indexOf(inView));
  // the section asked for and the scroll position it was sent to, until the body is there or the person scrolls it
  const asked = useRef<{ at: number; top: number } | undefined>(undefined);
  // each section's top in the body (the body is their offset parent, side-panel.css)
  const tops = () => sections.map((s) => body.current?.querySelector<HTMLElement>(`[data-side-section="${s}"]`)?.offsetTop ?? 0);
  const scrollTo = (s: SideSection) => {
    const el = body.current, i = sections.indexOf(s);
    if (!el || i < 0) return;
    const top = Math.max(0, tops()[i]! - 4);
    asked.current = { at: i, top };
    if (s !== inView) onInView(s);
    el.scrollTo({ top, behavior: reducedMotion() ? 'auto' : 'smooth' });
  };
  // what is in view: the section at the top names the panel (the one asked for while the body scrolls to it); every section
  // shown is reached (its dot goes)
  const look = () => {
    const el = body.current;
    if (!el) return;
    const t = tops(), title = sideTitle({ tops: t, scrollTop: el.scrollTop, maxTop: el.scrollHeight - el.clientHeight, asked: asked.current });
    if (title.settled) asked.current = undefined;
    const top = sections[title.at];
    if (top && top !== inView) onInView(top);
    for (const i of sectionsVisible(t, el.scrollTop, el.clientHeight)) if (unseen.includes(sections[i]!)) onSeen(sections[i]!);
  };
  // the person's own scrolling ends an ask at once: from then on the section at the top names the panel
  const own = () => { asked.current = undefined; };
  // a section asked for (the person, or the work's first news) is brought into view in this body alone, once per ask
  useLayoutEffect(() => { if (goto) scrollTo(section); }, [goto]); // eslint-disable-line react-hooks/exhaustive-deps
  // after each draw (the sections' content changes as the work arrives) the title follows what is at the top
  useLayoutEffect(look);
  const step = (d: -1 | 1) => { const next = sections[at + d]; if (next) { onInView(next); onSeen(next); scrollTo(next); } };
  return (
    <aside className="sp-side" id={id} aria-label="Side panel: the agent's tasks and sources">
      <header className="sp-head">
        <span className="sp-title" aria-live="polite">{SECTION_TITLE[inView]}</span>
        <span className="sp-head-keys">
          {sections.length > 1 ? <>
            <button type="button" className="sw-icon-btn sp-key" aria-label="Previous section" title="Previous section" disabled={at === 0} onClick={() => step(-1)}><ChevronLeft size={15} aria-hidden /></button>
            <button type="button" className="sw-icon-btn sp-key" aria-label="Next section" title="Next section" disabled={at === sections.length - 1} onClick={() => step(1)}><ChevronRight size={15} aria-hidden /></button>
          </> : null}
          <button type="button" className="sw-icon-btn sp-key" aria-label="Close the side panel" title="Close the side panel (it stays closed for this conversation until you open it again)" onClick={onClose}><X size={14} aria-hidden /></button>
        </span>
      </header>
      <div className="sp-body" ref={body} onScroll={look} onWheel={own} onTouchStart={own} onPointerDown={own} onKeyDown={own}>
        {sections.map((s) => (
          <section key={s} className={`sp-section s-${s}${quiet.includes(s) ? ' is-quiet' : ''}`} data-side-section={s} aria-label={SECTION_TITLE[s]}>
            {sections.length > 1 ? (
              <h3 className="sp-section-title">
                {SECTION_TITLE[s]}
                {counts[s] !== undefined ? <span className="fr-count">{counts[s]}</span> : null}
                {unseen.includes(s) ? <i className="sp-new" role="img" aria-label="new since you looked" title="New since you looked" /> : null}
              </h3>
            ) : null}
            {bodies[s]}
          </section>
        ))}
      </div>
    </aside>
  );
}

