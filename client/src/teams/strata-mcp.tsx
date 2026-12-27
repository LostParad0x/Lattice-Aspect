import { useEffect, useState, type ReactNode } from 'react';
import { CircleSlash } from 'lucide-react';
import { MAX_MCP, MCP_EVERY, type AccessMode, type Approvals, type NetworkMode } from '@shared/access';
import { connectionWords, mcpRuntimeNote } from '@shared/connections';
import { CONNECTION_LEVELS, CONNECTION_LEVEL_LABEL, type ConnectionLevel } from '@shared/trust';
import { STRATA_MCP_MAX_SERVERS, STRATA_MCP_REVIEW, STRATA_MCP_SOURCE_LABEL, STRATA_MCP_UNCONFINED, strataMcpCallWords, type StrataMcpServerInfo } from '@shared/strata-mcp';
import { managedApi } from '../agents/managed-api';
import { trustApi } from '../trust/api';

/**
 * Local · Strata's MCP servers in its Permissions (the owner, 2026-11-11; shared/strata-mcp.ts): Agentic OS is
 * its client, so in Standard Local each server of the owner's Claude, Codex and Gemini configurations can be Off, Read or
 * Read and act for this agent, or "every server"; each row says which configuration it is read from. Project Restricted
 * says why it has none. A server named and since removed stays listed so it can be taken off. Reading this starts nothing.
 * servers and marks: for its test (the page reads them after it renders).
 */
export function StrataMcpServers({ value, read, access, network, approvals, role = 'edit', onChange, notUsed, servers: given, marks: givenMarks }: { value: string[]; read: string[]; access: AccessMode; network: NetworkMode; approvals: Approvals; role?: 'review' | 'edit'; onChange: (mcp: string[], mcpRead: string[]) => void; notUsed?: ReactNode; servers?: StrataMcpServerInfo[]; marks?: Record<string, string[]> }) {
  const [servers, setServers] = useState<StrataMcpServerInfo[] | undefined>(given), [error, setError] = useState(''), [marks, setMarks] = useState<Record<string, string[]>>(givenMarks ?? {});
  const standard = access === 'standard';
  useEffect(() => {
    if (!standard || given) return;
    let live = true;
    managedApi.strataMcp().then((r) => { if (live) setServers(r.servers); }, (e) => { if (live) setError((e as Error).message); });
    trustApi.status().then((s) => { if (live) setMarks(Object.fromEntries(Object.entries(s.connections?.reads ?? {}).map(([id, r]) => [id, r.tools]))); }, () => undefined);
    return () => { live = false; };
  }, [standard, given]);
  if (!standard) return <div className="perm-tools perm-mcp"><p className="perm-note faint">{mcpRuntimeNote('local:strata')}</p>{notUsed}</div>;
  const every = value.includes(MCP_EVERY), named = [...value.filter((n) => n !== MCP_EVERY), ...read];
  const names = [...new Set([...(servers ?? []).map((s) => s.name), ...named])].sort((a, b) => a.localeCompare(b));
  const levelOf = (name: string): ConnectionLevel => (read.includes(name) ? 'read' : every || value.includes(name) ? 'act' : 'off');
  const setLevel = (name: string, level: ConnectionLevel) => {
    const mcp = value.filter((n) => n !== name && n !== MCP_EVERY), mcpRead = read.filter((n) => n !== name);
    onChange((level === 'act' ? [...mcp, name] : mcp).sort(), (level === 'read' ? [...mcpRead, name] : mcpRead).sort());
  };
  const setEvery = (on: boolean) => onChange(on ? [MCP_EVERY] : (servers ?? []).filter((s) => s.available && (s.local || network === 'on')).map((s) => s.name).slice(0, MAX_MCP).sort(), []);
  return <div className="perm-tools perm-mcp">
    <span className="perm-sub faint">From your Claude, Codex and Gemini settings. If a name is in more than one, the first that can use it wins, in that order. Lattice Aspect starts or connects to them for each reply.</span>
    {servers === undefined && !error ? <p className="perm-note faint">Reading your settings…</p> : null}
    {servers && !names.length ? <p className="perm-note faint">No MCP servers found in your Claude, Codex or Gemini settings.</p> : null}
    {names.length || every ? <label className="perm-every"><input type="checkbox" checked={every} disabled={!every && !servers?.length} onChange={(e) => setEvery(e.target.checked)} /> <span><strong>Every server</strong><span className="faint"> · every server in your settings, to read and act, including ones added there later. A remote one works only while its network is On. At most {STRATA_MCP_MAX_SERVERS} per reply, the first by name (the app’s limit).</span></span></label> : null}
    {names.map((name) => {
      const s = servers?.find((x) => x.name === name), level = levelOf(name), remote = !!s && !s.local && network !== 'on', usable = !!s?.available && !remote;
      const why = !s ? (servers ? 'It’s no longer in your settings. Take it off.' : undefined) : !s.available ? s.reason : remote ? 'A remote server, reached over the network. Turn the network On to use it.' : undefined;
      const full = level === 'off' && named.length >= MAX_MCP;
      const from = s ? `from ${STRATA_MCP_SOURCE_LABEL[s.from]}${s.alsoIn?.length ? ` (also in ${s.alsoIn.map((x) => STRATA_MCP_SOURCE_LABEL[x]).join(' and ')}, not used)` : ''}` : '';
      return <div key={name} className={`perm-row perm-mcp-row${usable ? '' : ' off'}`} title={why}>
        <span><strong>{name}</strong>{s ? <span className="faint"> · {s.transport}{s.endpoint ? ` ${s.endpoint}` : ''}{s.local ? '' : ' (remote)'} · {from}</span> : null}{why ? <span className="faint"> · {why}</span> : null}</span>
        <div className="seg perm-seg" role="radiogroup" aria-label={`What it may do through ${name}`}>
          {CONNECTION_LEVELS.map((l) => {
            const available = l === level || (!every && l === 'off') || (!every && usable && !full);
            const reason = every && l !== level ? 'Every server is chosen above: untick it to choose servers one by one.' : full ? `At most ${MAX_MCP} MCP servers.` : !usable && why ? why : undefined;
            return <button key={l} type="button" role="radio" aria-checked={level === l} aria-pressed={level === l} disabled={!available} title={available ? undefined : reason} onClick={() => setLevel(name, l)}>{CONNECTION_LEVEL_LABEL[l]}</button>;
          })}
        </div>
        {level !== 'off' ? <span className="perm-note faint">{connectionWords('mcp', level, { reads: s ? marks[s.connection] ?? [] : [] })}</span> : null}
      </div>;
    })}
    <p className="perm-note">{named.length || every ? `${STRATA_MCP_UNCONFINED} ${strataMcpCallWords({ approvals })}${role === 'review' ? ` ${STRATA_MCP_REVIEW}` : ''} A server at Read is offered with only the tools you marked as reading in Connections; Lattice Aspect refuses its other tools before the call.` : 'Off unless named: none of your MCP servers is started for this agent.'}</p>
    {error ? <p className="perm-note warn"><CircleSlash size={10} aria-hidden /> {error}</p> : null}
  </div>;
}
