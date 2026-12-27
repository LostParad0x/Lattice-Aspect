import { useEffect, useMemo } from 'react';
import { CircleCheck, CircleDashed, CircleX, FlaskConical } from 'lucide-react';
import type { TaskLink, TeamTask } from '@shared/teams';
import { useTeam } from '../teams/teams-api';
import { MissingTeam } from '../teams/TeamManager';
import { AgentMark } from '../teams/identity';
import { verdictOf } from '../teams/test-verdict';
import { dock } from '../workspaces/dock';
import { useWorkspaces } from '../workspaces/store';
import { useHostWorkspace } from '../workspaces/host';
import type { PanelProps } from './types';
import './tests.css';

/**
 * Tests (2026-10-11, the Build inspector's "what passed or failed?"): every test run a teammate reported in its
 * completion report, grouped by task, newest task first, the selected task leading. A report is the agent's own words:
 * its command and its result text, never a run by Agentic OS, and pass or fail is read from that text.
 */
type Params = { teamId?: string; taskId?: string };
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export default function TestsPanel({ params, context, visible, setTitle }: PanelProps<Params>) {
  const follow = context.mode === 'follow';
  const wsTeam = useHostWorkspace((w) => w?.teamId);
  const teamId = follow ? wsTeam ?? params.teamId : params.teamId;
  const focusTask = useWorkspaces((s) => (teamId ? s.teamFocus[teamId]?.taskId : undefined));
  const { data, error } = useTeam(teamId, visible);
  const lead = follow ? focusTask : params.taskId;
  const groups = useMemo(() => {
    const tasks = (data?.tasks ?? []).filter((t) => t.links.some((l) => l.kind === 'test'));
    return tasks.sort((a, b) => (a.id === lead ? -1 : b.id === lead ? 1 : b.number - a.number)).map((t) => ({ task: t, runs: t.links.filter((l) => l.kind === 'test').reverse() }));
  }, [data?.tasks, lead]);
  const all = groups.flatMap((g) => g.runs), fails = all.filter((l) => verdictOf(l.detail) === 'fail').length, passes = all.filter((l) => verdictOf(l.detail) === 'pass').length;
  useEffect(() => { setTitle(fails ? `Tests · ${fails} failing` : 'Tests'); }, [fails, setTitle]);

  if (!teamId) return <div className="sw-panel-unavailable" role="note"><FlaskConical size={20} aria-hidden /><p>Test results come from a team’s completion reports. This panel follows the team this workspace shows: open a team’s layout, or the Build mode from a team workspace.</p></div>;
  if (error && /not found/i.test(error)) return <MissingTeam error={error} />;
  if (!data) return <div className="sw-quiet" role="status">{error ? `This team is not available: ${error}` : 'Loading the team…'}</div>;
  const who = (l: TaskLink) => data.participants.find((p) => p.id === l.by);
  return <div className="tp sw-fill">
    <header className={`tp-head ${fails ? 'v-fail' : all.length ? 'v-pass' : 'v-none'}`}>
      <span className="tp-head-icon" aria-hidden>{fails ? <CircleX size={18} /> : all.length ? <CircleCheck size={18} /> : <CircleDashed size={18} />}</span>
      <h3>Test results</h3>
      <span className="grow" />
      <span className="tp-sum">{all.length ? `${passes} of ${all.length} run${all.length === 1 ? '' : 's'} passing${fails ? ` · ${fails} failing` : ''}` : 'No runs reported yet'}</span>
    </header>
    <div className="tp-scroll">
      {groups.map(({ task, runs }) => <TaskTests key={task.id} task={task} runs={runs} lead={task.id === lead} who={who} teamId={data.team.id} />)}
      {!groups.length ? <p className="tp-empty">When a teammate completes a task it can report the tests it ran (command and result). They appear here, grouped by task, with who ran them.</p> : null}
      <p className="tp-note">Results are the teammates’ own reports from their completion actions; Lattice Aspect did not run these commands. Pass or fail is read from each result’s words.</p>
    </div>
  </div>;
}

function TaskTests({ task, runs, lead, who, teamId }: { task: TeamTask; runs: TaskLink[]; lead: boolean; who: (l: TaskLink) => { handle: string; color: number } | undefined; teamId: string }) {
  return <section className={`tp-task${lead ? ' lead' : ''}`} aria-label={`T${task.number} tests`}>
    <button className="tp-task-head" title="Show this task’s changes" onClick={() => dock.openChanges(teamId, task.id, task.ownerId)}>
      <span className="tp-tid">T{task.number}</span><span className="tp-title">{task.title}</span>
    </button>
    {runs.map((l, i) => {
      const v = verdictOf(l.detail), p = who(l);
      return <div key={`${l.at}:${i}`} className={`tp-row v-${v}`}>
        <span className="tp-icon" aria-label={v === 'pass' ? 'passed' : v === 'fail' ? 'failed' : 'result unclear'}>{v === 'pass' ? <CircleCheck size={15} /> : v === 'fail' ? <CircleX size={15} /> : <CircleDashed size={15} />}</span>
        <code className="tp-cmd" title={l.label}>{l.label}</code>
        <span className="tp-result" title={l.detail}>{l.detail ?? 'no result given'}</span>
        <span className="tp-by">{p ? <><AgentMark slot={p.color} />@{p.handle}</> : 'a former teammate'} · {time(l.at)}</span>
      </div>;
    })}
  </section>;
}
