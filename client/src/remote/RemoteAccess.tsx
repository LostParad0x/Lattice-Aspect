import { useEffect, useRef, useState } from 'react';
import { Copy, Smartphone } from 'lucide-react';
import { useApp } from '../store';
import { fmtDate, fmtShort, relTime } from '../components/ui';
import { copyText } from '../panels/util';
import { remoteApi, serveCommand, useRemoteStatus } from './remote-api';
import type { RemoteDeviceView, RemoteEventView, RemotePairingView, RemoteStatus } from '@shared/remote';
import { SetGroup, SetLabel, SetNote, SetRow, Toggle } from '../workspaces/settings/rows';
import './remote.css';

const minutesLeft = (iso: string) => Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / 60_000));

/** Consecutive identical entries (an editor saving as you type) read as one line with a count. */
function collapse(events: RemoteEventView[]): Array<RemoteEventView & { count: number }> {
  const out: Array<RemoteEventView & { count: number }> = [];
  for (const e of events) {
    const last = out[out.length - 1];
    if (last && last.actor === e.actor && last.summary === e.summary) last.count++;
    else out.push({ ...e, count: 1 });
  }
  return out;
}

function DoorState({ s }: { s: RemoteStatus }) {
  if (!s.enabled) return <span className="rm-state">Off</span>;
  if (s.door.listening) return <span className="rm-state on">Listening on 127.0.0.1:{s.door.port}</span>;
  return <span className="rm-state err">Not listening{s.door.error ? `: ${s.door.error}` : ' yet'}</span>;
}

/**
 * Remote access (the owner, 2026-10-22; docs/REMOTE-COMPANION.md), in Settings › Remote and voice: the remote door's switch,
 * the Tailscale address and login it is pinned to, pairing requests to approve or deny (only here on the PC), the paired
 * devices with Rename and Revoke, and the recent remote actions. Opened through the door, the same section shows without
 * approving or turning the door on; turning it off and revoking work from there too.
 */
