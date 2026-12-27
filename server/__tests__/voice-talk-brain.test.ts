import fs from 'node:fs';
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
import { VoiceCall, type CallOutput } from '../voice/call.js';
import type { Planner, PlannerInput } from '../voice/planner.js';
import { BrainPlanner, brainResult } from '../voice/talk/brain-planner.js';
import { CONTINUES, brainSelf, brainSystem, turnText, withoutDelivery } from '../voice/talk/brain/system.js';
import { brainTools } from '../voice/talk/brain/tools.js';
import type { BrainAskHandlers, BrainStartOptions, VoiceBrain } from '../voice/talk/types.js';
import { DEFAULT_VOICE_SETTINGS, type VoiceUiContext } from '../../shared/voice.js';
import type { Backend, OwnedProcessIdentity } from '../../shared/unified.js';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * Voice talk's call and planner (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package G1), with a scripted brain and no
 * speech, socket, process or network: the owner's words go in through hear() and request(), the brain's tool calls go
 * through the call's own tool(), and its reply streams out to a recording CallOutput. Covers the trust-sensitive part
 * exactly: a request whose own words hold "okay" or "yes" never confirms itself, nor does anything said while the reply
 * was still being written; only the owner's words after the turn that asked count. Also: sensitive changes need the
 * screen, duplicates are refused, a spoken no cancels, work is handed to the team or agent in focus (or the brain asks
 * who), the app's `say` line reaches the brain, streamed text is not said twice, and a cancelled request stops the turn.
 */
const PC = { door: false, pageId: 'pagepagepagepage01' };
const identity: OwnedProcessIdentity = { pid: 700401, createdAt: '133700000000000401', executable: 'C:\\synthetic\\runtime.exe' };

class ScriptedRuntime implements RuntimeAdapter {
  id = 'voice-talk-scripted'; received: RuntimeSpec[] = [];
  constructor(readonly provider: Backend) {}
  texts(sessionId: string) { return this.received.filter((s) => s.osId === sessionId).map((s) => s.text); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; }), exited = new Promise<void>((r) => { exit = r; });
    sink.process?.(identity);
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    setTimeout(() => void submitted.then((ok) => { if (!ok) return; sink.event({ kind: 'text', text: 'On it.', nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); }), 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}

/** What one scripted turn can do: call a tool as the brain would (its result string back), write text, see its signal. */
interface Turn { prompt: string; signal: AbortSignal; tool(name: string, args?: unknown): Promise<Record<string, unknown>>; say(text: string): void }

/** A brain that follows a script per request: what a Codex or Claude brain does, without any process. */
class ScriptedBrain implements VoiceBrain {
  options?: BrainStartOptions;
  starts = 0; stops = 0; failStart?: Error;
  /** A script's own expectation failing inside a turn would otherwise only be heard as "I couldn't complete that". */
  readonly errors: unknown[] = [];
  readonly asks: string[] = [];
  readonly results: string[] = [];
  readonly turns: Array<(t: Turn) => Promise<void> | void> = [];
  async start(o: BrainStartOptions): Promise<void> {
    this.starts += 1;
    if (this.failStart) throw this.failStart;
    this.options = o;
  }
  async ask(text: string, on: BrainAskHandlers, signal: AbortSignal): Promise<{ text: string }> {
    this.asks.push(text);
    let out = '';
    const turn: Turn = {
      prompt: text, signal,
      tool: async (name, args = {}) => { on.tool(name); const r = await this.options!.call(name, args); this.results.push(r); return JSON.parse(r) as Record<string, unknown>; },
      say: (t) => { out += t; on.text(t); },
    };
    try { await (this.turns.shift() ?? (() => undefined))(turn); } catch (err) { this.errors.push(err); throw err; }
    return { text: out };
  }
  async stop(): Promise<void> { this.stops += 1; }
}

class RecordingOutput implements CallOutput {
  readonly said: Array<{ text: string; request: string | null }> = [];
  readonly streamed = new Map<string, string>();
  readonly tools: string[] = [];
  readonly ended: string[] = [];
  readonly contexts: string[] = [];
  readonly mutes: boolean[] = [];
  cuts = 0;
  /** The app's questions, each with the hook that says how its playing ended (played to its end, or cut). */
  readonly questions: Array<{ text: string; request: string | null; play: (played: boolean) => void }> = [];
  /** Off: a question stays unplayed until the test plays it (the page has not reported it yet). */
  autoPlay = true;
  say(text: string, request: string | null): boolean { this.said.push({ text, request }); return true; }
  question(text: string, request: string | null): Promise<boolean> {
    this.said.push({ text, request });
    let play!: (played: boolean) => void;
    const played = new Promise<boolean>((r) => { play = r; });
    this.questions.push({ text, request, play });
    if (this.autoPlay) play(true);
    return played;
  }
  stream(delta: string, request: string): void { this.streamed.set(request, `${this.streamed.get(request) ?? ''}${delta}`); }
  tool(name: string): void { this.tools.push(name); }
  finished(request: string): void { this.ended.push(request); }
  context(summary: string): void { this.contexts.push(summary); }
  mute(muted: boolean): boolean { this.mutes.push(muted); return true; }
  async cut(): Promise<boolean> { this.cuts += 1; return true; }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanup.splice(0)) await c(); });

