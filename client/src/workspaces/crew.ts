import { useMemo } from 'react';
import type { AgentOrigin, AgentSummary } from '@shared/types';
import { sessionStateWord } from '../agents/states';
import type { Backend } from '@shared/unified';
import { IDENTITY_SLOTS } from '@shared/identity';
import { PARTICIPANT_STATE_LABEL, type ParticipantState, type TeamParticipantView, type TeamSnapshot } from '@shared/teams';
import type { CrewTone } from '../components/AgentOrb';
import { agentsQuery, sharedQuery, useShared } from '../queries/shared';
import { useTeam } from '../teams/teams-api';
import { wsApi, type SeenMark } from './api';
import { useLiveProjects } from './hooks';
import { rosterSlots } from './identity';
import { useManagedStatus } from './ideQueries';
import { useWorkspaces } from './store';

/**
 * The workspace's crew (2026-10-30, the workspace frame; 2026-11-03, the owner’s real sessions): one list of who is on the work,
 * for the agent strip, the navigation's crew card, the top bar and the status bar. A workspace bound to a team shows its
 * teammates. Any other shows its project's sessions (or every project's), merged from two readings:
 * - the sessions the app observes (GET /api/agents: the Claude and Codex desktop apps, the CLIs, headless runs) that are
 *   working, or idle or active with activity in the last 24 hours;
 * - the agents the app started itself (GET /api/managed/status) that are in a turn or changed in the last 7 days. The
 *   rest, finished and untouched for longer, are `older`: the hook for a "+N older" fold (not shown yet).
 * Working first, then waiting for the owner, then the most recent; the strip shows twelve, the counts cover them all. Each
 * member carries only what the app knows: its title (never an invented callsign), provider, where it runs, project, state,
 * last activity and identity slot. Reading it sends, starts and changes nothing.
 */
export interface CrewMember {
  key: string;
  /** teammate: a team's participant; agent: an agent the app started (managed); session: a session the app observes. */
  kind: 'teammate' | 'agent' | 'session';
  id: string;
  sessionId: string;
  /** "provider:id": the conversation a click opens. */
  sessionKey: string;
  provider: Backend;
  /** Where it runs (a desktop app, a CLI, Agentic OS); a teammate has none of its own. */
  origin?: AgentOrigin;
  name: string;
  role: string;
  model: string;
  projectId?: string;
  slot: number;
  tone: CrewTone;
  /** Its state in a word or two: "working", "idle", "needs approval". */
  state: string;
  /** When it last did something, as its record or transcript says (agents and sessions). */
  lastActivityAt?: string;
  doing: string;
  /** Tasks it owns on the team's board (cancelled ones left out), when it owns any. */
  tasks?: { done: number; of: number };
  /** Its last turn ended and the owner has not looked at its conversation since (2026-11-06, "finished · new"). */
  fresh?: boolean;
  /** The record it was read from, for its menu (open, pin, remove). */
  participant?: TeamParticipantView;
  session?: Session;
  agent?: AgentSummary;
}

export type Session = NonNullable<ReturnType<typeof useManagedStatus>['data']>['sessions'][number];
export interface CrewCounts {
  working: number;
  waiting: number;
}
/** team: a team's members; all: observed sessions and managed agents; managed: the observed list has not loaded (or failed), so the numbers are managed agents only. */
export type CrewScope = 'team' | 'all' | 'managed';

const HOUR = 3_600_000;
/** An observed session that is not working stays this long after its last activity. */
export const OBSERVED_WINDOW_MS = 24 * HOUR;
/** A managed agent that is not in a turn stays this long after it last changed; then it is `older`. */
export const MANAGED_WINDOW_MS = 7 * 24 * HOUR;
/** The most cards the strip shows. */
export const CREW_SHOWN = 12;

