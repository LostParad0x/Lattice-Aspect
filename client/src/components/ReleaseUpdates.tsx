import { useState } from 'react';
import type { UpdateStatus } from '@shared/release-update';
import { request } from '../api';
import { sharedQuery, useShared } from '../queries/shared';

// All panels share the service result. A manual check or a saved preference supersedes an older read.
const checks = sharedQuery(() => request<UpdateStatus>('GET', '/api/update'), () => 6 * 60 * 60 * 1000);
export const useUpdateStatus = (visible = true) => useShared(checks, visible);

export function ReleaseSettings({ visible }: { visible: boolean }) {
  const { data: status, error } = useUpdateStatus(visible);
  const [busy, setBusy] = useState<'check' | 'setting'>();
  const [failed, setFailed] = useState('');
  if (!status?.release) return null;
  if (status.sourceConfigured !== true) return <section className="sy-sec" aria-label="Software updates">
    <h3>Software updates</h3>
    <p className="faint">This copy isn’t set up to find updates, so it can’t check for them.</p>
  </section>;

  async function change(enabled?: boolean) {
    if (busy) return;
    setBusy(enabled === undefined ? 'check' : 'setting');
    setFailed('');
    try {
      const next = enabled === undefined
        ? await request<UpdateStatus>('GET', '/api/update?check=1')
        : await request<UpdateStatus>('POST', '/api/update/settings', { enabled });
      checks.set(next);
    } catch (err) { setFailed((err as Error).message); }
    finally { setBusy(undefined); }
  }

  return <section className="sy-sec" aria-label="Software updates">
    <h3>Software updates</h3>
    <label><input type="checkbox" checked={!!status.enabled} disabled={!!busy}
      onChange={e => void change(e.currentTarget.checked)} /> Check daily for updates</label>
    <p className="faint">Lattice Aspect asks its website once a day whether a newer version is out, and sends nothing about you. You choose when to download and install it.</p>
    <p role="status">{busy ? (busy === 'check' ? 'Checking…' : 'Saving…')
      : failed || error || status.error || status.message || (status.available ? `Version ${status.latest} is available` : 'No check yet.')}</p>
    {status.checkedAt ? <p className="faint">Last checked {new Date(status.checkedAt).toLocaleString()}</p> : null}
    <button className="btn sm" disabled={!!busy || !status.enabled} onClick={() => void change()}>Check for updates</button>
    {status.available && status.downloadPage ? <> <a href={status.downloadPage} target="_blank" rel="noreferrer">Open download page</a></> : null}
  </section>;
}

export function ReleaseOffer({ status }: { status: UpdateStatus }) {
  if (!status.release || !status.available || !status.downloadPage) return null;
  return <>
    <p><b>Version {status.latest} is available</b></p>
    <p><a className="btn primary sm" href={status.downloadPage} target="_blank" rel="noreferrer">Open download page</a></p>
    <details><summary>What's new</summary><p className="faint tb-release-notes">{status.notes || 'No release notes were provided.'}</p></details>
  </>;
}
