import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ACTION_BY_NAME, plannerTools, withSwarm, type ActionEnv } from '../voice/actions.js';
import { BrainPlanner, silentTurnLine } from '../voice/talk/brain-planner.js';
import { brainSystem } from '../voice/talk/brain/system.js';
import { brainTools } from '../voice/talk/brain/tools.js';
import { LOCAL_BRAIN_RULES } from '../voice/talk/brain/local.js';
import { CORE_READS, ToolGroups, groupOf } from '../voice/talk/brain/tool-structure.js';
import { NOTHING_DONE, NOT_DONE, NOT_YET, TurnClaims, claimsAction, claimsStarted, contradictedClaim, undoneResult } from '../voice/talk/claim-check.js';
import type { PlannerInput } from '../voice/planner.js';
import type { BrainAnswer, BrainAskHandlers, BrainStartOptions, VoiceBrain } from '../voice/talk/types.js';

/**
 * The claim check for every talk brain (2026-11-23, list 2; docs/voice/README.md, "A reply that claims what did not
 * happen"): the heuristics, one turn's tally (TurnClaims), and the planner that runs it for every brain, here with a brain
 * that follows a script (no process, no model). The local brain behind the planner is in voice-talk-brain-local.test.ts, the
 * Codex and Claude Code brains against their stand-ins in voice-talk-brain-codex.test.ts and voice-talk-brain-claude.test.ts.
 * Nothing here starts a process or reaches the network.
 */

describe('the heuristics', () => {
  it('claims of an action are recognised; questions and plain answers are not', () => {
    for (const t of ['I\'ve sent the message to Kepler.', 'Okay, I opened the Tasks panel for you.', 'It\'s been started.', 'Done. The team has it.', 'That has been queued.', 'I’ve sent it.', 'I just kicked it off.']) expect([t, claimsAction(t)]).toEqual([t, true]);
    for (const t of ['Should I send it?', 'Two teams are working right now.', 'I can open the Tasks panel if you like.', 'Nothing was sent yet.']) expect([t, claimsAction(t)]).toEqual([t, false]);
    // under way: only checked against a turn's tool result, since the app state may truthfully say a download runs
    for (const t of ['I\'m starting the picture now.', 'I am generating it.', 'The picture is being made.', 'It\'s on its way.', 'The download is in progress.']) expect([t, claimsStarted(t), claimsAction(t)]).toEqual([t, true, false]);
    for (const t of ['I can start it if you like.', 'Shall I start the picture?']) expect([t, claimsStarted(t)]).toEqual([t, false]);
  });

  it('what a tool result says happened, and when a reply contradicts the last one', () => {
    const r = (o: object) => JSON.stringify(o);
    expect(undoneResult(r({ status: 'refused', say: 'Paused.' }))).toBe('undone');
    expect(undoneResult(r({ status: 'failed' }))).toBe('undone');
    expect(undoneResult(r({ status: 'clarify', say: 'Which team?' }))).toBe('undone');
    expect(undoneResult(r({ status: 'duplicate' }))).toBe('undone');
    expect(undoneResult(r({ status: 'needs-confirmation', say: 'Send it?' }))).toBe('waiting');
    expect(undoneResult(r({ status: 'answer', say: 'Dry run: nothing was done.' }))).toBe('undone');
    for (const ok of [r({ status: 'done', say: 'Sent.' }), r({ status: 'answer', say: 'Two teams.' }), 'not json']) expect(undoneResult(ok)).toBeUndefined();
    expect(contradictedClaim('I\'ve started it.', 'undone')).toBe('undone');
    expect(contradictedClaim('I\'ve started it.', undefined)).toBeUndefined();
    expect(contradictedClaim('It could not be done.', 'undone')).toBeUndefined();
    expect(contradictedClaim('The picture is being made.', 'waiting')).toBe('waiting');
    expect(contradictedClaim('I\'ve set it up; say yes to start it.', 'waiting')).toBeUndefined();
  });
});

