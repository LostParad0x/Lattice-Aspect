import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { testApp, tmpDir } from './helpers.js';
import { AgentService } from '../agents/service.js';
import { factsFor, factsForAsync, listClaudeFiles, listClaudeFilesAsync, listCodexFiles, listCodexFilesAsync, readLines, readLinesAsync, readWindowBefore, readWindowBeforeAsync, type TranscriptFile } from '../agents/transcripts.js';

/**
 * The agent list reads the provider stores without holding the event loop (2026-11-06: on the owner’s PC the startup list
 * blocked it for about 1.5 s, and the stores only grow). A store of many transcripts, a few of them large enough that
 * the list looks megabytes back for the model and permission mode, must leave a 5 ms timer running on time.
 *
 * What is measured (upgrade plan 1.4, 2026-11-10): for each interval between two firings of the timer, the CPU time the
 * loop's own thread used in it (process.threadCpuUsage). The wall-clock gap is printed but not judged. On a busy PC the
 * gaps left after 1.4 were the operating system not running the process: 60 to 200 ms gaps in which the thread used no
 * CPU at all, at the moments an unrelated spinning process stalled too. The code cannot cause those, and a wall-clock
 * bound failed it for them. Not the process's CPU either: the reader's thread pool, V8's helper threads and the worker
 * that runs where.exe work beside the loop without holding it, and counted in one 5 ms interval they reached 62 to 93 ms.
 * On Windows a thread's CPU time grows in whole clock ticks of 15.6 ms, so a reading is 0, 15.6, 31.3 ms and so on: the
 * 25 ms bound allows one tick. Work of 31.3 ms or more in one interval always fails; work of 15.6 to 31.3 ms fails when
 * it spans two ticks. The list's slices are 8 ms (lib/loop-yield.ts) and read one tick at most (30 of 30 runs, alone and
 * beside a second copy). The code before 1.4, whose stretches ran about 21 ms, failed in 3 of 10 runs alone; the 50 ms
 * wall-clock bound let it pass on an idle PC every time. A list that never gave the loop back would starve the timer, so
 * the timer must also have fired.
 *
 * Each interval is judged by the smaller of its CPU reading and its wall-clock length (2026-11-23). A stretch of work holds
 * the loop for at least as long as it runs, so the wall-clock length bounds what the loop's thread can have used in it, and
 * a reading above it is the tick count, not work. Measured beside 40 busy threads at the full check's priority: in 8 runs,
 * 20 to 52 intervals each read more CPU than their wall-clock length (one tick charged to a 5 ms interval), and the one
 * failure in 6 earlier runs read 32 ms in an interval 22 ms long; no interval read 25 ms or more in one longer than that.
 * Alone the most is one tick (16 ms). A real stretch of 25 ms or more still fails on an idle PC as before: its interval is
 * at least that long, and its reading two ticks.
 *
 * A stretch the code holds comes back in every fresh list, at the same place; a busy PC's reading does not (2026-11-26).
 * Under load other agents' check runs still read 32, 39.3, 41.8 and 55.6 ms on branches that did not touch this code,
 * passing alone (13 to 15 ms). A bounded load beside it (four busy threads, cpu or memory sweeping, sharing the test's
 * two logical CPUs, at normal and below-normal priority) did not reproduce those readings: the list's thread, woken by
 * its reads and its timer, kept its CPU (top held 8 to 16 ms in 20 lists). One reading seen there, an interval of 48 ms
 * whose garbage collection took 28 ms while the process, not the loop's thread, used 94 ms, points at V8's collector:
 * its helper threads work beside the loop, and when a busy PC leaves them no CPU the loop's thread does that work
 * itself, so its reading grows with the load. That was not shown, and no real blocking call was found in the list.
 * What was measured are the regressions this guards: the scan reading each file synchronously (factsFor) read 41 to 47
 * ms held in each of 3 fresh lists, and the slicing taken out (a slice that is never due) 31 to 34 ms in each, both
 * every time, while the code as it is reads 15 to 16. So the bound stays and is judged over up to three fresh lists, a
 * copy of the store at new paths each (the facts cache keeps head and deep facts by path), after one unmeasured list for
 * the first call's costs: it fails only when every list breaks it. A regression fails in all three; a reading of a busy
 * PC has to recur in three lists in a row.
 */
