import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, ExternalLink, Plus, RefreshCw, Rss } from 'lucide-react';
import { AgentOrb } from '../components/AgentOrb';
import { AgentMark, ProviderTag, identStyle } from '../teams/identity';
import { announce, onChange } from '../panels/bus';
import { agentsQuery, sharedQuery, useShared } from '../queries/shared';
import { useApp } from '../store';
import { moduleOn } from '../modules';
import { wsApi, type TaskItem, type TaskList } from './api';
import { buildCrew, seenQuery, since, stateLine, WHERE, type CrewMember } from './crew';
import { dock, docks } from './dock';
import { ACTIVE_DAYS, activeProjects, agoWord, clockParts, isHomeList, HOME_LIST_TITLE, newsBuckets, openTodos, todoWords, untilNextSecond, VIA_WORD, type HomeProject, type NewsItem, type OpenTodo } from './homeData';
import { HomeLight, Ribbon, useGlassPointer, useHomeLive } from './HomeGlass';
import { DigestView } from './HomeDigest';
import { HomeIssues } from '../issues/HomeIssues';
import { HomeUpdates } from '../agents/updates';
import { NewsReaderButton, newsQuery } from './NewsReader';
import type { DigestEntry } from '@shared/digest';
import { useLiveProjects } from './hooks';
import { managedStatusQuery, useManagedStatus } from './ideQueries';
import { hasTeams, workspaceIcon } from './LibraryRail';
import { useWorkspaces } from './store';
import { startingPoints } from './templates';
import { useConnectedUsage, useUsageHistory } from '../platform/hooks';
import { homeUsageFigures, type UsageFigure } from '../platform/usage-pace-view';
import '../styles/home.css';
import '../styles/home-glass.css';

/**
 * Home (the owner, 2026-11-07 Later that day: "I want this to be a dashboard like
 * interface, not more panels."). Shown in the dock's place when no workspace is open: one composition on the backdrop,
 * not framed panels. The band across the top carries the threads as orb cards and the clock; a strip of figures under
 * it; then the news, the projects and the to-do list as regions divided by hairlines. The starting points stay on it
 * as chips under the clock, since a workspace is still how tools are arranged (AGENTS.md rule 7).
 *
 * Every region is a real reading, and one that didn't load says so with a way to try again: the clock is the PC's; threads are the crew the strip
 * shows (GET /api/agents and GET /api/managed/status; crew.ts says the windows); projects are GET /api/home/projects,
 * the 30-day rule applied again here; the to-do list is the app's checklists (GET /api/tasks); the news is
 * GET /api/home/news, the service's cache of the sources in data/config.json. Opening a thread or a project is a layout
 * action (a workspace is switched to or made, a panel opened); ticking or adding a to-do item changes that checklist and
 * nothing else. Nothing here sends, starts, grants or retargets anything.
 */
const HomeUsage = lazy(() => import('../panels/UsagePanel').then(m => ({ default: m.HomeUsage })));
const projectsQuery = sharedQuery(() => wsApi.homeProjects(), () => 60_000);
const listsQuery = sharedQuery(() => wsApi.lists().then((r) => r.lists), () => 15_000);
const digestQuery = sharedQuery(() => wsApi.digest(), () => 60_000);

const HELD = new Map<string, number>();
const SHOW = { threads: 12, projects: 10, todos: 9, today: 10, week: 12 } as const;

/**
 * Where a click lands: the active workspace when there is one, else the most recently changed workspace no other window
 * shows, else a new Empty one (a layout action: AGENTS.md rule 7; dock.ts showForHome). Answers whether the dock is ready
 * for a panel, once it is. The panel then opens through the main window's dock by name: Home is the main window's, and the
 * window used last (where `dock.open` goes) can be a workspace window, since a click on Home marks no dock.
 */
function inWorkspace(projectId: string | null): Promise<boolean> {
  return dock.showForHome(projectId);
}

/** A minute-ticking "now", for ages that read the same on every row. */
function useMinute(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, []);
  return now;
}

