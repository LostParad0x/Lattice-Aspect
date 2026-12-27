import { useEffect, useMemo, useState } from 'react';
import { RUNTIME_NAME, runtimeLabel } from '@shared/identity';
import { crewDefaultNetwork, isCrewRuntime, managedOnly } from '@shared/crew-runtimes';
import { appToolsAsk, appToolsChannel } from '@shared/runtime-contract';
import { BadgeCheck, CircleSlash, FolderPlus, Globe, KeyRound, Plug, ShieldCheck, SquareTerminal, Trash2, TriangleAlert, UserCog, Wrench, X } from 'lucide-react';
import { COMMAND_CEILING_MINUTES, COMMAND_OUTSIDE_JOB, COMMAND_UNCONFINED, MAX_COMMAND_MINUTES, NO_COMMAND_RESTRICTED, NO_COMMAND_REVIEW, strataCommandProblem } from '@shared/strata-tools';
import {
  ACCESS_LABEL, APPROVALS_LABEL, DEV_TOOLS, MAX_MCP, MCP_EVERY, accessContractFor, agentDefaultsOf, editingTools, NETWORK_LABEL, ROLE_LABEL, ROLE_POLICY, describeAccess, effectiveAccess, effectiveApprovals, effectiveNetwork, mcpReadProblem, normalDomain, permissionOptions, roleNote, roleOf, runsTrusted, startingConnections, startingPermissions, toolRowState, widens,
  type AccessMode, type AccessSummary, type Approvals, type DevTool, type McpServerInfo, type NetworkMode, type PermissionOptions, type WorkRole,
} from '@shared/access';
import { GRANT_SCOPE_LABEL, type SessionNetwork } from '@shared/network';
import { AGENT_TOOL_GRANTS, OUTSIDE_THE_CONTAINER, TOOL_GRANTS, grantAvailable, type AgentToolGrant, type ToolBackendStatus } from '@shared/tools';
import type { Backend, ManagedConfig, ManagedEvent, ManagedSession } from '@shared/unified';
import { managedApi } from '../agents/managed-api';
import { trustApi } from '../trust/api';
import { connectionWords, mcpRuntimeNote } from '@shared/connections';
import { HERMES_MCP_RESUME, HERMES_MCP_UNCONFIRMED, HERMES_OWN_MCP, localRuntimeOf } from '@shared/local-runtimes';
import { CONNECTION_LEVELS, CONNECTION_LEVEL_LABEL, mcpConnectionId, type ConnectionLevel } from '@shared/trust';
import { useApp } from '../store';
import { AccessDetails, useAccessModes } from './access';
import { StrataMcpServers } from './strata-mcp';
import './access.css';

/**
 * One permissions experience for every managed agent (2026-10-11, the owner’s "Agent Operations" brief): standalone agents,
 * teammates, new agents, reconfigured ones and those an Orchestrator manages all use this editor and the same server rules
 * (shared/access.ts). Four separate concepts: the working role, filesystem access (plus approved locations), network, and
 * approvals. Every choice the runtime cannot enforce on this PC stays visible, disabled, with the reason. The summary under
 * it is what the runtime will enforce, and for a live agent what the runtime itself confirmed on its latest turn.
 */
/** mcp: the MCP servers it reads and acts through ("*" alone: every server); mcpRead: those held to reading (4b.5).
 * localRuntime 'strata': a Local agent in Standard Local that is Strata, not Hermes (2026-11-11, its command tool); absent,
 * Local's Standard Local is Hermes as before. commandMinutes: that agent's ceiling for one command (0: none). */
export interface PermissionDraft { role: WorkRole; access: AccessMode; network: NetworkMode; domains: string[]; locations: Array<{ path: string; write: boolean }>; approvals: Approvals; tools?: DevTool[]; mcp: string[]; mcpRead: string[]; grants: AgentToolGrant[]; localRuntime?: 'strata'; commandMinutes?: number }
/** A Local draft that is Strata in Standard Local (its command tool). */
export const strataStandard = (provider: Backend, d: Pick<PermissionDraft, 'access' | 'localRuntime'>) => provider === 'local' && d.access === 'standard' && d.localRuntime === 'strata';
const hermesDraft = (provider: Backend, d: Pick<PermissionDraft, 'access' | 'localRuntime'>) => provider === 'local' && d.access === 'standard' && d.localRuntime !== 'strata';
/** A draft as the shared rules read it: its role's policy, mode, approvals, network and Local's sub-runtime. */
export const draftRules = (provider: Backend, d: Pick<PermissionDraft, 'role' | 'access' | 'approvals' | 'localRuntime' | 'network' | 'domains'>) => ({ policy: ROLE_POLICY[d.role], access: d.access, approvals: d.approvals, network: d.network, domains: d.domains, ...(hermesDraft(provider, d) ? { localRuntime: 'hermes' as const } : {}) });
/** Whether a draft has its Edit role's tools: a role that writes, or Trusted in Standard Local in any role (the owner, 2026-11-12:
 * every tool in every role; shared/access.ts editingTools), so its writable locations and its tool rows follow. */
export const draftEdits = (provider: Backend, d: Pick<PermissionDraft, 'role' | 'access' | 'approvals' | 'localRuntime' | 'network' | 'domains'>) => editingTools(provider, draftRules(provider, d));

/** A draft of an agent's permissions. existing: the agent's stored configuration, stated exactly (its development tools
 * included: none means none). A new agent's form leaves them unset so the editor proposes what this PC offers; an
 * existing agent never has tools proposed into it (2026-10-11: the editor pre-checked Node.js and Git on a Codex agent
 * set up without them, and Apply would have added them). */
export function draftOf(provider: Backend, config?: Partial<ManagedConfig>, existing = false): PermissionDraft {
  const role = config ? roleOf({ role: config.role, policy: config.policy ?? 'review' }) : provider === 'codex' ? 'edit' : 'review';
  // Local · Strata in Standard Local (2026-11-11): said in the draft, so it is never taken for Hermes
  const strata = provider === 'local' && config?.access === 'standard' && config.localRuntime !== 'hermes';
  return { role, access: effectiveAccess(provider, { access: config?.access, localRuntime: config?.localRuntime }), network: !config && isCrewRuntime(provider) ? crewDefaultNetwork(provider) : effectiveNetwork(config ?? {}), domains: config?.domains ?? [], locations: config?.locations ?? [], approvals: effectiveApprovals(provider, config ?? {}), ...(config?.tools ? { tools: config.tools } : existing && provider === 'codex' ? { tools: [] } : {}), mcp: [...(config?.mcp ?? [])].sort(), mcpRead: [...(config?.mcpRead ?? [])].sort(), grants: [...(config?.grants ?? [])].sort(), ...(strata ? { localRuntime: 'strata' as const } : {}), ...(strata && config?.commandMinutes !== undefined ? { commandMinutes: config.commandMinutes } : {}) };
}
/** A new agent's draft: the runtime's own start, then the owner's starting point from Settings ("Your agents") where
 * this runtime can run it (shared/access.ts startingPermissions): its files, its network and (2026-11-10) its approvals,
 * Trusted only where the runtime offers it for the draft's role, and (4b.5) its connections: with "every connection",
 * every MCP server of its runtime's configuration and Your skills, where the runtime takes them (startingConnections).
 * What the form states in `seed` for a reason (a Hermes model's network) is kept. Every form that makes a new agent begins
 * here; an existing agent's draft never does. */
export function newDraft(provider: Backend, seed?: Partial<ManagedConfig>): PermissionDraft {
  const draft = draftOf(provider, seed), defaults = agentDefaultsOf(useApp.getState().ws?.preferences.agentDefaults);
  const perms = startingPermissions(provider, { ...draft, policy: ROLE_POLICY[draft.role] }, defaults, seed);
  // Local's MCP servers are keyed on its sub-runtime (2026-11-11): a Hermes draft starts with every server, and a Strata draft
  // in Standard Local too (Agentic OS is its MCP client); a Strata draft in Project Restricted with none
  const conn = startingConnections(provider, perms.access, defaults, provider === 'local' ? localRuntimeOf(seed) : undefined);
  // a new Strata agent the owner's starting point puts in Standard Local (2026-11-11) is said to be Strata, never Hermes
  const strata = provider === 'local' && perms.access === 'standard' && seed?.localRuntime !== 'hermes';
  return { ...draft, ...perms, ...(strata ? { localRuntime: 'strata' as const } : {}), ...(!seed?.mcp && !seed?.mcpRead && conn.mcp.length ? { mcp: conn.mcp } : {}), ...(!seed?.grants && conn.grants.length ? { grants: [...new Set([...draft.grants, ...conn.grants])].sort() } : {}) };
}
/** Whether a draft is exactly an existing agent's stored permissions (nothing to apply). */
export const draftUnchanged = (provider: Backend, config: Partial<ManagedConfig>, d: PermissionDraft): boolean => JSON.stringify(draftOf(provider, config, true)) === JSON.stringify(d);
/** The configuration a draft means: only what differs from the earlier defaults is written, so an agent chosen as before
 * keeps the lower access contract (and stays runnable by an earlier build after a rollback). */
