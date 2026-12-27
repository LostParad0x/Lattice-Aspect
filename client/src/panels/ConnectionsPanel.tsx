import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Cable, TriangleAlert } from 'lucide-react';
import type { PanelProps } from './types';
import { wsApi, type SkillSourceInput } from '../workspaces/api';
import { NewsReaderButton } from '../workspaces/NewsReader';
import { ApiError } from '../api';
import { copyText, fmtBytes } from './util';
import { relTime } from '../components/ui';
import { useApp } from '../store';
import { trustApi } from '../trust/api';
import { ASSISTANT_SCOPES, ASSISTANT_SCOPE_GROUPS, CONNECTION_DEFAULT_WORDS, CONNECTION_KINDS, CONNECTION_KIND_COMING, CONNECTION_KIND_LABEL, EVERYONE, SCAN_NOTE, connectionWords, lapseWords, originWords, powerWords, scopeListWords, scopeWords, type AssistantKey, type AssistantsGroup, type SourcesGroup, type ConnectionKind, type ConnectionRow, type ConnectionScope, type ConnectionsReport, type McpGroup, type McpServerRow, type SkillLook } from '@shared/connections';
import { CONNECTION_LEVELS, CONNECTION_LEVEL_LABEL, type ConnectionBasis, type ConnectionLevel } from '@shared/trust';
import { CONNECTIONS_CHANGED, openExport } from '../share/store';
import './platform.css';

/**
 * Connections (upgrade plan 4b.1, 2026-11-10; shared/connections.ts): one list, grouped by kind, of what is attached to
 * Agentic OS. Each row says what it is, where it came from, what it may see and do in plain words and who it is on for,
 * with an on/off control. A kind with nothing in it says what will come, with no controls. Turning a connection on or
 * off, or changing who it is on for, is a real action (the page key and this start's approval token); opening the panel
 * reads and changes nothing.
 *
 * What each agent may see (upgrade plan 4b.5): the MCP servers of the runtimes' configurations, with the agents whose
 * permissions name each at its level and the tools the owner marks as only reading; an assistant's level (off, read, or
 * read and act) in its row, read back as a sentence before it is set; and for each kind, what it starts as.
 */
export default function ConnectionsPanel({ visible }: PanelProps) {
  const [report, setReport] = useState<ConnectionsReport>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  // a skill shared with the owner (addition D) is installed from its folder in the data folder, through Add a skill's look
  const [installFrom, setInstallFrom] = useState<string>();
  const latest = useRef(0), notify = useRef(false);
  const [reading, setReading] = useState(false);
  const load = useCallback(() => {
    const id = ++latest.current;
    setReading(true);
    void wsApi.connections().then(r => {
      if (id !== latest.current) return;
      setReport(r);
      setError(undefined);
      if (notify.current) useApp.getState().toast('Connections refreshed.');
    }, err => { if (id === latest.current) setError((err as Error).message); }).finally(() => {
      if (id === latest.current) { notify.current = false; setReading(false); }
    });
  }, []);
  useEffect(() => { if (visible) load(); }, [visible, load]);
  useEffect(() => { const again = () => load(); window.addEventListener(CONNECTIONS_CHANGED, again); return () => window.removeEventListener(CONNECTIONS_CHANGED, again); }, [load]);
  const act = (id: string, work: () => Promise<unknown>) => {
    setBusy(id);
    void work().then(() => load(), (err) => setError((err as Error).message)).finally(() => setBusy(undefined));
  };
  return (
    <div className="sw-fill sw-system">
      <div className="tl-scroll sy-body" tabIndex={0} aria-label="Connections">
        <ConnectionsView report={report} error={error} busy={busy} onToggle={(id, on) => act(id, () => wsApi.setConnectionOn(id, on))} onScope={(id, scope) => act(id, () => wsApi.setConnectionScope(id, scope))} onRemove={(id) => act(id, () => (id.startsWith('source:feed:') ? wsApi.removeFeed(id) : wsApi.removeSkill(id)))} reading={reading} onReload={() => { notify.current = true; load(); }} addSkill={report ? <AddSkill key={installFrom ?? ''} initialFolder={installFrom} projects={report.choices.projects} onInstalled={load} /> : null} onInstallFrom={setInstallFrom}
          onRotate={(id, hours) => wsApi.rotateAssistant(id, hours).finally(load)} onRevoke={(id, confirm) => act(id, () => wsApi.revokeAssistant(id, confirm))} addAssistant={report?.assistants ? <AddAssistant group={report.assistants} onIssued={load} /> : null} addFeed={report?.sources ? <AddFeed onAdded={load} /> : null}
          onAssistantLevel={(clientId, level) => act(`assistant:${clientId}`, () => trustApi.setAssistantLevel(clientId, level))} onMcpReads={(id, tools) => act(id, () => trustApi.setMcpReads(id, tools))} />
      </div>
    </div>
  );
}

export interface ConnectionsViewProps {
  report?: ConnectionsReport;
  error?: string;
  busy?: string;
  onToggle?: (id: string, on: boolean) => void;
  onScope?: (id: string, scope: ConnectionScope) => void;
  onReload?: () => void;
  reading?: boolean;
  /** Removes a skill Agentic OS installed (4b.2). */
  onRemove?: (id: string) => void;
  /** The skills group's "add a skill" form (4b.2), drawn above its list. */
  addSkill?: ReactNode;
  /** Assistants (4b.3): a new key for the same client, shown once by the row that asked; revoke, confirmed by naming it. */
  onRotate?: (id: string, hours: number) => Promise<AssistantKey>;
  onRevoke?: (id: string, confirm: string) => void;
  addAssistant?: ReactNode;
  /** Feeds (4b.4): the sources group's "add a feed" form. */
  addFeed?: ReactNode;
  /** What each agent may see (4b.5): an assistant's level, and the tools of an MCP server that only read. */
  onAssistantLevel?: (clientId: string, level: ConnectionLevel) => void;
  onMcpReads?: (id: string, tools: string[]) => void;
  /** A skill shared with the owner (addition D): open Add a skill on its folder, to look first and then install it. */
  onInstallFrom?: (folder: string) => void;
}

