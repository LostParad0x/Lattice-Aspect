import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { coded } from '../../lib/http.js';
import { modelListFailure } from './model-list-error.js';
import { SECRET_FILE_GLOBS } from '../../lib/paths.js';
import { spawnArgs, type ResolvedBinary } from '../../providers/common.js';
import { beforeRuntime, RuntimeNotStarted, type RuntimeAdapter, type RuntimeHandle, type RuntimeSink, type RuntimeSpec } from './contract.js';
import { ACP_PROTOCOL, acpScope, AcpClient, AcpUpdates, acpAnswer, acpHandedMcpServers, acpPrompt, acpRequestParts, acpSecretValues, acpTakesImages, bridgeToolOf, hiddenSignal, pickOption, REVIEW_KINDS, withoutSecrets, WRITE_KINDS, type AcpPermissionOption, type AcpStop, type AcpToolCall } from './acp-turn.js';
import { pinRuntimeBinary } from './binary-identity.js';
import { JsonRpcProcess } from './json-rpc.js';
import { runtimeJobs } from './runtime-job.js';
import { cachedVersion, probeKey, probeVersion } from './version-probe.js';
import { cachedChecks, checkCommandLine, checksKey, helpLines, helpNotices, helpUnchecked, NOTHING_CHECKED, probeChecks, refusedOptions, reportedChecks, requireVersion, turnGaps, unconfirmedLine, unmeasured, unmeasuredOn, versionLine, type CliChecks, type CliContract, type TurnCheck } from './cli-checks.js';
import { programOf, reportRuntimeVersion } from './runtime-versions.js';
import { runtimeEnvironment } from './runtime-environment.js';
import { editingTools, effectiveApprovals, effectiveNetwork, runsTrusted, type AccessAvailability } from '../../../shared/access.js';
import { crewConfigProblem } from '../../../shared/crew-runtimes.js';
import type { EffectivePolicy, RuntimeModel } from '../../../shared/unified.js';
import { runtimeLabel } from '../../../shared/identity.js';
import { signalOf } from './limit-signals.js';

/**
 * The Grok CLI (xAI's Grok Build, `grok`, 2026-11-04, WP10b; docs/CREW-PROVIDERS.md). One owned `grok agent stdio`
 * process per turn, spoken to over ACP (its docs, 15-agent-mode.md): initialize, then session/new (or session/load to
 * resume), then session/prompt; replies stream as session/update; session/cancel interrupts mid-turn; and because the
 * session is never always-approve, every edit and command it wants reaches Agentic OS through session/request_permission,
 * which puts it in front of the person (the Requests panel) or, under Within scope and Trusted (2026-11-10), answers it
 * with a one-time yes itself (acp-turn.ts acpAnswer); a request in a protected folder is refused whatever its approvals,
 * and in the vault unless it may change the notes directly (Trusted and the owner's grant; the owner, 2026-11-10), when a
 * note there is answered like any path. Its sandbox is enforced on Linux and macOS only (its docs, 18-sandbox.md), so on
 * Windows the prompts and the deny rules passed on its command line are the enforcement, and it runs in Standard Local only.
 * Proven on a stand-in (qa/fake/grok.js); its first real turn waits for the owner’s OK.
 */
/**
 * The Grok releases this adapter was checked on by a person (1.0.70: its --help, and the first real turn, 2026-11-04).
 * Since 2026-11-11 they decide nothing about running (the owner: "Pinning to one version is not a solution"): grok updates
 * itself, and any release runs when its help lists everything the turn's command line uses (GROK_CONTRACT) and its ACP
 * answers confirm the turn's protocol and mode; on another release the turn's policy says what was not measured there.
 */
export const GROK_MEASURED: readonly string[] = ['1.0.70'];
/** The capability version a turn records: the release grok reported, and this adapter's own revision. */
export const grokCapabilityVersion = (version: string): string => `grok-${version}/acp-1`;
const MAX_TEXT = 200_000;
const SETUP_TIMEOUT_MS = 60_000;
const CANCEL_GRACE_MS = 10_000;
const PROBE_MS = 15_000;
/** The modes in which grok asks before it acts (its --permission-mode values default and plan, 1.0.70's help; compared in
 * any letter case). Every agent runs only in one of these, Trusted too (review of 2026-11-11: Trusted means Agentic OS
 * answers yes, not that grok approves itself; in acceptEdits, which the earlier deny-list missed, edits no longer came to
 * Agentic OS, so its check of each request was skipped for them). An unknown new mode is refused, not accepted. */
export const ASKING_MODES: readonly string[] = ['default', 'plan'];
const asks = (mode: string) => ASKING_MODES.includes(mode.toLowerCase());
export const GROK_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];

/**
 * What this adapter passes to grok, as its help pages list it (clap pages: the program's own for the flags before `agent`,
 * which also lists `agent` and `models`; `grok agent --help` for the flags after it and `stdio`). --permission-mode's values
 * are checked in its own entry ("[possible values: ...]"); --sandbox's profiles are not listed there, so they are not
 * checked. Checked once per grok binary and release, and every turn's command line against that; kept next to grokArgs so
 * the two cannot drift (grok-runtime.test.ts builds the arguments of every kind of turn and checks each against this).
 * restricts: what a confined agent (anything but a Trusted one, which since 2026-11-12 runs as its Edit role does in any
 * role) is refused for when its help lacks it; anything else missing is said and the turn runs (clap rejects an unknown flag or value
 * itself, measured 2026-11-11). --sandbox carries nothing on Windows, where grok does not enforce it (its docs).
 */
