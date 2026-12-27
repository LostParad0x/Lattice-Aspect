import { moduleOn } from '../modules';
import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { PanelProps } from './types';
import type { AgentScan, DetectedAgent, McpSetupResult } from '@shared/agent-detect';
import { useApp } from '../store';
import { relTime } from '../components/ui';
import { dock } from '../workspaces/dock';
import { platformApi } from '../platform/api';
import './platform.css';

/**
 * Agents on this computer (2026-10-27): what is installed and how Agentic OS works with each. Native agents open the
 * New managed agent form (nothing starts until the person creates one there); the others get a guided MCP setup: a
 * read-only credential, then either the agent's config written for them (after a confirm, with a backup) or the
 * snippet to add by hand. The raw token never reaches this page.
 */

const TIER_HEAD = { native: 'Runs in Lattice Aspect', observed: 'Listed by Lattice Aspect', mcp: 'Connects through the MCP gateway' } as const;
const TIER_NOTE = { native: 'Lattice Aspect can start and run these agents.', observed: 'Their conversations are listed here. Some can also reach Lattice Aspect through the MCP gateway.', mcp: 'Lattice Aspect can’t run these, but they can read from it through the MCP gateway.' } as const;
const EXPIRY = [{ hours: 24, label: '1 day' }, { hours: 168, label: '7 days' }, { hours: 720, label: '30 days' }];
// everything read-only except reading whole conversations, which the person ticks on purpose
const DEFAULT_OFF = new Set(['list_conversations', 'read_messages']);

