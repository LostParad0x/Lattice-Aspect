import { builtinRevision, builtinTheme, type ResolvedBinding, type ThemeAssignments, type ThemeBinding, type ThemeKind, type ThemeRecord, type ThemeRef, type ThemeSource, type ThemesPayload } from '@shared/themes';
import type { ScopeInput } from './api';

/**
 * Words and small facts about where a theme is applied (Theme Studio, 2026-11-20). The three scopes are named for what
 * they are: the application default, one workspace, and this client. "This client" is as fine as the service can tell
 * clients apart: the desktop app, browser tabs (which share one profile) and each paired device.
 */
export const clientLabel = (profile: string | undefined): string => (profile === 'desktop' ? 'This PC' : profile?.startsWith('door:') ? 'This paired device' : 'Browser tabs');

export function scopeLabel(scope: ScopeInput, at: { profile?: string; workspaceName?: (id: string) => string | undefined }): string {
  if (scope.scope === 'app') return 'Application default';
  if (scope.scope === 'client') return clientLabel(at.profile);
  const name = at.workspaceName?.(scope.workspaceId);
  return name ? `This workspace (“${name}”)` : 'This workspace';
}

export const sourceLabel = (source: ThemeSource, profile?: string): string => (source === 'client' ? `${clientLabel(profile)}’s own choice` : source === 'workspace' ? 'this workspace’s theme' : source === 'app' ? 'the application default' : 'Signal (nothing is chosen)');

export const bindingOf = (a: ThemeAssignments | undefined, scope: ScopeInput, profile?: string): ThemeBinding | undefined => (!a ? undefined : scope.scope === 'app' ? a.app : scope.scope === 'workspace' ? a.workspaces[scope.workspaceId] : profile ? a.clients[profile] : undefined);

/** Whether a choice saved for this scope would be hidden in this document by a nearer one, and by which. */
export function maskedBy(scope: ScopeInput, resolved: ResolvedBinding): ThemeSource | null {
  const rank: Record<ThemeSource, number> = { client: 3, workspace: 2, app: 1, builtin: 0 };
  const mine = scope.scope === 'client' ? 3 : scope.scope === 'workspace' ? 2 : 1;
  return rank[resolved.source] > mine ? resolved.source : null;
}

export const themeOf = (payload: ThemesPayload | undefined, id: string): ThemeRecord | undefined => payload?.themes.find((t) => t.id === id);
export const currentRef = (t: ThemeRecord): ThemeRef => ({ themeId: t.id, revision: t.current });
export const kindOf = (t: ThemeRecord, revision = t.current): ThemeKind => t.revisions[revision]?.appearance.kind ?? 'dark';
export const signalRef = (): ThemeRef => ({ themeId: 'signal', revision: builtinRevision(builtinTheme('signal')!) });
export const paperRef = (): ThemeRef => ({ themeId: 'paper', revision: builtinRevision(builtinTheme('paper')!) });

/**
 * The name a reference shows by, and whether it is an older saved version than the theme's newest. With no library read
 * yet (the service has not answered) nothing is called gone: a built-in is named from the build, anything else is unknown.
 */
export function refLabel(payload: ThemesPayload | undefined, ref: ThemeRef): { name: string; older: boolean; missing: boolean; unknown?: boolean } {
  if (!payload) {
    const b = builtinTheme(ref.themeId);
    return b ? { name: b.name, older: false, missing: false } : { name: 'a saved theme', older: false, missing: false, unknown: true };
  }
  const t = themeOf(payload, ref.themeId);
  if (!t || !t.revisions[ref.revision]) return { name: t?.name ?? 'A theme that is gone', older: false, missing: true };
  return { name: t.name, older: t.current !== ref.revision, missing: false };
}

export const scopeKey = (scope: ScopeInput): string => (scope.scope === 'workspace' ? `workspace:${scope.workspaceId}` : scope.scope);