/** The panel as drawn from a report (tests render it directly). */
export function ConnectionsView({ report, error, busy, onToggle, onScope, onReload, reading, onRemove, addSkill, onRotate, onRevoke, addAssistant, addFeed, onAssistantLevel, onMcpReads, onInstallFrom }: ConnectionsViewProps) {
  const name = (kind: 'agent' | 'team' | 'project', id: string) => (report ? report.choices[`${kind}s` as const].find((x) => x.id === id)?.name : undefined) ?? id;
  return (
    <>
      <section className="sy-sec" aria-label="About connections">
        <h3>
          <Cable size={13} aria-hidden /> Connections
        </h3>
        <p className="faint tiny">What’s connected to Lattice Aspect, what each connection can see and do, and which agents can use it. If a connection doesn’t say what it does, it’s treated the most cautious way and marked. Each agent uses a connection only at the level you choose: Off, Read, or Read and act. Only you can change it.</p>
        {error ? <p className="sy-bad" role="alert"><TriangleAlert size={12} aria-hidden /> {error}</p> : null}
        {!report && !error ? <p className="faint">Reading…</p> : null}
        {onReload ? <div className="tl-row"><button className="btn sm ghost" onClick={onReload} disabled={reading}>{reading ? 'Reading…' : 'Read again'}</button></div> : null}
      </section>
      {report?.mcp ? <McpServersGroup group={report.mcp} busy={busy} onMcpReads={onMcpReads} /> : null}
      {report ? CONNECTION_KINDS.map((kind) => <KindGroup key={kind} kind={kind} rows={report.rows.filter((r) => r.manifest.kind === kind)} report={report} busy={busy} name={name} actions={{ onToggle, onScope, onRemove, onRotate, onRevoke, onAssistantLevel, onInstallFrom }} add={kind === 'skill' ? addSkill : kind === 'assistant' ? addAssistant : addFeed} />) : null}
      {report?.changes.length ? (
        <section className="sy-sec" aria-label="Changes">
          <h3>Changes</h3>
          <ul className="pf-crew">
            {report.changes.slice(0, 12).map((c) => (
              <li key={`${c.at}${c.id}${c.change}`} className="faint tiny" title={new Date(c.at).toLocaleString()}>{relTime(c.at)}: {c.summary} By {c.by}.</li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

type RowActions = Pick<ConnectionsViewProps, 'onToggle' | 'onScope' | 'onRemove' | 'onRotate' | 'onRevoke' | 'onAssistantLevel' | 'onInstallFrom'>;
/** What each kind starts as (4b.5), said where it is attached. */
const KIND_OF: Record<ConnectionKind, 'skill' | 'assistant' | 'source'> = { skill: 'skill', assistant: 'assistant', source: 'source' };

function KindGroup({ kind, rows, report, busy, name, actions, add }: { kind: ConnectionKind; rows: ConnectionRow[]; report: ConnectionsReport; busy?: string; name: (kind: 'agent' | 'team' | 'project', id: string) => string; actions: RowActions; add?: ReactNode }) {
  return (
    <section className="sy-sec" aria-label={CONNECTION_KIND_LABEL[kind]}>
      <h3>{CONNECTION_KIND_LABEL[kind]}</h3>
      {kind === 'skill' && report.skills.length ? (
        <details>
          <summary>Details about skills by tool</summary>
          <ul className="pf-crew" aria-label="Skill support by tool">
            {report.skills.map((s) => (
              <li key={s.runtime} className="faint tiny">
                <b>{s.label}</b>: {s.supported ? `${s.userFolder ? `your skills in ${s.userFolder}` : ''}${s.projectFolder ? `; a project's in ${s.projectFolder}` : ''}. ${s.perSessionNote}` : `not supported yet. ${s.how}`}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {kind === 'assistant' && report.assistants ? <AssistantsNote group={report.assistants} /> : null}
      {kind === 'source' && report.sources ? <><SourcesNote group={report.sources} />{report.sources.live && <NewsReaderButton enabled={report.sources.enabled} />}</> : null}
      <p className="faint tiny">{kind === 'source' ? connectionWords('source', 'off') : CONNECTION_DEFAULT_WORDS[KIND_OF[kind]]}</p>
      {add}
      {rows.length ? (
        <ul className="pf-crew">
          {rows.map((r) => <ConnectionItem key={r.id} row={r} report={report} busy={busy === r.id} name={name} {...actions} />)}
        </ul>
      ) : (
        <p className="faint tiny">{CONNECTION_KIND_COMING[kind]}</p>
      )}
    </section>
  );
}

function ConnectionItem({ row, report, busy, name, onToggle, onScope, onRemove, onRotate, onRevoke, onAssistantLevel, onInstallFrom }: { row: ConnectionRow; report: ConnectionsReport; busy: boolean; name: (kind: 'agent' | 'team' | 'project', id: string) => string } & RowActions) {
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const m = row.manifest, skill = row.skill, assistant = row.assistant, source = row.source;
  const lapse = assistant?.expiresAt ? lapseWords(assistant.expiresAt, Date.now()) : undefined;
  return (
    <li className="pf-member" aria-label={m.name}>
      <div className="pf-member-head">
        <b>{m.name}</b>
        <span className="grow" />
        {/* an assistant's level is what it may do (4b.5); its switch of 4b.3 decided nothing */}
        <span className={assistant ? (assistant.revoked ? undefined : assistant.level === 'act' ? 'sy-ok' : 'sy-warn') : row.on ? 'sy-ok' : undefined}>{assistant ? (assistant.revoked ? 'Revoked' : CONNECTION_LEVEL_LABEL[assistant.level]) : scopeWords(row, name)}</span>
      </div>
      {m.description ? <p className="tiny">{m.description}</p> : null}
      <dl className="sy-dl">
        <dt>From</dt>
        <dd className="sy-path" title={originWords(m.origin)}>{originWords(m.origin)}</dd>
        {assistant ? (
          <>
            <dt>Client</dt>
            <dd>{assistant.clientId}</dd>
            <dt>Key</dt>
            <dd className={!lapse ? 'faint' : lapse.state === 'ok' ? undefined : lapse.state === 'warning' ? 'sy-warn' : 'sy-bad'}>{assistant.revoked ? 'Revoked.' : lapse ? lapse.text : 'The gateway hasn’t listed when it expires yet.'}</dd>
            <dt>May</dt>
            <dd>
              {assistant.scopes ? <ul className="sy-may">{scopeListWords(assistant.scopes).map((w) => <li key={w}>{w}</li>)}</ul> : <span className="sy-warn">What it may do isn’t known yet. The gateway lists it after its next restart.</span>}
            </dd>
          </>
        ) : source ? (
          <>
            <dt>Address</dt>
            <dd className="sy-path" title={source.url}>{source.url}</dd>
            <dt>Kind</dt>
            <dd>{source.feedKind === 'page' ? `A page. Its headlines are links whose address contains ${source.match ?? '?'}` : 'A feed (RSS or Atom)'}</dd>
            <dt>Last answered</dt>
            <dd title={source.lastAnswered ? new Date(source.lastAnswered).toLocaleString() : undefined}>{source.lastAnswered ? `${relTime(source.lastAnswered)}, ${source.count} item${source.count === 1 ? '' : 's'} kept` : 'Not read yet'}</dd>
            {source.failed ? (
              <>
                <dt>Failed</dt>
                <dd className="sy-bad">{source.failed}</dd>
              </>
            ) : null}
          </>
        ) : (
          <>
            <dt>Version</dt>
            <dd>{m.version}</dd>
          </>
        )}
        {!assistant && (m.needs.runtimes.length || m.needs.tools.length || m.needs.connectors.length) ? (
          <>
            <dt>Needs</dt>
            <dd>{[...m.needs.runtimes, ...m.needs.tools, ...m.needs.connectors.map((x) => `the ${x} connector`)].join(', ')}</dd>
          </>
        ) : null}
        {!assistant ? (
          <>
            <dt>May</dt>
            <dd>
              <ul className="sy-may">{powerWords(m).map((w) => <li key={w} className={/assumed/.test(w) ? 'sy-warn' : undefined}>{w}</li>)}</ul>
            </dd>
          </>
        ) : null}
        {row.onSince && row.on ? (
          <>
            <dt>Turned on</dt>
            <dd title={new Date(row.onSince).toLocaleString()}>{relTime(row.onSince)}{row.onBy ? ` by ${row.onBy}` : ''}</dd>
          </>
        ) : null}
        {skill && (m.origin.type !== 'folder' || m.origin.path !== skill.folder) ? (
          <>
            <dt>Folder</dt>
            <dd className="sy-path" title={skill.folder}>{skill.folder}</dd>
          </>
        ) : null}
        {row.installed ? (
          <>
            <dt>Installed</dt>
            <dd title={`sha256 ${row.installed.hash}`}>by Lattice Aspect {relTime(row.installed.at)}, sha256 {row.installed.hash.slice(0, 12)}</dd>
          </>
        ) : null}
        {skill ? (
          <>
            <dt>Files</dt>
            <dd>{skill.files.length + skill.moreFiles} ({skill.scan.scripts.length ? `scripts: ${skill.scan.scripts.join(', ')}` : 'no scripts'})</dd>
            <dt>Scan</dt>
            <dd title={SCAN_NOTE}>{[skill.scan.network.length ? `mentions the network (${skill.scan.network.length})` : 'no mention of the network', skill.scan.shell.length ? `mentions shell commands (${skill.scan.shell.length})` : 'no mention of shell commands'].join('; ')}. A scan, not a guarantee.</dd>
          </>
        ) : null}
      </dl>
      {skill ? <p className="faint tiny">{connectionWords('skill', 'act')}</p> : null}
      {row.note ? <p className="faint tiny">{row.note}</p> : null}
      {assistant && row.can.level && onAssistantLevel ? <AssistantLevel clientId={assistant.clientId} level={assistant.level} basis={assistant.basis} scopes={assistant.scopes ?? []} busy={busy} onLevel={onAssistantLevel} /> : null}
      {row.can.toggle || row.can.scope || row.can.remove ? (
        <div className="tl-row">
          {row.shared && row.skill && onInstallFrom ? <button className="btn sm" disabled={busy} onClick={() => onInstallFrom(row.shared!.folder)} title="Opens Add a skill on its folder: look first, then install it for a tool">Look and install…</button> : null}
          {row.can.toggle && onToggle ? <button className="btn sm" disabled={busy} onClick={() => onToggle(row.id, !row.on)}>{row.on ? 'Turn off' : 'Turn on'}</button> : null}
          {row.can.scope && onScope ? <button className="btn sm ghost" disabled={busy} onClick={() => setEditing((e) => !e)}>{editing ? 'Close' : 'Who it is on for'}</button> : null}
          {row.can.remove && onRemove ? (removing
            ? <><button className="btn sm" disabled={busy} onClick={() => { setRemoving(false); onRemove(row.id); }} title={row.installed?.folder}>{source ? 'Remove it from the news reader' : 'Remove it: deletes its folder'}</button><button className="btn sm ghost" onClick={() => setRemoving(false)}>Keep it</button></>
            : <button className="btn sm ghost" disabled={busy} onClick={() => setRemoving(true)}>Remove</button>) : null}
        </div>
      ) : null}
      {assistant && !assistant.revoked && (onRotate || onRevoke) ? <AssistantActions clientId={assistant.clientId} id={row.id} busy={busy} maxHours={report.assistants?.maxHours ?? 720} onRotate={onRotate} onRevoke={onRevoke} /> : null}
      {editing && onScope ? <ScopeEditor scope={row.scope} choices={report.choices} busy={busy} onSave={(scope) => { onScope(row.id, scope); setEditing(false); }} /> : null}
    </li>
  );
}

/**
 * What an assistant may do through its key (upgrade plan 4b.5): off, read, or read and act. The chosen level is read back as
 * a sentence before it is set, and only the owner's click sets it.
 */
export function AssistantLevel({ clientId, level, basis, scopes, busy, onLevel }: { clientId: string; level: ConnectionLevel; basis: ConnectionBasis; scopes: string[]; busy: boolean; onLevel: (clientId: string, level: ConnectionLevel) => void }) {
  const [choice, setChoice] = useState<ConnectionLevel>(level);
  useEffect(() => { setChoice(level); }, [level]);
  return (
    <div className="sy-scope-edit" aria-label={`What ${clientId} may do`}>
      <div className="seg small" role="radiogroup" aria-label={`What ${clientId} may do`}>
        {CONNECTION_LEVELS.map((l) => <button key={l} type="button" role="radio" aria-checked={choice === l} aria-pressed={choice === l} disabled={busy} onClick={() => setChoice(l)}>{CONNECTION_LEVEL_LABEL[l]}</button>)}
      </div>
      <p className="tiny">{connectionWords('assistant', choice, { scopes })}{choice === level && basis === 'key' ? ' No level is set yet. Every assistant starts this way.' : ''}</p>
      {choice !== level ? (
        <div className="tl-row">
          <button className="btn sm" disabled={busy} onClick={() => onLevel(clientId, choice)}>Set {clientId} to {CONNECTION_LEVEL_LABEL[choice]}</button>
          <button className="btn sm ghost" onClick={() => setChoice(level)}>Keep {CONNECTION_LEVEL_LABEL[level]}</button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The MCP servers of the runtimes' own configurations (upgrade plan 4b.5): for each, the agents whose permissions name it
 * and at which level (set in each agent's permissions), and the tools the owner marks as only reading, which are all an
 * agent holding it to Read may call. How every other runtime gets its servers is said beside them.
 */
export function McpServersGroup({ group, busy, onMcpReads }: { group: McpGroup; busy?: string; onMcpReads?: (id: string, tools: string[]) => void }) {
  return (
    <section className="sy-sec" aria-label="MCP servers">
      <h3>MCP servers</h3>
      <p className="faint tiny">The servers listed in your Claude, Codex and Gemini settings. An agent uses one only at the level set in its permissions: Off, Read (only the tools marked here as reading) or Read and act. {CONNECTION_DEFAULT_WORDS.mcp}</p>
      {group.unavailable ? <p className="sy-warn tiny">{group.unavailable}</p> : null}
      {group.servers.length ? (
        <ul className="pf-crew">
          {group.servers.map((s) => <McpServerItem key={s.id} server={s} busy={busy === s.id} onMcpReads={onMcpReads} />)}
        </ul>
      ) : <p className="faint tiny">No MCP servers found in your Claude, Codex or Gemini configuration.</p>}
      <details>
        <summary>Details about server access by tool</summary>
        <ul className="pf-crew" aria-label="How the other AI tools get MCP servers">
          {group.runtimes.map((r) => <li key={r.runtime} className="faint tiny"><b>{r.label}</b>: {r.note}</li>)}
        </ul>
      </details>
    </section>
  );
}

function McpServerItem({ server, busy, onMcpReads }: { server: McpServerRow; busy: boolean; onMcpReads?: (id: string, tools: string[]) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(server.reads.join(', '));
  useEffect(() => { setText(server.reads.join(', ')); }, [server.reads]);
  const tools = [...new Set(text.split(/[\s,]+/).map((t) => t.trim()).filter(Boolean))];
  const bad = tools.find((t) => !/^[A-Za-z0-9_.-]{1,128}$/.test(t));
  return (
    <li className="pf-member" aria-label={`${server.runtimeLabel} · ${server.name}`}>
      <div className="pf-member-head">
        <b>{server.name}</b>
        <span className="faint tiny">{server.runtimeLabel}</span>
        <span className="grow" />
        <span className={server.users.length ? 'sy-ok' : undefined}>{server.users.length ? `Used by ${server.users.length} agent${server.users.length === 1 ? '' : 's'}` : 'Off for every agent'}</span>
      </div>
      <dl className="sy-dl">
        <dt>From</dt>
        <dd className="sy-path" title={server.source}>{server.source}</dd>
        <dt>Connects</dt>
        <dd className={server.available ? undefined : 'sy-warn'}>{server.transport}{server.endpoint ? ` ${server.endpoint}` : ''}{server.local ? '' : ' (remote: only for agents whose network is On)'}{!server.available && server.reason ? `. ${server.reason}` : ''}</dd>
        <dt>Reads with</dt>
        <dd>{server.reads.length ? server.reads.join(', ') : 'No tool is marked as reading, so an agent set to Read can’t use any of its tools.'}</dd>
        <dt>Used by</dt>
        <dd>
          {server.users.length ? (
            <ul className="sy-may">
              {server.users.map((u) => <li key={u.id} className={u.applies ? undefined : 'sy-warn'}>{u.title}: {CONNECTION_LEVEL_LABEL[u.level]}{u.every ? ' (every server)' : ''}{u.note ? `. ${u.note}` : ''}</li>)}
            </ul>
          ) : 'No agent. Add it to an agent’s permissions at Read or Read and act to give it access.'}
        </dd>
      </dl>
      <p className="faint tiny">{`${server.reads.length ? 'At Read an agent can use only these. At Read and act, it can use every tool.' : 'At Read and act an agent can use every tool.'} It runs as you, outside the agent’s limits.`}</p>
      {onMcpReads ? <div className="tl-row"><button className="btn sm ghost" disabled={busy} onClick={() => setEditing((e) => !e)}>{editing ? 'Close' : 'Tools that only read'}</button></div> : null}
      {editing && onMcpReads ? (
        <div className="sy-scope-edit">
          <p className="faint tiny">Type the tool names exactly as the server names them, separated by commas. Any tool you don’t list counts as one that acts, and an agent set to Read can’t use it. You decide which tools only read. What the server says about its own tools isn’t trusted for this.</p>
          <input className="input sm" value={text} onChange={(e) => setText(e.target.value)} placeholder="search, get_issue, list_files" aria-label={`Tools of ${server.name} that only read`} />
          {bad ? <p className="sy-warn tiny">{bad} is not a tool name: letters, digits and _ . - only.</p> : null}
          <div className="tl-row"><button className="btn sm" disabled={busy || !!bad || tools.length > 100} onClick={() => { onMcpReads(server.id, tools); setEditing(false); }}>{tools.length ? `Mark ${tools.length} tool${tools.length === 1 ? '' : 's'} as reading` : 'Mark none as reading'}</button></div>
        </div>
      ) : null}
    </li>
  );
}

/** Whether the AI news reader runs, and how to turn it on when it does not (4b.4). */
export function SourcesNote({ group }: { group: SourcesGroup }) {
  if (group.turnOn) return <p className="sy-warn tiny" role="status">{group.turnOn}</p>;
  return <p className="faint tiny">The AI news reader reads these every {group.refreshMinutes} minutes. They read nothing of yours. The reader only fetches each address and does nothing else. Changes here apply straight away.</p>;
}

/** Add a feed (4b.4): a name, an https address, its kind and, for a page, the path its headlines link to. */
function AddFeed({ onAdded }: { onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<'feed' | 'page'>('feed');
  const [match, setMatch] = useState('');
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();
  const [working, setWorking] = useState(false);
  const add = () => {
    setError(undefined); setDone(undefined); setWorking(true);
    void wsApi.addFeed({ name, url, kind, ...(kind === 'page' ? { match } : {}) })
      .then((r) => { setDone(`Added${r.backup ? `; a copy of your settings from before is at ${r.backup}` : ''}.${r.live ? ' The reader uses it from its next read.' : ' The reader uses it once AI news starts again.'}`); setName(''); setUrl(''); setMatch(''); onAdded(); }, (e) => setError((e as Error).message))
      .finally(() => setWorking(false));
  };
  if (!open) return <div className="tl-row"><button className="btn sm ghost" onClick={() => setOpen(true)}>Add a feed…</button></div>;
  return (
    <div className="pf-member" aria-label="Add a feed">
      <input className="input sm" placeholder="Its name, such as Hugging Face blog" value={name} onChange={(e) => setName(e.target.value)} aria-label="Feed name" maxLength={60} />
      <input className="input sm" placeholder="https://example.com/feed.xml (https only)" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Feed address" />
      <div className="tl-row">
        <label className="managed-check tiny"><input type="radio" checked={kind === 'feed'} onChange={() => setKind('feed')} /> A feed (RSS or Atom)</label>
        <label className="managed-check tiny"><input type="radio" checked={kind === 'page'} onChange={() => setKind('page')} /> A page with no feed</label>
      </div>
      {kind === 'page' ? <input className="input sm" placeholder="The path its headlines link to, such as /news/" value={match} onChange={(e) => setMatch(e.target.value)} aria-label="Headline path" /> : null}
      <div className="tl-row">
        <button className="btn sm" disabled={working || !name.trim() || !url.trim() || (kind === 'page' && !match.trim())} onClick={add}>{working ? 'Adding…' : 'Add it'}</button>
        <button className="btn sm ghost" onClick={() => (setOpen(false), setError(undefined), setDone(undefined))}>Close</button>
      </div>
      {error ? <p className="sy-bad" role="alert">{error}</p> : null}
      {done ? <p className="sy-ok tiny" role="status">{done}</p> : null}
    </div>
  );
}

const KEY_HOURS = [{ hours: 24, label: '1 day' }, { hours: 168, label: '7 days' }, { hours: 720, label: '30 days (the longest)' }];

/** Where assistants connect, and whether the gateway's published list is current (4b.3). */
export function AssistantsNote({ group }: { group: AssistantsGroup }) {
  return (
    <p className="faint tiny">
      Assistants connect to <code>{group.address}</code> with the header <code>{group.header}</code>.{' '}
      {group.status === 'none' ? <span className="sy-warn">The gateway hasn’t shared its list of assistants, so only the ones added here are shown, without when they expire.</span> : group.status === 'stale' ? <span className="sy-warn">The gateway last shared its list of assistants {group.statusAt ? relTime(group.statusAt) : 'a while ago'} and isn’t sharing it now.</span> : <>The gateway&apos;s list of assistants is up to date{group.statusAt ? ` (${relTime(group.statusAt)})` : ''}.</>}
    </p>
  );
}

/** Rotate (a new key for the same client, shown once here) and revoke (confirmed by naming the client) for one assistant. */
function AssistantActions({ id, clientId, busy, maxHours, onRotate, onRevoke }: { id: string; clientId: string; busy: boolean; maxHours: number; onRotate?: ConnectionsViewProps['onRotate']; onRevoke?: ConnectionsViewProps['onRevoke'] }) {
  const [mode, setMode] = useState<'rotate' | 'revoke'>();
  const [hours, setHours] = useState(Math.min(720, maxHours));
  const [key, setKey] = useState<AssistantKey>();
  const [error, setError] = useState<string>();
  const [working, setWorking] = useState(false);
  const rotate = () => { if (!onRotate) return; setWorking(true); setError(undefined); void onRotate(id, hours).then((k) => (setKey(k), setMode(undefined)), (e) => setError((e as Error).message)).finally(() => setWorking(false)); };
  return (
    <>
      <div className="tl-row">
        {onRotate ? <button className="btn sm ghost" disabled={busy || working} onClick={() => setMode(mode === 'rotate' ? undefined : 'rotate')}>Rotate key</button> : null}
        {onRevoke ? <button className="btn sm ghost" disabled={busy || working} onClick={() => setMode(mode === 'revoke' ? undefined : 'revoke')}>Revoke</button> : null}
      </div>
      {mode === 'rotate' ? (
        <div className="tl-row">
          <select className="select sm" value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-label="The new key lasts">
            {KEY_HOURS.filter((k) => k.hours <= maxHours).map((k) => <option key={k.hours} value={k.hours}>{k.label}</option>)}
          </select>
          <button className="btn sm" disabled={working} onClick={rotate}>Rotate the key of {clientId}: the old one stops at once</button>
        </div>
      ) : null}
      {mode === 'revoke' ? (
        <div className="tl-row">
          <p className="sy-warn tiny">Revoke {clientId}? The gateway stops accepting its key straight away. You can’t undo this, but you can add the assistant again.</p>
          <button className="btn sm" disabled={busy} onClick={() => { setMode(undefined); onRevoke?.(id, clientId); }}>Revoke {clientId}</button>
          <button className="btn sm ghost" onClick={() => setMode(undefined)}>Keep it</button>
        </div>
      ) : null}
      {error ? <p className="sy-bad tiny" role="alert">{error}</p> : null}
      {key ? <KeyOnce k={key} onClose={() => setKey(undefined)} /> : null}
    </>
  );
}

/** A new key, shown once: the token with a copy button, where to connect, and that it will not be shown again. */
export function KeyOnce({ k, onClose }: { k: AssistantKey; onClose: () => void }) {
  const toast = useApp((s) => s.toast);
  return (
    <div className="sy-look" aria-label={`The new key of ${k.clientId}`} role="status">
      <p className="sy-warn tiny"><b>{k.once}</b></p>
      <dl className="sy-dl">
        <dt>Key</dt>
        <dd className="sy-path"><code>{k.token}</code> <button className="btn sm ghost" onClick={() => void copyText(k.token, toast)}>Copy key</button></dd>
        <dt>Address</dt>
        <dd><code>{k.address}</code></dd>
        <dt>Header</dt>
        <dd className="sy-path"><code>Authorization: Bearer &lt;the key&gt;</code> <button className="btn sm ghost" onClick={() => void copyText(k.header, toast)}>Copy header</button></dd>
        <dt>Lapses</dt>
        <dd>{lapseWords(k.expiresAt, Date.now()).text}</dd>
      </dl>
      <p className="tiny">For an assistant that takes a JSON config: <button className="btn sm ghost" onClick={() => void copyText(k.config, toast)}>Copy config</button></p>
      <p className="faint tiny">{k.tokenFile.removed ? 'The gateway saved the key to a file. Lattice Aspect read it once and deleted the file.' : `The gateway wrote the key to ${k.tokenFile.path}. Lattice Aspect couldn’t delete that file, so delete it yourself once you’ve copied the key.`}</p>
      <div className="tl-row"><button className="btn sm" onClick={onClose}>I have copied it</button></div>
    </div>
  );
}

/**
 * Add an assistant (4b.3): a name, what it may do (each scope with one sentence; the riskier ones start unticked) and how
 * long the key lasts. Confirming issues the key through the gateway's own issue function; it is shown once.
 */
function AddAssistant({ group, onIssued }: { group: AssistantsGroup; onIssued: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(() => ASSISTANT_SCOPES.filter((s) => !s.risky).map((s) => s.scope));
  const [hours, setHours] = useState(Math.min(720, group.maxHours));
  const [error, setError] = useState<string>();
  const [working, setWorking] = useState(false);
  const [key, setKey] = useState<AssistantKey>();
  const issue = () => {
    setError(undefined); setWorking(true);
    void wsApi.issueAssistant({ name, scopes, hours }).then((k) => { setKey(k); onIssued(); }, (e) => setError((e as Error).message)).finally(() => setWorking(false));
  };
  const close = () => { setOpen(false); setKey(undefined); setName(''); setError(undefined); };
  if (key) return <KeyOnce k={key} onClose={close} />;
  if (!open) return <div className="tl-row"><button className="btn sm ghost" disabled={!group.canIssue} title={group.canIssue ? undefined : 'The gateway’s private key folder isn’t set up on this PC. See “Local setup” in docs/MCP-GATEWAY.md.'} onClick={() => setOpen(true)}>Add an assistant…</button></div>;
  return (
    <div className="pf-member" aria-label="Add an assistant">
      <input className="input sm" placeholder="Its name, such as Research helper" value={name} onChange={(e) => setName(e.target.value)} aria-label="Assistant name" maxLength={60} />
      {ASSISTANT_SCOPE_GROUPS.map((g) => (
        <fieldset key={g} className="sy-scope">
          <legend className="tiny">{g}</legend>
          {ASSISTANT_SCOPES.filter((s) => s.group === g).map((s) => (
            <label key={s.scope} className="managed-check tiny" title={s.scope}>
              <input type="checkbox" checked={scopes.includes(s.scope)} onChange={(e) => setScopes((cur) => (e.target.checked ? [...cur, s.scope] : cur.filter((x) => x !== s.scope)))} /> {s.allows}
            </label>
          ))}
        </fieldset>
      ))}
      <p className="faint tiny">What it will be able to do: {connectionWords('assistant', 'act')} Once it’s added, you can set it to Read or Off in its row without a new key.</p>
      <div className="tl-row">
        <select className="select sm" value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-label="The key lasts">
          {KEY_HOURS.filter((k) => k.hours <= group.maxHours).map((k) => <option key={k.hours} value={k.hours}>{k.label}</option>)}
        </select>
        <button className="btn sm" disabled={working || !name.trim() || !scopes.length} onClick={issue}>{working ? 'Issuing…' : 'Issue the key'}</button>
        <button className="btn sm ghost" onClick={close}>Close</button>
      </div>
      {error ? <p className="sy-bad" role="alert">{error}</p> : null}
    </div>
  );
}

/** Who a connection is on for: everyone, or the projects, teams and agents ticked here. */
function ScopeEditor({ scope, choices, busy, onSave }: { scope: ConnectionScope; choices: ConnectionsReport['choices']; busy: boolean; onSave: (scope: ConnectionScope) => void }) {
  const [draft, setDraft] = useState<ConnectionScope>(() => structuredClone(scope ?? EVERYONE));
  const flip = (key: 'agents' | 'teams' | 'projects', id: string, on: boolean) => setDraft((d) => ({ ...d, [key]: on ? [...d[key], id] : d[key].filter((x) => x !== id) }));
  const group = (key: 'agents' | 'teams' | 'projects', label: string, list: Array<{ id: string; name: string }>) => list.length ? (
    <fieldset className="sy-scope" disabled={draft.everyone}>
      <legend className="tiny">{label}</legend>
      {list.map((x) => (
        <label key={x.id} className="managed-check tiny"><input type="checkbox" checked={draft[key].includes(x.id)} onChange={(e) => flip(key, x.id, e.target.checked)} /> {x.name}</label>
      ))}
    </fieldset>
  ) : null;
  return (
    <div className="sy-scope-edit">
      <label className="managed-check tiny"><input type="checkbox" checked={draft.everyone} onChange={(e) => setDraft((d) => ({ ...d, everyone: e.target.checked }))} /> Everyone</label>
      {group('projects', 'Projects', choices.projects)}
      {group('teams', 'Teams', choices.teams)}
      {group('agents', 'Agents run by Lattice Aspect', choices.agents)}
      <div className="tl-row"><button className="btn sm" disabled={busy} onClick={() => onSave(draft)}>Save</button></div>
    </div>
  );
}

/**
 * Add a skill (4b.2): from a folder on this PC or a git address, look first (its files, the first lines of its
 * instructions, every script and the derived manifest; nothing is installed or run), then install it for one tool, for
 * your user or for one project. An existing skill of the same name is replaced only after a second confirmation.
 */
function AddSkill({ projects, onInstalled, initialFolder }: { projects: Array<{ id: string; name: string }>; onInstalled: () => void; initialFolder?: string }) {
  const [open, setOpen] = useState(!!initialFolder);
  const [from, setFrom] = useState<'folder' | 'git'>('folder');
  const [folder, setFolder] = useState(initialFolder ?? '');
  const [url, setUrl] = useState('');
  const [sub, setSub] = useState('');
  const [runtime, setRuntime] = useState<'claude' | 'codex'>('claude');
  const [level, setLevel] = useState<'user' | 'project'>('user');
  const [projectId, setProjectId] = useState('');
  const [look, setLook] = useState<SkillLook>();
  const [error, setError] = useState<string>();
  const [replace, setReplace] = useState<string>();
  const [working, setWorking] = useState(false);
  const [done, setDone] = useState<string>();
  const source = (): SkillSourceInput => (from === 'folder' ? { folder } : { git: { url, ...(sub.trim() ? { path: sub.trim() } : {}) } });
  const reset = () => { setLook(undefined); setReplace(undefined); setError(undefined); setDone(undefined); };
  const doLook = () => { reset(); setWorking(true); void wsApi.lookSkill(source(), runtime).then(setLook, (e) => setError((e as Error).message)).finally(() => setWorking(false)); };
  const doInstall = (again = false) => {
    setError(undefined); setWorking(true);
    void wsApi.installSkill({ source: source(), runtime, level, ...(level === 'project' ? { projectId } : {}), ...(again ? { replace: true } : {}) })
      .then((r) => { setDone(`Installed in ${r.folder}${r.replaced ? `; the skill that was there is kept in ${r.replaced}` : ''}.`); setReplace(undefined); onInstalled(); },
        (e) => (e instanceof ApiError && e.code === 'CONFIRM_REQUIRED' ? setReplace(e.message) : setError((e as Error).message)))
      .finally(() => setWorking(false));
  };
  if (!open) return <div className="tl-row"><button className="btn sm ghost" onClick={() => setOpen(true)}>Add a skill…</button><button className="btn sm ghost" onClick={() => openExport({ kind: 'skills' })} title="Your skills as one file someone else can import">Export to share…</button></div>;
  return (
    <div className="pf-member" aria-label="Add a skill">
      <div className="tl-row">
        <label className="managed-check tiny"><input type="radio" checked={from === 'folder'} onChange={() => (setFrom('folder'), reset())} /> A folder on this PC</label>
        <label className="managed-check tiny"><input type="radio" checked={from === 'git'} onChange={() => (setFrom('git'), reset())} /> A git address (https)</label>
      </div>
      {from === 'folder'
        ? <input className="input sm" placeholder="C:\path\to\the-skill" value={folder} onChange={(e) => (setFolder(e.target.value), reset())} aria-label="Skill folder" />
        : <><input className="input sm" placeholder="https://github.com/owner/repo" value={url} onChange={(e) => (setUrl(e.target.value), reset())} aria-label="Git address" /><input className="input sm" placeholder="Folder inside it (optional), such as skills/writer" value={sub} onChange={(e) => (setSub(e.target.value), reset())} aria-label="Folder in the repository" /></>}
      <div className="tl-row">
        <select className="select sm" value={runtime} onChange={(e) => (setRuntime(e.target.value as 'claude' | 'codex'), setLevel('user'))} aria-label="For which tool">
          <option value="claude">Claude Code</option>
          <option value="codex">Codex</option>
        </select>
        <select className="select sm" value={level} onChange={(e) => setLevel(e.target.value as 'user' | 'project')} aria-label="For whom">
          <option value="user">For your user</option>
          {runtime === 'claude' ? <option value="project">For one project</option> : null}
        </select>
        {level === 'project' ? (
          <select className="select sm" value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label="Project">
            <option value="">Choose a project</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        ) : null}
      </div>
      <div className="tl-row">
        <button className="btn sm" disabled={working || !(from === 'folder' ? folder.trim() : url.trim())} onClick={doLook}>{working && !look ? 'Looking…' : 'Look first'}</button>
        <button className="btn sm ghost" onClick={() => (setOpen(false), reset())}>Close</button>
      </div>
      {error ? <p className="sy-bad" role="alert">{error}</p> : null}
      {look ? <SkillLookView look={look} /> : null}
      {look ? <p className="faint tiny">Who gets it once installed: {runtime === 'claude' && level === 'user' ? CONNECTION_DEFAULT_WORDS.skill : runtime === 'claude' ? 'Every Claude agent in that project that has Your skills turned on in its permissions.' : 'Every Codex agent that has Your skills turned on in its permissions (Codex loads all its skills).'} {connectionWords('skill', 'act')}</p> : null}
      {look && !done ? (
        <div className="tl-row">
          {replace
            ? <><p className="sy-warn tiny">{replace}</p><button className="btn sm" disabled={working} onClick={() => doInstall(true)}>Replace it</button><button className="btn sm ghost" onClick={() => setReplace(undefined)}>Keep the one there</button></>
            : <button className="btn sm" disabled={working || (level === 'project' && !projectId)} onClick={() => doInstall()}>Install</button>}
        </div>
      ) : null}
      {done ? <p className="sy-ok tiny" role="status">{done}</p> : null}
    </div>
  );
}

/** What a look found (tests render it directly): nothing was installed or run to make it. */
export function SkillLookView({ look }: { look: SkillLook }) {
  const f = look.facts;
  return (
    <div className="sy-look" aria-label={`What ${look.name} contains`}>
      <p className="tiny"><b>{look.name}</b>{look.description ? `: ${look.description}` : ''}</p>
      <ul className="sy-may">{powerWords(look.manifest).map((w) => <li key={w} className={/assumed/.test(w) ? 'sy-warn tiny' : 'tiny'}>{w}</li>)}</ul>
      {f.firstLines.length ? <pre className="tiny sy-path">{f.firstLines.join('\n')}</pre> : <p className="sy-warn tiny">Its SKILL.md has no instructions after its front matter.</p>}
      <p className="tiny">{f.scan.scripts.length ? `Scripts: ${f.scan.scripts.join(', ')}` : 'No scripts or programs among its files.'}</p>
      {f.scan.network.length ? <p className="tiny">Mentions the network: {f.scan.network.slice(0, 5).join(' · ')}</p> : null}
      {f.scan.shell.length ? <p className="tiny">Mentions shell commands: {f.scan.shell.slice(0, 5).join(' · ')}</p> : null}
      <ul className="pf-crew" aria-label="Files">
        {f.files.map((x) => <li key={x.path} className="tiny">{x.path} <span className="faint">{fmtBytes(x.bytes)}{x.script ? ', script' : ''}</span></li>)}
      </ul>
      {f.moreFiles ? <p className="faint tiny">and {f.moreFiles} more files</p> : null}
      <p className="faint tiny">{f.files.length + f.moreFiles} files, {fmtBytes(f.bytes)}. {look.how}</p>
    </div>
  );
}
