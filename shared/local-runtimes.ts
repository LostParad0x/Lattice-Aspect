import type { Backend, ManagedConfig, RuntimeModel } from './unified.js';
import type { AccessAvailability, AccessMode, AccessSummary, Approvals, NetworkMode, PermissionOptions } from './access.js';
import type { LocalUsageState } from './platform.js';

/**
 * The two sub-runtimes of Local (WP11b, 2026-11-04, docs/LOCAL-MODELS.md). The owner uses either depending on the task, so both
 * are first-class under one provider, `local`, chosen per agent in New agent:
 *  - Strata (the default, and every Local agent made before this field): Agentic OS's own adapter on the owner’s Strata server,
 *    every tool call run by Agentic OS (server/agents/managed/local.ts), Project Restricted until 2026-11-11 and since then
 *    also Standard Local, where it has Agentic OS's command tool in a role that writes (shared/strata-tools.ts).
 *  - Hermes: the full Hermes Agent through `hermes acp` (the Agent Client Protocol over stdio), its own tools, memory and
 *    skills (server/agents/managed/hermes.ts). It runs as the owner and Agentic OS cannot confine it, so it is Standard Local
 *    only, and Agentic OS answers only the permission requests Hermes chooses to send: edits in Hermes' Default mode, and
 *    commands only when the owner’s own Hermes approvals setting asks (it is off on his PC, so they run without asking).
 * A stored configuration says which one it is two ways that must agree: `localRuntime` and the model prefix. Hermes is
 * Standard Local only; Strata is Project Restricted unless `access` is "standard" (2026-11-11).
 * Every default below is an agent experiment (docs/DECISIONS.md, 2026-11-04) until the owner has run a first real Hermes turn.
 */
export type LocalRuntime = 'strata' | 'hermes';
/** A Local endpoint's id (local.endpoints[].id, server/local/endpoints.ts): lower-case letters, digits and dashes, starting
 * with a letter or digit, at most 40. The catalog's linked engines name one by the same rule (cockpit plan C6). */
export const LOCAL_ENDPOINT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const LOCAL_RUNTIMES: readonly LocalRuntime[] = ['strata', 'hermes'];
export const LOCAL_RUNTIME_LABEL: Record<LocalRuntime, string> = { strata: 'Strata', hermes: 'Hermes' };
/** Model ids: "strata:<id>" (the server's own) and "hermes:default" or "hermes:<Hermes' picker id>". */
export const STRATA_MODEL_PREFIX = 'strata:';
export const HERMES_MODEL_PREFIX = 'hermes:';
export const HERMES_DEFAULT_MODEL = 'hermes:default';

/** Absent is Strata: every Local agent made before 2026-11-04 (WP11b) runs exactly as it did. */
export const localRuntimeOf = (config: Partial<Pick<ManagedConfig, 'localRuntime'>> | undefined): LocalRuntime => (config?.localRuntime === 'hermes' ? 'hermes' : 'strata');
/** New and existing agents use the same list. A Local conversation keeps its original runtime. */
export const modelsForAgent = (models: RuntimeModel[], provider: Backend, runtime: LocalRuntime): RuntimeModel[] =>
  provider === 'local' ? models.filter(m => localRuntimeOfModel(m.id) === runtime) : models;
/** The mode a sub-runtime starts in (Strata may also be Standard Local since 2026-11-11: shared/access.ts effectiveAccess). */
export const localRuntimeAccess = (r: LocalRuntime): AccessMode => (r === 'hermes' ? 'standard' : 'restricted');
export const localRuntimeOfModel = (model: string): LocalRuntime | undefined => (model.startsWith(HERMES_MODEL_PREFIX) ? 'hermes' : model.startsWith(STRATA_MODEL_PREFIX) ? 'strata' : undefined);

const PRIVATE_V4 = [/^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^127\./];
/**
 * A model server address Hermes may call (the owner, 2026-11-04): this PC
 * (loopback) or a private address on his own LAN (10/8, 172.16/12, 192.168/16), plain http or https, never a public host.
 * Agentic OS itself never calls it; the setting is what the permissions and the usage row disclose.
 */
