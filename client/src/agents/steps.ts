import type { ManagedEvent } from '@shared/unified';
import { isPlanTool, taskWords } from '@shared/plan';
import { mediaNoteOf } from '@shared/local-media-note';
import { pictureNoteOf } from '@shared/picture-note';
import { ASK_QUESTION_TOOL, componentPointerOf } from '@shared/components';
import { PRODUCT_NAME } from '@shared/brand';
import { foldWords, mcpCallOf, mcpName, rowDetail, rowFacts, workOf, type RowDetail, type RowFacts, type StepWork } from './work';

/**
 * Step cards (2026-10-30, the workspace frame, from the reference Aura showed the owner): a run of tool calls shown as one card
 * of steps with check marks between the messages. Pure functions shared by the native transcript (AgentsView) and the
 * managed conversation (ManagedConversation); they only arrange what the transcript recorded.
 */

/** Runs of two or more consecutive tool items gathered into one array; everything else stays as it is. */
export function stepRuns<T extends { kind: string }>(items: T[]): Array<T | T[]> {
  const out: Array<T | T[]> = [];
  let run: T[] = [];
  const flush = () => {
    if (run.length > 1) out.push(run);
    else if (run.length) out.push(run[0]!);
    run = [];
  };
  for (const it of items) {
    if (it.kind === 'tool') run.push(it);
    else {
      flush();
      out.push(it);
    }
  }
  flush();
  return out;
}

/** One tool call in a step card: its name, the argument that says what it touched, and how it ended. via: for agy's
 * `call_mcp_tool`, the MCP server and tool its event names (`<server>/<tool>`), when it names both. */
export interface Step { id: string; name: string; arg: string; done: boolean; failed: boolean; via?: string; plan?: true;
  /** Codex's own item type (`commandExecution`, `fileChange`, `webSearch`, `mcpToolCall`…), when its event carries one: Codex
   * names a command step by the command itself, so the type is what says it ran a command (toolKind). */
  type?: string;
  /** The kind an ACP runtime (Grok, Hermes) or OpenCode states for the call (`read`, `edit`, `execute`, `think`…). */
  hint?: string;
  /** What the call recorded beyond its name (work.ts): its description, target, edits, output, reasoning. */
  work?: StepWork }
/** startedAt / endedAt: the first and newest time among the events that made or updated the run (each event's `at`, else
 * when the app observed it), so a card can say how long its calls took. Absent when no event had a readable time.
 * actionId: the turn the run belongs to. notes: the agent's text between its calls, folded into the run (work.ts
 * foldRuns), each with the number of steps before it. */
export interface StepRun { id: string; steps: Step[]; startedAt?: string; endedAt?: string; actionId?: string; notes?: Array<{ key: string; text: string; at: number }> }
const ARG_KEYS = ['file_path', 'path', 'command', 'pattern', 'url', 'query', 'description'];

/**
 * The app's own names for show_question, exactly (2026-11-25; review L6: a user's own MCP server with a tool of that name
 * keeps its name): the bare name (Local · Strata runs it natively), Claude's in-process server
 * (`mcp__agentic_os__`, server/agents/managed/claude.ts), the tool bridge's server under the same MCP naming
 * (`mcp__agentic_os_tools__`, turn-tools.ts TOOL_BRIDGE_NAME), Codex's dynamic tool (`agentic_os_`, codex.ts
 * HOST_TOOL_PREFIX) and Codex's own event text for it (`<product name>: `, codex.ts).
 */
const APP_QUESTION_NAMES = new Set([ASK_QUESTION_TOOL, `mcp__agentic_os__${ASK_QUESTION_TOOL}`, `mcp__agentic_os_tools__${ASK_QUESTION_TOOL}`, `agentic_os_${ASK_QUESTION_TOOL}`, `${PRODUCT_NAME}: ${ASK_QUESTION_TOOL}`]);
/** The app's tool bridge as agy's `call_mcp_tool` names it (server/agents/managed/turn-tools.ts TOOL_BRIDGE_NAME). */
const BRIDGED_QUESTION = `agentic_os_tools/${ASK_QUESTION_TOOL}`;
/**
 * A step's name as a step card shows it (2026-11-25): one of the app's own names for show_question, or agy's
 * `call_mcp_tool` when its event names show_question on the app's tool bridge (`via`), reads "Asked a question", or
 * "Asked for a plan review" when its arguments carried plan true (plan review, Phase 2: the same tool); every other name is
 * shown as it is. Display only: the step keeps its name.
 */
