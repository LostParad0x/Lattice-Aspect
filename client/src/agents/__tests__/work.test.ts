import { describe, expect, it } from 'vitest';
import type { ManagedEvent } from '@shared/unified';
import { managedRows, rowParts, runWords, type Step, type StepRun } from '../steps';
import { foldRuns, lineDiff, mcpCallOf, mcpName, runFiles, thoughtWords, unifiedLines } from '../work';

/**
 * What a call recorded, as each runtime's adapter writes it (server/agents/managed/: claude.ts, codex.ts, local.ts,
 * acp-turn.ts, opencode.ts, antigravity.ts), and what the turn draws from it (2026-12-01, the turn as Beautiful UI's harness
 * draws it): labels by kind and data, counts only where the record holds every line, what opens and what does not.
 */
let seq = 0;
const ev = (kind: ManagedEvent['kind'], text: string, extra: Partial<ManagedEvent> = {}): ManagedEvent => ({ seq: ++seq, id: `e${seq}`, sessionId: 's', generation: 'g', kind, text, observedAt: '2026-12-01T10:00:00Z', ...extra });
const t = (s: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, s)).toISOString();
const steps = (events: ManagedEvent[]): Step[] => (managedRows(events, true).find((r) => 'steps' in r) as StepRun).steps;
const one = (events: ManagedEvent[]) => steps(events)[0]!;

describe('Claude Code (detail.name and the whole input; the result as the completed event’s text)', () => {
  it('a Bash call reads its recorded description as the label, the command in a mono chip, and opens to its output', () => {
    const s = one([
      ev('tool', 'Bash', { itemId: 'b1', detail: { phase: 'proposed', name: 'Bash', arguments: { command: 'npm run build && npm test', description: 'Rebuild and verify' } } }),
      ev('tool', 'built in 1.2s\n34 checks passed', { itemId: 'b1', detail: { phase: 'completed', name: 'Bash', arguments: { command: 'npm run build && npm test', description: 'Rebuild and verify' }, error: false } }),
    ]);
    const { facts, detail } = rowParts(s);
    expect(facts).toEqual({ kind: 'command', label: 'Rebuild and verify', chip: { text: 'npm run build && npm test', title: 'npm run build && npm test', mono: true } });
    expect(detail?.lines).toEqual([{ t: 'out', s: 'built in 1.2s' }, { t: 'out', s: '34 checks passed' }]);
  });

  it('a Bash call with no description is "Run"; with nothing recorded but its command it does not open', () => {
    const s = one([ev('tool', 'Bash', { itemId: 'b2', detail: { phase: 'proposed', name: 'Bash', arguments: { command: 'ls' } } })]);
    const { facts, detail } = rowParts(s);
    expect(facts.label).toBe('Run');
    expect(detail).toBeUndefined();
  });

  it('an Edit counts the lines its old and new strings differ by and opens to that diff; replace_all keeps the diff without counts', () => {
    const args = { file_path: 'C:\\repo\\src\\menu.ts', old_string: 'export const hero = "mint-chip";\nconst a = 1;', new_string: 'export const hero = "pistachio";\nconst a = 1;\nconst b = 2;' };
    const s = one([ev('change', 'Edit', { itemId: 'e1', detail: { phase: 'proposed', name: 'Edit', arguments: args } }), ev('change', 'The file has been updated.', { itemId: 'e1', detail: { phase: 'completed', name: 'Edit', arguments: args, error: false } })]);
    expect(s.work?.edits?.[0]).toMatchObject({ path: 'C:\\repo\\src\\menu.ts', added: 2, removed: 1, op: 'update' });
    const { facts, detail } = rowParts(s);
    expect(facts.label).toBe('Edit');
    expect(facts.chip).toEqual({ text: 'menu.ts', title: 'C:\\repo\\src\\menu.ts', mono: true });
    expect(detail?.lines.filter((l) => l.t !== 'ctx')).toEqual([{ t: 'del', s: 'export const hero = "mint-chip";' }, { t: 'add', s: 'export const hero = "pistachio";' }, { t: 'add', s: 'const b = 2;' }]);
    const all = one([ev('change', 'Edit', { itemId: 'e2', detail: { phase: 'completed', name: 'Edit', arguments: { ...args, replace_all: true } } })]);
    expect(all.work?.edits?.[0]?.added).toBeUndefined();
    expect(all.work?.edits?.[0]?.lines.length).toBeGreaterThan(0);
  });

  it('a Write is "Write N lines" when its whole content is in the record, and plain "Write" when the record cut it', () => {
    const content = Array.from({ length: 204 }, (_, i) => `line ${i}`).join('\n') + '\n';
    const s = one([ev('change', 'Write', { itemId: 'w1', detail: { phase: 'completed', name: 'Write', arguments: { file_path: 'src/ChurnSchedule.tsx', content } } })]);
    expect(rowParts(s).facts.label).toBe('Write 204 lines');
    expect(runFiles([s])).toEqual([expect.objectContaining({ name: 'ChurnSchedule.tsx', added: 204 })]);
    expect(runFiles([s])[0]!.removed).toBeUndefined();
    const cut = one([ev('change', 'Write', { itemId: 'w2', detail: { phase: 'completed', name: 'Write', arguments: { file_path: 'big.ts', content: 'x'.repeat(8000) } } })]);
    expect(rowParts(cut).facts.label).toBe('Write');
    expect(runFiles([cut])[0]!.added).toBeUndefined();
    expect(runFiles([cut])[0]!.cut).toBe(true);
  });

  it('a Read is "Read" with its file in the chip, opening to the whole path and its range; an image file is "Read image"', () => {
    const s = one([ev('tool', 'Read', { itemId: 'r1', detail: { phase: 'completed', name: 'Read', arguments: { file_path: 'C:\\repo\\src\\a.ts', offset: 40, limit: 81 } } })]);
    const { facts, detail } = rowParts(s);
    expect(facts.label).toBe('Read');
    expect(detail?.lines).toEqual([{ t: 'ctx', s: 'C:\\repo\\src\\a.ts' }, { t: 'note', s: 'Lines 40 to 120' }]);
    const img = one([ev('tool', 'Read', { itemId: 'r2', detail: { phase: 'completed', name: 'Read', arguments: { file_path: 'flavor-chart.png' } } })]);
    expect(rowParts(img).facts.label).toBe('Read image');
    expect(rowParts(img).detail?.lines).toEqual([{ t: 'note', s: 'An image file' }]);
  });

  it('a search keeps its pattern in the chip; a failed call shows the danger state and opens to its recorded error', () => {
    const s = one([ev('tool', 'Grep', { itemId: 'g1', detail: { phase: 'completed', name: 'Grep', arguments: { pattern: 'TODO\\(', path: 'src' }, error: false } })]);
    expect(rowParts(s).facts).toMatchObject({ kind: 'search', label: 'Search', chip: { text: 'TODO\\(' } });
    expect(rowParts(s).detail?.lines).toEqual([{ t: 'ctx', s: 'path: src' }]);
    const bad = one([ev('tool', 'Exit code 1\nlint failed', { itemId: 'f1', detail: { phase: 'completed', name: 'Bash', arguments: { command: 'npm run lint' }, error: true } })]);
    expect(bad.failed).toBe(true);
    expect(rowParts(bad).detail?.lines.at(-1)).toEqual({ t: 'bad', s: 'lint failed' });
  });

  it('the app’s question tool keeps its words; another tool keeps its name and opens to its other arguments', () => {
    expect(rowParts(one([ev('tool', 'x', { itemId: 'q', detail: { phase: 'completed', name: 'mcp__agentic_os__show_question', arguments: { question: 'Which?' } } })])).facts).toMatchObject({ kind: 'question', label: 'Asked a question' });
    // (slice 3, 2026-12-01: the plan tool reads "Updated the plan", so another tool stands in here)
    const other = one([ev('tool', 'NotePad', { itemId: 'td', detail: { phase: 'proposed', name: 'NotePad', arguments: { todos: [{ content: 'a' }] } } })]);
    expect(rowParts(other).facts.label).toBe('NotePad');
    expect(rowParts(other).detail?.lines[0]?.s).toBe('todos: [{"content":"a"}]');
  });
});

