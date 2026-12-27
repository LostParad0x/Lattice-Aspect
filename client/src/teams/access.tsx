import { boundedRead } from '../agents/bounded-read';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Globe, Lock, LockOpen, PencilLine, ShieldCheck, Wrench } from 'lucide-react';
import { ACCESS_CONTRACT, ACCESS_LABEL, DEV_TOOL_LABEL, DEV_TOOLS, describeAccess, effectiveAccess, fitApprovals, widens, type AccessAvailability, type AccessMode, type AccessSummary, type DevTool } from '@shared/access';
import type { Backend, ManagedConfig, ManagedSession } from '@shared/unified';
import { currentRouteEpoch, managedApi, useAccountRouteEpoch } from '../agents/managed-api';
import { useApp } from '../store';
import './access.css';

/**
 * Filesystem access, shown as enforced (shared/access.ts, 2026-10-10): a mode chip with what the agent can read,
 * write and reach, the mechanism behind it and what it does not guarantee. Never a requested setting dressed up as
 * a guarantee: Codex Project Restricted appears only after this PC's marker-file self-test passed, and each development
 * tool only after its own measurement (the Node toolchain ran a project's npm test inside the container).
 */
const cache = new Map<Backend, { at: number; epoch: number; value: Promise<AccessAvailability[]> }>();
export function accessModes(provider: Backend, check = false): Promise<AccessAvailability[]> {
  const hit = cache.get(provider);
  if (!check && hit && hit.epoch === currentRouteEpoch() && Date.now() - hit.at < 60_000) return hit.value;
  const value = managedApi.access(provider, check).then(r => r.modes);
  cache.set(provider, { at: Date.now(), epoch: currentRouteEpoch(), value }); value.catch(() => cache.delete(provider));
  return value;
}
/** A completion belongs to the form/runtime that started it, not merely whichever one is current when it returns. */
export function accessReadIsCurrent(request: number, current: number, requestedIdentity: string, currentIdentity: string) {
  return request === current && requestedIdentity === currentIdentity;
}

/** identity is normally the provider; a form with several runtimes supplies its runtime key so an older selection cannot
 * replace its availability when the two runtimes share a provider. */
export function useAccessModes(provider: Backend, identity: string = provider) {
  const [savedModes, setSavedModes] = useState<{ identity: string; modes?: AccessAvailability[] }>(), [savedError, setSavedError] = useState<{ identity: string; message: string }>(), epoch = useAccountRouteEpoch();
  const serial = useRef(0), currentIdentity = useRef(identity);
  // This makes a result from the old selection harmless even in the render-to-effect gap after a runtime switch.
  currentIdentity.current = identity;
  const read = useCallback((forIdentity: string, request: () => Promise<AccessAvailability[]>) => {
    const mine = ++serial.current;
    setSavedModes({ identity: forIdentity });
    setSavedError(undefined);
    return boundedRead(request(), 'Checking what this agent can reach took too long.').then((modes) => {
      if (accessReadIsCurrent(mine, serial.current, forIdentity, currentIdentity.current)) setSavedModes({ identity: forIdentity, modes });
      return modes;
    }).catch((e) => {
      if (accessReadIsCurrent(mine, serial.current, forIdentity, currentIdentity.current)) setSavedError({ identity: forIdentity, message: (e as Error).message });
      throw e;
    });
  }, []);
  const invalidatePendingRead = useCallback(() => { serial.current++; }, []);
  useEffect(() => {
    void read(identity, () => accessModes(provider)).catch(() => undefined);
    return invalidatePendingRead;
  }, [provider, identity, epoch, read, invalidatePendingRead]);
  const recheck = useCallback(() => { void read(identity, () => accessModes(provider, true)).catch(() => undefined); }, [provider, identity, read]);
  /** Bypass this form's old view after a stale selection, but retain the server's existing measurement (no self-test). */
  const reload = useCallback(() => { void read(identity, () => managedApi.access(provider).then(r => r.modes)).catch(() => undefined); }, [provider, identity, read]);
  return { modes: savedModes?.identity === identity ? savedModes.modes : undefined, error: savedError?.identity === identity ? savedError.message : '', recheck, reload };
}

