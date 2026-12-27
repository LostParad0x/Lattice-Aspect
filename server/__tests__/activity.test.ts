import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { call, createApp, fakeShim, testApp, testConfig, tmpDir, waitFor } from './helpers.js';
import { claude, codex, makeRepo, writeJsonl } from './activity-fixture.js';
import { FAKE_DAEMON } from './fake-daemon.js';
import { AgentService, type ClaudeLiveSession } from '../agents/service.js';
import { ActivityService } from '../activity/service.js';
import { CanvasService } from '../canvas/service.js';
import { ProjectService } from '../projects/service.js';
import { OrchestrationService } from '../orchestration/service.js';
import { createContext, type AppContext } from '../app.js';
import { buildMarkdownLinksGraph } from '../graph/markdown-links.js';
import { canonicalPath, resetPathMemos } from '../activity/paths.js';
import type { ActivityEvidence, ActivityFeed } from '../../shared/activity.js';
import { WINDOW_CHOICES } from '../../shared/activity.js';
import type { CanvasView } from '../../shared/canvas.js';
import type { GraphBundle, ProjectPage } from '../../shared/types.js';

/**
 * Live Activity end to end, against stand-in transcripts, real git repositories (one with a linked worktree), a saved
 * code graph and a vault map. The provider CLIs are stand-ins that only record that they were called: observing must
 * never start, resume, fork, relay, queue or send anything.
 */

const FAKE_CLI = String.raw`
const fs = require('fs');
fs.appendFileSync(process.env.ACTIVITY_CLI_LOG, JSON.stringify(process.argv.slice(2)) + '\n');
if (process.argv[2] === '--version') console.log('9.9.9 (stand-in)');
process.exit(0);
`;

const sid = (n: number) => `${String(n).padStart(8, 'a')}-1111-4222-8333-${String(n).padStart(12, '0')}`;
const A = sid(1); // Claude, working in the repository
const E = sid(2); // Claude, ended, with a call still open
const V = sid(3); // Claude, editing vault notes
const D = sid(4); // Claude, its transcript disappears
const C = `01a0c0de-0000-7000-8000-${String(5).padStart(12, '0')}`; // Codex, in the linked worktree
const P = 'proj_live';
const Q = 'proj_other';
const NS = 'act-code';
const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

