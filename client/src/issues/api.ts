import { approvalToken, ApiError, request } from '../api';
import type { z } from 'zod/v3';
import type {
  ActivityEvent, BuildRecord, EvidenceRecord, InstallReceipt, IssueCounts, IssueDetail, IssueListPage, IssueProjectMeta, IssueProjectSummary, IssueQuery,
  IssueTaskView, PlannedVersion, RecordsPage, ReleaseRecord, RuntimeObservation, RuntimeView, VerificationRecord, VersionView, WorkPreview,
  attemptSourceSchema, attemptStartSchema, evidenceAttachmentSchema, evidenceTextSchema, fixReportSchema, issueCreateSchema, issueLinkSchema,
  issueTransitionSchema, issueUpdateSchema, manualBuildSchema, manualObservationSchema, manualReceiptSchema, membershipCorrectionSchema,
  releaseCreateSchema, releaseEventSchema, releaseUpdateSchema, verificationInputSchema, versionCreateSchema, versionUpdateSchema,
  workCreateSchema, workPreviewSchema,
} from '@shared/issues';
import type { IngestPass, IngestStatus } from '@shared/issues-ingest';

/**
 * The page's typed client for Issues and Releases (2026-11-19; server/issues/routes.ts). Reads are the app's ordinary GETs
 * (the page key rides in its cookie); every change also carries this start's approval token, fetched once and fetched again
 * after a refusal, as the attachments client does. A conflict comes back as an ApiError with code CONFLICT and the current
 * record in `payload.current`. No panel lives here: the Issues and Releases panels (later packages) call these.
 */
