import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedSession } from '../../../shared/unified.js';
import type { HostTool } from '../../agents/managed/host-tools.js';
import { LatticePersistenceOwner } from '../../db/persistence-owner.js';
import { coded } from '../../lib/http.js';
import { DEFAULT_NATIVE_HOST_FLAGS } from '../../native-hosts/flags.js';
import { RevisionReviewStore } from '../revision-reviews.js';
import { createManagedWakeDispatchAdapter, type ManagedSessionLike, type ManagedWakeTarget } from './live-bridges.js';
import { createAppHumanOwnerVerifier } from './owner-verifier.js';
import { SWARM_REVIEW_TOOL_NAMES, createSwarmReviewHostTools } from './review-tools.js';
import { registerSwarmRoutes, type SwarmNativeHostsLike } from './routes.js';
import { OrchestrationV2Facade } from './service-facade.js';

/**
 * A swarm agent's review reach (2026-12-09): the Coordinator and the swarm's reviewers record verdicts and add, route
 * and resolve findings through the same stores as the person's routes, gated by the run's grant and live state.
 */
const TOKEN = 'review-tools-approval-token-0123456789';
const owners: LatticePersistenceOwner[] = [];
const dirs: string[] = [];
afterEach(async () => {
  while (owners.length) await owners.pop()!.close();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
const headers = { 'content-type': 'application/json', origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': TOKEN };
const requireApproval = (c: Context) => { const asked = c.req.header('x-agentic-os-approval'); if (asked !== TOKEN) throw coded('Not approved.', 'FORBIDDEN'); };
const REVIEW_TOOLS = [...SWARM_REVIEW_TOOL_NAMES];
const grant = (extra: string[] = REVIEW_TOOLS) => ({ expiresAt: new Date(Date.now() + 3_600_000).toISOString(), maxAgents: 6, maxParallel: 3, maxDispatches: 20, allowScopedWorkers: true, allowedTools: ['assign_lead', 'provision_worker', 'dispatch_task', 'create_task', 'send_mailbox', 'wake_coordinator', 'kickoff_lead', ...extra] });

async function harness(allowed: string[] = REVIEW_TOOLS, { assign = true }: { assign?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-review-tools-'));
  dirs.push(dir);
  const owner = await LatticePersistenceOwner.open(dir);
  owners.push(owner);
  const sessions: Array<ManagedSessionLike & { execution: string }> = [];
  const managed: ManagedWakeTarget = { list: () => sessions, send: vi.fn(async () => ({ id: `act_${Math.random().toString(36).slice(2, 8)}`, delivery: 'acknowledged' })), interrupt: vi.fn(async () => ({ ok: true, confirmed: true })), cancel: vi.fn() };
  const box: { current?: OrchestrationV2Facade } = {};
  const verify = createAppHumanOwnerVerifier({ expectedApprovalToken: () => TOKEN, expectedOwnerId: 'owner' });
  let n = 0;
  const facade = new OrchestrationV2Facade({
    db: owner.db,
    verifyHumanOwner: verify,
    wakeAdapter: createManagedWakeDispatchAdapter({ getManaged: () => managed, getWakeNegotiator: () => box.current?.wakeNegotiator }),
    getManaged: () => managed,
    provisionScopedWorker: (req) => {
      n += 1;
      const session = { id: `sess-${n}`, title: req.label ?? `Agent ${n}`, provider: req.provider ?? 'claude', projectId: 'proj-a', cwd: `C:/wt/${n}`, configVersion: 1, execution: 'idle' };
      sessions.push(session);
      return { session, worktreePath: `C:/wt/${n}`, branch: `swarm/run/${n}` };
    },
  });
  box.current = facade;
  const reviews = new RevisionReviewStore(owner.db, { verifyHumanOwner: verify });
  const hosts: SwarmNativeHostsLike = { flags: { ...DEFAULT_NATIVE_HOST_FLAGS, shadowDb: true, orchestrationV2: true }, orchestrationV2: facade, revisionReviews: reviews, worktreePool: undefined, supervisedRuntimeHost: undefined };
  const app = new Hono();
  registerSwarmRoutes(app, { getNativeHosts: () => hosts, getManaged: () => managed, getProjects: () => [{ id: 'proj-a', name: 'Lodestone' }], getIssues: () => undefined, getPause: () => undefined, requireApproval });
  const post = async (url: string, body: unknown, method = 'POST') => { const r = await app.request(url, { method, headers, body: JSON.stringify(body) }); return { status: r.status, json: await r.json() as Record<string, any> }; };

  const created = await post('/native-hosts/swarm/runs', { title: 'Gamepad menus', projectId: 'proj-a', initialStatus: 'pending', grant: grant(allowed), leadMode: 'scoped', leadSpec: { label: 'Coordinator', provider: 'claude' } });
  expect(created.status, JSON.stringify(created.json)).toBe(200);
  const runId = created.json.run.id as string;
  const builder = await post(`/native-hosts/swarm/runs/${runId}/workers`, { label: 'Builder', provider: 'codex', role: 'edit' });
  const reviewer = await post(`/native-hosts/swarm/runs/${runId}/workers`, { label: 'Reviewer', provider: 'antigravity', role: 'review' });
  expect(builder.status, JSON.stringify(builder.json)).toBe(200);
  expect(reviewer.status, JSON.stringify(reviewer.json)).toBe(200);
  const task = await post('/native-hosts/swarm/tasks', { runId, title: 'Menu focus ring', description: 'Gamepad focus on menus.', ...(assign ? { assignedAgentId: builder.json.binding.agentId } : {}), acceptanceCriteria: ['Every menu item takes focus'] });
  expect(task.status, JSON.stringify(task.json)).toBe(200);
  // as the Coordinator's swarm_dispatch_task leaves it: the task handed to the Builder by a dispatch, not assigned
  const running = await post(`/native-hosts/swarm/runs/${runId}`, { status: 'running' }, 'PATCH');
  expect(running.status, JSON.stringify(running.json)).toBe(200);
  if (!assign) await facade.dispatchTask({ runId, taskId: task.json.task.id, agentId: builder.json.binding.agentId });
  const sessionOf = (id: string) => ({ ...sessions.find((s) => s.id === id)!, archivedAt: undefined }) as unknown as ManagedSession;
  const toolsFor = (sessionId: string, action?: { scope?: { runId?: string } }) => createSwarmReviewHostTools({ orch: facade, session: sessionOf(sessionId), ...(action ? { action: action as never } : {}), revisionReviews: () => reviews, getManaged: () => managed, getPause: () => undefined, getTrustedRepoAliases: () => [] });
  const state = async () => (await (await app.request('/native-hosts/swarm/state', { headers })).json()) as Record<string, any>;
  return { facade, reviews, runId, state, taskId: task.json.task.id as string, builder: builder.json.binding, reviewer: reviewer.json.binding, leadSessionId: 'sess-1', toolsFor, managed, sessions };
}

const call = async (tools: HostTool[], name: string, args: Record<string, unknown>, callId = '') => {
  const t = tools.find((x) => x.name === name)!;
  const out = await t.run(t.input.parse(args), { callId });
  return JSON.parse(typeof out === 'string' ? out : out.text) as Record<string, any>;
};

describe('a swarm agent’s review tools', () => {
  it('are offered to the Coordinator and to every bound agent of a running run, on any runtime; not to others', async () => {
    const h = await harness();
    expect(h.toolsFor(h.leadSessionId).map((t) => t.name)).toEqual(REVIEW_TOOLS);
    expect(h.toolsFor(h.reviewer.managedSessionId).map((t) => t.name)).toEqual(REVIEW_TOOLS);
    expect(h.toolsFor(h.builder.managedSessionId).map((t) => t.name)).toEqual(REVIEW_TOOLS);
    h.sessions.push({ id: 'stranger', title: 'Stranger', provider: 'claude', execution: 'idle' });
    expect(h.toolsFor('stranger')).toEqual([]);
    expect(h.toolsFor(h.reviewer.managedSessionId, { scope: { runId: 'run_other' } })).toEqual([]);
  }, 60_000);

  it('record a verdict with findings, refuse approving over an open blocking finding, resolve it, then approve', async () => {
    const h = await harness();
    const tools = h.toolsFor(h.reviewer.managedSessionId);
    const first = await call(tools, 'swarm_record_review', { taskId: h.taskId, verdict: 'changes_requested', findings: [{ severity: 'blocking_defect', summary: 'Focus skips the Back button.', evidence: 'Pressing down from Options lands on Quit.', file: { path: 'src/menu.ts', startLine: 10, endLine: 14 } }] }, 'call-1');
    expect(first).toMatchObject({ ok: true, review: { taskId: h.taskId, verdict: 'changes_requested' }, findings: [{ severity: 'blocking_defect', status: 'open' }] });
    // the same call again is a replay, not a second review
    expect(await call(tools, 'swarm_record_review', { taskId: h.taskId, verdict: 'changes_requested' }, 'call-1')).toMatchObject({ ok: true, replayed: true });
    const reviewId = first.review.id as string, findingId = first.findings[0].id as string;
    const review = h.facade.reviews.getReview(reviewId)!;
    expect(review.reviewerAgentId).toBe(h.reviewer.agentId);
    expect(review.targetRef).toBe(h.builder.branch);

    const second = await call(tools, 'swarm_record_review', { taskId: h.taskId, verdict: 'approved' }, 'call-2');
    expect(second).toMatchObject({ ok: false, code: 'BLOCKING_DEFECT_OPEN' });

    expect(await call(tools, 'swarm_add_finding', { reviewId, severity: 'advisory', summary: 'Ring is thin at 1440p.', evidence: 'Screenshot 3.' })).toMatchObject({ ok: true, finding: { severity: 'advisory', status: 'open' } });
    // the Coordinator sends the blocking finding to the agent that did the task, which is woken
    const lead = h.toolsFor(h.leadSessionId);
    const routed = await call(lead, 'swarm_route_finding', { findingId, to: 'agent' });
    expect(routed).toMatchObject({ ok: true, routeResult: { routed: true } });
    expect(h.facade.mailbox.listMessages({ recipientAgentId: h.builder.agentId }).map((m) => m.id)).toContain(routed.routeResult.targetRef);
    expect(h.managed.send).toHaveBeenCalled();
    expect(await call(lead, 'swarm_resolve_finding', { findingId, status: 'fixed' })).toMatchObject({ ok: true, finding: { status: 'fixed' } });
    expect(await call(tools, 'swarm_record_review', { taskId: h.taskId, verdict: 'approved' }, 'call-3')).toMatchObject({ ok: true, review: { verdict: 'approved' } });
  }, 60_000);

  it('refuse what the person’s routes would: a task outside the run, reviewing your own task, a bad file path, the Issues board off', async () => {
    const h = await harness();
    const reviewer = h.toolsFor(h.reviewer.managedSessionId);
    expect(await call(reviewer, 'swarm_record_review', { taskId: 'task_elsewhere', verdict: 'approved' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await call(h.toolsFor(h.builder.managedSessionId), 'swarm_record_review', { taskId: h.taskId, verdict: 'approved' })).toMatchObject({ ok: false, code: 'CONFLICT', error: 'You did this task yourself; another agent of the swarm reviews it.' });
    expect(await call(reviewer, 'swarm_record_review', { taskId: h.taskId, verdict: 'blocked', findings: [{ severity: 'advisory', summary: 's', evidence: 'e', file: { path: '../outside.ts', startLine: 1, endLine: 1 } }] })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    const rec = await call(reviewer, 'swarm_record_review', { taskId: h.taskId, verdict: 'changes_requested', findings: [{ severity: 'follow_up_task', summary: 'Add rumble.', evidence: 'Asked in the goal.' }] });
    expect(await call(reviewer, 'swarm_route_finding', { findingId: rec.findings[0].id, to: 'issue' })).toMatchObject({ ok: false, code: 'UNAVAILABLE', error: 'The Issues board is turned off, so the finding can’t become an issue.' });
  }, 60_000);

  it('know who did a task handed out by a dispatch alone (the Coordinator’s way): its branch, the self-review guard, the default recipient and the screen', async () => {
    const h = await harness(REVIEW_TOOLS, { assign: false });
    expect(h.facade.runs.getTask(h.taskId)?.assignedAgentId).toBeUndefined();
    expect(await call(h.toolsFor(h.builder.managedSessionId), 'swarm_record_review', { taskId: h.taskId, verdict: 'approved' })).toMatchObject({ ok: false, code: 'CONFLICT' });
    const rec = await call(h.toolsFor(h.reviewer.managedSessionId), 'swarm_record_review', { taskId: h.taskId, verdict: 'changes_requested', findings: [{ severity: 'blocking_defect', summary: 'No way back.', evidence: 'B does nothing.' }] });
    expect(h.facade.reviews.getReview(rec.review.id)!.targetRef).toBe(h.builder.branch);
    const routed = await call(h.toolsFor(h.leadSessionId), 'swarm_route_finding', { findingId: rec.findings[0].id, to: 'agent' });
    expect(routed).toMatchObject({ ok: true, routeResult: { routed: true } });
    expect(h.facade.mailbox.listMessages({ recipientAgentId: h.builder.agentId }).map((m) => m.id)).toContain(routed.routeResult.targetRef);
    // the Builder is woken with the finding's evidence and id, so it can mark it fixed
    const wake = (h.managed.send as ReturnType<typeof vi.fn>).mock.calls.map((c) => JSON.stringify(c)).find((c) => c.includes('[Swarm Mailbox'));
    expect(wake).toContain('No way back.');
    expect(wake).toContain('Evidence: B does nothing.');
    expect(wake).toContain(`Finding ${rec.findings[0].id}: fix it in your copy, then report it with swarm_report_fix (findingId ${rec.findings[0].id}). The reviewer checks your fix and resolves the finding; do not resolve it yourself.`);
    const run = (await h.state()).runs.find((r: { id: string }) => r.id === h.runId);
    expect(run.tasks.find((t: { id: string }) => t.id === h.taskId)).toMatchObject({ workedByAgentId: h.builder.agentId });
    expect(run.tasks.find((t: { id: string }) => t.id === h.taskId).assignedAgentId).toBeUndefined();
  }, 60_000);

  it('keep a review\'s findings to its reviewer: the fixer reports, the reviewer or the Coordinator checks and resolves (Nebula, 2026-12-10)', async () => {
    const h = await harness();
    const reviewer = h.toolsFor(h.reviewer.managedSessionId), builder = h.toolsFor(h.builder.managedSessionId), lead = h.toolsFor(h.leadSessionId);
    const rec = await call(reviewer, 'swarm_record_review', { taskId: h.taskId, verdict: 'changes_requested', findings: [{ severity: 'blocking_defect', summary: 'No way back.', evidence: 'B does nothing.' }] });
    const reviewId = rec.review.id as string, findingId = rec.findings[0].id as string;
    // only the review's own reviewer adds findings to it
    for (const other of [builder, lead]) expect(await call(other, 'swarm_add_finding', { reviewId, severity: 'advisory', summary: 's', evidence: 'e' })).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });
    expect(await call(reviewer, 'swarm_add_finding', { reviewId, severity: 'advisory', summary: 'Ring is thin.', evidence: 'Screenshot.' })).toMatchObject({ ok: true });
    // the fixer cannot resolve; it reports, and the reviewer is told and woken with what to do
    await call(lead, 'swarm_route_finding', { findingId, to: 'agent' });
    expect(await call(builder, 'swarm_resolve_finding', { findingId, status: 'fixed' })).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });
    const sent = (h.managed.send as ReturnType<typeof vi.fn>).mock.calls.length;
    const report = await call(builder, 'swarm_report_fix', { findingId, note: 'B now goes back on every screen.' }, 'fix-1');
    expect(report, JSON.stringify(report)).toMatchObject({ ok: true, finding: { id: findingId, status: 'open' }, reportedTo: h.reviewer.agentId });
    expect(await call(builder, 'swarm_report_fix', { findingId }, 'fix-1')).toMatchObject({ ok: true, replayed: true });
    const note = h.facade.mailbox.listMessages({ recipientAgentId: h.reviewer.agentId }).find((m) => m.kind === 'peer_note');
    expect(note).toMatchObject({ senderId: h.builder.agentId, taskId: h.taskId });
    const wakes = (h.managed.send as ReturnType<typeof vi.fn>).mock.calls.slice(sent).map((c) => JSON.stringify(c));
    expect(wakes.join('\n')).toContain(`Finding ${findingId}: check the fix in that agent's copy. If it holds, resolve it with swarm_resolve_finding`);
    expect(wakes.join('\n')).toContain('B now goes back on every screen.');
    // Needs you keeps it until the reviewer resolves it
    const open = (await h.state()).reviews.flatMap((r: { findings: Array<{ id: string; status: string }> }) => r.findings).find((f: { id: string }) => f.id === findingId);
    expect(open.status).toBe('open');
    expect(await call(reviewer, 'swarm_report_fix', { findingId })).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await call(reviewer, 'swarm_resolve_finding', { findingId, status: 'fixed' })).toMatchObject({ ok: true, finding: { status: 'fixed' } });
    expect(await call(builder, 'swarm_report_fix', { findingId })).toMatchObject({ ok: false, code: 'CONFLICT' });
  }, 60_000);

  it('refuse a review by any agent the task was ever handed to, not only the latest (Nebula, 2026-12-10)', async () => {
    const h = await harness(REVIEW_TOOLS, { assign: false });
    await h.facade.dispatchTask({ runId: h.runId, taskId: h.taskId, agentId: h.reviewer.agentId }).catch(() => undefined);
    const handedTo = h.facade.runs.listDispatches({ taskId: h.taskId }).map((d) => d.agentId);
    expect(handedTo).toContain(h.builder.agentId);
    expect(handedTo).toContain(h.reviewer.agentId);
    expect(await call(h.toolsFor(h.reviewer.managedSessionId), 'swarm_record_review', { taskId: h.taskId, verdict: 'approved' })).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await call(h.toolsFor(h.builder.managedSessionId), 'swarm_record_review', { taskId: h.taskId, verdict: 'approved' })).toMatchObject({ ok: false, code: 'CONFLICT' });
  }, 60_000);

  it('are gated by the run’s grant and stop when the run stops', async () => {
    const h = await harness([]);
    const tools = h.toolsFor(h.reviewer.managedSessionId);
    const refused = await call(tools, 'swarm_record_review', { taskId: h.taskId, verdict: 'approved' });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/allowedTools|not allowed|grant/i);

    const live = await harness();
    const before = live.toolsFor(live.reviewer.managedSessionId);
    await live.facade.stopRun(live.runId, { reason: 'test' });
    expect(await call(before, 'swarm_record_review', { taskId: live.taskId, verdict: 'approved' })).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(live.toolsFor(live.reviewer.managedSessionId)).toEqual([]);
  }, 60_000);
});