const CPU_BOUND_MS = 25, MIN_FIRINGS = 20, ATTEMPTS = 3;
const threadCpuMs = () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; };
const root = tmpDir('aos-list-yields-');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const line = (r: unknown) => JSON.stringify(r) + '\n';

/** A Claude transcript of about `bytes`: a prompt, assistant chatter, and (when `deep`) a tail of tool results that names no model or mode. */
function claudeTranscript(file: string, bytes: number, deep: boolean): void {
  const at = '2026-11-06T01:00:00Z';
  const parts: string[] = [line({ type: 'user', cwd: 'C:\\work\\demo', entrypoint: 'cli', permissionMode: deep ? 'plan' : 'default', timestamp: at, message: { role: 'user', content: 'Please look at C:\\work\\demo\\src\\app.ts' } })];
  let size = parts[0]!.length;
  const chatter = line({ type: 'assistant', timestamp: at, message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'x'.repeat(2000) }] } });
  const result = line({ type: 'user', timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'y'.repeat(4000) }] } });
  // a deep file keeps its last model and mode well before the tail, so finding them takes the 8 MB look back
  const chatterUntil = deep ? bytes - 4 * 1024 * 1024 : bytes;
  while (size < chatterUntil) { parts.push(chatter); size += chatter.length; }
  while (size < bytes) { parts.push(result); size += result.length; }
  fs.writeFileSync(file, parts.join(''));
}

