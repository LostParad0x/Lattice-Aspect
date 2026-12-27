import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Store, migrateWorkspace, CURRENT_SCHEMA_VERSION } from '../store.js';
import { tmpDir, testApp, call } from './helpers.js';

const project = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), kind: 'code', description: '', tags: [], archived: false, createdAt: 'x', updatedAt: 'x', ...extra });

/** A workspace file as the first build wrote it (schema 1), with the parts the redesign removed. */
const V1 = {
  schemaVersion: 1,
  seeded: ['project:agentic-os', 'graph:vault-links', 'sample:field-notes'],
  projects: [project('proj_real'), project('proj_sample', { sample: true })],
  workstreams: [{ id: 'ws1', projectId: 'proj_real', name: 'W' }],
  tasks: [{ id: 'task1', projectId: 'proj_real', title: 'Old task', status: 'todo' }],
  contextItems: [{ id: 'ctx1', taskId: 'task1', title: 'C', classification: 'reference' }],
  sessions: [
    { id: 's1', provider: 'claude', providerSessionId: 'aaaaaaaa-1', taskIds: ['task1'], source: 'managed', observation: { kind: 'recorded', observedAt: 'x' }, createdAt: 'x', updatedAt: 'x' },
    { id: 's2', provider: 'claude', taskIds: [], source: 'sample', observation: { kind: 'recorded', observedAt: 'x' }, createdAt: 'x', updatedAt: 'x' },
  ],
  verifications: [{ id: 'v1', taskId: 'task1' }],
  memoryProposals: [{ id: 'm1', targetNotePath: 'a.md', source: { origin: 'user', name: 'user', taskId: 'task1', checkpointId: 'cp1' } }],
  graphAnnotations: [{ id: 'g1' }],
  preferences: { panels: { leftRail: 20, reducedMotion: 'on' }, selectedProjectId: 'proj_real', selectedTaskId: 'task1', centerView: 'map', mode: 'workspace', graph: {}, showSample: true },
  updatedAt: '2026-10-01T00:00:00.000Z',
};

describe('store persistence', () => {
  it('persists edits across a restart (new Store instance on the same data dir)', () => {
    const dir = tmpDir();
    const a = new Store(dir);
    a.mutate((s) => s.projects.push(project('p1') as any));
    a.mutate((s) => (s.preferences.reducedMotion = 'on'));
    const b = new Store(dir);
    expect(b.state.projects.map((p) => p.id)).toEqual(['p1']);
    expect(b.state.preferences.reducedMotion).toBe('on');
  });

  it('migrates a first-build file: drops tasks, packets and the sample, keeps projects and backs the old file up', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(V1), 'utf8');
    fs.mkdirSync(path.join(dir, 'checkpoints'));
    fs.writeFileSync(path.join(dir, 'checkpoints', 'cp1.json'), '{}');
    const s = new Store(dir);
    expect(s.state.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(s.state.projects.map((p) => p.id)).toEqual(['proj_real']);
    expect(Object.keys(s.state).sort()).toEqual(['memoryProposals', 'preferences', 'projects', 'schemaVersion', 'seeded', 'sessions', 'summaries', 'updatedAt']);
    expect(s.state.sessions.map((r) => r.id)).toEqual(['s1']);
    expect(s.state.sessions[0]).not.toHaveProperty('taskIds');
    expect(s.state.memoryProposals[0]!.source).toEqual({ origin: 'user', name: 'user' });
    // the old saved view (mode) is dropped since the previous interface went (2026-11-10)
    expect(s.state.preferences).toEqual({ selectedProjectId: 'proj_real', reducedMotion: 'on' });
    expect(s.state.seeded).toEqual(['project:agentic-os']);
    // the old file is kept, and the old folders are left alone
    const backup = JSON.parse(fs.readFileSync(path.join(dir, 'workspace.json.v1.bak'), 'utf8'));
    expect(backup.tasks[0].title).toBe('Old task');
    expect(fs.existsSync(path.join(dir, 'checkpoints', 'cp1.json'))).toBe(true);
    // and the migration does not run again
    expect(new Store(dir).state.projects.map((p) => p.id)).toEqual(['proj_real']);
  });

  it('migrates a schema-less file and keeps a backup', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ projects: [project('old')] }), 'utf8');
    const s = new Store(dir);
    expect(s.state.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(s.state.projects[0]?.id).toBe('old');
    expect(s.state.summaries).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'workspace.json.v0.bak'))).toBe(true);
  });

  it('refuses a newer schema', () => {
    expect(() => migrateWorkspace({ schemaVersion: CURRENT_SCHEMA_VERSION + 1 })).toThrow(/newer/);
  });

  it('writes atomically (no temp files left behind) and appends events', () => {
    const dir = tmpDir();
    const s = new Store(dir);
    s.mutate((s) => (s.preferences.reducedMotion = 'on'));
    expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp-'))).toEqual([]);
    s.appendEvent({ type: 't', entityType: 'project', entityId: 'x', actor: { kind: 'user', name: 'u' }, summary: 'hello', at: '2026-10-01T10:00:00.000Z' });
    s.appendEvent({ type: 't', entityType: 'project', entityId: 'y', actor: { kind: 'user', name: 'u' }, summary: 'world', at: '2026-10-02T10:00:00.000Z' });
    expect(s.readEvents().map((e) => e.summary)).toEqual(['hello', 'world']);
    expect(s.readEvents({ since: '2026-10-02T00:00:00.000Z' }).map((e) => e.summary)).toEqual(['world']);
    // a torn trailing line must not break reads
    fs.appendFileSync(path.join(dir, 'events.jsonl'), '{"broken":', 'utf8');
    expect(s.readEvents().length).toBe(2);
  });
});