export const GROK_CONTRACT: CliContract = {
  pages: [{ name: '', args: ['--help'] }, { name: 'agent', args: ['agent', '--help'] }],
  flags: { '': ['--permission-mode', '--disable-web-search', '--deny', '--sandbox'], agent: ['--no-leader', '--model', '--reasoning-effort'] },
  values: { '--permission-mode': ['default', 'plan'] },
  valued: ['--permission-mode', '--deny', '--sandbox', '--model', '--reasoning-effort'],
  subcommands: { '': ['agent', 'models'], agent: ['stdio'] },
  restricts: {
    '--permission-mode default': 'the mode in which it asks before it acts',
    '--permission-mode plan': 'Review\'s plan mode, in which it asks before it acts',
    '--deny': 'its deny rules: Lattice Aspect\'s protected folders, your vault, its sign-in file, and its web or MCP tools when they are off',
    '--disable-web-search': 'its web tools switched off',
    ...(process.platform === 'win32' ? {} : { '--sandbox': 'its sandbox profile' }),
  },
  usedBy: {
    '--permission-mode': 'every turn', '--permission-mode default': 'Edit agents and Trusted agents in any role', '--permission-mode plan': 'Review agents below Trusted', '--deny': 'every turn',
    '--disable-web-search': 'agents with the network off', '--sandbox': 'agents below Trusted (a Trusted agent is passed none)', '--no-leader': 'every turn', '--model': 'agents with a model chosen',
    '--reasoning-effort': 'agents with a reasoning effort chosen', 'the agent command': 'every turn', 'the stdio command': 'every turn', 'the models command': 'the model list',
  },
};
/** What grok reported for --version: the release in `grok 1.0.70 (<hash>) [stable]`, or the line as it is. */
export const grokVersion = (stdout: string | undefined): string | undefined => { const line = versionLine(stdout); return line ? (/^grok\s+(\S+)/.exec(line)?.[1] ?? line) : undefined; };

export { defaultGrokBinary } from './crew-binaries.js';

const grok = () => runtimeLabel('grok');

/** What direct reading of the vault folder never opens (contract.ts vaultRead), as globs under it: the vault's own
 * settings (.obsidian, where plugins keep their keys), its bin (.trash), any git history, and files that look like they
 * hold credentials (server/lib/paths.ts SECRET_FILE_GLOBS), as the app's own vault_read refuses them (files/service.ts). */
export const VAULT_NOT_NOTES: readonly string[] = ['.obsidian/**', '.trash/**', '.git/**', '**/.git/**', ...SECRET_FILE_GLOBS];

/** The command line for one turn. Global flags go before `agent` (its parser accepts them there, checked with --help).
 * With the tool bridge (turn-tools.ts) MCP tools are not denied, a stated choice (review of 2026-11-10): the bridge is
 * then the one MCP server the session is given (mcpServers), MCPTool(*) would deny it too, and how a Grok rule names one
 * server is not known; the confirmed policy says that its own servers are then not denied by rule. With direct vault
 * reading (contract.ts vaultRead, the owner's whole-vault grant) the two Read denies of the vault folder are left out for
 * its notes: Read denies stay for VAULT_NOT_NOTES under it, and its Edit denies stay. With direct writing of the notes
 * (contract.ts vaultWrite; the owner, 2026-11-10: Trusted and his grant) the Edit denies of the vault folder are left out too,
 * with Read and Edit denies kept for VAULT_NOT_NOTES under it; a file there that is not a note is refused by Agentic OS's
 * answer to its permission request (acp-turn.ts), which no glob can say. With the network On (2026-11-10) its web tools
 * are on: no --disable-web-search and no WebFetch or WebSearch denies; Off keeps both, as before. */
/** Whether this agent's role keeps Grok in plan mode and refuses all but reading and searching: a role that does not write,
 * below Trusted. A Trusted reviewer runs as its Edit role does (the owner, 2026-11-12: every tool in every role; editingTools). */
export const grokRoleRefuses = (config: RuntimeSpec['config']): boolean => !editingTools('grok', config);
/**
 * A Trusted Grok (runsTrusted, any role; review of the every-tool package, 2026-11-12: "a Trusted agent has every tool its
 * runtime has"):
 * - its own MCP servers are not denied: no MCPTool(*) deny, so every server of its own Grok configuration runs as that
 *   configuration has it, and Agentic OS answers each of their tool calls Grok asks about with a one-time yes (acpAnswer,
 *   Trusted). Below Trusted the deny stays, except while the tool bridge is handed over, as before.
 * - it is passed no --sandbox: no profile Agentic OS chose confines it on any system. Grok's own setting then decides (its
 *   docs, 18-sandbox.md: GROK_SANDBOX, then the [sandbox] profile of its configuration, then off). Not `--sandbox off`:
 *   Grok refuses to resume a conversation with a profile other than the one it was saved with, so a conversation begun
 *   under the profile Agentic OS asked for before keeps it (Grok's own rule; on Windows Grok enforces none). The leader is
 *   kept out by --no-leader, which every turn passes. Below Trusted: read-only or workspace, as before.
 */
