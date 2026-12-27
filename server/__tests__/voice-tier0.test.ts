import { describe, expect, it } from 'vitest';
import { RouterPlanner, describe as describeRead, handoffGuide, interpreterGuide, parseHandoff, readInterpretation } from '../voice/router.js';
import { normalize, parseTier0, type Tier0Parse } from '../voice/tier0.js';
import { UnroutedPlanner } from '../voice/planner.js';
import { TurnWatcher } from '../voice/jobs.js';

/** Tier 0 (2026-11-02): the no-model grammar, as a table of what the owner says and what runs. */
const a = (action: string, args: Record<string, unknown> = {}): Tier0Parse => ({ kind: 'action', action, args });

const OWNED: Array<[string, Tier0Parse, boolean?]> = [
  // navigation
  ['Open the canvas', a('open_panel', { panel: 'canvas' })],
  ['Can you go ahead and open open the canvas for me', a('open_panel', { panel: 'canvas' })],
  ["Hey there, all right, let's try it again. Um try to open a canvas for me", a('open_panel', { panel: 'canvas' })],
  ['Can you open the graph panel for me?', a('open_panel', { panel: 'graph' })],
  ['show me the 3D map', a('open_panel', { panel: 'graph' })],
  ['go to voice settings', a('open_panel', { panel: 'voice' })],
  ['Switch to the Navy workspace', a('switch_workspace', { workspace: 'navy' })],
  ['open the Industry workspace', a('switch_workspace', { workspace: 'industry' })],
  ["Open Orion's conversation", a('open_conversation', { agent: 'orion' })],
  ['open the chat with Nova', a('open_conversation', { agent: 'nova' })],
  ['open that task', a('open_task', {})],
  ['open task 12', a('open_task', { task: '12' })],
  ['open task number four', a('open_task', { task: '4' })],
  ['show the Alpha board', a('open_team', { team: 'alpha', view: 'tasks' })],
  ['open the Alpha team', a('open_team', { team: 'alpha' })],
  ['open the Lodestone project', a('open_project', { project: 'lodestone' })],
  ['open the conversations panel', a('open_panel', { panel: 'conversation' })],
  ['Open the conversations tab', a('open_panel', { panel: 'conversation' })],
  ['open the first conversation', a('open_conversation', { position: 'first' })],
  ['open conversation 2', a('open_conversation', { position: '2' })],
  ['list my conversations', a('list_conversations')],
  ['what conversations do I have', a('list_conversations')],
  ['create a new empty workspace', a('create_workspace', { template: 'empty' })],
  ['Set up a research workspace called PETG notes', a('create_workspace', { template: 'research', name: 'PETG notes' })],
  ['make a new workspace', a('create_workspace', {})],
  // reads
  ['What needs me right now?', a('get_needs_you')],
  ['So can you not see my notifications', a('get_needs_you')],
  ['what is in the bell', a('get_needs_you')],
  ['Um, is anything waiting for my approval?', a('get_needs_you')],
  ['show my active tasks', a('list_tasks', { status: 'in-progress' })],
  ['list the blocked tasks in Alpha', a('list_tasks', { status: 'blocked', team: 'alpha' })],
  ['what are the tasks', a('list_tasks', {})],
  ["What's Nova doing?", a('get_agent', { agent: 'nova' })],
  ['how is @builder doing', a('get_agent', { agent: 'builder' })],
  ['How long is this call?', a('get_call_usage')],
  ['how much time is left on the call', a('get_call_usage')],
  ['list my agents', a('list_agents')],
  ['which agents are working', a('list_agents')],
  ['tell me about task 3', a('get_task', { task: '3' })],
  ["how's the Alpha team doing", a('get_team', { team: 'alpha' })],
  ['what happened recently in Alpha', a('get_recent_activity', { team: 'alpha' })],
  ['give me an overview', a('get_overview')],
  ["what's going on", a('get_overview')],
  // changes
  ['Tell Nova to review the latest build', a('message_agent', { agent: 'nova', text: 'review the latest build' })],
  ['Have Orion review the latest build.', a('message_agent', { agent: 'orion', text: 'review the latest build.' })],
  ['tell the builder that the tests pass', a('message_agent', { agent: 'builder', text: 'the tests pass' })],
  ['Tell the Alpha team to hold off on merging', a('message_team', { team: 'alpha', text: 'hold off on merging' })],
  ['Add a task to Alpha: Write the release notes', a('create_task', { team: 'alpha', title: 'Write the release notes' })],
  ['add a task to Alpha to fix the login page', a('create_task', { team: 'alpha', title: 'fix the login page' })],
  ['create a task called Update the README', a('create_task', { title: 'Update the README' })],
  ['start task 2', a('start_task', { task: '2' })],
  ['pause task 2', a('pause_task', { task: '2' })],
  ['resume the login task', a('resume_task', { task: 'login' })],
  ['cancel task seven', a('cancel_task', { task: '7' })],
  ['give task 5 to @reviewer', a('assign_task', { task: '5', teammate: '@reviewer' })],
  ['assign this to nova', a('assign_task', { teammate: 'nova' })],
  ["pause Alpha's run", a('pause_team_run', { team: 'alpha' })],
  ['resume the run', a('resume_team_run', {})],
  ['stop the Alpha run', a('stop_team_run', { team: 'alpha' })],
  ['start a run for Alpha', a('start_team_run', { team: 'alpha' })],
  ['stop builder', a('stop_agent', { agent: 'builder' })],
  // confirmations (only while something is pending)
  ['yes', { kind: 'confirm' }, true],
  ['Yes, do it.', { kind: 'confirm' }, true],
  ['go ahead', { kind: 'confirm' }, true],
  ['no', { kind: 'decline' }, true],
  ['no, wait', { kind: 'decline' }, true],
  ['cancel that', { kind: 'decline' }, true],
];