export function stepLabel(name: string, via?: string, plan?: boolean): string {
  return APP_QUESTION_NAMES.has(name) || via === BRIDGED_QUESTION ? (plan ? 'Asked for a plan review' : 'Asked a question') : name;
}
/** The MCP server and tool an agy `call_mcp_tool` step's event names (detail.info.parameters ServerName and ToolName, from
 * agy's tool_info, which the adapter keeps as it came: server/agents/managed/antigravity.ts agyToolEvent), or undefined. */
function viaOf(name: string, info: unknown): string | undefined {
  if (name !== 'call_mcp_tool' || !info || typeof info !== 'object') return undefined;
  const p = (info as { parameters?: unknown }).parameters;
  if (!p || typeof p !== 'object') return undefined;
  const { ServerName: server, ToolName: tool } = p as { ServerName?: unknown; ToolName?: unknown };
  return typeof server === 'string' && typeof tool === 'string' && server && tool ? `${server.slice(0, 80)}/${tool.slice(0, 80)}` : undefined;
}

/** A step from a tool or change event, merged with what an earlier event for the same call said. */
export function stepOf(e: ManagedEvent, prev?: Step): Step {
  const d = (e.detail ?? {}) as { phase?: string; name?: unknown; tool?: unknown; arguments?: unknown; input?: unknown; error?: unknown; ok?: unknown; info?: unknown; type?: unknown; toolKind?: unknown; paths?: unknown };
  // Claude and Codex record `arguments`; Local · Strata its shown `input` (local.ts)
  const given = d.arguments && typeof d.arguments === 'object' ? d.arguments : d.input && typeof d.input === 'object' ? d.input : undefined;
  const args = (given ?? {}) as Record<string, unknown>;
  const path0 = Array.isArray(d.paths) && typeof d.paths[0] === 'string' ? d.paths[0] : undefined;
  const raw = [...ARG_KEYS.map((k) => args[k]), path0].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const arg = raw ? (raw.length > 72 ? `…${raw.slice(-70)}` : raw).replace(/\s+/g, ' ') : '';
  const name = typeof d.name === 'string' ? d.name : typeof d.tool === 'string' ? d.tool : prev?.name ?? (e.kind === 'change' ? 'Change' : e.text.split('\n')[0]!.slice(0, 60));
  // ended: completed (every runtime) or failed (ACP's own phase); failed: its error flag, ACP's failed phase, Strata's ok false
  const ended = d.phase === 'completed' || d.phase === 'failed';
  const tookEffect = (e.detail as { tookEffect?: unknown } | undefined)?.tookEffect === true;
  const done = ((e.detail as { projectEvidence?: unknown } | undefined)?.projectEvidence === true ? tookEffect : ended) || !!prev?.done, via = viaOf(name, d.info) ?? (prev?.name === name ? prev.via : undefined);
  const plan = args.plan === true || (prev?.name === name && prev.plan);
  const type = typeof d.type === 'string' && d.type ? d.type.slice(0, 40) : prev?.type;
  const hint = typeof d.toolKind === 'string' && d.toolKind && d.toolKind !== 'tool' ? d.toolKind.slice(0, 20) : prev?.hint;
  const work = workOf(e, name, prev?.work);
  // work.bad: the record says it failed without an error flag (agy's command that ended with an exit code other than 0)
  // the project's lines for a call (work.ts withProjectDiffs) say nothing about how it ended, unless the call only ever started
  // and the project shows it took effect (project-evidence.ts tookEffect): then it is done
  const evidence = (e.detail as { projectEvidence?: unknown } | undefined)?.projectEvidence === true;
  const failed = evidence ? !!prev?.failed : ended ? d.error === true || d.phase === 'failed' || d.ok === false || !!work.bad : !!prev?.failed;
  // a read or an edit whose runtime names its file only in its own fields (agy's Path, an ACP call's input): that file is
  // the step's argument, so the running line says "Reading a.ts" and the chips count it (2026-12-01)
  const fileKind = !arg && !prev?.arg && work.targetPath && work.target && ['read', 'edit'].includes(toolKind({ name, ...(type ? { type } : {}), ...(hint ? { hint } : {}) }));
  const known = fileKind ? (work.target!.length > 72 ? `…${work.target!.slice(-70)}` : work.target!).replace(/\s+/g, ' ') : '';
  return { id: e.itemId!, name, arg: arg || prev?.arg || known, done, failed, ...(via ? { via } : {}), ...(plan ? { plan: true as const } : {}), ...(type ? { type } : {}), ...(hint ? { hint } : {}), work };
}