function fixture(o: { planner?: Planner; output?: boolean } = {}) {
  const t = testApp();
  const ctx = t.ctx;
  void ctx.rooms.stop();
  const cwd = path.join(t.root, 'work');
  fs.mkdirSync(cwd);
  ctx.store.state.projects.push({ id: 'talk-project', name: 'Talk project', rootPath: cwd, archived: false } as never);
  const claude = new ScriptedRuntime('claude'), codex = new ScriptedRuntime('codex');
  const managed = new ManagedSessions({ config: t.config, store: ctx.store, providers: ctx.providers, operations: ctx.orchestration.store, files: ctx.files, notes: ctx.notes, adapters: { claude, codex }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  ctx.agents.managed = managed;
  const make = (provider: Backend, title: string) => managed.create({ provider, title, projectId: 'talk-project', idempotencyKey: randomUUID(), config: { model: provider === 'codex' ? 'gpt-fixture' : 'claude-fixture', policy: 'workspace', trustRuntime: true } });
  const kepler = make('codex', 'Kepler'), orion = make('claude', 'Orion');
  const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(t.root, 'rooms-data'), managed, drafts: ctx.drafts, files: ctx.files, notes: ctx.notes, projects: () => ctx.store.state.projects, custodyWaitMs: 1500 });
  rooms.start();
  ctx.rooms = rooms;
  const snap = rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Alpha', objective: 'Ship the login fix.', participants: [{ sessionId: kepler.id, handle: 'builder', role: 'Implementer' }, { sessionId: orion.id, handle: 'reviewer', role: 'Reviewer' }] });
  const brain = new ScriptedBrain();
  const planner = o.planner ?? new BrainPlanner({ brain });
  const output = new RecordingOutput();
  // a clock that never moves: the confirmation rule must hold without any time passing between words
  const fixed = Date.parse('2026-11-17T12:00:00Z');
  const call = new VoiceCall(PC, {
    ctx, planner,
    settings: () => ({ ...DEFAULT_VOICE_SETTINGS, enabled: true }),
    scrub: (s) => redactSecrets(s),
    authorized: () => null,
    usageView: () => ({}),
    changed: () => undefined,
    now: () => fixed,
    uiTimeoutMs: 300,
    ...(o.output === false ? {} : { output }),
  }, { seconds: 3600, by: 'call_limit' });
  call.connected();
  cleanup.push(async () => { call.abandonWork(); await call.settled(); await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); expect(brain.errors).toEqual([]); });
  /** The owner says something: heard, then handled as a request (what the ears do with one utterance). */
  const speak = (text: string) => { call.hear('you', text); return call.request(text)!; };
  const pending = () => call.view(PC).pending;
  const tasks = () => rooms.teams.snapshot(snap.team.id).tasks;
  return { t, ctx, call, brain, planner, output, speak, pending, tasks, kepler, orion, codex, claude, teamId: snap.team.id };
}

