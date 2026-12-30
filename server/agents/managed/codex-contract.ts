import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { coded } from '../../lib/http.js';
import { assertProcessScopeOpen, trackProcess } from '../../lib/process-scope.js';
import { endOwnedChild, spawnArgs, type ResolvedBinary } from '../../providers/common.js';
import { runtimeJobs } from './runtime-job.js';

/**
 * What the Codex adapter depends on in Codex's app-server protocol, checked against the schema each selected Codex generates
 * for itself (`codex app-server generate-json-schema --experimental`) in place of a version number (the owner, 2026-11-10). A Codex the app has not seen before runs when it offers all of this.
 *
 * Kept beside the adapter: codex-contract.test.ts reads codex.ts and codex-elicitation.ts and fails when they call a request
 * or handle a message this list does not name, or this list names one they no longer use. That test compares names only;
 * the fields and values under each were listed from those two files by hand (with the fields the second review of
 * 2026-11-11 found missing) and each is present in both real schemas. A field read only for display, or whose absence
 * fails closed, can still be missing from this list; one a safety check compares should not be.
 *
 * Each entry is a dotted path through the message's params or response (properties, followed through $ref, oneOf, anyOf,
 * allOf and array items), and after `=` the values the adapter sends or compares there, each of which the schema must offer.
 * A request's response type is its params type's name with Params replaced by Response, or the one named here when the
 * request takes no params. Generated from codex.ts as of 2026-11-10; present and identical in the 0.160.0 and 0.167.0 schemas.
 */
