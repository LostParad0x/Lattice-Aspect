import { useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, MessagesSquare, MoreHorizontal, Pin, PinOff, Plus } from 'lucide-react';
import type { ManagedSession } from '@shared/unified';
import { AgentOrb } from '../components/AgentOrb';
import { AgentMark, ProviderTag, identStyle } from '../teams/identity';
import { stateLine, useCrew, WHERE, type CrewMember } from './crew';
import { dock } from './dock';
import { useManagedStatus } from './ideQueries';
import { openMenuAt, type MenuEntry } from './Menu';
import { agentMenu, teammateMenu } from './NavRail';
import { isPinned, togglePin } from './pins';
import { useWorkspaces } from './store';
import { useLocalServers } from '../agents/LocalServer';
import type { LocalServerState } from '@shared/local-runtimes';

/**
 * The agent strip (2026-10-30, the workspace frame, from the reference Aura showed the owner): the workspace's crew as cards
 * above the panels, each with its orb in its identity hue, its name, its state and how long since it last did something,
 * what it is doing now and, when it owns tasks on the team's board, how many are done. Outside a team the crew is the owner’s
 * real sessions as the app observes them (the Claude and Codex desktop apps, the CLIs) merged with the agents the app
 * started (crew.ts, 2026-11-03), each card naming its session by its own title and showing its provider mark. Shown when
 * the workspace has agents (the owner’s choice: "shown when there are agents, collapsible"); collapsing is remembered in this
 * browser only. Every card opens its agent's own conversation (the owner, 2026-12-23: the chat with the model control was hidden
 * behind the "…" menu); a teammate's card also selects it for the panels that follow the team. New agent opens the same places as the roster's "+". Nothing here sends, starts or grants anything;
 * removing still asks first.
 */
const KEY = 'aos.strip.collapsed';
const readCollapsed = () => {
  try {
    return window.localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
};

/**
 * Counts active (non-archived) managed sessions per persistent agent identity (R5(b)):
 * groups sessions that explicitly share `agentId` or link via `parentSessionId` -> `agentId`,
 * while never auto-merging separate agents that happen to share a title or provider (R5(a)).
 */
export function countActiveAgentSessions(sessions: readonly ManagedSession[] | undefined): Map<string, number> {
  const all = sessions ?? [];
  const byId = new Map<string, ManagedSession>();
  for (const s of all) byId.set(s.id, s);

  const keyBySessionId = new Map<string, string>();
  // Resolve `parentSessionId -> agentId` across ALL retained sessions (including archived
  // intermediate parents) while counting only non-archived active sessions (Verifier P3 #3).
  for (const s of all) {
    const agentId = s.agentId?.trim();
    if (!agentId) continue;
    const visited = new Set<string>();
    let curId: string | undefined = s.id;
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      if (!keyBySessionId.has(curId)) {
        keyBySessionId.set(curId, agentId);
      }
      curId = byId.get(curId)?.parentSessionId;
    }
  }

  const active = all.filter((s) => !s.archivedAt);
  const groupCounts = new Map<string, number>();
  const resolvedGroup = new Map<string, string>();
  for (const s of active) {
    let group = s.agentId?.trim() || keyBySessionId.get(s.id);
    if (!group) {
      const visited = new Set<string>([s.id]);
      let ancestorId = s.parentSessionId;
      while (ancestorId && !visited.has(ancestorId)) {
        visited.add(ancestorId);
        const ancestor = byId.get(ancestorId);
        const found = ancestor?.agentId?.trim() || keyBySessionId.get(ancestorId);
        if (found) {
          group = found;
          break;
        }
        ancestorId = ancestor?.parentSessionId;
      }
    }
    const finalGroup = group ?? s.id;
    resolvedGroup.set(s.id, finalGroup);
    groupCounts.set(finalGroup, (groupCounts.get(finalGroup) ?? 0) + 1);
  }
  const counts = new Map<string, number>();
  for (const s of active) {
    counts.set(s.id, groupCounts.get(resolvedGroup.get(s.id)!) ?? 1);
  }
  return counts;
}

