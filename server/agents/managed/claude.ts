import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type * as ClaudeSdk from '@anthropic-ai/claude-agent-sdk';
import type { ModelInfo, Options, PermissionResult, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from './contract.js';
import { beforeRuntime } from './contract.js';
import { pictureContent } from './tool-pictures.js';
import { REQUEST_PART_BUDGET, REQUEST_PART_CHANGES, REQUEST_PART_TEXT } from './record-text.js';
import type { EffectivePolicy, RequestParts, RuntimeQuestion, RuntimeTree } from '../../../shared/unified.js';
import { spawnArgs, type ResolvedBinary } from '../../providers/common.js';
import { assertProcessScopeOpen } from '../../lib/process-scope.js';
import { isInside, SECRET_FILE_GLOBS } from '../../lib/paths.js';
import { canonicalInRoots, canonicalManagedPath, canonicalReadable, localManagedPath, nameProtected, namesSettingsFolder, PROTECTED_NAMES, searchReaches, supportedManagedGlob, supportedManagedPath, vaultPlace, vaultSpellings, VAULT_NOTE_EXTS, type ProtectedPlace } from './path-policy.js';
import { domainAllowed, editingTools, effectiveAccess, effectiveApprovals, effectiveNetwork, runsTrusted } from '../../../shared/access.js';
import { coded } from '../../lib/http.js';
import { ownedProcess } from './owned-process.js';
import { runtimeJobs } from './runtime-job.js';
import { KEPT_FULL } from './kept-processes.js';
import { spawnRuntime } from './runtime-starter.js';
import { claudeAskEnvironment, claudeCapabilityVersion, claudeEnvironment, claudeSdkBuild, selectedClaudeEnvironment, verifyClaudeAccount, verifyClaudeBinary, verifyClaudePilotHooks, verifyClaudeContextTools, verifyClaudeSubscriptionSignIn, type ClaudeAuthRoute, type ClaudeRuntimeProfile } from './claude-preflight.js';
import { checkCommandLine, checksKey, helpLines, helpNotices, helpUnchecked, NOTHING_CHECKED, probeChecks, refusedOptions, reportedChecks, turnGaps, unconfirmedLine, unmeasured, unmeasuredOn, type CliChecks, type CliContract, type TurnCheck } from './cli-checks.js';
import { probeKey } from './version-probe.js';
import { programOf, reportRuntimeVersion, UNREAD_VERSION } from './runtime-versions.js';
import { contextBridgeEnvironment } from './runtime-environment.js';
import { CLAUDE_USER_COMMANDS_PLUGIN, CLAUDE_USER_SKILLS_PLUGIN, claudeTypedCommand, claudeUserCommandNames, claudeUserCommandsCopy, claudeUserSkillNames, claudeUserSkillsCopy, installedClaudePlugins } from './claude-customizations.js';
import { CLAUDE_CHROME_SERVER, CLAUDE_TASK_LIST_TOOLS, claudeChrome, claudeCustomized, claudeGrantTools, claudeGrantToolsOffered, claudeOffersNoTaskList } from '../../../shared/tools.js';
import type { RuntimePin } from './binary-identity.js';
import { claudeSignal } from './limit-signals.js';
import { MCP_WAIT_NAMED, MCP_WAIT_SHOWN_MS } from '../../../shared/timing.js';

// disableSkillShellExecution: a plugin keeps its own frontmatter, and inline shell runs before any hook sees it (stand-in, 2026-11-01).
const PILOT_SETTINGS = { syncClaudeAiPlugins: false, syncClaudeAiSkills: false, disableClaudeAiConnectors: true, disableSkillShellExecution: true };
const PILOT_CUSTOMIZATIONS: Partial<Options> = { skills: [], plugins: [], allowedTools: [], settings: PILOT_SETTINGS };
// Compiled into the 2.1.285 binary and registered at every start (its builtin plugin initializer); no setting removes
// them. The live trial's init reported agents-md and telemetry with path "builtin" and source "<name>@builtin"
// (2026-10-10). Since 2026-11-11 another name in exactly that shape is taken as a newer build's own (it runs, and the
// turn's policy lists it as not reviewed); any other plugin, path or source is a customization and stops the turn.
const CLAUDE_BUILTIN_PLUGINS = new Set(['cc-plugin-sec-default', 'cc-plugin-agents-md', 'cc-plugin-telemetry']);

/**
 * The Claude Code builds this adapter's restrictions were measured on (2.1.285: the live trial of 2026-10-10 and the
 * measurements of 2026-11-01). They decide nothing about running (the owner, 2026-11-11): a managed turn runs the installed Claude Code (service.ts claudeSetup; the Agent SDK's bundled build only
 * when none is installed, or as the one fallback before input), any build runs when its help lists the flags the turn
 * passes (CLAUDE_CONTRACT) and it confirms the turn's policy before and after input, and on a build not listed here the
 * turn's card says which of Claude Code's own guarantees were not measured on it, until a person measures it and adds it.
 */
export const CLAUDE_MEASURED: readonly string[] = ['2.1.285'];
/**
 * The flags a managed turn makes Claude Code take, as its help lists them (a commander page): the adapter's own switches
 * (claudeLaunchFlags) and the ones the Agent SDK passes for the options below (sdk.mjs 0.3.285: --setting-sources=,
 * --strict-mcp-config, --permission-mode, --permission-prompts, --tools, --disallowedTools). No value is checked: the
 * adapter passes --permission-mode "default", which 2.1.285 accepts but does not list among its choices, and its help names
 * --permission-prompts "host" in prose, not in a list of choices (Claude Code rejects a value it does not take itself,
 * measured 2026-11-11). restricts: what a confined agent (any but one that runs open, claudeRunsOpen) is refused for on
 * its last build, or moved to the bundled one for, when its help lacks it; anything else missing is said and the turn runs.
 */
export const CLAUDE_CONTRACT: CliContract = {
  pages: [{ name: '', args: ['--help'] }],
  flags: { '': ['--restricted', '--safe-mode', '--disable-slash-commands', '--chrome', '--strict-mcp-config', '--setting-sources', '--permission-mode', '--permission-prompts', '--tools', '--disallowedTools'] },
  values: {},
  valued: ['--setting-sources', '--permission-mode', '--permission-prompts', '--tools', '--disallowedTools'],
  subcommands: {},
  restricts: {
    '--restricted': 'restricted mode: its file tools confined and your settings files ignored', '--safe-mode': 'safe mode: your customizations left out',
    '--disable-slash-commands': 'slash commands switched off', '--strict-mcp-config': 'only the MCP servers named for it', '--setting-sources': 'no settings file read',
    '--permission-mode': 'the mode in which it asks before it acts', '--permission-prompts': 'its permission prompts answered by Lattice Aspect',
    '--tools': 'the tools its configuration gives it', '--disallowedTools': 'the tools its configuration takes away',
  },
  usedBy: {
    '--restricted': 'every turn', '--safe-mode': 'everyday agents with nothing customized and no attached context', '--disable-slash-commands': 'agents with no skills, commands or plugins',
    '--chrome': 'agents with browser use', '--strict-mcp-config': 'every turn', '--setting-sources': 'every turn', '--permission-mode': 'every turn',
    '--permission-prompts': 'every turn', '--tools': 'every turn', '--disallowedTools': 'every turn',
  },
};
/** The part of a turn's command line CLAUDE_CONTRACT covers, from the options the adapter gives the SDK. */
export function claudeCommandLine(o: Pick<Options, 'extraArgs' | 'settingSources' | 'strictMcpConfig' | 'permissionMode' | 'permissionPrompts' | 'tools' | 'disallowedTools'>): string[] {
  return [...Object.keys(o.extraArgs ?? {}).map(k => `--${k}`), ...(o.settingSources ? [`--setting-sources=${o.settingSources.join(',')}`] : []), ...(o.strictMcpConfig ? ['--strict-mcp-config'] : []),
    ...(o.permissionMode ? ['--permission-mode', o.permissionMode] : []), ...(o.permissionPrompts ? ['--permission-prompts', String(o.permissionPrompts)] : []), ...(o.tools ? ['--tools', Array.isArray(o.tools) ? o.tools.join(',') : 'default'] : []), ...(o.disallowedTools?.length ? ['--disallowedTools', o.disallowedTools.join(',')] : [])];
}
/** Claude Code's help, kept per executable and build (cli-checks.ts), asked with the environment its --version is. */
/** Builds already told to be other than the one the Agent SDK was made with (program, build and SDK), for the service's life. */
const SDK_BUILD_SAID = new Set<string>();
function claudeChecks(binary: ResolvedBinary, env: NodeJS.ProcessEnv, version: string): Promise<CliChecks> {
  const ask = claudeAskEnvironment(binary, env);
  return probeChecks(checksKey(probeKey('claude', binary, ask), version), binary, ask, CLAUDE_CONTRACT, version, 20_000);
}

// 0.3.285 implements this control and ships its schema, but omits it from Query's public interface.
// Keep the compatibility shim narrow; absent methods or incomplete responses refuse before input.
async function pilotHooks(q: Query, grants: { customized?: boolean; pluginHooks?: boolean } = {}): Promise<void> {
  const control = (q as unknown as { getHooksListing?: () => Promise<unknown> }).getHooksListing;
  if (typeof control !== 'function') throw coded('This app\'s Claude SDK does not offer its hook control. No input was submitted.', 'UNSUPPORTED');
  verifyClaudePilotHooks(await boundedControl(control.call(q)), grants);
}

/** The CLI switches for a turn. Safe mode also drops every server in --mcp-config (measured 2026-11-01), so an agent with a named
 * server, or a turn that carries attached context (its bridge is an --mcp-config server too), runs without it; the slash-command switch, --restricted, the strict MCP configuration and the init checks stay. */
export const claudeLaunchFlags = (o: { chrome: boolean; customized: boolean; profile: boolean; namedMcp: boolean }): Record<string, null> => ({
  restricted: null, ...(o.chrome ? { chrome: null } : {}), ...(o.customized ? {} : { 'disable-slash-commands': null, ...(o.profile && !o.namedMcp ? { 'safe-mode': null } : {}) }),
});
/** How long a turn waits for the MCP servers named for its agent to finish connecting before it sends the message. */
const NAMED_MCP_WAIT_MS = 30_000;
async function boundedControl<T>(promise: Promise<T>, timeout = 30_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(coded('Claude control request timed out; outcome is unknown.', 'UNKNOWN')), Math.max(1, timeout)); })]); }
  finally { clearTimeout(timer); }
}

/**
 * The SDK's runtime process, owned by this service. With a generation (a managed turn; Herdr H1, 2026-11-06) each one
 * runs in that generation's own Windows job (runtime-job.ts): attached as soon as it is spawned, with what it already
 * started (stdio MCP servers during initialisation) adopted by parent chain at the attach and once more right before
 * input; on a Trusted turn that did not wait for its named servers, again as each of them comes up and when their watch
 * ends (2026-11-16, start(): watchLate). Since then Stop, Quit and the watchdog end those MCP servers and whatever else the turn started in the job,
 * which they did not before (only the direct runtime ended); a normal finish still ends none of them. The model listing
 * (no generation) runs without a job, as before.
 */
export function ownedTransport(binary: ResolvedBinary, environment: () => NodeJS.ProcessEnv, custodyActionId?: string, generation?: string, onStderrLine?: (line: string) => void) {
  const children = new Map<ChildProcess, ReturnType<typeof ownedProcess>>();
  const owners = () => [...children.values()];
  /** The transports still running when a forced end came (end): the whole job was ended only if each of theirs was. */
  let forcedOwners: Array<ReturnType<typeof ownedProcess>> | undefined;
  let closing: Promise<void> | undefined;
  let assertPinned: RuntimePin | undefined;
  return {
    pin: (check: RuntimePin) => { assertPinned = check; },
    assertPinned: () => assertPinned?.(),
    verifyPinned: () => assertPinned?.verify(),
    spawn: (opts: Parameters<NonNullable<Options['spawnClaudeCodeProcess']>>[0]) => {
      assertProcessScopeOpen(); assertPinned?.(); const sp = spawnArgs(binary, opts.args);
      if (opts.env?.CLAUDE_CODE_ENTRYPOINT !== undefined && opts.env.CLAUDE_CODE_ENTRYPOINT !== 'sdk-ts') throw coded('Unexpected SDK entrypoint bookkeeping; no runtime started.', 'UNSUPPORTED');
      const env = { ...environment(), CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', ...(process.versions.electron && sp.file === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
      // The job's key is the generation (a further transport of the same turn: <generation>:<n>, covered by a forced end).
      const n = children.size, executable = (() => { try { return fs.realpathSync.native(sp.file); } catch { return sp.file; } })();
      const key = generation ? (n ? `${generation}:${n}` : generation) : undefined;
      // started off the service's thread when it can be (runtime-starter.ts): the SDK gets the same child, its stdio at once
      const child = spawnRuntime('claude', sp, { cwd: opts.cwd, env, signal: opts.signal }, { ...(key ? { key } : {}), executable });
      const owner = ownedProcess(child, undefined, custodyActionId, key && !sp.shell && process.platform === 'win32' ? { jobs: runtimeJobs, key, executable } : undefined);
      // each line it writes on stderr, for the one shape a turn looks for (the name of an option of its own that the build
      // refused at its start); nothing is kept
      if (onStderrLine) child.stderr?.on('data', (chunk: Buffer | string) => { for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) onStderrLine(line.slice(0, 400)); });
      children.set(child, owner); void owner.own().catch(() => undefined); return child;
    },
    close: () => closing ??= Promise.all(owners().map(owner => owner.close())).then(() => undefined).catch(error => { closing = undefined; throw error; }),
    // The job is attached before the exact identity is recorded, so the identity and the job describe one process.
    identify: (sink: RuntimeSink) => Promise.all(owners().map(async owner => { await owner.own(); await owner.identify(sink.process); })).then(() => undefined),
    liveIdentities: () => owners().map(owner => owner.currentIdentity()).filter((id): id is NonNullable<typeof id> => id !== undefined),
    adopt: () => Promise.all(owners().map(owner => owner.adopt())).then(() => undefined),
    end: () => { forcedOwners ??= owners().filter(owner => !owner.isClosed()); return Promise.all(owners().map(owner => owner.end())).then(() => undefined); },
    exited: () => Promise.all(owners().map(owner => owner.exited)).then(() => undefined),
    cleanupCause: () => { const causes = owners().map(owner => owner.cleanupCause()); return causes.find(cause => cause !== 'cooperative') ?? 'cooperative'; },
    /** One transport (the SDK starts one per query): its job evidence. Several: only a job every one of them had, and the
     * whole job ended (endedJob) only when a forced end ended the job of each one still running (third review, 2). */
    tree: (): RuntimeTree | undefined => {
      const trees = owners().map(owner => owner.tree());
      if (trees.length === 1) return trees[0];
      if (!trees.length || trees.some(t => t?.job !== 'attached')) return trees.length ? { job: 'unavailable' } : undefined;
      const exits = trees.map(t => t!.atExit), ended = !!forcedOwners?.length && forcedOwners.every(owner => owner.tree()?.endedJob === true);
      return { job: 'attached', ...(exits.every(Boolean) ? { atExit: { live: exits.reduce((sum, e) => sum + e!.live, 0), at: new Date().toISOString(), ...(exits.some(e => e!.survivors?.length) ? { survivors: exits.flatMap(e => e!.survivors ?? []).slice(0, 16) } : {}) } } : {}), ...(ended ? { endedJob: true } : {}) };
    },
    endMember: async (member: { pid: number; createdAt: string; executable: string }, helperOnly: boolean) => {
      for (const owner of owners()) { const result = await owner.endMember(member, helperOnly); if (result !== 'not-member' && result !== 'detached') return result; }
      return 'not-member';
    },
  };
}

/** One row per resolved model. The runtime's "Default" alias resolves to the same model as a named row (e.g. Opus 5.5); keep the named label and mark it default rather than hiding it behind the alias. */
export function claudeCatalog(rows: ModelInfo[]) {
  const out: { id: string; label: string; efforts: string[]; images: boolean; aliases?: string[] }[] = [];
  const aliases = new Set<string>();
  // each name the runtime resolved to a row ("opus", "default"), so his settings' `model` is matched to it (cli-defaults.ts)
  const alias = (row: { id: string; aliases?: string[] }, value: string) => { if (value !== row.id && !row.aliases?.includes(value) && (row.aliases?.length ?? 0) < 8) row.aliases = [...(row.aliases ?? []), value]; };
  for (const m of rows.slice(0, 500)) {
    const id = m.resolvedModel ?? m.value, row = out.find(r => r.id === id);
    if (!row) { if (m.value === 'default') aliases.add(id); const made = { id, label: m.displayName, efforts: m.supportedEffortLevels ?? [], images: true }; alias(made, m.value); out.push(made); continue; }
    alias(row, m.value);
    if (aliases.has(id) && m.value !== 'default') { row.label = `${m.displayName} (default)`; aliases.delete(id); }
  }
  return out;
}

/** The host tools' MCP server name: its tools reach Claude as mcp__agentic_os__<name> (2026-10-11). */
export const HOST_SERVER = 'agentic_os';
const WEB = ['WebFetch', 'WebSearch'], SHELL = ['PowerShell', 'Bash'];
/** The file tools whose every result needs this app's scoped check of that exact call (PreToolUse) behind it. */
const FILE_TOOLS = ['Read', 'Write', 'Edit'];
/** The words of a pilot turn stopped by a file-tool result its scoped check never passed. */
export const UNCHECKED_FILE_RESULT = 'Claude produced a file-tool result without an allowed scoped policy callback. Execution stopped for inspection.';
/**
 * What a file tool's result is, against this app's scoped check of that call (the PreToolUse hook, which records each call
 * it decided by its tool_use_id):
 * - 'checked': the check allowed this exact call, or refused it and the result is the refusal (an error result);
 * - 'refused-by-claude': the check was never asked about this call and the result is an error, so Claude Code refused the
 *   call itself before asking (2026-12-01, first real turn: an Edit whose old_string and new_string were the same came
 *   back 3 ms after it was proposed as `{"is_error":true,"content":"<tool_use_error>No changes to make: ..."}`, with no
 *   hook call: Claude Code checks a tool's input, `validateInput`, before its PreToolUse hooks, and a call refused there
 *   never runs, so nothing was read or written). Decided by the result's own `is_error` and the missing check, never by
 *   its words;
 * - 'unchecked': any other result, a success above all, that the check did not allow: the guard stops the turn.
 * Not a file tool: always 'checked' (the check covers it before it runs, and its result carries no file content).
 */
