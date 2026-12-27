import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { planFromEvents } from '../../shared/plan.js';
import { codexPlanEvent } from '../agents/managed/codex.js';
import { planInTranscript } from '../agents/transcripts.js';
import { tmpDir } from './helpers.js';

/**
 * An agent's own plan in its transcript (2026-10-30), in the shapes measured on this PC: the Claude desktop app's
 * incremental plan tool, Claude's TodoWrite and a Codex rollout's update_plan. Temp files only.
 */
const DESKTOP = 'mcp__ccd_turn__update_plan';
const claude = (id: string, name: string, input: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'assistant', timestamp: `2026-10-30T10:00:${id.padStart(2, '0')}Z`, ...extra, message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${id}`, name, input }] } });
const write = (file: string, ...lines: string[]) => fs.writeFileSync(file, lines.map((l) => `${l}\n`).join(''));
const add = (file: string, ...lines: string[]) => fs.appendFileSync(file, lines.map((l) => `${l}\n`).join(''));
const items = [{ content: 'Read the router', status: 'in_progress' }, { content: 'Run the tests', status: 'pending' }, { content: 'Report', status: 'pending' }];
const statuses = (provider: 'claude' | 'codex', file: string) => planInTranscript(provider, file)?.steps.map((s) => s.status);

describe('an agent’s own plan in its transcript', () => {
  it('replays the desktop app’s changes in order, and reads only what was added on the next look', () => {
    const file = path.join(tmpDir('aos-plan-'), 'desktop.jsonl');
    write(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'Plan it' } }), claude('1', DESKTOP, { items, scope: 'first_task' }), claude('2', 'Read', { file_path: 'a.ts' }));
    expect(planInTranscript('claude', file)).toEqual({ at: '2026-10-30T10:00:01Z', steps: [{ text: 'Read the router', status: 'in_progress' }, { text: 'Run the tests', status: 'pending' }, { text: 'Report', status: 'pending' }] });
    add(file, claude('3', DESKTOP, { advance: true }));
    expect(statuses('claude', file)).toEqual(['completed', 'in_progress', 'pending']);
    // a call recorded twice counts once
    add(file, claude('3', DESKTOP, { advance: true }));
    expect(statuses('claude', file)).toEqual(['completed', 'in_progress', 'pending']);
    // a line still being written waits for its newline
    const line = claude('4', DESKTOP, { advance: true });
    fs.appendFileSync(file, line.slice(0, 40));
    expect(statuses('claude', file)).toEqual(['completed', 'in_progress', 'pending']);
    fs.appendFileSync(file, `${line.slice(40)}\n`);
    expect(statuses('claude', file)).toEqual(['completed', 'completed', 'in_progress']);
    add(file, claude('5', 'mcp__ccd_turn__wrap_up', { recap: 'Done.' }));
    expect(statuses('claude', file)).toEqual(['completed', 'completed', 'completed']);
    // the next request's whole list replaces it
    add(file, claude('6', DESKTOP, { items: [{ content: 'Next job', status: 'pending' }] }));
    expect(planInTranscript('claude', file)?.steps).toEqual([{ text: 'Next job', status: 'pending' }]);
  });

  it('keeps a sub-agent’s list out, and reads no plan where none was written or the list was cleared', () => {
    const dir = tmpDir('aos-plan-');
    const sub = path.join(dir, 'sub.jsonl');
    write(sub, claude('1', 'TodoWrite', { todos: [{ content: 'Mine', status: 'pending' }] }), claude('2', 'TodoWrite', { todos: [{ content: 'A sub-agent’s', status: 'pending' }] }, { isSidechain: true }));
    expect(planInTranscript('claude', sub)?.steps).toEqual([{ text: 'Mine', status: 'pending' }]);
    const none = path.join(dir, 'none.jsonl');
    write(none, claude('1', 'Read', { file_path: 'update_plan.ts' }), 'not json "update_plan"');
    expect(planInTranscript('claude', none)).toBeUndefined();
    const cleared = path.join(dir, 'cleared.jsonl');
    write(cleared, claude('1', 'TodoWrite', { todos: [{ content: 'Gone', status: 'pending' }] }), claude('2', 'TodoWrite', { todos: [] }));
    expect(planInTranscript('claude', cleared)).toBeUndefined();
  });

  it('reads a Codex rollout’s update_plan, and leaves a Claude-shaped record alone there', () => {
    const file = path.join(tmpDir('aos-plan-'), 'rollout.jsonl');
    write(file,
      JSON.stringify({ timestamp: '2026-10-30T11:00:00Z', type: 'session_meta', payload: { id: 'x' } }),
      claude('1', 'TodoWrite', { todos: [{ content: 'Not this one', status: 'pending' }] }),
      JSON.stringify({ timestamp: '2026-10-30T11:00:05Z', type: 'response_item', payload: { type: 'function_call', name: 'update_plan', call_id: 'c1', arguments: '{"plan":[{"step":"Build","status":"completed"},{"step":"Check","status":"in_progress"}]}' } }));
    expect(planInTranscript('codex', file)).toEqual({ at: '2026-10-30T11:00:05Z', steps: [{ text: 'Build', status: 'completed' }, { text: 'Check', status: 'in_progress' }] });
  });

  it('reads back far enough for a plan written long ago, and starts over when the file is replaced', () => {
    const file = path.join(tmpDir('aos-plan-'), 'long.jsonl');
    const filler = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(100_000) }] } });
    write(file, claude('1', DESKTOP, { items }), ...Array.from({ length: 35 }, () => filler), claude('2', DESKTOP, { advance: true }));
    expect(fs.statSync(file).size).toBeGreaterThan(3_000_000);
    expect(statuses('claude', file)).toEqual(['completed', 'in_progress', 'pending']);
    write(file, claude('1', 'TodoWrite', { todos: [{ content: 'A new start', status: 'pending' }] }));
    expect(planInTranscript('claude', file)?.steps).toEqual([{ text: 'A new start', status: 'pending' }]);
  });
});

describe('Claude Code’s task tools in a transcript (2026-12-01)', () => {
  // a TaskCreate's result as Claude Code writes it in its transcript (its 2.1.332 build: "Task #<id> created successfully: ...")
  const result = (id: string, content: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'user', timestamp: `2026-10-30T10:01:${id.padStart(2, '0')}Z`, ...extra, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content }] } });
  it('reads creates by their results, then updates, and only what was added on the next look', () => {
    const file = path.join(tmpDir('aos-plan-'), 'tasks.jsonl');
    write(file, claude('1', 'TaskCreate', { subject: 'Read the router', description: 'd' }), result('1', 'Task #1 created successfully: Read the router'),
      claude('2', 'TaskCreate', { subject: 'Run the tests', description: 'd' }), result('2', 'Task #2 created successfully: Run the tests'));
    expect(planInTranscript('claude', file)).toEqual({ at: '2026-10-30T10:01:02Z', steps: [{ text: 'Read the router', status: 'pending' }, { text: 'Run the tests', status: 'pending' }] });
    add(file, claude('3', 'TaskUpdate', { taskId: '1', status: 'completed' }), claude('4', 'TaskUpdate', { taskId: '2', status: 'in_progress' }));
    expect(statuses('claude', file)).toEqual(['completed', 'in_progress']);
    // a create whose result failed leaves the list, read although its result names no task
    add(file, claude('5', 'TaskCreate', { subject: 'Never made', description: 'd' }));
    expect(planInTranscript('claude', file)?.steps.map((s) => s.text)).toEqual(['Read the router', 'Run the tests', 'Never made']);
    add(file, JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_5', is_error: true, content: '<tool_use_error>subject is required</tool_use_error>' }] } }));
    expect(planInTranscript('claude', file)?.steps.map((s) => s.text)).toEqual(['Read the router', 'Run the tests']);
  });
  it('keeps a sub-agent’s tasks out, and the task list wins over an older TodoWrite list', () => {
    const file = path.join(tmpDir('aos-plan-'), 'mixed.jsonl');
    write(file, claude('1', 'TodoWrite', { todos: [{ content: 'Old list', status: 'pending' }] }),
      claude('2', 'TaskCreate', { subject: 'A sub-agent’s', description: 'd' }, { isSidechain: true }), result('2', 'Task #1 created successfully: A sub-agent’s', { isSidechain: true }));
    expect(planInTranscript('claude', file)?.steps).toEqual([{ text: 'Old list', status: 'pending' }]);
    add(file, claude('3', 'TaskCreate', { subject: 'Mine', description: 'd' }), result('3', 'Task #2 created successfully: Mine'));
    expect(planInTranscript('claude', file)?.steps).toEqual([{ text: 'Mine', status: 'pending' }]);
  });
});

describe('Codex’s plan in a managed session', () => {
  it('becomes an event outside the step cards that the plan reader understands', () => {
    const first = codexPlanEvent({ threadId: 'th', turnId: 'turn1', explanation: 'Why', plan: [{ step: 'Build', status: 'inProgress' }, { step: 'Check', status: 'pending' }] }, 1);
    const second = codexPlanEvent({ turnId: 'turn1', plan: [{ step: 'Build', status: 'completed' }, { step: 'Check', status: 'inProgress' }] }, 2);
    expect(first).not.toHaveProperty('itemId');
    expect(first.sourceId).not.toBe(second.sourceId);
    expect(first.nativeTurnId).toBe('turn1');
    expect(planFromEvents([{ ...first, observedAt: 't1' }])?.steps).toEqual([{ text: 'Build', status: 'in_progress' }, { text: 'Check', status: 'pending' }]);
    expect(planFromEvents([{ ...first, observedAt: 't1' }, { ...second, observedAt: 't2' }])).toEqual({ at: 't2', steps: [{ text: 'Build', status: 'completed' }, { text: 'Check', status: 'in_progress' }] });
  });
});