describe('reading the activity log', () => {
  it('reads only the end of a long log for pages, never cuts the file, and reads all of it for an export', () => {
    const dir = tmpDir();
    const s = new Store(dir);
    for (let i = 0; i < 200; i++) s.appendEvent({ type: 't', entityType: 'project', entityId: 'p', actor: { kind: 'system', name: 'x' }, summary: `event ${i} ${'x'.repeat(80)}` });
    const size = fs.statSync(s.eventsFile).size;
    const tail = s.readEvents({ limit: 1000, maxBytes: 2000 });
    expect(tail.length).toBeGreaterThan(5);
    expect(tail.length).toBeLessThan(200);
    expect(tail.at(-1)!.summary.startsWith('event 199 ')).toBe(true);
    // the window's first, cut line is skipped rather than misread
    expect(tail.every((e) => e.type === 't')).toBe(true);
    expect(fs.statSync(s.eventsFile).size).toBe(size);
    expect(s.exportBundle().events).toHaveLength(200);
  });
});

describe('export / import round trip', () => {
  it('exports a versioned bundle and re-imports it with a backup', async () => {
    const { app, ctx } = testApp();
    await call(app, 'POST', '/api/projects', { name: 'Kept', kind: 'code' });
    const before = await call(app, 'GET', '/api/export');
    expect(before.status).toBe(200);
    expect(before.json).toMatchObject({ schema: 'agentic-os.export', schemaVersion: 2 });
    expect(before.json.workspace.projects.length).toBe(1);
    // mutate, then import the old bundle: state returns to the exported snapshot
    await call(app, 'POST', '/api/projects', { name: 'Extra', kind: 'code' });
    expect(ctx.store.state.projects.length).toBe(2);
    const imp = await call(app, 'POST', '/api/import', before.json, { origin: `http://127.0.0.1:${ctx.config.port}`, 'x-agentic-os-approval': ctx.orchestration.approvalToken });
    expect(imp.status).toBe(200);
    expect(imp.json.backupDir).toMatch(/pre-import/);
    expect(ctx.store.state.projects.map((p) => p.name)).toEqual(['Kept']);
    expect(fs.existsSync(path.join(imp.json.backupDir, 'workspace.json'))).toBe(true);
  });

  it('imports a first-build bundle, dropping its tasks, checkpoints and packets', async () => {
    const { app, ctx } = testApp();
    const res = await call(app, 'POST', '/api/import', { schema: 'agentic-os.export', schemaVersion: 1, exportedAt: '2026-10-01T00:00:00.000Z', workspace: V1, checkpoints: [{ id: 'cp1', taskId: 'task1' }], handoffs: [{ id: 'h1', taskId: 'task1' }], events: [] }, { origin: `http://127.0.0.1:${ctx.config.port}`, 'x-agentic-os-approval': ctx.orchestration.approvalToken });
    expect(res.status).toBe(200);
    expect(ctx.store.state.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(ctx.store.state.projects.map((p) => p.id)).toEqual(['proj_real']);
    expect(ctx.store.state).not.toHaveProperty('tasks');
  });

  it('rejects an invalid bundle', async () => {
    const { app, ctx } = testApp();
    const res = await call(app, 'POST', '/api/import', { schema: 'nope' }, { origin: `http://127.0.0.1:${ctx.config.port}`, 'x-agentic-os-approval': ctx.orchestration.approvalToken });
    expect(res.status).toBe(400);
  });
});
