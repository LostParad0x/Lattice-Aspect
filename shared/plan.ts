/**
 * An agent's own plan (2026-10-30, the workspace frame; docs/tools/PLAN.md left it to the conversation's Tasks tab): the
 * steps an agent wrote for itself with its plan tool, read back from what its session recorded. The one reading of each
 * shape, measured on this PC:
 * - Claude's TodoWrite: { todos: [{ content, status }] }, the whole list each time.
 * - Codex's update_plan: { plan: [{ step, status }] }, the whole list each time, as a rollout's function call or as the
 *   app server's turn/plan/updated, which spells its status inProgress (schema of codex-cli 0.160).
 * - The Claude desktop app's mcp__ccd_turn__update_plan: { items: [{ content, status }] } for the whole list, then
 *   { advance: true } or { done: [2], start: 4 } (1-based) as changes to it; mcp__ccd_turn__wrap_up checks the list off.
 * - Claude Code's task tools (2026-12-01; newer builds offer them in place of TodoWrite): one task at a time. TaskCreate
 *   { subject, description, activeForm? } adds one, and Claude Code names it only in its result, "Task #<id> created
 *   successfully: <subject>"; TaskUpdate { taskId, status?, subject?, ... } changes one by that id, status "deleted"
 *   removing it; TaskList {} and TaskGet { taskId } only read. Shapes from the SDK's tool schemas (sdk-tools.d.ts 0.3.285);
 *   the result's words and the way a list is rebuilt from them are Claude Code's own (its 2.1.332 build rebuilds its list
 *   from a transcript exactly so: tasks by id in the order made, then creates still waiting for their result, and the
 *   newest TodoWrite only when there are no tasks). Not yet seen in a real turn here.
 * Pure, and read only: reading a plan starts, sends and changes nothing.
 */
export type PlanStepStatus = 'pending' | 'in_progress' | 'completed';
export interface PlanStep { text: string; status: PlanStepStatus }
export interface AgentPlan { steps: PlanStep[]; at?: string }

const DESKTOP_PLAN = 'mcp__ccd_turn__update_plan', DESKTOP_WRAP = 'mcp__ccd_turn__wrap_up';
const TASK_CREATE = 'TaskCreate', TASK_UPDATE = 'TaskUpdate';
const PLAN_TOOLS = new Set(['TodoWrite', 'update_plan', DESKTOP_PLAN, DESKTOP_WRAP, TASK_CREATE, TASK_UPDATE]);
const PLAN_READS = new Set(['TaskList', 'TaskGet']);
const MAX_STEPS = 60, MAX_TEXT = 400;

/** A tool that writes or changes an agent's plan. */
export const isPlanTool = (name: unknown): name is string => typeof name === 'string' && PLAN_TOOLS.has(name);
/** A tool that only reads the plan back (Claude Code's TaskList and TaskGet). */
export const isPlanReadTool = (name: unknown): name is string => typeof name === 'string' && PLAN_READS.has(name);
/** A task tool, whose calls change the list one task at a time (taskCall, taskResult). */
export const isTaskTool = (name: unknown): boolean => name === TASK_CREATE || name === TASK_UPDATE;
/** The words Claude Code puts at the start of a TaskCreate result, with the id it gave the task. */
export const TASK_CREATED = /^Task #(\S+) created successfully/;

const statusOf = (v: unknown): PlanStepStatus => (v === 'completed' ? 'completed' : v === 'in_progress' || v === 'inProgress' ? 'in_progress' : 'pending');

function stepsFrom(raw: unknown, key: 'content' | 'step'): PlanStep[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const steps: PlanStep[] = [];
  for (const item of raw) {
    const o = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const text = typeof o[key] === 'string' ? o[key].trim() : '';
    if (text) steps.push({ text: text.slice(0, MAX_TEXT), status: statusOf(o.status) });
    if (steps.length >= MAX_STEPS) break;
  }
  return steps;
}

function inputOf(input: unknown): Record<string, unknown> | undefined {
  if (typeof input === 'string') {
    try {
      return inputOf(JSON.parse(input));
    } catch {
      return undefined;
    }
  }
  return input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
}

