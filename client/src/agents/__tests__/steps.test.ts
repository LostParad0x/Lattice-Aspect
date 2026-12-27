import { describe, expect, it } from 'vitest';
import type { ManagedEvent } from '@shared/unified';
import { elapsedLabel, managedRows, runningPhrase, spanOf, stepChips, stepRuns, toolKind, type StepRun } from '../steps';

let seq = 0;
const ev = (kind: ManagedEvent['kind'], text: string, extra: Partial<ManagedEvent> = {}): ManagedEvent => ({ seq: ++seq, id: `e${seq}`, sessionId: 's', generation: 'g', kind, text, observedAt: '2026-10-30T10:00:00Z', ...extra });

describe('step cards (2026-10-30, the workspace frame)', () => {
  it('gathers a run of two or more tool items and leaves single ones and everything else as they are', () => {
    const items = [{ kind: 'event', n: 1 }, { kind: 'tool', n: 2 }, { kind: 'tool', n: 3 }, { kind: 'event', n: 4 }, { kind: 'tool', n: 5 }, { kind: 'event', n: 6 }];
    expect(stepRuns(items)).toEqual([{ kind: 'event', n: 1 }, [{ kind: 'tool', n: 2 }, { kind: 'tool', n: 3 }], { kind: 'event', n: 4 }, { kind: 'tool', n: 5 }, { kind: 'event', n: 6 }]);
    expect(stepRuns([{ kind: 'tool' }, { kind: 'tool' }])).toEqual([[{ kind: 'tool' }, { kind: 'tool' }]]);
    expect(stepRuns([])).toEqual([]);
  });

  it('turns a managed turn’s tool and change events into one card between its messages, each call updated by its result', () => {
    const rows = managedRows([
      ev('user', 'Check the router'),
      ev('text', 'Running ', { actionId: 'a1' }),
      ev('text', 'the suite.', { actionId: 'a1' }),
      ev('tool', 'Read', { itemId: 't1', detail: { phase: 'proposed', name: 'Read', arguments: { file_path: 'C:\\repo\\src\\core\\agent-router.ts' } } }),
      ev('tool', 'Bash', { itemId: 't2', detail: { phase: 'proposed', name: 'Bash', arguments: { command: 'npx vitest run tests/router.test.ts' } } }),
      ev('tool', 'ok', { itemId: 't1', detail: { phase: 'completed', name: 'Read', error: false } }),
      ev('change', 'Edit', { itemId: 't3', detail: { phase: 'proposed', name: 'Edit', arguments: { file_path: 'src/core/scoring.ts' } } }),
      ev('tool', 'failed', { itemId: 't2', detail: { phase: 'completed', name: 'Bash', error: true } }),
      ev('state', 'working'),
      ev('text', 'Done.', { actionId: 'a1' }),
    ], true);
    expect(rows.map((r) => ('steps' in r ? 'steps' : `${r.kind}:${r.text}`))).toEqual(['user:Check the router', 'text:Running the suite.', 'steps', 'text:Done.']);
    const card = rows[2] as StepRun;
    expect(card.steps.map((s) => ({ id: s.id, name: s.name, arg: s.arg, done: s.done, failed: s.failed }))).toEqual([
      { id: 't1', name: 'Read', arg: 'C:\\repo\\src\\core\\agent-router.ts', done: true, failed: false },
      { id: 't2', name: 'Bash', arg: 'npx vitest run tests/router.test.ts', done: true, failed: true },
      { id: 't3', name: 'Edit', arg: 'src/core/scoring.ts', done: false, failed: false },
    ]);
  });

  it('leaves tool events out, as before, when steps are off', () => {
    const rows = managedRows([ev('text', 'a', { actionId: 'x' }), ev('tool', 'Read', { itemId: 't1', detail: { phase: 'proposed', name: 'Read' } }), ev('text', 'b', { actionId: 'x' })], false);
    expect(rows.map((r) => ('steps' in r ? 'steps' : r.text))).toEqual(['ab']);
  });

  it('a media result the service wrote (media_result, 2026-11-23) is its own row, steps on or off; a state event without one, or a malformed one, is not', () => {
    const media = { aosMedia: { runId: 'a1b2c3d4', recipe: 'z-image-turbo', recipeName: 'Z-Image Turbo · text to image', kind: 'image', prompt: 'A red fox.', files: [{ index: 0, kind: 'image', filename: 'Z_Image_Turbo_00001_.png', path: 'C:\\C\\output\\studio\\Z_Image_Turbo_00001_.png' }] } };
    const events = [ev('text', 'Here it is.', { actionId: 'x' }), ev('state', '', { actionId: 'x', detail: media }), ev('state', '', { actionId: 'x', detail: { aosMedia: { runId: 'not hex', kind: 'image', recipeName: 'x', files: [] } } }), ev('state', 'working', { actionId: 'x' })];
    for (const steps of [true, false]) {
      const rows = managedRows(events, steps);
      expect(rows.map((r) => ('steps' in r ? 'steps' : r.kind))).toEqual(['text', 'state']);
      expect(rows[1]).toMatchObject({ key: 'm:x:1', detail: media });
    }
  });

  it('a picture note the service wrote (2026-11-23) is its own row under the message, steps on or off; one without words is not', () => {
    const note = { aosPictures: { seen: ['shot.png'], notSeen: [], words: 'Seen as a picture by qwen-vl: shot.png.' } };
    const events = [ev('user', 'What is this?', { actionId: 'p' }), ev('state', '', { actionId: 'p', detail: note }), ev('state', '', { actionId: 'p', detail: { aosPictures: { seen: [] } } }), ev('text', 'A dot.', { actionId: 'p' })];
    for (const steps of [true, false]) {
      const rows = managedRows(events, steps);
      expect(rows.map((r) => ('steps' in r ? 'steps' : r.kind))).toEqual(['user', 'state', 'text']);
      expect(rows[1]).toMatchObject({ key: 'p:p:1', detail: note });
    }
  });

  it('names a call by its tool when the host reports one, and shortens a long argument from the left', () => {
    const long = `C:\\${'deep\\'.repeat(30)}file.ts`;
    const [card] = managedRows([ev('tool', 'Git (host, read only): git diff', { itemId: 'g1', detail: { phase: 'started', tool: 'agentic_git_diff', arguments: { path: long } } })], true) as StepRun[];
    expect(card!.steps[0]!.name).toBe('agentic_git_diff');
    expect(card!.steps[0]!.arg.startsWith('…')).toBe(true);
    expect(card!.steps[0]!.arg.endsWith('file.ts')).toBe(true);
    expect(card!.steps[0]!.arg.length).toBe(71);
  });
});