export interface ContractRequest { params?: readonly string[]; response?: readonly string[]; responseType?: string }
export const CODEX_CONTRACT = {
  requests: {
    initialize: { params: ['clientInfo.name', 'clientInfo.title', 'clientInfo.version', 'capabilities.experimentalApi', 'capabilities.requestAttestation'], response: ['userAgent'] },
    'account/read': { params: ['refreshToken'], response: ['requiresOpenaiAuth', 'account.type=chatgpt|apiKey', 'account.planType'] },
    // takes no params in either schema (the adapter's excludeResetCreditDetails is extra and ignored); read leniently by accountRateLimits
    'account/rateLimits/read': { responseType: 'v2/GetAccountRateLimitsResponse', response: ['rateLimits.primary.usedPercent', 'rateLimits.primary.windowDurationMins', 'rateLimits.primary.resetsAt', 'rateLimits.secondary', 'rateLimits.planType', 'rateLimits.rateLimitReachedType'] },
    'model/list': { params: ['limit', 'cursor'], response: ['data.id', 'data.model', 'data.displayName', 'data.supportedReasoningEfforts.reasoningEffort', 'data.supportedReasoningEfforts.description', 'data.inputModalities', 'nextCursor'] },
    'config/read': { params: ['cwd', 'includeLayers'], response: ['config', 'origins', 'layers'] },
    'configRequirements/read': { responseType: 'v2/ConfigRequirementsReadResponse', response: ['requirements'] },
    'plugin/installed': { params: ['cwds'], response: ['marketplaces.name', 'marketplaces.plugins.id', 'marketplaces.plugins.name', 'marketplaces.plugins.installed', 'marketplaces.plugins.enabled', 'marketplaceLoadErrors'] },
    'skills/list': { params: ['cwds', 'forceReload'], response: ['data.cwd', 'data.skills.name', 'data.skills.enabled', 'data.errors'] },
    'hooks/list': { params: ['cwds'], response: ['data.cwd', 'data.hooks', 'data.errors', 'data.warnings'] },
    'mcpServerStatus/list': { params: ['limit', 'cursor', 'detail=toolsAndAuthOnly', 'threadId'], response: ['data.name', 'data.runtimeStatus=disabled|connected', 'data.tools', 'data.resources', 'data.resourceTemplates', 'data.toolsError', 'nextCursor'] },
    'experimentalFeature/list': { params: ['threadId', 'limit', 'cursor'], response: ['data.name', 'data.enabled', 'data.stage=removed', 'nextCursor'] },
    'app/installed': { params: ['threadId', 'forceRefresh'], response: ['apps', 'apps.callable'] },
    'thread/read': { params: ['threadId', 'includeTurns'], response: ['thread.id', 'thread.status.type=active'] },
    'thread/turns/list': { params: ['threadId', 'limit', 'cursor', 'sortDirection=desc', 'itemsView=summary'], response: ['data.id', 'data.status=completed|failed|interrupted', 'data.items', 'nextCursor'] },
    'thread/items/list': { params: ['threadId', 'limit', 'cursor', 'sortDirection=desc'], response: ['data', 'nextCursor'] },
    'thread/start': { params: ['model', 'modelProvider', 'cwd', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'sandbox=read-only|workspace-write|danger-full-access', 'permissions', 'developerInstructions', 'config', 'dynamicTools'], response: ['thread.id', 'thread.parentThreadId', 'thread.forkedFromId', 'model', 'modelProvider', 'sandbox.type=workspaceWrite|readOnly|dangerFullAccess', 'sandbox.networkAccess', 'sandbox.writableRoots', 'sandbox.excludeTmpdirEnvVar', 'sandbox.excludeSlashTmp', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'activePermissionProfile.id', 'runtimeWorkspaceRoots'] },
    'thread/resume': { params: ['threadId', 'excludeTurns', 'model', 'modelProvider', 'cwd', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'sandbox=read-only|workspace-write|danger-full-access', 'permissions', 'developerInstructions', 'config'], response: ['thread.id', 'model', 'modelProvider', 'sandbox.type=workspaceWrite|readOnly|dangerFullAccess', 'sandbox.networkAccess', 'sandbox.writableRoots', 'sandbox.excludeTmpdirEnvVar', 'sandbox.excludeSlashTmp', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'activePermissionProfile.id', 'runtimeWorkspaceRoots'] },
    'thread/name/set': { params: ['threadId', 'name'] },
    'thread/unsubscribe': { params: ['threadId'] },
    'thread/fork': { params: ['threadId', 'excludeTurns', 'attachToSource', 'threadSource', 'model', 'modelProvider', 'cwd', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'sandbox=read-only|workspace-write|danger-full-access', 'permissions', 'developerInstructions', 'config'], response: ['thread.id', 'thread.ephemeral', 'thread.historyMode=paginated', 'thread.attachedToThreadId', 'thread.forkedFromId', 'thread.parentThreadId', 'model', 'modelProvider', 'sandbox.type=workspaceWrite|readOnly|dangerFullAccess', 'sandbox.networkAccess', 'sandbox.writableRoots', 'sandbox.excludeTmpdirEnvVar', 'sandbox.excludeSlashTmp', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'activePermissionProfile.id', 'runtimeWorkspaceRoots'] },
    'turn/start': { params: ['threadId', 'input.type=text|localImage', 'input.text', 'input.path', 'clientUserMessageId', 'effort'], response: ['turn.id'] },
    'turn/interrupt': { params: ['threadId', 'turnId'] },
  } as Record<string, ContractRequest>,
  /** Notifications the adapter handles; any other is a diagnostic. */
  notifications: {
    // a subagent's thread names its parent (codex.ts records what subagents do in Runtime activity)
    'thread/started': ['thread.id', 'thread.parentThreadId', 'thread.agentNickname', 'thread.agentRole'], 'thread/status/changed': [],
    'turn/started': ['turn.id'], 'turn/completed': ['turn.id', 'turn.status=completed|failed|interrupted', 'turn.error.message'],
    'turn/plan/updated': ['turnId', 'plan', 'explanation'],
    'item/started': ['threadId', 'turnId', 'item.id', 'item.type=agentMessage|userMessage|fileChange|collabAgentToolCall', 'item.command', 'item.tool', 'item.receiverThreadIds'],
    'item/completed': ['threadId', 'turnId', 'item.id', 'item.type=agentMessage|userMessage|fileChange|collabAgentToolCall', 'item.text', 'item.changes.path', 'item.status=failed|declined', 'item.exitCode', 'item.command', 'item.tool', 'item.receiverThreadIds'],
    'item/agentMessage/delta': ['itemId', 'turnId', 'delta'],
    'serverRequest/resolved': ['requestId'], 'account/rateLimits/updated': [], 'thread/tokenUsage/updated': [],
    'model/rerouted': ['fromModel', 'toModel'], error: ['error.message'],
    // shown only, as plain lines (mcp-reach, 2026-11-13): a Codex without them is said in Health, and no turn is refused for
    // them (codexTurnUses leaves SHOWN_ONLY out)
    'mcpServer/startupStatus/updated': ['name', 'status=starting|ready|failed|cancelled', 'error'], warning: ['message'], configWarning: ['summary', 'details'],
  } as Record<string, readonly string[]>,
  /** Requests Codex sends that the adapter answers; any other is refused. */
  serverRequests: {
    'item/commandExecution/requestApproval': { params: ['threadId', 'turnId', 'itemId', 'command', 'reason', 'cwd'], response: ['decision=accept|decline|cancel'] },
    'item/fileChange/requestApproval': { params: ['threadId', 'turnId', 'itemId', 'reason'], response: ['decision=accept|decline|cancel'] },
    'item/permissions/requestApproval': { params: ['threadId', 'turnId', 'itemId', 'permissions', 'reason', 'cwd'], response: ['permissions', 'scope=turn'] },
    'item/tool/requestUserInput': { params: ['threadId', 'turnId', 'itemId', 'questions.id', 'questions.question', 'questions.isSecret', 'questions.options.label'], response: ['answers'] },
    'item/tool/call': { params: ['threadId', 'turnId', 'callId', 'tool', 'namespace', 'arguments'], response: ['contentItems', 'success'] },
    'mcpServer/elicitation/request': { params: ['threadId', 'turnId', 'serverName', 'mode=form|url', 'message', 'requestedSchema', 'url', 'elicitationId', '_meta'], response: ['action=accept|decline|cancel', 'content', '_meta'] },
  } as Record<string, ContractRequest>,
};
/** Notifications the adapter only shows (as plain lines in the turn's activity): nothing a turn decides rests on them. */
export const SHOWN_ONLY: readonly string[] = ['mcpServer/startupStatus/updated', 'warning', 'configWarning'];
/** What a turn uses: every request but the usage read, the trial's requirements read only for the trial, and every message
 * but those it only shows (SHOWN_ONLY). */
