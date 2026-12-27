import { useCallback, useState } from 'react';
import type { ThemeRecord } from '@shared/themes';
import { useApp } from '../store';
import { mainThemeWorkspace, useWorkspaces } from '../workspaces/store';
import { dock } from '../workspaces/dock';
import { SetGroup, SetLabel, SetNote, SetRow } from '../workspaces/settings/rows';
import type { ScopeInput } from './api';
import { applySaved, clearScope, followSystem, setSystemSide } from './actions';
import { settleLegacy, themeHosts, useThemes } from './runtime';
import { bindingOf, clientLabel, currentRef, kindOf, maskedBy, refLabel, scopeKey, scopeLabel, sourceLabel } from './scope';
import './theme-settings.css';

/**
 * Settings › Appearance › Theme (2026-11-20): which theme this window shows and where that choice comes from, a picker
 * that applies a saved theme to the scope it names, Follow system, Reduce transparency and the way into Theme Studio.
 * Choosing here is an explicit apply; editing and previewing are Theme Studio's. The rows are always drawn (the settings
 * search and its test find them by id) and say so when the service has not answered.
 */
export function ThemeSettings({ onClose }: { onClose?: () => void }) {
  const payload = useThemes((s) => s.payload);
  const status = useThemes((s) => s.status);
  const reduce = useThemes((s) => s.reduce);
  const systemReduce = useThemes((s) => s.systemReduce);
  const safe = useThemes((s) => s.boot.safe);
  const legacyKept = useThemes((s) => s.legacyKept);
  useThemes((s) => s.tick);
  const activeId = useWorkspaces(mainThemeWorkspace);
  const onHome = useWorkspaces((s) => !s.activeId);
  // a store selector must return a stable value (zustand 5 re-renders on every new one): the list, not a function of it
  const workspaces = useWorkspaces((s) => s.workspaces);
  const wsName = useCallback((id: string) => workspaces.find((w) => w.id === id)?.name, [workspaces]);
  const toast = useApp((s) => s.toast);
  const [picked, setPicked] = useState<ScopeInput | null>(null);

  const view = themeHosts.viewFor(typeof document === 'undefined' ? null : document);
  const where = { profile: payload?.profile, workspaceName: wsName };
  const scopes: ScopeInput[] = [...(activeId ? [{ scope: 'workspace', workspaceId: activeId } as ScopeInput] : []), { scope: 'app' }, { scope: 'client' }];
  // the picker starts on the scope whose choice this window is showing, so changing it changes what is on screen
  const winning: ScopeInput = view?.resolved.source === 'client' ? { scope: 'client' } : view?.resolved.source === 'workspace' && activeId ? { scope: 'workspace', workspaceId: activeId } : { scope: 'app' };
  const scope = picked && (picked.scope !== 'workspace' || picked.workspaceId === activeId) ? picked : winning;
  const binding = bindingOf(payload?.assignments, scope, payload?.profile);
  const themes = payload?.themes ?? [];
  const off = !payload || !!payload.readOnly;
  // before the service has answered nothing is known of the saved choice (the note above says so): no "shows …" line,
  // which would name Signal as "nothing chosen" or call a theme gone while it is only unread
  const shown = view && payload ? refLabel(payload, view.resolved.ref) : null;
  const hidden = view ? maskedBy(scope, view.resolved) : null;
  const done = (o: { ok: boolean; error?: string }) => { if (!o.ok && o.error) toast(o.error, 'warn'); };
  const option = (t: ThemeRecord) => <option key={t.id} value={t.id}>{t.name}{t.origin === 'builtin' ? '' : ' (yours)'}</option>;
  const byKind = (kind: 'dark' | 'light') => themes.filter((t) => kindOf(t) === kind);
  const find = (id: string) => themes.find((t) => t.id === id);

  return (
    <>
      <SetLabel>Theme</SetLabel>
      <SetGroup>
        <SetRow id="theme" name="Theme" hint="The colours, materials, corners and faces of the app. Choosing one here applies it where the list beside it says."
          extra={<>
            {onHome && activeId && <SetNote>Home follows the appearance of your last workspace, “{wsName(activeId)}”.</SetNote>}
            {safe && <SetNote tone="warn">The safe appearance is on: Signal is shown whatever is saved. <button type="button" className="btn sm ghost" onClick={() => themeHosts.leaveSafe()}>Show the saved theme</button></SetNote>}
            {!payload && <SetNote>{status === 'offline' ? <>The saved theme choices couldn't be read, so they can't be shown or changed right now. The window keeps the look it last had. <button type="button" className="btn sm ghost" onClick={() => void useThemes.getState().load()}>Try again</button></> : 'Reading your themes…'}</SetNote>}
            {payload?.readOnly && <SetNote tone="warn">Themes were saved by a newer version of Lattice Aspect, so this one can show them but can't change them.</SetNote>}
            {shown && view!.resolved.source === 'builtin' && <SetNote>This window shows Signal: nothing is chosen for it yet.</SetNote>}
            {shown && view!.resolved.source !== 'builtin' && <SetNote>This window shows “{shown.name}”{shown.older ? ' (an earlier saved version)' : ''}, from {sourceLabel(view!.resolved.source, payload?.profile)}.{view!.missing ? ' That theme is no longer in the library, so Signal is shown until another is chosen.' : ''}</SetNote>}
            {hidden && <SetNote tone="warn">A choice for {scopeLabel(scope, where)} is saved, and this window does not show it: {sourceLabel(hidden, payload?.profile)} comes first. <button type="button" className="btn sm ghost" disabled={off} onClick={() => void clearScope(hidden === 'client' ? { scope: 'client' } : { scope: 'workspace', workspaceId: activeId! }).then(done)}>Clear that choice</button></SetNote>}
            {legacyKept && <SetNote>This browser had the {legacyKept === 'ember' ? 'Ember' : 'Constellation'} look chosen before themes. It was not applied, because {clientLabel(payload?.profile)} already has a theme. <button type="button" className="btn sm ghost" disabled={off} onClick={() => { const t = find(legacyKept); if (t) void applySaved({ scope: 'client' }, currentRef(t)).then((o) => { done(o); if (o.ok) settleLegacy(); }); }}>Apply it to {clientLabel(payload?.profile)}</button> <button type="button" className="btn sm ghost" onClick={settleLegacy}>Dismiss</button></SetNote>}
          </>}>
          <span className="set-theme">
            <select className="select" aria-label="Where the theme applies" value={scopeKey(scope)} disabled={off} onChange={(e) => setPicked(scopes.find((s) => scopeKey(s) === e.target.value) ?? null)}>
              {scopes.map((s) => <option key={scopeKey(s)} value={scopeKey(s)}>{scopeLabel(s, where)}</option>)}
            </select>
            {binding?.mode === 'system' ? <span className="set-theme-note">follows the system</span> : (
              <select className="select" aria-label="Theme" disabled={off} value={binding?.mode === 'fixed' ? binding.ref.themeId : ''} onChange={(e) => { const t = find(e.target.value); if (t) void applySaved(scope, currentRef(t)).then(done); else void clearScope(scope).then(done); }}>
                <option value="">{scope.scope === 'app' ? 'Signal (nothing chosen)' : 'Not set: follows the next choice'}</option>
                {themes.map(option)}
              </select>
            )}
            <button type="button" className="btn sm" onClick={() => { dock.open('theme-studio'); onClose?.(); }}>Open Theme Studio</button>
          </span>
        </SetRow>
        <SetRow id="theme-follow" name="Follow system" hint="Use one theme while Windows is in dark mode and another in light mode, for the place chosen above.">
          <span className="set-theme">
            <span className="seg" role="group" aria-label="Follow system">
              <button type="button" aria-pressed={binding?.mode !== 'system'} disabled={off} onClick={() => void followSystem(scope, false).then(done)}>One theme</button>
              <button type="button" aria-pressed={binding?.mode === 'system'} disabled={off} onClick={() => void followSystem(scope, true).then(done)}>Follow system</button>
            </span>
            {binding?.mode === 'system' && (['dark', 'light'] as const).map((side) => (
              <label key={side} className="set-theme-side">
                <span>{side === 'dark' ? 'In dark mode' : 'In light mode'}</span>
                <select className="select" aria-label={`Theme in ${side} mode`} disabled={off} value={binding[side].themeId} onChange={(e) => { const t = find(e.target.value); if (t) void setSystemSide(scope, side, currentRef(t)).then(done); }}>
                  {/* a dark theme is offered for dark mode and a light one for light mode: the kind is the theme's own palette */}
                  {[...byKind(side), ...themes.filter((t) => t.id === binding[side].themeId && kindOf(t) !== side)].map(option)}
                </select>
              </label>
            ))}
          </span>
        </SetRow>
        <SetRow id="reduce-transparency" name="Reduce transparency" hint={`Makes panels and menus solid and stops blurring, for ${clientLabel(payload?.profile).toLowerCase()} only. It is kept on this device and is never part of a theme.`}
          extra={systemReduce && reduce !== 'on' ? <SetNote>Windows asks for reduced transparency, so it's on now.</SetNote> : undefined}>
          <span className="seg" role="group" aria-label="Reduce transparency">
            <button type="button" aria-pressed={reduce === 'system'} onClick={() => useThemes.getState().setReduce('system')}>As Windows</button>
            <button type="button" aria-pressed={reduce === 'on'} onClick={() => useThemes.getState().setReduce('on')}>Reduced</button>
          </span>
        </SetRow>
      </SetGroup>
    </>
  );
}
