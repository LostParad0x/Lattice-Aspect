import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ClaudeManagedAdapter, claudeHoldsForNamedMcp, claudeLateMcpLine } from '../agents/managed/claude.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import type { McpWait, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { mcpLateWords, mcpWaitWords, timingLine } from '../../shared/timing.js';
import type { EffectivePolicy, ManagedConfig } from '../../shared/unified.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { tmpDir, waitFor } from './helpers.js';

/**
 * Claude's MCP wait (2026-11-16, at the owner's word). A managed Claude turn held the owner's message until every MCP server
 * named for the agent had connected: 2.3 to 6 s on his real turns, mostly desktop tools' stdio servers a turn rarely uses.
 * A Trusted turn with tool search no longer waits for them: Agentic OS's own servers (its host tools, the context bridge)
 * are still waited for and checked, the owner's servers still connecting are watched beside the turn, taken into its job as
 * they come up, and each one's outcome said once. Below Trusted, and with no tool search, nothing changes. Stand-ins only:
 * the stand-in Claude (managed-runtime-fixture.ts, the real Agent SDK transport) with its MCP status answered from
 * late.json beside it, one node process per turn and at most one child of it (ended by its turn's job, by itself after
 * 20 s, or by afterAll by its exact identity). Nothing here starts the real Claude CLI or an MCP server.
 */