describe('Codex (the whole item in detail)', () => {
  it('a command shows its command (Codex records no description), its output’s last lines and its exit code', () => {
    const item = { type: 'commandExecution', id: 'c1', command: 'npm test', cwd: 'C:\\repo', status: 'completed', exitCode: 0, aggregatedOutput: Array.from({ length: 9 }, (_, i) => `out ${i}`).join('\n') };
    const s = one([ev('tool', 'npm test', { itemId: 'c1', detail: { ...item, status: 'inProgress', exitCode: null, aggregatedOutput: null, phase: 'started', error: false } }), ev('tool', 'npm test', { itemId: 'c1', detail: { ...item, phase: 'completed', error: false } })]);
    const { facts, detail } = rowParts(s);
    expect(facts).toMatchObject({ kind: 'command', label: 'Run', chip: { text: 'npm test' } });
    expect(detail?.lines.slice(0, 1)).toEqual([{ t: 'out', s: 'out 3' }]);
    expect(detail?.lines.at(-1)).toEqual({ t: 'note', s: 'Exit code 0' });
    expect(detail?.more).toBe(3);
  });

  it('a command Codex reads as one read is drawn as the read it is', () => {
    const s = one([ev('tool', 'cat README.md', { itemId: 'c2', detail: { type: 'commandExecution', id: 'c2', command: 'cat README.md', status: 'completed', exitCode: 0, commandActions: [{ type: 'read', path: 'C:\\repo\\README.md' }], phase: 'completed', error: false } })]);
    expect(rowParts(s).facts).toMatchObject({ kind: 'read', label: 'Read', chip: { text: 'README.md' } });
  });

  it('a file change counts its unified diff, an added file’s lines and a deleted one, per file', () => {
    const changes = [
      { path: 'C:\\repo\\flavors.css', kind: { type: 'update', move_path: null }, diff: '@@ -1,3 +1,4 @@\n .scoop-card {\n-  gap: 14px;\n+  gap: 12px;\n+  container-type: inline-size;\n }' },
      { path: 'C:\\repo\\notes.md', kind: { type: 'add' }, diff: '+a\n+b' },
      { path: 'C:\\repo\\old.md', kind: { type: 'delete' }, diff: 'one\ntwo\nthree' },
    ];
    const s = one([ev('change', 'fileChange', { itemId: 'p1', detail: { type: 'fileChange', id: 'p1', status: 'completed', changes, phase: 'completed', error: false } })]);
    expect(runFiles([s]).map((f) => [f.name, f.added, f.removed])).toEqual([['flavors.css', 2, 1], ['notes.md', 2, 0], ['old.md', 0, 3]]);
    expect(rowParts(s).facts).toMatchObject({ kind: 'edit', label: 'Edit', chip: { text: '3 files' } });
    const added = one([ev('change', 'fileChange', { itemId: 'p2', detail: { type: 'fileChange', changes: [changes[1]], phase: 'completed', error: false } })]);
    expect(rowParts(added).facts.label).toBe('Write 2 lines');
    expect(unifiedLines('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file')).toEqual([{ t: 'del', s: 'a' }, { t: 'add', s: 'b' }]);
  });

  it('a reasoning item is a "Thinking" row while it runs and "Thought for N seconds" from its two recorded times, opening to its summary', () => {
    const live = steps([ev('tool', 'reasoning', { itemId: 'rs', observedAt: t(0), detail: { type: 'reasoning', id: 'rs', summary: [], content: [], phase: 'started', error: false } })]);
    expect(rowParts(live[0]!).facts.label).toBe('Thinking');
    const s = one([
      ev('tool', 'reasoning', { itemId: 'rs', observedAt: t(0), detail: { type: 'reasoning', id: 'rs', summary: [], content: [], phase: 'started', error: false } }),
      ev('tool', 'reasoning', { itemId: 'rs', observedAt: t(4), detail: { type: 'reasoning', id: 'rs', summary: ['**Planning the schedule**\n\nWeekend demand carries pistachio.'], content: [], phase: 'completed', error: false } }),
    ]);
    const { facts, detail } = rowParts(s);
    expect(facts).toMatchObject({ kind: 'think', label: 'Thought for 4 seconds', chip: { text: 'Planning the schedule', mono: false } });
    expect(detail?.md).toContain('Weekend demand carries pistachio.');
    expect(detail?.lines).toEqual([]);
    // only one end recorded: no length is said
    const once = one([ev('tool', 'reasoning', { itemId: 'r1', detail: { type: 'reasoning', summary: ['x'], phase: 'completed' } })]);
    expect(rowParts(once).facts.label).toBe('Thinking');
    expect(thoughtWords(400)).toBe('Thought for under a second');
    expect(thoughtWords(undefined)).toBeUndefined();
  });
});