/** The mode chip with reads / writes / network glyphs; the title holds the mechanism and the limits. */
export function AccessBadge({ summary, compact }: { summary: AccessSummary; compact?: boolean }) {
  const title = `${summary.label}: ${summary.enforcement}.\nReads: ${summary.reads === 'folder' ? 'only its folder' : 'anything your Windows account can read'}${summary.readOnly?.length ? ` (plus read only: ${summary.readOnly.join(', ')})` : ''}. Writes: ${summary.writes.length ? summary.writes.join(', ') : 'none'}. Network: ${summary.networkDetail ?? summary.network}.${summary.devTools?.length ? `\nTools: ${summary.devTools.map(t => DEV_TOOL_LABEL[t]).join(', ')}.` : ''}${summary.incompatible ? `\nThis version can't run it: ${summary.incompatible}` : ''}\nNot guaranteed: ${summary.limits.join(' ')}`;
  return <span className={`acc-badge m-${summary.mode}${compact ? ' compact' : ''}${summary.incompatible ? ' incompatible' : ''}`} title={title}>
    {summary.incompatible ? <AlertTriangle size={11} aria-hidden /> : summary.mode === 'restricted' ? <ShieldCheck size={11} aria-hidden /> : <LockOpen size={11} aria-hidden />}
    <span className="acc-label">{summary.label}</span>
    {summary.incompatible ? <span className="acc-cap incompatible">can't run in this version</span> : null}
    {compact ? null : <>
      <span className={`acc-cap r-${summary.reads}`}>{summary.reads === 'folder' ? (summary.readOnly?.length || summary.devTools?.includes('node') ? 'reads its folder + Node.js' : 'reads its folder') : 'reads beyond its folder'}</span>
      <span className={`acc-cap w-${summary.writes.length ? 'yes' : 'no'}`}>{summary.writesAnywhere ? 'writes anywhere' : summary.writes.length ? 'writes its folder' : 'no writes'}</span>
      {summary.devTools?.length ? <span className="acc-cap tools"><Wrench size={10} aria-hidden /> {summary.devTools.join(' + ')}</span> : null}
      <span className={`acc-cap n-${summary.network}`}><Globe size={10} aria-hidden /> {summary.network === 'off' ? (summary.networkMode === 'ask' ? 'network on request' : 'no network') : summary.networkMode === 'on' ? 'network on' : summary.networkMode === 'ask' ? 'network on request' : 'network not blocked'}</span>
    </>}
  </span>;
}

/** The full picture for inspection: where it works, what it can reach, how that is enforced, and what is not. */
export function AccessDetails({ summary }: { summary: AccessSummary }) {
  return <div className="acc-wrap">
    {summary.incompatible ? <p className="acc-incompatible" role="alert"><AlertTriangle size={12} aria-hidden /> This version can't run this agent as it's set up: {summary.incompatible} Its saved permissions are kept as they are, and nothing runs with less protection.</p> : null}
    <dl className="acc-details">
      <dt>Mode</dt><dd><AccessBadge summary={summary} compact />{summary.requested && summary.requested !== summary.mode ? <span className="faint"> (asked for {ACCESS_LABEL[summary.requested]}, which this AI tool doesn't offer)</span> : null}</dd>
      <dt>Working folder</dt><dd><code>{summary.cwd}</code></dd>
      {summary.projectRoot && summary.projectRoot !== summary.cwd ? <><dt>Project root</dt><dd><code>{summary.projectRoot}</code></dd></> : null}
      <dt>Writes</dt><dd>{summary.writesAnywhere ? <>anywhere your Windows account can write (nothing limits it){summary.writes.length ? <>; it works in {summary.writes.map(w => <code key={w}>{w}</code>)}</> : null}</> : summary.writes.length ? summary.writes.map(w => <code key={w}>{w}</code>) : 'nothing'}</dd>
      <dt>Reads</dt><dd>{summary.reads === 'folder' ? 'only its work folder (and Windows system files)' : 'anything your Windows account can read'}</dd>
      {summary.readOnly?.length ? <><dt>Also reads (read only)</dt><dd>{summary.readOnly.map(p => <code key={p}>{p}</code>)}</dd></> : summary.devTools?.includes('node') ? <><dt>Also reads (read only)</dt><dd>the Node.js folder (shown after its first reply)</dd></> : null}
      <dt>Network</dt><dd>{summary.networkDetail ?? summary.network}{summary.domains?.length ? <> Destinations: {summary.domains.map(d => <code key={d}>{d}</code>)}</> : null}</dd>
      {summary.locations?.length ? <><dt>Extra folders</dt><dd>{summary.locations.map(l => <code key={l.path}>{l.path} ({l.write ? 'read and write' : 'read only'})</code>)}</dd></> : null}
      {summary.attachments?.length ? <><dt>Attachments (read only)</dt><dd>{summary.attachments.map(p => <code key={p}>{p}</code>)} <span className="faint">allowed because you attached files in its conversations, not one of its extra folders</span></dd></> : null}
      {summary.approvalsDetail ? <><dt>Approvals</dt><dd>{summary.approvalsDetail}</dd></> : null}
      <dt>MCP servers</dt><dd>{summary.mcp?.length ? <>{summary.mcp.map(n => <code key={n}>{n}</code>)} {summary.mcpDetail}</> : summary.ownMcp ?? 'none (your MCP servers stay off for it)'}</dd>
      <dt>Extra tools</dt><dd>{summary.grants?.length ? summary.grants.join(', ') : summary.allTools ? 'none ticked (it has every other tool its AI tool has, in any role: Trusted in Standard Local)' : 'none (only what its role, folder access and network give it)'}</dd>
      {summary.role ? <><dt>Working role</dt><dd>{summary.role}</dd></> : null}
      <dt>Can run</dt><dd>{summary.tools}</dd>
      <dt>Enforced by</dt><dd>{summary.enforcement}</dd>
      <dt>Not guaranteed</dt><dd><ul>{summary.limits.map((l, i) => <li key={i}>{l}</li>)}</ul></dd>
    </dl>
  </div>;
}

/** Development tools for Codex Project Restricted (contract 2): each shows exactly what it grants and its measurement. */
function DevTools({ availability, tools, onChange }: { availability?: AccessAvailability; tools: DevTool[]; onChange: (tools: DevTool[]) => void }) {
  const node = availability?.tools?.node, git = availability?.tools?.git;
  const toggle = (t: DevTool, on: boolean) => onChange(DEV_TOOLS.filter(x => x === t ? on : tools.includes(x)));
  return <fieldset className="acc-tools">
    <legend>Development tools</legend>
    <label className={node?.available ? '' : 'off'}><input type="checkbox" checked={tools.includes('node')} disabled={!node?.available && !tools.includes('node')} onChange={e => toggle('node', e.target.checked)} />
      <span><strong>Node.js</strong>{node?.version ? ` ${node.version}` : ''}: read-only access to {node?.location ? <code>{node.location}</code> : 'the Node folder on PATH'}; node, npm.cmd and npx.cmd run inside the container (for tests and scripts).
        {node?.measured ? <span className="faint"> Self-test {node.measured.ok ? 'passed' : 'did not pass'}: {node.measured.detail}</span> : null}
        {!node?.available && node?.reason ? <span className="faint"> Not available: {node.reason}</span> : null}</span></label>
    <label className={git?.available ? '' : 'off'}><input type="checkbox" checked={tools.includes('git')} disabled={!git?.available && !tools.includes('git')} onChange={e => toggle('git', e.target.checked)} />
      <span><strong>Git inspection</strong>: the app reads status, diff, log and show of its own folder for it, outside the container, because git can't run inside. Works in conversations started with this on.
        {!git?.available && git?.reason ? <span className="faint"> Not available: {git.reason}</span> : null}</span></label>
  </fieldset>;
}

/** Mode choice for a new agent: unavailable modes stay visible with the reason (and Codex's self-test result). With
 * tools/onToolsChange, Codex Project Restricted also offers its development tools; a new agent (tools undefined) starts
 * with every tool this PC measured as available. */
export function AccessModeSelect({ provider, value, onChange, policy, compact, tools, onToolsChange, grants }: { provider: Backend; grants?: ManagedConfig['grants']; value: AccessMode | undefined; onChange: (mode: AccessMode) => void; policy: ManagedConfig['policy']; compact?: boolean; tools?: DevTool[]; onToolsChange?: (tools: DevTool[]) => void }) {
  const { modes, error, recheck } = useAccessModes(provider);
  const mode = effectiveAccess(provider, { access: value });
  useEffect(() => { const m = modes?.find(x => x.mode === mode); if (m && !m.available) { const other = modes?.find(x => x.available); if (other) onChange(other.mode); } }, [modes, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  const restricted = modes?.find(x => x.mode === 'restricted');
  const offersTools = provider === 'codex' && mode === 'restricted' && !!onToolsChange;
  useEffect(() => { if (offersTools && tools === undefined && restricted) onToolsChange!(DEV_TOOLS.filter(t => restricted.tools?.[t]?.available)); }, [offersTools, tools, restricted]); // eslint-disable-line react-hooks/exhaustive-deps
  const chosen = offersTools ? tools ?? [] : [];
  const summary = describeAccess({ provider, config: { access: mode, policy, ...(chosen.length ? { tools: chosen, accessContract: ACCESS_CONTRACT } : {}), ...(grants?.length ? { grants } : {}) }, cwd: 'its folder', ...(chosen.includes('node') && restricted?.tools?.node?.location ? { toolchain: restricted.tools.node.location } : {}) });
  return <div className="acc-select">
    <label>Filesystem access<select value={mode} onChange={e => onChange(e.target.value as AccessMode)}>
      {(['restricted', 'standard'] as const).map(m => { const a = modes?.find(x => x.mode === m); return <option key={m} value={m} disabled={!!a && !a.available}>{ACCESS_LABEL[m]}{a && !a.available ? ' · not available' : !a ? ' · checking…' : ''}</option>; })}
    </select></label>
    {offersTools ? <DevTools availability={restricted} tools={chosen} onChange={onToolsChange!} /> : null}
    {compact ? null : <><p className="acc-explain"><AccessBadge summary={summary} /></p>
    <p className="faint acc-limits">{summary.enforcement}. Not guaranteed: {summary.limits.join(' ')}</p></>}
    {modes?.filter(x => !x.available).map(x => <p key={x.mode} className="faint acc-unavailable"><Lock size={10} aria-hidden /> {ACCESS_LABEL[x.mode]} is not available: {x.reason}</p>)}
    {provider === 'codex' && restricted?.measured ? <p className="faint acc-measured">Self-test {restricted.measured.ok ? 'passed' : 'did not pass'} {new Date(restricted.measured.at).toLocaleString()}: {restricted.measured.detail} <button type="button" className="btn ghost sm" onClick={recheck}>Check again</button></p> : null}
    {error ? <p className="err">{error}</p> : null}
  </div>;
}

/** Changing a live agent's mode or tools: applies before its next turn (never mid-turn); widening asks for a confirm. */
export function AccessEditor({ session, onDone, compact }: { session: ManagedSession; onDone?: () => void; compact?: boolean }) {
  const [mode, setMode] = useState<AccessMode>(effectiveAccess(session.provider, session.config)), [busy, setBusy] = useState(false), [issue, setIssue] = useState('');
  const [tools, setTools] = useState<DevTool[]>(session.config.tools ?? []);
  // a mode that cannot hold Trusted (Project Restricted) narrows it, and says so (review of 2026-11-10: it used to error)
  const fitted = fitApprovals(session.provider, { ...session.config, access: mode, ...(mode === 'restricted' && session.provider === 'codex' && tools.length ? { tools } : { tools: undefined }) } as ManagedConfig);
  const next: ManagedConfig = fitted.config;
  const wider = widens(session.provider, session.config, next);
  const changed = mode !== effectiveAccess(session.provider, session.config) || [...(next.tools ?? [])].sort().join() !== [...(session.config.tools ?? [])].sort().join();
  const apply = async (doc: Document) => {
    setBusy(true); setIssue('');
    try {
      if (wider.length) {
        const answer = await useApp.getState().ask({ title: `Let ${session.title} ${wider.join(' and ')}?`, message: `${ACCESS_LABEL[mode]}: ${describeAccess({ provider: session.provider, config: next, cwd: session.cwd }).enforcement}. It applies from its next reply. A reply already running keeps its current access.`, confirmLabel: 'Widen access', doc });
        if (!answer.ok) return;
      }
      await managedApi.configure(session.id, session.configVersion, next, wider.length > 0);
      onDone?.();
    } catch (e) { setIssue((e as Error).message); } finally { setBusy(false); }
  };
  return <div className="acc-editor" onClick={e => e.stopPropagation()}>
    <AccessModeSelect provider={session.provider} value={mode} onChange={setMode} policy={session.config.policy} compact={compact} tools={tools} onToolsChange={setTools} grants={session.config.grants} />
    {fitted.dropped ? <p className="faint acc-unavailable">{fitted.dropped}</p> : null}
    <div className="managed-actions"><button className="btn sm" disabled={busy || !changed} onClick={e => void apply(e.currentTarget.ownerDocument)}><PencilLine size={12} /> Apply from its next reply</button>{onDone ? <button className="btn ghost sm" onClick={onDone}>Close</button> : null}</div>
    {issue ? <div className="err" role="alert">{issue}</div> : null}
  </div>;
}