export function claudeFileResult(name: string | undefined, checked: { name: string; allowed: boolean } | undefined, isError: boolean): 'checked' | 'refused-by-claude' | 'unchecked' {
  if (!name || !FILE_TOOLS.includes(name)) return 'checked';
  if (checked?.name === name && (checked.allowed || isError)) return 'checked';
  return !checked && isError ? 'refused-by-claude' : 'unchecked';
}
/** A tool result's text as Claude Code gave it, without the `<tool_use_error>` wrapper it puts around an error. */
const resultWords = (content: unknown): string | undefined => typeof content === 'string' ? content.replace(/^\s*<tool_use_error>([\s\S]*)<\/tool_use_error>\s*$/, '$1').slice(0, 4000) : undefined;
/**
 * A command request's detail in its parts (2026-12-01, after the second real turn of the agent-work experience drew the
 * app's notes inside the command's block): the agent's own description, the command exactly as it would run, and the app's
 * notes (the network setting when the request is also about the network, then that it runs without a sandbox), each a line
 * of its own. Display only: the request's detail is built as before beside it, and no decision is made on these. Undefined
 * for any tool but a shell's. network: the agent's network setting in words, when the request is about the network.
 */
export function claudeRequestParts(name: string, args: Record<string, unknown>, network?: string): RequestParts | undefined {
  if (FILE_CHANGE_TOOLS.includes(name)) return claudeFileParts(name, args);
  if (!SHELL.includes(name)) return undefined;
  const about = typeof args.description === 'string' && args.description.trim() ? args.description : undefined;
  return { ...(about ? { about } : {}), command: String(args.command ?? ''), notes: [...(network ? [`Network for this agent is "${network}".`] : []), 'Runs as you without an operating-system sandbox.'] };
}
/** Claude Code's tools that change a file, whose requests carry the file and the change as parts. */
const FILE_CHANGE_TOOLS = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'];
/** How much of a file change a request's parts keep (record-text.ts, shared with the ACP runtimes' requests since 2026-12-01). */
export { REQUEST_PART_TEXT, REQUEST_PART_BUDGET, REQUEST_PART_CHANGES };
/**
 * A file tool's request in its parts (2026-12-01, after the third real turn drew an Edit's arguments as raw JSON on its
 * card): the file's whole path, and the change as old and new text (an Edit's one, a MultiEdit's each, with replace_all as
 * all), a Write's content, or a NotebookEdit's new cell source with what it does to the cell as a note. Bounded
 * (REQUEST_PART_TEXT, REQUEST_PART_BUDGET, REQUEST_PART_CHANGES), cut set when anything was left out. Display only, as the
 * command's parts are: the detail, the decisions, the payload and its digest are built from the arguments as before.
 * Undefined when the arguments name no file.
 */
export function claudeFileParts(name: string, args: Record<string, unknown>): RequestParts | undefined {
  const file = typeof args.file_path === 'string' && args.file_path.trim() ? args.file_path : typeof args.notebook_path === 'string' && args.notebook_path.trim() ? args.notebook_path : undefined;
  if (!file) return undefined;
  let room = REQUEST_PART_BUDGET, cut = false;
  const keep = (v: unknown): string => {
    const s = typeof v === 'string' ? v : '', n = Math.max(0, Math.min(s.length, REQUEST_PART_TEXT, room));
    if (n < s.length) cut = true;
    room -= n;
    return s.slice(0, n);
  };
  const out: RequestParts = { file };
  if (name === 'Edit' || name === 'MultiEdit') {
    const raw = name === 'Edit' ? [args] : Array.isArray(args.edits) ? args.edits.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];
    if (raw.length > REQUEST_PART_CHANGES) cut = true;
    out.changes = raw.slice(0, REQUEST_PART_CHANGES).map((x) => ({ old: keep(x.old_string), new: keep(x.new_string), ...(x.replace_all === true ? { all: true as const } : {}) }));
  } else if (name === 'Write') out.content = keep(args.content);
  else {
    const mode = args.edit_mode === 'insert' ? 'insert' : args.edit_mode === 'delete' ? 'delete' : 'replace';
    const cell = typeof args.cell_id === 'string' && args.cell_id.trim() ? ` ${args.cell_id.slice(0, 80)}` : '';
    if (mode !== 'delete') out.content = keep(args.new_source);
    out.notes = [mode === 'insert' ? `Inserts a new ${args.cell_type === 'markdown' ? 'markdown ' : ''}cell${cell ? ` after cell${cell}` : ''}.` : mode === 'delete' ? `Deletes cell${cell || ' (the one named)'}.` : `Replaces the source of cell${cell || ' (the one named)'}.`];
  }
  return cut ? { ...out, cut: true } : out;
}
/**
 * Claude Code's own tool search (2026-11-13, tools on demand; the owner: "Yes, build it"). Claude Code keeps MCP tools'
 * definitions out of the prompt by default and puts only their names in it; the model loads the ones it needs with its
 * built-in ToolSearch and calls them by their own names. It does so only when ToolSearch is among the turn's tools: a --tools
 * list that leaves it out withholds it ("not on this session's --tools list ... withheld. Name it in --tools to offer it") and
 * turns tool search off ("ToolSearchTool is not available"), so every definition of every named server went up front with
 * every model call (read from the code of 2.1.322 and of the bundled 2.1.285; a Trusted turn with every server was measured
 * at 236k to 255k tokens before its first word). A turn that hands Claude MCP servers whose tools can wait (the owner's named
 * servers, Claude in Chrome) names it; Agentic OS's own small servers stay loaded (alwaysLoad). A tool found this way is the
 * same tool: its call carries its own name and is checked exactly as before (PreToolUse, canUseTool, levels, approvals), and
 * the search reaches only the tools the turn was given (its strict MCP configuration and its --tools list).
 */
export const CLAUDE_TOOL_SEARCH = 'ToolSearch';
/** Whether a turn offers Claude Code's tool search: it hands MCP servers whose tools may be found on demand. */
export function claudeToolSearch(spec: Pick<RuntimeSpec, 'config'>): boolean {
  return !!(spec.config.mcp?.length || spec.config.mcpRead?.length || claudeChrome(spec.config.grants));
}
/**
 * Whether a turn's message waits for the MCP servers named for its agent to finish connecting (2026-11-16, at the owner's
 * word: set up the fix for Claude's MCP wait; it held his real turns' messages 2.3 to 6 s). Every turn did since 2026-11-01,
 * when a turn that started first never saw a slow server's tools: its tool list was fixed when it began. With tool search
 * (claudeToolSearch) a tool is found when the agent searches for it, so a server that connects a few seconds after the
 * message went in can still be found. A turn of a Trusted agent (claudeRunsOpen: runsTrusted, the rule the Codex
 * counterpart reads) that names tool search therefore does not wait for them: they are watched beside the turn instead
 * (start(): watchLate). Agentic OS's own servers, its host tools and the context bridge, are waited for and checked before
 * input either way. Below Trusted, or with no tool search, the message waits as before.
 */
export function claudeHoldsForNamedMcp(spec: Pick<RuntimeSpec, 'config'>): boolean {
  return !(claudeRunsOpen(spec) && claudeToolSearch(spec));
}
/** How often the servers a turn did not wait for are looked at while it runs (start(): watchLate). */
const LATE_MCP_LOOK_MS = 250;
const lateSeconds = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
/**
 * The line an MCP server a Trusted turn did not wait for gets in the turn's activity, once (2026-11-16), from what Claude
 * reports: when it came up after the message went in; connected, with the tools Claude's MCP client reports for it and how
 * many of them Claude's context then lists (the tools a search can find: listed); or failed, or something else; or still
 * connecting when its watch gave up (limit). toolSearch false: Claude Code's init did not list its tool search for this
 * turn. Names only the owner's own server, never a tool.
 */
export function claudeLateMcpLine(o: { name: string; status: string; ms: number; tools?: number; listed?: { all: number; deferred: number }; toolSearch?: boolean; limit?: boolean }): string {
  const who = `${o.name}, an MCP server named for this agent,`, after = `${lateSeconds(o.ms)} after the message went in`;
  if (o.limit) return `${who} was still connecting ${after} and is no longer watched; the turn goes on without waiting for it.`;
  if (o.status === 'connected') {
    const tools = o.tools === undefined ? 'its tools not counted' : `with ${o.tools} tool${o.tools === 1 ? '' : 's'}`;
    const listed = !o.listed ? '; whether Claude\'s context listed them was not reported' : o.listed.all ? `; Claude's context then listed ${o.listed.all} of them${o.listed.deferred ? `, ${o.listed.deferred} left out of the prompt for its tool search to find` : ''}` : '; Claude\'s context did not list them yet, so its tool search may not find them in this turn';
    return `${who} connected ${o.ms < 100 ? 'by the time the message went in' : after}, ${tools}${listed}${o.toolSearch === false ? '; Claude Code did not report its tool search for this turn, so they may reach the agent only on its next turn' : ''}.`;
  }
  const what = o.status === 'failed' ? 'failed' : o.status === 'needs-auth' ? 'needed a sign-in' : o.status === 'disabled' ? 'was switched off' : o.status === 'not reported' ? 'was no longer reported by Claude' : `was reported ${o.status.slice(0, 40)}`;
  return `${who} ${what} ${after}; the turn goes on without its tools.`;
}
/** How many of a server's tools Claude's context usage lists (its mcpTools, by mcp__<server>__ name), and how many of
 * those it keeps out of the prompt for tool search (isLoaded false); undefined when it lists no MCP tools at all. */
function lateListed(usage: unknown, server: string): { all: number; deferred: number } | undefined {
  const list = (usage as { mcpTools?: unknown } | undefined)?.mcpTools;
  if (!Array.isArray(list)) return undefined;
  const mine = list.filter((t: unknown) => (typeof t === 'string' ? t : String((t as { name?: unknown } | null)?.name ?? '')).startsWith(`mcp__${server}__`));
  return { all: mine.length, deferred: mine.filter((t: unknown) => (t as { isLoaded?: unknown } | null)?.isLoaded === false).length };
}
/** The longest a late adoption is waited for (start(): watchLate): the turn's end waits for the last one at most this long. */
const LATE_ADOPT_MS = 3_000;
/** Why a tool search call does not run, or undefined. Only its query and limit are checked (it reads the definitions of the
 * turn's own tools and runs nothing), so a field a later build adds does not stop the agent finding its tools. */
const toolSearchProblem = (input: Record<string, unknown>): string | undefined => typeof input.query !== 'string' || !input.query.trim() || input.max_results !== undefined && !(Number.isInteger(input.max_results) && (input.max_results as number) > 0) ? 'Tool input does not match the tool search schema: a query, and optionally max_results.' : undefined;
/**
 * What a turn's prompt is made of before input (tools on demand), from the context usage Claude Code reports before the
 * message goes: each category's name (Claude Code's own labels: System prompt, System tools, MCP tools, MCP tools (deferred),
 * Messages, Free space...) and tokens, and its MCP tools as counts and tokens. Numbers only: no tool, file or skill name, no path
 * and no content. undefined: nothing usable was reported.
 */
export function claudeContextDetail(usage: unknown): { text: string; detail: Record<string, unknown> } | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Record<string, unknown>, num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
  const categories = (Array.isArray(u.categories) ? u.categories : []).slice(0, 24).filter((c): c is Record<string, unknown> => !!c && typeof c === 'object' && typeof (c as { name?: unknown }).name === 'string')
    .map(c => ({ name: String(c.name).slice(0, 60), tokens: num(c.tokens) ?? 0, ...(typeof c.kind === 'string' ? { kind: c.kind.slice(0, 16) } : {}), ...(c.isDeferred === true || c.kind === 'deferred' ? { deferred: true } : {}) }));
  const mcp = (Array.isArray(u.mcpTools) ? u.mcpTools : []).filter((t): t is Record<string, unknown> => !!t && typeof t === 'object'), later = mcp.filter(t => t.isLoaded === false);
  const sum = (list: Array<{ tokens?: unknown }>) => list.reduce((n, t) => n + (num(t.tokens) ?? 0), 0);
  const total = num(u.totalTokens), max = num(u.maxTokens);
  if (total === undefined && !categories.length && !mcp.length) return undefined;
  const inPrompt = sum(categories.filter(c => /^MCP tools/.test(c.name) && !c.deferred)), deferred = sum(categories.filter(c => /^MCP tools/.test(c.name) && c.deferred));
  const n = (v: number) => v.toLocaleString('en-US');
  return {
    text: `Claude's prompt before input: ${total === undefined ? 'its size not reported' : `${n(total)} tokens${max ? ` of ${n(max)}` : ''}`}; MCP tool definitions ${n(inPrompt)} tokens in it${deferred ? `, ${n(deferred)} more left out until a tool is searched for` : ''}.`,
    detail: { ...(total !== undefined ? { totalTokens: total } : {}), ...(max !== undefined ? { maxTokens: max } : {}), ...(num(u.percentage) !== undefined ? { percentage: num(u.percentage) } : {}), categories, mcpTools: { count: mcp.length, tokens: sum(mcp), deferred: later.length, deferredTokens: sum(later) },
      ...(Array.isArray(u.systemTools) ? { systemTools: u.systemTools.length } : {}), ...(Array.isArray(u.deferredBuiltinTools) ? { deferredBuiltinTools: u.deferredBuiltinTools.length } : {}), ...(Array.isArray(u.memoryFiles) ? { memoryFiles: u.memoryFiles.length } : {}) },
  };
}
/** The prompt of a turn's first model call as the provider counted it (an assistant message's usage), said once a turn:
 * what was not cached, read from the provider's cache and written to it, in tokens. undefined: no usage in it. */
export function claudePromptUsage(usage: unknown): { text: string; detail: Record<string, number> } | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Record<string, unknown>, num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  const input = num(u.input_tokens), read = num(u.cache_read_input_tokens), written = num(u.cache_creation_input_tokens), total = input + read + written;
  if (!total) return undefined;
  const n = (v: number) => v.toLocaleString('en-US');
  return { text: `Claude's first model call this turn: a prompt of ${n(total)} tokens (${n(read)} read from the provider's cache, ${n(written)} written to it, ${n(input)} not cached).`, detail: { promptTokens: total, inputTokens: input, cacheReadInputTokens: read, cacheCreationInputTokens: written } };
}
/**
 * The tools a configuration gives Claude here (2026-10-11, unified permissions): file tools by role and filesystem mode;
 * the shell only in Standard Local for a role that writes; web fetch and search when its network is not off; Agentic
 * OS's own host tools. Trusted in Standard Local has its Edit role's tools in any role (the owner, 2026-11-12, after his Trusted
 * reviewer had no shell: shared/access.ts editingTools): Edit, Write, PowerShell, Bash and, when ticked, notebook edits.
 * required: what the runtime must report for the turn to run as configured.
 */
export function claudeTools(spec: Pick<RuntimeSpec, 'config' | 'hostTools'>, profile: boolean): { allowed: string[]; required: string[] } {
  const standard = effectiveAccess('claude', spec.config) === 'standard', write = editingTools('claude', spec.config), network = effectiveNetwork(spec.config) !== 'off';
  const required = ['Read', 'AskUserQuestion', ...(write ? ['Edit', 'Write'] : [])];
  // Tool grants (2026-10-30, shared/tools.ts): the native tools each granted group adds; notebook edits only with its Edit role's tools.
  const granted = claudeGrantTools(spec.config.grants).filter(t => t !== 'NotebookEdit' || write);
  // tools on demand (2026-11-13): Claude Code's own tool search, never required (a build without it sends every definition, as before)
  // TaskStop with the shell (2026-11-20): what stops a background shell it started (and a background subagent, granted)
  const shellTools = standard && write ? [...SHELL, ...(granted.includes('TaskStop') ? [] : ['TaskStop'])] : [];
  const allowed = [...required, ...(standard || !profile ? ['Grep'] : []), ...(standard ? ['Glob'] : []), ...shellTools, ...(network ? WEB : []), ...granted, ...(claudeToolSearch(spec) ? [CLAUDE_TOOL_SEARCH] : []), ...(spec.hostTools?.specs ?? []).map(t => `mcp__${HOST_SERVER}__${t.name}`)];
  return { allowed, required };
}
/** Kept processes' limit (kept-processes.ts, 2026-11-20): a turn's first background shell becomes a kept process of its
 * conversation if it outlives the turn, so it is refused, with a sentence the agent sees, when the conversation or the app
 * has no room left; later ones of the same turn share its job, and so its kept entry. Nothing older is stopped for room. */
export function keptRoomProblem(spec: Pick<RuntimeSpec, 'keptRoom'>, name: string, input: Record<string, unknown>, startedThisTurn: number): string | undefined {
  if (!SHELL.includes(name) || input.run_in_background !== true || startedThisTurn > 0 || !spec.keptRoom) return undefined;
  const room = spec.keptRoom();
  return !room.conversation ? KEPT_FULL(true) : !room.all ? KEPT_FULL(false) : undefined;
}
/** Tools this configuration does not give Claude (subagents, notebooks, skills and the rest unless granted). */
export function claudeDisallowed(allowed: string[], profile: boolean): string[] {
  return ['Glob', 'Bash', 'PowerShell', 'Agent', 'Task', 'TaskStop', 'WebFetch', 'WebSearch', 'NotebookEdit', ...CLAUDE_TASK_LIST_TOOLS, 'EnterPlanMode', 'ExitPlanMode', ...(profile ? ['Grep', 'Skill'] : [])].filter(t => !allowed.includes(t));
}
/** Tools a grant adds that carry no path (2026-10-30): allowed when granted, with the input checks below. The task-list
 * tools under each of their names (2026-12-01, shared/tools.ts CLAUDE_TASK_LIST_TOOLS): they keep the agent's own list. */
const GRANT_PLAIN = [...CLAUDE_TASK_LIST_TOOLS, 'EnterPlanMode', 'ExitPlanMode', 'Agent', 'Task', 'TaskStop', 'Skill'];
/** A subagent inherits this agent's tool policy and approvals: it may not choose its own permission mode, join a team or
 * leave this folder (a worktree or remote isolation). It may run in the background (2026-11-20): it runs inside Claude Code's
 * own process, in the turn's job, and each of its tool calls is checked as this agent's are; Stop, Quit and the watchdog end
 * that job whole (runtime-job.ts), as for anything else the agent starts. */