const ACTIVE = new Set(['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested']);
const TEAM_TONE: Partial<Record<ParticipantState, CrewTone>> = { working: 'busy', preparing: 'busy', 'running-tools': 'tools', 'waiting-approval': 'waits', conflict: 'waits', blocked: 'bad', paused: 'off', removed: 'off' };
const PROVIDER: Record<Backend, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini', grok: 'Grok', cursor: 'Cursor (removed)', opencode: 'OpenCode', local: 'Local' };
const MANAGED_STATE: Record<string, string> = { starting: 'starting', running: 'working', 'interrupt-requested': 'stopping', 'awaiting-approval': 'waiting for you · approval', 'awaiting-input': 'waiting for you · answer', idle: 'idle', finished: 'finished', interrupted: 'interrupted', failed: 'failed', unknown: 'state unknown' };
/** Where a session runs, beside its provider mark (the mark already names the provider). */
export const WHERE: Record<AgentOrigin, string> = { 'agentic-os': 'Lattice Aspect', 'claude-desktop': 'desktop app', 'claude-cli': 'CLI', 'claude-headless': 'headless run', 'claude-background': 'background run', 'codex-desktop': 'desktop app', 'codex-cli': 'CLI', 'codex-other': 'other client', 'antigravity-desktop': 'desktop app', 'antigravity-cli': 'CLI', 'grok-cli': 'CLI', 'cursor-desktop': 'desktop app', unknown: 'session' };

export function teamCrew(team: TeamSnapshot): CrewMember[] {
  return team.participants.filter((p) => p.state !== 'removed').map((p) => {
    const owned = team.tasks.filter((t) => t.ownerId === p.id && t.status !== 'cancelled');
    const current = p.currentTask ? team.tasks.find((t) => t.id === p.currentTask) : undefined;
    return {
      key: `t:${p.id}`, kind: 'teammate', id: p.id, sessionId: p.sessionId, sessionKey: `${p.provider}:${p.sessionId}`, provider: p.provider, name: `@${p.handle}`, role: p.role, model: p.model, slot: p.color,
      tone: p.available === false ? 'bad' : TEAM_TONE[p.state] ?? 'idle',
      state: PARTICIPANT_STATE_LABEL[p.state],
      doing: current ? `T${current.number} · ${current.title}` : p.detail,
      tasks: owned.length ? { done: owned.filter((t) => t.status === 'done').length, of: owned.length } : undefined,
      participant: p,
    };
  });
}

/**
 * A team-bound workspace's crew (2026-11-06, one count everywhere): every teammate is shown, but only those with a live
 * session are counted, by the same rule as an agent the app started: in a turn, or its managed session changed in the last
 * MANAGED_WINDOW_MS (read from GET /api/managed/status; until that loads, only those in a turn count). A teammate whose
 * session is idle and untouched for longer, archived or missing is on the team, not open. Working and waiting are counted
 * among the open ones, so "N needs you" never exceeds "N open". `provider` narrows it as the Agents panel's filter does.
 */
export function buildTeamCrew(input: { team: TeamSnapshot; sessions?: readonly Session[]; now?: number; provider?: Backend }): { members: CrewMember[]; total: number; counts: CrewCounts; open: CrewMember[] } {
  const { team, now = Date.now(), provider } = input;
  const updated = new Map((input.sessions ?? []).map((s) => [s.id, s.updatedAt]));
  const members = teamCrew(team).filter((m) => !provider || m.provider === provider);
  const open = members.filter((m) => ACTIVE.has(m.participant?.execution ?? '') || recent(updated.get(m.sessionId), MANAGED_WINDOW_MS, now));
  return { members, total: open.length, counts: crewCounts(open), open };
}

/** A card's name: the agent's title without a leading "<its project> · ", which the card's place already says. */
export function crewName(title: string, projectName?: string): string {
  const prefix = projectName ? `${projectName} · ` : '';
  return prefix && title.startsWith(prefix) && title.length > prefix.length ? title.slice(prefix.length) : title;
}

const recent = (iso: string | undefined, window: number, now: number) => {
  const t = iso ? Date.parse(iso) : NaN;
  return !Number.isNaN(t) && now - t <= window;
};
const inProject = (a: AgentSummary, projectId?: string) => !projectId || (a.memberships?.length ? a.memberships.some((m) => m.projectId === projectId) : a.projectId === projectId);

/**
 * The observed sessions the crew counts: working, or idle or active within OBSERVED_WINDOW_MS. Not the app's own agents
 * (they come from the managed list, with their full state), nor an archived conversation or an earlier session of one that
 * continues in a newer session, unless it is working.
 */
export function observedSessions(agents: readonly AgentSummary[], projectId: string | undefined, now: number, managedKeys: ReadonlySet<string> = new Set()): AgentSummary[] {
  return agents.filter((a) => {
    if (a.managedId || managedKeys.has(a.key) || !inProject(a, projectId)) return false;
    if (a.state === 'working') return true;
    if (a.app && (a.app.archived || !a.app.current)) return false;
    return (a.state === 'idle' || a.state === 'active') && recent(a.lastActivityAt, OBSERVED_WINDOW_MS, now);
  });
}