describe('live activity: observation end to end', () => {
  let ctx: AppContext;
  let app: ReturnType<typeof createApp>;
  let agents: AgentService;
  let activity: ActivityService;
  let canvas: CanvasService;
  let base = '';
  let repo = '';
  let wt = '';
  let other = '';
  let vault = '';
  let cliLog = '';
  let claudeDir = '';
  let dirs: { claudeProjects: string; codexSessions: string; claudeApp: string; claudeSessions: string };
  const live: ClaudeLiveSession[] = [];
  let liveOk = true;
  const now = Date.now();
  const at = (minAgo: number) => now - minAgo * 60_000;

  const services = () => {
    agents = new AgentService({ config: ctx.config, store: ctx.store, providers: ctx.providers }, dirs, async () => {
      if (!liveOk) throw new Error('claude agents could not be run');
      return live;
    });
    activity = new ActivityService({ config: ctx.config, store: ctx.store, agents, graphs: ctx.graphs, providers: ctx.providers }, { dirs });
    const orchestration = new OrchestrationService({ config: ctx.config, store: ctx.store, agents, providers: ctx.providers }, { codexSessions: dirs.codexSessions });
    orchestration.start();
    canvas = new CanvasService({ config: ctx.config, store: ctx.store, agents, orchestration, activity });
    const projects = new ProjectService({ config: ctx.config, store: ctx.store, vault: ctx.vault, providers: ctx.providers, agents, graphs: ctx.graphs, activity }, { discoverVault: false });
    app = createApp({ ...ctx, agents, activity, canvas, projects, orchestration });
  };
  const feed = async (q: string) => {
    const r = await call(app, 'GET', `/api/activity/feed?${q}`);
    expect(r.status).toBe(200);
    return r.json as ActivityFeed;
  };
  const evidence = async (id: string) => {
    const r = await call(app, 'GET', `/api/activity/events/${encodeURIComponent(id)}`);
    return r;
  };
  const providerCalls = () => lines(cliLog).filter((argv: string[]) => argv[0] !== '--version' && argv[0] !== 'agents');
  const byCall = (f: ActivityFeed, key: string, callId: string) => f.events.find((e) => e.sessionKey === key && e.callId === callId);

  beforeAll(async () => {
    resetPathMemos();
    const made = testApp({ vault: true, vaultFiles: { '03 - Projects/Act.md': '# Act\n[[Other]]\n', '03 - Projects/Other.md': '# Other\n', 'Home.md': '# Home\n[[Act]]\n' } });
    ctx = made.ctx;
    base = tmpDir('aos-activity-');
    vault = made.config.vaultPath!;
    dirs = { claudeProjects: path.join(base, 'claude-projects'), codexSessions: path.join(base, 'codex', 'sessions'), claudeApp: path.join(base, 'claude-app'), claudeSessions: path.join(base, 'claude-sessions') };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    cliLog = path.join(base, 'cli.jsonl');
    process.env.ACTIVITY_CLI_LOG = cliLog;
    const bin = path.join(base, 'bin');
    ctx.config.providers.claudeBinary = fakeShim(bin, 'claude', FAKE_CLI);
    ctx.config.providers.codexBinary = fakeShim(bin, 'codex', FAKE_CLI);

    repo = path.join(base, 'repo');
    wt = path.join(base, 'wt');
    other = path.join(base, 'other');
    makeRepo(repo, { 'src/routes.ts': 'a\n', 'src/models.ts': 'm\n', 'src/app.ts': 'x\n', 'src/b.ts': 'b\n', '.env': 'SECRET=1\n' }, wt);
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'notes.txt'), 'n\n');
    ctx.store.mutate((s) => {
      s.projects.push({ id: P, name: 'Live', kind: 'code', description: '', rootPath: repo, tags: [], archived: false, createdAt: 'x', updatedAt: 'x' });
      s.projects.push({ id: Q, name: 'Other', kind: 'code', description: '', rootPath: other, tags: [], archived: false, createdAt: 'x', updatedAt: 'x' });
    });

    // the project's code graph: routes.ts has its own node, models.ts only entities, new.ts and b.ts are not on it
    const node = (id: string, label: string, sourceFile: string, community: number) => ({ id: `${NS}:${id}`, sourceId: id, namespace: NS, label, fileType: 'code', sourceFile, sourceLocation: null, community });
    const bundle: GraphBundle = {
      manifest: { namespace: NS, label: 'Graphify: live', projectId: P, sourceRoot: repo, kind: 'graphify', importedAt: '2026-10-07T10:00:00.000Z', nodeCount: 4, edgeCount: 2, directed: true, status: 'ready', sample: false, communityCount: 2 },
      nodes: [node('src_routes', 'routes.ts', 'src/routes.ts', 0), node('src_routes_handler', 'handler', 'src/routes.ts', 0), node('src_models_user', 'User', 'src/models.ts', 1), node('src_app', 'app.ts', 'src/app.ts', 1)],
      edges: [
        { id: `${NS}:e0`, namespace: NS, source: `${NS}:src_routes`, target: `${NS}:src_routes_handler`, relation: 'contains', directed: true, ordinal: 0 },
        { id: `${NS}:e1`, namespace: NS, source: `${NS}:src_app`, target: `${NS}:src_models_user`, relation: 'imports', directed: true, ordinal: 0 },
      ],
      hyperedges: [],
    };
    ctx.graphs.save(bundle);
    ctx.graphs.save(buildMarkdownLinksGraph({ root: vault, namespace: 'vault-links', label: 'Vault' }).bundle);

    // Claude A works in the repository (and once outside it)
    claudeDir = path.join(dirs.claudeProjects, 'C--live');
    const f = (rel: string) => path.join(repo, rel);
    const recsA = [
      claude.title('Builder'),
      claude.prompt('build it', at(20), repo),
      claude.call('toolu_a1', 'Read', { file_path: f('src/routes.ts') }, at(19), repo),
      claude.result('toolu_a1', 'a', at(19) + 100, repo, { tur: { type: 'text', file: { filePath: f('src/routes.ts'), numLines: 1, startLine: 1, totalLines: 1 } } }),
      claude.call('toolu_a2', 'Edit', { file_path: f('src/routes.ts'), old_string: 'a', new_string: 'A' }, at(18), repo),
      claude.result('toolu_a2', 'The file has been updated.', at(18) + 100, repo, { tur: { filePath: f('src/routes.ts'), oldString: 'a', newString: 'A', originalFile: 'a\n', structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+A'] }], userModified: false } }),
      claude.call('toolu_a3', 'Edit', { file_path: f('src/app.ts'), old_string: 'nope', new_string: 'y' }, at(17), repo),
      claude.result('toolu_a3', '<tool_use_error>String to replace not found in file.</tool_use_error>', at(17) + 100, repo, { isError: true }),
      claude.call('toolu_a4', 'Read', { file_path: f('src/models.ts') }, at(16), repo),
      claude.result('toolu_a4', 'm', at(16) + 100, repo, { tur: { type: 'text', file: { filePath: f('src/models.ts'), numLines: 1 } } }),
      claude.call('toolu_a5', 'Read', { file_path: f('src/new.ts') }, at(15), repo),
      claude.result('toolu_a5', 'x', at(15) + 100, repo, { tur: { type: 'text', file: { filePath: f('src/new.ts'), numLines: 1 } } }),
      claude.call('toolu_a6', 'Read', { file_path: path.join(wt, 'src', 'routes.ts') }, at(14), repo),
      claude.result('toolu_a6', 'a', at(14) + 100, repo, { tur: { type: 'text', file: { filePath: path.join(wt, 'src', 'routes.ts'), numLines: 1 } } }),
      claude.call('toolu_a7', 'Bash', { command: 'npm test' }, at(13), repo),
      claude.result('toolu_a7', 'Exit code 1\n1 failing', at(13) + 100, repo, { isError: true, tur: { stdout: '1 failing', stderr: '', interrupted: false } }),
      claude.call('toolu_a8', 'Grep', { pattern: 'TODO', path: repo }, at(12), repo),
      claude.result('toolu_a8', 'src/routes.ts', at(12) + 100, repo, { tur: { mode: 'files_with_matches', numFiles: 3, filenames: ['src/routes.ts', 'src/app.ts', 'src/b.ts'] } }),
      claude.call('toolu_a9', 'Read', { file_path: path.join(other, 'notes.txt') }, at(11), repo),
      claude.result('toolu_a9', 'n', at(11) + 100, repo, { tur: { type: 'text', file: { filePath: path.join(other, 'notes.txt'), numLines: 1 } } }),
      claude.call('toolu_a10', 'Bash', { command: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789" https://x.invalid' }, at(10), repo),
      claude.result('toolu_a10', 'ok', at(10) + 100, repo, { tur: { stdout: 'ok', stderr: '', interrupted: false } }),
      claude.call('toolu_a11', 'Read', { file_path: f('.env') }, at(9), repo),
      claude.result('toolu_a11', 'SECRET=1', at(9) + 100, repo, { tur: { type: 'text', file: { filePath: f('.env'), numLines: 1 } } }),
      claude.call('toolu_a12', 'Agent', { description: 'look around', subagent_type: 'Explore', prompt: 'look' }, at(8), repo),
      claude.result('toolu_a12', 'done', at(7), repo, { tur: { agentId: 'sub01abc', status: 'completed', totalDurationMs: 60000 } }),
      claude.call('toolu_a13', 'Bash', { command: 'sleep 600' }, at(2), repo),
    ];
    writeJsonl(path.join(claudeDir, `${A}.jsonl`), recsA);
    writeJsonl(path.join(claudeDir, A, 'subagents', 'agent-sub01abc.jsonl'), [
      { ...claude.call('toolu_s1', 'Read', { file_path: f('src/b.ts') }, at(8) + 1000, repo), isSidechain: true },
      claude.result('toolu_s1', 'b', at(8) + 1100, repo, { sidechain: true, tur: { type: 'text', file: { filePath: f('src/b.ts'), numLines: 1 } } }),
    ]);
    // Claude E ended (no live process, its file quiet for ten minutes) with a long command still open
    writeJsonl(path.join(claudeDir, `${E}.jsonl`), [claude.title('Long run'), claude.prompt('run the long thing', at(12), repo), claude.call('toolu_e1', 'Bash', { command: 'npm run long' }, at(11), repo)]);
    fs.utimesSync(path.join(claudeDir, `${E}.jsonl`), new Date(at(10)), new Date(at(10)));
    // Claude V edits vault notes: one on the map, one new note that is not on it yet
    writeJsonl(path.join(claudeDir, `${V}.jsonl`), [
      claude.title('Notes'),
      claude.prompt('update notes', at(6), base),
      claude.call('toolu_v1', 'Edit', { file_path: path.join(vault, '03 - Projects', 'Act.md'), old_string: '# Act', new_string: '# Act!' }, at(5), base),
      claude.result('toolu_v1', 'ok', at(5) + 100, base, { tur: { filePath: path.join(vault, '03 - Projects', 'Act.md'), oldString: '# Act', newString: '# Act!', structuredPatch: [] } }),
      claude.call('toolu_v2', 'Write', { file_path: path.join(vault, '03 - Projects', 'New.md'), content: '# New\n' }, at(4), base),
      claude.result('toolu_v2', 'ok', at(4) + 100, base, { tur: { type: 'create', filePath: path.join(vault, '03 - Projects', 'New.md'), content: '# New\n', structuredPatch: [] } }),
    ]);
    // Claude D: its transcript will disappear
    writeJsonl(path.join(claudeDir, `${D}.jsonl`), [claude.title('Gone soon'), claude.prompt('hello', at(3), repo), claude.call('toolu_d1', 'Read', { file_path: f('src/b.ts') }, at(3) + 10, repo)]);
    // Codex C works in the linked worktree
    writeJsonl(path.join(dirs.codexSessions, '2026', '10', '07', `rollout-2026-10-07T10-00-00-${C}.jsonl`), [
      codex.meta(C, wt, at(9)),
      codex.context(wt, at(9)),
      codex.started('turn-c1', at(9)),
      codex.command('exec-c1', 'npm run lint', wt, 0, at(8), { thread: C, turn: 'turn-c1' }),
      codex.applyPatch('call_c2', '*** Begin Patch\n*** Update File: src/routes.ts\n@@\n-a\n+W\n*** End Patch', at(7)),
      codex.fileChange('call_c2', { [path.join(wt, 'src', 'routes.ts')]: { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+W' } }, 'completed', at(7) + 10, { turn: 'turn-c1' }),
      codex.complete('turn-c1', at(6)),
    ]);
    // the working tree: A's edit landed on disk; models.ts changed with no agent's record of it
    fs.writeFileSync(f('src/routes.ts'), 'A\n');
    fs.writeFileSync(f('src/models.ts'), 'M2\n');
    live.splice(0, live.length, { sessionId: A, status: 'busy', cwd: repo, name: 'Builder', kind: 'interactive', pid: 9101 });
    services();
  });

  it('collects every operation once, scoped to the project, with honest statuses', async () => {
    const f = await feed(`projectId=${P}&ns=${NS}&window=120`);
    const AK = `claude:${A}`;
    const CK = `codex:${C}`;
    expect(f.enabled).toBe(true);
    expect(new Set(f.events.map((e) => e.id)).size).toBe(f.events.length);
    expect(byCall(f, AK, 'toolu_a1')).toMatchObject({ category: 'read', status: 'succeeded', coverage: 'complete' });
    expect(byCall(f, AK, 'toolu_a2')).toMatchObject({ category: 'edit', status: 'succeeded', change: { applied: 'confirmed' } });
    expect(byCall(f, AK, 'toolu_a3')).toMatchObject({ category: 'edit', status: 'failed', change: { applied: 'failed' } });
    expect(byCall(f, AK, 'toolu_a7')).toMatchObject({ category: 'command', status: 'failed', exitCode: 1 });
    expect(byCall(f, AK, 'toolu_a8')).toMatchObject({ category: 'search', target: { matches: 3 } });
    expect(byCall(f, AK, 'toolu_a13')).toMatchObject({ category: 'command', status: 'requested' });
    expect(byCall(f, AK, 'toolu_a11')!.target.sensitive).toBe(true);
    // a sub-agent's work belongs to its session, marked as such
    expect(byCall(f, AK, 'toolu_s1')).toMatchObject({ sidechain: true, sessionKey: AK, source: { subagent: 'sub01abc' } });
    // the search's hits did not become reads
    expect(f.events.filter((e) => e.category === 'read' && e.target.path?.endsWith('app.ts'))).toHaveLength(0);
    // Codex in the linked worktree: same project (same repository), its own worktree
    const cc = f.events.find((e) => e.sessionKey === CK && e.category === 'edit')!;
    expect(cc).toMatchObject({ change: { applied: 'confirmed' }, target: { projectId: P, worktree: { kind: 'linked' } } });
    expect(f.events.find((e) => e.sessionKey === CK && e.category === 'command')).toMatchObject({ status: 'succeeded', operation: 'CommandExecution' });
    // scoping: another project's file is counted, not listed
    expect(JSON.stringify(f)).not.toContain('notes.txt');
    expect(f.outside).toBeGreaterThanOrEqual(1);
    // sanitized: the bearer token in a command never leaves
    expect(JSON.stringify(f)).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    expect(byCall(f, AK, 'toolu_a10')!.target.command).toContain('[redacted]');
  });

  it('separate worktrees with identical relative paths stay separate, and the map lights only exact nodes (requirements 5 and 7)', async () => {
    const f = await feed(`projectId=${P}&ns=${NS}&window=120`);
    const AK = `claude:${A}`;
    const main = byCall(f, AK, 'toolu_a1')!;
    const inWt = byCall(f, AK, 'toolu_a6')!;
    expect(main.target.rel).toBe('src/routes.ts');
    expect(inWt.target.rel).toBe('src/routes.ts');
    expect(main.target.worktree!.root).not.toBe(inWt.target.worktree!.root);
    expect(main.id).not.toBe(inWt.id);
    const routes = f.map!.marks.find((m) => m.nodeId === `${NS}:src_routes`)!;
    expect(routes).toMatchObject({ match: 'file', tone: 'edit-applied' });
    expect(routes.eventIds).toEqual(expect.arrayContaining([main.id, byCall(f, AK, 'toolu_a2')!.id]));
    expect(routes.eventIds).not.toContain(inWt.id);
    const codexEdit = f.events.find((e) => e.sessionKey === `codex:${C}` && e.category === 'edit')!;
    expect(routes.eventIds).not.toContain(codexEdit.id);
    // models.ts has no node of its own: the entities defined in it are lit, said so
    expect(f.map!.marks.find((m) => m.nodeId === `${NS}:src_models_user`)).toMatchObject({ match: 'entity', tone: 'read' });
    expect(f.map!.marks.find((m) => m.nodeId === `${NS}:src_app`)).toMatchObject({ tone: 'failed' });
    // never a nearby node: files the map lacks are listed with why
    const why = (id: string) => f.map!.unindexed.find((u) => u.eventId === id)?.reason;
    expect(why(byCall(f, AK, 'toolu_a5')!.id)).toBe('not-in-map');
    expect(why(inWt.id)).toBe('other-worktree');
    expect(why(codexEdit.id)).toBe('other-worktree');
    expect(why(byCall(f, AK, 'toolu_s1')!.id)).toBe('not-in-map');
    expect(f.map!.marks.some((m) => m.nodeId === `${NS}:src_routes_handler`)).toBe(false);
  });

  it('the vault map marks notes exactly, and a new note only its labelled area', async () => {
    const f = await feed(`projectId=${P}&ns=vault-links&window=120`);
    const VK = `claude:${V}`;
    const act = byCall(f, VK, 'toolu_v1')!;
    const mark = f.map!.marks.find((m) => m.eventIds.includes(act.id))!;
    expect(mark.nodeId).toBe('vault-links:03 - projects/act');
    const created = byCall(f, VK, 'toolu_v2')!;
    const group = f.map!.groups.find((g) => g.eventIds.includes(created.id))!;
    expect(group.label).toBe('03 - Projects');
    expect(group.why).toMatch(/not on the map yet/);
  });

  it('unattributed git changes remain unattributed; corroboration is labelled, not attribution (requirement 6)', async () => {
    const f = await feed(`projectId=${P}&window=120`);
    expect(f.unattributed.map((u) => u.rel)).toContain('src/models.ts');
    expect(f.unattributed.map((u) => u.rel)).not.toContain('src/routes.ts');
    // no agent event claims models.ts was changed
    expect(f.events.some((e) => e.category === 'edit' && e.target.rel === 'src/models.ts')).toBe(false);
    const AK = `claude:${A}`;
    expect(byCall(f, AK, 'toolu_a2')!.corroboration?.workingTree).toBe('changed');
    expect(byCall(f, AK, 'toolu_a3')!.corroboration?.workingTree).toBe('clean');
    const ev = (await evidence(byCall(f, AK, 'toolu_a2')!.id)).json as ActivityEvidence;
    expect(ev.workingTree?.state).toBe('changed');
    expect(ev.workingTree?.note).toMatch(/by anyone/);
    expect(ev.applied?.source).toMatch(/structuredPatch/);
    expect(ev.applied?.text).toContain('+A');
    expect(ev.proposed).toMatchObject({ format: 'replace' });
    expect(ev.proposed!.text).toContain('-a');
  });

  it('evidence opens at the exact record, withholds credentials, and refuses unknown ids', async () => {
    const f = await feed(`projectId=${P}&window=120`);
    const AK = `claude:${A}`;
    const read = byCall(f, AK, 'toolu_a1')!;
    const ev = (await evidence(read.id)).json as ActivityEvidence;
    expect(ev.open).toMatchObject({ key: AK, offset: read.source.offset, eventId: read.source.eventId, callId: 'toolu_a1' });
    expect(ev.result?.text).toMatch(/Returned 1 line/); // what came back, not the file's content
    // the conversation opens around that record and contains it
    const page = await call(app, 'GET', `/api/agents/claude/${A}/transcript?around=${read.source.offset}`);
    expect(page.status).toBe(200);
    expect(page.json.events.map((e: { id: string }) => e.id)).toContain(read.source.eventId);
    // a sub-agent's work opens where the parent launched it
    const sub = (await evidence(byCall(f, AK, 'toolu_s1')!.id)).json as ActivityEvidence;
    expect(sub.open.offset).toBe(byCall(f, AK, 'toolu_a12')!.source.offset);
    expect(sub.open.note).toMatch(/sub-agent/);
    // a credentials-like file: nothing of it is shown
    const env = (await evidence(byCall(f, AK, 'toolu_a11')!.id)).json as ActivityEvidence;
    expect(env.withheld).toBeTruthy();
    expect(env.result).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain('SECRET=1');
    // a failed edit has no applied change
    const failed = (await evidence(byCall(f, AK, 'toolu_a3')!.id)).json as ActivityEvidence;
    expect(failed.applied).toBeUndefined();
    expect(failed.result?.isError).toBe(true);
    // Codex's change record is the applied change
    const cx = (await evidence(f.events.find((e) => e.sessionKey === `codex:${C}` && e.category === 'edit')!.id)).json as ActivityEvidence;
    expect(cx.applied?.source).toMatch(/FileChange/);
    expect(cx.applied?.text).toContain('+W');
    for (const bad of ['nope', `claude:${A}:../../etc/passwd`, `claude:${A}:toolu_unknown`, 'codex:zz:1']) expect((await evidence(bad)).status).toBe(404);
  });

  it('rejects malformed queries', async () => {
    expect((await call(app, 'GET', '/api/activity/feed?projectId=../x')).status).toBe(400);
    expect((await call(app, 'GET', '/api/activity/feed?projectId=proj_missing')).status).toBe(404);
    expect((await call(app, 'GET', '/api/activity/feed?session=claude:not-a-session')).status).toBe(400);
    expect((await call(app, 'GET', '/api/activity/feed?ns=..%2F..')).status).toBe(400);
  });

  it('an ended session with an open call is not called ended; a long command is not a stall', async () => {
    const f = await feed(`projectId=${P}&window=120`);
    const e = f.sessions.find((s) => s.key === `claude:${E}`)!;
    expect(e.state).toBe('unknown');
    expect(e.stateSource).toMatch(/still open/);
    expect(byCall(f, `claude:${E}`, 'toolu_e1')!.status).toBe('requested');
  });

  it('the same session and activity identities resolve across Command, Canvas, Projects and Agents (requirement 9)', async () => {
    const AK = `claude:${A}`;
    const f = await feed(`projectId=${P}&ns=${NS}&window=120`);
    const list = (await call(app, 'GET', '/api/agents')).json.agents as Array<{ key: string }>;
    expect(list.map((a) => a.key)).toContain(AK);
    const cv = (await call(app, 'GET', `/api/canvas?scope=${encodeURIComponent(`project:${P}`)}`)).json as CanvasView;
    const card = cv.agents.find((a) => a.key === AK)!;
    expect(card.activity?.state).toBe('active');
    expect(f.events.map((e) => e.id)).toContain(card.activity!.eventId);
    const pg = (await call(app, 'GET', `/api/projects/${P}/page`)).json as ProjectPage;
    expect(pg.live!.counts.edits).toBeGreaterThanOrEqual(3);
    for (const l of pg.live!.latest) expect(f.events.map((e) => e.id)).toContain(l.eventId);
    expect(pg.agents.map((a) => a.key)).toContain(AK);
    const ev = (await evidence(card.activity!.eventId!)).json as ActivityEvidence;
    expect(ev.open.key).toBe(AK);
    expect(f.sessions.find((s) => s.key === AK)).toMatchObject({ state: 'working', title: 'Builder' });
  });

  it('repeated polling and partial writes never duplicate events (requirement 4)', async () => {
    const before = await feed(`projectId=${P}&window=120&limit=500`);
    for (let i = 0; i < 4; i++) await activity.collect({ force: true });
    const after = await feed(`projectId=${P}&window=120&limit=500`);
    expect(after.events.map((e) => `${e.id}#${e.rev}`).sort()).toEqual(before.events.map((e) => `${e.id}#${e.rev}`).sort());
    // a record caught mid-write is not read until it is whole, and then once
    const file = path.join(claudeDir, `${A}.jsonl`);
    const rec = JSON.stringify(claude.call('toolu_a20', 'Read', { file_path: path.join(repo, 'src', 'b.ts') }, Date.now(), repo));
    fs.appendFileSync(file, rec.slice(0, 40));
    await activity.collect({ force: true });
    expect((await feed(`projectId=${P}&window=120&limit=500`)).events.some((e) => e.callId === 'toolu_a20')).toBe(false);
    fs.appendFileSync(file, `${rec.slice(40)}\n`);
    await activity.collect({ force: true });
    await activity.collect({ force: true });
    const done = await feed(`projectId=${P}&window=120&limit=500`);
    expect(done.events.filter((e) => e.callId === 'toolu_a20')).toHaveLength(1);
  });

  it('a missing transcript reads as unavailable, never quiet or idle (requirement 8)', async () => {
    await activity.collect({ force: true });
    fs.rmSync(path.join(claudeDir, `${D}.jsonl`));
    await activity.collect({ force: true });
    const card = activity.cardActivity(`claude:${D}`);
    // its last operation is still shown as observed; the source itself is unavailable
    expect(card.state).toBe('active');
    const f = await feed(`session=claude:${D}&window=120`);
    expect(f.sessions[0]!.coverage.transcript).toBe('unavailable');
    expect(f.sessions[0]!.state).not.toBe('idle');
  });

  it('a failed live source makes Claude states unknown, never idle (requirement 8)', async () => {
    liveOk = false;
    services();
    const f = await feed(`projectId=${P}&window=120`);
    const a = f.sessions.find((s) => s.key === `claude:${A}`)!;
    expect(a.state).toBe('unknown');
    expect(a.stateSource).toMatch(/unavailable/);
    expect(a.coverage.live).toBe('unavailable');
    expect(f.coverage.liveFeed.claude).toBe('unavailable');
    expect(f.notes.join(' ')).toMatch(/unknown, not idle/);
    liveOk = true;
    services();
  });

  it('observing never starts, resumes, forks, relays, queues or sends anything (requirement 10)', async () => {
    await feed(`projectId=${P}&ns=${NS}&window=120`);
    await call(app, 'GET', `/api/canvas?scope=all`);
    await call(app, 'GET', `/api/projects/${P}/page`);
    expect(providerCalls()).toEqual([]);
    expect(ctx.providers.runner.running()).toEqual([]);
  });
});

describe('live activity: restart, retention and gaps', () => {
  it('a restart reads on from its cursors without duplicating, and retention never resurrects history (requirement 13)', async () => {
    resetPathMemos();
    const { config } = testConfig();
    const dirs = { claudeProjects: path.join(config.dataDir, '..', 'cp'), codexSessions: path.join(config.dataDir, '..', 'cs') };
    fs.mkdirSync(dirs.codexSessions, { recursive: true });
    const proj = path.join(config.dataDir, '..', 'p');
    fs.mkdirSync(proj, { recursive: true });
    const id = sid(77);
    const file = path.join(dirs.claudeProjects, 'C--p', `${id}.jsonl`);
    const t0 = Date.now() - 30 * 60_000;
    const recs = [claude.prompt('go', t0, proj), claude.call('toolu_r1', 'Read', { file_path: path.join(proj, 'x.ts') }, t0 + 1000, proj), claude.result('toolu_r1', 'x', t0 + 2000, proj, { tur: { type: 'text', file: { filePath: path.join(proj, 'x.ts'), numLines: 1 } } })];
    writeJsonl(file, recs);
    let clock = Date.now();
    const make = () => {
      const ctx = createContext(config, { seedReal: false, activityBackground: false });
      const agents = new AgentService({ config, store: ctx.store, providers: ctx.providers }, dirs, async () => []);
      return new ActivityService({ config, store: ctx.store, agents, graphs: ctx.graphs, providers: ctx.providers }, { dirs, clock: () => clock });
    };
    const s1 = make();
    await s1.collect({ force: true });
    const first = await s1.feed({ windowMin: 120, limit: 500 });
    const ids = first.events.map((e) => `${e.id}#${e.rev}`).sort();
    expect(ids.length).toBeGreaterThan(0);
    await s1.stop();
    // more is written while Agentic OS is closed; it restarts 30 minutes later
    writeJsonl(file, [claude.call('toolu_r2', 'Bash', { command: 'git status' }, t0 + 5000, proj), claude.result('toolu_r2', 'clean', t0 + 6000, proj, { tur: { stdout: 'clean', stderr: '', interrupted: false } })], true);
    clock += 30 * 60_000;
    const s2 = make();
    await s2.collect({ force: true });
    await s2.collect({ force: true });
    const second = await s2.feed({ windowMin: 240, limit: 500 });
    const ids2 = second.events.map((e) => e.id);
    expect(new Set(ids2).size).toBe(ids2.length);
    for (const i of first.events) expect(ids2).toContain(i.id);
    expect(second.events.find((e) => e.callId === 'toolu_r2')).toMatchObject({ status: 'succeeded', late: true });
    // the time it was closed is a gap, not quiet
    expect(second.gaps).toHaveLength(1);
    expect(Date.parse(second.gaps[0]!.to) - Date.parse(second.gaps[0]!.from)).toBeGreaterThanOrEqual(29 * 60_000);
    // the log holds one live line per event after compaction
    s2['log'].compact((s2 as any).events.values());
    const logged = fs.readFileSync(path.join(config.dataDir, 'activity', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id);
    expect(new Set(logged).size).toBe(logged.length);
    await s2.stop();
    // a day later everything has aged out; the transcript is then rewritten with the same old records
    clock += 25 * 3600_000;
    const s3 = make();
    await s3.collect({ force: true });
    expect((await s3.feed({ windowMin: 1440, limit: 500 })).events).toHaveLength(0);
    fs.rmSync(file);
    writeJsonl(file, recs);
    // written "now" on the moved clock, so it is listed and read again: its old records still stay out
    fs.utimesSync(file, new Date(clock), new Date(clock));
    await s3.collect({ force: true });
    expect((await s3.feed({ windowMin: 1440, limit: 500 })).events).toHaveLength(0);
    expect(s3.stats().sources).toBeGreaterThan(0);
    await s3.stop();
  });

  it('the window is bounded by retention: 7 days only with 168 h kept, never beyond it, 24 h by default (2026-11-03)', async () => {
    const { config } = testConfig();
    const ctx = createContext(config, { seedReal: false, activityBackground: false });
    for (const d of ['cpw', 'csw']) fs.mkdirSync(path.join(config.dataDir, '..', d), { recursive: true });
    const make = (retentionHours?: number) => new ActivityService({ config, store: ctx.store, agents: ctx.agents, graphs: ctx.graphs, providers: ctx.providers }, { ...(retentionHours !== undefined ? { retentionHours } : {}), dirs: { claudeProjects: path.join(config.dataDir, '..', 'cpw'), codexSessions: path.join(config.dataDir, '..', 'csw') } });
    expect(WINDOW_CHOICES).toContain(10080);
    const week = make(168), f = await week.feed({ windowMin: 10080 });
    expect(f.window.minutes).toBe(10080);
    expect(f.coverage.retentionHours).toBe(168);
    expect((await week.feed({ windowMin: 99_999 })).window.minutes).toBe(10080);
    const over = make(500);
    expect(over.retentionHours).toBe(168);
    const day = make(), d = await day.feed({ windowMin: 10080 });
    expect(d.coverage.retentionHours).toBe(24);
    expect(d.window.minutes).toBe(1440);
    await Promise.all([week.stop(), over.stop(), day.stop()]);
  });

  it('turned off, it collects nothing and says so', async () => {
    const { config } = testConfig();
    const ctx = createContext(config, { seedReal: false, activityBackground: false });
    const off = new ActivityService({ config, store: ctx.store, agents: ctx.agents, graphs: ctx.graphs, providers: ctx.providers }, { enabled: false });
    const f = await off.feed({});
    expect(f.enabled).toBe(false);
    expect(f.disabledReason).toMatch(/turned off/);
    expect(f.coverage.collector).toBe('disabled');
    expect(off.cardActivity(`claude:${sid(9)}`)).toMatchObject({ state: 'unavailable', line: 'Live Activity is off' });
  });

  it('replacing a transcript re-reads its end without repeating what was seen', async () => {
    resetPathMemos();
    const { config } = testConfig();
    const dirs = { claudeProjects: path.join(config.dataDir, '..', 'cp2'), codexSessions: path.join(config.dataDir, '..', 'cs2') };
    fs.mkdirSync(dirs.codexSessions, { recursive: true });
    const proj = path.join(config.dataDir, '..', 'p2');
    fs.mkdirSync(proj, { recursive: true });
    const id = sid(78);
    const file = path.join(dirs.claudeProjects, 'C--p2', `${id}.jsonl`);
    const t0 = Date.now() - 5 * 60_000;
    const recs = [claude.call('toolu_x1', 'Read', { file_path: path.join(proj, 'a.ts') }, t0, proj), claude.result('toolu_x1', 'a', t0 + 1, proj, { tur: { type: 'text', file: { filePath: path.join(proj, 'a.ts'), numLines: 1 } } })];
    writeJsonl(file, recs);
    const ctx = createContext(config, { seedReal: false, activityBackground: false });
    const agents = new AgentService({ config, store: ctx.store, providers: ctx.providers }, dirs, async () => []);
    const s = new ActivityService({ config, store: ctx.store, agents, graphs: ctx.graphs, providers: ctx.providers }, { dirs });
    await s.collect({ force: true });
    // replaced by a shorter file that repeats the first record and adds one
    fs.rmSync(file);
    writeJsonl(file, [recs[0]!, claude.call('toolu_x2', 'Read', { file_path: path.join(proj, 'b.ts') }, t0 + 5, proj)]);
    await s.collect({ force: true });
    const f = await s.feed({ windowMin: 60, limit: 50 });
    expect(f.events.filter((e) => e.callId === 'toolu_x1')).toHaveLength(1);
    expect(f.events.find((e) => e.callId === 'toolu_x1')!.status).toBe('succeeded');
    expect(f.events.filter((e) => e.callId === 'toolu_x2')).toHaveLength(1);
    await s.stop();
  });
});

describe('live activity: structured events from turns Lattice Aspect runs', () => {
  const FAKE_CLAUDE = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('9.9.9 (Fake Claude)'); process.exit(0); }
if (argv[0] === 'agents') { console.log('[]'); process.exit(0); }
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const id = crypto.randomUUID();
  const dir = path.join(process.env.AGENTIC_OS_CLAUDE_PROJECTS, 'C--tap');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  const now = () => new Date().toISOString();
  const call = { type: 'assistant', message: { role: 'assistant', model: 'fake', content: [{ type: 'tool_use', id: 'toolu_tap1', name: 'Read', input: { file_path: path.join(process.cwd(), 'README.md') } }] } };
  const res = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_tap1', content: 'readme' }] }, toolUseResult: { type: 'text', file: { filePath: path.join(process.cwd(), 'README.md'), numLines: 1 } } };
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: id }));
  console.log(JSON.stringify(Object.assign({ session_id: id }, call)));
  console.log(JSON.stringify(Object.assign({ session_id: id }, res)));
  fs.appendFileSync(file, JSON.stringify(Object.assign({ timestamp: now(), cwd: process.cwd() }, { type: 'user', message: { role: 'user', content: input } })) + '\n');
  fs.appendFileSync(file, JSON.stringify(Object.assign({ timestamp: now(), cwd: process.cwd() }, call)) + '\n');
  fs.appendFileSync(file, JSON.stringify(Object.assign({ timestamp: now(), cwd: process.cwd() }, res)) + '\n');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'read it', session_id: id, total_cost_usd: 0.001 }));
});
`;
  const FAKE_CODEX = String.raw`
const argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('codex-cli 9.9.9'); process.exit(0); }
${FAKE_DAEMON}
if (argv[0] === 'app-server' && argv[1] === 'proxy') { fakeDaemon(); return; }
console.error('unsupported'); process.exit(2);
`;

  it('the stream and the daemon merge with the transcript into one event each', async () => {
    resetPathMemos();
    const base = tmpDir('aos-activity-tap-');
    const dirs = { claudeProjects: path.join(base, 'cp'), codexSessions: path.join(base, 'codex', 'sessions'), claudeApp: path.join(base, 'app'), claudeSessions: path.join(base, 'sessions') };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    process.env.AGENTIC_OS_CLAUDE_PROJECTS = dirs.claudeProjects;
    process.env.AGENTIC_OS_CODEX_SESSIONS = dirs.codexSessions;
    const made = testApp();
    const ctx = made.ctx;
    const bin = path.join(base, 'bin');
    ctx.config.providers.claudeBinary = fakeShim(bin, 'claude', FAKE_CLAUDE);
    ctx.config.providers.codexBinary = fakeShim(bin, 'codex', FAKE_CODEX);
    const proj = path.join(base, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'README.md'), 'readme\n');
    ctx.store.mutate((s) => s.projects.push({ id: 'proj_tap', name: 'Tap', kind: 'code', description: '', rootPath: proj, tags: [], archived: false, createdAt: 'x', updatedAt: 'x' }));
    const agents = new AgentService({ config: ctx.config, store: ctx.store, providers: ctx.providers }, dirs, async () => []);
    const activity = new ActivityService({ config: ctx.config, store: ctx.store, agents, graphs: ctx.graphs, providers: ctx.providers }, { dirs });
    const settle = (id: string) => waitFor(() => {
      const t = agents.getTurn(id);
      return t && t.state !== 'running' ? t : undefined;
    });
    const ct = await settle((await agents.startNew({ provider: 'claude', projectId: 'proj_tap', text: 'read the readme', permission: 'read-only' })).id);
    expect(ct.state).toBe('done');
    // the stream reached Live Activity before the transcript was read
    const streamed = await activity.feed({ session: `claude:${ct.sessionId}`, windowMin: 60 });
    const s1 = streamed.events.filter((e) => e.callId === 'toolu_tap1');
    expect(s1).toHaveLength(1);
    await activity.collect({ force: true });
    const merged = (await activity.feed({ session: `claude:${ct.sessionId}`, windowMin: 60 })).events.filter((e) => e.callId === 'toolu_tap1');
    expect(merged).toHaveLength(1);
    expect(merged[0]!.source).toMatchObject({ kind: 'transcript', alsoSeen: ['stream'] });
    expect(merged[0]!.status).toBe('succeeded');

    const xt = await settle((await agents.startNew({ provider: 'codex', projectId: 'proj_tap', text: 'RUNCMD now', permission: 'read-only' })).id);
    expect(xt.state).toBe('done');
    await activity.collect({ force: true });
    const cmds = (await activity.feed({ session: `codex:${xt.sessionId}`, windowMin: 60 })).events.filter((e) => e.category === 'command');
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({ status: 'succeeded', source: { kind: 'transcript' } });
    expect(cmds[0]!.source.alsoSeen).toContain('daemon');
    expect(canonicalPath(cmds[0]!.target.cwd!)).toBe(canonicalPath(proj));
  });
});
