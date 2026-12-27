import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Backend } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, type Registry } from '../mcp-gateway/security.js';
import { startGateway } from '../mcp-gateway/server.js';
import { ALL_TOOL_NAMES, descriptions, inputs, outputs, type ToolName } from '../mcp-gateway/contracts.js';
import { deliveryKey, deliveryKeyFile } from '../platform/mcp-inbox.js';
import { execFileSync } from 'node:child_process';
import { ISSUE_TOOL_COMPACT_DESCRIPTIONS, ISSUE_TOOL_DESCRIPTIONS, issuesReadCompactInput, issuesReadInput, issuesWriteCompactInput, issuesWriteInput } from '../../shared/issue-tools.js';
import { verifiedStrongly, type BuildRecord } from '../../shared/issues.js';
import { mintCollector } from '../issues/collector.js';
import { sourceFingerprint } from '../../scripts/build-identity.mjs';
import type { ManagedAction, ManagedConfig, ManagedSession } from '../../shared/unified.js';
import type { AppContext } from '../app.js';
import { answeringGatewayProof, call, tmpDir } from './helpers.js';
import { PNG, issuesApp, key, makeTeam, owner } from './issues-fixture.js';

/**
 * Package D (2026-11-19; docs/issues/notes/D.md): the issue tools through their real boundaries, the managed turn's own
 * tools (app.ts turnTools, as a runtime calls them) and the MCP gateway (a real gateway on a free port in front of a
 * disposable app). Assignment section 12, "Tool authorization and retries" and "Feature disabled/legacy clients". No real
 * agent, runtime, gateway, key or session is reached: stand-in principals, temp data.
 */

const USER = { kind: 'user' as const };
const BASE: ManagedConfig = { model: 'fixture', policy: 'review', trustRuntime: true };
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

type Tools = { specs: Array<{ name: string; description: string; input: z.ZodObject }>; call(name: string, input: unknown, ctx: { callId: string }): Promise<{ text: string; success: boolean }> };
/** What a turn of this session is handed, through the function a turn uses (app.ts turnTools). */
const turn = (ctx: AppContext, s: ManagedSession, scope?: ManagedAction['scope']): Tools | undefined => (ctx.agents.managed as unknown as { deps: { hostTools: (s: ManagedSession, a: ManagedAction) => Tools | undefined } }).deps.hostTools(s, { id: randomUUID(), ...(scope ? { scope } : {}) } as ManagedAction);
const agentIn = (ctx: AppContext, projectId?: string, config: Partial<ManagedConfig> = {}) => ctx.agents.managed!.create({ provider: 'claude', ...(projectId ? { projectId } : {}), idempotencyKey: randomUUID(), config: { ...BASE, ...config } });
async function use(tools: Tools, name: 'issues_read' | 'issues_write', args: Record<string, unknown>) {
  const r = await tools.call(name, args, { callId: randomUUID() });
  return { ok: r.success, text: r.text, json: r.success ? JSON.parse(r.text) as Record<string, any> : undefined };
}
const rid = () => `req-${randomUUID().slice(0, 18)}`;
const capture = (f: ReturnType<typeof issuesApp>, projectId = 'aos', title = 'Drop-down does not open') => f.h.ctx.issues!.create({ idempotencyKey: key(), projectId, title, description: 'It stays shut.', type: 'bug', priority: 'high', labels: [], status: 'inbox', acceptance: ['It opens on click'] }, owner).issue;

