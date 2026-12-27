import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { coded } from '../../lib/http.js';
import { modelListFailure } from './model-list-error.js';
import { isInside } from '../../lib/paths.js';
import { assertProcessScopeOpen } from '../../lib/process-scope.js';
import { loadSqlite } from '../codex-index.js';
import { spawnArgs, type ResolvedBinary } from '../../providers/common.js';
import { beforeRuntime, RuntimeNotStarted, type RuntimeAdapter, type RuntimeHandle, type RuntimeSink, type RuntimeSpec } from './contract.js';
import { antigravityPaths, nebulaRestrictedSettings, nebulaRules, nebulaSessionSettings, projectHooks, rulesReason, safePermissionMode, NEBULA_DENY, PROCEED_MODE, type AntigravityPaths, type SessionSettings } from './antigravity-settings.js';
import { pinRuntimeBinary } from './binary-identity.js';
import { ownedProcess } from './owned-process.js';
import { runtimeJobs } from './runtime-job.js';
import { spawnRuntime } from './runtime-starter.js';
import { RedactedStderrLines } from './runtime-stderr.js';
import { acpSecretValues, withoutSecrets } from './acp-turn.js';
import { cachedVersion, probeKey, probeVersion } from './version-probe.js';
import { cachedChecks, checkCommandLine, checksKey, helpLines, helpLists, helpNotices, helpUnchecked, NOTHING_CHECKED, probeChecks, refusedOptions, reportedChecks, requireVersion, turnGaps, unconfirmedLine, unmeasured, unmeasuredOn, versionLine, type CliChecks, type CliContract, type TurnCheck } from './cli-checks.js';
import { programOf, reportRuntimeVersion } from './runtime-versions.js';
import { runtimeEnvironment } from './runtime-environment.js';
import { nestedProtectedRoots } from './path-policy.js';
import { agyMcpFile, agyServers } from './mcp-servers.js';
import { editingTools, effectiveAccess, runsTrusted, type AccessAvailability } from '../../../shared/access.js';
import type { EffectivePolicy, RuntimeModel } from '../../../shared/unified.js';
import { runtimeLabel } from '../../../shared/identity.js';
import { agySignal } from './limit-signals.js';
import { boundText, boundValue } from './record-text.js';

/**
 * Nebula (Gemini, through the Antigravity CLI `agy`), the owner’s 2026-10-25 plan (docs/AGENTIC-OS-POLARIS-NEBULA-PLAN.md).
 * One owned `agy` process per turn in headless stream-json mode: it reports its conversation id, tools and permission
 * mode in an init event before it reads any input, so the identity and the policy are checked before the message is
 * written to its stdin. What it cannot do, and every card says so: approvals (headless refuses anything that needs one),
 * interrupting mid-step (the process is stopped instead), usage limits and images. Agentic OS's own tools reach it through
 * the tool bridge (writeBridgeFolder): in Standard Local since 2026-11-10, in Project Restricted since 2026-11-20 with that
 * turn's rules allowing exactly the bridge (antigravity-settings.ts nebulaRestrictedSettings).
 *
 * Two filesystem modes since 2026-11-08 (the owner: "Gemini also cannot work in standard local mode and cannot access any
 * skills, plugins etc."). Project Restricted is unchanged: the deny rules in his settings file, --sandbox, plan or
 * accept-edits, every other tool refused headless. Standard Local is his own agy as it is: no --sandbox, its own skills,
 * plugins, slash commands, MCP servers and hooks, approved locations added to its workspace (--add-dir), and the four deny
 * rules Agentic OS added lifted for that session only through --settings (nebulaSessionSettings); Trusted is
 * --dangerously-skip-permissions, confirmed as permission mode always-proceed in the init event.
 */
/** 1.5.0 checked 2026-11-05 on the owner’s PC after agy updated itself (his first real Nebula turn was refused on the 1.4.7 pin):
 * the same flags (--output-format/--input-format stream-json, --print-timeout, --sandbox, --mode, --model, --effort,
 * --conversation), the same init event (conversation_id; init.cwd, model, tools, permission_mode "request-review"),
 * step_update and result (status SUCCESS, response) on a direct plan-mode turn in a scratch folder; `agy models` listed
 * Gemini 4 Argon and 3.8 Flash. New in its tool list: browser_*, search_web, send_message, generate_image, schedule,
 * manage_inbox; the deny rules cover command, read_url, execute_url and mcp, and in Project Restricted every other tool
 * still asks, which headless refuses.
 * 1.5.3 checked 2026-11-08 (init events in a scratch folder, no message sent): --settings (a session-only JSON of
 * settings.json keys; toolPermission "strict" came back as permission_mode strict; a permissions.deny list replaces the
 * file's, an allow list merges), --add-dir (reported in agy's workspaceDirs), --dangerously-skip-permissions (permission
 * mode always-proceed), --mode auto (permission mode unchanged). `agy models` listed Gemini 3.8 Flash (high, medium, low),
 * Claude Sonnet 4.6, Claude Opus 4.6 and GPT-OSS 120B: Gemini 4 Argon was no longer in the list Google returns for the owner’s
 * account that day (it answered his real turns on 2026-11-04 and 2026-11-06); Agentic OS shows the list as agy gives it.
 *
 * Those are the releases this adapter's behaviour was checked on by a person. Since 2026-11-11 they decide nothing about
 * running (the owner: "Pinning to one version is not a solution"): any release runs when its help lists everything the
 * turn's command line uses (AGY_CONTRACT) and its init event confirms the turn's settings, and on a release not listed
 * here the turn's policy says which of agy's own guarantees were not measured on it. */
export const AGY_MEASURED: readonly string[] = ['1.5.0', '1.5.3'];
/** The capability version a turn records: the release agy reported, and this adapter's own revision. */
export const nebulaCapabilityVersion = (version: string): string => `agy-${version}/nebula-2`;
/** Windows' command line is bounded; the message goes through stdin, but the turn's framed text is still bounded. */
const MAX_TEXT = 200_000;
const INIT_TIMEOUT_MS = 60_000;
const PROBE_MS = 15_000;

/**
 * What this adapter passes to agy, as its help lists it (one line per flag, on stderr; the --mode and format values in the
 * flag's own line; `models` among its sub-commands). Checked against each agy binary and release once, and every turn's
 * command line against that; kept next to the arguments below so the two cannot drift (nebula-runtime.test.ts builds the
 * arguments of every kind of turn and checks each against this). restricts: what a confined agent (not Trusted) is refused
 * for when its help lacks it; anything else missing is said and the turn runs (agy rejects a flag it does not take itself:
 * "flags provided but not defined", measured 2026-11-11).
 */
