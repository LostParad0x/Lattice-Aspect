import { afterEach, describe, expect, it } from 'vitest';
import { plannerTools, withSwarm } from '../voice/actions.js';
import { BrainPlanner } from '../voice/talk/brain-planner.js';
import { GROUPS_RULE, brainSystem } from '../voice/talk/brain/system.js';
import { brainTools } from '../voice/talk/brain/tools.js';
import { LocalBrain } from '../voice/talk/brain/local.js';
import { CORE_READS, CORE_TOOLS, LOAD_TOOL, TOOL_GROUPS, TOOL_STRUCTURE_ENV, ToolGroups, groupOf, relevantTools, toolStructure, type ToolSituation, type ToolStructure } from '../voice/talk/brain/tool-structure.js';
import { NOTHING_DONE } from '../voice/talk/claim-check.js';
import type { BrainAnswer, BrainAskHandlers, BrainStartOptions, BrainTool, VoiceBrain } from '../voice/talk/types.js';
import { fakeChatServer, type FakeChatServer } from './fixtures/fake-chat-server.js';

/**
 * The two candidate structures for the talk path's tool list (2026-11-23; docs/voice/TOOL-LIST-STRUCTURE.md), behind one
 * switch that is off by default: with it off nothing changes (the byte pins in voice-claim-check.test.ts and
 * voice-talk-brain-local.test.ts stay as they were); A shows each turn what the situation calls for; B a core and
 * load_actions. Stand-ins only: a scripted brain, and the local brain against the stand-in chat server.
 */

const names = (l: readonly BrainTool[]) => l.map((t) => t.name);
const TYPICAL: ToolSituation = { teamInFocus: true, teamRun: 'none', watcher: 'none', issues: true, localModels: { servers: 1 }, media: true, sharedProjectInFocus: false, request: 'What needs my attention right now?' };

/** A brain that follows a script and records each list it is shown (retool) and started with. */
interface Turn { tool(name: string, args?: unknown): Promise<string>; say(text: string): void }
class ScriptedBrain implements VoiceBrain {
  options?: BrainStartOptions;
  readonly shown: string[][] = [];
  readonly turns: Array<(t: Turn) => Promise<void> | void> = [];
  async start(o: BrainStartOptions): Promise<void> { this.options = o; }
  async ask(_text: string, on: BrainAskHandlers): Promise<BrainAnswer> {
    let out = '';
    await (this.turns.shift() ?? (() => undefined))({ tool: async (name, args = {}) => { on.tool(name); return this.options!.call(name, args); }, say: (t) => { out += t; on.text(t); } });
    return { text: out };
  }
  async stop(): Promise<void> { /* nothing to end */ }
  retool(tools: readonly BrainTool[]): void { this.shown.push(names(tools)); }
}
const plain = (): VoiceBrain => { const b = new ScriptedBrain(); return { start: (o) => b.start(o), ask: (t, on) => b.ask(t, on), stop: () => b.stop() }; };

async function turn(planner: BrainPlanner, request: string, o: { situation?: ToolSituation } = {}) {
  const ran: string[] = [], text: string[] = [], tools: string[] = [];
  const r = await planner.run({ request, transcript: [], ui: 'team "Atlas"', pending: [], recent: [], state: '{}', ...(o.situation ? { situation: o.situation } : {}) }, async (name) => { ran.push(name); return { status: 'done', say: 'Done.' }; }, new AbortController().signal, undefined, { text: (d) => text.push(d), tool: (n) => tools.push(n) });
  return { r, ran, text, tools };
}