export function AgentStrip() {
  const crew = useCrew();
  const { data: managedStatus } = useManagedStatus();
  const sessionCounts = useMemo(() => countActiveAgentSessions(managedStatus?.sessions), [managedStatus?.sessions]);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const focus = useWorkspaces((s) => (crew.teamId ? s.teamFocus[crew.teamId]?.participantId : undefined));
  // a Local · Strata agent's model server (2026-11-23): its card says plainly when its model is not running; read only while
  // the strip holds such an agent, through the one hook every server block uses
  const local = crew.members.some((m) => localEndpointOf(m) !== undefined);
  const servers = useLocalServers(local);
  if (!crew.members.length) return null;
  const toggle = () => {
    setCollapsed((c) => {
      try {
        window.localStorage.setItem(KEY, c ? '0' : '1');
      } catch {
        // storage unavailable: the choice holds for this page only
      }
      return !c;
    });
  };
  const add = () => (crew.teamId ? dock.open('team', { teamId: crew.teamId }) : dock.open('new-managed', crew.projectId ? { projectId: crew.projectId } : {}));
  return (
    <section className={`fr-strip${collapsed ? ' collapsed' : ''}`} aria-label={crew.teamId ? 'Team' : 'Crew'}>
      <ul className="fr-strip-row" role="list">
        {crew.members.map((m) => <AgentCard key={m.key} m={m} teamId={crew.teamId} on={focus === m.id} compact={collapsed} model={modelDown(m, servers.list)} sessionCount={m.session ? sessionCounts.get(m.session.id) : undefined} />)}
        <li className="fr-add-wrap">
          <button className="fr-add" onClick={add} title={crew.teamId ? 'Add a teammate in the Team panel' : 'New agent'}>
            <Plus size={collapsed ? 14 : 18} aria-hidden />
            <span>{crew.teamId ? 'Add teammate' : 'New agent'}</span>
          </button>
        </li>
      </ul>
      <button className="fr-strip-toggle sw-icon-btn" onClick={toggle} aria-expanded={!collapsed} title={collapsed ? 'Show your agents' : 'Make this smaller'} aria-label={collapsed ? 'Show your agents' : 'Make your agents smaller'}>
        {collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
      </button>
    </section>
  );
}

/** An observed session's menu: open its conversation, pin it. It is not the app's to remove. */
function sessionMenu(m: CrewMember): MenuEntry[] {
  const pinned = isPinned(useWorkspaces.getState().prefs.pinned ?? [], 'conversation', m.sessionKey);
  return [
    { id: 'open', label: 'Open conversation', icon: <MessagesSquare size={13} />, onSelect: () => dock.open('conversation', { sessionKey: m.sessionKey, title: m.name }) },
    { id: 'pin', label: pinned ? 'Unpin conversation' : 'Pin conversation', icon: pinned ? <PinOff size={13} /> : <Pin size={13} />, onSelect: () => togglePin({ kind: 'conversation', ref: m.sessionKey, label: m.name }) },
  ];
}

/** A Local · Strata agent's endpoint, when the card is one. */
const localEndpointOf = (m: CrewMember): string | undefined => (m.session?.provider === 'local' && m.session.config.localRuntime !== 'hermes' ? m.session.config.localEndpoint : undefined);
/** "Its model, <server>, is not running" for a Local · Strata agent whose server is not answering, else undefined. */
export function modelDown(m: CrewMember, list: LocalServerState[] | undefined): string | undefined {
  const id = localEndpointOf(m), s = id ? list?.find((x) => x.id === id) : undefined;
  if (!s || s.state === 'running') return undefined;
  return s.state === 'starting' ? `Its model, ${s.label}, is starting` : s.state === 'stopping' ? `Its model, ${s.label}, is stopping` : `Its model, ${s.label}, isn’t running. Open it to start it.`;
}
/** The card's own words for it: short enough for the card, the whole sentence as its tooltip. */
const downShort = (s: string) => (/isn’t running/.test(s) ? 'Its model isn’t running' : s.replace(/, [^,]+, /, ' '));

/** A card's click: its agent's own conversation, focused when it is open already and opened as the menu's entry opens it
 * when it is not, so the team's conversation keeps its place. A teammate is selected too, and clicking it again keeps it. */
export function showAgent(m: Pick<CrewMember, 'kind' | 'id' | 'sessionKey' | 'name'>, teamId?: string): void {
  if (m.kind === 'teammate' && teamId) useWorkspaces.getState().setTeamFocus(teamId, m.id);
  dock.open('conversation', { sessionKey: m.sessionKey, title: m.name });
}

function AgentCard({ m, teamId, on, compact, model, sessionCount }: { m: CrewMember; teamId?: string; on: boolean; compact: boolean; /** Its model is not running (a Local agent). */ model?: string; /** Active non-archived sessions sharing this persistent agent identity. */ sessionCount?: number }) {
  const menu = (el: HTMLElement) => {
    const entries = m.participant && teamId ? teammateMenu(teamId, m.participant) : m.session ? agentMenu(m.session) : m.agent ? sessionMenu(m) : [];
    if (entries.length) openMenuAt(el, entries, m.name);
  };
  const select = () => showAgent(m, teamId);
  const pct = m.tasks ? Math.round((m.tasks.done / m.tasks.of) * 100) : 0;
  const line = stateLine(m);
  const where = [m.role, m.kind === 'teammate' || !m.origin ? '' : WHERE[m.origin], m.model].filter(Boolean).join(' · ');
  const last = m.kind !== 'teammate' && m.lastActivityAt ? `, last activity ${new Date(m.lastActivityAt).toLocaleString()}` : '';
  return (
    <li className={`fr-agent t-${m.tone}${on ? ' on' : ''}`} style={identStyle(m.slot)} onContextMenu={(e) => { e.preventDefault(); menu(e.currentTarget); }}>
      <button className="fr-agent-main" onClick={select} aria-pressed={m.kind === 'teammate' ? on : undefined}
        title={`${m.name} · ${where}\n${m.kind === 'teammate' ? `${m.state}: ${m.doing}` : `${m.state}${last}`}\nClick to open its conversation.`}>
        <AgentOrb slot={m.slot} tone={m.tone} size={compact ? 26 : 46} />
        <span className="fr-agent-text">
          <span className="fr-agent-name">
            <b>{m.name}</b>
            <AgentMark slot={m.slot} size={9} />
            {sessionCount && sessionCount > 1 ? (
              <span className="fr-count" title={`${sessionCount} conversations are using this agent, each in a separate worktree`}>
                {sessionCount} sessions
              </span>
            ) : null}
          </span>
          <span className="fr-agent-state"><i className={`fr-dot t-${m.tone}`} aria-hidden /><span className="fr-agent-line">{line}</span>{m.tasks ? <em> · {m.tasks.done} of {m.tasks.of} tasks</em> : null}</span>
          {compact ? null : model ? <span className="fr-agent-doing fr-agent-down" role="status" title={model}>{downShort(model)}</span> : m.kind === 'teammate' ? <span className="fr-agent-doing">{m.doing}</span> : <span className="fr-agent-doing"><ProviderTag provider={m.provider} /> {m.doing}</span>}
          {compact ? null : m.tasks ? (
            <span className="fr-bar" role="progressbar" aria-label={`${m.name}: ${m.tasks.done} of ${m.tasks.of} tasks done`} aria-valuemin={0} aria-valuemax={m.tasks.of} aria-valuenow={m.tasks.done}><i style={{ width: `${pct}%` }} /></span>
          ) : m.tone === 'busy' || m.tone === 'tools' ? <span className="fr-trace" aria-hidden /> : null}
        </span>
      </button>
      {compact ? null : (
        <button className="fr-agent-more sw-icon-btn" onClick={(e) => menu(e.currentTarget)} title={`${m.name}: ${m.kind === 'session' ? 'open or pin' : 'open or remove'}`} aria-label={`${m.name} actions`}>
          <MoreHorizontal size={14} />
        </button>
      )}
    </li>
  );
}