export function configFrom(provider: Backend, base: Pick<ManagedConfig, 'model' | 'effort' | 'localEndpoint'>, d: PermissionDraft): ManagedConfig {
  const policy = ROLE_POLICY[d.role];
  return {
    model: base.model, ...(base.effort ? { effort: base.effort } : {}), policy, trustRuntime: true,
    // a Local · Strata agent's model server is not a permission (2026-11-23, list 3 real use): changing its permissions in
    // PermissionsPanel, which passes the whole stored config as base, dropped it, so its strip card and the one-press card
    // lost it and a turn went to the first endpoint
    ...(provider === 'local' && base.localEndpoint && !hermesDraft(provider, d) ? { localEndpoint: base.localEndpoint } : {}),
    // An OpenCode endpoint is part of its exact loopback route. Retain it only while the selected model is still that
    // route, so changing from Trusted native to a controlled mode cannot retain a stale endpoint selection.
    ...(provider === 'opencode' && base.localEndpoint && base.model.startsWith(`lattice-local-${base.localEndpoint}/`) ? { localEndpoint: base.localEndpoint } : {}),
    ...(d.role === 'test' || d.role === 'coordinate' ? { role: d.role } : {}),
    access: d.access,
    // Local's Standard Local is its Hermes sub-runtime (WP11b, 2026-11-04, shared/local-runtimes.ts) unless the draft says
    // Strata (2026-11-11, its command tool), which writes no localRuntime, as every Strata agent before
    ...(hermesDraft(provider, d) ? { localRuntime: 'hermes' as const } : {}),
    ...(strataStandard(provider, d) && d.commandMinutes !== undefined ? { commandMinutes: d.commandMinutes } : {}),
    ...(provider === 'codex' && d.access === 'restricted' && d.tools?.length ? { tools: d.tools } : {}),
    ...(d.network !== 'off' ? { network: d.network } : {}),
    ...(d.network !== 'off' && d.domains.length ? { domains: d.domains } : {}),
    ...(d.locations.length ? { locations: d.locations.map(l => ({ path: l.path, write: l.write && draftEdits(provider, d) })) } : {}),
    ...(d.approvals !== effectiveApprovals(provider, {}) ? { approvals: d.approvals } : {}),
    ...(d.mcp.length ? { mcp: [...d.mcp].sort() } : {}),
    ...(d.mcpRead.length ? { mcpRead: [...d.mcpRead].sort() } : {}),
    ...(d.grants.length ? { grants: [...d.grants].sort() } : {}),
  };
}
/** The draft's configuration with the contract the service will stamp on it, for previews (the service stamps it again). */
export function stampedFrom(provider: Backend, base: Pick<ManagedConfig, 'model' | 'effort'>, d: PermissionDraft): ManagedConfig {
  const c = configFrom(provider, base, d);
  return { ...c, accessContract: accessContractFor(provider, c) ?? 2 };
}

function Seg<T extends string>({ label, value, choices, onChange }: { label: string; value: T; choices: Array<{ value: T; label: string; available: boolean; reason?: string }>; onChange: (v: T) => void }) {
  return <div className="seg perm-seg" role="radiogroup" aria-label={label}>
    {choices.map(c => <button key={c.value} type="button" role="radio" aria-checked={value === c.value} aria-pressed={value === c.value} disabled={!c.available} title={c.available ? undefined : c.reason} onClick={() => onChange(c.value)}>{c.label}</button>)}
  </div>;
}