export function RemoteAccess({ focus = false }: { focus?: boolean }) {
  const { data: s, error } = useRemoteStatus();
  const toast = useApp((x) => x.toast);
  const ask = useApp((x) => x.ask);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const ready = !!s;
  useEffect(() => {
    if (focus && ready) ref.current?.scrollIntoView({ block: 'start' });
  }, [focus, ready]);
  if (!s) {
    return (
      <section ref={ref} aria-label="Remote access">
        <SetLabel>Remote access</SetLabel>
        <SetNote tone={error ? 'err' : undefined}>{error ?? 'Reading…'}</SetNote>
      </section>
    );
  }
  const local = !s.viaDoor;
  const waiting = s.pairings.filter((p) => p.state === 'pending' || p.state === 'approved');
  const devices = s.devices.filter((d) => !d.revokedAt);
  const revoked = s.devices.filter((d) => d.revokedAt);
  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await fn();
      if (done) toast(done, 'ok');
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  const turn = async (on: boolean) => {
    if (on && !(await ask({ title: 'Turn on remote access?', message: `Tailscale Serve can then forward devices on your tailnet to Lattice Aspect (port ${s.door.port} on this PC). Only devices you approve here get in. A paired device can do anything you can do on this PC, including using terminals and deleting things.`, confirmLabel: 'Turn on' })).ok) return;
    await act(() => remoteApi.setEnabled(on), on ? 'Remote access is on.' : 'Remote access is off.');
  };
  const approve = async (p: RemotePairingView) => {
    const message = `Code ${p.code}, from ${p.login}${p.from ? ` at ${p.from}` : ''}. Check that the device shows the same code. Once paired, it can do anything you can do here, including using terminals and deleting things, until you revoke it.${s.pinned ? '' : ` This first approval also pins remote access to ${p.host} as ${p.login}.`}`;
    if ((await ask({ title: `Pair “${p.name}”?`, message, confirmLabel: 'Approve' })).ok) await act(() => remoteApi.approve(p.id), `${p.name} is approved. It finishes pairing on its side.`);
  };
  const rename = async (d: RemoteDeviceView) => {
    const r = await ask({ title: 'Rename device', input: { label: 'Name', initial: d.name, required: true }, confirmLabel: 'Rename' });
    const name = r.value?.trim();
    if (r.ok && name && name !== d.name) await act(() => remoteApi.rename(d.id, name));
  };
  const revoke = async (d: RemoteDeviceView) => {
    const message = d.current ? 'This is the device you’re using. It loses access straight away and must be paired again on the PC.' : 'It loses access straight away, open terminals included, and must be paired again on the PC to come back.';
    if ((await ask({ title: `Revoke “${d.name}”?`, message, danger: true, confirmLabel: 'Revoke' })).ok) await act(() => remoteApi.revoke(d.id), `${d.name} is revoked.`);
  };
  const reset = async () => {
    const message = 'Every paired device loses access, and the saved Tailscale address and login are forgotten. The next device you approve saves them again. Use this after renaming the PC or the tailnet.';
    if ((await ask({ title: 'Unpair every device?', message, danger: true, confirmLabel: 'Unpair all' })).ok) await act(() => remoteApi.reset(), 'Every device is unpaired.');
  };

  // Settings › Remote and voice (2026-11-12): the switch is a row with the door's state on its line and the section's
  // paragraph as its detail; the command to forward it, the pinned address and the lists follow as before
  return (
    <section ref={ref} className="rm" aria-labelledby="rm-title">
      <SetLabel id="rm-title">Remote access</SetLabel>
      {s.unavailable ? <div className="sw-banner warn">{s.unavailable}</div> : null}
      <SetGroup>
        <SetRow
          id="remote-door"
          name="Remote access"
          hint={<><DoorState s={s} /> · for your own devices, through Tailscale Serve</>}
          detail="Off unless you turn it on: a second listener on this PC that only Tailscale Serve forwards to, for your iPad. A device you approve here can do anything you can do on this PC, terminals and deletes included. New devices are approved only here."
          extra={s.enabled && local ? (
            <div className="rm-serve">
              <span className="faint small">Forward it once from this PC with Tailscale Serve (your tailnet only, never Funnel):</span>
              <span className="sw-row">
                <code className="mono">{serveCommand(s.door.port)}</code>
                <button className="btn sm ghost" aria-label="Copy the command" onClick={() => void copyText(serveCommand(s.door.port), toast)}>
                  <Copy size={12} />
                </button>
              </span>
            </div>
          ) : undefined}
        >
          {/* on but not listening: turning it on again is offered, as the On button was */}
          {s.enabled && !s.door.listening && local ? (
            <button className="btn sm ghost" disabled={busy || !!s.unavailable} onClick={() => void turn(true)}>
              Turn on again
            </button>
          ) : null}
          <Toggle label="Remote access" checked={s.enabled} disabled={busy || !!s.unavailable || (!s.enabled && !local)} title={local ? undefined : 'Turned on only in Lattice Aspect on the PC'} onChange={(on) => void turn(on)} />
        </SetRow>
        <SetRow
          name="Pinned address"
          hint={s.pinned ? (
            <>
              <span className="mono">https://{s.pinned.host}</span> as {s.pinned.login}, pinned {fmtShort(s.pinned.at)}.
            </>
          ) : 'Not pinned yet: the first device you approve fixes the Tailscale address and login.'}
        />
      </SetGroup>

      {waiting.length ? <SetLabel>Pairing requests</SetLabel> : null}
      {waiting.length ? (
        <div className="rm-list" role="list" aria-label="Pairing requests">
          {waiting.map((p) => (
            <div key={p.id} className="rm-item pairing" role="listitem">
              <span className="rm-code mono" aria-label={`Code ${p.code}`}>{p.code}</span>
              <span className="rm-main">
                <b>{p.name}</b>
                <em>
                  {p.login}
                  {p.from ? ` · ${p.from}` : ''} · {p.state === 'approved' ? 'approved, waiting for the device' : `expires in ${minutesLeft(p.expiresAt)} min`}
                </em>
              </span>
              {local && p.state === 'pending' ? (
                <span className="rm-actions">
                  <button className="btn sm primary" disabled={busy} onClick={() => void approve(p)}>
                    Approve
                  </button>
                  <button className="btn sm ghost" disabled={busy} onClick={() => void act(() => remoteApi.deny(p.id), 'Pairing request denied.')}>
                    Deny
                  </button>
                </span>
              ) : !local ? (
                <span className="faint tiny">Approve on the PC</span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <SetLabel setting="remote-devices">Paired devices</SetLabel>
      {devices.length ? (
        <div className="rm-list" role="list" aria-label="Paired devices">
          {devices.map((d) => (
            <div key={d.id} className="rm-item" role="listitem">
              <Smartphone size={14} aria-hidden />
              <span className="rm-main">
                <b>
                  {d.name}
                  {d.current ? <span className="rm-tag">this device</span> : null}
                </b>
                <em>
                  {d.login}
                  {d.from ? ` · ${d.from}` : ''} · paired {fmtShort(d.createdAt)} · last seen {relTime(d.lastSeenAt)}
                </em>
              </span>
              <span className="rm-actions">
                <button className="btn sm ghost" disabled={busy || !!s.unavailable} onClick={() => void rename(d)}>
                  Rename
                </button>
                <button className="btn sm danger" disabled={busy || !!s.unavailable} onClick={() => void revoke(d)}>
                  Revoke
                </button>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <SetNote>No device is paired. With the switch on and Tailscale Serve forwarding, open the address on the device, tap Pair, and approve its code here.</SetNote>
      )}
      {revoked.length ? <SetNote>Revoked: {revoked.map((d) => `${d.name} (${fmtShort(d.revokedAt)})`).join(', ')}</SetNote> : null}
      {local && (s.pinned || devices.length) ? (
        <div className="sw-row">
          <button className="btn sm danger" disabled={busy || !!s.unavailable} onClick={() => void reset()}>
            Unpair all and forget the address
          </button>
        </div>
      ) : null}

      {s.events.length ? (
        <details className="rm-events">
          <summary className="small">Recent remote activity</summary>
          <ol>
            {collapse(s.events).map((e, i) => (
              <li key={`${e.at}-${i}`}>
                <time className="mono" dateTime={e.at}>
                  {fmtDate(e.at)}
                </time>{' '}
                <b>{e.actor}</b> {e.summary}
                {e.count > 1 ? <span className="faint"> ×{e.count}</span> : null}
              </li>
            ))}
          </ol>
        </details>
      ) : null}
    </section>
  );
}