/**
 * A session's own slot when nothing else holds it: FNV-1a of its key, so the same session asks for the same slot on every
 * reading and in every window.
 */
export function slotSeed(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % IDENTITY_SLOTS;
}

/**
 * Identity slots for the members shown, independent of the order they are shown in. A managed agent keeps the slot the
 * roster gives it (identity.ts rosterSlots). An observed session keeps the slot it held earlier on this page (`held`) while
 * no one else has it, else takes its seed, else the next free one; sessions shown before choose first, then the oldest.
 * Two cards share a hue only when more than twelve slots are asked for.
 */
export function crewSlots(wanted: ReadonlyArray<{ key: string; seed: number; fixed?: boolean; startedAt?: string }>, held: Map<string, number> = new Map()): Map<string, number> {
  const out = new Map<string, number>(), taken = new Set<number>();
  const take = (key: string, slot: number) => {
    out.set(key, slot);
    taken.add(slot);
  };
  for (const w of wanted) if (w.fixed) take(w.key, w.seed % IDENTITY_SLOTS);
  const rest = wanted.filter((w) => !w.fixed).sort((a, b) => Number(held.has(b.key)) - Number(held.has(a.key)) || (a.startedAt ?? '￿').localeCompare(b.startedAt ?? '￿') || a.key.localeCompare(b.key));
  for (const w of rest) {
    const before = held.get(w.key);
    let slot = before !== undefined && !taken.has(before) ? before : w.seed;
    // every slot is taken: it keeps its own, sharing a hue
    if (taken.size >= IDENTITY_SLOTS) slot = before ?? w.seed;
    else for (let i = 1; taken.has(slot); i++) slot = (w.seed + i) % IDENTITY_SLOTS;
    take(w.key, slot);
    held.set(w.key, slot);
  }
  return out;
}

const managedTone = (s: Session): CrewTone => (ACTIVE.has(s.execution) ? (s.execution.startsWith('awaiting') ? 'waits' : 'busy') : s.execution === 'failed' ? 'bad' : 'idle');

// ---------------------------------------------------------------- done until seen (2026-11-06, Herdr H4)

/** The "done until seen" marks (server/notifications/seen.ts), read once for every reader. Reading changes nothing. */
export const seenQuery = sharedQuery(() => wsApi.seen(), () => 4000);
export type SeenMarks = Readonly<Record<string, SeenMark>>;

/**
 * Whether an agent the app started finished a turn the owner has not looked at: not in a turn now, and its mark has a turn
 * ended after the last one seen. An observed session has no mark (nothing evidences its turn ended), so it is never new.
 */
export function unseenTurn(s: Pick<Session, 'provider' | 'id' | 'execution'>, marks: SeenMarks | undefined): SeenMark | undefined {
  if (!marks || ACTIVE.has(s.execution)) return undefined;
  const m = marks[`${s.provider}:${s.id}`.toLowerCase()];
  return m && m.turn > m.seenTurn ? m : undefined;
}

/**
 * The session a panel counts as looked at, if any (2026-11-06): a Conversation panel with a session, drawn (its tab in
 * front), in a window that is shown and has the focus. A minimised, hidden or covered (so unfocused) window, or a tab
 * behind another, says nothing, and so clears nothing.
 */
export function lookingAt(p: { type?: string; params?: Readonly<Record<string, unknown>>; visible: boolean; windowVisible: boolean; focused: boolean }): string | undefined {
  const key = p.type === 'conversation' && typeof p.params?.sessionKey === 'string' ? p.params.sessionKey : undefined;
  return key && p.visible && p.windowVisible && p.focused ? key : undefined;
}

function managedMember(s: Session, slot: number, names: ReadonlyMap<string, string>, marks?: SeenMarks): CrewMember {
  const fresh = unseenTurn(s, marks);
  return {
    key: `a:${s.id}`, kind: 'agent', id: s.id, sessionId: s.id, sessionKey: `${s.provider}:${s.id}`, provider: s.provider, origin: 'agentic-os', name: crewName(s.title, s.projectId ? names.get(s.projectId) : undefined), role: PROVIDER[s.provider], model: s.config.model, projectId: s.projectId, slot,
    tone: managedTone(s),
    state: fresh ? `${fresh.state === 'failed' ? 'failed' : 'finished'} · new` : s.execution === 'starting' && s.streamingReply ? 'working' : MANAGED_STATE[s.execution] ?? s.execution.replaceAll('-', ' '),
    lastActivityAt: s.updatedAt,
    doing: `${WHERE['agentic-os']} · ${s.config.model}`,
    session: s,
    ...(fresh ? { fresh: true } : {}),
  };
}

