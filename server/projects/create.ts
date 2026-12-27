import path from 'node:path';
import type { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import type { Project } from '../../shared/types.js';
import type { projectCreateSchema } from '../../shared/schemas.js';
import { newId, nowIso } from '../lib/ids.js';
import { identifyRepo } from '../lib/git.js';
import { projectRootProblem, rootPlaces } from './roots.js';

/**
 * Registers a project: the one way a project is made, used by POST /api/projects (the New project dialog and the first-run
 * setup) and by starter projects (server/starters/routes.ts). A folder must already exist; it is read, never changed
 * here. Its folder joins the roots this start may read. Which folders may be a project's is projects/roots.ts (security
 * review 6.3, M4): checked before anything about the folder is looked up.
 */
export function createProject(ctx: Pick<AppContext, 'config' | 'store'> & { worktreePoolCoordinator?: AppContext['worktreePoolCoordinator'] }, input: z.output<typeof projectCreateSchema>, summary?: string): Project {
  const { config, store } = ctx;
  const now = nowIso();
  let repo: Project['repo'];
  if (input.rootPath) {
    const problem = projectRootProblem(input.rootPath, rootPlaces(config));
    if (problem) throw Object.assign(new Error(problem), { code: 'BAD_REQUEST' });
    repo = identifyRepo(input.rootPath, true);
    if (!config.roots.includes(path.resolve(input.rootPath))) config.roots.push(path.resolve(input.rootPath));
  }
  const project: Project = { id: newId('proj'), name: input.name, kind: input.kind, description: input.description, rootPath: input.rootPath ? path.resolve(input.rootPath) : undefined, repo, vaultNotePath: input.vaultNotePath || undefined, tags: input.tags, archived: false, createdAt: now, updatedAt: now };
  store.mutate((s) => s.projects.push(project));
  store.appendEvent({ type: 'project.created', entityType: 'project', entityId: project.id, projectId: project.id, actor: { kind: 'user', name: 'user' }, summary: summary ?? `Project created: ${project.name}` });
  if (project.rootPath) ctx.worktreePoolCoordinator?.onProjectBound(project.id, project.rootPath);
  return project;
}
