import { useEffect, useId, useRef, useState } from 'react';
import type { OutsideWatchInput, OutsideWatchSource, OutsideWatchStatus, WatcherMcpChoice } from '@shared/watchers';
import { teamsApi } from './teams-api';

const sourceLabel = { webhook: 'Webhook on this PC', mcp: 'MCP subscription' };

interface Props {
  teamId: string;
  roles: string[];
  status: Record<OutsideWatchSource, OutsideWatchStatus>;
  busy: boolean;
  paused: boolean;
  webhookUrl?: string;
  change(input: OutsideWatchInput, showSecret?: (secret: string) => void): void;
}

export function WatcherOutsideSettings(props: Props) {
  return <div className="watch-outside">
    <OutsideSource {...props} source="webhook" />
    <OutsideSource {...props} source="mcp" />
    <p className="faint">Outside notices skip Orchestrators. File changes are recorded for you and left out of teammates’ briefs. When an outside notice hits its cap, internal sources can still send.</p>
  </div>;
}

function OutsideSource({ teamId, roles, status, busy, paused, webhookUrl, change, source }: Props & { source: OutsideWatchSource }) {
  const uid = useId(), label = sourceLabel[source], current = status[source], enabled = !!current.armedAt;
  const [open, setOpen] = useState(false), [picked, setPicked] = useState<string[]>([]);
  const [choices, setChoices] = useState<WatcherMcpChoice[]>(), [choiceError, setChoiceError] = useState('');
  const [connection, setConnection] = useState(''), [resource, setResource] = useState(''), [confirmed, confirm] = useState(false);
  // The one-time credential lives only in these mounted DOM nodes. It never enters React, the team store or browser storage.
  const reveal = useRef<HTMLDivElement>(null), output = useRef<HTMLElement>(null), copyStatus = useRef<HTMLSpanElement>(null);
  const hideSecret = () => {
    if (output.current) output.current.textContent = '';
    if (copyStatus.current) copyStatus.current.textContent = '';
    if (reveal.current) reveal.current.hidden = true;
  };
  const showSecret = (value: string) => {
    const panel = reveal.current, target = output.current;
    if (!panel || !target || !panel.closest('details')?.open) return;
    hideSecret(); target.textContent = value; panel.hidden = false;
    panel.querySelector('button')?.focus();
  };
  const copySecret = async () => {
    const target = output.current, feedback = copyStatus.current;
    if (!target?.textContent || !feedback) return;
    try { await target.ownerDocument.defaultView!.navigator.clipboard.writeText(target.textContent); feedback.textContent = 'Copied.'; }
    catch { feedback.textContent = 'Copy was denied. Select and copy the secret manually.'; }
  };
  useEffect(() => {
    if (source !== 'mcp' || !open || enabled) return;
    let current = true;
    setChoices(undefined); setChoiceError('');
    void teamsApi.watcherConnections(teamId).then(list => { if (current) setChoices(list); }).catch(e => { if (current) setChoiceError((e as Error).message); });
    return () => { current = false; };
  }, [source, teamId, open, enabled]);
  const selected = roles.filter(r => picked.includes(r));
  const unavailable = source === 'mcp' && (!confirmed || !resource.trim() || !choices?.some(c => c.id === connection && !c.unavailable));
  const labelState = { off: 'Off', connecting: 'Connecting', armed: 'Armed', paused: 'Armed · paused', reconnecting: 'Reconnecting', blocked: 'Needs attention' }[current.state];
  return <details className="watch-outside-source" onToggle={e => {
    setOpen(e.currentTarget.open);
    if (!e.currentTarget.open) hideSecret();
  }}>
    <summary>{label} <span className="faint" role="status">{labelState}</span></summary>
    {current.detail ? <p className="faint" role="status">{current.detail}</p> : null}
    {enabled ? <div className="watch-outside-fields">
      <p className="faint">Armed since {new Date(current.armedAt!).toLocaleString()} · Last event {current.lastEventAt ? new Date(current.lastEventAt).toLocaleString() : 'none yet'}</p>
      <p className="faint">Tells {current.roles?.map(r => roles.find(role => role.toLowerCase() === r) ?? r).join(', ')}.</p>
      {source === 'webhook' && webhookUrl ? <code className="watch-hook-path">{webhookUrl}</code> : null}
      <div className="watch-outside-buttons">
        <button className="btn sm" type="button" disabled={busy} onClick={() => { hideSecret(); change({ source, action: 'stop' }); }}>Turn off {source === 'webhook' ? 'webhook' : 'subscription'}</button>
        {source === 'webhook' ? <button className="btn sm" type="button" disabled={busy} onClick={() => change({ source, action: 'rotate' }, showSecret)}>Replace webhook secret</button> : null}
        {source === 'mcp' && current.state === 'blocked' ? <button className="btn sm" type="button" disabled={busy || paused} onClick={() => change({ source, action: 'retry' })}>Retry subscription</button> : null}
      </div>
    </div> : <form aria-labelledby={uid + '-label'} className="watch-outside-fields" onSubmit={e => {
      e.preventDefault();
      if (busy || paused || unavailable || !selected.length) return;
      if (source === 'webhook') change({ source, action: 'arm', roles: selected }, showSecret);
      else change({ source, action: 'arm', roles: selected, connection, resource: resource.trim(), confirmed: true });
    }}>
      <p className="faint" id={uid + '-label'}>{label} stays on until you turn it off.</p>
      <fieldset className="watch-outside-roles">
        <legend>Roles to notify</legend>
        {roles.length ? roles.map(role => <label className="managed-check" key={role}><input type="checkbox" checked={picked.includes(role)} disabled={busy || paused}
          onChange={e => setPicked(e.target.checked ? [...picked, role] : picked.filter(r => r !== role))} />{role}</label>) : <p className="faint">No eligible teammate roles.</p>}
      </fieldset>
      {source === 'webhook' ? <p className="faint">Copy the generated secret when you arm it. It is shown once.</p> : <>
        <label htmlFor={uid + '-connection'}>Connected MCP server</label>
        <select id={uid + '-connection'} value={connection} required onChange={e => { setConnection(e.target.value); confirm(false); }}>
          <option value="">{!choices ? 'Loading connections…' : choices.length ? 'Select a connection' : 'No named connection'}</option>
          {choices?.map(c => <option key={c.id} value={c.id} disabled={!!c.unavailable}>{c.name} · {c.origin}{c.unavailable ? ' · Requires sign-in' : ''}</option>)}
        </select>
        {choiceError ? <p className="err" role="alert">{choiceError}</p> : null}
        {!choices?.some(c => !c.unavailable) ? <p className="faint">Choose an existing credential-free HTTPS server by name in a teammate’s permissions. Connections that need OAuth or credentials are unavailable.</p> : null}
        <label htmlFor={uid + '-resource'}>Resource URI</label>
        <input id={uid + '-resource'} type="text" value={resource} required maxLength={1024} spellCheck={false} onChange={e => setResource(e.target.value)} />
        <label className="managed-check"><input type="checkbox" required checked={confirmed} onChange={e => confirm(e.target.checked)} />I already connected this credential-free server and approve this resource subscription.</label>
      </>}
      <button className="btn sm" type="submit" disabled={busy || paused || unavailable || !selected.length}>Arm {source === 'webhook' ? 'webhook' : 'subscription'}</button>
    </form>}
    {source === 'webhook' ? <div ref={reveal} hidden className="watch-outside-fields">
      <p>Copy the new webhook secret now.</p>
      <code className="watch-hook-path" ref={output} />
      <div className="watch-outside-buttons">
        <button type="button" className="btn sm" onClick={() => void copySecret()}>Copy webhook secret</button>
        <button type="button" className="btn sm" onClick={e => { e.currentTarget.closest('details')?.querySelector('summary')?.focus(); hideSecret(); }}>Hide webhook secret</button>
      </div>
      <span ref={copyStatus} role="status" />
    </div> : null}
  </details>;
}
