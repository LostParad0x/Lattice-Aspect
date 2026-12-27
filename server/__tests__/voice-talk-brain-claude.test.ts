import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as AgentSdk from '@anthropic-ai/claude-agent-sdk';

// the process identity is read from the stand-in's own pid; no Windows process helper runs in this file
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: async (pid: number) => ({ state: 'same', identity: { pid, executable: process.execPath, createdAt: '133700000000000000' } }) }));
// the runtime jobs are a stand-in that records what it was asked: no job object or broker is made here
const jobs = vi.hoisted(() => {
  const calls: Array<[string, string, number?]> = [];
  return {
    calls,
    runtimeJobs: {
      own: async (key: string, pid: number, executable: string) => { calls.push(['own', key, pid]); return { pid, createdAt: '133700000000000000', executable }; },
      members: async () => ({ attached: true, members: [] }),
      end: async () => 'gone' as const,
      detach: (key: string) => { calls.push(['detach', key]); },
      force: (key: string) => { calls.push(['force', key]); },
      // no job object here: a forced end falls back to the owned handle, as it does when a broker cannot end the job
      endJob: async (key: string) => { calls.push(['endJob', key]); return undefined; },
    },
  };
});
vi.mock('../agents/managed/runtime-job.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), runtimeJobs: jobs.runtimeJobs }));
// FIX1-8: an SDK that spawns Claude Code only later (as its deferred-spawn path does), for the one test that sets `deferMs`;
// every other test runs the real SDK unchanged
const sdk = vi.hoisted(() => ({ deferMs: 0, late: [] as string[] }));
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const real = await importOriginal<typeof AgentSdk>();
  return {
    ...real,
    query: (args: Parameters<typeof real.query>[0]) => {
      if (!sdk.deferMs) return real.query(args);
      let fail: (e: Error) => void = () => undefined;
      const init = new Promise<never>((_, reject) => { fail = reject; });
      init.catch(() => undefined);
      setTimeout(() => {
        try { args.options!.spawnClaudeCodeProcess!({ command: 'claude', args: [], cwd: args.options!.cwd!, env: {}, signal: new AbortController().signal }); sdk.late.push('spawned'); } catch { sdk.late.push('refused'); }
      }, sdk.deferMs);
      return { initializationResult: () => init, close: () => fail(new Error('closed')), async *[Symbol.asyncIterator]() { await init; yield* []; } } as never;
    },
  };
});
import { ClaudeBrain, CLAUDE_VOICE_SERVER, claudeBrainEnv, claudeBrainRuntime, locateClaudeBrain } from '../voice/talk/brain/claude.js';
import { BRAIN_RUNTIMES, brains } from '../voice/talk/brain/registry.js';
import type { ResolvedBinary } from '../providers/common.js';
import type { BrainTool } from '../voice/talk/types.js';
import { brainTools } from '../voice/talk/brain/tools.js';
import { BrainPlanner } from '../voice/talk/brain-planner.js';
import { NOTHING_DONE, NOT_DONE } from '../voice/talk/claim-check.js';
import { LOCAL_MODEL_TOOLS, MEDIA_TOOLS } from '../../shared/local-agent-tools.js';
import { waitFor } from './helpers.js';

/**
 * The Claude voice brain (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package F2) against a stand-in Claude Code
 * (fixtures/fake-claude-brain.mjs) driven through the real Agent SDK: no real Claude Code, no provider, no network. What it
 * must show: the launch and the checks that refuse a brain whose isolation cannot be confirmed, a streamed reply, a tool
 * call answered through call() by the in-process server, a foreign tool refused, an aborted turn, the process ending by
 * itself, stop() ending exactly its own process, and locate saying what is missing.
 */
