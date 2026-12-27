import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CREW, type McpReadiness, type ReadinessRequirement, type RemoteAgentReadiness } from '../../shared/platform.js';

/** The owner's two remote assistants as his crew names them (shared/platform.ts CREW), never written into a sentence here. */
const crewMember = (callsign: string) => CREW.find((c) => c.callsign === callsign);
const AURA = crewMember('aura'), NOVA = crewMember('nova');
const A = AURA?.name ?? 'the ChatGPT assistant', N = NOVA?.name ?? 'the Grok Bot assistant';

/**
 * Remote MCP readiness for Aura (hosted ChatGPT) and Nova (Grok Bot): what stands between them and the gateway
 * (docs/AGENTIC-OS-MCP-REMOTE-READINESS.md). The model is built from code facts plus `McpEvidence`, and
 * `readMcpEvidence` is the only part that touches a file (2026-11-05, wave 5 P6: the fixed "not-connected" report had
 * gone stale once both listeners existed). It reads exactly two kinds of file in the gateway's private folder:
 * `remote.json` (which listeners are configured, their port and sign-in kind; host names are dropped) and the gateway's
 * log, `gateway.previous.log` then `gateway.log` (which listeners the latest run started, and each agent's newest call).
 * Never the key registry (`clients.json`), a token file or a JWKS file, and it opens no port and contacts no provider.
 * 'done' is what the gateway's source and tests prove, or what those two files show; whatever widens network exposure,
 * creates a tunnel or an OAuth client, or issues a credential waits for the owner as a numbered owner step until the files
 * show it taken; the rest is engineering, 'open'.
 */

/** The gateway's tools as server/mcp-gateway/contracts.ts names them. Kept here, not imported, so this never loads the gateway; a test keeps them equal. */
export const GATEWAY_TOOLS = ['get_system_status', 'list_agents', 'get_agent_status', 'list_teams', 'list_active_tasks', 'get_task_status', 'get_usage_summary', 'get_recent_activity', 'list_conversations', 'read_messages', 'read_managed_messages', 'vault_search', 'vault_read', 'vault_list', 'issues_read'] as const;

/** The gateway's default local endpoint (server/mcp-gateway/index.ts, server.ts): loopback, for local clients only. */
export const GATEWAY_ENDPOINT = 'http://127.0.0.1:4875/mcp';

/** Channel-aware local gateway endpoint (WP-2.5 I12: v2 defaults to 4925, v1 stays 4875). */
export function gatewayEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  const isV2 = env.LATTICE_INSTALL_CHANNEL?.trim().toLowerCase() === 'v2';
  const fallback = isV2 ? 4925 : 4875;
  const parsed = Number(env.AOS_MCP_PORT ?? fallback);
  const port = Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535 ? parsed : fallback;
  return `http://127.0.0.1:${port}/mcp`;
}

/** When the providers' documentation behind this model was read. Their products change; read them again before acting. */
export const DOCS_CHECKED = '2026-10-24';

/** The design this model summarizes, for a panel to link to. */
export const READINESS_DOC = 'docs/AGENTIC-OS-MCP-REMOTE-READINESS.md';

/** The owner’s setup steps, numbered and worded as in section 8 of the readiness doc. Each needs-owner-approval item names one. */
export const OWNER_STEPS = [
  { step: 1, label: 'Approve the remote phase' },
  { step: 2, label: 'Check each provider allows a custom MCP server' },
  { step: 3, label: 'Create the OAuth authorization server and clients' },
  { step: 4, label: 'Create the OpenAI Secure MCP Tunnel' },
  { step: 5, label: `Register ${A} and start its listener and tunnel-client` },
  { step: 6, label: 'Create the ChatGPT plugin' },
  { step: 7, label: `Create the HTTPS ingress for ${N}` },
  { step: 8, label: `Issue the ${N} credential and add the connector` },
  { step: 9, label: 'Keep the Grok Bot paths into this PC closed' },
  { step: 10, label: 'Run the live acceptance and revocation drill' },
] as const;

type OwnerStep = (typeof OWNER_STEPS)[number]['step'];

type Callsign = RemoteAgentReadiness['callsign'];