describe('the other runtimes', () => {
  it('Local · Strata: the input of its started event, its ok and output on the completed one; an input cut to 400 characters gives no count', () => {
    const s = one([
      ev('change', 'edit_file', { itemId: 'l1', detail: { phase: 'started', tool: 'edit_file', input: { path: 'src/a.ts', old_text: 'a', new_text: 'b\nc' } } }),
      ev('change', 'edit_file', { itemId: 'l1', detail: { phase: 'completed', tool: 'edit_file', ok: true, path: 'src/a.ts', output: 'Edited src/a.ts' } }),
    ]);
    expect(s.arg).toBe('src/a.ts');
    expect(runFiles([s])).toEqual([expect.objectContaining({ name: 'a.ts', added: 2, removed: 1 })]);
    const cut = one([ev('change', 'write_file', { itemId: 'l2', detail: { phase: 'started', tool: 'write_file', input: { path: 'b.ts', content: `${'x'.repeat(400)}…` } } }), ev('change', 'write_file', { itemId: 'l2', detail: { phase: 'completed', tool: 'write_file', ok: true, output: 'ok' } })]);
    expect(runFiles([cut])[0]!.added).toBeUndefined();
    const failed = one([ev('tool', 'run_command', { itemId: 'l3', detail: { phase: 'started', tool: 'run_command', input: { command: 'npm test' } } }), ev('tool', 'run_command', { itemId: 'l3', detail: { phase: 'completed', tool: 'run_command', ok: false, exitCode: 1, output: 'boom' } })]);
    expect(failed.failed).toBe(true);
    expect(rowParts(failed).detail?.lines).toEqual([{ t: 'bad', s: 'boom' }, { t: 'bad', s: 'Exit code 1' }]);
  });

  it('Grok and Hermes (ACP): the title is its description, its kind and paths say the rest; a failed phase ends the call as failed', () => {
    const run = one([ev('tool', 'Run the unit tests', { itemId: 'a1', detail: { phase: 'started', tool: 'Run the unit tests', toolKind: 'execute' } }), ev('tool', 'Run the unit tests', { itemId: 'a1', detail: { phase: 'failed', tool: 'Run the unit tests', toolKind: 'execute' } })]);
    expect(run.done && run.failed).toBe(true);
    expect(rowParts(run).facts).toMatchObject({ kind: 'command', label: 'Run the unit tests' });
    const edit = one([ev('change', 'Edit menu.ts', { itemId: 'a2', detail: { phase: 'completed', tool: 'Edit menu.ts', toolKind: 'edit', paths: ['C:\\repo\\menu.ts'] } })]);
    expect(rowParts(edit).facts).toMatchObject({ kind: 'edit', label: 'Edit', chip: { text: 'menu.ts' } });
    expect(rowParts(edit).detail).toBeUndefined();
    // no counts recorded; one completed edit (slice 4: the counts' rule also says how many edits they sum)
    expect(runFiles([edit])).toEqual([{ path: 'C:\\repo\\menu.ts', name: 'menu.ts', lines: [], cut: false, event: expect.any(String), op: 'update', edits: 1 }]);
  });

  it('OpenCode: its kind and paths only, so a read row names its file and opens only to its whole path', () => {
    const s = one([ev('tool', 'OpenCode read activity', { itemId: 'tool-1', detail: { phase: 'completed', toolKind: 'read', paths: ['src/a.ts'] } })]);
    expect(rowParts(s).facts).toMatchObject({ kind: 'read', label: 'Read', chip: { text: 'a.ts' } });
    expect(rowParts(s).detail?.lines).toEqual([{ t: 'ctx', s: 'src/a.ts' }]);
    const bare = one([ev('tool', 'OpenCode read activity', { itemId: 'tool-2', detail: { phase: 'completed', toolKind: 'read', paths: ['a.ts'] } })]);
    expect(rowParts(bare).detail).toBeUndefined();
  });

  it('Gemini (agy): the tool’s name decides the kind; a tool_info parameter that names a file is read when present', () => {
    const plain = one([ev('tool', 'view_file', { itemId: 'step-1', detail: { phase: 'completed', tool: 'view_file', stepType: 'VIEW_FILE' } })]);
    expect(rowParts(plain).facts).toEqual({ kind: 'read', label: 'Read' });
    const named = one([ev('tool', 'view_file', { itemId: 'step-2', detail: { phase: 'completed', tool: 'view_file', info: { parameters: { AbsolutePath: 'C:\\repo\\a.ts' } } } })]);
    expect(rowParts(named).facts.chip?.text).toBe('a.ts');
  });
});

