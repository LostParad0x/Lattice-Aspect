import { projectQuery, notFound } from './common';
import { knowledgeApi } from './api';

/**
 * The knowledge and decisions tabs' reads (package P1), one shared query per project: the first page of each list (the
 * route's own page of at most 100; later pages are read on request), the instructions, and the room's conversations
 * (which name the scopes this person holds, the room's decision policy and whether history here is partial).
 */
export const itemsQuery = (projectId: string) => projectQuery(projectId, 'k.items', () => knowledgeApi.items(projectId, { limit: 100 }));
export const draftsQuery = (projectId: string) => projectQuery(projectId, 'k.drafts', () => knowledgeApi.drafts(projectId, { limit: 100 }));
export const instructionsQuery = (projectId: string) => projectQuery(projectId, 'k.instructions', () => knowledgeApi.instructions(projectId));
export const decisionsQuery = (projectId: string) => projectQuery(projectId, 'k.decisions', () => knowledgeApi.decisions(projectId, { limit: 100 }));
export const roomQuery = (projectId: string) => projectQuery(projectId, 'room', () => knowledgeApi.room(projectId));
export const tasksQuery = (projectId: string) => projectQuery(projectId, 'room.tasks', () => knowledgeApi.tasks(projectId));
export const itemQuery = (projectId: string, itemId: string) => projectQuery(projectId, `k.item ${itemId}`, () => knowledgeApi.item(projectId, itemId), notFound);

/** The scopes this person holds, from the room's conversations: each scope's first conversation names it. */
export function scopesOf(room: { conversations: Array<{ scopeId: string; title: string; restricted: boolean }> } | undefined): Array<{ id: string; label: string; restricted: boolean }> {
  const seen = new Map<string, { id: string; label: string; restricted: boolean }>();
  for (const c of room?.conversations ?? []) if (!seen.has(c.scopeId)) seen.set(c.scopeId, { id: c.scopeId, label: c.scopeId === 'project' ? 'The whole project' : `${c.title} (restricted)`, restricted: c.restricted });
  if (!seen.has('project')) seen.set('project', { id: 'project', label: 'The whole project', restricted: false });
  return [...seen.values()].sort((a, b) => Number(a.id !== 'project') - Number(b.id !== 'project'));
}
export const scopeLabel = (scopes: ReadonlyArray<{ id: string; label: string }>, id: string) => scopes.find((s) => s.id === id)?.label ?? (id === 'project' ? 'The whole project' : 'A restricted scope');