function McpSetup({ agent, scan, onDone }: { agent: DetectedAgent; scan: AgentScan; onDone: () => void }) {
  const ask = useApp((s) => s.ask);
  const [tools, setTools] = useState(() => scan.tools.filter((t) => !DEFAULT_OFF.has(t)));
  const [hours, setHours] = useState(720);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<McpSetupResult>();
  const mcp = agent.mcp!;
  const canWrite = mcp.format !== 'manual' && !!mcp.configPath;

  const run = async (write: boolean) => {
    if (write) {
      const serverName = scan.gateway.serverName ?? 'agentic-os';
      const r = await ask({ title: `Write ${agent.name}’s MCP config?`, message: `Lattice Aspect will add a "${serverName}" server to ${mcp.configPath}${mcp.configured ? ', replacing the one there' : ''}, keeping everything else. It saves a copy of the current file next to it first. The key it adds can only read, and expires in ${EXPIRY.find((e) => e.hours === hours)?.label ?? `${hours} hours`}.`, confirmLabel: 'Write it' });
      if (!r.ok) return;
    }
    setBusy(true);
    setError('');
    try {
      setResult(await platformApi.mcpSetup(agent.id, { tools, hours, write }));
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (result)
    return (
      <div className="pf-block">
        <p>{result.written ? <>Written to <code>{result.configPath}</code>{result.backupPath ? <> (backup: <code>{result.backupPath}</code>)</> : null}. Restart {agent.name} to load it.</> : <>Credential <b>{result.clientId}</b> issued. Add this to {result.configPath ? <code>{result.configPath}</code> : `${agent.name}’s MCP settings`}, using the token in <code>{result.tokenFile}</code>:</>}</p>
        {!result.written ? <pre className="pf-snippet">{result.snippet}</pre> : null}
        <p className="faint tiny">Expires {new Date(result.expiresAt).toLocaleString()}. Run setup again for a new one.</p>
      </div>
    );
  return (
    <div className="pf-block">
      {mcp.note ? <p className="faint">{mcp.note}</p> : null}
      <fieldset className="pf-agent-tools">
        <legend>Tools it may use (read-only)</legend>
        {scan.tools.map((t) => (
          <label key={t}>
            <input type="checkbox" checked={tools.includes(t)} onChange={(e) => setTools((cur) => (e.target.checked ? [...cur, t] : cur.filter((x) => x !== t)))} /> <code>{t}</code>
          </label>
        ))}
      </fieldset>
      <label>
        Expires after{' '}
        <select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
          {EXPIRY.map((e) => <option key={e.hours} value={e.hours}>{e.label}</option>)}
        </select>
      </label>
      <div className="in-line">
        {canWrite ? <button className="btn sm" disabled={busy || !tools.length || !scan.gateway.registryReady} onClick={() => void run(true)}>Write it for me</button> : null}
        <button className="btn ghost sm" disabled={busy || !tools.length || !scan.gateway.registryReady} onClick={() => void run(false)}>{canWrite ? 'Show the snippet instead' : 'Issue credential and show the snippet'}</button>
      </div>
      {error ? <p className="pf-warn">{error}</p> : null}
    </div>
  );
}

function AgentCard({ agent, scan, onDone }: { agent: DetectedAgent; scan: AgentScan; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const runtime = agent.runtime;
  return (
    <div className="in-card flat">
      <div className="in-line">
        <span className="in-dot ok" aria-hidden />
        <b>{agent.name}</b>
        {agent.mcp?.configured ? <span className="sw-badge">MCP set up</span> : null}
        <span className="grow" />
        {runtime ? <button className="btn sm" onClick={() => dock.open('new-managed', { provider: runtime })}>Add</button> : null}
        {agent.mcp && moduleOn('mcp-gateway') ? <button className="btn ghost sm" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{agent.mcp.configured ? 'Set up again' : 'Set up MCP'}</button> : null}
      </div>
      <p className="faint tiny pf-ellipsis" title={agent.evidence}>{agent.evidence}</p>
      {open && agent.mcp ? <McpSetup agent={agent} scan={scan} onDone={onDone} /> : null}
    </div>
  );
}

export default function AgentSetupPanel({ visible }: PanelProps) {
  const [scan, setScan] = useState<AgentScan>();
  const [error, setError] = useState('');
  const latest = useRef(0);
  const [checking, setChecking] = useState(false);
  const load = useCallback((manual = false) => {
    const id = ++latest.current;
    setChecking(true);
    setError('');
    void platformApi.agentsDetected().then(result => {
      if (id !== latest.current) return;
      setScan(result);
      if (manual) useApp.getState().toast('Checked the agents on this PC.');
    }).catch(e => { if (id === latest.current) setError((e as Error).message); })
      .finally(() => { if (id === latest.current) setChecking(false); });
  }, []);
  useEffect(() => { if (visible && !scan) load(); }, [visible, scan, load]);

  if (!scan) return <div className="sw-quiet">{error ? <>Could not check agents. {error} <button className="btn sm" onClick={() => load(true)}>Check again</button></> : 'Looking for agents…'}</div>;
  const installed = scan.agents.filter((a) => a.installed);
  // the gateway's part steps back while the MCP gateway module is off (upgrade plan 5.2)
  const gatewayOn = moduleOn('mcp-gateway');
  const missing = scan.agents.filter((a) => !a.installed);
  return (
    <div className="managed-scroll pf-agents">
      <div className="in-line">
        <span className={`in-dot${scan.gateway.running && gatewayOn ? ' ok' : ''}`} aria-hidden />
        <span>MCP gateway: {gatewayOn ? scan.gateway.detail : 'off. Turn it on in Settings › Modules.'}</span>
        <span className="grow" />
        <span className="faint tiny">checked {relTime(scan.checkedAt)}</span>
        <button className="btn ghost sm" onClick={() => load(true)} disabled={checking} aria-label={checking ? 'Checking agents' : 'Check again'}><RefreshCw size={12} className={checking ? 'spin' : undefined} /></button>
      </div>
      {error ? <p className="pf-warn">The latest check failed ({error}). Showing the one before it.</p> : null}
      {(['native', 'observed', 'mcp'] as const).map((tier) => {
        const list = installed.filter((a) => a.tier === tier);
        if (!list.length) return null;
        return (
          <section key={tier} className="pf-block">
            <h4>{TIER_HEAD[tier]}</h4>
            <p className="faint tiny">{tier === 'mcp' && !gatewayOn ? 'They connect through the MCP gateway, which is off.' : TIER_NOTE[tier]}</p>
            {list.map((a) => <AgentCard key={a.id} agent={a} scan={scan} onDone={load} />)}
          </section>
        );
      })}
      {!installed.length ? <div className="sw-quiet">No known agents were found on this PC.</div> : null}
      {missing.length ? (
        <details className="pf-block">
          <summary className="faint">Not found ({missing.length})</summary>
          <ul className="pf-list">{missing.map((a) => <li key={a.id} className="off">{a.name}</li>)}</ul>
        </details>
      ) : null}
    </div>
  );
}
