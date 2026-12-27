import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TurnEvidence, fileCall, unifiedOf, type ProjectDiff } from '../agents/managed/project-evidence.js';
import { hostGitRead } from '../agents/managed/git-broker.js';
import { AcpUpdates, acpRequestParts, outputFiles } from '../agents/managed/acp-turn.js';
import { agyStoredOutcomes, agyToolEvent, readableWords } from '../agents/managed/antigravity.js';
import { codexQuiet } from '../agents/managed/codex.js';
import { discoverMcp } from '../agents/managed/mcp-servers.js';
import { loadSqlite } from '../agents/codex-index.js';
import type { RuntimeSink } from '../agents/managed/contract.js';
import type { ManagedEvent, RepositoryEvidence } from '../../shared/unified.js';
import { git } from './activity-fixture.js';
import { tmpDir } from './helpers.js';

/**
 * What the service and the adapters do with the records one real turn on each runtime made (2026-12-01, a trial of 44690ed5;
 * client/src/agents/__tests__/real-turns-2026-12-01.json holds the events, paths made generic): the project's lines for an
 * edit whose record holds none, one rule for every runtime (project-evidence.ts); Hermes' patch naming its files; Grok's and
 * Hermes' request cards in their parts; agy's denied steps from its own store; Codex's streamed output left out; the MCP
 * note naming the runtime. Real Git on a disposable repository; no runtime is started.
 */
const real = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'agents', '__tests__', 'real-turns-2026-12-01.json'), 'utf8')) as { runtimes: Record<string, { events: ManagedEvent[] }> };
const REAL_ROOT = 'C:\\Users\\you\\greeter';
type Emitted = { itemId?: string; sourceId?: string; detail?: { projectDiffs?: ProjectDiff[]; tookEffect?: boolean } };