/** The editor. value/onChange: a draft; it settles itself onto what this runtime can enforce here (with the reason shown). */
export function PermissionsEditor({ provider, value, onChange, allowCoordinate = false, compact = false, onRulesChange, storageNotice }: { provider: Backend; value: PermissionDraft; onChange: (d: PermissionDraft) => void; allowCoordinate?: boolean; compact?: boolean; onRulesChange?: () => void; storageNotice?: string }) {
  const { modes, error, recheck } = useAccessModes(provider);
  // Local · Strata in Standard Local (2026-11-11) is Agentic OS's own, always there; Local's measured Standard Local is Hermes
  const strataStd = strataStandard(provider, value), hermes = hermesDraft(provider, value);
  const availability = strataStd ? undefined : modes?.find(m => m.mode === value.access);
  const options: PermissionOptions = useMemo(() => permissionOptions(provider, value.access, availability, provider === 'local' ? (hermes ? 'hermes' : 'strata') : undefined), [provider, value.access, availability, hermes]);
  const [moved, setMoved] = useState<string[]>([]);
  // the owner's own change clears what the settling said; the settling says it again if it moves something again
  const set = (patch: Partial<PermissionDraft>) => { setMoved([]); onChange({ ...value, ...patch }); };
  // Settle onto enforceable choices: an unavailable mode, network or approval moves to the nearest available one.
  useEffect(() => {
    const patch: Partial<PermissionDraft> = {};
    const mode = modes?.find(m => m.mode === value.access);
    // Local's mode is its sub-runtime (chosen in New agent), never switched here
    if (mode && !mode.available && provider !== 'local') { const other = modes?.find(m => m.available); if (other) patch.access = other.mode; }
    const net = options.network.find(c => c.value === value.network);
    if (net && !net.available) { const next = options.network.find(c => c.available && c.value !== 'off') ?? options.network.find(c => c.available); if (next) patch.network = next.value; }
    const appr = options.approvals.find(c => c.value === value.approvals);
    if (appr && !appr.available) { const next = options.approvals.find(c => c.available); if (next) patch.approvals = next.value; }
    // a setting moved by this settling is said in the panel, before Apply and its question (2026-11-23, list 3 real use:
    // Standard Local turned a Strata agent's network On with nothing in the panel saying it had)
    const said = settledNotes(value, patch, options);
    if (said.length) setMoved(said);
    if (!options.domains.available && value.domains.length) patch.domains = [];
    if (provider === 'codex' && value.access === 'restricted' && value.tools === undefined && mode?.tools) patch.tools = DEV_TOOLS.filter(t => mode.tools?.[t]?.available);
    // locations this runtime and role cannot take are dropped (2026-11-08): a role that only reads keeps read-only ones
    // where reads are checked; where they are not (Codex Standard Local), a Review role has none to approve. Trusted in
    // Standard Local has its Edit role's locations in any role (2026-11-12)
    const reviewRole = !draftEdits(provider, value);
    const keep = value.locations.filter(l => reviewRole ? options.locations.read : l.write ? options.locations.write : options.locations.read).map(l => reviewRole && l.write ? { ...l, write: false } : l);
    if (JSON.stringify(keep) !== JSON.stringify(value.locations)) patch.locations = keep;
    // Trusted is kept in every role on every runtime that offers it (2026-11-10, the owner: "Why do we keep limiting Codex?!")
    // Local tests only as Strata in Standard Local (2026-11-11), where it has the command tool
    if (provider === 'local' && !strataStd && value.role === 'test') patch.role = 'edit';
    if (Object.keys(patch).length) onChange({ ...value, ...patch });
  }, [modes, options, value, provider, onChange, strataStd]);
  // Nebula (2026-10-25) reviews or edits: testing needs a shell and coordinating needs Agentic OS's tools, which it does not have
  // Local · Strata tests in Standard Local, where it has the command tool (2026-11-11)
  const roles: WorkRole[] = strataStd ? ['review', 'edit', 'test'] : provider === 'opencode' ? (allowCoordinate ? ['review', 'edit', 'test', 'coordinate'] : ['review', 'edit', 'test']) : managedOnly(provider) ? ['review', 'edit'] : allowCoordinate ? ['review', 'edit', 'test', 'coordinate'] : ['review', 'edit', 'test'];
  const restricted = modes?.find(m => m.mode === 'restricted');
  return <div className={`perm-editor${compact ? ' compact' : ''}`}>
    <section className="perm-sec">
      <h5><UserCog size={12} aria-hidden /> Working role</h5>
      <Seg label="Working role" value={value.role} choices={roles.map(r => ({ value: r, label: ROLE_LABEL[r], available: true }))} onChange={role => set({ role, ...(!draftEdits(provider, { ...value, role }) ? { locations: value.locations.map(l => ({ ...l, write: false })) } : {}) })} />
      <p className="perm-note">{roleNote(value.role, runsTrusted(provider, draftRules(provider, value)))}</p>
    </section>
    <section className="perm-sec">
      <h5><ShieldCheck size={12} aria-hidden /> Filesystem access</h5>
      <Seg label="Filesystem access" value={value.access} choices={(['restricted', 'standard'] as const).map(m => { const a = modes?.find(x => x.mode === m); if (hermes && m !== value.access) return { value: m, label: ACCESS_LABEL[m], available: false, reason: 'Local · Hermes only runs in Standard Local. Choose Strata as the local model for Project Restricted.' }; if (provider === 'local') return { value: m, label: ACCESS_LABEL[m], available: true }; return { value: m, label: ACCESS_LABEL[m], available: !a || a.available, ...(a && !a.available ? { reason: a.reason } : {}) }; })} onChange={access => set(provider === 'local' ? { access, localRuntime: access === 'standard' ? 'strata' : undefined, ...(access === 'restricted' && value.role === 'test' ? { role: 'edit' as const } : {}) } : { access })} />
      <p className="perm-note">{hermes ? `Local · Hermes runs as you, and the app can't limit it: ${value.approvals === 'trusted' ? `the app says yes to every request it sends (Trusted${value.role === 'review' ? ', in the Review role too: it has every tool of the Edit role' : ''})` : value.approvals === 'scoped' ? 'the app says yes to edits inside its folder, and other requests wait in Requests (Within scope)' : 'the edits it asks about wait in Requests'}. Its commands follow your own Hermes approval setting (off on this PC, so they run without asking).` : provider === 'local' ? strataAccessNote(value) : provider === 'opencode' ? `OpenCode runs its own tools as your Windows account, with no sandbox. Project Restricted isn’t available, and Network must be On. ${value.approvals === 'trusted' ? 'Trusted uses your own OpenCode setup, including its providers and MCP servers.' : 'Ask and Within scope use a private OpenCode profile that the app controls, with no saved sign-ins, and only the MCP servers you choose below.'}` : isCrewRuntime(provider) ? crewAccessNote(provider, value) : provider === 'antigravity' && value.access === 'standard' ? 'Your own Gemini, as it is, with no sandbox: the skills, plugins, slash commands, MCP servers and hooks your Gemini settings turn on. It works with files in its folder, its extra folders and wherever your Gemini settings allow. The four block rules the app added for Project Restricted are lifted for its replies only, and the tools and MCP servers you tick below are allowed. Anything else that asks is refused, unless one of your own Gemini rules allows it or approvals are Trusted.' : provider === 'antigravity' ? 'Block rules in your Gemini settings turn off its shell, web page and MCP tools. Its other tools, such as the browser, web search, messaging and images, ask before running, and in the background anything that asks is refused. That also keeps Review read-only. Gemini refuses files outside its folder, though in Review it writes its own plan file (implementation_plan.md) under ~/.gemini/antigravity-cli/brain/, outside it. Checked before every reply. This isn’t a Windows sandbox.' : value.access === 'restricted' ? (provider === 'claude' ? 'Before each file action, the app checks the path and what the agent may do in its own folder or any extra folders you approved. No shell.' : 'Codex\'s locked-down Windows container enforces the read and write permissions for its own folder and any approved extra folders (tested on this PC).') : (provider === 'claude' ? 'Claude\'s own tools on this PC. It reads anywhere except protected places, and the app checks that edits stay in its folder or other folders approved for writing. A role that writes, or Trusted in any role, also gets PowerShell and Bash, with no Windows sandbox.' : value.approvals === 'trusted' ? `Trusted: Codex has full access, with no sandbox, and uses your own Codex setup (MCP servers, skills, plugins, hooks, apps). Its edits and commands can do anything you could on this PC, anywhere your account can read, write or reach${ROLE_POLICY[value.role] === 'workspace' ? '' : ', whatever its role says'}.` : 'Codex\'s Windows sandbox limits writes to its folder and any other folders approved for writing. Reading isn\'t limited.')}</p>
      {modes?.filter(x => !x.available && (provider !== 'local' || (x.mode === value.access && !strataStd))).map(x => <p key={x.mode} className="perm-note warn"><CircleSlash size={10} aria-hidden /> {ACCESS_LABEL[x.mode]} is not available: {x.reason}</p>)}
      {provider === 'antigravity' && restricted && !restricted.available ? <NebulaRules onDone={() => { recheck(); onRulesChange?.(); }} /> : null}
      {provider === 'codex' && value.access === 'restricted' && restricted ? <div className="perm-tools">{DEV_TOOLS.map(t => { const a = restricted.tools?.[t]; const on = (value.tools ?? []).includes(t); return <label key={t} className={a?.available ? '' : 'off'} title={a?.available ? undefined : a?.reason}><input type="checkbox" checked={on} disabled={!a?.available && !on} onChange={e => set({ tools: DEV_TOOLS.filter(x => x === t ? e.target.checked : (value.tools ?? []).includes(x)) })} /> {t === 'node' ? `Node.js toolchain${a?.version ? ` ${a.version}` : ''} (read only)` : 'Reading Git history (done by the app, read only)'}</label>; })}</div> : null}
      {options.locations.read || options.locations.write ? <Locations value={value.locations} role={value.role} edits={draftEdits(provider, value)} options={options.locations} onChange={locations => set({ locations })} /> : null}
      {provider === 'codex' && restricted?.measured ? <p className="perm-note faint">Self-test {restricted.measured.ok ? 'passed' : 'did not pass'} {new Date(restricted.measured.at).toLocaleString()}. <button type="button" className="ide-link" onClick={recheck}>Check again</button></p> : null}
    </section>
    <section className="perm-sec">
      <h5><Globe size={12} aria-hidden /> Network</h5>
      <Seg label="Network" value={value.network} choices={options.network.map(c => ({ value: c.value, label: NETWORK_LABEL[c.value], available: c.available, ...(c.reason ? { reason: c.reason } : {}) }))} onChange={network => set({ network })} />
      {moved.map(m => <p key={m} className="perm-note warn" role="status"><CircleSlash size={10} aria-hidden /> {m}</p>)}
      <p className="perm-note">{options.network.find(c => c.value === value.network)?.note}</p>
      {options.network.filter(c => !c.available).slice(0, 1).map(c => <p key={c.value} className="perm-note warn"><CircleSlash size={10} aria-hidden /> {NETWORK_LABEL[c.value]} is not available here: {c.reason}</p>)}
      {value.network !== 'off' ? (options.domains.available ? <Domains value={value.domains} note={options.domains.note} onChange={domains => set({ domains })} /> : <p className="perm-note faint">{options.domains.note}</p>) : null}
    </section>
    <section className="perm-sec">
      <h5><KeyRound size={12} aria-hidden /> Approvals</h5>
      <Seg label="Approvals" value={value.approvals} choices={options.approvals.map(c => ({ value: c.value, label: APPROVALS_LABEL[c.value], available: c.available, ...(c.reason ? { reason: c.reason } : {}) }))} onChange={approvals => set({ approvals })} />
      <p className="perm-note">{options.approvals.find(c => c.value === value.approvals)?.note}</p>
      {provider === 'opencode' && value.approvals !== 'trusted' && storageNotice && <p className="perm-note">Last storage notice: {storageNotice}</p>}
    </section>
    {provider === 'local' && !hermes ? <StrataCommands value={value} onChange={set} /> : null}
    <section className="perm-sec">
      <h5><Plug size={12} aria-hidden /> MCP servers</h5>
      <McpServers provider={provider} value={value.mcp} read={value.mcpRead} access={value.access} network={value.network} approvals={value.approvals} onChange={(mcp, mcpRead) => set({ mcp, mcpRead })} hermes={hermes} nebula={provider === 'antigravity' && value.access === 'standard'} />
    </section>
    <section className="perm-sec">
      <h5><Wrench size={12} aria-hidden /> Tools</h5>
      <ToolGrants provider={provider} value={value.grants} write={draftEdits(provider, value)} rules={draftRules(provider, value)} restricted={value.access === 'restricted' || strataStd} onChange={grants => set({ grants })} />
    </section>
    {error ? <p className="err">{error}</p> : null}
  </div>;
}

/**
 * What the editor's settling moved, in a sentence each (2026-11-23, list 3 real use): a network or approvals setting the
 * chosen mode cannot enforce moves to the nearest one it can, and the panel says so where it shows that setting, so the
 * owner sees it before Apply and its question. Exported for its test.
 */
export function settledNotes(before: Pick<PermissionDraft, 'network' | 'approvals'>, patch: Partial<PermissionDraft>, options: Pick<PermissionOptions, 'network' | 'approvals'>): string[] {
  const out: string[] = [];
  if (patch.network && patch.network !== before.network) {
    const why = options.network.find(c => c.value === before.network)?.reason;
    out.push(`Network is now ${NETWORK_LABEL[patch.network]}, not ${NETWORK_LABEL[before.network]}: ${why ?? `${NETWORK_LABEL[before.network]} is not available here.`}`);
  }
  if (patch.approvals && patch.approvals !== before.approvals) {
    const why = options.approvals.find(c => c.value === before.approvals)?.reason;
    out.push(`Approvals are now ${APPROVALS_LABEL[patch.approvals]}, not ${APPROVALS_LABEL[before.approvals]}: ${why ?? `${APPROVALS_LABEL[before.approvals]} is not available here.`}`);
  }
  return out;
}

