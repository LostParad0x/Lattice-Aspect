import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { childEnv } from '../providers/common.js';
import { SERVICE_SECRET_VARS, withoutServiceSecrets } from '../lib/service-secrets.js';
import { call, testApp } from './helpers.js';

/**
 * The unified platform's routes (2026-10-24) on a disposable app: Cursor, the shared tools and MCP readiness are read
 * models; the one POST runs a read-only tool for the page's person, with the caller built by the server.
 */

function withProject() {
  const t = testApp();
  const dir = path.join(t.root, 'proj');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Fixture\n');
  const now = new Date().toISOString();
  t.ctx.store.mutate((s) => s.projects.push({ id: 'proj_fixture', name: 'Fixture', kind: 'code', rootPath: dir, tags: [], archived: false, createdAt: now, updatedAt: now } as never));
  return t;
}

describe('platform routes', () => {
  it('lists the tool catalog: three read tools invocable, the rest described only', async () => {
    const { app } = testApp();
    const { status, json } = await call(app, 'GET', '/api/platform/tools');
    expect(status).toBe(200);
    const available = json.tools.filter((t: any) => t.availability.state === 'available');
    expect(available.map((t: any) => t.id).sort()).toEqual(['files.list', 'files.read', 'git.status']);
    expect(available.every((t: any) => t.permission === 'read' && t.approval === 'none' && t.audit === 'observation')).toBe(true);
    expect(json.tools.filter((t: any) => t.permission !== 'read').every((t: any) => t.availability.state !== 'available')).toBe(true);
    expect(json.permissionClasses.map((p: any) => p.id)).toEqual(['read', 'local-write', 'local-exec', 'remote-exec', 'provider-write', 'production', 'destructive']);
  });

  it('runs a read tool for the page and ignores any caller the request names', async () => {
    const { app, root } = withProject();
    const listed = await call(app, 'POST', '/api/platform/tools/files.list/invoke', { input: { projectId: 'proj_fixture' } });
    expect(listed.status).toBe(200);
    expect(listed.json).toMatchObject({ toolId: 'files.list', status: 'ok', trust: 'untrusted-data', audit: 'observation' });
    expect(listed.json.data.entries.map((e: any) => e.name).sort()).toEqual(['README.md', 'src']);
    // a write tool stays refused, whatever the body claims
    const write = await call(app, 'POST', '/api/platform/tools/files.write/invoke', { input: { projectId: 'proj_fixture', path: 'x.md', text: 'x' }, caller: { kind: 'user', id: 'x', granted: ['local-write'] } });
    expect(write.json.status).toBe('denied');
    const unknown = await call(app, 'POST', '/api/platform/tools/no.such.tool/invoke', { input: {} });
    expect({ ...unknown.json, toolId: undefined, startedAt: undefined, endedAt: undefined }).toEqual({ ...write.json, toolId: undefined, startedAt: undefined, endedAt: undefined });
    expect(fs.existsSync(path.join(root, 'proj', 'x.md'))).toBe(false);
  });

  it('refuses a tool call from another site', async () => {
    const { app } = withProject();
    const r = await call(app, 'POST', '/api/platform/tools/files.list/invoke', { input: { projectId: 'proj_fixture' } }, { Origin: 'https://example.invalid' });
    expect(r.status).toBe(403);
  });

  it('reports Cursor with cloud reads off unless the owner turns them on, and MCP readiness as not connected', async () => {
    const { app } = testApp();
    const cursor = await call(app, 'GET', '/api/platform/providers/cursor');
    expect(cursor.status).toBe(404);
    const mcp = await call(app, 'GET', '/api/platform/mcp-readiness');
    expect(mcp.json.remote.enabled).toBe(false);
    // Aura and Nova are the original owner's remote agents: listed only with "remoteAgents": true (2026-10-27).
    expect(mcp.json.agents).toEqual([]);
  });
});

describe('the crew in Connections follows "remoteAgents" (2026-10-31)', () => {
  const CALLSIGNS = /\b(?:aura|orion|nova|polaris|kepler|odyssey|nebula)\b/i;
  const reads = async (app: ReturnType<typeof testApp>['app']) => {
    const [mcp, tools] = await Promise.all(['mcp-readiness', 'tools'].map((p) => call(app, 'GET', `/api/platform/${p}`)));
    return { mcp: mcp!.json, tools: tools!.json };
  };

  it('sends another install no callsign, in the fields or the words around them', async () => {
    const { mcp, tools } = await reads(testApp().app);
    expect(mcp.agents).toEqual([]);
    for (const r of [mcp, tools]) expect(JSON.stringify(r)).not.toMatch(CALLSIGNS);
  });

  it('still names them on the owner\'s install', async () => {
    const { mcp } = await reads(testApp({ remoteAgents: true }).app);
    expect(mcp.agents.map((a: any) => a.callsign)).toEqual(['aura', 'nova']);
    expect(mcp.gateway.owner).toContain('Odyssey');
  });
});

describe('service-only keys never reach a program the service starts', () => {
  it('drops every spelling of them from child environments', () => {
    const before = { ...process.env };
    try {
      process.env.AGENTIC_OS_CURSOR_API_KEY = 'key_SYNTHETIC_DO_NOT_SEND';
      expect(childEnv().AGENTIC_OS_CURSOR_API_KEY).toBeUndefined();
      expect(JSON.stringify(childEnv())).not.toContain('key_SYNTHETIC_DO_NOT_SEND');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    }
    expect(withoutServiceSecrets({ agentic_os_cursor_api_key: 'x', PATH: 'p' })).toEqual({ PATH: 'p' });
    expect(SERVICE_SECRET_VARS).toContain('AGENTIC_OS_CURSOR_API_KEY');
  });
});
