import { useApp } from '../store';
import { applySaved, exitPreview, restoreSignal } from './actions';
import type { ScopeInput } from './api';
import { enterSafe } from './boot';
import { themeHosts, useThemes } from './runtime';
import { currentRef, maskedBy, scopeLabel, sourceLabel, themeOf } from './scope';

/**
 * What the theme commands do (workspaces/commands.ts names them; the palette and the keyboard run them). Each is an
 * explicit act on appearance only. Choosing a theme here applies it, to the scope the row says: it is not the editor's
 * preview, which only Theme Studio starts.
 */
const say = (text: string, kind: 'ok' | 'warn' | 'info' = 'ok') => useApp.getState().toast(text, kind);
const scopeFor = (workspaceId: string | undefined): ScopeInput => (workspaceId ? { scope: 'workspace', workspaceId } : { scope: 'app' });

/** Applies a saved theme's newest version to the window's workspace, or the application default when it has none. */
export async function applyThemeHere(themeId: string, workspaceId: string | undefined, doc: Document): Promise<void> {
  const st = useThemes.getState();
  const theme = themeOf(st.payload, themeId);
  if (!theme) return say('That theme is not in the library any more.', 'warn');
  const scope = scopeFor(workspaceId);
  const out = await applySaved(scope, currentRef(theme));
  if (!out.ok) return say(out.error, 'warn');
  const resolved = themeHosts.of(doc)?.view.resolved;
  const hidden = resolved ? maskedBy(scope, resolved) : null;
  const where = scopeLabel(scope, { profile: out.state.profile });
  say(hidden ? `“${theme.name}” is saved for ${where}. This window still shows ${sourceLabel(hidden, out.state.profile)}, which comes first.` : `“${theme.name}” applied to ${where}.`);
}

/** Ends a temporary preview in this window. False when there is none (the palette then says nothing happened). */
export const exitPreviewHere = (doc: Document): false | void => (exitPreview(doc) ? undefined : false);

/** Signal, for whichever choice this window is showing now: its own, its workspace's, or the default. */
export async function restoreSignalHere(workspaceId: string | undefined, doc: Document): Promise<void> {
  const source = themeHosts.of(doc)?.view.resolved.source;
  const scope: ScopeInput = source === 'client' ? { scope: 'client' } : source === 'workspace' && workspaceId ? { scope: 'workspace', workspaceId } : { scope: 'app' };
  const out = await restoreSignal(scope);
  say(out.ok ? `Signal is back for ${scopeLabel(scope, { profile: out.state.profile })}.` : out.error, out.ok ? 'ok' : 'warn');
}

/**
 * The safe appearance, on or off: Signal whatever theme is saved, for this tab's session, with nothing saved changed. It
 * is the way back from a theme that cannot be read, reachable from the keyboard alone (Ctrl+Alt+Shift+0) in a window
 * with no address bar.
 */
export function toggleSafeAppearance(): void {
  if (useThemes.getState().boot.safe) return themeHosts.leaveSafe();
  enterSafe(window);
  useThemes.setState((s) => ({ boot: { ...s.boot, safe: true } }));
  themeHosts.refreshAll();
}