/** What Local · Strata's filesystem mode means (2026-11-11): Agentic OS's file tools in both; the command tool only in
 * Standard Local, in a role that writes or Trusted in any role (2026-11-12), said with what cannot be held. Exported for its test. */
export function strataAccessNote(d: Pick<PermissionDraft, 'access' | 'role' | 'approvals' | 'localRuntime'>): string {
  const files = 'The app runs each of its file tools itself and checks every path against its folder and the folders you add below.';
  if (d.access !== 'standard') return `${files} ${NO_COMMAND_RESTRICTED}`;
  if (strataCommandProblem({ access: d.access, policy: ROLE_POLICY[d.role], approvals: d.approvals })) return `${files} ${NO_COMMAND_REVIEW}`;
  return `${files} It also runs commands in Windows PowerShell in its folder, ${d.approvals === 'trusted' ? `without asking (Trusted${ROLE_POLICY[d.role] === 'workspace' ? '' : ', which gives it every tool of the Edit role in the Review role too'})` : 'each after your approval, shown in full exactly as it will run'}. ${COMMAND_UNCONFINED} When a reply is stopped or fails, the app ends everything its commands started. When a reply ends normally, programs a command left running keep going, and you can stop them in Unfinished programs. ${COMMAND_OUTSIDE_JOB}`;
}

/** What Grok's and Cursor's filesystem mode means (review of the every-tool package, 2026-11-12): a reviewer below Trusted is
 * told its edits and commands are refused (Grok's said "asks before every edit and command", which was not so), and the
 * sandbox is said as each adapter passes it: none Agentic OS chose for a Trusted agent, on any system; below Trusted the
 * profile it requests, which neither runtime enforces on Windows. Exported for its test. */
export function crewAccessNote(provider: 'grok' | 'cursor', d: Pick<PermissionDraft, 'role' | 'approvals' | 'network'>): string {
  const trusted = d.approvals === 'trusted', review = ROLE_POLICY[d.role] !== 'workspace';
  if (provider === 'grok') {
    const asks = trusted ? `gets a yes from the app for every edit and command it asks about (Trusted${review ? ', in the Review role too: it runs as its Edit role does' : ''})`
      : review ? 'only reviews (Review, not Trusted): it reads and searches, and every edit and command it asks for is refused without asking you'
      : d.approvals === 'scoped' ? 'gets a yes from the app for edits inside its folder, while commands and other edits wait in Requests (Within scope)' : 'asks before every edit and command (the Requests panel)';
    const sandbox = trusted ? 'The app gives it no sandbox, so Grok\'s own setting decides. That\'s off unless your Grok settings name one, so it runs as you.' : `Lattice Aspect requests its ${review ? 'read-only' : 'workspace'} sandbox profile, which Grok enforces on Linux and macOS only, so on Windows it runs as you.`;
    return `Grok ${asks}; its web tools are ${d.network === 'on' ? 'on' : 'off'}. ${sandbox}`;
  }
  return 'Cursor (removed)';
}

/** Local · Strata's commands (2026-11-11), where it has run_command (Standard Local, a role that writes or Trusted in any
 * role): the longest one may run (Agentic OS's own 30 minutes unless set; 0: no ceiling). Nothing where it has none.
 * Exported for its test. */
export function StrataCommands({ value, onChange }: { value: PermissionDraft; onChange: (patch: Partial<PermissionDraft>) => void }) {
  const why = strataCommandProblem({ access: value.access, policy: ROLE_POLICY[value.role], approvals: value.approvals });
  const minutes = value.commandMinutes ?? COMMAND_CEILING_MINUTES;
  // no command tool here: why is said once, in Filesystem access (strataAccessNote)
  if (why) return null;
  return <section className="perm-sec">
    <h5><SquareTerminal size={12} aria-hidden /> Commands</h5>
    <>
      <p className="perm-note">Each command stops after 2 minutes unless the model sets its own limit, and never runs longer than the limit here. 0 means no limit.</p>
      <label className="perm-inline">Longest a command may run <input type="number" min={0} max={MAX_COMMAND_MINUTES} step={1} value={minutes} aria-label="Longest a command may run, in minutes (0: no limit)" onChange={e => { const v = Math.round(Number(e.target.value)); if (Number.isFinite(v) && v >= 0 && v <= MAX_COMMAND_MINUTES) onChange({ commandMinutes: v === COMMAND_CEILING_MINUTES ? undefined : v }); }} /> minutes{minutes === 0 ? ' (no ceiling)' : ''}</label>
    </>
  </section>;
}

/** Adds Nebula's deny rules to the user's agy settings, only on this click (the owner, 2026-10-25, option 1). They apply to his
 * own agy use as well, which the button says before it is pressed. Starts nothing. Exported (wave 5 P3, 2026-11-05) so
 * New agent mounts it beside the reason Start is disabled and System › Runtimes lists it; file: the settings file the
 * service read, when known. */
export function NebulaRules({ onDone, file }: { onDone: () => void; file?: string }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const add = () => { setBusy(true); setError(undefined); managedApi.addNebulaRules().then(state => { if (!state.ok) setError(state.problems.join(' ') || 'Some rules are still missing.'); onDone(); }).catch(e => setError((e as Error).message)).finally(() => setBusy(false)); };
  return <div className="perm-note">
    <button type="button" className="btn sm" disabled={busy} onClick={add}>{busy ? 'Adding…' : `Add ${runtimeLabel('antigravity')}'s rules to my agy settings`}</button>
    <p className="perm-note faint">Adds command(*), read_url(*), execute_url(*) and mcp(*) to the deny list in {file ?? '~/.gemini/antigravity-cli/settings.json'}, keeping everything else and saving a copy first. They also apply when you use Gemini yourself.</p>
    {error ? <p className="err">{error}</p> : null}
  </div>;
}

/** The user's MCP servers, read by name from the runtime's own configuration (2026-10-13); cached briefly, starts nothing. */
const mcpCache = new Map<Backend, { at: number; value: Promise<McpServerInfo[]> }>();
function mcpServers(provider: Backend): Promise<McpServerInfo[]> {
  const hit = mcpCache.get(provider);
  if (hit && Date.now() - hit.at < 30_000) return hit.value;
  const value = managedApi.mcp(provider).then(r => r.servers);
  mcpCache.set(provider, { at: Date.now(), value }); value.catch(() => mcpCache.delete(provider));
  return value;
}

/** The tools the owner marked as reading, per MCP server (4b.5; the trust model's status), cached briefly. */
let readsCache: { at: number; value: Promise<Record<string, string[]>> } | undefined;
function markedReads(): Promise<Record<string, string[]>> {
  if (readsCache && Date.now() - readsCache.at < 30_000) return readsCache.value;
  const value = trustApi.status().then(s => Object.fromEntries(Object.entries(s.connections?.reads ?? {}).map(([id, r]) => [id, r.tools])));
  readsCache = { at: Date.now(), value }; value.catch(() => { readsCache = undefined; });
  return value;
}

/**
 * MCP servers (2026-10-13; levels since upgrade plan 4b.5): each server off, read, or read and act for this agent, off
 * unless named here. Read hands it only the tools you marked as reading in Connections; "every server" names them all,
 * read and act, also ones added later. A server the runtime cannot use, or a remote one while the network is not On,
 * stays visible and disabled with the reason; a named server since removed from the configuration stays listed so it can
 * be taken off. A runtime handed no named servers, or one that cannot hold a server to reading, says so instead of showing
 * a control that would do nothing. Exported for its test.
 */
