import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// What this file checks is how two local teammates work a team together, not the repository observation around each turn
// (team-all-runtimes.test.ts says why that is answered at once here; the managed evidence tests cover it).
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { LocalManagedAdapter } from '../agents/managed/local.js';
import { replyRoom } from '../agents/managed/local-context.js';
import { hostTools, type HostTool } from '../agents/managed/host-tools.js';
import { vaultToolsFor } from '../vault/agent-tools.js';
import { vaultProposeFor } from '../vault/propose-tool.js';
import { RoomService } from '../orchestration/rooms.js';
import type { ManagedConfig, ManagedSession } from '../../shared/unified.js';
import { startStandIn, STANDIN_MODEL, type StandInReply, type StandInRequest } from './local-standin.js';
import { testApp, waitFor } from './helpers.js';

/**
 * Upgrade plan 4.5 (2026-11-11): a local model as a full teammate. A team of a Local · Strata member and a Local · Hermes
 * member, each on its real adapter against a stand-in (the strict stand-in Strata server, local-standin.ts, with a 6,144-token
 * window; fixtures/fake-hermes.cjs speaking ACP), through the real managed, room and team services: a handoff to and from
 * each under a Team Run, their work in Live Activity, a Strata conversation that outgrows its window, a cancel in the middle
 * of a turn and a crash in the middle of a reply for each, and the Strata member leading the team through its own tool
 * calls while the Hermes member works. No real model server, Hermes or provider is touched.
 */
const FIXTURES = path.join(__dirname, 'fixtures');
const WINDOW = 6144;
const block = (...actions: unknown[]) => `\n\n\`\`\`agentic-os-actions\n${JSON.stringify(actions)}\n\`\`\``;
const sizeOf = (body: { messages: unknown[]; tools?: unknown[] }) => body.messages.reduce<number>((n, m) => n + JSON.stringify(m).length, 0) + (body.tools ? JSON.stringify(body.tools).length : 0);
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

/** The Strata member's model: a reply for each request, given the task its assignment names (none for other deliveries). */
type StrataModel = (req: StandInRequest, task: string | undefined) => StandInReply | undefined;

/** vault: the vault tools beside the team's, as the app gives every agent by default (app.ts turnTools; review of 4.5:
 * an Orchestrator's tool set is measured with them). */
