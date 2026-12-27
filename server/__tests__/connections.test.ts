import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CAUTIOUS, connectionApplies, powerWords, readScope, scopeWords, validateManifest, EVERYONE, type ConnectionManifest } from '../../shared/connections.js';
import { ConnectionsRegistry } from '../connections/registry.js';
import { PAGE_ONLY } from '../app.js';
import { call, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';

/** Connections (upgrade plan 4b.1, 2026-11-10): the manifest, its cautious defaults, the registry and its record, the decision. */
const ORIGIN = 'http://127.0.0.1:4871';
const declared = (over: Record<string, unknown> = {}) => ({ schema: 1, id: 'source:rss:example', kind: 'source', name: 'Example feed', description: 'Headlines\nfrom one feed.', version: '1.2.0', origin: { type: 'built-in' }, needs: { connectors: ['rss'] }, may: { reads: 'nothing', scripts: false, network: true, acts: [] }, ...over });
const manifest = (over: Record<string, unknown> = {}): ConnectionManifest => validateManifest(declared(over)).manifest!;

describe('the manifest', () => {
  it('reads every declared field, keeps the description to one line, and assumes nothing that was declared', () => {
    const { manifest: m, problems } = validateManifest(declared());
    expect(problems).toEqual([]);
    expect(m).toEqual({ schema: 1, id: 'source:rss:example', kind: 'source', name: 'Example feed', description: 'Headlines from one feed.', version: '1.2.0', origin: { type: 'built-in' }, needs: { runtimes: [], tools: [], connectors: ['rss'] }, may: { reads: 'nothing', vaultAreas: [], scripts: false, network: true, acts: [] }, assumed: [] });
    expect(powerWords(m!)).toEqual(['Reads nothing of yours', 'Runs no scripts', 'Uses the network', 'Can\'t send, write or start anything']);
    expect(validateManifest(declared({ may: { reads: { vault: ['03 - Projects', '04 - Decisions'] }, scripts: true, network: false, acts: ['write'] } })).manifest!.may).toEqual({ reads: 'vault', vaultAreas: ['03 - Projects', '04 - Decisions'], scripts: true, network: false, acts: ['write'] });
  });

  it('reads a missing or unknown power the most cautious way and says it was assumed', () => {
    const m = validateManifest(declared({ may: undefined })).manifest!;
    expect(m.may).toEqual(CAUTIOUS);
    expect(m.assumed).toEqual(['reads', 'scripts', 'network', 'acts']);
    expect(powerWords(m).every((w) => w.endsWith('(not declared, so assumed)'))).toBe(true);
    const partly = validateManifest(declared({ may: { reads: 'everything', scripts: 'no', network: false, acts: ['write', 'delete'] } })).manifest!;
    expect(partly.may).toEqual({ ...CAUTIOUS, network: false });
    expect(partly.assumed).toEqual(['reads', 'scripts', 'acts']);
    expect(validateManifest(declared({ version: undefined, description: undefined })).manifest).toMatchObject({ version: 'unversioned', description: '' });
  });

  it('refuses what is not a manifest, with the reasons', () => {
    expect(validateManifest(null).problems).toEqual(['A manifest must be a set of fields.']);
    expect(validateManifest(declared({ schema: 2 })).problems).toEqual(['It was made for a newer Lattice Aspect (schema 2); this one reads schema 1.']);
    const bad = validateManifest(declared({ schema: undefined, id: 'has spaces', kind: 'plugin', name: '', origin: { type: 'ftp' } }));
    expect(bad.manifest).toBeUndefined();
    expect(bad.problems).toHaveLength(5);
  });

  it('reads a scope from a request and says it in words', () => {
    expect(readScope({ everyone: false, projects: ['p1', 'p1', 'bad id!'], teams: [], agents: ['a1'] })).toEqual({ everyone: false, projects: ['p1'], teams: [], agents: ['a1'] });
    expect(readScope({ projects: [] })).toBeUndefined();
    expect(scopeWords({ on: false, scope: EVERYONE })).toBe('Off');
    expect(scopeWords({ on: true, scope: EVERYONE })).toBe('On for everyone');
    expect(scopeWords({ on: true, scope: { everyone: false, projects: ['p1'], teams: ['t1'], agents: [] } }, (k, id) => `${k}-${id}`)).toBe('On for project project-p1, team team-t1');
  });
});

describe('the registry and the decision', () => {
  it('keeps each change in its record, survives a restart, and decides by agent, team and project', () => {
    const dir = tmpDir(), reg = new ConnectionsRegistry(dir);
    reg.add(manifest(), 'Robin');
    reg.add(manifest({ id: 'skill:claude:user:writer', kind: 'skill', name: 'Writer' }), 'Robin', { on: true, scope: { everyone: false, agents: ['agent-1'], teams: ['team-1'], projects: ['proj-1'] } });
    expect(() => reg.add(manifest(), 'Robin')).toThrow(/already known/);
    expect(reg.for({ agentId: 'agent-2', projectId: 'proj-2' })).toEqual([]);
    expect(reg.for({ agentId: 'agent-1' })).toEqual(['skill:claude:user:writer']);
    expect(reg.for({ teamId: 'team-1' })).toEqual(['skill:claude:user:writer']);
    expect(reg.for({ projectId: 'proj-1' })).toEqual(['skill:claude:user:writer']);
    reg.setOn('source:rss:example', true, 'Robin');
    expect(reg.for({})).toEqual(['source:rss:example']);
    reg.setScope('skill:claude:user:writer', EVERYONE, 'Robin');
    reg.setOn('skill:claude:user:writer', false, 'Robin');
    // a connection found on disk with no record applies as the tool has it; one with a record follows its record
    expect(reg.for({}, ['skill:claude:user:writer', 'skill:claude:user:other'])).toEqual(['source:rss:example', 'skill:claude:user:other']);
    expect(connectionApplies({ on: true, scope: { everyone: false, agents: [], teams: [], projects: [] } }, { agentId: 'x' })).toBe(false);

    const again = new ConnectionsRegistry(dir);
    expect(again.get('source:rss:example')).toMatchObject({ on: true, onBy: 'Robin', onSince: expect.any(String) });
    expect(again.changes().map((c) => c.change)).toEqual(['off', 'scope', 'on', 'added', 'added']);
    expect(again.changes()[0]).toMatchObject({ by: 'Robin', id: 'skill:claude:user:writer', name: 'Writer', summary: 'Writer turned off.' });
    again.remove('source:rss:example', 'Robin');
    expect(new ConnectionsRegistry(dir).changes()[0]).toMatchObject({ change: 'removed', id: 'source:rss:example' });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'connections.json'), 'utf8')).records).toHaveLength(1);
  });
});