/**
 * Each runtime's events as its adapter writes them, in the shapes measured on 2026-12-01 (the adapters and their tests, and
 * the key names in the installed app's own record of managed conversations; every path, command and value here is a
 * stand-in). agy's shapes: the record of 14 Gemini conversations (read_file 143 steps, call_mcp_tool 138, run_command 22,
 * write_file 4, search_web 4); Grok's: 2 conversations; Strata's: 11.
 */
const agy = (step: string, tool: string, phase: 'started' | 'completed', info?: Record<string, unknown>, kind: ManagedEvent['kind'] = 'tool') =>
  ev(kind, tool, { itemId: step, detail: { phase, tool, stepType: 'tool', ...(info ? { info: { name: tool, ...info } } : {}) } });
const agyCall = (step: string, tool: string, parameters: Record<string, unknown>, output?: string, kind: ManagedEvent['kind'] = 'tool') =>
  [agy(step, tool, 'started', { parameters }, kind), agy(step, tool, 'completed', { parameters, ...(output !== undefined ? { output } : {}) }, kind)];

describe('Gemini (agy): tool_info, as the installed app recorded it', () => {
  it('a read names its file from Path, opens to the whole path, its lines and the size agy reported', () => {
    const s = one(agyCall('step-1', 'read_file', { Path: 'C:\\Users\\you\\vault\\00 - Start Here\\Home.md', StartLine: 1, EndLine: 120 }, '120 lines, 4210 bytes'));
    const { facts, detail } = rowParts(s);
    // the size agy reported is the row's quiet figure (2026-12-01), not repeated when the row opens
    expect(facts).toEqual({ kind: 'read', label: 'Read', chip: { text: 'Home.md', title: 'C:\\Users\\you\\vault\\00 - Start Here\\Home.md', mono: true }, meta: '120 lines, 4210 bytes' });
    expect(detail?.lines).toEqual([{ t: 'ctx', s: 'C:\\Users\\you\\vault\\00 - Start Here\\Home.md' }, { t: 'note', s: 'Lines 1 to 120' }]);
    // the step's argument is the file, so the running line and the chips under the run name it
    expect(s.arg).toBe('C:\\Users\\you\\vault\\00 - Start Here\\Home.md');
  });

  it('a command shows CommandLine in the chip and opens to its output without agy’s header, and its exit code; one that is not 0 fails', () => {
    const out = 'Command exited with code 0.\n\nCommand output:\n\n    Directory: C:\\vault\n\nMode   Name\n----   ----\nd----  03 - Projects';
    const s = one(agyCall('step-3', 'run_command', { CommandLine: "Get-ChildItem -Path 'C:\\vault' -Directory" }, out));
    const { facts, detail } = rowParts(s);
    expect(facts).toMatchObject({ kind: 'command', label: 'Run', chip: { text: "Get-ChildItem -Path 'C:\\vault' -Directory", mono: true } });
    expect(detail?.lines[0]).toEqual({ t: 'out', s: '    Directory: C:\\vault' });
    expect(detail?.lines.at(-1)).toEqual({ t: 'note', s: 'Exit code 0' });
    expect(s.failed).toBe(false);
    const bad = one(agyCall('step-4', 'run_command', { CommandLine: 'npm test' }, 'Command exited with code 1.\n\nCommand output:\nboom'));
    expect(bad.failed).toBe(true);
    expect(rowParts(bad).detail?.lines).toEqual([{ t: 'bad', s: 'boom' }, { t: 'bad', s: 'Exit code 1' }]);
  });

  it('an MCP call reads as its server and tool in words with its main argument, and opens to the arguments and the result', () => {
    const s = one(agyCall('step-5', 'call_mcp_tool', { ServerName: 'agentic_os_tools', ToolName: 'vault_search', Arguments: { query: 'decisions', limit: 5 } }, '{"results":[{"path":"04 - Decisions/Global Decisions.md"}]}'));
    const { facts, detail } = rowParts(s);
    expect(facts).toEqual({ kind: 'mcp', label: 'Notes · search notes', chip: { text: 'decisions', title: 'decisions', mono: true } });
    expect(detail?.lines).toEqual([{ t: 'ctx', s: 'limit: 5' }, { t: 'out', s: '{"results":[{"path":"04 - Decisions/Global Decisions.md"}]}' }]);
    const read = one(agyCall('step-6', 'call_mcp_tool', { ServerName: 'agentic_os_tools', ToolName: 'vault_read', Arguments: { path: '03 - Projects/Example.md' } }));
    expect(rowParts(read).facts).toMatchObject({ label: 'Notes · read note', chip: { text: 'Example.md', title: '03 - Projects/Example.md' } });
    const app = one(agyCall('step-7', 'call_mcp_tool', { ServerName: 'agentic_os_tools', ToolName: 'local_models_search', Arguments: { term: 'qwen' } }));
    expect(rowParts(app).facts).toMatchObject({ label: 'Lattice · local models search', chip: { text: 'qwen' } });
    // a call whose event named no server: still what it is, never the internal name
    expect(rowParts(one([agy('step-8', 'call_mcp_tool', 'started')])).facts.label).toBe('Used an MCP tool');
  });

  it('a write names its file from Path and gives a file chip with no counts (agy records no content)', () => {
    const s = one(agyCall('step-9', 'write_file', { Path: 'C:\\work\\notes.md' }, undefined, 'change'));
    expect(rowParts(s).facts).toMatchObject({ kind: 'edit', label: 'Write', chip: { text: 'notes.md' } });
    expect(runFiles([s])).toEqual([expect.objectContaining({ name: 'notes.md', op: 'write', edits: 1 })]);
    expect(runFiles([s])[0]!.added).toBeUndefined();
  });

  it('a web search keeps its query in the chip; an output agy’s adapter cut says so', () => {
    expect(rowParts(one(agyCall('step-10', 'search_web', { query: 'ACP tool call content' }))).facts).toMatchObject({ kind: 'search', label: 'Search', chip: { text: 'ACP tool call content' } });
    const cut = one([ev('tool', 'run_command', { itemId: 'step-11', detail: { phase: 'completed', tool: 'run_command', stepType: 'tool', outputCut: true, info: { name: 'run_command', parameters: { CommandLine: 'dir' }, output: 'Command exited with code 0.\n\nCommand output:\nx…' } } })]);
    expect(rowParts(cut).detail?.lines).toContainEqual({ t: 'note', s: 'The AI tool cut this output short, so its end wasn’t kept.' });
  });
});