export const AGY_CONTRACT: CliContract = {
  pages: [{ name: '', args: ['--help'] }],
  flags: { '': ['--output-format', '--input-format', '--print-timeout', '--sandbox', '--mode', '--dangerously-skip-permissions', '--settings', '--disable-slash-commands', '--add-dir', '--model', '--effort', '--conversation'] },
  values: { '--output-format': ['stream-json'], '--input-format': ['stream-json'], '--mode': ['accept-edits', 'plan'] },
  valued: ['--output-format', '--input-format', '--print-timeout', '--mode', '--settings', '--add-dir', '--model', '--effort', '--conversation'],
  subcommands: { '': ['models'] },
  restricts: {
    '--sandbox': 'the sandbox of its terminal',
    '--mode plan': 'Review\'s plan mode, in which edits ask and headless mode refuses them',
    '--settings': 'this turn\'s own rules in place of your settings file\'s deny list',
    '--disable-slash-commands': 'skills and slash commands kept from expanding',
  },
  usedBy: {
    '--output-format': 'every turn', '--output-format stream-json': 'every turn', '--input-format': 'every turn', '--input-format stream-json': 'every turn', '--print-timeout': 'every turn', '--mode': 'every turn',
    '--sandbox': 'Project Restricted agents', '--mode plan': 'Review agents below Trusted', '--mode accept-edits': 'Edit agents and Trusted agents in any role', '--dangerously-skip-permissions': 'Trusted agents',
    '--settings': 'Standard Local agents, and Project Restricted agents handed Lattice Aspect\'s own tools', '--disable-slash-commands': 'Standard Local agents with slash commands off', '--add-dir': 'agents with added folders or Lattice Aspect\'s own tools',
    '--model': 'agents with a model chosen', '--effort': 'agents with a reasoning effort chosen', '--conversation': 'a conversation\'s later turns', 'the models command': 'the model list',
  },
};
/** What agy reported for --version: its first line (`1.5.3`). */
export const agyVersion = (stdout: string | undefined): string | undefined => versionLine(stdout);
/**
 * `agy models` reports one row as `<model id>\t<label>`, and an explicit pairing is its final parenthesized list
 * (for example `Gemini 3.8 Flash (high, medium, low)`).  A lone parenthesized display qualifier such as `(Thinking)`
 * is not a list and is not treated as an effort. The id is deliberately not interpreted: agy has changed ids before,
 * and an id that happens to end in an effort-shaped word is not a contract. A row with no pairing list offers no
 * invented effort choices; an explicit saved pair still reaches agy, which remains the authority on it.
 */
export function agyReportedEfforts(label: string): string[] {
  const report = /\(([^()]*)\)\s*$/.exec(label)?.[1];
  if (!report) return [];
  const values = report.split(',');
  if (values.length < 2) return [];
  const efforts: string[] = [];
  for (const value of values) {
    const effort = value.trim().toLowerCase();
    if (/^[a-z][a-z0-9-]{0,29}$/.test(effort) && !efforts.includes(effort)) efforts.push(effort);
  }
  return efforts;
}

/** What this runtime is called in what it says: Nebula on the owner's install, Gemini on any other. */
const nebula = () => runtimeLabel('antigravity');
/** The agy mode a turn runs in: accept-edits for its Edit role's tools (a role that writes, or Trusted in Standard Local in
 * any role since 2026-11-12: shared/access.ts editingTools), plan mode for a reviewer below Trusted. */
export const nebulaMode = (config: RuntimeSpec['config']): 'accept-edits' | 'plan' => (editingTools('antigravity', config) ? 'accept-edits' : 'plan');

/** Why a configuration cannot run on Nebula (undefined: it can). Checked before anything is started. */
export function nebulaConfigProblem(config: RuntimeSpec['config']): string | undefined {
  const standard = effectiveAccess('antigravity', config) === 'standard';
  if (config.role && !['review', 'edit'].includes(config.role)) return `${nebula()} can review or edit; the Test and Coordinate roles are not offered for it (its Edit role has every tool Test would, and it leads a team from Review).`;
  if ((config.mcp?.length || config.mcpRead?.length) && !standard) return `${nebula()}'s MCP servers are denied by its rules in Project Restricted; Standard Local can name them.`;
  if (config.tools?.length) return `${nebula()} has no development tools.`;
  if (config.domains?.length) return `${nebula()} has no network destinations.`;
  if (!standard) {
    if ((config.network ?? 'off') !== 'off') return `${nebula()}'s network stays off in Project Restricted: its URL tools are denied by its rules and headless mode refuses its other web tools.`;
    if (config.approvals && config.approvals !== 'scoped') return `${nebula()} cannot ask for approvals: in headless mode anything needing one is refused.`;
    if (config.locations?.length) return `${nebula()} works in its folder only in Project Restricted; Standard Local adds folders to its workspace.`;
    return undefined;
  }
  // Standard Local (2026-11-08): his own agy rules, so nothing can be kept offline and nothing can ask
  if ((config.network ?? 'off') !== 'on') return `${nebula()} Standard Local runs with your own agy rules, so its network cannot be kept off; choose Project Restricted for an offline ${nebula()}.`;
  if (config.approvals === 'ask') return `${nebula()} cannot ask for approvals: in headless mode anything needing one is refused.`;
  // Trusted in any role (2026-11-10, the owner: "Why do we keep limiting Codex?!"; every runtime gets what the others get), with
  // every tool since 2026-11-12 (shared/access.ts editingTools): a Trusted reviewer runs as its Edit role does, accept-edits
  // and no plan mode, with --dangerously-skip-permissions. The init event's always-proceed is still confirmed.
  // read-only locations (2026-11-10) are workspace folders with edits denied for its turns (antigravity-settings.ts readOnlyDenyRule)
  return undefined;
}

/**
 * The tool bridge for one Standard Local turn (turn-tools.ts): agy takes MCP servers only from files (its docs: the
 * global ~/.gemini/config/mcp_config.json, a workspace's .agents/mcp_config.json, a plugin's), never from a flag or its
 * settings, and the owner's own files are never written. So the bridge goes in a folder of the session, as that
 * folder's .agents/mcp_config.json, and the folder is added to agy's workspace with --add-dir. The file holds this
 * turn's secret (turn-tools.ts bridgePerTurn): the folder is under the session's own folder in the app's data folder
 * (bridge.folder, since the review of 2026-11-10; never the system temp folder), owner-only where the OS has file modes,
 * written again with each turn's secret and removed when the turn ends however it ends. That agy reads .agents/ in a
 * folder added this way is documented as likely, not measured.
 *
 * Lean deliveries (2026-11-13): the folder's path is the same on every turn of one conversation (bridgeKey), so the
 * command line, and whatever of it agy names in its prompt (its workspace folders, if it names them), stays the same
 * from turn to turn and the provider's cache of the prompt's beginning is not broken by a new folder name each turn.
 * Only the path stays: the secret is still this turn's alone, written into the file before the turn and removed with
 * the folder after it, and `turn` marks whose file it is, so a turn that ends late never removes the next turn's.
 */