describe('the routes', () => {
  it('reading is free; turning one on or off and changing who it is on for need the page key, the app\'s own origin and this start\'s approval token', async () => {
    const h = testApp({ ownerName: 'Robin' }), page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    h.ctx.connections.add(manifest(), 'Robin');
    const read = await call(h.app, 'GET', '/api/connections');
    expect(read.status).toBe(200);
    // the news reader's feeds (4b.4) are rows of their own; this one is a plain record
    expect(read.json.rows.filter((r: { id: string }) => !r.id.startsWith('source:feed:'))).toEqual([expect.objectContaining({ id: 'source:rss:example', on: false, recorded: true })]);
    expect(read.json.choices).toEqual({ projects: expect.any(Array), teams: [], agents: [] });

    const body = { id: 'source:rss:example', on: true };
    const noKey = await call(h.app, 'POST', '/api/connections/on', body, { ...page, ...NO_PAGE_KEY });
    expect([noKey.status, noKey.json.error]).toEqual([403, PAGE_ONLY]);
    expect((await call(h.app, 'POST', '/api/connections/on', body)).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/connections/on', body, { origin: ORIGIN, 'x-agentic-os-approval': 'from-an-earlier-start' })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/connections/on', body, { origin: 'http://evil.example', 'x-agentic-os-approval': page['x-agentic-os-approval'] })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/connections/scope', { id: body.id, scope: EVERYONE }, { ...page, ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/connections/scope', { id: body.id, scope: EVERYONE })).status).toBe(403);
    expect(h.ctx.connections.get(body.id)!.on).toBe(false);
    expect(h.ctx.connections.changes().map((c) => c.change)).toEqual(['added']);

    const on = await call(h.app, 'POST', '/api/connections/on', body, page);
    expect(on.status).toBe(200);
    expect(on.json).toMatchObject({ on: true, onBy: 'Robin (in Lattice Aspect on this PC)' });
    const scoped = await call(h.app, 'POST', '/api/connections/scope', { id: body.id, scope: { everyone: false, projects: ['proj-1'] } }, page);
    expect(scoped.status).toBe(200);
    expect(h.ctx.connections.for({ projectId: 'proj-1' })).toEqual([body.id]);
    expect(h.ctx.connections.for({ projectId: 'proj-2' })).toEqual([]);
    expect((await call(h.app, 'POST', '/api/connections/scope', { id: body.id, scope: { projects: [] } }, page)).status).toBe(400);
    expect((await call(h.app, 'POST', '/api/connections/on', { id: 'nothing:here', on: true }, page)).status).toBe(404);
    expect((await call(h.app, 'POST', '/api/connections/on', { ...body, extra: 1 }, page)).status).toBe(400);
    expect(h.ctx.connections.changes().map((c) => c.change)).toEqual(['scope', 'on', 'added']);
  });
});