/** What the gateway's own files show, as `readMcpEvidence` reads them. `NO_EVIDENCE` is a folder with neither file. */
export interface McpEvidence {
  /** remote.json, when it parsed: the switch and each listener's id, port and sign-in kind. */
  remote?: { enabled: boolean; listeners: Array<{ id: string; port: number; auth: 'bearer' | 'oauth' }> };
  /** Whether a gateway log was read at all. */
  log: boolean;
  /** Listener ids the log's latest run started, and those it refused. */
  started: string[];
  refused: string[];
  /** Per listener id: its own newest call (the line's client id is the listener's id) and whether any was answered OK. */
  calls: Record<string, { at: string; action: string; outcome: string; ok: boolean }>;
}

export const NO_EVIDENCE: McpEvidence = Object.freeze({ log: false, started: [], refused: [], calls: {} }) as McpEvidence;

/** The gateway's private folder: beside the remote configuration or registry the service was told of, else its usual place. */
export function defaultMcpDir(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.AOS_MCP_REMOTE_FILE || env.AOS_MCP_CLIENTS_FILE;
  if (named && path.isAbsolute(named)) return path.dirname(named);
  if (env.AOS_GATEWAY_DIR && path.isAbsolute(env.AOS_GATEWAY_DIR)) return path.resolve(env.AOS_GATEWAY_DIR);
  if (env.LATTICE_INSTALL_CHANNEL?.trim().toLowerCase() === 'v2') {
    const home = (process.platform === 'win32' && env.USERPROFILE && path.isAbsolute(env.USERPROFILE)) ? env.USERPROFILE : os.homedir();
    return path.join(home, '.agentic-os', 'release', 'mcp');
  }
  return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Agentic OS MCP');
}

/** The files this module may open, by name. Anything else in the folder (the registry, tokens, keys) is never read. */
export const EVIDENCE_FILES = ['remote.json', 'gateway.previous.log', 'gateway.log'] as const;

const LOG_TAIL = 1024 * 1024;
const START_LINE = /^Agentic OS read-only MCP listening at /;
const LISTENER_LINE = /^Remote listener ([a-z][a-z0-9-]{0,31}) (listening at|refused)/;
const LISTENER_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** A file's text, or its last `max` bytes from a line start; undefined when it is missing or not a file. */
function readTail(file: string, max: number): string | undefined {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return undefined;
    if (st.size <= max) return fs.readFileSync(file, 'utf8');
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(max);
      const n = fs.readSync(fd, buf, 0, max, st.size - max);
      return buf.subarray(0, n).toString('utf8').replace(/^[^\n]*\n/, '');
    } finally { fs.closeSync(fd); }
  } catch { return undefined; }
}

function parseRemote(text: string | undefined): McpEvidence['remote'] {
  if (!text) return undefined;
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || typeof v.enabled !== 'boolean' || !Array.isArray(v.listeners)) return undefined;
    const listeners = (v.listeners as any[]).flatMap((l) => (typeof l?.id === 'string' && LISTENER_ID.test(l.id) && Number.isInteger(l.port) && (l.auth?.kind === 'bearer' || l.auth?.kind === 'oauth') ? [{ id: l.id as string, port: l.port as number, auth: l.auth.kind as 'bearer' | 'oauth' }] : []));
    return { enabled: v.enabled, listeners };
  } catch { return undefined; }
}

/** Folds log lines (oldest first) into the evidence: the latest run's listener lines, and each listener's own calls. */
export function parseGatewayLog(text: string, into: McpEvidence): void {
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('{')) {
      try {
        const e = JSON.parse(line);
        const id = typeof e?.listener === 'string' && LISTENER_ID.test(e.listener) ? e.listener as string : undefined;
        // only the agent's own calls: an unauthenticated knock on its listener carries no client id
        if (!id || e.clientId !== id || typeof e.at !== 'string' || Number.isNaN(Date.parse(e.at))) continue;
        const prev = into.calls[id];
        const outcome = String(e.outcome ?? '').slice(0, 40), action = String(e.action ?? '').slice(0, 60);
        const ok = (prev?.ok ?? false) || outcome === 'OK';
        if (!prev || Date.parse(e.at) >= Date.parse(prev.at)) into.calls[id] = { at: new Date(e.at).toISOString(), action, outcome, ok };
        else prev.ok = ok;
      } catch { /* not an audit line */ }
      continue;
    }
    if (START_LINE.test(line)) { into.started = []; into.refused = []; continue; }
    const m = LISTENER_LINE.exec(line);
    if (m) (m[2] === 'refused' ? into.refused : into.started).push(m[1]!);
  }
}