/** The greeter project the trial used, committed: README.md and src/app.js as they were before each turn. */
function greeter(): { root: string; before: RepositoryEvidence } {
  const root = fs.realpathSync.native(tmpDir('aos-evidence-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'README.md'), '# Tiny greeter\nA tiny greeter that prints a greeting.\nRun it with node src/app.js.\n');
  fs.writeFileSync(path.join(root, 'src', 'app.js'), "const name = 'World';\nconst greeting = `Hello, ${name}`;\nconsole.log(greeting);\n");
  git(root, 'init', '-q'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'greeter');
  return { root, before: { observedAt: '2026-12-01T21:35:00Z', root, head: git(root, 'rev-parse', 'HEAD'), dirty: 0, files: [] } };
}
/** One real event of a runtime, its paths pointed at this test's copy of the project. */
const at = (rt: string, root: string, pick: (e: ManagedEvent) => boolean): ManagedEvent => {
  const e = real.runtimes[rt]!.events.find(pick);
  if (!e) throw new Error(`no such ${rt} event`);
  return JSON.parse(JSON.stringify(e).split(REAL_ROOT.replace(/\\/g, '\\\\')).join(root.replace(/\\/g, '\\\\')).split(REAL_ROOT.replace(/\\/g, '/')).join(root.replace(/\\/g, '/'))) as ManagedEvent;
};
const turn = (root: string, before?: RepositoryEvidence) => {
  const out: Emitted[] = [];
  const ev = new TurnEvidence({ cwd: root, ...(before ? { before: () => before } : {}), git: hostGitRead(process.env), emit: (e) => out.push(e as Emitted) });
  return { ev, out };
};

describe('the project\'s lines for an edit whose record holds none (project-evidence.ts)', () => {
  it('Gemini\'s edit_file (Path only): compared with HEAD for a file clean when the turn began', async () => {
    const { root, before } = greeter(), { ev, out } = turn(root, before);
    const started = at('gemini', root, (e) => e.itemId === 'step-9' && (e.detail as { phase?: string }).phase === 'started');
    const completed = at('gemini', root, (e) => e.itemId === 'step-9' && (e.detail as { phase?: string }).phase === 'completed');
    ev.observe(started);
    fs.writeFileSync(path.join(root, 'src', 'app.js'), "const name = 'Lattice';\nconst greeting = `Hello, ${name}`;\nconsole.log(greeting);\n");
    ev.observe(completed);
    await ev.settle();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ itemId: 'step-9', sourceId: 'step-9:project-evidence', detail: { projectDiffs: [{ path: path.join(root, 'src', 'app.js'), base: 'head', added: 1, removed: 1 }] } });
    expect(out[0]!.detail!.projectDiffs![0]!.diff).toBe("@@ -1,3 +1,3 @@\n-const name = 'World';\n+const name = 'Lattice';\n const greeting = `Hello, ${name}`;\n console.log(greeting);\n");
  });

  it('Hermes\' patch (files named in its output): each file compared with the text the turn\'s reads saw', async () => {
    const { root, before } = greeter(), { ev, out } = turn(root, before);
    ev.observe(at('local', root, (e) => e.itemId === 'call_oYrXe1fQvmvZdKsrco9tLB0f' && (e.detail as { phase?: string }).phase === 'completed'));
    ev.observe(at('local', root, (e) => e.itemId === 'call_wyvn21QqpCk0MgfHQF4xtDg7' && (e.detail as { phase?: string }).phase === 'completed'));
    fs.writeFileSync(path.join(root, 'README.md'), '# Tiny greeter\nA tiny greeter that prints a greeting.\nRun it with node src/app.js.\nThe greeting now says Hello, Lattice.\n');
    fs.writeFileSync(path.join(root, 'src', 'app.js'), "const name = 'Lattice';\nconst greeting = `Hello, ${name}`;\nconsole.log(greeting);\n");
    // the adapter names the files its output names (acp-turn.ts outputFiles), so the event the service sees carries them
    const patch = at('local', root, (e) => e.itemId === 'call_Wb9WHMZgGxNTpF9N1cTgOipx' && (e.detail as { phase?: string }).phase === 'completed');
    const files = outputFiles((patch.detail as { output: string }).output);
    expect(files.map((f) => path.basename(f))).toEqual(['app.js', 'README.md']);
    ev.observe({ ...patch, detail: { ...(patch.detail as object), paths: files } });
    await ev.settle();
    expect(out[0]!.detail!.projectDiffs!.map((d) => [path.basename(d.path), d.base, d.added, d.removed])).toEqual([['app.js', 'seen', 1, 1], ['README.md', 'seen', 1, 0]]);
  });

  it('a record that holds the change (Grok\'s diffs, Codex\'s file change) gets nothing from the project', async () => {
    const { root, before } = greeter(), { ev, out } = turn(root, before);
    const grok = at('grok', root, (e) => e.kind === 'change');
    expect(fileCall(grok)).toMatchObject({ edit: true, lines: true });
    expect(fileCall(at('codex', root, (e) => e.kind === 'change'))).toMatchObject({ edit: true, lines: true });
    fs.writeFileSync(path.join(root, 'README.md'), 'changed\n');
    ev.observe(grok);
    await ev.settle();
    expect(out).toEqual([]);
  });

  it('a file with changes from before the turn: the text as the step began, else no lines (unseen); a new file is all added', async () => {
    const { root, before } = greeter();
    fs.writeFileSync(path.join(root, 'README.md'), 'dirty before the turn\n');
    const dirty: RepositoryEvidence = { ...before, dirty: 1, files: [{ path: 'README.md', status: ' M', hash: 'x' }] };
    const edit = (item: string, phase: string, p: string) => ({ kind: 'tool', text: 'edit_file', itemId: item, detail: { phase, tool: 'edit_file', stepType: 'tool', info: { name: 'edit_file', parameters: { Path: p } } } }) as ManagedEvent;
    const { ev, out } = turn(root, dirty);
    ev.observe(edit('s1', 'started', path.join(root, 'README.md')));
    fs.writeFileSync(path.join(root, 'README.md'), 'dirty before the turn\nand one line more\n');
    ev.observe(edit('s1', 'completed', path.join(root, 'README.md')));
    fs.writeFileSync(path.join(root, 'notes.md'), 'a\nb\n');
    ev.observe(edit('s2', 'completed', path.join(root, 'notes.md')));
    await ev.settle();
    const byItem = Object.fromEntries(out.map((o) => [o.itemId, o.detail!.projectDiffs![0]!]));
    expect(byItem.s1).toMatchObject({ base: 'step-start', added: 1, removed: 0 });
    expect(byItem.s2).toMatchObject({ base: 'new', added: 2, removed: 0 });
    // no started event and no read: the earlier text cannot be told, and nothing is invented
    const again = turn(root, dirty);
    fs.writeFileSync(path.join(root, 'README.md'), 'changed again\n');
    again.ev.observe(edit('s3', 'completed', path.join(root, 'README.md')));
    await again.ev.settle();
    expect(again.out[0]!.detail!.projectDiffs![0]).toEqual({ path: path.join(root, 'README.md'), base: 'unseen' });
  });

  it('reads nothing outside the agent\'s folder, through a link out of it, or of a secret\'s file', async () => {
    const { root, before } = greeter(), outside = fs.realpathSync.native(tmpDir('aos-evidence-out-'));
    fs.writeFileSync(path.join(outside, 'x.txt'), 'x\n');
    fs.writeFileSync(path.join(root, '.env'), 'TOKEN=1\n');
    let linked = false;
    try { fs.symlinkSync(outside, path.join(root, 'out'), 'junction'); linked = true; } catch { /* no links here */ }
    const { ev, out } = turn(root, before);
    const edit = (item: string, p: string) => ({ kind: 'change', text: 'edit', itemId: item, detail: { phase: 'completed', tool: 'edit', toolKind: 'edit', paths: [p] } }) as ManagedEvent;
    ev.observe(edit('o1', path.join(outside, 'x.txt')));
    if (linked) ev.observe(edit('o2', path.join(root, 'out', 'x.txt')));
    ev.observe(edit('o3', path.join(root, '.env')));
    await ev.settle();
    expect(out).toEqual([]);
  });

  it('an edit that only ever started is looked at once more when the turn ends, and recorded when it took effect', async () => {
    const { root, before } = greeter(), { ev, out } = turn(root, before);
    ev.observe({ kind: 'change', text: 'edit', itemId: 'e1', detail: { phase: 'started', tool: 'edit', toolKind: 'edit', paths: [path.join(root, 'README.md')] } } as ManagedEvent);
    ev.observe({ kind: 'change', text: 'edit', itemId: 'e2', detail: { phase: 'started', tool: 'edit', toolKind: 'edit', paths: [path.join(root, 'src', 'app.js')] } } as ManagedEvent);
    fs.appendFileSync(path.join(root, 'README.md'), 'one more\n');
    await ev.settle();
    expect(out.map((o) => [o.itemId, o.detail!.tookEffect, o.sourceId])).toEqual([['e1', true, 'e1:project-evidence:end']]);
  });

  it('keeps a recorded diff to its bound, its counts whole', () => {
    const before = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n'), after = Array.from({ length: 400 }, (_, i) => `LINE ${i}`).join('\n');
    const u = unifiedOf(before, after, 2000);
    expect(u.cut).toBe(true);
    expect(u.diff.length).toBeLessThanOrEqual(2000);
    expect([u.added, u.removed]).toEqual([400, 400]);
  });
});