const cleanup: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const c of cleanup.splice(0).reverse()) { try { await c(); } catch { /* the next one still runs */ } } });
const leftovers: Array<{ pid: number; createdAt: string }> = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
afterAll(async () => { for (const l of leftovers) if (alive(l.pid) && (await runtimeJobs.describe(l.pid))?.createdAt === l.createdAt) { try { process.kill(l.pid); } catch { /* gone */ } } });
const lines = (file: string): any[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const HOST = { specs: [{ name: 'request_network_access', description: 'Ask for the network.', input: z.object({ reason: z.string() }) }], call: async () => ({ text: 'ok', success: true }) };
const TRUSTED = { access: 'standard', approvals: 'trusted' } as const;
/** Each adoption asked of the job broker, by key and when, passed on to the broker as it is. */
function watchAdopts() {
  const adopts: Array<{ key: string; at: number }> = [], original = runtimeJobs.adopt.bind(runtimeJobs);
  vi.spyOn(runtimeJobs, 'adopt').mockImplementation(async (key: string) => { adopts.push({ key, at: Date.now() }); return original(key); });
  return adopts;
}

/** How the stand-in answers: each of the owner's servers pending for lateMs after its first status answer, then outcome
 * (with two tools when connected, which its context lists unless unlisted); the bridge and the host server pending for
 * bridgeMs and hostMs; stray: a server nobody named, connected; child: a process started when the message arrives.
 * afterInputMs: each of the owner's servers is also pending until the message has arrived and for that long after it, so a
 * turn whose message goes late on a busy PC still finds them connecting (lateMs alone counts from the first status answer,
 * which races the message). untilTold: each of the owner's servers is also pending until the test tells it to come up
 * (tell(), a file beside the stand-in), for a moment the stand-in cannot see, such as the runtime being ready. */
interface Late { lateMs?: number; afterInputMs?: number; untilTold?: boolean; outcome?: 'connected' | 'failed'; bridgeMs?: number; hostMs?: number; stray?: boolean; child?: boolean; unlisted?: boolean }

function standIn(root: string, late: Late) {
  fs.writeFileSync(path.join(root, 'late.json'), JSON.stringify(late));
  const script = runtimeFixture(root, 'claude');
  let source = fs.readFileSync(script, 'utf8');
  const swap = (from: string, to: string) => { expect(source.includes(from), from).toBe(true); source = source.replace(from, to); };
  // a Trusted agent's shell runs (claude-versions.test.ts OPEN): the stand-in's probes no longer expect every one refused
  swap("if(result?.hookSpecificOutput?.permissionDecision!=='deny')throw Error('Policy failed to deny '+tool);", '');
  // the attached notes' helper is only reported, never started
  swap("if(!contextServer||mode.startsWith('slow-cmd-mcp'))return;", 'return;');
  swap('let mcpStatusCalls=0;', String.raw`let mcpStatusCalls=0;
const late = JSON.parse(fs.readFileSync(path.join(root,'late.json'),'utf8'));
let firstStatus = 0, inputAt = 0, sdkServers = [];
const after = (ms) => !!firstStatus && Date.now() - firstStatus >= (ms || 0);
const mcpConfig = () => { const at = process.argv.indexOf('--mcp-config'); return at >= 0 ? JSON.parse(process.argv[at+1]).mcpServers || {} : {}; };
const named = () => Object.keys(mcpConfig()).filter(n => n !== 'agentic_context');
const outcome = () => after(late.lateMs ?? 3000) && (!late.afterInputMs || (!!inputAt && Date.now() - inputAt >= late.afterInputMs)) && (!late.untilTold || fs.existsSync(path.join(root,'told'))) ? (late.outcome || 'connected') : 'pending';
const lateList = () => {
 const cfg = mcpConfig(), list = [];
 if (cfg.agentic_context) list.push({name:'agentic_context',status:after(late.bridgeMs)?'connected':'pending',tools:after(late.bridgeMs)?[{name:'read_context'},{name:'search_context'}]:[]});
 if (sdkServers.includes('agentic_os')) list.push({name:'agentic_os',status:after(late.hostMs)?'connected':'pending',tools:after(late.hostMs)?[{name:'request_network_access'}]:[]});
 for (const name of named()) list.push({name,status:outcome(),tools:outcome()==='connected'?[{name:'mesh_info'},{name:'scene_save'}]:[]});
 if (late.stray) list.push({name:'foreign',status:'connected',tools:[]});
 return list;
};
const lateStatus = (id) => { firstStatus ||= Date.now(); mcpStatusCalls++; const list = lateList(); record({fixture:'mcp-status',at:Date.now(),since:Date.now()-firstStatus,list:list.map(s=>s.name+':'+s.status)}); control(id,{mcpServers:list}); };
const lateTools = () => outcome()==='connected' && !late.unlisted ? named().flatMap(n => [{name:'mcp__'+n+'__mesh_info',serverName:n,tokens:700,isLoaded:false},{name:'mcp__'+n+'__scene_save',serverName:n,tokens:800,isLoaded:false}]) : [];
const lateInput = () => {
 inputAt = Date.now();
 record({fixture:'input',at:inputAt,since:inputAt-firstStatus,list:lateList().map(s=>s.name+':'+s.status)});
 if (late.child) { const c = require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'ignore',detached:true}); c.unref(); fs.writeFileSync(path.join(root,'late-child.pid'),String(c.pid)); }
};`);
  swap("if(subtype==='initialize') { hooks=m.request.hooks;", "if(subtype==='initialize') { hooks=m.request.hooks;sdkServers=m.request.sdkMcpServers||[];");
  swap("else if(subtype==='mcp_status') {", "else if(subtype==='mcp_status') {lateStatus(m.request_id);} else if(false) {");
  swap('skills:{includedSkills:0},mcpTools:[]', 'skills:{includedSkills:0},mcpTools:lateTools()');
  // its init message: tool search when the turn names it, and the servers as they stand when the message arrives
  swap("tools:['Read','Write','AskUserQuestion']", "tools:['Read','Write','AskUserQuestion',...(process.argv.some(a=>a.split(',').includes('ToolSearch'))?['ToolSearch']:[])]");
  swap("...(mode==='chrome'?[{name:'claude-in-chrome',status:'connected'}]:[])],model:'fixture-model',permissionMode", "...(mode==='chrome'?[{name:'claude-in-chrome',status:'connected'}]:[]),...lateList().filter(s=>s.name!=='agentic_context'&&s.name!=='foreign').map(s=>({name:s.name,status:s.status}))],model:'fixture-model',permissionMode");
  swap("if(mode==='slow-mcp')record({fixture:'mcp-at-input',statusCalls:mcpStatusCalls});", "if(mode==='slow-mcp')record({fixture:'mcp-at-input',statusCalls:mcpStatusCalls});lateInput();");
  fs.writeFileSync(script, source);
  return script;
}

/** The longest an answer waits for its condition (answerWhen): past the 30 s a late server is watched for (claude.ts). */
const ANSWER_WHEN_MS = 40_000;
/** How far the stand-in's clock and this process's may disagree when a time of one is set against a time of the other:
 * each process keeps its own reading of the PC's clock (seen: an answer written 1 ms "after" it was received). It has
 * nothing to do with how busy the PC is. */
const CLOCKS_MS = 50;
/** How long the owner lets a turn go on after the watch told a late server's outcome (toldThenWatched): a window in which
 * something must not happen, a second look or a second line, like the 2.5 s a runtime is held for below, and not a time in
 * which anything has to finish. Four of the watch's looks (LATE_MCP_LOOK_MS, 250 ms in claude.ts); a busy PC only makes it
 * longer. */
const AFTER_TOLD_MS = 1000;
/** The owner answers once the watch has told a late server's outcome and AFTER_TOLD_MS have passed since (answerWhen). */
const toldThenWatched = (seen: { waits: ReadonlyArray<McpWait> }) => seen.waits.some((w) => w.beside === 'late' && Date.now() - w.to >= AFTER_TOLD_MS);
/** One Claude turn on the stand-in, the adapter alone. answerWhen: the owner answers once this holds of what the turn was
 * told (looked at every 50 ms, and after ANSWER_WHEN_MS whatever it says), for a turn that has to last until something has
 * happened; without it the owner answers at once. hold: its first request is never answered, so the turn waits until it is
 * stopped or closed. */
function claudeTurn(o: { late: Late; config?: Partial<ManagedConfig>; mcp?: boolean; context?: boolean; host?: boolean; answerWhen?: (seen: { waits: ReadonlyArray<McpWait> }) => unknown; hold?: boolean; gate?: Promise<void> }) {
  const root = fs.realpathSync.native(tmpDir('aos-claude-wait-')), home = path.join(root, 'home'); fs.mkdirSync(home);
  const script = standIn(root, o.late);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AOS_FIXTURE_ROOT: root };
  const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
  const events: Array<{ kind: string; text: string; detail?: any; at: number }> = [], waits: Array<McpWait & { at: number }> = [], policies: EffectivePolicy[] = [], stages: string[] = [], stageAt: Record<string, number> = {};
  const sink: RuntimeSink = {
    binding: (_id, policy) => { policies.push(policy); }, acknowledged: () => undefined, event: (e) => { events.push({ ...(e as never), at: Date.now() }); }, resolved: () => undefined,
    request: (r) => {
      if (o.hold) return;
      const respond = () => void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { '0': ['one'] } } : { decision: 'allow-once' });
      if (r.kind !== 'input' || !o.answerWhen) { setTimeout(respond, 0); return; }
      const until = Date.now() + ANSWER_WHEN_MS, timer = setInterval(() => { if (o.answerWhen!({ waits }) || Date.now() >= until) { clearInterval(timer); respond(); } }, 50);
      cleanup.push(() => clearInterval(timer));
    },
    stage: (s) => { stages.push(s); stageAt[s] ??= Date.now(); }, mcpWait: (w) => { waits.push({ ...w, at: Date.now() }); },
    // a runtime started ahead of its send waits here for the send (service.ts warmSink); a send's own checks are joined here
    ...(o.gate ? { beforeSubmit: () => o.gate! } : {}),
  };
  const generation = randomUUID(), mcp = o.mcp ?? true;
  const spec: RuntimeSpec = { osId: randomUUID(), actionId: randomUUID(), generation, cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, ...(mcp ? { mcp: ['maya'], accessContract: 4 } : {}), ...o.config } as ManagedConfig, ...(mcp ? { mcpServers: { maya: { type: 'stdio', command: 'python.exe' } } } : {}), ...(o.context ? { contextServer: { command: 'never-started.exe', args: [] } } : {}), ...(o.host ? { hostTools: HOST } : {}) };
  const handle: RuntimeHandle = adapter.start(spec, sink);
  let ended = 0;
  void handle.done.then(() => { ended = Date.now(); }, () => undefined);
  cleanup.push(async () => { await handle.close().catch(() => undefined); await handle.exited?.catch(() => undefined); });
  const calls = () => lines(path.join(root, 'calls.jsonl'));
  const input = () => calls().find((c) => c.fixture === 'input');
  /** The stand-in's status answers before the message arrived and after it, by the order it wrote them in. */
  const looks = () => { const all = calls(), at = all.findIndex((c) => c.fixture === 'input'); return { before: all.slice(0, Math.max(0, at)).filter((c) => c.fixture === 'mcp-status'), after: at < 0 ? [] : all.slice(at + 1).filter((c) => c.fixture === 'mcp-status') }; };
  const lateLines = (server = 'maya') => events.filter((e) => e.kind === 'diagnostic' && e.text.startsWith(`${server}, an MCP server named for this agent,`));
  /** The owner's servers come up from now (Late untilTold). */
  const tell = () => fs.writeFileSync(path.join(root, 'told'), '');
  /** When the turn ended, by this process's clock (0 until it has). */
  const endedAt = () => ended;
  return { root, handle, generation, events, waits, policies, stages, stageAt, calls, input, looks, lateLines, tell, endedAt };
}