export function McpServers({ provider, value, read, access, network, approvals, onChange, hermes = false, nebula = false }: { provider: Backend; value: string[]; read: string[]; access: AccessMode; network: NetworkMode; approvals: Approvals; onChange: (mcp: string[], mcpRead: string[]) => void; hermes?: boolean; nebula?: boolean }) {
  const [servers, setServers] = useState<McpServerInfo[]>(), [error, setError] = useState(''), [reads, setReads] = useState<Record<string, string[]>>({});
  useEffect(() => { let live = true; setServers(undefined); setError(''); mcpServers(provider).then(s => { if (live) setServers(s); }).catch(e => { if (live) setError((e as Error).message); }); markedReads().then(r => { if (live) setReads(r); }, () => undefined); return () => { live = false; }; }, [provider]);
  // servers named where this runtime or mode is handed none (review of 4b.5: a Gemini form with Every server ticked and then
  // switched to Project Restricted could not untick it, and the create was refused): said, with one control that takes
  // them off
  const named0 = [...value.map(n => (n === MCP_EVERY ? 'Every server' : n)), ...read];
  const notUsed = named0.length ? <p className="perm-note warn"><CircleSlash size={10} aria-hidden /> {named0.join(', ')} {named0.length > 1 ? 'are' : 'is'} chosen but not used here, and the agent cannot be saved with {named0.length > 1 ? 'them' : 'it'}. <button type="button" className="ide-link" onClick={() => onChange([], [])}>Take {named0.length > 1 ? 'them' : 'it'} off</button></p> : null;
  // Local · Hermes (the owner, 2026-11-11) is handed the servers of your Claude, Codex and Gemini
  // configurations it names, read and act, below, with Read refused (readWhy) and its own servers said
  // Grok and Cursor are handed the servers of your Claude, Codex and Gemini configurations they name (2026-11-20; none until
  // then), read and act, as Hermes is: listed below, Read refused (readWhy). A Trusted Grok or Cursor also runs every server of
  // its own configuration (review of the every-tool package, 2026-11-12: Grok passes no MCPTool(*) deny, Cursor --approve-mcps
  // where its help lists it), said first, as a Trusted Codex's own setup is
  const crew = provider === 'grok' || provider === 'cursor';
  // Nebula (2026-11-08): Project Restricted denies mcp(*) in his settings file; Standard Local names servers from agy's own
  // mcp_config.json, each a per-session mcp(name/*) rule
  if (provider === 'antigravity' && !nebula) return <div className="perm-tools perm-mcp"><p className="perm-note faint">{runtimeLabel('antigravity')}'s MCP tools are blocked by its rules (mcp(*)) in Project Restricted. Choose Standard Local to name servers from your Gemini settings.</p>{notUsed}</div>;
  // Local · Strata (2026-11-11): Agentic OS is its MCP client, in Standard Local (strata-mcp.tsx)
  if (provider === 'local' && !hermes) return <StrataMcpServers value={value} read={read} access={access} network={network} approvals={approvals} onChange={onChange} notUsed={notUsed} />;
  // the runtime whose configuration was read (2026-11-05: this said Codex for Gemini, Grok and Cursor); Hermes's servers are
  // read from all three configurations Connections lists
  const runtime = RUNTIME_NAME[provider], where = hermes || crew ? 'Claude, Codex and Gemini configurations' : `${runtime} configuration`;
  // a Trusted Codex runs his own setup (4b.5): naming servers here changes nothing for it, which the section says first
  const ownSetup = provider === 'codex' && access === 'standard' && approvals === 'trusted';
  const readWhy = mcpReadProblem(provider, { access, approvals, ...(hermes ? { localRuntime: 'hermes' as const } : {}) });
  const every = value.includes(MCP_EVERY);
  const named = [...value.filter(n => n !== MCP_EVERY), ...read];
  const names = [...new Set([...(servers ?? []).map(s => s.name), ...named])];
  const levelOf = (name: string): ConnectionLevel => (read.includes(name) ? 'read' : every || value.includes(name) ? 'act' : 'off');
  const setLevel = (name: string, level: ConnectionLevel) => {
    const mcp = value.filter(n => n !== name && n !== MCP_EVERY), mcpRead = read.filter(n => n !== name);
    onChange((level === 'act' ? [...mcp, name] : mcp).sort(), (level === 'read' ? [...mcpRead, name] : mcpRead).sort());
  };
  // "every server" (4b.5): every server of its runtime's configuration, read and act, also ones added later; choosing it
  // takes the servers named one by one off, and choosing servers one by one starts from what every server gave
  const setEvery = (on: boolean) => onChange(on ? [MCP_EVERY] : (servers ?? []).filter(s => s.available && (s.local || network === 'on')).map(s => s.name).slice(0, MAX_MCP).sort(), []);
  return <div className="perm-tools perm-mcp">
    {ownSetup ? <p className="perm-note warn">A Trusted Codex runs your own Codex setup, with every MCP server you set up there, whatever is named here. These choices apply once it isn't Trusted.</p> : null}
    {hermes ? <p className="perm-note faint">{HERMES_OWN_MCP}</p> : null}
    {crew && access === 'standard' && approvals === 'trusted' ? <p className="perm-note warn">{mcpRuntimeNote(`${provider}:trusted`)}</p> : null}
    {crew ? <p className="perm-note faint">{mcpRuntimeNote(provider)}</p> : null}
    {hermes || crew ? <span className="perm-sub faint">From your {where} (a name more than one lists: Claude's, then Codex's, then Gemini's)</span> : servers?.[0] ? <span className="perm-sub faint">From your {servers[0].source}</span> : null}
    {servers === undefined && !error ? <p className="perm-note faint">Reading your {where}…</p> : null}
    {servers && !names.length ? <p className="perm-note faint">No MCP servers found in your {where}.</p> : null}
    {names.length || every ? <label className="perm-every"><input type="checkbox" checked={every} disabled={!every && !servers?.length} onChange={e => setEvery(e.target.checked)} /> <span><strong>Every server</strong><span className="faint"> · every server your {where} {hermes || crew ? 'list' : 'lists'}, read and act, including ones you add later (a server on the internet only while its network is On)</span></span></label> : null}
    {names.map(name => {
      const s = servers?.find(x => x.name === name), level = levelOf(name), remote = !!s && !s.local && network !== 'on', usable = !!s?.available && !remote;
      const why = !s ? (servers ? 'No longer set up in your AI tool. Take it off.' : undefined) : !s.available ? s.reason : remote ? 'A server on the internet: the AI tool connects to it without asking. Turn the network On to use it.' : undefined;
      const marked = reads[mcpConnectionId(provider, name)] ?? [];
      const full = level === 'off' && named.length >= MAX_MCP;
      return <div key={name} className={`perm-row perm-mcp-row${usable ? '' : ' off'}`} title={why}>
        <span><strong>{name}</strong>{s ? <span className="faint"> · {s.transport}{s.endpoint ? ` ${s.endpoint}` : ''}{s.local ? '' : ' (remote)'}{hermes || crew ? ` · from ${s.source}` : ''}</span> : null}{why ? <span className="faint"> · {why}</span> : null}</span>
        <Seg label={`What it may do through ${name}`} value={level} choices={CONNECTION_LEVELS.map(l => ({ value: l, label: CONNECTION_LEVEL_LABEL[l], available: l === level || (!every && l === 'off') || (!every && usable && !full && (l !== 'read' || !readWhy)), ...(every && l !== level ? { reason: 'Every server is chosen above. Untick it to choose servers one by one.' } : l === 'read' && readWhy ? { reason: readWhy } : full ? { reason: `At most ${MAX_MCP} MCP servers.` } : !usable && why ? { reason: why } : {}) }))} onChange={l => setLevel(name, l)} />
        {level !== 'off' ? <span className="perm-note faint">{connectionWords('mcp', level, { reads: marked })}</span> : null}
      </div>;
    })}
    <p className="perm-note">{named.length || every ? `${named.length > 1 || every ? 'They run' : 'It runs'} as you, outside this agent's sandbox: the folder and network settings above don't limit what ${named.length > 1 || every ? 'their' : 'its'} tools do. ${provider === 'claude' ? (approvals === 'ask' ? 'Each call waits for your approval.' : 'Their tools run without asking.') : provider === 'codex' ? 'Codex calls them as in its own app. Approval requests from a server are refused.' : provider === 'antigravity' ? `Gemini connects to ${named.length > 1 || every ? 'them' : 'it'} itself. ${named.length > 1 || every ? 'Their' : 'Its'} tools run without asking in this agent's replies, and the other servers in your Gemini settings are blocked for those replies. Servers from plugins or a workspace's .agents/mcp_config.json ask first, so they're refused unless approvals are Trusted.` : provider === 'grok' ? `The app gives ${named.length > 1 || every ? 'them' : 'it'} to Grok when a reply starts: a server that runs as a program always, one reached by a web address only when Grok says it supports that. When Grok asks before a tool call, the answer follows its approval setting.` : hermes ? `The app gives ${named.length > 1 || every ? 'them' : 'it'} to Hermes when a reply starts, set up as you have them: a server that runs as a program always, one reached by a web address only when Hermes says it supports that (the conversation says if one was left out). Hermes only asks before using one of their tools if it chooses to. ${HERMES_MCP_UNCONFIRMED} ${HERMES_MCP_RESUME}` : `The app gives ${runtime} no MCP servers, so ${named.length > 1 ? 'these aren’t' : 'this isn’t'} used. Take ${named.length > 1 ? 'them' : 'it'} off.`}${read.length ? ' A server at Read only gets the tools you marked as reading in Connections. Its other tools are refused.' : ''}` : provider === 'antigravity' ? 'Off unless named: MCP servers are blocked for its replies. Add servers with agy mcp add, and they\'ll appear here.' : hermes || crew ? `Off unless named: none of the MCP servers of your ${where} is handed to ${hermes ? 'Hermes' : runtime} by Lattice Aspect.` : `Off unless named: none of your ${runtime} MCP servers is available to this agent.`}</p>
    {readWhy && !read.length ? <p className="perm-note faint">Read is not offered here: {readWhy}</p> : null}
    {readWhy && read.length ? <p className="perm-note warn"><CircleSlash size={10} aria-hidden /> {read.join(', ')} {read.length > 1 ? 'are' : 'is'} limited to reading, which these settings can't do: {readWhy} Nothing is applied until each is Off or Read and act.</p> : null}
    {error ? <p className="perm-note warn"><CircleSlash size={10} aria-hidden /> {error}</p> : null}
  </div>;
}

/** Extra native tool groups (2026-10-30, shared/tools.ts): off unless switched on here, per agent. A group this runtime
 * does not have stays visible, disabled, with the reason; a powerful one says what it reaches. Applying a new one asks first.
 * A row no tick decides for this runtime (Claude's Shell commands and Web pages, Codex's plan tool, and the like) shows the
 * agent's real state instead, on or off and what decides it (the owner, 2026-11-12: never a greyed box that reads as unavailable
 * while the agent has the tool; shared/access.ts toolRowState). Exported for its test. */
export function ToolGrants({ provider, value, write, rules = {}, restricted, onChange }: { provider: Backend; value: AgentToolGrant[]; write: boolean; rules?: Parameters<typeof toolRowState>[2]; restricted?: boolean; onChange: (v: AgentToolGrant[]) => void }) {
  const [backends, setBackends] = useState<ToolBackendStatus[] | undefined>();
  useEffect(() => { let live = true; setBackends(undefined); managedApi.toolBackends(provider).then(r => { if (live) setBackends(r.backends); }, () => undefined); return () => { live = false; }; }, [provider]);
  const toggle = (g: AgentToolGrant, on: boolean) => onChange(AGENT_TOOL_GRANTS.filter(x => x === g ? on : value.includes(x)));
  // Local · Hermes (WP11b): its tools are its own, as its configuration enables them; Agentic OS adds none
  if (provider === 'local' && !restricted) return <div className="perm-tools perm-grants-list"><p className="perm-note faint">Local · Hermes uses its own tools (files, terminal, web, memory and skills, as your Hermes settings turn them on). The app doesn't switch any on or off.</p></div>;
  // Nebula (2026-11-08, the owner: "Nebula still has no tools… no check boxes"): Project Restricted has none to switch; Standard
  // Local's boxes are per-session agy rules (shared/tools.ts NEBULA_GRANTS)
  if (provider === 'antigravity' && restricted) return <div className="perm-tools perm-grants-list"><p className="perm-note faint">Project Restricted denies {runtimeLabel('antigravity')}'s shell, web and MCP tools, and every other tool asks first, so it\'s refused. Choose Standard Local to switch tools on.</p></div>;
  // a runtime with no group to tick (Grok, Local · Strata): the rows that are neither on nor a state are not drawn,
  // and the section opens with what the agent has (2026-11-12: nine greyed boxes read as "it has no tools")
  const noGroups = isCrewRuntime(provider) || provider === 'local' || provider === 'opencode';
  return <div className="perm-tools perm-grants-list">
    {noGroups ? <p className="perm-note">{runtimeToolsLine(provider, rules)}</p> : null}
    {AGENT_TOOL_GRANTS.map(g => {
      const info = TOOL_GRANTS[g], a = grantAvailable(provider, g), on = value.includes(g);
      // what this agent really has where no tick decides it: said as a state, never as a dead box (a name it was given before
      // stays a box it can untick)
      const state = !on && !a.available ? toolRowState(provider, g, rules) : undefined;
      if (state) return <div key={g} className={`perm-state-row ${state.on ? 'on' : 'off'}`} role="group" aria-label={`${info.label}: ${state.on ? 'on' : 'off'}`}>
        <span className={`perm-state ${state.on ? 'on' : 'off'}`}>{state.on ? 'On' : 'Off'}</span>
        <span><strong>{info.label}</strong>{info.powerful && state.on ? <span className="perm-warn"> <TriangleAlert size={10} aria-hidden /> uses your access</span> : null}<span className="faint"> · {state.on ? 'On' : 'Off'}: {state.why}.</span></span>
      </div>;
      if (noGroups && !on && !a.available) return null;
      const why = !a.available ? a.reason : g === 'notebooks' && !write ? 'Its role doesn\'t write, and it isn\'t Trusted in Standard Local.' : restricted && OUTSIDE_THE_CONTAINER.includes(g) ? 'It runs outside the container, so it isn\'t available in Project Restricted.' : undefined, usable = a.available && !why;
      const b = backends?.find(x => x.grant === g);
      return <label key={g} className={usable ? '' : 'off'} title={why}>
        <input type="checkbox" checked={on} disabled={!on && !usable} onChange={e => toggle(g, e.target.checked)} />
        <span><strong>{info.label}</strong>{info.powerful ? <span className="perm-warn"> <TriangleAlert size={10} aria-hidden /> uses your access</span> : null}<span className="faint"> · {why ?? `It ${info.allows}.`}</span>{usable && b && b.backend !== 'not-needed' ? <span className={`perm-backend ${b.backend}`}> {b.backend === 'found' ? 'Found on this PC' : b.backend === 'missing' ? 'Missing from this PC' : 'Checked when a reply starts'}. {b.backend === 'missing' ? `${b.detail} ` : ''}{b.proven ? 'Used in a real reply here' : 'Not tried on this PC yet'}.</span> : null}</span>
      </label>;
    })}
    <p className="perm-note">{provider === 'antigravity' ? `Each box is a rule for its turns only (allowed when ticked, denied when not; agy's Deny beats Allow), so an unticked group stays denied even with Trusted. Your skills also keeps slash-command expansion on. Its browser, web search, image, messaging and subagent tools have no rule: they ask, which Within scope refuses and Trusted answers.${value.length ? '' : ' Off unless switched on.'}` : runsTrusted(provider, rules) && provider !== 'claude' ? trustedToolsLine(provider) : value.length ? 'Its folder, network, approvals and MCP settings above still apply to every call; anything that needs you still asks.' : runsTrusted(provider, rules) ? 'Off unless switched on: these wait for your tick. It has every other tool its AI tool has, in any role (Trusted in Standard Local).' : 'Off unless switched on: it has only the tools its role, filesystem access and network give it.'}</p>
  </div>;
}

/** What an agent has, on a runtime with no tool group to tick: its own tools, and Agentic OS's own where they reach it
 * (shared/runtime-contract.ts appToolsChannel; every runtime since 2026-11-20), with what of the runtime's own still stands
 * between their calls and them (appToolsAsk: Cursor below Trusted). Said first, in place of rows of greyed boxes. Exported
 * for its test. */
export function runtimeToolsLine(provider: Backend, config: Parameters<typeof appToolsChannel>[1] & Parameters<typeof appToolsAsk>[1] = {}): string {
  const name = RUNTIME_NAME[provider], reach = appToolsChannel(provider, config), asks = appToolsAsk(provider, config);
  const os = reach ? ` Lattice Aspect also hands it its own tools on every turn: searching, reading and listing your notes, proposing a change to a note, and the team tools while it is in a team.${asks ? ` ${asks}` : ''}` : ` The app's own tools don't reach ${name} yet, so it works with your notes through its own file tools.`;
  if (provider === 'local') return 'Local · Strata has every tool Lattice Aspect gives it: its file tools and the tools for your notes; in Standard Local also run_command, fetch_page while its network is on, and the tools of the MCP servers named above. There are no extra groups to tick.';
  return `${name} has all of its own tools: files, shell, web and whatever else ${name} itself provides, as the rows below say.${os} There are no extra groups to tick.`;
}

/** The line under Tools for a Trusted agent on a runtime where no tick waits (review of the every-tool package, 2026-11-12:
 * "these groups wait for your tick" was true only for Claude). Codex: its own setup decides the groups under Trusted, and a
 * tick only adds its usage note for the model. Local · Strata, Grok and Cursor: Agentic OS has no extra tool groups for them,
 * so every row above is a state or a runtime's own reason, and nothing waits for a tick. Exported for its test. */
export function trustedToolsLine(provider: Backend): string {
  if (provider === 'codex') return 'Under Trusted, your own Codex setup decides which of these are on. A tick here only tells the model how to use it. It has every other Codex tool, in any role (Trusted in Standard Local).';
  if (provider === 'local') return 'Lattice Aspect has no extra tool groups for Local · Strata: it has every tool Lattice Aspect gives it (its file tools, run_command, fetch_page while its network is On, and the tools of its MCP servers), in any role (Trusted in Standard Local).';
  return `Lattice Aspect has no extra tool groups for ${RUNTIME_NAME[provider]}: it has every tool its runtime has, its own MCP servers included, in any role (Trusted in Standard Local).`;
}

/** The folder access the Add row offers: the chosen one when this runtime and role take it, otherwise the one they take
 * (2026-11-08, the owner: "I am not able to Add additional approved locations when making team agents": the row kept its
 * first choice, read only, on cards whose reads are not confined, so Add stayed disabled even after a role that writes
 * was chosen). undefined: nothing can be added. */
export const locationMode = (read: boolean, write: boolean, chosen: 'read' | 'write'): 'read' | 'write' | undefined => ((chosen === 'write' && write) || (chosen === 'read' && read) ? chosen : write ? 'write' : read ? 'read' : undefined);
/** Why no folder can be approved for this role in this mode (undefined: one can), said instead of a dead Add row. edits: the
 * agent has its Edit role's tools (its role writes, or Trusted in Standard Local in any role since 2026-11-12). */
export function noLocationsReason(role: WorkRole, options: PermissionOptions['locations'], edits = ROLE_POLICY[role] === 'workspace'): string | undefined {
  if (options.read || (options.write && edits)) return undefined;
  if (options.write) return `The ${ROLE_LABEL[role]} role doesn't write, it isn't Trusted, and this AI tool can't take read-only folders in this mode, so there's no folder to add. Choose Edit or Test, or Trusted, to add writable folders.`;
  return options.note;
}

function Locations({ value, role, edits, options, onChange }: { value: PermissionDraft['locations']; role: WorkRole; edits: boolean; options: PermissionOptions['locations']; onChange: (v: PermissionDraft['locations']) => void }) {
  const read = options.read, write = options.write && edits;
  const [path, setPath] = useState(''), [chosen, setChosen] = useState<'read' | 'write'>(write ? 'write' : 'read');
  const mode = locationMode(read, write, chosen), idle = noLocationsReason(role, options, edits);
  const add = () => { const p = path.trim(); if (!p || !mode || value.some(l => l.path.toLowerCase() === p.toLowerCase())) return; onChange([...value, { path: p, write: mode === 'write' }]); setPath(''); };
  return <div className="perm-list">
    <span className="perm-sub">Extra folders <span className="faint">· {options.note}</span></span>
    {value.map(l => <div key={l.path} className="perm-row"><code>{l.path}</code><span className="faint">{l.write ? 'read and write' : 'read only'}</span><button type="button" className="btn ghost sm icon" aria-label={`Remove ${l.path}`} onClick={() => onChange(value.filter(x => x !== l))}><X size={11} /></button></div>)}
    {idle ? <p className="perm-note faint">{idle}</p> : value.length < 6 ? <div className="perm-row add">
      <input value={path} onChange={e => setPath(e.target.value)} placeholder="C:\path\to\folder" aria-label="Folder to add" onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
      <select value={mode} onChange={e => setChosen(e.target.value as 'read' | 'write')} aria-label="Access to that folder">{read ? <option value="read">Read only</option> : null}{write ? <option value="write">Read and write</option> : null}</select>
      <button type="button" className="btn ghost sm" disabled={!path.trim() || !mode} onClick={add}><FolderPlus size={12} /> Add</button>
    </div> : null}
  </div>;
}

function Domains({ value, note, onChange }: { value: string[]; note: string; onChange: (v: string[]) => void }) {
  const [text, setText] = useState(''), [bad, setBad] = useState('');
  const add = () => { const d = normalDomain(text); if (!d) { setBad('Use a site name such as docs.example.com, or *.example.com for all of its subdomains.'); return; } setBad(''); if (!value.includes(d)) onChange([...value, d].sort()); setText(''); };
  return <div className="perm-list">
    <span className="perm-sub">Destinations <span className="faint">· {value.length ? note : 'Any website. Add site names to limit its web tools to them.'}</span></span>
    <div className="perm-chips">{value.map(d => <span key={d} className="perm-chip">{d}<button type="button" aria-label={`Remove ${d}`} onClick={() => onChange(value.filter(x => x !== d))}><X size={10} /></button></span>)}</div>
    {value.length < 20 ? <div className="perm-row add"><input value={text} onChange={e => setText(e.target.value)} placeholder="docs.example.com" aria-label="Allowed website" onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} /><button type="button" className="btn ghost sm" disabled={!text.trim()} onClick={add}>Add</button></div> : null}
    {bad ? <p className="perm-note warn">{bad}</p> : null}
  </div>;
}

/** Compact chips for cards and lists: role, mode, network and approvals as enforced; the title holds the full picture. */
export function PermissionsChips({ summary }: { summary: AccessSummary }) {
  const title = `${summary.label}: ${summary.enforcement}.\nNetwork: ${summary.networkDetail ?? summary.network}\nApprovals: ${summary.approvalsDetail ?? ''}${summary.mcp?.length ? `\nMCP servers: ${summary.mcp.join(', ')}. ${summary.mcpDetail ?? ''}` : ''}${summary.grants?.length ? `\nTools: ${summary.grants.join(', ')}.` : ''}\nNot guaranteed: ${summary.limits.join(' ')}`;
  return <span className="perm-chips-row" title={title}>
    {summary.role ? <span className="perm-tag">{ROLE_LABEL[summary.role]}</span> : null}
    <span className={`perm-tag m-${summary.mode}`}>{summary.label}</span>
    <span className={`perm-tag n-${summary.network}`}><Globe size={10} aria-hidden /> {summary.networkMode === 'ask' && summary.network === 'off' ? 'network on request' : summary.networkMode === 'ask' ? 'network when you allow it (commands not limited)' : summary.network === 'on' ? (summary.networkMode === 'on' ? 'network on' : 'network not blocked') : 'no network'}</span>
    {summary.approvals ? <span className="perm-tag">{APPROVALS_LABEL[summary.approvals]}</span> : null}
    {summary.mcp?.length ? <span className="perm-tag"><Plug size={10} aria-hidden /> {summary.mcp.length === 1 ? summary.mcp[0] : `${summary.mcp.length} MCP servers`}</span> : null}
    {summary.grants?.length ? <span className="perm-tag"><Wrench size={10} aria-hidden /> {summary.grants.length === 1 ? summary.grants[0] : `${summary.grants.length} tools`}</span> : null}
  </span>;
}

/** What the runtime itself reported for its latest turn (the effective configuration, not the selected values). */
export function RuntimeConfirmed({ session }: { session: ManagedSession }) {
  const e = session.effective; if (!e) return <p className="perm-note faint">Not confirmed yet. Its first reply reports what it actually runs with.</p>;
  const r = (e.runtime ?? {}) as Record<string, unknown>, sb = r.sandbox as { type?: string; networkAccess?: boolean; writableRoots?: string[] } | undefined;
  const items = [
    r.access ? `filesystem ${ACCESS_LABEL[r.access as AccessMode] ?? String(r.access)}` : undefined,
    sb ? `sandbox ${sb.type}${sb.writableRoots?.length ? ` (+${sb.writableRoots.length} writable)` : ''}` : undefined,
    r.permissionProfile ? `profile ${String(r.permissionProfile)}` : undefined,
    r.network !== undefined ? `network ${String(r.network)}${r.networkGrant ? ' (granted)' : ''}` : sb ? `network ${sb.networkAccess ? 'on' : 'off'}` : undefined,
    r.webSearch ? `web search ${String(r.webSearch)}` : undefined,
    Array.isArray(r.tools) ? `tools ${(r.tools as string[]).filter(t => !t.startsWith('mcp__')).join(', ')}` : undefined,
    r.approvals ? `approvals ${String(r.approvals)}` : undefined,
    Array.isArray(r.hostTools) && (r.hostTools as string[]).length ? `${(r.hostTools as string[]).length} Lattice Aspect tools` : undefined,
    Array.isArray(r.grants) && r.grants.length ? `extra tools ${(r.grants as string[]).join(', ')}` : undefined,
    Array.isArray(r.mcpServers) && r.mcpServers.length ? `MCP ${(r.mcpServers as Array<{ name: string; status: string }>).map(m => `${m.name} (${m.status})`).join(', ')}` : undefined,
    typeof r.reportedVersion === 'string' ? `release ${r.reportedVersion}${r.build === 'bundled' ? ' (the Agent SDK\'s bundled build)' : r.build === 'installed' ? ' (installed)' : ''}` : undefined,
  ].filter(Boolean);
  const stale = e.requested !== session.config.policy;
  // what that turn relied on and could neither check nor read back (2026-11-11), each kind in its own words (review of the
  // same day): what was not measured on its release, what the runtime did not report back, the options not checked against
  // its help, the options it passed though its help does not list them, and the installed Claude build it moved away from.
  // It ran; this says so in amber rather than presenting it as confirmed
  const texts = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const um = r.unmeasured as { on?: unknown; measuredOn?: unknown; properties?: unknown } | undefined, fb = r.fallback as { from?: unknown; reason?: unknown; ranOn?: unknown } | undefined;
  const gaps = [
    um && texts(um.properties).length ? `Not measured on ${String(um.on)} (measured on ${texts(um.measuredOn).join(' and ') || 'other releases'}): ${texts(um.properties).join('; ')}.` : undefined,
    texts(r.notReadBack).length ? `Not reported back in this reply: ${texts(r.notReadBack).join('; ')}.` : undefined,
    ...texts(r.helpUnchecked).map(s => `${s.charAt(0).toUpperCase()}${s.slice(1)}.`),
    ...texts(r.helpNotices).map(s => `${s.charAt(0).toUpperCase()}${s.slice(1)}.`),
    fb ? `Ran on the bundled Claude Code ${String(fb.ranOn ?? '')}: the installed ${String(fb.from || 'build')} could not be driven by this app's Claude SDK (${String(fb.reason ?? '')}).` : undefined,
    !fb && typeof r.installedSkipped === 'string' ? `Ran on the Agent SDK's bundled Claude Code: the installed one is not used (${r.installedSkipped.replace(/\.+$/, '')}).` : undefined,
  ].filter((x): x is string => !!x);
  return <>
    <p className="perm-note perm-confirmed"><BadgeCheck size={11} aria-hidden /> Confirmed by the AI tool {new Date(e.observedAt).toLocaleString()}: {items.join(' · ') || 'no details reported'}.{stale ? ' Its next reply confirms the current settings.' : ''}</p>
    {gaps.map(g => <p key={g} className="perm-note warn">{g}</p>)}
  </>;
}

/** A live agent's network grants and requests: revoke a grant; allow or decline a request for a scope. */
export function NetworkGrants({ session, teamContext }: { session: ManagedSession; teamContext?: { teamId: string; taskId?: string; runId?: string } }) {
  const [net, setNet] = useState<SessionNetwork>(), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  useEffect(() => { let live = true; const load = () => managedApi.network(session.id).then(n => { if (live) setNet(n); }).catch(e => { if (live) setError((e as Error).message); }); void load(); const t = setInterval(load, 5000); return () => { live = false; clearInterval(t); }; }, [session.id]);
  const act = async (work: () => Promise<SessionNetwork | { network: SessionNetwork }>) => { setBusy(true); setError(''); try { const r = await work(); setNet('network' in r ? r.network : r); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  // The same audit records the MCP servers named for or removed from the agent (2026-10-13).
  const mcpAudit = net?.audit.some(a => a.kind === 'mcp-enabled' || a.kind === 'mcp-removed' || a.kind === 'tools-enabled' || a.kind === 'tools-removed');
  if (effectiveNetwork(session.config) !== 'ask' && !net?.grants.some(g => !g.revokedAt) && !net?.requests.some(r => r.state === 'pending')) return mcpAudit ? <div className="perm-grants"><details className="perm-audit"><summary>Permissions audit ({net!.audit.length})</summary><ul>{net!.audit.slice(-12).reverse().map((a, i) => <li key={i}><span className="faint">{new Date(a.at).toLocaleString()}</span> {a.kind}: {a.detail}</li>)}</ul></details></div> : null;
  const live = net?.grants.filter(g => !g.revokedAt) ?? [], pending = net?.requests.filter(r => r.state === 'pending') ?? [];
  return <div className="perm-grants">
    <span className="perm-sub">Network grants <span className="faint">· you can take it back, and every use is recorded</span></span>
    {pending.map(r => <div key={r.id} className="perm-row request"><span><b>Asks for network</b>{r.host ? ` (${r.host})` : ''}: {r.reason}</span>
      <span className="perm-actions">{(['task', 'run', 'agent'] as const).filter(s => s !== 'task' || r.taskId).filter(s => s !== 'run' || r.runId).map(s => <button key={s} type="button" className="btn sm" disabled={busy} onClick={() => void act(() => managedApi.decideNetwork(r.id, true, s))}>{s === 'task' ? 'Allow for this task' : s === 'run' ? 'Allow for this Team Run' : 'Always allow for this agent'}</button>)}<button type="button" className="btn ghost sm" disabled={busy} onClick={() => void act(() => managedApi.decideNetwork(r.id, false))}>Decline</button></span></div>)}
    {live.map(g => <div key={g.id} className="perm-row"><span>{GRANT_SCOPE_LABEL[g.scope]}{g.host ? ` · first for ${g.host}` : ''} · used {g.uses}×{g.lastUsedAt ? `, last ${new Date(g.lastUsedAt).toLocaleTimeString()}` : ''}</span><button type="button" className="btn ghost sm" disabled={busy} onClick={() => void act(() => managedApi.revokeGrant(g.id))}><Trash2 size={11} /> Revoke</button></div>)}
    {effectiveNetwork(session.config) === 'ask' ? <div className="perm-row add"><span className="faint">Allow without being asked:</span>
      {teamContext?.taskId ? <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void act(() => managedApi.grantNetwork(session.id, { scope: 'task', teamId: teamContext.teamId, taskId: teamContext.taskId }))}>for its task</button> : null}
      {teamContext?.runId ? <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void act(() => managedApi.grantNetwork(session.id, { scope: 'run', teamId: teamContext.teamId, runId: teamContext.runId }))}>for this Team Run</button> : null}
      <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void act(() => managedApi.grantNetwork(session.id, { scope: 'agent' }))}>for this agent (saved)</button></div> : null}
    {net?.audit.length ? <details className="perm-audit"><summary>Audit ({net.audit.length})</summary><ul>{net.audit.slice(-12).reverse().map((a, i) => <li key={i}><span className="faint">{new Date(a.at).toLocaleString()}</span> {a.kind}: {a.detail}</li>)}</ul></details> : null}
    {error ? <p className="err">{error}</p> : null}
  </div>;
}

/** A live agent's permissions: the editor, the change applied before its next turn (a widening confirmed first), what the
 * runtime confirmed, and its network grants. */
export function PermissionsPanel({ session, events, onDone, teamContext, allowCoordinate }: { session: ManagedSession; events?: readonly ManagedEvent[]; onDone?: () => void; teamContext?: { teamId: string; taskId?: string; runId?: string }; allowCoordinate?: boolean }) {
  const [draft, setDraft] = useState(() => draftOf(session.provider, session.config, true)), [busy, setBusy] = useState(false), [issue, setIssue] = useState('');
  useEffect(() => { setDraft(draftOf(session.provider, session.config, true)); }, [session.id, session.configVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const next = configFrom(session.provider, session.config, draft);
  const wider = widens(session.provider, session.config, next);
  const preview = stampedFrom(session.provider, session.config, draft);
  const same = draftUnchanged(session.provider, session.config, draft);
  // the attachment folders it reads (2026-11-07) show beside its approved locations, so the editor tells the truth
  const summary = describeAccess({ provider: session.provider, config: preview, cwd: session.cwd, ...(session.attachmentRoots?.length ? { attachmentRoots: session.attachmentRoots } : {}) });
  const apply = async (doc: Document) => {
    setBusy(true); setIssue('');
    try {
      if (wider.length) { const a = await useApp.getState().ask({ title: `Let "${session.title}" ${wider.join(', ')}?`, message: `${summary.label}: ${summary.enforcement}. Network: ${summary.networkDetail}. Approvals: ${summary.approvalsDetail}. It applies from its next reply. A reply already running keeps its current permissions.`, confirmLabel: 'Apply', doc }); if (!a.ok) return; }
      await managedApi.configure(session.id, session.configVersion, next, wider.length > 0);
      onDone?.();
    } catch (e) { setIssue((e as Error).message); } finally { setBusy(false); }
  };
  return <div className="perm-panel" onClick={e => e.stopPropagation()}>
    <PermissionsEditor provider={session.provider} storageNotice={session.provider === 'opencode' ? events?.slice().reverse().find(e => e.kind === 'diagnostic' && e.sourceId === 'opencode-storage')?.text : undefined} value={draft} onChange={setDraft} allowCoordinate={allowCoordinate || roleOf(session.config) === 'coordinate'} />
    <details className="perm-effective" open><summary>Effective permissions</summary><AccessDetails summary={summary} /><RuntimeConfirmed session={session} /></details>
    <NetworkGrants session={session} teamContext={teamContext} />
    <div className="managed-actions"><button type="button" className="btn sm primary" disabled={busy || same} onClick={e => void apply(e.currentTarget.ownerDocument)}>Apply from its next reply</button>{onDone ? <button type="button" className="btn ghost sm" onClick={onDone}>Close</button> : null}</div>
    {issue ? <div className="err" role="alert">{issue}</div> : null}
  </div>;
}