describe('a step card’s times, chips and elapsed time (2026-11-30, the turn’s anatomy)', () => {
  const t = (s: number) => new Date(Date.UTC(2026, 10, 30, 10, 0, s)).toISOString();

  it('keeps the first and newest event times of its run, a runtime’s own time before when it was observed, also when a later event updates an earlier step', () => {
    const [card] = managedRows([
      ev('tool', 'Read', { itemId: 'r1', observedAt: t(5), at: t(2), detail: { phase: 'proposed', name: 'Read', arguments: { file_path: 'a.ts' } } }),
      ev('tool', 'Bash', { itemId: 'b1', observedAt: t(9), detail: { phase: 'proposed', name: 'Bash', arguments: { command: 'npm test' } } }),
      ev('tool', 'ok', { itemId: 'r1', observedAt: t(14), detail: { phase: 'completed', name: 'Read', error: false } }),
    ], true) as StepRun[];
    expect(card!.startedAt).toBe(t(2));
    expect(card!.endedAt).toBe(t(14));
    expect(card!.steps.map((s) => s.done)).toEqual([true, false]);
    // a time that cannot be read changes neither end
    const [odd] = managedRows([ev('tool', 'Read', { itemId: 'x', observedAt: 'not a time', detail: { phase: 'proposed', name: 'Read' } })], true) as StepRun[];
    expect(odd!.startedAt).toBeUndefined();
    expect(odd!.endedAt).toBeUndefined();
  });

  it('writes elapsed time plainly (one decimal under ten seconds, or while running in the first minute), and says nothing when there is nothing to say', () => {
    expect(elapsedLabel(3_400)).toBe('3.4s');
    expect(elapsedLabel(400)).toBe('0.4s');
    expect(elapsedLabel(9_960)).toBe('10s');
    expect(elapsedLabel(41_000)).toBe('41s');
    expect(elapsedLabel(12_400)).toBe('12s');
    expect(elapsedLabel(12_400, true)).toBe('12.4s');
    expect(elapsedLabel(41_000, true)).toBe('41.0s');
    expect(elapsedLabel(64_000, true)).toBe('1m 04s');
    expect(elapsedLabel(59_600)).toBe('1m 00s');
    expect(elapsedLabel(59_960)).toBe('1m 00s');
    expect(elapsedLabel(65_000)).toBe('1m 05s');
    expect(elapsedLabel(3_725_000)).toBe('1h 02m');
    for (const none of [undefined, 0, -5, 40, Number.NaN, Number.POSITIVE_INFINITY]) expect(elapsedLabel(none)).toBeUndefined();
    expect(spanOf(t(2), t(14))).toBe(12_000);
    expect(spanOf(undefined, t(14))).toBeUndefined();
    expect(spanOf(t(2), 'not a time')).toBeUndefined();
    expect(spanOf(t(2), Date.parse(t(3)))).toBe(1000);
  });

  it('classifies each runtime’s tool names, case aside, and Codex’s item types', () => {
    const kind = (name: string, type?: string) => toolKind({ name, ...(type ? { type } : {}) });
    for (const n of ['Read', 'view_file', 'read', 'READ_FILE']) expect(kind(n)).toBe('read');
    for (const n of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'Change', 'replace_file_content', 'write_to_file', 'edit', 'write']) expect(kind(n)).toBe('edit');
    for (const n of ['Bash', 'shell', 'run_command', 'bash', 'PowerShell']) expect(kind(n)).toBe('command');
    for (const n of ['Grep', 'Glob', 'WebSearch', 'WebFetch', 'grep_search', 'find_by_name', 'list_dir', 'grep', 'glob', 'list', 'list_files', 'search_files', 'fetch_page']) expect(kind(n)).toBe('search');
    // Codex's reasoning item, and the kinds an ACP runtime or OpenCode states (Step.hint) before the tool's own name
    expect(kind('reasoning', 'reasoning')).toBe('think');
    expect(toolKind({ name: 'Run the tests', hint: 'execute' })).toBe('command');
    expect(toolKind({ name: 'OpenCode edit activity', hint: 'edit' })).toBe('edit');
    expect(toolKind({ name: 'Thinking', hint: 'think' })).toBe('think');
    for (const n of ['call_mcp_tool', 'mcp__github__create_issue', 'TodoWrite', 'update_plan', 'show_question', '']) expect(kind(n)).toBe('other');
    // Codex names a command step by its command: the item type says what it was
    expect(kind('npm test', 'commandExecution')).toBe('command');
    expect(kind('Change', 'fileChange')).toBe('edit');
    expect(kind('webSearch', 'webSearch')).toBe('search');
    expect(kind('github create_issue', 'mcpToolCall')).toBe('other');
    // an unknown type leaves the name to decide
    expect(kind('Read', 'tool_use')).toBe('read');
  });

  it('says what the running step is doing in a short plain phrase, the file by its last path segment', () => {
    const s = (name: string, arg = '', extra: { type?: string; via?: string; plan?: true } = {}) => ({ name, arg, ...extra });
    expect(runningPhrase(s('Read', 'C:\\repo\\src\\platform\\capabilities.ts'))).toBe('Reading capabilities.ts');
    expect(runningPhrase(s('view_file', 'src/a/b/'))).toBe('Reading b');
    expect(runningPhrase(s('read'))).toBe('Reading a file');
    expect(runningPhrase(s('Edit', 'server/start.ts'))).toBe('Editing start.ts');
    expect(runningPhrase(s('Change', '', { type: 'fileChange' }))).toBe('Editing a file');
    expect(runningPhrase(s('Bash', 'npm test'))).toBe('Running a command');
    expect(runningPhrase(s('npm test', '', { type: 'commandExecution' }))).toBe('Running a command');
    expect(runningPhrase(s('Grep', 'TODO'))).toBe('Searching');
    // an MCP tool by its name in words on every runtime (2026-12-01): Claude's name, agy's call_mcp_tool by its server and tool
    expect(runningPhrase(s('mcp__github__create_issue'))).toBe('Using Github · create issue');
    expect(runningPhrase(s('call_mcp_tool', '', { via: 'agentic_os_tools/vault_read' }))).toBe('Using Notes · read note');
    expect(runningPhrase(s('call_mcp_tool'))).toBe('Using an MCP tool');
    expect(runningPhrase(s('mcp__agentic_os__show_question'))).toBe('Asking a question');
    expect(runningPhrase(s('show_question', '', { plan: true }))).toBe('Asking for a plan review');
    expect(runningPhrase(s('call_mcp_tool', '', { via: 'agentic_os_tools/show_question' }))).toBe('Asking a question');
    expect(runningPhrase(undefined)).toBe('Working');
  });

  it('keeps Codex’s item type on the step from its event', () => {
    const [card] = managedRows([
      ev('tool', 'npm test', { itemId: 'c1', detail: { phase: 'started', type: 'commandExecution', command: 'npm test' } }),
      ev('change', 'fileChange', { itemId: 'c2', detail: { phase: 'started', type: 'fileChange' } }),
      ev('tool', 'npm test', { itemId: 'c1', detail: { phase: 'completed', error: false } }),
    ], true) as StepRun[];
    expect(card!.steps.map((s) => [s.name, s.type, s.done])).toEqual([['npm test', 'commandExecution', true], ['Change', 'fileChange', false]]);
    expect(stepChips(card!.steps).map((c) => c.label)).toEqual(['1 file edited', '1 command']);
  });

  it('counts files read and edited by distinct argument (a call without one counts once), and calls for the rest, singular and plural right', () => {
    const s = (name: string, arg = '') => ({ name, arg });
    expect(stepChips([s('Read', 'a.ts'), s('Read', 'b.ts'), s('read', 'a.ts'), s('view_file', 'c.ts'), s('Read'), s('Bash', 'npm test'), s('Bash', 'npm test'), s('run_command', 'ls'), s('Grep', 'x'), s('Edit', 'a.ts'), s('Change'), s('Change'), s('mcp__x__y')])).toEqual([
      { kind: 'read', count: 4, label: '4 files read' },
      { kind: 'edit', count: 3, label: '3 files edited' },
      { kind: 'command', count: 3, label: '3 commands' },
      { kind: 'search', count: 1, label: '1 search' },
      { kind: 'other', count: 1, label: '1 other tool' },
    ]);
    expect(stepChips([s('Read', 'a.ts'), s('Grep'), s('Glob'), s('TodoWrite'), s('Task')]).map((c) => c.label)).toEqual(['1 file read', '2 searches', '2 other tools']);
    expect(stepChips([])).toEqual([]);
  });
});