/** A run with an event's time folded into its first and newest times (an unreadable time changes nothing). */
function timed<T extends StepRun>(run: T, e: ManagedEvent): T {
  const at = e.at ?? e.observedAt, t = at ? Date.parse(at) : NaN;
  if (Number.isNaN(t)) return run;
  const start = run.startedAt ? Date.parse(run.startedAt) : NaN, end = run.endedAt ? Date.parse(run.endedAt) : NaN;
  return { ...run, ...(Number.isNaN(start) || t < start ? { startedAt: at } : {}), ...(Number.isNaN(end) || t > end ? { endedAt: at } : {}) };
}

/**
 * What a step card's calls were, by the kind of tool (2026-11-30, the turn's chips): read, edit, command, search or other.
 * By the tool's name, case aside, across the runtimes' own names: Claude Code (Read, Edit, Write, MultiEdit, NotebookEdit,
 * Bash, Grep, Glob, WebFetch, WebSearch), Codex (its shell and command execution, apply_patch, its file changes as
 * `Change` rows, and its item type where the event carries one), Gemini's agy (view_file, run_command,
 * replace_file_content, write_to_file, grep_search, find_by_name, list_dir; call_mcp_tool is another tool), and OpenCode's
 * and Grok's lowercase names (read, edit, write, bash, grep, glob, list). Anything else, MCP tools included, is other.
 */
export type ToolKind = 'read' | 'edit' | 'command' | 'search' | 'think' | 'other';
/** Since 2026-12-01 also Local · Strata's names (list_files, search_files, fetch_page), the kinds ACP runtimes and OpenCode
 * state (execute, delete, move, fetch, think: Step.hint), Codex's reasoning item (think), Grok's run_terminal_command (its
 * events state no kind for it) and agy's search_web (both measured in the installed app's record). */
const KINDS: Record<Exclude<ToolKind, 'other'>, ReadonlySet<string>> = {
  read: new Set(['read', 'view_file', 'read_file', 'readfile', 'notebookread', 'view']),
  edit: new Set(['edit', 'write', 'multiedit', 'notebookedit', 'apply_patch', 'change', 'replace_file_content', 'multi_replace_file_content', 'write_to_file', 'edit_file', 'write_file', 'patch', 'filechange', 'delete', 'move', 'search_replace']),
  command: new Set(['bash', 'shell', 'powershell', 'local_shell', 'exec_command', 'run_command', 'command', 'commandexecution', 'execute', 'run_terminal_command']),
  search: new Set(['grep', 'glob', 'websearch', 'webfetch', 'web_search', 'grep_search', 'find_by_name', 'list_dir', 'list', 'ls', 'codebase_search', 'search', 'list_files', 'search_files', 'fetch_page', 'fetch', 'search_web']),
  think: new Set(['reasoning', 'think']),
};
export function toolKind(step: Pick<Step, 'name' | 'type'> & { hint?: string }): ToolKind {
  for (const key of [step.type, step.hint, step.name]) {
    const n = key?.trim().toLowerCase();
    if (!n) continue;
    for (const kind of ['read', 'edit', 'command', 'search', 'think'] as const) if (KINDS[kind].has(n)) return kind;
  }
  return 'other';
}

