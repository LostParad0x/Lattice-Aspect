import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// the process identity is read from the stand-in's own pid; no Windows process helper runs in this file
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: async (pid: number) => ({ state: 'same', identity: { pid, executable: process.execPath, createdAt: '133700000000000000' } }) }));
import { CodexBrain, CODEX_BRAIN_DISABLED, codexBrainEnv, codexBrainRuntime, locateCodexBrain } from '../voice/talk/brain/codex.js';
import { BRAIN_RUNTIMES, brainRegistry, brains } from '../voice/talk/brain/registry.js';
import type { ResolvedBinary } from '../providers/common.js';
import type { BrainTool } from '../voice/talk/types.js';
import { brainTools } from '../voice/talk/brain/tools.js';
import { BrainPlanner } from '../voice/talk/brain-planner.js';
import { NOTHING_DONE, NOT_DONE } from '../voice/talk/claim-check.js';
import { LOCAL_MODEL_TOOLS, MEDIA_TOOLS } from '../../shared/local-agent-tools.js';
import { waitFor } from './helpers.js';

/**
 * The Codex voice brain (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package F1) against a stand-in app-server
 * (fixtures/fake-codex-brain.mjs): no real Codex, no provider, no network. What it must show: the launch and the checks
 * that refuse a brain whose isolation cannot be confirmed, a streamed reply, a tool call answered through call(), a foreign
 * server request declined, an aborted turn, the process ending by itself, stop() ending exactly its own process, and
 * locate saying what is missing.
 */
