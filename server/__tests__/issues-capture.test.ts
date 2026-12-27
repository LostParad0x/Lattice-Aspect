import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NO_PAGE_KEY, call } from './helpers.js';
import { issuesApp, key, owner, restartService } from './issues-fixture.js';
import { ModuleRegistry, SERVER_MODULES } from '../modules/index.js';
import { issuesModule } from '../issues/module.js';
import { mintCollector } from '../issues/collector.js';
import { ISSUES_SCHEMA_VERSION } from '../../shared/issues.js';

/**
 * Issues and Releases, capture and the record's guards (2026-11-19; docs/issues/notes/A1.md). Section 12 rows: quick capture
 * and retry; concurrent edits; forging (no route or payload makes an observed fact); module off; plus keys, aliases and the
 * store's file contract.
 */

describe('quick capture and retry', () => {
  it('a retried capture is one durable issue with its project and source; the same key with a different payload fails', async () => {
    const f = issuesApp();
    const body = { idempotencyKey: 'capture-retry-0001', projectId: 'aos', title: 'The voice drop-down does not open' };
    const first = await f.req('POST', '/api/issues', body);
    expect(first.status).toBe(201);
    expect(first.json.replayed).toBe(false);
    expect(first.json.detail).toMatchObject({ key: 'AOS-1', projectName: 'Agentic OS', registered: true, labels: [] });
    expect(first.json.detail.issue).toMatchObject({ projectId: 'aos', title: body.title, status: 'inbox', type: 'general', revision: 1, createdBy: { kind: 'owner', via: 'page' }, source: { channel: 'page' } });
    // the page timed out and sent it again: the first issue comes back, nothing new is made
    const retry = await f.req('POST', '/api/issues', body);
    expect(retry.status).toBe(201);
    expect(retry.json).toMatchObject({ replayed: true, detail: { key: 'AOS-1', issue: { id: first.json.detail.issue.id } } });
    expect((await f.req('GET', '/api/issues?projectId=aos')).json.total).toBe(1);
    const altered = await f.req('POST', '/api/issues', { ...body, title: 'Something else' });
    expect(altered.status).toBe(409);
    expect(altered.json.error).toMatch(/already used for a different request/);
    expect((await f.req('GET', '/api/issues?projectId=aos')).json.total).toBe(1);
    // the record is on disk: a restarted service reads the same single issue
    expect(restartService(f.h).list({ projectId: 'aos' }).items.map((i) => i.key)).toEqual(['AOS-1']);
  });

  it('only a title and a registered project are required, and numbers stay unique under concurrent captures', async () => {
    const f = issuesApp();
    expect((await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: '' })).status).toBe(400);
    expect((await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'nope', title: 'x' })).status).toBe(404);
    const made = await Promise.all(Array.from({ length: 20 }, (_, i) => f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: `Issue ${i}` })));
    expect(made.every((r) => r.status === 201)).toBe(true);
    const keys = made.map((r) => r.json.detail.key as string);
    expect(new Set(keys).size).toBe(20);
    expect(keys.map((k) => Number(k.split('-')[1])).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('keys: the prefix belongs to the issues store, a new prefix keeps the old keys resolving, and a project rename changes no reference', async () => {
    const f = issuesApp();
    const a = (await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'First' })).json.detail;
    const lod = (await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'lod', title: 'On another project' })).json.detail;
    expect([a.key, lod.key]).toEqual(['AOS-1', 'LOD-1']);
    const projects = (await f.req('GET', '/api/issues/projects')).json.projects;
    const meta = projects.find((p: { projectId: string }) => p.projectId === 'aos');
    expect((await f.req('POST', '/api/issues/projects/aos/settings', { expectedRevision: meta.revision, prefix: 'LOD' })).status).toBe(409);
    const changed = await f.req('POST', '/api/issues/projects/aos/settings', { expectedRevision: meta.revision, prefix: 'AGOS' });
    expect(changed.json.meta).toMatchObject({ prefix: 'AGOS', aliases: ['AOS'] });
    const byOld = await f.req('GET', '/api/issues/by-key/AOS-1');
    expect(byOld.json).toMatchObject({ key: 'AGOS-1', aliases: ['AOS-1'], issue: { id: a.issue.id, createdKey: 'AOS-1' } });
    const project = f.h.ctx.store.state.projects.find((p) => p.id === 'aos')!;
    project.name = 'Agentic OS (renamed)';
    expect((await f.req('GET', `/api/issues/aos/${a.issue.id}`)).json).toMatchObject({ key: 'AGOS-1', projectName: 'Agentic OS (renamed)' });
    expect((await f.req('GET', '/api/issues/by-key/AGOS-1')).json.issue.id).toBe(a.issue.id);
  });
});