/** One chip under a step card: the kind, how many, and the words ("4 files read"). */
export interface StepChip { kind: ToolKind; count: number; label: string }
const CHIP_WORDS: Record<ToolKind, [string, string]> = { read: ['file read', 'files read'], edit: ['file edited', 'files edited'], command: ['command', 'commands'], search: ['search', 'searches'], think: ['thought', 'thoughts'], other: ['other tool', 'other tools'] };
/**
 * A step card's chips, from its own steps only: files read and files edited count distinct arguments (a call with no
 * argument counts as one), commands, searches and other tools count calls. Only a kind with at least one call has a chip,
 * in that order.
 */
export function stepChips(steps: readonly Pick<Step, 'name' | 'type' | 'arg'>[]): StepChip[] {
  const files = { read: new Set<string>(), edit: new Set<string>() }, bare = { read: 0, edit: 0 }, calls = { command: 0, search: 0, think: 0, other: 0 };
  for (const s of steps) {
    const kind = toolKind(s);
    if (kind === 'read' || kind === 'edit') { const arg = s.arg.trim(); if (arg) files[kind].add(arg); else bare[kind]++; }
    else calls[kind]++;
  }
  const counts: Record<ToolKind, number> = { read: files.read.size + bare.read, edit: files.edit.size + bare.edit, ...calls };
  return (['read', 'edit', 'command', 'search', 'other', 'think'] as const).filter((k) => counts[k] > 0).map((kind) => ({ kind, count: counts[kind], label: `${counts[kind]} ${CHIP_WORDS[kind][counts[kind] === 1 ? 0 : 1]}` }));
}

/**
 * What a running step card's title says (2026-11-30): a short plain phrase from the running step's kind (toolKind) and,
 * for a file, the last segment of its path: "Reading capabilities.ts", "Editing start.ts", "Running a command",
 * "Searching", an MCP tool by its name in words ("Using Notes · read note", work.ts mcpName), else "Using <the tool as
 * stepLabel names it>". The app's own question tool keeps its own words ("Asking a question", "Asking for a plan review").
 * No step running: "Working".
 */
export function runningPhrase(step: (Pick<Step, 'name' | 'arg' | 'via' | 'plan' | 'type'> & { hint?: string; work?: Pick<StepWork, 'mcp' | 'skill' | 'desc' | 'plain'> }) | undefined): string {
  if (!step) return 'Working';
  const label = stepLabel(step.name, step.via, step.plan);
  if (label !== step.name) return step.plan ? 'Asking for a plan review' : 'Asking a question';
  if (isPlanTool(String(step.name))) return 'Updating the plan';
  const mcp = step.work?.mcp ?? mcpCallOf(step.name) ?? (step.via ? mcpName(step.via.split('/')[0]!, step.via.split('/').slice(1).join('/')) : undefined);
  if (mcp) return `Using ${mcp.label}`;
  if (step.name === 'call_mcp_tool') return 'Using an MCP tool';
  if (step.work?.skill) return `Loading the skill ${step.work.skill}`;
  const file = step.arg.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1)?.replace(/^…/, '');
  switch (toolKind(step)) {
    case 'read': return file ? `Reading ${file}` : 'Reading a file';
    case 'edit': return file ? `Editing ${file}` : 'Editing a file';
    case 'command': return 'Running a command';
    case 'search': return 'Searching';
    case 'think': return 'Thinking';
    // the reader's words for any other tool (its description, else its snake_case name in words), never a bare tool name
    default: return `Using ${step.work?.desc ?? step.work?.plain ?? (/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(label) ? label.replace(/_/g, ' ') : label)}`;
  }
}

/**
 * One row of an agent's turn as it is drawn (2026-12-01, work.ts): its kind, sentence label and target chip, and what it
 * shows when opened (undefined: it does not open).
 */
