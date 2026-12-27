import { describe, expect, it } from 'vitest';
import { foldPlan, isPlanReadTool, isPlanTool, openSteps, planFromEvents, TASK_CREATED, taskBoard, taskCall, taskCallParts, taskCallWords, taskResult, taskSubjectOf, taskWords, taskSteps, type PlanStep } from './plan';

const DESKTOP = 'mcp__ccd_turn__update_plan';
const three: PlanStep[] = [{ text: 'One', status: 'completed' }, { text: 'Two', status: 'in_progress' }, { text: 'Three', status: 'pending' }];

describe('an agent’s own plan (2026-10-30)', () => {
  it('reads Claude’s TodoWrite as the whole list, and an empty list clears it', () => {
    const steps = foldPlan(undefined, 'TodoWrite', { todos: [{ content: 'Read', status: 'completed', activeForm: 'Reading' }, { content: 'Test', status: 'in_progress' }, { content: 'Report', status: 'pending' }] });
    expect(steps).toEqual([{ text: 'Read', status: 'completed' }, { text: 'Test', status: 'in_progress' }, { text: 'Report', status: 'pending' }]);
    expect(foldPlan(steps, 'TodoWrite', { todos: [] })).toEqual([]);
  });

  it('reads Codex’s update_plan from a rollout’s JSON arguments and from the app server’s spelling', () => {
    expect(foldPlan(undefined, 'update_plan', '{"explanation":"x","plan":[{"step":"Build","status":"in_progress"},{"step":"Check","status":"pending"}]}')).toEqual([{ text: 'Build', status: 'in_progress' }, { text: 'Check', status: 'pending' }]);
    expect(foldPlan(undefined, 'update_plan', { plan: [{ step: 'Build', status: 'inProgress' }, { step: 'Check', status: 'completed' }] })).toEqual([{ text: 'Build', status: 'in_progress' }, { text: 'Check', status: 'completed' }]);
  });

  it('replays the desktop app’s changes: advance, done and start by position, then wrap_up', () => {
    const start = foldPlan(undefined, DESKTOP, { items: three.map((s) => ({ content: s.text, status: s.status })), scope: 'first_task' });
    expect(start).toEqual(three);
    const advanced = foldPlan(start, DESKTOP, { advance: true });
    expect(advanced!.map((s) => s.status)).toEqual(['completed', 'completed', 'in_progress']);
    // the call does not change what it was given
    expect(start![1]!.status).toBe('in_progress');
    expect(foldPlan(advanced, DESKTOP, { advance: true })!.map((s) => s.status)).toEqual(['completed', 'completed', 'completed']);
    const four = foldPlan(undefined, DESKTOP, { items: [{ content: 'A', status: 'in_progress' }, { content: 'B', status: 'pending' }, { content: 'C', status: 'pending' }, { content: 'D', status: 'pending' }] });
    expect(foldPlan(four, DESKTOP, { done: [2], start: 4 })!.map((s) => s.status)).toEqual(['pending', 'completed', 'pending', 'in_progress']);
    expect(foldPlan(four, 'mcp__ccd_turn__wrap_up', { recap: 'done' })!.every((s) => s.status === 'completed')).toBe(true);
    // a change with no list yet, or out of range, leaves things as they were
    expect(foldPlan(undefined, DESKTOP, { advance: true })).toBeUndefined();
    expect(foldPlan(undefined, 'mcp__ccd_turn__wrap_up', {})).toBeUndefined();
    expect(foldPlan(four, DESKTOP, { done: [9], start: 12 })).toEqual(four);
  });

  it('keeps what it cannot read out, and bounds what it keeps', () => {
    expect(foldPlan(three, 'TodoWrite', 'not json')).toBe(three);
    expect(foldPlan(three, 'TodoWrite', { todos: 'nope' })).toBe(three);
    expect(foldPlan(three, 'Read', { todos: [] })).toBe(three);
    expect(foldPlan(undefined, 'TodoWrite', { todos: [null, 3, { content: '   ' }, { content: 'Kept', status: 'strange' }] })).toEqual([{ text: 'Kept', status: 'pending' }]);
    const many = foldPlan(undefined, 'TodoWrite', { todos: Array.from({ length: 100 }, () => ({ content: 'x'.repeat(1000), status: 'pending' })) })!;
    expect(many).toHaveLength(60);
    expect(many[0]!.text).toHaveLength(400);
    expect(isPlanTool('update_plan')).toBe(true);
    expect(isPlanTool('Bash')).toBe(false);
  });

  it('reads a managed session’s events, oldest first, with the time of the last change', () => {
    const plan = planFromEvents([
      { kind: 'text', observedAt: 't0', detail: { name: 'TodoWrite', arguments: { todos: [{ content: 'Ignored', status: 'pending' }] } } },
      { kind: 'tool', observedAt: 't1', detail: { phase: 'proposed', name: 'TodoWrite', arguments: { todos: [{ content: 'First', status: 'in_progress' }] } } },
      { kind: 'tool', observedAt: 't2', detail: { phase: 'proposed', name: 'Read', arguments: { file_path: 'a.ts' } } },
      { kind: 'tool', observedAt: 't3', at: 't3b', detail: { phase: 'completed', name: 'update_plan', arguments: { plan: [{ step: 'Second', status: 'completed' }, { step: 'Third', status: 'pending' }] } } },
      { kind: 'tool', observedAt: 't4', detail: { truncated: true, excerpt: '…' } },
    ]);
    expect(plan).toEqual({ steps: [{ text: 'Second', status: 'completed' }, { text: 'Third', status: 'pending' }], at: 't3b' });
    expect(openSteps(plan)).toBe(1);
    expect(openSteps(null)).toBe(0);
    expect(planFromEvents([])).toBeUndefined();
    expect(planFromEvents([{ kind: 'tool', detail: { name: 'TodoWrite', arguments: { todos: [] } } }])).toBeUndefined();
  });
});

