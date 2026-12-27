import { Activity, Code2, Telescope, Waypoints, type LucideIcon } from 'lucide-react';
import type { ModeId, WorkspaceRecord } from '@shared/workspaces';
import { useApp } from '../store';
import { teamsApi } from '../teams/teams-api';
import { dock, docks } from './dock';
import { wsApi } from './api';
import { useWorkspaces } from './store';

/**
 * The top bar's four modes (2026-10-11, from the approved Build reference): Build, Research, Coordinate and Monitor are
 * saved compositions of existing tools, never separate applications. A mode opens a workspace that already belongs to
 * it, preferring one for the same team or project as the workspace shown now and the one used most recently. When none
 * exists it asks (2026-11-03, the daily-use audit: twelve of the owner’s removed workspaces were made by a mode behind his
 * back): use the workspace shown now as that mode, which records the mode on it and moves nothing, or open a new one
 * from the mode's template. Switching never rearranges, overwrites or closes an existing workspace, and never starts,
 * sends or grants anything.
 */
export type { ModeId };
export interface WorkspaceMode {
  id: ModeId;
  label: string;
  icon: LucideIcon;
  hint: string;
  /** Templates whose workspaces belong to this mode; the first ones are its current compositions. */
  templates: string[];
  /** How many of `templates` are current compositions (preferred, and the only ones a context match may create). */
  primary: number;
}

export const MODES: WorkspaceMode[] = [
  { id: 'build', label: 'Build', icon: Code2, hint: 'The conversation, a large editor with a terminal, and change review', templates: ['build-ide', 'build-ide-team', 'build-ide-compact', 'build-ide-team-compact', 'build', 'agent-workbench'], primary: 4 },
  { id: 'research', label: 'Research', icon: Telescope, hint: 'Knowledge and memory, the browser, notes and conversations', templates: ['research', 'personal', 'design'], primary: 1 },
  { id: 'coordinate', label: 'Coordinate', icon: Waypoints, hint: 'Team Workspaces, tasks, the Canvas and shared conversations', templates: ['team', 'team-compact', 'coordinate'], primary: 3 },
  { id: 'monitor', label: 'Monitor', icon: Activity, hint: 'Runtime activity, requests, execution status and live telemetry', templates: ['monitor'], primary: 1 },
];

/** A workspace's mode: the one chosen for it ("Use this workspace as Build"), else its template's. */
export function modeOf(ws: Pick<WorkspaceRecord, 'templateId' | 'modeId'> | undefined): WorkspaceMode | undefined {
  const chosen = ws?.modeId ? MODES.find((m) => m.id === ws.modeId) : undefined;
  if (chosen) return chosen;
  const t = ws?.templateId;
  return t ? MODES.find((m) => m.templates.includes(t)) : undefined;
}