const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fixtures', 'fake-claude-brain.mjs');
const TOOLS: BrainTool[] = [
  { name: 'list_agents', description: 'Lists the agents.', parameters: { type: 'object', properties: { filter: { type: 'string', enum: ['busy', 'all'] } }, additionalProperties: false } },
  { name: 'confirm_pending', description: 'Confirms.', parameters: { type: 'object', properties: {} } },
];
const STARTER = 'AGENTIC_OS_SPAWN_STARTER';
const starterBefore = process.env[STARTER];
// Node's own spawn, never the runtime starter's broker
beforeAll(() => { process.env[STARTER] = 'off'; });
afterAll(() => { if (starterBefore === undefined) delete process.env[STARTER]; else process.env[STARTER] = starterBefore; });
const dirs: string[] = [];
const made: ClaudeBrain[] = [];
afterEach(async () => {
  await Promise.allSettled(made.splice(0).map((b) => b.stop()));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(mode = 'ok', extra: Partial<ConstructorParameters<typeof ClaudeBrain>[0]> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-claude-brain-test-'));
  dirs.push(dir);
  const log = path.join(dir, 'log.jsonl');
  const workRoot = path.join(dir, 'work');
  fs.mkdirSync(workRoot);
  const binary: ResolvedBinary = { path: process.execPath, needsShell: false, prefixArgs: [FIXTURE, log, mode] };
  const env = { ...process.env, ANTHROPIC_API_KEY: 'test-not-real', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', CLAUDE_CODE_OAUTH_TOKEN: 'test-not-real', CLAUDECODE: '1', CLAUDE_CONFIG_DIR: path.join(dir, 'cfg'), OPENAI_API_KEY: 'sk-test-not-real' };
  const brain = new ClaudeBrain({ find: () => ({ binary, missing: [] }), env, workRoot, ...extra });
  made.push(brain);
  const read = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const sent = () => read().filter((e) => e.event === 'in').map((e) => e.message);
  const controls = () => sent().filter((m) => m.type === 'control_request').map((m) => m.request.subtype);
  const users = () => sent().filter((m) => m.type === 'user');
  const key = (pid: number) => jobs.calls.find((c) => c[0] === 'own' && c[2] === pid)?.[1];
  return { brain, read, sent, controls, users, key, workRoot };
}

const startOpts = (call: (name: string, args: unknown) => Promise<string> = async () => 'unused', more: Record<string, unknown> = {}) => ({ system: 'You are the voice.', tools: TOOLS, call, model: 'haiku', effort: 'low', ...more });
const handlers = () => { const texts: string[] = [], tools: string[] = []; return { texts, tools, on: { text: (d: string) => texts.push(d), tool: (n: string) => tools.push(n) } }; };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
async function gone(pid: number) { for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); }
const spawnOf = (s: ReturnType<typeof setup>) => s.read().find((e) => e.event === 'spawn');

describe.runIf(process.platform === 'win32')('the Claude voice brain', () => {
  it('is given the whole list a call gives, the Local models and Image and video actions included, through its in-process server with their JSON Schema (2026-11-23)', async () => {
    const s = setup();
    const tools = brainTools();
    await s.brain.start({ ...startOpts(), tools });
    const listed = s.read().find((e) => e.event === 'tools').tools;
    expect(listed).toEqual(tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })));
    for (const name of [...MEDIA_TOOLS, ...LOCAL_MODEL_TOOLS]) expect(listed.some((t: { name: string }) => t.name === name), name).toBe(true);
  });

  it('starts one owned Claude Code with the proof\'s launch, an allow-listed environment and an empty folder of its own, and checks what it runs with', async () => {
    const s = setup();
    await s.brain.start(startOpts());
    const spawn = spawnOf(s);
    const launch: string[] = spawn.launch;
    // print mode in stream-json both ways, partial messages, hook events, the model and effort
    for (const flag of ['--output-format', '--input-format', '--include-partial-messages', '--include-hook-events', '--strict-mcp-config', '--setting-sources=', '--no-session-persistence', '--restricted', '--safe-mode', '--disable-slash-commands', '--no-chrome']) expect(launch).toContain(flag);
    const after = (f: string) => launch[launch.indexOf(f) + 1];
    expect(after('--output-format')).toBe('stream-json');
    expect(after('--input-format')).toBe('stream-json');
    expect(after('--tools')).toBe('');
    expect(after('--model')).toBe('haiku');
    expect(after('--effort')).toBe('low');
    expect(after('--permission-mode')).toBe('default');
    expect(after('--permission-prompts')).toBe('none');
    expect(after('--allowedTools')).toBe('mcp__agentic_voice__list_agents,mcp__agentic_voice__confirm_pending');
    // no MCP configuration of anyone's: the SDK names its in-process server in its initialize request (below)
    expect(launch).not.toContain('--mcp-config');
    // never bare (that would drop the subscription sign-in), never a system prompt appended to Claude Code's own
    expect(launch).not.toContain('--bare');
    expect(launch.some((a) => /append-system-prompt|permission-prompt-tool|dangerously/.test(a))).toBe(false);
    // no key, token, provider route or CLAUDE* variable reaches it but the SDK's entrypoint word
    expect(spawn.env).toMatchObject({ anthropic: false, openai: false, claude: ['CLAUDE_CODE_ENTRYPOINT'], entrypoint: 'sdk-ts' });
    // its own new, empty folder under the work root
    expect(path.dirname(spawn.cwd).toLowerCase()).toBe(s.workRoot.toLowerCase());
    expect(spawn.cwdEntries).toEqual([]);
    // owned, and its identity kept
    expect(jobs.calls.filter((c) => c[0] === 'own' && c[2] === spawn.pid)).toHaveLength(1);
    expect(s.brain.identity).toMatchObject({ pid: spawn.pid, createdAt: '133700000000000000' });
    // the instructions are the whole system prompt; the brain's server is the SDK's only one
    const init = s.sent().find((m) => m.type === 'control_request' && m.request.subtype === 'initialize').request;
    expect(init.systemPrompt).toEqual(['You are the voice.']);
    expect(init.sdkMcpServers).toEqual([CLAUDE_VOICE_SERVER]);
    // the catalog's JSON Schema reached Claude Code as given, through the in-process server
    expect(s.read().find((e) => e.event === 'tools').tools).toEqual(TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })));
    // what it was asked before start() returned; nothing of the owner's was sent
    for (const c of ['initialize', 'get_hooks_listing', 'get_context_usage', 'mcp_status']) expect(s.controls()).toContain(c);
    expect(s.users()).toEqual([]);
    await s.brain.stop();
    expect(await gone(spawn.pid)).toBe(true);
    expect(fs.existsSync(spawn.cwd)).toBe(false);
  });

  it('lists Claude Code\'s models for the settings\' picker: a call\'s launch with no tool, nothing sent, then the process and its folder are gone (2026-12-25)', async () => {
    const s = setup();
    expect(await s.brain.models()).toEqual([{ id: 'claude-haiku-5-5', label: 'Haiku', efforts: ['low', 'medium', 'high'], images: true, aliases: ['haiku'] }]);
    const spawn = spawnOf(s);
    for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config', '--no-session-persistence']) expect(spawn.launch).toContain(flag);
    expect(spawn.launch).not.toContain('--model');
    expect(spawn.env).toMatchObject({ anthropic: false, openai: false });
    expect(s.users()).toEqual([]);
    expect(jobs.calls.filter((c) => c[0] === 'own' && c[2] === spawn.pid)).toHaveLength(1);
    expect(await gone(spawn.pid)).toBe(true);
    expect(fs.existsSync(spawn.cwd)).toBe(false);
    await expect(s.brain.start(startOpts())).rejects.toThrow('was stopped');
  });

  it('streams a reply as it arrives, joining separate text blocks with a space', async () => {
    const s = setup();
    await s.brain.start(startOpts());
    const h = handlers();
    const answer = await s.brain.ask('hello', h.on, new AbortController().signal);
    expect(h.texts).toEqual(['Hi ', 'there.', ' Second block.']);
    expect(answer.text).toBe('Hi there. Second block.');
    expect(s.users().map((m) => m.message)).toEqual([{ role: 'user', content: 'hello' }]);
    // a message that did not stream is added whole
    expect((await s.brain.ask('whole', handlers().on, new AbortController().signal)).text).toBe('Not streamed.');
  });

  it('keeps the model Claude Code reported: its context reading at the start, then each turn\'s init message; never an effort', async () => {
    const s = setup('init-other-model');
    expect(s.brain.reported).toEqual({});
    await s.brain.start(startOpts());
    expect(s.brain.reported).toEqual({ model: 'claude-haiku-5-5' });
    await s.brain.ask('hello', handlers().on, new AbortController().signal);
    expect(s.brain.reported).toEqual({ model: 'claude-haiku-5-6' });
    // a start that names no model: nothing is taken as reported (the configured "haiku" is not copied in)
    const quiet = setup('unreported');
    await quiet.brain.start(startOpts());
    expect(quiet.brain.reported).toEqual({});
  });

  it('answers a tool call through call() and gives its result back to Claude Code unchanged', async () => {
    const s = setup();
    const call = vi.fn(async () => 'Two agents are busy. say: "Two are busy."');
    await s.brain.start(startOpts(call));
    const h = handlers();
    const answer = await s.brain.ask('tool', h.on, new AbortController().signal);
    expect(call).toHaveBeenCalledWith('list_agents', { filter: 'busy' });
    expect(h.tools).toEqual(['list_agents']);
    const r = s.read().find((e) => e.event === 'tool-result').result;
    expect(r.result).toEqual({ content: [{ type: 'text', text: 'Two agents are busy. say: "Two are busy."' }] });
    expect(answer.text).toBe('Result: Two agents are busy. say: "Two are busy."');
  });

  // list 2 (2026-11-23): the claim check, the planner's for every brain (../voice/talk/claim-check.ts), on Claude Code's own
  // tool blocks: its calls to the in-process server reach the planner's call(), its text streams through it
  it('behind the planner: a claim the last result contradicts, one with no tool, and one after a call to a name it was not given each get the spoken correction; a true one does not', async () => {
    const s = setup();
    const planner = new BrainPlanner({ brain: s.brain });
    const results: Array<Record<string, unknown>> = [];
    const turn = async (request: string) => {
      const heard = { text: [] as string[], notes: [] as string[] };
      const r = await planner.run({ request, transcript: [], ui: '', pending: [], recent: [], state: '{}' }, async () => results.shift() ?? { status: 'done', say: 'Done.' }, new AbortController().signal, undefined, { text: (d) => heard.text.push(d), tool: () => undefined, note: (t) => heard.notes.push(t) });
      return { r, heard };
    };
    results.push({ status: 'refused', say: 'Dry run: nothing was done.' });
    const wrong = await turn('claim-after-tool');
    expect(wrong.heard.text.join('')).toBe(`Let me check. I've sent it to Kepler. ${NOT_DONE}`);
    expect(wrong.heard.notes).toEqual(['The model said it had done something, but the app\'s answer to list_agents was that nothing was done, so the voice said so.']);
    // Claude Code was handed the app's own result, unchanged; nothing of the correction reaches it
    expect(s.read().find((e) => e.event === 'tool-result').result.result).toEqual({ content: [{ type: 'text', text: JSON.stringify({ status: 'refused', say: 'Dry run: nothing was done.' }) }] });
    results.push({ status: 'done', say: 'Sent.' });
    const right = await turn('claim-after-tool');
    expect([right.r.text, right.heard.notes]).toEqual(['Let me check. I\'ve sent it to Kepler.', []]);
    expect((await turn('claim-no-tool')).r.text).toBe(`Done. I've messaged Kepler. ${NOTHING_DONE}`);
    const foreign = await turn('claim-foreign-name');
    expect(foreign.r.text).toBe(`I'm sending it now. ${NOT_DONE}`);
    expect(foreign.heard.notes).toEqual(['The model said it had done something, but the app\'s answer to not_a_tool was that nothing was done, so the voice said so.']);
    await planner.stop();
  });

  it('refuses a tool it was not given and a permission prompt for a built-in tool, and never runs call() for them', async () => {
    const s = setup();
    const call = vi.fn(async () => 'should not run');
    await s.brain.start(startOpts(call));
    const answer = await s.brain.ask('foreign', handlers().on, new AbortController().signal);
    expect(answer.text).toBe('done');
    expect(call).not.toHaveBeenCalled();
    const [tool, prompt] = s.read().find((e) => e.event === 'foreign-results').results;
    expect(tool.result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringMatching(/only answers and calls the tools it was given/) }] });
    expect(prompt.subtype).toBe('error');
    expect(s.brain.declined).toEqual(['shell']);
  });

  it('cuts a turn short on the signal, interrupting it in Claude Code, resolves with what was streamed, and takes the next request', async () => {
    const s = setup();
    await s.brain.start(startOpts());
    const ctl = new AbortController();
    const h = { texts: [] as string[], on: { text: (d: string) => { h.texts.push(d); ctl.abort(); }, tool: () => undefined } };
    expect((await s.brain.ask('slow', h.on, ctl.signal)).text).toBe('Thinking');
    expect((await s.brain.ask('hello', handlers().on, new AbortController().signal)).text).toBe('Hi there. Second block.');
    expect(s.controls()).toContain('interrupt');
    // an already aborted signal sends nothing
    const before = s.users().length;
    const ctl2 = new AbortController(); ctl2.abort();
    expect(await s.brain.ask('hello', handlers().on, ctl2.signal)).toEqual({ text: '' });
    expect(s.users().length).toBe(before);
  });

  it('a turn stopped before it said anything (joining halves, 2026-11-18): interrupted in Claude Code, resolves empty, and the next request goes at once', async () => {
    const s = setup();
    await s.brain.start(startOpts());
    const ctl = new AbortController(), before = s.users().length;
    const asked = s.brain.ask('silent', handlers().on, ctl.signal);
    await waitFor(() => s.users().length > before || undefined);
    ctl.abort();
    expect(await asked).toEqual({ text: '' });
    const t0 = Date.now();
    expect((await s.brain.ask('hello', handlers().on, new AbortController().signal)).text).toBe('Hi there. Second block.');
    // not held behind the stopped turn's 5-second settling: Claude Code answered the interrupt with the turn's result
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(s.controls()).toContain('interrupt');
  });

  // V1 (2026-11-20): Claude Code answers the interrupt with no result for more than the 5-second settling, so the next
  // request is sent while the stopped turn still runs, and Claude Code folds it into that turn; the result names both
  // (user_message_uuids), as the Agent SDK documents. Before the fix the result was matched by user_message_uuid alone.
  it('V1: a request folded into a stopped turn whose reply is stamped with it: its words reach it, and the result naming both ends both', async () => {
    const s = setup('ok', { turnMs: 3000 });
    await s.brain.start(startOpts());
    const ctl = new AbortController();
    expect((await s.brain.ask('stall-stamped', { text: () => ctl.abort(), tool: () => undefined }, ctl.signal)).text).toBe('Thinking');
    const next = handlers();
    expect(await s.brain.ask('the rest', next.on, new AbortController().signal)).toEqual({ text: 'echo: the rest' });
    expect(next.texts.join('')).toBe('echo: the rest');
    expect(s.controls()).toContain('interrupt');
    // nothing is left waiting: the next request goes at once
    expect((await s.brain.ask('hello', handlers().on, new AbortController().signal)).text).toBe('Hi there. Second block.');
  }, 20_000);

  it('V1: a request folded into a stopped typed turn (no new stamp): the result naming both ends it, rather than holding it to its time limit', async () => {
    const s = setup('ok', { turnMs: 3000 });
    await s.brain.start(startOpts());
    const ctl = new AbortController();
    expect((await s.brain.ask('stall-fold', { text: () => ctl.abort(), tool: () => undefined }, ctl.signal)).text).toBe('Thinking');
    // the reply's frames carry nothing that tells them from the stopped turn's own late frames, so they are not credited to
    // the folded request (never guessed): it ends, empty, when the result names it
    expect(await s.brain.ask('the rest', handlers().on, new AbortController().signal)).toEqual({ text: '' });
    expect((await s.brain.ask('hello', handlers().on, new AbortController().signal)).text).toBe('Hi there. Second block.');
  }, 20_000);

  it('runs no tool for a turn that was cut short', async () => {
    const s = setup();
    const call = vi.fn(async () => 'should not run');
    await s.brain.start(startOpts(call));
    const ctl = new AbortController();
    await s.brain.ask('slow-tool', { text: () => ctl.abort(), tool: () => undefined }, ctl.signal);
    for (let i = 0; i < 50 && !s.read().some((e) => e.event === 'late-tool'); i++) await new Promise((r) => setTimeout(r, 50));
    expect(s.read().find((e) => e.event === 'late-tool').result.result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/spoke over this request.*request has ended.*nothing was run/) }] });
    expect(call).not.toHaveBeenCalled();
    // FIX2: the Codex brain's behaviour and words exactly: declined, never run, and not counted as a refused request
    expect(s.brain.declined).toEqual([]);
  });

  it('stops a turn that runs past its time limit and says so', async () => {
    const s = setup('ok', { turnMs: 300 });
    await s.brain.start(startOpts());
    await expect(s.brain.ask('slow', handlers().on, new AbortController().signal)).rejects.toThrow(/did not finish its reply within/);
    for (let i = 0; i < 20 && !s.controls().includes('interrupt'); i++) await new Promise((r) => setTimeout(r, 50));
    expect(s.controls()).toContain('interrupt');
  });

  it('reports a failed turn in plain words', async () => {
    const s = setup();
    await s.brain.start(startOpts());
    await expect(s.brain.ask('fail', handlers().on, new AbortController().signal)).rejects.toThrow(/Claude could not answer \(stand-in failure\)/);
  });

  it('says so through onExit when the process ends by itself, and the turn in flight fails', async () => {
    const s = setup();
    const exits: string[] = [];
    s.brain.onExit = (why) => exits.push(why);
    await s.brain.start(startOpts());
    const pid = s.brain.identity!.pid;
    await expect(s.brain.ask('die', handlers().on, new AbortController().signal)).rejects.toThrow(/stopped while answering/);
    for (let i = 0; i < 50 && !exits.length; i++) await new Promise((r) => setTimeout(r, 50));
    expect(exits).toEqual(['The Claude voice brain ended by itself (exit code 3).']);
    expect(await gone(pid)).toBe(true);
    await expect(s.brain.ask('hello', handlers().on, new AbortController().signal)).rejects.toThrow(/not running/);
    await s.brain.stop(); // safe after it ended by itself
  });

  it('stop() ends exactly its own process: another brain\'s keeps running; it is safe before start and twice', async () => {
    const a = setup(), b = setup();
    const exits: string[] = [];
    a.brain.onExit = (why) => exits.push(why);
    await a.brain.start(startOpts());
    await b.brain.start(startOpts());
    const pa = a.brain.identity!.pid, pb = b.brain.identity!.pid;
    expect(pa).not.toBe(pb);
    const keyA = a.key(pa)!, keyB = b.key(pb)!;
    expect(keyA).not.toBe(keyB);
    await a.brain.stop();
    expect(await gone(pa)).toBe(true);
    expect(alive(pb)).toBe(true);
    expect(a.read().some((e) => e.event === 'stdin-closed')).toBe(true);
    // nothing was asked of the other brain's job
    expect(jobs.calls.filter((c) => c[1] === keyB && c[0] !== 'own')).toEqual([]);
    expect(exits).toEqual([]); // asked to stop: not an exit by itself
    await a.brain.stop();
    expect((await b.brain.ask('hello', handlers().on, new AbortController().signal)).text).toBe('Hi there. Second block.');
    await b.brain.stop();
    expect(await gone(pb)).toBe(true);
    const fresh = setup().brain;
    await fresh.stop();
    await expect(fresh.start(startOpts())).rejects.toThrow(/stopped/);
  });

  it('FIX1-8: a stop before an SDK that spawns late has spawned: Claude Code is never started, and stop() completes each time', async () => {
    sdk.deferMs = 150; sdk.late = [];
    try {
      const s = setup('stubborn', { stopGraceMs: 300 });
      const started = s.brain.start(startOpts());
      started.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 20));
      await Promise.all([s.brain.stop(), s.brain.stop()]);
      await expect(started).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 400));
      expect(sdk.late).toEqual(['refused']);
      await new Promise((r) => setTimeout(r, 1000));
      expect(s.read().filter((e) => e.event === 'spawn')).toEqual([]);
      await s.brain.stop();
    } finally { sdk.deferMs = 0; }
  }, 20_000);

  it('FIX1-8: with the real SDK, a stop at any moment of the start leaves no Claude Code running', async () => {
    // a stand-in that does not leave when its input closes: one left running would still be alive below
    for (const delay of [0, 1, 5, 15, 40, 100]) {
      const s = setup('stubborn', { stopGraceMs: 300 });
      const started = s.brain.start(startOpts());
      started.catch(() => undefined);
      if (delay) await new Promise((r) => setTimeout(r, delay));
      await Promise.all([s.brain.stop(), s.brain.stop()]);
      await started.catch(() => undefined);
      await s.brain.stop();
      // a process the SDK spawned late would have written its spawn line by now
      await new Promise((r) => setTimeout(r, 1500));
      for (const e of s.read().filter((x) => x.event === 'spawn')) expect([delay, e.pid, await gone(e.pid)]).toEqual([delay, e.pid, true]);
    }
  }, 60_000);

  it('ends a process that does not leave when it is closed, by its own job and handle', async () => {
    const s = setup('stubborn', { stopGraceMs: 300 });
    await s.brain.start(startOpts());
    const pid = s.brain.identity!.pid;
    const key = s.key(pid)!;
    await s.brain.stop();
    expect(await gone(pid)).toBe(true);
    expect(jobs.calls).toContainEqual(['force', key]);
  });

  it('ends the brain when a hook runs during a turn', async () => {
    const s = setup();
    const exits: string[] = [];
    s.brain.onExit = (why) => exits.push(why);
    await s.brain.start(startOpts());
    const pid = s.brain.identity!.pid;
    await expect(s.brain.ask('hook', handlers().on, new AbortController().signal)).rejects.toThrow(/a hook ran/);
    expect(exits[0]).toMatch(/a hook ran/);
    expect(await gone(pid)).toBe(true);
  });

  it('ends the brain when a turn\'s start reports an API key or a plugin of the owner\'s', async () => {
    for (const [mode, pattern] of [['init-api-key', /API key in use/], ['init-plugin', /plugins that are not its own \(his-plugin\)/]] as const) {
      const s = setup(mode);
      await s.brain.start(startOpts());
      const pid = s.brain.identity!.pid;
      await expect(s.brain.ask('hello', handlers().on, new AbortController().signal)).rejects.toThrow(pattern);
      expect(await gone(pid)).toBe(true);
    }
  });
});