describe('the switch', () => {
  it('is read in one place: all for the whole list, relevant for A, anything else the grouped list (the default)', () => {
    // since 2026-11-23 the grouped list with the preload is the default; `all` selects the whole list
    expect(toolStructure({})).toBe('groups');
    for (const [v, s] of [['relevant', 'relevant'], ['GROUPS', 'groups'], [' groups ', 'groups'], ['all', 'all'], [' ALL ', 'all'], ['yes', 'groups'], ['', 'groups']] as Array<[string, ToolStructure]>) expect(toolStructure({ [TOOL_STRUCTURE_ENV]: v })).toBe(s);
  });

  it('`all` (and the switch set to all), the brain is started with exactly the whole list and never shown another', async () => {
    const was = process.env[TOOL_STRUCTURE_ENV];
    process.env[TOOL_STRUCTURE_ENV] = 'all';
    try {
      for (const structure of [undefined, 'all'] as const) {
        const brain = new ScriptedBrain(), planner = new BrainPlanner({ brain, offered: () => true, ...(structure ? { structure } : {}) });
        await turn(planner, 'hello', { situation: TYPICAL });
        expect(planner.structure).toBe('all');
        expect(JSON.stringify(brain.options!.tools)).toBe(JSON.stringify(brainTools(() => true)));
        expect(brain.shown).toEqual([]);
      }
    } finally { if (was === undefined) delete process.env[TOOL_STRUCTURE_ENV]; else process.env[TOOL_STRUCTURE_ENV] = was; }
  });

  it('unset, a brain that can change its list gets the grouped list; one that cannot keeps the whole list', async () => {
    const was = process.env[TOOL_STRUCTURE_ENV];
    delete process.env[TOOL_STRUCTURE_ENV];
    try {
      expect(new BrainPlanner({ brain: new ScriptedBrain(), offered: () => true }).structure).toBe('groups');
      expect(new BrainPlanner({ brain: plain(), offered: () => true }).structure).toBe('all');
    } finally { if (was !== undefined) process.env[TOOL_STRUCTURE_ENV] = was; }
  });

  it('a brain that cannot change its list (the Codex and Claude Code brains) keeps the whole list under A and B', async () => {
    for (const structure of ['relevant', 'groups'] as const) {
      const brain = plain(), planner = new BrainPlanner({ brain, structure, offered: () => true });
      expect(planner.structure).toBe('all');
    }
  });
});

describe('the groups', () => {
  it('every action on the talk path is in the core or in exactly one group, and no group names an action that does not exist', () => {
    const all = names(brainTools(withSwarm(() => true)));
    for (const n of all) expect([n, CORE_TOOLS.includes(n) !== !!groupOf(n)]).toEqual([n, true]);
    const listed = [...CORE_TOOLS, ...Object.values(TOOL_GROUPS).flatMap((g) => g.actions)];
    expect(listed.filter((n) => !all.includes(n))).toEqual([]);
    expect(new Set(listed).size).toBe(listed.length);
    // with Swarm orchestration off, the swarm group is omitted from offered groups and load_actions
    const offGroups = new ToolGroups(brainTools(() => true));
    expect(offGroups.offered).not.toContain('swarm');
    expect(JSON.stringify(offGroups.tool)).not.toContain('swarm');
    // GPT-Live's list is not touched
    expect(plannerTools(() => true, 'live').some((t) => t.name === LOAD_TOOL)).toBe(false);
  });
});

describe('A: by relevance', () => {
  const all = brainTools(() => true);
  it('the typical situation: the core, tasks, the focused team\'s run and Watcher, Local models with a server, Image and video; not wake-ups, issues unasked, a Watcher pause', () => {
    const l = names(relevantTools(all, TYPICAL));
    for (const n of [...CORE_TOOLS, 'list_tasks', 'start_team_run', 'get_watcher', 'add_watcher', 'local_models_status', 'local_models_start', 'media_create']) expect([n, l.includes(n)]).toEqual([n, true]);
    for (const n of ['wake_rules', 'pause_wake_ups', 'pause_watcher', 'pause_team_run', 'file_issue', 'create_team', 'switch_workspace', 'local_models_search', 'local_models_download']) expect([n, l.includes(n)]).toEqual([n, false]);
    // in the catalog's own order
    expect(l).toEqual(names(all).filter((n) => l.includes(n)));
  });

  it('what a request names, a shared project in focus, a run and a Watcher there, and a module that is off', () => {
    const with_ = (o: Partial<ToolSituation>) => names(relevantTools(all, { ...TYPICAL, ...o }));
    expect(with_({ request: 'File a bug that the map flickers' })).toContain('file_issue');
    expect(with_({ request: 'File a bug', issues: false })).not.toContain('file_issue');
    expect(with_({ request: 'Download a model that holds a big context window' })).toContain('local_models_download');
    expect(with_({ localModels: { servers: 0 } })).toContain('local_models_setup');
    expect(with_({ localModels: { servers: 0 } })).not.toContain('local_models_start');
    expect(with_({ localModels: false }).some((n) => n.startsWith('local_models_'))).toBe(false);
    expect(with_({ sharedProjectInFocus: true })).toEqual(expect.arrayContaining(['wake_rules', 'pause_wake_ups']));
    expect(with_({ teamRun: 'running' })).toEqual(expect.arrayContaining(['pause_team_run', 'stop_team_run']));
    expect(with_({ teamRun: 'running' })).not.toContain('start_team_run');
    expect(with_({ watcher: 'on' })).toContain('pause_watcher');
    expect(with_({ watcher: 'on' })).not.toContain('add_watcher');
    expect(with_({ teamInFocus: false }).some((n) => n.endsWith('_watcher') || n.endsWith('_team_run'))).toBe(false);
  });

  it('the planner shows each turn its list, from the situation it is given (none: the whole list)', async () => {
    const brain = new ScriptedBrain(), planner = new BrainPlanner({ brain, structure: 'relevant', offered: () => true });
    await turn(planner, 'What needs my attention right now?', { situation: TYPICAL });
    await turn(planner, 'hello');
    expect(brain.shown).toEqual([names(relevantTools(all, TYPICAL)), names(all)]);
    expect(names(brain.options!.tools)).toEqual(names(all));
  });
});