describe('concurrent edits', () => {
  it('a stale edit gets a conflict carrying the current record, and nobody\'s change is lost silently', async () => {
    const f = issuesApp();
    const made = (await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'Edited twice' })).json.detail;
    const url = `/api/issues/aos/${made.issue.id}`;
    const one = await f.req('PATCH', url, { expectedRevision: 1, description: 'from the desktop window' });
    expect(one.status).toBe(200);
    expect(one.json.issue.revision).toBe(2);
    const two = await f.req('PATCH', url, { expectedRevision: 1, priority: 'high' });
    expect(two.status).toBe(409);
    expect(two.json.code).toBe('CONFLICT');
    expect(two.json.current.issue).toMatchObject({ revision: 2, description: 'from the desktop window', priority: 'none' });
    const again = await f.req('PATCH', url, { expectedRevision: 2, priority: 'high' });
    expect(again.json.issue).toMatchObject({ revision: 3, description: 'from the desktop window', priority: 'high' });
    const activity = (await f.req('GET', `${url}/activity`)).json.events.map((e: { op: string }) => e.op);
    expect(activity).toEqual(['issue.update', 'issue.update', 'issue.create']);
  });
});

describe('guards and forging', () => {
  it('every change holds the page key and this start\'s approval token; reads hold the page key', async () => {
    const f = issuesApp();
    const body = { idempotencyKey: key(), projectId: 'aos', title: 'Guarded' };
    expect((await call(f.h.app, 'POST', '/api/issues', body, { ...f.page, ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(f.h.app, 'POST', '/api/issues', body, { origin: f.page.origin, 'x-agentic-os-approval': 'stale' })).status).toBe(403);
    expect((await call(f.h.app, 'POST', '/api/issues', body, { origin: 'https://evil.example', 'x-agentic-os-approval': f.page['x-agentic-os-approval'] })).status).toBe(403);
    expect((await call(f.h.app, 'GET', '/api/issues', undefined, NO_PAGE_KEY)).status).toBe(403);
    expect((await f.req('POST', '/api/issues', body)).status).toBe(201);
  });

  it('no payload chooses its trust: actor and provenance fields are refused, and manual facts stay manual', async () => {
    const f = issuesApp();
    expect((await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'x', createdBy: { kind: 'collector' } })).status).toBe(400);
    const made = (await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'Forged checks' })).json.detail;
    const url = `/api/issues/aos/${made.issue.id}`;
    const report = await f.req('POST', `${url}/report`, { expectedRevision: 1, idempotencyKey: key(), source: { commit: 'a'.repeat(40), dirty: false }, checks: [{ command: 'npm test', result: 'all passed', passed: true }] });
    expect(report.status).toBe(200);
    // a verification with a provenance of its own choosing is not a valid request
    expect((await f.req('POST', `${url}/verifications`, { expectedRevision: report.json.detail.issue.revision, idempotencyKey: key(), method: 'npm run check', result: 'passed', provenance: 'observed-check' })).status).toBe(400);
    // the owner's "check" through the page is his acceptance, never an observed check
    const v = await f.req('POST', `${url}/verifications`, { expectedRevision: report.json.detail.issue.revision, idempotencyKey: key(), method: 'Tried it in the app', result: 'passed' });
    expect(v.json.verification).toMatchObject({ kind: 'acceptance', provenance: 'owner-accepted' });
    expect(v.json.detail.verification.applicable.some((r: { provenance: string }) => r.provenance === 'observed-check')).toBe(false);
    // an observation that claims to be the app's own, verified, is kept as manual and unverified
    const at = new Date().toISOString();
    const obs = await f.req('POST', '/api/issues/projects/aos/observations', { idempotencyKey: key(), observationId: 'obs-forged-1', instanceId: 'desktop-local', component: 'service', identity: { buildId: 'build-forged-0001', verified: true }, source: 'self', at });
    expect(obs.status).toBe(201);
    expect(obs.json.observation).toMatchObject({ source: 'manual', provenance: 'manual', identity: { verified: false } });
    const receipt = await f.req('POST', '/api/issues/projects/aos/receipts', { idempotencyKey: key(), receiptId: 'rcpt-forged-1', attemptId: 'install-1', stage: 'identity-confirmed', instance: { id: 'desktop-local', label: 'desktop-local' }, expectedBuildId: 'build-forged-0001', observed: { buildId: 'build-forged-0001' }, at });
    expect(receipt.json.receipt.provenance).toBe('manual');
    const runtime = (await f.req('GET', '/api/issues/projects/aos/runtime')).json;
    expect(runtime.instances[0]).toMatchObject({ instanceId: 'desktop-local', freshness: 'fresh', install: { outcome: 'in-progress' } });
    expect(runtime.instances[0].current).toBeUndefined();
    expect(runtime.instances[0].last.verified).toBe(false);
    // a manual build that names an integration and the matching file blobs still confirms nothing
    const build = await f.req('POST', '/api/issues/projects/aos/builds', { idempotencyKey: key(), buildId: 'manual-build-0001', builtAt: new Date(Date.now() + 1000).toISOString(), source: { commit: 'a'.repeat(40), dirty: false }, ancestry: [{ sha: 'a'.repeat(40), issueKeys: ['AOS-1'] }] });
    expect(build.json.build.provenance).toBe('manual');
    expect(build.json.build.membership.every((m: { certainty: string }) => m.certainty !== 'confirmed')).toBe(true);
  });

  it('no route reaches the restricted ingestion, and only a collector minted in the service ingests', () => {
    const f = issuesApp();
    const routes = new ModuleRegistry(undefined, SERVER_MODULES).owned(issuesModule, f.h.ctx).map((r) => r.path);
    expect(routes.length).toBeGreaterThan(30);
    expect(routes.filter((p) => /ingest|observed|collector|check/i.test(p))).toEqual([]);
    const svc = f.h.ctx.issues!;
    const handMade = { kind: 'collector' as const, id: 'release-controller', label: 'release controller', via: 'release-controller' as const };
    expect(() => svc.ingestObservedCheck({ checkId: 'check-forged-1', command: 'npm test', exitCode: 0, result: 'passed', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), source: { commit: 'a'.repeat(40), dirty: false }, collector: 'me' }, handMade)).toThrow(/Only a collector/);
    expect(() => svc.ingestBuild({ buildId: 'build-forged-0002', builtAt: new Date().toISOString(), projectId: 'aos', source: {}, components: [], artifacts: [], ancestry: [] }, owner)).toThrow(/Only a collector/);
    expect(() => svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'by a collector', description: '', type: 'general', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, mintCollector('release-controller'))).toThrow(/restricted ingestion/);
  });
});

