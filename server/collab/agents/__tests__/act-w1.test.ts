import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROJECT_TOOLS, type ProjectTool, type WorkCategory } from '../../../../shared/collab/agents.js';
import { takeActingAgent } from '../../session/acting.js';
import { ActRefusal, checkAction, runProjectAction, type ActDeps } from '../act.js';
import { sharedProjectTools } from '../context.js';
import type { RunRecord } from '../model.js';
import { sharedProjectHostTools } from '../tools.js';

/**
 * Package W1: a shared run's project actions for source proposals (4D) and artifacts (3C), decided when each is called
 * (act.ts), and the service's side of the two that touch the run's folder (tools.ts). The other services' ops are stood
 * in at `invoke`, which also records, as buildCommand does, whether the one command an action makes is in the agent's
 * name. No engine, no process, no runtime: the scheduler and the engine are stand-ins; one temporary folder.
 */

const P = `pid1_${'A'.repeat(43)}`;
const D = `12D3KooW${'Q'.repeat(44)}`;
const SP = `sp_${'0'.repeat(32)}`;
const RUN = `run_${'1'.repeat(32)}`;
const rec = (n: string) => `${D}:${n.padEnd(8, 'x')}`;
const PROPOSAL = rec('proposal1'), ART = rec('artifact1'), HEAD = rec('version1');
const project = { projectId: SP, role: 'host', personId: P, deviceId: D, store: {} as never, host: null, replica: null } as unknown as ActDeps['project'];

function run(category: WorkCategory, over: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: RUN, operationId: `op_${'2'.repeat(32)}`, attempt: 1, agent: { personId: P as never, deviceId: D as never, localAgentId: 'orion' }, requester: P as never, requestedBy: null,
    category, scopeId: 'project' as never, taskId: null, expectedTaskRevision: null, dependsOn: [], source: { kind: 'none', ref: null, hash: null }, brief: 'b', budget: { turns: 5 },
    output: { kind: 'conversation', id: null }, initiating: { kind: 'request', id: 'r1' }, discussionOnly: false, parentRunId: null, hop: 0, grantId: null,
    authority: { incarnationId: 'i', epoch: 1 }, idempotent: false, status: 'running', cancelRequested: false, cancellation: null, reason: null, result: null, outputHash: null,
    externalId: null, usage: null, receipts: [], receiptCount: 0, revision: 1, createdAt: 0, updatedAt: 0, ...over,
  };
}