export function subagentProblem(input: Record<string, unknown>): string | undefined {
  if (input.mode !== undefined && input.mode !== 'default' && input.mode !== 'plan') return 'A subagent cannot choose its own permission mode: it works with the permissions of this agent.';
  if (input.isolation !== undefined || input.team_name !== undefined) return 'Subagents work in the folder of this agent, without worktree, remote or team isolation.';
  return undefined;
}
/** The user's MCP server (2026-10-13, ManagedConfig.mcp) a tool name belongs to, when that server is named for this agent.
 * Names never contain "__" (shared/access.ts), so mcp__<server>__<tool> splits one way. */
export function grantedMcpServer(spec: Pick<RuntimeSpec, 'config'>, name: string): string | undefined {
  return [...(spec.config.mcp ?? []), ...(spec.config.mcpRead ?? []), ...(claudeChrome(spec.config.grants) ? [CLAUDE_CHROME_SERVER] : [])].find(server => name.startsWith(`mcp__${server}__`) && name.length > server.length + 7);
}
/** Why a tool of a server this turn holds to reading may not run (upgrade plan 4b.5): it is not one the owner marked as
 * reading. undefined: it may, or the server is not held to reading. */
export function heldToReading(spec: Pick<RuntimeSpec, 'config' | 'mcpReadTools'>, server: string, name: string): string | undefined {
  if (!spec.config.mcpRead?.includes(server)) return undefined;
  const tool = name.slice(`mcp__${server}__`.length), reads = spec.mcpReadTools?.[server] ?? [];
  return reads.includes(tool) ? undefined : `${server} is held to reading for this agent, and ${tool} is not one of the tools you marked as reading (Connections, MCP servers), so it was refused before it ran.`;
}
const RESOURCE_HELPERS = ['ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool'];
/** The two tools of the context bridge (context-bridge.ts), the only ones accepted from it. */
const CONTEXT_BRIDGE_TOOL = /^mcp__agentic_context__(read_context|search_context)$/;
// Attachment folders (2026-11-07) join the read roots only: a write there is never allowed.
const roots = (spec: RuntimeSpec, write: boolean) => [spec.cwd, ...(spec.config.locations ?? []).filter(l => l.write || !write).map(l => l.path), ...(write ? [] : spec.attachmentRoots ?? [])];
/**
 * Whether this agent runs open (2026-11-11, from the owner’s rule that his own agents run open): set to Trusted, with Standard
 * Local access, so it runs its own commands unconfined and could read any file its account can anyway; in any role since
 * 2026-11-12, when Trusted gave every role its shell (shared/access.ts runsTrusted). Its file tools then reach the settings
 * folders of its projects (.git, .claude, .config and the like) too; only the credential stores themselves stay closed
 * (path-policy.ts settingsFolderRefused). Any other agent is confined.
 */
export function claudeRunsOpen(spec: Pick<RuntimeSpec, 'config'>): boolean {
  return runsTrusted('claude', spec.config);
}
/** What a confined agent is told when only a settings folder's name keeps it out (the agent running open would be let in). */
export const SETTINGS_FOLDERS_CLOSED = 'Settings folders such as .git and .claude stay closed to this agent\'s file tools: Lattice Aspect opens them only to an agent set to Trusted in Standard Local, which runs its own commands, since it could read them that way anyway.';
/**
 * What a read never opens (2026-11-11; a leftover of the third review of 2026-11-10: Read of the app's own code was refused
 * while a Grep there showed its lines): the folders that hold the owner's secrets or private data, exactly those a search
 * never walks into (spec.searchProtected). The app's own code and the runtime's folder hold nothing secret: they stay closed
 * to work, writes, deletes and moves (spec.protectedRoots), and are read as they are searched (managed/service.ts
 * privateRoots says the same of a toolchain grant). A spec without the named list keeps every protected root closed.
 */
export function readClosed(spec: Pick<RuntimeSpec, 'protectedRoots' | 'searchProtected'>): readonly string[] | undefined {
  return spec.searchProtected ? spec.searchProtected.map(p => p.path) : spec.protectedRoots;
}
/** The canonical path a file tool may use, or undefined (refused). Project Restricted: its folder and approved locations.
 * Standard Local: reads anywhere outside the private locations (readClosed); writes in its folder and approved writable
 * locations. The vault keeps its own rules whatever `open` says (vaultNote, vaultNoteWrite). */
function claudePath(spec: RuntimeSpec, name: string, raw: unknown, open = claudeRunsOpen(spec)): string | undefined {
  const write = name === 'Edit' || name === 'Write' || name === 'NotebookEdit';
  if (!write && effectiveAccess('claude', spec.config) === 'standard') return canonicalReadable(spec.cwd, raw, readClosed(spec), open) ?? vaultNote(spec, name, raw);
  return canonicalInRoots(roots(spec, write), raw, spec.protectedRoots, open) ?? (name === 'Edit' || name === 'Write' ? vaultNoteWrite(spec, name, raw) : undefined);
}
/** Why a path was refused, said plainly when the path asked for names a settings folder and only that kept a confined agent
 * out (the open check is run again only then, so any other refusal looks nothing up twice); otherwise `other`. */
function pathRefusal(spec: RuntimeSpec, name: string, raw: unknown, other: string): string {
  if (claudeRunsOpen(spec) || typeof raw !== 'string' || !namesSettingsFolder(path.resolve(spec.cwd, raw))) return other;
  return claudePath(spec, name, raw, true) ? SETTINGS_FOLDERS_CLOSED : other;
}
/**
 * Reading the notes in the vault folder (2026-11-10): while the owner lets agents read the whole vault (spec.vaultRead,
 * decided by the trust model at each turn), a Standard Local Claude's read tools may open them, as Grok's may. Never the
 * vault's .obsidian or .trash folders (or .git and credential-like names, refused everywhere), and one note at a time
 * there: no tool may walk a folder of the vault (review of 2026-11-10: a Glob or a Grep of a folder would list or search
 * .obsidian, .trash, .git and credential-like files, which a pattern cannot be proven to leave out), so Glob and a folder
 * for Read or Grep are refused there; vault_list finds notes. Writes are checked against its own roots, and in the vault only
 * by vaultNoteWrite. An agent that may change the notes directly (spec.vaultWrite; the owner, 2026-11-10) also lists and searches
 * folders there (Glob, and a folder for Read or Grep) with the exclusions kept: never a dot-folder or dot-file on the way
 * (.obsidian, .trash, .git), never a credential-like name, and in the vault a Glob pattern or a Grep filter that names notes
 * only (vaultNoteFilter, checked in claudeToolAllowed).
 */
function vaultNote(spec: RuntimeSpec, name: string, raw: unknown): string | undefined {
  const vault = spec.vaultRead?.path;
  if (!vault) return undefined;
  const spellings = [vault]; try { spellings.push(fs.realpathSync.native(vault)); } catch { /* the stated path only */ }
  const isVault = (p: string) => spellings.some(v => path.resolve(v).toLowerCase() === path.resolve(p).toLowerCase());
  const real = canonicalReadable(spec.cwd, raw, (readClosed(spec) ?? []).filter(p => !isVault(p)));
  const root = real ? spellings.find(v => isInside(v, real)) : undefined;
  if (!real || !root) return undefined;
  const parts = path.relative(root, real).split(/[\\/]/).filter(Boolean), first = parts[0]?.toLowerCase();
  if (spec.vaultWrite) {
    if (parts.some(s => s.startsWith('.'))) return undefined;
    try { const st = fs.statSync(real); return st.isFile() || st.isDirectory() ? real : undefined; } catch { return undefined; }
  }
  if (first === '.obsidian' || first === '.trash' || name === 'Glob') return undefined;
  try { if (!fs.statSync(real).isFile()) return undefined; } catch { return undefined; }
  return real;
}
/**
 * Changing a note in the vault folder directly (the owner, 2026-11-10; spec.vaultWrite, decided by the trust model at each turn:
 * Trusted approvals and a grant to change the notes): Edit on a note that exists, Write on a note that exists or a new one.
 * The path is confined to the vault folder (no links out, no hard links: canonicalManagedPath) and must be a note by
 * vaultPlace: .md, .markdown or .txt, never .obsidian, .git, .trash, any dot-folder or dot-file, a credential-like name or a
 * file that is not a note. The app's other protected folders stay closed. Not NotebookEdit: a notebook is not a note.
 */
function vaultNoteWrite(spec: RuntimeSpec, name: string, raw: unknown): string | undefined {
  const vault = spec.vaultWrite?.path;
  if (!vault || !supportedManagedPath(raw)) return undefined;
  const spellings = vaultSpellings(vault), target = path.resolve(spec.cwd, raw);
  const root = spellings.find(v => isInside(v, target));
  if (!root) return undefined;
  const others = (spec.protectedRoots ?? []).filter(p => !spellings.some(v => path.resolve(v).toLowerCase() === path.resolve(p).toLowerCase()));
  const real = canonicalManagedPath(root, target, others);
  if (!real || vaultPlace(spellings, [target, real]) !== 'note') return undefined;
  let file = false;
  try { file = fs.statSync(real).isFile(); } catch { file = false; }
  return name === 'Edit' && !file ? undefined : real;
}

/** Whether a path is inside the vault folder this agent may change directly (spec.vaultWrite). Its real path is found only
 * through a check of each part (localManagedPath: a link to a network or device target is never followed; review of
 * 2026-11-10), and only for a spelling the path check accepts at all. */
function inWritableVault(spec: RuntimeSpec, raw: unknown): boolean {
  if (!spec.vaultWrite || !supportedManagedPath(raw)) return false;
  const target = path.resolve(spec.cwd, raw), real = localManagedPath(target, true) ?? target;
  return vaultSpellings(spec.vaultWrite.path).some(v => isInside(v, target) || isInside(v, real));
}

/**
 * What a Grep or a Glob of a folder that holds protected locations is told (searchProblem; third review of 2026-11-10):
 * which ones, by their folders and what each is (never what is in them), and how to carry on, so the agent does not guess
 * at the folders in the way. An agent that may change the vault's notes is told it may search inside the vault.
 */
export function searchHoldsMessage(held: readonly ProtectedPlace[], vaultInside = false): string {
  return `This folder holds ${nameProtected(held)}, where no agent's search may go, and a search goes through everything under its folder. Search the folders beside ${held.length === 1 ? 'it' : 'them'} instead, or a folder inside this one that holds none of them${vaultInside ? '; inside your notes vault, search one of its folders with a filter that names notes' : ''}.`;
}
/**
 * Why a Grep or a Glob of this folder is refused, or undefined (review of 2026-11-10): Claude Code passes ripgrep --hidden
 * and leaves out only version-control folders, so a search of a folder that holds a protected location (the vault's parent,
 * the home folder, a drive) read .obsidian's plugin data, token.json or ~/.claude/.credentials.json, whatever the agent's
 * role or approvals. The folder is the one the call names (canonical, and as written) or, for a Glob that names none, the
 * agent's own folder, which Claude Code then lists. A file holds nothing. Refused at every level, Trusted included (path-
 * policy.ts searchReaches), for the locations that hold the owner's secrets or private data (spec.searchProtected: not the
 * app's code or runtime folders, in which nothing is secret); the vault an agent may change directly is not counted when
 * the folder is in it, since there its own rules hold the search to notes (vaultNoteFilter, and "!.*" for a Grep).
 */
function searchProblem(spec: RuntimeSpec, raw: unknown, canonical: string | undefined): string | undefined {
  const named = typeof raw === 'string' && raw.length > 0;
  const stated = named ? path.resolve(spec.cwd, raw) : spec.cwd, real = canonical ?? (named ? undefined : localManagedPath(spec.cwd));
  if (!real) return undefined;
  let folder = false;
  try { folder = fs.statSync(real).isDirectory(); } catch { folder = false; }
  if (!folder) return undefined;
  const vault = spec.vaultWrite ? vaultSpellings(spec.vaultWrite.path) : [];
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const inVault = vault.some(v => isInside(v, real));
  const places = (spec.searchProtected ?? (spec.protectedRoots ?? []).map(p => ({ path: p, what: 'a protected location' }))).filter(p => !(inVault && vault.some(v => same(v, p.path))));
  const held = searchReaches([stated, real], places);
  return held.length ? searchHoldsMessage(held, !!spec.vaultWrite && held.some(h => vault.some(v => same(v, h.path)))) : undefined;
}

/** A folder's or a note's name in a vault filter: letters, digits, '_', '-', '(', ')' and '.', with the wildcards '*' and
 * '?', never starting with '.'. No space: Claude Code's Grep splits its glob on whitespace into several ripgrep globs (a
 * space in a folder's name is matched with '?'). */
const FILTER_NAME = /^[\p{L}\p{N}_\-()*?][\p{L}\p{N}_\-().*?]*$/u;
/** The last part of a vault filter: a name, then one note extension or one brace of them ("*.md", "*.{md,txt}"). */
const FILTER_NOTE = /^(.+)\.(?:([A-Za-z]+)|\{([A-Za-z]+(?:,[A-Za-z]+){0,7})\})$/;
const FILTER_EXTS = VAULT_NOTE_EXTS.map(ext => ext.slice(1));
/**
 * A Glob pattern or a Grep filter for the vault (spec.vaultWrite), as an allow-list (review of 2026-11-10: the deny-list
 * before it let '!*.md' through, which ripgrep reads as "every file but the notes", and '* *.md' or '*,*.md', which Claude
 * Code's Grep splits into a glob for every file and one for notes). Only this form is accepted:
 *  - folders separated by '/', each '**' alone or a name (FILTER_NAME): never one starting with '.', never '..', never an
 *    empty one (no leading, trailing or doubled '/');
 *  - then the note: a name, '.', and md, markdown or txt (any case: ripgrep's globs are case-sensitive, and every case of
 *    those is a note), or one brace of them with no other choice ("{md,txt}", never "{md,}" or "{md,json}");
 *  - nothing else: no '!' (negation), no whitespace and no ',' outside that brace (Claude Code splits on both), no '['
 *    (a class can match '.' or '/'), no '\' (a separator on Windows, an escape elsewhere), no other brace; at most 300
 *    characters and 16 parts.
 * With --hidden (which Claude Code passes to ripgrep for Grep and Glob, read from its bundled build) a wildcard can still
 * match a dot-folder's name: a Grep of a vault folder therefore also gets "!.*" (canonicalClaudeInput), which leaves out
 * every dot-folder and dot-file; a Glob lists names only, and Read refuses what is under a dot-folder.
 */
export function vaultNoteFilter(pattern: unknown): boolean {
  if (typeof pattern !== 'string' || !pattern || pattern.length > 300) return false;
  const parts = pattern.split('/');
  if (parts.length > 16) return false;
  const name = (part: string) => FILTER_NAME.test(part) && !part.includes('**');
  const note = FILTER_NOTE.exec(parts.pop()!);
  if (!note || !name(note[1]!)) return false;
  if (!parts.every(part => part === '**' || name(part))) return false;
  return (note[2] ?? note[3]!).split(',').every(ext => FILTER_EXTS.includes(ext.toLowerCase()));
}
/** What a Grep of a vault folder adds after the agent's filter: ripgrep, with --hidden, would also search .obsidian, .trash
 * and dot-files; "!.*" (a later glob wins, and a folder it leaves out is not entered) keeps them out. Claude Code splits the
 * glob on whitespace (read from its bundled build); were it not to, the whole glob would match nothing, never more. */
export const VAULT_GREP_EXCLUDE = '!.*';
/** A glob that matches its letters in any case: ripgrep's --glob, which Claude Code passes, is case-sensitive on Windows
 * (measured with ripgrep 15.1: "!**\/token.json" left Token.JSON in), and the names it stands for are not. */
const caseless = (glob: string) => glob.replace(/[a-z]/gi, c => `[${c.toLowerCase()}${c.toUpperCase()}]`);
/**
 * What every Grep of a folder adds after the agent's own glob (third review of 2026-11-10, item 7), so that Grep and Read
 * refuse the same names: for a confined agent the folders of PROTECTED_NAMES wherever they are (.git, .claude, .codex,
 * .ssh, .aws, .azure, .config, .kube, .docker; a folder left out is not entered), and for every agent the names that look
 * like they hold credentials (SECRET_FILE_GLOBS, the globs of the patterns Read refuses; GREP_SECRET_EXCLUDES alone for an
 * agent that runs open, grepSuffix), each as a negated glob in letter classes. They cannot be
 * neutralised: Claude Code 2.1.285 splits the glob on whitespace, keeps a token with both braces whole and splits the rest
 * on commas, and passes each as --glob in order (read from its bundled build); a later glob wins, these come last, and
 * Claude Code adds only further exclusions after them. None holds a space, a comma or a brace. Measured with ripgrep 15.1
 * on a temporary folder: with them, a Grep of a project found its code and notes and none of token.json, Token.JSON, .env,
 * .ENV.local, .ssh, .SSH, .claude or server.PEM, also after the agent's own "*.json" or "**\/*". What remains: a file with
 * several hard links, which Read refuses and ripgrep cannot tell; and Glob, which takes one glob and lists such names
 * (never their contents, which Read still refuses).
 */
export const GREP_SECRET_EXCLUDES: readonly string[] = SECRET_FILE_GLOBS.map(g => `!${caseless(g)}`);
export const GREP_NAME_EXCLUDES: readonly string[] = [...PROTECTED_NAMES.map(n => `!${caseless(n)}`), ...GREP_SECRET_EXCLUDES];
const GREP_NAME_SUFFIX = GREP_NAME_EXCLUDES.join(' '), GREP_SECRET_SUFFIX = GREP_SECRET_EXCLUDES.join(' ');
/** What a Grep of a folder leaves out last: for an agent that runs open (claudeRunsOpen), the credential-like names only,
 * since its file tools reach its projects' settings folders (a search folder holding the home folder's credential stores
 * is refused apart from this, searchProblem); for any other agent, the settings folders as well. */
const grepSuffix = (spec: RuntimeSpec) => (claudeRunsOpen(spec) ? GREP_SECRET_SUFFIX : GREP_NAME_SUFFIX);
/** The agent's own filter of a Grep, without what canonicalClaudeInput adds after it (so the check and the rewrite give the
 * same answer on input that already went through it once). undefined: it gave none. */
