import { describe, expect, it } from 'vitest';
import { claudeFileParts, claudeRequestParts, REQUEST_PART_BUDGET, REQUEST_PART_CHANGES, REQUEST_PART_TEXT } from '../agents/managed/claude.js';
import { requestParts } from '../agents/managed/service.js';

/**
 * A command request's detail in its parts (2026-12-01, after the second real turn of the agent-work experience drew the
 * app's notes inside the command's block): the agent's own description, the command alone and the app's notes, each its own
 * line. Display only: the request's detail, decisions and binding are built as before (their own tests are unchanged).
 */
describe('a command request in its parts', () => {
  it('keeps the command alone, the description apart and the app\'s notes as lines of their own', () => {
    expect(claudeRequestParts('PowerShell', { command: 'node src/app.js', description: 'Run the greeter script with node' }, 'Ask when needed')).toEqual({
      about: 'Run the greeter script with node',
      command: 'node src/app.js',
      notes: ['Network for this agent is "Ask when needed".', 'Runs as you without an operating-system sandbox.'],
    });
  });
  it('keeps a multi-line command whole, line breaks and all, and names the network only when the request is about it', () => {
    const command = 'cd src\nnode app.js --name "Robin"\nnode app.js --check';
    expect(claudeRequestParts('Bash', { command })).toEqual({ command, notes: ['Runs as you without an operating-system sandbox.'] });
  });
  it('leaves out an empty description, and gives no parts for a tool that is not a shell', () => {
    expect(claudeRequestParts('Bash', { command: 'ls', description: '  ' })).not.toHaveProperty('about');
    expect(claudeRequestParts('WebFetch', { url: 'https://example.com' })).toBeUndefined();
    expect(claudeRequestParts('Read', { file_path: 'a.js' })).toBeUndefined();
    expect(claudeRequestParts('Edit', {})).toBeUndefined();
  });
  it('is kept by the service with the same text rules as the detail, and at most 12 notes', () => {
    const kept = requestParts({ about: 'Run it', command: 'node a.js\nnode b.js', notes: Array.from({ length: 20 }, (_, i) => `note ${i}`) });
    expect(kept.about).toBe('Run it');
    expect(kept.command).toBe('node a.js\nnode b.js');
    expect(kept.notes).toHaveLength(12);
    expect(requestParts({})).toEqual({});
  });
});

/**
 * A file tool's request in its parts (2026-12-01, after the third real turn drew "Allow Edit?" over its arguments as raw
 * JSON): the file's whole path and the change as old and new text, a Write's content, a NotebookEdit's new source with what
 * it does to the cell. Display only, as a command's parts are.
 */
describe('a file request in its parts', () => {
  const file = 'C:\\Temp\\aos-bui-trial3\\proj\\src\\app.js';
  it('an Edit: the path, the old and new text, and replace_all only when set (the third real turn’s own arguments)', () => {
    expect(claudeRequestParts('Edit', { file_path: file, old_string: "const name = 'World';", new_string: "const name = 'Lattice';", replace_all: false })).toEqual({ file, changes: [{ old: "const name = 'World';", new: "const name = 'Lattice';" }] });
    expect(claudeRequestParts('Edit', { file_path: file, old_string: 'a', new_string: 'b', replace_all: true })).toEqual({ file, changes: [{ old: 'a', new: 'b', all: true }] });
  });
  it('a MultiEdit: each change in order, at most 12, cut set when more were made', () => {
    const edits = Array.from({ length: 14 }, (_, i) => ({ old_string: `old ${i}`, new_string: `new ${i}`, ...(i === 1 ? { replace_all: true } : {}) }));
    const p = claudeRequestParts('MultiEdit', { file_path: file, edits })!;
    expect(p.changes).toHaveLength(REQUEST_PART_CHANGES);
    expect(p.changes![0]).toEqual({ old: 'old 0', new: 'new 0' });
    expect(p.changes![1]).toEqual({ old: 'old 1', new: 'new 1', all: true });
    expect(p.cut).toBe(true);
    expect(claudeRequestParts('MultiEdit', { file_path: file, edits: edits.slice(0, 2) })).not.toHaveProperty('cut');
  });
  it('a Write: the path and its content; a NotebookEdit: its new source and what it does to the cell', () => {
    expect(claudeRequestParts('Write', { file_path: file, content: 'line 1\nline 2\n' })).toEqual({ file, content: 'line 1\nline 2\n' });
    expect(claudeRequestParts('NotebookEdit', { notebook_path: 'C:\\nb\\a.ipynb', cell_id: 'c3', new_source: 'print(1)' })).toEqual({ file: 'C:\\nb\\a.ipynb', content: 'print(1)', notes: ['Replaces the source of cell c3.'] });
    expect(claudeRequestParts('NotebookEdit', { notebook_path: 'a.ipynb', cell_id: 'c3', new_source: '# Title', cell_type: 'markdown', edit_mode: 'insert' })).toEqual({ file: 'a.ipynb', content: '# Title', notes: ['Inserts a new markdown cell after cell c3.'] });
    expect(claudeRequestParts('NotebookEdit', { notebook_path: 'a.ipynb', cell_id: 'c3', new_source: '', edit_mode: 'delete' })).toEqual({ file: 'a.ipynb', notes: ['Deletes cell c3.'] });
  });
  it('is bounded: each text to REQUEST_PART_TEXT, all together to REQUEST_PART_BUDGET, and says when it cut', () => {
    const long = 'x'.repeat(REQUEST_PART_TEXT + 500);
    const p = claudeFileParts('Edit', { file_path: file, old_string: long, new_string: long })!;
    expect(p.changes![0]!.old).toHaveLength(REQUEST_PART_TEXT);
    expect(p.changes![0]!.new).toHaveLength(REQUEST_PART_BUDGET - REQUEST_PART_TEXT);
    expect(p.cut).toBe(true);
    const w = claudeFileParts('Write', { file_path: file, content: long })!;
    expect(w.content).toHaveLength(REQUEST_PART_TEXT);
    expect(w.cut).toBe(true);
    expect(claudeFileParts('Write', { file_path: file, content: 'short' })).not.toHaveProperty('cut');
  });
  it('leaves the arguments exactly as they were, so what the decision is bound to does not change', () => {
    const args = { file_path: file, old_string: "const name = 'World';", new_string: "const name = 'Lattice';", replace_all: false };
    const before = JSON.stringify(args);
    claudeRequestParts('Edit', args);
    expect(JSON.stringify(args)).toBe(before);
  });
  it('is kept by the service with the detail’s text rules: at most 12 changes, cut kept or set', () => {
    expect(requestParts({ file, changes: [{ old: 'a', new: 'b', all: true }] })).toEqual({ file, changes: [{ old: 'a', new: 'b', all: true }] });
    expect(requestParts({ file, content: 'x', cut: true })).toEqual({ file, content: 'x', cut: true });
    const many = requestParts({ file, changes: Array.from({ length: 13 }, () => ({ old: 'a', new: 'b' })) });
    expect(many.changes).toHaveLength(12);
    expect(many.cut).toBe(true);
    expect(requestParts({ file, content: 'y'.repeat(9000) })).toMatchObject({ cut: true });
  });
});