describe('the module switched off', () => {
  it('its routes say MODULE_OFF, nothing of it is made or started, its data stays, and core health and tasks still work', async () => {
    const on = issuesApp();
    const made = (await on.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'Kept while off' })).json.detail;
    const issueFile = path.join(on.h.config.dataDir, 'issues', 'projects', 'aos', 'issues', `${made.issue.id}.json`);
    const before = fs.readFileSync(issueFile, 'utf8');

    const off = issuesApp({ modulesOff: ['issues'], dataDir: on.h.config.dataDir });
    expect(off.h.ctx.issues).toBeUndefined();
    for (const [method, url, body] of [['GET', '/api/issues'], ['POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'x' }], ['GET', `/api/issues/aos/${made.issue.id}`], ['GET', '/api/issues/projects/aos/builds']] as const) {
      const r = await off.req(method, url, body);
      expect(r.status, `${method} ${url}`).toBe(404);
      expect(r.json).toMatchObject({ code: 'MODULE_OFF', module: 'issues' });
    }
    expect(fs.readFileSync(issueFile, 'utf8')).toBe(before);
    expect((await off.req('GET', '/api/health')).status).toBe(200);
    // a fresh install with the module off makes no data/issues folder at all
    const fresh = issuesApp({ modulesOff: ['issues'] });
    expect(fs.existsSync(path.join(fresh.h.config.dataDir, 'issues'))).toBe(false);
    // team tasks are core and unaffected
    const s = fresh.h.ctx.agents.managed!.create({ provider: 'claude', projectId: 'aos', idempotencyKey: key(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
    const team = fresh.h.ctx.rooms.teams.create({ idempotencyKey: key(), name: 'Core team', objective: 'Work.', participants: [{ sessionId: s.id, handle: 'builder' }], projectId: 'aos' }).team.id;
    expect(fresh.h.ctx.rooms.teams.createTask(team, { key: key(), title: 'Still works' }).status).toBe('todo');
  });
});

describe('the store\'s files', () => {
  it('writes schema.json for the release controller, keeps unknown fields on rewrite, and rebuilds a missing or corrupt index', async () => {
    const f = issuesApp();
    const schema = JSON.parse(fs.readFileSync(path.join(f.h.config.dataDir, 'issues', 'schema.json'), 'utf8'));
    expect(schema).toMatchObject({ store: 'issues', version: ISSUES_SCHEMA_VERSION, minReader: 1, ignoredByOlder: true });
    const made = (await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'Kept fields' })).json.detail;
    const dir = path.join(f.h.config.dataDir, 'issues', 'projects', 'aos');
    const file = path.join(dir, 'issues', `${made.issue.id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), fromANewerBuild: { keep: true } }));
    const svc = restartService(f.h);
    svc.update('aos', made.issue.id, { expectedRevision: 1, title: 'Kept fields, renamed' }, owner);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ title: 'Kept fields, renamed', fromANewerBuild: { keep: true }, revision: 2 });
    fs.rmSync(path.join(dir, 'index.json'));
    expect(restartService(f.h).list({ projectId: 'aos' }).items.map((i) => i.title)).toEqual(['Kept fields, renamed']);
    fs.writeFileSync(path.join(dir, 'index.json'), '{ not json');
    expect(restartService(f.h).list({ projectId: 'aos', text: 'renamed' }).total).toBe(1);
    // a newer build's contract is never lowered, and one this build cannot read keeps the module off for the run
    fs.writeFileSync(path.join(f.h.config.dataDir, 'issues', 'schema.json'), JSON.stringify({ store: 'issues', version: 9, minReader: 9, ignoredByOlder: true }));
    expect(() => restartService(f.h)).toThrow(/newer Lattice Aspect/);
    expect(JSON.parse(fs.readFileSync(path.join(f.h.config.dataDir, 'issues', 'schema.json'), 'utf8')).version).toBe(9);
  });
});