export function writeBridgeFolder(bridge: NonNullable<RuntimeSpec['toolBridge']>, key: string, turn?: string): string {
  if (!/^[A-Za-z0-9-]{8,80}$/.test(key)) throw new Error('Invalid turn key for the tool bridge folder.');
  if (typeof bridge.folder !== 'string' || !path.isAbsolute(bridge.folder)) throw new Error('The tool bridge has no folder of its session.');
  const dir = path.join(bridge.folder, `bridge-${key}`), agents = path.join(dir, '.agents');
  try {
    fs.mkdirSync(agents, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(agents, 'mcp_config.json'), JSON.stringify({ mcpServers: { [bridge.name]: { command: bridge.command, args: bridge.args, env: bridge.env } } }), { encoding: 'utf8', mode: 0o600 });
    if (turn) fs.writeFileSync(path.join(dir, '.turn'), turn, { encoding: 'utf8', mode: 0o600 });
  } catch (error) { fs.rmSync(dir, { recursive: true, force: true }); throw error; }
  return dir;
}
/** The bridge folder's name for one conversation: the same on every turn of it (writeBridgeFolder). */
export const bridgeKey = (osId: string) => `c-${createHash('sha256').update(osId).digest('hex').slice(0, 16)}`;
/** Removes a bridge folder this turn wrote, unless a later turn has written it since (its `.turn` names that turn). */
export function removeBridgeFolder(dir: string, turn: string): void {
  try { if (fs.readFileSync(path.join(dir, '.turn'), 'utf8') !== turn) return; } catch { /* no mark (removed already, or never written): removed below if it is there */ }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * The MCP servers agy may find in the .agents/mcp_config.json of its folder and of each folder added to its workspace,
 * by name (2026-11-10, review of the tool bridge): with the bridge allowed and no server named, mcp(*) cannot stay (agy:
 * Deny > Ask > Allow, so it would deny the bridge too), and these are denied by name beside the servers of his agy file.
 */
export function workspaceServers(folders: string[]): string[] {
  const names = new Set<string>(), seen = new Set<string>();
  for (const folder of folders) {
    const key = path.resolve(folder).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    for (const s of agyServers(path.join(folder, '.agents', 'mcp_config.json'))) names.add(s.name);
  }
  return [...names];
}

/**
 * Project Restricted with the tool bridge (2026-11-20): the first .agents/mcp_config.json naming a server in the work folder
 * or a folder above it (agy reads every .agents/ between them, projectHooks), or undefined. While one is there the turn keeps
 * mcp(*) and is not handed the bridge: a server in a file the agent can write would otherwise be held only by a deny of its
 * name, and whether agy starts the process of a server whose tools are denied is not measured.
 */
export function restrictedServerFile(cwd: string): string | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const file = path.join(dir, '.agents', 'mcp_config.json');
    if (agyServers(file).length) return file;
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** The per-session settings as a file for --settings (inline JSON would have to survive cmd quoting on a shell-run
 * binary). One file per content under the temp folder, written once and reused. */
export function settingsFile(json: string): string {
  const dir = path.join(os.tmpdir(), 'agentic-os-nebula');
  const file = path.join(dir, `settings-${createHash('sha256').update(json).digest('hex').slice(0, 16)}.json`);
  try { if (fs.readFileSync(file, 'utf8') === json) return file; } catch { /* written below */ }
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, json, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** How much of agy's tool_info a step's event keeps (2026-12-01): its output (a command's, a read's "N lines, N bytes", an
 * MCP tool's result) to AGY_OUTPUT characters, each parameter's string to AGY_PARAM, so the event's detail stays inside the
 * 16,000 characters the service keeps whole (service.ts event). */
export const AGY_OUTPUT = 6000, AGY_PARAM = 600;
/**
 * agy's tool_info as a step's event keeps it: its name, its parameters (strings bounded, MCP Arguments nested one level
 * deeper) and its output, bounded; outputCut when the output was longer. Measured in the installed app's record of managed
 * Gemini conversations (2026-12-01): read_file has parameters Path, StartLine, EndLine, ByteOffset and output "N lines, N
 * bytes"; run_command CommandLine and output "Command … code N.", "Command output:" and the output; write_file Path alone;
 * search_web query; call_mcp_tool ServerName, ToolName and Arguments, and output the tool's result. No error flag.
 */
export function agyInfo(info: Record<string, unknown>): { info: Record<string, unknown>; outputCut: boolean } {
  const out: Record<string, unknown> = {};
  if (typeof info.name === 'string') out.name = info.name.slice(0, 80);
  // the parameters to 9,000 characters in all: each string to AGY_PARAM, or shorter when there are many of them
  if (info.parameters && typeof info.parameters === 'object') for (const [max, keys, depth] of [[AGY_PARAM, 16, 4], [200, 16, 4], [60, 8, 3]] as const) { out.parameters = boundValue(info.parameters, max, keys, depth); if (JSON.stringify(out.parameters).length <= 9000) break; }
  let outputCut = false;
  if (typeof info.output === 'string') {
    // what the parameters leave of the room, never under a thousand characters
    const room = Math.max(1000, Math.min(AGY_OUTPUT, 14_000 - JSON.stringify(out).length));
    const kept = boundText(info.output, room);
    out.output = kept.text; outputCut = kept.cut;
  }
  for (const [k, v] of Object.entries(info)) if (!(k in out) && k !== 'output' && k !== 'parameters' && (typeof v === 'boolean' || typeof v === 'number')) out[k.slice(0, 40)] = v;
  return { info: out, outputCut };
}

/**
 * The conversation's event for one agy step that runs a tool (a step_update naming tool_name), as this adapter sends it;
 * undefined for a step without one. Live Activity reads the same event (upgrade plan 3.3, activity/normalize.ts
 * parseManaged): which tool ran and when it was done. Since 2026-12-01 its tool_info is kept bounded (agyInfo), which the
 * conversation's rows read for the file, the command, the MCP tool and the output (client/src/agents/work.ts).
 */
export function agyToolEvent(s: Record<string, unknown>, turnId: string): Parameters<RuntimeSink['event']>[0] | undefined {
  if (typeof s.tool_name !== 'string') return undefined;
  // a step agy reports ended without DONE (an error, a cancellation, a refusal) is a failed one, its state kept as agy wrote it
  // (2026-12-01: three denied run_command steps were recorded as only started, the state they ended in collapsed into it)
  const state = typeof s.state === 'string' ? s.state.slice(0, 40) : undefined;
  const tool = s.tool_name.slice(0, 80), phase = state === 'DONE' ? 'completed' : state && AGY_FAILED.test(state) ? 'failed' : 'started';
  // edit_file (agy 1.5.21, measured 2026-12-01) changes a file as write_file does
  const kind = /write|replace|sed_file|notebook_edit|edit_file/.test(tool) ? 'change' : 'tool';
  const kept = s.tool_info && typeof s.tool_info === 'object' && !Array.isArray(s.tool_info) ? agyInfo(s.tool_info as Record<string, unknown>) : undefined;
  return { kind, text: tool, sourceId: `step-${String(s.step_index)}:${phase}`, itemId: `step-${String(s.step_index)}`, nativeTurnId: turnId, detail: { phase, tool, stepType: s.step_type, ...(phase === 'failed' ? { error: true, state } : {}), ...(kept ? { info: kept.info } : {}), ...(kept?.outputCut ? { outputCut: true } : {}) } };
}
/** agy's step states that end a step without its result. */
const AGY_FAILED = /ERROR|FAIL|CANCEL|DENIED|REJECT|INVALID|ABORT/i;

/**
 * How agy's own conversation store (`~/.gemini/antigravity-cli/conversations/<conversation>.db`, its `steps` table) says
 * the steps of a turn ended, for those its stream reported only as started (2026-12-01, a real turn: three run_command
 * steps that agy's permission rules denied reached the stream as a start and nothing more, while its store had each one
 * with status 7 and error_details "permission check failed for unsandboxed …: Permission denied for unsandboxed(…).
 * Matches user-configured deny rule."). Read once at the turn's end, read only, its real path inside agy's own folder;
 * nothing of a sign-in is in that table. A step whose status is DONE (3) is completed; any other status that carries
 * error_details is failed, with the error's readable words; anything else is left as the stream said. Never throws.
 */
export const AGY_STEP_DONE = 3;
export function agyStoredOutcomes(dbFile: string, root: string, indices: readonly number[]): Map<number, { done: true } | { failed: true; status: number; reason?: string }> {
  const out = new Map<number, { done: true } | { failed: true; status: number; reason?: string }>();
  const wanted = [...new Set(indices.filter((n) => Number.isInteger(n) && n >= 0))].slice(0, 200);
  if (!wanted.length) return out;
  let conn: InstanceType<NonNullable<ReturnType<typeof loadSqlite>>['DatabaseSync']> | undefined;
  try {
    const real = fs.realpathSync.native(dbFile), base = fs.realpathSync.native(root);
    if (!isInside(base, real) || !fs.statSync(real).isFile()) return out;
    const sqlite = loadSqlite();
    if (!sqlite) return out;
    conn = new sqlite.DatabaseSync(real, { readOnly: true });
    const rows = conn.prepare(`select idx, status, error_details from steps where idx in (${wanted.map(() => '?').join(',')})`).all(...wanted);
    for (const row of rows) {
      const idx = Number(row.idx), status = Number(row.status);
      if (!Number.isInteger(idx) || !Number.isInteger(status)) continue;
      if (status === AGY_STEP_DONE) { out.set(idx, { done: true }); continue; }
      const reason = readableWords(row.error_details);
      if (reason) out.set(idx, { failed: true, status, reason });
    }
  } catch { /* no store, a locked or newer one: the stream's word stands */ }
  finally { try { conn?.close(); } catch { /* closed */ } }
  return out;
}
/** The readable words of one of agy's stored blobs: its longest printable run (agy writes the error twice), to 500 characters. */
export function readableWords(blob: unknown): string | undefined {
  const bytes = blob instanceof Uint8Array ? Buffer.from(blob) : typeof blob === 'string' ? Buffer.from(blob, 'utf8') : undefined;
  if (!bytes?.length) return undefined;
  // printable runs: split at a control character (a line break and a tab kept) and at a byte that is not text
  const runs: string[] = [];
  let run = '';
  for (const ch of bytes.toString('utf8')) {
    const c = ch.charCodeAt(0);
    if (c < 9 || (c > 13 && c < 32) || c === 0xfffd) { runs.push(run); run = ''; } else run += ch;
  }
  runs.push(run);
  for (let i = runs.length - 1; i >= 0; i--) { runs[i] = runs[i]!.trim(); if (runs[i]!.length < 12) runs.splice(i, 1); }
  const best = runs.sort((a, b) => b.length - a.length)[0];
  return best ? best.slice(0, 500) : undefined;
}

type AgyEvent = { event?: string; conversation_id?: string; init?: { cwd?: unknown; tools?: unknown; permission_mode?: unknown; model?: unknown }; step_update?: Record<string, unknown>; result?: { status?: string; error?: string; response?: string; usage?: unknown } } & Record<string, unknown>;
const STATUS: Record<string, 'finished' | 'interrupted' | 'failed'> = { SUCCESS: 'finished', CANCELED: 'interrupted', INTERRUPTED: 'interrupted', ERROR: 'failed', INVALID: 'failed' };
/**
 * agy ends a turn with status ERROR and "API error (attempt N): ..." when one of its attempts at the provider failed, even
 * when a later attempt went through and the answer arrived (2026-11-12, live: four turns in a row answered, each recorded
 * failed with "API error (attempt 1): UNAVAILABLE (code 503)"). Such an ending is a finished turn when the last step the
 * turn completed is the model's own text. With no completed answer, or any other error, it is the failure agy reports.
 */
export const agyAnsweredDespiteAttempt = (status: unknown, error: unknown, answered: boolean): boolean => STATUS[String(status)] === 'failed' && answered && /^API error \(attempt \d+\)/i.test(String(error ?? ''));
const sameFolder = (a: unknown, b: string) => typeof a === 'string' && a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();

export class AntigravityManagedAdapter implements RuntimeAdapter {
  readonly id = 'antigravity';
  constructor(private readonly bin: ResolvedBinary, private readonly paths: AntigravityPaths = antigravityPaths(), private readonly env: NodeJS.ProcessEnv = runtimeEnvironment(process.env)) {}

  /** Project Restricted when its rules are in place; Standard Local is his own agy, always offered (2026-11-08). */
  async access(): Promise<AccessAvailability[]> {
    const rules = nebulaRules(this.paths);
    return [
      { provider: 'antigravity', mode: 'restricted', available: rules.ok, ...(rules.ok ? {} : { reason: rulesReason(rules) }) },
      { provider: 'antigravity', mode: 'standard', available: true },
    ];
  }

  async models(cwd: string): Promise<RuntimeModel[]> {
    const sp = spawnArgs(this.bin, ['models']);
    const r = spawnSync(sp.file, sp.argv, { cwd, env: this.env, windowsHide: true, shell: sp.shell, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw coded(modelListFailure('antigravity', r), 'UNAVAILABLE');
    return r.stdout.split(/\r?\n/).map(line => /^([a-z0-9][a-z0-9._-]{0,80})\t(.{1,120})$/i.exec(line.trim())).filter((m): m is RegExpExecArray => !!m).map(m => ({ id: m[1]!, label: m[2]!.trim(), efforts: agyReportedEfforts(m[2]!.trim()), images: false }));
  }

  /** Before start (Herdr H5's hook): agy's version and its help, read off the event loop and kept per binary and release,
   * so start checks the turn's own command line against them at once. A missing version refuses here, as not started. */
  async preflight(_spec?: RuntimeSpec): Promise<void> {
    const key = beforeRuntime(() => probeKey('antigravity', this.bin, this.env));
    const probed = await probeVersion(key, this.bin, this.env, PROBE_MS);
    const version = beforeRuntime(() => requireVersion('agy', agyVersion(probed.stdout), probed.stdout, probed.reason));
    await probeChecks(checksKey(key, version), this.bin, this.env, AGY_CONTRACT, version, PROBE_MS);
  }

  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    const generation = spec.generation ?? randomUUID();
    const standard = effectiveAccess('antigravity', spec.config) === 'standard', trusted = runsTrusted('antigravity', spec.config);
    const protectedFolders = trusted ? [] : nestedProtectedRoots(spec.cwd, spec.protectedRoots);
    // its Edit role's mode and rules: a role that writes, or Trusted in Standard Local in any role (2026-11-12, nebulaMode)
    const write = nebulaMode(spec.config) === 'accept-edits';
    // approved locations and the attachment folders of this send become workspace folders (2026-11-08: the owner’s zip). The
    // vault folder only while it may change the notes directly (spec.vaultWrite; the owner, 2026-11-10: Trusted, and his grant):
    // a workspace folder is read and written alike, and the rules this adapter writes have no checked form that keeps agy
    // from writing under a folder (the ones it writes are command(*), read_url(*), execute_url(*) and mcp(...); whether
    // write_file takes an absolute folder is not measured), so with reading alone (spec.vaultRead) the folder is withheld,
    // as the review of 2026-11-10 decided, and Gemini reaches the notes through the tool bridge's vault tools. Under
    // vaultWrite writing is intended: what keeps it to notes is the line it receives, and what it changes in notes is
    // listed after the turn (vault/direct-writes.ts).
    const addDirs: string[] = [];
    if (standard) for (const d of [...(spec.config.locations ?? []).map(l => l.path), ...(spec.attachmentRoots ?? []), ...(spec.vaultWrite ? [spec.vaultWrite.path] : [])]) if (!addDirs.some(x => x.toLowerCase() === d.toLowerCase())) addDirs.push(d);
    // read-only approved locations (2026-11-10): in the workspace like the rest, with edits denied for its turns by rule;
    // a Review agent's plan mode refuses edits anyway. A writable location is never read only (and never a read-only rule)
    // Scoped agents can read attachment copies. Trusted agents can edit their copies.
    const readOnlyDirs = standard ? [...(spec.config.locations ?? []).filter(l => !l.write || !write).map(l => l.path), ...(trusted ? [] : spec.attachmentRoots ?? [])] : [];
    // the tool bridge (turn-tools.ts) in either mode (2026-11-20): in Project Restricted that turn's rules allow exactly the
    // bridge in place of mcp(*) (nebulaRestrictedSettings), unless a server it could not hold by mcp(*) is near (below)
    let bridge = spec.toolBridge, shadowed: string | undefined;
    // the bridge's folder, the same path on every turn of this conversation (bridgeKey); known before it is written, so
    // Project Restricted's rules can deny agy's edits under it
    const bridgePath = bridge ? path.join(bridge.folder, `bridge-${bridgeKey(spec.osId)}`) : undefined;
    let probe: string | undefined, checked = false, session: SessionSettings | undefined, settingsPath: string | undefined, bridgeDir: string | undefined;
    // the release agy reported, what its help lists (AGY_CONTRACT, kept per binary) and what this turn's command line met in
    // it: options passed though not listed (open agents, or not a restriction), pages and values not checked
    let version = '', checks: CliChecks | undefined, turnCheck: TurnCheck = NOTHING_CHECKED;
    // the turn's command line; the tool bridge's folder is written only after the check, so the check sees a stand-in name
    const argsFor = (bridgeFolder?: string) => ['--output-format=stream-json', '--input-format=stream-json', '--print-timeout=0s', ...(standard ? [] : ['--sandbox']), `--mode=${write ? 'accept-edits' : 'plan'}`,
      ...(trusted ? ['--dangerously-skip-permissions'] : []), ...(settingsPath ? [`--settings=${settingsPath}`] : []), ...(standard && !session!.slash ? ['--disable-slash-commands'] : []), ...addDirs.map(d => `--add-dir=${d}`), ...(bridgeFolder ? [`--add-dir=${bridgeFolder}`] : []),
      ...(spec.config.model ? [`--model=${spec.config.model}`] : []), ...(spec.config.effort ? [`--effort=${spec.config.effort}`] : []), ...(spec.nativeId ? [`--conversation=${spec.nativeId}`] : [])];
    // a check that refuses the turn is recorded as this release seen with that refusal (no turn counted); trusted: an open
    // agent, which no missing option refuses
    const refused = (error: unknown) => { reportRuntimeVersion(sink, { runtime: 'antigravity', binary: programOf(this.bin), version, checks: reportedChecks(checks), refused: true, reason: (error as Error).message }); return error; };
    beforeRuntime(() => {
      const problem = nebulaConfigProblem(spec.config); if (problem) throw coded(`${problem} Nothing was sent.`, 'UNSUPPORTED');
      if (spec.images?.length) throw coded(`${nebula()} does not take images. Nothing was sent.`, 'UNSUPPORTED');
      if (standard) {
        // his own agy as it is (its hooks and plugins are his); only the four rules Agentic OS added are lifted, per session
        try {
          const known = agyServers(this.paths.customization ? path.join(this.paths.customization, 'mcp_config.json') : agyMcpFile()).map(s => s.name);
          const nearby = bridge ? workspaceServers([spec.cwd, ...addDirs]) : [];
          // a server of his own under the bridge's name would be allowed by the bridge's rule too: no bridge in this turn
          if (bridge && [...known, ...nearby].includes(bridge.name)) { shadowed = `one of your MCP servers is named ${bridge.name}`; bridge = undefined; }
          const named = spec.config.mcp ?? [];
          // a server held to reading (4b.5) with tools marked counts as named here, so the others are denied by name
          const reading = (spec.config.mcpRead ?? []).filter(n => spec.mcpReadTools?.[n]?.length);
          // the bridge is allowed by name like a server the agent names (mcp(agentic_os_tools/*)). With servers named, the
          // others of his agy file are denied by name exactly as before; with none named, mcp(*) would deny the bridge too,
          // so every server agy may find (his file, and the .agents folders of its folder and its added folders) is denied
          // by name instead
          session = nebulaSessionSettings(this.paths, { grants: spec.config.grants ?? [], mcp: [...named, ...(bridge ? [bridge.name] : [])], ...(spec.config.mcpRead?.length ? { mcpRead: Object.fromEntries(spec.config.mcpRead.map(n => [n, spec.mcpReadTools?.[n] ?? []])) } : {}), knownServers: bridge && !named.length && !reading.length ? [...new Set([...known, ...nearby])] : known, readOnly: [...readOnlyDirs, ...protectedFolders] });
          settingsPath = settingsFile(session.settings);
        } catch (error) {
          // a server held to reading that one of his own allow rules reaches (4b.5) is a refusal in its own words
          if ((error as { code?: string }).code === 'FORBIDDEN') throw coded(`${(error as Error).message} Nothing was sent.`, 'FORBIDDEN');
          throw coded(`${nebula()}'s session settings could not be prepared: ${(error as Error).message} Nothing was sent.`, 'UNAVAILABLE');
        }
      } else {
        const rules = nebulaRules(this.paths); if (!rules.ok) throw coded(rulesReason(rules), 'FORBIDDEN');
        const hooks = projectHooks(spec.cwd); if (hooks) throw coded(`${nebula()} cannot run here: ${hooks} can run commands outside its rules. Nothing was sent.`, 'FORBIDDEN');
        // Agentic OS's own tools in Project Restricted (2026-11-20): this turn's rules are the file's with mcp(*) replaced by a
        // deny of each server of his agy file by name and the bridge allowed, and agy's edits under the bridge's folder and
        // its work folder's .agents denied. Not while a server of his has the bridge's name (its rule would allow it too), nor
        // while a .agents/mcp_config.json in or above its folder names a server: that one stays held by mcp(*)
        if (bridge) {
          try {
            const known = agyServers(this.paths.customization ? path.join(this.paths.customization, 'mcp_config.json') : agyMcpFile()).map(s => s.name);
            const near = restrictedServerFile(spec.cwd);
            // a release whose kept help lacks --settings (before 1.5.3) keeps Project Restricted as it was, without the bridge
            const seen = probeKey('antigravity', this.bin, this.env), release = cachedVersion(seen), help = release !== undefined && agyVersion(release) ? cachedChecks(checksKey(seen, agyVersion(release)!)) : undefined;
            if (helpLists(help, '', '--settings') === false) { shadowed = 'this agy\'s help does not list --settings, which the rules of such a turn need'; bridge = undefined; }
            else if (known.includes(bridge.name)) { shadowed = `one of your MCP servers is named ${bridge.name}`; bridge = undefined; }
            else if (near) { shadowed = `${near} names an MCP server, which Project Restricted keeps denied with every server (mcp(*))`; bridge = undefined; }
            else {
              session = nebulaRestrictedSettings(this.paths, { bridge: bridge.name, knownServers: known, readOnly: [bridgePath!, path.join(spec.cwd, '.agents')], protectedFolders });
              settingsPath = settingsFile(session.settings);
            }
          } catch (error) { throw coded(`${nebula()}'s rules for Lattice Aspect's tools could not be prepared: ${(error as Error).message} Nothing was sent.`, 'UNAVAILABLE'); }
        }
        if (!bridge && protectedFolders.length) {
          try {
            session = nebulaRestrictedSettings(this.paths, { protectedFolders });
            settingsPath = settingsFile(session.settings);
          } catch (error) { throw coded(`${nebula()}'s session settings could not be prepared: ${(error as Error).message} Nothing was sent.`, 'UNAVAILABLE'); }
        }
      }
      if (spec.text.length + (spec.context?.text?.length ?? 0) > MAX_TEXT) throw coded(`The message is too long for ${nebula()}. Nothing was sent.`, 'TOO_LARGE');
      // the release and its help (Herdr H5): a binary already read decides here, at once; otherwise run() reads them
      // asynchronously. What refuses is an option this turn uses that its help does not list, never the release itself
      probe = probeKey('antigravity', this.bin, this.env);
      const kept = cachedVersion(probe);
      if (kept !== undefined) {
        version = requireVersion('agy', agyVersion(kept), kept);
        checks = cachedChecks(checksKey(probe, version));
        if (checks) { try { turnCheck = checkCommandLine('agy', checks, argsFor(bridge ? 'agentic-os-bridge' : undefined), AGY_CONTRACT, trusted); } catch (error) { throw refused(error); } checked = true; }
      }
    });
    // written last, so a refusal above leaves nothing behind; removed once the turn's process has exited, or at once when
    // none was started (below)
    const handed = bridge;
    if (handed) beforeRuntime(() => {
      // the same folder on every turn of this conversation (bridgeKey); this turn's secret in it, marked as this turn's
      try { bridgeDir = writeBridgeFolder(handed, bridgeKey(spec.osId), generation); }
      catch (error) { throw coded(`${nebula()}'s tool bridge could not be prepared: ${(error as Error).message} Nothing was sent.`, 'UNAVAILABLE'); }
    });
    const removeBridge = () => { if (bridgeDir) try { removeBridgeFolder(bridgeDir, generation); } catch { /* the session's folder keeps it; nothing reads it, and its secret was this turn's only */ } };
    const args = argsFor(bridgeDir);

    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, settled = false;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(resolve => { finish = r => { if (!settled) { settled = true; resolve(r); } }; });
    let child: ChildProcessWithoutNullStreams | undefined, owned: ReturnType<typeof ownedProcess> | undefined;
    // available at once (the service watches it as soon as start returns); settles when the process has exited, or
    // straight away when none was started
    let markExited!: () => void;
    const exited = new Promise<void>(resolve => { markExited = resolve; });
    void exited.then(removeBridge);
    let submitted = false, acknowledged = false, cancelled = false, answered = false, conversation: string | undefined, initEvent: AgyEvent | undefined, sawInit: (e: AgyEvent) => void = () => undefined;
    const turnId = () => `${conversation}:${spec.actionId}`;
    const stopped = { reason: '' };
    let diagnostics = 0, buffer = '';
    // the turn's tool steps its stream reported started and has not ended, by step index (agyStoredOutcomes)
    const openSteps = new Map<number, string>();
    const endOpenSteps = () => {
      if (!openSteps.size || !conversation || !/^[A-Za-z0-9-]{8,80}$/.test(conversation)) return;
      const root = path.dirname(this.paths.settings);
      const found = agyStoredOutcomes(path.join(root, 'conversations', `${conversation}.db`), root, [...openSteps.keys()]);
      for (const [idx, end] of found) {
        const tool = openSteps.get(idx)!;
        openSteps.delete(idx);
        const phase = 'done' in end ? 'completed' : 'failed';
        sink.event({ kind: /write|replace|sed_file|notebook_edit|edit_file/.test(tool) ? 'change' : 'tool', text: tool, sourceId: `step-${idx}:${phase}:store`, itemId: `step-${idx}`, nativeTurnId: turnId(),
          detail: { phase, tool, stepType: 'tool', ...('failed' in end ? { error: true, storeStatus: end.status, ...(end.reason ? { reason: end.reason } : {}) } : {}), fromStore: true } });
      }
    };

    const onEvent = (e: AgyEvent) => {
      sink.raw?.(e, `agy/${String(e.event ?? 'unknown')}`);
      // agy can report init while the process is still being recorded: it is kept until the start reads it
      if (e.event === 'init') { if (!initEvent) { initEvent = e; sawInit(e); } return; }
      if (!submitted) return;
      if (e.event === 'step_update') {
        const s = (e.step_update ?? e) as Record<string, unknown>;
        if (!acknowledged && conversation) { acknowledged = true; sink.acknowledged(turnId()); sink.stage?.('acknowledged'); }
        if (typeof s.text_delta === 'string' && s.text_delta) sink.event({ kind: 'text', text: s.text_delta, nativeTurnId: turnId(), ...(s.step_index !== undefined ? { itemId: `step-${String(s.step_index)}` } : {}) });
        else {
          const tool = agyToolEvent(s, turnId());
          if (tool) {
            sink.event(tool);
            // a tool step not yet ended: its end is looked up in agy's own store if its stream never reports one (endOpenSteps)
            const idx = Number(s.step_index), phase = (tool.detail as { phase?: string }).phase;
            if (Number.isInteger(idx)) { if (phase === 'started') { if (openSteps.size < 200) openSteps.set(idx, tool.text); } else openSteps.delete(idx); }
          }
        }
        if (!s.tool_name && s.state === 'DONE' && s.step_index !== undefined) sink.messageCompleted?.(`step-${String(s.step_index)}`);
        // whether the last step this turn completed is the model's own text (agyAnsweredDespiteAttempt)
        if (s.tool_name) answered = false; else if (s.state === 'DONE') answered = true;
        // a step's report and the turn's result are told apart in the text, so the turn's tokens never count both
        // (shared/usage-tokens.ts antigravityTokens)
        if (s.usage && typeof s.usage === 'object') sink.event({ kind: 'usage', text: 'Provider usage report (step)', detail: s.usage as Record<string, unknown> });
        return;
      }
      if (e.event === 'result') {
        endOpenSteps();
        const r = e.result ?? {}, state = STATUS[String(r.status)] ?? 'unknown';
        if (r.usage && typeof r.usage === 'object') sink.event({ kind: 'usage', text: 'Provider usage report (turn result)', detail: r.usage as Record<string, unknown> });
        if (r.error) sink.event({ kind: 'diagnostic', text: String(r.error).slice(0, 500) });
        if (!stopped.reason && agyAnsweredDespiteAttempt(r.status, r.error, answered)) {
          sink.event({ kind: 'diagnostic', text: `${nebula()} ended this turn reporting an API error from one of its attempts, after its answer had arrived. The turn is recorded as finished.` });
          finish({ state: 'finished' });
          return;
        }
        if (state === 'finished' && !acknowledged && conversation) { acknowledged = true; sink.acknowledged(turnId()); sink.stage?.('acknowledged'); }
        const signal = state === 'failed' && !stopped.reason ? agySignal(r) : undefined;
        finish({ state: stopped.reason ? 'interrupted' : state, ...(state === 'failed' ? { error: String(r.error ?? `${nebula()} reported an error.`).slice(0, 500) } : stopped.reason ? { error: stopped.reason } : {}), ...(signal ? { signal } : {}) });
        return;
      }
      if (diagnostics++ < 20) sink.event({ kind: 'diagnostic', text: `Unmapped agy event: ${String(e.event).slice(0, 60)}` });
    };

    const run = async () => {
      sink.stage?.('preflight');
      if (!checked) {
        const probed = await probeVersion(probe, this.bin, this.env, PROBE_MS);
        if (cancelled) throw new RuntimeNotStarted(`Cancelled before ${nebula()} was started.`, 'CANCELLED');
        version = beforeRuntime(() => requireVersion('agy', agyVersion(probed.stdout), probed.stdout, probed.reason));
        const read = await probeChecks(checksKey(probe, version), this.bin, this.env, AGY_CONTRACT, version, PROBE_MS);
        if (cancelled) throw new RuntimeNotStarted(`Cancelled before ${nebula()} was started.`, 'CANCELLED');
        checks = read;
        turnCheck = beforeRuntime(() => { try { return checkCommandLine('agy', read, args, AGY_CONTRACT, trusted); } catch (error) { throw refused(error); } });
      }
      // an option this turn passes that its help does not list: said here, and the turn starts (agy itself refuses a flag it
      // does not take, and that failure carries what it said)
      if (turnCheck.notices.length) sink.event({ kind: 'diagnostic', text: `${helpNotices('agy', version, turnCheck)[0]}.` });
      const pin = await pinRuntimeBinary(this.bin);
      if (cancelled) throw new RuntimeNotStarted(`Cancelled before ${nebula()} was started.`, 'CANCELLED');
      pin();
      const sp = spawnArgs(this.bin, args);
      assertProcessScopeOpen();
      if (!spec.nativeId) sink.identityPending?.();
      // started off the service's thread when it can be (runtime-starter.ts), in its job from creation
      child = spawnRuntime('antigravity', sp, { cwd: spec.cwd, env: this.env }, { key: generation, executable: sp.file });
      owned = ownedProcess(child, undefined, spec.actionId, !sp.shell ? { jobs: runtimeJobs, key: generation, executable: sp.file } : undefined);
      void owned.exited.then(markExited, markExited);
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
          const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1);
          if (!line) continue;
          let e: AgyEvent; try { e = JSON.parse(line) as AgyEvent; } catch { if (diagnostics++ < 20) sink.event({ kind: 'diagnostic', text: 'agy wrote a line that is not JSON.' }); continue; }
          if (typeof e.conversation_id === 'string' && e.conversation_id) {
            if (conversation && e.conversation_id !== conversation) { sink.event({ kind: 'diagnostic', text: 'agy reported a different conversation mid-turn; the turn was stopped.' }); finish({ state: 'unknown', error: 'The conversation identity changed during the turn.' }); void owned?.end().catch(() => undefined); return; }
          }
          try { onEvent(e); } catch (error) { finish({ state: submitted ? 'unknown' : 'failed', error: (error as Error).message }); void owned?.close().catch(() => undefined); }
        }
      });
      // headless refusals (soft-denied tools) are reported on stderr; they are what the card shows as refused
      // an option of this turn that agy refused at its start ("flags provided but not defined: -x"): a failure before input
      // names it (only the option is taken from the line)
      const refusedArgs = new Set<string>();
      const said = () => (refusedArgs.size ? `: it refused ${[...refusedArgs].join(', ')}, which this turn passes` : '');
      const secrets = acpSecretValues(spec);
      const stderr = new RedactedStderrLines(line => {
        for (const flag of refusedOptions(line, args)) refusedArgs.add(flag);
        if (diagnostics++ < 40) sink.event({ kind: 'diagnostic', text: line, detail: { runtimeStderr: true } });
      }, 300, undefined, line => withoutSecrets(line, secrets));
      child.stderr.on('data', (chunk: string) => stderr.write(chunk));
      child.stderr.once('end', () => stderr.finish());
      child.on('error', error => finish({ state: submitted ? 'unknown' : 'failed', error: error.message }));
      void owned.exited.then(() => {
        if (submitted) finish(stopped.reason ? { state: 'interrupted', error: stopped.reason } : { state: 'unknown', error: `${nebula()} exited without reporting a result.` });
        else finish({ state: 'failed', error: `${nebula()} exited before it took the message${said()}. Nothing was sent.` });
      });
      await owned.own();
      // the init event names the conversation, the folder, the tools and the permission mode before input is read; it is
      // waited for beside the recording of the process's exact identity (send speed, 2026-11-12), and both before input
      const initWait = initEvent ? Promise.resolve(initEvent) : new Promise<AgyEvent>((resolve, reject) => {
        const timer = setTimeout(() => reject(coded(`${nebula()} did not report its settings in time. Nothing was sent.`, 'UNAVAILABLE')), INIT_TIMEOUT_MS);
        sawInit = e => { clearTimeout(timer); resolve(e); };
        void owned!.exited.then(() => { clearTimeout(timer); reject(coded(`${nebula()} exited before reporting its settings${said()}. Nothing was sent.`, 'UNAVAILABLE')); });
      });
      initWait.catch(() => undefined);
      await owned.identify(sink.process);
      const init = await initWait;
      sink.stamp?.('initialized');
      if (cancelled) throw coded('Cancelled before transmission.', 'CANCELLED');
      const id = init.conversation_id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9-]{8,128}$/.test(id)) throw coded(`${nebula()} did not report a conversation identity. Nothing was sent.`, 'UNAVAILABLE');
      if (spec.nativeId && id !== spec.nativeId) throw coded(`${nebula()} opened a different conversation than the one asked for. Nothing was sent.`, 'CONFLICT');
      conversation = id;
      if (!spec.nativeId) sink.identified?.(id);
      if (!sameFolder(init.init?.cwd, spec.cwd)) throw coded(`${nebula()} reported a different working folder. Nothing was sent.`, 'FORBIDDEN');
      const mode = init.init?.permission_mode;
      if (trusted ? mode !== PROCEED_MODE : !safePermissionMode(mode)) throw coded(trusted ? `${nebula()} reported permission mode "${String(mode)}" instead of ${PROCEED_MODE}, so Trusted was not applied. Nothing was sent.` : `${nebula()} reported permission mode "${String(mode)}", which runs tools without review. Nothing was sent.`, 'FORBIDDEN');
      // the rules again, just before input: a change since the start check stops the turn
      if (!standard) { const rules = nebulaRules(this.paths); if (!rules.ok) throw coded(rulesReason(rules), 'FORBIDDEN'); }
      const tools = Array.isArray(init.init?.tools) ? init.init!.tools.filter((t): t is string => typeof t === 'string').slice(0, 200) : [];
      // what this turn relies on that was measured only on AGY_MEASURED: on another release it runs, and its policy says so
      // (Trusted's --dangerously-skip-permissions is read back above as always-proceed, so it is not among them)
      const notMeasured = unmeasured(version, AGY_MEASURED, standard ? ['--settings putting this turn\'s own rules in place of your settings file\'s deny list for the session', ...(session!.slash ? [] : ['--disable-slash-commands keeping skills and slash commands from expanding'])] : ['agy reading the four deny rules from your settings file and applying them to a headless turn', '--sandbox restricting its terminal', ...(bridge ? ['--settings putting this turn\'s own rules (the bridge allowed in place of mcp(*)) in place of your settings file\'s deny list'] : [])]);
      // the card's amber lines, each kind in its own words: not measured on this release, options not checked or not listed
      const gaps = turnGaps({ unmeasured: unmeasuredOn(version, AGY_MEASURED, notMeasured), helpUnchecked: helpUnchecked('agy', version, turnCheck), helpNotices: helpNotices('agy', version, turnCheck) });
      const versionLines = [...unconfirmedLine('agy', version, AGY_MEASURED, notMeasured), ...helpLines('agy', version, turnCheck)];
      const effective: EffectivePolicy = standard ? {
        requested: spec.config.policy, version: nebulaCapabilityVersion(version),
        runtime: { access: 'standard', reportedVersion: version, ...gaps, mode: write ? 'accept-edits' : 'plan', permissionMode: mode, sandbox: 'none', network: 'on', approvals: trusted ? 'trusted' : 'scoped', deny: session!.deny, allow: session!.allow, lifted: session!.lifted, grants: spec.config.grants ?? [], slash: session!.slash, mcpServers: [...(spec.config.mcp ?? []), ...(spec.config.mcpRead ?? []).map(n => `${n} (read only: ${spec.mcpReadTools?.[n]?.join(", ") || "no tool marked, denied"})`), ...(bridge ? [bridge.name] : [])], ...(addDirs.length ? { addDirs } : {}), ...(readOnlyDirs.length ? { readOnlyDirs } : {}), tools, ...(typeof init.init?.model === 'string' ? { model: init.init.model } : {}) },
        enforcement: [
          trusted ? `agy --dangerously-skip-permissions (permission mode ${PROCEED_MODE}, confirmed in its init event): every tool that asks runs without asking, as you` : `Headless ${String(mode)} mode (confirmed in its init event): ${write ? 'edits in its folder are accepted (accept-edits mode)' : 'plan mode, so edits ask'}; anything that asks is refused unless a rule below or one of your own agy allow rules covers it`,
          `Per-session rules (--settings, replacing the file's deny list for this turn): allowed ${session!.allow.length ? session!.allow.join(', ') : 'nothing'}; denied ${session!.deny.join(', ')}${session!.lifted.length ? `; ${session!.lifted.join(', ')} from your file lifted` : ''}`,
          `Skills and slash commands ${session!.slash ? 'expand (Your skills ticked)' : 'off (--disable-slash-commands)'}`,
          ...(addDirs.length ? [`Workspace folders added with --add-dir (read and write): ${addDirs.join(', ')}`] : []),
          ...(spec.vaultWrite ? [`Your notes vault (${spec.vaultWrite.path}) is one of them: Trusted, and you let your agents change your notes. The line it receives names the notes and what never to touch; what it changes in your notes is listed in Memory review after the turn, with an undo`] : []),
          ...(readOnlyDirs.length ? [`Read-only locations: ${readOnlyDirs.join(', ')}; edits there denied for this turn by ${session!.readOnly.join(', ')}${write ? '' : ', and Review\'s plan mode refuses edits anyway'}`] : []),
          ...(bridge ? [`Lattice Aspect's own tools through its tool bridge (${bridge.name}), offered as the MCP server of a folder of this conversation's, the same path each turn (--add-dir; written with this turn's secret, removed when the turn ends) and allowed by rule mcp(${bridge.name}/*); each call decided by Lattice Aspect for this agent`] : []),
        ],
        limitations: [...versionLines, 'No operating-system sandbox: agy runs as you, with your own agy settings, hooks, plugins, skills and MCP servers.',...(spec.vaultWrite ? ['Nothing in agy keeps it to the notes of your vault: its .obsidian, .git and .trash folders and files that are not notes are kept out only by the line it receives, and a change there is not listed or undone by Lattice Aspect.'] : []),'That a --settings deny list replaces the file\'s was measured on this PC at agy startup (2026-11-08), not yet in a tool call.', ...(readOnlyDirs.length && write ? ['That write_file(<folder>/) takes an absolute folder, and that it covers agy\'s replace and sed_file edits, is not measured: a read-only location may still be edited.'] : []),'It cannot ask for approvals, cannot be interrupted mid-step (it is stopped instead) and reports no usage limits.', ...(bridge ? ['That agy starts the MCP server of a folder added with --add-dir is documented as likely, not measured.', spec.config.mcp?.length || (spec.config.mcpRead ?? []).some(n => spec.mcpReadTools?.[n]?.length) ? `With the bridge, the servers you named${spec.config.mcpRead?.length ? ' (those held to reading with their marked tools only)' : ''} are allowed and the other servers of your agy file denied by name, as without it; a server in the .agents folder of its folder or an added folder is not denied by name.` : 'With the bridge, MCP servers are denied by name instead of all at once (mcp(*) would deny the bridge too): those in your agy file and in the .agents folder of its folder and of each added folder. A server a plugin adds, or one agy finds elsewhere, is not denied by name.'] : [])],
        observedAt: new Date().toISOString(), verified: 'documented',
      } : {
        requested: spec.config.policy, version: nebulaCapabilityVersion(version),
        runtime: { access: 'restricted', reportedVersion: version, ...gaps, mode: write ? 'accept-edits' : 'plan', permissionMode: init.init?.permission_mode, sandbox: 'terminal', network: 'off', deny: session?.deny ?? [...NEBULA_DENY], ...(bridge ? { allow: session!.allow, mcpServers: [bridge.name] } : {}), tools, ...(typeof init.init?.model === 'string' ? { model: init.init.model } : {}) },
        enforcement: [`Deny rules in your agy settings, checked before the turn and again before input: ${NEBULA_DENY.join(', ')} (deny beats any allow rule)`, ...(bridge ? [`For this turn (--settings, in place of the file's deny list, which is not changed): mcp(*) replaced by ${session!.mcpDenied.length ? `a deny of each server of your agy file by name (${session!.mcpDenied.join(', ')})` : 'nothing else, your agy file naming no server'} and Lattice Aspect's tool bridge allowed (${session!.mcpAllowed.join(', ')}); every other rule of the file kept; agy's edits denied under its tool bridge's folder and its folder's .agents (${session!.readOnly.join(', ')})`, `Lattice Aspect's own tools through its tool bridge (${bridge.name}), offered as the MCP server of a folder of this conversation's, the same path each turn (--add-dir; written with this turn's secret, removed when the turn ends); each call decided by Lattice Aspect for this agent, so it reaches on disk nothing its folder confinement does not`] : []), 'agy refuses reads and edits outside its folder (allowNonWorkspaceAccess off, checked)', `Headless ${String(init.init?.permission_mode)} mode: anything needing approval is refused, never asked`, write ? 'Edits in its folder are accepted (accept-edits mode)' : 'Plan mode: edits need approval, which headless mode refuses'],
        limitations: [...versionLines, 'These rules are not an operating-system sandbox: agy itself runs as you.','Review relies on agy refusing edits that need approval (documented, not yet measured on this PC).', ...(bridge ? ['That agy starts the MCP server of a folder added with --add-dir in a Project Restricted turn is documented as likely, not measured in a real turn.', 'Whether agy starts the process of an MCP server whose tools are denied by name, and whether it reads an MCP file again mid-turn, is not measured: a .agents/mcp_config.json naming a server in or above its folder keeps the tool bridge out of the turn (and mcp(*) in), and the rule denying its edits under its folder\'s .agents is of the form measured at startup, whose cover of every edit tool (replace, sed_file) is not measured.'] : []), 'It cannot ask for approvals, cannot be interrupted mid-step (it is stopped instead) and reports no usage limits.', 'The same rules apply to your own agy use.'],
        observedAt: new Date().toISOString(), verified: 'documented',
      };
      sink.binding(id, effective);
      sink.stage?.('ready');
      await sink.beforeSubmit?.();
      if (cancelled || owned.isClosed()) throw coded('Cancelled before transmission.', 'CANCELLED');
      // the message's length again (package C: a runtime started ahead of its send is given its text at the send)
      if (spec.text.length + (spec.context?.text?.length ?? 0) > MAX_TEXT) throw coded(`The message is too long for ${nebula()}. Nothing was sent.`, 'TOO_LARGE');
      pin();
      const text = [spec.context?.text, spec.text].filter(Boolean).join('\n\n');
      const line = JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n';
      sink.stage?.('submission-begun'); submitted = true;
      child.stdin.write(line); child.stdin.end();
      // the release this turn ran on, after its input has gone (the record and the first-turn notice; never stops it)
      reportRuntimeVersion(sink, { runtime: 'antigravity', binary: programOf(this.bin), version, checks: reportedChecks(checks) });
      if (spec.hostTools?.specs.length && !bridge) sink.event({ kind: 'diagnostic', text: `Lattice Aspect tools are not available to ${nebula()} in this turn${shadowed ? `: ${shadowed}, which its rule would allow too` : ''}.` });
    };
    void run().catch(error => {
      finish({ state: submitted ? 'unknown' : 'failed', error: (error as Error).message });
      if (!submitted && conversation && !spec.nativeId) sink.identityAbandoned?.(conversation);
      if (!child) markExited();
      void owned?.close().catch(() => undefined);
    });

    return {
      generation, done,
      // agy has no interrupt of its own: a Stop ends its process. The pause's cancel level asks nothing of it
      // (upgrade plan 1.2); only a confirmed forced end stops it.
      cooperativeStop: false,
      interrupt: async (opts) => {
        if (opts?.cooperative) throw coded(`${nebula()} cannot be interrupted mid-step: stopping it ends its process. Nothing was stopped.`, 'UNSUPPORTED');
        cancelled = true;
        if (!submitted) { await owned?.close().catch(() => undefined); return `${nebula()} was stopped before it took the message.`; }
        stopped.reason = `Stopped by you. ${nebula()} cannot be interrupted mid-step, so its process was ended.`;
        await owned?.end();
        return `${nebula()}'s process was ended (it cannot be interrupted mid-step).`;
      },
      close: async () => { cancelled = true; await owned?.close(); },
      exited,
      cleanupCause: () => owned?.cleanupCause() ?? 'cooperative',
      endOwned: async () => { cancelled = true; await owned?.end(); },
      tree: () => owned?.tree(),
      endMember: async (member, helperOnly) => owned ? owned.endMember(member, helperOnly) : 'detached',
    };
  }
}
