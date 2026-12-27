import { lazy, Suspense } from 'react';
import { ChevronDown, FolderGit2, GitBranch, Search, TriangleAlert, Users } from 'lucide-react';
import { PARTICIPANT_STATE_LABEL } from '@shared/teams';
import { useTeam } from '../teams/teams-api';
import { AgentMark } from '../teams/identity';
import { requestMove } from '../teams/move-request';
import { NeedsYouBell, UpdateNotice } from '../components/TopBarMenus';
import { useModuleOn } from '../modules';
// the microphone and its call (upgrade plan 5.2): loaded, and shown, only while the Voice module is on
const VoiceTopControl = lazy(() => import('../voice/VoiceCall').then((m) => ({ default: m.VoiceTopControl })));
import { shellNavigator } from '../store';
import { useProjectPage } from '../command/useProjectPage';
import { dock } from './dock';
import { useWorkspaces } from './store';
import { openMenuAt } from './Menu';
import { openPalette } from './keys';
import { desktop } from './desktop';
import { useLiveProjects } from './hooks';
import { useHealth } from './ideQueries';
import { crewWords, stateLine, useCrew } from './crew';
import { SignalTrace } from './IdentityMotif';
import { LatticeMark } from '../brand/LatticeMark';
import { PRODUCT_NAME } from '@shared/brand';
import { PauseControl } from './PauseControl';

/**
 * The brand mark in the top bar: the Lattice Aspect ribbon mark (brand/LatticeMark.tsx), the same fixed colours in every theme and
 * with every motif. Decorative; the brand button carries the name.
 */
export function BrandMark({ size = 28 }: { size?: number }) {
  return <LatticeMark size={size} className="ide-logo" />;
}

/**
 * The top bar (2026-10-11, the approved Build reference; simplified 2026-10-28): the brand, where the work is (project,
 * branch, team), search, the execution state and what needs you. The modes and the layout actions moved into the
 * navigation's workspace card, so there is one way to move around. Every control here opens, switches or shows; none
 * starts, sends or grants anything. The one exception is the pause control (PauseControl.tsx, upgrade plan 1.2,
 * 2026-11-10): setting its level is a real action, which holds the page key and the approval token as every change does.
 */
export function TopBar(_props: { onOpenSettings: () => void }) {
  // the microphone only once the service has said Voice is on (upgrade plan 5.2: the bar renders before that answer)
  const voiceOn = useModuleOn('voice');
  const ws = useWorkspaces((s) => s.workspaces.find((w) => w.id === s.activeId));
  const save = useWorkspaces((s) => s.save);
  // the workspace frame (frame.ts, 2026-10-30): the search says what the palette does, and the owner's initial opens Settings
  const frame = document.documentElement.hasAttribute('data-frame');

  return (
    <header className="sw-top ide-top">
      <SignalTrace />
      <div className="ide-top-start">
        {desktop.available ? (
          // the app's own menu (repository, start at login, status, quit): the window draws no menu bar of its own
          <button
            className="sw-brand ide-brand as-button"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              desktop.bridge?.window.appMenu(r.left, r.bottom + 4);
            }}
            aria-label={`${PRODUCT_NAME} menu`}
            title={`${PRODUCT_NAME} menu`}
          >
            <BrandMark />
            <span className="ide-brand-text">
              <b>{PRODUCT_NAME}</b>
            </span>
          </button>
        ) : (
          <div className="sw-brand ide-brand" aria-label={PRODUCT_NAME}>
            <BrandMark />
            <span className="ide-brand-text">
              <b>{PRODUCT_NAME}</b>
            </span>
          </div>
        )}
        {ws?.teamId ? <TeamContext teamId={ws.teamId} workspaceProjectId={ws.projectId ?? undefined} /> : ws ? <ProjectContext projectId={ws.projectId ?? undefined} /> : null}
      </div>
      <div className="ide-top-mid">
        <button className="sw-search ide-search" onClick={openPalette} aria-label="Search files, agents, tasks and commands (Ctrl+K)">
          <Search size={15} aria-hidden />
          <span>{frame ? 'Search or run a command' : 'Search or jump to anything…'}</span>
          <kbd>Ctrl K</kbd>
        </button>
      </div>
      <div className="ide-top-end">
        <ExecutionState teamId={ws?.teamId} />
        <PauseControl />
        <SaveChip state={save.state} error={save.error} />
        <UpdateNotice />
        {voiceOn ? <Suspense fallback={null}><VoiceTopControl onOpenSettings={() => shellNavigator()?.openSettings('voice')} onOpenSetup={() => dock.open('voice', { setup: true })} /></Suspense> : null}
        <NeedsYouBell />
        {frame ? <OwnerButton /> : null}
        {desktop.available ? <span className="sw-caption-space" aria-hidden /> : null}
      </div>
    </header>
  );
}