const ATTACHED_REQUESTS = ['thread/name/set', 'thread/unsubscribe', 'thread/fork'];
/** Existing threads and one-shot helpers never need to create an attached thread. */
export function codexTurnUses(trial: boolean, attached = !trial): string[] {
  return [...Object.keys(CODEX_CONTRACT.requests).filter(m => m !== 'account/rateLimits/read' && (attached || !ATTACHED_REQUESTS.includes(m)) && (trial || m !== 'configRequirements/read')), ...Object.keys(CODEX_CONTRACT.notifications).filter(m => !SHOWN_ONLY.includes(m)), ...Object.keys(CODEX_CONTRACT.serverRequests)];
}

/** One thing the adapter uses that a Codex's schema does not offer. scope: the request or message it belongs to. */
export interface ContractGap { scope: string; what: string }
type Node = Record<string, any>;

/**
 * The gaps between CODEX_CONTRACT and one generated bundle (codex_app_server_protocol.schemas.json: its definitions hold
 * ClientRequest, ServerNotification and ServerRequest, with the v2 types under definitions.v2). Empty: all present.
 */
export function checkCodexSchema(bundle: unknown, contract = CODEX_CONTRACT): ContractGap[] {
  const root = bundle as Node;
  if (!root || typeof root !== 'object' || !root.definitions || typeof root.definitions !== 'object') return [{ scope: 'schema', what: 'the schema bundle has no definitions' }];
  const resolve = (ref: string): Node | undefined => {
    if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
    let node: any = root;
    for (const part of ref.slice(2).split('/')) { node = node?.[part.replace(/~1/g, '/').replace(/~0/g, '~')]; if (node === undefined) return undefined; }
    return node && typeof node === 'object' ? node : undefined;
  };
  // every schema node a node stands for: through $ref and the combinators
  const expand = (node: unknown, seen = new Set<string>()): Node[] => {
    // `true` is JSON Schema's "any value" (DynamicToolCallParams.arguments): present, with no shape of its own
    if (node === true) return [{}];
    if (!node || typeof node !== 'object') return [];
    const n = node as Node, out: Node[] = [n];
    if (typeof n.$ref === 'string' && !seen.has(n.$ref)) { seen.add(n.$ref); out.push(...expand(resolve(n.$ref), seen)); }
    for (const key of ['oneOf', 'anyOf', 'allOf']) if (Array.isArray(n[key])) for (const child of n[key]) out.push(...expand(child, seen));
    return out;
  };
  // a property's nodes in every variant, looking into array items
  const child = (nodes: Node[], name: string): Node[] => {
    const out: Node[] = [];
    for (const n of nodes) {
      if (n.properties && typeof n.properties === 'object' && n.properties[name] !== undefined) out.push(...expand(n.properties[name]));
      if (n.items && typeof n.items === 'object') out.push(...child(expand(n.items), name));
    }
    return out;
  };
  const values = (nodes: Node[]): Set<unknown> => {
    const out = new Set<unknown>();
    const add = (list: Node[]) => { for (const n of list) { if (Array.isArray(n.enum)) n.enum.forEach((v: unknown) => out.add(v)); if (n.const !== undefined) out.add(n.const); if (n.items && typeof n.items === 'object') add(expand(n.items)); } };
    add(nodes);
    return out;
  };
  const gaps: ContractGap[] = [];
  const checkPaths = (scope: string, side: string, type: Node[] | undefined, paths: readonly string[] = []) => {
    if (!paths.length) return;
    if (!type?.length) { gaps.push({ scope, what: `${scope}: its ${side} type is not in this Codex's schema` }); return; }
    for (const entry of paths) {
      const [where, wanted] = entry.split('='), parts = where!.split('.');
      let nodes = type;
      for (const part of parts) { nodes = child(nodes, part); if (!nodes.length) break; }
      if (!nodes.length) { gaps.push({ scope, what: `${scope}: ${side}.${where} is missing` }); continue; }
      if (wanted) {
        const offered = values(nodes), lacking = wanted.split('|').filter(v => !offered.has(v));
        if (lacking.length) gaps.push({ scope, what: `${scope}: ${side}.${where} does not offer ${lacking.join(', ')}` });
      }
    }
  };
  // method name -> params $ref, from the union of one of the three message lists
  const index = (name: string): Map<string, string | undefined> => {
    const out = new Map<string, string | undefined>();
    for (const variant of expand(root.definitions[name])) {
      const method = variant.properties?.method, m = Array.isArray(method?.enum) ? method.enum[0] : method?.const;
      if (typeof m !== 'string' || out.has(m)) continue;
      const params = variant.properties?.params, ref = expand(params).map(n => n.$ref).find((r): r is string => typeof r === 'string');
      out.set(m, ref);
    }
    return out;
  };
  const typeOf = (ref: string | undefined) => { const node = ref ? resolve(ref) : undefined; return node ? expand(node) : undefined; };
  const responseOf = (ref: string | undefined, named?: string) => typeOf(named ? `#/definitions/${named}` : ref && /Params$/.test(ref) ? ref.replace(/Params$/, 'Response') : undefined);
  const requests = index('ClientRequest'), notifications = index('ServerNotification'), serverRequests = index('ServerRequest');
  for (const [method, entry] of Object.entries(contract.requests)) {
    if (!requests.has(method)) { gaps.push({ scope: method, what: `the request ${method} is not offered` }); continue; }
    const ref = requests.get(method);
    checkPaths(method, 'params', typeOf(ref), entry.params);
    checkPaths(method, 'response', responseOf(ref, entry.responseType), entry.response);
  }
  for (const [method, paths] of Object.entries(contract.notifications)) {
    if (!notifications.has(method)) { gaps.push({ scope: method, what: `the notification ${method} is not sent` }); continue; }
    checkPaths(method, 'params', typeOf(notifications.get(method)), paths);
  }
  for (const [method, entry] of Object.entries(contract.serverRequests)) {
    if (!serverRequests.has(method)) { gaps.push({ scope: method, what: `the request ${method} (from Codex) is not sent` }); continue; }
    const ref = serverRequests.get(method);
    checkPaths(method, 'params', typeOf(ref), entry.params);
    checkPaths(method, 'response', responseOf(ref, entry.responseType), entry.response);
  }
  return gaps;
}