describe('Claude\'s MCP wait: whose servers a turn waits for', () => {
  it('a Trusted agent whose turn names tool search does not wait for its named servers; every other turn does', () => {
    const s = (config: Partial<ManagedConfig>) => ({ config: { model: 'm', policy: 'workspace', trustRuntime: true, ...config } as ManagedConfig });
    expect(claudeHoldsForNamedMcp(s({ ...TRUSTED, mcp: ['maya'] }))).toBe(false);
    expect(claudeHoldsForNamedMcp(s({ ...TRUSTED, mcpRead: ['rea'] }))).toBe(false);
    expect(claudeHoldsForNamedMcp(s({ ...TRUSTED, grants: ['browser'] }))).toBe(false);
    expect(claudeHoldsForNamedMcp(s({ ...TRUSTED, policy: 'review', mcp: ['maya'] }))).toBe(false); // Trusted in any role
    // below Trusted: other approvals, or Trusted outside Standard Local
    expect(claudeHoldsForNamedMcp(s({ access: 'standard', approvals: 'scoped', mcp: ['maya'] }))).toBe(true);
    expect(claudeHoldsForNamedMcp(s({ access: 'standard', mcp: ['maya'] }))).toBe(true);
    expect(claudeHoldsForNamedMcp(s({ access: 'restricted', approvals: 'trusted', mcp: ['maya'] }))).toBe(true);
    // no tool search: nothing of the owner's to find on demand (the context bridge and host tools are waited for anyway)
    expect(claudeHoldsForNamedMcp(s({ ...TRUSTED }))).toBe(true);
  });

  it('says each late server\'s outcome in plain words, with what tells whether its tools could be found', () => {
    expect(claudeLateMcpLine({ name: 'maya', status: 'connected', ms: 3040, tools: 71, listed: { all: 71, deferred: 71 }, toolSearch: true })).toBe('maya, an MCP server named for this agent, connected 3.04 s after the message went in, with 71 tools; Claude\'s context then listed 71 of them, 71 left out of the prompt for its tool search to find.');
    expect(claudeLateMcpLine({ name: 'maya', status: 'connected', ms: 40, tools: 1, listed: { all: 1, deferred: 0 } })).toBe('maya, an MCP server named for this agent, connected by the time the message went in, with 1 tool; Claude\'s context then listed 1 of them.');
    expect(claudeLateMcpLine({ name: 'maya', status: 'connected', ms: 4200, tools: 2, listed: { all: 0, deferred: 0 }, toolSearch: false })).toBe('maya, an MCP server named for this agent, connected 4.20 s after the message went in, with 2 tools; Claude\'s context did not list them yet, so its tool search may not find them in this turn; Claude Code did not report its tool search for this turn, so they may reach the agent only on its next turn.');
    expect(claudeLateMcpLine({ name: 'maya', status: 'connected', ms: 1500 })).toBe('maya, an MCP server named for this agent, connected 1.50 s after the message went in, its tools not counted; whether Claude\'s context listed them was not reported.');
    expect(claudeLateMcpLine({ name: 'fusion_360', status: 'failed', ms: 9400 })).toBe('fusion_360, an MCP server named for this agent, failed 9.40 s after the message went in; the turn goes on without its tools.');
    expect(claudeLateMcpLine({ name: 'x', status: 'needs-auth', ms: 1000 })).toBe('x, an MCP server named for this agent, needed a sign-in 1.00 s after the message went in; the turn goes on without its tools.');
    expect(claudeLateMcpLine({ name: 'blender', status: 'pending', ms: 30_010, limit: true })).toBe('blender, an MCP server named for this agent, was still connecting 30.0 s after the message went in and is no longer watched; the turn goes on without waiting for it.');
  });

  it('the stage times say which servers were not waited for and how each came out, never as a wait that held the start', () => {
    expect(mcpLateWords({ mcpLeft: 1400, 'mcpLate?:maya': 0, 'mcpLate:maya': 3040 })).toBe('MCP servers not waited for, still connecting as the message went in: maya connected 3.04 s after it');
    expect(mcpLateWords({ mcpLeft: 1400, 'mcpLate?:maya': 0, 'mcpLate?:fusion_360': 0, 'mcpLate!:fusion_360': 9400 })).toBe('MCP servers not waited for, still connecting as the message went in: maya not seen to connect before the turn ended, fusion_360 failed 9.40 s after it');
    expect(mcpLateWords({ mcpLeft: 1400, 'mcpLate?:blender': 30_010 })).toBe('MCP servers not waited for, still connecting as the message went in: blender still connecting 30.0 s after it');
    expect(mcpLateWords({ submitted: 1400 })).toBeUndefined();
    // the words before this change read as they did, and a real wait (the context bridge's) is still said as one
    expect(mcpWaitWords({ mcp: [500, 10_020], 'mcp!:fusion_360': 9_400 })).toBe('MCP servers held the start 9.52 s (fusion_360 failed after 9.40 s)');
    expect(mcpWaitWords({ mcp: [300, 1500], 'mcp:agentic_context': 1200, mcpLeft: 1600, 'mcpLate?:maya': 0, 'mcpLate:maya': 1500 })).toBe('MCP servers held the start 1.20 s (agentic_context 1.20 s); MCP servers not waited for, still connecting as the message went in: maya connected 1.50 s after it');
    expect(timingLine({ submitted: 1600, mcpLeft: 1600, 'mcpLate?:maya': 0 })).toBe('Start timing: submitted 1.60 s after it was recorded; MCP servers not waited for, still connecting as the message went in: maya not seen to connect before the turn ended.');
  });
});