describe('one turn\'s tally', () => {
  const refused = JSON.stringify({ status: 'refused', say: 'Kepler is paused.' });
  it('judges only the reply after the last tool call; a claim with no call is "nothing done", one a result contradicts is "not done" or "not yet"', () => {
    const none = new TurnClaims(); none.text('Okay, I\'ve sent it.');
    expect(none.verdict()).toEqual({ say: NOTHING_DONE, note: 'The model answered as if it had done something, but it called no tool, so nothing was done in the app.' });
    const after = new TurnClaims(); after.text('I\'ve sent it, let me check. '); after.began(); after.answered('message_agent', refused); after.text('That did not go through: Kepler is paused.');
    expect(after.verdict()).toBeUndefined();
    const wrong = new TurnClaims(); wrong.began(); wrong.answered('message_agent', refused); wrong.text('Done. I\'ve sent it.');
    expect(wrong.verdict()).toEqual({ say: NOT_DONE, note: 'The model said it had done something, but the app\'s answer to message_agent was that nothing was done, so the voice said so.' });
    const later = new TurnClaims(); later.answered('message_agent', JSON.stringify({ status: 'needs-confirmation', say: 'Send it?', pendingId: 'p1' })); later.text('It\'s on its way.');
    expect(later.verdict()).toEqual({ say: NOT_YET, note: 'The model said it had done something, but message_agent waits for your yes, so nothing has happened yet; the voice said so.' });
    // the last result counts: a refusal followed by a call that was done leaves a claim alone
    const then = new TurnClaims(); then.answered('message_agent', refused); then.answered('message_agent', JSON.stringify({ status: 'done', say: 'Sent.' })); then.text('I\'ve sent it.');
    expect(then.verdict()).toBeUndefined();
    // a call the brain answered itself: nothing done, though no tool ran
    const own = new TurnClaims(); own.text('Sure. '); own.declined('delete_everything'); own.text('I\'m sending it now.');
    expect(own.verdict()?.say).toBe(NOT_DONE);
    // the brain's own reading of its last reply, when it gives one, is what is judged
    expect(own.verdict('That could not be done.')).toBeUndefined();
    expect(own.heard).toBe('Sure. I\'m sending it now.');
  });
});

/** What one scripted turn can do: call a tool as a brain would, a call the brain refuses itself, write text. */
interface Turn { tool(name: string, args?: unknown): Promise<string>; decline(name: string): void; say(text: string): void }
class ScriptedBrain implements VoiceBrain {
  options?: BrainStartOptions;
  readonly turns: Array<(t: Turn) => Promise<Partial<BrainAnswer> | void> | Partial<BrainAnswer> | void> = [];
  readonly corrections: string[] = [];
  async start(o: BrainStartOptions): Promise<void> { this.options = o; }
  async ask(_text: string, on: BrainAskHandlers): Promise<BrainAnswer> {
    let out = '';
    const turn: Turn = { tool: async (name, args = {}) => { on.tool(name); return this.options!.call(name, args); }, decline: (name) => on.declined?.(name), say: (t) => { out += t; on.text(t); } };
    const extra = await (this.turns.shift() ?? (() => undefined))(turn);
    return { text: out, ...(extra ?? {}) };
  }
  async stop(): Promise<void> { /* nothing to end */ }
  corrected(piece: string): void { this.corrections.push(piece); }
}
const input = (request: string): PlannerInput => ({ request, transcript: [], ui: '', pending: [], recent: [], state: '{}' });
async function run(brain: ScriptedBrain, results: Array<Record<string, unknown>>, o: { stream?: boolean; signal?: AbortSignal } = {}) {
  const planner = new BrainPlanner({ brain });
  const heard = { text: [] as string[], tools: [] as string[], notes: [] as Array<[string, string | undefined]> };
  const stream = o.stream === false ? undefined : { text: (d: string) => heard.text.push(d), tool: (n: string) => heard.tools.push(n), note: (t: string, oc?: 'done' | 'refused' | 'failed') => heard.notes.push([t, oc]) };
  const r = await planner.run(input('x'), async () => results.shift() ?? { status: 'done', say: 'Done.' }, o.signal ?? new AbortController().signal, undefined, stream);
  return { r, heard };
}

describe('opening a project by voice', () => {
  it('uses a live project, accepts a current selection and waits for the page acknowledgement', async () => {
    const requests: unknown[] = [];
    const projects = [{ id: 'a', name: 'Old Lake', archived: true }, { id: 'b', name: 'Blue Lake', archived: false }];
    const env: ActionEnv = {
      ctx: { store: { state: { projects } } } as ActionEnv['ctx'], ui: { selectedProjectId: 'b' },
      navigate: async cmd => { requests.push(cmd); return { ok: requests.length > 1 }; }, callUsage: () => ({}),
    };
    const open = (project?: string) => ACTION_BY_NAME.get('open_project')!.run(env, { project } as never);
    expect((await open('Old Lake')).status).toBe('clarify');
    expect(requests).toEqual([]);
    expect((await open('Blue Lake')).status).toBe('failed');
    expect(await open()).toMatchObject({ status: 'done', say: 'Opened Blue Lake.' });
    expect(requests).toEqual(Array(2).fill({ type: 'open-project', projectId: 'b' }));
  });
});

