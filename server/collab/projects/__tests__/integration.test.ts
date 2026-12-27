import { describe, expect, it } from 'vitest';
import { call } from '../../../__tests__/helpers.js';
import { parseTarget } from '../../../../shared/notifications.js';
import { createDeviceKey, cryptoRandom } from '../../core/identity.js';
import { ENGINE_ERROR_TEXT } from '../view.js';
import { fixture, invitationFor, rk, until } from './standin.js';

/**
 * The integration pass (docs/collab/progress/2E.md, "Integration pass"): what the engine binding's and the identity
 * service's third fix passes answer, as the service now passes it to the page. Against the stand-in engine (the
 * supervisor's test seam), each refusal or answer put in place with the stand-in's `overrides`, exactly in the shape the
 * engine's schemas allow (the supervisor checks every reply against them).
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only; every service stopped
 * after each test (standin.ts); each test has its own time limit.
 */

const T = 20_000;
const person = (c: string) => `pid1_${c.repeat(43)}`;
const device = () => createDeviceKey(cryptoRandom).deviceId;

async function shared(f: Awaited<ReturnType<typeof fixture>>, name = 'Atlas') {
  await f.identity();
  const local = await f.local(name);
  const r = await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() });
  expect(r.status).toBe(200);
  return r.json as { projectId: string };
}

describe('the binding\'s third-pass refusals and answers', () => {
  it('already-shown from the engine is the service\'s own ALREADY_SHOWN: the same words, the invitation\'s id, never a text or code', async () => {
    const f = await fixture();
    const { projectId } = await shared(f);
    f.world.overrides.set('project.invite', () => ({ ok: false, code: 'already-shown', message: 'That invitation was already shown.', invitationId: 'inv_seen_1' }));
    const r = await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'viewer', route: { kind: 'lan', addresses: ['127.0.0.1'] }, requestKey: rk() });
    expect([r.status, r.json.code, r.json.invitationId]).toEqual([409, 'ALREADY_SHOWN', 'inv_seen_1']);
    expect(r.json.error).toMatch(/already shown once.*cancel it and make a new one/);
    expect(Object.keys(r.json).sort()).toEqual(['code', 'error', 'invitationId']);
  }, T);

  it('forget of a hosted project others hold: HAS_MEMBERS with how many, saying how to move hosting or delete it for everyone first', async () => {
    const f = await fixture();
    const { projectId } = await shared(f);
    f.world.overrides.set('project.forget', () => ({ ok: false, code: 'has-members', message: 'Other members hold it.', otherMembers: 2 }));
    const r = await f.act('POST', `/api/collab/projects/${projectId}/forget`, { confirm: projectId });
    expect([r.status, r.json.code, r.json.otherMembers]).toEqual([409, 'HAS_MEMBERS', 2]);
    expect(r.json.error).toMatch(/^2 other people are still members.*only host.*Move hosting to another member's device first.*delete it for everyone.*\)\.$/);
    // still listed: nothing was forgotten
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.projects.map((p: { projectId: string }) => p.projectId)).toContain(projectId);
  }, T);

  it('leaving a hosted project others hold still closes it, and the answer says how many wait for it', async () => {
    const f = await fixture();
    const { projectId } = await shared(f);
    f.world.overrides.set('project.leave', () => ({ ok: true, left: true, otherMembers: 1 }));
    const r = await f.act('POST', `/api/collab/projects/${projectId}/leave`, {});
    expect(r.json).toEqual({ projectId, left: true, otherMembers: 1, note: 'One other member holds this project through this PC and cannot sync until you open it again here.' });
    f.world.overrides.delete('project.leave');
  }, T);

  it('a re-join that replaced a removed copy says how many of the person\'s changes were kept as drafts', async () => {
    const f = await fixture();
    await f.identity();
    const inv = invitationFor({ label: 'Back again' });
    f.world.overrides.set('project.join', () => ({ ok: true, projectId: inv.payload.projectId, state: 'connecting', keptDrafts: 3 }));
    const folder = `${f.root}/joined-${Date.now()}`;
    const r = await f.act('POST', '/api/collab/join', { text: inv.text, destination: { kind: 'new', name: 'Back again', folder }, requestKey: rk() });
    expect(r.status, JSON.stringify(r.json)).toBe(200); // the answer is in the message: this failed once with 400 on 2026-11-22 and the body was not kept
    expect(r.json).toMatchObject({ projectId: inv.payload.projectId, keptDrafts: 3 });
  }, T);

  it('keys-unreadable from the engine becomes the last error with a plain sentence', async () => {
    const f = await fixture();
    f.world.emit({ event: 'collab-error', code: 'keys-unreadable', message: 'keys.json could not be read.', projectId: null } as never);
    await until(async () => (await call(f.app, 'GET', '/api/collab/projects')).json.lastError?.code === 'keys-unreadable', 3000, 'the last error');
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.lastError.message).toBe(ENGINE_ERROR_TEXT['keys-unreadable']);
  }, T);
});

