import { moduleOn } from '../modules';
import { panelType } from '../panels/registry';
import { dock, docks } from '../workspaces/dock';
import { useApp } from '../store';
import type { IssueStatus } from '@shared/issues';
import type { PanelRecord } from '@shared/workspaces';
import type { PanelParams } from '../panels/types';
import { messageSource, newDraft, type CaptureSource } from './drafts';

/**
 * Opening issues and releases from anywhere (2026-11-19, package B1): a task's chip, a release, a link, the palette, a
 * message. Each is a layout action: it opens or focuses a panel and changes no record. An issue's resource identity is its
 * project and issue id (registry.ts `issues`), so opening the same issue twice focuses the panel that shows it.
 */

const ID = /^[A-Za-z0-9_.:-]{1,160}$/;

/** Opens the issue, or focuses the panel already showing it. Returns the panel id, or undefined when nothing opened. */
export function openIssue(projectId: string, issueId: string, opts: { key?: string; from?: string } = {}): string | undefined {
  if (!moduleOn('issues') || !ID.test(projectId) || !ID.test(issueId)) return undefined;
  return dock.open('issues', { issueProject: projectId, issueId, ...(opts.key ? { key: opts.key } : {}) }, { context: { mode: 'pinned', projectId }, ...(opts.from ? { from: opts.from } : {}) });
}

/**
 * Opens the Issues panel for one project (2026-11-20: a notice from the issues drop folder), or focuses one already
 * following it. A layout action: it changes no record. Returns the panel id, or undefined when nothing opened.
 */
export function openIssues(projectId: string, opts: { from?: string } = {}): string | undefined {
  if (!moduleOn('issues') || !ID.test(projectId)) return undefined;
  return dock.open('issues', {}, { context: { mode: 'pinned', projectId }, ...(opts.from ? { from: opts.from } : {}) });
}

/**
 * From Home (2026-11-20, the Open issues region; mock D): a workspace for the project, as Home opens a project
 * (dock.showForHome: the workspace the main window shows, else the most recently changed one no other window shows or
 * shares panels with, else a new Empty one for the project), with the Issues board in front. The Issues panel there that
 * already shows that project comes forward on the board; when there is none, one is added, pinned to the project. With no
 * project (a status tile, "and N more"), the board shows every project, filtered to `status` when one is given. A layout
 * action only: nothing is filed, sent or started. Returns the panel id, or undefined when nothing opened.
 */
export async function openIssuesBoardFromHome(target: { projectId?: string; status?: IssueStatus } = {}): Promise<string | undefined> {
  if (!moduleOn('issues') || (target.projectId !== undefined && !ID.test(target.projectId))) return undefined;
  if (!(await dock.showForHome(target.projectId ?? null))) return undefined;
  const main = docks.main, ws = main.ws();
  if (!ws) return undefined;
  const projectId = target.projectId;
  const params = { view: 'board', ...(projectId ? {} : { all: true }), ...(target.status ? { status: target.status } : {}) };
  const showsIt = (r: PanelRecord) => r.type === 'issues' && typeof r.params.issueId !== 'string' && typeof r.params.capture !== 'string'
    && (projectId ? !r.params.all && ((r.context.mode === 'pinned' && r.context.projectId === projectId) || (r.context.mode === 'follow' && !ws.teamId && ws.projectId === projectId)) : true);
  const existing = Object.values(ws.panels).find(showsIt);
  if (existing) {
    main.setParams(existing.id, { ...params, all: projectId ? undefined : true, status: target.status, type: undefined, priority: undefined } as unknown as PanelParams);
    main.focus(existing.id);
    return existing.id;
  }
  return main.open('issues', params, { another: true, context: projectId ? { mode: 'pinned', projectId } : { mode: 'follow' } });
}

/**
 * Opens the Releases panel (package B2's) at a build, version or release, with exactly those parameters. While no Releases
 * panel is registered (B2 not landed, or its module off) it does nothing and says so, never opening something else.
 */
export function openRelease(projectId: string, ref: { buildRef?: string; versionId?: string; releaseId?: string } = {}, opts: { from?: string } = {}): string | undefined {
  // package B2: the Releases panel belongs to the issues module; while it is off nothing opens (as openIssue)
  if (!moduleOn('issues')) return undefined;
  if (!ID.test(projectId) || !panelType('releases')) {
    useApp.getState().toast('The Releases panel isn’t available in this version.', 'info');
    return undefined;
  }
  const params: Record<string, string> = { projectId };
  if (ref.buildRef && ID.test(ref.buildRef)) params.buildRef = ref.buildRef;
  if (ref.versionId && ID.test(ref.versionId)) params.versionId = ref.versionId;
  if (ref.releaseId && ID.test(ref.releaseId)) params.releaseId = ref.releaseId;
  return dock.open('releases', params, { context: { mode: 'pinned', projectId }, ...(opts.from ? { from: opts.from } : {}) });
}

/** Opens quick capture with a fresh draft (title first). Nothing is filed until the person saves it. */
export function openCapture(seed: { projectId?: string; source?: CaptureSource; title?: string; from?: string } = {}): string | undefined {
  if (!moduleOn('issues')) return undefined;
  const d = newDraft({ ...(seed.projectId ? { projectId: seed.projectId } : {}), ...(seed.source ? { source: seed.source } : {}), ...(seed.title ? { title: seed.title } : {}) });
  return dock.open('issues', { capture: d.id }, { another: false, ...(seed.from ? { from: seed.from } : {}) });
}

/** "File an issue from this message": the selected words (else the whole message) as evidence, with the message's reference. */
export function fileFromMessage(m: { conversationKind: 'managed' | 'room' | 'observed'; conversationId: string; seq: number; provider?: 'claude' | 'codex'; event?: string; label: string; who: string; text: string; selected?: string; projectId?: string; from?: string }): string | undefined {
  return openCapture({ ...(m.projectId ? { projectId: m.projectId } : {}), source: messageSource(m), ...(m.from ? { from: m.from } : {}) });
}

/** "File an issue" from a team's task: the task is linked when the issue is filed (linking starts nothing). */
export function fileFromTask(t: { teamId: string; taskId: string; number: number; title: string; teamName: string; projectId?: string }): string | undefined {
  return openCapture({ ...(t.projectId ? { projectId: t.projectId } : {}), source: { kind: 'task', teamId: t.teamId, taskId: t.taskId, number: t.number, title: t.title, teamName: t.teamName } });
}