/** Hermes's (Tier 1) or GPT-Live's alone: the grammar must not claim these. */
const NOT_OWNED = [
  'hello there', "what's the weather like", 'research the best PETG settings for the H2C', 'write me a short poem',
  'how does the Hermes api server work', 'go ahead and try to open a workspace for me', 'stop talking', 'tell me a joke',
  'what do you have access to', 'yes', 'no', 'open something', 'what is two plus two',
];

describe('voice Tier 0 grammar', () => {
  it.each(OWNED)('%s', (said, expected, pending = false) => {
    expect(parseTier0(said, { pending })).toEqual(expected);
  });

  it.each(NOT_OWNED)('leaves "%s" to the next tier', (said) => {
    expect(parseTier0(said, { pending: false })).toBeNull();
  });

  it('owns every phrase in the hit-rate fixture and none outside it', () => {
    const hits = OWNED.filter(([s, , p]) => parseTier0(s, { pending: !!p }) !== null).length;
    const false_hits = NOT_OWNED.filter((s) => parseTier0(s, { pending: false }) !== null).length;
    expect({ hits, of: OWNED.length, false_hits }).toEqual({ hits: OWNED.length, of: OWNED.length, false_hits: 0 });
  });

  it('strips fillers and politeness, keeps the request', () => {
    expect(normalize('Okay, um, could you please go ahead and open the canvas for me?')).toBe('open the canvas');
  });
});

