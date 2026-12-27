import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentSummary } from '@shared/types';
import { shortAgents } from '@shared/agents-list';
import { buildCrew, crewHeader, crewWords, foldFinished, type Session } from '../../workspaces/crew';
import { agentCounts, agentRows, listsFinished, type AgentRowsFilter } from '../rows';

/**
 * Every reader of the agents poll still gets its rows and its counts from the short list (upgrade plan 0.4b). The crew
 * (the agent strip, the top bar, the status bar, the navigation, Home's threads) and the Agents panel's Live view never
 * show a finished session, so the short list must give them exactly what the full one does. The places that do list
 * finished sessions of any age ask for every session, and an open conversation names its own.
 */
const NOW = Date.parse('2026-11-10T12:00:00Z');
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const DAY = 24;

function seen(id: string, state: AgentSummary['state'], hours: number, extra: Partial<AgentSummary> = {}): AgentSummary {
  return { key: `claude:${id}`, provider: 'claude', sessionId: id, title: `Session ${id}`, cwd: `C:\\work\\${id}`, origin: 'claude-desktop', state, stateSource: 'claude-cli', lastActivityAt: ago(hours), startedAt: ago(hours + 1), projectId: 'p1', send: [], canOpenTerminal: false, ...extra } as AgentSummary;
}
function managed(id: string, execution: string, hours: number, extra: Record<string, unknown> = {}): Session {
  return { id, key: `codex:${id}`, provider: 'codex', title: `Agent ${id}`, projectId: 'p1', execution, updatedAt: ago(hours), config: { model: 'gpt-6' }, binding: {}, ...extra } as unknown as Session;
}

// the full list, in the service's order: working, idle, active, then ended, newest first in each
const FULL: AgentSummary[] = [
  seen('work-old', 'working', 14 * DAY),
  seen('work-p2', 'working', 0, { projectId: 'p2', provider: 'codex', key: 'codex:work-p2', origin: 'codex-cli' }),
  seen('m-run', 'working', 0, { managedId: 'm-run', key: 'codex:m-run', provider: 'codex', origin: 'agentic-os' }),
  seen('idle-1h', 'idle', 1),
  seen('idle-23h', 'idle', 23, { projectId: undefined }),
  seen('idle-30h', 'idle', 30),
  seen('idle-archived', 'idle', 2, { app: { sessionId: 'local_a', archived: true, link: '', current: true } }),
  seen('active', 'active', 0, { provider: 'codex', key: 'codex:active', origin: 'codex-desktop', projectId: 'p2' }),
  seen('ended-3h', 'ended', 3, { preview: { role: 'assistant', kind: 'text', text: 'the parser is fixed' } }),
  seen('ended-23h', 'ended', 23, { projectId: 'p2' }),
  seen('ended-25h', 'ended', 25, { preview: { role: 'assistant', kind: 'text', text: 'the parser is old' } }),
  seen('ended-6d', 'ended', 6 * DAY, { projectId: undefined, memberships: [{ projectId: 'p2', basis: 'manual' }] }),
  seen('ended-10d', 'ended', 10 * DAY, { provider: 'codex', key: 'codex:ended-10d', origin: 'codex-cli' }),
  seen('m-month', 'ended', 30 * DAY, { managedId: 'm-month', key: 'codex:m-month', provider: 'codex', origin: 'agentic-os' }),
];
const SESSIONS = [managed('m-run', 'running', 0), managed('m-month', 'finished', 30 * DAY), managed('m-week', 'idle', 3 * DAY), managed('m-ask', 'awaiting-approval', 1)];
const SHORT = shortAgents(FULL, NOW);
const inNone = (a: AgentSummary) => !a.projectId && !a.memberships?.length;
const src = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');

describe('the short list on Robin-shaped data', () => {
  it('leaves out the observed sessions that ended over a day ago and nothing else', () => {
    expect(SHORT.endedOmitted).toBe(3);
    expect(FULL.filter((a) => !SHORT.agents.includes(a)).map((a) => a.key)).toEqual(['claude:ended-25h', 'claude:ended-6d', 'codex:ended-10d']);
    // every session that has not ended, and every agent the app runs, is still there
    for (const a of FULL) if (a.state !== 'ended' || a.managedId) expect(SHORT.agents).toContain(a);
  });
});

describe('the crew: the agent strip, the top bar, the status bar, the navigation and Home', () => {
  it.each([undefined, 'p1', 'p2', 'p-none'])('builds the same members and counts for project %s', (projectId) => {
    const full = buildCrew({ agents: FULL, sessions: SESSIONS, projectId, now: NOW });
    const short = buildCrew({ agents: SHORT.agents, sessions: SESSIONS, projectId, now: NOW });
    expect(short).toEqual(full);
    expect(crewWords({ ...short, scope: 'all' })).toEqual(crewWords({ ...full, scope: 'all' }));
    // Home shows the first twelve of the same members
    expect(short.members.slice(0, 12).map((m) => m.key)).toEqual(full.members.slice(0, 12).map((m) => m.key));
  });

  it('never shows a finished session, so there is none to lose', () => {
    const crew = buildCrew({ agents: FULL, sessions: [], now: NOW });
    expect(crew.members.filter((m) => m.agent?.state === 'ended')).toEqual([]);
    expect(crew.total).toBe(5);
  });
});