describe('B: a core and groups loaded on demand', () => {
  it('starts on the core and load_actions; a load adds its group for the rest of the call, runs nothing in the app and is no tool run', async () => {
    const brain = new ScriptedBrain(), planner = new BrainPlanner({ brain, structure: 'groups', offered: () => true });
    let result = '';
    brain.turns.push(async (t) => { result = await t.tool(LOAD_TOOL, { group: 'issues' }); t.say('Okay, I\'ve sent it.'); });
    const first = await turn(planner, 'Note that the map flickers'); // words that name no group: nothing preloaded
    // The owner’s "B with core fix": the core and each module's one read action, then load_actions
    const core = [...names(brainTools(() => true)).filter((n) => CORE_TOOLS.includes(n) || CORE_READS.includes(n)), LOAD_TOOL];
    expect(brain.shown[0]).toEqual(core);
    expect(brain.shown[1]).toEqual(expect.arrayContaining(['list_issues', 'get_issue', 'file_issue', LOAD_TOOL]));
    expect(JSON.parse(result)).toEqual({ status: 'answer', say: 'The issues actions are now among your tools: list_issues, get_issue, file_issue. Call the one the owner asked for now.' });
    // the instructions carry the one rule about groups
    expect(brain.options!.system).toBe(brainSystem({ local: true, groups: true }));
    expect(brainSystem({ local: true, groups: true })).toBe(`${brainSystem({ local: true })}${GROUPS_RULE}`);
    // nothing ran, no "one sec", and a claim after only a load is corrected as a claim with no tool
    expect([first.ran, first.tools]).toEqual([[], []]);
    expect(first.r.text).toContain(NOTHING_DONE);
    expect(planner.groupsLoaded).toEqual(['issues']);
    // loaded groups stay loaded on later turns
    await turn(planner, 'hello');
    expect(brain.shown.at(-1)).toContain('file_issue');
    expect(names(brain.options!.tools)).toEqual([...names(brainTools(() => true)), LOAD_TOOL]);
  });

  it('a group that does not exist is refused; an action called by name while its group is not loaded runs and loads it', async () => {
    const brain = new ScriptedBrain(), planner = new BrainPlanner({ brain, structure: 'groups', offered: () => true });
    let refused = '';
    brain.turns.push(async (t) => { refused = await t.tool(LOAD_TOOL, { group: 'pizza' }); await t.tool('local_models_status'); await t.tool('local_models_start'); t.say('Started.'); });
    const r = await turn(planner, 'start a model');
    expect(JSON.parse(refused).status).toBe('refused');
    // the core read loads nothing; an action of the group loads it
    expect(r.ran).toEqual(['local_models_status', 'local_models_start']);
    expect(planner.groupsLoaded).toEqual(['local models']);
    expect(brain.shown.at(-1)).toContain('local_models_stop');
  });

  it('the preload: a group the words plainly name is in the first request of the turn, and stays; other words load nothing', async () => {
    const g = new ToolGroups(brainTools(() => true));
    expect(g.preload('Hello, can you hear me?')).toEqual([]);
    expect(g.preload('Which local models are running right now?')).toEqual([]);
    expect(g.preload('Open the Local models panel for me.')).toEqual([]);
    expect(g.preload('Who can wake agents in this project?')).toEqual([]);
    expect(g.preload('Delete the Atlas team for me.')).toEqual([]);
    expect(g.preload('Set up a watcher on this team.')).toEqual(['watchers']);
    expect(g.preload('Set up a watcher on this team.')).toEqual([]);
    expect(g.preload('File an issue that the map panel flickers')).toEqual(['issues']);
    expect(g.preload('Make a picture of a lighthouse at dusk.')).toEqual(['image and video']);
    expect(g.preload('Download a model with a long context window')).toEqual(['local models']);
    expect(g.preload('Pause the team run')).toEqual(['teams']);
    // a module that is off is not preloaded
    expect(new ToolGroups(brainTools((m) => m !== 'issues')).preload('file a bug')).toEqual([]);
    const brain = new ScriptedBrain(), planner = new BrainPlanner({ brain, structure: 'groups', offered: () => true });
    brain.turns.push(async (t) => { await t.tool('add_watcher', { team: 'Atlas' }); t.say('Asked.'); });
    const r = await turn(planner, 'Set up a watcher on this team.');
    expect(brain.shown[0]).toEqual(expect.arrayContaining(['get_watcher', 'add_watcher', 'pause_watcher', LOAD_TOOL]));
    expect(planner.preloaded).toEqual(['watchers']);
    expect(r.ran).toEqual(['add_watcher']);
    await turn(planner, 'hello');
    expect(planner.preloaded).toEqual([]);
    expect(brain.shown.at(-1)).toContain('add_watcher');
  });

  it('a turn that only loaded a group and then said nothing speaks no load result: it stays silent for the call\'s own line', async () => {
    const brain = new ScriptedBrain(), planner = new BrainPlanner({ brain, structure: 'groups', offered: () => true });
    brain.turns.push(async (t) => { await t.tool(LOAD_TOOL, { group: 'issues' }); });
    const r = await turn(planner, 'Note that the map flickers');
    expect(r.r).toEqual({ text: '', streamed: false });
    expect(r.ran).toEqual([]);
    // and a load then an action then silence says the action's line, never the load's
    brain.turns.push(async (t) => { await t.tool(LOAD_TOOL, { group: 'tasks' }); await t.tool('list_tasks'); });
    const r2 = await turn(planner, 'what about the other thing');
    expect(r2.r.text).toBe('Done.');
  });

  it('the core reads are in the first list and in no group B loads; A still sees them by their group', () => {
    const all = brainTools(() => true), g = new ToolGroups(all);
    for (const n of CORE_READS) expect([n, names(g.list()).includes(n), !!groupOf(n)]).toEqual([n, true, true]);
    expect(g.load({ group: 'shared projects' }).result).toContain('among your tools: pause_wake_ups.');
    expect(g.load({ group: 'image and video' }).result).not.toContain('media_models');
    // A is unchanged: wake_rules only with a shared project in focus
    expect(names(relevantTools(all, TYPICAL))).not.toContain('wake_rules');
  });

  it('every group loaded, the list is the whole list of today with no load tool; a group whose module is off is not offered', () => {
    const all = brainTools(() => true), g = new ToolGroups(all);
    for (const id of g.offered) g.loaded.add(id);
    expect(names(g.list())).toEqual(names(all));
    const off = new ToolGroups(brainTools((m) => m !== 'collaboration'));
    expect(off.offered).not.toContain('shared projects');
    expect(JSON.stringify(off.tool)).not.toContain('shared projects');
  });
});