const agentGrepFilter = (glob: unknown): unknown => {
  if (typeof glob !== 'string') return glob;
  let g = glob;
  // the longer first: the confined suffix ends with the open one
  for (const suffix of [GREP_NAME_SUFFIX, GREP_SECRET_SUFFIX]) {
    if (g === suffix) { g = ''; break; }
    if (g.endsWith(` ${suffix}`)) { g = g.slice(0, -suffix.length - 1); break; }
  }
  g = g === VAULT_GREP_EXCLUDE ? '' : g.endsWith(` ${VAULT_GREP_EXCLUDE}`) ? g.slice(0, -VAULT_GREP_EXCLUDE.length - 1) : g;
  return g || undefined;
};

/** A web request's host, when it names one this agent may reach (the configured destinations, or any). */
function webHost(spec: RuntimeSpec, input: Record<string, unknown>): { host?: string; problem?: string } {
  if (typeof input.url !== 'string') return { problem: 'Web fetch needs an http or https URL.' };
  let url: URL;
  try { url = new URL(input.url); } catch { return { problem: 'Web fetch needs an http or https URL.' }; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:' || url.username || url.password) return { problem: 'Web fetch takes only plain http or https URLs (no credentials in the address).' };
  if (!domainAllowed(url.hostname, spec.config.domains)) return { problem: `${url.hostname} is outside this agent's network destinations (${spec.config.domains!.join(', ')}).` };
  return { host: url.hostname.toLowerCase() };
}

/** This preset does not enable or claim an OS sandbox. Every tool call is checked here before it runs (PreToolUse). */
export function claudeToolAllowed(spec: RuntimeSpec, name: string, input: Record<string, unknown>): string | undefined {
  if (name === 'AskUserQuestion' || name === 'mcp__agentic_context__read_context' || name === 'mcp__agentic_context__search_context') return undefined;
  // Claude Code's tool search (tools on demand): offered only to a turn with MCP servers to find tools in. It loads the
  // definitions of the turn's own tools; each tool it finds is then called, and checked here, by that tool's own name.
  if (name === CLAUDE_TOOL_SEARCH) return claudeToolSearch(spec) ? toolSearchProblem(input) : 'Tool search is offered only to a turn that has MCP servers to find tools in.';
  if (name.startsWith(`mcp__${HOST_SERVER}__`)) return (spec.hostTools?.specs ?? []).some(t => `mcp__${HOST_SERVER}__${t.name}` === name) ? undefined : 'This Lattice Aspect tool is not available to this agent.';
  // A tool of an MCP server named for this agent: it runs in that server, as the user, outside this path policy. One the
  // turn holds to reading (4b.5) runs only when the owner marked it as reading.
  const server = grantedMcpServer(spec, name);
  if (server) return heldToReading(spec, server, name);
  // write: its Edit role's tools, which Trusted in Standard Local has in any role (2026-11-12, shared/access.ts editingTools)
  const standard = effectiveAccess('claude', spec.config) === 'standard', write = editingTools('claude', spec.config), network = effectiveNetwork(spec.config);
  if (WEB.includes(name)) {
    if (network === 'off') return 'Network is off for this agent: web tools are unavailable.';
    if (name === 'WebFetch') { if (Object.keys(input).some(k => !['url', 'prompt'].includes(k))) return 'Tool input contains an unexpected field for the SDK\'s tool schema.'; return webHost(spec, input).problem; }
    if (Object.keys(input).some(k => !['query', 'allowed_domains', 'blocked_domains'].includes(k)) || typeof input.query !== 'string') return 'Tool input does not match the pinned web search schema.';
    if (spec.config.domains?.length && Array.isArray(input.allowed_domains) && input.allowed_domains.some(d => typeof d !== 'string' || !domainAllowed(d, spec.config.domains))) return `Web search is limited to ${spec.config.domains.join(', ')}.`;
    return undefined;
  }
  if (SHELL.includes(name)) {
    if (!standard || !write) return 'Shell commands are available only to a Claude Standard Local agent whose role writes (Edit or Test) or that is set to Trusted (every tool in any role).';
    if (Object.keys(input).some(k => !['command', 'timeout', 'description', 'run_in_background', 'dangerouslyDisableSandbox'].includes(k)) || typeof input.command !== 'string' || !input.command.trim()) return 'Tool input does not match the pinned shell schema.';
    // a background shell (run_in_background, 2026-11-20) is taken as a foreground one is, asking or not by the same rule
    // (claudeAutoAllowed): it runs in the turn's job like any process the agent starts, so Stop, Quit and the watchdog end it.
    // At a normal end Claude Code holds its process open for it and the SDK's close ends Claude Code after its grace (measured
    // on real turns, 2026-11-20); the shell runs on, past Claude Code's own limit, and is kept (the owner, 2026-11-20): held in the turn's job as a named process of the conversation, stoppable in Runtime custody, holding no
    // folder (kept-processes.ts; shared/access.ts BACKGROUND_SHELLS says so). Its limit is keptRoomProblem's.
    if (input.dangerouslyDisableSandbox === true) return 'Sandbox overrides are refused.';
    return undefined;
  }
  // TaskStop (2026-11-20): stops one of the background shells or subagents it started, which only it can name; given with
  // the shell, or with granted subagents
  if (name === 'TaskStop') {
    if (!(standard && write) && !claudeGrantTools(spec.config.grants).includes('TaskStop')) return 'TaskStop comes with the shell (Standard Local, a role that writes or Trusted) or with subagents switched on.';
    if (Object.keys(input).some(k => !['task_id', 'shell_id'].includes(k))) return 'Tool input does not match the pinned TaskStop schema.';
    return undefined;
  }
  if (name === 'Glob') {
    if (!standard) return 'Native filename discovery is unavailable: it cannot prove filtering of protected and ignored names. Select a safe file in the OS Explorer, then use Read or Grep on that file.';
    if (Object.keys(input).some(k => !['pattern', 'path'].includes(k)) || typeof input.pattern !== 'string') return 'The file filter is not a bounded relative glob.';
    if (!supportedManagedGlob(input.pattern, claudeRunsOpen(spec))) return supportedManagedGlob(input.pattern, true) ? SETTINGS_FOLDERS_CLOSED : 'The file filter is not a bounded relative glob.';
    const folder = input.path !== undefined ? claudePath(spec, 'Glob', input.path) : undefined;
    if (input.path !== undefined && !folder) return pathRefusal(spec, 'Glob', input.path, 'This folder is unsupported or protected.');
    // what it lists (its own folder when it names none) must hold no protected location, at every level of approvals
    const holds = searchProblem(spec, input.path, folder);
    if (holds) return holds;
    if (input.path !== undefined && inWritableVault(spec, input.path) && !vaultNoteFilter(input.pattern)) return 'In the notes vault a listing names notes only: folders separated by /, each ** or a name with no space (? stands for one), then a name ending in .md, .markdown or .txt (or .{md,txt}); no !, comma, [ ], \\ or dot-folder.';
    return undefined;
  }
  // Granted tools (2026-10-30): only those this agent's grants name; a name it was not granted is refused here as well.
  const granted = claudeGrantTools(spec.config.grants);
  if (GRANT_PLAIN.includes(name)) {
    if (!granted.includes(name)) return 'This tool is not switched on for this agent. Turn it on under Tools in its permissions.';
    return name === 'Agent' || name === 'Task' ? subagentProblem(input) : undefined;
  }
  if (name === 'NotebookEdit') {
    if (!granted.includes(name) || !write) return 'Notebook editing is not switched on for this agent (or its role does not write and it is not Trusted in Standard Local).';
    if (Object.keys(input).some(k => !['notebook_path', 'cell_id', 'new_source', 'cell_type', 'edit_mode'].includes(k)) || typeof input.notebook_path !== 'string' || typeof input.new_source !== 'string') return 'Tool input does not match the pinned notebook schema.';
    return claudePath(spec, name, input.notebook_path) ? undefined : pathRefusal(spec, name, input.notebook_path, 'This notebook is unsupported, outside the selected work location and approved locations, or protected.');
  }
  if (!['Read', 'Grep', ...(write ? ['Edit', 'Write'] : [])].includes(name)) return 'This tool is outside the session tool policy. Switch on more tools under Tools in its permissions.';
  // sdk-tools.d.ts 0.3.285: distinct path keys, no fallback across tool schemas.
  const fields: Record<string, string[]> = { Read: ['file_path', 'offset', 'limit', 'pages'], Write: ['file_path', 'content'], Edit: ['file_path', 'old_string', 'new_string', 'replace_all'], Grep: ['path', 'pattern', 'glob', 'output_mode', '-B', '-A', '-C', 'context', '-n', '-i', '-o', 'type', 'head_limit', 'offset', 'multiline'] };
  if (Object.keys(input).some(key => !fields[name]!.includes(key))) return 'Tool input contains an unexpected or contradictory field for the SDK\'s tool schema.';
  const raw = input[name === 'Grep' ? 'path' : 'file_path'];
  if (typeof raw !== 'string' || !raw) return 'An explicit safe file path is required for this tool.';
  if (name === 'Write' && typeof input.content !== 'string' || name === 'Edit' && (typeof input.old_string !== 'string' || typeof input.new_string !== 'string') || name === 'Grep' && typeof input.pattern !== 'string') return 'Required tool input fields do not match the pinned schema.';
  const filter = name === 'Grep' ? agentGrepFilter(input.glob) : undefined;
  if (filter !== undefined && !supportedManagedGlob(filter, claudeRunsOpen(spec))) return supportedManagedGlob(filter, true) ? SETTINGS_FOLDERS_CLOSED : 'The file filter is not a bounded relative glob.';
  const target = claudePath(spec, name, raw);
  if (!target) return pathRefusal(spec, name, raw, standard && name !== 'Edit' && name !== 'Write' ? 'This path is unsupported or protected (app data, provider settings, credentials or the vault).' : 'This path is unsupported, outside the selected work location and approved locations, or contains protected configuration/credentials.');
  if (name === 'Grep' && !standard) { try { if (!fs.statSync(target).isFile()) return 'Search one explicitly selected safe file at a time in this restricted preset.'; } catch { return 'Search path is unavailable.'; } }
  if (name === 'Grep') { const holds = searchProblem(spec, raw, target); if (holds) return holds; }
  if (name === 'Grep' && inWritableVault(spec, raw)) {
    let folder = false;
    try { folder = fs.statSync(target).isDirectory(); } catch { folder = false; }
    if (folder && !vaultNoteFilter(agentGrepFilter(input.glob))) return 'A search of a folder of the notes vault names notes only: give "glob" as folders separated by /, each ** or a name with no space (? stands for one), then a name ending in .md, .markdown or .txt (or .{md,txt}); no !, comma, [ ], \\ or dot-folder.';
  }
  return undefined;
}

export function canonicalClaudeInput(spec: RuntimeSpec, name: string, input: Record<string, unknown>): Record<string, unknown> {
  const reason = claudeToolAllowed(spec, name, input);
  if (reason) throw coded(reason, 'FORBIDDEN');
  if (name === 'WebSearch' && spec.config.domains?.length && !(Array.isArray(input.allowed_domains) && input.allowed_domains.length)) return { ...input, allowed_domains: spec.config.domains.filter(d => !d.startsWith('*.')).concat(spec.config.domains.filter(d => d.startsWith('*.')).map(d => d.slice(2))) };
  if (name === 'Glob' && input.path !== undefined) return { ...input, path: claudePath(spec, name, input.path)! };
  if (name === 'NotebookEdit') return { ...input, notebook_path: claudePath(spec, name, input.notebook_path)! };
  if (!['Read', 'Write', 'Edit', 'Grep'].includes(name)) return input;
  const field = name === 'Grep' ? 'path' : 'file_path';
  const canonical = claudePath(spec, name, input[field])!;
  if (name !== 'Grep') return { ...input, [field]: canonical };
  // a search of a folder: the agent's own filter (checked above); in the vault then what keeps dot-folders out; and in every
  // folder, last, what keeps out the names Read refuses for this agent (grepSuffix). A single file needs neither: Read's own
  // check has already passed it.
  let folder = false;
  try { folder = fs.statSync(canonical).isDirectory(); } catch { folder = false; }
  const own = agentGrepFilter(input.glob) as string | undefined, vaultFolder = folder && inWritableVault(spec, input.path);
  const glob = folder ? [own, vaultFolder ? VAULT_GREP_EXCLUDE : undefined, grepSuffix(spec)].filter(Boolean).join(' ') : own;
  const out: Record<string, unknown> = { ...input, [field]: canonical, head_limit: Math.min(1000, Math.max(1, Number(input.head_limit) || 250)) };
  if (glob) out.glob = glob; else delete out.glob;
  return out;
}

/**
 * Whether a checked tool call runs without asking (2026-10-11, approvals): reads always; edits inside the checked folders
 * when approvals are 'scoped' or 'trusted'; shell commands only when 'trusted' and the network is on or granted (any
 * command could reach the network, so network 'ask' keeps every command asking); web tools when the network is on, or
 * a standing grant covers the request. Anything else goes to the user as a request.
 */
export function claudeAutoAllowed(spec: RuntimeSpec, name: string, input: Record<string, unknown>): boolean {
  const approvals = effectiveApprovals('claude', spec.config), network = effectiveNetwork(spec.config);
  if (name === 'Read' || name === 'Grep' || name === 'Glob' || name === 'AskUserQuestion' || name.startsWith(`mcp__${HOST_SERVER}__`) || name.startsWith('mcp__agentic_context__')) return name !== 'AskUserQuestion';
  // tool search reads the definitions of tools the turn already has and runs nothing, so it never asks, like a read; the tool
  // it finds asks or not by its own name, below
  if (name === CLAUDE_TOOL_SEARCH) return claudeToolSearch(spec);
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') return approvals !== 'ask';
  // Granted tools (2026-10-30): the plan list runs; a subagent or skill runs within scope (each of its own tool calls is
  // checked and approved like this agent's); leaving plan mode always asks you, as in Claude Code.
  if (CLAUDE_TASK_LIST_TOOLS.includes(name) || name === 'EnterPlanMode' || name === 'TaskStop') return true;
  if (name === 'Agent' || name === 'Task' || name === 'Skill') return approvals !== 'ask';
  // Claude in Chrome acts in the user's own browser: every step asks, whatever the approvals setting (the grant promises it).
  if (name.startsWith(`mcp__${CLAUDE_CHROME_SERVER}__`)) return false;
  // The user named this MCP server for the agent: its tools ask only when every action asks (a tool the turn holds to
  // reading and the owner did not mark is refused before it runs, never allowed here).
  const server = grantedMcpServer(spec, name);
  if (server) return !heldToReading(spec, server, name) && approvals !== 'ask';
  if (SHELL.includes(name)) return approvals === 'trusted' && (network === 'on' || !!spec.network?.granted || !!spec.network?.covered({ tool: name }));
  if (WEB.includes(name)) return network === 'on' || !!spec.network?.granted || !!spec.network?.covered({ tool: name, ...(name === 'WebFetch' ? { host: webHost(spec, input).host } : {}) });
  return false;
}
/** What the PreToolUse hook decides. Left undecided, Claude Code itself let some Chrome calls run with no prompt on "Ask every
 * time" (live step 7, 2026-10-31: a later tabs_context_mcp, and tabs_close_mcp), every Agent and Skill call (live step 8), read-only
 * shell inside the folder, and whatever a plugin skill's allowed-tools named (stand-in, 2026-11-01). So on "Ask every time" or with
 * plugins granted, everything not allowed here is told to ask. Within scope with no plugins, read-only shell inside the folder keeps
 * Claude Code's own rule, which asks for the rest. A question is not a tool call: it comes through its own path. */
export function claudePermissionDecision(spec: RuntimeSpec, name: string, input: Record<string, unknown>): 'allow' | 'ask' | undefined {
  if (claudeAutoAllowed(spec, name, input)) return 'allow';
  if (name === 'AskUserQuestion') return undefined;
  return effectiveApprovals('claude', spec.config) === 'ask' || spec.config.grants?.includes('plugins') || grantedMcpServer(spec, name) || name === 'Agent' || name === 'Task' || name === 'Skill' ? 'ask' : undefined;
}

/** Official SDK drives the provider's own loop. The relay is never used for managed sessions. */
/** The largest transcript copy take-back restores. */
export const MAX_RESTORE_BYTES = 256 * 1024 * 1024;
/**
 * Take-back after the Claude app deleted a handed-over agent (wave 5 P1, 2026-11-05; E4: Delete removes the transcript
 * and leaves only a desktop-released marker). Puts Agentic OS's own copy back at the path the SDK adapter resumes from,
 * so the next turn continues the same session id with `resume`. Never over an existing file (exclusive create), and the
 * copy ends at its last complete record, since it may have been taken while the app was writing.
 */
export function restoreClaudeTranscript(copy: string, target: string): { bytes: number } {
  const st = fs.statSync(copy);
  if (!st.isFile() || st.size > MAX_RESTORE_BYTES) throw coded('Lattice Aspect’s copy of this transcript is missing or too large to restore. Nothing was restored.', 'UNAVAILABLE');
  const data = fs.readFileSync(copy), end = data.lastIndexOf(0x0a) + 1;
  if (end <= 0) throw coded('Lattice Aspect’s copy of this transcript holds no complete record. Nothing was restored.', 'UNAVAILABLE');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  let fd: number;
  try { fd = fs.openSync(target, 'wx'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw coded('A transcript already exists where the copy would go. Nothing was restored or overwritten.', 'CONFLICT'); throw error; }
  try { fs.writeSync(fd, data, 0, end); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return { bytes: end };
}

export class ClaudeManagedAdapter implements RuntimeAdapter {
  readonly id = 'claude';
  /**
   * binary: the Claude Code a turn runs, the installed one when there is one (2026-11-11, the owner's decision applied by
   * the coordinator: "the app supports the updated CLI's automatically"; service.ts claudeSetup). fallback: the Agent SDK's
   * own bundled build, run instead, once, when the installed one cannot be driven by this SDK before any input, and said
   * plainly (an activity line, the turn's card, the record of versions seen, Health). Never after the message has gone.
   */
  constructor(private readonly binary: ResolvedBinary, private readonly env?: NodeJS.ProcessEnv, private readonly route?: ClaudeAuthRoute, private readonly profile?: ClaudeRuntimeProfile, private readonly fallback?: ResolvedBinary, private readonly installedSkipped?: string) {}
  private environment() {
    if (!this.route) throw coded('In New agent, choose Use my Claude subscription after Claude Code confirms your subscription sign-in, or choose An Anthropic API key for separately billed use.', 'FORBIDDEN');
    if (this.profile) return selectedClaudeEnvironment(this.env ?? process.env, this.route, this.profile);
    const env = claudeEnvironment(this.env ?? process.env, this.route);
    // Only test injection supplies these. Production never imports a provider home or alternate config directory.
    if (this.env) for (const key of ['AOS_FIXTURE_ROOT', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) if (this.env[key]) env[key] = this.env[key];
    return env;
  }

  /** The model list, from the installed build; from the bundled one when the installed one cannot be driven for it. */
  async models(cwd: string) {
    try { return await this.listModels(this.binary, cwd); }
    catch (error) { if (!this.fallback) throw error; return this.listModels(this.fallback, cwd); }
  }
  private async listModels(binary: ResolvedBinary, cwd: string) {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const env = this.environment(), { pin } = await verifyClaudeBinary(binary, cwd, env, this.profile?.executableSha256);
    if (this.route?.credential === 'subscription-oauth' && 'selection' in this.route && this.profile) await verifyClaudeSubscriptionSignIn(binary, this.env ?? process.env, this.profile);
    const owned = ownedTransport(binary, () => env);
    owned.pin(pin);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const prompt = async function* (): AsyncGenerator<SDKUserMessage> { await wait; yield* []; };
    const q = query({ prompt: prompt(), options: { ...(this.profile ? PILOT_CUSTOMIZATIONS : {}), cwd, env, pathToClaudeCodeExecutable: binary.path, settingSources: [], tools: [], strictMcpConfig: true, permissionMode: 'default', persistSession: false, extraArgs: { restricted: null, ...(this.profile ? { 'safe-mode': null, 'disable-slash-commands': null } : {}) }, spawnClaudeCodeProcess: owned.spawn } });
    try { verifyClaudeAccount(await boundedControl(q.accountInfo()), this.route!); if (this.profile) await pilotHooks(q); return claudeCatalog(await boundedControl(q.supportedModels())); }
    finally { release(); q.close(); await owned.close(); }
  }

  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    beforeRuntime(assertProcessScopeOpen);
    const generation = spec.generation ?? randomUUID();
    // the build this turn runs on: the installed one, or (attempt 1) the bundled one when the installed one could not be
    // driven before input. An option of this turn that the build refused at its start is named in that reason (only the
    // option is taken from its stderr line)
    let binary = this.binary, attempt = 0;
    const refusedArgs = new Set<string>();
    let checkedArgs: string[] = [];
    const stderrLine = (line: string) => { for (const f of refusedOptions(line, checkedArgs)) refusedArgs.add(f); };
    let owned = ownedTransport(binary, () => this.environment(), spec.actionId, generation, stderrLine);
    // the installed build that could not be driven, when this turn moved to the bundled one
    let fellBack: { from: string; reason: string } | undefined;
    let nativeId = spec.nativeId;
    const reserveIdentity = !nativeId || spec.nativeIdentityReserved === true;
    let q: Query | undefined;
    let releaseInput!: () => void;
    const inputOpen = new Promise<void>((resolve) => { releaseInput = resolve; });
    const pending = new Map<string, { resolve: (response: PermissionResult) => void; toolId: string }>();
    let cancelled = false, submitted = false, initPolicyValidated = false, policyFailure: string | undefined, policyStopDeadline = 0;
    // the build --version reported, the one the init message reports (what ran), its help (CLAUDE_CONTRACT) and what this
    // turn's command line met in it
    let version = '', ranVersion = '', checks: CliChecks | undefined, turnCheck: TurnCheck = NOTHING_CHECKED;
    // open: an agent that runs open (Trusted in Standard Local, in any role since 2026-11-12), which no missing option refuses
    const open = claudeRunsOpen(spec), sdk = claudeSdkBuild();
    let releaseGate!: () => void;
    const validated = new Promise<void>((resolve) => { releaseGate = resolve; });
    let streamed = false, diagnostics = 0, messageOrdinal = 0;
    let textItem: string | undefined;
    // what the turn's end is read from for a limit (limit-signals.ts): its newest API-error message and rate_limit_info
    let apiError: { error?: unknown; text?: unknown } | undefined, lastRateLimit: unknown;
    const toolCalls = new Map<string, { name: string; input: unknown }>();
    const checkedTools = new Map<string, { name: string; allowed: boolean }>();
    // its background shells this turn (kept processes, 2026-11-20): each command as it gave it, by its call, for the name of
    // what it leaves running (a refused or failed call is dropped); and how many passed the policy check (keptRoomProblem)
    const background = new Map<string, string>();
    let backgroundAsked = 0;
    const { allowed: allowedTools, required: requiredTools } = claudeTools(spec, !!this.profile);
    // tools on demand (2026-11-13): the turn names Claude Code's tool search in its --tools list (claudeTools)
    const toolSearch = claudeToolSearch(spec);
    // whether the message waits for the owner's named servers (claudeHoldsForNamedMcp; 2026-11-16); left: those it did not
    // wait for, still connecting at the last answer before input, watched beside the turn once the message has gone (watch)
    const holdNamed = claudeHoldsForNamedMcp(spec);
    let left: string[] = [], watch: { stop: () => Promise<void> } | undefined;
    // the record bound at the init message, and whether that message listed tool search: a late server's status and line follow them
    let bound: EffectivePolicy | undefined, searchListed: boolean | undefined;
    // the turn's first model call, said once with the size of its prompt as the provider counted it
    let promptSaid = false;
    // a background task's notification this turn (its background shells, 2026-11-20), and whether its own reply began: Claude
    // Code answers a stored notification as a turn of its own before this message's (real-turn proof, 2026-11-20)
    let notified = false, ownReply = false, notificationResults = 0;
    const hostNames = new Set((spec.hostTools?.specs ?? []).map(t => `mcp__${HOST_SERVER}__${t.name}`));
    // Agentic OS's own tools (the Orchestrator's actions, the network request), answered in this process: each call is
    // decided by the service for this session only, and only while this turn's native policy is validated.
    // made again for the bundled build's query when the turn moves to it (one server per query). With tool search on they
    // stay in the prompt (alwaysLoad: the SDK marks each tool so): a few small tools the agent should never have to look for
    const makeHostServer = ({ createSdkMcpServer, tool }: typeof ClaudeSdk) => spec.hostTools?.specs.length ? createSdkMcpServer({ name: HOST_SERVER, version: '1.0.0', ...(toolSearch ? { alwaysLoad: true } : {}), tools: spec.hostTools.specs.map(t => tool(t.name, t.description, t.input.shape, async (args: unknown, extra: unknown) => {
      if (cancelled || policyFailure || !initPolicyValidated) return { content: [{ type: 'text' as const, text: 'This managed turn is stopping; the tool was not run.' }], isError: true };
      const callId = String((extra as { requestId?: unknown } | undefined)?.requestId ?? randomUUID());
      const r = await spec.hostTools!.call(t.name, args, { callId: `${spec.actionId}:${callId}`, nativeTurnId: spec.actionId });
      // a picture the tool returned goes as an MCP image item, which Claude Code hands the model as an image block (tool-pictures.ts)
      return { content: [{ type: 'text' as const, text: r.text }, ...pictureContent(r.pictures)], ...(r.success ? {} : { isError: true }) };
    })) }) : undefined;
    const networkScopes = spec.network?.scopes ?? [];
    // MCP servers the user named for this agent (2026-10-13): only these join Claude's strict MCP configuration, with the
    // definitions read from the user's own Claude configuration for this turn (service.ts). Every other server stays off.
    // One held to reading (4b.5) joins whole; its tools the owner did not mark are refused before they run (heldToReading).
    const granted = [...(spec.config.mcp ?? []), ...(spec.config.mcpRead ?? [])];
    const userServers = Object.fromEntries(granted.filter(n => spec.mcpServers?.[n]).map(n => [n, spec.mcpServers![n]!]));
    // Browser use (2026-10-30): Claude Code's own Claude in Chrome. It adds its MCP server itself; each of its tools asks.
    const chrome = claudeChrome(spec.config.grants);
    const mcpReported = (server: string) => granted.includes(server) || chrome && server === CLAUDE_CHROME_SERVER;
    // a late server's status into the record bound at the init message (its named servers, and every server it reported)
    const rebind = (came: Array<{ name: string; status: string }>) => {
      if (!bound || !nativeId) return;
      const runtime = bound.runtime, list = (v: unknown) => (Array.isArray(v) ? v.map((s: { name?: unknown; status?: unknown }) => { const x = came.find(c => c.name === s?.name); return x ? { ...s, status: x.status } : s; }) : v);
      bound = { ...bound, runtime: { ...runtime, ...(runtime.mcpServers ? { mcpServers: list(runtime.mcpServers) } : {}), ...(runtime.mcp ? { mcp: list(runtime.mcp) } : {}) }, observedAt: new Date().toISOString() };
      sink.binding(nativeId, bound);
    };
    /**
     * The owner's named servers a Trusted turn left connecting when its message went in (claudeHoldsForNamedMcp; 2026-11-16),
     * looked at every LATE_MCP_LOOK_MS from that moment for NAMED_MCP_WAIT_MS at most, never past the turn's end, a Stop or
     * its close. Each one that comes up (connected, failed or anything else) is taken into the turn's job by the same
     * adoption as before input (custody.adopt: what Claude started outside the job, by parent chain; a process started by a
     * member after the attach is in it already), said once in the turn's activity (claudeLateMcpLine), its status put in the
     * record, and told to the stage times (McpWait 'late'). Whatever is still connecting when the watch ends, however it
     * ends, is taken into the job once more then, before the runtime is closed (LATE_ADOPT_MS at most); one that outlasts
     * the 30 s is said, one still connecting at the turn's end is not: nothing is said after a turn has ended. Observation
     * only: nothing it reads or fails to read stops or changes the turn. stop() ends it and resolves once it has.
     */
    const watchLate = (query: Query, custody: ReturnType<typeof ownedTransport>, names: readonly string[], from: number) => {
      let stopped = false, wake!: () => void;
      const stopping = new Promise<void>(resolve => { wake = resolve; });
      const live = () => !stopped && !cancelled;
      // a wait that ends with its work, its time or the watch's end, whichever comes first, its timer cleared each way
      const settle = <T>(work: Promise<T> | undefined, ms: number, stoppable = true) => new Promise<T | undefined>(resolve => {
        const end = (value?: T) => { clearTimeout(timer); resolve(value); }, timer = setTimeout(end, ms);
        work?.then(end, () => end());
        if (stoppable) void stopping.then(() => end());
      });
      const say = (what: () => void) => { if (live()) { try { what(); } catch { /* observation only */ } } };
      const waiting = new Set(names);
      say(() => sink.mcpWait?.({ from, to: from, servers: names.slice(0, MCP_WAIT_NAMED).map(name => ({ name, ms: 0 })), beside: 'left' }));
      const run = (async () => {
        let unread = false;
        for (let first = true; live() && waiting.size && Date.now() - from < NAMED_MCP_WAIT_MS; first = false) {
          if (!first) await settle(undefined, LATE_MCP_LOOK_MS);
          if (!live()) break;
          const answer = await settle(query.mcpServerStatus(), 5_000);
          if (!live()) break;
          // an answer it could not read ends the watch, with nothing said of the servers
          if (!Array.isArray(answer)) { unread = true; break; }
          const came = [...waiting].map(name => { const server = answer.find(s => s.name === name); return { name, status: String(server?.status ?? 'not reported'), tools: server?.tools?.length, ms: Date.now() - from }; }).filter(x => x.status !== 'pending');
          if (!came.length) continue;
          for (const x of came) waiting.delete(x.name);
          await settle(custody.adopt(), LATE_ADOPT_MS);
          const usage = came.some(x => x.status === 'connected') ? await settle(query.getContextUsage({ detail: 'summary' }), 5_000) : undefined;
          if (!live()) break;
          for (const x of came) {
            const listed = x.status === 'connected' ? lateListed(usage, x.name) : undefined;
            say(() => sink.event({ kind: 'diagnostic', text: claudeLateMcpLine({ name: x.name, status: x.status, ms: x.ms, tools: x.tools, listed, toolSearch: searchListed }), detail: { lateMcp: { server: x.name, status: x.status, afterMs: x.ms, tools: x.tools ?? null, listed: listed?.all ?? null, deferred: listed?.deferred ?? null, toolSearch: searchListed ?? null } } }));
          }
          say(() => rebind(came));
          say(() => sink.mcpWait?.({ from, to: Date.now(), servers: came.slice(0, MCP_WAIT_NAMED).map(x => ({ name: x.name, ms: x.ms, ...(x.status === 'connected' ? {} : { failed: true }) })), beside: 'late' }));
        }
        if (!waiting.size) return;
        await settle(custody.adopt(), LATE_ADOPT_MS, false);
        if (unread || !live()) return;
        const ms = Date.now() - from, still = [...waiting];
        for (const name of still) say(() => sink.event({ kind: 'diagnostic', text: claudeLateMcpLine({ name, status: 'pending', ms, limit: true }), detail: { lateMcp: { server: name, status: 'pending', afterMs: ms, watched: false } } }));
        say(() => sink.mcpWait?.({ from, to: Date.now(), servers: still.slice(0, MCP_WAIT_NAMED).map(name => ({ name, ms, pending: true })), beside: 'late' }));
      })().catch(() => undefined);
      return { stop: () => { stopped = true; wake(); return run; } };
    };
    // one input per query: the installed build's query, closed before input when the turn moves to the bundled build, never
    // yields its message (mine is not the attempt that runs)
    const input = (mine: number) => async function* (): AsyncGenerator<SDKUserMessage> {
      await validated;
      if (cancelled || mine !== attempt) return;
      await owned.verifyPinned();
      await sink.beforeSubmit?.();
      owned.assertPinned();
      if (cancelled) return;
      sink.stage?.('submission-begun'); submitted = true;
      const text = [spec.context?.text, spec.text].filter(Boolean).join('\n\n');
      // Images (2026-10-30): the service validated and copied them (PNG, JPEG, WebP under 5 MB); they go as image blocks, so no file path is involved.
      // Attached images (2026-11-07) go the same way, with the type their bytes were sniffed as; their paths are in the text too.
      const pictures = [...(spec.images ?? []).map(file => ({ file, type: (file.endsWith('.png') ? 'image/png' : file.endsWith('.webp') ? 'image/webp' : 'image/jpeg') as 'image/png' | 'image/webp' | 'image/jpeg' })), ...(spec.attachmentImages ?? []).map(i => ({ file: i.path, type: i.type }))].slice(0, 4);
      const content = pictures.length ? [{ type: 'text' as const, text }, ...pictures.map(({ file, type }) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: type, data: fs.readFileSync(file).toString('base64') } }))] : text;
      yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: nativeId ?? '', uuid: spec.actionId as `${string}-${string}-${string}-${string}-${string}` };
      // the message has gone: the owner's servers it did not wait for are watched from now (watchLate)
      if (left.length && !cancelled && q) watch ??= watchLate(q, owned, left, Date.now());
      await inputOpen;
    };
    // Skills, commands or plugins granted (2026-10-30): safe mode and the slash-command switch stay off for this turn so
    // the user's own customizations load; --restricted still ignores settings files (their hooks and allow rules).
    const grants = spec.config.grants ?? [], customized = claudeCustomized(grants);
    const has = (g: string) => (grants as string[]).includes(g);
    // Connections (4b.2): only the skills on for this agent, when the service narrows them; the narrowing records the
    // hand-over (4b.5), and a record that cannot be written refuses the turn as not started (it reads and records only)
    const skillNames = this.profile && has('skills') ? beforeRuntime(() => (spec.userSkills ?? ((names: string[]) => names))(claudeUserSkillNames(this.profile!.home))) : [];
    // A copy that could not be made refuses the turn before input with why (2026-12-01); one handed over and not loaded is the
    // check after initialization. Neither lets a turn run without what the owner granted.
    const skillsCopy = this.profile && has('skills') ? claudeUserSkillsCopy(this.profile.home, this.profile.tempDir, skillNames) : undefined;
    const commandsCopy = this.profile && has('commands') ? claudeUserCommandsCopy(this.profile.home, this.profile.tempDir) : undefined;
    const userSkills = skillsCopy?.root, userCommands = commandsCopy?.root;
    const copiedSkills = userSkills ? skillsCopy!.skills : [];
    const commandNames = this.profile && has('commands') ? claudeUserCommandNames(this.profile.home) : [];
    // Commands alone (2026-10-31): the slash-command switch has to stay off for them to load, which also uncovers Claude Code's own.
    // So bundled skills stay off, the exact `skills` list holds the model to these names, and a message may run only these.
    const commandsOnly = !!this.profile && has('commands') && !has('skills') && !has('plugins');
    const handedPlugins = [...(userSkills ? [userSkills] : []), ...(userCommands ? [userCommands] : []), ...(this.profile && has('plugins') ? installedClaudePlugins(this.profile.home, spec.cwd) : [])];
    const optionsFor = (hostServer: ReturnType<typeof makeHostServer>): Options => ({
      ...(this.profile ? { ...PILOT_CUSTOMIZATIONS, ...(has('skills') || has('plugins') ? { skills: 'all' as const } : commandsOnly ? { skills: userCommands ? commandNames : [], settings: { ...PILOT_SETTINGS, disableBundledSkills: true } } : {}), ...(handedPlugins.length ? { plugins: handedPlugins.map(path => ({ type: 'local' as const, path })) } : {}) } : {}),
      cwd: spec.cwd, model: spec.config.model, ...(spec.nativeId && !reserveIdentity ? { resume: spec.nativeId } : {}),
      permissionMode: 'default', permissionPrompts: 'host', settingSources: [], strictMcpConfig: true,
      tools: allowedTools,
      disallowedTools: [...claudeDisallowed(allowedTools, !!this.profile), ...(this.profile && !hostServer && !granted.length && !chrome && !spec.contextServer ? ['mcp__*'] : [])],
      extraArgs: claudeLaunchFlags({ chrome: !!chrome, customized, profile: !!this.profile, namedMcp: granted.length > 0 || !!spec.contextServer }), includePartialMessages: true,
      ...(spec.config.effort ? { effort: spec.config.effort as Options['effort'] } : {}),
      // a new session's title (lean deliveries, 2026-11-13): without one Claude Code asks a model to make one up from the
      // first message (its SDK path: a title request on the first user message unless a title is given); a resumed session
      // keeps its own, so none is passed then
      ...(spec.title && !spec.nativeId ? { title: spec.title.slice(0, 200) } : {}),
      ...(spec.contextServer || hostServer || granted.length ? { mcpServers: { ...userServers, ...(spec.contextServer ? { agentic_context: { ...spec.contextServer, env: contextBridgeEnvironment(spec.contextServer.env ?? {}) } } : {}), ...(hostServer ? { [HOST_SERVER]: hostServer } : {}) } } : {}),
      env: {},
      pathToClaudeCodeExecutable: binary.path,
      // Spawn through the shared owner tracking, retaining the SDK's supported transport and shutdown protocol (the
      // transport of the build this turn runs on: set again when it moves to the bundled build)
      spawnClaudeCodeProcess: owned.spawn,
      hooks: { PreToolUse: [{ hooks: [async (hook, toolUseId) => {
        if (hook.hook_event_name !== 'PreToolUse') return {};
        const reason = cancelled || policyFailure ? 'This managed turn is stopping; no further tool use is permitted.' : !initPolicyValidated ? 'Native initialization policy has not been validated; tool use is refused.' : claudeToolAllowed(spec, hook.tool_name, (hook.tool_input ?? {}) as Record<string, unknown>) ?? keptRoomProblem(spec, hook.tool_name, (hook.tool_input ?? {}) as Record<string, unknown>, backgroundAsked);
        if (!reason && SHELL.includes(hook.tool_name) && (hook.tool_input as Record<string, unknown> | undefined)?.run_in_background === true) backgroundAsked++;
        if (this.profile) {
          const id = toolUseId ?? hook.tool_use_id;
          if (id && (checkedTools.has(id) || checkedTools.size < 1000)) checkedTools.set(id, { name: hook.tool_name, allowed: !reason && checkedTools.get(id)?.allowed !== false });
          sink.event({ kind: 'diagnostic', text: reason ? 'Scoped tool policy refused' : 'Scoped tool policy checked', itemId: id, nativeTurnId: spec.actionId, detail: { tool: hook.tool_name, allowed: !reason } });
        }
        // A deny hook runs before allow rules and permission mode; no callback is advertised as a sandbox.
        if (reason) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
        const toolInput = (hook.tool_input ?? {}) as Record<string, unknown>, updatedInput = canonicalClaudeInput(spec, hook.tool_name, toolInput);
        // Inside the enforced scope and its approvals (2026-10-11) the call runs without a prompt; anything else asks.
        const decision = claudePermissionDecision(spec, hook.tool_name, toolInput);
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput, ...(decision === 'allow' ? { permissionDecision: 'allow', permissionDecisionReason: 'Inside this agent\'s checked scope and approvals.' } : decision === 'ask' ? { permissionDecision: 'ask', permissionDecisionReason: 'This agent\'s approvals require you to confirm this call.' } : {}) } };
      }] }] },
      canUseTool: async (name, args, info) => {
        if (cancelled || policyFailure || !initPolicyValidated) return { behavior: 'deny', message: 'This managed turn is stopping or its native policy is not yet validated.', interrupt: true };
        const forbidden = claudeToolAllowed(spec, name, args);
        if (forbidden) return { behavior: 'deny', message: forbidden };
        const question = name === 'AskUserQuestion';
        const id = info.requestId ?? randomUUID();
        const questions: RuntimeQuestion[] = question && Array.isArray(args.questions) ? args.questions.slice(0, 12).map((value: any, i: number) => ({ id: String(i), question: String(value.question), options: (value.options ?? []).map((o: any) => String(o.label)), multiple: value.multiSelect === true })) : [];
        return new Promise<PermissionResult>((resolve) => {
          pending.set(id, { resolve, toolId: info.toolUseID });
          const abort = () => { if (pending.delete(id)) { resolve({ behavior: 'deny', message: 'Request cancelled by the runtime.' }); sink.resolved(id, 'Runtime cancelled the waiting request.'); } };
          info.signal.addEventListener('abort', abort, { once: true });
          // A web request (or, with network "ask", a shell command that could reach the network) can be granted beyond this
          // one call: for the task, the Team Run or this agent (2026-10-11; audited, revocable, never asked again within it).
          const net = WEB.includes(name) || SHELL.includes(name) && effectiveNetwork(spec.config) === 'ask' && !spec.network?.granted;
          const host = name === 'WebFetch' && typeof args.url === 'string' ? (() => { try { return new URL(args.url as string).hostname.toLowerCase(); } catch { return undefined; } })() : undefined;
          const title = question ? 'Claude needs your input' : name === 'WebFetch' ? `Network: fetch ${host ?? 'a web page'}?` : name === 'WebSearch' ? `Network: search the web for "${String(args.query ?? '').slice(0, 80)}"?` : SHELL.includes(name) ? `Run this ${name} command?` : name === 'ExitPlanMode' ? 'Approve this plan and start work?' : name === 'Agent' || name === 'Task' ? `Start a subagent: ${String(args.description ?? '').slice(0, 80)}?` : name === 'Skill' ? `Use the skill ${String(args.skill ?? '').slice(0, 60)}?` : `Allow ${name}?`;
          const detail = `${net ? `Network for this agent is "${effectiveNetwork(spec.config) === 'ask' ? 'Ask when needed' : 'On'}". ` : ''}${SHELL.includes(name) ? `${String(args.command ?? '')}\n${typeof args.description === 'string' ? args.description : ''}\nRuns as you without an operating-system sandbox.` : name === 'ExitPlanMode' && typeof args.plan === 'string' ? args.plan.slice(0, 8000) : name === 'Agent' || name === 'Task' ? `${String(args.prompt ?? '').slice(0, 4000)}\nThe subagent works with this agent's permissions; each of its tool calls is checked and approved the same way.` : JSON.stringify(args)}`;
          // the same detail in its parts, for a card that draws them apart (2026-12-01, after the second real turn showed the
          // app's notes inside the command's block): the agent's own description, the command alone, and the app's notes, each
          // a line of its own. Display only: the detail above stays as it was for older readers, and nothing decides on these.
          const parts = claudeRequestParts(name, args, net ? (effectiveNetwork(spec.config) === 'ask' ? 'Ask when needed' : 'On') : undefined);
          sink.request({ id, nativeTurnId: spec.actionId, itemId: info.toolUseID, kind: question ? 'input' : 'approval', title, args, detail, ...(parts ? { parts } : {}), scope: spec.cwd, questions,
            decisions: question ? ['answer', 'cancel'] : net ? ['allow-once', ...networkScopes.filter(s => s !== 'action').map(s => `allow-${s}` as 'allow-task' | 'allow-run' | 'allow-agent'), 'deny', 'cancel'] : ['allow-once', 'deny', 'cancel'], signal: info.signal,
            respond: async (answer) => {
              if (!pending.has(id) || info.signal.aborted || cancelled || policyFailure || !initPolicyValidated) throw coded('The runtime request is no longer waiting.', 'STALE');
              // Recheck link/file identity at approval time, and send the canonical literal spelling.
              const updatedInput = question ? { ...args, answers: Object.fromEntries(questions.map((item) => [item.question, (answer.answers?.[item.id] ?? []).join(', ')])) } : canonicalClaudeInput(spec, name, args);
              const standing = answer.decision === 'allow-task' ? 'task' as const : answer.decision === 'allow-run' ? 'run' as const : answer.decision === 'allow-agent' ? 'agent' as const : undefined;
              if (standing && (!net || !networkScopes.includes(standing))) throw coded('That scope is not offered for this request.', 'FORBIDDEN');
              if (standing) spec.network!.grant(standing, { ...(host ? { host } : {}), tool: name });
              pending.delete(id); info.signal.removeEventListener('abort', abort);
              resolve(answer.decision === 'allow-once' || answer.decision === 'answer' || standing ? { behavior: 'allow', updatedInput, toolUseID: info.toolUseID, decisionClassification: standing ? 'user_permanent' : 'user_temporary' } : { behavior: 'deny', message: 'User declined this request.', interrupt: answer.decision === 'cancel', decisionClassification: 'user_reject' });
              // SDK callback resolution means sent to its transport, not provider acceptance. A following tool result is evidence.
              return 'sent';
            },
          });
        });
      },
    });
    const done = (async (): RuntimeHandle['done'] => {
      try {
        const missing = granted.filter(n => !userServers[n]);
        if (missing.length) throw coded(`The MCP server${missing.length > 1 ? 's' : ''} ${missing.join(', ')} named for this agent could not be read from your Claude configuration. No message was sent.`, 'UNAVAILABLE');
        if (skillsCopy?.problem) throw coded(skillsCopy.problem, 'UNAVAILABLE');
        if (commandsCopy?.problem) throw coded(commandsCopy.problem, 'UNAVAILABLE');
        // An allow list, because Claude Code's own commands also answer to aliases it does not report.
        const typed = commandsOnly ? claudeTypedCommand([spec.context?.text, spec.text].filter(Boolean).join('\n\n')) : undefined;
        if (typed && !commandNames.includes(typed)) throw coded(`/${typed} is not one of your slash commands, the only ones this agent can run. No message was sent. Yours are named /${CLAUDE_USER_COMMANDS_PLUGIN}:<name>.`, 'FORBIDDEN');
        sink.stage?.('preflight');
        // Keep the SDK off the desktop startup path. Stopping during the import still
        // closes the input gate before any tool server or Claude process is created.
        const agentSdk = await import('@anthropic-ai/claude-agent-sdk');
        if (cancelled) return { state: 'failed', error: 'Claude was cancelled before submission.' };
        let hostServer = makeHostServer(agentSdk);
        const options = optionsFor(hostServer);
        // no effort chosen (2026-11-13): the owner's own effort level, given to Claude Code the way his settings file gives it to
        // his CLI (its flag layer's effortLevel: "Persisted effort level for supported models"), so this model runs at it only
        // where it takes it, exactly as his CLI would; settingSources stays [] and nothing else of his settings is read
        if (!spec.config.effort && spec.defaultEffort) options.settings = { ...(typeof options.settings === 'object' ? options.settings : {}), effortLevel: spec.defaultEffort as 'low' | 'medium' | 'high' | 'xhigh' };
        // a refusal of this turn by its help check (recorded against the build: Health counts the releases turns were refused on)
        let helpRefused = false;
        // what the init checks after input read from this phase (the build that passed it)
        let account!: Awaited<ReturnType<Query['accountInfo']>>, selected!: Awaited<ReturnType<Query['initializationResult']>>['models'][number], handedOrOwn!: (name: string) => boolean;
        // what the attempt was doing when it failed, and whether that is about the build (second review of 2026-11-11): only
        // a failure about the build (its executable or version, its help, initialize, its hook control, the shape of its
        // account answer or of its context usage, an option it refused at its start) moves the turn to the bundled build;
        // any other (a named MCP server not ready, Claude in Chrome missing, skills or commands not loading, the account route,
        // the model, a control request that timed out) is this turn's failure on the installed build, said as what it is
        let step: { what: string; build: boolean } = { what: 'its executable and version', build: true }, initAnswered = false;
        const at = (what: string, build: boolean) => { step = { what, build }; };
        // Everything before input, on the build this turn is on (binary). A failure here on the installed build moves the
        // turn to the bundled one, once (below); after releaseGate nothing can.
        const prepare = async (): Promise<'cancelled' | undefined> => {
          options.env = this.environment();
          at('its executable and version', true);
          const verified = await verifyClaudeBinary(binary, spec.cwd, options.env, this.profile?.executableSha256);
          owned.pin(verified.pin); version = verified.version;
           if (this.route?.credential === 'subscription-oauth' && 'selection' in this.route && this.profile) {
             at('its claude.ai subscription sign-in', false);
             await verifyClaudeSubscriptionSignIn(binary, this.env ?? process.env, this.profile);
           }
          // the build the Agent SDK was made with, compared with the one that runs (review of 2026-11-11): said, never a
          // refusal, and once per build and SDK for the service's life (second review), as the first-turn notice is once
          const said = `${programOf(binary).toLowerCase()}|${version}|${sdk.sdk ?? ''}`;
          if (sdk.claudeCode && version !== sdk.claudeCode && !SDK_BUILD_SAID.has(said) && SDK_BUILD_SAID.add(said)) sink.event({ kind: 'diagnostic', text: `Claude Code ${version} is not the build this app's Claude SDK ${sdk.sdk ?? ''} was made with (${sdk.claudeCode}): it runs, and the SDK's own checks before input stop the turn${this.fallback && attempt === 0 ? ', or move it to the bundled build,' : ''} if the two cannot work together.` });
          if (cancelled) return 'cancelled';
          // what this build's help lists (CLAUDE_CONTRACT), kept per executable and build: for a confined agent, a restricting
          // flag it does not list refuses the turn here (or moves it to the bundled build), before any input, naming it; any
          // other missing flag is said and the turn goes on; the build alone never refuses (2026-11-11)
          at('its help', true);
          const read = await claudeChecks(binary, options.env, version);
          checks = read;
          if (cancelled) return 'cancelled';
          checkedArgs = claudeCommandLine(options);
          try { turnCheck = checkCommandLine('Claude Code', read, checkedArgs, CLAUDE_CONTRACT, open); }
          catch (error) { helpRefused = true; throw error; }
          if (turnCheck.notices.length) sink.event({ kind: 'diagnostic', text: `${helpNotices('Claude Code', version, turnCheck)[0]}.` });
          if (reserveIdentity) {
            nativeId ??= randomUUID();
            // Save the caller-selected identity in both ledgers before query() can allocate it.
            // A refused preflight retries this same UUID; once input may begin, continuation uses resume.
            sink.identified?.(nativeId, { nativeIdentityReserved: true });
            options.sessionId = nativeId;
          }
          at('initialize', true);
          const mine = agentSdk.query({ prompt: input(attempt)(), options });
          q = mine;
          const initialization = await boundedControl(mine.initializationResult());
          initAnswered = true;
          sink.stamp?.('initialized');
          // What follows does not depend on itself (send speed, 2026-11-12): custody of its process and the control
          // requests (its hooks, its account, its permission mode then its context usage, its MCP servers' state) are asked
          // at once, and each answer is checked in the order and with the words it was checked in when they were asked one
          // after another. Every one is still answered and checked before input; none of them submits anything.
          const identifying = owned.identify({ ...sink, process: sink.process ? (identity, start) => { if (!cancelled) sink.process?.(identity, start); } : undefined });
          const hooksAsked = this.profile ? pilotHooks(mine, { customized: customized || granted.length > 0 || !!spec.contextServer, pluginHooks: has('plugins') }) : Promise.resolve();
          const accountAsked = boundedControl(mine.accountInfo());
          const usageAsked = boundedControl(mine.setPermissionMode('default')).then(() => boundedControl(mine.getContextUsage({ detail: 'summary' })));
          const serversAsked = boundedControl(mine.mcpServerStatus());
          // a refusal of an earlier step leaves the later answers unread
          for (const asked of [identifying, hooksAsked, accountAsked, usageAsked, serversAsked] as Promise<unknown>[]) asked.catch(() => undefined);
          at('taking custody of its process', false);
          await identifying;
          at('its hook control', true);
          if (initialization.hooks_applied !== true) throw coded('Claude did not confirm the restriction hook before input. No message was sent.', 'FORBIDDEN');
          await hooksAsked;
          at('the commands, skills and plugins it loaded for this agent', false);
          if (this.profile && (!Array.isArray(initialization.commands) || initialization.commands.length && !customized)) throw coded('Claude reported unexpected commands before input.', 'FORBIDDEN');
          // each skill handed over has to be listed (2026-12-01): any one entry passing would hide a partial load
          if (this.profile && has('skills') && skillNames.length) {
            const unlisted = (copiedSkills.length ? copiedSkills : skillNames).filter(name => !initialization.commands.some(c => c.name === `${CLAUDE_USER_SKILLS_PLUGIN}:${name}`));
            if (unlisted.length) throw coded(`Your skills did not load for this turn${unlisted.length < copiedSkills.length ? ` (Claude did not list ${unlisted.join(', ')})` : ''}. No message was sent; remove the permission, or check your Claude skills folder.`, 'UNAVAILABLE');
          }
          if (commandNames.some(name => !initialization.commands.some(c => c.name === name))) throw coded('Your slash commands did not load for this turn. No message was sent; remove the permission, or check your Claude commands folder.', 'UNAVAILABLE');
          // With commands alone, what is reported is exactly the handed-over names and Claude Code's own, which the SDK marks `builtin`.
          if (commandsOnly && initialization.commands.some(c => !c.builtin && !commandNames.includes(c.name))) throw coded('Claude reported unexpected commands before input.', 'FORBIDDEN');
          const runtimeOwn = new Set((initialization.commands ?? []).filter(c => c.builtin).map(c => c.name));
          handedOrOwn = (name: string) => commandNames.includes(name) || runtimeOwn.has(name);
          at('its account', true);
          account = await accountAsked;
          // the answer's shape is about the build; a well-formed answer naming another route is about the account
          at('its account', !account || typeof account !== 'object' || typeof (account as { apiProvider?: unknown }).apiProvider !== 'string');
          verifyClaudeAccount(account, this.route!);
          at('the model configured for this agent', false);
          const found = initialization.models.find((m) => m.value === spec.config.model || m.resolvedModel === spec.config.model);
          if (!found) throw coded('Configured Claude model is absent from the runtime catalog. No substitution or message was sent.', 'PROVIDER_REFUSED');
          selected = found;
          if (spec.config.effort && !selected.supportedEffortLevels?.includes(spec.config.effort as any)) throw coded('The selected Claude model does not report that effort level.', 'PROVIDER_REFUSED');
          // Summary is explicitly local estimates, not the full token-count API. No user input has been yielded.
          at('its permission mode and context usage', true);
          const usage = await usageAsked;
          const mcpName = (t: unknown) => typeof t === 'string' ? t : String((t as { name?: unknown } | null)?.name ?? '');
          at('the memory, MCP tools and agents it loaded for this agent', false);
          if (this.profile && (!Array.isArray(usage.memoryFiles) || usage.memoryFiles.length || !Array.isArray(usage.mcpTools) || usage.mcpTools.some((t: unknown) => !hostNames.has(mcpName(t)) && !grantedMcpServer(spec, mcpName(t)) && !(spec.contextServer && CONTEXT_BRIDGE_TOOL.test(mcpName(t)))) || !Array.isArray(usage.agents) || usage.slashCommands && usage.slashCommands.includedCommands > (!customized ? 0 : commandsOnly ? commandNames.length : Infinity))) throw coded('Claude reported unexpected memory, commands, agents or MCP context before input.', 'FORBIDDEN');
          at('the shape of its context usage', true);
          const toolMetadata = verifyClaudeContextTools(usage, [...allowedTools, ...(spec.contextServer || granted.length ? RESOURCE_HELPERS : [])], !!this.profile);
          at('the model and context configured for this agent', false);
          if (usage.model !== spec.config.model && usage.model !== selected.resolvedModel || usage.agents?.length && !has('subagents') && !has('plugins') || usage.skills && usage.skills.includedSkills > 0 && !has('skills') && !has('plugins') && !(commandsOnly && usage.skills.skillFrontmatter?.length === usage.skills.includedSkills && usage.skills.skillFrontmatter.every(s => commandNames.includes(s.name)))) throw coded('Claude cannot confirm the selected model and restricted context before input. No message was sent.', 'FORBIDDEN');
          if (toolMetadata === 'unreported') sink.event({ kind: 'diagnostic', text: 'Pre-input tool inventory is not reported by this runtime. The exact launch allowlist is selected; native init and each file-tool callback are checked during the turn.', detail: { toolMetadata, launchTools: allowedTools } });
          // tools on demand (2026-11-13): what the prompt is made of, numbers only, so a turn shows what its tools cost
          const prompt = claudeContextDetail(usage); if (prompt) sink.event({ kind: 'diagnostic', text: prompt.text, detail: { ...prompt.detail, toolSearch } });
          // A named stdio server takes seconds to connect, and a turn that starts first never saw its tools (2026-11-01: maya,
          // pending at launch and connected with 71 tools by 8 s). Wait for it before input; one that fails is still reported.
          // The context bridge is such a server too (2026-11-12, live: refused as not ready while it was still connecting).
          // A Trusted turn with tool search (claudeHoldsForNamedMcp, 2026-11-16) waits for Agentic OS's own servers only, the
          // bridge and its host tools; the owner's servers still connecting then are left to connect beside the turn (left,
          // watchLate). Every check below reads the same answer either way.
          at('the MCP servers named for this agent', false);
          left = [];
          let servers = await serversAsked;
          const waitsFor = (name: string) => !!spec.contextServer && name === 'agentic_context' || (holdNamed ? granted.includes(name) : !!hostServer && name === HOST_SERVER);
          // the servers this turn waits for that were still connecting at the first answer, and when each stopped (mcp-reach,
          // 2026-11-13: the turn's stage times name a slow one)
          const waitFrom = Date.now(), connecting = new Map(servers.filter(server => waitsFor(server.name) && server.status === 'pending').map(server => [server.name, 0]));
          // looked at again promptly while one this turn waits for is still connecting (every 50 ms for its first two
          // seconds, then every 250 ms as before; send speed, 2026-11-12), within the same 30 s
          for (const from = Date.now(), until = from + NAMED_MCP_WAIT_MS; !cancelled && Date.now() < until && servers.some(server => waitsFor(server.name) && server.status === 'pending');) {
            await new Promise(resolve => setTimeout(resolve, Date.now() - from < 2000 ? 50 : 250));
            servers = await boundedControl(mine.mcpServerStatus());
            for (const server of servers) if (connecting.get(server.name) === 0 && server.status !== 'pending') connecting.set(server.name, Math.max(1, Date.now() - waitFrom));
          }
          if (connecting.size && Date.now() - waitFrom >= MCP_WAIT_SHOWN_MS) {
            const waited = [...connecting].map(([name, ms]) => { const status = servers.find(server => server.name === name)?.status; return { name, ms: ms || Date.now() - waitFrom, failed: status !== 'connected' }; });
            try { sink.mcpWait?.({ from: waitFrom, to: Date.now(), servers: waited.sort((a, b) => b.ms - a.ms).slice(0, MCP_WAIT_NAMED) }); } catch { /* observation only */ }
          }
          // Granted, and Claude Code did not load it: stop before input, rather than a turn with the permission and no tool.
          if (chrome && !servers.some(server => server.name === CLAUDE_CHROME_SERVER)) throw coded('Browser use needs Claude in Chrome, which Claude Code did not load for this turn. No message was sent; check the extension in Chrome, or remove the permission.', 'UNAVAILABLE');
          const hostOk = (server: { name: string; status: string; tools?: Array<{ name: string }> }) => !!hostServer && server.name === HOST_SERVER && server.status === 'connected' && !!server.tools && server.tools.every(t => hostNames.has(`mcp__${HOST_SERVER}__${t.name}`));
          // A named server of the user's may be connected, still connecting or failed (its app closed): reported, never refused.
          const bridgeOk = (server: { name: string; status: string; tools?: Array<{ name: string }> }) => server.name === 'agentic_context' && server.status === 'connected' && ['read_context', 'search_context'].every(name => server.tools?.some(t => t.name === name));
          if (servers.some(server => server.status !== 'disabled' && !hostOk(server) && !mcpReported(server.name) && (server.name !== 'agentic_context' || !spec.contextServer || server.status !== 'connected' || !server.tools || server.tools.some(t => !['read_context', 'search_context'].includes(t.name)))) || spec.contextServer && !servers.some(server => server.name === 'agentic_context' && server.status === 'connected' && ['read_context', 'search_context'].every(name => server.tools?.some(t => t.name === name))) || hostServer && !servers.some(hostOk)) {
            // Which part failed, in words, and every server's name and state for the record (never a definition or a tool's arguments).
            const stray = servers.filter(server => server.status !== 'disabled' && !hostOk(server) && !mcpReported(server.name) && !(spec.contextServer && bridgeOk(server))).map(server => `${server.name} (${server.status})`);
            const bridge = spec.contextServer ? servers.find(server => server.name === 'agentic_context') : undefined;
            const why = spec.contextServer && !servers.some(bridgeOk) ? `the helper that carries this agent's attached notes ${bridge ? `was ${bridge.status}${bridge.status === 'connected' ? ' without its two tools' : ''}` : 'was not loaded by Claude Code'}`
              : hostServer && !servers.some(hostOk) ? `Lattice Aspect's own tools ${servers.some(server => server.name === HOST_SERVER) ? `were ${servers.find(server => server.name === HOST_SERVER)!.status}, or reported a tool this agent was not given` : 'were not loaded by Claude Code'}`
              : `Claude Code loaded ${stray.length > 1 ? 'servers' : 'a server'} this agent was not given: ${stray.join(', ')}`;
            sink.event({ kind: 'diagnostic', text: 'Claude MCP servers before input', detail: { servers: servers.map(server => ({ name: server.name, status: server.status, tools: server.tools?.length ?? null })), contextBridge: !!spec.contextServer, hostTools: !!hostServer, named: granted } });
            throw coded(`Selected Claude MCP scope is not ready or cannot be verified before input: ${why}. Retry after inspecting integration availability; no message was sent.`, 'FORBIDDEN');
          }
          if (cancelled) return 'cancelled';
          // the owner's named servers this turn did not wait for and that are still connecting: watched once the message has gone
          if (!holdNamed) left = servers.filter(server => granted.includes(server.name) && server.status === 'pending').map(server => server.name);
          // The MCP servers waited for have connected: adopt into the job whatever Claude started outside it, before any input
          // (the processes of those left connecting too, as far as they have started; watchLate adopts again as they come up).
          at('taking custody of what it started', false);
          await owned.adopt();
          at('its executable, which changed on disk', true);
          owned.assertPinned();
          return undefined;
        };
        // an option of this turn the build refused at its own start, named on its stderr, counts only when its process ended
        // before initialize answered (second review: a stray warning naming a flag is not the reason)
        const refusedEarly = () => !initAnswered && refusedArgs.size > 0;
        const aboutBuild = (error: unknown) => !/control request timed out/i.test(String((error as Error)?.message ?? '')) && (refusedEarly() || step.build);
        // why a build could not be driven: the option of this turn it refused at its start, or the check that failed, in its
        // own words without the closing "nothing was sent"
        const whyNot = (error: unknown) => (refusedEarly() ? `it refused ${[...refusedArgs].join(', ')}, which this turn passes` : (error as Error).message.replace(/\s*(No (input|message|prompt|substitution or message) was (submitted|sent)\.?|Nothing was sent\.?)\s*$/i, '').replace(/[.\s]+$/, '').slice(0, 300));
        // a refusal of this turn by its help check is recorded against the build (Health: a release on which turns were refused)
        let outcome: 'cancelled' | undefined;
        try { outcome = await prepare(); }
        catch (error) {
          if (!this.fallback || attempt > 0 || cancelled || submitted || !aboutBuild(error)) {
            if (helpRefused) reportRuntimeVersion(sink, { runtime: 'claude', binary: programOf(binary), version, checks: reportedChecks(checks), refused: true, reason: (error as Error).message });
            throw error;
          }
          // The installed build could not be driven by this SDK before any input: the turn moves to the bundled build, once.
          // Its query is closed first, so its input never yields (input: mine !== attempt), and everything the first attempt
          // started (its process and the stdio MCP servers it started, in its job) is ended before the second starts.
          const installed = { binary, version, checks, reason: whyNot(error) };
          const closing = q; q = undefined; attempt = 1;
          closing?.close();
          await owned.end().catch(() => undefined);
          await owned.close().catch(() => undefined);
          binary = this.fallback; version = ''; checks = undefined; turnCheck = NOTHING_CHECKED; refusedArgs.clear(); helpRefused = false; initAnswered = false;
          owned = ownedTransport(binary, () => this.environment(), spec.actionId, generation, stderrLine);
          options.pathToClaudeCodeExecutable = binary.path; options.spawnClaudeCodeProcess = owned.spawn;
          hostServer = makeHostServer(agentSdk); if (hostServer && options.mcpServers) options.mcpServers[HOST_SERVER] = hostServer;
          try { outcome = await prepare(); }
          catch (second) {
            // stopped while the bundled build was being prepared: a cancel, not a build that could not be driven
            if (cancelled && !submitted) return { state: 'failed', error: 'Cancelled before submission.' };
            sink.event({ kind: 'diagnostic', text: `Claude Code ${installed.version || '(its version could not be read)'} could not be driven by this app's Claude SDK before input (${installed.reason}); the bundled ${version || 'build'} was tried, and could not be either.` });
            if (helpRefused) reportRuntimeVersion(sink, { runtime: 'claude', binary: programOf(binary), version, checks: reportedChecks(checks), refused: true, reason: (second as Error).message });
            throw second;
          }
          // said, recorded and shown in Health only when the bundled build is what runs (second review: not for a turn
          // stopped during the move); an installed build whose version could not be read is recorded too, as such
          if (outcome !== 'cancelled' && q && !cancelled) {
            fellBack = { from: installed.version, reason: installed.reason };
            sink.event({ kind: 'diagnostic', text: `Claude Code ${installed.version || '(its version could not be read)'} could not be driven by this app's Claude SDK ${sdk.sdk ?? ''} (${installed.reason}); this turn runs on the bundled ${version}.` });
            reportRuntimeVersion(sink, { runtime: 'claude', binary: programOf(installed.binary), version: installed.version || UNREAD_VERSION, checks: reportedChecks(installed.checks), fallback: { reason: installed.reason, ranOn: version } });
          }
        }
        if (outcome === 'cancelled' || !q) return { state: 'failed', error: 'Cancelled before submission.' };
        sink.stage?.('ready'); releaseGate();
        const messages = q[Symbol.asyncIterator]();
        while (true) {
          if (policyFailure && Date.now() >= policyStopDeadline) throw coded('Claude did not produce a terminal receipt within the policy-stop deadline; outcome remains unknown.', 'UNKNOWN');
          const next = policyFailure ? await boundedControl(messages.next(), policyStopDeadline - Date.now()) : await messages.next();
          if (next.done) break;
          const message = next.value;
          const m = message as any;
          sink.raw?.(m);
          if (m.session_id && nativeId && m.session_id !== nativeId) throw coded('Claude changed native session identity; continuation refused.', 'CONFLICT');
          if (m.type === 'system' && m.subtype === 'init') {
            initPolicyValidated = false;
            nativeId = m.session_id;
            sink.identified?.(nativeId!);
            if (this.profile) sink.event({ kind: 'diagnostic', text: 'Claude native policy metadata', detail: { tools: Array.isArray(m.tools) ? m.tools.slice(0, 100) : null, toolCount: Array.isArray(m.tools) ? m.tools.length : null, toolSearch: Array.isArray(m.tools) ? m.tools.includes(CLAUDE_TOOL_SEARCH) : null, plugins: Array.isArray(m.plugins) ? m.plugins.slice(0, 100).map((p: any) => ({ name: String(p?.name ?? ''), path: typeof p?.path === 'string' ? p.path.slice(0, 260) : null, source: typeof p?.source === 'string' ? p.source.slice(0, 80) : null })) : null, skills: Array.isArray(m.skills) ? m.skills.slice(0, 100) : null, commands: Array.isArray(m.slash_commands) ? m.slash_commands.slice(0, 100) : null } });
            // the build that runs, as it reports itself (2026-11-11). This message comes after the input has gone, so its
            // version is recorded and shown, never a reason to stop the turn: the checks that can refuse ran before input
            const reported = typeof m.claude_code_version === 'string' && m.claude_code_version.trim() ? m.claude_code_version.trim().slice(0, 40) : undefined;
            ranVersion = reported ?? version;
            // whether it lists its tool search: a server it was not waited for is found on demand only with it (watchLate)
            searchListed = Array.isArray(m.tools) ? m.tools.includes(CLAUDE_TOOL_SEARCH) : undefined;
            if (reported && reported !== version) sink.event({ kind: 'diagnostic', text: `Claude Code reported build ${reported} in its init message; its --version said ${version} before the turn. The init message's is recorded.` });
            try {
            if (m.permissionMode !== 'default') throw coded('Claude did not confirm interactive permissions.', 'FORBIDDEN');
            if (m.apiKeySource !== (this.route?.credential === 'subscription-oauth' ? 'none' : account.apiKeySource)) throw coded('Claude authentication route changed after preflight.', 'FORBIDDEN');
            if (m.model !== spec.config.model && m.model !== selected.resolvedModel) throw coded('Claude changed the configured model.', 'CONFLICT');
            if (!Array.isArray(m.tools) || m.tools.some((name: string) => !allowedTools.includes(name) && !grantedMcpServer(spec, name) && !(granted.length && RESOURCE_HELPERS.includes(name)) && !(spec.contextServer && (/^mcp__agentic_context__(read_context|search_context)$/.test(name) || RESOURCE_HELPERS.includes(name))))) throw coded('Claude reported tools outside the selected policy.', 'FORBIDDEN');
            // Agent names are a definition catalog, not running agents; Agent/Task are excluded tools.
            // Customizations appear only as granted (2026-10-30): other plugins with plugins, skills with skills or plugins,
            // slash commands with any of skills, commands or plugins; with commands alone, exactly the handed-over names and
            // Claude Code's own. A builtin plugin is one in exactly the builtin shape (path "builtin", source "<name>@builtin"):
            // the three 2.1.285 names, or a newer build's own, which runs and is listed in the policy as not reviewed.
            const builtin = (p: any) => typeof p?.name === 'string' && p.path === 'builtin' && p.source === `${p.name}@builtin`;
            const unreviewed: string[] = Array.isArray(m.plugins) ? m.plugins.filter((p: any) => builtin(p) && !CLAUDE_BUILTIN_PLUGINS.has(p.name)).map((p: any) => String(p.name).slice(0, 80)).slice(0, 20) : [];
            // The init message lists every tool of the session, whether its definition is in the prompt or waits for tool search
            // (2.1.322 and 2.1.285 both build it from the whole tool list, tools: e.tools.map(...); deferral is decided per model
            // request), so a required tool must be listed here with tool search on too: the check is the same
            if (this.profile && (!requiredTools.every(name => m.tools.includes(name)) || !Array.isArray(m.plugins) || m.plugins.some((p: any) => !builtin(p) && !(has('skills') && p?.name === CLAUDE_USER_SKILLS_PLUGIN) && !(has('commands') && p?.name === CLAUDE_USER_COMMANDS_PLUGIN) && (!has('plugins') || CLAUDE_BUILTIN_PLUGINS.has(p?.name))) || new Set(m.plugins.map((p: any) => p?.name)).size !== m.plugins.length || !Array.isArray(m.skills) || !has('skills') && !has('plugins') && m.skills.some((name: string) => !handedOrOwn(name)) || !Array.isArray(m.slash_commands) || m.slash_commands.length && !customized || commandsOnly && m.slash_commands.some((name: string) => !handedOrOwn(name)))) throw coded('Claude reported a missing pilot tool or unexpected customization after submission.', 'FORBIDDEN');
            if ((m.mcp_servers ?? []).some((server: any) => !(server.name === HOST_SERVER && hostServer) && !mcpReported(server.name) && (server.name !== 'agentic_context' || !spec.contextServer))) throw coded('Claude reported an unexpected MCP integration.', 'FORBIDDEN');
            if (hostServer && !(m.mcp_servers ?? []).some((server: any) => server.name === HOST_SERVER && server.status === 'connected')) throw coded('Lattice Aspect\'s own tools did not connect; this turn cannot act as configured.', 'FORBIDDEN');
            if (spec.contextServer && !(m.mcp_servers ?? []).some((server: any) => server.name === 'agentic_context' && server.status === 'connected')) throw coded('Selected context MCP failed to connect; context delivery is unconfirmed.', 'FORBIDDEN');
            // what this turn relies on that was measured only on CLAUDE_MEASURED: on another build it runs, and its policy says so
            // (Agentic OS's own check before every tool call, PreToolUse, does not depend on the build)
            const versionGap = unmeasured(ranVersion, CLAUDE_MEASURED, ['--restricted confining its file tools to the working folders and ignoring your settings files', ...('safe-mode' in (options.extraArgs ?? {}) ? ['--safe-mode leaving your customizations out'] : []), ...(this.profile ? ['disableSkillShellExecution stopping a skill\'s inline shell before any hook sees it'] : []), ...(sdk.claudeCode && ranVersion !== sdk.claudeCode ? [`this app's Claude SDK ${sdk.sdk ?? ''} (made with ${sdk.claudeCode}) driving it`] : [])]);
            // the card's amber lines, each kind in its own words: not measured on this build, built-in plugins not reviewed
            // (whatever the build), options not checked or not listed, and the installed build this turn moved away from
            const gaps = turnGaps({ unmeasured: unmeasuredOn(ranVersion, CLAUDE_MEASURED, versionGap), notReadBack: unreviewed.length ? [`built-in plugins this build registers that were not reviewed: ${unreviewed.join(', ')}`] : [], helpUnchecked: helpUnchecked('Claude Code', version, turnCheck), helpNotices: helpNotices('Claude Code', version, turnCheck) });
            const fallbackLine = fellBack ? [`Ran on the bundled Claude Code ${ranVersion}: the installed ${fellBack.from || 'build'} could not be driven by this app's Claude SDK before input (${fellBack.reason}).`] : this.installedSkipped ? [`Ran on the bundled Claude Code ${ranVersion}: the installed Claude Code is not used (${this.installedSkipped.replace(/\.+$/, '')}).`] : [];
            // which of its granted tools this build offered (2026-12-01, second real turn: planning asked for TodoWrite, which
            // 2.1.332 no longer offers): recorded at the start, and said when planning has no tool that writes a list
            const grantTools = claudeGrantToolsOffered(grants, m.tools), noTaskList = claudeOffersNoTaskList({ grantTools }) === true;
            const planningLine = noTaskList ? [`Plan and task list: this Claude Code offered no task-list tool (asked for ${CLAUDE_TASK_LIST_TOOLS.join(', ')}${grantTools.planning?.offered.length ? `; it offered ${grantTools.planning.offered.join(' and ')}` : ''}), so it cannot keep a plan for the Tasks tab.`] : [];
            if (noTaskList) sink.event({ kind: 'diagnostic', text: planningLine[0]!, detail: { grantTools } });
            const versionLines = [...planningLine, ...fallbackLine, ...unconfirmedLine('Claude Code', ranVersion, CLAUDE_MEASURED, versionGap),...(unreviewed.length ? [`This build registers built-in plugins that were not reviewed (${unreviewed.join(', ')}): compiled into Claude Code itself, they are taken as its own, not as your customizations.`] : []), ...helpLines('Claude Code', version, turnCheck)];
            sink.binding(nativeId!, bound = { requested: spec.config.policy, version: claudeCapabilityVersion(ranVersion), runtime: { reportedVersion: ranVersion, build: attempt || this.installedSkipped ? 'bundled' : this.fallback ? 'installed' : 'the only one found', ...(fellBack ? { fallback: { from: fellBack.from, reason: fellBack.reason, ranOn: ranVersion } } : {}), ...(this.installedSkipped ? { installedSkipped: this.installedSkipped } : {}), ...gaps, model: m.model, permissionMode: m.permissionMode, tools: m.tools, accountRoute: this.route?.credential === 'subscription-oauth' ? ('selection' in this.route ? 'your Claude subscription' : this.route.subscriptionType) : account.apiKeySource, mcp: (m.mcp_servers ?? []).map((server: any) => ({ name: server.name, status: server.status })), access: effectiveAccess('claude', spec.config), network: effectiveNetwork(spec.config), ...(grants.length ? { grants, customizations: commandsOnly ? 'your slash commands only (safe mode off for this turn)' : customized ? 'your skills, commands and plugins may load (safe mode off for this turn)' : 'none' } : {}), ...(Object.keys(grantTools).length ? { grantTools } : {}),...(spec.network?.granted ? { networkGrant: spec.network.grantId ?? true } : {}), ...(spec.config.domains?.length ? { domains: spec.config.domains } : {}), approvals: effectiveApprovals('claude', spec.config), ...(spec.config.locations?.length ? { locations: spec.config.locations } : {}), ...(granted.length ? { mcpServers: granted.map(name => ({ name, status: String((m.mcp_servers ?? []).find((server: any) => server.name === name)?.status ?? 'not reported') })) } : {}), ...(toolSearch ? { toolSearch: Array.isArray(m.tools) && m.tools.includes(CLAUDE_TOOL_SEARCH) ? 'on' : 'not reported' } : {}), ...(left.length ? { mcpNotWaitedFor: left } : {}) }, enforcement: [runsTrusted('claude', spec.config) && spec.config.policy !== 'workspace' ? 'Built-in tool set chosen by its filesystem mode and network: Trusted in Standard Local, so every tool its Edit role has, whatever its role' : 'Built-in tool set chosen by this agent\'s role, filesystem mode and network', 'PreToolUse applies the scoped path policy, web destinations and approvals before every call; file results require callback evidence', hostServer ? 'Lattice Aspect\'s own tools, answered by the service for this agent\'s scope' : spec.contextServer ? 'Only the selected read-only context MCP server' : granted.length ? 'No Lattice Aspect MCP tools' : 'No MCP tools', ...(granted.length ? [`Strict MCP configuration: only the MCP servers you named for it (${granted.join(', ')}), from your Claude configuration`] : []), ...(toolSearch && Array.isArray(m.tools) && m.tools.includes(CLAUDE_TOOL_SEARCH) ? ['Claude Code\'s tool search: its MCP servers\' tool definitions stay out of the prompt until it searches for a tool (ToolSearch, which finds only the tools this turn was given); a tool it finds is called by its own name and checked as every other call'] : [])], limitations: [...versionLines, ...(granted.length ? ['The MCP servers you named run as you outside any sandbox; their tools are not confined by its filesystem or network settings.'] : []),effectiveAccess('claude', spec.config) === 'standard' ? 'No OS sandbox: shell commands run as you and can reach the network.' : `No OS sandbox; ${has('subagents') ? 'shell is' : 'shell and subagents are'} disabled${effectiveNetwork(spec.config) === 'off' ? ', and so are network tools' : ''}.`, 'Native default permissions may allow reads without prompting; the scoped callback remains required.', ...(this.profile ? ['Host-managed policy and system/network layers remain uninspected for this limited pilot.'] : ['Runtime authentication activation remains separately gated.']), ...(toolSearch ? ['Its MCP tools found on demand (Claude Code\'s tool search) are confirmed against a stand-in only, not yet by a real turn: Runtime activity shows the prompt\'s size before input and at its first model call.'] : []), ...(left.length ? [`Not waited for, as it runs Trusted with tool search: ${left.length > 1 ? 'the MCP servers you named that were' : 'the MCP server you named that was'} still connecting when the message went in (${left.join(', ')}); ${left.length > 1 ? 'their tools are' : 'its tools are'} to be found on demand once connected, which no real turn has confirmed yet. Runtime activity says when each came up.`] : [])], observedAt: new Date().toISOString(), verified: 'documented' });
            if (!policyFailure) initPolicyValidated = true;
            // the build this turn ran on, as its init message reports it (the record and the first-turn notice; never stops it)
            if (!policyFailure) reportRuntimeVersion(sink, { runtime: 'claude', binary: programOf(binary), version: ranVersion, checks: reportedChecks(checks) });
            } catch (error) {
              // Input already reached the runtime. Deny every later tool, interrupt, and drain an
              // exact terminal receipt instead of abandoning the stream and guessing the outcome.
              policyFailure = (error as Error).message;
              policyStopDeadline ||= Date.now() + 30_000;
              sink.event({ kind: 'diagnostic', text: policyFailure });
              for (const request of pending.values()) request.resolve({ behavior: 'deny', message: 'Runtime policy changed.', interrupt: true });
              pending.clear();
              const receipt = await boundedControl(q.interrupt(), policyStopDeadline - Date.now());
              if (receipt?.still_queued?.length) throw coded('Claude retained queued input after policy stop; outcome remains unknown.', 'UNKNOWN');
            }
          } else if (m.type === 'stream_event') {
            if (m.event?.type === 'message_start') textItem = typeof m.event?.message?.id === 'string' ? m.event.message.id : `claude:${spec.actionId}:${messageOrdinal}`;
            if (m.event?.delta?.type === 'text_delta') { textItem ??= `claude:${spec.actionId}:${messageOrdinal}`; streamed = true; sink.event({ kind: 'text', text: m.event.delta.text, sourceId: m.uuid, itemId: textItem, parentId: m.parent_tool_use_id, nativeTurnId: spec.actionId }); }
          } else if (m.type === 'assistant') {
            if (m.user_message_uuid === spec.actionId) { ownReply = true; sink.stage?.('acknowledged'); sink.acknowledged(spec.actionId); }
            // tools on demand (2026-11-13): the size of the first model call's prompt, once, as the provider counted it
            const first = !promptSaid && !m.parent_tool_use_id ? claudePromptUsage(m.message?.usage) : undefined;
            if (first) { promptSaid = true; sink.event({ kind: 'diagnostic', text: first.text, detail: { ...first.detail, toolSearch } }); }
            const item = textItem ?? (typeof m.message?.id === 'string' ? m.message.id : `claude:${spec.actionId}:${messageOrdinal}`);
            if (!streamed) { const text = (m.message?.content ?? []).filter((block: any) => block.type === 'text').map((block: any) => block.text).join('\n'); if (text) sink.event({ kind: 'text', text, sourceId: m.uuid, itemId: item, nativeTurnId: spec.actionId }); }
            // a synthetic API-error message (its `error`: rate_limit, billing_error...) keeps its words for the turn's end
            if (typeof m.error === 'string' && !m.parent_tool_use_id) apiError = { error: m.error, text: (m.message?.content ?? []).filter((block: any) => block.type === 'text').map((block: any) => block.text).join('\n') };
            sink.messageCompleted?.(item); streamed = false; textItem = undefined; messageOrdinal++;
            for (const block of m.message?.content ?? []) if (block.type === 'tool_use') { if (toolCalls.size < 1000) toolCalls.set(block.id, { name: block.name, input: block.input }); if (SHELL.includes(block.name) && block.input?.run_in_background === true && typeof block.input.command === 'string' && background.size < 8) background.set(block.id, block.input.command.slice(0, 400)); sink.event({ kind: ['Write', 'Edit'].includes(block.name) ? 'change' : 'tool', text: block.name, sourceId: `${m.uuid}:${block.id}`, itemId: block.id, parentId: m.parent_tool_use_id, nativeTurnId: spec.actionId, detail: { phase: 'proposed', name: block.name, arguments: block.input } }); }
          } else if (m.type === 'user') {
            for (const block of m.message?.content ?? []) if (block.type === 'tool_result') {
              const call = toolCalls.get(block.tool_use_id); toolCalls.delete(block.tool_use_id);
              if (block.is_error === true) background.delete(block.tool_use_id);
              const checked = checkedTools.get(block.tool_use_id); checkedTools.delete(block.tool_use_id);
              // A refused call comes back as its own error result, carrying the refusal instead of file content: expected. So
              // does a call Claude Code refused itself before asking (an error result for a call the check never saw): it is
              // that call's failed result, in Claude's own words, and the turn goes on. Any other file-tool result needs an
              // allowed scoped callback for that exact call (claudeFileResult).
              const verdict = this.profile ? claudeFileResult(call?.name, checked, block.is_error === true) : 'checked';
              const unchecked = verdict === 'unchecked';
              // An unchecked result's content is not kept (it could be what the check exists to keep out): the call carries a
              // result that says what happened instead, so its row does not stay open.
              const text = unchecked ? 'Stopped: Claude reported a result for this call that the scoped policy check never allowed; its content was not kept.' : verdict === 'refused-by-claude' ? resultWords(block.content) ?? 'Claude Code refused this call before it ran.' : typeof block.content === 'string' ? block.content : 'Tool result';
              sink.event({ kind: call && ['Write', 'Edit'].includes(call.name) ? 'change' : 'tool', text, sourceId: `${m.uuid}:${block.tool_use_id}`, itemId: block.tool_use_id, parentId: m.parent_tool_use_id, nativeTurnId: spec.actionId, detail: { phase: 'completed', name: call?.name, arguments: call?.input, error: block.is_error === true || unchecked, ...(verdict === 'refused-by-claude' ? { refusedBy: 'claude-code' } : {}), ...(unchecked ? { unchecked: true } : {}) } });
              if (!unchecked) continue;
              if (policyFailure) { sink.event({ kind: 'diagnostic', text: `Another file-tool result without an allowed scoped policy callback (${call?.name ?? 'a file tool'}) arrived while the turn was being stopped.`, itemId: block.tool_use_id, nativeTurnId: spec.actionId }); continue; }
              // The guard (a safety control, unchanged in what it stops): the turn is stopped as the init policy stop does it,
              // every later tool denied, Claude interrupted and its terminal receipt drained, so the turn ends failed with
              // this reason, not unknown, and its runtime is closed in order (2026-12-01, first real turn: the throw here left
              // the turn unknown and its custody unresolved after Claude Code had already exited).
              policyFailure = UNCHECKED_FILE_RESULT;
              policyStopDeadline ||= Date.now() + 30_000;
              sink.event({ kind: 'diagnostic', text: policyFailure, itemId: block.tool_use_id, nativeTurnId: spec.actionId, detail: { tool: call?.name, unchecked: true } });
              for (const request of pending.values()) request.resolve({ behavior: 'deny', message: 'Runtime policy changed.', interrupt: true });
              pending.clear();
              const receipt = await boundedControl(q.interrupt(), policyStopDeadline - Date.now());
              if (receipt?.still_queued?.length) throw coded('Claude retained queued input after policy stop; outcome remains unknown.', 'UNKNOWN');
            }
          } else if (m.type === 'rate_limit_event') { lastRateLimit = m.rate_limit_info; sink.event({ kind: 'usage', text: 'Claude runtime usage report', detail: m.rate_limit_info }); }
          else if (m.type === 'result') {
            if (m.user_message_uuid !== spec.actionId && !m.user_message_uuids?.includes(spec.actionId)) {
              // Measured on a real turn (2026-11-20, Claude Code 2.1.329): a background shell that ended after its turn (Stop ended
              // it, or it finished) leaves its task notification in the session, and the next turn's resumed Claude Code answers it
              // first, as a turn of its own, with a result that names another message, then this one. That result is not this
              // turn's end: it is said and passed over, before any reply to this message, at most a few times. Any other result
              // that does not name this message still leaves the turn's outcome unknown.
              if ((notified || m.origin?.kind === 'task-notification') && !ownReply && notificationResults < 4) {
                notificationResults++;
                sink.event({ kind: 'diagnostic', text: 'Claude first answered the notification of a background task that ended earlier (a turn of its own); this turn waits for the reply to its own message.', sourceId: m.uuid });
                continue;
              }
              throw coded('Claude result does not identify this submitted user message.', 'UNKNOWN');
            }
            sink.stage?.('acknowledged'); sink.acknowledged(spec.actionId);
            sink.event({ kind: 'usage', text: 'Claude turn usage', detail: { usage: m.usage, reportedCostUsd: m.total_cost_usd } });
            releaseInput();
            sink.stage?.('terminal');
            const state = policyFailure ? 'failed' : ['aborted_streaming', 'aborted_tools'].includes(m.terminal_reason) ? 'interrupted' : m.subtype !== 'success' || m.is_error || m.terminal_reason && m.terminal_reason !== 'completed' ? 'failed' : 'finished';
            // an API error ends a turn as subtype "success" with is_error and its words in `result` (no `errors`): kept as its error
            const signal = state === 'failed' && !policyFailure ? claudeSignal(m, apiError, lastRateLimit) : undefined;
            return { state, error: policyFailure ?? (m.errors?.length ? m.errors.join('\n') : m.is_error === true && typeof m.result === 'string' && m.result.trim() ? m.result.slice(0, 2000) : undefined), ...(signal ? { signal } : {}) };
          } else if (m.type === 'system' && m.subtype === 'compact_boundary') {
            // Claude compacted the conversation (lean deliveries, 2026-11-13): the service marks it, so what the agent was told
            // before (a team's brief, a vault line) is given again in full (service.ts shortensHistory)
            sink.event({ kind: 'diagnostic', text: `Claude compacted this conversation${m.compact_metadata?.trigger ? ` (${String(m.compact_metadata.trigger).slice(0, 40)})` : ''}: its own summary now stands for the earlier messages.`, sourceId: m.uuid, detail: { compacted: true } });
          } else if (m.type === 'system' && m.subtype === 'task_notification') {
            // one of its background tasks settled (a background shell, 2026-11-20): its id and status only, never its summary
            notified = true;
            const task = String(m.task_id ?? '').slice(0, 40), status = ['completed', 'failed', 'stopped'].includes(m.status) ? m.status as string : 'ended';
            sink.event({ kind: 'diagnostic', text: `Claude's background task ${task || '(unnamed)'} ${status}.`, sourceId: m.uuid, detail: { backgroundTask: { id: task, status } } });
          } else if (diagnostics++ < 20) sink.event({ kind: 'diagnostic', text: `Unmapped Claude event: ${m.type}/${m.subtype ?? ''}`, sourceId: m.uuid });
        }
        return { state: submitted ? 'unknown' : 'failed', error: submitted ? 'Claude ended without a result.' : 'Claude was cancelled before submission.' };
      } catch (error) { return { state: submitted ? 'unknown' : 'failed', error: (error as Error).message }; }
      finally {
        cancelled = true; releaseGate(); releaseInput();
        for (const request of pending.values()) request.resolve({ behavior: 'deny', message: 'Runtime disconnected.' });
        pending.clear();
        // the watch of the servers it did not wait for ends with the turn: its last adoption runs while the runtime is open
        await watch?.stop();
        q?.close();
      }
    })();
    let closePromise: Promise<void> | undefined;
    // the transport of the build this turn is on (it changes when the turn moves to the bundled build before input)
    return { generation, done, exited: done.then(() => owned.exited()), cleanupCause: () => owned.cleanupCause(), endOwned: () => owned.end(), tree: () => owned.tree(), endMember: (member, helperOnly) => owned.endMember(member, helperOnly), leftRunning: () => [...background.values()], interrupt: async () => {
      if (!submitted) { cancelled = true; releaseGate(); releaseInput(); q?.close(); return 'Cancelled before input submission.'; }
      if (!q) throw coded('Claude is not ready to interrupt.', 'CONFLICT');
      const receipt = await boundedControl(q.interrupt());
      if (receipt?.still_queued?.length) throw coded('Claude reports queued input still present; interruption outcome requires reconciliation.', 'UNKNOWN');
      return receipt ? 'Claude returned an interrupt receipt.' : 'Claude acknowledged the interrupt request; final execution state is observed separately.';
    }, close: () => closePromise ??= Promise.resolve().then(async () => { cancelled = true; releaseGate(); releaseInput(); await watch?.stop(); q?.close(); await done; await owned.close(); }).catch(error => { closePromise = undefined; throw error; }) };
  }
}
