import { useState } from 'react';
import { applySaved, clearScope } from '../themes/actions';
import { themeHosts, useThemes } from '../themes/runtime';
import { currentRef, refLabel, sourceLabel } from '../themes/scope';

/**
 * The theme of this paired device (2026-11-20, docs/THEMES.md). The touch view has no workspace, so it shows this
 * device's own choice, else the application default. Choosing here writes this device's choice and nothing else: the
 * service takes the device from the pairing, never from the page, so the PC and other devices keep their look.
 */
export function TouchTheme() {
  const payload = useThemes((s) => s.payload);
  const status = useThemes((s) => s.status);
  useThemes((s) => s.tick);
  const [error, setError] = useState('');
  const view = themeHosts.viewFor(document);
  const own = payload?.profile ? payload.assignments.clients[payload.profile] : undefined;
  const shown = view ? refLabel(payload, view.resolved.ref) : null;
  const off = !payload || !!payload.readOnly;
  const pick = (id: string) => {
    setError('');
    const theme = payload?.themes.find((t) => t.id === id);
    void (theme ? applySaved({ scope: 'client' }, currentRef(theme)) : clearScope({ scope: 'client' })).then((o) => { if (!o.ok) setError(o.error); });
  };
  return (
    <>
      <h2>Theme on this device</h2>
      <p className="tv-muted">
        {shown ? `Showing “${shown.name}”, from ${sourceLabel(view!.resolved.source, payload?.profile)}.` : status === 'offline' ? 'The PC is not answering, so the theme cannot be changed right now.' : 'Reading your themes…'}
        {' '}A choice here is for this device only. The PC keeps its own.
      </p>
      <label className="tv-field">
        <span>Theme</span>
        <select aria-label="Theme on this device" disabled={off} value={own?.mode === 'fixed' ? own.ref.themeId : ''} onChange={(e) => pick(e.target.value)}>
          <option value="">{own?.mode === 'system' ? 'Follows this device’s light or dark' : 'Same as the app'}</option>
          {(payload?.themes ?? []).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </label>
      {error ? <p className="tv-error" role="alert">{error}</p> : null}
    </>
  );
}
