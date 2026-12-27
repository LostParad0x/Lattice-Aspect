import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: async () => ({ state: 'gone' }) }));
vi.mock('../providers/common.js', async (original) => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import { ACK_LINES } from '../voice/talk/mouth.js';
import { brainSystem, turnText } from '../voice/talk/brain/system.js';
import { brainTools } from '../voice/talk/brain/tools.js';
import { withSwarm } from '../voice/actions.js';
import { LOCAL_BRAIN_RULES, LocalBrain, MAX_STEPS, TEXT_CALL_RETRY, TEXT_CALL_SAID, compactRequest, compactResult, localBrainRuntime, probeLocalServer } from '../voice/talk/brain/local.js';
import { ReplyFilter, parseTextToolCall } from '../voice/talk/brain/local-text.js';
import { NOTHING_DONE, NOT_DONE, NOT_YET } from '../voice/talk/claim-check.js';
import { BrainPlanner } from '../voice/talk/brain-planner.js';
import type { EarsOptions, Ears, EarsState } from '../voice/talk/ears.js';
import type { BrainAskHandlers, BrainTool, SpeechChunk, SpeechEngine, SpeechRequest, SpeechResult } from '../voice/talk/types.js';
import type { LocalEndpointConfig } from '../local/endpoints.js';
import { TALK_MIC, TALK_PROTOCOL, decodeTalkFrame, type TalkServerMessage } from '../../shared/voice-talk.js';
import { AUDIOCPP_LOADING_DETAIL, AudioCppHost } from '../voice/talk/speech/audiocpp-host.js';
import { AUDIOCPP_LOAD_TEXT, AudioCppEngine, loadAudioCppModel } from '../voice/talk/speech/audiocpp.js';
import type { ModuleId } from '../../shared/modules.js';
import type { TalkEndpointsView } from '../../shared/voice-talk-settings.js';
import { LOCAL_MODEL_TOOLS, MEDIA_TOOLS } from '../../shared/local-agent-tools.js';
import { fakeChatServer, type FakeChatServer } from './fixtures/fake-chat-server.js';
import { call as httpCall, testApp, waitFor } from './helpers.js';

/**
 * The local voice brain (2026-11-23; docs/voice/README.md, "A local model as the brain"): a model on this PC answers a talk
 * call through a Local models server, with the call's tools. Everything runs against a stand-in OpenAI-compatible server on
 * a loopback port (fixtures/fake-chat-server.ts): text streamed, a tool call streamed and its result fed back, a model that
 * never calls a tool, a tool call written as text, think tags and a reasoning field, a server that goes away mid-turn, a
 * slow first token. Then a whole talk turn through the service with the stand-in ears and mouth the session tests use. No
 * real model, CLI, speech server or microphone is started, and no data folder but each test's own is touched.
 */

const FAKE_AUDIOCPP = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fixtures', 'fake-audiocpp.mjs');
const servers: FakeChatServer[] = [];
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); for (const s of servers.splice(0)) await s.close(); });
async function server(o: Parameters<typeof fakeChatServer>[0] = {}) { const s = await fakeChatServer(o); servers.push(s); return s; }