describe('the local brain shows the list it is given', () => {
  const servers: FakeChatServer[] = [];
  afterEach(async () => { for (const s of servers.splice(0)) await s.close(); });
  it('each request carries the list set before it; a name it was not started with is refused; a call to a name not shown still runs', async () => {
    const s = await fakeChatServer({ script: [{ pieces: [{ text: 'Hi.' }] }, { pieces: [{ tool: { name: 'list_tasks', args: {} } }] }, { pieces: [{ text: 'Two tasks.' }] }] });
    servers.push(s);
    const b = new LocalBrain({ settings: { runtime: 'local', model: '', effort: '', endpoint: 'stand-in' }, localEndpoints: () => [{ id: 'stand-in', label: 'Stand-in', baseUrl: s.url, healthPath: '/v1/models', startTimeoutSec: 30 }] });
    const all = brainTools(() => true), ran: string[] = [];
    await b.start({ system: 'You are the voice.', tools: all, call: async (name) => { ran.push(name); return JSON.stringify({ status: 'answer', say: 'Two.' }); } });
    const on: BrainAskHandlers = { text: () => undefined, tool: () => undefined };
    b.retool(all.filter((t) => CORE_TOOLS.includes(t.name)));
    await b.ask('hello', on, new AbortController().signal);
    await b.ask('what tasks', on, new AbortController().signal);
    expect(s.chats()[0].tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(names(all).filter((n) => CORE_TOOLS.includes(n)));
    expect(ran).toEqual(['list_tasks']);
    expect(() => b.retool([{ name: 'delete_everything', description: '', parameters: {} }])).toThrow(/not started with/);
    await b.stop();
  });
});