function observedMember(a: AgentSummary, slot: number, names: ReadonlyMap<string, string>): CrewMember {
  const provider = a.provider as Backend;
  return {
    key: `o:${a.key}`, kind: 'session', id: a.sessionId, sessionId: a.sessionId, sessionKey: a.key, provider, origin: a.origin, name: crewName(a.title, a.projectId ? names.get(a.projectId) : undefined), role: PROVIDER[provider] ?? provider, model: a.model ?? '', projectId: a.projectId, slot,
    tone: a.state === 'working' ? 'busy' : 'idle',
    state: sessionStateWord(a.state),
    lastActivityAt: a.lastActivityAt,
    doing: `${WHERE[a.origin] ?? a.origin}${a.model ? ` · ${a.model}` : ''}`,
    agent: a,
  };
}

/** Working, then waiting for you, then finished · new (2026-11-06), then the rest. Only the first two are counted. */
const rank = (m: { tone: CrewTone; fresh?: boolean }) => (m.tone === 'busy' || m.tone === 'tools' ? 0 : m.tone === 'waits' ? 1 : m.fresh ? 2 : 3);

/**
 * The crew outside a team, as plain data: the members to show (working first, then waiting, then finished · new, then the
 * most recent; at most CREW_SHOWN), how many there are in all and what they are doing, and the managed agents folded away
 * as older. `marks` are the "done until seen" marks; without them nothing is new.
 */
export function buildCrew(input: { agents?: readonly AgentSummary[]; sessions?: readonly Session[]; projectId?: string; projectNames?: ReadonlyMap<string, string>; now?: number; held?: Map<string, number>; marks?: SeenMarks }): { members: CrewMember[]; total: number; counts: CrewCounts; older: Session[] } {
  const { projectId, projectNames = new Map(), now = Date.now(), held, marks } = input;
  const roster = rosterSlots(input.sessions ?? [], projectId);
  const current = roster.filter(({ session: s }) => ACTIVE.has(s.execution) || recent(s.updatedAt, MANAGED_WINDOW_MS, now));
  const older = roster.filter((r) => !current.includes(r)).map((r) => r.session);
  const managedKeys = new Set(roster.flatMap(({ session: s }) => [s.key, ...(s.binding?.nativeId ? [`${s.provider}:${s.binding.nativeId}`] : [])]));
  const observed = observedSessions(input.agents ?? [], projectId, now, managedKeys);
  const all = [
    ...current.map(({ session: s, slot }) => ({ key: `a:${s.id}`, seed: slot, fixed: true, tone: managedTone(s), fresh: !!unseenTurn(s, marks), at: s.updatedAt, make: (n: number) => managedMember(s, n, projectNames, marks) })),
    ...observed.map((a) => ({ key: `o:${a.key}`, seed: slotSeed(a.key), startedAt: a.startedAt, tone: (a.state === 'working' ? 'busy' : 'idle') as CrewTone, at: a.lastActivityAt, make: (n: number) => observedMember(a, n, projectNames) })),
  ].sort((a, b) => rank(a) - rank(b) || (b.at ?? '').localeCompare(a.at ?? '') || a.key.localeCompare(b.key));
  const shown = all.slice(0, CREW_SHOWN);
  const slots = crewSlots(shown, held);
  return {
    members: shown.map((w) => w.make(slots.get(w.key) ?? w.seed)),
    total: all.length,
    counts: { working: all.filter((w) => rank(w) === 0).length, waiting: all.filter((w) => rank(w) === 1).length },
    older,
  };
}

/** Slots observed sessions held on this page, so a card keeps its colour as others come and go. */
const HELD = new Map<string, number>();

export interface CrewView {
  members: CrewMember[];
  /** Every member, shown or not. */
  total: number;
  counts: CrewCounts;
  /** Managed agents not in a turn and unchanged for MANAGED_WINDOW_MS: for a "+N older" fold. */
  older: Session[];
  scope: CrewScope;
  teamId?: string;
  projectId?: string;
  ready: boolean;
}