describe('Hermes\' patch and the ACP request cards', () => {
  const sink = () => { const events: Array<{ kind: string; itemId?: string; detail?: Record<string, unknown> }> = []; return { events, sink: { event: (e: { kind: string; itemId?: string; detail?: Record<string, unknown> }) => events.push(e), messageCompleted: () => undefined } as unknown as RuntimeSink }; };
  it('keeps the warning when Hermes resends its answer, and does not deduplicate other providers or ordinary repetitions', () => {
    const reply = 'The edit is complete.', warning = '\n\n⚠️ File-mutation verifier: 1 file edit(s) FAILED this turn.';
    for (const [label, next, expected] of [['Hermes', reply + warning, warning], ['Grok', reply + warning, reply + warning], ['Hermes', reply, reply]] as const) {
      const s = sink(), updates = new AcpUpdates(s.sink, () => 'turn', label);
      for (const text of [reply, next]) updates.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      expect(s.events).toMatchObject([{ kind: 'text', text: reply }, { kind: 'text', text: expected }]);
    }
  });
  it('a patch that names its files only in its output carries them as its paths', () => {
    const s = sink(), u = new AcpUpdates(s.sink, () => 't1', 'Hermes');
    u.update({ sessionUpdate: 'tool_call', toolCallId: 'call_W', title: 'patch', kind: 'edit', status: 'pending', content: [{ type: 'content', content: { type: 'text', text: 'Preparing patch edit for patch input. Approval prompt shows the diff.' } }] });
    u.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_W', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '✅ patch completed for `file`\nFiles: `C:\\Users\\you\\greeter\\src\\app.js`, `C:\\Users\\you\\greeter\\README.md`' } }] });
    const done = s.events.find((e) => e.detail?.phase === 'completed')!;
    expect(done).toMatchObject({ kind: 'change', itemId: 'call_W', detail: { toolKind: 'edit', paths: ['C:\\Users\\you\\greeter\\src\\app.js', 'C:\\Users\\you\\greeter\\README.md'] } });
  });
  it('Grok\'s command and edit requests show the command, its description and the change', () => {
    expect(acpRequestParts({ title: 'Execute `node src/app.js`', kind: 'execute', rawInput: { command: 'node src/app.js', description: 'Run the greeter script' } }, 'execute', 'Run a command in C:\\p. Grok runs as you on Windows: an approved command is not confined.'))
      .toEqual({ about: 'Run the greeter script', command: 'node src/app.js', notes: ['Run a command in C:\\p. Grok runs as you on Windows: an approved command is not confined.'] });
    expect(acpRequestParts({ title: 'Edit `C:\\Users\\you\\greeter\\src\\app.js`', kind: 'edit', rawInput: { file_path: 'C:\\Users\\you\\greeter\\src\\app.js', old_string: "const name = 'World';", new_string: "const name = 'Lattice';" } }, 'edit'))
      .toEqual({ file: 'C:\\Users\\you\\greeter\\src\\app.js', changes: [{ old: "const name = 'World';", new: "const name = 'Lattice';" }] });
  });
  it('Hermes\' edit request: its diff content when it carries one, else the files its title names', () => {
    const title = 'Approve edit: C:\\Users\\you\\greeter\\src\\app.js, C:\\Users\\you\\greeter\\README.md';
    expect(acpRequestParts({ title, kind: 'edit' }, 'edit')).toEqual({ file: 'C:\\Users\\you\\greeter\\src\\app.js', notes: ['Its request names the files but not the change.', 'Also changes C:\\Users\\you\\greeter\\README.md.'] });
    expect(acpRequestParts({ title, kind: 'edit', content: [{ type: 'diff', path: 'C:\\Users\\you\\greeter\\src\\app.js', oldText: 'a\n', newText: 'b\n' }] }, 'edit'))
      .toEqual({ file: 'C:\\Users\\you\\greeter\\src\\app.js', changes: [{ old: 'a\n', new: 'b\n' }], notes: ['Also changes C:\\Users\\you\\greeter\\README.md.'] });
    expect(acpRequestParts({ title: 'Read a file', kind: 'read' }, 'read')).toBeUndefined();
  });
  it('Hermes\' edit request whose diff block holds patch text (the second round): the patch whole, its first file, no "Also changes"', () => {
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'agents', '__tests__', 'real-turns-2026-12-01.json'), 'utf8')) as { round2: { hermesRequest: { title: string; detail: string; parts: { content: string; file: string } } } };
    const r = fixture.round2.hermesRequest;
    // the tool call as Hermes sent it (the recorded parts held its diff block's path and new text as they came)
    const parts = acpRequestParts({ title: r.title.replace(/^Hermes: /, ''), kind: 'edit', content: [{ type: 'diff', path: r.parts.file, newText: r.parts.content }] }, 'edit', r.detail);
    expect(parts).toEqual({ file: 'C:\\Users\\you\\greeter\\src\\app.js', content: r.parts.content, notes: [r.detail] });
  });
});