/** The release in initialize's userAgent ("<client>/0.167.0 (Windows ...) ..."), or in a bare "0.167.0"; any release, fork or
 * prerelease, never compared with another. undefined when the answer names none. */
export function codexReportedVersion(userAgent: unknown): string | undefined {
  if (typeof userAgent !== 'string') return undefined;
  const v = /^\s*(?:[A-Za-z0-9_.-]+\/)?(\d[0-9A-Za-z.+_-]{0,63})(?:\s|$)/.exec(userAgent)?.[1];
  return v && /\d/.test(v) ? v : undefined;
}

/** What one Codex was found to offer: per binary (its path, launcher arguments and their files' size and time) and the
 * release it reported. Kept for this service's life; a changed file or another release is checked afresh. */
export interface CodexContractCheck { binary: string; version: string; at: string; gaps: ContractGap[] }
const checks = new Map<string, Promise<CodexContractCheck>>();
const settled = new Map<string, CodexContractCheck>();
/**
 * One Codex on disk: the path, size and modification time of its executable and launcher files. An update in place changes
 * them. The contract check adds the release Codex reports; the Project Restricted self-test and the subagent-off catalog
 * (codex.ts) are keyed by this too, since they run before the first launch tells the release (second review, 2026-11-11:
 * keyed by the path alone, an update in place inherited the old release's self-test and catalog).
 */
