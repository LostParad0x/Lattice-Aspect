import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { sameKey } from '../lib/page-key.js';
import type { ModuleApi } from '../modules/registry.js';
import type { IssueService } from './service.js';
import { requestActor } from './routes.js';
import { fileImportsFor } from './import-issues.js';
import { ISSUE_IMPORT_LIMITS, importFileApplySchema, importFilePreviewSchema } from '../../shared/issue-import.js';

/**
 * Importing new issues from a file (2026-11-20; server/issues/import-issues.ts, shared/issue-import.ts), registered by the
 * `issues` module beside the bundle routes, so with the module off both answer 404 MODULE_OFF. Each is a POST that needs the
 * page key (the app's guard), the app's own Origin and this start's approval token; the actor comes from the listener (the
 * owner on the page, or the paired device through the door), never from the body.
 *
 *   POST /issues/import-file/preview   { text, projectId?, fileName? }            every item's fate; nothing is changed
 *   POST /issues/import-file/apply     { text, projectId?, fileName?, accept }    creates only the accepted refs
 *
 * `projectId` is the dialog's own choice of project, which wins over the file's. The body is capped at twice the file's
 * limit (the file travels as a JSON string, whose escapes can make it longer); the file itself is held to 2 MB.
 */
export function registerIssueFileImportRoutes(api: ModuleApi, ctx: AppContext): void {
  const svc = (): IssueService => { if (!ctx.issues) throw coded('Issues and Releases is not running in this service.', 'UNAVAILABLE'); return ctx.issues; };
  const approved = (c: Context) => {
    if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
  };
  const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
    try { approved(c); return c.json((await fn(c)) as object, 200); } catch (error) { return fail(c, error); }
  };
  api.use('/issues/import-file/*', bodyLimit({ maxSize: ISSUE_IMPORT_LIMITS.fileBytes * 2 + 64 * 1024, onError: (c) => c.json({ error: `An issue import file is at most ${ISSUE_IMPORT_LIMITS.fileBytes / 1024 / 1024} MB. Nothing was read.`, code: 'TOO_LARGE' }, 413) }));

  api.post('/issues/import-file/preview', wrap(async (c) => {
    const input = await body(c, importFilePreviewSchema);
    return fileImportsFor(svc()).preview(input.text, { ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.fileName ? { fileName: input.fileName } : {}) }, requestActor(c));
  }));
  api.post('/issues/import-file/apply', wrap(async (c) => {
    const input = await body(c, importFileApplySchema);
    return fileImportsFor(svc()).apply(input.text, { ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.fileName ? { fileName: input.fileName } : {}), accept: input.accept }, requestActor(c));
  }));
}