/** Reads remote.json and the gateway log in `dir`, and nothing else there. A missing or unreadable file is no evidence. */
export function readMcpEvidence(dir: string = defaultMcpDir()): McpEvidence {
  const ev: McpEvidence = { log: false, started: [], refused: [], calls: {} };
  ev.remote = parseRemote(readTail(path.join(dir, 'remote.json'), 64 * 1024));
  // the previous run first, so the current run's start line resets the started list and its calls are the newer
  for (const name of ['gateway.previous.log', 'gateway.log'] as const) {
    const text = readTail(path.join(dir, name), LOG_TAIL);
    if (text === undefined) continue;
    ev.log = true;
    parseGatewayLog(text, ev);
  }
  return ev;
}

const day = (iso: string) => iso.slice(0, 10);
type Item = Omit<ReadinessRequirement, 'id'> & { key: string };

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const done = (key: string, label: string, detail: string): Item => ({ key, label, status: 'done', detail });
const open = (key: string, label: string, detail: string): Item => ({ key, label, status: 'open', detail });
// The step number is composed here, so an approval item cannot be written without naming the owner’s step.
const owner = (key: string, label: string, step: OwnerStep, detail: string): Item => ({ key, label, status: 'needs-owner-approval', detail: `Owner step ${step}: ${detail}` });

/** What both agents get from the gateway as it stands. A done item names the gateway files that prove it. */
const gatewayDone = (): Item[] => [
  done('read-only-tools', 'Read-only tool surface', 'Eight read tools marked readOnlyHint; no write, send, exec or URL tools, and unknown names are refused (contracts.ts, server.ts; tested).'),
  done('scoped-credentials', 'Dedicated, scoped credentials', 'One hashed bearer per client, scoped to named tools, expiring and revocable, re-read on every check (security.ts, clients.ts; tested).'),
  done('fixed-backend', 'Fixed loopback backend', 'Only allowlisted GET routes on a fixed 127.0.0.1 backend; callers cannot name a URL and redirects are refused (backend.ts; tested).'),
  done('untrusted-text', 'Backend text kept as data', 'Results are marked untrusted_backend_data; labels are redacted and clipped and outputs pass strict schemas (tools.ts; tested).'),
  done('local-bounds', 'Size, rate and audit bounds', '16 KiB requests, 64 KiB results, 60 calls a minute and 2 at once per client; audit lines hold no token (server.ts, security.ts; tested).'),
];

/** Engineering both remote paths need before any owner step that opens a path (remote mode built 2026-10-25). */
const gatewayOpen = (): Item[] => [
  done('remote-profile', 'Remote listener profiles', 'A loopback listener per agent behind its exact public Host, own credentials and limits, off unless configured (remote.ts, server.ts; tested).'),
  open('edge-and-audit', 'Kept audit', 'Per-listener limits and an off switch exist; each line goes to stderr with its listener id, which the launch keeps as gateway.log. Still open: rotation.'),
  done('standin-tests', 'Stand-in tests', 'Stand-in keys and hosts: token rejection, revocation, cut-off, listener binding, Host and off switch (remote.ts, oauth.ts; tested).'),
];

