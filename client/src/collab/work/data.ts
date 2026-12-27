import { projectQuery, notFound } from '../knowledge/common';
import { workApi } from './api';

/**
 * The artifacts and issues tabs' reads (package P1), one shared query per project and record. The work engine's changes
 * reach the live stream as the project's hint (package W1: server/collab/work/routes.ts `attachWork`), so these read again
 * at once on it and after the person's own change; the poll is a slow fallback (5 s with the stream down, 30 s up).
 */
export const artifactsQuery = (projectId: string) => projectQuery(projectId, 'w.artifacts', () => workApi.artifacts(projectId, { limit: 100 }));
export const artifactQuery = (projectId: string, art: string) => projectQuery(projectId, `w.artifact ${art}`, () => workApi.artifact(projectId, art), notFound);
export const commentsQuery = (projectId: string, art: string) => projectQuery(projectId, `w.comments ${art}`, () => workApi.comments(projectId, art, { limit: 100 }));
export const issuesQuery = (projectId: string) => projectQuery(projectId, 'w.issues', () => workApi.issues(projectId, { limit: 100 }));
export const issueQuery = (projectId: string, iss: string) => projectQuery(projectId, `w.issue ${iss}`, () => workApi.issue(projectId, iss), notFound);
export const issueEvidenceQuery = (projectId: string, iss: string) => projectQuery(projectId, `w.evidence ${iss}`, () => workApi.evidence(projectId, { issue: iss, limit: 100 }));
/**
 * Evidence that names an artifact's versions as its outputs. The evidence route lists by issue only, so the page reads
 * the project's first pages of evidence (at most 300 records, three pages) and keeps what names the artifact; past that
 * it says the list may be partial.
 */
export const projectEvidenceQuery = (projectId: string) => projectQuery(projectId, 'w.evidence.all', async () => {
  const out: Awaited<ReturnType<typeof workApi.evidence>>['evidence'] = [];
  let after: string | undefined, total = 0, more = false;
  for (let page = 0; page < 3; page++) {
    const r = await workApi.evidence(projectId, { limit: 100, ...(after ? { after } : {}) });
    out.push(...r.evidence);
    total = r.total;
    if (!r.next) { more = false; break; }
    after = r.next;
    more = true;
  }
  return { evidence: out, total, partial: more };
});
