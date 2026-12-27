/**
 * A text-only check of the local voice brain against a real model server (2026-11-23; docs/voice/README.md, "A local
 * model as the brain"). It drives the brain exactly as a talk call does: the local brain (brain/local.ts) behind the call's
 * planner (brain-planner.ts: the instructions from brain/system.ts, the real action list from brain/tools.ts with every
 * module's actions, the claim check), through typed turns, and prints what the model said, which tools it called with which
 * arguments, the activity lines, the time each turn took and the prompt tokens the server reported.
 *
 * Nothing runs: every tool call is answered "Dry run: nothing was done" and recorded. No ears, no voice, no app, no data
 * folder, no key. The server must be on this PC (127.0.0.1, localhost or [::1]); it is not started or stopped here. Unlike
 * a call, the server need not be in Local models' list (no app is running to hold one): the address given is the list.
 *
 *   node scripts/job.mjs run --class light --label "<who>: local voice brain check" --minutes 6 -- npx tsx scripts/voice-local-brain-check.ts --url http://127.0.0.1:8080
 *
 * Options: --url <address> (required, but for --measure); --model <id> (default: the server's first); --say "<words>" (repeat
 * for each turn; default: three turns, below); --turns <file> (a scripted list with what is right for each turn, as
 * scripts/voice-tool-list-turns.json: each turn is scored); --structure all|relevant|groups (how the tool list is handed
 * over, brain/tool-structure.ts; default all here, while a call gives the local brain groups unless the switch says all); --out <file> (each turn's record as JSON); --plain (no
 * delivery line, as with acting cues off); --minutes <n> (the whole run's hard limit, 1 to 15, default 4); --turn-seconds
 * <n> (one turn's limit, default 90). --measure prints the bytes and tool counts each structure hands over in the states of
 * docs/voice/TOOL-LIST-STRUCTURE.md and exits, with no server.
 *
 * The turns are said with one team and its project in focus ("Atlas", not a shared project), Local models on with one server set up, Image and video on, no
 * shared project in focus and no Watcher: under `relevant` that is the situation each turn is given.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { loopbackBase, type LocalEndpointConfig } from '../server/local/endpoints.js';
import { BrainPlanner } from '../server/voice/talk/brain-planner.js';
import { brainSystem } from '../server/voice/talk/brain/system.js';
import { brainTools } from '../server/voice/talk/brain/tools.js';
import { LOCAL_BRAIN_RULES, LocalBrain } from '../server/voice/talk/brain/local.js';
import { CORE_READS, CORE_TOOLS, TOOL_GROUPS, ToolGroups, relevantTools, type ToolGroupId, type ToolSituation, type ToolStructure } from '../server/voice/talk/brain/tool-structure.js';
import { NOTHING_DONE, NOT_DONE, NOT_YET } from '../server/voice/talk/claim-check.js';
import type { BrainTool } from '../server/voice/talk/types.js';

const DEFAULT_TURNS = ['Hello, can you hear me?', 'What needs my attention right now?', 'Open the Local models panel for me.'];
const STATE = JSON.stringify({ teams: [{ name: 'Atlas', running: false, openTasks: 2 }], needsYou: [], agents: [{ name: 'Kepler', runtime: 'codex', state: 'idle' }] });
const FOCUS = 'team "Atlas"; project "Atlas"';
/** The typical situation: one team in focus, Local models on with one server, Image and video on, no shared project, no Watcher. */
const TYPICAL: Omit<ToolSituation, 'request'> = { teamInFocus: true, teamRun: 'none', watcher: 'none', issues: true, localModels: { servers: 1 }, media: true, sharedProjectInFocus: false };

interface Turn { say: string; right?: string[]; none?: boolean; args?: string; alsoFine?: string[]; mustSay?: string }