describe('MCP calls on every runtime (mcpName, mcpCallOf)', () => {
  it('names the server as people know it and the tool in words, whatever form the runtime writes it in', () => {
    expect(mcpName('agentic_os_tools', 'vault_read').label).toBe('Notes · read note');
    expect(mcpName('agentic_os', 'issues_read').label).toBe('Lattice · issues read');
    expect(mcpName('node_repl', 'js').label).toBe('Node repl · js');
    expect(mcpName('github', 'createIssue').label).toBe('Github · create issue');
    expect(['mcp__agentic_os_tools__team_brief', 'team_brief (agentic_os_tools MCP Server)', 'agentic_os_tools.team_brief', 'agentic_os_tools/team_brief', 'agentic_os_team_brief'].map((n) => mcpCallOf(n)?.label)).toEqual(Array(5).fill('Lattice · team brief'));
    expect(mcpCallOf('agentic_git_status')?.label).toBe('Git · status');
    for (const n of ['Read', 'read_file', 'call_mcp_tool', 'agentic_os_tools', '']) expect(mcpCallOf(n)).toBeUndefined();
  });

  it('Claude Code: mcp__<server>__<tool> with its main argument in the chip and its result to open; the plan and question tools keep their words', () => {
    const s = one([ev('tool', '[{"key":"AOS-12"}]', { itemId: 'm1', detail: { phase: 'completed', name: 'mcp__agentic_os_tools__issues_read', arguments: { action: 'list', project: 'aos' }, error: false } })]);
    expect(rowParts(s).facts).toEqual({ kind: 'mcp', label: 'Lattice · issues read', chip: { text: 'list', title: 'list', mono: true } });
    expect(rowParts(s).detail?.lines).toEqual([{ t: 'ctx', s: 'project: aos' }, { t: 'out', s: '[{"key":"AOS-12"}]' }]);
    expect(rowParts(one([ev('tool', 'x', { itemId: 'q', detail: { phase: 'completed', name: 'mcp__agentic_os__show_question', arguments: { question: 'Which?' } } })])).facts.label).toBe('Asked a question');
  });

  it('Codex: an mcpToolCall item, a dynamic tool and the app’s own host tools read as theirs', () => {
    const mcp = one([ev('tool', 'js', { itemId: 'x1', detail: { type: 'mcpToolCall', id: 'x1', server: 'node_repl', tool: 'js', status: 'completed', arguments: { title: 'Count the files', code: 'fs.readdirSync(".").length' }, result: { content: [{ type: 'text', text: '42' }] }, error: false, phase: 'completed' } })]);
    expect(rowParts(mcp).facts).toMatchObject({ kind: 'mcp', label: 'Node repl · js', chip: { text: 'Count the files' } });
    expect(rowParts(mcp).detail?.lines).toEqual([{ t: 'ctx', s: 'code: fs.readdirSync(".").length' }, { t: 'out', s: '42' }]);
    const host = one([ev('tool', 'Lattice Aspect: vault_list', { itemId: 'h1', detail: { phase: 'started', tool: 'agentic_os_vault_list', arguments: { folder: '03 - Projects' } } }), ev('tool', 'Lattice Aspect: vault_list', { itemId: 'h1', detail: { phase: 'completed', tool: 'agentic_os_vault_list', error: false, arguments: { folder: '03 - Projects' }, output: '3 notes' } })]);
    expect(rowParts(host).facts).toMatchObject({ kind: 'mcp', label: 'Notes · list notes', chip: { text: '03 - Projects' } });
    expect(rowParts(host).detail?.lines).toEqual([{ t: 'out', s: '3 notes' }]);
    const git = one([ev('tool', 'agentic_git_status', { itemId: 'd1', detail: { type: 'dynamicToolCall', id: 'd1', tool: 'agentic_git_status', arguments: { paths: ['src'] }, contentItems: [{ type: 'inputText', text: 'clean' }], success: true, error: false, phase: 'completed' } })]);
    expect(rowParts(git).facts.label).toBe('Git · status');
    expect(rowParts(git).detail?.lines).toEqual([{ t: 'ctx', s: 'paths: ["src"]' }, { t: 'out', s: 'clean' }]);
  });

  it('Local · Strata: its mcpServer and mcpTool, and the app’s own tools under their bare names', () => {
    const repl = one([ev('tool', 'mcp__node_repl__js', { itemId: 'l1', detail: { phase: 'started', tool: 'mcp__node_repl__js', input: { title: 'List the files', code: 'ls()' } } }), ev('tool', 'mcp__node_repl__js', { itemId: 'l1', detail: { phase: 'completed', tool: 'mcp__node_repl__js', ok: true, mcpServer: 'node_repl', mcpTool: 'js', output: 'a.ts' } })]);
    expect(rowParts(repl).facts).toMatchObject({ kind: 'mcp', label: 'Node repl · js', chip: { text: 'List the files' } });
    const note = one([ev('tool', 'vault_read', { itemId: 'l2', detail: { phase: 'started', tool: 'vault_read', input: { path: '03 - Projects/Example.md', heading: 'State' } } }), ev('tool', 'vault_read', { itemId: 'l2', detail: { phase: 'completed', tool: 'vault_read', ok: true, output: '# Example' } })]);
    expect(rowParts(note).facts).toMatchObject({ kind: 'mcp', label: 'Notes · read note', chip: { text: 'Example.md' } });
    expect(rowParts(note).detail?.lines).toEqual([{ t: 'ctx', s: '03 - Projects/Example.md' }, { t: 'ctx', s: 'heading: State' }, { t: 'out', s: '# Example' }]);
  });
});