function codexTranscript(file: string, id: string): void {
  const recs = [
    { timestamp: '2026-11-06T01:00:00Z', type: 'session_meta', payload: { id, cwd: 'C:\\work\\demo', originator: 'codex_cli_rs', source: 'cli' } },
    { timestamp: '2026-11-06T01:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.5-codex', cwd: 'C:\\work\\demo' } },
    ...Array.from({ length: 60 }, (_, i) => ({ timestamp: '2026-11-06T01:00:02Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `step ${i} ${'z'.repeat(2000)}` }] } })),
  ];
  fs.writeFileSync(file, recs.map(line).join(''));
}

const dirs = { claudeProjects: path.join(root, 'claude', 'projects'), codexSessions: path.join(root, 'codex', 'sessions') };
const CLAUDE = 80, DEEP = 2, CODEX = 40;
for (let p = 0; p < 4; p++) fs.mkdirSync(path.join(dirs.claudeProjects, `C--work-demo-${p}`), { recursive: true });
for (let i = 0; i < CLAUDE; i++) claudeTranscript(path.join(dirs.claudeProjects, `C--work-demo-${i % 4}`, `${uuid(i + 1)}.jsonl`), i < DEEP ? 9 * 1024 * 1024 : 300 * 1024, i < DEEP);
const day = path.join(dirs.codexSessions, '2026', '11', '06');
fs.mkdirSync(day, { recursive: true });
for (let i = 0; i < CODEX; i++) codexTranscript(path.join(day, `rollout-2026-11-06T01-00-00-${uuid(0x1000 + i)}.jsonl`), uuid(0x1000 + i));

/** One list of the whole store, read afresh, with a 5 ms timer firing beside it: the list and each interval's readings. */
async function measuredList(attempt: number) {
  // a copy of the store at paths of its own: the facts cache keys on the path and keeps a file's head and deep look-back
  // facts, so only new paths make this list read and parse every file, deep look-backs included, as the first list did
  const copy = path.join(root, `attempt-${attempt}`);
  const at = { claudeProjects: path.join(copy, 'claude', 'projects'), codexSessions: path.join(copy, 'codex', 'sessions') };
  fs.cpSync(path.join(root, 'claude'), path.join(copy, 'claude'), { recursive: true });
  fs.cpSync(path.join(root, 'codex'), path.join(copy, 'codex'), { recursive: true });
  const { ctx } = testApp();
  const agents = new AgentService({ config: ctx.config, store: ctx.store, providers: ctx.providers }, at, async () => []);
  const intervals: { wallMs: number; cpuMs: number }[] = [];
  let lastWall = performance.now(), lastCpu = threadCpuMs();
  const mark = () => {
    const wall = performance.now(), cpu = threadCpuMs();
    intervals.push({ wallMs: wall - lastWall, cpuMs: cpu - lastCpu });
    lastWall = wall;
    lastCpu = cpu;
  };
  const started = performance.now();
  const tick = setInterval(mark, 5);
  let list: Awaited<ReturnType<AgentService['list']>>;
  try {
    list = await agents.list();
    // the stretch from the last firing to the list's end counts as an interval too
    mark();
  } finally {
    clearInterval(tick);
    fs.rmSync(copy, { recursive: true, force: true });
  }
  const firings = intervals.length - 1, maxWall = Math.max(...intervals.map((i) => i.wallMs)), maxCpu = Math.max(...intervals.map((i) => i.cpuMs));
  // what the thread can have used in an interval is at most its wall-clock length (the reading is in whole 15.6 ms ticks)
  const maxHeld = Math.max(...intervals.map((i) => Math.min(i.cpuMs, i.wallMs)));
  console.info(`agents list, attempt ${attempt}: ${(performance.now() - started).toFixed(0)} ms, ${firings} firings, longest wall-clock gap ${maxWall.toFixed(1)} ms (information), most CPU read in one interval ${maxCpu.toFixed(1)} ms, most held (the smaller of CPU and wall-clock) ${maxHeld.toFixed(1)} ms (bound ${CPU_BOUND_MS})`);
  return { list, firings, maxHeld };
}

describe('the agent list does not hold the event loop', () => {
  it(`lists a store of many transcripts while a 5 ms timer keeps firing, with no interval holding ${CPU_BOUND_MS} ms of the loop's CPU in ${ATTEMPTS} fresh lists running`, { timeout: 90_000 }, async () => {
    // one list first, unmeasured: the first call's costs (code compiled on first use, modules loaded) are not the list's stretches
    await measuredList(0);
    const held: number[] = [];
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const { list, firings, maxHeld } = await measuredList(attempt);
      expect(list.agents).toHaveLength(CLAUDE + CODEX);
      // the deep look back still finds the mode and model the tail does not name
      const deep = list.agents.find((a) => a.sessionId === uuid(1))!;
      expect(deep.permissionMode).toBe('plan');
      expect(deep.model).toBe('claude-opus-5-5');
      // a list that never gave the loop back would starve the timer, in every attempt
      expect(firings).toBeGreaterThanOrEqual(MIN_FIRINGS);
      held.push(maxHeld);
      if (maxHeld < CPU_BOUND_MS) break;
    }
    // a stretch the code holds comes back in every fresh list at the same place; a busy PC's reading does not
    expect(Math.min(...held), `most held in each of ${held.length} fresh lists: ${held.map((h) => h.toFixed(1)).join(', ')} ms`).toBeLessThan(CPU_BOUND_MS);
  });

  it('reads the same files, lines and facts asynchronously as synchronously', async () => {
    expect(await listClaudeFilesAsync(dirs)).toEqual(listClaudeFiles(dirs));
    expect(await listCodexFilesAsync(dirs, 25)).toEqual(listCodexFiles(dirs, 25));
    const [big] = listClaudeFiles(dirs).filter((f) => f.size > 8 * 1024 * 1024);
    expect(await readLinesAsync(big!.file, 0, 300_000)).toEqual(readLines(big!.file, 0, 300_000));
    expect(await readWindowBeforeAsync(big!.file, big!.size, 700_000)).toEqual(readWindowBefore(big!.file, big!.size, 700_000));
    // the facts cache is per file, so each reader gets its own copy of the same transcript
    const copy = (f: TranscriptFile, name: string): TranscriptFile => {
      const file = path.join(root, `${name}.jsonl`);
      fs.copyFileSync(f.file, file);
      const st = fs.statSync(file);
      return { ...f, file, mtimeMs: st.mtimeMs, size: st.size };
    };
    const sync = factsFor(copy(big!, 'sync')), viaAsync = await factsForAsync(copy(big!, 'async'));
    expect(viaAsync).toEqual(sync);
    expect(sync.meta.permissionMode).toBe('plan');
  });
});