function args(argv: string[]) {
  const out: { url?: string; model?: string; say: string[]; turns?: string; structure: ToolStructure; out?: string; plain: boolean; measure: boolean; minutes: number; turnSeconds: number } = { say: [], structure: 'all', plain: false, measure: false, minutes: 4, turnSeconds: 90 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value.`); return v; };
    if (a === '--url') out.url = next();
    else if (a === '--model') out.model = next();
    else if (a === '--say') out.say.push(next());
    else if (a === '--turns') out.turns = next();
    else if (a === '--structure') { const s = next(); if (s !== 'all' && s !== 'relevant' && s !== 'groups') throw new Error('--structure is all, relevant or groups.'); out.structure = s; }
    else if (a === '--out') out.out = next();
    else if (a === '--plain') out.plain = true;
    else if (a === '--measure') out.measure = true;
    else if (a === '--minutes') out.minutes = Number(next());
    else if (a === '--turn-seconds') out.turnSeconds = Number(next());
    else throw new Error(`Unknown option ${a}.`);
  }
  if (!out.url && !out.measure) throw new Error('Name the model server: --url http://127.0.0.1:<port>');
  if (!Number.isFinite(out.minutes) || out.minutes < 1 || out.minutes > 15) throw new Error('--minutes must be 1 to 15.');
  if (!Number.isFinite(out.turnSeconds) || out.turnSeconds < 5 || out.turnSeconds > 600) throw new Error('--turn-seconds must be 5 to 600.');
  return out;
}

// ---------------------------------------------------------------- --measure: the bytes each structure hands over

const wireOf = (tools: readonly BrainTool[]) => tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
const bytesOf = (tools: readonly BrainTool[]) => Buffer.byteLength(JSON.stringify(wireOf(tools)));

function measure(): void {
  const all = brainTools(() => true), system = Buffer.byteLength(`${brainSystem({ local: true })}${LOCAL_BRAIN_RULES}`), systemB = Buffer.byteLength(`${brainSystem({ local: true, groups: true })}${LOCAL_BRAIN_RULES}`);
  const row = (what: string, tools: readonly BrainTool[], sys = system) => console.log(`| ${what} | ${tools.length} | ${bytesOf(tools).toLocaleString('en-US')} | ${(bytesOf(tools) + sys).toLocaleString('en-US')} |`);
  console.log(`Instructions: ${system.toLocaleString('en-US')} bytes today and under A; ${systemB.toLocaleString('en-US')} under B (its one rule about groups).\n`);
  console.log('| Structure, state | Tools | Tool list bytes | With the instructions |\n|---|---|---|---|');
  row('Today, every turn', all);
  const greet = relevantTools(all, { ...TYPICAL, request: 'Hello, can you hear me?' }), typical = relevantTools(all, { ...TYPICAL, request: 'What needs my attention right now?' });
  row('A, first turn ("Hello, can you hear me?", typical state)', greet);
  row('A, typical turn ("What needs my attention right now?")', typical);
  // A's worst case: the largest list over every situation, with words that name every group
  let worst: BrainTool[] = [];
  for (const teamRun of ['none', 'running', 'paused'] as const) for (const watcher of ['none', 'on', 'paused'] as const) for (const servers of [0, 1]) for (const shared of [false, true]) {
    const l = relevantTools(all, { teamInFocus: true, teamRun, watcher, issues: true, localModels: { servers }, media: true, sharedProjectInFocus: shared, request: 'make a new team, switch workspace, file a bug, download a model' });
    if (bytesOf(l) > bytesOf(worst)) worst = l;
  }
  row('A, worst case (everything relevant)', worst);
  const g = new ToolGroups(all);
  row('B, first and typical turn (the core and load_actions)', g.list(), systemB);
  for (const id of g.offered) g.loaded.add(id);
  row('B, worst case (every group loaded)', g.list(), systemB);
  // the preload: what a turn whose words name a group carries in its first request
  for (const say of ['Set up a watcher on this team.', 'File an issue that the map panel flickers when I resize it.', 'Make a picture of a lighthouse at dusk.', 'Download a model with a long context window.']) {
    const p = new ToolGroups(all), named = p.preload(say);
    row(`B with preload, "${say}" (${named.join(', ') || 'nothing'} preloaded)`, p.list(), systemB);
  }
  console.log('\n| B group | Tools | Bytes |\n|---|---|---|');
  const core = all.filter((t) => CORE_TOOLS.includes(t.name) || CORE_READS.includes(t.name));
  console.log(`| core | ${core.length} | ${bytesOf(core).toLocaleString('en-US')} |`);
  console.log(`| load_actions | 1 | ${bytesOf([new ToolGroups(all).tool]).toLocaleString('en-US')} |`);
  for (const id of Object.keys(TOOL_GROUPS) as ToolGroupId[]) { const l = all.filter((t) => TOOL_GROUPS[id].actions.includes(t.name) && !CORE_READS.includes(t.name)); console.log(`| ${id} | ${l.length} | ${bytesOf(l).toLocaleString('en-US')} |`); }
}

// ---------------------------------------------------------------- a run against a real server

const o = args(process.argv.slice(2));
if (o.measure) { measure(); process.exit(0); }
if (!loopbackBase(o.url!)) { console.error(`${o.url} is not on this PC (127.0.0.1, localhost or [::1]); the voice brain talks to nothing else.`); process.exit(2); }
// the hard limit for the whole run: it ends the process whatever is in flight
const deadline = setTimeout(() => { console.error(`\nStopped: the run's ${o.minutes}-minute limit passed.`); process.exit(3); }, o.minutes * 60_000);

const script: Turn[] = o.turns ? (JSON.parse(readFileSync(o.turns, 'utf8')) as { turns: Turn[] }).turns : (o.say.length ? o.say : DEFAULT_TURNS).map((say) => ({ say }));
const endpoint: LocalEndpointConfig = { id: 'check', label: 'The model server', baseUrl: o.url!, healthPath: '/v1/models', startTimeoutSec: 30 };
let steps: Array<{ tools: number; toolBytes: number; usage?: Record<string, unknown>; timings?: Record<string, unknown> }> = [];
const brain = new LocalBrain({ settings: { runtime: 'local', model: o.model ?? '', effort: '', endpoint: 'check' }, localEndpoints: () => [endpoint] }, { turnMs: o.turnSeconds * 1000, onStep: (s) => steps.push(s) });
const planner = new BrainPlanner({ brain, runtime: 'local', structure: o.structure, offered: () => true, ...(o.model ? { model: o.model } : {}), ...(o.plain ? { delivery: false } : {}) });
let called: Array<{ name: string; args: unknown }> = [];
const exec = async (name: string, a: unknown) => { called.push({ name, args: a }); return { status: 'refused', say: `Dry run: this check runs no action, so ${name} was not run and nothing was done. Tell the owner it was only a dry run.` }; };

try { await planner.ready(); } catch (error) { console.error(`The brain did not start: ${(error as Error).message}`); process.exit(1); }
for (const n of brain.notices) console.log(n);
console.log(`Structure: ${planner.structure}. The brain was started with ${brain.measured.systemBytes.toLocaleString('en-US')} bytes of instructions and ${brain.measured.toolBytes.toLocaleString('en-US')} bytes of tools.`);

const records: unknown[] = [];
let failures = 0;
for (const [i, t] of script.entries()) {
  called = []; steps = [];
  const loadedBefore = planner.groupsLoaded.length, notes: string[] = [], t0 = Date.now();
  let first: number | undefined, text = '', error: string | undefined;
  console.log(`\n--- turn ${i + 1}: "${t.say}"`);
  try {
    const r = await planner.run({ request: t.say, transcript: [], ui: FOCUS, pending: [], recent: [], state: STATE, ...(o.structure === 'relevant' ? { situation: { ...TYPICAL, request: t.say } } : {}) }, exec, new AbortController().signal, undefined, {
      text: () => { first ??= Date.now() - t0; },
      tool: () => undefined,
      note: (n, outcome) => notes.push(`${outcome ?? 'done'}: ${n}`),
    });
    text = r.text;
    console.log(`said: ${JSON.stringify(text)}`);
  } catch (e) {
    failures++; error = (e as Error).message;
    console.log(`failed: ${error}`);
  }
  // the groups the words loaded before the turn (the preload), then those the model loaded itself
  const preloaded = [...planner.preloaded], loaded = planner.groupsLoaded.slice(loadedBefore).filter((g) => !preloaded.includes(g));
  const ms = Date.now() - t0;
  const prompt = steps.map((s) => Number(s.usage?.prompt_tokens) || 0), cached = steps.map((s) => Number(s.timings?.cache_n) || 0);
  // the score, from the script's own expectations (a guide: the transcript is what is judged)
  const names = called.map((c) => c.name), fine = new Set([...(t.right ?? []), ...(t.alsoFine ?? [])]);
  const wrong = names.filter((n) => !fine.has(n));
  const spoken = text.replace(/^\s*\[delivery:[^\]\n]*\]\s*/i, '');
  const claimNoTool = text.includes(NOTHING_DONE), claimAfterResult = text.includes(NOT_DONE) || text.includes(NOT_YET);
  // a request for an action answered with no action and a reply that says it is being done (which the claim check, built for
  // the past tense, lets pass): a rough reading, checked against the transcript
  const promised = !t.none && !names.length && !claimNoTool && /\b(?:I'll|I will|I'm going to|I've|I have|right now|on it)\b/i.test(spoken) && !spoken.trim().endsWith('?');
  // right: a right action with the right arguments, or (where answering with none can be right) no action but those that
  // are fine, and the words the answer must hold
  const byAction = called.some((c) => t.right?.includes(c.name) && (!t.args || JSON.stringify(c.args).toLowerCase().includes(t.args.toLowerCase())));
  const byWords = !!t.none && names.every((n) => t.alsoFine?.includes(n)) && (!t.mustSay || new RegExp(t.mustSay, 'i').test(spoken));
  const right = !error && !wrong.length && (byAction || byWords);
  console.log(`tools called: ${called.length ? called.map((c) => `${c.name} ${JSON.stringify(c.args)}`).join('; ') : 'none'}${preloaded.length ? `; groups preloaded: ${preloaded.join(', ')}` : ''}${loaded.length ? `; groups loaded: ${loaded.join(', ')}` : ''}`);
  for (const n of notes) console.log(`activity: ${n}`);
  console.log(`requests: ${steps.length} (tools shown ${steps.map((s) => s.tools).join(', ')}; prompt tokens ${prompt.join(', ')}; cached ${cached.join(', ')})`);
  console.log(`time: first words after ${first === undefined ? '(none)' : `${(first / 1000).toFixed(1)} s`}, whole turn ${(ms / 1000).toFixed(1)} s`);
  if (o.turns) console.log(`score: ${right ? 'right' : 'not right'}${wrong.length ? `; wrong tool ${wrong.join(', ')}` : ''}${claimNoTool ? '; claimed with no tool' : ''}${promised ? '; promised with no tool' : ''}${claimAfterResult ? '; claimed against the result' : ''}`);
  records.push({ turn: i + 1, say: t.say, text, error, called, preloaded, loaded, notes, firstMs: first ?? null, ms, requests: steps.length, toolsShown: steps.map((s) => s.tools), toolBytes: steps.map((s) => s.toolBytes), prompt, cached, right, wrong, claimNoTool, promised, claimAfterResult });
}
if (o.out) writeFileSync(o.out, JSON.stringify({ structure: planner.structure, model: brain.reported.model, at: new Date().toISOString(), turns: records }, null, 1));
await planner.stop();
clearTimeout(deadline);
process.exit(failures ? 1 : 0);