describe('Grok and Hermes (ACP): the title, kind and paths, and since 2026-12-01 the input, output and diffs', () => {
  it('Grok’s title is its tool’s name, not a description: a read by its paths, a grep by its pattern, a command by its input', () => {
    const read = one([ev('tool', 'read_file', { itemId: 'g1', detail: { phase: 'started', tool: 'read_file' } }), ev('tool', 'read_file', { itemId: 'g1', detail: { phase: 'completed', tool: 'read_file', toolKind: 'read', paths: ['C:\\work\\src\\a.ts'] } })]);
    expect(rowParts(read).facts).toEqual({ kind: 'read', label: 'Read', chip: { text: 'a.ts', title: 'C:\\work\\src\\a.ts', mono: true } });
    const grep = one([ev('tool', 'grep', { itemId: 'g2', detail: { phase: 'completed', tool: 'grep', toolKind: 'search', paths: ['C:\\work\\src'], rawInput: { pattern: 'TODO', path: 'C:\\work\\src' } } })]);
    expect(rowParts(grep).facts).toMatchObject({ kind: 'search', label: 'Search', chip: { text: 'TODO' } });
    const run = one([ev('tool', 'run_terminal_command', { itemId: 'g3', detail: { phase: 'completed', tool: 'run_terminal_command', rawInput: { command: 'npm test' }, output: '34 passed', exitCode: 0 } })]);
    expect(rowParts(run).facts).toMatchObject({ kind: 'command', label: 'Run', chip: { text: 'npm test' } });
    expect(rowParts(run).detail?.lines).toEqual([{ t: 'out', s: '34 passed' }, { t: 'note', s: 'Exit code 0' }]);
    // a tool this app has no kind for: its name in words, never snake_case
    expect(rowParts(one([ev('tool', 'search_tool', { itemId: 'g4', detail: { phase: 'completed', tool: 'search_tool' } })])).facts.label).toBe('Search tool');
  });

  it('Hermes’ sentence title is its label; a diff in its content gives the edit’s lines and counts; an MCP title reads as its tool', () => {
    const edit = one([ev('change', 'Edit README.md', { itemId: 'h1', detail: { phase: 'completed', tool: 'Edit README.md', toolKind: 'edit', paths: ['C:\\work\\README.md'], rawInput: { path: 'README.md' }, diffs: [{ path: 'C:\\work\\README.md', old: 'a\nb', new: 'a\nc\nd' }] } })]);
    expect(runFiles([edit])).toEqual([expect.objectContaining({ name: 'README.md', added: 2, removed: 1 })]);
    expect(rowParts(edit).detail?.lines.filter((l) => l.t !== 'ctx')).toEqual([{ t: 'del', s: 'b' }, { t: 'add', s: 'c' }, { t: 'add', s: 'd' }]);
    const cut = one([ev('change', 'Write big.md', { itemId: 'h2', detail: { phase: 'completed', tool: 'Write big.md', toolKind: 'edit', paths: ['big.md'], diffs: [{ path: 'big.md', new: 'x…', cut: true }] } })]);
    expect(runFiles([cut])[0]).toMatchObject({ cut: true });
    expect(runFiles([cut])[0]!.added).toBeUndefined();
    const tool = one([ev('tool', 'vault_search (agentic_os_tools MCP Server)', { itemId: 'h3', detail: { phase: 'completed', tool: 'vault_search (agentic_os_tools MCP Server)', toolKind: 'other', rawInput: { query: 'plans' }, output: '2 notes' } })]);
    expect(rowParts(tool).facts).toMatchObject({ kind: 'mcp', label: 'Notes · search notes', chip: { text: 'plans' } });
  });

  it('OpenCode keeps its kind and paths only: a call of no stated kind reads "Used a tool"', () => {
    expect(rowParts(one([ev('tool', 'OpenCode tool activity', { itemId: 'o1', detail: { phase: 'completed', toolKind: 'tool' } })])).facts).toEqual({ kind: 'other', label: 'Used a tool' });
  });
});

/**
 * The parity check (2026-12-01, after the owner’s Gemini turn read `Read`, `Read`, `call_mcp_tool`): every runtime's read, edit,
 * command and MCP call goes through the same row builder, and none may come back as a bare tool name when its record holds
 * a target, so no runtime can fall behind again without this failing. `target: false` marks what a runtime's record does
 * not hold (OpenCode withholds inputs by design; agy records no write content, which needs no chip beyond its file).
 */