describe('the planner runs it for every brain', () => {
  it('a claim the last result contradicts: the reply streams as written, then one short sentence and one activity line; the brain is told the correction', async () => {
    const brain = new ScriptedBrain();
    brain.turns.push(async (t) => { t.say('Let me check. '); await t.tool('message_agent', { text: 'hi' }); t.say('[delivery: pleased] I\'ve sent it to Kepler.'); });
    const { r, heard } = await run(brain, [{ status: 'refused', say: 'Dry run: nothing was done.' }]);
    expect(heard.text).toEqual(['Let me check. ', '[delivery: pleased] I\'ve sent it to Kepler.', ` ${NOT_DONE}`]);
    expect(heard.notes).toEqual([['The model said it had done something, but the app\'s answer to message_agent was that nothing was done, so the voice said so.', 'refused']]);
    expect(r).toEqual({ text: `Let me check. [delivery: pleased] I've sent it to Kepler. ${NOT_DONE}`, streamed: true });
    expect(brain.corrections).toEqual([` ${NOT_DONE}`]);
  });

  it('corrects a spoken project switch that never ran, without acting on the words', async () => {
    const brain = new ScriptedBrain();
    const claim = 'Okay, switching to the Blue Lake project for you.';
    brain.turns.push(t => { t.say('Okay, switching to '); t.say('the Blue Lake project for you.'); });
    const missed = await run(brain, []);
    expect(missed.heard.tools).toEqual([]);
    expect(missed.heard.text.join('')).toBe(`${claim} ${NOTHING_DONE}`);
    expect(missed.heard.notes).toHaveLength(1);
    brain.turns.push(async t => { await t.tool('open_project', { project: 'Blue Lake' }); t.say(claim); });
    expect((await run(brain, [{ status: 'done', say: 'Opened Blue Lake.' }])).r.text).toBe(claim);
    expect(claimsAction("[delivery: brisk]\nOkay, I'll switch the project to Blue Lake for you.")).toBe(true);
    expect(claimsAction('Okay, switching you to Blue Lake.')).toBe(true);
    for (const words of ['Opening a file in a project.', "I'll switch to the Lake project if you want.", 'Switching to a project keeps your other work.', 'I can open the current project.', 'Should I switch to the Blue Lake project?', 'The download is in progress.']) {
      expect(claimsAction(words), words).toBe(false);
    }
  });

  it('a claim with no tool called, a call the brain refused itself, and a waiting change said truthfully; without a stream the correction is in the text', async () => {
    const brain = new ScriptedBrain();
    brain.turns.push((t) => { t.say('Done. I\'ve messaged Kepler.'); });
    expect((await run(brain, [])).r.text).toBe(`Done. I've messaged Kepler. ${NOTHING_DONE}`);
    brain.turns.push((t) => { t.decline('delete_everything'); t.say('I\'m on it: the message is being sent.'); });
    const own = await run(brain, []);
    expect(own.heard.notes.map((n) => n[0])).toEqual(['The model said it had done something, but the app\'s answer to delete_everything was that nothing was done, so the voice said so.']);
    brain.turns.push(async (t) => { await t.tool('message_agent'); t.say('I\'ve queued it; it waits for your yes.'); });
    const honest = await run(brain, [{ status: 'needs-confirmation', say: 'Send it?', pendingId: 'p1' }]);
    expect([honest.r.text, honest.heard.notes]).toEqual(['I\'ve queued it; it waits for your yes.', []]);
    brain.turns.push((t) => { t.say('Sent.'); });
    expect(await run(brain, [], { stream: false })).toEqual({ r: { text: `Sent. ${NOTHING_DONE}`, streamed: false }, heard: { text: [], tools: [], notes: [] } });
    expect(brain.corrections).toHaveLength(3);
  });

  it('adds nothing to a truthful reply, a turn the brain settled itself, or the brain\'s own reading of its last reply that has no claim', async () => {
    const brain = new ScriptedBrain();
    brain.turns.push(async (t) => { await t.tool('message_agent'); t.say('I\'ve sent it.'); });
    expect((await run(brain, [{ status: 'done', say: 'Sent.' }])).r.text).toBe('I\'ve sent it.');
    brain.turns.push((t) => { t.say('Done! Nothing was done, though.'); return { settled: true }; });
    const settled = await run(brain, []);
    expect([settled.r.text, settled.heard.notes]).toEqual(['Done! Nothing was done, though.', []]);
    brain.turns.push((t) => { t.say('Done! '); t.say('Two teams are working.'); return { reply: 'Two teams are working.' }; });
    expect((await run(brain, [])).r.text).toBe('Done! Two teams are working.');
    expect(brain.corrections).toEqual([]);
  });
});