// When each workspace was last shown here (a per-viewer convenience: losing it only changes which one a mode picks).
const RECENT_KEY = 'aos.workspaces.recent';
function recent(): Record<string, number> {
  try {
    const v = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}
export function noteShown(id: string | undefined): void {
  if (!id) return;
  try {
    const r = recent();
    r[id] = Date.now();
    const kept = Object.entries(r).sort((a, b) => b[1] - a[1]).slice(0, 80);
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // storage unavailable: modes fall back to the workspace order
  }
}

/**
 * The workspace a mode opens from what is shown now, or undefined when one must be made: a workspace of the mode for
 * the same team, or (no team shown) for the same project, whether or not a team works there; the mode's current
 * compositions first, then the most recently shown. With neither a team nor a project shown, any of the mode's.
 */
export function pickWorkspace(mode: WorkspaceMode, workspaces: WorkspaceRecord[], cur: WorkspaceRecord | undefined, seen: Record<string, number>): WorkspaceRecord | undefined {
  const teamId = cur?.teamId, projectId = cur?.projectId ?? null;
  const rank = (w: WorkspaceRecord) => {
    const tpl = mode.templates.indexOf(w.templateId ?? '');
    // a workspace the owner chose for this mode is one of its current compositions
    return { primary: w.modeId === mode.id || (tpl >= 0 && tpl < mode.primary) ? 0 : 1, at: seen[w.id] ?? 0 };
  };
  const members = workspaces.filter((w) => modeOf(w)?.id === mode.id);
  const same = members.filter((w) => (teamId ? w.teamId === teamId : !!projectId && w.projectId === projectId));
  const pool = same.length ? same : teamId || projectId ? [] : members;
  return [...pool].sort((a, b) => rank(a).primary - rank(b).primary || rank(b).at - rank(a).at)[0];
}

/**
 * Opens the mode's workspace for what is shown now (its team, else its project). When there is none it asks first:
 * "Use this workspace as Build" (the mode is recorded on it, nothing moves), "Open a new Build workspace", or Cancel.
 */
export async function switchMode(id: ModeId): Promise<void> {
  const mode = MODES.find((m) => m.id === id);
  const st = useWorkspaces.getState();
  const cur = st.active();
  if (!mode || (cur && modeOf(cur)?.id === id)) return;
  const best = pickWorkspace(mode, st.workspaces, cur, recent());
  if (best) return dock.switchTo(best.id);
  const r = await useApp.getState().ask({
    title: `No ${mode.label} workspace here yet`,
    message: cur ? `“${cur.name}” can be your ${mode.label} workspace, with its arrangement exactly as it is. Or open a new workspace laid out for ${mode.label}.` : `Open a new workspace laid out for ${mode.label}.`,
    choices: [...(cur ? [{ id: 'use', label: `Use this workspace as ${mode.label}`, primary: true }] : []), { id: 'new', label: `Open a new ${mode.label} workspace`, ...(cur ? {} : { primary: true }) }],
  });
  if (!r.ok) return;
  if (r.choice === 'use' && cur) return adoptAs(cur, mode);
  if (r.choice === 'new') await create(mode, cur);
}

/** Records the mode on a workspace: only the record changes (saved like a rename), never its arrangement. */
function adoptAs(ws: WorkspaceRecord, mode: WorkspaceMode): void {
  useWorkspaces.getState().replaceWorkspace({ ...ws, modeId: mode.id });
  const shown = docks.byWorkspace(ws.id);
  if (shown) shown.markRecordsChanged();
  else void wsApi.put({ ...ws, modeId: mode.id }, ws.revision).then((saved) => useWorkspaces.getState().replaceWorkspace(saved), () => undefined);
  useApp.getState().toast(`“${ws.name}” is your ${mode.label} workspace now.`, 'ok');
}

async function create(mode: WorkspaceMode, cur: WorkspaceRecord | undefined): Promise<void> {
  const teamId = cur?.teamId;
  const projects = useApp.getState().ws?.projects ?? [];
  let team: { id: string; name: string; projectId?: string; roomId?: string } | undefined;
  if (teamId) {
    try {
      const snap = await teamsApi.snapshot(teamId);
      team = { id: snap.team.id, name: snap.team.name, projectId: snap.team.projectId, roomId: snap.team.conversations[0] };
    } catch {
      team = undefined;
    }
  }
  const projectId = team?.projectId ?? cur?.projectId ?? null;
  const context = team?.name ?? projects.find((p) => p.id === projectId)?.name;
  const name = context ? `${context} · ${mode.label}` : mode.label;
  if (mode.id === 'coordinate' && team) return dock.openTeamLayout(team);
  // Three areas need room: below 1500 px of layout width the inspector shares the conversation's area (as Team does)
  const narrow = (dock.api?.width || globalThis.innerWidth || 1920) < 1500;
  if (mode.id === 'build' && team) {
    await dock.createFromTemplate(narrow ? 'build-ide-team-compact' : 'build-ide-team', name, projectId, { teamId: team.id, params: { conversation: team.roomId ? { roomId: team.roomId } : {}, tasks: { teamId: team.id, view: 'tasks' } } });
    return;
  }
  const tpl = mode.id === 'build' ? (narrow ? 'build-ide-compact' : 'build-ide') : mode.id === 'research' ? 'research' : mode.id === 'coordinate' ? 'coordinate' : 'monitor';
  await dock.createFromTemplate(tpl, name, projectId);
}