export function rowParts(step: Step): { facts: RowFacts; detail?: RowDetail } {
  const label = stepLabel(step.name, step.via, step.plan);
  const facts = rowFacts(step, { kind: toolKind(step), label, question: label !== step.name });
  const detail = rowDetail(step, facts);
  return detail ? { facts, detail } : { facts };
}
/** The fold line's words for a settled run (work.ts foldWords): its tool calls, and its notes as messages. */
export const runWords = (run: Pick<StepRun, 'steps' | 'notes'>): string => foldWords(run.steps, run.notes?.length ?? 0, (s) => toolKind(s) === 'think');

/**
 * How long a step card's calls took (2026-11-30): "3.4s" under ten seconds, "41s" from ten seconds, "1m 04s" from one
 * minute, "1h 02m" from an hour. running: one decimal for the whole first minute, so a running card visibly ticks.
 * undefined for nothing to say: no time, a time that is not a number, or none elapsed.
 */
export function elapsedLabel(ms: number | undefined, running = false): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  const tenths = Math.round(ms / 100);
  if (tenths === 0) return undefined;
  if (tenths < 100 || (running && tenths < 600)) return `${(tenths / 10).toFixed(1)}s`;
  if (Math.round(ms / 1000) < 60) return `${Math.round(ms / 1000)}s`;
  const secs = Math.max(60, Math.round(ms / 1000));
  if (secs < 3600) return `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, '0')}s`;
  return `${Math.floor(secs / 3600)}h ${String(Math.floor((secs % 3600) / 60)).padStart(2, '0')}m`;
}
/** The milliseconds between two of a run's times, or undefined when either is missing or unreadable. */
export function spanOf(from: string | undefined, to: string | number | undefined): number | undefined {
  const a = from ? Date.parse(from) : NaN, b = typeof to === 'number' ? to : to ? Date.parse(to) : NaN;
  return Number.isNaN(a) || Number.isNaN(b) ? undefined : b - a;
}

/** A transcript row with a key that stays the same while it grows and when its provisional events are replaced by the
 * journal's (package A, 2026-11-12): a message by its action and place in it, a step card likewise. */
export type MessageRow = ManagedEvent & { key: string };
export type StepRow = StepRun & { key: string };
/** An interactive component's row (2026-11-25, docs/COMPONENTS.md): its first pointer event, keyed `c:<id>`, with the
 * component's id. The record to draw is the snapshot's, looked up by that id; later pointers for it add no row. */
export type ComponentRowItem = MessageRow & { component: string };
export type Row = MessageRow | StepRow;
/** Whether a row is a component's (it carries the component's id). */
export const isComponentRow = (row: Row): row is ComponentRowItem => !('steps' in row) && typeof (row as Partial<ComponentRowItem>).component === 'string';

/**
 * Where the rows stand after some events: what rows() shows, and what continuing needs. held: the user's messages whose
 * turn has not begun (queued behind a running one): shown after everything else, as a terminal shows typed-ahead input,
 * and put in their place once their turn reports anything, so a running turn's reply is never split around a message
 * queued while it ran (the journal records a queued message when it is accepted, package A). components: the components
 * that have their row already. tasks: each task's subject by the id Claude Code gave it (keyed with the sub-agent that owns
 * it, as shared/plan.ts planFromEvents keeps a sub-agent's tasks apart), from the TaskCreate results and renaming TaskUpdates
 * so far, so a later TaskUpdate, which names its task by id alone, is shown by its subject (third real turn, 2026-12-01).
 */
export interface RowState { rows: Row[]; held: MessageRow[]; begun: Set<string>; ordinal: Map<string, number>; components: Set<string>; tasks: Map<string, string> }
const fresh = (): RowState => ({ rows: [], held: [], begun: new Set(), ordinal: new Map(), components: new Set(), tasks: new Map() });

/** A task-tool step with its task's subject: a TaskCreate whose result named its id, or a TaskUpdate that renames its
 * task, records the subject; a TaskUpdate by id alone takes the subject recorded for that id, and keeps "Task #<id>" when
 * the record holds none. Any other step is returned as it is. */