export function privateModelUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 200) return undefined;
  let u: URL; try { u = new URL(value.trim()); } catch { return undefined; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:' || u.username || u.password) return undefined;
  const host = u.hostname.toLowerCase();
  if (host !== 'localhost' && host !== '[::1]' && !PRIVATE_V4.some(r => r.test(host)) || !/^[a-z0-9.[\]:-]+$/.test(host)) return undefined;
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

const HERMES = 'Hermes';
/**
 * Local · Hermes and the owner's MCP servers (the owner, 2026-11-11). Agentic OS hands Hermes the servers its
 * permissions name, read and act, from the servers Connections lists (the owner's Claude, Codex and Gemini configurations),
 * through ACP session/new and session/load, in the transports Hermes's initialize answer declares (stdio always). These say
 * what it cannot do, in the same words in Permissions, Connections and the refusals.
 */
// the limit is Agentic OS's, not Hermes's (review of 2026-11-11): it hands the server to Hermes directly, so it sees one of
// the server's tool calls only when Hermes asks
export const HERMES_MCP_READ = `${HERMES} gets the server directly, so the app only sees a tool call when ${HERMES} asks. It can't refuse the tools you didn't mark as reading, so it can't limit ${HERMES} to reading. Choose Read and act or Off.`;
/** The one line about Hermes's own servers (its own configuration's), said beside every control that names a server for it. */
export const HERMES_OWN_MCP = `${HERMES} also loads the MCP servers in its own Hermes settings. The app can't turn those off.`;
/** What only a real Hermes turn can show. */
export const HERMES_MCP_UNCONFIRMED = `No real reply has confirmed yet that ${HERMES} starts the servers it's given this way.`;
/**
 * How Off reaches a conversation Hermes resumes (review of 2026-11-11): Hermes keeps the servers a conversation was handed
 * when a later turn resumes it with an empty list, and takes exactly the list it is sent otherwise (its own code). So once
 * one of the owner's servers was handed to a conversation, each later turn of it is handed at least the tool bridge.
 */
export const HERMES_MCP_RESUME = `When a later reply continues a conversation and sends an empty server list, ${HERMES} keeps the servers it had. Otherwise it takes exactly the list it's sent. So once one of your servers was given to a conversation, every later reply in it gets at least the app's tool bridge. A server you take away should then be dropped, but a real ${HERMES} reply hasn't confirmed that yet.`;
/** Why a resumed turn is not started when the tool bridge cannot be handed to take the servers' place (same review). */
export const HERMES_MCP_KEPT = `When this conversation continues with an empty server list, ${HERMES} keeps the servers an earlier reply had. The app can't give it the tool bridge this time to replace them, so the reply wasn't started: ${HERMES} could still have a server you've taken away. Start a new ${HERMES} agent with these permissions to go on without it.`;
/** Why a configuration cannot run on Local · Hermes (undefined: it can). Checked before anything is sent. */
export function hermesConfigProblem(config: Partial<ManagedConfig>): string | undefined {
  if ((config.access ?? 'standard') !== 'standard') return `${HERMES} runs as you and the app can't keep it inside its folder, so Local · Hermes only runs in Standard Local.`;
  if (config.role && !['review', 'edit'].includes(config.role)) return `${HERMES} can review or edit here. Testing and coordinating aren't offered for it.`;
  if ((config.network ?? 'off') !== 'on') return `The app can't keep ${HERMES}'s tools or its model calls offline, so its network can only be shown as On.`;
  // Within scope and Trusted (2026-11-10) are answered by Agentic OS itself; Hermes stays in its Default mode
  // Trusted in any role (2026-11-10, the owner: "Why do we keep limiting Codex?!"), with every tool since 2026-11-12: a Trusted
  // reviewer's edits are answered as its Edit role's are; below Trusted a reviewer's edits are refused by Agentic OS
  // approved locations (2026-11-20; refused until then): its requests in them are answered as inside its folder
  // the owner's MCP servers (the owner, 2026-11-11): named in mcp, read and act, and handed through ACP
  // session/new; Read cannot be held, since Agentic OS sees one of Hermes's tool calls only when Hermes chooses to ask
  if (config.mcpRead?.length) return HERMES_MCP_READ;
  if (config.tools?.length || config.grants?.length) return `${HERMES} uses its own tools. The app adds none.`;
  if (config.domains?.length) return `The app can't limit ${HERMES} to certain websites.`;
  const model = config.model ?? '';
  if (!model.startsWith(HERMES_MODEL_PREFIX) || !/^[!-~]{1,300}$/.test(model.slice(HERMES_MODEL_PREFIX.length))) return 'Choose one of the models Hermes lists (they read "Hermes · …").';
  return undefined;
}

const choice = <T>(value: T, available: boolean, note: string, reason?: string) => ({ value, available, note, ...(available || !reason ? {} : { reason }) });

/** The permission editor's choices for Local · Hermes: only what Hermes itself enforces, said plainly. */
export function hermesPermissionOptions(access: AccessMode, availability?: AccessAvailability): PermissionOptions {
  const usable = access === 'standard' && availability?.available !== false;
  const why = access !== 'standard' ? `${HERMES} can't be kept inside its folder, so Local · Hermes only runs in Standard Local.` : availability?.reason;
  const unconfined = `${HERMES} runs as you, so the app can't keep its tools or its model calls offline.`;
  return {
    network: [
      choice<NetworkMode>('off', false, '', unconfined),
      choice<NetworkMode>('ask', false, '', `${HERMES} has no way to ask the app before it goes online.`),
      choice<NetworkMode>('on', usable, 'Nothing limits it: Hermes calls its model server (on this PC or another PC on your home network) and uses its own web tools as its settings allow.', why),
    ],
    domains: { available: false, note: `The app can't limit ${HERMES} to certain websites.` },
    approvals: [
      choice<Approvals>('ask', usable, 'Every edit Hermes asks about (its Default mode) goes to your Requests panel. Its commands ask only when your Hermes approvals setting asks. With that setting off, as on this PC, they run without asking.', why),
      choice<Approvals>('scoped', usable, 'The app answers Hermes\' requests itself, and Hermes stays in its Default mode. A read, edit, deletion or move runs without asking when every path Hermes names is inside its folder (a move must say where it goes). Other requests still go to your Requests panel. Anything in your notes folder or the app\'s protected folders is refused. Never Accept Edits, Don\'t Ask or --yolo.', why),
      choice<Approvals>('trusted', usable, 'The app says yes, once each, to every request Hermes sends, so nothing waits for you. Hermes stays in its Default mode and runs as you, with nothing limiting it. An edit, deletion or move in the app\'s protected folders is still refused, and in your notes folder too unless you let your agents change your notes. Then it changes notes there (never .obsidian or files that aren\'t notes), and each change is listed in Memory > Review with an Undo. A request that doesn\'t name its paths still asks. Never --yolo, and never an "always" answer. In any role, Review included, its requests are answered like the Edit role\'s, edits included.', why),
    ],
    locations: { read: usable, write: usable, note: `The app treats ${HERMES}'s requests in these folders like requests in its own folder: reads and searches in any of them, and edits, deletions and moves in writable ones (Within scope).` },
  };
}

/** What the card shows for Local · Hermes (shared/access.ts describe hands these over). mcp: the servers named for it, as
 * the summary labels them (2026-11-11: handed through ACP). */
export function hermesDescribe(write: boolean, approvals: Approvals = 'ask', mcp: string[] = []): Pick<AccessSummary, 'reads' | 'network' | 'tools' | 'enforcement' | 'limits'> {
  const answered = approvals === 'trusted' ? 'the app says yes, once each, to every request it sends (Trusted), except one that doesn\'t name its paths' : approvals === 'scoped' ? 'the app says yes, once each, to a read, edit, deletion or move when every path it names is inside its folder (Within scope), and other requests wait for you in the Requests panel' : 'each edit it asks about waits for you in the Requests panel';
  return {
    reads: 'account', network: 'on',
    tools: `Hermes' own tools (files, terminal, web, memory and skills, as its settings turn them on)${write ? '' : '. Edits it asks about are refused (Review)'}. ${mcp.length ? `The MCP server${mcp.length > 1 ? 's' : ''} ${mcp.join(', ')}, given by the app, beside those in its own Hermes settings` : 'The MCP servers in its own Hermes settings, and none of yours from the app'}`,
    enforcement: `Hermes' Default mode: ${answered}${write ? '' : '. In Review, every request except reading is refused'}. Whatever its approvals, the app refuses any request that names a path in your notes folder or its protected folders, except a note under Trusted while you let your agents change your notes. Never --yolo, Accept Edits or Don't Ask, and only one-time answers (never "always").`,
    limits: ['Nothing limits it: Hermes runs as you, and its terminal can read, write and go online anywhere your account can.', 'When it\'s Trusted and runs its own commands (in any role), the requests the app answers for Hermes can also name project settings folders such as .git and .claude. Otherwise those are refused. At every level, the credential folders in your home folder, files that look like credentials and the app\'s own folders are refused.', 'Its commands ask only when your Hermes approvals setting asks (off on this PC). The app can only answer the requests Hermes sends, so a command it runs without asking isn\'t kept out of your notes folder or the protected folders.', ...(approvals === 'scoped' ? ['Within scope relies on the paths Hermes names with each request. One that names none, or a move that doesn\'t say where it goes, waits for you.'] : []), 'The reply runs in your Hermes gateway. If the app stops watching it, the reply may keep running there.', ...(mcp.length ? [`The MCP servers named for it go to Hermes when a reply starts, set up as you have them, including their settings and headers (a server that runs as a program always, one reached by a web address only when Hermes says it supports that). Hermes only asks before using one of their tools if it chooses to. ${HERMES_OWN_MCP} ${HERMES_MCP_UNCONFIRMED}`, HERMES_MCP_RESUME] : [HERMES_OWN_MCP]), 'Not tested yet. The first real reply waits for your OK.'],
  };
}
export const HERMES_NETWORK_DETAIL = 'On, with nothing limiting it: Hermes calls its model server and uses its own tools as its settings allow.';
export const hermesApprovalsDetail = (write: boolean, approvals: Approvals = 'ask') => !write ? (approvals === 'trusted' ? 'Edits it asks about are refused (Review). The app says yes, once each, to every other request it sends (Trusted), except one in the app\'s protected folders or your notes folder, or a read or search of a folder that holds one of them (refused). Its commands follow your Hermes approvals setting.' : 'Edits it asks about are refused (Review). Its commands follow your Hermes approvals setting.') : approvals === 'trusted' ? 'The app says yes, once each, to every request Hermes sends, except one in the app\'s protected folders or your notes folder, or a read or search of a folder that holds one of them (refused). While you let your agents change your notes, it changes notes there (never .obsidian or files that aren\'t notes), and each change is listed in Memory > Review with an Undo. A request that doesn\'t name its paths waits for you. Its commands follow your Hermes approvals setting.' : approvals === 'scoped' ? 'The app approves reads, edits, deletions and moves wholly inside its folder, once each. Any other request Hermes sends waits for your approval, and anything in your notes folder or the protected folders is refused. Its commands follow your Hermes approvals setting.' : 'Each edit Hermes asks about waits for your approval. Its commands follow your Hermes approvals setting.';

/** One sub-runtime's state, for the New agent panel's choice (RuntimeCatalog.subRuntimes). */
export interface LocalSubRuntimeState { id: LocalRuntime; label: string; available: boolean; reason?: string }

/**
 * A Local endpoint's server as the app sees it (WP11c, 2026-11-04, docs/LOCAL-MODELS.md §8): not running, starting (with
 * the launcher's last lines), running (with what the server reports), stopping, or failed (with the reason and the
 * launcher's last lines). canStart: a launcher is configured; canStop: a clean stop is configured.
 */
export interface LocalServerState {
  id: string; label: string; host: string;
  state: 'not-running' | 'starting' | 'running' | 'stopping' | 'failed';
  canStart: boolean; canStop: boolean; timeoutSec: number;
  startedAt?: string; elapsedSec?: number; detail?: string; lines?: string[];
  models?: Array<{ id: string; context?: number; loaded: boolean }>; model?: string; loaded?: boolean; context?: number;
  /** What a Strata server's /v1/status adds, when it has one: the last reply's decode speed and VRAM. */
  decodeTokensPerSecond?: number; vramUsedMib?: number; vramTotalMib?: number;
  /** contextTokens: the window its launcher is set up for (local.endpoints[].contextTokens); contextShort: the running
   * server reports a smaller window than that (context is what it reports). */
  contextTokens?: number; contextShort?: boolean;
  /** A launch profile's server (2026-11-23): listed whether or not it runs, started and stopped through the profile's own
   * Start and Stop, and named as the one-press card names it. */
  profile?: true;
}
/** A Local usage row's state now lives on the row (shared/platform.ts CrewUsage.local, 2026-11-06); re-exported here for
 * the client's usage tests, which import it from this file. */
export type { LocalUsageState };
/** A usage row that may be a Local one. CrewUsage and ConnectedAgentUsage carry `local` themselves now, so this adds
 * nothing to them; kept for the readers that name it. */
export type WithLocal<T> = T & { local?: LocalUsageState };
/** "262,144 tokens" */
export const tokensLabel = (n: number) => `${n.toLocaleString('en-US')} tokens`;
/** What the app says when a server came up with less than its configured window. */
export const contextShortText = (s: Pick<LocalServerState, 'label' | 'context' | 'contextTokens'>) => `${s.label} is serving a ${tokensLabel(s.context ?? 0)} window, less than the ${tokensLabel(s.contextTokens ?? 0)} it is set up for.`;

/** "Start Strata · Flash Next": the button's words for an endpoint. */
export const startLabel = (s: Pick<LocalServerState, 'label'>) => `Start ${s.label}`;