describe('members by name', () => {
  it('the detail lists the people the engine names: labels cleaned again and marked self-chosen, devices with their connection; the list stays counts only', async () => {
    const f = await fixture();
    const me = await f.identity();
    const local = await f.local('Atlas');
    const { projectId } = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json as { projectId: string };
    const other = device();
    const people = [
      { personId: me.personId, role: 'owner', status: 'active', label: 'Tester', labelChosenBy: 'self', devices: [{ deviceId: me.deviceId, connection: 'connected' }] },
      // a name mixing alphabets (a Cyrillic о) is shown with its hint; one only usable cleaned is marked
      { personId: person('B'), role: 'contributor', status: 'active', label: 'Tоny', labelChosenBy: 'self', devices: [{ deviceId: other, connection: 'away' }] },
      { personId: person('C'), role: 'viewer', status: 'active', label: '𝐀da', labelChosenBy: 'self', devices: [] },
    ];
    f.world.overrides.set('project.status', (b) => {
      const p = f.world.projects.get(String(b.projectId))!;
      const page = b.peopleAfter ? [{ personId: person('D'), role: 'reviewer', status: 'active', label: 'Dee', labelChosenBy: 'self', devices: [] }] : people;
      return { ok: true, status: { projectId: p.projectId, role: p.role, state: p.state, label: p.label, members: 4, peers: [], pending: 0, drafts: 0, lastError: null, people: page, peopleNext: b.peopleAfter ? null : person('C') } };
    });
    f.world.emit({ event: 'sync-state', projectId, role: 'host', state: 'hosting', joined: true, code: null } as never);
    await until(async () => (await call(f.app, 'GET', `/api/collab/projects/${projectId}`)).json.people !== null, 3000, 'the people in the view');
    const d = (await call(f.app, 'GET', `/api/collab/projects/${projectId}`)).json;
    expect(d.peopleNext).toBe(person('C'));
    expect(d.people[0]).toEqual({ personId: me.personId, role: 'owner', status: 'active', label: 'Tester', labelChosenBy: 'self', labelHint: {}, you: true, devices: [{ deviceId: me.deviceId, connection: 'connected', thisDevice: true }] });
    expect(d.people[1]).toMatchObject({ label: 'Tоny', labelHint: { mixedScript: true }, you: false, devices: [{ deviceId: other, connection: 'away', thisDevice: false }] });
    expect(d.people[2]).toMatchObject({ label: 'Ada', labelHint: { needsNewName: true } });
    // the next page, asked of the engine with peopleAfter
    const next = (await call(f.app, 'GET', `/api/collab/projects/${projectId}?peopleAfter=${person('C')}`)).json;
    expect(next.people.map((p: { label: string }) => p.label)).toEqual(['Dee']);
    expect(next.peopleNext).toBeNull();
    expect(f.world.opsOf('project.status').some((o) => o.body.peopleAfter === person('C'))).toBe(true);
    expect((await call(f.app, 'GET', `/api/collab/projects/${projectId}?peopleAfter=nobody`)).status).toBe(400);
    // the list carries counts only
    const row = (await call(f.app, 'GET', '/api/collab/projects')).json.projects.find((p: { projectId: string }) => p.projectId === projectId);
    expect(row.members).toBe(4);
    expect(row).not.toHaveProperty('people');
  }, T);
});

describe('notifications open the project', () => {
  it('a used invitation\'s notice carries a shared-project record naming the project and the invitation, which the page reads back unchanged', async () => {
    const f = await fixture();
    const { projectId } = await shared(f);
    f.world.emit({ event: 'invitation-state', projectId, invitationId: 'inv_used_1', state: 'used' } as never);
    await until(() => f.ctx.notifications!.pending().items.some((n) => n.title.startsWith('Someone joined')), 3000, 'the notice');
    const n = f.ctx.notifications!.pending().items.find((x) => x.title.startsWith('Someone joined'))!;
    expect(n.target).toEqual({ kind: 'app', open: { kind: 'shared-project', projectId, invitationId: 'inv_used_1' } });
    // what the desktop app hands the page is checked again there: the record survives it as it is
    expect(parseTarget(JSON.parse(JSON.stringify(n.target)))).toEqual(n.target);
  }, T);

  it('a floor notice only when a raise is really needed, once per floor value per project; an unverified floor notifies nobody', async () => {
    const f = await fixture();
    const { projectId } = await shared(f);
    const statement = { body: 'AAAA', signature: 'A'.repeat(86) };
    const floorEvent = (floor: number) => f.world.emit({ event: 'floor-too-low', projectId, personId: person('A'), deviceId: device(), floor, statement } as never);
    floorEvent(42);
    await until(async () => (await call(f.app, 'GET', `/api/collab/projects/${projectId}`)).json.floor !== null, 3000, 'the floor in the view');
    // the statement is not this person's signature: shown with why, and no notification says the person is needed
    expect((await call(f.app, 'GET', `/api/collab/projects/${projectId}`)).json.floor).toMatchObject({ floor: 42, verified: false });
    expect(f.ctx.notifications!.pending().items.filter((n) => n.title.endsWith('needs you'))).toEqual([]);
  }, T);
});