/** The workspace's project (the panels that follow it show it) and its repository's branch, read from git. */
function ProjectContext({ projectId }: { projectId?: string }) {
  const projects = useLiveProjects();
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined;
  const menu = (el: HTMLElement) =>
    openMenuAt(
      el,
      [
        { heading: 'Workspace project' },
        { id: 'none', label: 'No project', checked: !projectId, onSelect: () => dock.setWorkspaceProject(null) },
        'separator',
        ...projects.map((p) => ({ id: p.id, label: p.name, hint: p.rootPath ? undefined : 'no folder', checked: projectId === p.id, onSelect: () => dock.setWorkspaceProject(p.id) })),
      ],
      'Workspace project',
    );
  return (
    <div className="ide-context">
      <button className={`ide-chip${project ? '' : ' quiet'}`} onClick={(e) => menu(e.currentTarget)} title={`${project?.name ?? 'No project'}\n${project?.rootPath ? `${project.rootPath}\n` : ''}This workspace’s project. Editors, terminals and conversations keep the project they were opened with.`} aria-label={`Project: ${project?.name ?? 'none'}. Change`}>
        <FolderGit2 size={15} aria-hidden />
        <span className="ide-chip-text">{project?.name ?? 'No project'}</span>
        <ChevronDown size={13} aria-hidden />
      </button>
      {project?.rootPath ? <BranchChip projectId={project.id} /> : null}
    </div>
  );
}

/** The branch the project's folder is on (or "detached at …"), with uncommitted files counted. Read-only. When Git gave no
 * answer in time, a muted chip says the repository was not checked, rather than leaving the branch out unsaid (2026-11-11). */
export function BranchChip({ projectId }: { projectId: string }) {
  const page = useProjectPage(projectId);
  const git = page?.git;
  if (!git && page?.evidenceUnchecked) {
    return (
      <span className="ide-chip ide-branch quiet" title={`${page.evidenceUnchecked} Its branch and recent commits show once Git answers.`} aria-label="Git not checked yet">
        <GitBranch size={15} aria-hidden />
        <span className="ide-chip-text">not checked</span>
      </span>
    );
  }
  if (!git?.branch) return null;
  return (
    <span className="ide-chip ide-branch" title={`Branch ${git.branch}${git.head ? ` at ${git.head}` : ''} · ${git.dirty ? `${git.dirty} uncommitted file${git.dirty === 1 ? '' : 's'}` : 'no uncommitted changes'}`}>
      <GitBranch size={15} aria-hidden />
      <span className="ide-chip-text">{git.branch}</span>
      {git.dirty ? <span className="ide-dirty" aria-label={`${git.dirty} uncommitted`}>{git.dirty}</span> : null}
    </span>
  );
}

/**
 * A team-bound workspace: the team and where its agents work. The team's project is never presented as the workspace's
 * own; when they differ a warning chip offers to bind the team to the workspace's project (confirmed in the Team panel).
 */
function TeamContext({ teamId, workspaceProjectId }: { teamId: string; workspaceProjectId?: string }) {
  const { data, error } = useTeam(teamId, true);
  const projects = useLiveProjects();
  const shown = workspaceProjectId ? projects.find((p) => p.id === workspaceProjectId) : undefined;
  const differs = !!data && !!shown && shown.id !== data.team.projectId;
  const bind = (projectId?: string) => { dock.open('team', { teamId }); requestMove(teamId, projectId); };
  if (!data) return error ? <button className="ide-chip quiet" title="This workspace names a team that was deleted or cannot be read" onClick={(e) => openMenuAt(e.currentTarget, [{ id: 'unbind', label: 'Show no team in this workspace', onSelect: () => dock.setWorkspaceTeam(null) }, { id: 'teams', label: 'All teams', onSelect: () => dock.open('team', {}) }], 'Team unavailable')}>Team unavailable</button> : <span className="ide-chip quiet">Loading team…</span>;
  const members = data.participants.filter((p) => p.state !== 'removed');
  const menu = (el: HTMLElement) =>
    openMenuAt(
      el,
      [
        { heading: data.team.name },
        { id: 'panel', label: 'Open the Team panel', onSelect: () => dock.open('team', { teamId }) },
        { id: 'conversation', label: 'Open its conversation', onSelect: () => dock.open('shared-conversation', { roomId: data.team.conversations[0]! }) },
        { id: 'move', label: data.team.projectId ? 'Change the team’s project…' : 'Link the team to a project…', onSelect: () => bind() },
        'separator',
        { heading: 'This workspace’s project' },
        { id: 'ws-none', label: 'No project', checked: !workspaceProjectId, onSelect: () => dock.setWorkspaceProject(null) },
        ...projects.map((p) => ({ id: `ws-${p.id}`, label: p.name, checked: workspaceProjectId === p.id, onSelect: () => dock.setWorkspaceProject(p.id) })),
        'separator',
        { id: 'unbind', label: 'Show no team in this workspace', hint: 'nothing stops', onSelect: () => dock.setWorkspaceTeam(null) },
      ],
      'Team',
    );
  return (
    <div className="ide-context">
      <button className="ide-chip" onClick={(e) => menu(e.currentTarget)} title={`${data.team.name}: ${members.map((p) => `@${p.handle} (${p.role}) ${PARTICIPANT_STATE_LABEL[p.state]}`).join(', ')}\nThe team’s agents work in ${data.team.cwd || 'folders the app made for them (no project yet)'}.`} aria-label={`Team ${data.team.name}, project ${data.project?.name ?? 'none yet'}. Menu`}>
        <Users size={15} aria-hidden />
        <span className="ide-chip-text">{data.project?.name ?? data.team.name}</span>
        {!data.project || data.project.name !== data.team.name ? <span className="ide-chip-sub">{data.project ? data.team.name : 'no project yet'}</span> : null}
        <ChevronDown size={13} aria-hidden />
      </button>
      {data.team.projectId ? <BranchChip projectId={data.team.projectId} /> : null}
      {differs ? (
        <button className="ide-chip ide-mismatch" onClick={() => bind(shown!.id)} title={`This workspace shows project ${shown!.name}, but the team works in ${data.project?.name ?? 'no project yet'}. Click to link the team to ${shown!.name}. You confirm in the Team panel.`}>
          <TriangleAlert size={14} aria-hidden />
          <span className="ide-chip-text">Workspace: {shown!.name}</span>
        </button>
      ) : null}
    </div>
  );
}