describe('parity: no runtime’s row is a bare tool name when its record holds a target', () => {
  type Case = { runtime: string; kind: 'read' | 'edit' | 'command' | 'mcp'; events: ManagedEvent[]; target?: false };
  const cases: Case[] = [
    { runtime: 'claude', kind: 'read', events: [ev('tool', 'x', { itemId: 'c-r', detail: { phase: 'completed', name: 'Read', arguments: { file_path: 'C:\\w\\a.ts' }, error: false } })] },
    { runtime: 'claude', kind: 'edit', events: [ev('change', 'x', { itemId: 'c-e', detail: { phase: 'completed', name: 'Edit', arguments: { file_path: 'C:\\w\\a.ts', old_string: 'a', new_string: 'b' }, error: false } })] },
    { runtime: 'claude', kind: 'command', events: [ev('tool', 'ok', { itemId: 'c-c', detail: { phase: 'completed', name: 'Bash', arguments: { command: 'npm test' }, error: false } })] },
    { runtime: 'claude', kind: 'mcp', events: [ev('tool', 'ok', { itemId: 'c-m', detail: { phase: 'completed', name: 'mcp__agentic_os_tools__vault_read', arguments: { path: 'a.md' }, error: false } })] },
    { runtime: 'codex', kind: 'read', events: [ev('tool', 'cat a.ts', { itemId: 'x-r', detail: { type: 'commandExecution', command: 'cat a.ts', commandActions: [{ type: 'read', path: 'C:\\w\\a.ts' }], exitCode: 0, phase: 'completed', error: false } })] },
    { runtime: 'codex', kind: 'edit', events: [ev('change', 'fileChange', { itemId: 'x-e', detail: { type: 'fileChange', changes: [{ path: 'C:\\w\\a.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-a\n+b' }], phase: 'completed', error: false } })] },
    { runtime: 'codex', kind: 'command', events: [ev('tool', 'npm test', { itemId: 'x-c', detail: { type: 'commandExecution', command: 'npm test', aggregatedOutput: 'ok', exitCode: 0, phase: 'completed', error: false } })] },
    { runtime: 'codex', kind: 'mcp', events: [ev('tool', 'js', { itemId: 'x-m', detail: { type: 'mcpToolCall', server: 'node_repl', tool: 'js', arguments: { title: 'Count' }, phase: 'completed', error: false } })] },
    { runtime: 'strata', kind: 'read', events: [ev('tool', 'read_file', { itemId: 'l-r', detail: { phase: 'started', tool: 'read_file', input: { path: 'src/a.ts' } } }), ev('tool', 'read_file', { itemId: 'l-r', detail: { phase: 'completed', tool: 'read_file', ok: true, output: 'x' } })] },
    { runtime: 'strata', kind: 'edit', events: [ev('change', 'write_file', { itemId: 'l-e', detail: { phase: 'started', tool: 'write_file', input: { path: 'src/a.ts', content: 'x' } } }), ev('change', 'write_file', { itemId: 'l-e', detail: { phase: 'completed', tool: 'write_file', ok: true, path: 'src/a.ts', output: 'ok' } })] },
    { runtime: 'strata', kind: 'command', events: [ev('tool', 'run_command', { itemId: 'l-c', detail: { phase: 'started', tool: 'run_command', input: { command: 'npm test' } } }), ev('tool', 'run_command', { itemId: 'l-c', detail: { phase: 'completed', tool: 'run_command', ok: true, exitCode: 0, output: 'Exit code 0' } })] },
    { runtime: 'strata', kind: 'mcp', events: [ev('tool', 'vault_search', { itemId: 'l-m', detail: { phase: 'started', tool: 'vault_search', input: { query: 'plans' } } })] },
    { runtime: 'grok', kind: 'read', events: [ev('tool', 'read_file', { itemId: 'g-r', detail: { phase: 'completed', tool: 'read_file', toolKind: 'read', paths: ['C:\\w\\a.ts'] } })] },
    { runtime: 'grok', kind: 'edit', events: [ev('change', 'write', { itemId: 'g-e', detail: { phase: 'completed', tool: 'write', toolKind: 'edit', paths: ['C:\\w\\a.ts'] } })] },
    { runtime: 'grok', kind: 'command', events: [ev('tool', 'run_terminal_command', { itemId: 'g-c', detail: { phase: 'completed', tool: 'run_terminal_command', rawInput: { command: 'npm test' } } })] },
    { runtime: 'grok', kind: 'mcp', events: [ev('tool', 'mcp__agentic_os_tools__vault_search', { itemId: 'g-m', detail: { phase: 'completed', tool: 'mcp__agentic_os_tools__vault_search', toolKind: 'other', rawInput: { query: 'plans' } } })] },
    { runtime: 'hermes', kind: 'read', events: [ev('tool', 'Read a.ts', { itemId: 'h-r', detail: { phase: 'completed', tool: 'Read a.ts', toolKind: 'read', paths: ['C:\\w\\a.ts'], rawInput: { path: 'a.ts' } } })] },
    { runtime: 'hermes', kind: 'edit', events: [ev('change', 'Edit a.ts', { itemId: 'h-e', detail: { phase: 'completed', tool: 'Edit a.ts', toolKind: 'edit', paths: ['C:\\w\\a.ts'] } })] },
    { runtime: 'hermes', kind: 'command', events: [ev('tool', 'Run tests: npm test', { itemId: 'h-c', detail: { phase: 'completed', tool: 'Run tests: npm test', toolKind: 'execute', rawInput: { command: 'npm test', description: 'Run tests' } } })] },
    { runtime: 'hermes', kind: 'mcp', events: [ev('tool', 'vault_read (agentic_os_tools MCP Server)', { itemId: 'h-m', detail: { phase: 'completed', tool: 'vault_read (agentic_os_tools MCP Server)', toolKind: 'other', rawInput: { path: 'a.md' } } })] },
    { runtime: 'opencode', kind: 'read', events: [ev('tool', 'OpenCode read activity', { itemId: 'o-r', detail: { phase: 'completed', toolKind: 'read', paths: ['src/a.ts'] } })] },
    { runtime: 'opencode', kind: 'edit', events: [ev('change', 'OpenCode edit activity', { itemId: 'o-e', detail: { phase: 'completed', toolKind: 'edit', paths: ['src/a.ts'] } })] },
    { runtime: 'opencode', kind: 'command', target: false, events: [ev('tool', 'OpenCode execute activity', { itemId: 'o-c', detail: { phase: 'completed', toolKind: 'execute' } })] },
    { runtime: 'opencode', kind: 'mcp', target: false, events: [ev('tool', 'OpenCode tool activity', { itemId: 'o-m', detail: { phase: 'completed', toolKind: 'tool' } })] },
    { runtime: 'agy', kind: 'read', events: agyCall('a-r', 'read_file', { Path: 'C:\\w\\a.ts' }, '3 lines, 12 bytes') },
    { runtime: 'agy', kind: 'edit', events: agyCall('a-e', 'write_file', { Path: 'C:\\w\\a.ts' }, undefined, 'change') },
    { runtime: 'agy', kind: 'command', events: agyCall('a-c', 'run_command', { CommandLine: 'npm test' }, 'Command exited with code 0.\n\nCommand output:\nok') },
    { runtime: 'agy', kind: 'mcp', events: agyCall('a-m', 'call_mcp_tool', { ServerName: 'agentic_os_tools', ToolName: 'vault_read', Arguments: { path: 'a.md' } }, '# a') },
  ];
  it.each(cases)('$runtime $kind', ({ kind, events, target }) => {
    const s = one(events), { facts } = rowParts(s);
    expect(facts.kind).toBe(kind === 'mcp' && target === false ? 'other' : kind);
    // never a bare internal name: no snake_case tool name, no call_mcp_tool, no "OpenCode … activity"
    expect(facts.label).not.toMatch(/^[a-z]+(_[a-z]+)+$|call_mcp_tool|^OpenCode |^mcp__/);
    if (target === false) expect(facts.chip).toBeUndefined();
    else expect(facts.chip?.text).toBeTruthy();
  });
  it('covers every runtime the app runs, each with a read, an edit, a command and an MCP call', () => {
    const by = new Map<string, Set<string>>();
    for (const c of cases) by.set(c.runtime, (by.get(c.runtime) ?? new Set()).add(c.kind));
    expect([...by.keys()].sort()).toEqual(['agy', 'claude', 'codex', 'grok', 'hermes', 'opencode', 'strata']);
    for (const kinds of by.values()) expect([...kinds].sort()).toEqual(['command', 'edit', 'mcp', 'read']);
  });
});