export const grokOpen = (config: RuntimeSpec['config']): boolean => runsTrusted('grok', config);
/** What a Trusted Grok's turn records of its sandbox, its own MCP servers, and what a real turn has not shown (grokOpen). */
export const GROK_TRUSTED_SANDBOX = 'none passed by Lattice Aspect (Trusted): Grok\'s own setting decides, off unless your Grok configuration or GROK_SANDBOX names a profile; a resumed conversation keeps the profile it began with (Grok\'s own rule)';
export const GROK_TRUSTED_MCP = 'not denied (Trusted): every server of Grok\'s own configuration, as it has them';
const GROK_TRUSTED_MCP_WORDS = 'every MCP server of its own Grok configuration runs as that configuration has it (Trusted: no MCPTool(*) deny), and each of their tool calls Grok asks about is answered with a one-time yes by Lattice Aspect';
const GROK_TRUSTED_LIMIT = 'Trusted: Lattice Aspect denies none of Grok\'s own MCP servers and passes it no sandbox profile. Whether Grok starts its own servers in a turn Lattice Aspect runs is not yet confirmed by a real turn; a conversation begun under a sandbox profile keeps it when resumed (Grok\'s own rule, which also refuses to resume one under another profile: a conversation begun under Trusted and resumed once its approvals are lowered needs a new conversation).';
/** Keep both the default sign-in and the selected profile closed, even without a service-provided root list. */
export function grokClosedFiles(home: string): string[] {
  const dir = process.env.GROK_HOME?.trim();
  const files = [path.join(home, '.grok', 'auth.json')];
  if (dir) files.push(path.resolve(dir, 'auth.json'));
  return [...new Set(files)];
}
export function grokArgs(spec: Pick<RuntimeSpec, 'config' | 'protectedRoots' | 'toolBridge' | 'vaultRead' | 'vaultWrite' | 'mcpServers'>, home = os.homedir()): string[] {
  const review = grokRoleRefuses(spec.config), web = effectiveNetwork(spec.config) === 'on', open = grokOpen(spec.config);
  // MCP tools are not denied while the tool bridge or a server of the owner's named for it is handed (MCPTool(*) would deny
  // those too), nor for a Trusted Grok
  const deny = [...(web ? [] : ['WebFetch', 'WebSearch']), ...(spec.toolBridge || Object.keys(spec.mcpServers ?? {}).length || open ? [] : ['MCPTool(*)'])];
  const same = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const readable = spec.vaultRead ? same(spec.vaultRead.path) : undefined, writable = spec.vaultWrite ? same(spec.vaultWrite.path) : undefined;
  // Agentic OS's protected folders (app data, provider settings, the vault) and Grok's own sign-in stay closed to it
  for (const root of [...(spec.protectedRoots ?? []), ...grokClosedFiles(home)]) {
    const p = root.replace(/\\/g, '/'), base = p.replace(/\/+$/, '');
    if (writable && same(root) === writable) deny.push(...VAULT_NOT_NOTES.map(g => `Read(${base}/${g})`), ...VAULT_NOT_NOTES.map(g => `Edit(${base}/${g})`));
    else if (readable && same(root) === readable) deny.push(`Edit(${p}/**)`, `Edit(${p})`, ...VAULT_NOT_NOTES.map(g => `Read(${base}/${g})`));
    else deny.push(`Read(${p}/**)`, `Edit(${p}/**)`, `Read(${p})`, `Edit(${p})`);
  }
  return [
    '--permission-mode', review ? 'plan' : 'default', ...(web ? [] : ['--disable-web-search']), ...deny.flatMap(r => ['--deny', r]),
    // below Trusted, requested on every turn (on Windows it is not enforced, its docs); a Trusted agent is passed none (grokOpen)
    ...(open ? [] : ['--sandbox', review ? 'read-only' : 'workspace']),
    'agent', '--no-leader', ...(spec.config.model ? ['--model', spec.config.model] : []), ...(spec.config.effort ? ['--reasoning-effort', spec.config.effort] : []), 'stdio',
  ];
}

/** `grok models` lists one model per line; the id is the line's first word (format measured on the stand-in only). */
export function parseGrokModels(stdout: string): RuntimeModel[] {
  const out: RuntimeModel[] = [], seen = new Set<string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.replace(/^[\s*>•-]+/, '').trim();
    const m = /^([a-z0-9][a-z0-9._:/-]{1,80})(?:\s+[-—|:]?\s*(.{1,120}))?$/i.exec(line);
    if (!m || /^(models?|available|id|name)$/i.test(m[1]!) || seen.has(m[1]!) || !/[0-9-]/.test(m[1]!)) continue;
    seen.add(m[1]!);
    // the row it marks "(default)" is the one it uses when none is named (2026-11-13: what a new agent starts on)
    out.push({ id: m[1]!, label: (m[2] ?? '').replace(/\(default\)/i, '').trim() || m[1]!, efforts: GROK_EFFORTS, images: false, ...(/\(default\)/i.test(m[2] ?? '') && !out.some(r => r.cliDefault) ? { cliDefault: true as const } : {}) });
  }
  return out;
}

/** Grok alone receives the same profile directory that its model and MCP settings readers use.
 * The process launcher, model listing and stdio runtime never inherit arbitrary provider variables. */
export function grokEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dir = source.GROK_HOME?.trim();
  return { ...runtimeEnvironment(source), ...(dir ? { GROK_HOME: path.resolve(dir) } : {}) };
}

export class GrokManagedAdapter implements RuntimeAdapter {
  readonly id = 'grok';
  constructor(private readonly bin: ResolvedBinary, private readonly env: NodeJS.ProcessEnv = grokEnvironment(process.env), private readonly home = os.homedir()) {}

  async access(): Promise<AccessAvailability[]> {
    return [
      { provider: 'grok', mode: 'standard', available: true },
      { provider: 'grok', mode: 'restricted', available: false, reason: `${grok()}'s sandbox is not enforced on Windows (its own docs), so it cannot be confined to its folder.` },
    ];
  }

