import { hostGit } from '../agents/managed/git-broker.js';
import { registryFrom, type ToolRegistry } from './registry.js';
import { projectTools, type ToolDeps } from './project.js';
import { plannedTools } from './planned.js';

/**
 * The shared tool layer's entry point (2026-10-24; docs/AGENTIC-OS-TOOL-ARCHITECTURE.md). Wired from AppContext:
 *   createToolRegistry({ files: ctx.files, projects: () => ctx.store.state.projects })
 * The caller passed to authorize and invoke is built by the route from what the server knows (for the local page:
 * { kind: 'user', id: 'local-ui', granted: ['read'] }), never from the request.
 */
export function createToolRegistry(deps: Omit<ToolDeps, 'git'> & Partial<Pick<ToolDeps, 'git'>>): ToolRegistry {
  const full: ToolDeps = { ...deps, git: deps.git ?? (() => hostGit(process.env)) };
  return registryFrom([...projectTools(full), ...plannedTools()]);
}

export { CALLER_KINDS, NEVER_GRANTED, TOOL_LIMITS, requiredClasses, type CallerKind, type ToolAuditRecord, type ToolCaller, type ToolDecision, type ToolDecisionDetail, type ToolDecisionReason, type ToolEffects, type ToolRegistry } from './registry.js';
export type { ProjectFiles, ToolDeps } from './project.js';
