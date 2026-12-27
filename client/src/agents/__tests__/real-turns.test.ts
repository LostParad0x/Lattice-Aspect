import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ManagedEvent, PendingRequest } from '@shared/unified';
import { parsePatchText } from '@shared/patch-text';
import { fileFace, patchFaces, requestTitle } from '../components/request-model';
import { RequestDetail } from '../components/RequestFace';
import { managedRows, rowParts, runningPhrase, stepOf, type Step, type StepRun } from '../steps';
import { innerCommand, runFiles } from '../work';
const runMissing = (steps: ReadonlyArray<{ done: boolean }>) => steps.filter((s) => !s.done).length;
import { sideInit, sidePointer, sideStep, transcriptSources } from '../../panels/side-work';
import real from './real-turns-2026-12-01.json';

/**
 * The rows one real turn on each runtime draws (2026-12-01, a trial of 44690ed5 on a disposable greeter project: read
 * README.md and src/app.js, search for "greeting", change the name, add a line to the README, run the app). The events are
 * the turns' own, trimmed and with generic paths (real-turns-2026-12-01.json). Every runtime is read by the one reader table
 * (work.ts READERS) into the same rows Claude's turns draw: sentence rows with a chip, what opens, the files, the sources.
 */
type Runtime = keyof typeof real.runtimes;
const events = (rt: Runtime) => real.runtimes[rt].events as unknown as ManagedEvent[];
const stepsOf = (list: ManagedEvent[]): Step[] => managedRows(list, true).flatMap((r) => ('steps' in r ? (r as StepRun).steps : []));
const rows = (rt: Runtime) => stepsOf(events(rt)).map((s) => ({ s, ...rowParts(s) }));
const said = (r: { facts: { label: string; chip?: { text: string }; meta?: string } }) => [r.facts.label, r.facts.chip?.text, r.facts.meta].filter(Boolean).join(' | ');
const opened = (r: { detail?: { lines: Array<{ s: string }> } }) => r.detail?.lines.map((l) => l.s) ?? [];
const ROOT = 'C:\\Users\\you\\greeter';

describe('Codex (a real turn: two PowerShell commands and one file change)', () => {
  it('shows the inner command, never the powershell.exe wrapper with its doubled backslashes', () => {
    const cmds = rows('codex').filter((r) => r.facts.kind === 'command');
    expect(cmds).toHaveLength(2);
    for (const c of cmds) { expect(c.facts.chip?.text).not.toMatch(/powershell\.exe|\\\\/); expect(c.facts.label).toBe('Run'); }
    expect(cmds[0]!.facts.chip?.text).toMatch(/^Get-ChildItem -Force; git status --short; Get-Content README\.md/);
    expect(cmds[1]!.facts.chip?.text).toMatch(/^node src\/app\.js; Write-Output/);
    expect(opened(cmds[1]!)).toContain('Exit code 0');
  });
  it('takes the wrapper off a command whose record names no inner one', () => {
    expect(innerCommand('"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -NoProfile -Command "node src/app.js; rg -n \\"greeting\\" ."')).toBe('node src/app.js; rg -n "greeting" .');
    expect(innerCommand('/bin/bash -lc \'npm test\'')).toBe('npm test');
    expect(innerCommand('npm test')).toBe('npm test');
  });
  it('draws its file change with both files counted as git counted them', () => {
    expect(runFiles(stepsOf(events('codex'))).map((f) => [f.name, f.added, f.removed])).toEqual([['README.md', 1, 0], ['app.js', 1, 1]]);
    expect(runMissing(stepsOf(events('codex')))).toBe(0);
  });
  it('recorded its streamed output as diagnostics, which the adapter now leaves out (codex.ts codexQuiet)', () => {
    expect(real.runtimes.codex.unmappedDiagnostics.filter((t) => t.endsWith('item/commandExecution/outputDelta')).length).toBe(13);
  });
});