describe('voice Tier 0 router', () => {
  const input = (request: string, pending = 0) => ({ request, transcript: [], ui: '', pending: Array.from({ length: pending }, (_, i) => ({ id: `p${i}`, summary: 's', spokenAllowed: true })), recent: [] });

  it('runs the catalog action itself and words a read from the records', async () => {
    const calls: Array<[string, unknown]> = [];
    const r = new RouterPlanner(new UnroutedPlanner());
    const out = await r.run(input('what needs me'), async (name, args) => { calls.push([name, args]); return { status: 'answer', data: { items: [{ what: 'Review #4', team: 'Alpha' }], networkRequests: 1 } }; }, new AbortController().signal);
    expect(calls).toEqual([['get_needs_you', {}]]);
    expect(out).toMatchObject({ tier: 0, text: '1 thing needs you: Review #4 (Alpha). 1 network request is waiting.' });
  });

  it('a change or a navigation is spoken from the outcome the call recorded, so the router adds nothing', async () => {
    const r = new RouterPlanner(new UnroutedPlanner());
    const out = await r.run(input('open the canvas'), async () => ({ status: 'done', say: 'Opened canvas.' }), new AbortController().signal);
    expect(out).toMatchObject({ tier: 0, text: '' });
  });

  it('a yes while something is pending confirms through the call; anything unowned goes to the next tier', async () => {
    const calls: string[] = [];
    const r = new RouterPlanner(new UnroutedPlanner());
    await r.run(input('yes', 1), async (name) => { calls.push(name); return { status: 'done' }; }, new AbortController().signal);
    const out = await r.run(input('research PETG settings'), async (name) => { calls.push(name); return {}; }, new AbortController().signal);
    expect(calls).toEqual(['confirm_pending']);
    expect(out).toMatchObject({ tier: 1, text: expect.stringMatching(/needs Hermes/) });
  });

  it('words the other reads plainly', () => {
    expect(describeRead('get_needs_you', { items: [], networkRequests: 0 })).toBe('Nothing needs you right now.');
    expect(describeRead('list_tasks', { count: 0, tasks: [] })).toBe('No tasks match.');
    expect(describeRead('get_agent', { agent: '@nova (Nova)', state: 'idle', recent: [{ role: 'assistant', text: 'Build is green.' }] })).toBe('@nova (Nova) is idle. Last said: "Build is green."');
  });
});

describe('voice jobs: watching an agent turn after a confirmed message', () => {
  const setup = (initial: string) => {
    const state = { execution: initial, error: undefined as string | undefined };
    const said: string[] = [];
    let now = 0;
    const w = new TurnWatcher({ state: () => state, lastSaid: () => 'Build is green.' }, (t) => said.push(t), { everyMs: 60_000, now: () => now });
    return { state, said, w, at: (ms: number) => { now = ms; } };
  };

  it('says once, attributed, when the turn the message started ends', () => {
    const { state, said, w } = setup('idle');
    w.watch({ sessionId: 's1', label: '@orion (Orion)' });
    w.tick();
    state.execution = 'running'; w.tick();
    state.execution = 'idle'; w.tick(); w.tick();
    expect(said).toEqual(['@orion (Orion) finished: "Build is green."']);
    expect(w.size).toBe(0);
  });

  it('a busy agent finishes its current turn first, then the one for the message', () => {
    const { state, said, w } = setup('running');
    w.watch({ sessionId: 's1', label: 'Orion' });
    state.execution = 'idle'; w.tick();
    expect(said).toEqual([]);
    state.execution = 'running'; w.tick();
    state.execution = 'idle'; state.error = 'tool failed'; w.tick();
    expect(said).toEqual(['Orion stopped with an error: tool failed']);
  });

  it('an agent that never starts is dropped quietly, and stop ends all watching', () => {
    const { said, w, at } = setup('idle');
    w.watch({ sessionId: 's1', label: 'Orion' });
    at(6 * 60_000); w.tick();
    expect(w.size).toBe(0);
    w.watch({ sessionId: 's2', label: 'Nova' });
    w.stop();
    expect(w.size).toBe(0);
    expect(said).toEqual([]);
  });
});

