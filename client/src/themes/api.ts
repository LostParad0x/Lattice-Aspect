import type { ThemeAssignments, ThemeBinding, ThemeAppearance, ThemeRecord, ThemeRef, ThemesPayload } from '@shared/themes';
import { request } from '../api';

/**
 * The service's theme routes (server/themes/routes.ts). Every change answers with the fresh library and assignments
 * (`state`), so the page never reads twice. A client's own override is always written for the profile the service derives
 * from the request: nothing here can name another client.
 */
export type ScopeInput = { scope: 'app' } | { scope: 'workspace'; workspaceId: string } | { scope: 'client' };
const opId = () => `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

export const themesApi = {
  load: () => request<ThemesPayload>('GET', '/api/themes'),
  create: (input: { name: string; description?: string; appearance: ThemeAppearance; base?: ThemeRef }) =>
    request<{ theme: ThemeRecord; state: ThemesPayload }>('POST', '/api/themes', { ...input, opId: opId() }),
  save: (themeId: string, input: { baseRev: number; appearance: ThemeAppearance; name?: string; description?: string }) =>
    request<{ theme: ThemeRecord; state: ThemesPayload }>('PUT', `/api/themes/${encodeURIComponent(themeId)}`, { ...input, opId: opId() }),
  patch: (themeId: string, input: { baseRev: number; name?: string; description?: string; favorite?: boolean }) =>
    request<{ theme: ThemeRecord; state: ThemesPayload }>('PATCH', `/api/themes/${encodeURIComponent(themeId)}`, input),
  remove: (themeId: string, replacement?: ThemeRef | 'inherit') =>
    request<{ state: ThemesPayload }>('DELETE', `/api/themes/${encodeURIComponent(themeId)}`, { ...(replacement ? { replacement } : {}), opId: opId() }),
  assign: (scope: ScopeInput, binding: ThemeBinding | null, baseRev: number) =>
    request<{ assignments: ThemeAssignments; state: ThemesPayload }>('PUT', '/api/themes/assignments', { ...scope, binding, baseRev, opId: opId() }),
  // the route takes the scope's fields at the top of the body, as the assignment route does (the walkthrough found every
  // Save & apply refused with "Validation failed" while the scope was sent as a nested object)
  saveAndApply: ({ scope, ...input }: { themeId?: string; baseRev?: number; name?: string; description?: string; appearance: ThemeAppearance; base?: ThemeRef; scope: ScopeInput; follow?: { side: 'dark' | 'light' }; assignmentsRev: number }) =>
    request<{ theme: ThemeRecord; assignments: ThemeAssignments; state: ThemesPayload }>('POST', '/api/themes/save-and-apply', { ...input, ...scope, opId: opId() }),
  importFile: (text: string, replace?: { themeId: string; baseRev: number }) =>
    request<{ theme: ThemeRecord; state: ThemesPayload }>('POST', '/api/themes/import', { text, ...(replace ? { replace } : {}), opId: opId() }),
  exportFile: (themeId: string, revision?: string) =>
    request<{ filename: string; text: string }>('GET', `/api/themes/${encodeURIComponent(themeId)}/export${revision ? `?revision=${encodeURIComponent(revision)}` : ''}`),
  legacy: (input: { identity?: string; frame?: string }) =>
    request<{ outcome: 'applied' | 'kept' | 'none'; state: ThemesPayload }>('POST', '/api/themes/legacy', input),
};