describe('agy\'s denied steps, from its stream and its own store', () => {
  it('a step that ends without DONE is failed, its state kept; edit_file is a change', () => {
    expect(agyToolEvent({ tool_name: 'run_command', step_index: 5, state: 'ERROR', tool_info: { name: 'run_command', parameters: { CommandLine: 'rg x' } } }, 't')).toMatchObject({ sourceId: 'step-5:failed', detail: { phase: 'failed', error: true, state: 'ERROR' } });
    expect(agyToolEvent({ tool_name: 'run_command', step_index: 5, state: 'RUNNING' }, 't')).toMatchObject({ detail: { phase: 'started' } });
    expect(agyToolEvent({ tool_name: 'edit_file', step_index: 9, state: 'DONE' }, 't')).toMatchObject({ kind: 'change', detail: { phase: 'completed' } });
  });
  it('reads how its store says the steps ended: status 7 with its error\'s words, 3 as done', () => {
    const sqlite = loadSqlite();
    if (!sqlite) return;
    const root = fs.realpathSync.native(tmpDir('aos-agy-store-')), conversations = path.join(root, 'conversations');
    fs.mkdirSync(conversations);
    const file = path.join(conversations, '26306ebb-c3f9-4b69-93ae-59a8f75f5df5.db');
    const db = new sqlite.DatabaseSync(file);
    db.exec('CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`error_details` blob, PRIMARY KEY (`idx`))');
    // the error_details blob as agy 1.5.21 wrote it: the message twice, each behind a protobuf field tag and length
    const words = 'permission check failed for unsandboxed "rg -n \\"greeting\\" C:\\\\Users\\\\you\\\\greeter": Permission denied for unsandboxed(rg -n "greeting" C:\\Users\\you\\greeter). Matches user-configured deny rule.';
    const field = (tag: number, text: string) => { const b = Buffer.from(text, 'utf8'); return Buffer.concat([Buffer.from([tag, (b.length & 0x7f) | 0x80, b.length >> 7]), b]); };
    const insert = db.prepare('INSERT INTO steps (idx, step_type, status, error_details) VALUES (?, 132, ?, ?)');
    insert.run(5, 7, Buffer.concat([field(0x0a, words), field(0x12, words)]));
    insert.run(9, 3, null);
    insert.run(11, 7, null);
    db.close();
    expect(readableWords(Buffer.concat([field(0x0a, words), field(0x12, words)]))).toBe(words);
    const found = agyStoredOutcomes(file, root, [5, 9, 11, 12]);
    expect(found.get(5)).toEqual({ failed: true, status: 7, reason: words });
    expect(found.get(9)).toEqual({ done: true });
    expect(found.has(11)).toBe(false);
    expect(agyStoredOutcomes(path.join(tmpDir('aos-agy-elsewhere-'), 'x.db'), root, [5]).size).toBe(0);
  });
});

describe('Codex\'s streamed output and the MCP note', () => {
  it('a command\'s streamed output is left out quietly', () => {
    expect(codexQuiet('item/commandExecution/outputDelta')).toBe(true);
    expect(codexQuiet('item/fileChange/outputDelta')).toBe(true);
    expect(codexQuiet('thread/compacted')).toBe(false);
  });
  it('a server that cannot be handed names the runtime being configured', () => {
    // (the trial's OpenCode panel said of node_repl "… so it is not handed to Hermes.")
    const dir = tmpDir('aos-mcp-runtime-'), codex = path.join(dir, 'config.toml');
    fs.writeFileSync(codex, '[mcp_servers.node_repl]\ncommand = "node"\nenabled_tools = ["js"]\n');
    const sources = { claude: path.join(dir, 'none.json'), codex, antigravity: path.join(dir, 'none-mcp.json') };
    for (const [provider, name] of [['opencode', 'OpenCode'], ['grok', 'Grok'], ['local', 'Hermes']] as const) {
      const row = discoverMcp(provider, sources).find((s) => s.name === 'node_repl');
      expect(row?.reason).toMatch(new RegExp(`\\(${name} would run it differently from Codex\\), so it is not handed to ${name}\\.$`));
    }
  });
});
