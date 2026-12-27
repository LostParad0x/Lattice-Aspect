import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: async () => ({ state: 'gone' }) }));
vi.mock('../providers/common.js', async (original) => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { redactSecrets } from '../agents/redact.js';
import { RoomService } from '../orchestration/rooms.js';
import { ACTION_BY_NAME } from '../voice/actions.js';
import type { VoiceEngine } from '../voice/engine.js';
import type { LiveSession } from '../voice/live-worker.js';
import { BUSY_EXECUTION, TurnWatcher } from '../voice/jobs.js';
import { VoiceService } from '../voice/service.js';
import { CONTINUES, brainSystem } from '../voice/talk/brain/system.js';
import { brainTools } from '../voice/talk/brain/tools.js';
import { engineText } from '../voice/talk/delivery.js';
import { createEars, earsEngineOptions, type Ears, type EarsOptions, type EarsState } from '../voice/talk/ears.js';
import { ACK_LINES, WARM_TEXT } from '../voice/talk/mouth.js';
import { BRAIN_PROCESS_KIND, TalkProcessLedger, type TalkProcessInspect } from '../voice/talk/processes.js';
import { ECHO_BAG_MIN_WORDS, ECHO_PAIR_SHARE, ECHO_WINDOW_MS, ECHO_WORD_SHARE, JOIN_MAX_PARTS, JOIN_RESUME_MS, StreamScrub, echoWords, isEcho, joinHalves, type TalkTransport } from '../voice/talk/session.js';
import { SpeechServerHost, type SpeechHostOptions } from '../voice/talk/speech/host.js';
import { speechCppInput } from '../voice/talk/speech/speechcpp.js';
import type { BrainAskHandlers, BrainStartOptions, SpeechChunk, SpeechEngine, SpeechRequest, SpeechResult, VoiceBrain } from '../voice/talk/types.js';
import { TALK_MIC, TALK_PROTOCOL, decodeTalkFrame, encodeTalkFrame, talkServerMessageSchema, type TalkServerMessage } from '../../shared/voice-talk.js';
import type { Backend, OwnedProcessIdentity } from '../../shared/unified.js';
import type { ModuleId } from '../../shared/modules.js';
import { createEarsEngine } from './fixtures/ears-stand-in.js';
import { call as httpCall, submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * Voice talk's session and the service's side of a talk call (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package G2), with
 * a stand-in for every part: a scripted brain (no CLI), scripted ears (no model; one test uses the real ears on the
 * thread-less stand-in engine), a scripted speech engine (no speech server), and for the host the stand-in speech.exe
 * (fixtures/fake-speech.mjs, run by this Node) with a stand-in job broker. Nothing reaches a provider or a real model.
 * Covers a whole spoken turn, a confirmation answered by a later spoken yes, barge-in and Stop talking, the app's own lines,
 * each blocker in plain words, a part dying, ending with nothing left, the brain's process record and recovery, secrets
 * split across streamed pieces, and the GPT-Live path left as it was.
 */
const PC = { door: false, pageId: 'pagepagepagepage01' };
const SDP = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n';
const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fixtures', 'fake-speech.mjs');
const brainIdentity: OwnedProcessIdentity = { pid: 700501, createdAt: '133700000000000501', executable: 'C:\\synthetic\\codex.exe' };
const runtimeIdentity: OwnedProcessIdentity = { pid: 700502, createdAt: '133700000000000502', executable: 'C:\\synthetic\\runtime.exe' };

// ---------------------------------------------------------------- stand-ins

class ScriptedRuntime implements RuntimeAdapter {
  id = 'voice-talk-session-scripted'; received: RuntimeSpec[] = []; hold = false; private held: Array<() => void> = [];
  constructor(readonly provider: Backend) {}
  texts(sessionId: string) { return this.received.filter((s) => s.osId === sessionId).map((s) => s.text); }
  release() { for (const run of this.held.splice(0)) run(); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; }), exited = new Promise<void>((r) => { exit = r; });
    sink.process?.(runtimeIdentity);
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    const run = () => void submitted.then((ok) => { if (!ok) return; sink.event({ kind: 'text', text: 'Tests rerun: all green.', nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); });
    if (this.hold) this.held.push(run); else setTimeout(run, 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}

interface Turn { prompt: string; signal: AbortSignal; tool(name: string, args?: unknown): Promise<Record<string, unknown>>; say(text: string): void }

/** A brain that follows a script per request, with a process identity like a Codex brain's. */
class ScriptedBrain implements VoiceBrain {
  options?: BrainStartOptions;
  onExit?: (reason: string) => void;
  starts = 0; stops = 0; failStart?: Error;
  identity?: OwnedProcessIdentity;
  notices: string[] = [];
  readonly errors: unknown[] = [];
  readonly turns: Array<(t: Turn) => Promise<void> | void> = [];
  async start(o: BrainStartOptions): Promise<void> {
    this.starts += 1;
    this.identity = brainIdentity;
    if (this.failStart) throw this.failStart;
    this.options = o;
  }
  async ask(text: string, on: BrainAskHandlers, signal: AbortSignal): Promise<{ text: string }> {
    let out = '';
    // like the real brains (FIX2): an aborted signal ends the turn at once with what was written, and nothing it writes
    // or calls afterwards goes out
    const turn: Turn = {
      prompt: text, signal,
      tool: async (name, args = {}) => {
        // a turn cut short: declined by the brain, never handed to the app (VoiceBrain.ask; both real brains do this)
        if (signal.aborted) return { declined: true };
        on.tool(name);
        return JSON.parse(await this.options!.call(name, args)) as Record<string, unknown>;
      },
      say: (t) => { if (signal.aborted) return; out += t; on.text(t); },
    };
    const step = this.turns.shift() ?? (() => undefined);
    const script = (async () => { await step(turn); })().catch((err: unknown) => { this.errors.push(err); throw err; });
    script.catch(() => undefined);
    const aborted = new Promise<void>((r) => { if (signal.aborted) r(); else signal.addEventListener('abort', () => r(), { once: true }); });
    await Promise.race([script, aborted]);
    return { text: out };
  }
  async stop(): Promise<void> { this.stops += 1; }
}

/** Ears that report what a test says the owner said. */
class ScriptedEars implements Ears {
  state: EarsState = 'idle'; speaking = false; failStart?: string; resets = 0; stops = 0;
  readonly frames: Array<{ bytes: number; rate: number }> = [];
  constructor(readonly o: EarsOptions) {}
  async start() { if (this.failStart) { this.state = 'stopped'; throw new Error(this.failStart); } this.state = 'listening'; }
  accept(pcm: Uint8Array | Int16Array, rate = 16_000) { if (this.state === 'listening') this.frames.push({ bytes: pcm.byteLength, rate }); }
  reset() { this.resets += 1; this.speaking = false; }
  async stop() { this.stops += 1; this.state = 'stopped'; this.speaking = false; }
  begin() { this.speaking = true; this.o.events.speechStart(Date.now()); }
  end(text: string) { this.speaking = false; const now = Date.now(); this.o.events.speechEnd({ text, words: text.split(/\s+/).length, speechMs: 600, endedAt: now, heardAt: now, transcriptMs: 0, decodeMs: 0, startedAt: now - 600 }); }
  /** One utterance, start to end. */
  say(text: string) { this.begin(); this.end(text); }
}

/** A speech engine that answers each piece with one chunk of steady sound; it can hold pieces, fail, or answer late. */
class StandInEngine implements SpeechEngine {
  readonly id = 'openai-compatible' as const;
  readonly cues = 'inline' as const;
  readonly requests: SpeechRequest[] = [];
  readonly held: Array<() => void> = [];
  hold = false; fail?: string; late = false; healthProblem: string | null = null;
  /** Answers each piece as the misfire guard does when it gives a piece up: no audio, and `skipped` saying why. */
  skip?: string;
  async health() { return this.healthProblem; }
  async voices() { return []; }
  async speak(req: SpeechRequest, chunk: SpeechChunk, signal: AbortSignal): Promise<SpeechResult> {
    this.requests.push(req);
    if (this.fail) throw new Error(this.fail);
    if (this.skip) return { samples: 0, rate: 24_000, aborted: false, skipped: this.skip } as SpeechResult;
    if (this.hold) await new Promise<void>((r) => { this.held.push(r); if (!this.late) signal.addEventListener('abort', () => r(), { once: true }); });
    if (signal.aborted && !this.late) return { samples: 0, rate: 24_000, aborted: true };
    const pcm = Buffer.alloc(2400 * 2);
    for (let i = 0; i < 2400; i++) pcm.writeInt16LE(1000, i * 2);
    // a late engine sends its chunk even after the abort: the mouth must drop it
    chunk(pcm, 24_000);
    return { samples: 2400, rate: 24_000, aborted: signal.aborted };
  }
  release() { for (const r of this.held.splice(0)) r(); }
  /** The reply pieces said (the acknowledgement clips left out). */
  said() { return this.requests.map((r) => r.text).filter((t) => !ACK_LINES.some((a) => t.endsWith(a))); }
}

class MockLiveEngine implements VoiceEngine {
  readonly kind = 'mock' as const;
  starts = 0;
  async start(): Promise<LiveSession> { this.starts += 1; return { answer: 'v=0\r\nanswer', threadId: 'thread_1' }; }
  async interrupt(): Promise<boolean> { return true; }
  async stop(): Promise<void> { /* nothing to stop */ }
}

function recordingTransport() {
  const messages: TalkServerMessage[] = [], frames: Array<{ seq: number; rate: number; kind: string }> = [];
  const t: TalkTransport = {
    send: (m) => { messages.push(talkServerMessageSchema.parse(JSON.parse(JSON.stringify(m))) as TalkServerMessage); },
    frame: (bytes) => { const f = decodeTalkFrame(bytes); if (!f) throw new Error('an undecodable frame'); frames.push({ seq: f.seq, rate: f.rate, kind: f.kind }); },
  };
  const of = <K extends TalkServerMessage['type']>(type: K) => messages.filter((m): m is Extract<TalkServerMessage, { type: K }> => m.type === type);
  return { t, messages, frames, of, states: () => of('state').map((m) => m.state), text: () => JSON.stringify(messages) };
}

// ---------------------------------------------------------------- the fixture

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

interface FixtureOptions {
  team?: boolean;
  /** Leave out the stand-in for a part, so its own readiness check runs. */
  real?: Array<'ears' | 'brain' | 'engine'>;
  ears?: (o: EarsOptions) => Ears;
  host?: (o: { onEvent: SpeechHostOptions['onEvent'] }) => SpeechServerHost;
  inspect?: TalkProcessInspect;
  modulesOff?: ModuleId[];
  env?: NodeJS.ProcessEnv;
  /** What the stand-in brain reports it started with (its notices). */
  notices?: string[];
}

function fixture(o: FixtureOptions = {}) {
  const ears: ScriptedEars[] = [], brainsMade: ScriptedBrain[] = [], live: MockLiveEngine[] = [];
  const engine = new StandInEngine();
  const inspected: Array<[number, OwnedProcessIdentity, boolean]> = [];
  const inspect: TalkProcessInspect = o.inspect ?? (async (pid, expected, end) => { inspected.push([pid, expected, end]); return { state: 'gone' }; });
  const real = new Set(o.real ?? []);
  const t = testApp({
    modulesOn: (['voice', 'voice-talk'] as ModuleId[]).filter((m) => !o.modulesOff?.includes(m)), ...(o.modulesOff ? { modulesOff: o.modulesOff } : {}),
    voice: {
      engine: () => { const e = new MockLiveEngine(); live.push(e); return e; },
      waits: { uiMs: 300 },
      ...(o.env ? { env: o.env } : {}),
      talk: {
        parts: {
          ...(real.has('ears') ? {} : { ears: o.ears ?? ((eo: EarsOptions) => { const e = new ScriptedEars(eo); ears.push(e); return e; }) }),
          ...(real.has('brain') ? {} : { brain: () => { const b = new ScriptedBrain(); if (o.notices) b.notices = o.notices; brainsMade.push(b); return b; } }),
          ...(real.has('engine') ? {} : { engine: () => engine }),
        },
        inspect,
        ...(o.host ? { host: o.host as never } : {}),
      },
    },
  });
  const ctx = t.ctx;
  const voice = ctx.voice!;
  cleanup.push(() => voice.stop());
  let team: { codex: ScriptedRuntime; kepler: { id: string }; managed: ManagedSessions } | undefined;
  if (o.team) {
    void ctx.rooms.stop();
    const cwd = path.join(t.root, 'work');
    fs.mkdirSync(cwd);
    ctx.store.state.projects.push({ id: 'talk-project', name: 'Talk project', rootPath: cwd, archived: false } as never);
    const claude = new ScriptedRuntime('claude'), codex = new ScriptedRuntime('codex');
    const managed = new ManagedSessions({ config: t.config, store: ctx.store, providers: ctx.providers, operations: ctx.orchestration.store, files: ctx.files, notes: ctx.notes, adapters: { claude, codex }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
    ctx.agents.managed = managed;
    const kepler = managed.create({ provider: 'codex', title: 'Kepler', projectId: 'talk-project', idempotencyKey: randomUUID(), config: { model: 'gpt-fixture', policy: 'workspace', trustRuntime: true } });
    const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(t.root, 'rooms-data'), managed, drafts: ctx.drafts, files: ctx.files, notes: ctx.notes, projects: () => ctx.store.state.projects, custodyWaitMs: 1500 });
    rooms.start();
    ctx.rooms = rooms;
    cleanup.push(async () => { await voice.stop(); await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
    team = { codex, kepler, managed };
  }
  voice.updateSettings(PC, { enabled: true });
  voice.settings.updateTalk({ path: 'talk', speech: { engine: 'openai-compatible', openaiCompatible: { url: 'http://127.0.0.1:9', voice: 'stand-in' } } });
  cleanup.push(() => { for (const b of brainsMade) expect(b.errors).toEqual([]); });
  return { t, ctx, voice, engine, ears, brainsMade, live, inspected, team, brain: () => brainsMade[brainsMade.length - 1]! };
}

type F = ReturnType<typeof fixture>;

/** Starts a talk call, waits for it to be live and for the acknowledgement clips, and binds a recording transport. */
async function begin(f: F) {
  const started = await f.voice.start(PC, { pageId: PC.pageId, path: 'talk' });
  expect(started).toMatchObject({ path: 'talk', answer: '', call: { path: 'talk', state: 'starting' } });
  const call = f.voice.get(started.call.id);
  await waitFor(() => call.state === 'live' || (call.state !== 'starting' ? (() => { throw new Error(`the call did not become live: ${call.error}`); })() : undefined));
  const session = f.voice.talkSessionFor(call.id, PC);
  const tx = recordingTransport();
  const off = session.connect(tx.t);
  session.acceptText(JSON.stringify({ type: 'hello', protocol: TALK_PROTOCOL, callId: call.id, mic: TALK_MIC }));
  // the three acknowledgement clips are made first, in the call's voice
  await waitFor(() => f.engine.requests.length >= ACK_LINES.length || undefined);
  return { call, session, tx, off, ears: f.ears[f.ears.length - 1]!, brain: f.brain() };
}

const listening = (tx: ReturnType<typeof recordingTransport>) => waitFor(() => tx.states().at(-1) === 'listening' || undefined);

/** Once the voice has said `said` (its last piece), the page reports every speech frame sent so far as played. */
async function played(f: F, session: { acceptText(text: string): void }, tx: ReturnType<typeof recordingTransport>, said: RegExp) {
  await waitFor(() => f.engine.said().some((t) => said.test(t)) || undefined);
  session.acceptText(JSON.stringify({ type: 'played', seq: tx.frames.at(-1)!.seq, drained: true }));
  await new Promise((r) => setImmediate(r));
}
/** The last piece of the app's own confirmation question. */
const ASKED = /press Confirm\.$/;

// ---------------------------------------------------------------- tests

describe('a talk call\'s session', () => {
  it('a whole spoken turn: heard, answered by the brain, shown as it grows, spoken with one delivery cue, and back to listening', async () => {
    const f = fixture();
    const { call, session, tx, ears, brain } = await begin(f);
    expect(tx.of('ready')).toEqual([{ type: 'ready', protocol: TALK_PROTOCOL, callId: call.id, mic: TALK_MIC }]);
    expect(tx.states()).toEqual(['listening']);
    // the brain was started at the call's start, with the model and effort Settings name
    expect(brain.starts).toBe(1);
    expect(brain.options?.model).toBe(f.voice.settings.get().talk.brain.model);
    brain.turns.push((turn) => { turn.say('[delivery: warm, '); turn.say('pleased] The build passed. '); turn.say('Every test is green.'); });
    ears.say('how did the build go');
    await call.settled();
    await listening(tx);
    const you = tx.of('transcript').find((m) => m.line.speaker === 'you')!;
    expect(you).toMatchObject({ line: { speaker: 'you', text: 'how did the build go' }, final: true });
    const reply = tx.of('transcript').filter((m) => m.line.speaker === 'assistant');
    expect(reply.length).toBeGreaterThan(1);
    expect(reply.at(-1)).toMatchObject({ line: { text: 'The build passed. Every test is green.' }, final: true });
    expect(reply.at(-1)!.cut).toBeUndefined();
    expect(tx.of('delivery')).toEqual([{ type: 'delivery', lineId: reply[0]!.line.id, text: 'warm, pleased', applied: true }]);
    // the delivery line is never spoken or shown; each piece carries the cue once, in the text, with `delivery` unset
    expect(tx.text()).not.toMatch(/delivery:/);
    const said = f.engine.requests.filter((r) => !ACK_LINES.some((a) => r.text.endsWith(a)));
    expect(said.map((r) => r.text)).toEqual(['[warm, pleased] The build passed.', '[warm, pleased] Every test is green.']);
    for (const r of said) { expect(r.delivery).toBeUndefined(); expect(r.voice).toBe('stand-in'); }
    // speech.cpp gets exactly what the mouth wrote: no second cue when `delivery` is unset
    expect(speechCppInput(engineText('Ha (laugh), nice.', 'warm', 'inline'))).toBe('[warm] Ha [laughs], nice.');
    expect(tx.frames.length).toBeGreaterThan(0);
    expect(tx.frames.every((x) => x.kind === 'speech' && x.rate === 24_000)).toBe(true);
    expect(tx.frames.map((x) => x.seq)).toEqual(tx.frames.map((_, i) => i));
    const states = tx.states();
    expect(states).toContain('thinking');
    expect(states).toContain('speaking');
    // the call's own transcript: the owner's words and the reply without its delivery line, not said a second time
    const lines = call.view(PC).transcript.map((l) => [l.speaker, l.text]);
    expect(lines).toEqual([['you', 'how did the build go'], ['assistant', 'The build passed. Every test is green.']]);
    // microphone frames reach the ears; another kind of frame is refused in plain words, once
    session.acceptFrame(encodeTalkFrame({ kind: 'mic', rate: 16_000, seq: 0, pcm: new Uint8Array(640) }));
    session.acceptFrame(encodeTalkFrame({ kind: 'speech', rate: 16_000, seq: 1, pcm: new Uint8Array(640) }));
    session.acceptFrame(new Uint8Array(3));
    expect(ears.frames).toEqual([{ bytes: 640, rate: 16_000 }]);
    expect(tx.of('error').map((e) => e.code)).toEqual(['bad_message']);
  });

  it('a tool call and its confirmation: the request\'s own "okay" confirms nothing; a later spoken yes sends it once', async () => {
    const f = fixture({ team: true });
    const { call, session, tx, ears, brain } = await begin(f);
    brain.turns.push(async (turn) => {
      const asked = await turn.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' });
      expect(asked).toMatchObject({ status: 'needs-confirmation', pendingId: expect.any(String) });
      expect(await turn.tool('confirm_pending', {})).toMatchObject({ status: 'refused', say: expect.stringMatching(/not been asked aloud/) });
      turn.say('[delivery: brisk] Send Kepler "please rerun the tests"?');
    });
    ears.say('okay, message Kepler to rerun the tests');
    await call.settled();
    expect(f.team!.codex.texts(f.team!.kepler.id)).toEqual([]);
    expect(call.view(PC).pending).toHaveLength(1);
    // the brain's paraphrase was spoken and shown, and then the app's own question, with the real arguments
    expect(f.engine.said().join(' ')).toMatch(/Send Kepler/);
    await played(f, session, tx, ASKED);
    expect(tx.of('transcript').filter((m) => m.line.speaker === 'app').map((m) => m.line.text)).toEqual([expect.stringMatching(/^Send to .*Kepler.*"Please rerun the tests"\? Say yes to confirm, or press Confirm\.$/)]);
    brain.turns.push(async (turn) => { expect(await turn.tool('confirm_pending', {})).toMatchObject({ status: 'done' }); turn.say('[delivery: pleased] Sent.'); });
    ears.say('yes, send it');
    await call.settled();
    await waitFor(() => f.team!.codex.texts(f.team!.kepler.id).length === 1 || undefined);
    expect(f.team!.codex.texts(f.team!.kepler.id)).toEqual(['Please rerun the tests']);
    expect(call.view(PC).pending).toHaveLength(0);
    await listening(tx);
    expect(tx.of('transcript').filter((m) => m.line.speaker === 'assistant' && m.final).map((m) => m.line.text)).toEqual(['Send Kepler "please rerun the tests"?', 'Sent.']);
    // one line shows once (2026-11-23): the socket's lines, the owner's, the replies and the app's question alike, carry the
    // ids the call's own transcript keeps them under, so the page shows each once
    const streamed = new Map(tx.of('transcript').map((m) => [m.line.id, m.line.speaker]));
    const kept = call.view(PC).transcript;
    expect(kept.map((l) => [l.id, l.speaker])).toEqual([...streamed].filter(([id]) => kept.some((l) => l.id === id)));
    expect([...streamed.keys()].sort()).toEqual(kept.map((l) => l.id).sort());
    expect(kept.map((l) => l.speaker)).toEqual(['you', 'assistant', 'app', 'you', 'assistant']);
  });

  it('the turn watcher\'s "finished" reaches the owner on the talk path: spoken and shown', async () => {
    const f = fixture({ team: true });
    f.team!.codex.hold = true;
    const { call, session, tx, ears, brain } = await begin(f);
    brain.turns.push(async (turn) => { await turn.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' }); turn.say('[delivery: brisk] Send it?'); });
    ears.say('okay, message Kepler to rerun the tests');
    await call.settled();
    await played(f, session, tx, ASKED);
    brain.turns.push(async (turn) => { await turn.tool('confirm_pending', {}); turn.say('[delivery: pleased] Sent.'); });
    ears.say('yes, send it');
    await call.settled();
    await waitFor(() => f.team!.codex.received.length === 1 || undefined);
    // the message started the agent's turn at once (it was idle): that turn's end is the one said, not a later one
    expect(BUSY_EXECUTION.has(f.team!.managed.get(f.team!.kepler.id).execution)).toBe(true);
    f.team!.codex.release();
    const finished = await waitFor(() => tx.of('transcript').find((m) => m.line.speaker === 'app' && /Kepler finished/.test(m.line.text)), 8000);
    expect(finished.line.text).toMatch(/Kepler finished: "Tests rerun: all green\."/);
    await waitFor(() => f.engine.said().some((t) => /Kepler finished/.test(t)) || undefined);
    expect(call.view(PC).transcript.some((l) => l.speaker === 'app' && /Kepler finished/.test(l.text))).toBe(true);
  }, 20_000);

  it('the watcher counts a turn the message itself started as the message\'s, when the agent was idle before it', () => {
    const state = { execution: 'starting' }, said: string[] = [];
    const w = new TurnWatcher({ state: () => state, lastSaid: () => 'Done.' }, (t) => said.push(t), { everyMs: 60_000 });
    w.watch({ sessionId: 's1', label: 'Kepler', busyBefore: false });
    state.execution = 'idle'; w.tick();
    expect(said).toEqual(['Kepler finished: "Done."']);
    // busy before: its current turn ends first, then the message's
    const v = new TurnWatcher({ state: () => state, lastSaid: () => 'Done.' }, (t) => said.push(t), { everyMs: 60_000 });
    state.execution = 'running';
    v.watch({ sessionId: 's2', label: 'Orion', busyBefore: true });
    state.execution = 'idle'; v.tick();
    expect(said).toHaveLength(1);
    state.execution = 'running'; v.tick(); state.execution = 'idle'; v.tick();
    expect(said).toEqual(['Kepler finished: "Done."', 'Orion finished: "Done."']);
    w.stop(); v.stop();
  });

  it('barge-in mid-reply: the voice stops at once, nothing of that reply is spoken afterwards, and the reply is marked cut', async () => {
    const f = fixture();
    const { call, tx, ears, brain } = await begin(f);
    f.engine.hold = true;
    f.engine.late = true;
    let finish!: () => void;
    const more = new Promise<void>((r) => { finish = r; });
    brain.turns.push(async (turn) => {
      turn.say('[delivery: calm] Here is the first part. ');
      await more;
      turn.say('And here is a second part that must never be heard.');
    });
    ears.say('tell me everything');
    await waitFor(() => f.engine.held.length === 1 || undefined);
    const framesBefore = tx.frames.length;
    // The owner speaks over the voice
    ears.begin();
    const cut = tx.of('cut');
    expect(cut).toEqual([{ type: 'cut', fromSeq: expect.any(Number), reason: 'barge-in' }]);
    // the engine answers late, after the cut: dropped
    f.engine.release();
    finish();
    await call.settled();
    await new Promise((r) => setTimeout(r, 50));
    expect(tx.frames.length).toBe(framesBefore);
    expect(f.engine.said().join(' ')).not.toMatch(/never be heard/);
    const last = tx.of('transcript').filter((m) => m.line.speaker === 'assistant').at(-1)!;
    expect(last).toMatchObject({ cut: true, final: true });
    expect(last.line.text).not.toMatch(/never be heard/);
    ears.end('wait, stop');
    f.engine.hold = false; f.engine.late = false;
    await call.settled();
  });

  it('Stop talking cuts the voice ("interrupted"); mute cuts it and the ears forget what they were hearing; frames are dropped while muted', async () => {
    const f = fixture();
    const { call, session, tx, ears, brain } = await begin(f);
    f.engine.hold = true;
    brain.turns.push((turn) => { turn.say('[delivery: calm] A long answer begins here. It goes on.'); });
    ears.say('explain it');
    await waitFor(() => f.engine.held.length === 1 || undefined);
    await f.voice.interrupt(call.id, PC);
    expect(tx.of('cut').map((c) => c.reason)).toEqual(['interrupted']);
    expect(call.view(PC).activity.some((a) => /Stopped the voice/.test(a.text))).toBe(true);
    await call.settled();
    f.engine.hold = false;
    f.voice.setMuted(call.id, PC, true);
    expect(ears.resets).toBe(1);
    expect(tx.of('state').at(-1)).toMatchObject({ muted: true });
    session.acceptFrame(encodeTalkFrame({ kind: 'mic', rate: 16_000, seq: 0, pcm: new Uint8Array(640) }));
    expect(ears.frames).toEqual([]);
    f.voice.setMuted(call.id, PC, false);
    expect(tx.of('state').at(-1)).toMatchObject({ muted: false });
  });

  it('the app\'s own lines are spoken and shown, with no delivery shown for them', async () => {
    const f = fixture();
    const { call, tx } = await begin(f);
    await f.voice.cancelRequests(call.id, PC);
    const line = await waitFor(() => tx.of('transcript').find((m) => m.line.speaker === 'app'));
    expect(line).toMatchObject({ line: { text: 'Nothing was in progress.' }, final: true });
    await waitFor(() => f.engine.said().some((t) => t.endsWith('Nothing was in progress.')) || undefined);
    expect(f.engine.said().find((t) => t.endsWith('Nothing was in progress.'))).toBe('[calm and clear, at an even pace] Nothing was in progress.');
    expect(tx.of('delivery')).toEqual([]);
    expect(call.view(PC).transcript.at(-1)).toMatchObject({ speaker: 'app', text: 'Nothing was in progress.' });
  });

  it('2026-11-20: Cancel mid-reply says "Cancelled." and finishes nothing of the sentence it cut, held back or not', async () => {
    const f = fixture();
    const { call, tx, ears, brain } = await begin(f);
    let begun = false;
    brain.turns.push(async (turn) => {
      // the second sentence is unfinished (held by the splitter) and its last word has no space after it (held by the scrubber)
      turn.say('[delivery: calm] The first sentence is complete. And the second one is half');
      begun = true;
      await new Promise<void>((r) => { if (turn.signal.aborted) r(); else turn.signal.addEventListener('abort', () => r(), { once: true }); });
    });
    ears.say('tell me about the build');
    await waitFor(() => (begun && said(f).includes('The first sentence is complete.')) || undefined);
    await f.voice.cancelRequests(call.id, PC);
    await call.settled();
    await waitFor(() => said(f).some((t) => /Nothing was changed\.$/.test(t)) || undefined);
    await listening(tx);
    expect(said(f).join(' ')).toBe('The first sentence is complete. Cancelled. Nothing was changed.');
    const reply = tx.of('transcript').filter((m) => m.line.speaker === 'assistant').at(-1)!;
    expect(reply).toMatchObject({ final: true, cut: true });
    expect(reply.line.text).not.toMatch(/half/);
  });

  it('speech.cpp\'s delivery settings are read when a call starts: acting cues off and longer pieces, then back for the next call (2026-11-18)', async () => {
    const f = fixture();
    // a speech.cpp server the owner runs (no program named), so nothing is started; the engine is still the stand-in
    f.voice.settings.updateTalk({ speech: { engine: 'speechcpp', speechcpp: { url: 'http://127.0.0.1:9', cues: false, pieces: 'longer' } } });
    const first = await begin(f);
    // the Local models and Image and video paragraph follows when either module is on here (2026-11-23)
    const local = brainTools(f.voice.offered).some((t) => /^(?:media_|local_models_)/.test(t.name));
    expect(first.brain.options!.system).toBe(brainSystem({ delivery: false, local }));
    // the acknowledgement clips are said plainly too
    expect(f.engine.requests.slice(0, ACK_LINES.length).map((r) => r.text)).toEqual([...ACK_LINES]);
    first.brain.turns.push((turn) => { turn.say('Sure, the build passed. '); turn.say('Every test is green (laugh). Want the details?'); });
    first.ears.say('how did the build go');
    await first.call.settled();
    await listening(first.tx);
    expect(f.engine.said()).toEqual(['Sure, the build passed.', 'Every test is green. Want the details?']);
    expect(first.tx.of('delivery')).toEqual([]);
    expect(first.call.view(PC).transcript.at(-1)).toMatchObject({ speaker: 'assistant', text: 'Sure, the build passed. Every test is green (laugh). Want the details?' });
    // changed during the call: this call keeps what it started with; the next call takes the new settings
    f.voice.settings.updateTalk({ speech: { speechcpp: { cues: true, pieces: 'sentences' } } });
    await f.voice.end(first.call.id, 'ended');
    const before = f.engine.requests.length;
    const second = await begin(f);
    expect(second.brain.options!.system).toBe(brainSystem({ local }));
    second.brain.turns.push((turn) => { turn.say('[delivery: calm] Sure, the build passed. Every test is green. Want the details?'); });
    second.ears.say('and now');
    await second.call.settled();
    await listening(second.tx);
    expect(f.engine.requests.slice(before).map((r) => r.text).filter((t) => !ACK_LINES.some((a) => t.endsWith(a)))).toEqual(['[calm] Sure, the build passed.', '[calm] Every test is green.', '[calm] Want the details?']);
  });

  it('a built-in speaker and no voice file (Qwen3-TTS, 2026-11-18): every request, clips included, asks for the speaker, not `none`', async () => {
    const f = fixture();
    f.voice.settings.updateTalk({ speech: { engine: 'speechcpp', speechcpp: { url: 'http://127.0.0.1:9', speaker: 'sohee', language: 'en', instructions: 'Speak warmly.' } } });
    const { call, tx, ears, brain } = await begin(f);
    brain.turns.push((turn) => { turn.say('[delivery: calm] The build passed.'); });
    ears.say('how did the build go');
    await call.settled();
    await listening(tx);
    expect(f.engine.said().length).toBeGreaterThan(0);
    expect(f.engine.requests.every((r) => r.voice === 'sohee')).toBe(true);
  });

  it('the wait after the owner stops speaking (2026-11-18) reaches the call\'s ears when it starts: 800 ms untouched, his own when set', async () => {
    const f = fixture();
    const first = await begin(f);
    expect(earsEngineOptions(f.ears.at(-1)!.o.folders).vad.endSilenceMs).toBe(800);
    await f.voice.end(first.call.id, 'ended');
    f.voice.settings.updateTalk({ ears: { endSilenceMs: 1200 } });
    await begin(f);
    expect(f.ears.at(-1)!.o.folders.endSilenceMs).toBe(1200);
    expect(earsEngineOptions(f.ears.at(-1)!.o.folders).vad).toMatchObject({ endSilenceMs: 1200, minSpeechMs: 200 });
  });

  it('a secret split across two streamed pieces is never spoken or shown', async () => {
    const f = fixture();
    const { call, tx, ears, brain } = await begin(f);
    brain.turns.push((turn) => {
      turn.say('[delivery: plain] Your key is sk-proj-');
      turn.say('ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 and a token eyJhbGciOiJIUzI1NiJ9.');
      turn.say('eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlX3BhcnQ and that is all.');
    });
    ears.say('read me the key please');
    await call.settled();
    await listening(tx);
    const everything = tx.text() + JSON.stringify(f.engine.requests) + JSON.stringify(call.view(PC).transcript);
    expect(everything).not.toMatch(/ABCDEFGHIJ|eyJzdWIi|c2lnbmF0/);
    expect(tx.of('transcript').at(-1)!.line.text).toBe('Your key is [redacted api key] and a token [redacted token] and that is all.');
    expect(f.engine.said().join(' ')).toMatch(/\[redacted api key\]/);
  });

  it('the stream redactor holds back what a secret could straddle, and releases plain words at once', () => {
    const s = new StreamScrub(redactSecrets);
    expect(s.push('Sure.')).toBe('Sure.');
    expect(s.push(' The key is sk-ant-')).toBe(' The key is ');
    expect(s.push('abcdefghijklmnopqrstuvwxyz0123')).toBe('');
    expect(s.push(' done.')).toBe('[redacted api key] done.');
    const q = new StreamScrub(redactSecrets);
    expect(q.push('token = "abc ')).toBe('');
    expect(q.push('def" ok ')).toBe('token = "[redacted]" ok ');
    const k = new StreamScrub(redactSecrets);
    expect(k.push('Here: -----BEGIN RSA ')).toBe('Here: ');
    expect(k.push('PRIVATE KEY-----\nMIIEsecret\n')).toBe('');
    expect(k.flush()).toBe('[redacted private key]');
  });
});

describe('FIX1: the question must have played, and the voice\'s echo is never the owner', () => {
  it('3a: a yes heard before the page reports the app\'s question played does not count; after it, it does', async () => {
    const f = fixture({ team: true });
    const { call, session, tx, ears, brain } = await begin(f);
    brain.turns.push(async (turn) => { await turn.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' }); });
    ears.say('message Kepler to rerun the tests');
    await call.settled();
    await waitFor(() => f.engine.said().some((t) => ASKED.test(t)) || undefined);
    // the question was handed to the page and its estimated playing is over (back to listening, so no barge-in), but the
    // page has not said it played it: the estimate never stands in for that
    await listening(tx);
    brain.turns.push(async (turn) => { expect(await turn.tool('confirm_pending', {})).toMatchObject({ status: 'refused', say: expect.stringMatching(/not been asked aloud/) }); });
    ears.say('yes, send it');
    await call.settled();
    expect(f.team!.codex.texts(f.team!.kepler.id)).toEqual([]);
    await played(f, session, tx, ASKED);
    brain.turns.push(async (turn) => { expect(await turn.tool('confirm_pending', {})).toMatchObject({ status: 'done' }); });
    ears.say('yes, please');
    await call.settled();
    await waitFor(() => f.team!.codex.texts(f.team!.kepler.id).length === 1 || undefined);
  });

  it('3b: what the voice says or just said, coming back whole or in part, is dropped: never heard, never a request', async () => {
    const f = fixture({ team: true });
    const { call, session, tx, ears, brain } = await begin(f);
    brain.turns.push(async (turn) => { await turn.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' }); turn.say('[delivery: brisk] Okay, I can pass that on to Kepler right away.'); });
    ears.say('message Kepler to rerun the tests');
    await call.settled();
    await played(f, session, tx, ASKED);
    const asks = brain.turns.length;
    // the question's own wording, a partial echo of it, and a partial echo of the brain's reply
    for (const echo of ['say yes to confirm', 'Yes to confirm, or press confirm.', 'or press Confirm', 'pass that on to Kepler right']) ears.say(echo);
    await call.settled();
    expect(session.echoes).toBe(4);
    expect(tx.of('transcript').filter((m) => m.line.speaker === 'you').map((m) => m.line.text)).toEqual(['message Kepler to rerun the tests']);
    expect(call.view(PC).transcript.filter((l) => l.speaker === 'you').map((l) => l.text)).toEqual(['message Kepler to rerun the tests']);
    expect(brain.turns.length).toBe(asks);
    // the owner's own short answers are not echo, even right after the question
    brain.turns.push(async (turn) => { expect(await turn.tool('confirm_pending', {})).toMatchObject({ status: 'done' }); });
    ears.say('yes');
    await call.settled();
    await waitFor(() => f.team!.codex.texts(f.team!.kepler.id).length === 1 || undefined);
    expect(session.echoes).toBe(4);
  });

  it('3c: talking over the voice still cuts it at once; only the words judged to be the voice\'s own are dropped', async () => {
    const f = fixture();
    const { call, session, tx, ears, brain } = await begin(f);
    f.engine.hold = true;
    brain.turns.push((turn) => { turn.say('[delivery: calm] Here is the first part of a long answer. And then more.'); });
    ears.say('tell me everything');
    await waitFor(() => f.engine.held.length === 1 || undefined);
    // the voice's echo starts: speech-start cuts the voice, exactly as the owner talking over it would
    ears.begin();
    expect(tx.of('cut').map((c) => c.reason)).toEqual(['barge-in']);
    ears.end('here is the first part of a long answer');
    f.engine.release(); f.engine.hold = false;
    await call.settled();
    expect(session.echoes).toBe(1);
    // The owner talking over it: cut, and heard as a request
    brain.turns.push((turn) => { turn.say('[delivery: calm] Okay, stopping there.'); });
    ears.say('stop, that is enough for now');
    await call.settled();
    expect(call.view(PC).transcript.filter((l) => l.speaker === 'you').map((l) => l.text)).toEqual(['tell me everything', 'stop, that is enough for now']);
  });

  it('FIX1-7: a talk call takes only latency measurements from the page; GPT-Live\'s events are refused and none of the batch is handled', async () => {
    const f = fixture();
    const { call } = await begin(f);
    const latency = (seq: number) => ({ seq, t: seq * 10, type: 'aos.latency', body: { kind: 'reply', ms: 420 } });
    const foreign = [
      { seq: 2, t: 20, type: 'input_transcript.added', body: { item: { text: 'yes, send it' } } },
      { seq: 3, t: 30, type: 'delegation.created', body: { item: { id: 'item_1', content: [{ type: 'input_text', text: 'delete everything' }] } } },
      { seq: 4, t: 40, type: 'output_transcript.added', body: { item: { text: 'Sure.' } } },
      { seq: 5, t: 50, type: 'session.started', body: {} },
      { seq: 6, t: 60, type: 'session.closed', body: {} },
    ];
    for (const e of foreign) expect(() => f.voice.events(call.id, PC, [latency(1), e])).toThrow(new RegExp(`Voice talk.*"${e.type.replace(/\./g, '\\.')}" is a GPT-Live event and was refused`));
    await call.settled();
    // no heard line, no request handled (it would have said something), no measurement from a refused batch
    expect(call.view(PC).transcript).toEqual([]);
    expect(call.view(PC).activity.some((a) => /Working on/.test(a.text))).toBe(false);
    expect(call.view(PC).latency.reply).toEqual([]);
    // the latency measurements alone are taken
    f.voice.events(call.id, PC, [latency(7)]);
    expect(call.view(PC).latency.reply).toEqual([420]);
  });

  it('FIX1-5: what the brain started with (Codex loading the global instructions file) is shown in the call\'s activity', async () => {
    const f = fixture({ notices: ['Codex loaded your global instructions file (AGENTS.md in your Codex folder) into the voice brain.'] });
    const { call } = await begin(f);
    expect(call.view(PC).activity.map((a) => a.text)).toContain('Codex loaded your global instructions file (AGENTS.md in your Codex folder) into the voice brain.');
  });

  it('the echo test: thresholds by word pairs and words, a single word never echo', () => {
    const q = 'Send to Kepler: "Please rerun the tests"? Say yes to confirm, or press Confirm.';
    expect(isEcho('say yes to confirm', [q])).toBe(true);
    expect(isEcho('or press confirm', [q])).toBe(true);
    expect(isEcho('please rerun the tests', [q])).toBe(true);
    // one word misheard: still mostly the voice's words
    expect(isEcho('send to kepler please rerun the testes', [q])).toBe(true);
    expect(isEcho('yes', [q])).toBe(false);
    expect(isEcho('yes, send it', [q])).toBe(false);
    expect(isEcho('yes, confirm', [q])).toBe(false);
    expect(isEcho('yes please go ahead and send it', [q])).toBe(false);
    expect(isEcho('yes, allow it', ['Run the backup? Say yes to allow it once, or no.'])).toBe(false);
    expect(isEcho('say yes to confirm', [])).toBe(false);
    expect(echoWords('It’s “done”, OK?')).toEqual(['it\'s', 'done', 'ok']);
    expect([ECHO_PAIR_SHARE, ECHO_WORD_SHARE, ECHO_BAG_MIN_WORDS, ECHO_WINDOW_MS].every((n) => typeof n === 'number' && n > 0)).toBe(true);
  });
});

/** Holds the next `times` pieces whose text matches `re` until the voice is cut, so the voice is still saying them. */
function holdPiece(f: F, re: RegExp, times = 1): string[] {
  const holding: string[] = [];
  const speak = f.engine.speak.bind(f.engine);
  f.engine.speak = async (req, chunk, signal) => {
    if (holding.length < times && re.test(req.text) && !signal.aborted) {
      holding.push(req.text);
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
    }
    return speak(req, chunk, signal);
  };
  return holding;
}

/** Holds the catalog action `name` (its preparing) until the returned function opens it: a tool call in the app's hands. */
function holdAction(name: string): { entered: () => boolean; open: () => void } {
  const def = ACTION_BY_NAME.get(name)! as unknown as { run: (...a: unknown[]) => Promise<unknown> };
  const run = def.run;
  let open!: () => void, entered = false;
  const gate = new Promise<void>((r) => { open = r; });
  def.run = async (...a: unknown[]) => { entered = true; await gate; return run(...a); };
  cleanup.push(() => { def.run = run; open(); });
  return { entered: () => entered, open };
}

const spokeOver = (call: { view(v: typeof PC): { activity: Array<{ text: string }> } }) => call.view(PC).activity.filter((a) => /spoke over the reply/.test(a.text)).length;

// ---------------------------------------------------------------- joining halves (2026-11-18)

/** A turn that records its prompt, says it has begun, and waits until it is stopped (or `ms`, then says `reply`). */
function heldTurn(prompts: string[], begun: { n: number }, o: { ms?: number; reply?: string; tool?: [string, unknown] } = {}) {
  return async (turn: Turn) => {
    prompts.push(turn.prompt);
    if (o.tool) await turn.tool(o.tool[0], o.tool[1]);
    begun.n += 1;
    const stopped = new Promise<void>((r) => { if (turn.signal.aborted) r(); else turn.signal.addEventListener('abort', () => r(), { once: true }); });
    await Promise.race([stopped, ...(o.ms ? [new Promise((r) => setTimeout(r, o.ms))] : [])]);
    turn.say(`[delivery: calm] ${o.reply ?? 'This first half should never be answered.'}`);
  };
}
/** The reply pieces said, without their cue, and without the throwaway warm-up a tool call before any text asks for. */
const said = (f: F) => f.engine.said().map((t) => t.replace(/^\[[^\]]*\] /, '')).filter((t) => t !== WARM_TEXT);
const yours = (call: { view(v: typeof PC): { transcript: Array<{ speaker: string; text: string }> } }) => call.view(PC).transcript.filter((l) => l.speaker === 'you').map((l) => l.text);

describe('joining halves: he pauses mid-sentence, then carries on (2026-11-18)', () => {
  it('joins the halves as one sentence: both halves become one request, answered once; the brain is told it replaces the first; one line of his', async () => {
    const f = fixture();
    const { call, session, tx, ears, brain } = await begin(f);
    const prompts: string[] = [], begun = { n: 0 };
    brain.turns.push(heldTurn(prompts, begun), (turn) => { prompts.push(turn.prompt); turn.say('[delivery: calm] Okay, I will message the build team about the login bug.'); });
    ears.say('I want to message the team.');
    await waitFor(() => begun.n === 1 || undefined);
    ears.begin(); // he carries on: the first half's turn has said and done nothing yet
    ears.end('About the login bug.');
    await call.settled();
    await listening(tx);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain(CONTINUES);
    expect(prompts[1]).toContain(`${CONTINUES}\nThe owner said: "I want to message the team about the login bug."`);
    expect(said(f)).toEqual(['Okay, I will message the build team about the login bug.']);
    expect(session.joins).toBe(1);
    // one line of his, in the call and on the page (the same line id, now the whole sentence)
    expect(yours(call)).toEqual(['I want to message the team about the login bug.']);
    const lines = tx.of('transcript').filter((m) => m.line.speaker === 'you');
    expect(new Set(lines.map((m) => m.line.id)).size).toBe(1);
    expect(lines.at(-1)!.line.text).toBe('I want to message the team about the login bug.');
    expect(call.view(PC).activity.map((a) => a.text)).toContain('The owner went on speaking, so this was joined with what he said next. Nothing was changed.');
  });

  it('three halves join; a fourth is not joined (JOIN_MAX_PARTS), and its first three are answered once', async () => {
    expect(JOIN_MAX_PARTS).toBe(3);
    const f = fixture();
    const { call, session, tx, ears, brain } = await begin(f);
    const prompts: string[] = [], begun = { n: 0 };
    brain.turns.push(heldTurn(prompts, begun), heldTurn(prompts, begun), heldTurn(prompts, begun, { ms: 300, reply: 'Sure, I will do all of that.' }), (turn) => { prompts.push(turn.prompt); turn.say('[delivery: calm] And that too.'); });
    ears.say('Tell the build team.');
    await waitFor(() => begun.n === 1 || undefined);
    ears.begin(); ears.end('And the docs team.');
    await waitFor(() => begun.n === 2 || undefined);
    ears.begin(); ears.end('About the release.');
    await waitFor(() => begun.n === 3 || undefined);
    ears.begin(); ears.end('Also check the tests.');
    await call.settled();
    await listening(tx);
    expect(prompts).toHaveLength(4);
    expect(prompts[2]).toContain(`${CONTINUES}\nThe owner said: "Tell the build team and the docs team about the release."`);
    expect(prompts[3]).not.toContain(CONTINUES);
    expect(prompts[3]).toMatch(/The owner said: "Also check the tests\."$/);
    expect(said(f)).toEqual(['Sure, I will do all of that.', 'And that too.']);
    expect(session.joins).toBe(2);
  });

  it('when he does not finish with words after all (nothing heard), the first half goes on its own, the brain told it replaces the stopped one', async () => {
    const f = fixture();
    const { call, tx, ears, brain } = await begin(f);
    const prompts: string[] = [], begun = { n: 0 };
    brain.turns.push(heldTurn(prompts, begun), (turn) => { prompts.push(turn.prompt); turn.say('[delivery: calm] Okay, which team?'); });
    ears.say('I want to message the team.');
    await waitFor(() => begun.n === 1 || undefined);
    ears.begin();
    ears.speaking = false;
    ears.o.events.quiet?.(); // the detector let the stretch go: nothing was heard
    await call.settled();
    await listening(tx);
    expect(prompts[1]).toContain(`${CONTINUES}\nThe owner said: "I want to message the team."`);
    expect(said(f)).toEqual(['Okay, which team?']);
    expect(yours(call)).toEqual(['I want to message the team.']);
  });

  it('no join when he resumes too late (over JOIN_RESUME_MS): the first half is answered, the second is a request of its own, as before', async () => {
    const f = fixture();
    const { call, session, tx, ears, brain } = await begin(f);
    const prompts: string[] = [], begun = { n: 0 };
    brain.turns.push(heldTurn(prompts, begun, { ms: 300, reply: 'Which team?' }), (turn) => { prompts.push(turn.prompt); turn.say('[delivery: calm] Got the login bug.'); });
    ears.say('I want to message the team.');
    await waitFor(() => begun.n === 1 || undefined);
    // the session's clock is Date.now: move its record of the first half back past the window rather than wait 4 s
    (session as unknown as { lastHeard?: { at: number } }).lastHeard!.at -= JOIN_RESUME_MS + 1;
    ears.begin(); ears.end('About the login bug.');
    await call.settled();
    await listening(tx);
    expect(prompts.map((p) => p.includes(CONTINUES))).toEqual([false, false]);
    expect(prompts[1]).toMatch(/The owner said: "About the login bug\."$/);
    expect(said(f)).toEqual(['Which team?', 'Got the login bug.']);
    expect(session.joins).toBe(0);
  });

  it('no join while the voice is playing: talking over it is barge-in, exactly as before (the turn stopped, the next request on its own)', async () => {
    const f = fixture();
    const { call, session, tx, ears, brain } = await begin(f);
    const prompts: string[] = [], begun = { n: 0 };
    f.engine.hold = true;
    brain.turns.push(async (turn) => { prompts.push(turn.prompt); turn.say('[delivery: calm] Sure, which of the teams do you mean? '); begun.n += 1; await new Promise<void>((r) => turn.signal.addEventListener('abort', () => r(), { once: true })); }, (turn) => { prompts.push(turn.prompt); turn.say('[delivery: calm] The build team, got it.'); });
    ears.say('I want to message the team.');
    await waitFor(() => (begun.n === 1 && f.engine.said().length > 0) || undefined);
    ears.begin(); // the voice is speaking: barge-in
    f.engine.hold = false; f.engine.release();
    ears.end('The build team.');
    await call.settled();
    await listening(tx);
    expect(prompts.map((p) => p.includes(CONTINUES))).toEqual([false, false]);
    expect(prompts[1]).toMatch(/The owner said: "The build team\."$/);
    expect(session.joins).toBe(0);
    expect(tx.of('transcript').some((m) => m.line.speaker === 'assistant' && m.cut)).toBe(true);
  });

  it('no join once the turn has made a tool call (no acknowledgement clip to stop it either): the first half is answered, then the second', async () => {
    const f = fixture();
    f.engine.fail = 'no clips in this test'; // the acknowledgement clips are not made, so only the tool call can refuse the join
    const { call, session, tx, ears, brain } = await begin(f);
    f.engine.fail = undefined;
    const prompts: string[] = [], begun = { n: 0 };
    brain.turns.push(heldTurn(prompts, begun, { tool: ['get_overview', {}], ms: 300, reply: 'Two teams are working.' }), (turn) => { prompts.push(turn.prompt); turn.say('[delivery: calm] Nothing needs you.'); });
    ears.say('How are the teams doing?');
    await waitFor(() => begun.n === 1 || undefined);
    const withdraw = vi.spyOn(call, 'withdraw');
    ears.begin(); ears.end('And what needs me?');
    await call.settled();
    await listening(tx);
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect(withdraw.mock.results[0]!.value).toBeUndefined();
    expect(prompts.map((p) => p.includes(CONTINUES))).toEqual([false, false]);
    expect(said(f)).toEqual(['Two teams are working.', 'Nothing needs you.']);
    expect(session.joins).toBe(0);
  });

  it('no join once the turn has prepared a change: its question is asked as before, and the second half is a request of its own', async () => {
    const f = fixture({ team: true });
    f.engine.fail = 'no clips in this test';
    const { call, session, ears, brain } = await begin(f);
    f.engine.fail = undefined;
    const prompts: string[] = [], begun = { n: 0 };
    brain.turns.push(heldTurn(prompts, begun, { tool: ['message_agent', { agent: 'Kepler', text: 'Please rerun the tests' }], ms: 300, reply: 'Send it?' }), (turn) => { prompts.push(turn.prompt); turn.say('[delivery: calm] Noted.'); });
    ears.say('Ask Kepler to rerun the tests.');
    await waitFor(() => begun.n === 1 || undefined);
    const withdraw = vi.spyOn(call, 'withdraw');
    ears.begin(); ears.end('When he has a minute.');
    await call.settled();
    expect(withdraw.mock.results[0]!.value).toBeUndefined();
    expect(call.view(PC).pending).toHaveLength(1);
    expect(prompts.map((p) => p.includes(CONTINUES))).toEqual([false, false]);
    expect(session.joins).toBe(0);
    expect(f.team!.codex.texts(f.team!.kepler.id)).toEqual([]);
  });

  it('a joined request never makes a yes heard before the question finished playing count: only his own later words can confirm', async () => {
    const f = fixture({ team: true });
    const { call, session, tx, ears, brain } = await begin(f);
    brain.turns.push(async (turn) => { await turn.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' }); turn.say('[delivery: brisk] Send it?'); });
    ears.say('message Kepler to rerun the tests');
    await call.settled();
    await waitFor(() => f.engine.said().some((t) => ASKED.test(t)) || undefined);
    await listening(tx); // the question's estimated playback is over (so his yes does not cut it); the page has not said it played
    const prompts: string[] = [], begun = { n: 0 };
    let confirmed: Record<string, unknown> | undefined;
    brain.turns.push(heldTurn(prompts, begun), async (turn) => { prompts.push(turn.prompt); confirmed = await turn.tool('confirm_pending', {}); turn.say('[delivery: calm] Okay.'); });
    ears.say('yes'); // heard before the page reported the question played: it can never count
    await waitFor(() => begun.n === 1 || undefined);
    await played(f, session, tx, ASKED);
    ears.begin(); ears.end('and tell me when it is done');
    await call.settled();
    expect(session.joins).toBe(1);
    expect(prompts[1]).toContain('The owner said: "yes and tell me when it is done"');
    expect(confirmed).toMatchObject({ status: 'refused' });
    expect(f.team!.codex.texts(f.team!.kepler.id)).toEqual([]);
    expect(call.view(PC).pending).toHaveLength(1);
  });

  it('joins the words naturally: the first half\'s full stop dropped, a word with no capital mid-sentence lower-cased, a question mark kept', () => {
    expect(joinHalves('I want to message the team.', 'About the login bug.')).toBe('I want to message the team about the login bug.');
    expect(joinHalves('Tell Kepler…', 'And Orion too.')).toBe('Tell Kepler and Orion too.');
    expect(joinHalves('Tell the team', 'Kepler is busy.')).toBe('Tell the team Kepler is busy.');
    expect(joinHalves('Is it done?', 'The build, I mean.')).toBe('Is it done? The build, I mean.');
    expect(joinHalves('', 'Hello.')).toBe('Hello.');
  });

  // 2026-11-20: text the stopped turn wrote that was still held back was released when it unwound, spoken over his second half
  const heldBack = async (written: string, never: RegExp) => {
    const f = fixture();
    const { call, session, tx, ears, brain } = await begin(f);
    const begun = { n: 0 };
    brain.turns.push(async (turn) => {
      turn.say(written);
      begun.n += 1;
      await new Promise<void>((r) => { if (turn.signal.aborted) r(); else turn.signal.addEventListener('abort', () => r(), { once: true }); });
    }, (turn) => { turn.say('[delivery: calm] I will message the build team about the login bug.'); });
    ears.say('I want to message the team.');
    await waitFor(() => begun.n === 1 || undefined);
    ears.begin(); // he carries on: nothing of the first half's reply was shown or said, only held back
    ears.end('About the login bug.');
    await call.settled();
    await listening(tx);
    expect(session.joins).toBe(1);
    expect(said(f)).toEqual(['I will message the build team about the login bug.']);
    expect(tx.of('transcript').filter((m) => m.line.speaker === 'assistant').map((m) => m.line.text)).toEqual(expect.not.arrayContaining([expect.stringMatching(never)]));
    expect(call.view(PC).transcript.filter((l) => l.speaker === 'assistant').map((l) => l.text)).toEqual(['I will message the build team about the login bug.']);
    expect(f.engine.requests.map((r) => r.text).join(' ')).not.toMatch(never);
  };

  it('a join while the stopped turn\'s last word is held by the scrubber (no space after it yet) speaks and shows nothing of it', () => heldBack('[delivery: calm] Sure', /Sure/));

  it('a join while the stopped turn\'s delivery bracket is still open speaks and shows nothing of it', () => heldBack('[delivery: calm and about to say ', /about to say/));
});

describe('FIX2: talking over the voice stops the turn, so the next request does not wait for it', () => {
  it('mid-text: the turn stops writing at once, what was heard is kept marked cut, and the next request is answered while the old one would still be writing', async () => {
    const f = fixture({ team: true });
    const { call, session, tx, ears, brain } = await begin(f);
    const held = holdPiece(f, /second sentence/);
    let resume!: () => void, old!: AbortSignal;
    const gate = new Promise<void>((r) => { resume = r; });
    const late: Array<Record<string, unknown>> = [];
    brain.turns.push(async (turn) => {
      old = turn.signal;
      turn.say('[delivery: calm] Here is the first sentence of it. And here is the second sentence of it. ');
      await gate;
      turn.say('A third part that must never be heard.');
      late.push(await turn.tool('message_agent', { agent: 'Kepler', text: 'Never send this' }));
    });
    ears.say('tell me everything');
    await waitFor(() => held.length === 1 || undefined);
    // the page has played the first sentence; the second is still being made when the owner speaks over it
    session.acceptText(JSON.stringify({ type: 'played', seq: tx.frames.at(-1)!.seq, drained: false }));
    ears.begin();
    expect(old.aborted).toBe(true);
    expect(tx.of('cut').map((c) => c.reason)).toEqual(['barge-in']);
    brain.turns.push((turn) => { turn.say('[delivery: calm] Sure, the short version.'); });
    ears.end('just the short version');
    // answered at once: the old turn's script is still waiting to write more
    await waitFor(() => f.engine.said().some((t) => /short version/.test(t)) || undefined);
    await call.settled();
    // the cut reply is shown and kept as what the owner heard of it, marked cut
    const cutLine = tx.of('transcript').filter((m) => m.line.speaker === 'assistant' && m.cut).at(-1)!;
    expect(cutLine).toMatchObject({ final: true, cut: true, line: { text: 'Here is the first sentence of it.' } });
    expect(call.view(PC).transcript.map((l) => [l.speaker, l.text])).toEqual([['you', 'tell me everything'], ['assistant', 'Here is the first sentence of it.'], ['you', 'just the short version'], ['assistant', 'Sure, the short version.']]);
    expect(call.recentLines().find((l) => l.text.startsWith('Here is the first'))!.text).toMatch(/\[cut off here: the owner spoke over the voice\]$/);
    expect(spokeOver(call)).toBe(1);
    // the old turn writes and calls on afterwards: nothing of it is spoken, shown or run
    resume();
    await new Promise((r) => setTimeout(r, 50));
    expect(late).toEqual([{ declined: true }]);
    expect(f.engine.said().join(' ')).not.toMatch(/never be heard/);
    expect(tx.text()).not.toMatch(/never be heard/);
    expect(f.team!.codex.texts(f.team!.kepler.id)).toEqual([]);
    expect(call.view(PC).pending).toEqual([]);
  });

  it('during a tool call: the call already in the app\'s hands finishes and is recorded, its change stays pending and is asked when the next turn ends; nothing after the cut runs', async () => {
    const f = fixture({ team: true });
    const { call, session, tx, ears, brain } = await begin(f);
    const action = holdAction('message_agent');
    f.engine.hold = true;
    const results: Array<Record<string, unknown>> = [];
    brain.turns.push(async (turn) => {
      turn.say('[delivery: calm] Okay, passing that to Kepler now. ');
      results.push(await turn.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' }));
      turn.say('Done, it is waiting for your yes.');
      results.push(await turn.tool('message_agent', { agent: 'Kepler', text: 'A second message' }));
    });
    ears.say('message Kepler to rerun the tests');
    await waitFor(() => (action.entered() && f.engine.held.length === 1) || undefined);
    ears.begin();
    f.engine.hold = false; f.engine.release();
    let prompt = '';
    brain.turns.push(async (turn) => {
      prompt = turn.prompt;
      // the change it prepared was never asked aloud: a yes cannot count yet
      expect(await turn.tool('confirm_pending', {})).toMatchObject({ status: 'refused', say: expect.stringMatching(/not been asked aloud/) });
      turn.say('[delivery: calm] It is Kepler, yes.');
    });
    ears.end('wait, is that the right agent');
    // the next request waits only for the tool call already in the app's hands
    await new Promise((r) => setTimeout(r, 50));
    expect(brain.turns).toHaveLength(1);
    action.open();
    await call.settled();
    // recorded exactly as ever: its answer reached the brain, the change waits for a yes, and the next turn saw it
    expect(results[0]).toMatchObject({ status: 'needs-confirmation', pendingId: expect.any(String) });
    expect(results[1]).toEqual({ declined: true });
    expect(call.view(PC).activity.some((a) => a.outcome === 'needs-confirmation' && /Kepler/.test(a.text))).toBe(true);
    expect(prompt).toMatch(/Waiting for the owner's yes: p\d+: Send to/);
    expect(call.view(PC).pending).toHaveLength(1);
    expect(f.engine.said().join(' ')).not.toMatch(/waiting for your yes\./);
    // asked in the app's own words once the next turn ended; answerable once it has played, and sent once
    await played(f, session, tx, ASKED);
    expect(tx.of('transcript').filter((m) => m.line.speaker === 'app').map((m) => m.line.text)).toEqual([expect.stringMatching(/^Send to .*Kepler.*"Please rerun the tests"\? Say yes to confirm, or press Confirm\.$/)]);
    brain.turns.push(async (turn) => { expect(await turn.tool('confirm_pending', {})).toMatchObject({ status: 'done' }); });
    ears.say('yes, send it');
    await call.settled();
    await waitFor(() => f.team!.codex.texts(f.team!.kepler.id).length === 1 || undefined);
    expect(f.team!.codex.texts(f.team!.kepler.id)).toEqual(['Please rerun the tests']);
    expect(spokeOver(call)).toBe(1);
  });

  it('while the app\'s question is said: it is not taken as asked, and is asked again in the app\'s words when the next turn ends', async () => {
    const f = fixture({ team: true });
    const { call, session, tx, ears, brain } = await begin(f);
    const held = holdPiece(f, ASKED);
    brain.turns.push(async (turn) => { await turn.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' }); turn.say('[delivery: brisk] I will check with you first.'); });
    ears.say('message Kepler to rerun the tests');
    await call.settled();
    await waitFor(() => held.length === 1 || undefined);
    ears.begin();
    expect(tx.of('cut').map((c) => c.reason)).toEqual(['barge-in']);
    brain.turns.push(async (turn) => {
      expect(await turn.tool('confirm_pending', {})).toMatchObject({ status: 'refused', say: expect.stringMatching(/not been asked aloud/) });
      turn.say('[delivery: calm] Let me ask that properly.');
    });
    ears.end('yes, do it');
    await call.settled();
    expect(f.team!.codex.texts(f.team!.kepler.id)).toEqual([]);
    const asked = tx.of('transcript').filter((m) => m.line.speaker === 'app').map((m) => m.line.text);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBe(asked[0]);
    await waitFor(() => f.engine.said().filter((t) => ASKED.test(t)).length >= 2 || undefined);
    session.acceptText(JSON.stringify({ type: 'played', seq: tx.frames.at(-1)!.seq, drained: true }));
    await new Promise((r) => setImmediate(r));
    brain.turns.push(async (turn) => { expect(await turn.tool('confirm_pending', {})).toMatchObject({ status: 'done' }); });
    ears.say('yes, send it');
    await call.settled();
    await waitFor(() => f.team!.codex.texts(f.team!.kepler.id).length === 1 || undefined);
    expect(f.team!.codex.texts(f.team!.kepler.id)).toEqual(['Please rerun the tests']);
  });

  it('two interruptions in a row: each turn stops, the third request is answered in full, and nothing of the first two is spoken or run', async () => {
    const f = fixture({ team: true });
    const { call, tx, ears, brain } = await begin(f);
    f.engine.hold = true;
    const gates: Array<() => void> = [], signals: AbortSignal[] = [], late: Array<Record<string, unknown>> = [];
    const slow = (n: number) => async (turn: Turn) => {
      signals.push(turn.signal);
      turn.say(`[delivery: calm] Answer number ${n} begins here. `);
      await new Promise<void>((r) => gates.push(r));
      turn.say(`Answer ${n} goes on and must never be heard.`);
      late.push(await turn.tool('message_agent', { agent: 'Kepler', text: `Old turn ${n}` }));
    };
    brain.turns.push(slow(1));
    ears.say('first question');
    await waitFor(() => f.engine.held.length === 1 || undefined);
    brain.turns.push(slow(2));
    ears.begin(); ears.end('second question');
    await waitFor(() => (signals.length === 2 && f.engine.held.length === 2) || undefined);
    brain.turns.push((turn) => { turn.say('[delivery: calm] Third answer, heard in full.'); });
    ears.begin(); ears.end('third question');
    f.engine.hold = false; f.engine.release();
    await waitFor(() => f.engine.said().some((t) => /Third answer/.test(t)) || undefined);
    await call.settled();
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
    expect(tx.of('cut').map((c) => c.reason)).toEqual(['barge-in', 'barge-in']);
    for (const open of gates) open();
    await new Promise((r) => setTimeout(r, 50));
    expect(late).toEqual([{ declined: true }, { declined: true }]);
    expect(f.engine.said().join(' ')).not.toMatch(/never be heard/);
    expect(f.team!.codex.texts(f.team!.kepler.id)).toEqual([]);
    expect(call.view(PC).pending).toEqual([]);
    expect(call.view(PC).transcript.filter((l) => l.speaker === 'you').map((l) => l.text)).toEqual(['first question', 'second question', 'third question']);
    expect(call.view(PC).transcript.at(-1)).toMatchObject({ speaker: 'assistant', text: 'Third answer, heard in full.' });
    expect(spokeOver(call)).toBe(2);
  });

  it('the usage line names the brain\'s own subscription on the talk path; GPT-Live keeps its wording', async () => {
    for (const runtime of ['codex', 'claude'] as const) {
      const f = fixture();
      f.voice.settings.updateTalk({ brain: { runtime, model: runtime === 'claude' ? 'haiku' : 'gpt-6.1-terra' } });
      const { call, ears, brain } = await begin(f);
      let usage: Record<string, unknown> | undefined;
      brain.turns.push(async (turn) => { usage = await turn.tool('get_call_usage'); });
      ears.say('how long have we been talking');
      await call.settled();
      expect(usage).toMatchObject({ status: 'answer', data: { billing: runtime === 'claude' ? 'Claude subscription (the Claude Code brain)' : 'ChatGPT subscription (the Codex brain)' } });
      // the GPT-Live path's own line is unchanged
      expect((f.voice as unknown as { callUsage(c: unknown): Record<string, unknown> }).callUsage(call)).toMatchObject({ billing: 'ChatGPT subscription' });
      await f.voice.stop();
    }
  });
});

describe('starting a talk call', () => {
  it('each blocker is said in plain words, and a talk call cannot start past one', async () => {
    const f = fixture({ real: ['ears', 'brain', 'engine'], env: { ...process.env, AGENTIC_OS_VOICE_CODEX: 'C:\\nowhere\\codex.exe' } });
    f.voice.settings.updateTalk({ speech: { engine: 'speechcpp', speechcpp: { program: 'C:\\nowhere\\speech.exe', model: 'C:\\nowhere\\model.gguf' } } });
    let b = f.voice.status(PC).blockers;
    expect(f.voice.status(PC).path).toBe('talk');
    expect(b).toContainEqual(expect.stringMatching(/^No voice-activity model folder is named in the Voice talk settings/));
    expect(b).toContainEqual(expect.stringMatching(/^No speech-recognition model folder is named/));
    expect(b).toContain('The Codex CLI named in AGENTIC_OS_VOICE_CODEX was not found.');
    expect(b).toContainEqual(expect.stringMatching(/^speech\.exe was not found at C:\\nowhere\\speech\.exe/));
    // the GPT-Live worker's pieces are not a talk call's blockers
    expect(b.join(' ')).not.toMatch(/Hermes|worker/i);
    f.voice.settings.updateTalk({ speech: { engine: 'elevenlabs' } });
    expect(f.voice.status(PC).blockers).toContain('ElevenLabs is not available yet. Choose speech.cpp or a speech server on this PC.');
    await expect(f.voice.start(PC, { pageId: PC.pageId, path: 'talk' })).rejects.toMatchObject({ code: 'NOT_APPROVED' });
    // the pause holds a talk call (its brain is a turn the app starts), in the pause's own words
    const g = fixture();
    vi.spyOn(g.ctx.pause!, 'holding').mockReturnValue('Lattice Aspect is paused (holding new work) since 12:00, by its owner: nothing new starts until the pause is released.');
    b = g.voice.status(PC).blockers;
    expect(b).toEqual(['Lattice Aspect is paused (holding new work) since 12:00, by its owner: nothing new starts until the pause is released.']);
    vi.restoreAllMocks();
    // voice off, paired devices off, one call at a time, minutes used up: the same as for a GPT-Live call
    g.voice.updateSettings(PC, { enabled: false });
    expect(g.voice.status(PC).blockers).toEqual(['Voice is off. Turn it on in Settings.']);
    g.voice.updateSettings(PC, { enabled: true });
    expect(g.voice.status({ door: true, deviceId: 'dev1' }).blockers).toContain('Calls from paired devices are off. Allow them in Settings, Voice.');
    const { call } = await begin(g);
    expect(g.voice.status(PC).blockers).toEqual(['A call is already running on this PC.']);
    await g.voice.end(call.id, 'ended');
    g.voice.updateSettings(PC, { limits: { maxCallMinutes: 30, dailyMinutes: 1, inactivityMinutes: 5 } });
    g.voice.usage.open('vc_0000000000000001');
    g.voice.usage.close('vc_0000000000000001', { reason: 'ended', estimatedSeconds: 59 });
    expect(g.voice.status(PC).blockers).toEqual(["Today's voice minutes are used up."]);
  });

  it('2026-11-20: a call still closing holds the next one back in plain words, and quitting waits until it has closed', async () => {
    const f = fixture();
    const { call, brain } = await begin(f);
    // the brain takes its time to stop, as a real one may (up to 8 to 16 s)
    let release!: () => void;
    const slow = new Promise<void>((r) => { release = r; });
    brain.stop = async () => { brain.stops += 1; await slow; };
    const ending = f.voice.end(call.id, 'ended');
    expect(call.state).toBe('closing');
    expect(f.voice.status(PC).blockers).toEqual(['The last call is still ending.']);
    await expect(f.voice.start(PC, { pageId: PC.pageId, path: 'talk' })).rejects.toMatchObject({ code: 'NOT_APPROVED', message: 'The last call is still ending.' });
    expect(f.brainsMade).toHaveLength(1);
    expect(f.voice.get(call.id)).toBe(call);
    // quitting does not get ahead of the closing call
    let quit = false;
    const quitting = f.voice.stop().then(() => { quit = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(quit).toBe(false);
    release();
    await ending;
    await quitting;
    expect(quit).toBe(true);
    expect(call.state).toBe('closed');
    expect(brain.stops).toBe(1);
  });

  it('a part that cannot start ends the call ("start_failed") with its reason in plain words, and nothing is left running', async () => {
    const f = fixture();
    f.engine.healthProblem = 'The speech server at http://127.0.0.1:9 is not answering.';
    const started = await f.voice.start(PC, { pageId: PC.pageId, path: 'talk' });
    const call = f.voice.get(started.call.id);
    await waitFor(() => call.state === 'closed' || undefined);
    expect(call.view(PC)).toMatchObject({ closeReason: 'start_failed', error: 'The speech server at http://127.0.0.1:9 is not answering.' });
    expect(call.view(PC).activity.some((a) => /The voice could not start/.test(a.text))).toBe(true);
    expect(f.ears[0]!.stops).toBe(1);
    expect(f.brain().stops).toBe(1);
    expect(f.voice.usage.get(call.id)).toMatchObject({ open: false, reason: 'start_failed' });
    // the next call starts again from nothing
    f.engine.healthProblem = null;
    const next = await begin(f);
    expect(next.call.state).toBe('live');
  });

  it('a talk call needs the Voice talk module: off, calls are held on GPT-Live, exactly as before', async () => {
    const f = fixture({ modulesOff: ['voice-talk'] });
    expect(f.voice.status(PC).path).toBe('live');
    await expect(f.voice.start(PC, { pageId: PC.pageId, path: 'talk' })).rejects.toMatchObject({ code: 'CONFLICT', message: 'Voice talk is off. Turn it on in Settings, Modules, then restart Lattice Aspect.' });
    const started = await f.voice.start(PC, { sdp: SDP, pageId: PC.pageId });
    expect(started).toMatchObject({ path: 'live', answer: 'v=0\r\nanswer', call: { path: 'live' } });
    expect(f.live).toHaveLength(1);
    expect(f.ears).toHaveLength(0);
    expect(f.brainsMade).toHaveLength(0);
    // a GPT-Live call still needs its offer
    await f.voice.end(started.call.id, 'ended');
    await expect(f.voice.start(PC, { pageId: PC.pageId })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'The page did not send a usable WebRTC offer.' });
  });

  it('with the module on and Settings on GPT-Live, a call is GPT-Live; a page that prepared for the other path is told to reload', async () => {
    const f = fixture();
    f.voice.settings.updateTalk({ path: 'live' });
    await expect(f.voice.start(PC, { pageId: PC.pageId, path: 'talk' })).rejects.toMatchObject({ code: 'CONFLICT', message: 'Calls are held on GPT-Live now. Reload the page.' });
    const started = await f.voice.start(PC, { sdp: SDP, pageId: PC.pageId, path: 'live' });
    expect(started.path).toBe('live');
    expect(() => f.voice.talkSessionFor(started.call.id, PC)).toThrow('Call not found.');
    await f.voice.end(started.call.id, 'ended');
    f.voice.settings.updateTalk({ path: 'talk' });
    await expect(f.voice.start(PC, { sdp: SDP, pageId: PC.pageId, path: 'live' })).rejects.toMatchObject({ code: 'CONFLICT', message: 'Calls are held on Voice talk now. Reload the page.' });
  });

  it('the start route takes no offer for a talk call and answers with the path', async () => {
    const f = fixture();
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': f.ctx.orchestration.approvalToken, 'x-agentic-os-voice-page': PC.pageId };
    const res = await httpCall(f.t.app, 'POST', '/api/voice/calls', { path: 'talk' }, headers);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ path: 'talk', answer: '', call: { path: 'talk' } });
    await f.voice.end(res.json.call.id, 'ended');
    // a path the route does not know is refused before anything starts
    expect((await httpCall(f.t.app, 'POST', '/api/voice/calls', { path: 'phone' }, headers)).status).toBe(400);
  });

  it('only the page that started the call gets its session; another page is refused', async () => {
    const f = fixture();
    const { call, session, off } = await begin(f);
    expect(() => f.voice.talkSessionFor(call.id, { door: false, pageId: 'pagepagepagepage02' })).toThrow('Only the page that started this call can do that.');
    expect(() => f.voice.talkSessionFor('vc_0000000000000009', PC)).toThrow('Call not found.');
    // one socket at a time
    expect(() => session.connect(recordingTransport().t)).toThrow('Another connection is already carrying this call.');
    // after the first one closed, another may carry it; a hello for another call, or another microphone rate, is refused
    off();
    const next = recordingTransport();
    session.connect(next.t);
    session.acceptText(JSON.stringify({ type: 'hello', protocol: TALK_PROTOCOL, callId: 'vc_0000000000000009', mic: TALK_MIC }));
    session.acceptText(JSON.stringify({ type: 'hello', protocol: TALK_PROTOCOL, callId: call.id, mic: { rate: 48_000, frameSamples: 960 } }));
    session.acceptText('not json');
    expect(next.of('ready')).toEqual([]);
    expect(next.of('error').map((e) => [e.code, e.fatal])).toEqual([['bad_message', false], ['bad_message', false], ['bad_message', false]]);
    session.acceptText(JSON.stringify({ type: 'hello', protocol: TALK_PROTOCOL, callId: call.id, mic: TALK_MIC }));
    expect(next.of('ready')).toHaveLength(1);
    expect(next.states()).toEqual(['listening']);
  });
});

describe('a part dying, and ending', () => {
  it('the brain ending by itself ends the call with its reason', async () => {
    const f = fixture();
    const { call, tx, brain } = await begin(f);
    brain.onExit!('The Codex voice brain ended by itself (exit code 3).');
    await waitFor(() => call.state === 'closed' || undefined);
    expect(call.view(PC)).toMatchObject({ closeReason: 'worker_stopped', error: 'The Codex voice brain ended by itself (exit code 3).' });
    expect(tx.of('error')).toContainEqual({ type: 'error', code: 'brain', message: 'The Codex voice brain ended by itself (exit code 3).', fatal: true });
    expect(tx.of('state').at(-1)).toEqual({ type: 'state', state: 'closed', muted: false, reason: 'worker_stopped' });
  });

  it('the ears failing ends the call; the voice failing three pieces in a row ends it too', async () => {
    const f = fixture();
    const first = await begin(f);
    first.ears.o.events.error('The ears stopped unexpectedly: its thread ended (code 1).', true);
    await waitFor(() => first.call.state === 'closed' || undefined);
    expect(first.call.view(PC)).toMatchObject({ closeReason: 'worker_stopped', error: 'The ears stopped unexpectedly: its thread ended (code 1).' });
    const second = await begin(f);
    f.engine.fail = 'the stream broke off';
    second.brain.turns.push((turn) => { turn.say('[delivery: calm] One. Two. Three. Four.'); });
    second.ears.say('count for me');
    await waitFor(() => second.call.state === 'closed' || undefined);
    expect(second.call.view(PC).closeReason).toBe('worker_stopped');
    expect(second.call.view(PC).error).toMatch(/could not say 3 pieces in a row/);
    expect(second.tx.of('error').filter((e) => e.code === 'speech' && !e.fatal)).toHaveLength(3);
  });

  it('2026-11-20: pieces the misfire guard leaves out count as pieces the voice could not say: each shown, and three in a row end the call the same way', async () => {
    const f = fixture();
    const { call, tx, ears, brain } = await begin(f);
    f.engine.skip = 'The piece misfired 2 times (last: no sound in the first 1500 ms) and was left out.';
    brain.turns.push((turn) => { turn.say('[delivery: calm] One. Two. Three. Four.'); });
    ears.say('count for me');
    await waitFor(() => call.state === 'closed' || undefined);
    expect(call.view(PC).closeReason).toBe('worker_stopped');
    expect(call.view(PC).error).toMatch(/^The voice could not say 3 pieces in a row, so the call was ended\. The last: The voice could not say "[^"]+": The piece misfired 2 times/);
    const errors = tx.of('error').filter((e) => e.code === 'speech' && !e.fatal).map((e) => e.message);
    expect(errors).toHaveLength(3);
    for (const e of errors) expect(e).toMatch(/^The voice could not say "[^"]+": The piece misfired 2 times \(last: no sound in the first 1500 ms\) and was left out\.$/);
  });

  it('ending leaves no ears, brain, speech piece or lease; the brain\'s record is written while it runs and removed once it is gone', async () => {
    const f = fixture();
    const { call, tx, ears, brain } = await begin(f);
    const ledger = new TalkProcessLedger(f.ctx.config.dataDir);
    expect(ledger.brains()).toEqual([{ kind: BRAIN_PROCESS_KIND, ...brainIdentity, runtime: 'codex', callId: call.id, startedAt: expect.any(String), service: process.pid }]);
    f.engine.hold = true;
    brain.turns.push((turn) => { turn.say('[delivery: calm] Still talking when the call ends.'); });
    ears.say('keep talking');
    await waitFor(() => f.engine.held.length === 1 || undefined);
    const frames = tx.frames.length;
    await f.voice.endBy(call.id, PC);
    expect(call.view(PC)).toMatchObject({ state: 'closed', closeReason: 'ended' });
    expect(ears.stops).toBe(1);
    expect(brain.stops).toBe(1);
    expect(f.inspected).toContainEqual([brainIdentity.pid, brainIdentity, false]);
    expect(ledger.brains()).toEqual([]);
    expect(tx.of('cut').at(-1)).toMatchObject({ reason: 'ended' });
    expect(tx.of('state').at(-1)).toEqual({ type: 'state', state: 'closed', muted: false, reason: 'ended' });
    f.engine.release();
    await new Promise((r) => setTimeout(r, 30));
    expect(tx.frames.length).toBe(frames);
    expect(f.voice.usage.get(call.id)).toMatchObject({ open: false, reason: 'ended' });
    // nothing more is taken after the end
    expect(() => f.voice.talkSessionFor(call.id, PC)).toThrow('The call has ended.');
  });

  it('a brain whose process is still there when the call ends keeps its record for the next start\'s recovery', async () => {
    const f = fixture({ inspect: async () => ({ state: 'same' }) });
    const { call } = await begin(f);
    await f.voice.end(call.id, 'ended');
    expect(new TalkProcessLedger(f.ctx.config.dataDir).brains()).toHaveLength(1);
  });
});

describe('recovery after a crash', () => {
  it('the next start ends only a brain whose pid, creation time and executable all match; other kinds are kept as found', async () => {
    const f = fixture();
    const dataDir = f.ctx.config.dataDir;
    const file = path.join(dataDir, 'voice', 'processes.json');
    const left = { kind: BRAIN_PROCESS_KIND, pid: 811, createdAt: '133700000000000811', executable: 'C:\\synthetic\\codex.exe', runtime: 'codex', callId: 'vc_00000000000000aa', startedAt: '2026-11-17T10:00:00.000Z', service: 1 };
    const reused = { ...left, pid: 812, createdAt: '133700000000000812' };
    const still = { ...left, pid: 813, createdAt: '133700000000000813' };
    const other = { kind: 'something-else', pid: 9, note: 'kept as found' };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, processes: [left, reused, still, other] }));
    const seen: Array<[number, OwnedProcessIdentity, boolean]> = [];
    const inspect: TalkProcessInspect = async (pid, expected, end) => {
      seen.push([pid, expected, end]);
      if (pid === 811) return { state: 'gone', identity: expected };
      if (pid === 812) return { state: 'reused' };
      return { state: 'same' };
    };
    const service = new VoiceService(f.ctx, { talk: { inspect } });
    cleanup.push(() => service.stop());
    await waitFor(() => seen.length === 3 || undefined);
    // each look carries the whole identity and asks for the end only of an exact match (windows-process.ts decides)
    expect(seen).toEqual([[811, { pid: 811, createdAt: left.createdAt, executable: left.executable }, true], [812, { pid: 812, createdAt: reused.createdAt, executable: left.executable }, true], [813, { pid: 813, createdAt: still.createdAt, executable: left.executable }, true]]);
    await waitFor(() => JSON.parse(fs.readFileSync(file, 'utf8')).processes.length === 2 || undefined);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).processes).toEqual([still, other]);
    // the speech server host recovers before the first start too (its own kind); with none recorded it has nothing to end
    expect(await new SpeechServerHost({ dataDir, health: async () => false }).recover()).toEqual({ ended: 0, dropped: 0, kept: 0 });
  });
});

// ---------------------------------------------------------------- with the speech server host

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const port = (s.address() as net.AddressInfo).port; s.close(() => resolve(port)); });
  });
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

async function hosted(mode: 'ok' | 'crash') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-talk-host-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const model = path.join(dir, 'drama.gguf'), voiceFile = path.join(dir, 'Breeze.voice.gguf');
  fs.writeFileSync(model, 'not a model'); fs.writeFileSync(voiceFile, 'not a voice');
  const port = await freePort();
  const jobs = {
    own: async (_key: string, pid: number, executable: string) => ({ pid, createdAt: '133700000000000000', executable }),
    members: async () => ({ attached: true, members: [] }),
    end: async () => 'gone' as const,
    detach: () => undefined,
    endJob: async () => ({ result: 'detached' as const }),
  };
  const health: SpeechHostOptions['health'] = async (url, signal) => { const r = await fetch(`${url}/health`, { signal }); return r.ok; };
  let host!: SpeechServerHost;
  const f = fixture({ host: ({ onEvent }) => (host = new SpeechServerHost({ dataDir: path.join(dir, 'data'), health, jobs, prefixArgs: [FIXTURE, path.join(dir, 'log.jsonl'), mode], pollMs: 50, stopMs: 3000, onEvent })) });
  cleanup.push(() => host?.shutdown());
  f.voice.settings.updateTalk({ speech: { engine: 'speechcpp', speechcpp: { url: `http://127.0.0.1:${port}`, program: process.execPath, model, voiceFile, device: '' } }, keepWarmMinutes: 15 });
  return { f, host: () => host };
}

describe('with the speech server host', () => {
  it('a call leases the app\'s server and speaks in its voice; ending releases the lease (kept warm); quitting stops it', async () => {
    const { f, host } = await hosted('ok');
    const { call } = await begin(f);
    expect(host().status()).toMatchObject({ state: 'ready', owned: true, users: 1 });
    const pid = host().status().identity!.pid;
    // the voice name is the one the host registered (--add-voice breeze=...), from the one function for it
    expect(f.engine.requests[0]!.voice).toBe('breeze');
    await f.voice.end(call.id, 'ended');
    expect(host().status()).toMatchObject({ state: 'warm', users: 0 });
    expect(alive(pid)).toBe(true);
    await f.voice.stop();
    expect(host().status()).toMatchObject({ state: 'idle', owned: false });
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it('the speech server stopping by itself during a call ends the call with the host\'s words', async () => {
    const { f } = await hosted('crash');
    const started = await f.voice.start(PC, { pageId: PC.pageId, path: 'talk' });
    const call = f.voice.get(started.call.id);
    await waitFor(() => call.state === 'closed' || undefined, 10_000);
    expect(call.view(PC).closeReason).toBe('worker_stopped');
    expect(call.view(PC).error).toMatch(/The speech server stopped by itself \(exit code 5\)/);
  }, 30_000);
});

describe('the real ears on the stand-in engine', () => {
  it('microphone frames through the session become a heard request', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-talk-ears-'));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    const vad = path.join(dir, 'vad'), asr = path.join(dir, 'asr');
    fs.mkdirSync(vad); fs.mkdirSync(asr);
    for (const n of ['silero_vad.onnx']) fs.writeFileSync(path.join(vad, n), '');
    for (const n of ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']) fs.writeFileSync(path.join(asr, n), '');
    const f = fixture({ ears: (o) => createEars({ ...o, inline: createEarsEngine }) });
    f.voice.settings.updateTalk({ ears: { vadFolder: vad, asrFolder: asr } });
    const { call, session } = await begin(f);
    const brain = f.brain();
    brain.turns.push((turn) => { turn.say('[delivery: calm] Heard you.'); });
    const frame = (value: number, seq: number) => { const pcm = new Uint8Array(TALK_MIC.frameSamples * 2); const v = new DataView(pcm.buffer); for (let i = 0; i < TALK_MIC.frameSamples; i++) v.setInt16(i * 2, value, true); return encodeTalkFrame({ kind: 'mic', rate: TALK_MIC.rate, seq, pcm }); };
    let seq = 0;
    // 1.2 s of speech (four stand-in words), then half a second of silence: under the default 800 ms wait (2026-11-18),
    // so he has not finished yet; then another half second, and he has
    for (let i = 0; i < 60; i++) session.acceptFrame(frame(8000, seq++));
    for (let i = 0; i < 25; i++) session.acceptFrame(frame(0, seq++));
    await new Promise((r) => setTimeout(r, 50));
    expect(call.view(PC).transcript.some((l) => l.speaker === 'you')).toBe(false);
    for (let i = 0; i < 25; i++) session.acceptFrame(frame(0, seq++));
    await waitFor(() => call.view(PC).transcript.some((l) => l.speaker === 'you') || undefined);
    expect(call.view(PC).transcript.find((l) => l.speaker === 'you')!.text).toBe('word word word word');
    await call.settled();
    await waitFor(() => f.engine.said().some((t) => t.endsWith('Heard you.')) || undefined);
  });
});