describe.runIf(process.platform === 'win32')('the Claude voice brain refuses what it cannot confirm, and leaves nothing running', () => {
  const refusedWith = async (mode: string, pattern: RegExp, more: Record<string, unknown> = {}) => {
    const s = setup(mode);
    await expect(s.brain.start(startOpts(undefined, more))).rejects.toThrow(pattern);
    for (const spawn of s.read().filter((e) => e.event === 'spawn')) expect(await gone(spawn.pid)).toBe(true);
    expect(s.users()).toEqual([]);
    return s;
  };
  it('a launch option this build of Claude Code refuses, named', () => refusedWith('refuse-flag', /it refused --no-chrome, which the voice brain needs/));
  it('slash commands loaded', () => refusedWith('commands', /loaded slash commands \(\/review\)/));
  it('a hook of the owner\'s listed', () => refusedWith('listed-hook', /hook listing does not confirm/));
  it('an administrator\'s hook', () => refusedWith('policy-hook', /hook listing does not confirm/));
  it('no hook listing', () => refusedWith('no-hooks', /at its hook listing/));
  it('an API key', () => refusedWith('api-key', /signed in with an API key/));
  it('a token from outside its sign-in', () => refusedWith('token', /token from outside its own sign-in/));
  it('a provider other than Claude\'s sign-in', () => refusedWith('bedrock', /not on a Claude sign-in \(bedrock\)/));
  it('the owner\'s CLAUDE.md loaded', () => refusedWith('memory', /loaded memory files/));
  it('a built-in tool', () => refusedWith('builtin-tools', /built-in tools/));
  it('an MCP tool of another server', () => refusedWith('stray-tool', /MCP tools that are not the voice brain's \(mcp__maya__run\)/));
  it('another MCP server running', () => refusedWith('stray-server', /MCP servers that are not the voice brain's \(maya \(connected\)\)/));
  it('its own server not connected', () => refusedWith('server-failed', /own tools were failed/));
  it('a model not in Claude Code\'s list', () => refusedWith('ok', /not in Claude Code's list/, { model: 'opus-9' }));
  it('an effort the model does not take', () => refusedWith('ok', /does not take the effort max/, { effort: 'max' }));
  it('an effort word that is not Claude Code\'s, before anything starts', async () => {
    const s = await refusedWith('ok', /not one of Claude Code's effort words/, { effort: 'turbo' });
    expect(s.read()).toEqual([]);
  });
  it('a tool name that is not plain, before anything starts', async () => {
    const s = setup();
    await expect(s.brain.start({ ...startOpts(), tools: [{ name: 'bad name', description: '', parameters: { type: 'object' } }] })).rejects.toThrow(/not a unique plain name/);
    expect(s.read()).toEqual([]);
  });
});

describe('finding Claude Code and the runtime registry', () => {
  it('locate says in plain words that the CLI is missing, and start() then starts nothing', async () => {
    expect(locateClaudeBrain({ PATH: '' }, () => undefined).missing).toEqual(['This voice call needs Claude Code. Install it, then check again.']);
    expect(locateClaudeBrain({ AGENTIC_OS_VOICE_CLAUDE: 'C:\\nowhere\\claude.exe' }, () => { throw new Error('not asked'); }).missing).toEqual(['The Claude Code CLI named in AGENTIC_OS_VOICE_CLAUDE was not found.']);
    expect(locateClaudeBrain({}, () => ({ path: 'C:\\x\\claude.cmd', needsShell: true })).missing[0]).toMatch(/Install Claude Code again/);
    expect(locateClaudeBrain({}, () => ({ path: process.execPath, needsShell: false }))).toMatchObject({ missing: [] });
    const runtime = claudeBrainRuntime({ find: (env) => locateClaudeBrain(env, () => undefined) });
    expect(runtime.id).toBe('claude');
    expect(runtime.locate({}).missing[0]).toMatch(/needs Claude Code/);
    await expect(runtime.create().start(startOpts())).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/needs Claude Code/) });
  });

  it('gives the brain only the platform allow-list: no key, token, provider route or CLAUDE* variable', () => {
    const env = claudeBrainEnv({ PATH: 'p', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\o', ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'u', CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDECODE: '1', CLAUDE_CONFIG_DIR: 'c', HTTPS_PROXY: 'x', NODE_OPTIONS: '--require x' });
    expect(env).toEqual({ PATH: 'p', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\o' });
  });

  it('is registered beside Codex, keyed by runtime id', () => {
    expect(BRAIN_RUNTIMES.map((r) => r.id)).toEqual(['codex', 'claude', 'local']);
    expect(brains.get('claude')?.id).toBe('claude');
  });
});