export function codexBinaryIdentity(binary: ResolvedBinary): string {
  return [binary.path, ...(binary.prefixArgs ?? [])].map(file => {
    try { const s = fs.statSync(file); return `${path.resolve(file).toLowerCase()}:${s.size}:${s.mtimeMs}`; } catch { return file; }
  }).join('|');
}
const identity = (binary: ResolvedBinary, version: string): string => `${codexBinaryIdentity(binary)}|${version}`;
/** Bounds for the one command this runs: Codex writes a few megabytes of schema in about a second (measured on 0.160.0 and 0.167.0). */
export const SCHEMA_LIMITS = { timeoutMs: 60_000, maxBytes: 64 * 1024 * 1024 };
const BUNDLE = 'codex_app_server_protocol.schemas.json';
/**
 * Codex writes its schema into a temporary folder. It runs where the app's other children run (second review, 2026-11-11):
 * inside this service's process scope (ended with the service, refused once it is closing), and in a job of its own whose
 * whole tree is ended at the time limit and after it exits, and closes with the service (kill on close). Without the job
 * broker (not Windows, or it could not start) only the direct child is ended, as for any other command.
 */
function generate(binary: ResolvedBinary, env: NodeJS.ProcessEnv): Promise<unknown> {
  assertProcessScopeOpen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-os-codex-schema-'));
  const done = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* left in TEMP */ } };
  return new Promise<unknown>((resolve, reject) => {
    let sp: ReturnType<typeof spawnArgs>;
    try { sp = spawnArgs(binary, ['app-server', 'generate-json-schema', '--experimental', '--out', dir]); } catch (error) { done(); reject(error); return; }
    const child = spawn(sp.file, sp.argv, { env, shell: sp.shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const end = () => { try { endOwnedChild(child); } catch { /* not Windows: the scope keeps the handle */ } };
    trackProcess(child, end);
    const key = `codex-schema-${randomUUID()}`;
    const owned = child.pid && !sp.shell ? runtimeJobs.ownTerminal(key, child.pid, sp.file).catch(() => undefined) : Promise.resolve(undefined);
    const endTree = async () => { await owned; await runtimeJobs.endJob(key).catch(() => undefined); runtimeJobs.detach(key); };
    let stderr = '', timedOut = false, settledOnce = false;
    child.stdout.resume();
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => { if (stderr.length < 64_000) stderr += d; });
    const timer = setTimeout(() => { timedOut = true; end(); void endTree(); }, SCHEMA_LIMITS.timeoutMs);
    const finish = (error?: Error) => {
      if (settledOnce) return; settledOnce = true; clearTimeout(timer);
      void endTree().finally(() => {
        try {
          if (error) throw error;
          const file = path.join(dir, BUNDLE);
          if (!fs.existsSync(file)) throw new Error(`it wrote no ${BUNDLE}`);
          if (fs.statSync(file).size > SCHEMA_LIMITS.maxBytes) throw new Error('its schema is larger than 64 MB');
          let bundle: unknown;
          try { bundle = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('what it wrote is not JSON'); }
          resolve(bundle);
        } catch (e) { reject(e); } finally { done(); }
      });
    };
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      // what Codex said, not the command line (it holds temporary paths)
      const said = stderr.trim().split(/\r?\n/).filter(Boolean).pop()?.slice(0, 160);
      finish(timedOut ? new Error(`it did not finish within ${SCHEMA_LIMITS.timeoutMs / 1000} s`) : code !== 0 ? new Error(`${said ?? 'it failed'}${typeof code === 'number' ? `, exit code ${code}` : ''}`) : undefined);
    });
  });
}
export function codexContract(binary: ResolvedBinary, version: string, env: NodeJS.ProcessEnv): Promise<CodexContractCheck> {
  const key = identity(binary, version), hit = checks.get(key);
  if (hit) return hit;
  const made = generate(binary, env).then(bundle => {
    // a check that itself fails (a pathological bundle) is not an answer: nothing is kept, and the next use asks again
    let gaps: ContractGap[];
    try { gaps = checkCodexSchema(bundle); } catch (error) { checks.delete(key); throw coded(`Lattice Aspect could not check this Codex's protocol schema (${(error as Error).message.slice(0, 160)}), so it cannot tell whether Codex ${version} offers what its adapter uses. Nothing was sent.`, 'UNAVAILABLE'); }
    const check = { binary: binary.display ?? binary.path, version, at: new Date().toISOString(), gaps };
    settled.set(key, check);
    return check;
  }, (error: Error) => {
    checks.delete(key);
    throw coded(`Lattice Aspect could not read this Codex's protocol schema (codex app-server generate-json-schema: ${error.message.slice(0, 240)}), so it cannot check that Codex ${version} offers what its adapter uses. Nothing was sent.`, 'UNAVAILABLE');
  });
  checks.set(key, made);
  return made;
}
/** The checks made in this service's life, newest first (System and Health read them; nothing is stored). */
export const codexContractChecks = (): CodexContractCheck[] => [...settled.values()].sort((a, b) => b.at.localeCompare(a.at));

