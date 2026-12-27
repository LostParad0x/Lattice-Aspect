import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { redactForProject } from '../../../../shared/collab/agents.js';
import { isStudioResultMessage, wakeLine } from '../../../../shared/collab/wake.js';
import { collaborationModule } from '../../module.js';
import { fixture, snapshot } from '../../projects/__tests__/standin.js';
import { WAKE_FILE, confinedToProject } from '../service.js';

/**
 * Room wake-ups' routes (list 2, 2026-11-23; docs/collab/WAKE.md) on disposable apps, the engine a stand-in through the
 * supervisor's seam (package 2E's; the agents' ops and project.submit answered by a wrapper on its child, as the agents'
 * route test does): the exact route list; the approval token and Origin on every change before its body; the module off;
 * the members switch refused for an agent that reaches beyond its folder, and for one kept inside it giving every member
 * the owner's grant (and taking back that grant when it goes off); the pause kept; the remote door (reading and pausing
 * only). And the pure parts: which permissions keep an agent inside the folder, how a Creative Studio result's message is
 * known, what a line in the room says, and what the room is never shown.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Choosing what may wake your agents, and resuming wake-ups, happen only in Lattice Aspect on the PC. Pausing works from here.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`;
const PERSON = `pid1_${'A'.repeat(43)}`;
const DEVICE = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';

function wakeRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => r.path.startsWith('/collab/projects/:id/wake'))
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP)}` }));
}

function answerOps(f: Awaited<ReturnType<typeof fixture>>, answer: (op: string, body: Record<string, unknown>) => unknown) {
  const child = f.world.current!;
  const asked: Array<{ op: string; body: Record<string, unknown> }> = [];
  const send = child.send.bind(child);
  child.send = (message: unknown, callback?: (error: Error | null) => void) => {
    const m = message as { kind?: string; id?: string; op?: string; body?: Record<string, unknown> };
    if (m?.kind !== 'request' || !(m.op?.startsWith('agents.') || m.op === 'project.submit')) return send(message, callback);
    callback?.(null);
    asked.push({ op: m.op, body: JSON.parse(JSON.stringify(m.body ?? {})) });
    const result = answer(m.op, m.body ?? {});
    queueMicrotask(() => child.emit('message', JSON.parse(JSON.stringify({ kind: 'reply', id: m.id, ok: true, result }))));
    return true;
  };
  return asked;
}

const rule = (localAgentId: string, label: string, runtime: string, membersGrant: string | null = null) => ({
  ref: { personId: PERSON, deviceId: DEVICE, localAgentId }, label, runtime, termsSet: true, paused: false, discussion: true, scopes: ['project'], membersGrant, personGrants: 0,
});

describe('room wake-ups\' routes: who may change anything', () => {
  it('lists exactly its routes; every change needs the approval token and the app\'s Origin before its body; reads never 403', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const routes = wakeRoutes(f.ctx);
    expect(routes.map((r) => `${r.method.toUpperCase()} ${r.path.replace('/collab/projects/:id', '')}`).sort()).toEqual(['GET /wake', 'POST /wake/agents', 'POST /wake/pause']);
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of routes.filter((x) => x.method !== 'get')) {
      const noOrigin = await call(f.app, 'POST', r.url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const noToken = await call(f.app, 'POST', r.url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const owner = await f.act('POST', r.url, { unexpected: true });
      expect([r.path, owner.status, owner.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    const got = await call(f.app, 'GET', routes.find((r) => r.method === 'get')!.url);
    expect(got.status).toBe(503);
    expect((await f.act('GET', '/api/collab/projects/sp_nope/wake')).status).toBe(400);
  });

  it('with the module off, every wake route answers 404 MODULE_OFF and nothing is made', { timeout: 30_000 }, async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = wakeRoutes(ctx);
    expect(routes.length).toBe(3);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });

  it('the members switch: refused for an agent that reaches beyond its folder; for one kept inside it, gives every member the grant and takes it back; the pause is kept', { timeout: 30_000 }, async () => {
    const f = await fixture();
    let grantGiven: string | null = null;
    const asked = answerOps(f, (op, body) => {
      if (op === 'agents.wake.rules') return { ok: true, agents: [rule('inside-1', 'Scout', 'claude', grantGiven), rule('wide-1', 'Wide', 'codex')] };
      if (op === 'project.submit') {
        const p = body.payload as { grantId: string };
        grantGiven = body.type === 'grant.set' ? p.grantId : null;
        return { ok: true, commandKey: `${DEVICE}/c${'5'.repeat(32)}`, durability: 'accepted', code: null };
      }
      return { ok: false, code: 'not-open', message: 'Not open.' };
    });
    const sessions = [
      { id: 'inside-1', key: 'k-inside', title: 'Scout', provider: 'claude', config: { model: 'm', policy: 'review', trustRuntime: false } },
      { id: 'wide-1', key: 'k-wide', title: 'Wide', provider: 'codex', config: { model: 'm', policy: 'review', trustRuntime: false } },
    ];
    const managed = f.ctx.agents.managed as unknown as { get: (id: string) => unknown };
    const realGet = managed.get;
    managed.get = (id: string) => { const s = sessions.find((x) => x.id === id); if (!s) throw new Error('Managed session not found.'); return s; };
    try {
      const view = await f.act('GET', `/api/collab/projects/${SP}/wake`);
      expect(view.status).toBe(200);
      expect(view.json.settings).toEqual({ members: [], studio: [], paused: false, grants: {} });
      expect(view.json.agents.map((a: { localAgentId: string; confined: boolean; wakers: string }) => [a.localAgentId, a.confined, a.wakers])).toEqual([
        ['inside-1', true, 'Woken by your messages that name it.'], ['wide-1', false, 'Woken by your messages that name it.'],
      ]);
      expect(view.json.limits).toMatchObject({ perProjectPerHour: 20, perSenderPerHour: 6, turns: 3 });
      // Wide runs Standard Local: refused, no grant asked for
      const wide = await f.act('POST', `/api/collab/projects/${SP}/wake/agents`, { localAgentId: 'wide-1', members: true });
      expect([wide.status, wide.json?.code]).toEqual([409, 'WIDER_ACCESS']);
      expect(asked.filter((a) => a.op === 'project.submit')).toEqual([]);
      // Scout is kept inside its folder: on gives every member the owner's grant to run it, in the scopes it is offered for
      const on = await f.act('POST', `/api/collab/projects/${SP}/wake/agents`, { localAgentId: 'inside-1', members: true });
      expect(on.status).toBe(200);
      const give = asked.find((a) => a.op === 'project.submit')!;
      expect(give.body).toMatchObject({ projectId: SP, type: 'grant.set', payload: { grantee: { kind: 'members' }, agents: ['inside-1'], actions: ['agent.run'], scopes: ['project'], duration: { kind: 'membership' }, expiresAt: null } });
      expect(on.json.settings).toMatchObject({ members: ['inside-1'], grants: { 'inside-1': grantGiven } });
      expect(on.json.agents.find((a: { localAgentId: string }) => a.localAgentId === 'inside-1').wakers).toBe('Woken by your messages that name it and members\' messages that name it.');
      // off takes back that grant
      const off = await f.act('POST', `/api/collab/projects/${SP}/wake/agents`, { localAgentId: 'inside-1', members: false });
      expect(off.json.settings).toMatchObject({ members: [], grants: {} });
      expect(asked.filter((a) => a.op === 'project.submit').map((a) => [a.body.type, (a.body.payload as { grantId: string }).grantId])).toEqual([['grant.set', give.body.payload && (give.body.payload as { grantId: string }).grantId], ['grant.revoke', (give.body.payload as { grantId: string }).grantId]]);
      // an agent that is not one of this PC's offered agents
      expect((await f.act('POST', `/api/collab/projects/${SP}/wake/agents`, { localAgentId: 'nobody', studio: true })).status).toBe(404);
      // the pause, kept in the service's own file
      const paused = await f.act('POST', `/api/collab/projects/${SP}/wake/pause`, { paused: true });
      expect([paused.status, paused.json.settings.paused, paused.json.agents[0].wakers]).toEqual([200, true, 'Nobody: wake-ups are paused in this project.']);
      await new Promise((r) => setTimeout(r, 50));
      const kept = JSON.parse(fs.readFileSync(path.join(f.config.dataDir, WAKE_FILE), 'utf8'));
      expect(kept).toMatchObject({ version: 1, projects: { [SP]: { paused: true, members: [] } } });
    } finally {
      managed.get = realGet;
    }
  });
});

describe('room wake-ups\' routes: the remote door', () => {
  it('a paired device reads and pauses; resuming and every agent switch are the PC\'s only', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const client = path.join(f.root, 'client-build');
    fs.mkdirSync(client, { recursive: true });
    fs.writeFileSync(path.join(client, 'index.html'), '<!doctype html><title>Lattice Aspect (stand-in build)</title>');
    const door = createRemoteApp(f.ctx, { clientDir: client });
    const served = { host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN };
    const viaServe = async (method: string, url: string, o: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) => {
      const headers: Record<string, string> = { ...served, ...(o.cookie ? { cookie: o.cookie } : {}), ...(method === 'GET' ? {} : { origin: DOOR_ORIGIN }), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers };
      const res = await door.request(`https://${HOST}${url}`, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
      const text = await res.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
      return { status: res.status, json };
    };
    expect((await f.act('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
    const p = (await viaServe('POST', '/api/remote/pair', { body: { name: 'iPad' } })).json;
    expect((await f.act('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const claim = await door.request(`https://${HOST}/api/remote/claim/${p.pairingId}`, { headers: { ...served, 'x-agentic-os-claim': p.claimSecret } });
    const cookie = claim.headers.get('set-cookie')!.split(';')[0]!;
    const token = { 'x-agentic-os-approval': f.ctx.orchestration.approvalToken };
    const unchanged = () => Object.fromEntries(Object.entries(snapshot(f.config.dataDir)).filter(([k]) => !k.startsWith('remote.json')));
    const before = unchanged();
    expect((await viaServe('GET', `/api/collab/projects/${SP}/wake`, { cookie })).status).not.toBe(403);
    const agents = await viaServe('POST', `/api/collab/projects/${SP}/wake/agents`, { cookie, body: { localAgentId: 'inside-1', members: true }, headers: token });
    expect([agents.status, agents.json?.error]).toEqual([403, DOOR_TEXT]);
    const resume = await viaServe('POST', `/api/collab/projects/${SP}/wake/pause`, { cookie, body: { paused: false }, headers: token });
    expect([resume.status, resume.json?.error]).toEqual([403, DOOR_TEXT]);
    expect((await viaServe('POST', `/api/collab/projects/${SP}/wake/pause`, { cookie, body: { paused: true } })).status).toBe(403);
    expect(unchanged()).toEqual(before);
    // pausing is let through the door: it holds even with the engine not running here, which is said
    const pause = await viaServe('POST', `/api/collab/projects/${SP}/wake/pause`, { cookie, body: { paused: true }, headers: token });
    expect([pause.status, pause.json?.settings?.paused]).toEqual([200, true]);
    expect(pause.json.problems[0]).toMatch(/^Wake-ups are paused in this project; your agents could not be listed just now/);
    expect(JSON.parse(fs.readFileSync(path.join(f.config.dataDir, WAKE_FILE), 'utf8')).projects[SP].paused).toBe(true);
  });
});

describe('room wake-ups: the pure parts', () => {
  it('only an agent kept inside its folder may be woken by a member: Project Restricted, no network, no locations, MCP servers or extra tools', () => {
    expect(confinedToProject('claude', { model: 'm', policy: 'review', trustRuntime: false })).toEqual({ ok: true });
    expect(confinedToProject('claude', { model: 'm', policy: 'review', trustRuntime: false, access: 'standard' })).toMatchObject({ ok: false });
    expect(confinedToProject('codex', { model: 'm', policy: 'review', trustRuntime: false })).toMatchObject({ ok: false, why: 'It runs in Standard Local, which reads beyond its folder.' });
    expect(confinedToProject('codex', { model: 'm', policy: 'review', trustRuntime: false, access: 'restricted' })).toEqual({ ok: true });
    expect(confinedToProject('grok', { model: 'm', policy: 'review', trustRuntime: false, access: 'restricted' })).toMatchObject({ ok: false });
    expect(confinedToProject('opencode', { model: 'm', policy: 'review', trustRuntime: false, access: 'restricted' })).toMatchObject({ ok: false });
    expect(confinedToProject('local', { model: 'm', policy: 'review', trustRuntime: false, localRuntime: 'hermes' })).toMatchObject({ ok: false });
    expect(confinedToProject('local', { model: 'm', policy: 'review', trustRuntime: false })).toEqual({ ok: true });
    expect(confinedToProject('claude', { model: 'm', policy: 'review', trustRuntime: false, network: 'ask' })).toMatchObject({ ok: false, why: 'Its network is not off.' });
    expect(confinedToProject('claude', { model: 'm', policy: 'review', trustRuntime: false, locations: [{ path: 'C:\\Users\\you\\notes', write: false }] })).toMatchObject({ ok: false });
    expect(confinedToProject('claude', { model: 'm', policy: 'review', trustRuntime: false, mcp: ['files'] })).toMatchObject({ ok: false });
    expect(confinedToProject('claude', { model: 'm', policy: 'review', trustRuntime: false, grants: ['subagents' as never] })).toMatchObject({ ok: false });
  });

  it('a Creative Studio result is known by its sentence; a line in the room names the agent and the reason, nothing of the PC', () => {
    expect(isStudioResultMessage('New picture ready: “a lighthouse” (Z-Image Turbo). It is in this project\'s artifacts as Creative Studio/lighthouse.png.')).toBe(true);
    expect(isStudioResultMessage('New video ready (Their flow (their own ComfyUI workflow), made by their agent “Orion”). It is in this project\'s artifacts as Creative Studio/clip-1.mp4.')).toBe(true);
    expect(isStudioResultMessage('New picture ready! Have a look at Creative Studio/x.png')).toBe(false);
    expect(isStudioResultMessage('A new picture is ready.')).toBe(false);
    expect(wakeLine('Scout', 'refused', 'members-off')).toBe('Not woken: Scout, because messages from other members do not wake it in this project; its owner chooses that in Wake-ups.');
    expect(wakeLine('Scout', 'capped', 'sender-cap')).toMatch(/^Not woken this time: Scout, because messages from this person woke agents 6 times/);
    expect(wakeLine('Scout', 'refused', 'no-grant', 'The requester is not a member of this project.')).toContain('(The requester is not a member of this project.)');
    expect(wakeLine('Scout', 'refused', 'paused', 'C:\\Users\\you\\secret')).not.toContain('C:\\');
  });

  it('what the room shows of a run has no credential and no path on its owner\'s PC; a project-relative path and a web address stay', () => {
    const out = redactForProject('See C:\\Users\\you\\a.txt, \\\\nas\\share\\b.txt, /home/you/c.txt and /Users/you/d.txt; token=abc123 sk-ABCDEFGHIJKLMNOPQRSTUV; src/app.ts and https://example.com/home/x stay.');
    expect(out).not.toMatch(/C:\\Users|\\\\nas|\/home\/you|\/Users\/you|abc123|sk-ABCDEF/);
    expect(out).toContain('src/app.ts');
    expect(out).toContain('https://example.com/home/x');
    expect(out.match(/\[a path on its owner's PC\]/g)).toHaveLength(4);
  });
});
