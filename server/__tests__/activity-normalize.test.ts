import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { claude, codex } from './activity-fixture.js';
import { mergeEvent, parseClaude, parseCodex, parseCodexDaemon, patchFiles, codexExit, commandTarget, SessionState, type Observation, type ParseContext } from '../activity/normalize.js';
import { canonicalPath, projectRoots, validatePath, resetPathMemos, fileTarget } from '../activity/paths.js';
import { activityLine, nodeTone, opLabel, statusWord, toneOf, turnSpan, type ActivityEvent } from '../../shared/activity.js';
import type { Project } from '../../shared/types.js';

/**
 * The evidence rules, record by record: what each Claude and Codex record may and may not be taken to mean. Pure
 * functions over made-up records in the shapes this machine's providers write.
 */

const SID = '0f0e0d0c-1111-4222-8333-444455556666';
const KEY = `claude:${SID}`;
const CID = '01a00001-1111-7222-8333-000000000001';
const CKEY = `codex:${CID}`;

let root = '';
let proj = '';
let roots: ReturnType<typeof projectRoots>;
const T0 = Date.parse('2026-10-07T18:00:00Z');

const ctxFor = (provider: 'claude' | 'codex', source: ParseContext['source'] = 'transcript'): ParseContext => ({ provider, sessionId: provider === 'claude' ? SID : CID, sessionKey: provider === 'claude' ? KEY : CKEY, roots, source, now: new Date(T0 + 60_000).toISOString() });

/** Fold a run of records into events the way the service does. */
function fold(provider: 'claude' | 'codex', recs: unknown[], opts: { st?: SessionState; events?: Map<string, ActivityEvent>; source?: ParseContext['source'] } = {}) {
  const st = opts.st ?? new SessionState();
  const events = opts.events ?? new Map<string, ActivityEvent>();
  const ctx = ctxFor(provider, opts.source);
  let offset = 0;
  for (const r of recs) {
    const obs: Observation[] = provider === 'claude' ? parseClaude(r, opts.source === 'transcript' || !opts.source ? offset : undefined, ctx, st) : parseCodex(r, offset, ctx, st);
    for (const o of obs) {
      const next = mergeEvent(events.get(o.id), o, ctx.now);
      if (next) events.set(o.id, next);
    }
    offset += JSON.stringify(r).length + 1;
  }
  return { events, st, list: [...events.values()] };
}

beforeAll(() => {
  resetPathMemos();
  root = tmpDir('aos-act-norm-');
  proj = path.join(root, 'proj');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'src', 'routes.ts'), 'export {}\n');
  const p: Project = { id: 'proj_a', name: 'A', kind: 'code', description: '', rootPath: proj, tags: [], archived: false, createdAt: '', updatedAt: '' };
  roots = projectRoots([p], null);
});

describe('activity: reads', () => {
  it('a read attempt and a successful read are distinguished (requirement 1)', () => {
    const file = path.join(proj, 'src', 'routes.ts');
    const attempt = fold('claude', [claude.call('toolu_r1', 'Read', { file_path: file }, T0, proj)]);
    const ev = attempt.list[0]!;
    expect(ev.category).toBe('read');
    expect(ev.status).toBe('requested');
    expect(ev.coverage).toBe('call-only');
    expect(activityLine(ev)).toBe('Reading routes.ts');
    expect(statusWord(ev)).toBe('requested, no result yet');

    const done = fold('claude', [claude.result('toolu_r1', 'export {}', T0 + 100, proj, { tur: { type: 'text', file: { filePath: file, numLines: 1, startLine: 1, totalLines: 1 } } })], { st: attempt.st, events: attempt.events });
    const read = done.list[0]!;
    expect(read.status).toBe('succeeded');
    expect(read.coverage).toBe('complete');
    expect(read.rev).toBe(2);
    expect(activityLine(read)).toBe('Read routes.ts');
    expect(read.target.projectId).toBe('proj_a');
    expect(read.target.path).toBe(canonicalPath(file));

    const missing = fold('claude', [claude.call('toolu_r2', 'Read', { file_path: path.join(proj, 'nope.ts') }, T0, proj), claude.result('toolu_r2', '<tool_use_error>File does not exist.</tool_use_error>', T0 + 5, proj, { isError: true })]);
    expect(missing.list[0]!.status).toBe('failed');
    expect(activityLine(missing.list[0]!)).toBe('Read of nope.ts failed');
    expect(toneOf(missing.list[0]!)).toBe('failed');
  });

  it('a search records its scope and a count, never its hits as reads', () => {
    const r = fold('claude', [claude.call('toolu_g', 'Grep', { pattern: 'TODO', path: proj }, T0, proj), claude.result('toolu_g', 'src/routes.ts\nsrc/other.ts', T0 + 5, proj, { tur: { mode: 'files_with_matches', numFiles: 2, filenames: ['src/routes.ts', 'src/other.ts'] } })]);
    expect(r.list).toHaveLength(1);
    const s = r.list[0]!;
    expect(s.category).toBe('search');
    expect(s.target.kind).toBe('directory');
    expect(s.target.matches).toBe(2);
    expect(r.list.some((e) => e.category === 'read')).toBe(false);
  });
});