/** The desktop app's changes to the list: done and start by position, or advance (finish the current step, start the next). */
function changed(steps: PlanStep[], o: Record<string, unknown>): PlanStep[] {
  const next = steps.map((s) => ({ ...s }));
  if (Array.isArray(o.done)) for (const n of o.done) if (typeof n === 'number' && next[n - 1]) next[n - 1]!.status = 'completed';
  if (o.advance === true) {
    const current = next.findIndex((s) => s.status === 'in_progress');
    if (current >= 0) next[current]!.status = 'completed';
    const after = next.findIndex((s, i) => i > current && s.status === 'pending');
    const pick = after >= 0 ? after : next.findIndex((s) => s.status === 'pending');
    if (pick >= 0) next[pick]!.status = 'in_progress';
  }
  if (typeof o.start === 'number' && next[o.start - 1]) {
    for (const s of next) if (s.status === 'in_progress') s.status = 'pending';
    next[o.start - 1]!.status = 'in_progress';
  }
  return next;
}

/** The plan after one call. Anything that is not a plan call, or that cannot be read, leaves it as it was. */
export function foldPlan(steps: PlanStep[] | undefined, name: string, input: unknown): PlanStep[] | undefined {
  if (name === DESKTOP_WRAP) return steps?.map((s) => ({ ...s, status: 'completed' as const }));
  const o = inputOf(input);
  if (!o) return steps;
  if (name === 'TodoWrite') return stepsFrom(o.todos, 'content') ?? steps;
  if (name === 'update_plan') return stepsFrom(o.plan, 'step') ?? steps;
  if (name === DESKTOP_PLAN) return stepsFrom(o.items, 'content') ?? (steps ? changed(steps, o) : steps);
  return steps;
}

/** Claude Code's task list as its task tools build it: tasks by the id Claude Code gave each, in the order made, and the
 * creates still waiting for their result (by call id). */
export interface TaskBoard { tasks: Map<string, PlanStep>; pending: Map<string, PlanStep> }
export const taskBoard = (): TaskBoard => ({ tasks: new Map(), pending: new Map() });
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_TEXT) : undefined);
const firstText = (o: Record<string, unknown>, keys: string[]): string | undefined => { for (const k of keys) { const t = text(o[k]); if (t) return t; } return undefined; };

/** One task-tool call: TaskCreate waits for its result (by call id); TaskUpdate changes the task it names, "deleted"
 * removing it. Whether the board changed. Anything else, or an input that cannot be read, changes nothing. */
export function taskCall(board: TaskBoard, name: string, input: unknown, callId: unknown): boolean {
  const o = inputOf(input);
  if (!o) return false;
  if (name === TASK_CREATE) {
    const subject = text(o.subject);
    if (!subject || typeof callId !== 'string' || board.pending.has(callId)) return false;
    if (board.pending.size < MAX_STEPS) board.pending.set(callId, { text: subject, status: 'pending' });
    return true;
  }
  if (name !== TASK_UPDATE) return false;
  // Claude Code reads id and task_id as taskId too
  const id = firstText(o, ['taskId', 'id', 'task_id']);
  if (!id) return false;
  if (o.status === 'deleted') return board.tasks.delete(id);
  const was = board.tasks.get(id);
  if (!was && board.tasks.size >= MAX_STEPS) return false;
  board.tasks.set(id, { text: text(o.subject) ?? was?.text ?? `Task #${id}`.slice(0, MAX_TEXT), status: o.status === undefined ? was?.status ?? 'pending' : statusOf(o.status) });
  return true;
}

/** A TaskCreate's result: an error drops the waiting create; a success names its task's id ("Task #<id> created
 * successfully"), under which the task joins the list. Whether the board changed. */
export function taskResult(board: TaskBoard, callId: unknown, content: unknown, isError: boolean): boolean {
  if (typeof callId !== 'string') return false;
  const waiting = board.pending.get(callId);
  if (!waiting) return false;
  if (isError) return board.pending.delete(callId);
  const words = typeof content === 'string' ? content : Array.isArray(content) ? content.map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).join('') : '';
  const id = words.match(TASK_CREATED)?.[1];
  if (!id) return false;
  board.pending.delete(callId);
  if (!board.tasks.has(id)) board.tasks.set(id, waiting);
  return true;
}

/** The board's list: its tasks in the order made, then the creates still waiting for their result. */
export const taskSteps = (board: TaskBoard): PlanStep[] => [...board.tasks.values(), ...board.pending.values()].slice(0, MAX_STEPS);

/** The plan from both kinds of plan tool, as Claude Code itself reads it: the task list when it holds any task, else the
 * whole-list tools' newest list. */