describe('the brains\' tool list is unchanged', () => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  it('byte for byte: the shared list on the talk path, the local brain\'s whole request, and the instructions (list 2 adds no voice action)', () => {
    // measured before the claim check moved into the planner (2026-11-23, `72174027`): it adds nothing to any of them
    // Swarm off (v1, `main`, or orchestration switched off): byte-for-byte identical to the pre-Swarm baseline.
    const shared = JSON.stringify(plannerTools(() => true, 'talk'));
    expect([Buffer.byteLength(shared), sha(shared)]).toEqual([27_168, 'f02916d4f0aff349ee2328ca9e35a97c32acc777f75138d3c85ee3fdea27a3af']);
    const wireOf = (ts: ReturnType<typeof brainTools>) => JSON.stringify(ts.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })));
    const wire = wireOf(brainTools(() => true));
    const system = `${brainSystem({ local: true })}${LOCAL_BRAIN_RULES}`;
    expect([Buffer.byteLength(wire), sha(wire)]).toEqual([27_048, 'a323c205b3813123b33a11b8661d67b959669442ef349879922050d8c6a85ebb']);
    expect([Buffer.byteLength(system), sha(system)]).toEqual([5_973, 'fb431d26b23882164aed4b313bd4e9061c4a69c33324ffc806b9e41bcecad7c7']);
    // Re-pinned at the cockpit merge of 2026-11-23: the one-press setup's optional card added 103 bytes to the list (26,865 to 26,968; the local brain's request 32,726 to 32,829).
    // Re-pinned 2026-11-24, "Can it run here?" (Model Intelligence slice 1): local_models_open takes a link and says what it
    // answers, 41 bytes more (26,968 to 27,009; the local brain's request 32,829 to 32,870)
    // Re-pinned 2026-11-25, Compare (Model Intelligence slice 3): local_models_compare adds 466–468 bytes (shared 27,009 to
    // 27,477; wire 26,897 to 27,363; local brain's request 32,870 to 33,336; local models group 4,923 to 5,389)
    // Re-pinned 2026-11-29: Watcher proposal formats are returned by get_watcher. Shorter target hints leave the
    // whole request 306 bytes smaller than before the three actions, with the system instructions unchanged.
    // Re-pinned 2026-12-26, five more video models in Creative Studio: their ids in media_create's recipe field (+78), and
    // media_download takes the id as plain text (-87), so the list is no longer written out twice: 9 bytes fewer in all.
    expect(Buffer.byteLength(wire) + Buffer.byteLength(system)).toBe(33_021);
    expect(Buffer.byteLength(wire) + Buffer.byteLength(system)).toBeLessThan(33_500);
    // Swarm on (v2 with orchestrationV2 active, 2026-12-04): adds 4 compact Swarm actions (JSON `value` proposals, matching
    // watcherActions) plus `native-workspace` in open_panel (+953 bytes total), keeping the flat whole list below 34,000 bytes.
    // Flat whole list is always sent to Codex and Claude Code brains (no `retool`) and to the local brain under
    // `AGENTIC_OS_VOICE_TOOLS=all`. In grouped mode (local brain default): Swarm adds 0 bytes when orchestration is off,
    // +75 bytes per non-Swarm turn when on before the `swarm` group loads (+56 in load_actions + 19 in open_panel), and
    // +1,009 bytes vs Swarm-off once the `swarm` group is loaded for the rest of the call.
    const onSwarm = withSwarm(() => true);
    const sharedSwarm = JSON.stringify(plannerTools(onSwarm, 'talk'));
    const wireSwarm = wireOf(brainTools(onSwarm));
    expect([Buffer.byteLength(sharedSwarm), sha(sharedSwarm)]).toEqual([28_129, '2e84b8715c14244327e80402a3542d0a18a8430277f67b9dfdceea423d96b8fd']);
    expect([Buffer.byteLength(wireSwarm), sha(wireSwarm)]).toEqual([28_001, 'aeb2d97d67f9af9b846d0ef6e98d2b788c75611e598b92d53f43c280e571bc1b']);
    expect(Buffer.byteLength(wireSwarm) + Buffer.byteLength(system)).toBe(33_974);
    expect(Buffer.byteLength(wireSwarm) + Buffer.byteLength(system)).toBeLessThan(34_000);
    const gOff = new ToolGroups(brainTools(() => true));
    const gOn = new ToolGroups(brainTools(onSwarm));
    const gOffBytes = Buffer.byteLength(wireOf(gOff.list()));
    const gOnUnloadedBytes = Buffer.byteLength(wireOf(gOn.list()));
    expect(gOnUnloadedBytes - gOffBytes).toBe(75);
    gOn.load({ group: 'swarm' });
    expect(Buffer.byteLength(wireOf(gOn.list())) - gOffBytes).toBe(1_009);
    // the grouped list's local models group (docs/voice/TOOL-LIST-STRUCTURE.md): 4,882 bytes before slice 1, 4,923 after
    // slice 1, 5,389 since slice 3; a pin, so any growth is a decision
    expect(Buffer.byteLength(wireOf(brainTools(() => true).filter((t) => groupOf(t.name) === 'local models' && !CORE_READS.includes(t.name))))).toBe(5_389);
  });
});