describe('Gemini through agy (a real turn: its commands denied, its edits recorded with their Path only)', () => {
  it('reads name their file and say the size agy recorded', () => {
    const reads = rows('gemini').filter((r) => r.facts.kind === 'read');
    expect(reads.map(said)).toEqual(['Read | README.md | 3 lines, 86 bytes', 'Read | app.js | 3 lines, 83 bytes']);
  });
  it('the three denied commands, which agy\'s stream only started, keep no result and claim none', () => {
    const cmds = rows('gemini').filter((r) => r.facts.kind === 'command');
    expect(cmds).toHaveLength(3);
    for (const c of cmds) { expect(c.s.done).toBe(false); expect(opened(c).join('\n')).not.toMatch(/recorded no result/); }
    expect(runMissing(stepsOf(events('gemini')))).toBe(3);
  });
  it('a denial agy\'s store holds (antigravity.ts agyStoredOutcomes) makes the row failed with its words', () => {
    const list = [...events('gemini'), { seq: 999, id: 'x', kind: 'tool', text: 'run_command', itemId: 'step-5', actionId: 'A1', sessionId: 'S1', generation: 'G1', observedAt: '2026-12-01T21:35:34Z', detail: { phase: 'failed', tool: 'run_command', stepType: 'tool', error: true, storeStatus: 7, reason: 'permission check failed for unsandboxed "rg -n \\"greeting\\" C:\\\\Users\\\\you\\\\greeter": Permission denied for unsandboxed(rg -n "greeting" C:\\Users\\you\\greeter). Matches user-configured deny rule.', fromStore: true } } as ManagedEvent];
    const s = stepsOf(list).find((x) => x.id === 'step-5')!;
    expect(s.failed).toBe(true);
    expect(opened(rowParts(s)).join('\n')).toMatch(/Matches user-configured deny rule\./);
    expect(runMissing(stepsOf(list))).toBe(2);
  });
  it('its edits name their files; with the project\'s lines (the service\'s evidence) they open to the diff and count', () => {
    const before = rows('gemini').filter((r) => r.facts.kind === 'edit');
    expect(before.map(said)).toEqual(['Edit | app.js', 'Edit | README.md']);
    expect(runFiles(stepsOf(events('gemini'))).map((f) => [f.name, f.added, f.removed])).toEqual([['app.js', undefined, undefined], ['README.md', undefined, undefined]]);
    const list = [...events('gemini'), evidence('step-9', `${ROOT}\\src\\app.js`, '@@ -1,3 +1,3 @@\n-const name = \'World\';\n+const name = \'Lattice\';\n const greeting = `Hello, ${name}`;\n console.log(greeting);\n', 1, 1)];
    const s = stepsOf(list).find((x) => x.id === 'step-9')!;
    const r = rowParts(s);
    expect(opened(r).slice(0, 2)).toEqual(['const name = \'World\';', 'const name = \'Lattice\';']);
    expect(opened(r).at(-1)).toBe('Read from the project after this step and compared with its last commit; agy’s record holds no lines.');
    expect(runFiles(stepsOf(list)).map((f) => [f.name, f.added, f.removed])).toEqual([['app.js', 1, 1], ['README.md', undefined, undefined]]);
  });
  it('its sources come from the same reader as its rows: two files read, two changed', () => {
    const src = transcriptSources(stepsOf(events('gemini')), ROOT);
    expect(src.map((x) => [x.label, x.dir, x.reads, x.edits, x.changed])).toEqual([['README.md', '', 1, 1, true], ['app.js', 'src', 1, 1, true]]);
  });
});

describe('Grok (a real turn: reads, a search, two edits, a command)', () => {
  it('reads count their lines and open to the text the record holds, its line numbers taken off', () => {
    const reads = rows('grok').filter((r) => r.facts.kind === 'read');
    expect(reads.map(said)).toEqual(['Read | README.md | 3 lines', 'Read | app.js | 3 lines']);
    expect(opened(reads[0]!)).toEqual(['C:\\Users\\you\\greeter\\README.md', '# Tiny greeter', 'A tiny greeter that prints a greeting.', 'Run it with node src/app.js.']);
  });
  it('the search shows its pattern, where it looked and what it found, never its own keys', () => {
    const r = rows('grok').find((x) => x.facts.kind === 'search')!;
    expect(said(r)).toBe('Search | greeting | Found 3 matches');
    expect(opened(r)).toEqual(['In C:\\Users\\you\\greeter']);
    expect(JSON.stringify(r)).not.toMatch(/variant|-i:|multiline/);
  });
  it('the command reads as its own description, as Claude\'s Bash does, and opens to its output and exit code', () => {
    const r = rows('grok').find((x) => x.facts.kind === 'command')!;
    expect(said(r)).toBe('Run the greeter script | node src/app.js');
    expect(opened(r)).toEqual(['Hello, Lattice', 'Exit code 0']);
  });
  it('while an edit runs the fold line says the reader\'s words, never the tool\'s bare name', () => {
    const started = events('grok').find((e) => (e.detail as { tool?: string } | undefined)?.tool === 'search_replace')!;
    expect(runningPhrase(stepOf(started))).toBe('Editing app.js');
  });
  it('both edits draw their diff; nothing is without a result', () => {
    expect(runFiles(stepsOf(events('grok'))).map((f) => [f.name, f.added, f.removed])).toEqual([['app.js', 1, 1], ['README.md', 1, 0]]);
    expect(runMissing(stepsOf(events('grok')))).toBe(0);
  });
});