/**
 * Before anything else is asked of a Codex that answered initialize: the release it reports, and every request and message
 * in `uses` offered by its own schema. Refuses naming what is missing, never "wrong version". Returns the release.
 */
export async function requireCodexContract(binary: ResolvedBinary, userAgent: unknown, env: NodeJS.ProcessEnv, uses: readonly string[]): Promise<string> {
  const version = codexReportedVersion(userAgent);
  if (!version) throw coded(`Codex did not say which release it is when it started (it answered "${String(userAgent ?? '').slice(0, 80)}"), so Lattice Aspect cannot check what it offers against what its adapter uses. Nothing was sent.`, 'UNSUPPORTED');
  const gaps = (await codexContract(binary, version, env)).gaps.filter(g => g.scope === 'schema' || uses.includes(g.scope));
  if (gaps.length) throw coded(`This Codex (${version}) does not offer everything Lattice Aspect's Codex adapter uses: ${gaps.slice(0, 6).map(g => g.what).join('; ')}${gaps.length > 6 ? `; and ${gaps.length - 6} more` : ''}. Nothing was sent. Lattice Aspect checks what each Codex offers, not its version number: a Codex that offers these runs.`, 'UNSUPPORTED');
  return version;
}

/** Reuse the validated schema for this binary. Older releases can still resume their existing threads. */
export async function requireCodexAttachments(binary: ResolvedBinary, version: string, env: NodeJS.ProcessEnv): Promise<void> {
  const gaps = (await codexContract(binary, version, env)).gaps;
  if (gaps.some(gap => gap.scope === 'schema' || ATTACHED_REQUESTS.includes(gap.scope))) {
    throw coded('This Codex cannot keep new Lattice Aspect conversations out of the Codex sidebar. Update the selected Codex CLI to a release with attached threads and try again. Existing conversations can still be resumed. Nothing was sent.', 'UNSUPPORTED');
  }
}

/** The capability record a turn carries: the release Codex reported, never a constant (the owner, 2026-11-10). */
export const codexCapabilityVersion = (version: string) => `codex-${version}/restricted-2`;

/**
 * Releases on which the overrides Codex does not report back were measured to work: web_search, notify, allow_login_shell,
 * agents.max_depth and the model catalog marked v1 that keep subagents off (codex-profile.ts, measured 2026-11-01). On any
 * other release they are still sent, and the effective policy says that their effect is not established.
 */
export const CODEX_OVERRIDES_MEASURED_ON: readonly string[] = ['0.160.0'];
export function unreadOverrides(version: string, sent: readonly string[]): string | undefined {
  if (!sent.length || CODEX_OVERRIDES_MEASURED_ON.includes(version)) return undefined;
  return `Codex ${version} does not report back ${sent.join(', ')}: they are sent as overrides, and their effect was measured on Codex ${CODEX_OVERRIDES_MEASURED_ON.join(', ')}, not on this release.`;
}

/**
 * The one place the Codex adapter says which Codex a turn ran: the release Codex reported at initialize and the binary that
 * reported it. The shared record of versions seen (claude/upgrade-versions) listens here; nothing else is stored by it.
 */
export interface CodexRan { runtime: 'codex'; version: string; binary: string; at: string }
const ranListeners = new Set<(ran: CodexRan) => void>();
export function onCodexVersionRan(listener: (ran: CodexRan) => void): () => void { ranListeners.add(listener); return () => { ranListeners.delete(listener); }; }
export function codexVersionRan(version: string, binary: ResolvedBinary): void {
  const ran: CodexRan = { runtime: 'codex', version, binary: binary.display ?? binary.path, at: new Date().toISOString() };
  for (const listener of ranListeners) { try { listener(ran); } catch { /* a listener never stops a turn */ } }
}