export function Home({ first }: { first: boolean }) {
  const threads = useThreads();
  const { data: projects, error: projectsError } = useShared(projectsQuery, true);
  const { data: lists, error: listsError } = useShared(listsQuery, true);
  // the AI news module switched off (upgrade plan 1.10): no region, no figure, and its route is never asked
  const newsOn = moduleOn('news');
  const { data: news, error: newsError } = useShared(newsQuery, newsOn);
  const now = useMinute();
  const activeRows = useMemo(() => (projects ? activeProjects(projects.projects, now) : []), [projects, now]);
  const todos = useMemo(() => openTodos(lists ?? []), [lists]);
  const buckets = useMemo(() => newsBuckets(news?.items ?? [], now), [news, now]);
  // what is left this week per connected provider, with its pace (upgrade plan 3.5): the same reads as the navigation's rows
  const { data: connected } = useConnectedUsage();
  const { data: usageHistory } = useUsageHistory();
  const usage = useMemo(() => homeUsageFigures(connected, usageHistory, now), [connected, usageHistory, now]);
  // the stage (2026-11-09, the glass look the owner approved): pools of light behind Home's sheet of glass, and a light
  // under the pointer on whichever glass card it is over (HomeGlass.tsx, home-glass.css)
  const stage = useRef<HTMLDivElement>(null);
  useGlassPointer(stage);
  useHomeLive(stage);
  return (
    <div className="hm-stage" ref={stage}>
      <HomeLight />
      <div className="hm" aria-label="Home">
        {/* the band (recomposed 2026-11-09): the clock, the five figures, the starting points; the threads have the row under it
            to themselves, so no card is cut off where the clock begins */}
        <header className="hm-band">
          <Clock />
          <Figures threads={threads} projects={projects ? activeRows.length : undefined} quiet={projects?.quiet} todos={lists ? todos.length : undefined} dueToday={lists ? todoWords(todos, now) : undefined} newsToday={news?.enabled ? buckets.today.length : undefined} newsOff={news ? !news.enabled : undefined} news={newsOn} usage={usage} />
          <Starts first={first} />
        </header>
        <HomeUpdates />
        <Continue threads={threads} top={activeRows[0]} now={now} />
        <SinceLastHere names={threads.names} now={now} />
        <Threads view={threads} />
        <Suspense fallback={null}><HomeUsage /></Suspense>
        {/* Open issues (2026-11-20, mock D): drawn only with the issues module on and an open issue somewhere */}
        <HomeIssues />
        <div className={`hm-body${newsOn ? '' : ' no-news'}`}>
          {newsOn ? <News data={news} error={newsError} buckets={buckets} now={now} /> : null}
          <Projects data={projects} rows={activeRows} error={projectsError} now={now} />
          <Todo lists={lists} error={listsError} todos={todos} now={now} />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- continue: the way back to the last workspace, under the ribbon

/**
 * The card under the band: the workspace shown last (else the one changed last) with a button back to it, and the
 * project touched most recently with a button to open it. Both are layout actions (AGENTS.md rule 7). The ribbon across
 * it draws the threads the row below lists, so it shows nothing the cards do not.
 */
function Continue({ threads, top, now }: { threads: ThreadsView; top?: HomeProject; now: number }) {
  const workspaces = useWorkspaces((s) => s.workspaces);
  const lastId = useWorkspaces((s) => s.prefs.activeWorkspaceId);
  const last = useMemo(() => workspaces.find((w) => w.id === lastId) ?? [...workspaces].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0], [workspaces, lastId]);
  if (!last && !top) return null;
  const openProject = (p: HomeProject) => void inWorkspace(p.id).then((ok) => ok && docks.main.open('projects', { projectId: p.id }));
  const title = last ? last.name : top ? top.name : '';
  const what = last ? `Workspace · changed ${agoWord(since(last.updatedAt, now))}` : top ? `Project · touched ${agoWord(since(top.touchedAt, now))}` : '';
  return (
    <section className="hm-continue hm-glass" aria-label="Continue">
      <Ribbon members={threads.members} />
      <div className="hm-continue-text">
        <span className="hm-continue-label">Continue</span>
        <b title={title}>{title}</b>
        <span className="hm-continue-sub">{what}{threads.ready && threads.working ? ` · ${threads.working} working` : ''}</span>
      </div>
      <div className="hm-continue-acts">
        {last ? <button className="hm-go" onClick={() => void dock.switchTo(last.id)} title={`Back to ${last.name}`}>Continue</button> : null}
        {top ? <button className={last ? 'hm-ghost' : 'hm-go'} onClick={() => openProject(top)} title={`Open the project touched last: ${top.name}`}>Open {top.name}</button> : null}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- since you were last here (upgrade plan 2.5)

/**
 * What each thread did while the owner was away (GET /api/home/digest, from what the service already records), shown above the
 * thread cards only when there is something to show. A line opens its conversation as a thread card does; "Seen" moves
 * the digest's start to now (POST /api/home/digest/seen) and the region clears at once.
 */
function SinceLastHere({ names, now }: { names: ReadonlyMap<string, string>; now: number }) {
  const { data } = useShared(digestQuery, true);
  const toast = useApp((s) => s.toast);
  const [clearedAt, setClearedAt] = useState<string>();
  const open = (e: DigestEntry) => void inWorkspace(e.projectId ?? null).then((ok) => ok && docks.main.open('conversation', { sessionKey: e.key, title: e.title }));
  const seen = () => {
    setClearedAt(new Date().toISOString());
    void wsApi.digestSeen().then(() => digestQuery.refresh(), (err: Error) => toast(err.message, 'danger'));
  };
  return <DigestView digest={data} clearedAt={clearedAt} names={names} now={now} onOpen={open} onSeen={seen} />;
}

// ---------------------------------------------------------------- the clock (the PC's time, ticking on the second)

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let t = 0;
    const tick = () => {
      const d = new Date();
      setNow(d);
      t = window.setTimeout(tick, untilNextSecond(d.getTime()));
    };
    t = window.setTimeout(tick, untilNextSecond(Date.now()));
    return () => window.clearTimeout(t);
  }, []);
  const c = clockParts(now);
  return (
    <div className="hm-clock" role="group" aria-label="Time and date">
      <time className="hm-time" dateTime={c.iso}>
        <b>{c.time}</b>
        <span className="hm-time-side">
          {c.period ? <span className="hm-period">{c.period}</span> : null}
          <small aria-hidden>{c.seconds}</small>
        </span>
      </time>
      <div className="hm-date">
        <b>{c.weekday}</b>
        <span>{c.date}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- starting points (a workspace is still how tools are arranged)

function Starts({ first }: { first: boolean }) {
  const [more, setMore] = useState(false);
  const [team, setTeam] = useState(false);
  const saved = useWorkspaces((s) => s.prefs.templates);
  useEffect(() => {
    void hasTeams().then(setTeam);
  }, []);
  const starts = startingPoints(saved ?? [], team);
  const shown = more ? [...starts.main, ...starts.more] : starts.main;
  // the workspaces that exist come first (2026-11-09: the app opens on Home, so the way back is here as well as in the
  // navigation), the one shown last leading; the starting points under them make new ones
  const workspaces = useWorkspaces((s) => s.workspaces);
  const lastId = useWorkspaces((s) => s.prefs.activeWorkspaceId);
  const yours = useMemo(() => [...workspaces].sort((a, b) => (a.id === lastId ? -1 : b.id === lastId ? 1 : b.updatedAt.localeCompare(a.updatedAt))).slice(0, 4), [workspaces, lastId]);
  return (
    <nav className="hm-starts" aria-label="Open a workspace">
      {yours.length ? <span className="hm-starts-label">Your workspaces</span> : null}
      {yours.map((w) => {
        const Icon = workspaceIcon(w.icon);
        return (
          <button key={w.id} className="hm-start ws" onClick={() => void dock.switchTo(w.id)} title={`Back to ${w.name}${w.id === lastId ? ' (shown last)' : ''}`}>
            <Icon size={13} aria-hidden />
            <b>{w.name}</b>
            {w.id === lastId ? <span>last</span> : null}
          </button>
        );
      })}
      <span className="hm-starts-label">{first ? 'Open your first workspace' : 'New workspace'}</span>
      {shown.map((t) => {
        const Icon = workspaceIcon(t.icon);
        return (
          <button key={t.id} className="hm-start" onClick={() => void dock.createFromTemplate(t.id)} title={`${t.description}${t.user ? ' A starting point you saved.' : ''}`}>
            <Icon size={13} aria-hidden />
            <b>{t.name}</b>
            <span>{t.count ? `${t.count} tool${t.count === 1 ? '' : 's'}` : 'empty'}</span>
          </button>
        );
      })}
      {starts.more.length ? (
        <button className="hm-start more" onClick={() => setMore((m) => !m)} aria-expanded={more}>
          {more ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
          <b>{more ? 'Fewer' : 'More'}</b>
          <span>{more ? '' : `${starts.more.length} more`}</span>
        </button>
      ) : null}
    </nav>
  );
}

// ---------------------------------------------------------------- the region label: a title, a count, a way to try a failed read again

/** A read that failed, with its way back (2026-12-23: the labels showed "as of 14:05" and "not read"). The reason is the tooltip. */
export function Retry({ error, on, kept }: { error: string; on: () => void; /** An earlier reading is still shown. */ kept?: boolean }) {
  return <span className="hm-retry" role="status" title={error}>{kept ? 'Couldn’t refresh.' : 'Couldn’t load.'} <button type="button" className="ide-link" onClick={on}>Try again</button></span>;
}

function Label({ title, count, failed, actions }: { title: string; count?: string; /** Shown only when the newest read failed. */ failed?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="hm-label">
      <h2>{title}</h2>
      {count ? <span className="hm-count">{count}</span> : null}
      <span className="hm-from">{failed}</span>
      {actions}
    </div>
  );
}

// ---------------------------------------------------------------- threads: the crew, every project, as orb cards across the band

interface ThreadsView {
  ready: boolean;
  members: CrewMember[];
  total: number;
  working: number;
  waiting: number;
  error?: string;
  names: Map<string, string>;
}

function useThreads(): ThreadsView {
  const { data: status, error: statusError } = useManagedStatus(true);
  const { data: list, error } = useShared(agentsQuery, true);
  const { data: seen } = useShared(seenQuery, true);
  const projects = useLiveProjects();
  const names = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const crew = useMemo(() => buildCrew({ agents: list?.agents, sessions: status?.sessions, projectNames: names, held: HELD, marks: seen?.marks }), [list, status, names, seen]);
  return { ready: !!status || !!list, members: crew.members.slice(0, SHOW.threads), total: crew.total, working: crew.counts.working, waiting: crew.counts.waiting, error: error ?? statusError, names };
}

/** The empty row's one action: New agent, in the workspace a click on Home lands in. Opening it starts nothing. */
export const newAgentFromHome = (): Promise<unknown> => inWorkspace(null).then((ok) => ok && docks.main.open('new-managed', {}));

export function Threads({ view }: { view: ThreadsView }) {
  const open = (m: CrewMember) => void inWorkspace(m.projectId ?? null).then((ok) => ok && docks.main.open('conversation', { sessionKey: m.sessionKey, title: m.name }));
  const failed = view.error ? <Retry error={view.error} kept={view.ready} on={() => { agentsQuery.refresh(); managedStatusQuery.refresh(); }} /> : undefined;
  const count = view.ready ? `${view.working} working · ${view.total} open${view.waiting ? ` · ${view.waiting} need${view.waiting === 1 ? 's' : ''} you` : ''}` : undefined;
  return (
    <section className="hm-sec hm-threads" aria-label="Active threads">
      <Label title="Active threads" count={count} failed={view.ready ? failed : undefined} />
      {!view.ready ? <p className="hm-empty">{failed ?? 'Loading…'}</p> : !view.members.length ? <p className="hm-empty">Nothing running yet. <button type="button" className="ide-link" onClick={() => void newAgentFromHome()}>Start an agent</button></p> : (
        <ul className="hm-cards" role="list">
          {view.members.map((m, i) => (
            <li key={m.key} className={`hm-card t-${m.tone}`} style={{ ...identStyle(m.slot), ['--hm-i' as string]: i }}>
              <button className="hm-row hm-thread" onClick={() => open(m)} title={`${m.name} · ${m.state}${m.lastActivityAt ? `, last activity ${new Date(m.lastActivityAt).toLocaleString()}` : ''}\nClick to open its conversation.`}>
                <AgentOrb slot={m.slot} tone={m.tone} size={44} />
                <span className="hm-row-text">
                  <span className="hm-row-name"><b>{m.name}</b><AgentMark slot={m.slot} size={9} /></span>
                  <span className="hm-row-sub"><i className={`fr-dot t-${m.tone}`} aria-hidden />{stateLine(m)}</span>
                  <span className="hm-row-meta"><ProviderTag provider={m.provider} /> <span>{m.origin ? WHERE[m.origin] : ''}{m.projectId && view.names.get(m.projectId) ? ` · ${view.names.get(m.projectId)}` : ''}</span></span>
                  {m.tone === 'busy' || m.tone === 'tools' ? <span className="fr-trace hm-trace" aria-hidden /> : null}
                </span>
              </button>
            </li>
          ))}
          {view.total > view.members.length ? <li className="hm-card-more">+{view.total - view.members.length} more open</li> : null}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- the figures: one strip of numbers under the band

function Figures({ threads, projects, quiet, todos, dueToday, newsToday, newsOff, news, usage }: { threads: ThreadsView; projects?: number; quiet?: number; todos?: number; dueToday?: string; newsToday?: number; newsOff?: boolean; news: boolean; usage: UsageFigure[] }) {
  const n = (v: number | undefined) => (v === undefined ? '–' : String(v));
  const figures: Array<{ id: string; value: string; label: string; note?: string; tone?: 'busy' | 'waits' | 'stale'; title?: string }> = [
    { id: 'working', value: threads.ready ? n(threads.working) : '–', label: 'working now', tone: threads.working ? 'busy' : undefined },
    { id: 'open', value: threads.ready ? n(threads.total) : '–', label: 'threads open', note: threads.waiting ? `${threads.waiting} need${threads.waiting === 1 ? 's' : ''} you` : undefined, tone: threads.waiting ? 'waits' : undefined },
    { id: 'projects', value: n(projects), label: `projects active`, note: quiet ? `${quiet} quiet` : `last ${ACTIVE_DAYS} days` },
    { id: 'todos', value: n(todos), label: 'to-dos open', note: dueToday?.includes('due') ? dueToday.split(' · ')[1] : undefined },
    // no figure for a module that is switched off (upgrade plan 1.10)
    ...(news ? [{ id: 'news', value: newsOff ? 'off' : n(newsToday), label: 'news today', note: newsOff ? 'reader off' : undefined }] : []),
    // what is left this week per connected provider, its pace under it; a stale figure steps back (upgrade plan 3.5)
    ...usage.map((u) => ({ id: `usage-${u.id}`, value: u.value, label: u.label, note: u.note, title: u.title, tone: u.stale ? ('stale' as const) : u.high ? ('waits' as const) : undefined })),
  ];
  return (
    <ul className={`hm-figures${news ? '' : ' no-news'}`} role="list" aria-label="At a glance" style={{ ['--hm-figs' as string]: figures.length }}>
      {figures.map((f) => (
        <li key={f.id} className={`hm-figure${f.tone ? ` t-${f.tone}` : ''}`} title={f.title}>
          <b>{f.value}</b>
          <span>{f.label}</span>
          {f.note ? <em>{f.note}</em> : null}
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- projects touched within 30 days

export function Projects({ data, rows, error, now }: { data?: { checkedAt: string; days: number; quiet: number }; rows: HomeProject[]; error?: string; now: number }) {
  const shown = rows.slice(0, SHOW.projects);
  const failed = error ? <Retry error={error} kept={!!data} on={() => projectsQuery.refresh()} /> : undefined;
  const open = (p: HomeProject) => void inWorkspace(p.id).then((ok) => ok && docks.main.open('projects', { projectId: p.id }));
  // how much of the 30-day window is left: a full bar was touched just now
  const fill = (iso: string) => Math.max(0.04, Math.min(1, 1 - (now - Date.parse(iso)) / (data?.days ?? ACTIVE_DAYS) / 86_400_000));
  return (
    <section className="hm-sec hm-projects" aria-label="Active projects">
      <Label title="Active projects" count={data ? `${rows.length} in the last ${data.days} days${data.quiet ? ` · ${data.quiet} quiet` : ''}` : undefined} failed={data ? failed : undefined} />
      {!data ? <p className="hm-empty">{failed ?? 'Loading…'}</p> : !shown.length ? <p className="hm-empty">No project has been touched in the last {data.days} days.{data.quiet ? ` ${data.quiet} registered project${data.quiet === 1 ? ' is' : 's are'} quiet.` : ''}</p> : (
        <ul className="hm-list" role="list">
          {shown.map((p) => (
            <li key={p.id}>
              <button className="hm-row hm-proj" onClick={() => open(p)} title={`${p.name}${p.description ? ` · ${p.description}` : ''}\nTouched ${new Date(p.touchedAt).toLocaleString()} by ${VIA_WORD[p.via]}.${p.evidence ? `\n${p.evidence}` : ''}\nClick to open the project.`}>
                <span className="hm-row-text">
                  <span className="hm-row-name"><b>{p.name}</b>{p.working ? <span className="hm-live">{p.working} working</span> : null}{p.idle ? <span className="hm-idle">{p.idle} idle</span> : null}</span>
                  <span className="hm-row-sub">touched {agoWord(since(p.touchedAt, now))} · {VIA_WORD[p.via]}{p.lastCommit ? <em> · {p.lastCommit.subject}</em> : null}</span>
                  <span className="hm-recency" aria-hidden><i style={{ width: `${Math.round(fill(p.touchedAt) * 100)}%` }} /></span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {rows.length > shown.length ? <p className="hm-more">{rows.length - shown.length} more</p> : null}
    </section>
  );
}

// ---------------------------------------------------------------- the to-do list: the app's checklists

const toInput = (items: TaskItem[]) => items.map(({ id, text, done, ref, createdAt, doneAt, remindAt }) => ({ id, text, done, ...(ref ? { ref } : {}), createdAt, ...(doneAt ? { doneAt } : {}), remindAt: remindAt ?? null }));

function Todo({ lists, error, todos, now }: { lists?: TaskList[]; error?: string; todos: OpenTodo[]; now: number }) {
  const toast = useApp((s) => s.toast);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => onChange('tasks', () => listsQuery.refresh()), []);
  const shown = todos.slice(0, SHOW.todos);
  const failed = error ? <Retry error={error} kept={!!lists} on={() => listsQuery.refresh()} /> : undefined;

  /** One change to one list, retried once on the current revision if another window changed it meanwhile. */
  const change = useCallback(async (list: TaskList, op: (items: TaskItem[]) => TaskItem[]) => {
    let base = list;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const next = await wsApi.updateList(base.id, base.revision, { items: toInput(op(base.items)) });
        listsQuery.set((listsQuery.get().data ?? []).map((l) => (l.id === next.id ? next : l)));
        announce('tasks', 'home');
        return;
      } catch (err) {
        const current = (err as { data?: { current?: TaskList } }).data?.current;
        if (!current || attempt) {
          toast((err as Error).message, 'danger');
          return;
        }
        base = current;
      }
    }
  }, [toast]);

  // the row shows its check filled and its text struck while the change is on its way; the list's next reading drops it
  const [going, setGoing] = useState<ReadonlySet<string>>(new Set());
  const toggle = (t: OpenTodo) => {
    const id = `${t.list.id}:${t.item.id}`;
    setGoing((g) => new Set(g).add(id));
    void change(t.list, (items) => items.map((i) => (i.id === t.item.id ? { ...i, done: true, doneAt: new Date().toISOString() } : i))).finally(() => setGoing((g) => {
      const next = new Set(g);
      next.delete(id);
      return next;
    }));
  };
  const add = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      const home = (lists ?? []).find(isHomeList);
      if (home) await change(home, (items) => [...items, { id: `item_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`, text: value, done: false, createdAt: new Date().toISOString() }]);
      else {
        const made = await wsApi.createList({ title: HOME_LIST_TITLE, items: [{ text: value }] });
        listsQuery.set([made, ...(listsQuery.get().data ?? [])]);
        announce('tasks', 'home');
      }
      setText('');
      input.current?.focus();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  const openAll = () => void inWorkspace(null).then((ok) => ok && docks.main.open('tasks', {}));
  return (
    <section className="hm-sec hm-todo" aria-label="To-do">
      <Label title="To-do" count={lists ? todoWords(todos, now) : undefined} failed={lists ? failed : undefined}
        actions={<button className="sw-icon-btn hm-sec-act" onClick={openAll} title="Every checklist, in the Tasks panel" aria-label="Open the Tasks panel"><ExternalLink size={13} /></button>} />
      {!lists ? <p className="hm-empty">{failed ?? 'Loading…'}</p> : !shown.length ? <p className="hm-empty">Nothing to do. Add the first item below. It goes in a checklist named “{HOME_LIST_TITLE}”, which the Tasks panel shows too.</p> : (
        <ul className="hm-list hm-todos" role="list">
          {shown.map((t) => (
            <li key={`${t.list.id}:${t.item.id}`}>
              <button className={`hm-row hm-task${going.has(`${t.list.id}:${t.item.id}`) ? ' going' : ''}`} onClick={() => toggle(t)} title={`${t.item.text}\nIn “${t.list.title}”. Click to mark it done.`} aria-label={`Mark done: ${t.item.text}`}>
                <span className="hm-check" aria-hidden />
                <span className="hm-row-text">
                  <span className="hm-row-name"><b>{t.item.text}</b></span>
                  <span className="hm-row-sub">{isHomeList(t.list) ? '' : t.list.title}{t.item.remindAt ? <em>{isHomeList(t.list) ? '' : ' · '}reminder {new Date(t.item.remindAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</em> : null}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {todos.length > shown.length ? <p className="hm-more">{todos.length - shown.length} more open</p> : null}
      <form className="hm-add" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <input ref={input} value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a to-do" aria-label="New to-do item" maxLength={2000} disabled={busy || !lists} />
        <button type="submit" className="sw-icon-btn" disabled={busy || !text.trim() || !lists} title="Add" aria-label="Add the item"><Plus size={14} /></button>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------- AI news: the service's cache of the configured sources

type NewsData = NonNullable<ReturnType<typeof newsQuery.get>['data']>;

function News({ data, error, buckets, now }: { data?: NewsData; error?: string; buckets: { today: NewsItem[]; week: NewsItem[] }; now: number }) {
  const toast = useApp((s) => s.toast);
  const refresh = async () => {
    try {
      newsQuery.set(await wsApi.refreshNews());
    } catch (err) {
      toast((err as Error).message, 'danger');
    }
  };
  const failed = data?.feeds.filter((f) => f.error) ?? [];
  const unread = error ? <Retry error={error} kept={!!data} on={() => newsQuery.refresh()} /> : undefined;
  const item = (it: NewsItem) => (
    <li key={it.id}>
      <a className="hm-news-item" href={it.link} target="_blank" rel="noreferrer" title={`${it.title}\n${it.source} · ${new Date(it.publishedAt).toLocaleString()}${it.link ? `\n${it.link}` : ''}`}>
        <span className="hm-news-meta"><b className={it.source.startsWith('r/') ? 'reddit' : undefined}>{it.source}</b><span>{agoWord(since(it.publishedAt, now))}</span></span>
        <span className="hm-news-title">{it.title}</span>
      </a>
    </li>
  );
  return (
    <section className="hm-sec hm-news" aria-label="AI news">
      <Label title="AI news" count={data?.enabled ? `${buckets.today.length} today · ${buckets.week.length} this week` : undefined} failed={data ? unread : undefined}
        actions={data?.enabled ? <button className="sw-icon-btn hm-sec-act" onClick={() => void refresh()} disabled={data.refreshing} title={`Read the ${data.feeds.length} sources now (otherwise every ${data.refreshMinutes} min)`} aria-label="Read the sources now"><RefreshCw size={13} className={data.refreshing ? 'spin' : undefined} /></button> : null} />
      {!data ? <p className="hm-empty">{unread ?? 'Loading…'}</p> : !data.enabled ? (
        <div className="hm-news-off">
          <p>Turn on the reader to fetch titles, links and dates from these sources every {data.refreshMinutes} minutes. No source is contacted while the reader is off.</p>
          <NewsReaderButton enabled={false} />
          <ul className="hm-feeds" role="list">
            {data.feeds.map((f) => <li key={f.url}><Rss size={11} aria-hidden /><b>{f.name}</b><span className="faint">{f.kind === 'page' ? 'page headlines · ' : ''}{f.url}</span></li>)}
          </ul>
          <p className="faint small">Choose which sources to read in Connections under Data sources.</p>
        </div>
      ) : (
        <>
          <NewsReaderButton enabled />
          {data.configChanged ? <p className="hm-note">The source list has changed. The next read uses the new list.</p> : null}
          {!buckets.today.length && !buckets.week.length ? <p className="hm-empty">{data.fetchedAt ? 'Nothing from the last seven days.' : 'The sources have not been read yet.'}{failed.length ? ` ${failed.length} source${failed.length === 1 ? '' : 's'} did not answer.` : ''}</p> : null}
          <div className="hm-news-cols">
            {buckets.today.length ? <div className="hm-news-col"><h3 className="hm-news-h">Today</h3><ul className="hm-news-list" role="list">{buckets.today.slice(0, SHOW.today).map(item)}</ul></div> : null}
            {buckets.week.length ? <div className="hm-news-col"><h3 className="hm-news-h">This week</h3><ul className="hm-news-list" role="list">{buckets.week.slice(0, SHOW.week).map(item)}</ul></div> : null}
          </div>
          <p className="hm-news-foot faint small">
            {data.feeds.length} source{data.feeds.length === 1 ? '' : 's'}{failed.length ? `, ${failed.length} without an answer: ${failed.map((f) => f.name).join(', ')}` : ''}. Titles and links only. Nothing is sent.
          </p>
        </>
      )}
    </section>
  );
}