describe('the Agents panel', () => {
  const filters: Array<Omit<AgentRowsFilter, 'view'>> = [
    { provider: 'all', q: '' },
    { provider: 'claude', q: '' },
    { provider: 'codex', q: '' },
    { provider: 'all', q: '', projectId: 'p1' },
    { provider: 'all', q: '', projectId: 'p2' },
    { provider: 'codex', q: '', projectId: 'p2' },
    { provider: 'all', q: '', noProject: true, inNone },
    { provider: 'all', q: 'parser' },
    { provider: 'all', q: 'ended' },
    { provider: 'all', q: 'idle', projectId: 'p1' },
  ];

  it.each(filters)('Live shows the same rows, counts and header under %j', (f) => {
    const live = { ...f, view: 'live' as const };
    expect(agentRows(SHORT.agents, live)).toEqual(agentRows(FULL, live));
    expect(agentCounts(SHORT.agents, f)).toEqual(agentCounts(FULL, f));
    const header = (agents: readonly AgentSummary[]) => crewHeader(buildCrew({ agents: agents.filter((a) => (f.provider === 'all' || a.provider === f.provider) && (!f.noProject || inNone(a))), sessions: SESSIONS, projectId: f.projectId, now: NOW }), agentCounts(agents, f).idle);
    expect(header(SHORT.agents)).toEqual(header(FULL));
  });

  it('Live lists no finished session, searched or not', () => {
    expect(listsFinished('live')).toBe(false);
    expect(agentRows(FULL, { view: 'live', provider: 'all', q: '' }).map((a) => a.state)).not.toContain('ended');
    expect(agentRows(FULL, { view: 'live', provider: 'all', q: 'parser' })).toEqual([]);
  });

  it('All and By project list finished sessions of any age, so they ask for every session', () => {
    expect([listsFinished('all'), listsFinished('projects')]).toEqual([true, true]);
    // what the short list would cost them: rows under "N older", a search hit, and a row under a project
    const all = { view: 'all' as const, provider: 'all' as const, q: '' };
    const finished = (agents: readonly AgentSummary[]) => foldFinished(agentRows(agents, all).filter((a) => a.state === 'ended'), NOW);
    expect(finished(FULL).recent.map((a) => a.key)).toEqual(['claude:ended-3h', 'claude:ended-23h', 'claude:ended-25h', 'claude:ended-6d']);
    expect(finished(FULL).older.map((a) => a.key)).toEqual(['codex:ended-10d', 'codex:m-month']);
    expect(finished(SHORT.agents).older.map((a) => a.key)).toEqual(['codex:m-month']);
    expect(agentRows(FULL, { ...all, q: 'parser is old' }).map((a) => a.key)).toEqual(['claude:ended-25h']);
    expect(agentRows(FULL, { view: 'projects', provider: 'all', q: '', projectId: 'p2' }).map((a) => a.key)).toContain('claude:ended-6d');
    // so the panel says what it needs while one of them is on screen, and holds its rows until the whole list is here
    const panel = src('panels/AgentsPanel.tsx');
    expect(panel).toContain('useAgentsNeed({ all: listsFinished(view) })');
    expect(panel).toContain('const waiting = listsFinished(view) && !!list && !agentsComplete(list);');
    expect(panel).toContain('waiting ? [] : agentRows(');
  });
});

describe('a conversation, and choosing one', () => {
  it('an open conversation names its session, and the short list then keeps that row as it is', () => {
    expect(SHORT.agents.map((a) => a.key)).not.toContain('codex:ended-10d');
    const kept = shortAgents(FULL, NOW, ['codex:ended-10d']);
    expect(kept.agents.find((a) => a.key === 'codex:ended-10d')).toBe(FULL.find((a) => a.key === 'codex:ended-10d'));
    expect(kept.endedOmitted).toBe(2);
    // an agent the app runs needs no naming: its conversation is found through the list whatever its age
    expect(SHORT.agents.map((a) => a.key)).toContain('codex:m-month');
    const panel = src('panels/ConversationPanel.tsx');
    expect(panel).toContain('useAgentsNeed({ key });');
  });

  it('the chooser lists any session, so it asks for every one and waits for them', () => {
    const panel = src('panels/ConversationPanel.tsx');
    expect(panel).toContain('useAgentsNeed({ all: true });');
    expect(panel).toContain('const list = agentsComplete(polled) ? polled : undefined;');
  });

  // the earlier Agents view asked for every session too; it went with the previous interface (2026-11-10)
  it('the handoff dialog still asks for every session', () => {
    expect(src('orchestration/HandoffDialog.tsx')).toContain('api.agents().then(');
  });
});