async function crew(strata: StrataModel, opts: { lead?: boolean; window?: number; vault?: boolean } = {}) {
  const standin = await startStandIn({ strict: true, context: opts.window ?? WINDOW, reply: req => strata(req, /Your assignment now \(task (T\d+)/.exec(req.lastUser)?.[1]) });
  const h = testApp(opts.vault ? { vault: true } : {}); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'README.md'), '# Local crew\n\nTwo local models share this project.\n');
  fs.writeFileSync(path.join(cwd, 'notes.md'), `Notes first line\n${'a note about the parser. '.repeat(320)}\n`);
  h.ctx.store.state.projects.push({ id: 'local-crew', name: 'Local crew', rootPath: cwd, archived: false } as never);
  const fakeRoot = path.join(h.root, 'stand-ins'); fs.mkdirSync(fakeRoot);
  const local = new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir: h.config.dataDir, hermes: { bin: { path: process.execPath, prefixArgs: [path.join(FIXTURES, 'fake-hermes.cjs')], needsShell: false }, env: { ...process.env, AOS_FIXTURE_ROOT: fakeRoot } } });
  const held: { rooms?: RoomService } = {};
  const vaultTools = (s: ManagedSession, actionId: string): HostTool[] => (opts.vault ? [...vaultToolsFor({ vault: h.ctx.vault, trust: h.ctx.trust, files: h.ctx.files, enabled: true }, s), ...vaultProposeFor({ vault: h.ctx.vault, trust: h.ctx.trust, files: h.ctx.files, memory: h.ctx.memory, store: h.ctx.store, enabled: true }, s, { actionId })] : []);
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { local }, hostTools: (s, a) => { const t = [...held.rooms?.teams.orchestratorTools(s, a) ?? [], ...vaultTools(s, a.id)]; return t.length ? hostTools(t) : undefined; }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  const rooms = held.rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
  rooms.start();
  (h.ctx as { rooms: RoomService }).rooms = rooms;
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); await standin.close(); });
  const make = (title: string, config: Omit<ManagedConfig, 'trustRuntime'>) => managed.create({ provider: 'local', title, projectId: 'local-crew', idempotencyKey: randomUUID(), config: { ...config, trustRuntime: true } });
  const strataAgent = make('Strata', { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted' });
  const hermesAgent = make('Hermes', { model: 'hermes:default', policy: 'review', access: 'standard', network: 'on', localRuntime: 'hermes' });
  const snap = rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Local crew', objective: 'Two local models share the work.', participants: [...(opts.lead ? [] : [{ sessionId: strataAgent.id, handle: 'strata', role: 'Reader' }]), { sessionId: hermesAgent.id, handle: 'hermes', role: 'Reviewer' }] });
  const teamId = snap.team.id, roomId = snap.team.conversations[0]!;
  if (opts.lead) rooms.teams.setOrchestrator(teamId, { key: randomUUID(), sessionId: strataAgent.id, handle: 'strata' });
  const hermesReplies = (...replies: unknown[]) => fs.writeFileSync(path.join(fakeRoot, 'hermes-replies.json'), JSON.stringify(replies));
  const task = (ref: string) => rooms.teams.snapshot(teamId).tasks.find(t => `T${t.number}` === ref);
  const delivery = (ref: string) => rooms.snapshot(roomId).deliveries.filter(d => d.taskId === task(ref)?.id).at(-1);
  const sends = (id: string) => managed.snapshot(id).actions.filter(a => a.kind === 'send').map(a => a.text ?? '');
  const chats = () => standin.requests.filter(r => r.path === '/v1/chat/completions');
  const hermesCalls = () => { const file = path.join(fakeRoot, 'calls.jsonl'); return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []; };
  const addTask = (title: string, owner: string) => rooms.teams.createTask(teamId, { key: randomUUID(), title, detail: `${title}.`, owner, kind: 'general' });
  const start = (ref: string) => rooms.teams.startTask(teamId, ref, randomUUID());
  const settled = async (ref: string, status: string[], ms = 60_000) => waitFor(() => (status.includes(task(ref)?.status ?? '') && !rooms.teams.snapshot(teamId).busy ? task(ref) : undefined), ms);
  /** The slot and custody of both members are let go, as after any turn that ended. */
  const idle = async () => waitFor(() => (!h.ctx.providers.runner.running().length && [strataAgent, hermesAgent].every(s => !managed.custody.get(s.id) || ['released', 'attested'].includes(managed.custody.get(s.id)!.state)) ? true : undefined), 20_000);
  return { h, standin, managed, rooms, teamId, roomId, strata: strataAgent, hermes: hermesAgent, hermesReplies, task, delivery, sends, chats, hermesCalls, addTask, start, settled, idle };
}

describe('a local model as a full teammate (upgrade plan 4.5)', () => {
  it('a Strata and a Hermes teammate hand one task to each other under a Team Run; their work shows in Live Activity; the Strata conversation outgrows its window and is fitted, never refused', async () => {
    const f = await crew((req, task) => {
      if (task !== 'T1') return undefined;
      if (req.lastUser.includes('Handoff note (from @hermes')) return { text: `Finished, with Hermes' review.${block({ action: 'complete', task: 'T1', summary: 'Read the notes; Hermes reviewed them.' })}` };
      if (!req.toolResult) return { tool: 'read_file', args: { path: 'notes.md' } };
      return { text: `I read the notes; Hermes should review them.${block({ action: 'handoff', task: 'T1', to: 'hermes', note: 'Please review the notes.' })}` };
    });
    // a longer review: since lean deliveries (2026-11-13) Strata's second assignment no longer repeats the brief and the
    // protocol (about 1,500 characters here), so Hermes' reply, quoted in it, is what makes the conversation outgrow its
    // window by about as much as before (enough to leave the read result out as a note, not the whole first turn)
    f.hermesReplies({ text: `Reviewed them. ${'The notes read well and the parser section holds together. '.repeat(28)}${block({ action: 'handoff', task: 'T1', to: 'strata', note: 'Over to you to finish.' })}` });
    f.addTask('Read and review the notes', 'strata');
    f.rooms.teams.startRun(f.teamId, { key: randomUUID() });
    await f.settled('T1', ['done'], 90_000);
    const snap = f.rooms.teams.snapshot(f.teamId);
    // the board: handed to Hermes, handed back, finished by Strata, each applied under the Team Run
    expect(snap.actions.filter(a => a.fate === 'applied').map(a => [a.action.action, snap.participants.find(p => p.id === a.by)?.handle])).toEqual([['handoff', 'strata'], ['handoff', 'hermes'], ['complete', 'strata']]);
    const activity = snap.activity.map(a => a.text).join('\n');
    expect(activity).toContain('T1 handed to @hermes');
    expect(activity).toContain('T1 handed to @strata');
    // each received the other's note, quoted, with its next assignment
    expect(f.sends(f.hermes.id)[0]).toContain('Handoff note (from @strata; its words, quoted):\n> Please review the notes.');
    expect(f.sends(f.strata.id)[1]).toContain('Handoff note (from @hermes; its words, quoted):\n> Over to you to finish.');
    // Hermes took its turn through hermes acp; Strata through its own adapter (both members' saved conversations)
    expect(f.hermesCalls().filter(c => typeof c.prompt === 'string')).toHaveLength(1);
    expect(f.managed.get(f.hermes.id).binding.nativeId).toMatch(/^20261104_/);
    expect(f.managed.get(f.strata.id).effective).toMatchObject({ version: 'local-strata/1' });
    // Live Activity: Strata's read of notes.md, Hermes' read as its stand-in reports it (its tool call names no file)
    const strataFeed = await f.h.ctx.activity!.feed({ session: f.strata.key, windowMin: 60, limit: 50 });
    expect(strataFeed.events.filter(e => e.category === 'read').map(e => path.basename(e.target.path ?? ''))).toContain('notes.md');
    const hermesFeed = await f.h.ctx.activity!.feed({ session: f.hermes.key, windowMin: 60, limit: 50 });
    expect(hermesFeed.events.filter(e => e.category === 'read').map(e => e.target.unresolved)).toContain('a file it did not name');
    // the window: Strata's second assignment did not fit 6,144 tokens beside the notes it had read, so that result was left
    // out, said so with its id, and recall_result joined its tools; the strict server refused no request
    expect(f.standin.refused).toEqual([]);
    const last = f.chats().at(-1)!.body;
    expect(JSON.stringify(last.messages)).toContain('Lattice Aspect left out this earlier read_file result');
    expect(last.tools.map((t: { function: { name: string } }) => t.function.name)).toContain('recall_result');
    for (const c of f.chats()) expect(sizeOf(c.body)).toBeLessThanOrEqual((WINDOW - replyRoom(WINDOW)) * 3);
    await f.idle();
  }, 150_000);

  it('a cancel in the middle of a turn and a crash in the middle of a reply, for each of them: the team says why the task stopped, the conversation stays usable, and the task is taken up again', async () => {
    const replies = new Map<string, StandInReply[]>();
    const f = await crew((_req, task) => (task ? replies.get(task)?.shift() : undefined));
    const complete = (ref: string) => ({ text: `Done with ${ref}.${block({ action: 'complete', task: ref, summary: `${ref} done.` })}` });

    // T1, Strata: stopped while it streams, then taken up again
    replies.set('T1', [{ slow: true }, complete('T1')]);
    f.addTask('Explain the parser slowly', 'strata'); f.start('T1');
    await waitFor(() => f.managed.snapshot(f.strata.id).events.some(e => e.kind === 'text' && e.text.includes('word3')) || undefined, 30_000);
    await f.rooms.cancel(f.roomId, f.delivery('T1')!.id);
    expect((await f.settled('T1', ['blocked', 'paused']))!.reason).toBe('Stopped by you.');
    expect(f.managed.get(f.strata.id).execution).toBe('interrupted');
    await f.idle();
    f.start('T1');
    await f.settled('T1', ['done']);

    // T2, Hermes: stopped while it streams (session/cancel), then taken up again
    f.hermesReplies({ slow: true }, complete('T2'));
    f.addTask('Review the parser slowly', 'hermes'); f.start('T2');
    await waitFor(() => f.managed.snapshot(f.hermes.id).events.some(e => e.kind === 'text' && /\b2 /.test(e.text)) || undefined, 30_000);
    await f.rooms.cancel(f.roomId, f.delivery('T2')!.id);
    expect((await f.settled('T2', ['blocked', 'paused']))!.reason).toBe('Stopped by you.');
    expect(f.managed.get(f.hermes.id).execution).toBe('interrupted');
    expect(f.hermesCalls().some(c => c.cancel)).toBe(true);
    await f.idle();
    f.start('T2');
    await f.settled('T2', ['done']);

    // T3, Strata: the server dies in the middle of the reply; the task says why, in plain words, and is taken up again
    replies.set('T3', [{ die: 'Halfway through the answer' }, complete('T3')]);
    f.addTask('Answer about the parser', 'strata'); f.start('T3');
    expect((await f.settled('T3', ['blocked']))!.reason).toMatch(/^Strata at 127\.0\.0\.1:\d+ closed the connection in the middle of its reply \(\d+ characters of it had arrived; .+\)\. The reply is incomplete: what arrived is kept in the conversation, and no tool call from it was run\.$/);
    await f.idle();
    f.start('T3');
    await f.settled('T3', ['done']);

    // T4, Hermes: its viewer dies in the middle of the reply. The turn may still run in Hermes' gateway, so its outcome is
    // unknown and its custody waits for the owner; taken up again, the assignment waits, saying why, until the owner has
    // looked, and then runs
    f.hermesReplies({ die: 'Halfway through the review' }, complete('T4'));
    f.addTask('Review the answer', 'hermes'); f.start('T4');
    expect((await f.settled('T4', ['blocked']))!.reason).toMatch(/^Outcome unknown\. Resolve it in the @hermes conversation; the room continues\./);
    expect(f.managed.get(f.hermes.id)).toMatchObject({ execution: 'unknown', error: expect.stringMatching(/^Hermes's viewer exited without finishing the turn \(.+\); the turn may still be running in your Hermes gateway\.$/) });
    f.start('T4');
    await waitFor(() => f.delivery('T4')?.waiting?.includes('The outcome of @hermes\'s last turn is unknown. Resolve it in its conversation; this waits.') || undefined, 20_000);
    const custody = f.managed.custody.get(f.hermes.id)!;
    expect(custody.state).toBe('cleanup-pending');
    f.managed.attestCustody(f.hermes.id, custody.actionId, custody.revision, 'The stand-in Hermes viewer crashed; nothing of it is running.', true);
    f.managed.verdict(f.hermes.id, custody.actionId, 'not-delivered', 'The stand-in viewer crashed in the middle of the reply.');
    await f.settled('T4', ['done']);

    // both conversations were used again after every stop and crash, and nothing is left held
    expect(f.rooms.teams.snapshot(f.teamId).tasks.map(t => [`T${t.number}`, t.status])).toEqual([['T1', 'done'], ['T2', 'done'], ['T3', 'done'], ['T4', 'done']]);
    expect(f.standin.refused).toEqual([]);
    await f.idle();
  }, 240_000);

  it('the Strata member leads (on a 32,768-token window): as the team\'s Orchestrator it creates and starts a task through its own tool calls, run by Lattice Aspect, and the Hermes member works it', async () => {
    let started = false;
    const f = await crew((req) => {
      const tools = (req.body.tools ?? []).map((t: { function: { name: string } }) => t.function.name);
      if (!tools.includes('create_task')) return undefined;
      // the calls it made since the latest delivery
      const since = req.messages.slice(req.messages.map(m => m.role).lastIndexOf('user') + 1);
      const made = since.filter(m => m.role === 'assistant').flatMap(m => (m.tool_calls ?? []).map((c: { function: { name: string } }) => c.function.name));
      if (started) return { text: 'Noted.' };
      if (!made.includes('create_task')) return { tool: 'create_task', args: { title: 'Review the README', detail: 'Read README.md and say what it promises.', owner: 'hermes', kind: 'review' } };
      if (!made.includes('start_task')) return { tool: 'start_task', args: { task: 'T1' } };
      started = true;
      return { text: 'T1 is with @hermes.' };
    }, { lead: true, window: 32_768, vault: true });
    f.hermesReplies({ text: `The README promises two local models.${block({ action: 'complete', task: 'T1', summary: 'It promises two local models sharing the project.' })}` });
    f.rooms.teams.startRun(f.teamId, { key: randomUUID(), mode: 'orchestrated' });
    try { await f.settled('T1', ['done'], 90_000); } catch (e) {
      const snap = f.rooms.teams.snapshot(f.teamId);
      console.log(JSON.stringify({ run: snap.team.run, tasks: snap.tasks.map(t => [t.number, t.status, t.reason]), activity: snap.activity.slice(-12).map(a => a.text), strata: f.managed.get(f.strata.id).error, deliveries: f.rooms.snapshot(f.roomId).deliveries.map(d => [d.participantId, d.state, d.waiting, d.error]) }, null, 1));
      throw e;
    }
    const t1 = f.task('T1')!;
    expect(t1).toMatchObject({ title: 'Review the README', status: 'done', provenance: { by: 'agent', approvedBy: 'orchestrator' } });
    expect(f.rooms.teams.snapshot(f.teamId).participants.find(p => p.id === t1.ownerId)?.handle).toBe('hermes');
    // its tool calls were offered and run as any other of its tools: the team's tools beside its file tools, and the calls
    // completed in its conversation
    const first = f.chats().find(c => (c.body.tools ?? []).some((t: { function: { name: string } }) => t.function.name === 'create_task'))!.body;
    const offered = first.tools.map((t: { function: { name: string } }) => t.function.name);
    expect(offered).toEqual(expect.arrayContaining(['list_files', 'read_file', 'search_files', 'team_status', 'create_task', 'start_task', 'report', 'vault_search', 'vault_read', 'vault_list', 'vault_propose']));
    expect(offered).not.toContain('write_file');
    // the window it takes (review of 4.5: an estimate, with the tool set a real Orchestrator gets, the vault tools included):
    // its instructions and 24 definitions, 15,341 characters on 2026-11-11, about 5,100 tokens at Agentic OS's 3 a token
    // (runtime-contract.ts and docs/LOCAL-MODELS.md §11 give that figure; this keeps it honest within a tenth)
    expect(offered).toHaveLength(24);
    const own = JSON.stringify(first.tools).length + JSON.stringify(first.messages[0]).length;
    expect(Math.abs(Math.ceil(own / 3) - 5100)).toBeLessThan(510);
    const calls = f.managed.snapshot(f.strata.id).events.filter(e => e.kind === 'tool' && e.detail?.phase === 'completed').map(e => [e.text, e.detail?.ok]);
    expect(calls).toEqual(expect.arrayContaining([['create_task', true], ['start_task', true]]));
    // the Hermes member received the assignment as the Orchestrator's
    expect(f.sends(f.hermes.id)[0]).toMatch(/Your assignment now \(task T1 · added by the Orchestrator @strata within the scope the user gave it · started by the Orchestrator @strata inside the orchestration run the user started\)/);
    // the run may already have ended by itself once nothing was left to do
    if (['running', 'paused', 'limit'].includes(f.rooms.teams.snapshot(f.teamId).team.run?.state ?? '')) f.rooms.teams.stopRun(f.teamId);
    await f.idle();
  }, 150_000);

  it('on a 6,144-token window the Orchestrator\'s instructions and tool definitions (the vault tools included, as a real one gets them) take most of the window: its kickoff is refused before anything is sent, saying so and what it needs', async () => {
    const f = await crew(() => ({ text: 'never asked' }), { lead: true, vault: true });
    f.rooms.teams.startRun(f.teamId, { key: randomUUID(), mode: 'orchestrated' });
    await waitFor(() => (f.managed.get(f.strata.id).execution === 'failed' ? true : undefined), 30_000);
    // about 5,100 tokens of instructions and definitions and about 1,000 of delivery, by Agentic OS's count: more than the
    // model's 6,144 itself, so this is the window's size, not only the reserve (measured 2026-11-11)
    expect(f.managed.get(f.strata.id).error).toMatch(new RegExp(`^This message does not fit the model's window: it needs about [\\d,]+ tokens beside about 5,[\\d]{3} for Lattice Aspect's instructions and the definitions of its 24 tools, about 6,[\\d]{3} in all by Lattice Aspect's count, and ${STANDIN_MODEL}'s window is 6,144 tokens, as Strata at 127\\.0\\.0\\.1:\\d+ reports it, of which Lattice Aspect keeps 1,229 tokens for the reply \\(its own reserve: a fifth of the window, at least 1,024 and at most 32,768 tokens\\)\\. Nothing was sent\\. The instructions and tool definitions alone take more than half of what that reserve leaves, so this role needs a model served with a larger window\\.$`));
    expect(f.chats()).toEqual([]);
    // the team says so too, once the delivery has settled
    await waitFor(() => f.rooms.teams.snapshot(f.teamId).activity.some(a => a.text.startsWith('@strata failed its turn: This message does not fit the model\'s window')) || undefined, 20_000);
    if (['running', 'paused', 'limit'].includes(f.rooms.teams.snapshot(f.teamId).team.run?.state ?? '')) f.rooms.teams.stopRun(f.teamId);
    await f.idle();
  }, 60_000);
});