describe('activity: edits', () => {
  const file = () => path.join(proj, 'src', 'routes.ts');

  it('an edit request is pending, not a write; the provider confirming it makes it applied', () => {
    const asked = fold('claude', [claude.call('toolu_e1', 'Edit', { file_path: file(), old_string: 'a', new_string: 'b' }, T0, proj)]);
    const e = asked.list[0]!;
    expect(e.change).toEqual({ proposed: true, applied: 'pending', kind: 'update' });
    expect(toneOf(e)).toBe('edit-pending');
    expect(activityLine(e)).toBe('Editing routes.ts');
    const applied = fold('claude', [claude.result('toolu_e1', 'The file was updated.', T0 + 5, proj, { tur: { filePath: file(), oldString: 'a', newString: 'b', structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }], userModified: false } })], { st: asked.st, events: asked.events });
    expect(applied.list[0]!.change?.applied).toBe('confirmed');
    expect(toneOf(applied.list[0]!)).toBe('edit-applied');
    expect(activityLine(applied.list[0]!)).toBe('Edited routes.ts');
  });

  it('a failed edit is never shown as a successful modification (requirement 2)', () => {
    const r = fold('claude', [claude.call('toolu_e2', 'Edit', { file_path: file(), old_string: 'zzz', new_string: 'y' }, T0, proj), claude.result('toolu_e2', '<tool_use_error>String to replace not found in file.</tool_use_error>', T0 + 5, proj, { isError: true })]);
    const e = r.list[0]!;
    expect(e.status).toBe('failed');
    expect(e.change?.applied).toBe('failed');
    expect(toneOf(e)).toBe('failed');
    expect(activityLine(e)).toBe('Edit of routes.ts failed');
    expect(nodeTone([e])).toBe('failed');
    // a later, older re-read of the call cannot reopen or upgrade it
    const again = fold('claude', [claude.call('toolu_e2', 'Edit', { file_path: file(), old_string: 'zzz', new_string: 'y' }, T0, proj)], { st: r.st, events: r.events });
    expect(again.list[0]!.status).toBe('failed');
    expect(again.list[0]!.change?.applied).toBe('failed');
  });

  it('a declined edit says declined, and is not applied', () => {
    const r = fold('claude', [claude.call('toolu_e3', 'Write', { file_path: file(), content: 'x' }, T0, proj), claude.result('toolu_e3', "The user doesn't want to proceed with this tool use. The tool use was rejected.", T0 + 5, proj, { isError: true })]);
    expect(r.list[0]!.status).toBe('declined');
    expect(r.list[0]!.change?.applied).toBe('declined');
    expect(activityLine(r.list[0]!)).toBe('Edit of routes.ts declined');
  });

  it('an unapplied Codex patch is never labelled applied (requirement 3)', () => {
    const patch = '*** Begin Patch\n*** Update File: src/routes.ts\n@@\n-a\n+b\n*** End Patch';
    const pending = fold('codex', [codex.meta(CID, proj, T0), codex.context(proj, T0), codex.applyPatch('call_p1', patch, T0 + 1)]);
    const e = pending.list.find((x) => x.category === 'edit')!;
    expect(e.change?.applied).toBe('pending');
    expect(e.target.path).toBe(canonicalPath(file()));
    // an output that does not say it worked leaves it unknown, never applied
    const unclear = fold('codex', [codex.output('call_p1', 'Exit code: 0\nWall time: 0 seconds\nOutput:\n', T0 + 2, true)], { st: pending.st, events: pending.events });
    expect(unclear.list.find((x) => x.category === 'edit')!.change?.applied).toBe('unknown');
    // Codex's own change record says it failed
    const failed = fold('codex', [codex.meta(CID, proj, T0), codex.context(proj, T0), codex.applyPatch('call_p2', patch, T0 + 1), codex.fileChange('call_p2', { [file()]: { type: 'update', unified_diff: '@@\n-a\n+b' } }, 'failed', T0 + 2)]);
    const f = failed.list.find((x) => x.category === 'edit')!;
    expect(failed.list.filter((x) => x.category === 'edit')).toHaveLength(1); // the call and the change record are one event
    expect(f.change?.applied).toBe('failed');
    expect(f.status).toBe('failed');
    // and when it completes, it is applied (the provider's word)
    const ok = fold('codex', [codex.meta(CID, proj, T0), codex.context(proj, T0), codex.applyPatch('call_p3', patch, T0 + 1), codex.fileChange('call_p3', { [file()]: { type: 'update', unified_diff: '@@\n-a\n+b' } }, 'completed', T0 + 2)]);
    expect(ok.list.find((x) => x.category === 'edit')!.change?.applied).toBe('confirmed');
  });

  it("line counts come only from the provider's record of an applied change", () => {
    const asked = fold('claude', [claude.call('toolu_l1', 'Edit', { file_path: file(), old_string: 'a\nb', new_string: 'c' }, T0, proj)]);
    expect(asked.list[0]!.change?.lines).toBeUndefined();
    const done = fold('claude', [claude.result('toolu_l1', 'The file was updated.', T0 + 5, proj, { tur: { filePath: file(), oldString: 'a\nb', newString: 'c', structuredPatch: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 2, lines: [' x', '-a', '-b', '+c'] }] } })], { st: asked.st, events: asked.events });
    expect(done.list[0]!.change?.lines).toEqual({ add: 1, del: 2 });
    const created = fold('claude', [claude.call('toolu_l2', 'Write', { file_path: file(), content: 'one\ntwo\nthree\n' }, T0, proj), claude.result('toolu_l2', 'File created successfully', T0 + 5, proj, { tur: { type: 'create', filePath: file(), content: 'one\ntwo\nthree\n' } })]);
    expect(created.list[0]!.change).toMatchObject({ applied: 'confirmed', kind: 'add', lines: { add: 3, del: 0 } });
    const failed = fold('claude', [claude.call('toolu_l3', 'Edit', { file_path: file(), old_string: 'q', new_string: 'r' }, T0, proj), claude.result('toolu_l3', '<tool_use_error>String to replace not found in file.</tool_use_error>', T0 + 5, proj, { isError: true })]);
    expect(failed.list[0]!.change?.lines).toBeUndefined();
    const patch = '*** Begin Patch\n*** Update File: src/routes.ts\n@@\n-a\n+b\n+c\n*** End Patch';
    const cx = fold('codex', [codex.meta(CID, proj, T0), codex.context(proj, T0), codex.applyPatch('call_l4', patch, T0 + 1), codex.fileChange('call_l4', { [file()]: { type: 'update', unified_diff: '--- a/src/routes.ts\n+++ b/src/routes.ts\n@@ -1 +1,2 @@\n-a\n+b\n+c' } }, 'completed', T0 + 2)]);
    expect(cx.list.find((x) => x.category === 'edit')!.change?.lines).toEqual({ add: 2, del: 1 });
    const cxFailed = fold('codex', [codex.meta(CID, proj, T0), codex.context(proj, T0), codex.applyPatch('call_l5', patch, T0 + 1), codex.fileChange('call_l5', { [file()]: { type: 'update', unified_diff: '@@\n-a\n+b' } }, 'failed', T0 + 2)]);
    expect(cxFailed.list.find((x) => x.category === 'edit')!.change?.lines).toBeUndefined();
  });

  it('patch headers name every file, moves included', () => {
    expect(patchFiles('*** Begin Patch\n*** Add File: a.ts\n+x\n*** Update File: b.ts\n*** Move to: c.ts\n*** Delete File: d.ts\n*** End Patch')).toEqual([
      { path: 'a.ts', kind: 'add' },
      { path: 'b.ts', kind: 'move', moveTo: 'c.ts' },
      { path: 'd.ts', kind: 'delete' },
    ]);
  });
});