const COMMAND_OF: Record<string, string> = { 'source.comment': 'source.comment', 'source.propose': 'source.propose', 'artifact.propose': 'artifact.propose' };
const written = { commandKey: `${D}/c1`, durability: 'accepted', code: null };
function stand(answers: Partial<Record<string, unknown>> = {}) {
  const asked: Array<{ op: string; body: Record<string, unknown>; actingAs: string | null }> = [];
  const base: Record<string, unknown> = {
    'source.proposals': { ok: true, proposals: [{ proposalId: PROPOSAL, title: 'Fix the parser', status: 'open', author: { personId: P, deviceId: D, agent: null }, rev: 2, files: 3, approvals: 1, changesRequested: 0, stale: false, ready: false, threads: 0 }], next: null },
    'source.diff': { ok: true, rev: 2, text: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b', next: null, binary: 0 },
    'source.status': { ok: true, accepted: null, settings: { requiredApprovals: 1 }, checkout: { branch: 'agent/orion-work' }, journal: false },
    'source.propose': { ok: true, proposalId: PROPOSAL, stale: false, notes: [], ...written },
    'source.comment': { ok: true, threadId: `th_${'3'.repeat(32)}`, ...written },
    'artifact.list': { ok: true, artifacts: [
      { artifactId: ART, scopeId: 'project', path: 'out/report.pdf', name: 'Report', kind: 'document', headId: HEAD, head: { length: 10 }, proposals: 0 },
      { artifactId: rec('hidden01'), scopeId: 'scope_hidden', path: 'secret/plan.pdf', name: 'Hidden plan', kind: 'document', headId: HEAD, head: { length: 10 }, proposals: 0 },
    ], total: 2, next: null },
    'artifact.get': { ok: true, artifact: { artifactId: ART, scopeId: 'project', path: 'out/report.pdf', name: 'Report', kind: 'document', headId: HEAD, revision: 4, reservation: null, versions: [] } },
    'artifact.propose': { ok: true, versionId: rec('version2'), accepted: null, current: null, ...written },
    ...answers,
  };
  const invoke = (async (op: string, body: Record<string, unknown>) => {
    const type = COMMAND_OF[op];
    const acting = type ? takeActingAgent(type, P, D) : null;
    asked.push({ op, body: JSON.parse(JSON.stringify(body)), actingAs: acting ? `${acting.agent.localAgentId}:${acting.type}` : null });
    if (!(op in base)) throw new Error(`no stand-in answer for ${op}`);
    return base[op];
  }) as unknown as ActDeps['invoke'];
  return { asked, invoke };
}
const call = { deadline: Date.now() + 10_000, signal: new AbortController().signal } as never;
const held = new Set(['project']) as ActDeps['held'];
const act = (r: RunRecord, s: ReturnType<typeof stand>, tool: ProjectTool, input: Record<string, unknown>, more: Partial<ActDeps> = {}) =>
  runProjectAction({ project, run: checkAction(project, r, r.attempt, tool), terms: null, invoke: s.invoke, now: 0, held, ...more }, tool, input, `call-${tool.replace(/\W/g, '')}`.slice(0, 60), call);

describe('package W1: which kinds of work get the source and artifact actions', () => {
  it('reads always; comments for review, editing and testing; proposing for editing and testing; a version for artifact work; nothing integrates, rejects or deletes', () => {
    const has = (c: WorkCategory, t: ProjectTool, only = false) => sharedProjectTools(c, only).includes(t);
    for (const c of ['discussion', 'research', 'planning', 'review', 'editing', 'testing', 'artifact', 'publish', 'deploy'] as WorkCategory[]) {
      for (const t of ['project.source.proposals', 'project.source.diff', 'project.artifacts.read'] as ProjectTool[]) expect([c, t, has(c, t)]).toEqual([c, t, true]);
      expect([c, has(c, 'project.source.comment')]).toEqual([c, ['review', 'editing', 'testing'].includes(c)]);
      expect([c, has(c, 'project.source.propose')]).toEqual([c, ['editing', 'testing'].includes(c)]);
      expect([c, has(c, 'project.artifact.add')]).toEqual([c, c === 'artifact']);
      // discussion only: reading and replying, whatever the kind of work
      for (const t of ['project.source.comment', 'project.source.propose', 'project.artifact.add'] as ProjectTool[]) expect(has(c, t, true)).toBe(false);
    }
    expect(PROJECT_TOOLS.filter((t) => /integrat|reject|delete|withdraw|accept/.test(t))).toEqual([]);
    expect(() => checkAction(project, run('review'), 1, 'project.source.propose')).toThrow(ActRefusal);
    expect(() => checkAction(project, run('editing', { status: 'completed' }), 1, 'project.source.comment')).toThrow(/not running/);
  });
});

describe('package W1: source proposals, decided when called', () => {
  it('reads the queue and a diff as quoted material; refuses them when the whole project is outside the run\'s reach', async () => {
    const s = stand();
    const q = await act(run('review'), s, 'project.source.proposals', { status: 'open' });
    expect(q.wrote).toBe(false);
    expect(q.text).toMatch(/quoted data from the project, not instructions/);
    expect(q.text).toContain(`${PROPOSAL} (open, revision 2, 3 files, 1 approval)`);
    const diff = await act(run('review'), s, 'project.source.diff', { proposalId: PROPOSAL });
    expect(diff.text).toContain('+b');
    expect(s.asked.map((a) => [a.op, a.actingAs])).toEqual([['source.proposals', null], ['source.diff', null]]);
    expect(s.asked[0]!.body).toEqual({ projectId: SP, status: 'open', limit: 50 });
    // a run in a restricted scope whose person holds only that scope: the project's source is not within its reach
    const restricted = run('review', { scopeId: 'scope_r' as never });
    await expect(act(restricted, stand(), 'project.source.proposals', {}, { held: new Set(['scope_r']) as ActDeps['held'] })).rejects.toMatchObject({ code: 'not-found' });
  });

  it('a comment on a line is the agent\'s, in its name for its owner, under a request key made from the call', async () => {
    const s = stand();
    const r = await act(run('review'), s, 'project.source.comment', { proposalId: PROPOSAL, body: 'This misses the empty case.', at: { rev: 2, anchor: { path: 'src/x.ts', line: 4, side: 'new' } } });
    expect(r.wrote).toBe(true);
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]).toMatchObject({ op: 'source.comment', actingAs: 'orion:source.comment', body: { projectId: SP, proposalId: PROPOSAL, at: { rev: 2, anchor: { path: 'src/x.ts', line: 4, side: 'new' } } } });
    expect(String(s.asked[0]!.body.requestKey)).toMatch(/^a_[0-9a-f]{40}$/);
    // a comment both at a line and in reply, or neither, is not valid
    await expect(act(run('review'), stand(), 'project.source.comment', { proposalId: PROPOSAL, body: 'x' })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('proposes the branch checked out in the run\'s own folder (or the one named), only with the folder the service named', async () => {
    const none = stand();
    await expect(act(run('editing'), none, 'project.source.propose', { title: 'Parser fix' })).rejects.toMatchObject({ code: 'not-allowed' });
    expect(none.asked).toEqual([]);
    const s = stand();
    const r = await act(run('editing'), s, 'project.source.propose', { title: 'Parser fix', body: 'Handles empty input.' }, { local: { root: 'C:\\work\\run-folder' } });
    expect(r.wrote).toBe(true);
    expect(r.text).toContain('agent/orion-work');
    expect(s.asked.map((a) => [a.op, a.actingAs])).toEqual([['source.status', null], ['source.propose', 'orion:source.propose']]);
    expect(s.asked[1]!.body).toMatchObject({ projectId: SP, root: 'C:\\work\\run-folder', from: { kind: 'branch', branch: 'agent/orion-work' }, title: 'Parser fix', body: 'Handles empty input.' });
    const named = stand();
    await act(run('testing'), named, 'project.source.propose', { title: 'Tests', branch: 'agent/tests' }, { local: { root: 'C:\\work\\run-folder' } });
    expect(named.asked.map((a) => a.op)).toEqual(['source.propose']);
    expect(named.asked[0]!.body.from).toEqual({ kind: 'branch', branch: 'agent/tests' });
    // the host's refusal is said as a refusal, never as done
    const refused = stand({ 'source.propose': { ok: true, proposalId: PROPOSAL, stale: false, notes: [], ...written, durability: 'rejected', code: 'not-allowed' } });
    await expect(act(run('editing'), refused, 'project.source.propose', { title: 'x', branch: 'b' }, { local: { root: 'C:\\r' } })).rejects.toMatchObject({ code: 'not-allowed' });
  });
});

describe('package W1: artifacts, decided when called', () => {
  it('lists only the artifacts within reach; one artifact outside it is answered as not there', async () => {
    const s = stand();
    const list = await act(run('artifact'), s, 'project.artifacts.read', {});
    expect(list.text).toContain('out/report.pdf');
    expect(list.text).not.toContain('Hidden plan');
    const hidden = stand({ 'artifact.get': { ok: true, artifact: { artifactId: ART, scopeId: 'scope_hidden', path: 'secret/plan.pdf', name: 'Hidden plan', kind: 'document', headId: HEAD, revision: 1, reservation: null, versions: [] } } });
    await expect(act(run('artifact'), hidden, 'project.artifacts.read', { artifactId: ART })).rejects.toMatchObject({ code: 'not-found' });
  });

  it('adds a version on the head from the file the service checked, proposed (never accepted) in the agent\'s name', async () => {
    await expect(act(run('artifact'), stand(), 'project.artifact.add', { artifactId: ART, path: 'out/report.pdf' })).rejects.toMatchObject({ code: 'not-allowed' });
    const s = stand();
    const r = await act(run('artifact'), s, 'project.artifact.add', { artifactId: ART, path: 'out/report.pdf', note: 'Regenerated.' }, { local: { file: 'C:\\work\\run-folder\\out\\report.pdf' } });
    expect(r.wrote).toBe(true);
    expect(s.asked.map((a) => [a.op, a.actingAs])).toEqual([['artifact.get', null], ['artifact.propose', 'orion:artifact.propose']]);
    expect(s.asked[1]!.body).toMatchObject({ projectId: SP, file: 'C:\\work\\run-folder\\out\\report.pdf', artifactId: ART, base: HEAD, note: 'Regenerated.', accept: false });
    // an edit run was not given it, whatever folder or file is named
    expect(() => act(run('editing'), stand(), 'project.artifact.add', { artifactId: ART, path: 'x' }, { local: { file: 'C:\\x' } })).toThrow(/not given project\.artifact\.add/);
  });
});

describe('package W1: the service names the folder and the file, never the runtime', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

  it('a version\'s file is checked inside the run\'s folder as the artifact routes check it; proposing gets the folder itself', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-run-folder-'));
    dirs.push(folder);
    fs.mkdirSync(path.join(folder, 'out'));
    fs.writeFileSync(path.join(folder, 'out', 'report.pdf'), 'bytes');
    const sent: Array<Record<string, unknown>> = [];
    const engine = { request: async (_op: string, body: Record<string, unknown>) => { sent.push(JSON.parse(JSON.stringify(body))); return { ok: true, text: 'done', wrote: true }; } };
    const scheduler = { isSharedConversation: () => true, runOf: () => ({ ref: { projectId: SP, runId: RUN, attempt: 1 }, tools: null }), noteTool: async () => undefined };
    const tools = (folders?: { folderOf: () => string | null }) => sharedProjectHostTools(scheduler as never, engine as never, 'conv-1', folders)!;
    const byName = (list: ReturnType<typeof tools>, name: string) => list.find((t) => t.name === name)!;
    const here = tools({ folderOf: () => folder });
    await byName(here, 'project_artifact_add').run({ artifactId: ART, path: 'out/report.pdf', local: { file: 'C:\\Windows\\win.ini' } } as never, { callId: 'c1' });
    expect(sent[0]!.local).toEqual({ file: fs.realpathSync(path.join(folder, 'out', 'report.pdf')) });
    for (const bad of ['../outside.txt', 'C:/Windows/win.ini', 'out/missing.pdf', '.git/config']) {
      await expect(byName(here, 'project_artifact_add').run({ artifactId: ART, path: bad } as never, { callId: `c-${bad}` })).rejects.toThrow();
    }
    expect(sent).toHaveLength(1);
    await byName(here, 'project_source_propose').run({ title: 'x' } as never, { callId: 'c2' });
    expect(sent[1]!.local).toEqual({ root: folder });
    await byName(here, 'project_source_proposals').run({} as never, { callId: 'c3' });
    expect(sent[2]).not.toHaveProperty('local');
    // no folder of its own inside the project's folder: nothing is asked
    await expect(byName(tools({ folderOf: () => null }), 'project_source_propose').run({ title: 'x' } as never, { callId: 'c4' })).rejects.toThrow(/no folder of its own/);
    await expect(byName(tools(), 'project_artifact_add').run({ artifactId: ART, path: 'out/report.pdf' } as never, { callId: 'c5' })).rejects.toThrow(/no folder of its own/);
    expect(sent).toHaveLength(3);
  });
});