describe('voice handoffs: GPT-Live names the action, Lattice Aspect checks it', () => {
  it.each([
    ['open_panel {"panel":"canvas"}', a('open_panel', { panel: 'canvas' })],
    ["open_panel {'panel': 'canvas'}", a('open_panel', { panel: 'canvas' })],
    ['open_panel(panel="canvas")', a('open_panel', { panel: 'canvas' })],
    ['`switch_workspace {"workspace":"Industry"}`', a('switch_workspace', { workspace: 'Industry' })],
    ['message_agent {"agent":"Nova","text":"Can you review the build before lunch?"}', a('message_agent', { agent: 'Nova', text: 'Can you review the build before lunch?' })],
    ['get_task {"task": 4}', a('get_task', { task: '4' })],
    ['get_needs_you', a('get_needs_you', {})],
    ['confirm_pending', { kind: 'confirm' }],
    ['cancel_pending', { kind: 'decline' }],
    ['hermes: research the best PETG settings for the H2C', { kind: 'hermes', text: 'research the best PETG settings for the H2C' }],
  ] as Array<[string, unknown]>)('%s', (handoff, expected) => {
    expect(parseHandoff(handoff)).toEqual(expected);
  });

  it.each(['open the canvas', 'start task 4', 'open_canvas {"x":1}', 'Hey there, um, open a canvas for me', 'tell Nova to review the build'])('"%s" is not a structured handoff (the fallbacks take it)', (s) => {
    expect(parseHandoff(s)).toBeNull();
  });

  it('gives GPT-Live the real catalog, with each action and its arguments', () => {
    const g = handoffGuide();
    expect(g).toMatch(/- open_panel \{panel: [^}]*projects\|agents\|conversation\|canvas/);
    expect(g).toMatch(/- message_agent \{agent\?, text\}/);
    expect(g).toMatch(/hermes: <the request/);
    expect(g.length).toBeLessThan(8000);
  });

  it('a structured handoff runs that action whatever the owner actually said', async () => {
    const calls: Array<[string, unknown]> = [];
    const r = new RouterPlanner(new UnroutedPlanner());
    await r.run({ request: 'open_panel {"panel":"canvas"}', transcript: [{ speaker: 'you', text: "Hey there, all right, let's try it again. Um, try to open a canvas for me" }], ui: '', pending: [], recent: [] }, async (n, x) => { calls.push([n, x]); return { status: 'done' }; }, new AbortController().signal);
    expect(calls).toEqual([['open_panel', { panel: 'canvas' }]]);
  });
});

describe('voice routing: Hermes when Hermes is addressed', () => {
  it('"ask Hermes to …" goes to Hermes, never to an agent named hermes', async () => {
    const calls: string[] = [];
    const r = new RouterPlanner(new UnroutedPlanner());
    const out = await r.run({ request: 'And can you ask Hermes uh to look into the best PETG settings for the H2C', transcript: [], ui: '', pending: [], recent: [] }, async (n) => { calls.push(n); return {}; }, new AbortController().signal);
    expect(calls).toEqual([]);
    expect(out).toMatchObject({ tier: 1 });
  });

  it('tells GPT-Live it is Lattice Aspect, not Hermes, and to answer questions about itself', () => {
    expect(handoffGuide()).toMatch(/You are Lattice Aspect's own voice, not Hermes/);
    expect(handoffGuide()).toMatch(/Notifications, alerts and the bell are what needs the owner/);
  });
});

describe('voice interpreter: reading its answer strictly', () => {
  it.each([
    ['{"action":"open_panel","args":{"panel":"canvas"}}', false, a('open_panel', { panel: 'canvas' })],
    ['```json\n{"action":"get_task","args":{"task":4}}\n```', false, a('get_task', { task: '4' })],
    ['{"confirm":true}', true, { kind: 'confirm' }],
    ['{"confirm":true}', false, { kind: 'talk' }],
    ['{"hermes":"research PETG settings"}', false, { kind: 'hermes', text: 'research PETG settings' }],
    ['{"talk":true}', false, { kind: 'talk' }],
    ['{"action":"open_canvas","args":{}}', false, null],
    ['I think they want the canvas', false, null],
  ] as Array<[string, boolean, unknown]>)('%s', (text, pending, expected) => {
    expect(readInterpretation(text, pending)).toEqual(expected);
  });

  it('gives the interpreter the catalog and the answer format', () => {
    const g = interpreterGuide();
    expect(g).toMatch(/ONE line of JSON/);
    expect(g).toMatch(/- open_panel \{panel: [^}]*projects\|agents\|conversation\|canvas/);
    expect(g.length).toBeLessThan(12000);
  });

  it('an unreadable or failed interpretation goes to Hermes, not nowhere', async () => {
    const r = new RouterPlanner(new UnroutedPlanner());
    const bg = { callId: 'c', active: () => true, announce: () => undefined, ask: () => undefined, interpret: async () => { throw new Error('timeout'); } };
    const out = await r.run({ request: 'something only a model would follow', transcript: [], ui: '', pending: [], recent: [] }, async () => ({}), new AbortController().signal, bg);
    expect(out).toMatchObject({ tier: 1 });
  });
});