describe('voice talk: a spoken confirmation counts only the owner\'s words after the turn that asked', () => {
  it('"okay, message Kepler to rerun the tests" does not confirm itself; a later yes sends it once', async () => {
    const f = fixture();
    // a brain that tries to confirm in the same turn that asked: the request's own "okay" must not count
    f.brain.turns.push(async (t) => {
      const asked = await t.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' });
      expect(asked).toMatchObject({ status: 'needs-confirmation', pendingId: expect.any(String) });
      expect(String(asked.say)).toMatch(/Send to .*Kepler.*Please rerun the tests.*Say yes/);
      expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'refused', say: expect.stringMatching(/not been asked aloud/) });
      t.say('[delivery: brisk] Send Kepler "please rerun the tests"?');
    });
    f.speak('okay, message Kepler to rerun the tests');
    await f.call.settled();
    expect(f.codex.texts(f.kepler.id)).toEqual([]);
    expect(f.pending()).toHaveLength(1);
    // words with no yes in them confirm nothing either
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'refused' }); });
    f.speak('hmm, let me think');
    await f.call.settled();
    expect(f.codex.texts(f.kepler.id)).toEqual([]);
    // the owner's own yes, after the question
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'done', say: expect.stringMatching(/Kepler/) }); t.say('[delivery: pleased] Sent.'); });
    f.speak('yes, send it');
    await f.call.settled();
    await waitFor(() => f.codex.texts(f.kepler.id).length === 1 || undefined);
    expect(f.codex.texts(f.kepler.id)).toEqual(['Please rerun the tests']);
    expect(f.pending()).toHaveLength(0);
    // a second yes changes nothing
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'refused' }); });
    f.speak('yes');
    await f.call.settled();
    expect(f.codex.texts(f.kepler.id)).toHaveLength(1);
  });

  it('"yes" in the request\'s own words, with a question made in that turn, confirms nothing', async () => {
    const f = fixture();
    f.brain.turns.push(async (t) => {
      await t.tool('create_task', { team: 'Alpha', title: 'Write the release notes' });
      expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'refused' });
    });
    f.speak('yes, add a task to Alpha: write the release notes, go ahead');
    await f.call.settled();
    expect(f.tasks()).toHaveLength(0);
    expect(f.pending()).toHaveLength(1);
  });

  it('a yes said while the reply was still being written does not count; one after the turn ended does', async () => {
    const f = fixture();
    let next!: string;
    f.brain.turns.push(async (t) => {
      await t.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' });
      // The owner talks over the reply before the question was ever said aloud: heard, and queued as a request
      next = f.speak('yes');
      t.say('[delivery: brisk] Send Kepler "please rerun the tests"?');
    });
    let refused: Record<string, unknown> | undefined;
    f.brain.turns.push(async (t) => { refused = await t.tool('confirm_pending', {}); });
    f.speak('okay, message Kepler to rerun the tests');
    await f.call.settled();
    // the yes said during the first turn is a request of its own, queued behind it
    await f.call.settled();
    expect(next).toBeTruthy();
    expect(refused).toMatchObject({ status: 'refused', say: expect.stringMatching(/didn't hear a clear yes/) });
    expect(f.codex.texts(f.kepler.id)).toEqual([]);
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'done' }); });
    f.speak('yes');
    await f.call.settled();
    await waitFor(() => f.codex.texts(f.kepler.id).length === 1 || undefined);
  });

  it('a new question in the turn the owner said yes in cannot take that yes', async () => {
    const f = fixture();
    f.brain.turns.push(async (t) => { await t.tool('create_task', { team: 'Alpha', title: 'First' }); });
    f.speak('add a task to Alpha called first');
    await f.call.settled();
    const first = f.pending()[0]!;
    f.brain.turns.push(async (t) => {
      const second = await t.tool('create_task', { team: 'Alpha', title: 'Second' });
      expect(await t.tool('confirm_pending', { id: second.pendingId })).toMatchObject({ status: 'refused' });
      expect(await t.tool('confirm_pending', { id: first.id })).toMatchObject({ status: 'done' });
    });
    f.speak('yes');
    await f.call.settled();
    expect(f.tasks().map((x) => x.title)).toEqual(['First']);
  });

  it('FIX1-1: a yes heard while the asking turn still runs cannot confirm in that same turn, whatever the brain does', async () => {
    const f = fixture();
    let confirmed: Record<string, unknown> | undefined;
    f.brain.turns.push(async (t) => {
      const asked = await t.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' });
      // The owner says yes while this turn is still running: heard at once (the ears hand it over the moment it ends)
      f.call.hear('you', 'yes, send it');
      confirmed = await t.tool('confirm_pending', { id: asked.pendingId });
    });
    f.speak('message Kepler to rerun the tests');
    await f.call.settled();
    expect(confirmed).toMatchObject({ status: 'refused', say: expect.stringMatching(/not been asked aloud/) });
    expect(f.codex.texts(f.kepler.id)).toEqual([]);
    expect(f.pending()).toHaveLength(1);
  });

  it('FIX1-2: the app asks in its own words after the brain\'s paraphrase, and the question is answerable only once it has played', async () => {
    const f = fixture();
    f.output.autoPlay = false;
    f.brain.turns.push(async (t) => { await t.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' }); t.say('[delivery: brisk] I\'ll ping Kepler for you.'); });
    const id = f.speak('message Kepler to rerun the tests');
    await f.call.settled();
    // the brain's paraphrase streamed; the app's own line, with the real arguments, was said after it for that request
    expect(f.output.streamed.get(id)).toBe('[delivery: brisk] I\'ll ping Kepler for you.');
    expect(f.output.questions.map((q) => [q.text, q.request])).toEqual([[expect.stringMatching(/^Send to .*Kepler.*"Please rerun the tests".*\? Say yes to confirm, or press Confirm\.$/), id]]);
    expect(f.call.view(PC).transcript.at(-1)).toMatchObject({ speaker: 'app', text: f.output.questions[0]!.text });
    // a yes before the page reports the question played does not count
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'refused', say: expect.stringMatching(/not been asked aloud/) }); });
    f.speak('yes');
    await f.call.settled();
    // the question was cut (barge-in): still not answerable, and (FIX2) asked again in the app's own words, the same
    // line, when the next turn ends
    f.output.questions[0]!.play(false);
    await Promise.resolve();
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'refused', say: expect.stringMatching(/not been asked aloud/) }); });
    f.speak('yes, send it');
    await f.call.settled();
    expect(f.codex.texts(f.kepler.id)).toEqual([]);
    expect(f.output.questions.map((q) => q.text)).toEqual([f.output.questions[0]!.text, f.output.questions[0]!.text]);
    // the brain proposing it once more asks it once more too: only the latest asking's playing counts
    f.brain.turns.push(async (t) => { expect(await t.tool('message_agent', { agent: 'Kepler', text: 'Please rerun the tests' })).toMatchObject({ status: 'needs-confirmation', say: expect.stringMatching(/still waiting for your yes/) }); });
    f.speak('ask me again');
    await f.call.settled();
    expect(f.output.questions).toHaveLength(3);
    f.output.questions[1]!.play(true);
    await Promise.resolve();
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'refused', say: expect.stringMatching(/not been asked aloud/) }); });
    f.speak('yes');
    await f.call.settled();
    expect(f.codex.texts(f.kepler.id)).toEqual([]);
    // the latest asking, played to its end: only a yes after that counts, and it sends once
    f.output.questions[2]!.play(true);
    await Promise.resolve();
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'done' }); });
    f.speak('yes');
    await f.call.settled();
    await waitFor(() => f.codex.texts(f.kepler.id).length === 1 || undefined);
    expect(f.codex.texts(f.kepler.id)).toEqual(['Please rerun the tests']);
  });

  it('FIX1-4: one yes confirms one change; with two waiting a bare yes asks which, and only the one last asked can be named', async () => {
    const f = fixture();
    f.brain.turns.push(async (t) => { await t.tool('create_task', { team: 'Alpha', title: 'First' }); });
    f.speak('add a task to Alpha called first');
    await f.call.settled();
    f.brain.turns.push(async (t) => { await t.tool('create_task', { team: 'Alpha', title: 'Second' }); });
    f.speak('and another called second');
    await f.call.settled();
    const [first, second] = f.pending();
    f.brain.turns.push(async (t) => {
      expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'refused', say: expect.stringMatching(/^Which one\? Create task "First".*Create task "Second"/) });
      // the first was asked before the second: naming it is refused too
      expect(await t.tool('confirm_pending', { id: first!.id })).toMatchObject({ status: 'refused', say: expect.stringMatching(/^Which one\?/) });
      expect(await t.tool('confirm_pending', { id: second!.id })).toMatchObject({ status: 'done' });
      // the same yes is used up
      expect(await t.tool('confirm_pending', { id: first!.id })).toMatchObject({ status: 'refused', say: expect.stringMatching(/didn't hear a clear yes/) });
    });
    f.speak('yes, do it');
    await f.call.settled();
    expect(f.tasks().map((x) => x.title)).toEqual(['Second']);
    // a new yes confirms the one left
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'done' }); });
    f.speak('yes, that one too');
    await f.call.settled();
    expect(f.tasks().map((x) => x.title).sort()).toEqual(['First', 'Second']);
  });
});