const endpointOf = (s: FakeChatServer, over: Partial<LocalEndpointConfig> = {}): LocalEndpointConfig => ({ id: 'stand-in', label: 'Stand-in server', baseUrl: s.url, healthPath: '/v1/models', startTimeoutSec: 30, ...over });
const TOOLS: BrainTool[] = [
  { name: 'get_overview', description: 'Summary of the workspace.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'message_agent', description: 'Send a message to an agent.', parameters: { type: 'object', properties: { agent: { type: 'string' }, text: { type: 'string' } }, required: ['text'] } },
];
const NAMES = new Set(TOOLS.map((t) => t.name));

interface Heard { text: string[]; tools: string[]; notes: Array<[string, string | undefined]>; declined: string[] }
const handlers = (): BrainAskHandlers & { heard: Heard } => {
  const heard: Heard = { text: [], tools: [], notes: [], declined: [] };
  return { heard, text: (d) => heard.text.push(d), tool: (n) => heard.tools.push(n), note: (t, o) => heard.notes.push([t, o]), declined: (n) => heard.declined.push(n) };
};

async function brainOn(s: FakeChatServer, o: { endpoint?: Partial<LocalEndpointConfig>; model?: string; turnMs?: number; system?: string; tools?: BrainTool[] } = {}) {
  const ran: Array<[string, unknown]> = [];
  const b = new LocalBrain({ settings: { runtime: 'local', model: o.model ?? '', effort: '', endpoint: 'stand-in' }, localEndpoints: () => [endpointOf(s, o.endpoint)] }, { ...(o.turnMs ? { turnMs: o.turnMs } : {}) });
  await b.start({ system: o.system ?? 'You are the voice.', tools: o.tools ?? TOOLS, call: async (name, args) => { ran.push([name, args]); return JSON.stringify({ status: 'answer', say: `Ran ${name}.`, data: { teams: 2 } }); } });
  cleanup.push(() => b.stop());
  return { b, ran };
}
const ask = (b: LocalBrain, text: string, signal = new AbortController().signal) => { const h = handlers(); return b.ask(text, h, signal).then((a) => ({ a, h })); };
/** The local brain behind the planner, as a talk call runs it: since list 2 (2026-11-23) the claim check is the planner's,
 * for every brain (../voice/talk/claim-check.ts). The call's tool() is a stand-in answering from `results`, in turn. */
async function plannerOn(s: FakeChatServer, results: Array<Record<string, unknown>> = []) {
  const b = new LocalBrain({ settings: { runtime: 'local', model: '', effort: '', endpoint: 'stand-in' }, localEndpoints: () => [endpointOf(s)] });
  const planner = new BrainPlanner({ brain: b });
  cleanup.push(() => planner.stop());
  const ran: Array<[string, unknown]> = [];
  const turn = async (request: string) => {
    const heard: Heard = { text: [], tools: [], notes: [], declined: [] };
    const a = await planner.run({ request, transcript: [], pending: [], recent: [], ui: '', state: '{}' }, async (name, args) => { ran.push([name, args]); return results.shift() ?? { status: 'done', say: 'Done.' }; }, new AbortController().signal, undefined, { text: (d) => heard.text.push(d), tool: (n) => heard.tools.push(n), note: (t, o) => heard.notes.push([t, o]) });
    return { a, h: { heard } };
  };
  return { b, ran, results, turn };
}

// ---------------------------------------------------------------- the text filter

describe('what a local model writes, made safe to speak', () => {
  const run = (deltas: string[], holdAll = false) => { const out: string[] = []; const f = new ReplyFilter((t) => out.push(t), NAMES, holdAll); for (const d of deltas) f.push(d); const end = f.end(); return { out, end, spoken: out.join('') }; };

  it('thinking between tags is never spoken, however the stream splits the tags, and plain words stream at once', () => {
    const r = run(['<thi', 'nk>The owner wants the ', 'overview.</th', 'ink>Two teams are ', 'working.']);
    expect(r.spoken).toBe('Two teams are working.');
    expect(r.out.length).toBeGreaterThan(1);
    expect(r.end).toMatchObject({ leaked: false, orphan: false });
    expect(run(['Sure. <thinking>hidden</thinking>Done thinking.']).spoken).toBe('Sure. Done thinking.');
    // an unclosed block is all thinking
    expect(run(['<think>still going']).spoken).toBe('');
  });

  it('a closing tag with no opening one: dropped when nothing was said yet; said to have leaked when some was', () => {
    // a reply that begins the way a call or a tag does is held, so thinking that begins so is never said
    const early = run(['[delivery: calm] ', '<reflect>the user asks', '</think>', 'Here you go.']);
    expect(early.spoken).toBe('Here you go.');
    expect(early.end).toMatchObject({ orphan: true, leaked: false });
    const late = run(['I should check the overview first. ', 'Then answer.</think>Two teams.']);
    expect(late.end).toMatchObject({ orphan: true, leaked: true });
    expect(late.out.at(-1)).toBe('Two teams.');
    // after a leak the brain holds whole steps: nothing goes out until the end
    const held: string[] = []; const f = new ReplyFilter((t) => held.push(t), NAMES, true);
    f.push('Thinking about it.</think>'); f.push('The answer.');
    expect(held).toEqual([]);
    f.end();
    expect(held.join('')).toBe('The answer.');
  });

  it('a tool call written as text is held and found, in every shape local models write; text that only looks like one is said at the end', () => {
    const shapes: Array<[string, string]> = [
      ['<tool_call>\n{"name": "get_overview", "arguments": {}}\n</tool_call>', 'get_overview'],
      ['[TOOL_CALLS] [{"name": "message_agent", "arguments": {"text": "hi"}}]', 'message_agent'],
      ['[TOOL_CALLS]message_agent[ARGS]{"text": "hi"}', 'message_agent'],
      ['```json\n{"name": "get_overview", "parameters": {}}\n```', 'get_overview'],
      ['{"function": {"name": "message_agent", "arguments": "{\\"text\\": \\"hi\\"}"}}', 'message_agent'],
      ['<|python_tag|>{"name": "get_overview", "parameters": {}}', 'get_overview'],
      ['<function=message_agent>{"text": "hi"}</function>', 'message_agent'],
      ['get_overview({})', 'get_overview'],
    ];
    for (const [text, name] of shapes) {
      const halves = [text.slice(0, 7), text.slice(7)];
      const r = run(halves);
      expect([text, r.spoken, r.end.textCall?.name]).toEqual([text, '', name]);
    }
    expect(parseTextToolCall('{"name": "message_agent", "arguments": {"text": "hi"}}', NAMES)).toEqual({ name: 'message_agent', args: { text: 'hi' } });
    // a call marker in the middle of a reply: the words before it are said, the call is held
    const mid = run(['Let me check that. ', '<tool_call>{"name":"get_overview","arguments":{}}</tool_call>']);
    expect(mid.spoken).toBe('Let me check that. ');
    expect(mid.end.textCall?.name).toBe('get_overview');
    // not calls: said, whole, at the end
    expect(run(['{"name": "Ada"} is how it is written.']).spoken).toBe('{"name": "Ada"} is how it is written.');
    expect(run(['[laughs] That one is funny.']).spoken).toBe('[laughs] That one is funny.');
    expect(run(['A list [1] and a < sign.']).spoken).toBe('A list [1] and a < sign.');
    // the delivery line is waited for and passed on (the mouth takes it off)
    expect(run(['[deliv', 'ery: warm] Hello there.']).spoken).toBe('[delivery: warm] Hello there.');
  });

  it('older turns are kept compact: the owner\'s words only, and each result\'s status and say line', () => {
    const text = turnText({ request: 'what needs me', transcript: [], pending: [], recent: [], state: '{"teams":[]}' });
    expect(compactRequest(text)).toBe('The owner said: "what needs me"');
    expect(compactResult(JSON.stringify({ status: 'answer', say: 'Two teams.', data: { long: 'x'.repeat(3000) } }))).toBe('{"status":"answer","say":"Two teams."}');
  });
});

// ---------------------------------------------------------------- the brain against a stand-in server

describe('the local brain against a stand-in OpenAI-compatible server', () => {
  it('streams text, calls a tool through call(), feeds its result back and streams the answer; loopback, no key, the real window', async () => {
    const s = await server({ script: [
      { pieces: [{ tool: { name: 'get_overview', args: {} } }] },
      { pieces: [{ text: '[delivery: warm] Two teams ' }, { text: 'are working.' }] },
    ] });
    const { b, ran } = await brainOn(s);
    expect(b.reported.model).toBe('stand-in-8b');
    expect(b.notices[0]).toMatch(/^The local brain uses Stand-in server at 127\.0\.0\.1:\d+ with stand-in-8b, at a 65,536-token window \(from the server’s \/props\)\. Its instructions and tools add \d+ KB to each request, about [\d,]+ tokens\.$/);
    const { a, h } = await ask(b, 'how are the teams doing');
    expect(a.text).toBe('[delivery: warm] Two teams are working.');
    expect(h.heard.text.join('')).toBe('[delivery: warm] Two teams are working.');
    expect(h.heard.tools).toEqual(['get_overview']);
    expect(ran).toEqual([['get_overview', {}]]);
    const [first, second] = s.chats();
    expect(first).toMatchObject({ model: 'stand-in-8b', stream: true, tool_choice: 'auto' });
    expect(first.tools.map((t: any) => [t.type, t.function.name])).toEqual([['function', 'get_overview'], ['function', 'message_agent']]);
    expect(first.messages[0]).toEqual({ role: 'system', content: `You are the voice.${LOCAL_BRAIN_RULES}` });
    // the reply's room is a fifth of the window the server serves, never a figure of the app's own
    expect(first.max_tokens).toBe(13107);
    // the tool's result went back as its tool message, paired with the call
    expect(second.messages.slice(-2)).toEqual([
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'get_overview', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_0', content: JSON.stringify({ status: 'answer', say: 'Ran get_overview.', data: { teams: 2 } }) },
    ]);
    // no key is ever sent, and nothing but this server was asked
    for (const r of s.requests) expect(r.headers.authorization).toBeUndefined();
    expect(new Set(s.requests.map((r) => r.path))).toEqual(new Set(['/v1/models', '/props', '/v1/chat/completions']));
    // the next turn carries the first, compact
    await ask(b, 'thanks');
    const third = s.chats()[2];
    expect(third.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
    expect(third.messages[3].content).toBe('{"status":"answer","say":"Ran get_overview."}');
  });

  // since list 2 (2026-11-23) both checks are the planner's, for every brain (../voice/talk/claim-check.ts); these run the
  // local brain behind the planner, as a call does, and keep exactly the expectations they had when the checks were its own
  it('a model that answers as if it acted, without calling a tool: said plainly, in the reply and the activity; nothing runs', async () => {
    const s = await server({ script: [{ pieces: [{ text: 'Okay, I\'ve sent the message to Kepler.' }] }] });
    const p = await plannerOn(s);
    const { a, h } = await p.turn('message Kepler to rerun the tests');
    expect(p.ran).toEqual([]);
    expect(a.text).toBe(`Okay, I've sent the message to Kepler. ${NOTHING_DONE}`);
    expect(h.heard.text.join('')).toBe(`Okay, I've sent the message to Kepler. ${NOTHING_DONE}`);
    expect(h.heard.notes).toEqual([['The model answered as if it had done something, but it called no tool, so nothing was done in the app.', 'refused']]);
    // a plain answer with no claim is left alone
    s.script.push({ pieces: [{ text: 'Two teams are working.' }] });
    const plain = await p.turn('how are things');
    expect([plain.a.text, plain.h.heard.notes]).toEqual(['Two teams are working.', []]);
    // the correction is kept in the brain's own history with the reply it followed, as before
    expect(s.chats()[1].messages.filter((m: any) => m.role === 'assistant').at(-1)).toEqual({ role: 'assistant', content: `Okay, I've sent the message to Kepler. ${NOTHING_DONE}` });
  });

  // 2026-11-23: in the director's text check a 9B model called media_create, was answered "Dry run: nothing was done", and
  // still said it had started the picture
  it('a claim the turn\'s last tool result contradicts gets a short spoken correction and an activity line; nothing is blocked or rewritten', async () => {
    const s = await server({ script: [
      { pieces: [{ tool: { name: 'message_agent', args: { text: 'make a picture' } } }] },
      { pieces: [{ text: 'Great, I\'ve started the picture for you.' }] },
    ] });
    const p = await plannerOn(s);
    // a dry run: refused, "nothing was done"
    p.results.push({ status: 'refused', say: 'Dry run: this check runs no action, so message_agent was not run and nothing was done.' });
    const dry = await p.turn('make me a picture of a lighthouse');
    expect(dry.a.text).toBe(`Great, I've started the picture for you. ${NOT_DONE}`);
    expect(dry.h.heard.text.join('')).toBe(`Great, I've started the picture for you. ${NOT_DONE}`);
    expect(dry.h.heard.notes).toEqual([['The model said it had done something, but the app\'s answer to message_agent was that nothing was done, so the voice said so.', 'refused']]);
    // a change that waits for the owner's yes, claimed as under way
    s.script.push({ pieces: [{ tool: { name: 'message_agent', args: { text: 'hi' } } }] }, { pieces: [{ text: 'It\'s on its way to Kepler now.' }] });
    p.results.push({ status: 'needs-confirmation', say: 'Send "hi" to Kepler?', pendingId: 'p1' });
    const waiting = await p.turn('tell Kepler hi');
    expect(waiting.a.text).toBe(`It's on its way to Kepler now. ${NOT_YET}`);
    expect(waiting.h.heard.notes).toEqual([['The model said it had done something, but message_agent waits for your yes, so nothing has happened yet; the voice said so.', 'refused']]);
    // the dry run's turn is kept with its correction: the next request carried it
    expect(s.chats()[2].messages.filter((m: any) => m.role === 'assistant' && typeof m.content === 'string').at(-1).content).toBe(`Great, I've started the picture for you. ${NOT_DONE}`);
    // the same change, said truthfully: left alone
    s.script.push({ pieces: [{ tool: { name: 'message_agent', args: { text: 'hi' } } }] }, { pieces: [{ text: 'I\'ve queued it; it waits for your yes.' }] });
    p.results.push({ status: 'needs-confirmation', say: 'Send "hi" to Kepler?', pendingId: 'p2' });
    const honest = await p.turn('tell Kepler hi');
    expect([honest.a.text, honest.h.heard.notes]).toEqual(['I\'ve queued it; it waits for your yes.', []]);
    // a result that says it was done: a claim is the truth
    s.script.push({ pieces: [{ tool: { name: 'message_agent', args: { text: 'hi' } } }] }, { pieces: [{ text: 'I\'ve sent it.' }] });
    p.results.push({ status: 'done', say: 'Sent to Kepler.' });
    const done = await p.turn('tell Kepler hi');
    expect([done.a.text, done.h.heard.notes]).toEqual(['I\'ve sent it.', []]);
    // a refusal answered truthfully: nothing added
    s.script.push({ pieces: [{ tool: { name: 'message_agent', args: { text: 'hi' } } }] }, { pieces: [{ text: 'That did not go through: Kepler is paused.' }] });
    p.results.push({ status: 'refused', say: 'Kepler is paused.' });
    const plain = await p.turn('tell Kepler hi');
    expect([plain.a.text, plain.h.heard.notes]).toEqual(['That did not go through: Kepler is paused.', []]);
    // a call the brain answers itself (a tool it was not given) counts as nothing done, and only the words after it are judged
    s.script.push({ pieces: [{ text: 'Done! ' }, { tool: { name: 'delete_everything', args: {} } }] }, { pieces: [{ text: 'I\'m sending it now.' }] });
    const own = await p.turn('do it');
    expect(own.a.text).toBe(`Done! I'm sending it now. ${NOT_DONE}`);
    expect(own.h.heard.notes.map((n) => n[0])).toEqual(['The model called delete_everything, which is not one of its tools, so nothing was run.', 'The model said it had done something, but the app\'s answer to delete_everything was that nothing was done, so the voice said so.']);
  });

  it('a turn the brain settled itself (a tool call written as text twice) gets no second correction from the planner', async () => {
    const s = await server({ script: [{ pieces: [{ text: 'Done! <tool_call>{"name": "message_agent", "arguments": {"text": "x"}}</tool_call>' }] }, { pieces: [{ text: '{"name": "message_agent", "arguments": {"text": "x"}}' }] }] });
    const p = await plannerOn(s);
    const { a, h } = await p.turn('tell Kepler x');
    expect(a.text).toBe(`Done! ${TEXT_CALL_SAID}`);
    expect(h.heard.notes.map((n) => n[0])).toEqual(['The model wrote a call to message_agent as text instead of calling the tool, so it was not run.', 'The model wrote a call to message_agent as text instead of calling the tool, so it was not run.']);
  });

  it('a tool call written as text: never spoken or run; the model is asked once to call it properly, then the voice says nothing was done', async () => {
    const written = '<tool_call>{"name": "message_agent", "arguments": {"text": "rerun"}}</tool_call>';
    const s = await server({ script: [{ pieces: [{ text: written.slice(0, 12) }, { text: written.slice(12) }] }, { pieces: [{ text: '{"name": "message_agent", "arguments": {"text": "rerun"}}' }] }] });
    const { b, ran } = await brainOn(s);
    const { a, h } = await ask(b, 'tell Kepler to rerun');
    expect(ran).toEqual([]);
    expect(h.heard.text.join('')).toBe(TEXT_CALL_SAID);
    expect(a.text).toBe(TEXT_CALL_SAID);
    expect(h.heard.text.join('')).not.toMatch(/tool_call|message_agent|\{/);
    expect(h.heard.notes).toEqual([
      ['The model wrote a call to message_agent as text instead of calling the tool, so it was not run.', 'refused'],
      ['The model wrote a call to message_agent as text instead of calling the tool, so it was not run.', 'refused'],
    ]);
    expect(s.chats()[1].messages.at(-1)).toEqual({ role: 'user', content: TEXT_CALL_RETRY });
    // asked again, it calls the tool the proper way: that one runs
    s.script.push({ pieces: [{ text: '[TOOL_CALLS] [{"name": "get_overview", "arguments": {}}]' }] }, { pieces: [{ tool: { name: 'get_overview', args: {} } }] }, { pieces: [{ text: 'Two teams.' }] });
    const again = await ask(b, 'how are the teams');
    expect(ran).toEqual([['get_overview', {}]]);
    expect(again.a.text).toBe('Two teams.');
  });

  it('thinking is never spoken: a reasoning field, think tags around the answer, and think tags before a tool call', async () => {
    const s = await server({ script: [
      { pieces: [{ reasoning: 'The owner wants teams. ' }, { text: '<think>Let me call get_overview.</think>' }, { tool: { name: 'get_overview', args: {} } }] },
      { pieces: [{ reasoning: 'Two teams.' }, { text: '<think>Answer briefly.</th' }, { text: 'ink>Two teams are working.' }] },
    ] });
    const { b } = await brainOn(s);
    const { a, h } = await ask(b, 'how are the teams');
    expect(h.heard.text.join('')).toBe('Two teams are working.');
    expect(a.text).toBe('Two teams are working.');
    // the history keeps no thinking either
    s.script.push({ pieces: [{ text: 'Sure.' }] });
    await ask(b, 'thanks');
    expect(JSON.stringify(s.chats()[2].messages)).not.toMatch(/Let me call|Answer briefly|owner wants/);
  });

  it('the server goes away mid-turn: the turn fails in plain words, what arrived stays said, and no half-sent tool call runs', async () => {
    const s = await server({ script: [{ pieces: [{ text: 'Let me look. ' }, { tool: { name: 'message_agent', args: { text: 'x'.repeat(40) } } }, { delayMs: 150, die: true }] }] });
    const { b, ran } = await brainOn(s);
    const h = handlers();
    await expect(b.ask('message Kepler', h, new AbortController().signal)).rejects.toThrow(/closed the connection in the middle of its reply.*no tool call from it was run/);
    expect(ran).toEqual([]);
    expect(h.heard.text.join('')).toBe('Let me look. ');
    // the brain is still there for the next request once the server answers again
    s.script.push({ pieces: [{ text: 'Back again.' }] });
    expect((await ask(b, 'are you there')).a.text).toBe('Back again.');
  });

  it('a slow first token is waited for within the turn\'s limit; past it the turn stops with a plain reason', async () => {
    const s = await server({ script: [{ pieces: [{ delayMs: 600, text: 'Here at last.' }] }] });
    const { b } = await brainOn(s, { turnMs: 3000 });
    expect((await ask(b, 'hello')).a.text).toBe('Here at last.');
    s.script.push({ pieces: [{ delayMs: 2500, text: 'Too late.' }] });
    const slow = await brainOn(s, { turnMs: 800 });
    const h = handlers();
    await expect(slow.b.ask('hello', h, new AbortController().signal)).rejects.toThrow('The local model did not finish its reply within 1 seconds; the turn was stopped.');
    expect(h.heard.text).toEqual([]);
  });

  it('the owner speaks over the turn: it ends at once with what was said, and a tool call it makes after that is never run', async () => {
    const s = await server({ script: [{ pieces: [{ text: 'Starting to answer. ' }, { delayMs: 1500, tool: { name: 'message_agent', args: { text: 'late' } } }] }] });
    const { b, ran } = await brainOn(s);
    const ctl = new AbortController(), h = handlers();
    const asked = b.ask('message Kepler', h, ctl.signal);
    await waitFor(() => h.heard.text.length > 0 || undefined);
    const t0 = Date.now();
    ctl.abort();
    expect((await asked).text).toBe('Starting to answer.');
    expect(Date.now() - t0).toBeLessThan(500);
    await new Promise((r) => setTimeout(r, 1700));
    expect(ran).toEqual([]);
    // a turn stopped before it did anything is left out of what the next request carries
    s.script.push({ pieces: [{ text: 'Okay.' }] });
    await ask(b, 'never mind');
    expect(s.chats().at(-1).messages.map((m: any) => m.role)).toEqual(['system', 'user']);
  });

  it('a model that calls tools without end is stopped after a bounded number of steps, said in the activity', async () => {
    const s = await server({ script: Array.from({ length: MAX_STEPS }, () => ({ pieces: [{ tool: { name: 'get_overview', args: {} } }] })) });
    const { b, ran } = await brainOn(s);
    const { a, h } = await ask(b, 'loop');
    expect(ran).toHaveLength(MAX_STEPS);
    // settled by the brain itself: the planner's claim check adds nothing to it
    expect(a.settled).toBe(true);
    expect(h.heard.notes.at(-1)).toEqual([`The model called tools ${MAX_STEPS} times in a row without answering, so the turn was stopped.`, 'failed']);
  });

  it('arguments that are not a JSON object, and a tool it was not given: not run, said in the activity, answered to the model', async () => {
    const s = await server({ script: [{ pieces: [{ tool: { name: 'message_agent', args: 'not an object' } }, { tool: { name: 'delete_everything', args: {} } }] }, { pieces: [{ text: 'I could not do that.' }] }] });
    const { b, ran } = await brainOn(s);
    const { h } = await ask(b, 'do it');
    expect(ran).toEqual([]);
    expect(h.heard.notes.map((n) => n[0])).toEqual(['The model\'s call to message_agent had arguments that were not a JSON object, so it was not run.', 'The model called delete_everything, which is not one of its tools, so nothing was run.']);
    // each told to the claim check as a call answered without running it (the planner's, since list 2)
    expect(h.heard.declined).toEqual(['message_agent', 'delete_everything']);
    expect(s.chats()[1].messages.filter((m: any) => m.role === 'tool').map((m: any) => JSON.parse(m.content).status)).toEqual(['refused', 'refused']);
  });

  it('history is fitted to the window the server reports: a small window drops the oldest turns, a long one keeps them all', async () => {
    const small = await server({ nCtx: 2048 });
    const tight = await brainOn(small, { system: 'Voice.', tools: TOOLS.slice(0, 1) });
    const notes: string[] = [];
    for (let i = 0; i < 6; i++) { small.script.push({ pieces: [{ text: `Answer ${i} ${'words '.repeat(60)}` }] }); const { h } = await ask(tight.b, `question ${i} ${'more '.repeat(60)}`); notes.push(...h.heard.notes.map((n) => n[0])); }
    const last = small.chats().at(-1);
    expect(JSON.stringify(last).length).toBeLessThan(1024 * 3 + 200);
    expect(last.messages.filter((m: any) => m.role === 'user').length).toBeLessThan(6);
    expect(notes.some((n) => /window was full, so the \d+ oldest turns? (was|were) left out/.test(n))).toBe(true);
    const long = await server({ nCtx: 262144 });
    const roomy = await brainOn(long, { system: 'Voice.', tools: TOOLS.slice(0, 1) });
    for (let i = 0; i < 6; i++) { long.script.push({ pieces: [{ text: `Answer ${i} ${'words '.repeat(60)}` }] }); await ask(roomy.b, `question ${i} ${'more '.repeat(60)}`); }
    expect(long.chats().at(-1).messages.filter((m: any) => m.role === 'user')).toHaveLength(6);
    expect(roomy.b.kept).toBe(6);
  });

  it('the window: the owner\'s figure first, then /props, then the model list, then the launch settings; none at all refuses', async () => {
    const s = await server({ nCtx: 32768, models: [{ id: 'm', meta: { n_ctx: 16384 } }] });
    const probe = async (over: Partial<LocalEndpointConfig> = {}) => { const p = await probeLocalServer(endpointOf(s, over)); return p.ok ? p.window : p.problem; };
    expect(await probe({ windowTokens: 200000 })).toEqual({ tokens: 200000, source: 'owner' });
    expect(await probe()).toEqual({ tokens: 32768, source: 'server' });
    s.nCtx = undefined;
    expect(await probe()).toEqual({ tokens: 16384, source: 'model list' });
    s.models = [{ id: 'm' }];
    expect(await probe({ contextTokens: 131072 })).toEqual({ tokens: 131072, source: 'launch settings' });
    expect(await probe()).toBeUndefined();
    const b = new LocalBrain({ settings: { runtime: 'local', model: '', effort: '', endpoint: 'stand-in' }, localEndpoints: () => [endpointOf(s)] });
    await expect(b.start({ system: 'x', tools: TOOLS, call: async () => '' })).rejects.toThrow(/did not say how long a context window it serves/);
  });

  it('only a loopback server the Local models list holds, never with a key: each refusal said plainly, before anything is sent', async () => {
    const s = await server();
    const start = (c: ConstructorParameters<typeof LocalBrain>[0]) => new LocalBrain(c).start({ system: 'x', tools: TOOLS, call: async () => '' });
    await expect(start({ settings: { runtime: 'local', model: '', effort: '', endpoint: '' }, localEndpoints: () => [] })).rejects.toThrow(/No local model server is running\. Set one up and start it in Local models/);
    await expect(start({ settings: { runtime: 'local', model: '', effort: '', endpoint: 'gone' }, localEndpoints: () => [endpointOf(s)] })).rejects.toThrow(/not in Local models’ list now/);
    await expect(start({ settings: { runtime: 'local', model: '', effort: '', endpoint: 'stand-in' }, localEndpoints: () => [endpointOf(s, { baseUrl: 'http://192.168.1.20:8080' })] })).rejects.toThrow(/is not on this PC \(127\.0\.0\.1\)/);
    await expect(start({ settings: { runtime: 'local', model: 'other-model', effort: '', endpoint: 'stand-in' }, localEndpoints: () => [endpointOf(s)] })).rejects.toThrow(/does not serve the model other-model \(it lists stand-in-8b\)/);
    s.modelsStatus = 401;
    await expect(start({ settings: { runtime: 'local', model: '', effort: '', endpoint: 'stand-in' }, localEndpoints: () => [endpointOf(s, { keyEnv: 'STRATA_API_KEY' })] })).rejects.toThrow(/asks for an API key\. The voice brain sends none/);
    expect(s.chats()).toEqual([]);
    for (const r of s.requests) expect(r.headers.authorization).toBeUndefined();
    // a server that leaves the list during the call: the next turn is refused, nothing sent
    s.modelsStatus = 200;
    let list = [endpointOf(s)];
    const b = new LocalBrain({ settings: { runtime: 'local', model: '', effort: '', endpoint: 'stand-in' }, localEndpoints: () => list });
    await b.start({ system: 'x', tools: TOOLS, call: async () => '' });
    list = [];
    await expect(b.ask('hello', handlers(), new AbortController().signal)).rejects.toThrow(/not in Local models’ list now/);
    expect(s.chats()).toEqual([]);
  });

  it('a server that refuses tool calling is named, with what it needs', async () => {
    const s = await server({ script: [{ pieces: [], status: 500, body: '{"error":{"message":"tools param requires --jinja flag"}}' }] });
    const { b } = await brainOn(s);
    await expect(b.ask('hello', handlers(), new AbortController().signal)).rejects.toThrow(/refused tool calling, so the voice cannot use the app's tools on it \(llama\.cpp needs --jinja\)/);
  });

  it('the runtime: locate answers from its last reading and says it is still checking first; locateAsync reads afresh', async () => {
    const s = await server();
    const rt = localBrainRuntime();
    const c = { settings: { runtime: 'local' as const, model: '', effort: '', endpoint: 'stand-in' }, localEndpoints: () => [endpointOf(s)] };
    expect(rt.locate({}, undefined, c)).toEqual({ missing: ['Lattice Aspect is still checking the local model server. Check again in a moment.'] });
    expect(await rt.locateAsync!({}, c)).toEqual({ missing: [] });
    expect(rt.locate({}, undefined, c)).toEqual({ missing: [] });
    expect(rt.locate({}, undefined, { ...c, localEndpoints: () => [] })).toMatchObject({ needs: 'local-server' });
    await s.close();
    expect(await rt.locateAsync!({}, c)).toMatchObject({ missing: [expect.stringMatching(/is not running at 127\.0\.0\.1:\d+\./), expect.stringMatching(/one press there sets one up/)], needs: 'local-server' });
  });

  it('is given the whole list a call gives, the Local models and Image and video actions included, as function tools with their JSON Schema, as the Codex and Claude brains are', async () => {
    const s = await server({ script: [{ pieces: [{ text: 'Nothing is running.' }], finish: 'stop' }] });
    const tools = brainTools(() => true);
    const { b } = await brainOn(s, { tools });
    await ask(b, 'what is running');
    const sent = s.chats()[0].tools as Array<{ type: string; function: { name: string; description: string; parameters: unknown } }>;
    expect(sent.map((t) => t.function.name)).toEqual(tools.map((t) => t.name));
    expect(sent.every((t) => t.type === 'function' && typeof t.function.parameters === 'object')).toBe(true);
    for (const name of [...MEDIA_TOOLS, ...LOCAL_MODEL_TOOLS]) expect(sent.some((t) => t.function.name === name), name).toBe(true);
  });

  it('what the local brain adds to each request, measured: the real instructions and the real action list', () => {
    const tools = brainTools(() => true);
    const system = `${brainSystem({ local: true })}${LOCAL_BRAIN_RULES}`;
    const wire = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    const sys = Buffer.byteLength(system), list = Buffer.byteLength(JSON.stringify(wire)), rules = Buffer.byteLength(LOCAL_BRAIN_RULES);
    const turn = Buffer.byteLength(turnText({ request: 'what needs me', transcript: [], pending: [], recent: [], ui: 'team Atlas', state: '{"teams":[]}' }));
    console.log(`[local voice brain] each request carries the instructions, ${sys} bytes (the local rules add ${rules}), and the tool list, ${list} bytes (${tools.length} tools): ${sys + list} bytes, about ${Math.round((sys + list) / 3.5)} tokens; a turn's own message with an empty state is ${turn} bytes`);
    expect(rules).toBeLessThan(400);
    // 32,000 until the Watcher's and room wake-ups' actions met on the cockpit branch (2026-11-23): 32,726 together after
    // their wording was tightened, so the cap is that plus a small margin. It is the next build's warning, not room to fill.
    // 34,000 since 2026-11-25: Model Intelligence's compare action took it to 33,336, and the owner's word on the 336
    // bytes over was "which is nothing" (docs/DECISIONS.md).
    // Flat whole list is always sent to Codex and Claude Code brains (neither supports `retool`) and to the local brain
    // when `AGENTIC_OS_VOICE_TOOLS=all` switches off grouped mode. In grouped mode (local brain default), Swarm adds
    // 0 bytes when orchestration is off (v1, `main`, or switch off), +75 bytes per non-Swarm turn when orchestration is on
    // before the `swarm` group loads (+56 in `load_actions` + 19 for `native-workspace` in `open_panel`), and +1,009 bytes
    // vs Swarm-off once the `swarm` group is loaded for the rest of the call. Both Swarm-off (33,030) and Swarm-on (33,983)
    // stay under the 34,000-byte flat budget.
    expect(sys + list).toBeLessThan(34_000);
    const swarmTools = brainTools(withSwarm(() => true));
    const swarmWire = swarmTools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    expect(sys + Buffer.byteLength(JSON.stringify(swarmWire))).toBeLessThan(34_000);
  });
});

// ---------------------------------------------------------------- a whole talk turn through the service

class ScriptedEars implements Ears {
  state: EarsState = 'idle'; speaking = false;
  constructor(readonly o: EarsOptions) {}
  async start() { this.state = 'listening'; }
  accept() { /* frames are not heard here */ }
  reset() { this.speaking = false; }
  async stop() { this.state = 'stopped'; }
  say(text: string) { this.speaking = true; this.o.events.speechStart(Date.now()); this.speaking = false; const now = Date.now(); this.o.events.speechEnd({ text, words: text.split(/\s+/).length, speechMs: 600, endedAt: now, heardAt: now, transcriptMs: 0, decodeMs: 0, startedAt: now - 600 }); }
}

class StandInEngine implements SpeechEngine {
  readonly id = 'openai-compatible' as const;
  readonly cues = 'inline' as const;
  readonly requests: SpeechRequest[] = [];
  async health() { return null; }
  async voices() { return []; }
  async speak(req: SpeechRequest, chunk: SpeechChunk, signal: AbortSignal): Promise<SpeechResult> {
    this.requests.push(req);
    const pcm = Buffer.alloc(480);
    if (!signal.aborted) chunk(pcm, 24_000);
    return { samples: 240, rate: 24_000, aborted: signal.aborted };
  }
  said() { return this.requests.map((r) => r.text).filter((t) => !ACK_LINES.some((a) => t.endsWith(a))); }
}

const PC = { door: false, pageId: 'pagepagepagepage01' };

function talkApp(s: FakeChatServer | undefined, o: { modulesOff?: ModuleId[] } = {}) {
  const ears: ScriptedEars[] = [], engine = new StandInEngine();
  const t = testApp({
    modulesOn: (['voice', 'voice-talk', 'local-models'] as ModuleId[]).filter((m) => !o.modulesOff?.includes(m)), ...(o.modulesOff ? { modulesOff: o.modulesOff } : {}),
    voice: { engine: () => { throw new Error('GPT-Live is not used here'); }, waits: { uiMs: 300 }, talk: { parts: { ears: (eo: EarsOptions) => { const e = new ScriptedEars(eo); ears.push(e); return e; }, engine: () => engine }, inspect: async () => ({ state: 'gone' }) } },
  });
  // the Local models list holds the stand-in server, as a configured endpoint
  if (s) t.config.local = { ...(t.config.local ?? { strataUrl: '', keyEnv: 'STRATA_API_KEY' }), endpoints: [endpointOf(s)] };
  else t.config.local = { ...(t.config.local ?? { strataUrl: '', keyEnv: 'STRATA_API_KEY' }), endpoints: [] };
  const voice = t.ctx.voice!;
  cleanup.push(() => voice.stop());
  voice.updateSettings(PC, { enabled: true });
  voice.settings.updateTalk({ path: 'talk', brain: { runtime: 'local', endpoint: s ? 'stand-in' : '' }, speech: { engine: 'openai-compatible', openaiCompatible: { url: 'http://127.0.0.1:9', voice: 'stand-in' } } });
  return { t, voice, ears, engine };
}

describe('a talk call with the local brain', () => {
  it('a whole spoken turn: heard, a real catalog action called by the model, the answer spoken by the mouth, and the activity kept', async () => {
    const s = await server({ script: [
      { pieces: [{ tool: { name: 'get_overview', args: {} } }] },
      { pieces: [{ text: '[delivery: calm] Nothing ' }, { text: 'is running right now.' }] },
      { pieces: [{ text: '<tool_call>{"name": "open_panel", "arguments": {"panel": "tasks"}}</tool_call>' }] },
      { pieces: [{ text: '{"name": "open_panel", "arguments": {"panel": "tasks"}}' }] },
    ] });
    const f = talkApp(s);
    await f.voice.localRoutesReady;
    const started = await f.voice.start(PC, { pageId: PC.pageId, path: 'talk' });
    const call = f.voice.get(started.call.id);
    await waitFor(() => call.state === 'live' || (call.state !== 'starting' ? (() => { throw new Error(`the call did not become live: ${call.error}`); })() : undefined));
    const session = f.voice.talkSessionFor(call.id, PC);
    const sent: TalkServerMessage[] = [];
    session.connect({ send: (m) => sent.push(m), frame: () => undefined });
    session.acceptText(JSON.stringify({ type: 'hello', protocol: TALK_PROTOCOL, callId: call.id, mic: TALK_MIC }));
    // the brain's start is in the activity, with the window and what it adds to each request
    expect(call.view(PC).activity.map((a) => a.text)).toContainEqual(expect.stringMatching(/^The local brain uses Stand-in server at 127\.0\.0\.1:\d+ with stand-in-8b, at a 65,536-token window/));
    const ears = f.ears.at(-1)!;
    ears.say('what is running right now');
    await call.settled();
    await waitFor(() => f.engine.said().length >= 1 || undefined);
    expect(f.engine.said().join(' ')).toMatch(/Nothing is running right now\./);
    expect(call.view(PC).transcript.map((l) => [l.speaker, l.text])).toEqual([['you', 'what is running right now'], ['assistant', 'Nothing is running right now.']]);
    // the model's request carried the real catalog and the call's own instructions, with the turn's data and the owner's words
    const first = s.chats()[0];
    expect(first.tools.map((t: any) => t.function.name)).toEqual(expect.arrayContaining(['get_overview', 'message_agent', 'confirm_pending', 'local_models_status']));
    expect(first.messages[0].content).toContain('You are the voice of Lattice Aspect');
    expect(first.messages[0].content.endsWith(LOCAL_BRAIN_RULES)).toBe(true);
    expect(first.messages[1].content).toMatch(/You are: a local model on this PC; model stand-in-8b \(reported by a local model on this PC\)/);
    expect(first.messages[1].content).toMatch(/The owner said: "what is running right now"$/);
    // a tool call written as text: never run or spoken; the activity says the model did not call the tool
    ears.say('open the tasks panel please');
    await call.settled();
    await waitFor(() => f.engine.said().some((t) => /nothing was done/.test(t)) || undefined);
    const activity = call.view(PC).activity.map((a) => a.text);
    expect(activity).toContainEqual('The model wrote a call to open_panel as text instead of calling the tool, so it was not run.');
    expect(call.view(PC).ui).toEqual([]);
    expect(f.engine.said().join(' ')).not.toMatch(/open_panel|tool_call/);
    // one line shows once (2026-11-23): every line the socket streamed has the id the call's own transcript keeps it under,
    // so the page's merge of the two (mergeTalkLines) shows each line once, with the socket's newest text
    const streamed = new Map<string, string>();
    for (const m of sent) if (m.type === 'transcript') streamed.set(m.line.id, m.line.text);
    // a reply cut before any of it was heard is shown by neither (the call hides it; the page's merge drops a line with no words)
    for (const [id, text] of streamed) if (!text) streamed.delete(id);
    const kept = call.view(PC).transcript;
    expect([...streamed.keys()].sort()).toEqual(kept.map((l) => l.id).sort());
    for (const l of kept) expect([l.id, streamed.get(l.id)]).toEqual([l.id, l.text]);
    // the usage answer names no subscription
    expect((f.voice as unknown as { callUsage(c: unknown, b: string): { billing: string } }).callUsage(call, 'local').billing).toBe('No subscription: a local model on this PC (the local brain)');
    await f.voice.end(call.id, 'ended');
  });

  it('a turn that calls an action and then says nothing: the action\'s own line is spoken and kept as the assistant\'s line', async () => {
    const s = await server({ script: [
      { pieces: [{ tool: { name: 'open_panel', args: { panel: 'tasks' } } }] },
      { pieces: [{ text: '' }] },
    ] });
    const f = talkApp(s);
    await f.voice.localRoutesReady;
    const started = await f.voice.start(PC, { pageId: PC.pageId, path: 'talk' });
    const call = f.voice.get(started.call.id);
    await waitFor(() => call.state === 'live' || (call.state !== 'starting' ? (() => { throw new Error(`the call did not become live: ${call.error}`); })() : undefined));
    const session = f.voice.talkSessionFor(call.id, PC);
    session.connect({ send: () => undefined, frame: () => undefined });
    session.acceptText(JSON.stringify({ type: 'hello', protocol: TALK_PROTOCOL, callId: call.id, mic: TALK_MIC }));
    f.ears.at(-1)!.say('open the tasks panel');
    await call.settled();
    const transcript = call.view(PC).transcript.map((l) => [l.speaker, l.text]);
    expect(transcript[0]).toEqual(['you', 'open the tasks panel']);
    // one line, the assistant's, from the action's own result; never an empty reply, never said twice
    const said = transcript.slice(1);
    expect(said).toHaveLength(1);
    expect(said[0][0]).toBe('assistant');
    // no page answers in this test, so the action failed, and the line says so in the app's own words
    expect(said[0][1]).toMatch(/^The page did not open tasks/);
    // the mouth says it (in the pieces it splits a reply into, each with its delivery cue)
    await waitFor(() => f.engine.said().some((t) => /did not open tasks/.test(t)) || undefined);
    expect(call.view(PC).activity.map((a) => a.text)).toContainEqual('The model said nothing after its action, so the app\'s own answer was said.');
    await f.voice.end(call.id, 'ended');
  });

  it('no server running: the blockers say so, the page is told to offer Local models, and the picker lists nothing usable', async () => {
    const f = talkApp(undefined);
    await f.voice.localRoutesReady;
    const status = f.voice.status(PC);
    expect(status.blockers).toContainEqual('No local model server is running. Set one up and start it in Local models (one press there picks a model for this PC), then choose it for the voice.');
    expect(status.needsLocalServer).toBe(true);
    await expect(f.voice.start(PC, { pageId: PC.pageId, path: 'talk' })).rejects.toThrow(/No local model server is running/);
    const view = await httpCall(f.t.app, 'GET', '/api/voice/talk/endpoints');
    expect(view.status).toBe(200);
    expect(view.json as TalkEndpointsView).toEqual({ endpoints: [], localModels: true });
  });

  it('the picker reads each listed server; a server that is down is marked with why; a change naming one the list lacks is refused', async () => {
    const s = await server({ models: [{ id: 'qwen-voice' }], nCtx: 131072 });
    const f = talkApp(s);
    const view = (await httpCall(f.t.app, 'GET', '/api/voice/talk/endpoints')).json as TalkEndpointsView;
    expect(view.endpoints).toEqual([{ id: 'stand-in', label: 'Stand-in server', host: `127.0.0.1:${s.port}`, running: true, models: ['qwen-voice'], window: { tokens: 131072, source: 'server' } }]);
    const models = await httpCall(f.t.app, 'GET', '/api/voice/talk/models?runtime=local');
    expect(models.json).toEqual({ runtime: 'local', models: [{ id: 'qwen-voice', label: 'qwen-voice', efforts: [], images: false }], problem: null });
    const { approvalToken } = f.t.ctx.orchestration;
    const refused = await httpCall(f.t.app, 'PATCH', '/api/voice/talk/settings', { brain: { endpoint: 'someone-else' } }, { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': approvalToken });
    expect([refused.status, refused.json.error]).toEqual([404, 'That server is not in Local models’ list now. Start it in Local models, then choose it.']);
    expect(f.voice.settings.get().talk.brain.endpoint).toBe('stand-in');
    const check = (await httpCall(f.t.app, 'GET', '/api/voice/talk/check')).json;
    expect(check.parts.find((p: any) => p.id === 'brain')).toEqual({ id: 'brain', title: 'The brain', ready: true, lines: ['A local model is ready to be the brain: the model it serves on Stand-in server, on this PC with no subscription. It is first asked when a call begins.'] });
    await s.close();
    const down = (await httpCall(f.t.app, 'GET', '/api/voice/talk/endpoints')).json as TalkEndpointsView;
    expect(down.endpoints[0]).toMatchObject({ running: false, problem: expect.stringMatching(/^Stand-in server is not running at 127\.0\.0\.1:\d+\.$/) });
  });

  // 2026-11-23: the light hybrid voice, a local model as the brain and audio.cpp as the mouth, through the real engine and
  // host against the stand-in audiocpp_server (fixtures/fake-audiocpp.mjs); no real program, model or card
  it('the voice through audio.cpp: the app starts its server for the call, the reply streams from it at 44.1 kHz, and the call ending stops it', async () => {
    const s = await server({ script: [{ pieces: [{ text: 'Nothing is running right now.' }] }] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-audiocpp-call-'));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    const folder = path.join(dir, 'audio.cpp'), model = path.join(dir, 'drama-3.gguf'), log = path.join(dir, 'log.jsonl');
    fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, 'audiocpp_server.exe'), 'not a program'); fs.writeFileSync(model, 'not a model');
    const jobs = { own: async (_k: string, pid: number, executable: string) => ({ pid, createdAt: '133700000000000000', executable }), members: async () => ({ attached: true, members: [] }), end: async () => 'gone' as const, detach: () => undefined, endJob: async () => ({ result: 'detached' as const }) };
    let host: AudioCppHost | undefined;
    const ears: ScriptedEars[] = [];
    const t = testApp({
      modulesOn: ['voice', 'voice-talk', 'local-models'] as ModuleId[],
      voice: { engine: () => { throw new Error('GPT-Live is not used here'); }, waits: { uiMs: 300 }, talk: {
        parts: { ears: (eo: EarsOptions) => { const e = new ScriptedEars(eo); ears.push(e); return e; } },
        audioHost: ({ onEvent }) => (host = new AudioCppHost({ dataDir: path.join(dir, 'data'), health: async (url) => (await new AudioCppEngine({ url }).health()) === null, load: (url, signal) => loadAudioCppModel(url, signal), jobs, program: process.execPath, prefixArgs: [FAKE_AUDIOCPP, log, 'ok,load=400'], pollMs: 50, stopMs: 3000, availableMemory: () => 64 * 1024 ** 3, onEvent })),
        inspect: async () => ({ state: 'gone' }),
      } },
    });
    t.config.local = { ...(t.config.local ?? { strataUrl: '', keyEnv: 'STRATA_API_KEY' }), endpoints: [endpointOf(s)] };
    const voice = t.ctx.voice!;
    cleanup.push(() => voice.stop());
    voice.updateSettings(PC, { enabled: true });
    voice.settings.updateTalk({ path: 'talk', brain: { runtime: 'local', endpoint: 'stand-in' }, speech: { engine: 'audiocpp', audiocpp: { folder, model } }, keepWarmMinutes: 0 });
    await voice.localRoutesReady;
    // nothing of audio.cpp is missing (the brain's server is still being read for the status: start reads it afresh)
    expect(voice.status(PC).blockers.filter((b) => !/still checking|is being checked|being read/i.test(b))).toEqual([]);
    const started = await voice.start(PC, { pageId: PC.pageId, path: 'talk' });
    const call = voice.get(started.call.id);
    await waitFor(() => call.state === 'live' || (call.state !== 'starting' ? (() => { throw new Error(`the call did not become live: ${call.error}`); })() : undefined));
    // the call went live only once Drama 3 had answered (the stand-in's load takes 400 ms), and the panel said it was loading
    const loadedFirst = (fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) as Array<{ event: string; loading?: boolean; body?: { input?: string } }>).filter((e) => e.event === 'speech');
    // (the acknowledgement clips the call makes once live may already follow it)
    expect(loadedFirst.map((e) => [e.loading, e.body?.input])[0]).toEqual([true, AUDIOCPP_LOAD_TEXT]);
    expect(loadedFirst.filter((e) => e.loading)).toHaveLength(1);
    expect(call.view(PC).activity.some((a) => a.outcome === 'pending' && a.text === AUDIOCPP_LOADING_DETAIL)).toBe(true);
    const session = voice.talkSessionFor(call.id, PC);
    const rates: number[] = [];
    session.connect({ send: () => undefined, frame: (b) => { const f = decodeTalkFrame(b); if (f?.kind === 'speech') rates.push(f.rate); } });
    session.acceptText(JSON.stringify({ type: 'hello', protocol: TALK_PROTOCOL, callId: call.id, mic: TALK_MIC }));
    const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    ears.at(-1)!.say('what is running right now');
    await call.settled();
    await waitFor(() => lines().some((e) => e.event === 'speech' && e.body.input === 'Nothing is running right now.') || undefined);
    const speech = lines().find((e) => e.event === 'speech' && e.body.input === 'Nothing is running right now.');
    expect(speech.body).toEqual({ model: 'drama-3', input: 'Nothing is running right now.', response_format: 'pcm', stream_format: 'audio' });
    await waitFor(() => rates.length > 3 || undefined);
    expect(new Set(rates)).toEqual(new Set([44100]));
    expect(lines().filter((e) => e.event === 'serve')).toHaveLength(1);
    const pid = lines().find((e) => e.event === 'serve').pid as number;
    await voice.end(call.id, 'ended');
    await waitFor(() => !host!.status().owned || undefined);
    for (let i = 0; i < 50; i++) { try { process.kill(pid, 0); } catch { break; } await new Promise((r) => setTimeout(r, 100)); }
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