describe('Local · Hermes (a real turn: Hermes\' own titles, a patch that names its files only in its output)', () => {
  it('reads every row in the reader\'s words: Read, Search, Skill, Run with the whole command, List, Edit', () => {
    expect(rows('local').map(said)).toEqual([
      'Read | README.md | 3 lines',
      'Read | app.js | 3 lines',
      'Search | \\bgreeting\\b | 6 matches',
      'Skill | test-driven-development',
      'Run | git status --short && git branch --show-current && git diff -- README.md src/app.js && git diff --cached -- README.md src/app.js',
      'List | greeter | Found 31 files; showing 20',
      'Run | node -e "const assert = require(\'node:assert/strict\'); const {execFileSync} = require(\'node:child_process\'); assert.equal(execFileSync(process.execPath, [\'src/app.js\'], {encoding: \'utf8\'}), \'Hello, Lattice\\n\');"',
      'Edit | 2 files',
      'Run | node src/app.js && node -e "const assert = require(\'node:assert/strict\'); const {execFileSync} = require(\'node:child_process\'); assert.equal(execFileSync(process.execPath, [\'src/app.js\'], {encoding: \'utf8\'}), \'Hello, Lattice\\n\');" && git diff --check && git status --short',
    ]);
  });
  it('its approval\'s bookkeeping ("edit-approval-1", titled "tool") is not drawn', () => {
    expect(stepsOf(events('local')).map((s) => s.id)).not.toContain('edit-approval-1');
  });
  it('a command opens to its output and exit code taken out of Hermes\' "terminal result" text', () => {
    const cmds = rows('local').filter((r) => r.facts.kind === 'command');
    expect(opened(cmds[0]!)).toEqual(['master', 'Exit code 0']);
    expect(cmds[1]!.s.failed).toBe(true);
    expect(opened(cmds[1]!).at(-1)).toBe('Exit code 1');
    expect(opened(cmds[1]!)).toContain('The AI tool cut this output short, so its end wasn’t kept.');
    expect(opened(cmds[2]!)).toEqual(['Hello, Lattice', ' M README.md', ' M src/app.js', 'Exit code 0']);
  });
  it('the search opens to the matches it recorded; the file search to the files', () => {
    const search = rows('local').find((r) => r.facts.kind === 'search')!;
    expect(opened(search).slice(0, 3)).toEqual(['In C:/Users/you/greeter', 'C:/Users/you/greeter\\src\\app.js', '  1: const name = \'World\';']);
    const list = rows('local').find((r) => r.facts.kind === 'list')!;
    expect(opened(list)).toContain('Files matching *');
  });
  it('its patch names both files, so they are chips, work-view rows and sources; the project\'s lines count them', () => {
    expect(runFiles(stepsOf(events('local'))).map((f) => f.name)).toEqual(['app.js', 'README.md']);
    const src = transcriptSources(stepsOf(events('local')), 'C:/Users/you/greeter');
    expect(src.map((x) => [x.label, x.reads, x.edits]).sort()).toEqual([['README.md', 1, 1], ['app.js', 1, 1]]);
    const patch = stepsOf(events('local')).find((s) => s.name === 'patch')!;
    const list = [...events('local'), evidence(patch.id, `${ROOT}\\README.md`, '@@ -1,3 +1,4 @@\n # Tiny greeter\n A tiny greeter that prints a greeting.\n Run it with node src/app.js.\n+The greeting now says Hello, Lattice.\n', 1, 0, 'seen')];
    expect(runFiles(stepsOf(list)).map((f) => [f.name, f.added, f.removed])).toEqual([['app.js', undefined, undefined], ['README.md', 1, 0]]);
  });
});

/** The service's evidence for a call, as project-evidence.ts records it (its own tests hold the shape). */
function evidence(itemId: string, path: string, diff: string, added: number, removed: number, base = 'head'): ManagedEvent {
  return { seq: 9000, id: `ev-${itemId}`, kind: 'change', text: 'Lines read from the project', itemId, actionId: 'A1', sessionId: 'S1', generation: 'G1', observedAt: '2026-12-01T21:36:00Z', detail: { phase: 'completed', projectEvidence: true, projectDiffs: [{ path, base, diff, added, removed }] } } as ManagedEvent;
}

