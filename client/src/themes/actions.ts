import type { ThemeBinding, ThemeRef, ThemesPayload } from '@shared/themes';
import { ApiError } from '../api';
import { themesApi, type ScopeInput } from './api';
import { themeHosts, useThemes } from './runtime';
import { bindingOf, kindOf, paperRef, signalRef, themeOf } from './scope';

/**
 * The explicit theme actions outside the editor (Settings, the command palette, the library's "Apply"): assign a saved
 * theme to a scope, follow the system, clear a scope. Each is one request that names the assignments it read, so a change
 * made elsewhere in between is refused and read again rather than overwritten. None of them saves a draft, and none
 * touches anything but appearance: no layout, agent, task or permission is changed by a theme.
 */
export type Outcome = { ok: true; state: ThemesPayload } | { ok: false; error: string; conflict?: boolean };

const fail = (e: unknown): Outcome => {
  const conflict = e instanceof ApiError && e.status === 409;
  return { ok: false, conflict, error: conflict ? 'The theme choices were changed in another window. They have been read again: try once more.' : e instanceof Error ? e.message : 'The service could not be reached, so nothing was saved.' };
};

async function assign(scope: ScopeInput, binding: ThemeBinding | null): Promise<Outcome> {
  const st = useThemes.getState();
  if (!st.payload) return { ok: false, error: 'The service has not answered yet, so nothing can be saved.' };
  if (st.payload.readOnly) return { ok: false, error: 'Themes were saved by a newer version of Lattice Aspect and are read-only in this one.' };
  try {
    const r = await themesApi.assign(scope, binding, st.payload.assignments.rev);
    st.setPayload(r.state);
    return { ok: true, state: r.state };
  } catch (e) {
    const out = fail(e);
    // someone else changed the choices: read them, so the next press works from what is true
    if (!out.ok && out.conflict) await st.load();
    return out;
  }
}

/**
 * Applies a saved revision to a scope. Where that scope follows the system, the theme takes the side of its own kind (a
 * light theme becomes the light choice) and the other side is left as it was.
 */
export function applySaved(scope: ScopeInput, ref: ThemeRef): Promise<Outcome> {
  const st = useThemes.getState();
  const cur = bindingOf(st.payload?.assignments, scope, st.payload?.profile);
  const theme = themeOf(st.payload, ref.themeId);
  if (cur?.mode === 'system' && theme) {
    const side = kindOf(theme, ref.revision);
    return assign(scope, { mode: 'system', dark: side === 'dark' ? ref : cur.dark, light: side === 'light' ? ref : cur.light });
  }
  return assign(scope, { mode: 'fixed', ref });
}

/** Follow the system's light or dark for a scope (Signal and Paper to begin with), or go back to one fixed theme. */
export function followSystem(scope: ScopeInput, on: boolean): Promise<Outcome> {
  const st = useThemes.getState();
  const cur = bindingOf(st.payload?.assignments, scope, st.payload?.profile);
  if (on) {
    if (cur?.mode === 'system') return Promise.resolve({ ok: true, state: st.payload! });
    const had = cur?.mode === 'fixed' ? cur.ref : undefined;
    const theme = had ? themeOf(st.payload, had.themeId) : undefined;
    const light = theme && had && kindOf(theme, had.revision) === 'light';
    return assign(scope, { mode: 'system', dark: had && !light ? had : signalRef(), light: had && light ? had : paperRef() });
  }
  if (cur?.mode !== 'system') return Promise.resolve({ ok: true, state: st.payload! });
  return assign(scope, { mode: 'fixed', ref: st.prefersDark ? cur.dark : cur.light });
}

export const setSystemSide = (scope: ScopeInput, side: 'dark' | 'light', ref: ThemeRef): Promise<Outcome> => {
  const st = useThemes.getState();
  const cur = bindingOf(st.payload?.assignments, scope, st.payload?.profile);
  if (cur?.mode !== 'system') return Promise.resolve({ ok: false, error: 'This scope does not follow the system.' });
  return assign(scope, { ...cur, [side]: ref });
};

/** Removes a scope's own choice, so it shows what the next scope says. The library is never touched. */
export const clearScope = (scope: ScopeInput): Promise<Outcome> => assign(scope, null);

/** Signal as the application default: the one-press way back to the look the app ships with. */
export const restoreSignal = (scope: ScopeInput = { scope: 'app' }): Promise<Outcome> => assign(scope, { mode: 'fixed', ref: signalRef() });

/** Ends a preview in a document, if one is on. */
export function exitPreview(doc: Document): boolean {
  const host = themeHosts.of(doc);
  if (!host?.view.previewing) return false;
  host.clearPreview();
  return true;
}

/** Hands the owner one saved revision as a file, through an ordinary download. */
export async function downloadTheme(doc: Document, themeId: string, revision?: string): Promise<Outcome> {
  try {
    const file = await themesApi.exportFile(themeId, revision);
    const win = doc.defaultView ?? window;
    const url = win.URL.createObjectURL(new win.Blob([file.text], { type: 'application/json' }));
    const a = doc.createElement('a');
    a.href = url;
    a.download = file.filename;
    doc.body.appendChild(a);
    a.click();
    a.remove();
    win.setTimeout(() => win.URL.revokeObjectURL(url), 1000);
    return { ok: true, state: useThemes.getState().payload! };
  } catch (e) {
    return fail(e);
  }
}