describe('activity: commands and turns', () => {
  it('exit codes, background and interruption are kept apart', () => {
    const r = fold('claude', [
      claude.call('toolu_c1', 'Bash', { command: 'npm test' }, T0, proj),
      claude.result('toolu_c1', 'Exit code 1\n1 failing', T0 + 5, proj, { isError: true, tur: { stdout: '1 failing', stderr: '', interrupted: false } }),
      claude.call('toolu_c2', 'Bash', { command: 'npm run dev', run_in_background: true }, T0 + 6, proj),
      claude.result('toolu_c2', 'Command running in background with ID: b1', T0 + 7, proj, { tur: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }),
      claude.call('toolu_c3', 'Bash', { command: 'git status' }, T0 + 8, proj),
      claude.result('toolu_c3', 'clean', T0 + 9, proj, { tur: { stdout: 'clean', stderr: '', interrupted: false } }),
    ]);
    const by = (id: string) => r.events.get(`${KEY}:${id}`)!;
    expect(by('toolu_c1').status).toBe('failed');
    expect(by('toolu_c1').exitCode).toBe(1);
    expect(activityLine(by('toolu_c1'))).toBe('Ran npm test (exit 1)');
    expect(by('toolu_c2').status).toBe('background');
    expect(by('toolu_c3').status).toBe('succeeded');
    expect(statusWord(by('toolu_c3'))).toBe('ended without error');
  });

  it('a leading cd names the folder (said so), and secrets in a command are redacted', () => {
    const t = commandTarget(`cd "${proj}" && curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789" https://x.invalid`, root, roots);
    expect(t.cwd).toBe(canonicalPath(proj));
    expect(t.cwdFrom).toBe('command');
    expect(t.projectId).toBe('proj_a');
    expect(t.command).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    expect(t.command).toContain('[redacted]');
  });

  it('Codex command items: exit codes from the item, and its own parse of a read is kept as provider-parsed', () => {
    const r = fold('codex', [codex.meta(CID, proj, T0), codex.started('turn-1', T0), codex.command('exec-1', 'Get-Content src/routes.ts', proj, 0, T0 + 1, { parsed: [{ type: 'read', cmd: 'Get-Content src/routes.ts', name: 'routes.ts', path: 'src/routes.ts' }] }), codex.command('exec-2', 'npm test', proj, 2, T0 + 3), codex.complete('turn-1', T0 + 9)]);
    const cmd = r.events.get(`${CKEY}:exec-1`)!;
    expect(cmd.category).toBe('command');
    expect(cmd.status).toBe('succeeded');
    const read = r.events.get(`${CKEY}:exec-1:read:0`)!;
    expect(read.category).toBe('read');
    expect(read.basis).toBe('provider-parsed');
    expect(read.target.path).toBe(canonicalPath(path.join(proj, 'src', 'routes.ts')));
    expect(r.events.get(`${CKEY}:exec-2`)!.status).toBe('failed');
    expect(r.events.get(`${CKEY}:exec-2`)!.exitCode).toBe(2);
    const turn = r.events.get(`${CKEY}:turn:turn-1`)!;
    expect(turn.status).toBe('completed');
    expect(turn.transition?.to).toBe('ended');
  });

  it('a Codex turn, one event dated at its start, says how long it ran rather than finishing before its work (2026-11-03)', () => {
    const at = '2026-11-03T16:23:29.913Z', endedAt = '2026-11-03T16:23:43.856Z';
    const turn = { category: 'turn', operation: 'turn', status: 'completed', target: { kind: 'none' }, transition: { to: 'ended' }, at, endedAt } as const;
    expect(turnSpan(turn)).toBe(' (14 s)');
    expect(activityLine(turn as Parameters<typeof activityLine>[0])).toMatch(/^Turn \(14 s\) /);
    expect(opLabel(turn as Parameters<typeof opLabel>[0])).toBe('Turn (14 s) ended');
    expect(turnSpan({ at, endedAt: at }), 'no span without one').toBe('');
    expect(turnSpan({ at }), 'a Claude finish carries no span').toBe('');
    expect(turnSpan({ at, endedAt: '2026-11-03T16:30:00.000Z' })).toBe(' (7 min)');
  });

  it('a legacy shell call without its output stays requested; its output decides', () => {
    const r = fold('codex', [codex.meta(CID, proj, T0), codex.shell('call_s1', 'npm run build', proj, T0 + 1)]);
    expect(r.list.find((e) => e.category === 'command')!.status).toBe('requested');
    const done = fold('codex', [codex.output('call_s1', 'Exit code: 0\nWall time: 2.5 seconds\nOutput:\nbuilt', T0 + 3)], { st: r.st, events: r.events });
    const c = done.list.find((e) => e.category === 'command')!;
    expect(c.status).toBe('succeeded');
    expect(c.durationMs).toBe(2500);
    expect(codexExit('{"output":"x","metadata":{"exit_code":3,"duration_seconds":1.5}}')).toMatchObject({ exitCode: 3, durationMs: 1500 });
  });

  it('an interrupt marks only the calls still open in that turn', () => {
    const r = fold('claude', [
      claude.prompt('go', T0, proj),
      claude.call('toolu_i1', 'Bash', { command: 'ls' }, T0 + 1, proj),
      claude.result('toolu_i1', 'a', T0 + 2, proj, { tur: { stdout: 'a', stderr: '', interrupted: false } }),
      claude.call('toolu_i2', 'Bash', { command: 'sleep 100' }, T0 + 3, proj),
      claude.prompt('[Request interrupted by user]', T0 + 4, proj),
    ]);
    expect(r.events.get(`${KEY}:toolu_i1`)!.status).toBe('succeeded');
    expect(r.events.get(`${KEY}:toolu_i2`)!.status).toBe('interrupted');
    expect(r.list.some((e) => e.category === 'turn' && e.transition?.to === 'interrupted')).toBe(true);
  });
});