describe('Claude\'s MCP wait on the stand-in Claude (real Agent SDK transport)', () => {
  it('Trusted with tool search, a named server pending for 3 s: its own servers checked first, the message sent without those 3 s, the late server adopted and said once', async () => {
    const adopts = watchAdopts();
    // No fixed time decides this turn. It allowed the message 2.6 s from the first status answer and expected maya, 3 s from
    // that answer, more than 800 ms after the message: two limits that disagree, and a full check of 2026-12-02 sent the
    // message at least 2.2 s in and read 781 ms. Now maya is connecting for 3 s from the first status answer and for 0.8 s
    // after the message arrives, whenever that is, and the owner answers AFTER_TOLD_MS after its outcome was told; what is
    // checked is the order of things and where each time is counted from
    const t = claudeTurn({ late: { lateMs: 3000, afterInputMs: 800, bridgeMs: 1200, hostMs: 300 }, config: TRUSTED, context: true, host: true, answerWhen: toldThenWatched });
    expect(await t.handle.done).toEqual({ state: 'finished', error: undefined });
    // sent after the bridge and the host tools connected (each checked as before), with maya still connecting
    const input = t.input(), looks = t.looks(), before = looks.before.at(-1), own = ['agentic_context:connected', 'agentic_os:connected'];
    expect(input.since).toBeGreaterThanOrEqual(1200);
    expect(before.list).toEqual(expect.arrayContaining([...own, 'maya:pending']));
    expect(input.list).toContain('maya:pending');
    // without maya's 3 s: the message went on the first look that showed Agentic OS's own servers connected. A turn held for
    // maya would have looked again, with them connected and maya still connecting
    expect(looks.before.filter((c) => own.every((s) => c.list.includes(s)))).toEqual([before]);
    // the wait that held it was for Agentic OS's own servers, the bridge slowest, and names only them; maya is told as not
    // waited for
    const held = t.waits.filter((w) => !w.beside);
    expect(held.flatMap((w) => w.servers.map((s) => s.name))).toEqual(['agentic_context', 'agentic_os']);
    expect(t.waits.find((w) => w.beside === 'left')?.servers.map((s) => s.name)).toEqual(['maya']);
    const late = t.waits.filter((w) => w.beside === 'late');
    expect(late).toHaveLength(1);
    expect(late[0]!.servers).toEqual([{ name: 'maya', ms: expect.any(Number) }]);
    // maya's time is counted from when the message went in. The count starts once the message was handed over and no later
    // than the watch's first look (the first status answer after the message)...
    const left = t.waits.find((w) => w.beside === 'left')!, ms = late[0]!.servers[0]!.ms;
    expect(left.from).toBeGreaterThanOrEqual(t.stageAt['submission-begun']!);
    expect(left.from).toBeLessThanOrEqual(looks.after[0].at + CLOCKS_MS);
    expect(late[0]!.from).toBe(left.from);
    // ...and runs to the look that found it connected: no less than up to the stand-in's first answer saying so, which came
    // 0.8 s or more after the message arrived, and no more than up to the telling
    const cameUp = looks.after.find((c) => c.list.includes('maya:connected'));
    expect(cameUp.at - input.at).toBeGreaterThanOrEqual(800);
    expect(ms).toBeGreaterThanOrEqual(cameUp.at - left.from - CLOCKS_MS);
    expect(ms).toBeLessThanOrEqual(late[0]!.to - left.from);
    // said once, in the words for that time, with its tools and what Claude's context listed of them
    const said = t.lateLines();
    expect(said).toHaveLength(1);
    expect(said[0]!.text).toBe(claudeLateMcpLine({ name: 'maya', status: 'connected', ms, tools: 2, listed: { all: 2, deferred: 2 }, toolSearch: true }));
    expect(said[0]!.detail.lateMcp).toMatchObject({ server: 'maya', status: 'connected', afterMs: ms, tools: 2, listed: 2, deferred: 2, toolSearch: true });
    // and once only: the turn went on AFTER_TOLD_MS past the telling, and the watch took no look after the one that found
    // maya connected (a watch ends once its last server is told; one that did not would look, and say it, again)
    expect(t.endedAt() - late[0]!.to).toBeGreaterThanOrEqual(AFTER_TOLD_MS);
    expect(looks.after.slice(looks.after.indexOf(cameUp) + 1)).toEqual([]);
    // the record: what was not waited for, and maya's status once it came up
    const first = t.policies[0]!, last = t.policies.at(-1)!;
    expect(first.runtime.mcpNotWaitedFor).toEqual(['maya']);
    expect(first.runtime.mcpServers).toEqual([{ name: 'maya', status: 'pending' }]);
    expect(first.limitations.some((l) => l.startsWith('Not waited for, as it runs Trusted with tool search: the MCP server you named that was still connecting when the message went in (maya)'))).toBe(true);
    expect(last.runtime.mcpServers).toEqual([{ name: 'maya', status: 'connected' }]);
    // custody: the look before input, then one as maya came up, after the answer that it had and before it was said (its job
    // is attached on Windows)
    if (process.platform === 'win32') {
      const mine = adopts.filter((a) => a.key === t.generation);
      expect(mine.length).toBeGreaterThanOrEqual(2);
      expect(mine.some((a) => a.at >= cameUp.at - CLOCKS_MS && a.at <= said[0]!.at)).toBe(true);
    }
  }, 60_000);

  it('below Trusted: held for the named server as before', async () => {
    const t = claudeTurn({ late: { lateMs: 3000 }, config: { access: 'standard', approvals: 'scoped' } });
    expect(await t.handle.done).toEqual({ state: 'finished', error: undefined });
    expect(t.input().since).toBeGreaterThanOrEqual(3000);
    expect(t.input().list).toContain('maya:connected');
    expect(t.lateLines()).toEqual([]);
    expect(t.waits.filter((w) => w.beside)).toEqual([]);
    expect(t.waits[0]!.servers.map((s) => s.name)).toEqual(['maya']);
    expect(t.policies[0]!.runtime.mcpNotWaitedFor).toBeUndefined();
  }, 60_000);

  it('no tool search (no server of the owner\'s, only the context bridge): held for the bridge as before, Trusted too', async () => {
    const t = claudeTurn({ late: { bridgeMs: 1200 }, config: TRUSTED, mcp: false, context: true });
    expect(await t.handle.done).toEqual({ state: 'finished', error: undefined });
    expect(t.input().since).toBeGreaterThanOrEqual(1200);
    expect(t.input().list).toContain('agentic_context:connected');
    expect(t.waits.filter((w) => w.beside)).toEqual([]);
    expect(t.waits[0]!.servers.map((s) => s.name)).toEqual(['agentic_context']);
  }, 60_000);

  it('a server nobody named, there at the first answer: refused before input, Trusted or not', async () => {
    for (const config of [TRUSTED, { access: 'standard', approvals: 'scoped' } as const]) {
      const t = claudeTurn({ late: { lateMs: 3000, stray: true }, config });
      const result = await t.handle.done;
      expect(result.state, JSON.stringify(config)).toBe('failed');
      expect(result.error).toMatch(/Claude Code loaded a server this agent was not given: foreign \(connected\)/);
      expect(t.input()).toBeUndefined();
      expect(t.stages).not.toContain('submission-begun');
    }
  }, 60_000);

  it('a runtime started ahead of its send (held at beforeSubmit): nothing is watched or said before the message goes, and the watch starts when it does', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    // maya came up 1.5 s after the first status answer, which was before ready when the checks before input took longer
    // (reproduced 2026-12-02 by slowing the adoption before ready by 2.5 s: every check passed, and maya was up 1 s before
    // the hold began), and the owner answered 0.5 s after the turn's question, while the line waits on a look, an adoption
    // and a read of context usage, so it was never said when those took longer (reproduced by slowing the watch's adoption
    // by 1.1 s). Now maya comes up when this test tells it to, once it has seen the runtime ready, and the owner answers
    // AFTER_TOLD_MS after the watch told maya's outcome. The 2.5 s held is deliberate: the time in which nothing may be
    // looked at or said
    const t = claudeTurn({ late: { lateMs: 0, untilTold: true }, config: TRUSTED, gate, answerWhen: toldThenWatched });
    await waitFor(() => t.stages.includes('ready') || undefined);
    t.tell();
    await new Promise((r) => setTimeout(r, 2500));
    // maya connected while the runtime waited for its send: no look was taken and nothing was said meanwhile
    const looksWhileHeld = t.calls().filter((c) => c.fixture === 'mcp-status' && c.at > t.stageAt.ready! + CLOCKS_MS);
    expect(looksWhileHeld).toEqual([]);
    expect(t.waits.filter((w) => w.beside)).toEqual([]);
    expect(t.lateLines()).toEqual([]);
    expect(t.stages).not.toContain('submission-begun');
    open();
    expect(await t.handle.done).toEqual({ state: 'finished', error: undefined });
    // every status look before the message found maya connecting, so none was taken after it was told to come up, which was
    // after ready (this needs neither clock), and the message found it up
    const looks = t.looks();
    expect(looks.before.length).toBeGreaterThan(0);
    expect(looks.before.filter((c) => !c.list.includes('maya:pending'))).toEqual([]);
    expect(t.input().list).toContain('maya:connected');
    // the guard's order holds: submission begun, then the message; the watch began after it, counted maya's time from no
    // earlier than that and no later than its first look, and said maya once
    const begun = t.stageAt['submission-begun']!, late = t.waits.find((w) => w.beside === 'late')!;
    expect(t.input().at).toBeGreaterThanOrEqual(begun - CLOCKS_MS);
    expect(t.waits.find((w) => w.beside === 'left')!.at).toBeGreaterThanOrEqual(begun);
    expect(late.from).toBeGreaterThanOrEqual(begun);
    expect(late.from).toBeLessThanOrEqual(looks.after[0].at + CLOCKS_MS);
    const said = t.lateLines();
    expect(said).toHaveLength(1);
    expect(said[0]!.at).toBeGreaterThan(begun);
    // said from the watch's first look, which found it up and was its only one: the turn went on AFTER_TOLD_MS past the
    // telling with no other. A look not answered within 5 s ends the watch with nothing said, so the time in the line is
    // below 10 s and has two decimals
    expect(looks.after).toHaveLength(1);
    expect(looks.after[0].list).toContain('maya:connected');
    expect(t.endedAt() - late.to).toBeGreaterThanOrEqual(AFTER_TOLD_MS);
    expect(said[0]!.text).toMatch(/^maya, an MCP server named for this agent, connected (by the time the message went in|\d+\.\d\d s after the message went in), with 2 tools;/);
  }, 60_000);

  it('a late server that fails: said once, and the turn carries on', async () => {
    // No fixed time decides this turn. maya was connecting for 1.5 s from the first status answer, so a message that went
    // later found it failed already (reproduced 2026-12-02 by adding 2.5 s before the message), and the owner answered 2.5 s
    // after the turn's question, so a telling slowed past that was never said (reproduced by slowing the watch's adoption by
    // 1.1 s). Now maya is connecting until 1 s after the message arrives, whenever that is, then fails, and the owner
    // answers AFTER_TOLD_MS after its outcome was told
    const t = claudeTurn({ late: { lateMs: 0, afterInputMs: 1000, outcome: 'failed' }, config: TRUSTED, answerWhen: toldThenWatched });
    expect(await t.handle.done).toEqual({ state: 'finished', error: undefined });
    // sent on the first status answer, with maya connecting: with no context bridge and no host tools there is nothing for
    // the turn to wait for, and a turn held for maya would have looked again
    expect(t.looks().before).toHaveLength(1);
    expect(t.input().list).toContain('maya:pending');
    const said = t.lateLines();
    expect(said).toHaveLength(1);
    // its time is counted from when the message went in (between "submission begun" and the watch's first look) to the look
    // that found it failed: no less than up to the stand-in's first answer saying so, 1 s or more after the message arrived,
    // and no more than up to the telling. The line is the product's own for that time, whose seconds have one decimal from
    // 10 s on (reproduced 2026-12-02 by making this process stand still 11 s after the message)
    const late = t.waits.find((w) => w.beside === 'late')!, ms = late.servers[0]!.ms, looks = t.looks();
    const failed = looks.after.find((c) => c.list.includes('maya:failed'));
    expect(late.from).toBeGreaterThanOrEqual(t.stageAt['submission-begun']!);
    expect(late.from).toBeLessThanOrEqual(looks.after[0].at + CLOCKS_MS);
    expect(failed.at - t.input().at).toBeGreaterThanOrEqual(1000);
    expect(ms).toBeGreaterThanOrEqual(failed.at - late.from - CLOCKS_MS);
    expect(ms).toBeLessThanOrEqual(late.to - late.from);
    expect(said[0]!.text).toBe(claudeLateMcpLine({ name: 'maya', status: 'failed', ms }));
    expect(late.servers[0]).toMatchObject({ name: 'maya', failed: true });
    expect(t.policies.at(-1)!.runtime.mcpServers).toEqual([{ name: 'maya', status: 'failed' }]);
    // and said once only: the turn went on AFTER_TOLD_MS past the telling, and the watch took no look after the one that
    // found maya failed
    expect(t.endedAt() - late.to).toBeGreaterThanOrEqual(AFTER_TOLD_MS);
    expect(looks.after.slice(looks.after.indexOf(failed) + 1)).toEqual([]);
  }, 60_000);
});