function withTask(tasks: Map<string, string>, e: ManagedEvent, step: Step): Step {
  const w = step.work;
  if (!w?.planTaskId || (step.name !== 'TaskCreate' && step.name !== 'TaskUpdate')) return step;
  const key = `${e.parentId ?? ''}#${w.planTaskId}`;
  if (w.planTaskSubject) { if (!step.failed) tasks.set(key, w.planTaskSubject); return step; }
  const subject = tasks.get(key);
  if (!subject) return step;
  const planTask = taskWords({ id: w.planTaskId, subject, ...(w.planTaskState ? { state: w.planTaskState } : {}) });
  return { ...step, work: { ...w, planTaskSubject: subject, ...(planTask ? { planTask } : {}) } };
}

/** An ACP report that names nothing of a call: no title but the adapter's "tool", no kind, no files, no input, output or diff. */
function bookkeeping(detail: unknown): boolean {
  const d = (detail ?? {}) as Record<string, unknown>;
  return d.tool === 'tool' && d.toolKind === undefined && d.paths === undefined && d.rawInput === undefined && d.output === undefined && d.diffs === undefined && d.name === undefined && d.type === undefined && d.info === undefined && d.input === undefined;
}

function place(state: RowState, e: ManagedEvent, steps: boolean) {
  const { rows, held, begun, ordinal, components, tasks } = state;
  const next = (kind: string) => { const k = `${kind}:${e.actionId ?? ''}`, n = (ordinal.get(k) ?? 0) + 1; ordinal.set(k, n); return `${k}:${n}`; };
  if (e.kind === 'user' && e.actionId && !begun.has(e.actionId)) { held.push({ ...e, key: `u:${e.actionId}` }); return; }
  if (e.actionId && !begun.has(e.actionId)) {
    begun.add(e.actionId);
    // its message, and every message queued before it, take their places now
    const at = held.findIndex((h) => h.actionId === e.actionId);
    if (at >= 0) rows.push(...held.splice(0, at + 1));
  }
  if (steps && (e.kind === 'tool' || e.kind === 'change') && e.itemId) {
    // a report that names nothing of a call (Hermes' approval bookkeeping, "edit-approval-1" titled "tool") is not drawn
    if (bookkeeping(e.detail)) return;
    // a later event for a call whose step is in an earlier run of the same turn (the project's lines for it, server
    // project-evidence.ts; how agy's store says it ended, antigravity.ts; both arrive after the agent's text) updates that
    // step where it is, and never starts a second row for the same call; the project's lines alone never start a row
    const evidence = (e.detail as { projectEvidence?: unknown } | undefined)?.projectEvidence === true;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i]!;
      if (!('steps' in r) || (e.actionId && r.actionId && r.actionId !== e.actionId)) continue;
      const at = r.steps.findIndex((s) => s.id === e.itemId);
      if (at < 0) continue;
      if (i === rows.length - 1 && !evidence) break;
      const updated = r.steps.slice(); updated[at] = withTask(tasks, e, stepOf(e, r.steps[at]));
      rows[i] = evidence ? { ...r, steps: updated } : timed({ ...r, steps: updated }, e);
      return;
    }
    if (evidence) return;
    // a component its own tool call made sits between that call's events (2026-11-25): the call's later event updates its step
    // in the card above the component instead of starting a second card for the same call
    let back = rows.length - 1;
    while (back > 0 && isComponentRow(rows[back]!)) back--;
    const above = back < rows.length - 1 ? rows[back] : undefined;
    if (above && 'steps' in above && above.steps.some((s) => s.id === e.itemId)) {
      const run: StepRow = timed({ ...above, steps: above.steps.map((s) => (s.id === e.itemId ? withTask(tasks, e, stepOf(e, s)) : s)) }, e);
      rows[back] = run;
      return;
    }
    const last = rows.at(-1);
    let run: StepRow;
    if (last && 'steps' in last) { run = timed({ ...last, steps: [...last.steps] }, e); rows[rows.length - 1] = run; }
    else { run = timed({ id: `steps:${e.id}`, key: next('s'), steps: [], ...(e.actionId ? { actionId: e.actionId } : {}) }, e); rows.push(run); }
    const at = run.steps.findIndex((s) => s.id === e.itemId);
    const step = withTask(tasks, e, stepOf(e, at >= 0 ? run.steps[at] : undefined));
    if (at >= 0) run.steps[at] = step;
    else run.steps.push(step);
    return;
  }
  // a picture or a video one of the app's own tools made for this agent (media_result, 2026-11-23): its own row, steps or not
  if (e.kind === 'state' && mediaNoteOf(e.detail)) { rows.push({ ...e, key: next('m') }); return; }
  // what became of a message's pictures (2026-11-23, shared/picture-note.ts): a line of its own under the message
  if (e.kind === 'state' && pictureNoteOf(e.detail)) { rows.push({ ...e, key: next('p') }); return; }
  // an interactive component (2026-11-25, docs/COMPONENTS.md): one row, where its first pointer arrived; each later revision's
  // pointer adds nothing (the row draws the snapshot's newest record)
  const pointer = e.kind === 'state' ? componentPointerOf(e.detail) : undefined;
  if (pointer) { if (!components.has(pointer.id)) { components.add(pointer.id); rows.push({ ...e, key: `c:${pointer.id}`, component: pointer.id } as ComponentRowItem); } return; }
  if (e.kind !== 'user' && e.kind !== 'text' && e.kind !== 'gap') return;
  const last = rows.at(-1);
  if (e.kind === 'text' && last && !('steps' in last) && last.kind === 'text' && last.actionId === e.actionId && last.outsideRestore === e.outsideRestore) rows[rows.length - 1] = { ...last, text: last.text + e.text };
  else rows.push({ ...e, key: e.kind === 'user' ? `u:${e.actionId ?? e.id}` : e.kind === 'text' ? next('t') : `g:${e.id}` });
}