describe('the second round (a trial of 3bed5e45)', () => {
  const r2 = real.round2;
  const hermes = r2.hermesRequest as unknown as PendingRequest;
  it('Hermes\' approval with patch text draws each file as a file request, never the raw text', () => {
    const p = patchFaces(hermes.parts, hermes.scope)!;
    expect(p.faces.map((f) => [f.name, f.folder, f.lines.map((l) => `${l.t}:${l.s}`)])).toEqual([
      ['app.js', 'src', ['del:const name = \'World\';', 'add:const name = \'Lattice\';']],
      ['README.md', '', ['ctx:Run it with node src/app.js.', 'add:The greeting changed to "Hello, Lattice".']],
    ]);
    // the patch shows every file, so "Also changes …" goes; the app's own line stays
    expect(p.notes).toEqual(['Change files in C:\\Users\\you\\greeter. Hermes runs as you: an approved command or edit is not confined.']);
    expect(fileFace(hermes.parts, hermes.scope)).toBeUndefined();
    const html = renderToStaticMarkup(createElement(RequestDetail, { r: hermes }));
    expect(html).not.toContain('*** Begin Patch');
    expect([...html.matchAll(/<p class="rq-file"[^>]*><span class="rq-file-name">([^<]*)<\/span>(?:<span class="rq-file-dir">([^<]*)<\/span>)?/g)].map((m) => [m[1], m[2]])).toEqual([['app.js', 'src'], ['README.md', undefined]]);
  });
  it('its title reads as a short sentence with the files named relative to the project', () => {
    expect(requestTitle(hermes.title, hermes.scope)).toBe('Hermes: Approve edit: src\\app.js and README.md');
    expect(requestTitle('Grok: Edit `C:\\Users\\you\\greeter\\src\\app.js`', 'C:\\Users\\you\\greeter')).toBe('Grok: Edit `src\\app.js`');
    expect(requestTitle('Allow Edit?', 'C:\\Users\\you\\greeter')).toBe('Allow Edit?');
  });
  it('reads every operation of the patch format (Hermes\' patch_parser.py, Codex\'s apply_patch), and nothing else', () => {
    expect(parsePatchText('*** Begin Patch\n*** Add File: notes.md\n+a\n+b\n*** Delete File: old.md\n*** Move File: a.ts -> b.ts\n*** Update File: c.ts\n*** Move to: d.ts\n@@ hint @@\n x\n-y\n+z\n\\ No newline at end of file\n*** End Patch'))
      .toEqual([{ path: 'notes.md', op: 'add', lines: [{ t: 'add', s: 'a' }, { t: 'add', s: 'b' }] }, { path: 'old.md', op: 'delete', lines: [] }, { path: 'a.ts', op: 'move', to: 'b.ts', lines: [] }, { path: 'c.ts', op: 'move', to: 'd.ts', lines: [{ t: 'ctx', s: 'x' }, { t: 'del', s: 'y' }, { t: 'add', s: 'z' }] }]);
    expect(parsePatchText('just text')).toBeUndefined();
    expect(parsePatchText('*** Begin Patch\n*** Update File: a.ts\n*** End Patch')).toBeUndefined();
  });
  it('a Codex apply_patch call whose input is patch text draws its files with their counts', () => {
    const s = stepsOf([{ seq: 1, id: 'p1', kind: 'tool', text: 'apply_patch', itemId: 'ap1', sessionId: 'S', generation: 'G', observedAt: '2026-12-01T10:00:00Z', detail: { phase: 'completed', name: 'apply_patch', arguments: { input: hermes.parts!.content } } } as ManagedEvent]);
    expect(runFiles(s).map((f) => [f.name, f.added, f.removed])).toEqual([['app.js', 1, 1], ['README.md', 1, 0]]);
  });
  it('Gemini\'s edits draw the project\'s lines and counts, and its sources come from the same reader', () => {
    const steps = stepsOf(r2.gemini.events as unknown as ManagedEvent[]);
    expect(runFiles(steps).map((f) => [f.name, f.added, f.removed])).toEqual([['app.js', 1, 1], ['README.md', 1, 0]]);
    expect(transcriptSources(steps, ROOT).map((x) => [x.label, x.reads, x.edits])).toEqual([['README.md', 1, 1], ['app.js', 1, 1]]);
    // the files were already reported by agy's own edit events, before the evidence: what opens the work view counts them
    const before = (r2.gemini.events as unknown as ManagedEvent[]).filter((e) => !(e.detail as { projectEvidence?: boolean } | undefined)?.projectEvidence);
    expect(runFiles(stepsOf(before)).map((f) => f.name)).toEqual(['app.js', 'README.md']);
  });
  it('sources that came while the panel was too narrow for the side panel keep the turn\'s pointer for when it widens', () => {
    const narrow = sideStep(sideInit(0), { type: 'reading', now: { sources: 0 }, planSteps: 0, stored: undefined, wide: false, typing: false, at: 1 });
    const later = sideStep(narrow, { type: 'reading', now: { sources: 2 }, planSteps: 0, stored: undefined, wide: false, typing: false, at: 2 });
    expect(sidePointer(later, false)).toBeUndefined();
    expect(sidePointer(later, true)?.label).toBe('Sources in the side panel · 2 files');
  });
});