type In<S extends z.ZodTypeAny> = z.input<S>;
export interface PageQuery { cursor?: string; limit?: number }
let token: string | undefined;
async function change<T>(method: string, url: string, data: unknown = {}): Promise<T> {
  if (!token) token = await approvalToken();
  try { return await request<T>(method, url, data, { 'x-agentic-os-approval': token }); }
  catch (error) { if (error instanceof ApiError && error.status === 403) token = undefined; throw error; }
}
const e = encodeURIComponent;
const issue = (projectId: string, id: string) => `/api/issues/${e(projectId)}/${e(id)}`;
const project = (projectId: string) => `/api/issues/projects/${e(projectId)}`;
const query = (q: Record<string, string | number | boolean | readonly string[] | undefined>) => {
  const parts = Object.entries(q).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)).map(([k, v]) => `${k}=${e(Array.isArray(v) ? v.join(',') : String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
};

/** A fresh request key for a create or report (keep it with a draft, so a retry after a timeout returns the first result). */
export const newRequestKey = () => `page:${crypto.randomUUID()}`;
/** Where an evidence file downloads from (download: always save, never show inline). */
export const evidenceUrl = (projectId: string, id: string, evidenceId: string, download = false) => `${issue(projectId, id)}/evidence/${e(evidenceId)}/file${download ? '?download=1' : ''}`;

export const issuesApi = {
  // ---------------------------------------------------------------- projects
  projects: () => request<{ projects: IssueProjectSummary[] }>('GET', '/api/issues/projects'),
  /** The count cards (2026-11-20): every registered project's figures from its index, or one project's. */
  counts: (projectId?: string) => request<IssueCounts>('GET', `/api/issues/counts${query({ projectId })}`),
  setPrefix: (projectId: string, expectedRevision: number, prefix: string) => change<{ meta: IssueProjectMeta }>('POST', `${project(projectId)}/settings`, { expectedRevision, prefix }),
  archiveProject: (projectId: string, reason: string) => change<{ meta: IssueProjectMeta }>('POST', `${project(projectId)}/archive`, { reason }),
  projectActivity: (projectId: string, opts: { before?: string; limit?: number } = {}) => request<{ events: ActivityEvent[]; next?: string }>('GET', `${project(projectId)}/activity${query(opts)}`),

  // ---------------------------------------------------------------- issues
  list: (q: IssueQuery = {}) => request<IssueListPage>('GET', `/api/issues${query({ projectId: q.projectId, status: q.status, type: q.type, priority: q.priority, targetVersion: q.targetVersionId, team: q.teamId, owner: q.owner, q: q.text, archived: q.includeArchived ? '1' : undefined, sort: q.sort, cursor: q.cursor, limit: q.limit })}`),
  byKey: (key: string, projectId?: string) => request<IssueDetail>('GET', `/api/issues/by-key/${e(key)}${query({ projectId })}`),
  get: (projectId: string, id: string) => request<IssueDetail>('GET', issue(projectId, id)),
  create: (input: In<typeof issueCreateSchema>) => change<{ detail: IssueDetail; replayed: boolean }>('POST', '/api/issues', input),
  update: (projectId: string, id: string, input: In<typeof issueUpdateSchema>) => change<IssueDetail>('PATCH', issue(projectId, id), input),
  transition: (projectId: string, id: string, input: In<typeof issueTransitionSchema>) => change<IssueDetail>('POST', `${issue(projectId, id)}/transition`, input),
  link: (projectId: string, id: string, input: In<typeof issueLinkSchema>) => change<IssueDetail>('POST', `${issue(projectId, id)}/links`, input),
  unlink: (projectId: string, id: string, linkId: string, expectedRevision: number) => change<IssueDetail>('POST', `${issue(projectId, id)}/links/${e(linkId)}/remove`, { expectedRevision }),
  startAttempt: (projectId: string, id: string, input: In<typeof attemptStartSchema>) => change<IssueDetail>('POST', `${issue(projectId, id)}/attempts`, input),
  setAttemptSource: (projectId: string, id: string, attemptId: string, input: In<typeof attemptSourceSchema>) => change<IssueDetail>('POST', `${issue(projectId, id)}/attempts/${e(attemptId)}/source`, input),
  reportFix: (projectId: string, id: string, input: In<typeof fixReportSchema>) => change<{ detail: IssueDetail; replayed: boolean }>('POST', `${issue(projectId, id)}/report`, input),
  verify: (projectId: string, id: string, input: In<typeof verificationInputSchema>) => change<{ detail: IssueDetail; verification: VerificationRecord; replayed: boolean }>('POST', `${issue(projectId, id)}/verifications`, input),
  syncIntegrations: (projectId: string, id: string) => change<IssueDetail>('POST', `${issue(projectId, id)}/integrations/sync`),
  activity: (projectId: string, id: string, opts: { before?: string; limit?: number } = {}) => request<{ events: ActivityEvent[]; next?: string }>('GET', `${issue(projectId, id)}/activity${query(opts)}`),
  brief: (projectId: string, id: string) => request<{ brief: string }>('GET', `${issue(projectId, id)}/brief`),
  /** Work on this: the preview changes nothing; create makes and links the task and starts nothing. */
  workPreview: (projectId: string, id: string, input: In<typeof workPreviewSchema>) => change<WorkPreview>('POST', `${issue(projectId, id)}/work/preview`, input),
  workCreate: (projectId: string, id: string, input: In<typeof workCreateSchema>) => change<{ detail: IssueDetail; task: IssueTaskView; replayed: boolean }>('POST', `${issue(projectId, id)}/work`, input),

  // ---------------------------------------------------------------- evidence
  evidence: (projectId: string, id: string) => request<{ evidence: Array<EvidenceRecord & { available: boolean }> }>('GET', `${issue(projectId, id)}/evidence`),
  evidenceText: (projectId: string, id: string, input: In<typeof evidenceTextSchema>) => change<{ evidence: EvidenceRecord; revision: number; replayed: boolean }>('POST', `${issue(projectId, id)}/evidence/text`, input),
  evidenceFromAttachment: (projectId: string, id: string, input: In<typeof evidenceAttachmentSchema>) => change<{ evidence: EvidenceRecord; revision: number; replayed: boolean }>('POST', `${issue(projectId, id)}/evidence/attachment`, input),
  excerpt: (projectId: string, id: string, evidenceId: string, opts: { offset?: number; max?: number } = {}) => request<{ id: string; text: string; offset: number; total: number; more: boolean }>('GET', `${issue(projectId, id)}/evidence/${e(evidenceId)}/excerpt${query(opts)}`),
  removeEvidence: (projectId: string, id: string, evidenceId: string, reason: string) => change<IssueDetail>('POST', `${issue(projectId, id)}/evidence/${e(evidenceId)}/remove`, { reason }),
  /**
   * One evidence upload: the raw file with its name in x-evidence-name and the request key in x-idempotency-key (keep the
   * key with the queued file: a retry with it returns the first result), with progress.
   */
  upload(projectId: string, id: string, file: Blob, name: string, key: string, onProgress?: (fraction: number) => void, attemptId?: string): { done: Promise<{ evidence: EvidenceRecord; revision: number; replayed: boolean }>; abort: () => void } {
    const xhr = new XMLHttpRequest();
    const done = (async () => {
      if (!token) token = await approvalToken();
      return await new Promise<{ evidence: EvidenceRecord; revision: number; replayed: boolean }>((resolve, reject) => {
        xhr.open('POST', `${issue(projectId, id)}/evidence`);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('X-Evidence-Name', encodeURIComponent(name));
        xhr.setRequestHeader('X-Idempotency-Key', key);
        if (attemptId) xhr.setRequestHeader('X-Attempt-Id', attemptId);
        xhr.setRequestHeader('X-Agentic-OS-Approval', token!);
        xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) onProgress?.(ev.loaded / ev.total); };
        xhr.onerror = () => reject(new ApiError('The upload didn\'t reach Lattice Aspect. Try again.', 0));
        xhr.onabort = () => reject(new ApiError('Upload cancelled.', 0, 'CANCELLED'));
        xhr.onload = () => {
          let data: { error?: string; code?: string; evidence?: EvidenceRecord; revision?: number; replayed?: boolean } | null = null;
          try { data = JSON.parse(xhr.responseText); } catch { data = null; }
          if (xhr.status === 401 && data?.code === 'REMOTE_UNPAIRED') window.location.assign('/');
          if (xhr.status >= 200 && xhr.status < 300 && data?.evidence) resolve({ evidence: data.evidence, revision: data.revision ?? 0, replayed: !!data.replayed });
          else { if (xhr.status === 403) token = undefined; reject(new ApiError(data?.error ?? `${xhr.status} ${xhr.statusText}`, xhr.status, data?.code)); }
        };
        xhr.send(file);
      });
    })();
    return { done, abort: () => xhr.abort() };
  },

  // ---------------------------------------------------------------- versions
  versions: (projectId: string) => request<{ versions: PlannedVersion[] }>('GET', `${project(projectId)}/versions`),
  version: (projectId: string, versionId: string) => request<VersionView>('GET', `${project(projectId)}/versions/${e(versionId)}`),
  createVersion: (projectId: string, input: In<typeof versionCreateSchema>) => change<{ version: PlannedVersion; replayed: boolean }>('POST', `${project(projectId)}/versions`, input),
  updateVersion: (projectId: string, versionId: string, input: In<typeof versionUpdateSchema>) => change<{ version: PlannedVersion }>('PATCH', `${project(projectId)}/versions/${e(versionId)}`, input),
  moveUnfinished: (projectId: string, fromVersionId: string, to: string) => change<{ moved: string[] }>('POST', `${project(projectId)}/versions/${e(fromVersionId)}/move-unfinished`, { to }),

  // ---------------------------------------------------------------- builds
  /** G1: a page of builds, newest first (50 by default, at most 200); `page.nextCursor` reads the next one. */
  builds: (projectId: string, q: PageQuery = {}) => request<{ builds: BuildRecord[]; page: RecordsPage }>('GET', `${project(projectId)}/builds${query({ ...q })}`),
  build: (projectId: string, ref: string) => request<{ build: BuildRecord }>('GET', `${project(projectId)}/builds/${e(ref)}`),
  /** Manual recording for any registered project: stored as recorded manually, never as observed. */
  recordBuild: (projectId: string, input: In<typeof manualBuildSchema>) => change<{ build: BuildRecord; replayed: boolean }>('POST', `${project(projectId)}/builds`, input),
  reconcileBuild: (projectId: string, ref: string, input: In<typeof membershipCorrectionSchema>) => change<{ build: BuildRecord }>('POST', `${project(projectId)}/builds/${e(ref)}/reconcile`, input),

  // ---------------------------------------------------------------- releases
  releases: (projectId: string) => request<{ releases: ReleaseRecord[] }>('GET', `${project(projectId)}/releases`),
  createRelease: (projectId: string, input: In<typeof releaseCreateSchema>) => change<{ release: ReleaseRecord; replayed: boolean }>('POST', `${project(projectId)}/releases`, input),
  updateRelease: (projectId: string, releaseId: string, input: In<typeof releaseUpdateSchema>) => change<{ release: ReleaseRecord }>('PATCH', `${project(projectId)}/releases/${e(releaseId)}`, input),
  finalizeRelease: (projectId: string, releaseId: string, expectedRevision: number) => change<{ release: ReleaseRecord }>('POST', `${project(projectId)}/releases/${e(releaseId)}/finalize`, { expectedRevision }),
  /** Records what was done elsewhere; recording it runs nothing. */
  releaseEvent: (projectId: string, releaseId: string, input: In<typeof releaseEventSchema>) => change<{ release: ReleaseRecord; replayed: boolean }>('POST', `${project(projectId)}/releases/${e(releaseId)}/events`, input),

  // ---------------------------------------------------------------- receipts and observations
  runtime: (projectId: string) => request<RuntimeView>('GET', `${project(projectId)}/runtime`),
  /** G1: receipts and observations newest first, a page at a time, past the newest 200 the runtime view holds. */
  receipts: (projectId: string, q: PageQuery = {}) => request<{ receipts: InstallReceipt[]; page: RecordsPage }>('GET', `${project(projectId)}/receipts${query({ ...q })}`),
  observations: (projectId: string, q: PageQuery = {}) => request<{ observations: RuntimeObservation[]; page: RecordsPage }>('GET', `${project(projectId)}/observations${query({ ...q })}`),
  /** G1: the last pass that read the release controller's records, and whether one runs now. */
  releaseRecords: () => request<IngestStatus>('GET', '/api/issues/release-records'),
  /** G1: reads the release controller's records now. The body is empty: the page names no fact; the service reads its own folder. */
  readReleaseRecords: () => change<{ pass: IngestPass; status: IngestStatus }>('POST', '/api/issues/release-records', {}),
  recordReceipt: (projectId: string, input: In<typeof manualReceiptSchema>) => change<{ receipt: InstallReceipt; replayed: boolean }>('POST', `${project(projectId)}/receipts`, input),
  recordObservation: (projectId: string, input: In<typeof manualObservationSchema>) => change<{ observation: RuntimeObservation; replayed: boolean }>('POST', `${project(projectId)}/observations`, input),
};

// ---------------------------------------------------------------- package F: release notes, the export bundle, result import
// (2026-11-19; server/issues/bundle-routes.ts, docs/issues/notes/F.md). Appended here so the panels and the dialogs share one client.
import type { NotesDoc } from '@shared/release-notes';
import type { BundleSelection, BundleSizeSummary, ImportOutcome, ImportPreview } from '@shared/issue-bundle';

/** A release's draft as the service answers it: refreshed from the builds (or the frozen revision), rendered both ways. */
export interface ReleaseDraftView {
  doc: NotesDoc; release: Pick<ReleaseRecord, 'id' | 'label' | 'channel' | 'state' | 'revision'>;
  notesRevision: number; saved: boolean; frozen: boolean; savedBody: string; markdown: string; text: string;
  revisions: NotesRevisionInfo[];
}
export interface NotesRevisionInfo { revision: number; state: 'Draft' | 'Finalized'; current: boolean; savedAt?: string; builds: string[]; structured: boolean }
export interface NotesDraftSave { expectedRevision: number; intro?: string; items: Array<{ issueId: string; included?: boolean; text?: string | null }> }

/** Where a notes revision is read (text for Copy) or downloaded (download: a file with a safe name), labelled Draft or Finalized. */
export const notesUrl = (projectId: string, releaseId: string, format: 'md' | 'txt' | 'json', opts: { revision?: number; download?: boolean } = {}) => `${project(projectId)}/releases/${e(releaseId)}/notes${query({ format, revision: opts.revision, download: opts.download ? '1' : undefined })}`;
/** A planned version's planning preview (never notes) as a download or text. */
export const versionPreviewUrl = (projectId: string, versionId: string, format: 'md' | 'txt', download = false) => `${project(projectId)}/versions/${e(versionId)}/notes/preview${query({ format, download: download ? '1' : undefined })}`;

async function readText(url: string): Promise<string> {
  const res = await fetch(url, { credentials: 'same-origin' });
  const text = await res.text();
  if (!res.ok) { let data: { error?: string; code?: string } = {}; try { data = JSON.parse(text); } catch { /* not JSON */ } throw new ApiError(data.error ?? `${res.status} ${res.statusText}`, res.status, data.code); }
  return text;
}

export const issueNotesApi = {
  /** A draft from a build selection's actual contents; nothing is saved. */
  draftForBuilds: (projectId: string, builds: readonly string[]) => request<{ doc: NotesDoc }>('GET', `${project(projectId)}/notes/draft${query({ builds })}`),
  /** The release's draft, refreshed from its builds (keeping the saved decisions), or its frozen revision once finalized. */
  draft: (projectId: string, releaseId: string) => request<ReleaseDraftView>('GET', `${project(projectId)}/releases/${e(releaseId)}/notes/draft`),
  /** Saves an edited draft with the release's expected revision (a conflict returns the current release). */
  saveDraft: (projectId: string, releaseId: string, input: NotesDraftSave) => change<ReleaseDraftView>('POST', `${project(projectId)}/releases/${e(releaseId)}/notes/draft`, input),
  revisions: (projectId: string, releaseId: string) => request<{ revisions: NotesRevisionInfo[] }>('GET', notesUrl(projectId, releaseId, 'json')),
  /** The exact text of a notes revision, for Copy. */
  text: (projectId: string, releaseId: string, format: 'md' | 'txt', revision?: number) => readText(notesUrl(projectId, releaseId, format, revision !== undefined ? { revision } : {})),
  preview: (projectId: string, versionId: string) => request<{ doc: NotesDoc; markdown: string; text: string; fileName: string }>('GET', `${project(projectId)}/versions/${e(versionId)}/notes/preview`),
};

export const issueBundleApi = {
  /** What an export would hold and its size; writes nothing. */
  summary: (projectId: string, selection: BundleSelection) => change<BundleSizeSummary>('POST', `${project(projectId)}/bundle/preview`, selection),
  /** The bundle itself (a zip) with the file name the service chose. */
  async export(projectId: string, selection: BundleSelection): Promise<{ blob: Blob; fileName: string; bundleId: string }> {
    if (!token) token = await approvalToken();
    const res = await fetch(`${project(projectId)}/bundle`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'x-agentic-os-approval': token }, body: JSON.stringify(selection) });
    if (!res.ok) {
      let data: { error?: string; code?: string; issues?: string[] } = {};
      try { data = await res.json(); } catch { /* not JSON */ }
      if (res.status === 403) token = undefined;
      throw new ApiError(data.error ?? `${res.status} ${res.statusText}`, res.status, data.code, data.issues);
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'agentic-os-issues.zip';
    return { blob: await res.blob(), fileName: name, bundleId: res.headers.get('x-bundle-id') ?? '' };
  },
  /** Every change a result file would make, with its provenance; nothing is applied. `reconcile`: stale results to check against the latest record. */
  previewImport: (projectId: string, text: string, reconcile: readonly string[] = []) => change<ImportPreview>('POST', `${project(projectId)}/import/preview`, { text, reconcile }),
  /** Applies only the accepted results (each reconciled one with the revision its preview showed). */
  applyImport: (projectId: string, text: string, decisions: ReadonlyArray<{ resultId: string; accept: boolean; against?: number }>) => change<ImportOutcome & { preview: ImportPreview }>('POST', `${project(projectId)}/import/apply`, { text, decisions }),
};

// ---------------------------------------------------------------- new issues from a file (2026-11-20; server/issues/import-issues.ts)
import type { ImportFileOutcome, ImportFilePreview } from '@shared/issue-import';

export interface ImportFileRequest { text: string; projectId?: string; fileName?: string }
export const issueFileImportApi = {
  /** Every item's fate (new, likely duplicate, already imported, invalid) and the project it goes to; nothing is changed. */
  preview: (r: ImportFileRequest) => change<ImportFilePreview>('POST', '/api/issues/import-file/preview', r),
  /** Creates only the accepted refs, each once (a repeat or a retry adds nothing twice), and answers with a fresh preview. */
  apply: (r: ImportFileRequest & { accept: readonly string[] }) => change<ImportFileOutcome & { preview: ImportFilePreview }>('POST', '/api/issues/import-file/apply', r),
};

// ---------------------------------------------------------------- the issues drop folder (2026-11-20; server/issues/drop-folder-routes.ts)
import type { DropFolderPass, DropFolderStatus } from '@shared/issues-drop-folder';

export const issueDropFolderApi = {
  /** Where the folder is, the switch, today's count and the last pass. */
  status: () => request<DropFolderStatus>('GET', '/api/issues/drop-folder'),
  /** Reads the folder now. The body is empty: the page names no fact; the service reads the folder itself. */
  read: () => change<{ pass: DropFolderPass; status: DropFolderStatus }>('POST', '/api/issues/drop-folder', {}),
  /** The switch, saved to data/config.json and applied at once. */
  setOn: (on: boolean) => change<DropFolderStatus>('POST', '/api/issues/drop-folder/switch', { on }),
};