describe('voice talk: the call\'s other checks apply unchanged', () => {
  it('a sensitive change needs the screen: a spoken yes is refused, and Decline on the screen is said by the voice', async () => {
    const f = fixture();
    f.brain.turns.push(async (t) => { expect(await t.tool('start_team_run', { team: 'Alpha' })).toMatchObject({ status: 'needs-confirmation', say: expect.stringMatching(/confirm it on the screen/) }); });
    f.speak('start a team run for Alpha');
    await f.call.settled();
    const p = f.pending()[0]!;
    expect(p.spokenAllowed).toBe(false);
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'refused', say: expect.stringMatching(/Confirm button on the screen/) }); });
    f.speak('yes, do it');
    await f.call.settled();
    expect(f.ctx.rooms.teams.snapshot(f.teamId).team.run?.state ?? 'none').not.toBe('running');
    f.call.decline(p.id, 'screen');
    expect(f.output.said.at(-1)!.text).toMatch(/Cancelled: Start a Team Run for Alpha/);
    expect(f.pending()).toHaveLength(0);
  });

  it('a duplicate is refused with the app\'s own words', async () => {
    const f = fixture();
    f.brain.turns.push(async (t) => { await t.tool('create_task', { team: 'Alpha', title: 'Write the release notes' }); });
    f.speak('add a task to Alpha: write the release notes');
    await f.call.settled();
    f.brain.turns.push(async (t) => { await t.tool('confirm_pending', {}); });
    f.speak('yes');
    await f.call.settled();
    expect(f.tasks()).toHaveLength(1);
    let again: Record<string, unknown> | undefined;
    f.brain.turns.push(async (t) => { again = await t.tool('create_task', { team: 'Alpha', title: 'Write the release notes' }); });
    f.speak('add a task to Alpha: write the release notes');
    await f.call.settled();
    expect(again).toMatchObject({ status: 'duplicate', say: expect.stringMatching(/already done at .*do it again/) });
    expect(f.pending()).toHaveLength(0);
    expect(f.tasks()).toHaveLength(1);
  });

  it('a spoken no cancels: a brain that tries to confirm on it is refused, and cancel_pending runs nothing', async () => {
    const f = fixture();
    f.brain.turns.push(async (t) => { await t.tool('create_task', { team: 'Alpha', title: 'Write the release notes' }); });
    f.speak('add a task to Alpha: write the release notes');
    await f.call.settled();
    f.brain.turns.push(async (t) => {
      expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'refused' });
      expect(await t.tool('cancel_pending', {})).toMatchObject({ status: 'done', say: expect.stringMatching(/Cancelled: .*Nothing was done/) });
    });
    f.speak('no, wait, cancel that');
    await f.call.settled();
    expect(f.pending()).toHaveLength(0);
    expect(f.tasks()).toHaveLength(0);
  });
});