describe('activity: identity and merging', () => {
  it('re-reading the same records changes nothing (requirement 4, at the record level)', () => {
    const recs = [claude.call('toolu_d1', 'Read', { file_path: path.join(proj, 'src', 'routes.ts') }, T0, proj), claude.result('toolu_d1', 'x', T0 + 1, proj, { tur: { type: 'text', file: { filePath: path.join(proj, 'src', 'routes.ts'), numLines: 1 } } })];
    const once = fold('claude', recs);
    const before = JSON.stringify(once.list);
    const twice = fold('claude', recs, { events: once.events });
    expect(twice.list).toHaveLength(1);
    expect(JSON.stringify(twice.list)).toBe(before);
  });

  it('the stream of a turn Lattice Aspect runs and its transcript are one event (multiple source paths)', () => {
    const file = path.join(proj, 'src', 'routes.ts');
    const call = claude.call('toolu_m1', 'Edit', { file_path: file, old_string: 'a', new_string: 'b' }, T0, proj);
    const res = claude.result('toolu_m1', 'ok', T0 + 1, proj, { tur: { filePath: file, oldString: 'a', newString: 'b', structuredPatch: [] } });
    // stream-json lines carry no timestamp or offset
    const stream = fold('claude', [{ ...call, timestamp: undefined }, { ...res, timestamp: undefined }], { source: 'stream' });
    expect(stream.list).toHaveLength(1);
    expect(stream.list[0]!.source.kind).toBe('stream');
    const both = fold('claude', [call, res], { events: stream.events });
    expect(both.list).toHaveLength(1);
    const e = both.list[0]!;
    expect(e.source.kind).toBe('transcript');
    expect(e.source.alsoSeen).toContain('stream');
    expect(e.source.offset).toBeDefined();
    expect(e.change?.applied).toBe('confirmed');
  });

  it("Codex's daemon notifications and its rollout record are one event", () => {
    const st = new SessionState();
    const events = new Map<string, ActivityEvent>();
    const ctx = ctxFor('codex', 'daemon');
    for (const [method, item] of [
      ['item/started', { type: 'commandExecution', id: 'exec-77', command: 'npm test', cwd: proj, status: 'inProgress' }],
      ['item/completed', { type: 'commandExecution', id: 'exec-77', command: 'npm test', cwd: proj, status: 'completed', exitCode: 0 }],
    ] as const) {
      for (const o of parseCodexDaemon(method, { threadId: CID, turnId: 'turn-9', item }, ctx, st)) {
        const next = mergeEvent(events.get(o.id), o, ctx.now);
        if (next) events.set(o.id, next);
      }
    }
    expect(events.size).toBe(1);
    expect([...events.values()][0]!.status).toBe('succeeded');
    const merged = fold('codex', [codex.meta(CID, proj, T0), codex.command('exec-77', 'npm test', proj, 0, T0 + 1, { turn: 'turn-9' })], { events });
    expect(merged.list.filter((e) => e.category === 'command')).toHaveLength(1);
    expect(merged.list.find((e) => e.category === 'command')!.source.alsoSeen).toContain('daemon');
  });

  it('a result read before its call (observation began between them) fills in once the call is known', () => {
    const file = path.join(proj, 'src', 'routes.ts');
    const late = fold('claude', [claude.result('toolu_o1', 'ok', T0 + 1, proj, { tur: { filePath: file, oldString: 'a', newString: 'b', structuredPatch: [] } })]);
    const e = late.list[0]!;
    expect(e.coverage).toBe('result-only');
    expect(e.category).toBe('edit');
    expect(e.change?.applied).toBe('confirmed');
  });

  it('only failures of other tools are recorded', () => {
    const r = fold('claude', [claude.call('toolu_q1', 'mcp__x__y', { a: 1 }, T0, proj), claude.result('toolu_q1', 'fine', T0 + 1, proj), claude.call('toolu_q2', 'WebFetch', { url: 'https://x.invalid' }, T0 + 2, proj), claude.result('toolu_q2', 'Request failed with status 500', T0 + 3, proj, { isError: true })]);
    expect(r.list).toHaveLength(1);
    expect(r.list[0]!.category).toBe('tool');
    expect(r.list[0]!.status).toBe('failed');
  });
});