/**
 * A turn that ends with no words (2026-11-23): Qwen3.5 9B sometimes called the action and then said nothing. The planner
 * says the last action's own line as the reply, for every brain and list; with no action it adds nothing (the call's own
 * behaviour stands). A load of a group is no action for this (voice-tool-structure.test.ts).
 */
describe('a turn that says nothing after its action', () => {
  it('one action, then silence: the action\'s own line is said as the reply, streamed, with an activity line', async () => {
    const brain = new ScriptedBrain();
    brain.turns.push(async (t) => { await t.tool('open_panel', { panel: 'local-models' }); });
    const { r, heard } = await run(brain, [{ status: 'done', say: 'Opened Local models.' }]);
    expect(r).toEqual({ text: 'Opened Local models.', streamed: true });
    expect(heard.text).toEqual(['Opened Local models.']);
    expect(heard.notes).toEqual([['The model said nothing after its action, so the app\'s own answer was said.', 'done']]);
    // kept in the brain's own history as a correction is
    expect(brain.corrections).toEqual(['Opened Local models.']);
  });

  it('a refusal then a done action, then silence: the refusal is said first, then the last line; a dry run says it was one', async () => {
    const brain = new ScriptedBrain();
    brain.turns.push(async (t) => { await t.tool('message_agent', { text: 'hi' }); await t.tool('open_panel', { panel: 'tasks' }); });
    const { r } = await run(brain, [{ status: 'refused', say: 'Kepler is paused, so nothing was sent.' }, { status: 'done', say: 'Opened Tasks.' }]);
    expect(r.text).toBe('Kepler is paused, so nothing was sent. Opened Tasks.');
    const dry = new ScriptedBrain();
    dry.turns.push(async (t) => { await t.tool('file_issue', { title: 'flicker' }); });
    const d = await run(dry, [{ status: 'refused', say: 'Dry run: file_issue was not run and nothing was done.' }]);
    // the app's own words: the claim check finds nothing to correct in them
    expect(d.r.text).toBe('Dry run: file_issue was not run and nothing was done.');
  });

  it('no action and silence: nothing is added (the call keeps its own line); a change waiting for a yes adds nothing either', async () => {
    const none = new ScriptedBrain();
    none.turns.push(() => undefined);
    expect((await run(none, [])).r).toEqual({ text: '', streamed: false });
    const asking = new ScriptedBrain();
    asking.turns.push(async (t) => { await t.tool('add_watcher', { team: 'Atlas' }); });
    expect((await run(asking, [{ status: 'needs-confirmation', say: 'Add a Watcher to Atlas?', pendingId: 'p1' }])).r).toEqual({ text: '', streamed: false });
  });

  it('a reply that is only its delivery line counts as silence; a reply with words is left alone', async () => {
    const cue = new ScriptedBrain();
    cue.turns.push(async (t) => { await t.tool('open_panel', { panel: 'tasks' }); t.say('[delivery: calm] '); });
    expect((await run(cue, [{ status: 'done', say: 'Opened Tasks.' }])).r.text).toBe('[delivery: calm] Opened Tasks.');
    const words = new ScriptedBrain();
    words.turns.push(async (t) => { await t.tool('open_panel', { panel: 'tasks' }); t.say('Done, Tasks is open.'); });
    expect((await run(words, [{ status: 'done', say: 'Opened Tasks.' }])).r.text).toBe('Done, Tasks is open.');
  });

  it('the line chosen: a failure with no say line names the action and its error; an earlier failure is said first', () => {
    expect(silentTurnLine([{ name: 'get_task', status: 'failed', error: 'no such task' }])).toBe('get_task did not work: no such task');
    expect(silentTurnLine([{ name: 'a', status: 'failed', say: 'A failed.' }, { name: 'b', status: 'answer', say: 'Two teams.' }, { name: 'c', status: 'done', say: 'Opened.' }])).toBe('A failed. Opened.');
    expect(silentTurnLine([])).toBeUndefined();
  });
});