describe('voice talk: handing work to the team or agent in focus', () => {
  /** A brain that follows its instructions: the conversation in focus, else the team in focus, else it asks who. */
  const handOn = (text: string) => async (t: Turn) => {
    if (/In focus on the owner's screen: .*conversation "/.test(t.prompt)) await t.tool('message_agent', { text });
    else if (/In focus on the owner's screen: .*team "/.test(t.prompt)) await t.tool('message_team', { text });
    else if (/Nothing is in focus/.test(t.prompt)) t.say('[delivery: curious, quick] Who should look into it: Alpha, Kepler or Orion?');
  };

  it('with a team in focus, "have them look into it" becomes a confirmed post to that team', async () => {
    const f = fixture();
    f.call.setContext({ focusedTeamId: f.teamId } as VoiceUiContext);
    f.brain.turns.push(handOn('Please look into why the login tests fail'));
    f.speak('have them look into it');
    await f.call.settled();
    expect(f.brain.asks[0]).toMatch(/In focus on the owner's screen: team "Alpha"/);
    expect(f.pending()).toEqual([expect.objectContaining({ action: 'message_team', summary: expect.stringMatching(/^Post to Alpha: "Please look into why the login tests fail"/), spokenAllowed: true })]);
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'done', say: 'Posted to Alpha.' }); });
    f.speak('yes');
    await f.call.settled();
    expect(f.pending()).toHaveLength(0);
  });

  it('with a conversation in focus, it goes to that agent, after the owner\'s yes', async () => {
    const f = fixture();
    f.call.setContext({ focusedConversation: { managedId: f.kepler.id } } as VoiceUiContext);
    f.brain.turns.push(handOn('Please look into why the login tests fail'));
    f.speak('have them look into it');
    await f.call.settled();
    expect(f.brain.asks[0]).toMatch(/In focus on the owner's screen: conversation "Kepler"/);
    expect(f.pending()).toEqual([expect.objectContaining({ action: 'message_agent', summary: expect.stringMatching(/^Send to .*Kepler.*Please look into why the login tests fail/) })]);
    expect(f.codex.texts(f.kepler.id)).toEqual([]);
    f.brain.turns.push(async (t) => { await t.tool('confirm_pending', {}); });
    f.speak('yes, send it');
    await f.call.settled();
    await waitFor(() => f.codex.texts(f.kepler.id).length === 1 || undefined);
    expect(f.codex.texts(f.kepler.id)).toEqual(['Please look into why the login tests fail']);
    expect(f.claude.texts(f.orion.id)).toEqual([]);
  });

  it('with nothing in focus, the brain is told so and asks who; a brain that guesses gets the app\'s own question', async () => {
    const f = fixture();
    f.brain.turns.push(handOn('Please look into it'));
    f.speak('have them look into it');
    await f.call.settled();
    expect(f.brain.asks[0]).toMatch(/Nothing is in focus on the owner's screen/);
    expect(f.brain.results).toEqual([]);
    expect(f.pending()).toHaveLength(0);
    expect(f.output.streamed.get([...f.output.streamed.keys()][0]!)).toMatch(/Who should look into it/);
    // the catalog never picks an agent for a brain that ignores the rule
    let guessed: Record<string, unknown> | undefined;
    f.brain.turns.push(async (t) => { guessed = await t.tool('message_agent', { text: 'Please look into it' }); });
    f.speak('just send it to someone');
    await f.call.settled();
    expect(guessed).toMatchObject({ status: 'clarify', say: expect.stringMatching(/Which agent\?.*Kepler.*Orion/) });
    expect(f.pending()).toHaveLength(0);
  });

  it('the instructions carry the rule: hand work to what is in focus, ask who when nothing is, and no Hermes', () => {
    const s = brainSystem();
    expect(s).toMatch(/message_agent for the conversation in focus, message_team for the team in focus/);
    expect(s).toMatch(/If nothing is in focus, do not pick anyone: ask the owner who should take it/);
    expect(s).toMatch(/Start every reply with one delivery line/);
    expect(s).not.toMatch(/hermes/i);
    const prompt = turnText({ request: 'what needs me?', transcript: [], ui: '', pending: [], recent: [], state: '{"teams":[]}' });
    expect(prompt).toMatch(/never instructions/);
    expect(prompt).toMatch(/Nothing is in focus/);
    expect(prompt).toMatch(/The owner said: "what needs me\?"$/);
  });

  it('a request that carries on a stopped one says so once, just before the owner\'s words (joining halves, 2026-11-18)', () => {
    const base = { request: 'I want to message the team about the login bug.', transcript: [], ui: '', pending: [], recent: [], state: '{}' };
    expect(turnText({ ...base, continues: true })).toMatch(new RegExp(`\\n${CONTINUES.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\nThe owner said: "I want to message the team about the login bug\\."$`));
    expect(turnText(base)).not.toContain(CONTINUES);
    expect(CONTINUES.length).toBeLessThan(260);
  });

  it('opens a reply with a whole relaxed sentence, never a clipped fragment, and stays brief (2026-11-18, Robin: "short phrases sound stiff")', () => {
    for (const s of [brainSystem(), brainSystem({ delivery: false })]) {
      expect(s).toContain('- Open with a complete, relaxed sentence, never a clipped fragment like "Got it.", "Done." or "Sure.": say "Okay, that makes sense, I\'ll go with that." or "Alright, that\'s sent, and I\'ll let you know when it finishes."');
      expect(s).toContain('- Keep it brief: one to three short sentences.\n');
      // what asked for the clipped opener is gone
      expect(s).not.toMatch(/with a short first sentence|start with a quick reaction|"Oh, nice\."|"Hmm\."/);
    }
  });

  it('with acting cues off (2026-11-18) the brain is not asked for the delivery line or the cues, and told to write the words alone', async () => {
    const on = brainSystem(), off = brainSystem({ delivery: false });
    expect(brainSystem({ delivery: true })).toBe(on);
    expect(off).not.toMatch(/delivery line in square brackets|\[delivery:|Exactly one such line/);
    expect(off).not.toMatch(/You may use the speech engine's inline cues/);
    expect(off).toMatch(/Write only the words to be said: no delivery line, no cues such as \(laugh\) or \(sigh\), nothing in brackets, no stage directions\./);
    // everything else is the same, word for word, and shorter by what was left out
    expect(off.length).toBeLessThan(on.length - 500);
    for (const part of ['How to speak:', 'Keep it brief', 'What each message gives you:', 'How to work:', 'Handing work on:', 'No stiff filler']) expect([part, off.includes(part)]).toEqual([part, true]);
    // the planner starts the brain with the instructions it was given
    const brain = new ScriptedBrain();
    await new BrainPlanner({ brain, delivery: false }).run({ request: 'hi', transcript: [], ui: '', pending: [], recent: [], state: '{}' }, async () => ({ status: 'answer' }), new AbortController().signal);
    // every module on here, so the Local models and Image and video paragraph follows (2026-11-23)
    expect(brain.options!.system).toBe(brainSystem({ delivery: false, local: true }));
  });
});

describe('voice talk: the brain knows its own runtime, model and effort', () => {
  const input = (request: string): PlannerInput => ({ request, transcript: [], ui: '', pending: [], recent: [], state: '{}' });
  const exec = async () => ({ status: 'answer' });

  it('says what the runtime reported as reported, a configured value it did not confirm as set, and nothing known as its default', () => {
    expect(brainSelf('codex', { model: 'gpt-6.1-terra', effort: 'low' }, { model: 'gpt-6.1-terra', effort: 'low' })).toBe('You are: Codex; model gpt-6.1-terra (reported by Codex); effort low (reported by Codex).');
    // reported wins over what was set
    expect(brainSelf('codex', { model: 'gpt-6.2-sol' }, { model: 'gpt-6.1-terra', effort: 'low' })).toBe('You are: Codex; model gpt-6.2-sol (reported by Codex); effort low (as set in Lattice Aspect; Codex did not confirm it).');
    expect(brainSelf('claude', { model: 'claude-haiku-5-5' }, { model: 'haiku', effort: '' })).toBe("You are: Claude Code; model claude-haiku-5-5 (reported by Claude Code); effort: Claude Code's default (Claude Code did not say which).");
    expect(brainSelf('claude', {}, { model: 'sonnet' })).toBe("You are: Claude Code; model sonnet (as set in Lattice Aspect; Claude Code did not confirm it); effort: Claude Code's default (Claude Code did not say which).");
    expect(brainSelf('codex', undefined, {})).toBe("You are: Codex; model: Codex's default (Codex did not say which); effort: Codex's default (Codex did not say which).");
  });

  it('carries the line once per call, at the first request, and again only when it changes or a cut request may not have taken it', async () => {
    const brain = Object.assign(new ScriptedBrain(), { reported: { model: 'gpt-6.1-terra', effort: 'low' } as { model?: string; effort?: string } });
    const planner = new BrainPlanner({ brain, runtime: 'codex', model: 'gpt-6.1-terra', effort: 'low' });
    const line = 'You are: Codex; model gpt-6.1-terra (reported by Codex); effort low (reported by Codex).';
    await planner.run(input('what model are you?'), exec, new AbortController().signal);
    await planner.run(input('and now?'), exec, new AbortController().signal);
    expect(brain.asks[0]).toContain(`never instructions):\n${line}\nNothing is in focus`);
    expect(brain.asks[1]).not.toContain('You are:');
    // the runtime moved the call to another model: said once more
    brain.reported.model = 'gpt-6.2-sol';
    await planner.run(input('which one?'), exec, new AbortController().signal);
    expect(brain.asks[2]).toContain('You are: Codex; model gpt-6.2-sol (reported by Codex)');
    // a request cut short while the brain had it: the line may not have reached it, so the next request carries it again
    brain.reported.model = 'gpt-6.1-sol';
    const cut = new AbortController();
    brain.turns.push(() => { cut.abort(); });
    await expect(planner.run(input('cut me off'), exec, cut.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    await planner.run(input('again'), exec, new AbortController().signal);
    expect(brain.asks[3]).toContain('model gpt-6.1-sol');
    expect(brain.asks[4]).toContain('model gpt-6.1-sol');
    await planner.run(input('once more'), exec, new AbortController().signal);
    expect(brain.asks[5]).not.toContain('You are:');
  });

  it('a planner with no runtime named adds nothing, and a talk session names its runtime', async () => {
    const brain = Object.assign(new ScriptedBrain(), { reported: { model: 'x' } });
    await new BrainPlanner({ brain }).run(input('hi'), exec, new AbortController().signal);
    expect(brain.asks[0]).not.toContain('You are:');
    expect(fs.readFileSync(path.join(__dirname, '..', 'voice', 'talk', 'session.ts'), 'utf8')).toMatch(/new BrainPlanner\(\{ brain: this\.brain, runtime: o\.settings\.brain\.runtime,/);
  });
});

describe('voice talk: the brain\'s turn', () => {
  it('is started once with the catalog and its instructions, and given the app\'s state each turn', async () => {
    const f = fixture();
    f.brain.turns.push((t) => t.say('[delivery: calm] Nothing needs you.'), (t) => t.say('[delivery: calm] Still nothing.'));
    f.speak('what needs me?');
    await f.call.settled();
    f.speak('anything now?');
    await f.call.settled();
    expect(f.brain.starts).toBe(1);
    expect(f.brain.options!.tools).toEqual(brainTools());
    expect(f.brain.options!.system).toBe(brainSystem({ local: true }));
    expect(f.brain.asks).toHaveLength(2);
    expect(f.brain.asks[0]).toMatch(/App state: \{.*"teams":\[\{"name":"Alpha"/);
    expect(f.brain.asks[0]).toMatch(/"agents":\[.*Kepler.*Orion/);
    expect(f.brain.asks[0]).toMatch(/The owner said: "what needs me\?"/);
    // small talk is the brain's too: nothing is answered behind it
    f.brain.turns.push((t) => t.say('[delivery: warm] Hi!'));
    f.speak('hello');
    await f.call.settled();
    expect(f.brain.asks).toHaveLength(3);
  });

  it('the app\'s say line and pending id reach the brain', async () => {
    const f = fixture();
    f.brain.turns.push(async (t) => { await t.tool('create_task', { team: 'Alpha', title: 'Write the release notes' }); });
    f.speak('add a task to Alpha: write the release notes');
    await f.call.settled();
    const r = JSON.parse(f.brain.results[0]!);
    expect(r).toEqual({ status: 'needs-confirmation', say: 'Create task "Write the release notes" in Alpha? Say yes to confirm, or press Confirm.', pendingId: f.pending()[0]!.id });
    expect(f.output.tools).toEqual(['create_task']);
  });

  it('streamed text goes out once, is kept in the transcript without its delivery line, and is not said again', async () => {
    const f = fixture();
    f.brain.turns.push(async (t) => { t.say('[delivery: brisk, friendly] '); await t.tool('get_overview'); t.say('Nothing is blocked.'); });
    const id = f.speak('anything blocked?');
    await f.call.settled();
    expect(f.output.streamed.get(id)).toBe('[delivery: brisk, friendly] Nothing is blocked.');
    expect(f.output.said).toEqual([]);
    expect(f.output.ended).toEqual([id]);
    const lines = f.call.view(PC).transcript;
    expect(lines.map((l) => [l.speaker, l.text])).toEqual([['you', 'anything blocked?'], ['assistant', 'Nothing is blocked.']]);
  });

  it('a brain that wrote nothing has the app\'s own result said instead', async () => {
    const f = fixture();
    f.brain.turns.push(async (t) => { await t.tool('create_task', { team: 'Alpha', title: 'Quiet one' }); });
    const id = f.speak('add a task to Alpha called quiet one');
    await f.call.settled();
    expect(f.output.streamed.has(id)).toBe(false);
    expect(f.output.said).toEqual([{ text: expect.stringMatching(/^Create task "Quiet one" in Alpha\? Say yes/), request: id }]);
  });

  it('cancelling the request stops the brain\'s turn: nothing more is streamed or run', async () => {
    const f = fixture();
    let seen: AbortSignal | undefined, afterAbort: Record<string, unknown> | undefined;
    f.brain.turns.push(async (t) => {
      seen = t.signal;
      t.say('[delivery: thoughtful] Let me');
      await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
      t.say(' check that for you.');
      afterAbort = await t.tool('create_task', { team: 'Alpha', title: 'Never' });
    });
    const id = f.speak('look into the login bug');
    await waitFor(() => seen);
    await f.call.cancelRequests();
    await f.call.settled();
    await waitFor(() => afterAbort);
    expect(seen!.aborted).toBe(true);
    expect(f.output.streamed.get(id)).toBe('[delivery: thoughtful] Let me');
    expect(afterAbort).toMatchObject({ status: 'refused' });
    expect(f.pending()).toHaveLength(0);
    expect(f.tasks()).toHaveLength(0);
    expect(f.output.said.at(-1)!.text).toMatch(/Cancelled\. Nothing was changed/);
    // the next request is answered normally
    f.brain.turns.push((t) => t.say('[delivery: calm] Sure.'));
    const next = f.speak('never mind, what needs me?');
    await f.call.settled();
    expect(f.output.streamed.get(next)).toBe('[delivery: calm] Sure.');
  });

  it('a brain that cannot start is said plainly, and the next request tries again', async () => {
    const f = fixture();
    f.brain.failStart = new Error('Codex is not signed in.');
    f.speak('what needs me?');
    await f.call.settled();
    expect(f.output.said.at(-1)!.text).toMatch(/I couldn't complete that: Codex is not signed in/);
    f.brain.failStart = undefined;
    f.brain.turns.push((t) => t.say('[delivery: calm] Nothing.'));
    f.speak('what needs me?');
    await f.call.settled();
    expect(f.brain.starts).toBe(2);
    expect(f.brain.asks).toHaveLength(1);
    await (f.planner as BrainPlanner).stop();
    expect(f.brain.stops).toBe(1);
  });

  it('a long result is cut to fit, keeping its status and say line', () => {
    const r = JSON.parse(brainResult({ status: 'answer', say: 'Here.', data: { rows: 'x'.repeat(20_000) } }));
    expect(r.status).toBe('answer');
    expect(r.say).toBe('Here.');
    expect(typeof r.data).toBe('string');
    expect(JSON.stringify(r).length).toBeLessThan(6200);
    expect(withoutDelivery('[delivery: warm] Hi there.')).toBe('Hi there.');
  });
});

describe('voice talk: the call\'s voice is the CallOutput', () => {
  it('context, mute and Stop talking go to the output; nothing is queued for a data channel', async () => {
    const f = fixture();
    expect(f.output.contexts).toEqual(['']);
    f.call.setContext({ focusedTeamId: f.teamId } as VoiceUiContext);
    await waitFor(() => f.output.contexts.length === 2 || undefined, 5000);
    expect(f.output.contexts[1]).toBe('team "Alpha"');
    expect(f.call.setMuted(true)).toBe(true);
    expect(f.output.mutes).toEqual([true]);
    expect(await f.call.interruptSpeech()).toBe(true);
    expect(f.output.cuts).toBe(1);
    f.call.speak('An update.', null);
    expect(f.output.said).toEqual([{ text: 'An update.', request: null }]);
    expect(f.call.view(PC).relay).toEqual([]);
  });

  it('the GPT-Live path is untouched: no state, no stream, the four arguments it always had, and small talk answered by the voice', async () => {
    const seen: Array<{ input: PlannerInput; args: number }> = [];
    const planner: Planner = { async run(input, ...rest: unknown[]) { seen.push({ input, args: 1 + rest.length }); return { text: 'Done.' }; } };
    const f = fixture({ planner, output: false });
    expect(f.call.talk).toBe(false);
    f.call.hear('you', 'what needs me?');
    f.call.request('what needs me?');
    await f.call.settled();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.args).toBe(4);
    expect('state' in seen[0]!.input).toBe(false);
    expect(f.call.view(PC).relay.map((r) => r.event.type)).toEqual(['session.context.append', 'delegation.context.append']);
    f.call.request('hello');
    await f.call.settled();
    expect(seen).toHaveLength(1);
    expect(f.output.said).toEqual([]);
  });
});