const aura = (who: string): Item[] => [
  owner('approval', `${capital(who)}’s go-ahead for ${A}`, 1, `approve remote access for ${A}, its tools and expiry, and the AGENTS.md rule 6 exception it needs.`),
  owner('entitlement', 'ChatGPT allows a custom MCP server', 2, `check that Plugins offers Add custom MCP server on the plan or workspace ${A} uses. Unverified here.`),
  ...gatewayDone(),
  done('oauth-resource', 'OAuth 2.1 resource server', 'Pinned-key token checks of issuer, audience, lifetime, client and scope, the metadata route and a 401 naming it; keys are pinned (oauth.ts, server.ts; tested).'),
  open('tool-schemes', 'Per-tool OAuth schemes', 'Each tool’s oauth2 scope is advertised (server.ts); still open: the account-linking hint on runtime auth errors.'),
  ...gatewayOpen(),
  open('tunnel-headers', 'Tunnel request shape measured', `Measure what tunnel-client sends (Host, forwarded headers) on a stand-in before the ${A} listener admits it.`),
  owner('authorization-server', 'Authorization server and client', 3, 'create the OAuth tenant and the ChatGPT client: PKCE S256, audience bound to the gateway, short-lived tokens.'),
  owner('platform-tunnel', 'OpenAI Secure MCP Tunnel', 4, `create the tunnel in Platform settings, link it to ${A}’s workspace and make its runtime key.`),
  owner('principal', `${A}’s own principal`, 5, `register the aura principal with its tool scopes and expiry. Never shared with ${N} or a local client.`),
  owner('tunnel-client', 'tunnel-client on this PC', 5, `run tunnel-client toward the ${A} listener only. It dials out, yet it makes the gateway reachable from OpenAI.`),
  owner('plugin', 'ChatGPT plugin', 6, 'Add custom MCP server with Tunnel and OAuth, Create as a plugin, link the account and review the tools.'),
  owner('live-acceptance', 'Live acceptance and revocation drill', 10, `real calls, a refused tool, revocation and a stopped tunnel, with ${who} present.`),
];

const nova = (who: string): Item[] => [
  owner('approval', `${capital(who)}’s go-ahead for ${N}`, 1, `approve remote access for ${N}, its tools and expiry, and the AGENTS.md rule 6 exception it needs.`),
  owner('entitlement', 'Grok Bot allows a custom MCP server', 2, 'check that the Bot’s Setup offers a Remote HTTPS plugin on your plan. Unverified here.'),
  ...gatewayDone(),
  done('listener-key', `A key bound to ${N}’s listener`, `A credential issued for the nova listener authenticates only there, never on the local or ${A} listener (security.ts, clients.ts; tested).`),
  open('auth-mode', 'Header or OAuth confirmed', 'Grok Bot’s docs do not say whether a Remote HTTPS server can carry a fixed Authorization header, or its transport. Confirm first.'),
  ...gatewayOpen(),
  open('ingress-trust', 'Ingress request shape measured', `Measure the ingress connector’s Host and forwarded headers on a stand-in; admit only those, only on ${N}’s listener.`),
  open('source-limit', 'Caller address restriction', 'Grok Bot does not publish the addresses its MCP calls come from, so the ingress cannot restrict callers by address yet.'),
  owner('public-ingress', 'Public HTTPS ingress', 7, `Grok Bot calls MCP from the hosted Grok Bot service, which cannot reach loopback. Route only /mcp to ${N}’s listener.`),
  owner('principal', `${N}’s own credential`, 8, 'issue the nova credential, scoped and expiring, into Grok Bot’s secret store only, never a Command server.'),
  owner('connector', 'Grok Bot Remote HTTPS connector', 8, 'add it in the Bot’s Setup under Plugins, on a personal Bot, and review the tools it discovers.'),
  owner('local-paths', 'Grok Bot paths into this PC', 9, 'keep Route traffic through this computer off and local commands on Never allow.'),
  owner('live-acceptance', 'Live acceptance and revocation drill', 10, `real calls, a refused tool, rotation, revocation and a stopped ingress, with ${who} present.`),
];

/**
 * The steps the files show taken (2026-11-05). An enabled listener in remote.json means its go-ahead was given; a call of
 * the agent's own that the gateway answered OK means the provider allowed the server and the sign-in, path and connector
 * set up for it work. The forwarded headers, the caller restriction, the local-command setting and the acceptance drill
 * are not shown by either file, so they stay as they were.
 */
const TAKEN: Record<Callsign, { listener: string[]; called: string[] }> = {
  aura: { listener: ['approval'], called: ['entitlement', 'authorization-server', 'platform-tunnel', 'principal', 'tunnel-client', 'plugin'] },
  nova: { listener: ['approval'], called: ['entitlement', 'auth-mode', 'public-ingress', 'principal', 'connector'] },
};