  async models(cwd: string): Promise<RuntimeModel[]> {
    const sp = spawnArgs(this.bin, ['models']);
    const r = spawnSync(sp.file, sp.argv, { cwd, env: this.env, windowsHide: true, shell: sp.shell, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw coded(modelListFailure('grok', r), 'UNAVAILABLE');
    return parseGrokModels(r.stdout);
  }

  /** Before start (Herdr H5's hook): grok's version and its help pages, read off the event loop and kept per binary and
   * release, so start checks the turn's own command line against them at once. A missing version refuses here. */
  async preflight(_spec?: RuntimeSpec): Promise<void> {
    const key = beforeRuntime(() => probeKey('grok', this.bin, this.env));
    const probed = await probeVersion(key, this.bin, this.env, PROBE_MS);
    const version = beforeRuntime(() => requireVersion('The Grok CLI', grokVersion(probed.stdout), probed.stdout, probed.reason));
    await probeChecks(checksKey(key, version), this.bin, this.env, GROK_CONTRACT, version, PROBE_MS);
  }

  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    const generation = spec.generation ?? randomUUID();
    // review: below Trusted, a role that does not write; a Trusted reviewer has its Edit role's mode and answers (2026-11-12)
    const args = grokArgs(spec, this.home), review = grokRoleRefuses(spec.config);
    const approvals = effectiveApprovals('grok', spec.config), web = effectiveNetwork(spec.config) === 'on';
    // open: a Trusted agent in any role, the one no missing option refuses (since 2026-11-12 a Trusted reviewer is not
    // confined by its role). Every agent must report a mode in which grok asks before it acts (ASKING_MODES)
    const open = grokOpen(spec.config), asked = review ? 'plan' : 'default';
    // the secret values of the servers this turn hands in its ACP session (the tool bridge's secret, and the owner's servers
    // named for it since 2026-11-20), kept out of a refusal's words before they are cut and of every error and signal this
    // turn ends with, as Local · Hermes keeps them (review of 2026-11-23: until then Grok hid none)
    const secrets = acpSecretValues(spec), hide = (text: string) => withoutSecrets(text, secrets);
    let probe: string | undefined, checked = false, version = '', checks: CliChecks | undefined, turnCheck: TurnCheck = NOTHING_CHECKED;
    // a check that refuses the turn is recorded as this release seen with that refusal (no turn counted)
    const refused = (error: unknown) => { reportRuntimeVersion(sink, { runtime: 'grok', binary: programOf(this.bin), version, checks: reportedChecks(checks), refused: true, reason: (error as Error).message }); return error; };
    beforeRuntime(() => {
      const problem = crewConfigProblem('grok', spec.config); if (problem) throw coded(`${problem} Nothing was sent.`, 'UNSUPPORTED');
      if (spec.images?.length) throw coded(`${grok()} does not take images here. Nothing was sent.`, 'UNSUPPORTED');
      if (spec.text.length + (spec.context?.text?.length ?? 0) > MAX_TEXT) throw coded(`The message is too long for ${grok()}. Nothing was sent.`, 'TOO_LARGE');
      if (spec.nativeId && !/^[A-Za-z0-9-]{8,128}$/.test(spec.nativeId)) throw coded(`${grok()}'s saved session id is not valid. Nothing was sent.`, 'CONFLICT');
      // the release and its help (Herdr H5): a binary already read decides here, at once; otherwise run() reads them
      // asynchronously. What refuses is an option this turn uses that its help does not list, never the release itself
      probe = probeKey('grok', this.bin, this.env);
      const kept = cachedVersion(probe);
      if (kept !== undefined) {
        version = requireVersion('The Grok CLI', grokVersion(kept), kept);
        checks = cachedChecks(checksKey(probe, version));
        if (checks) { try { turnCheck = checkCommandLine('grok', checks, args, GROK_CONTRACT, open); } catch (error) { throw refused(error); } checked = true; }
      }
    });

    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, settled = false;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(resolve => { finish = r => { if (!settled) { settled = true; resolve(r); } }; });
    let markExited!: () => void;
    const exited = new Promise<void>(resolve => { markExited = resolve; });
    let rpc: JsonRpcProcess | undefined, acp: AcpClient | undefined, session: string | undefined;
    let submitted = false, acknowledged = false, cancelled = false;
    const stopped = { reason: '' };
    const turnId = () => `${session}:${spec.actionId}`;
    const updates = new AcpUpdates(sink, turnId, 'Grok');
    const waiting = new Map<string, { answer: (optionId: string | undefined) => void; abort: AbortController }>();
    const settleWaiting = () => { for (const [id, w] of waiting) { w.abort.abort(); w.answer(undefined); sink.resolved(id, 'The turn ended before an answer.'); } waiting.clear(); };

    const ack = () => { if (!acknowledged && session) { acknowledged = true; sink.acknowledged(turnId()); sink.stage?.('acknowledged'); } };
    // grok reports a change of its mode during the turn (ACP current_mode_update). To a mode in which it does not ask before
    // it acts (anything but ASKING_MODES, for every agent), the turn is stopped the way Stop does it: cancelled, every open
    // request answered as cancelled, and its process ended if it has not stopped within the grace period. A request to
    // switch to such a mode is refused before it can happen (acpAnswer, modes)
    let modeStop: string | undefined, reportedModes: string[] = [];
    const modeChanged = (next: string | undefined) => {
      if (!next || modeStop || asks(next)) return;
      modeStop = next;
      const reason = `${grok()} switched to mode "${next.slice(0, 40)}" during the turn, in which it does not ask before it acts; the turn was stopped.`;
      sink.event({ kind: 'diagnostic', text: reason });
      cancelled = true; stopped.reason = reason; settleWaiting();
      void (async () => {
        await acp?.notify('session/cancel', { sessionId: session }).catch(() => undefined);
        const ended = await Promise.race([done.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), CANCEL_GRACE_MS))]);
        if (!ended) await rpc?.endOwned().catch(() => undefined);
      })();
    };
    const onPermission = (rid: unknown, params: { sessionId?: unknown; toolCall?: AcpToolCall; options?: AcpPermissionOption[] }) => {
      const options = Array.isArray(params?.options) ? params.options : [];
      const answer = (optionId: string | undefined) => void acp!.respond(rid, { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } }).catch(() => undefined);
      const tool = params?.toolCall ?? {}, kind = typeof tool.kind === 'string' ? tool.kind : 'other', title = typeof tool.title === 'string' ? tool.title.slice(0, 160) : 'A tool call';
      if (!submitted || cancelled || params?.sessionId !== session) { answer(undefined); return; }
      // a refusal is remembered for the call, so a later report that it completed is never shown as applied (review of 3.3)
      const refuse = (why: string) => { updates.refused(tool.toolCallId); sink.event({ kind: 'diagnostic', text: `Refused without asking: ${title}. ${why}` }); answer(pickOption(options, 'reject')); };
      // a one-time yes from Agentic OS itself (network On, Within scope, Trusted): never an "always" option
      const allow = (why: string) => { const once = pickOption(options, 'allow'); if (!once) return refuse(`${grok()} offered no one-time approval for it.`); sink.event({ kind: 'diagnostic', text: `Approved by Lattice Aspect without asking: ${title}. ${why}` }); answer(once); };
      // a call to one of Agentic OS's own tools of this turn, when the request names it (bridgeToolOf; review of package 3.3):
      // the bridge decides every call for this agent and against its scope, so it is answered here in any role, as Claude's
      // and Codex's own channels are; a request that does not name one is decided below like any other
      const own = bridgeToolOf(tool, spec);
      if (own) return allow(`It calls ${own}, one of Lattice Aspect's own tools for this turn (${spec.toolBridge!.name}), which Lattice Aspect decides for this agent itself.`);
      // its web tools follow its network (2026-11-10): On answers them, Off refuses them, whatever the role
      if (kind === 'fetch') return web ? allow('Its network is On.') : refuse('Its network stays off.');
      if (review && !REVIEW_KINDS.has(kind)) return refuse('This agent reviews only (Review role): it may read and search, nothing else.');
      // the vault and the protected folders (and its own sign-in file) are refused whatever its approvals (review of
      // 2026-11-10), except a note of the vault while it may read it, and change it while it may change notes directly
      // (the owner, 2026-11-10); Within scope and Trusted answer the rest themselves, or it goes to the person
      const decided = acpAnswer({ approvals, kind, locations: tool.locations, rawInput: tool.rawInput, ...acpScope(spec, editingTools('grok', spec.config)), protectedRoots: spec.protectedRoots, searchProtected: spec.searchProtected, vaultRead: spec.vaultRead, vaultWrite: spec.vaultWrite, closed: grokClosedFiles(this.home), home: this.home, writes: !review, modes: { allowed: ASKING_MODES, known: reportedModes }, options });
      if (decided.answer === 'refuse') return refuse(decided.why);
      if (!pickOption(options, 'allow')) return refuse(`${grok()} offered no one-time approval for it.`);
      if (decided.answer === 'allow') return allow(decided.why);
      const id = randomUUID(), abort = new AbortController();
      waiting.set(id, { answer, abort });
      const call = typeof tool.toolCallId === 'string' ? tool.toolCallId.slice(0, 120) : id;
      const input = tool.rawInput && typeof tool.rawInput === 'object' ? tool.rawInput : {};
      const note = `${kind === 'execute' ? 'Run a command' : WRITE_KINDS.has(kind) ? 'Change files' : 'Use a tool'} in ${spec.cwd}. ${grok()} runs as you on Windows: an approved command is not confined.${decided.answer === 'ask' && decided.note ? ` ${decided.note}` : ''}`;
      // the command or the change, as Claude's cards show theirs (acp-turn.ts acpRequestParts, 2026-12-01)
      const parts = acpRequestParts(tool, kind, note);
      sink.request({ id, nativeTurnId: turnId(), itemId: call, kind: 'approval', title: `${grok()}: ${title}`, args: input,
        detail: note, ...(parts ? { parts } : {}),
        scope: spec.cwd, questions: [], decisions: ['allow-once', 'deny', 'cancel'], signal: abort.signal,
        respond: async (a) => {
          const w = waiting.get(id); if (!w || cancelled || settled) throw coded('The runtime request is no longer waiting.', 'STALE');
          waiting.delete(id);
          if (a.decision !== 'allow-once') updates.refused(tool.toolCallId);
          w.answer(a.decision === 'allow-once' ? pickOption(options, 'allow') : a.decision === 'deny' ? pickOption(options, 'reject') : undefined);
          return 'sent';
        },
      });
    };

    const run = async () => {
      sink.stage?.('preflight');
      if (!checked) {
        const probed = await probeVersion(probe, this.bin, this.env, PROBE_MS);
        if (cancelled) throw new RuntimeNotStarted(`Cancelled before ${grok()} was started.`, 'CANCELLED');
        version = beforeRuntime(() => requireVersion('The Grok CLI', grokVersion(probed.stdout), probed.stdout, probed.reason));
        const read = await probeChecks(checksKey(probe, version), this.bin, this.env, GROK_CONTRACT, version, PROBE_MS);
        if (cancelled) throw new RuntimeNotStarted(`Cancelled before ${grok()} was started.`, 'CANCELLED');
        checks = read;
        turnCheck = beforeRuntime(() => { try { return checkCommandLine('grok', read, args, GROK_CONTRACT, open); } catch (error) { throw refused(error); } });
      }
      // an option this turn passes that its help does not list: said here, and the turn starts (grok itself refuses a flag it
      // does not take, and that failure carries what it said)
      if (turnCheck.notices.length) sink.event({ kind: 'diagnostic', text: `${helpNotices('grok', version, turnCheck)[0]}.` });
      const pin = await pinRuntimeBinary(this.bin);
      if (cancelled) throw new RuntimeNotStarted(`Cancelled before ${grok()} was started.`, 'CANCELLED');
      pin();
      if (!spec.nativeId) sink.identityPending?.();
      rpc = new JsonRpcProcess(this.bin, spec.cwd, args, this.env, generation, spec.actionId, { jobs: runtimeJobs, runtime: 'grok' });
      void rpc.exited.then(markExited, markExited);
      // an option of this turn that grok refused at its start (clap names it on stderr): only that option is taken from the
      // line, never its other words, so a failure before input names it
      const refusedArgs = new Set<string>();
      rpc.onStderrLine = (line) => { for (const f of refusedOptions(line, args)) refusedArgs.add(f); };
      // set before the client wraps it, so the client's open requests are refused first
      rpc.onClose = (error) => {
        settleWaiting();
        if (submitted) finish(stopped.reason ? { state: 'interrupted', error: stopped.reason } : { state: 'unknown', error: `${grok()} exited without finishing the turn (${hide(error.message)})` });
        else finish({ state: 'failed', error: `${grok()} exited before it took the message${refusedArgs.size ? `: it refused ${[...refusedArgs].join(', ')}, which this turn passes` : ''}. Nothing was sent.` });
      };
      acp = new AcpClient(rpc, hide);
      acp.onRequest = (rid, method, params) => {
        if (method === 'session/request_permission') { onPermission(rid, params); return; }
        // no file-system or terminal capability was offered: anything else is refused
        void acp!.refuse(rid, -32601, `${method} is not offered by Lattice Aspect.`).catch(() => undefined);
      };
      acp.onNotification = (method, params) => {
        if (method !== 'session/update' || !submitted || params?.sessionId !== session) return;
        sink.raw?.(params?.update, `grok/${String(params?.update?.sessionUpdate ?? 'unknown')}`);
        if (params?.update?.sessionUpdate === 'current_mode_update') modeChanged(typeof params.update.currentModeId === 'string' ? params.update.currentModeId : undefined);
        if (updates.update(params?.update ?? {}) !== 'other') ack();
      };
      await rpc.own();
      // custody of its process (its exact identity recorded) beside its initialize (send speed, 2026-11-12); both are
      // done before its session is opened and long before any input
      const identifying = rpc.identify(sink.process); identifying.catch(() => undefined);
      const initializing = acp.request('initialize', { protocolVersion: ACP_PROTOCOL, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'agentic-os', version: grokCapabilityVersion(version) } }, SETUP_TIMEOUT_MS); initializing.catch(() => undefined);
      await identifying;
      const init = await initializing;
      sink.stamp?.('initialized');
      if (init?.protocolVersion !== ACP_PROTOCOL) throw coded(`${grok()} answered with ACP protocol ${String(init?.protocolVersion)}; ${ACP_PROTOCOL} is the one checked. Nothing was sent.`, 'UNSUPPORTED');
      if (cancelled) throw coded('Cancelled before transmission.', 'CANCELLED');
      // never _meta.yoloMode or autoMode: the session asks for everything its permission mode does not allow. The MCP
      // servers passed: the tool bridge, when this turn has one, and the owner's servers named for this agent (2026-11-20;
      // none until then), a stdio server always, an http or sse one when its initialize answer declares that transport
      const handed = acpHandedMcpServers(spec, init), mcpServers = handed.servers;
      if (handed.leftOut.length) sink.event({ kind: 'diagnostic', text: `Not handed to ${grok()} this turn: ${handed.leftOut.map((x) => `${x.name} (${x.transport})`).join(', ')}, a transport its ACP answer does not declare.` });
      const opened = spec.nativeId
        ? await acp.request('session/load', { sessionId: spec.nativeId, cwd: spec.cwd, mcpServers }, SETUP_TIMEOUT_MS)
        : await acp.request('session/new', { cwd: spec.cwd, mcpServers }, SETUP_TIMEOUT_MS);
      const id = spec.nativeId ?? opened?.sessionId;
      if (typeof id !== 'string' || !/^[A-Za-z0-9-]{8,128}$/.test(id)) throw coded(`${grok()} did not report a session identity. Nothing was sent.`, 'UNAVAILABLE');
      if (spec.nativeId && opened?.sessionId !== undefined && opened.sessionId !== spec.nativeId) throw coded(`${grok()} opened a different session than the one asked for. Nothing was sent.`, 'CONFLICT');
      session = id;
      if (!spec.nativeId) sink.identified?.(id);
      const mode = typeof opened?.modes?.currentModeId === 'string' ? opened.modes.currentModeId : undefined;
      reportedModes = Array.isArray(opened?.modes?.availableModes) ? opened.modes.availableModes.map((m: { id?: unknown }) => m?.id).filter((m: unknown): m is string => typeof m === 'string').slice(0, 20).map((m: string) => m.slice(0, 40)) : [];
      // read back: every agent runs only in a mode in which grok asks (Trusted too since the review of 2026-11-11; an unknown
      // new mode is refused, not accepted). A mode it does not report is said on the card, not assumed
      if (mode && !asks(mode)) throw coded(`${grok()} reported mode "${mode.slice(0, 40)}", not one in which it asks before it acts (${ASKING_MODES.join(' or ')}), so this agent's ${approvals === 'trusted' ? 'Trusted answers (given by Lattice Aspect, request by request)' : 'confinement'} could not be confirmed. Nothing was sent.`, 'FORBIDDEN');
      if (cancelled) throw coded('Cancelled before transmission.', 'CANCELLED');
      const agentInfo = init?.agentInfo && typeof init.agentInfo === 'object' ? { name: String(init.agentInfo.name ?? '').slice(0, 60), version: String(init.agentInfo.version ?? '').slice(0, 40) } : undefined;
      // what this turn relies on that was measured only on GROK_MEASURED, and its mode when grok did not report one
      const versionGap = unmeasured(version, GROK_MEASURED, ['its --deny rule grammar as 1.0.70 accepted it (Read(<folder>/**), Edit(<folder>/**), WebFetch, WebSearch, MCPTool(*)), which keeps it out of Lattice Aspect\'s protected folders, your vault and its sign-in file']);
      const modeGap = mode ? [] : [`its mode: it reported none, so --permission-mode ${asked} rests on the flag it was started with`];
      const gaps = turnGaps({ unmeasured: unmeasuredOn(version, GROK_MEASURED, versionGap), notReadBack: modeGap, helpUnchecked: helpUnchecked('grok', version, turnCheck), helpNotices: helpNotices('grok', version, turnCheck) });
      const versionLines = [...unconfirmedLine('grok', version, GROK_MEASURED, versionGap), ...(modeGap.length ? [`Its mode is not read back: grok reported none, so --permission-mode ${asked} rests on the flag it was started with; every request it sends is still answered here.`] : []), ...helpLines('grok', version, turnCheck)];
      const effective: EffectivePolicy = {
        requested: spec.config.policy, version: grokCapabilityVersion(version),
        runtime: { access: 'standard', reportedVersion: version, ...(agentInfo ? { agentInfo } : {}), ...gaps, permissionMode: review ? 'plan' : 'default', reportedMode: mode ?? null, sandbox: open ? GROK_TRUSTED_SANDBOX : review ? 'read-only (not enforced on Windows)' : 'workspace (not enforced on Windows)', network: web ? 'on' : approvals === 'ask' ? 'off' : 'web tools off; a command it runs is not network-confined', webTools: web ? 'on' : 'switched off and denied', approvals, deny: args.filter((_, i) => args[i - 1] === '--deny'), mcpServers: mcpServers.map(s => s.name), imageInput: acpTakesImages(init) ? 'declared in its ACP answer' : 'not declared', ownMcpServers: open ? GROK_TRUSTED_MCP : spec.toolBridge ? 'not denied by rule: MCPTool(*) left out for the tool bridge' : handed.owner.length ? 'not denied by rule: MCPTool(*) left out for the servers named for it' : 'denied by rule (MCPTool(*))', ...(handed.owner.length ? { namedMcpServers: handed.owner } : {}), ...(spec.config.model ? { model: spec.config.model } : {}) },
        enforcement: [approvals === 'trusted' ? 'Every request it asks about (edits, commands and its other tools) is answered with a one-time yes by Lattice Aspect (Trusted; ACP permission requests; never always-approve); a change of its mode, and a file request whose paths it does not name in full, still ask' : approvals === 'scoped' ? 'A read, edit, deletion or move whose every named path is inside its folder (a move naming where it goes) is answered with a one-time yes by Lattice Aspect (Within scope); every command and any other request waits for you (ACP permission requests; never always-approve)' : 'Every edit and command it wants waits for you (ACP permission requests; never always-approve)', `Any request naming a path in your notes vault, Lattice Aspect's protected folders or its own sign-in file is refused by Lattice Aspect whatever its approvals (by the path as written and its real path)${spec.vaultWrite ? ', except reading and changing a note of the vault (Trusted, and you let your agents change your notes; never .obsidian, .git, .trash, a dot-folder, a file that is not a note or a credential-like file)' : spec.vaultRead ? ', except reading a note while you let agents read the whole vault' : ''}`, review ? 'Review: anything but reading and searching is refused without asking (plan mode, and refused here)' : spec.config.policy !== 'workspace' ? 'Review, set to Trusted: it runs as its Edit role does (default mode, nothing refused for its role); requests Lattice Aspect does not answer still ask' : approvals === 'ask' ? 'Edit: each edit and command still asks' : 'Edit: requests Lattice Aspect does not answer still ask', `${web ? 'Web search and fetch on (network On): no --disable-web-search, no deny rules for them, its fetch requests answered yes' : 'Web search and fetch switched off and denied'}; ${spec.toolBridge ? `Lattice Aspect's own tools through its tool bridge (${spec.toolBridge.name}), ${handed.owner.length ? 'passed beside the servers of yours named for it' : 'the only MCP server passed'}, each call decided by Lattice Aspect for this agent; a permission request that names one of them is answered with a one-time yes in any role${handed.owner.length ? `; your servers named for it, read and act: ${handed.owner.join(', ')}, each tool call it asks about answered as its approvals say` : ''}` : handed.owner.length ? `Your MCP servers named for it, read and act, passed in its ACP session: ${handed.owner.join(', ')}; each tool call it asks about answered as its approvals say` : open ? 'no MCP deny rule' : 'MCP tools denied'}${open ? `; ${GROK_TRUSTED_MCP_WORDS}` : ''}`, spec.vaultWrite ? `Lattice Aspect's protected folders and its own sign-in file denied by rule, except reading and editing the notes in your vault folder (${spec.vaultWrite.path}); its .obsidian, .git and .trash folders and files that look like credentials stay denied for reading and editing, and what it changes in your notes is listed in Memory review after the turn, with an undo` : spec.vaultRead ? `Lattice Aspect's protected folders and its own sign-in file denied by rule, except reading the notes in your vault folder (${spec.vaultRead.path}): you let agents read the whole vault; its .obsidian, .git and .trash folders, files that look like credentials, and editing it stay denied` : 'Lattice Aspect\'s protected folders and its own sign-in file denied by rule'],
        limitations: [...versionLines, `${grok()}'s sandbox is not enforced on Windows (its docs): it runs as you, and its read tools read anywhere your account can.`,approvals === 'trusted' ? `Trusted: its commands run without asking you and are not confined, network included${web ? '' : ' (network Off switches off only its web tools)'}; only the paths its requests name are checked, so a command is not kept out of the vault or a protected folder.` : 'An approved command is not confined.', ...(approvals === 'scoped' ? [`Within scope decides from the paths ${grok()} names with each request; the shapes of its real requests are not yet measured, and a request that names none, or a move that does not name where it goes, waits for you.`] : []), ...(web ? [`With the network On its web tools reach any destination; whether ${grok()} asks before them is its own and not yet measured.`] : []),'Command-line deny rules and permission mode before `agent` are accepted by its parser; their effect on an ACP session is documented for the CLI, not yet measured on this PC.', ...(open ? [GROK_TRUSTED_LIMIT] : []), ...((spec.toolBridge || handed.owner.length) && !open ? [`With ${spec.toolBridge ? 'Lattice Aspect\'s tool bridge' : 'your servers named for it'}, ${grok()}'s own tool servers (MCP servers in its own or a project's configuration) are no longer denied by rule: MCPTool(*) would deny the bridge too, and how a ${grok()} rule names one server is not known. Whether it starts them in this session is not measured.`] : [])],
        observedAt: new Date().toISOString(), verified: 'fixture-tested',
      };
      sink.binding(id, effective);
      sink.stage?.('ready');
      await sink.beforeSubmit?.();
      if (cancelled || settled) throw coded('Cancelled before transmission.', 'CANCELLED');
      pin();
      const text = [spec.context?.text, spec.text].filter(Boolean).join('\n\n');
      // attached images as ACP image content when grok declared image input (upgrade plan 3.3); paths otherwise
      const shaped = acpPrompt(text, spec.attachmentImages, init, grok());
      const prompt = acp.request('session/prompt', { sessionId: id, prompt: shaped.prompt }, undefined, () => { sink.stage?.('submission-begun'); submitted = true; });
      if (submitted && shaped.note) sink.event({ kind: 'diagnostic', text: shaped.note });
      // the release this turn ran on, once its input has gone (the record and the first-turn notice; never stops it)
      if (submitted) reportRuntimeVersion(sink, { runtime: 'grok', binary: programOf(this.bin), version, checks: reportedChecks(checks) });
      if (spec.hostTools?.specs.length && !spec.toolBridge) sink.event({ kind: 'diagnostic', text: `Lattice Aspect tools are not available to ${grok()} in this turn.` });
      const result = await prompt;
      updates.closeText();
      const stop = String(result?.stopReason ?? '') as AcpStop;
      if (result?.usage && typeof result.usage === 'object') sink.event({ kind: 'usage', text: 'Provider usage report', detail: result.usage as Record<string, unknown> });
      if (stop === 'end_turn' || stop === 'max_tokens' || stop === 'max_turn_requests' || stop === 'refusal') ack();
      if (stop === 'max_tokens' || stop === 'max_turn_requests' || stop === 'refusal') sink.event({ kind: 'diagnostic', text: `${grok()} ended the turn: ${stop}.` });
      settleWaiting();
      finish(stop === 'cancelled' || stopped.reason ? { state: 'interrupted', ...(stopped.reason ? { error: stopped.reason } : {}) } : stop ? { state: 'finished' } : { state: 'unknown', error: `${grok()} ended the turn without a stop reason.` });
      void rpc.close().catch(() => undefined);
    };
    void run().catch(error => {
      settleWaiting();
      // a refusal of the prompt carries the runtime's own code and words (acp-turn.ts), for a limit to be recognised from;
      // its words hidden as its error is, and a code that holds one of the values left out (as hermes.ts)
      const signal = stopped.reason ? undefined : hiddenSignal(signalOf(error), hide);
      finish({ state: submitted ? (stopped.reason ? 'interrupted' : 'unknown') : 'failed', error: stopped.reason || hide((error as Error).message), ...(signal ? { signal } : {}) });
      if (!submitted && session && !spec.nativeId) sink.identityAbandoned?.(session);
      if (!rpc) markExited();
      void rpc?.close().catch(() => undefined);
    });

    return {
      generation, done,
      interrupt: async (opts) => {
        cancelled = true;
        if (!submitted) { await rpc?.close().catch(() => undefined); return `${grok()} was stopped before it took the message.`; }
        stopped.reason = 'Stopped by you.';
        // ACP: cancel, answer every open permission request as cancelled, then wait for the prompt to end
        settleWaiting();
        await acp?.notify('session/cancel', { sessionId: session }).catch(() => undefined);
        // the pause's cancel level (upgrade plan 1.2): the request only. Its process is never ended for it.
        if (opts?.cooperative) return `${grok()} was asked to stop the turn.`;
        const ended = await Promise.race([done.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), CANCEL_GRACE_MS))]);
        if (!ended) { await rpc?.endOwned().catch(() => undefined); return `${grok()} did not stop in time, so its process was ended.`; }
        return `${grok()} stopped the turn.`;
      },
      close: async () => { cancelled = true; settleWaiting(); await rpc?.close(); },
      exited,
      cleanupCause: () => rpc?.cleanupCause() ?? 'cooperative',
      endOwned: async () => { cancelled = true; settleWaiting(); await rpc?.endOwned(); },
      tree: () => rpc?.tree(),
      endMember: async (member, helperOnly) => rpc ? rpc.endMember(member, helperOnly) : 'detached',
    };
  }
}