// Claude Code's task tools (2026-12-01): shapes from the SDK's sdk-tools.d.ts; the result's words "Task #<id> created
// successfully: <subject>" and the rebuild (tasks by id, then creates waiting for their result, TodoWrite only when there
// are no tasks) are those of the installed 2.1.332 build. Not yet seen from a real turn here.
describe('Claude Code’s task tools', () => {
  const call = (id: string, name: string, args: unknown, at: string, extra: Record<string, unknown> = {}) => ({ kind: 'tool', observedAt: at, itemId: id, ...extra, detail: { phase: 'proposed', name, arguments: args } });
  const done = (id: string, name: string, args: unknown, text: string, at: string, error = false) => ({ kind: 'tool', observedAt: at, itemId: id, text, detail: { phase: 'completed', name, arguments: args, error } });
  const a = { subject: 'Read the router', description: 'Find the plan route' }, b = { subject: 'Run the tests', description: 'Focused files', activeForm: 'Running the tests' };

  it('builds the list from creates, their results and updates, in the order made', () => {
    const events = [
      call('c1', 'TaskCreate', a, 't1'), call('c2', 'TaskCreate', b, 't2'),
      done('c1', 'TaskCreate', a, 'Task #1 created successfully: Read the router', 't3'),
      done('c2', 'TaskCreate', b, 'Task #2 created successfully: Run the tests', 't4'),
      call('u1', 'TaskUpdate', { taskId: '1', status: 'in_progress' }, 't5'), done('u1', 'TaskUpdate', { taskId: '1', status: 'in_progress' }, 'Updated task #1 status', 't6'),
    ];
    expect(planFromEvents(events)).toEqual({ at: 't6', steps: [{ text: 'Read the router', status: 'in_progress' }, { text: 'Run the tests', status: 'pending' }] });
    // a create waiting for its result is already on the list, after the made ones; a done task stays, a deleted one goes
    const more = [...events, call('c3', 'TaskCreate', { subject: 'Report', description: 'd' }, 't7'), call('u2', 'TaskUpdate', { taskId: '1', status: 'completed' }, 't8'), call('u3', 'TaskUpdate', { task_id: '2', status: 'deleted' }, 't9')];
    expect(planFromEvents(more)?.steps).toEqual([{ text: 'Read the router', status: 'completed' }, { text: 'Report', status: 'pending' }]);
    expect(openSteps(planFromEvents(more))).toBe(1);
  });

  it('drops a create that failed, ignores a result it cannot read, and keeps a sub-agent’s tasks out', () => {
    expect(planFromEvents([call('c1', 'TaskCreate', a, 't1'), done('c1', 'TaskCreate', a, 'subject is required', 't2', true)])).toBeUndefined();
    expect(planFromEvents([call('c1', 'TaskCreate', a, 't1'), done('c1', 'TaskCreate', a, 'Something else', 't2')])?.steps).toEqual([{ text: 'Read the router', status: 'pending' }]);
    expect(planFromEvents([call('c1', 'TaskCreate', a, 't1', { parentId: 'toolu_agent' })])).toBeUndefined();
    // an update of a task made before the record began names it by its id
    expect(planFromEvents([call('u1', 'TaskUpdate', { taskId: '7', status: 'in_progress' }, 't1')])?.steps).toEqual([{ text: 'Task #7', status: 'in_progress' }]);
  });

  it('the task list wins over a TodoWrite list, which stands while there are no tasks', () => {
    const todo = call('t', 'TodoWrite', { todos: [{ content: 'Old list', status: 'pending' }] }, 't0');
    expect(planFromEvents([todo])?.steps).toEqual([{ text: 'Old list', status: 'pending' }]);
    expect(planFromEvents([todo, call('c1', 'TaskCreate', a, 't1'), done('c1', 'TaskCreate', a, 'Task #1 created successfully: Read the router', 't2')])?.steps).toEqual([{ text: 'Read the router', status: 'pending' }]);
  });

  it('the board on its own: a result names the task, an array of text blocks too', () => {
    const board = taskBoard();
    expect(taskCall(board, 'TaskCreate', '{"subject":"From JSON","description":"d"}', 'c1')).toBe(true);
    expect(taskCall(board, 'TaskCreate', { description: 'no subject' }, 'c2')).toBe(false);
    expect(taskResult(board, 'c1', [{ type: 'text', text: 'Task #a1 created successfully: From JSON' }], false)).toBe(true);
    expect(board.tasks.get('a1')).toEqual({ text: 'From JSON', status: 'pending' });
    expect(taskResult(board, 'unknown', 'Task #9 created successfully: x', false)).toBe(false);
    expect(taskSteps(board)).toEqual([{ text: 'From JSON', status: 'pending' }]);
    expect(TASK_CREATED.exec('Task #12 created successfully: Run')?.[1]).toBe('12');
  });

  it('names its tools and puts each call in words for its row', () => {
    expect(isPlanTool('TaskCreate')).toBe(true);
    expect(isPlanTool('TaskUpdate')).toBe(true);
    expect(isPlanTool('TaskList')).toBe(false);
    expect(isPlanReadTool('TaskList')).toBe(true);
    expect(isPlanReadTool('TaskGet')).toBe(true);
    expect(isPlanTool('TaskStop')).toBe(false);
    expect(isPlanTool('Task')).toBe(false);
    expect(taskCallWords('TaskCreate', a)).toEqual({ label: 'Added to the plan', detail: 'Read the router' });
    expect(taskCallWords('TaskUpdate', { taskId: '3', status: 'completed' })).toEqual({ label: 'Updated the plan', detail: 'Done: Task #3' });
    expect(taskCallWords('TaskUpdate', { taskId: '3', subject: 'Renamed' })).toEqual({ label: 'Updated the plan', detail: 'Renamed' });
    expect(taskCallWords('TaskUpdate', { taskId: '3', status: 'deleted' })?.detail).toBe('Removed: Task #3');
    expect(taskCallWords('TaskList', {})).toEqual({ label: 'Read the plan' });
    expect(taskCallWords('TodoWrite', {})).toBeUndefined();
  });
  it('gives a task call’s parts and reads the id and subject a TaskCreate result names (third real turn, 2026-12-01)', () => {
    expect(taskCallParts('TaskUpdate', { taskId: '1', status: 'completed' })).toEqual({ label: 'Updated the plan', id: '1', state: 'Done' });
    expect(taskCallParts('TaskCreate', { subject: 'Read src/app.js' })).toEqual({ label: 'Added to the plan', subject: 'Read src/app.js' });
    expect(taskWords({ id: '1', subject: 'Read src/app.js', state: 'Done' })).toBe('Done: Read src/app.js');
    expect(taskWords({ id: '1', state: 'In progress' })).toBe('In progress: Task #1');
    expect(taskWords({})).toBeUndefined();
    expect(taskSubjectOf('Task #1 created successfully: Read src/app.js')).toEqual({ id: '1', subject: 'Read src/app.js' });
    expect(taskSubjectOf('Task #1 created successfully: from the result', 'From the call')).toEqual({ id: '1', subject: 'From the call' });
    expect(taskSubjectOf('Task #7 created successfully')).toEqual({ id: '7' });
    expect(taskSubjectOf('Something else')).toBeUndefined();
    expect(taskSubjectOf(undefined)).toBeUndefined();
  });
});