export const planSteps = (steps: PlanStep[] | undefined, board: TaskBoard): PlanStep[] | undefined => (board.tasks.size || board.pending.size ? taskSteps(board) : steps);

/** A task-tool call's parts (pure): its label, the task's id and subject as the call itself gives them, and the state a
 * TaskUpdate moved it to in words. A TaskUpdate names its task by id alone unless it renames it; the subject is then known
 * only from the TaskCreate that made it (taskSubjectOf), which the caller looks up. undefined for any other tool. */
export interface TaskCallParts { label: string; id?: string; subject?: string; state?: string }
export function taskCallParts(name: string, input: unknown): TaskCallParts | undefined {
  if (isPlanReadTool(name)) return { label: 'Read the plan' };
  if (!isTaskTool(name)) return undefined;
  const o = inputOf(input) ?? {};
  const subject = text(o.subject);
  if (name === TASK_CREATE) return { label: 'Added to the plan', ...(subject ? { subject } : {}) };
  const id = firstText(o, ['taskId', 'id', 'task_id']);
  const state = o.status === 'deleted' ? 'Removed' : o.status === 'completed' ? 'Done' : o.status === 'in_progress' ? 'In progress' : o.status === 'pending' ? 'To do' : undefined;
  return { label: 'Updated the plan', ...(id ? { id } : {}), ...(subject ? { subject } : {}), ...(state ? { state } : {}) };
}

/** A task's words for its row: "Done: <subject>", the subject when known (from the call or the record), else "Task #<id>". */
export function taskWords(parts: Pick<TaskCallParts, 'id' | 'subject' | 'state'>): string | undefined {
  const which = parts.subject ?? (parts.id ? `Task #${parts.id}` : undefined);
  return which ? (parts.state ? `${parts.state}: ${which}` : which) : undefined;
}

/** The id and subject a TaskCreate's result names ("Task #<id> created successfully: <subject>"), the call's own subject
 * first when given; undefined when the result does not name its task. */
export function taskSubjectOf(result: unknown, subject?: string): { id: string; subject?: string } | undefined {
  if (typeof result !== 'string') return undefined;
  const m = result.match(/^Task #(\S+) created successfully(?::\s*(.+))?/);
  if (!m) return undefined;
  const named = subject ?? text(m[2]);
  return { id: m[1]!, ...(named ? { subject: named } : {}) };
}

/** A task-tool call in words for its row (pure): what it did and to which task. undefined for any other tool. */
export function taskCallWords(name: string, input: unknown): { label: string; detail?: string } | undefined {
  const parts = taskCallParts(name, input);
  if (!parts) return undefined;
  const detail = taskWords(parts);
  return { label: parts.label, ...(detail ? { detail } : {}) };
}

/** The plan in a managed session's tool events, oldest first. A cleared or empty list is no plan. A task tool's call
 * (its proposed event) and a TaskCreate's result (its completed event, by the call's itemId) are read as Claude Code
 * reads them; a sub-agent's task calls (parentId) are its own, not this agent's. */
export function planFromEvents(events: ReadonlyArray<{ kind: string; at?: string; observedAt?: string; itemId?: string; parentId?: string; text?: string; detail?: Record<string, unknown> }>): AgentPlan | undefined {
  let steps: PlanStep[] | undefined, at: string | undefined;
  const board = taskBoard();
  for (const e of events) {
    if (e.kind !== 'tool') continue;
    const name = e.detail?.name;
    if (isTaskTool(name)) {
      if (e.parentId) continue;
      const done = e.detail!.phase === 'completed' || e.detail!.phase === 'failed';
      const changed = name === TASK_CREATE && done ? taskResult(board, e.itemId, e.text, e.detail!.error === true || e.detail!.phase === 'failed') : name === TASK_UPDATE || !done ? taskCall(board, name as string, e.detail!.arguments, e.itemId) : false;
      if (changed) at = e.at ?? e.observedAt;
      continue;
    }
    if (!isPlanTool(name)) continue;
    const next = foldPlan(steps, name, e.detail!.arguments);
    if (next !== steps) {
      steps = next;
      if (!board.tasks.size && !board.pending.size) at = e.at ?? e.observedAt;
    }
  }
  const out = planSteps(steps, board);
  return out?.length ? { steps: out, ...(at ? { at } : {}) } : undefined;
}

/** Steps still to do: not finished, whether started or not. */
export const openSteps = (plan: AgentPlan | null | undefined): number => plan?.steps.filter((s) => s.status !== 'completed').length ?? 0;