describe.runIf(process.platform === 'win32')('Claude\'s MCP wait: custody of what starts after input (stand-in, its generation\'s job)', () => {
  // the process the stand-in started as the message arrived, as a late server's would be
  const lateChild = (t: ReturnType<typeof claudeTurn>) => waitFor(() => { const f = path.join(t.root, 'late-child.pid'); return fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) || undefined : undefined; });
  const memberOf = async (generation: string, pid: number) => { for (const t0 = Date.now(); Date.now() - t0 < 10_000; await new Promise((r) => setTimeout(r, 100))) { const m = (await runtimeJobs.members(generation)).members.find((x) => x.pid === pid); if (m) return m; } return undefined; };

  it('Stop during the watch: the late process is in the job and ends with it, the watch ends with the turn, nothing is said after', async () => {
    const adopts = watchAdopts();
    const t = claudeTurn({ late: { lateMs: 20_000, child: true }, config: TRUSTED, hold: true });
    await waitFor(() => t.waits.find((w) => w.beside === 'left'));
    const pid = await lateChild(t);
    const member = await memberOf(t.generation, pid);
    expect(member).toMatchObject({ state: 'running' });
    leftovers.push({ pid, createdAt: member!.createdAt });
    const beforeStop = adopts.filter((a) => a.key === t.generation).length;
    // Stop, as the service does it: the generation marked forced, the turn interrupted, then closed
    runtimeJobs.force(t.generation);
    await t.handle.interrupt();
    const result = await t.handle.done, ended = Date.now(), seen = t.events.length;
    expect(result.state).toBe('interrupted');
    // the watch's last adoption ran before the runtime was closed
    expect(adopts.filter((a) => a.key === t.generation).length).toBeGreaterThan(beforeStop);
    await t.handle.close(); await t.handle.exited;
    expect(alive(pid)).toBe(false);
    expect(t.handle.tree?.()).toMatchObject({ job: 'attached' });
    // nothing of maya was said, then or after; no look runs on after the turn's end
    await new Promise((r) => setTimeout(r, 700));
    expect(t.events.length).toBe(seen);
    expect(t.lateLines()).toEqual([]);
    expect(t.waits.filter((w) => w.beside === 'late')).toEqual([]);
    const looks = t.calls().filter((c) => c.fixture === 'mcp-status' && c.at > ended);
    expect(looks).toEqual([]);
  }, 60_000);

  it('a turn that ends before the server settles: nothing said after its end, and the late process is owned (in the job, named at its exit)', async () => {
    const adopts = watchAdopts();
    const t = claudeTurn({ late: { lateMs: 20_000, child: true }, config: TRUSTED });
    const result = await t.handle.done;
    expect(result).toEqual({ state: 'finished', error: undefined });
    // the watch's last adoption, after the message went in and before the runtime was closed
    expect(adopts.some((a) => a.key === t.generation && a.at >= t.input().at)).toBe(true);
    const pid = await lateChild(t), seen = t.events.length;
    await t.handle.close(); await t.handle.exited;
    // a normal finish ends nothing: the late process is left running, as a member of the turn's job, named in its tree
    const tree = t.handle.tree?.(), named = tree?.atExit?.survivors?.find((s) => s.pid === pid);
    if (named) leftovers.push({ pid, createdAt: named.createdAt });
    expect(tree).toMatchObject({ job: 'attached' });
    expect(named).toMatchObject({ pid });
    expect(alive(pid)).toBe(true);
    await new Promise((r) => setTimeout(r, 700));
    expect(t.events.length).toBe(seen);
    expect(t.lateLines()).toEqual([]);
    expect(t.waits.filter((w) => w.beside === 'late')).toEqual([]);
  }, 60_000);
});