const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fixtures', 'fake-codex-brain.mjs');
const TOOLS: BrainTool[] = [
  { name: 'list_agents', description: 'Lists the agents.', parameters: { type: 'object', properties: { filter: { type: 'string' } } } },
  { name: 'confirm_pending', description: 'Confirms.', parameters: { type: 'object', properties: {} } },
];
const dirs: string[] = [];
const brainsMade: Array<InstanceType<typeof CodexBrain>> = [];
afterEach(async () => {
  await Promise.allSettled(brainsMade.splice(0).map((b) => b.stop()));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function fakeJobs() {
  const calls: Array<[string, string, number?]> = [];
  const jobs = {
    own: async (key: string, pid: number, executable: string) => { calls.push(['own', key, pid]); return { pid, createdAt: '133700000000000000', executable }; },
    members: async () => ({ attached: true, members: [] }),
    end: async () => 'gone' as const,
    detach: (key: string) => { calls.push(['detach', key]); },
    force: (key: string) => { calls.push(['force', key]); },
    // no job object here: a forced end falls back to the owned handle, as it does when a broker cannot end the job
    endJob: async (key: string) => { calls.push(['endJob', key]); return undefined; },
  };
  return { jobs: jobs as never, calls };
}

function setup(mode = 'ok', servers: string[] = [], extra: Partial<ConstructorParameters<typeof CodexBrain>[0]> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-brain-test-'));
  dirs.push(dir);
  const log = path.join(dir, 'log.jsonl');
  const workRoot = path.join(dir, 'work');
  fs.mkdirSync(workRoot);
  const binary: ResolvedBinary = { path: process.execPath, needsShell: false, prefixArgs: [FIXTURE, log, mode, servers.length ? servers.join(',') : '-'] };
  const env = { ...process.env, OPENAI_API_KEY: 'sk-test-not-real', CODEX_API_KEY: 'sk-test-not-real', ANTHROPIC_API_KEY: 'test-not-real', CODEX_HOME: path.join(dir, 'codex-home') };
  const { jobs, calls } = fakeJobs();
  const brain = new CodexBrain({ find: () => ({ binary, missing: [] }), env, configuredMcp: () => servers, jobs, workRoot, ...extra });
  brainsMade.push(brain);
  const read = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const sent = () => read().filter((e) => e.event === 'in').map((e) => e.message);
  return { brain, calls, read, sent, workRoot };
}

const startOpts = (call: (name: string, args: unknown) => Promise<string> = async () => 'unused') => ({ system: 'You are the voice.', tools: TOOLS, call, model: 'gpt-6.1-terra', effort: 'low' });
const handlers = () => { const texts: string[] = [], tools: string[] = []; return { texts, tools, on: { text: (d: string) => texts.push(d), tool: (n: string) => tools.push(n) } }; };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
async function gone(pid: number) { for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); }

describe('the Codex voice brain', () => {
  it('is given the whole list a call gives, the Local models and Image and video actions included, as dynamic tools with their JSON Schema (2026-11-23)', async () => {
    const s = setup();
    const tools = brainTools();
    await s.brain.start({ ...startOpts(), tools });
    const thread = s.sent().find((m) => m.method === 'thread/start').params;
    expect(thread.dynamicTools).toEqual(tools.map((t) => ({ type: 'function', name: t.name, description: t.description, inputSchema: t.parameters, deferLoading: false })));
    for (const name of [...MEDIA_TOOLS, ...LOCAL_MODEL_TOOLS]) expect(thread.dynamicTools.some((t: { name: string }) => t.name === name), name).toBe(true);
  });

  it('starts one owned app-server with the proof\'s launch, an allow-listed environment and an empty folder of its own, and checks what it runs with', async () => {
    const s = setup('ok', ['maya', 'node_repl']);
    await s.brain.start(startOpts());
    const spawn = s.read().find((e) => e.event === 'spawn');
    // the launch: notify empty, model and effort, each MCP server of the owner's off by name, code_mode_host on, the features off
    const launch: string[] = spawn.launch;
    expect(launch.slice(0, 3)).toEqual(['app-server', '--listen', 'stdio://']);
    for (const flag of ['notify=[]', 'model="gpt-6.1-terra"', 'model_reasoning_effort="low"', 'mcp_servers.maya.enabled=false', 'mcp_servers.node_repl.enabled=false', 'features.code_mode_host=true', 'web_search="disabled"']) expect(launch).toContain(flag);
    for (const f of CODEX_BRAIN_DISABLED) expect(launch.join(' ')).toContain(`--disable ${f}`);
    expect(launch.join(' ')).not.toContain('--disable code_mode_host');
    // no key reaches it; the Codex home it signs in from does
    expect(spawn.env).toMatchObject({ openai: false, codexKey: false, anthropic: false });
    expect(spawn.env.codexHome).toMatch(/codex-home$/);
    // its own new, empty folder under the work root
    expect(path.dirname(spawn.cwd).toLowerCase()).toBe(s.workRoot.toLowerCase());
    expect(spawn.cwdEntries).toEqual([]);
    // owned before the first request, and its identity kept
    expect(s.calls.filter((c) => c[0] === 'own').map((c) => c[2])).toEqual([spawn.pid]);
    expect(s.brain.identity).toMatchObject({ pid: spawn.pid, createdAt: '133700000000000000' });
    const methods = s.sent().map((m) => m.method);
    expect(methods).toEqual(['initialize', 'initialized', 'account/read', 'config/read', 'thread/start', 'mcpServerStatus/list', 'experimentalFeature/list']);
    const thread = s.sent().find((m) => m.method === 'thread/start').params;
    expect(thread).toMatchObject({ model: 'gpt-6.1-terra', approvalPolicy: 'never', sandbox: 'read-only', baseInstructions: 'You are the voice.', ephemeral: true });
    expect(thread.cwd.toLowerCase()).toBe(spawn.cwd.toLowerCase());
    expect(thread.dynamicTools).toEqual(TOOLS.map((t) => ({ type: 'function', name: t.name, description: t.description, inputSchema: t.parameters, deferLoading: false })));
    expect(s.sent().find((m) => m.method === 'mcpServerStatus/list').params.threadId).toBe(`thread-${spawn.pid}`);
    // stopped: the process and its folder are gone
    await s.brain.stop();
    expect(await gone(spawn.pid)).toBe(true);
    expect(fs.existsSync(spawn.cwd)).toBe(false);
  });

  it('lists Codex\'s models for the settings\' picker: a call\'s launch and sign-in check, no thread and no turn, then the process and its folder are gone (2026-12-25)', async () => {
    const s = setup('ok', ['maya']);
    expect(await s.brain.models()).toEqual([
      { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ['low', 'high'], images: true },
      { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low'], effortNotes: { low: 'Fast' }, images: false },
    ]);
    const spawn = s.read().find((e) => e.event === 'spawn');
    expect(spawn.launch).toContain('mcp_servers.maya.enabled=false');
    expect(spawn.env).toMatchObject({ openai: false, codexKey: false, anthropic: false });
    expect(s.sent().map((m) => m.method)).toEqual(['initialize', 'initialized', 'account/read', 'model/list', 'model/list']);
    expect(await gone(spawn.pid)).toBe(true);
    expect(fs.existsSync(spawn.cwd)).toBe(false);
    // signed out: the reason, in the words a call gives, and the process gone too
    const out = setup('signed-out');
    await expect(out.brain.models()).rejects.toThrow('Codex is not signed in.');
    expect(await gone(out.read().find((e) => e.event === 'spawn').pid)).toBe(true);
  });

  it('streams a reply as it arrives, joining separate message blocks with a space', async () => {
    const s = setup();
    await s.brain.start(startOpts());
    const h = handlers();
    const answer = await s.brain.ask('hello', h.on, new AbortController().signal);
    expect(h.texts).toEqual(['Hi ', 'there.', ' Second block.']);
    expect(answer.text).toBe('Hi there. Second block.');
    const turn = s.sent().find((m) => m.method === 'turn/start').params;
    expect(turn).toMatchObject({ input: [{ type: 'text', text: 'hello' }], effort: 'low' });
  });

  it('keeps what Codex reported the thread runs with: the model and effort thread/start answered, then a model/rerouted', async () => {
    const s = setup();
    expect(s.brain.reported).toEqual({});
    await s.brain.start(startOpts());
    expect(s.brain.reported).toEqual({ model: 'gpt-6.1-terra', effort: 'low' });
    await s.brain.ask('reroute', handlers().on, new AbortController().signal);
    expect(s.brain.reported).toEqual({ model: 'gpt-6.2-sol', effort: 'low' });
    // a Codex that names neither: nothing is taken as reported (the configured values are not copied in)
    const quiet = setup('unreported');
    await quiet.brain.start(startOpts());
    expect(quiet.brain.reported).toEqual({});
  });

  it('answers a tool call through call() and gives its result back to Codex unchanged', async () => {
    const s = setup();
    const call = vi.fn(async () => 'Two agents are busy. say: "Two are busy."');
    await s.brain.start(startOpts(call));
    const h = handlers();
    const answer = await s.brain.ask('tool', h.on, new AbortController().signal);
    expect(call).toHaveBeenCalledWith('list_agents', { filter: 'busy' });
    expect(h.tools).toEqual(['list_agents']);
    const result = s.read().find((e) => e.event === 'tool-result').result;
    expect(result.result).toEqual({ contentItems: [{ type: 'inputText', text: 'Two agents are busy. say: "Two are busy."' }], success: true });
    expect(answer.text).toBe('Result: Two agents are busy. say: "Two are busy."');
  });

  // list 2 (2026-11-23): the claim check, the planner's for every brain (../voice/talk/claim-check.ts), on Codex's own items:
  // its dynamic tool calls reach the planner's call(), its agent messages stream through it
  it('behind the planner: a claim the last result contradicts, one with no tool, and one after arguments it sent as bad JSON each get the spoken correction; a true one does not', async () => {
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
    // Codex was handed the app's own result, unchanged; nothing of the correction reaches it
    expect(s.read().find((e) => e.event === 'tool-result').result.result).toEqual({ contentItems: [{ type: 'inputText', text: JSON.stringify({ status: 'refused', say: 'Dry run: nothing was done.' }) }], success: true });
    results.push({ status: 'done', say: 'Sent.' });
    const right = await turn('claim-after-tool');
    expect([right.r.text, right.heard.notes]).toEqual(['Let me check. I\'ve sent it to Kepler.', []]);
    expect((await turn('claim-no-tool')).r.text).toBe(`Done. I've messaged Kepler. ${NOTHING_DONE}`);
    const bad = await turn('claim-bad-args');
    expect(bad.r.text).toBe(`I'm sending it now. ${NOT_DONE}`);
    expect(bad.heard.notes).toEqual(['The model said it had done something, but the app\'s answer to list_agents was that nothing was done, so the voice said so.']);
    await planner.stop();
  });

  it('declines every server request that is not one of its tools: an approval, a tool it was not given, a namespaced tool', async () => {
    const s = setup();
    const call = vi.fn(async () => 'should not run');
    await s.brain.start(startOpts(call));
    const answer = await s.brain.ask('foreign', handlers().on, new AbortController().signal);
    expect(answer.text).toBe('done');
    expect(call).not.toHaveBeenCalled();
    const results = s.read().find((e) => e.event === 'foreign-results').results;
    for (const r of results) { expect(r.result).toBeUndefined(); expect(r.error.code).toBe(-32601); }
    expect(s.brain.declined).toEqual(['item/commandExecution/requestApproval', 'item/tool/call', 'item/tool/call']);
  });

  it('cuts a turn short on the signal, interrupting it in Codex, resolves with what was streamed, and takes the next request', async () => {
    const s = setup();
    await s.brain.start(startOpts());
    const ctl = new AbortController();
    const h = { texts: [] as string[], on: { text: (d: string) => { h.texts.push(d); ctl.abort(); }, tool: () => undefined } };
    const answer = await s.brain.ask('slow', h.on, ctl.signal);
    expect(answer.text).toBe('Thinking');
    const next = await s.brain.ask('hello', handlers().on, new AbortController().signal);
    expect(next.text).toBe('Hi there. Second block.');
    const interrupt = s.sent().find((m) => m.method === 'turn/interrupt');
    expect(interrupt.params).toMatchObject({ threadId: expect.stringMatching(/^thread-/), turnId: 'turn-1' });
    // an already aborted signal starts nothing
    const before = s.sent().filter((m) => m.method === 'turn/start').length;
    const ctl2 = new AbortController(); ctl2.abort();
    expect(await s.brain.ask('hello', handlers().on, ctl2.signal)).toEqual({ text: '' });
    expect(s.sent().filter((m) => m.method === 'turn/start').length).toBe(before);
  });

  it('a turn stopped before it said anything (joining halves, 2026-11-18): interrupted in Codex, resolves empty, and the next request goes at once', async () => {
    const s = setup();
    await s.brain.start(startOpts());
    const ctl = new AbortController();
    const asked = s.brain.ask('silent', handlers().on, ctl.signal);
    await waitFor(() => s.sent().some((m) => m.method === 'turn/start') || undefined);
    ctl.abort();
    expect(await asked).toEqual({ text: '' });
    const t0 = Date.now();
    expect((await s.brain.ask('hello', handlers().on, new AbortController().signal)).text).toBe('Hi there. Second block.');
    // not held behind the stopped turn's 5-second settling: Codex said it was interrupted
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(s.sent().filter((m) => m.method === 'turn/interrupt')).toHaveLength(1);
  });

  it('stops a turn that runs past its time limit and says so', async () => {
    const s = setup('ok', [], { turnMs: 300 });
    await s.brain.start(startOpts());
    await expect(s.brain.ask('slow', handlers().on, new AbortController().signal)).rejects.toThrow(/did not finish its reply within/);
    for (let i = 0; i < 20 && !s.sent().some((m) => m.method === 'turn/interrupt'); i++) await new Promise((r) => setTimeout(r, 50));
    expect(s.sent().find((m) => m.method === 'turn/interrupt').params.turnId).toBe('turn-1');
  });

  it('FIX1-6: after a timeout, the old turn\'s late text, tool call and completion never reach the next turn', async () => {
    const s = setup('ok', [], { turnMs: 300 });
    const call = vi.fn(async () => 'ran');
    await s.brain.start(startOpts(call));
    await expect(s.brain.ask('stale', handlers().on, new AbortController().signal)).rejects.toThrow(/did not finish its reply within/);
    const h = handlers();
    const next = await s.brain.ask('hello again', h.on, new AbortController().signal);
    expect(next.text).toBe('echo: hello again');
    expect(h.texts.join('')).not.toMatch(/LATE/);
    expect(h.tools).toEqual([]);
    expect(call).not.toHaveBeenCalled();
    // Codex still got an answer for the old turn's tool call: refused, nothing run
    const late = s.read().find((e) => e.event === 'late-tool-result').result;
    expect(late.result).toMatchObject({ success: false, contentItems: [{ type: 'inputText', text: expect.stringMatching(/spoke over this request.*request has ended.*nothing was run/) }] });
  });

  it('FIX1-6: after a cancel, the same: the next turn is handled only once its own id is known', async () => {
    const s = setup();
    const call = vi.fn(async () => 'ran');
    await s.brain.start(startOpts(call));
    const ctl = new AbortController();
    const first = { texts: [] as string[], on: { text: (d: string) => { first.texts.push(d); ctl.abort(); }, tool: () => undefined } };
    expect((await s.brain.ask('stale', first.on, ctl.signal)).text).toBe('Working');
    const h = handlers();
    const next = await s.brain.ask('hello again', h.on, new AbortController().signal);
    expect(next.text).toBe('echo: hello again');
    expect(h.tools).toEqual([]);
    expect(call).not.toHaveBeenCalled();
    expect(first.texts).toEqual(['Working']);
  }, 15_000);

  it('FIX1-5: the thread\'s instruction files are read from what Codex reports, and the owner\'s global AGENTS.md is said plainly, never read', async () => {
    const s = setup('global-agents');
    await s.brain.start(startOpts());
    expect(s.brain.notices).toEqual([expect.stringMatching(/^Codex loaded your global instructions file \(AGENTS\.md in your Codex folder\)/)]);
    expect(s.brain.notices[0]).not.toMatch(/codex-home|\\/);
    // nothing loaded: nothing said
    const clean = setup();
    await clean.brain.start(startOpts());
    expect(clean.brain.notices).toEqual([]);
  });

  it('FIX1-5: a Codex that does not report its instruction files: the global file is looked for by name only, and said when it is there', async () => {
    const s = setup('no-sources');
    const codexHome = path.join(path.dirname(s.workRoot), 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), 'stand-in, never read by the brain');
    const readSpy = vi.spyOn(fs, 'readFileSync');
    await s.brain.start(startOpts());
    expect(readSpy.mock.calls.some((c) => String(c[0]).toLowerCase().endsWith('agents.md'))).toBe(false);
    readSpy.mockRestore();
    expect(s.brain.notices).toEqual([expect.stringMatching(/^Your global Codex instructions file \(AGENTS\.md in your Codex folder\) is there, and this Codex does not say whether it loaded it/)]);
  });

  it('reports a failed turn in plain words', async () => {
    const s = setup();
    await s.brain.start(startOpts());
    await expect(s.brain.ask('fail', handlers().on, new AbortController().signal)).rejects.toThrow(/Codex could not answer \(stand-in failure\)/);
  });

  it('says so through onExit when the process ends by itself, and the turn in flight fails', async () => {
    const s = setup();
    const exits: string[] = [];
    s.brain.onExit = (why) => exits.push(why);
    await s.brain.start(startOpts());
    const pid = s.brain.identity!.pid;
    await expect(s.brain.ask('die', handlers().on, new AbortController().signal)).rejects.toThrow(/stopped while answering/);
    for (let i = 0; i < 50 && !exits.length; i++) await new Promise((r) => setTimeout(r, 50));
    expect(exits).toEqual(['The Codex voice brain ended by itself (exit code 3).']);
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
    const keyA = a.calls.find((c) => c[0] === 'own')![1], keyB = b.calls.find((c) => c[0] === 'own')![1];
    await a.brain.stop();
    expect(await gone(pa)).toBe(true);
    expect(alive(pb)).toBe(true);
    expect(a.calls.every((c) => c[1] === keyA)).toBe(true);
    expect(b.calls.some((c) => c[0] !== 'own')).toBe(false);
    expect(a.read().some((e) => e.event === 'stdin-closed')).toBe(true);
    expect(exits).toEqual([]); // asked to stop: not an exit by itself
    await a.brain.stop();
    expect((await b.brain.ask('hello', handlers().on, new AbortController().signal)).text).toBe('Hi there. Second block.');
    await b.brain.stop();
    expect(await gone(pb)).toBe(true);
    expect(b.calls.every((c) => c[1] === keyB)).toBe(true);
    const fresh = setup().brain;
    await fresh.stop();
    await expect(fresh.start(startOpts())).rejects.toThrow(/stopped/);
  });

  it('ends a process that does not leave when its input closes, by its own job and handle', async () => {
    const s = setup('stubborn', [], { stopGraceMs: 300 });
    await s.brain.start(startOpts());
    const pid = s.brain.identity!.pid;
    const key = s.calls.find((c) => c[0] === 'own')![1];
    await s.brain.stop();
    expect(await gone(pid)).toBe(true);
    expect(s.calls).toContainEqual(['force', key]);
  });
});

describe('the Codex voice brain refuses what it cannot confirm switched off, and leaves nothing running', () => {
  const refusedWith = async (mode: string, servers: string[], pattern: RegExp) => {
    const s = setup(mode, servers);
    await expect(s.brain.start(startOpts())).rejects.toThrow(pattern);
    for (const spawn of s.read().filter((e) => e.event === 'spawn')) expect(await gone(spawn.pid)).toBe(true);
    return s;
  };
  it('a feature it switched off that Codex reports on', () => refusedWith('hooks-on', [], /reports hooks on after it was switched off/));
  // Codex 0.169 keeps unified_exec on for every user; it only chooses the kind of command tool, and shell_tool decides
  // whether there is one. With shell_tool on too, or not reported at all, there may be a command tool: refused.
  it('unified_exec kept on while the command tool itself is on', () => refusedWith('unified-exec-shell-on', [], /reports shell_tool, unified_exec on after it was switched off/));
  it('unified_exec kept on while Codex does not report the command tool off', () => refusedWith('unified-exec-no-shell-row', [], /reports unified_exec on after it was switched off/));
  it('starts when unified_exec is kept on and Codex reports the command tool off', async () => {
    const s = setup('unified-exec-forced', []);
    try { await expect(s.brain.start(startOpts())).resolves.not.toThrow(); }
    finally { await s.brain.stop(); }
    const launch = s.read().find((e) => e.event === 'spawn')?.launch as string[];
    // still asked off at the launch, both of them: a Codex that honours it has neither
    for (const name of ['shell_tool', 'unified_exec']) expect(launch.some((a, i) => a === '--disable' && launch[i + 1] === name)).toBe(true);
  });
  it('an MCP server still on after a second launch', () => refusedWith('server-stays-on', ['maya'], /MCP servers of yours on for the voice brain after they were switched off \(maya\)/));
  it('a notify command still set', () => refusedWith('notify-set', [], /notify command/));
  it('a sandbox that is not read-only', () => refusedWith('sandbox-open', [], /not read-only/));
  it('Codex not signed in', () => refusedWith('signed-out', [], /Codex is not signed in/));
  it('an MCP server name that cannot be switched off safely, before anything starts', async () => {
    const s = await refusedWith('ok', ['bad name; rm'], /cannot be switched off safely/);
    expect(s.read()).toEqual([]);
  });

  it('switches off a server config.toml did not name and that Codex reports on, with one more launch before any thread', async () => {
    const s = setup('extra-server', ['maya']);
    await s.brain.start(startOpts());
    const spawns = s.read().filter((e) => e.event === 'spawn');
    expect(spawns).toHaveLength(2);
    expect(spawns[0].launch).not.toContain('mcp_servers.from_profile.enabled=false');
    expect(spawns[1].launch).toContain('mcp_servers.from_profile.enabled=false');
    expect(await gone(spawns[0].pid)).toBe(true);
    expect(s.brain.identity!.pid).toBe(spawns[1].pid);
    expect(s.sent().filter((m) => m.method === 'thread/start')).toHaveLength(1);
  });
});

describe('finding Codex and the runtime registry', () => {
  it('locate says in plain words that the CLI is missing, and start() then starts nothing', async () => {
    expect(locateCodexBrain({ PATH: '' }, () => undefined).missing).toEqual(['This voice call needs Codex. Install it, then check again.']);
    expect(locateCodexBrain({ AGENTIC_OS_VOICE_CODEX: 'C:\\nowhere\\codex.exe' }, () => { throw new Error('not asked'); }).missing).toEqual(['The Codex CLI named in AGENTIC_OS_VOICE_CODEX was not found.']);
    expect(locateCodexBrain({}, () => ({ path: 'C:\\x\\codex.cmd', needsShell: true })).missing[0]).toMatch(/Install Codex again/);
    expect(locateCodexBrain({}, () => ({ path: process.execPath, needsShell: false }))).toMatchObject({ missing: [] });
    const runtime = codexBrainRuntime({ find: (env) => locateCodexBrain(env, () => undefined) });
    expect(runtime.id).toBe('codex');
    expect(runtime.locate({}).missing[0]).toMatch(/needs Codex/);
    const brain = runtime.create();
    await expect(brain.start(startOpts())).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringMatching(/needs Codex/) });
  });

  it('gives the brain only the platform allow-list and the Codex home', () => {
    const env = codexBrainEnv({ PATH: 'p', SystemRoot: 'C:\\Windows', OPENAI_API_KEY: 'k', CODEX_API_KEY: 'k', HTTPS_PROXY: 'x', NODE_OPTIONS: '--require x', CODEX_HOME: 'C:\\h' });
    expect(env).toEqual({ PATH: 'p', SystemRoot: 'C:\\Windows', CODEX_HOME: 'C:\\h' });
  });

  it('holds Codex, Claude (package F2) and the local brain (2026-11-23), keyed by runtime id; any other runtime is said to be not available yet', () => {
    expect(BRAIN_RUNTIMES.map((r) => r.id)).toEqual(['codex', 'claude', 'local']);
    expect(brains.list().map((r) => r.id)).toEqual(['codex', 'claude', 'local']);
    expect(brains.get('codex')).toBe(BRAIN_RUNTIMES[0]);
    expect(brains.locate('cursor')).toEqual({ missing: ['Cursor (removed)'] });
    expect(brains.locate('grok')).toEqual({ missing: ['Grok cannot be a voice call\'s brain yet.'] });
    expect(() => brains.create('antigravity')).toThrow('Gemini cannot be a voice call\'s brain yet.');
    const stand = { id: 'codex' as const, locate: () => ({ missing: ['m'] }), create: () => { throw new Error('x'); } };
    expect(() => brainRegistry([stand, stand])).toThrow(/Two voice brains/);
    const broken = brainRegistry([{ ...stand, locate: () => { throw new Error('boom'); } }]);
    expect(broken.locate('codex').missing[0]).toMatch(/could not be checked on this PC \(boom\)/);
    expect(brainRegistry([stand]).locate('codex', {})).toEqual({ missing: ['m'] });
  });

  it('looks a CLI up off the service\'s thread: a status answers from the last lookup, a check or a start waits for a fresh one', async () => {
    const asked: string[] = [];
    let t = 1_000_000, answer: ResolvedBinary | undefined = { path: 'C:\\synthetic\\codex.exe', needsShell: false };
    const runtime = { id: 'codex' as const, locate: (_env: NodeJS.ProcessEnv, find?: (name: string) => ResolvedBinary | undefined) => { const b = find!('codex'); return { missing: b && !b.unavailableReason ? [] : [b?.unavailableReason ?? 'not found'] }; }, create: () => { throw new Error('x'); } };
    const reg = brainRegistry([runtime], { lookUp: async (name) => { asked.push(name); return answer; }, now: () => t });
    const flush = () => new Promise((r) => setTimeout(r, 0));
    // never looked up: said to be still looked for, and looked up in the background (once, however often it is asked)
    expect(reg.locate('codex', {}).missing).toEqual(['Lattice Aspect is still looking for codex on this PC. Check again in a moment.']);
    reg.locate('codex', {});
    await flush();
    expect(reg.locate('codex', {})).toEqual({ missing: [] });
    expect(asked).toEqual(['codex']);
    // a minute on: the last answer still, while it is looked up again
    answer = undefined; t += 61_000;
    expect(reg.locate('codex', {})).toEqual({ missing: [] });
    await flush();
    expect(reg.locate('codex', {})).toEqual({ missing: ['not found'] });
    // a check or a start waits for a fresh answer when the last one is old
    answer = { path: 'C:\\synthetic\\codex.exe', needsShell: false }; t += 61_000;
    expect(await reg.locateAsync('codex', {})).toEqual({ missing: [] });
    expect(asked).toEqual(['codex', 'codex', 'codex']);
    expect(await reg.locateAsync('cursor', {})).toEqual({ missing: ['Cursor (removed)'] });
  });
});