/** The active workspace's crew, its team (when bound to one) and its project. */
export function useCrew(visible = true): CrewView {
  const ws = useWorkspaces((s) => s.workspaces.find((w) => w.id === s.activeId));
  const teamId = ws?.teamId ?? undefined;
  const { data: team } = useTeam(teamId, visible && !!teamId);
  // a team's open count reads its teammates' managed sessions too (buildTeamCrew)
  const { data: status } = useManagedStatus(visible);
  const { data: list } = useShared(agentsQuery, visible && !teamId);
  const { data: seen } = useShared(seenQuery, visible && !teamId);
  const projects = useLiveProjects();
  const names = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const projectId = teamId ? team?.team.projectId : ws?.projectId ?? undefined;
  const built = useMemo(() => (teamId ? undefined : buildCrew({ agents: list?.agents, sessions: status?.sessions, projectId, projectNames: names, held: HELD, marks: seen?.marks })), [teamId, list, status, projectId, names, seen]);
  if (teamId) {
    const crew = team ? buildTeamCrew({ team, sessions: status?.sessions }) : undefined;
    return { members: crew?.members ?? [], total: crew?.total ?? 0, counts: crew?.counts ?? { working: 0, waiting: 0 }, older: [], scope: 'team', teamId, projectId, ready: !!team };
  }
  return { ...built!, scope: list ? 'all' : 'managed', projectId, ready: !!status || !!list };
}

/** Counts for the top bar and the navigation: agents in a turn, and agents waiting for the owner. */
export function crewCounts(members: CrewMember[]): CrewCounts {
  return { working: members.filter((m) => m.tone === 'busy' || m.tone === 'tools').length, waiting: members.filter((m) => m.tone === 'waits').length };
}

/** The crew's words, one place for every surface that counts it (the top bar, the status bar, the Agents header). */
export const workingWord = (n: number) => `${n} working`;
export const openWord = (n: number) => `${n} open`;
export const idleWord = (n: number) => `${n} idle`;
export const needsWord = (n: number) => `${n} need${n === 1 ? 's' : ''} you`;

/**
 * The crew in words, the same in the top bar and the status bar: "2 working · 5 open" and "1 needs you". "Managed" is
 * written only when the numbers count managed agents alone (the observed list has not loaded).
 */
export function crewWords(view: Pick<CrewView, 'counts' | 'total' | 'scope'>): { label: string; needs?: string } {
  const { working, waiting } = view.counts;
  const open = view.total;
  const body = open ? `${working ? workingWord(working) : 'None working'} · ${openWord(open)}` : 'No sessions open';
  return { label: view.scope === 'managed' && open ? `Managed: ${body}` : body, needs: waiting ? needsWord(waiting) : undefined };
}

/**
 * The Agents panel's header (wave 5, daily-use audit F5: "open" was three numbers): the same crew the top bar counts, in
 * the same words, so "N open" means one thing everywhere. When no one is open it says how many sessions sit idle in
 * their apps instead ("15 idle"), never "open" for a different count.
 */
export function crewHeader(view: Pick<CrewView, 'counts' | 'total'>, idle: number): { working?: string; open?: string; idle?: string; needs?: string } {
  const { working, waiting } = view.counts;
  return {
    working: working ? workingWord(working) : undefined,
    open: view.total ? openWord(view.total) : undefined,
    idle: !view.total && idle ? idleWord(idle) : undefined,
    needs: waiting ? needsWord(waiting) : undefined,
  };
}

/** A week: a finished row older than this folds under "N older" in the Agents panel (the crew's own managed window). */
export const FINISHED_FOLD_MS = MANAGED_WINDOW_MS;

/**
 * Finished rows split for the Agents panel's "N older" fold (wave 5): the last week's stay in view, the rest fold, newest
 * first in each. A row with no readable time counts as older.
 */
export function foldFinished<T extends { lastActivityAt?: string }>(rows: readonly T[], now: number, window = FINISHED_FOLD_MS): { recent: T[]; older: T[] } {
  const recentRows: T[] = [], older: T[] = [];
  for (const r of rows) (recent(r.lastActivityAt, window, now) ? recentRows : older).push(r);
  return { recent: recentRows, older };
}

/** "now", "3 min", "2 h", "4 d": how long since a member last did something. */
export function since(iso: string | undefined, now = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return '';
  const m = Math.floor(Math.max(0, now - t) / 60_000);
  if (m < 1) return 'now';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} d`;
}

/** A member's state line: "working · 3 min", "idle · 2 h". */
export function stateLine(m: Pick<CrewMember, 'state' | 'lastActivityAt' | 'kind'>, now = Date.now()): string {
  const ago = m.kind === 'teammate' ? '' : since(m.lastActivityAt, now);
  return ago ? `${m.state} · ${ago}` : m.state;
}
