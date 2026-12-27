import { describe, it, expect, vi } from 'vitest';
// The scan can be held at the Codex store, after it has read the Claude one: that is a scan in flight, as a slow disk
// makes one. Nothing else about the transcripts module changes.
// `back` counts the scans that have come back from the Codex store with its files, and `read` names every transcript a
// scan went on to read, so a test can tell what a scan did after it was let go.
const gate = vi.hoisted(() => ({ hold: undefined as Promise<void> | undefined, reached: undefined as (() => void) | undefined, fail: undefined as Error | undefined, back: 0, read: [] as string[] }));
vi.mock('../agents/transcripts.js', async (original) => {
  const real = await original<typeof Transcripts>();
  return {
    ...real,
    listCodexFilesAsync: async (...args: Parameters<typeof real.listCodexFilesAsync>) => {
      gate.reached?.();
      await gate.hold;
      const fail = gate.fail;
      gate.fail = undefined;
      if (fail) throw fail;
      const files = await real.listCodexFilesAsync(...args);
      gate.back++;
      return files;
    },
    factsForAsync: (...args: Parameters<typeof real.factsForAsync>) => {
      gate.read.push(`${args[0].provider}:${args[0].sessionId}`);
      return real.factsForAsync(...args);
    },
  };
});
import fs from 'node:fs';
import path from 'node:path';
import type * as Transcripts from '../agents/transcripts.js';
import type { AgentTurn } from '../../shared/types.js';
import { AgentService } from '../agents/service.js';
import { call, testApp, tmpDir } from './helpers.js';

/**
 * One scan for the callers that ask at the same moment (upgrade plan 0.4b). What must never happen: a caller that asks
 * after a change gets a list read before it. So a caller shares a scan only when that scan has read nothing yet;
 * otherwise it waits for the scan that begins when the one in flight ends, with everyone else who asked meanwhile.
 */
const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const DAY = 24 * 60 * 60 * 1000;

function fixture() {
  const { ctx } = testApp();
  const root = tmpDir('aos-shared-scan-');
  const dirs = { claudeProjects: path.join(root, 'claude', 'projects'), codexSessions: path.join(root, 'codex', 'sessions') };
  fs.mkdirSync(path.join(dirs.claudeProjects, 'C--work-demo'), { recursive: true });
  fs.mkdirSync(dirs.codexSessions, { recursive: true });
  // a transcript of one prompt; `ageMs` sets how long ago it was written
  const claude = (id: string, ageMs = 0) => {
    const file = path.join(dirs.claudeProjects, 'C--work-demo', `${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'user', cwd: 'C:\\work\\demo', entrypoint: 'cli', timestamp: new Date(Date.now() - ageMs).toISOString(), message: { role: 'user', content: `Session ${id}` } }) + '\n');
    if (ageMs) fs.utimesSync(file, new Date(Date.now() - ageMs), new Date(Date.now() - ageMs));
  };
  // a Codex rollout of one prompt, written now
  const codex = (id: string) => {
    const dir = path.join(dirs.codexSessions, '2026', '11', '10'), at = new Date().toISOString();
    fs.mkdirSync(dir, { recursive: true });
    const recs = [{ timestamp: at, type: 'session_meta', payload: { id, cwd: 'C:\\work\\demo', originator: 'codex_cli_rs', source: 'cli' } }, { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Session ${id}` }] } }];
    fs.writeFileSync(path.join(dir, `rollout-2026-11-10T01-00-00-${id}.jsonl`), recs.map((r) => JSON.stringify(r) + '\n').join(''));
  };
  // the turns Agentic OS is running, as the runner reports them
  const turns: AgentTurn[] = [];
  vi.spyOn(ctx.providers.runner, 'running').mockImplementation(() => turns);
  const agents = new AgentService({ config: ctx.config, store: ctx.store, providers: ctx.providers }, dirs, async () => []);
  let scans = 0;
  agents.onList = () => { scans++; };
  return { ctx, agents, claude, codex, turns, scans: () => scans };
}