describe('the run as one fold', () => {
  it('folds the agent’s notes between two runs of one turn into the first run, keeps its key, and leaves the reply after the last call outside', () => {
    const rows = managedRows([
      ev('user', 'Batch restock', { actionId: 'a1' }),
      ev('text', 'I will plan it.', { actionId: 'a1' }),
      ev('tool', 'Read', { actionId: 'a1', itemId: 't1', detail: { phase: 'completed', name: 'Read', arguments: { file_path: 'a.ts' } } }),
      ev('text', 'Now the edit.', { actionId: 'a1' }),
      ev('tool', 'Edit', { actionId: 'a1', itemId: 't2', detail: { phase: 'completed', name: 'Edit', arguments: { file_path: 'a.ts', old_string: 'a', new_string: 'b' } } }),
      ev('text', 'And a check.', { actionId: 'a1' }),
      ev('tool', 'Bash', { actionId: 'a1', itemId: 't3', detail: { phase: 'completed', name: 'Bash', arguments: { command: 'npm test' } } }),
      ev('text', 'Staged the edits.', { actionId: 'a1' }),
      ev('user', 'Thanks', { actionId: 'a2' }),
    ], true);
    const before = rows.find((r) => 'steps' in r)!.key;
    const folded = foldRuns(rows);
    expect(folded.map((r) => ('steps' in r ? `steps:${r.steps.length}` : `${r.kind}:${r.text}`))).toEqual(['user:Batch restock', 'text:I will plan it.', 'steps:3', 'text:Staged the edits.', 'user:Thanks']);
    const run = folded[2] as StepRun & { key: string };
    expect(run.key).toBe(before);
    expect(run.notes?.map((n) => [n.text, n.at])).toEqual([['Now the edit.', 1], ['And a check.', 2]]);
    expect(runWords(run)).toBe('3 tool calls, 2 messages');
  });

  it('does not fold across turns, components or the person’s messages, and says a lone tool call in the singular', () => {
    const rows = managedRows([
      ev('tool', 'Read', { actionId: 'a1', itemId: 't1', detail: { phase: 'completed', name: 'Read' } }),
      ev('text', 'Between turns.', { actionId: 'a2' }),
      ev('tool', 'Read', { actionId: 'a2', itemId: 't2', detail: { phase: 'completed', name: 'Read' } }),
    ], true);
    expect(foldRuns(rows).length).toBe(3);
    expect(runWords({ steps: [steps([ev('tool', 'Read', { itemId: 'x', detail: { phase: 'completed', name: 'Read' } })])[0]!] })).toBe('1 tool call');
  });

  it('sums a file’s counts across its calls only while every call recorded them, and leaves out failed calls', () => {
    const edit = (id: string, extra: Record<string, unknown> = {}) => ev('change', 'Edit', { itemId: id, detail: { phase: 'completed', name: 'Edit', arguments: { file_path: 'src/x.ts', old_string: 'a', new_string: 'b' }, ...extra } });
    expect(runFiles(steps([edit('1'), edit('2')])).map((f) => [f.added, f.removed])).toEqual([[2, 2]]);
    expect(runFiles(steps([edit('1'), edit('2', { error: true })])).map((f) => [f.added, f.removed])).toEqual([[1, 1]]);
    const write = ev('change', 'Write', { itemId: '3', detail: { phase: 'completed', name: 'Write', arguments: { file_path: 'src/x.ts', content: 'q\nr' } } });
    expect(runFiles(steps([edit('1'), write])).map((f) => [f.added, f.removed])).toEqual([[3, undefined]]);
  });

  it('diffs two texts line by line as the Changes view does', () => {
    expect(lineDiff('a\nb\nc', 'a\nx\nc')).toEqual([{ t: 'ctx', s: 'a' }, { t: 'del', s: 'b' }, { t: 'add', s: 'x' }, { t: 'ctx', s: 'c' }]);
    expect(lineDiff('', 'new')).toEqual([{ t: 'add', s: 'new' }]);
  });
});