describe('a managed agent\'s turn', () => {
  it('carries issues_read and issues_write after the tools before them (media and local models, the workspace catalog and show_question follow), and sees only its own project and its teams\' projects; Trusted sees every project', async () => {
    const f = issuesApp(), ctx = f.h.ctx;
    const mine = capture(f, 'aos'), theirs = capture(f, 'lod', 'Lodestone crash');
    const a = agentIn(ctx, 'aos'), tools = turn(ctx, a)!;
    expect(tools.specs.map((t) => t.name).filter((n) => !/^(media_|local_models_)/.test(n)).slice(-4)).toEqual(['issues_read', 'issues_write', 'lattice_app', 'show_question']);
    expect((await use(tools, 'issues_read', { action: 'projects' })).json!.projects.map((p: { id: string }) => p.id)).toEqual(['aos']);
    expect((await use(tools, 'issues_read', { action: 'list' })).json!.issues.map((i: { id: string }) => i.id)).toEqual([mine.id]);
    // the other project's issue is "not found", by key, by id, and named with its project: the same answer as one that does not exist
    const lodKey = ctx.issues!.keyOf(theirs);
    for (const args of [{ issue: lodKey }, { issue: theirs.id }, { issue: theirs.id, project: 'lod' }, { issue: 'LOD-999' }]) {
      const r = await use(tools, 'issues_read', { action: 'get', ...args });
      expect(r.ok).toBe(false);
      expect(r.text).toMatch(/^Issue not found\. \[NOT_FOUND\]$/);
    }
    expect((await use(tools, 'issues_read', { action: 'versions', project: 'lod' })).text).toMatch(/Project not found/);
    expect((await use(tools, 'issues_write', { action: 'update', request_id: rid(), issue: lodKey, expected_revision: 1, title: 'Taken over' })).text).toMatch(/Issue not found/);
    expect(ctx.issues!.get('lod', theirs.id).title).toBe('Lodestone crash');
    // an agent with no project and no team is handed none of them; one whose project has no issue yet is handed both
    // (G1, 2026-11-20: it can file the project's first issue), in their compact form
    const quiet = path.join(f.h.root, 'quiet'); fs.mkdirSync(quiet, { recursive: true });
    ctx.store.state.projects.push({ id: 'quiet', name: 'Quiet', kind: 'software', description: '', rootPath: quiet, tags: [], archived: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as never);
    expect(turn(ctx, agentIn(ctx, 'quiet'))!.specs.filter((t) => t.name.startsWith('issues_')).map((t) => t.description)).toEqual([ISSUE_TOOL_COMPACT_DESCRIPTIONS.issues_read, ISSUE_TOOL_COMPACT_DESCRIPTIONS.issues_write]);
    expect(turn(ctx, agentIn(ctx))?.specs.map((t) => t.name) ?? []).not.toContain('issues_read');
    // a team bound to Lodestone brings Lodestone into its member's view
    const teamId = makeTeam(f.h, 'lod', 'Lodestone crew'), member = ctx.agents.managed!.get(ctx.rooms.teams.snapshot(teamId).participants[0]!.sessionId);
    const memberTools = turn(ctx, member)!;
    expect((await use(memberTools, 'issues_read', { action: 'get', issue: lodKey })).json!.issue.title).toBe('Lodestone crash');
    // Trusted in Standard Local reaches every project, as its other tools do
    const trusted = agentIn(ctx, 'aos', { access: 'standard', approvals: 'trusted', network: 'on' } as Partial<ManagedConfig>);
    expect((await use(turn(ctx, trusted)!, 'issues_read', { action: 'projects' })).json!.projects.map((p: { id: string }) => p.id).sort()).toEqual(['aos', 'lod', 'quiet']);
    // an agent archived since its turn began can do nothing with the tools it was handed
    ctx.agents.managed!.archive(a.id);
    expect((await use(tools, 'issues_read', { action: 'list' })).text).toMatch(/archived or no longer exists/);
  }, 30_000);

  it('records the agent as the actor, from its session; no argument can name an actor, a provenance or a trust level', async () => {
    const f = issuesApp(), ctx = f.h.ctx; capture(f, 'aos', 'Seed');
    const a = agentIn(ctx, 'aos'), tools = turn(ctx, a)!;
    const made = await use(tools, 'issues_write', { action: 'create', request_id: rid(), project: 'aos', title: 'Filed by an agent' });
    expect(made.ok).toBe(true);
    const issue = ctx.issues!.get('aos', made.json!.row.id);
    expect(issue.createdBy).toMatchObject({ kind: 'agent', id: a.id, via: 'managed-tool' });
    expect(ctx.issues!.activity('aos', { issueId: issue.id }).events[0]!.actor).toMatchObject({ kind: 'agent', id: a.id });
    const forged: Array<Record<string, unknown>> = [
      { action: 'create', request_id: rid(), project: 'aos', title: 'x', actor: { kind: 'owner', id: 'owner' } },
      { action: 'create', request_id: rid(), project: 'aos', title: 'x', createdBy: 'owner' },
      { action: 'report_verification', request_id: rid(), issue: issue.id, expected_revision: 1, method: 'npm test', result: 'passed', provenance: 'observed-check' },
      { action: 'report_verification', request_id: rid(), issue: issue.id, expected_revision: 1, method: 'npm test', result: 'passed', kind: 'acceptance' },
      { action: 'report_resolution', request_id: rid(), issue: issue.id, expected_revision: 1, changes: [{ kind: 'integration', sha: 'a'.repeat(40) }] },
      { action: 'report_resolution', request_id: rid(), issue: issue.id, expected_revision: 1, changes: [{ kind: 'commit', sha: 'a'.repeat(40), observed: true }] },
      { action: 'report_resolution', request_id: rid(), issue: issue.id, expected_revision: 1, source: { commit: 'a'.repeat(40), verified: true } },
      { action: 'transition', request_id: rid(), issue: issue.id, expected_revision: 1, to: 'closed', accept: { kind: 'waiver', scope: 'all' } },
      { action: 'create', request_id: rid(), project: 'aos', title: 'x', trust: 'trusted' },
    ];
    for (const args of forged) {
      const r = await use(tools, 'issues_write', args);
      expect(r.ok, JSON.stringify(args)).toBe(false);
      expect(r.text).toMatch(/Invalid arguments/);
    }
    expect(ctx.issues!.get('aos', issue.id).revision).toBe(1);
  }, 30_000);

  it('cannot produce an observed check, build membership, install or running state, and no operation builds, installs, sends or starts anything', async () => {
    const f = issuesApp(), ctx = f.h.ctx, issue = capture(f), teamId = makeTeam(f.h, 'aos', 'Fix crew');
    const a = agentIn(ctx, 'aos'), tools = turn(ctx, a)!;
    const before = { sessions: ctx.agents.managed!.list().map((s) => [s.id, s.execution]), tasks: JSON.stringify(ctx.rooms.teams.snapshot(teamId).tasks), run: ctx.rooms.teams.snapshot(teamId).team.run ?? null };
    const source = { commit: 'c3'.repeat(20), dirty: false, fingerprint: 'fp-agent-source-1' };
    const r1 = await use(tools, 'issues_write', { action: 'report_resolution', request_id: rid(), issue: ctx.issues!.keyOf(issue), expected_revision: 1, cause: 'Closed on mouse-down.', changes: [{ kind: 'commit', sha: source.commit }], source, checks: [{ command: 'npm run check:isolated', result: 'passed, 5407 tests', passed: true }], release_note: 'It opens.' });
    expect(r1.ok).toBe(true);
    expect(r1.json!.row.status).toBe('testing');
    const r2 = await use(tools, 'issues_write', { action: 'report_verification', request_id: rid(), issue: issue.id, expected_revision: r1.json!.row.revision, method: 'npm run check:isolated', result: 'passed', command: 'npm run check:isolated', exit_code: 0, source });
    expect(r2.ok).toBe(true);
    const d = ctx.issues!.detail('aos', issue.id);
    expect(d.verification).toMatchObject({ state: 'passed', provenance: 'agent-reported', label: 'Agent says checks passed. Needs verifying' });
    expect(verifiedStrongly(d.verification)).toBe(false);
    expect(d.issue.verifications.every((v) => v.provenance === 'agent-reported' && !v.checkId)).toBe(true);
    expect(ctx.issues!.store.checks()).toEqual([]);
    expect(d.availability).toEqual({ builds: [], instances: [] });
    expect(ctx.issues!.listBuilds('aos')).toEqual([]);
    expect(ctx.issues!.runtime('aos')).toMatchObject({ receipts: [], observations: [] });
    // the domain's own rules hold through the tool: no Testing by transition, no closing on its own word, no cancelling
    for (const to of ['testing', 'closed', 'cancelled']) {
      const r = await use(tools, 'issues_write', { action: 'transition', request_id: rid(), issue: issue.id, expected_revision: ctx.issues!.get('aos', issue.id).revision, to, reason: 'Done here.' });
      expect(r.ok, to).toBe(false);
      expect(r.text).toMatch(/\[(FORBIDDEN|CONFLICT|BAD_REQUEST)\]$/);
    }
    // there is no action that records a build, a receipt or an observation
    for (const action of ['record_build', 'record_receipt', 'record_observation', 'ingest_check']) expect((await use(tools, 'issues_write', { action, request_id: rid() })).ok).toBe(false);
    expect({ sessions: ctx.agents.managed!.list().map((s) => [s.id, s.execution]), tasks: JSON.stringify(ctx.rooms.teams.snapshot(teamId).tasks), run: ctx.rooms.teams.snapshot(teamId).team.run ?? null }).toEqual(before);
  }, 30_000);

  it('retries: the same request answers as the first did and changes nothing again; the same id with another change is refused; a stale revision names the current one', async () => {
    const f = issuesApp(), ctx = f.h.ctx; capture(f, 'aos', 'Seed');
    const tools = turn(ctx, agentIn(ctx, 'aos'))!;
    const id = rid(), args = { action: 'create', request_id: id, project: 'aos', title: 'Retried capture' };
    const first = await use(tools, 'issues_write', args), again = await use(tools, 'issues_write', args);
    expect(again.json!.row.id).toBe(first.json!.row.id);
    expect(again.json!.replayed).toBe(true);
    expect(first.json!.replayed).toBeUndefined();
    expect(ctx.issues!.list({ projectId: 'aos' }).total).toBe(2);
    expect((await use(tools, 'issues_write', { ...args, title: 'Another capture' })).text).toMatch(/already used for a different request.*\[CONFLICT\]/);
    // an edit by its expected revision, retried
    const issueId = first.json!.row.id, upd = { action: 'update', request_id: rid(), issue: issueId, expected_revision: 1, priority: 'urgent' };
    const u1 = await use(tools, 'issues_write', upd), u2 = await use(tools, 'issues_write', upd);
    expect(u1.json!.row).toMatchObject({ priority: 'urgent', revision: 2 });
    expect(u2.json).toMatchObject({ replayed: true, row: { revision: 2 } });
    expect((await use(tools, 'issues_write', { ...upd, priority: 'low' })).text).toMatch(/\[CONFLICT\]/);
    // the id is bound to the whole request: reused for another action, it is refused too, and nothing is done
    expect((await use(tools, 'issues_write', { action: 'transition', request_id: upd.request_id, issue: issueId, expected_revision: 2, to: 'backlog' })).text).toMatch(/already used for a different request.*\[CONFLICT\]/);
    expect(ctx.issues!.get('aos', issueId).status).toBe('inbox');
    // stale: someone else edited it first
    ctx.issues!.update('aos', issueId, { expectedRevision: 2, title: 'Edited by the owner' }, owner);
    const stale = await use(tools, 'issues_write', { action: 'update', request_id: rid(), issue: issueId, expected_revision: 2, title: 'Mine' });
    expect(stale.text).toMatch(/changed elsewhere.*\(current revision 3\) \[CONFLICT\]/);
    expect(ctx.issues!.get('aos', issueId).title).toBe('Edited by the owner');
    // a report, retried and altered
    const rep = { action: 'report_resolution', request_id: rid(), issue: issueId, expected_revision: 3, cause: 'A race.' };
    expect((await use(tools, 'issues_write', rep)).ok).toBe(true);
    expect((await use(tools, 'issues_write', rep)).json!.replayed).toBe(true);
    expect((await use(tools, 'issues_write', { ...rep, cause: 'Something else.' })).text).toMatch(/\[CONFLICT\]/);
    expect(ctx.issues!.get('aos', issueId).attempts).toHaveLength(1);
  }, 30_000);

  it('pages lists, cuts descriptions and excerpts, pages a text excerpt on demand and never sends a file\'s bytes', async () => {
    const f = issuesApp(), ctx = f.h.ctx;
    for (let i = 0; i < 25; i++) capture(f, 'aos', `Issue number ${i}`);
    const tools = turn(ctx, agentIn(ctx, 'aos'))!;
    const p1 = await use(tools, 'issues_read', { action: 'list', limit: 10 });
    expect(p1.json!.issues).toHaveLength(10);
    expect(p1.json!.page).toEqual({ total: 25, next_cursor: '10' });
    const p3 = await use(tools, 'issues_read', { action: 'list', limit: 10, cursor: '20' });
    expect(p3.json!.issues).toHaveLength(5);
    expect(p3.json!.page.next_cursor).toBeNull();
    expect((await use(tools, 'issues_read', { action: 'list', limit: 51 })).ok).toBe(false);
    const big = ctx.issues!.create({ idempotencyKey: key(), projectId: 'aos', title: 'Long one', description: 'd'.repeat(20_000), type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner).issue;
    const log = Array.from({ length: 500 }, (_, i) => `line ${String(i).padStart(4, '0')} of the failing run`).join('\n');
    const text = ctx.issues!.addEvidenceText('aos', big.id, { idempotencyKey: key(), kind: 'log-excerpt', name: 'run.log', text: log }, owner).evidence;
    const file = (await ctx.issues!.addEvidenceUpload('aos', big.id, { name: 'shot.png', body: new Uint8Array(PNG), idempotencyKey: key() }, owner)).evidence;
    const got = (await use(tools, 'issues_read', { action: 'get', issue: big.id })).json!.issue;
    expect(got.description).toHaveLength(4000);
    expect(got.description_chars).toBe(20_000);
    const item = got.evidence_items.find((e: { id: string }) => e.id === text.id);
    expect(item.excerpt.length).toBeLessThanOrEqual(300);
    expect(item.excerpt_chars).toBe(log.length);
    expect(got.evidence_items.find((e: { id: string }) => e.id === file.id)).toMatchObject({ kind: 'screenshot', file: { type: 'image/png', bytes: PNG.length }, excerpt: null });
    const page1 = (await use(tools, 'issues_read', { action: 'evidence', issue: big.id, evidence: text.id })).json!.evidence;
    expect(page1).toMatchObject({ offset: 0, total: log.length, next_offset: 4000 });
    expect(page1.text).toHaveLength(4000);
    const last = (await use(tools, 'issues_read', { action: 'evidence', issue: big.id, evidence: text.id, offset: 16_000 })).json!.evidence;
    expect(last.text).toBe(log.slice(16_000, 20_000));
    const shot = (await use(tools, 'issues_read', { action: 'evidence', issue: big.id, evidence: file.id })).json!.evidence;
    expect(shot).toMatchObject({ text: null, file: { type: 'image/png', bytes: PNG.length } });
    expect(JSON.stringify(shot)).not.toMatch(/iVBOR|base64/);
    // evidence of another issue is "not found" here
    const other = capture(f, 'aos', 'Other');
    expect((await use(tools, 'issues_read', { action: 'evidence', issue: other.id, evidence: text.id })).text).toMatch(/Evidence not found on this issue/);
  }, 30_000);

  it('an agent working a linked task fetches the brief and evidence on demand and reports a fix that carries both references', async () => {
    const f = issuesApp(), ctx = f.h.ctx, issue = capture(f), teamId = makeTeam(f.h, 'aos', 'Fix crew');
    const work = ctx.issues!.workCreate('aos', issue.id, { idempotencyKey: key(), expectedRevision: 1, teamId, kind: 'implement', evidenceIds: [] }, owner);
    const member = ctx.agents.managed!.get(ctx.rooms.teams.snapshot(teamId).participants[0]!.sessionId);
    const tools = turn(ctx, member, { teamId, taskId: work.task.taskId })!;
    const k = ctx.issues!.keyOf(issue);
    expect((await use(tools, 'issues_read', { action: 'brief', issue: k })).json!.brief).toMatch(new RegExp(`Issue ${k} .*Acceptance criteria:`, 's'));
    const rev = ctx.issues!.get('aos', issue.id).revision;
    const r = await use(tools, 'issues_write', { action: 'report_resolution', request_id: rid(), issue: k, expected_revision: rev, cause: 'Fixed the handler.', checks: [{ command: 'npx vitest run', result: '3 passed', passed: true }] });
    expect(r.ok).toBe(true);
    const after = ctx.issues!.get('aos', issue.id);
    expect(after.attempts.at(-1)).toMatchObject({ state: 'reported', provenance: 'agent-reported', reportedBy: { kind: 'agent', id: member.id } });
    expect(after.links.filter((l) => l.kind === 'task' && !l.removedAt).map((l) => l.ref.taskId)).toEqual([work.task.taskId]);
    expect(ctx.rooms.teams.snapshot(teamId).tasks.find((t) => t.id === work.task.taskId)!.issues).toEqual([expect.objectContaining({ issueId: issue.id, key: k })]);
  }, 30_000);

  it('link_issue (2026-11-21): blocking links between issues the caller may see, across projects too; "not found" outside its projects; a retry replays; a stale revision names the current one; get shows each side with its status now', async () => {
    const f = issuesApp(), ctx = f.h.ctx, svc = ctx.issues!;
    const a = capture(f, 'aos', 'Ship the dialog'), b = capture(f, 'aos', 'Fix the API'), c = capture(f, 'aos', 'Write the docs'), lod = capture(f, 'lod', 'Lodestone crash');
    const ka = svc.keyOf(a), kb = svc.keyOf(b), kc = svc.keyOf(c), lodKey = svc.keyOf(lod);
    const me = agentIn(ctx, 'aos'), tools = turn(ctx, me)!;
    const args = { action: 'link_issue', request_id: rid(), issue: ka, expected_revision: 1, other_issue: kb, relation: 'blocked-by' };
    const first = await use(tools, 'issues_write', args);
    expect(first.ok, first.text).toBe(true);
    expect(first.json!.row).toMatchObject({ id: a.id, revision: 2 });
    expect(svc.get('aos', a.id).links).toEqual([expect.objectContaining({ kind: 'issue', relation: 'blocked-by', ref: { issueId: b.id, projectId: 'aos' }, addedBy: expect.objectContaining({ kind: 'agent', id: me.id }) })]);
    expect(svc.get('aos', b.id).links).toEqual([expect.objectContaining({ relation: 'blocks', ref: { issueId: a.id, projectId: 'aos' } })]);
    // the same request again answers as before and changes nothing; the same id for another link is refused
    expect(await use(tools, 'issues_write', args)).toMatchObject({ ok: true, json: { replayed: true, row: { revision: 2 } } });
    expect(svc.get('aos', a.id).links).toHaveLength(1);
    expect((await use(tools, 'issues_write', { ...args, other_issue: kc })).text).toMatch(/already used for a different request.*\[CONFLICT\]$/);
    // a stale revision names the current one; nothing is linked
    expect((await use(tools, 'issues_write', { ...args, request_id: rid(), other_issue: kc })).text).toMatch(/changed elsewhere.*\(current revision 2\) \[CONFLICT\]$/);
    expect(svc.get('aos', a.id).links).toHaveLength(1);
    // a second blocker named by id; the opposite of a live link is refused in plain words
    expect((await use(tools, 'issues_write', { action: 'link_issue', request_id: rid(), issue: a.id, expected_revision: 2, other_issue: c.id, relation: 'blocked-by' })).ok).toBe(true);
    expect((await use(tools, 'issues_write', { action: 'link_issue', request_id: rid(), issue: kb, expected_revision: svc.get('aos', b.id).revision, other_issue: ka, relation: 'blocked-by' })).text).toBe(`${kb} cannot be blocked by ${ka}: ${ka} is already blocked by ${kb}. Nothing was linked. [BAD_REQUEST]`);
    // (b) a caller that sees only Agentic OS: an issue in Lodestone is "not found", as either side, by key or id; nothing is linked
    for (const [issue, other] of [[ka, lodKey], [lodKey, ka], [ka, lod.id]]) {
      expect((await use(tools, 'issues_write', { action: 'link_issue', request_id: rid(), issue, expected_revision: 3, other_issue: other, relation: 'blocked-by' })).text).toBe('Issue not found. [NOT_FOUND]');
    }
    expect([svc.get('lod', lod.id).links, svc.get('lod', lod.id).revision, svc.get('aos', a.id).revision]).toEqual([[], 1, 3]);
    // (a) a caller that sees both projects (Trusted sees every one) links across them, as the service and the board do
    const trusted = turn(ctx, agentIn(ctx, 'aos', { access: 'standard', approvals: 'trusted', network: 'on' } as Partial<ManagedConfig>))!;
    const across = await use(trusted, 'issues_write', { action: 'link_issue', request_id: rid(), issue: ka, expected_revision: 3, other_issue: lodKey, relation: 'blocked-by' });
    expect(across.ok, across.text).toBe(true);
    expect(across.json!.row).toMatchObject({ id: a.id, project_id: 'aos', revision: 4 });
    expect(svc.get('aos', a.id).links.at(-1)).toMatchObject({ relation: 'blocked-by', ref: { issueId: lod.id, projectId: 'lod' } });
    expect(svc.get('lod', lod.id).links).toEqual([expect.objectContaining({ relation: 'blocks', ref: { issueId: a.id, projectId: 'aos' } })]);
    // blocks and blocked-by only, and the fields it needs
    expect((await use(tools, 'issues_write', { action: 'link_issue', request_id: rid(), issue: ka, expected_revision: 4, other_issue: kb, relation: 'related' })).text).toMatch(/^Invalid arguments: relation/);
    expect((await use(tools, 'issues_write', { action: 'link_issue', request_id: rid(), issue: ka, expected_revision: 4, relation: 'blocks' })).text).toMatch(/^Invalid arguments: other_issue: link_issue needs other_issue/);
    expect((await use(tools, 'issues_read', { action: 'help', topic: 'link_issue' })).json!.help).toMatch(/issues_write link_issue: issue, expected_revision, other_issue, relation, project\?/);
    // get: its blockers with their status now, blocking links first, and how many; each side shows the other
    svc.transition('aos', b.id, { expectedRevision: svc.get('aos', b.id).revision, to: 'in-progress' }, owner);
    svc.transition('lod', lod.id, { expectedRevision: svc.get('lod', lod.id).revision, to: 'ready' }, owner);
    const lodRow = { key: lodKey, relation: 'blocked-by', title: 'Lodestone crash', status: 'ready' };
    const seenByAll = (await use(trusted, 'issues_read', { action: 'get', issue: ka })).json!.issue;
    expect([seenByAll.links, seenByAll.links_total]).toEqual([[{ key: kb, relation: 'blocked-by', title: 'Fix the API', status: 'in-progress' }, { key: kc, relation: 'blocked-by', title: 'Write the docs', status: 'inbox' }, lodRow], 3]);
    expect((await use(trusted, 'issues_read', { action: 'get', issue: lodKey })).json!.issue).toMatchObject({ links: [{ key: ka, relation: 'blocks', title: 'Ship the dialog', status: 'inbox' }], links_total: 1 });
    // the caller that sees only Agentic OS: the Lodestone blocker is left out and not counted, as a list leaves it out
    const seenByOne = (await use(tools, 'issues_read', { action: 'get', issue: ka })).json!.issue;
    expect([seenByOne.links, seenByOne.links_total]).toEqual([seenByAll.links.slice(0, 2), 2]);
    expect((await use(tools, 'issues_read', { action: 'get', issue: kb })).json!.issue.links).toEqual([{ key: ka, relation: 'blocks', title: 'Ship the dialog', status: 'inbox' }]);
    // relation blocks: written on both sides, each read back through get
    const blocks = await use(tools, 'issues_write', { action: 'link_issue', request_id: rid(), issue: kc, expected_revision: svc.get('aos', c.id).revision, other_issue: kb, relation: 'blocks' });
    expect(blocks.ok, blocks.text).toBe(true);
    expect((await use(tools, 'issues_read', { action: 'get', issue: kc })).json!.issue.links).toEqual([{ key: ka, relation: 'blocks', title: 'Ship the dialog', status: 'inbox' }, { key: kb, relation: 'blocks', title: 'Fix the API', status: 'in-progress' }]);
    expect((await use(tools, 'issues_read', { action: 'get', issue: kb })).json!.issue.links).toEqual([{ key: kc, relation: 'blocked-by', title: 'Write the docs', status: 'inbox' }, { key: ka, relation: 'blocks', title: 'Ship the dialog', status: 'inbox' }]);
  }, 30_000);

  it('each active runtime is handed them, including both Gemini access modes and both Local runtimes', () => {
    const f = issuesApp(), ctx = f.h.ctx;
    capture(f);
    const base = agentIn(ctx, 'aos');
    const record = (provider: ManagedSession['provider'], config: Partial<ManagedConfig>): ManagedSession => ({ ...base, id: randomUUID().replace(/-/g, ''), provider, config: { ...BASE, ...config } });
    const handed = (s: ManagedSession) => (turn(ctx, s)?.specs.map((t) => t.name) ?? []).filter((n) => n.startsWith('issues_'));
    for (const [provider, config] of [['claude', {}], ['codex', {}], ['antigravity', { access: 'standard' }], ['antigravity', { access: 'restricted' }], ['grok', {}], ['opencode', { access: 'standard', network: 'on', approvals: 'ask' }], ['local', {}], ['local', { localRuntime: 'hermes' }]] as Array<[ManagedSession['provider'], Partial<ManagedConfig>]>) {
      expect(handed(record(provider, config)), `${provider} ${JSON.stringify(config)}`).toEqual(['issues_read', 'issues_write']);
    }
  });

  it('a definition is measured per turn: compact in a project with no issues, full on a linked task (G1)', async () => {
    // what a runtime is sent per model call for the two tools (codex.ts and turn-tool-routes.ts send name, description and
    // the JSON Schema of the input), measured from what a turn is actually handed, so the cost is a number, not a guess
    const f = issuesApp(), ctx = f.h.ctx;
    const size = (tools: Tools) => tools.specs.filter((t) => t.name.startsWith('issues_')).map((t) => JSON.stringify({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(t.input) }).length);
    // (a) a project nobody has filed an issue for: compact
    const empty = size(turn(ctx, agentIn(ctx, 'aos'))!);
    // (b) a turn working on a task an issue is linked to: full
    const issue = capture(f), teamId = makeTeam(f.h, 'aos', 'Fix crew');
    const work = ctx.issues!.workCreate('aos', issue.id, { idempotencyKey: key(), expectedRevision: 1, teamId, kind: 'implement', evidenceIds: [] }, owner);
    const member = ctx.agents.managed!.get(ctx.rooms.teams.snapshot(teamId).participants[0]!.sessionId);
    const linked = size(turn(ctx, member, { teamId, taskId: work.task.taskId })!);
    // the same project with issues, on a turn with no linked task: compact again
    const busy = size(turn(ctx, agentIn(ctx, 'aos'))!);
    const sum = (b: number[]) => b[0]! + b[1]!;
    console.log(`[G1] issue tool definitions per managed turn: (a) project with no issues ${sum(empty)} bytes (read ${empty[0]}, write ${empty[1]}; about ${Math.round(sum(empty) / 4)} tokens); (b) linked task ${sum(linked)} bytes (read ${linked[0]}, write ${linked[1]}; about ${Math.round(sum(linked) / 4)} tokens); project with issues, no linked task ${sum(busy)} bytes`);
    expect(sum(empty)).toBeLessThan(1_600);
    expect(sum(busy)).toBe(sum(empty));
    expect(sum(linked)).toBeLessThan(14_000);
    expect(sum(linked)).toBe(['issues_read', 'issues_write'].reduce((n, name) => n + JSON.stringify({ name, description: ISSUE_TOOL_DESCRIPTIONS[name as 'issues_read'], inputSchema: z.toJSONSchema(name === 'issues_read' ? issuesReadInput : issuesWriteInput) }).length, 0));
    expect(sum(empty)).toBe(['issues_read', 'issues_write'].reduce((n, name) => n + JSON.stringify({ name, description: ISSUE_TOOL_COMPACT_DESCRIPTIONS[name as 'issues_read'], inputSchema: z.toJSONSchema(name === 'issues_read' ? issuesReadCompactInput : issuesWriteCompactInput) }).length, 0));
  }, 30_000);

  it('compact: an agent files a project\'s first issue after reading help; the strict schema still refuses forged fields', async () => {
    const f = issuesApp(), ctx = f.h.ctx;
    const a = agentIn(ctx, 'aos'), tools = turn(ctx, a)!;
    const help = await use(tools, 'issues_read', { action: 'help', topic: 'issues_write' });
    expect(help.json!.help).toMatch(/issues_write create: project, title, description\?/);
    expect(help.json!.help).toMatch(/reword_release_notes: project, release, expected_revision, wording/);
    const made = await use(tools, 'issues_write', { action: 'create', request_id: rid(), project: 'aos', title: 'The first issue here' });
    expect(made.ok).toBe(true);
    expect(ctx.issues!.get('aos', made.json!.row.id).createdBy).toMatchObject({ kind: 'agent', id: a.id });
    for (const args of [{ action: 'create', request_id: rid(), project: 'aos', title: 'x', actor: { kind: 'owner' } }, { action: 'report_verification', request_id: rid(), issue: made.json!.row.id, expected_revision: 1, method: 'npm test', result: 'passed', provenance: 'observed-check' }]) {
      const r = await use(tools, 'issues_write', args);
      expect(r.ok, JSON.stringify(args)).toBe(false);
      expect(r.text).toMatch(/^Invalid arguments/);
    }
    expect(ctx.issues!.list({ projectId: 'aos' }).total).toBe(1);
  }, 30_000);

  it('F\'s rule through the tool: an agent rewords a release\'s items through the notes draft, never inclusion, the introduction, the builds or free text', async () => {
    const f = issuesApp(), ctx = f.h.ctx, svc = ctx.issues!;
    const one = capture(f, 'aos', 'Drop-down closes'), two = capture(f, 'aos', 'Not in the build');
    svc.reportFix('aos', one.id, { expectedRevision: 1, idempotencyKey: key(), changes: [], checks: [], taskIds: [] }, owner);
    const att = svc.get('aos', one.id).currentAttemptId!;
    const system: BuildRecord['recordedBy'] = { kind: 'collector', id: 'release-controller', label: 'release controller', via: 'release-controller' };
    svc.store.writeBuild({ schema: 1, id: 'b_fixture1', buildId: 'build-fixture-0001', projectId: 'aos', number: 1, label: 'B1', builtAt: new Date().toISOString(), recordedAt: new Date().toISOString(), provenance: 'observed', recordedBy: system, source: {}, components: [], artifacts: [], ancestry: [], membership: [{ issueId: one.id, issueKey: 'AOS-1', attemptId: att, attemptNumber: 1, basis: 'commit', certainty: 'confirmed', why: 'fixture' }], corrections: [], verification: [] });
    const release = svc.createRelease('aos', { idempotencyKey: key(), label: '0.3.0', channel: 'desktop', buildIds: ['B1'], notesDraft: '' }, owner).release;
    const tools = turn(ctx, agentIn(ctx, 'aos'))!;
    const draft = (await use(tools, 'issues_read', { action: 'release_notes', project: 'aos', release: release.id })).json!.release_notes;
    expect(draft).toMatchObject({ release_id: release.id, revision: release.revision, items: [{ issue_id: one.id, included: true, certainty: 'confirmed', wording: null }] });
    const ok = await use(tools, 'issues_write', { action: 'reword_release_notes', request_id: rid(), project: 'aos', release: release.id, expected_revision: release.revision, wording: [{ issue: one.id, text: 'The model drop-down stays open.' }] });
    expect(ok.ok, ok.text).toBe(true);
    const after = svc.listReleases('aos').find((r) => r.id === release.id)!;
    expect(after.notes.draft).toMatch(/The model drop-down stays open\./);
    expect(after.buildIds).toEqual(release.buildIds);
    expect(ok.json!.release_saved).toMatchObject({ id: release.id, revision: after.revision });
    // an item the builds do not hold cannot be added by rewording it
    const add = await use(tools, 'issues_write', { action: 'reword_release_notes', request_id: rid(), project: 'aos', release: release.id, expected_revision: after.revision, wording: [{ issue: two.id, text: 'Invented feature.' }] });
    expect(add.ok).toBe(false);
    expect(svc.listReleases('aos').find((r) => r.id === release.id)!.notes.draft).not.toMatch(/Invented/);
    // inclusion, the introduction, the builds and free text have no field: refused before anything runs
    for (const extra of [{ included: false }, { intro: 'Hello' }, { build_ids: ['B1'] }, { notes_draft: 'Free text notes' }]) {
      const r = await use(tools, 'issues_write', { action: 'reword_release_notes', request_id: rid(), project: 'aos', release: release.id, expected_revision: after.revision, wording: [{ issue: one.id, text: 'x' }], ...extra });
      expect(r.ok, JSON.stringify(extra)).toBe(false);
      expect(r.text).toMatch(/Invalid arguments/);
    }
    // a stale release revision names the current one; nothing changes
    const stale = await use(tools, 'issues_write', { action: 'reword_release_notes', request_id: rid(), project: 'aos', release: release.id, expected_revision: 1, wording: [{ issue: one.id, text: 'Late wording.' }] });
    expect(stale.text).toMatch(/\(current revision \d+\) \[CONFLICT\]$/);
    expect(svc.listReleases('aos').find((r) => r.id === release.id)!.revision).toBe(after.revision);
  }, 30_000);

  it('source: an agent reads its project checkout\'s source as a check receipt records it; an observed check on it applies to the attempt, a later source makes it stale', async () => {
    const f = issuesApp(), ctx = f.h.ctx, svc = ctx.issues!, repo = f.cwd;
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { stdio: 'ignore', timeout: 20_000, windowsHide: true });
    git('init', '-q'); fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n'); git('add', '-A'); git('commit', '-q', '-m', 'one');
    const issue = capture(f), tools = turn(ctx, agentIn(ctx, 'aos'))!;
    const read = (await use(tools, 'issues_read', { action: 'source', project: 'aos' })).json!.source;
    expect(read).toMatchObject({ project_id: 'aos', clean: true, dirty: false, capture: 'git', reused: false, problem: null });
    expect(read.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    // the same checkout again: answered from the kept value, no second fingerprint
    expect((await use(tools, 'issues_read', { action: 'source', project: 'aos' })).json!.source).toMatchObject({ fingerprint: read.fingerprint, reused: true });
    // the same value the check scripts record (scripts/build-identity.mjs sourceFingerprint)
    expect(sourceFingerprint(repo)).toMatchObject({ fingerprint: read.fingerprint, commit: read.commit, clean: true });
    const rep = await use(tools, 'issues_write', { action: 'report_resolution', request_id: rid(), issue: issue.id, expected_revision: 1, cause: 'Fixed.', source_from_checkout: true });
    expect(rep.ok, rep.text).toBe(true);
    expect(rep.json!.source).toMatchObject({ fingerprint: read.fingerprint });
    expect(svc.get('aos', issue.id).attempts.at(-1)!.source).toEqual({ commit: read.commit, dirty: false, fingerprint: read.fingerprint });
    // both a named source and the checkout's: refused
    expect((await use(tools, 'issues_write', { action: 'report_resolution', request_id: rid(), issue: issue.id, expected_revision: 2, source_from_checkout: true, source: { commit: read.commit } })).text).toMatch(/Invalid arguments/);
    // an observed check on exactly that tree (the check script's collector) applies to the agent's attempt
    const collector = mintCollector('check-isolated', 'npm run check:isolated');
    svc.ingestObservedCheck({ checkId: 'check-g1-0001', command: 'npm run check:isolated', exitCode: 0, result: 'passed', startedAt: new Date(Date.now() - 60_000).toISOString(), endedAt: new Date().toISOString(), source: { commit: read.commit, dirty: false, fingerprint: read.fingerprint }, collector: 'check-isolated', projectId: 'aos' }, collector);
    expect(svc.detail('aos', issue.id).verification).toMatchObject({ state: 'passed', provenance: 'observed-check', label: 'Verified by an observed check' });
    // the checkout changes: a new reading, and the next report on it leaves that check stale
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
    const moved = (await use(tools, 'issues_read', { action: 'source', project: 'aos' })).json!.source;
    expect(moved).toMatchObject({ clean: false, dirty: true, reused: false });
    expect(moved.fingerprint).not.toBe(read.fingerprint);
    const rep2 = await use(tools, 'issues_write', { action: 'report_resolution', request_id: rid(), issue: issue.id, expected_revision: svc.get('aos', issue.id).revision, cause: 'Changed again.', source_from_checkout: true });
    expect(rep2.ok, rep2.text).toBe(true);
    const v = svc.detail('aos', issue.id).verification;
    expect(v.state).not.toBe('passed');
    expect(v.stale.map((r) => r.checkId)).toContain('check-g1-0001');
  }, 60_000);
});

// ---------------------------------------------------------------- the MCP gateway

/** A gateway with one client per id and its scopes, whose requests go to the disposable app with its delivery key. */
async function gateway(ctx: AppContext, app: { request: (url: string, init: RequestInit) => Response | Promise<Response> }, dataDir: string, clients: Record<string, ToolName[]>, opts: { older?: boolean } = {}) {
  const root = tmpDir('aos-issue-gw-'), file = path.join(root, 'clients.json');
  const tokens = Object.fromEntries(Object.keys(clients).map((id) => [id, 'aos_mcp_' + randomBytes(32).toString('base64url')]));
  const registry: Registry = { version: 1, clients: Object.entries(clients).map(([id, scopes]) => ({ id, tokenHash: hashToken(tokens[id]!), scopes, expiresAt: new Date(Date.now() + 3600_000).toISOString() })) };
  const save = () => fs.writeFileSync(file, JSON.stringify(registry)); save();
  const backend = new Backend('http://127.0.0.1:4872', answeringGatewayProof(async (url, init) => {
    const target = String(url).replace('http://127.0.0.1:4872', 'http://127.0.0.1:4871');
    // an older service: none of the issue routes exist
    if (opts.older && target.includes('/platform/mcp/issues/')) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    const res = await app.request(target, { method: init?.method ?? 'GET', headers: new Headers(init!.headers), ...(init?.body ? { body: String(init.body) } : {}) });
    return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json' } });
  }, deliveryKeyFile(dataDir)), 4000, deliveryKeyFile(dataDir));
  deliveryKey(dataDir);
  const g = await startGateway({ port: 0, credentials: new Credentials(file), backend, audit: () => undefined });
  cleanup.push(g.close);
  const connected: Record<string, Client> = {};
  for (const id of Object.keys(clients)) {
    const client = new Client({ name: `issues-test-${id}`, version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(g.url), { requestInit: { headers: { Authorization: `Bearer ${tokens[id]}` } } }));
    cleanup.push(() => client.close());
    connected[id] = client;
  }
  return { clients: connected, registry, save };
}
const data = (r: unknown) => (r as { structuredContent: { data: Record<string, any> } }).structuredContent.data;
const failure = (r: unknown) => { const x = r as { isError?: boolean; content: Array<{ text: string }> }; return x.isError ? (JSON.parse(x.content[0]!.text) as { error: string }).error : undefined; };

describe('through the MCP gateway', () => {
  it('reading and writing are two scopes; the actor is the authenticated client; levels and revocation hold from the next call', async () => {
    const f = issuesApp(), ctx = f.h.ctx, issue = capture(f);
    const g = await gateway(ctx, f.h.app as never, f.h.config.dataDir, { aura: ['issues_read'], nova: ['issues_read', 'issues_write', 'list_teams'] });
    const auraTools = (await g.clients.aura!.listTools()).tools;
    expect(auraTools.map((t) => t.name)).toEqual(['issues_read']);
    // what the two add to a client's tool list (description, input and output schemas), measured
    const listed = JSON.stringify((await g.clients.nova!.listTools()).tools.filter((t) => t.name.startsWith('issues_'))).length;
    const every = ALL_TOOL_NAMES.reduce((n, name) => n + JSON.stringify({ name, description: descriptions[name], inputSchema: z.toJSONSchema(inputs[name], { target: 'draft-7', io: 'input' }), outputSchema: z.toJSONSchema(outputs[name], { target: 'draft-7' }) }).length, 0);
    console.log(`[package D] issues_read and issues_write in a gateway client's tools/list: ${listed} bytes, of ${every} for a key holding every scope`);
    expect(auraTools[0]!.inputSchema.type).toBe('object');
    expect(auraTools[0]!.annotations).toMatchObject({ readOnlyHint: true });
    expect((await g.clients.nova!.listTools()).tools.find((t) => t.name === 'issues_write')!.annotations).toMatchObject({ readOnlyHint: false });
    expect(failure(await g.clients.aura!.callTool({ name: 'issues_write', arguments: { action: 'create', request_id: rid(), project: 'aos', title: 'x' } }))).toBe('FORBIDDEN');
    const read = data(await g.clients.aura!.callTool({ name: 'issues_read', arguments: { action: 'get', issue: ctx.issues!.keyOf(issue) } }));
    expect(read).toMatchObject({ refused: null, issue: { id: issue.id, status: 'inbox' } });
    const made = data(await g.clients.nova!.callTool({ name: 'issues_write', arguments: { action: 'create', request_id: rid(), project: 'aos', title: 'Filed through the gateway' } }));
    expect(ctx.issues!.get('aos', made.row.id).createdBy).toMatchObject({ kind: 'assistant', id: 'nova', via: 'mcp' });
    // nothing a caller writes in the arguments names who it is
    expect(failure(await g.clients.nova!.callTool({ name: 'issues_write', arguments: { action: 'create', request_id: rid(), project: 'aos', title: 'x', actor: { kind: 'owner' } } }))).toBe('INVALID_ARGUMENT');
    expect(failure(await g.clients.nova!.callTool({ name: 'issues_write', arguments: { action: 'create', request_id: rid(), project: 'aos', title: 'x', from: 'aura' } }))).toBe('INVALID_ARGUMENT');
    // a domain refusal is an ordinary answer, with the current revision
    const stale = data(await g.clients.nova!.callTool({ name: 'issues_write', arguments: { action: 'update', request_id: rid(), issue: made.row.id, expected_revision: 9, title: 'Late' } }));
    expect(stale).toMatchObject({ code: 'CONFLICT', current_revision: 1, refused: expect.stringMatching(/changed elsewhere/) });
    // The owner holds nova to reading: writing is refused at once, reading goes on
    ctx.trust.setAssistantLevel(USER, 'nova', 'read');
    expect(failure(await g.clients.nova!.callTool({ name: 'issues_write', arguments: { action: 'create', request_id: rid(), project: 'aos', title: 'Refused' } }))).toBe('TURNED_OFF');
    expect(data(await g.clients.nova!.callTool({ name: 'issues_read', arguments: { action: 'list' } })).issues.length).toBe(2);
    ctx.trust.setAssistantLevel(USER, 'nova', 'off');
    expect(failure(await g.clients.nova!.callTool({ name: 'issues_read', arguments: { action: 'list' } }))).toBe('TURNED_OFF');
    expect(ctx.issues!.list({ projectId: 'aos' }).total).toBe(2);
    // revoked in the registry: the very next call is refused
    g.registry.clients.find((c) => c.id === 'aura')!.revokedAt = new Date().toISOString(); g.save();
    await expect(g.clients.aura!.callTool({ name: 'issues_read', arguments: { action: 'list' } })).rejects.toThrow();
  }, 60_000);

  it('link_issue through the gateway needs the write scope and records the assistant; get reads the link back (2026-11-21)', async () => {
    const f = issuesApp(), ctx = f.h.ctx, a = capture(f, 'aos', 'Ship the dialog'), b = capture(f, 'aos', 'Fix the API');
    const g = await gateway(ctx, f.h.app as never, f.h.config.dataDir, { aura: ['issues_read'], nova: ['issues_read', 'issues_write'] });
    const args = { action: 'link_issue', request_id: rid(), issue: ctx.issues!.keyOf(a), expected_revision: 1, other_issue: ctx.issues!.keyOf(b), relation: 'blocked-by' };
    expect(failure(await g.clients.aura!.callTool({ name: 'issues_write', arguments: args }))).toBe('FORBIDDEN');
    expect(data(await g.clients.nova!.callTool({ name: 'issues_write', arguments: args }))).toMatchObject({ refused: null, row: { id: a.id, revision: 2 } });
    expect(ctx.issues!.get('aos', a.id).links[0]).toMatchObject({ relation: 'blocked-by', addedBy: { kind: 'assistant', id: 'nova', via: 'mcp' } });
    expect(data(await g.clients.nova!.callTool({ name: 'issues_write', arguments: args }))).toMatchObject({ replayed: true, row: { revision: 2 } });
    const read = data(await g.clients.aura!.callTool({ name: 'issues_read', arguments: { action: 'get', issue: ctx.issues!.keyOf(a) } }));
    expect(read.issue).toMatchObject({ links: [{ key: ctx.issues!.keyOf(b), relation: 'blocked-by', title: 'Fix the API', status: 'inbox' }], links_total: 1 });
  }, 60_000);

  it('retries through the gateway: same request id answers as the first, an altered one is refused', async () => {
    const f = issuesApp(), ctx = f.h.ctx;
    const g = await gateway(ctx, f.h.app as never, f.h.config.dataDir, { nova: ['issues_read', 'issues_write'] });
    const args = { action: 'create', request_id: rid(), project: 'aos', title: 'Once' };
    const a = data(await g.clients.nova!.callTool({ name: 'issues_write', arguments: args })), b = data(await g.clients.nova!.callTool({ name: 'issues_write', arguments: args }));
    expect(b).toMatchObject({ replayed: true, row: { id: a.row.id } });
    expect(data(await g.clients.nova!.callTool({ name: 'issues_write', arguments: { ...args, title: 'Twice' } }))).toMatchObject({ code: 'CONFLICT' });
    expect(ctx.issues!.list({ projectId: 'aos' }).total).toBe(1);
  }, 60_000);

  it('legacy clients: a key with only older scopes sees and calls exactly what it did; an older service leaves the issue tools refused and the rest working', async () => {
    const f = issuesApp(), ctx = f.h.ctx;
    makeTeam(f.h, 'aos', 'Crew');
    const g = await gateway(ctx, f.h.app as never, f.h.config.dataDir, { kepler: ['list_teams', 'get_system_status'] });
    expect((await g.clients.kepler!.listTools()).tools.map((t) => t.name).sort()).toEqual(['get_system_status', 'list_teams']);
    expect(data(await g.clients.kepler!.callTool({ name: 'list_teams', arguments: {} })).teams).toHaveLength(1);
    expect(failure(await g.clients.kepler!.callTool({ name: 'issues_read', arguments: { action: 'list' } }))).toBe('FORBIDDEN');
    // the scope list a key may hold is still within the registry's 32
    expect(ALL_TOOL_NAMES.length).toBeLessThanOrEqual(32);
    const older = await gateway(ctx, f.h.app as never, f.h.config.dataDir, { nova: ['issues_read', 'list_teams'] }, { older: true });
    expect(failure(await older.clients.nova!.callTool({ name: 'issues_read', arguments: { action: 'list' } }))).toBe('NOT_FOUND');
    expect(data(await older.clients.nova!.callTool({ name: 'list_teams', arguments: {} })).teams).toHaveLength(1);
  }, 60_000);
});

describe('module gates', () => {
  it('with issues off: no issue tools in a turn, the gateway tools answer that the module is off, and the other gateway tools work', async () => {
    const f = issuesApp({ modulesOff: ['issues'] }), ctx = f.h.ctx;
    expect(ctx.issues).toBeUndefined();
    expect(turn(ctx, agentIn(ctx, 'aos'))?.specs.map((t) => t.name) ?? []).not.toContain('issues_read');
    const headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(f.h.config.dataDir) };
    const r = await call(f.h.app, 'POST', '/api/platform/mcp/issues/read', { from: 'nova', requestId: 'req-00000001', args: { action: 'list' } }, headers);
    expect(r).toMatchObject({ status: 200, json: { ok: true, result: { code: 'MODULE_OFF', refused: expect.stringMatching(/Issues and Releases/) } } });
    expect((await call(f.h.app, 'GET', '/api/platform/mcp/issues/events/head', undefined, headers)).status).toBe(404);
    makeTeam(f.h, 'aos', 'Crew');
    const g = await gateway(ctx, f.h.app as never, f.h.config.dataDir, { nova: ['issues_read', 'list_teams'] });
    expect(data(await g.clients.nova!.callTool({ name: 'issues_read', arguments: { action: 'list' } }))).toMatchObject({ code: 'MODULE_OFF' });
    expect(data(await g.clients.nova!.callTool({ name: 'list_teams', arguments: {} })).teams).toHaveLength(1);
    expect(fs.existsSync(path.join(f.h.config.dataDir, 'issues'))).toBe(false);
  }, 60_000);

  it('with the MCP gateway off: its issue routes say so and read no key; a managed agent keeps its issue tools', async () => {
    const f = issuesApp({ modulesOff: ['mcp-gateway'] }), ctx = f.h.ctx; capture(f);
    const r = await call(f.h.app, 'POST', '/api/platform/mcp/issues/read', { from: 'nova', requestId: 'req-00000001', args: { action: 'list' } }, { 'X-Agentic-OS-MCP-Delivery': 'x'.repeat(43) });
    expect(r).toMatchObject({ status: 404, json: { code: 'MODULE_OFF' } });
    expect(turn(ctx, agentIn(ctx, 'aos'))!.specs.map((t) => t.name)).toContain('issues_write');
  }, 30_000);
});