/**
 * Holds the next scan at the Codex store. `atStore` resolves once a scan is there; `open` lets it go on; `leave` keeps
 * it there and lets the scans after it through, which is a scan that hangs.
 */
function holdScan(fail?: Error) {
  let open!: () => void, reached!: () => void;
  const atStore = new Promise<void>((resolve) => { reached = resolve; });
  const hold = new Promise<void>((resolve) => { open = resolve; });
  gate.hold = hold;
  gate.reached = () => { gate.reached = undefined; reached(); };
  gate.fail = fail;
  const leave = () => { if (gate.hold === hold) gate.hold = undefined; };
  // a later hold, set while this scan still waits, stays in place for the scan after it
  return { atStore, leave, open: () => { leave(); open(); } };
}

/** Waits until one more scan has come back from the Codex store and has run on to its end or to where it stops. */
async function scanCameBack(before: number) {
  await vi.waitFor(() => expect(gate.back).toBe(before + 1), { timeout: 10_000, interval: 5 });
  // what follows the store in a scan with nothing more to read is one piece; these turns of the loop cover a file read too
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const keys = (list: { agents: Array<{ key: string }> }) => list.agents.map((a) => a.key).sort();

describe('one scan for callers at the same moment', () => {
  it('two callers that ask together share one scan, and each has a list of its own', async () => {
    const f = fixture();
    f.claude(uuid(1));
    const [a, b] = await Promise.all([f.agents.list(), f.agents.list()]);
    expect(f.scans()).toBe(1);
    expect(keys(a)).toEqual([`claude:${uuid(1)}`]);
    expect(b).toEqual(a);
    // sorting or cutting one caller's list leaves the other's alone
    expect(b.agents).not.toBe(a.agents);
    a.agents.length = 0;
    expect(b.agents).toHaveLength(1);
  });

  it('shares it with a caller that asks later in the same turn of the loop, and with the attention reading', async () => {
    const f = fixture();
    f.claude(uuid(1));
    const first = f.agents.list();
    for (let i = 0; i < 25; i++) await Promise.resolve();
    const [one, two, facts] = await Promise.all([first, f.agents.list(), f.agents.attentionFacts()]);
    expect(f.scans()).toBe(1);
    expect(two).toEqual(one);
    expect(facts.agents.map((a) => a.key)).toEqual(one.agents.map((a) => a.key));
    // the facts are the ones that scan read
    expect([...facts.facts.keys()]).toEqual([`claude:${uuid(1)}`]);
  });

  it('does not reuse a scan that has ended: the next caller reads the stores again', async () => {
    const f = fixture();
    f.claude(uuid(1));
    await f.agents.list();
    f.claude(uuid(2));
    expect(keys(await f.agents.list())).toEqual([`claude:${uuid(1)}`, `claude:${uuid(2)}`]);
    expect(f.scans()).toBe(2);
  });
});

describe('a caller never gets a list from before it asked', () => {
  it('a caller that asks while a scan is reading waits for one that begins after, and sees its own change', async () => {
    const f = fixture();
    f.claude(uuid(1));
    // too old to be listed until Agentic OS records it as one of its own sessions
    f.claude(uuid(3), 30 * DAY);
    const held = holdScan();
    const first = f.agents.list();
    await held.atStore;
    // three changes after that scan read what they touch: a transcript written, a session recorded, a turn started
    f.claude(uuid(2));
    f.ctx.store.mutate((s) => { s.sessions.push({ id: 'ses_fixture', provider: 'claude', providerSessionId: uuid(3), source: 'managed', observation: { kind: 'recorded', observedAt: new Date().toISOString() }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }); });
    f.turns.push({ id: 'turn_fixture1', provider: 'claude', kind: 'new', permission: 'read-only', cwd: 'C:\\work\\demo', message: 'Start here', startedAt: new Date().toISOString(), state: 'running' });
    const second = f.agents.list(), third = f.agents.attentionFacts();
    held.open();
    const [one, two, three] = await Promise.all([first, second, third]);
    // the scan in flight really was from before: it has neither the new transcript nor the recorded session
    expect(keys(one)).toContain(`claude:${uuid(1)}`);
    expect(keys(one)).not.toContain(`claude:${uuid(2)}`);
    expect(keys(one)).not.toContain(`claude:${uuid(3)}`);
    // the callers that asked after the changes have all three
    expect(keys(two)).toEqual([`claude:${uuid(1)}`, `claude:${uuid(2)}`, `claude:${uuid(3)}`, 'claude:turn_fixture1'].sort());
    expect(two.agents.find((a) => a.key === 'claude:turn_fixture1')).toMatchObject({ state: 'working', stateSource: 'agentic-os' });
    expect(keys(three)).toEqual(keys(two));
    // and they shared the one scan that began when the first ended
    expect(f.scans()).toBe(2);
  });

  it('everyone who asks during a scan shares the next one; whoever asks during that one waits again', async () => {
    const f = fixture();
    f.claude(uuid(1));
    const held = holdScan();
    const first = f.agents.list();
    await held.atStore;
    const during = [f.agents.list(), f.agents.list(), f.agents.list()];
    const next = holdScan();
    held.open();
    await first;
    await next.atStore;
    // the second scan is reading now: a change, then a caller
    f.claude(uuid(2));
    const late = f.agents.list();
    next.open();
    const lists = await Promise.all(during);
    for (const list of lists) expect(keys(list)).toEqual([`claude:${uuid(1)}`]);
    expect(keys(await late)).toEqual([`claude:${uuid(1)}`, `claude:${uuid(2)}`]);
    expect(f.scans()).toBe(3);
  });

  it('a scan that fails fails for the callers that shared it, and the ones waiting still get a good one', async () => {
    const f = fixture();
    f.claude(uuid(1));
    const held = holdScan(new Error('The store could not be read.'));
    const shared = [f.agents.list(), f.agents.list()];
    await held.atStore;
    const waiting = f.agents.list();
    held.open();
    const settled = await Promise.allSettled(shared);
    expect(settled.map((s) => s.status)).toEqual(['rejected', 'rejected']);
    expect((settled[0] as PromiseRejectedResult).reason.message).toBe('The store could not be read.');
    expect(keys(await waiting)).toEqual([`claude:${uuid(1)}`]);
    expect(keys(await f.agents.list())).toEqual([`claude:${uuid(1)}`]);
  });
});

/**
 * A scan has a time limit (upgrade plan 0.4c): one that never ended used to hold every later list. The scan held here
 * is given a quarter of a second; every scan after it has the usual limit, so only the held one can be given up. Each
 * test reads a list first, because a service's first scan also looks up Windows Terminal (a process start, which can
 * take longer than that on a busy PC) and the held scan has to reach the Codex store inside its quarter second.
 */
describe('a scan has a time limit', () => {
  const LIMIT = 250;
  const OVER = 'Lattice Aspect couldn\'t list your agent conversations, because looking for them took longer than 0.25 seconds. Try again to start a new search.';
  /** Starts a scan with the short limit and waits until it is held at the Codex store. */
  async function hang<T>(agents: AgentService, start: () => T) {
    const usual = agents.scanLimitMs, held = holdScan();
    agents.scanLimitMs = LIMIT;
    const startedAt = performance.now(), asked = start();
    await held.atStore;
    agents.scanLimitMs = usual;
    return { held, asked, startedAt };
  }
  const known = (agents: AgentService) => [...agents.knownFacts().keys()].sort();

  it('a scan that hangs releases its callers at the limit with an error that says so, and the next list succeeds', async () => {
    const f = fixture();
    f.claude(uuid(1));
    await f.agents.list();
    const { held, asked, startedAt } = await hang(f.agents, () => [f.agents.list(), f.agents.attentionFacts()]);
    // asked while that scan was reading: this one waits for the scan after it
    const waiting = f.agents.list();
    held.leave();
    const settled = await Promise.allSettled(asked);
    const waited = performance.now() - startedAt;
    expect(settled.map((s) => s.status)).toEqual(['rejected', 'rejected']);
    for (const s of settled) expect((s as PromiseRejectedResult).reason).toMatchObject({ message: OVER, code: 'UNAVAILABLE' });
    // at the limit, not before it
    expect(waited).toBeGreaterThanOrEqual(LIMIT - 20);
    // the caller waiting behind it gets the scan that began when it was given up
    expect(keys(await waiting)).toEqual([`claude:${uuid(1)}`]);
    // and the next to ask starts a scan as usual, which reads a change made since
    f.claude(uuid(2));
    const both = [`claude:${uuid(1)}`, `claude:${uuid(2)}`];
    expect(keys(await f.agents.list())).toEqual(both);
    // the scan that hung told no one: three scans were reported, not four
    expect(f.scans()).toBe(3);
    // it comes back at last, with nothing left to read: it is ignored
    const back = gate.back;
    held.open();
    await scanCameBack(back);
    expect(f.scans()).toBe(3);
    expect(known(f.agents)).toEqual(both);
  });

  it('a scan that comes back after its limit reads no further file, tells no one and replaces nothing a newer scan read', async () => {
    const f = fixture();
    f.claude(uuid(1));
    f.codex(uuid(5));
    await f.agents.list();
    const { held, asked } = await hang(f.agents, () => f.agents.list());
    held.leave();
    await expect(asked).rejects.toMatchObject({ message: OVER });
    // a change, then a newer scan that reads it and the Codex store
    f.claude(uuid(2));
    const all = [`claude:${uuid(1)}`, `claude:${uuid(2)}`, `codex:${uuid(5)}`];
    expect(keys(await f.agents.list())).toEqual(all);
    expect(known(f.agents)).toEqual(all);
    expect(f.scans()).toBe(2);
    // the scan that was given up now comes back from the store with the Codex file still to read
    const back = gate.back, read = gate.read.length;
    held.open();
    await scanCameBack(back);
    expect(gate.read.slice(read)).toEqual([]);
    expect(f.scans()).toBe(2);
    // what it held was older (it read the Claude store before the second session was written) and is not what is kept
    expect(known(f.agents)).toEqual(all);
  });

  it('the page is told so with a 503, and its next request is answered', async () => {
    const { ctx, app } = testApp();
    // the first list of a run also waits for the Claude CLI's own list; this is about a scan after it
    expect((await call(app, 'GET', '/api/agents?ended=recent')).status).toBe(200);
    const { held, asked } = await hang(ctx.agents, () => call(app, 'GET', '/api/agents?ended=recent'));
    held.leave();
    const refused = await asked;
    expect(refused.status).toBe(503);
    expect(refused.json).toMatchObject({ error: OVER, code: 'UNAVAILABLE' });
    expect((await call(app, 'GET', '/api/agents?ended=recent')).status).toBe(200);
    const back = gate.back;
    held.open();
    await scanCameBack(back);
  });
});

describe('the timers that ask for the list', () => {
  it('the agents poll, attention, the overview and notifications asking together cost one scan', async () => {
    const { ctx, app } = testApp();
    let scans = 0;
    const observe = ctx.agents.onList;
    ctx.agents.onList = (agents, live) => { scans++; observe?.(agents, live); };
    const facts = vi.spyOn(ctx.agents, 'attentionFacts');
    const [poll, again, attention, overview] = await Promise.all([call(app, 'GET', '/api/agents'), call(app, 'GET', '/api/agents?ended=recent'), call(app, 'GET', '/api/orchestration/attention'), call(app, 'GET', '/api/overview'), ctx.notifications.check(true)]);
    expect([poll.status, again.status, attention.status, overview.status]).toEqual([200, 200, 200, 200]);
    // attention and the notification check both read the list
    expect(facts.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(scans).toBe(1);
    // asked one after another, each reads the stores again
    await call(app, 'GET', '/api/agents');
    await call(app, 'GET', '/api/orchestration/attention');
    expect(scans).toBe(3);
  });
});