function agent(callsign: Callsign, name: string, platform: string, transport: string, items: Item[], ev: McpEvidence): RemoteAgentReadiness {
  const configured = ev.remote?.enabled ? ev.remote.listeners.find((l) => l.id === callsign) : undefined;
  const call = ev.calls[callsign];
  const called = !!configured && !!call?.ok;
  const taken = new Map<string, string>();
  if (configured) for (const key of TAKEN[callsign].listener) taken.set(key, `Taken: ${name}’s listener is configured and on in remote.json (port ${configured.port}).`);
  if (called) for (const key of TAKEN[callsign].called) taken.set(key, `Shown by ${name}’s own call through its listener, answered OK (gateway log, newest ${day(call.at)}).`);
  const requirements = items.map(({ key, ...item }) => {
    const detail = taken.get(key);
    return { id: `${callsign}.${key}`, ...item, ...(detail ? { status: 'done' as const, detail } : {}) };
  });
  return {
    callsign, name, platform,
    state: called ? 'called' : configured ? 'listener-ready' : 'not-connected',
    ...(configured ? { listener: { port: configured.port, auth: configured.auth, ...(ev.log ? { started: ev.started.includes(callsign) } : {}) } } : {}),
    ...(call ? { lastCall: { at: call.at, action: call.action, outcome: call.outcome } } : {}),
    transport, requirements,
  };
}

function remoteLine(ev: McpEvidence): McpReadiness['remote'] {
  const r = ev.remote;
  if (!r) return { enabled: false, detail: 'The gateway has no remote settings, so no remote agent can connect. Only this PC can reach the gateway.' };
  if (!r.enabled) return { enabled: false, detail: 'The gateway’s remote settings turn every remote connection off. Only this PC can reach the gateway.' };
  const n = r.listeners.length;
  return { enabled: true, detail: `The gateway’s remote settings turn ${n === 1 ? 'one remote connection' : `${n} remote connections`} on, each reached only through the connector set up for it. This comes from the settings file. The connections themselves aren’t checked.` };
}

/** Built fresh on each call, so a caller changing its copy changes nothing else. */
export function mcpReadiness(opts: { now?: () => number; agents?: boolean; owner?: string | null; evidence?: McpEvidence; env?: NodeJS.ProcessEnv } = {}): McpReadiness {
  const now = opts.now ?? Date.now;
  // the crew is the owner's own: with "remoteAgents" off nothing here names a member, in the lists or in the words around them
  const crew = opts.agents !== false;
  // and its gateway folder is the owner's crew setup: with "remoteAgents" off (a shared install, a test app) it is not read
  const ev = opts.evidence ?? (crew ? readMcpEvidence(defaultMcpDir(opts.env)) : NO_EVIDENCE);
  const who = opts.owner ?? 'the owner';
  return {
    checkedAt: new Date(now()).toISOString(),
    gateway: {
      kind: 'separate-process',
      endpoint: gatewayEndpoint(opts.env),
      tools: [...GATEWAY_TOOLS],
      state: 'not-probed',
      // who built the gateway and who reviewed it, by the crew's own names (shared/platform.ts), shown only with the crew
      ...(crew ? { owner: ((b, r) => `${b?.name} (${b?.platform}), reviewed by ${r?.name}`)(crewMember('odyssey'), crewMember('orion')) } : {}),
      detail: `For assistants on this PC only, each with its own key and limits. ${capital(who)} starts it. Lattice Aspect never does.`,
    },
    remote: remoteLine(ev),
    agents: !crew ? [] : [
      // Read after "Would connect by" in the panel.
      agent('aura', A, AURA?.platform ?? 'ChatGPT', 'Streamable HTTP (or SSE) over OpenAI’s Secure MCP Tunnel or an HTTPS URL, with OAuth 2.1 and PKCE; no static keys', aura(who), ev),
      agent('nova', N, NOVA?.platform ?? 'Grok Bot', 'a Remote HTTPS connector called from the hosted Grok Bot service, with the Bot’s own credential or each caller’s OAuth sign-in', nova(who), ev),
    ],
    notes: [
      'Read from the gateway’s remote.json and its log only, never its key registry; nothing here probes the gateway, opens a port or contacts a provider.',
      ...(crew ? [
        `Provider facts come from their documentation as read on ${DOCS_CHECKED}; none was tried with a real account.`,
        `OpenAI’s tunnel serves OpenAI products only, so ${N} needs its own HTTPS ingress.`,
        'Grok Bot’s documentation places its computers and its MCP calls in the provider’s cloud.',
      ] : []),
      'Never MCP credentials: iPad device cookies, the per-boot approval token or Tailscale identity headers.',
      ...(crew ? [`Owner steps are numbered as in ${READINESS_DOC}, section 8.`] : []),
    ],
  };
}