/** The rows of some events, as a state to show (shownRows) or continue (continueRows). */
export function rowState(events: readonly ManagedEvent[], steps: boolean): RowState {
  const state = fresh();
  for (const e of events) place(state, e, steps);
  return state;
}
/** More events after a state, without touching it: the provisional events of a stream, on top of the journal's rows, cost
 * what they add, not a walk over the whole transcript. */
export function continueRows(state: RowState, events: readonly ManagedEvent[], steps: boolean): RowState {
  if (!events.length) return state;
  const next: RowState = { rows: state.rows.slice(), held: state.held.slice(), begun: new Set(state.begun), ordinal: new Map(state.ordinal), components: new Set(state.components), tasks: new Map(state.tasks) };
  for (const e of events) place(next, e, steps);
  return next;
}
/**
 * The rows that begin one of the agent's turns (2026-11-30, the turn's head), by key: the first row of the agent's after
 * each message of the person's, and the first at the top. The agent's rows are its text, its step cards, its components and
 * the pictures and videos its tools made; a note about the person's pictures, a gap and the person's own messages are not.
 */
export function turnHeads(rows: readonly Row[]): string[] {
  const out: string[] = [];
  let open = true;
  for (const r of rows) {
    if (!('steps' in r) && r.kind === 'user') { open = true; continue; }
    const agent = 'steps' in r || isComponentRow(r) || r.kind === 'text' || (r.kind === 'state' && !!mediaNoteOf(r.detail));
    if (agent && open) { out.push(r.key); open = false; }
  }
  return out;
}

/** Every row, the held messages last. */
export const allRows = (state: RowState): Row[] => (state.held.length ? [...state.rows, ...state.held] : state.rows);
/** The newest 100 rows. */
export const shownRows = (state: RowState): Row[] => allRows(state).slice(-100);

/**
 * The managed transcript's rows: messages (a turn's text joined), and with steps on, each run of tool and change events
 * as one step card, a call's later events updating its step. The newest 100 rows.
 */
export function managedRows(events: ManagedEvent[], steps: boolean): Row[] {
  return shownRows(rowState(events, steps));
}
