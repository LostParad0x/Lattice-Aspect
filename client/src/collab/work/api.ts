import { request } from '../../api';
import type { ArtifactCommentView, ArtifactKind, ArtifactSummary, ArtifactView, Availability, TransferView } from '@shared/collab/artifacts';
import type { EvidenceView, SharedIssueSummary, SharedIssueView, VerificationPolicy } from '@shared/collab/issues';
import type { IssuePriority, IssueStatus, IssueType } from '@shared/issues';
import type { RoomTaskView, TaskOwner } from '@shared/collab/room';
import { change, projectBase, type Written } from '../knowledge/api';

/**
 * The page's client for shared artifacts, shared issues and evidence (package P1, over package 3C's twenty-five routes
 * under /api/collab/projects/:id). Reads are the app's GETs; every change carries this start's approval token (the
 * knowledge client's `change`). A file is always read from, or installed into, this PC's own folder for the project,
 * which the service chooses: the page names only a project-relative path inside it.
 */
const e = encodeURIComponent;
const A = (id: string) => `${projectBase(id)}/artifacts`;
const I = (id: string) => `${projectBase(id)}/issues`;
const qs = (o: Record<string, string | number | undefined>) => {
  const p = Object.entries(o).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${e(String(v))}`);
  return p.length ? `?${p.join('&')}` : '';
};

export interface IssueFields { title: string; description: string; type: IssueType; priority: IssuePriority; criteria: string[]; owners: TaskOwner[]; dependsOn: string[]; links: SharedIssueView['links']; policy: VerificationPolicy }

export const workApi = {
  // ---------------------------------------------------------------- artifacts
  artifacts: (id: string, o: { after?: string; limit?: number } = {}) => request<{ artifacts: ArtifactSummary[]; total: number; next: string | null }>('GET', `${A(id)}${qs(o)}`),
  artifact: (id: string, art: string) => request<ArtifactView>('GET', `${A(id)}/${e(art)}`),
  comments: (id: string, art: string, o: { after?: string; limit?: number } = {}) => request<{ comments: ArtifactCommentView[]; next: string | null }>('GET', `${A(id)}/${e(art)}/comments${qs(o)}`),
  previewUrl: (id: string, art: string, ver: string) => `${A(id)}/${e(art)}/versions/${e(ver)}/preview`,
  createArtifact: (id: string, input: { scopeId: string; path: string; name?: string; kind: ArtifactKind; note: string; requestKey: string }) => change<Written & { artifactId: string; versionId: string }>('POST', A(id), input),
  propose: (id: string, art: string, input: { base: string; note: string; accept: boolean; requestKey: string }) => change<Written & { versionId: string; accepted: boolean | null; current: ArtifactView | null }>('POST', `${A(id)}/${e(art)}/versions`, input),
  accept: (id: string, art: string, ver: string, expectedRevision: number, requestKey: string) => change<Written & { current: ArtifactView | null }>('POST', `${A(id)}/${e(art)}/versions/${e(ver)}/accept`, { expectedRevision, requestKey }),
  reserve: (id: string, art: string, expectedRevision: number, ttlMs: number, requestKey: string) => change<Written & { current: ArtifactView | null }>('POST', `${A(id)}/${e(art)}/reserve`, { expectedRevision, ttlMs, requestKey }),
  release: (id: string, art: string, requestKey: string) => change<Written & { current: ArtifactView | null }>('POST', `${A(id)}/${e(art)}/release`, { requestKey }),
  comment: (id: string, art: string, versionId: string | null, body: string, requestKey: string) => change<Written & { commentId: string }>('POST', `${A(id)}/${e(art)}/comments`, { versionId, body, requestKey }),
  /** Asks for a version's bytes on this PC, and answers where they stand (asking again only reports progress). */
  fetch: (id: string, art: string, ver: string) => change<{ availability: Availability; transfer: TransferView | null }>('POST', `${A(id)}/${e(art)}/versions/${e(ver)}/fetch`, {}),
  cancel: (id: string, art: string, ver: string) => change<{ cancelled: boolean }>('POST', `${A(id)}/${e(art)}/versions/${e(ver)}/cancel`, {}),
  install: (id: string, art: string, ver: string, replace: boolean) => change<{ path: string; hash: string; replaced: boolean }>('POST', `${A(id)}/${e(art)}/versions/${e(ver)}/install`, { replace }),

  // ---------------------------------------------------------------- shared issues
  issues: (id: string, o: { status?: IssueStatus; after?: string; limit?: number } = {}) => request<{ issues: SharedIssueSummary[]; total: number; next: string | null }>('GET', `${I(id)}${qs(o)}`),
  issue: (id: string, iss: string) => request<SharedIssueView>('GET', `${I(id)}/${e(iss)}`),
  createIssue: (id: string, input: IssueFields & { scopeId: string; status: IssueStatus; requestKey: string }) => change<Written & { issueId: string }>('POST', I(id), input),
  updateIssue: (id: string, iss: string, expectedRevision: number, set: Partial<IssueFields>, requestKey: string) => change<Written & { current: SharedIssueView | null }>('POST', `${I(id)}/${e(iss)}/update`, { expectedRevision, set, requestKey }),
  transition: (id: string, iss: string, input: { expectedRevision: number; to: IssueStatus; reason: string; resolution: 'resolved' | 'duplicate' | null; duplicateOf: string | null; requestKey: string }) =>
    change<Written & { current: SharedIssueView | null }>('POST', `${I(id)}/${e(iss)}/transition`, input),
  verify: (id: string, iss: string, input: { expectedRevision: number; attemptId: string; evidenceIds: string[]; result: 'passed' | 'failed'; note: string; requestKey: string }) =>
    change<Written & { current: SharedIssueView | null }>('POST', `${I(id)}/${e(iss)}/verify`, input),

  // ---------------------------------------------------------------- evidence
  evidence: (id: string, o: { issue?: string; after?: string; limit?: number } = {}) => request<{ evidence: EvidenceView[]; total: number; next: string | null }>('GET', `${projectBase(id)}/evidence${qs(o)}`),
  evidenceOne: (id: string, ev: string) => request<EvidenceView>('GET', `${projectBase(id)}/evidence/${e(ev)}`),

  // ---------------------------------------------------------------- the room's task an issue names (its one execution owner)
  task: (id: string, taskId: string) => request<RoomTaskView>('GET', `${projectBase(id)}/room/tasks/${e(taskId)}`),
};

export type WorkApi = typeof workApi;