/**
 * What is running now: the Team Run, or the workspace's crew (crew.ts: a team's teammates with a live session, or the owner’s
 * observed sessions and the agents the app started), counted the same way as the strip, the status bar and the Agents
 * header: "2 working · 5 open" and who needs you.
 */
function ExecutionState({ teamId }: { teamId?: string }) {
  const { data } = useTeam(teamId, !!teamId);
  const crew = useCrew();
  const { working, waiting } = crew.counts;
  const words = crewWords(crew);
  const busy = crew.members.filter((m) => m.tone === 'busy' || m.tone === 'tools');
  const pending = crew.members.filter((m) => m.tone === 'waits');
  const lines = [...busy, ...pending].map((m) => `${m.name}: ${stateLine(m)}`);
  const team = teamId && data ? data : undefined;
  const run = team?.team.run, running = run && ['running', 'paused', 'limit'].includes(run.state);
  const label = running ? `Run ${run!.state === 'limit' ? 'at limit' : run!.state} · ${run!.scope.maxTurns > 0 ? `${run!.turns}/${run!.scope.maxTurns}` : `${run!.turns} replies`} · ${words.label}` : crew.ready ? words.label : 'Loading conversations…';
  const source = team
    ? `${team.next}\n\nOpen teammates are those replying now, or whose conversation changed in the last 7 days.`
    : crew.scope === 'managed' ? 'The conversations on this PC haven’t loaded yet, so this counts only agents you started here.' : 'Your agents: conversations on this PC, from any AI tool, that are working or were active in the last 24 hours, and agents you started here that changed in the last 7 days.';
  return (
    <span className={`ide-exec${working ? ' busy' : ''}${waiting ? ' waits' : ''}${running && run!.state === 'running' ? ' run' : ''}`} role="status" title={`${lines.length ? `${lines.join('\n')}\n\n` : ''}${source}`}>
      <span className="ide-exec-marks" aria-hidden>{busy.slice(0, 4).map((m) => <AgentMark key={m.key} slot={m.slot} size={9} />)}</span>
      <i className="ide-exec-dot" aria-hidden />
      <span className="ide-exec-label">{label}</span>
      {words.needs ? <b className="ide-exec-wait">{words.needs}</b> : null}
    </span>
  );
}

function SaveChip({ state, error }: { state: string; error?: string }) {
  if (state === 'saved') return null;
  if (state === 'pending' || state === 'saving') return <span className="sw-save busy">Saving…</span>;
  if (state === 'conflict')
    return (
      <span className="sw-save warn" role="status" title={error}>
        <span className="sw-save-text">Changed in another window</span>
        <button className="btn sm ghost" onClick={() => void dock.resolveConflict(true)}>
          Keep mine
        </button>
        <button className="btn sm ghost" onClick={() => void dock.resolveConflict(false)}>
          Load theirs
        </button>
      </span>
    );
  if (state === 'read-only')
    return (
      <span className="sw-save warn" title={error}>
        Not saving
      </span>
    );
  return (
    <span className="sw-save err" title={error} role="status">
      Not saved, retrying
    </span>
  );
}

/** The owner's initial (ownerName in data/config.json), as in the reference; it opens Settings. */
function OwnerButton() {
  const { data } = useHealth();
  const name = data?.owner?.trim() || 'You';
  return (
    <button className="fr-avatar" onClick={() => shellNavigator()?.openSettings()} title={`${name}: settings`} aria-label={`${name}: settings`}>
      {name.slice(0, 1).toUpperCase()}
    </button>
  );
}
