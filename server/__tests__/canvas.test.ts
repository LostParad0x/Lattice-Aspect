import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { call, createApp, fakeShim, testApp, tmpDir } from './helpers.js';
import { cliId } from './app-fixture.js';
import { threadId } from './codex-fixture.js';
import { AgentService, type ClaudeLiveSession } from '../agents/service.js';
import { OrchestrationService } from '../orchestration/service.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { CanvasService } from '../canvas/service.js';
import { ProjectService } from '../projects/service.js';
import { CanvasStore } from '../canvas/store.js';
import { CARD, seedPositions, sizeOf } from '../canvas/seed.js';
import type { AppContext } from '../app.js';
import type { CanvasView, ScopeLayout } from '../../shared/canvas.js';

/**
 * The Canvas against stand-in CLIs that only record that they were called: reading the canvas, saving layouts and
 * making relationships must never start, resume, fork or message a session, and never change the outbox.
 */

const FAKE_CLI = String.raw`
const fs = require('fs');
fs.appendFileSync(process.env.CANVAS_CLI_LOG, JSON.stringify(process.argv.slice(2)) + '\n');
if (process.argv[2] === '--version') console.log('9.9.9 (stand-in)');
process.exit(0);
`;

const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

describe('canvas: read model, layout and relationships', () => {
  let ctx: AppContext;
  let app: ReturnType<typeof createApp>;
  let agents: AgentService;
  let orch: OrchestrationService;
  let canvas: CanvasService;
  let base = '';
  let projectDir = '';
  let otherDir = '';
  let cliLog = '';
  let dirs: { claudeProjects: string; codexSessions: string; claudeApp: string; claudeSessions: string };
  const live: ClaudeLiveSession[] = [];
  const P = 'proj_canvas';
  const Q = 'proj_canvas_other';
  const A = cliId(701); // Claude, live, in P
  const B = cliId(702); // Claude, recent, in P
  const C = threadId(703); // Codex, recent, in Q
  const OLD = cliId(704); // Claude, a month old, in P
  const TWIN = cliId(705); // a different session with the title a missing one had
  const GONE = cliId(706); // never existed on this machine

  const services = (opts: { enabled?: boolean } = {}) => {
    agents = new AgentService({ config: ctx.config, store: ctx.store, providers: ctx.providers }, dirs, async () => live);
    orch = new OrchestrationService({ config: ctx.config, store: ctx.store, agents, providers: ctx.providers }, { codexSessions: dirs.codexSessions, ...(opts.enabled === false ? { enabled: false } : {}) });
    orch.start();
    canvas = new CanvasService({ config: ctx.config, store: ctx.store, agents, orchestration: orch });
    const projects = new ProjectService({ config: ctx.config, store: ctx.store, vault: ctx.vault, providers: ctx.providers, agents, graphs: ctx.graphs }, { discoverVault: false });
    app = createApp({ ...ctx, agents, orchestration: orch, canvas, projects });
  };
  /** What a page sends back: the layout's own fields, not its revision or scope. */
  const input = (l: ScopeLayout, nodes = l.nodes) => ({ nodes, ...(l.viewport ? { viewport: l.viewport } : {}), ...(l.locked ? { locked: true } : {}), ...(l.snap ? { snap: true } : {}), ...(l.deskWidth ? { deskWidth: l.deskWidth } : {}) });
  const view = async (scope = 'all') => {
    const r = await call(app, 'GET', `/api/canvas?scope=${encodeURIComponent(scope)}`);
    expect(r.status).toBe(200);
    return r.json as CanvasView;
  };
  /** Anything a stand-in CLI was asked to do beyond reporting its version or listing live sessions. */
  const providerCalls = () => lines(cliLog).filter((argv: string[]) => argv[0] !== '--version' && argv[0] !== 'agents');
  const node = (provider: string, id: string) => `agent:${provider}:${id}`;

  const writeClaude = (id: string, cwd: string, title: string, ageMs = 60_000) => {
    const dir = path.join(dirs.claudeProjects, 'C--canvas');
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date(Date.now() - ageMs).toISOString();
    const recs = [
      { type: 'custom-title', customTitle: title },
      { type: 'user', cwd, entrypoint: 'cli', timestamp: at, message: { role: 'user', content: title } },
      { type: 'assistant', cwd, timestamp: at, message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Working on it.' }] } },
    ];
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(file, t, t);
  };
  const writeCodex = (id: string, cwd: string, ask: string) => {
    const dir = path.join(dirs.codexSessions, '2026', '10', '04');
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const recs = [
      { timestamp: at, type: 'session_meta', payload: { id, cwd, originator: 'codex_cli_rs', thread_source: 'user' } },
      { timestamp: at, type: 'turn_context', payload: { cwd, model: 'gpt-6-astra', effort: 'high', sandbox_policy: { type: 'read-only' }, approval_policy: 'on-request' } },
      { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: ask }] } },
      { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } },
      { timestamp: at, type: 'event_msg', payload: { type: 'task_complete' } },
    ];
    fs.writeFileSync(path.join(dir, `rollout-2026-10-04T09-00-00-${id}.jsonl`), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };

  beforeAll(() => {
    base = tmpDir('aos-canvas-');
    dirs = { claudeProjects: path.join(base, 'claude-projects'), codexSessions: path.join(base, 'codex', 'sessions'), claudeApp: path.join(base, 'claude-app'), claudeSessions: path.join(base, 'claude-sessions') };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    process.env.AGENTIC_OS_CLAUDE_PROJECTS = dirs.claudeProjects;
    process.env.AGENTIC_OS_CODEX_SESSIONS = dirs.codexSessions;
    process.env.AGENTIC_OS_CLAUDE_APP_SESSIONS = dirs.claudeApp;
    process.env.AGENTIC_OS_CLAUDE_SESSIONS = dirs.claudeSessions;
    cliLog = path.join(base, 'cli.jsonl');
    process.env.CANVAS_CLI_LOG = cliLog;
    projectDir = path.join(base, 'project');
    otherDir = path.join(base, 'other');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    const made = testApp();
    ctx = made.ctx;
    const bin = path.join(base, 'bin');
    ctx.config.providers.claudeBinary = fakeShim(bin, 'claude', FAKE_CLI);
    ctx.config.providers.codexBinary = fakeShim(bin, 'codex', FAKE_CLI);
    ctx.store.mutate((s) => {
      s.projects.push({ id: P, name: 'Canvas', kind: 'code', description: '', rootPath: projectDir, tags: [], archived: false, createdAt: 'x', updatedAt: 'x' });
      s.projects.push({ id: Q, name: 'Other', kind: 'code', description: '', rootPath: otherDir, tags: [], archived: false, createdAt: 'x', updatedAt: 'x' });
    });
    writeClaude(A, projectDir, 'Builder');
    writeClaude(B, projectDir, 'Reviewer');
    writeCodex(C, otherDir, 'Port the parser');
    writeClaude(OLD, projectDir, 'Last month', 30 * 24 * 60 * 60 * 1000);
    writeClaude(TWIN, projectDir, 'Old reviewer', 20 * 24 * 60 * 60 * 1000);
    live.splice(0, live.length, { sessionId: A, status: 'idle', cwd: projectDir, name: 'Builder', kind: 'interactive', pid: 7101 });
    services();
  });

  it('shows the relevant sessions with their observed projects, and reading it starts nothing', async () => {
    const v = await view();
    const ids = v.agents.map((a) => a.nodeId);
    expect(ids).toEqual(expect.arrayContaining([node('claude', A), node('claude', B), node('codex', C)]));
    expect(ids).not.toContain(node('claude', OLD));
    const a = v.agents.find((x) => x.key === `claude:${A}`)!;
    expect(a).toMatchObject({ state: 'idle', primaryProjectId: P, memberships: [{ projectId: P, basis: 'observed' }], attention: 0 });
    expect(v.projects.map((p) => p.id).sort()).toEqual([P, Q]);
    expect(v.edges).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'membership', source: node('claude', A), target: `project:${P}`, basis: 'observed' })]));
    // every shown card has a first place, none on top of another
    for (const id of [...ids, `project:${P}`, `project:${Q}`, 'attention']) expect(v.seeds[id]).toBeDefined();
    const rects = Object.entries(v.seeds).map(([id, p]) => ({ ...p, ...sizeOf(id) }));
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const r = rects[i]!;
      const s = rects[j]!;
      expect(r.x < s.x + s.w && s.x < r.x + r.w && r.y < s.y + s.h && s.y < r.y + r.h).toBe(false);
    }
    expect(v.layout.rev).toBe(0);
    expect(v.orchestration.enabled).toBe(true);
    expect(providerCalls()).toEqual([]);
    expect(ctx.providers.runner.running()).toEqual([]);
  });

  it('saves layouts per scope with revisions, refuses a stale save, and keeps everything across a restart and polls', async () => {
    const v = await view();
    const nodes = Object.fromEntries(Object.entries(v.seeds).map(([id, p]) => [id, { ...p, ...(id.startsWith('agent:') ? { label: v.agents.find((a) => a.nodeId === id)?.title } : {}) }]));
    const r1 = await call(app, 'PUT', '/api/canvas/layout', { scope: 'all', baseRev: 0, layout: { nodes, viewport: { x: 10, y: 20, zoom: 0.8 }, deskWidth: 520 } });
    expect(r1.status).toBe(200);
    expect(r1.json.rev).toBe(1);
    // a window that loaded revision 0 cannot overwrite revision 1; it gets the current layout back
    const stale = await call(app, 'PUT', '/api/canvas/layout', { scope: 'all', baseRev: 0, layout: { nodes: {} } });
    expect(stale.status).toBe(409);
    expect(stale.json.current.rev).toBe(1);
    expect(Object.keys(stale.json.current.nodes).length).toBe(Object.keys(nodes).length);
    // project scopes have their own layout
    expect((await view(`project:${P}`)).layout.rev).toBe(0);
    // move one card
    const moved = { ...nodes, [node('claude', A)]: { x: 4321, y: -1234, label: 'Builder' } };
    const r2 = await call(app, 'PUT', '/api/canvas/layout', { scope: 'all', baseRev: 1, layout: { nodes: moved, viewport: { x: 10, y: 20, zoom: 0.8 }, deskWidth: 520, locked: true } });
    expect(r2.json.rev).toBe(2);
    // restart: the same layout, and polls never move a saved card or reseed it
    services();
    const after = await view();
    expect(after.layout).toMatchObject({ rev: 2, viewport: { x: 10, y: 20, zoom: 0.8 }, deskWidth: 520, locked: true });
    expect(after.layout.nodes[node('claude', A)]).toMatchObject({ x: 4321, y: -1234 });
    expect(after.seeds[node('claude', A)]).toBeUndefined();
    const again = await view();
    expect(again.layout.nodes).toEqual(after.layout.nodes);
    // presentation only: no transcript text, states or addresses in the file
    const file = fs.readFileSync(path.join(ctx.config.dataDir, 'canvas', 'state.json'), 'utf8');
    expect(file).not.toMatch(/Working on it|"state"|messagingSocketPath|pipe|approval/);
  });

  it('refuses layouts beyond the limits, unknown card ids and bad viewports', async () => {
    const cur = (await view(`project:${Q}`)).layout.rev;
    const many = Object.fromEntries(Array.from({ length: 601 }, (_, i) => [`agent:claude:${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, { x: i, y: i }]));
    for (const layout of [{ nodes: many }, { nodes: { 'agent:claude:../../etc': { x: 0, y: 0 } } }, { nodes: {}, viewport: { x: 0, y: 0, zoom: 9 } }, { nodes: {}, deskWidth: 50 }, { nodes: { attention: { x: 1e9, y: 0 } } }]) {
      const r = await call(app, 'PUT', '/api/canvas/layout', { scope: `project:${Q}`, baseRev: cur, layout });
      expect(r.status).toBe(400);
    }
    expect((await call(app, 'PUT', '/api/canvas/layout', { scope: 'project:nope', baseRev: 0, layout: { nodes: {} } })).status).toBe(404);
    expect((await call(app, 'GET', '/api/canvas?scope=..%2Fx')).status).toBe(400);
    expect((await view(`project:${Q}`)).layout.rev).toBe(cur);
    // every runtime's card is a card id (2026-11-06: a Gemini, Grok, Cursor or Local card used to make the layout unsaveable)
    const every = Object.fromEntries(['claude', 'codex', 'antigravity', 'grok', 'cursor', 'opencode', 'local'].map((p, i) => [`agent:${p}:${String(i).padStart(32, 'a')}`, { x: i, y: i }]));
    expect((await call(app, 'PUT', '/api/canvas/layout', { scope: `project:${Q}`, baseRev: cur, layout: { nodes: every } })).status).toBe(200);
  });

  it('shows a layout written by a newer build without changing it, and recovers from an unreadable file', () => {
    const dir = tmpDir('aos-canvas-store-');
    const file = path.join(dir, 'canvas', 'state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const newer = JSON.stringify({ schemaVersion: 2, scopes: { all: { scope: 'all', rev: 7, nodes: { attention: { x: 1, y: 2 } } } }, updatedAt: 'x' });
    fs.writeFileSync(file, newer);
    const ro = new CanvasStore(dir);
    expect(ro.readOnly).toBe(true);
    expect(ro.get('all').rev).toBe(7);
    expect(() => ro.save('all', 7, { nodes: {} })).toThrow(/newer Lattice Aspect/);
    expect(fs.readFileSync(file, 'utf8')).toBe(newer);
    // unreadable: the backup is loaded and the bad file set aside, never deleted
    fs.writeFileSync(file, '{ not json');
    fs.writeFileSync(`${file}.bak`, JSON.stringify({ schemaVersion: 1, scopes: { all: { scope: 'all', rev: 3, nodes: {} } }, updatedAt: 'x' }));
    const rec = new CanvasStore(dir);
    expect(rec.readOnly).toBe(false);
    expect(rec.get('all').rev).toBe(3);
    expect(rec.recovery.join(' ')).toMatch(/backup/);
    expect(fs.readdirSync(path.dirname(file)).some((f) => f.startsWith('state.json.unreadable-'))).toBe(true);
  });

  it('migrates a schema 1 outbox through schema 7 with a copy of the old file, and leaves a newer one alone', () => {
    const dir = tmpDir('aos-orch-mig-');
    const file = path.join(dir, 'orchestration', 'state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const v1 = { schemaVersion: 1, bootCount: 3, dispatches: [], roles: [{ projectId: 'p', role: 'reviewer', sessionKey: `claude:${A}`, setAt: 'x' }], attentionMarks: {}, usage: {}, updatedAt: 'x' };
    fs.writeFileSync(file, JSON.stringify(v1));
    const s = new OrchestrationStore(dir);
    expect(s.state).toMatchObject({ schemaVersion: 7, bootCount: 3, associations: [], links: [], relationsRev: 0, roles: v1.roles, managed: { version: 1, sessions: [], actions: [], requests: [], events: [], nextSeq: 1 } });
    expect(JSON.parse(fs.readFileSync(`${file}.v1.bak`, 'utf8')).schemaVersion).toBe(1);
    s.save();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).schemaVersion).toBe(7);
    fs.writeFileSync(file, JSON.stringify({ ...v1, schemaVersion: 8 }));
    const newer = new OrchestrationStore(dir);
    expect(newer.readOnly).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).schemaVersion).toBe(8);
  });

  it('associates a session with another project without changing its folder, access or handoff project', async () => {
    let rev = orch.relationships().relationsRev;
    const r = await call(app, 'POST', '/api/canvas/associations', { projectId: Q, sessionKey: `claude:${B}`, role: 'reviewer', knownRev: rev });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ created: true, association: { projectId: Q, sessionKey: `claude:${B}`, role: 'reviewer' } });
    const id = r.json.association.id as string;
    rev = r.json.relationsRev;
    // the same one twice is one
    const twice = await call(app, 'POST', '/api/canvas/associations', { projectId: Q, sessionKey: `claude:${B}`, role: 'reviewer', knownRev: 0 });
    expect(twice.json).toMatchObject({ created: false, association: { id } });
    // one resolver: Agents, Projects and Canvas agree, and the observed project is unchanged
    const listed = (await call(app, 'GET', '/api/agents')).json.agents.find((a: any) => a.key === `claude:${B}`);
    expect(listed).toMatchObject({ projectId: P, cwd: projectDir, memberships: [{ projectId: P, basis: 'observed' }, { projectId: Q, basis: 'manual', role: 'reviewer', associationId: id }] });
    expect((await call(app, 'GET', `/api/projects/${Q}/page`)).json.agents.map((a: any) => a.key)).toContain(`claude:${B}`);
    expect((await call(app, 'GET', `/api/projects/${P}/page`)).json.agents.map((a: any) => a.key)).toContain(`claude:${B}`);
    const vq = await view(`project:${Q}`);
    expect(vq.edges).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'membership', source: node('claude', B), target: `project:${Q}`, basis: 'manual', role: 'reviewer', associationId: id })]));
    const all = await view();
    expect(all.agents.filter((a) => a.key === `claude:${B}`)).toHaveLength(1);
    expect(all.edges.filter((e) => e.type === 'membership' && e.source === node('claude', B)).map((e) => e.target).sort()).toEqual([`project:${P}`, `project:${Q}`]);
    // a handoff to it still belongs to its own project: the association authorizes nothing
    const prep = await call(app, 'POST', '/api/orchestration/dispatches', { idempotencyKey: 'canvas-cross-0001', kind: 'nudge', projectId: Q, target: { provider: 'claude', sessionId: B }, route: 'continue', text: 'hello' });
    expect(prep.status).toBe(400);
    expect(prep.json.error).toMatch(/different project/);
    // a role change from a stale window is refused; from a current one it applies
    const role = await call(app, 'POST', '/api/canvas/associations', { projectId: Q, sessionKey: `claude:${B}`, role: 'builder', knownRev: rev });
    expect(role.json.association.role).toBe('builder');
    const staleRole = await call(app, 'POST', '/api/canvas/associations', { projectId: Q, sessionKey: `claude:${B}`, role: null, knownRev: rev });
    expect(staleRole.status).toBe(409);
    rev = role.json.relationsRev;
    // removal leaves a tombstone: a window from before it cannot bring it back
    expect((await call(app, 'POST', `/api/canvas/associations/${id}/remove`, { knownRev: rev - 1 })).status).toBe(409);
    const gone = await call(app, 'POST', `/api/canvas/associations/${id}/remove`, { knownRev: rev });
    expect(gone.status).toBe(200);
    expect((await call(app, 'GET', '/api/agents')).json.agents.find((a: any) => a.key === `claude:${B}`).memberships).toEqual([{ projectId: P, basis: 'observed' }]);
    const resurrect = await call(app, 'POST', '/api/canvas/associations', { projectId: Q, sessionKey: `claude:${B}`, knownRev: rev });
    expect(resurrect.status).toBe(409);
    const fresh = await call(app, 'POST', '/api/canvas/associations', { projectId: Q, sessionKey: `claude:${B}`, knownRev: gone.json.relationsRev });
    expect(fresh.json.created).toBe(true);
    expect(fresh.json.association.id).not.toBe(id);
    // only real sessions
    expect((await call(app, 'POST', '/api/canvas/associations', { projectId: Q, sessionKey: `claude:${GONE}`, knownRev: 99 })).status).toBe(404);
    expect((await call(app, 'POST', '/api/canvas/associations', { projectId: 'nope', sessionKey: `claude:${B}`, knownRev: 99 })).status).toBe(404);
    expect(providerCalls()).toEqual([]);
  });

  it('saves collaboration links that send nothing; dispatch lines come only from the outbox', async () => {
    const before = orch.list({ includeArchive: true }).length;
    let rev = orch.relationships().relationsRev;
    const l1 = await call(app, 'POST', '/api/canvas/links', { projectId: P, sourceKey: `claude:${A}`, targetKey: `claude:${B}`, kind: 'review', knownRev: rev });
    expect(l1.status).toBe(200);
    expect(l1.json.created).toBe(true);
    const same = await call(app, 'POST', '/api/canvas/links', { projectId: P, sourceKey: `claude:${A}`, targetKey: `claude:${B}`, kind: 'review', knownRev: 0 });
    expect(same.json).toMatchObject({ created: false, link: { id: l1.json.link.id } });
    const back = await call(app, 'POST', '/api/canvas/links', { projectId: P, sourceKey: `claude:${B}`, targetKey: `claude:${A}`, kind: 'review', knownRev: l1.json.relationsRev });
    expect(back.json.created).toBe(true);
    rev = back.json.relationsRev;
    expect((await call(app, 'POST', '/api/canvas/links', { projectId: P, sourceKey: `claude:${A}`, targetKey: `claude:${A}`, kind: 'collaborate', knownRev: rev })).status).toBe(400);
    expect((await call(app, 'POST', '/api/canvas/links', { projectId: P, sourceKey: `claude:${A}`, targetKey: `claude:${GONE}`, kind: 'review', knownRev: rev })).status).toBe(404);
    expect((await call(app, 'POST', '/api/canvas/links', { projectId: P, sourceKey: `project:${P}`, targetKey: `claude:${A}`, kind: 'review', knownRev: rev })).status).toBe(400);
    // saving links sent nothing and changed nothing in the outbox
    expect(orch.list({ includeArchive: true }).length).toBe(before);
    expect(providerCalls()).toEqual([]);
    expect(ctx.providers.runner.running()).toEqual([]);

    const v = await view(`project:${P}`);
    const collab = v.edges.filter((e) => e.type === 'collaboration');
    expect(collab.map((e) => `${e.source}>${e.target}:${e.kind}`).sort()).toEqual([`${node('claude', A)}>${node('claude', B)}:review`, `${node('claude', B)}>${node('claude', A)}:review`]);
    expect(v.edges.some((e) => e.type === 'dispatch')).toBe(false);

    // a handoff prepared (not confirmed) is a dispatch line of its own, distinct from the saved link
    const prep = await call(app, 'POST', '/api/orchestration/dispatches', { idempotencyKey: 'canvas-handoff-0001', kind: 'handoff', projectId: P, source: { provider: 'claude', sessionId: A }, target: { provider: 'claude', sessionId: B }, route: 'continue', text: 'Please review the parser change.' });
    expect(prep.status).toBe(200);
    expect(prep.json.state).toBe('pending-approval');
    const v2 = await view(`project:${P}`);
    const d = v2.edges.find((e) => e.type === 'dispatch')!;
    expect(d).toMatchObject({ source: node('claude', A), target: node('claude', B), state: 'pending-approval', outcome: 'offered', count: 1, dispatchIds: [prep.json.id] });
    expect(v2.dispatches).toEqual([expect.objectContaining({ id: prep.json.id, canCancel: true, canApprove: true })]);
    expect(JSON.stringify(v2.dispatches)).not.toContain('Please review the parser change.');
    // removing the link leaves the handoff as it is
    const un = await call(app, 'POST', `/api/canvas/links/${l1.json.link.id}/remove`, { knownRev: rev });
    expect(un.status).toBe(200);
    expect(orch.view(prep.json.id).state).toBe('pending-approval');
    const v3 = await view(`project:${P}`);
    expect(v3.edges.filter((e) => e.type === 'collaboration')).toHaveLength(1);
    expect(v3.edges.find((e) => e.type === 'dispatch')?.state).toBe('pending-approval');
    // a stale window cannot bring the removed link back
    expect((await call(app, 'POST', '/api/canvas/links', { projectId: P, sourceKey: `claude:${A}`, targetKey: `claude:${B}`, kind: 'review', knownRev: rev })).status).toBe(409);
    // cancelling the handoff sends nothing and its line goes
    expect((await call(app, 'POST', `/api/orchestration/dispatches/${prep.json.id}/cancel`)).json.state).toBe('cancelled');
    expect((await view(`project:${P}`)).edges.some((e) => e.type === 'dispatch')).toBe(false);
    expect(providerCalls()).toEqual([]);
  });

  it('keeps a pinned card whose session is gone as a reference, never rebinding it by title, and finds older sessions read-only', async () => {
    const cur = await view();
    const nodes = { ...cur.layout.nodes, [node('claude', GONE)]: { x: -3000, y: -3000, pinned: true, label: 'Old reviewer' }, [node('claude', OLD)]: { x: -3000, y: -2600, pinned: true, label: 'Last month' } };
    const r = await call(app, 'PUT', '/api/canvas/layout', { scope: 'all', baseRev: cur.layout.rev, layout: input(cur.layout, nodes) });
    expect(r.status).toBe(200);
    const v = await view();
    const gone = v.agents.find((a) => a.nodeId === node('claude', GONE))!;
    expect(gone).toMatchObject({ key: `claude:${GONE}`, title: 'Old reviewer' });
    expect(gone.unavailable).toMatch(/Not found on this machine/);
    // the other session with that title is not substituted for it
    expect(v.agents.filter((a) => a.title === 'Old reviewer').map((a) => a.key)).toEqual([`claude:${GONE}`]);
    expect(v.agents.find((a) => a.nodeId === node('claude', OLD))).toMatchObject({ title: 'Last month', aged: true });
    expect(v.agents.find((a) => a.nodeId === node('claude', OLD))?.unavailable).toBeUndefined();
    // a full session id finds an older session to add
    const found = await call(app, 'GET', `/api/canvas/candidates?q=${TWIN}`);
    expect(found.json.candidates[0]).toMatchObject({ key: `claude:${TWIN}`, aged: true });
    expect(providerCalls()).toEqual([]);
  });

  it('removing a card from the canvas only hides it there', async () => {
    const cur = await view();
    const nodes = { ...cur.layout.nodes, [node('claude', A)]: { ...(cur.layout.nodes[node('claude', A)] ?? { x: 0, y: 0 }), hidden: true } };
    const pending = orch.list({}).map((d) => [d.id, d.state]);
    const r = await call(app, 'PUT', '/api/canvas/layout', { scope: 'all', baseRev: cur.layout.rev, layout: input(cur.layout, nodes) });
    expect(r.status).toBe(200);
    const v = await view();
    expect(v.agents.some((a) => a.key === `claude:${A}`)).toBe(false);
    // still on the project's own canvas, still in Agents, nothing stopped or cancelled
    expect((await view(`project:${P}`)).agents.some((a) => a.key === `claude:${A}`)).toBe(true);
    expect((await call(app, 'GET', '/api/agents')).json.agents.find((a: any) => a.key === `claude:${A}`).state).toBe('idle');
    expect(orch.list({}).map((d) => [d.id, d.state])).toEqual(pending);
    expect(providerCalls()).toEqual([]);
  });

  it('exports and imports a canvas as inert data, with backups first, and refuses a newer file', async () => {
    // self-contained: a link of its own, so the file has one whatever ran before
    await call(app, 'POST', '/api/canvas/links', { projectId: P, sourceKey: `claude:${B}`, targetKey: `claude:${A}`, kind: 'review', knownRev: orch.relationships().relationsRev });
    for (const scope of [`project:${P}`, `project:${Q}`]) {
      const vp = await view(scope);
      expect((await call(app, 'PUT', '/api/canvas/layout', { scope, baseRev: vp.layout.rev, layout: input(vp.layout, { ...vp.layout.nodes, ...vp.seeds }) })).status).toBe(200);
    }
    await call(app, 'POST', '/api/canvas/associations', { projectId: Q, sessionKey: `claude:${A}`, knownRev: orch.relationships().relationsRev });
    const exp = await call(app, 'GET', '/api/canvas/export');
    expect(exp.json).toMatchObject({ kind: 'agentic-os-canvas', schemaVersion: 1 });
    expect(exp.json.relationships.links.length).toBeGreaterThan(0);
    // into a fresh workspace with the same projects and sessions
    const other = testApp();
    other.ctx.config.providers.claudeBinary = ctx.config.providers.claudeBinary;
    other.ctx.config.providers.codexBinary = ctx.config.providers.codexBinary;
    other.ctx.store.mutate((s) => {
      s.projects.push(...ctx.store.state.projects.filter((p) => p.id === P));
    });
    const agents2 = new AgentService({ config: other.ctx.config, store: other.ctx.store, providers: other.ctx.providers }, dirs, async () => live);
    const orch2 = new OrchestrationService({ config: other.ctx.config, store: other.ctx.store, agents: agents2, providers: other.ctx.providers }, { codexSessions: dirs.codexSessions });
    orch2.start();
    orch2.store.save();
    const canvas2 = new CanvasService({ config: other.ctx.config, store: other.ctx.store, agents: agents2, orchestration: orch2 });
    const app2 = createApp({ ...other.ctx, agents: agents2, orchestration: orch2, canvas: canvas2 });
    const newer = await call(app2, 'POST', '/api/canvas/import', { ...exp.json, schemaVersion: 2 });
    expect(newer.status).toBe(400);
    expect(newer.json.error).toMatch(/newer Lattice Aspect/);
    expect((await call(app2, 'POST', '/api/canvas/import', { kind: 'something-else' })).status).toBe(400);
    const imp = await call(app2, 'POST', '/api/canvas/import', exp.json);
    expect(imp.status).toBe(200);
    expect(imp.json.scopes).toBeGreaterThan(0);
    expect(imp.json.links).toBeGreaterThan(0);
    // project Q does not exist there: its layout and relationships are skipped and listed
    expect(imp.json.skipped.join('\n')).toMatch(new RegExp(`project:${Q}|${Q}`));
    expect(imp.json.backups.some((b: string) => b.includes('pre-import'))).toBe(true);
    expect(fs.existsSync(imp.json.backups[0])).toBe(true);
    // nothing was started, sent or prepared
    expect(orch2.list({ includeArchive: true })).toEqual([]);
    expect(other.ctx.providers.runner.running()).toEqual([]);
    expect(providerCalls()).toEqual([]);
    const vp2 = (await call(app2, 'GET', `/api/canvas?scope=project:${P}`)).json as CanvasView;
    expect(vp2.layout.rev).toBe(1);
    expect(vp2.edges.some((e) => e.type === 'collaboration')).toBe(true);
  });

  it('takes an older page\'s saved view and keeps nothing of it (the previous interface was removed 2026-11-10)', async () => {
    expect((await call(app, 'PATCH', '/api/preferences', { mode: 'canvas' })).status).toBe(200);
    expect((await call(app, 'PATCH', '/api/preferences', { mode: 'orgchart', reducedMotion: 'on' })).status).toBe(200);
    expect(ctx.store.state.preferences).not.toHaveProperty('mode');
    expect(ctx.store.state.preferences.reducedMotion).toBe('on');
  });

  it('includes the canvas and its relationships in the workspace export', async () => {
    const exp = await call(app, 'GET', '/api/export');
    expect(exp.json.canvas).toMatchObject({ kind: 'agentic-os-canvas', schemaVersion: 1 });
    expect(Array.isArray(exp.json.orchestration.associations)).toBe(true);
    expect(exp.json.orchestration.schemaVersion).toBe(7);
  });

  it('still shows the canvas with orchestration turned off; relationships stay editable, handoffs explain', async () => {
    services({ enabled: false });
    const v = await view();
    expect(v.orchestration.enabled).toBe(false);
    expect(v.orchestration.disabledReason).toMatch(/turned off/);
    expect(v.agents.length).toBeGreaterThan(0);
    const r = await call(app, 'POST', '/api/canvas/links', { projectId: P, sourceKey: `claude:${B}`, targetKey: `claude:${A}`, kind: 'collaborate', knownRev: orch.relationships().relationsRev });
    expect(r.status).toBe(200);
    const prep = await call(app, 'POST', '/api/orchestration/dispatches', { idempotencyKey: 'canvas-off-0001', kind: 'handoff', projectId: P, source: { provider: 'claude', sessionId: A }, target: { provider: 'claude', sessionId: B }, route: 'continue', text: 'x' });
    expect(prep.status).toBe(503);
    services();
    expect(providerCalls()).toEqual([]);
  });

  it('places new cards deterministically beside their project, never over a saved card', () => {
    const input = { clusters: [{ project: 'project:a', agents: ['agent:claude:00000001', 'agent:claude:00000002', 'agent:claude:00000003'] }, { agents: ['agent:codex:00000004'] }], attention: true, saved: { 'agent:claude:00000002': { x: 120, y: -300 } } };
    const one = seedPositions(input);
    expect(seedPositions(input)).toEqual(one);
    expect(one['agent:claude:00000002']).toBeUndefined();
    const all = { ...one, 'agent:claude:00000002': { x: 120, y: -300 } };
    const rects = Object.entries(all).map(([id, p]) => ({ ...p, ...sizeOf(id) }));
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const r = rects[i]!;
      const s = rects[j]!;
      expect(r.x < s.x + s.w && s.x < r.x + r.w && r.y < s.y + s.h && s.y < r.y + r.h).toBe(false);
    }
    // a card added later takes a free cell near its project; the others keep their places
    const later = seedPositions({ ...input, clusters: [{ project: 'project:a', agents: [...input.clusters[0]!.agents, 'agent:claude:00000005'] }, input.clusters[1]!], saved: { ...input.saved, ...one } });
    expect(Object.keys(later)).toEqual(['agent:claude:00000005']);
    const p = later['agent:claude:00000005']!;
    const a = one['project:a']!;
    expect(Math.hypot(p.x - a.x, p.y - a.y)).toBeLessThan(CARD.w * 4);
  });

  it('projects a larger synthetic workspace within a bounded time', async () => {
    const big = testApp();
    const bigBase = tmpDir('aos-canvas-big-');
    const bigDirs = { claudeProjects: path.join(bigBase, 'claude-projects'), codexSessions: path.join(bigBase, 'codex', 'sessions'), claudeApp: path.join(bigBase, 'claude-app'), claudeSessions: path.join(bigBase, 'claude-sessions') };
    for (const d of Object.values(bigDirs)) fs.mkdirSync(d, { recursive: true });
    const roots: string[] = [];
    big.ctx.store.mutate((s) => {
      for (let p = 0; p < 12; p++) {
        const root = path.join(bigBase, `p${p}`);
        fs.mkdirSync(root, { recursive: true });
        roots.push(root);
        s.projects.push({ id: `proj_big_${p}`, name: `Big ${p}`, kind: 'code', description: '', rootPath: root, tags: [], archived: false, createdAt: 'x', updatedAt: 'x' });
      }
    });
    const dir = path.join(bigDirs.claudeProjects, 'C--big');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 120; i++) {
      const id = cliId(1000 + i);
      const at = new Date(Date.now() - i * 1000).toISOString();
      fs.writeFileSync(path.join(dir, `${id}.jsonl`), [{ type: 'custom-title', customTitle: `Agent ${i}` }, { type: 'user', cwd: roots[i % 12], entrypoint: 'cli', timestamp: at, message: { role: 'user', content: `task ${i}` } }].map((r) => JSON.stringify(r)).join('\n') + '\n');
    }
    const bigLive: ClaudeLiveSession[] = Array.from({ length: 40 }, (_, i) => ({ sessionId: cliId(1000 + i), status: i % 3 ? 'idle' : 'busy', cwd: roots[i % 12]!, name: `Agent ${i}`, kind: 'interactive', pid: 9000 + i }));
    const agents3 = new AgentService({ config: big.ctx.config, store: big.ctx.store, providers: big.ctx.providers }, bigDirs, async () => bigLive);
    const orch3 = new OrchestrationService({ config: big.ctx.config, store: big.ctx.store, agents: agents3, providers: big.ctx.providers }, { codexSessions: bigDirs.codexSessions });
    const canvas3 = new CanvasService({ config: big.ctx.config, store: big.ctx.store, agents: agents3, orchestration: orch3 });
    const t0 = performance.now();
    const first = await canvas3.view('all');
    const t1 = performance.now();
    await canvas3.view('all');
    const t2 = performance.now();
    console.log(`[canvas timing] 120 sessions, 12 projects: first view ${Math.round(t1 - t0)} ms, second ${Math.round(t2 - t1)} ms, ${first.agents.length} cards (${first.omitted ?? 0} more in Add agent), ${first.edges.length} lines`);
    expect(first.agents.length).toBe(48);
    expect(first.omitted).toBeGreaterThan(0);
    expect(t1 - t0).toBeLessThan(5000);
  });
});