describe('activity: paths', () => {
  it('validates, refuses guesses, and normalises forms', () => {
    expect(validatePath('src/a.ts', undefined)).toEqual({ ok: false, why: expect.stringContaining('relative path with no known folder') });
    expect(validatePath('https://example.invalid/a', proj).ok).toBe(false);
    expect(validatePath('a\0b', proj).ok).toBe(false);
    expect(validatePath('x'.repeat(2000), proj).ok).toBe(false);
    const rel = validatePath('src/routes.ts', proj);
    expect(rel.ok && rel.path).toBe(canonicalPath(path.join(proj, 'src', 'routes.ts')));
    if (process.platform === 'win32') {
      const long = validatePath(`\\\\?\\${path.join(proj, 'src', 'routes.ts')}`, undefined);
      expect(long.ok && long.path).toBe(canonicalPath(path.join(proj, 'src', 'routes.ts')));
      const drive = proj[0]!.toLowerCase();
      const msys = validatePath(`/${drive}/${proj.slice(3).replace(/\\/g, '/')}/src/routes.ts`, undefined);
      expect(msys.ok && msys.path.toLowerCase()).toBe(canonicalPath(path.join(proj, 'src', 'routes.ts')).toLowerCase());
    }
  });

  it('a similarly named folder beside a project is not the project', () => {
    fs.mkdirSync(`${proj}-old`, { recursive: true });
    const t = fileTarget(path.join(`${proj}-old`, 'src', 'routes.ts'), undefined, roots);
    expect(t.projectId).toBeUndefined();
  });

  it('marks credentials-like paths so their content is never shown', () => {
    expect(fileTarget(path.join(proj, '.env'), undefined, roots).sensitive).toBe(true);
    expect(fileTarget(path.join(root, '.claude', '.credentials.json'), undefined, roots).sensitive).toBe(true);
    expect(fileTarget(path.join(proj, 'src', 'routes.ts'), undefined, roots).sensitive).toBeUndefined();
  });

  if (process.platform === 'win32') {
    it('a junction to a project folder resolves to the project', () => {
      const link = path.join(root, 'linked-proj');
      try {
        fs.symlinkSync(proj, link, 'junction');
      } catch {
        return; // junctions unavailable here
      }
      resetPathMemos();
      const t = fileTarget(path.join(link, 'src', 'routes.ts'), undefined, roots);
      expect(t.projectId).toBe('proj_a');
      expect(t.path).toBe(canonicalPath(path.join(proj, 'src', 'routes.ts')));
    });
  }
});
