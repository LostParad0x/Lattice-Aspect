import { describe, expect, it } from 'vitest';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import type { ProjectState } from '../../../../shared/collab/records.js';
import { makeCursor, openCursor, planSync, projectEvents, projectManifest, projectSnapshot, standbyEligibility } from '../projection.js';
import { Harness, as, brief, invite, join, makePerson, opaque, seededRandom, type Who } from './fixtures.js';

// Per-recipient projection (architecture record decision 9; acceptance A24): a member without a scope receives nothing
// of it, by event, snapshot, name or manifest, and a change in what they may see ends their cursor.

const SECRET_SCOPE = opaque('scope-7f3a');
const SECRET_LABEL = 'Acquisition room';
const SECRET_RESOURCE = opaque('res-merger-memo');
const SECRET_NAME = 'Merger terms draft.md';
const KEY = new Uint8Array(32).fill(7);

function setup() {
  const random = seededRandom('projection');
  const owner = makePerson(random, 'Owner'), insider = makePerson(random, 'Insider'), outsider = makePerson(random, 'Outsider');
  const o = as(owner), i = as(insider), x = as(outsider);
  const h = new Harness(random, o);
  expect(brief(h.create())).toBe('accepted');
  join(h, o, i, 'contributor');
  join(h, o, x, 'contributor');
  const id = (w: Who) => w.person.key.personId;
  // a restricted scope listing only the insider, with a named resource in it
  expect(brief(h.send(o, 'scope.set', { scopeId: SECRET_SCOPE, label: SECRET_LABEL, restricted: true, overrides: [{ personId: id(i), add: [], remove: [] }] }))).toBe('accepted');
  expect(brief(h.send(i, 'resource.declare', { resourceId: SECRET_RESOURCE, kind: 'doc', name: SECRET_NAME, scopeId: SECRET_SCOPE }))).toBe('accepted');
  expect(brief(h.send(i, 'resource.update', { resourceId: SECRET_RESOURCE, name: `${SECRET_NAME} v2` }))).toBe('accepted');
  expect(brief(h.send(x, 'resource.declare', { resourceId: opaque('readme'), kind: 'doc', name: 'README.md', scopeId: PROJECT_SCOPE }))).toBe('accepted');
  // a grant that names both scopes
  expect(brief(h.send(i, 'agent.offer', { localAgentId: 'helper', label: 'Helper', runtime: 'codex' }))).toBe('accepted');
  expect(brief(h.send(i, 'grant.set', { grantId: opaque('g-both'), grantee: { kind: 'members' }, agents: 'all', actions: ['agent.run'], scopes: [PROJECT_SCOPE, SECRET_SCOPE], duration: { kind: 'membership' } }))).toBe('accepted');
  expect(brief(h.send(i, 'grant.set', { grantId: opaque('g-secret'), grantee: { kind: 'members' }, agents: 'all', actions: ['agent.run'], scopes: [SECRET_SCOPE], duration: { kind: 'membership' } }))).toBe('accepted');
  expect(brief(h.send(i, 'grant.revoke', { grantId: opaque('g-secret') }))).toBe('accepted');
  const state = () => h.log.state as ProjectState;
  return { h, o, i, x, id, state, random };
}
const NEEDLES = [SECRET_SCOPE, SECRET_LABEL, SECRET_RESOURCE, SECRET_NAME, 'g-secret'];
const leaks = (value: unknown) => NEEDLES.filter((n) => JSON.stringify(value).includes(n));

describe('nothing restricted leaks (A24)', () => {
  it('sends a member without the scope no event, name or id of it', () => {
    const { h, x, i, id, state } = setup();
    const events = h.log.events(0, 1000);
    const forOutsider = projectEvents(state(), id(x), events, h.log.registry);
    expect(leaks(forOutsider)).toEqual([]);
    // the insider gets all of it
    const forInsider = projectEvents(state(), id(i), events, h.log.registry);
    expect(leaks(forInsider)).toEqual(NEEDLES);
    // and the outsider sees the project's own events: membership, the readme
    expect(forOutsider.some((p) => p.kind === 'event' && p.event.target.id === opaque('readme'))).toBe(true);
    expect(forOutsider.length).toBeLessThan(forInsider.length);
  });

  it('redacts a grant to the scopes the recipient holds, and hides one of none', () => {
    const { h, x, id, state } = setup();
    const grants = projectEvents(state(), id(x), h.log.events(0, 1000), h.log.registry).filter((p) => p.kind === 'event' && p.event.type.startsWith('grant.'));
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ kind: 'event', redacted: true, event: { payload: { grantId: opaque('g-both'), scopes: [PROJECT_SCOPE] } } });
  });

  it('builds a snapshot without the scope, its resources or names', () => {
    const { x, o, i, id, state } = setup();
    const outsider = projectSnapshot(state(), id(x))!;
    expect(leaks(outsider)).toEqual([]);
    expect(outsider.resources.map((r) => r.id)).toEqual([opaque('readme')]);
    expect(outsider.scopes.map((s) => s.id)).toEqual([PROJECT_SCOPE]);
    expect(outsider.grants.map((g) => [g.id, g.scopes])).toEqual([[opaque('g-both'), [PROJECT_SCOPE]]]);
    expect(leaks(projectSnapshot(state(), id(i)))).toEqual(expect.arrayContaining([SECRET_SCOPE, SECRET_LABEL, SECRET_RESOURCE, SECRET_NAME]));
    // owners hold every scope
    expect(projectSnapshot(state(), id(o))!.resources.map((r) => r.id).sort()).toEqual([opaque('readme'), SECRET_RESOURCE].sort());
    // a stranger gets nothing at all
    expect(projectSnapshot(state(), 'pid1_' + 'q'.repeat(43))).toBeNull();
  });

  it('narrows a manifest to the scopes held', () => {
    const { x, i, id, state } = setup();
    const manifest = [{ path: 'README.md', scopeId: PROJECT_SCOPE, sha256: 'a'.repeat(64) }, { path: SECRET_NAME, scopeId: SECRET_SCOPE, sha256: 'b'.repeat(64) }];
    expect(projectManifest(state(), id(x), manifest)).toEqual([manifest[0]]);
    expect(projectManifest(state(), id(i), manifest)).toEqual(manifest);
  });

  it('keeps invitations to those who manage membership, without the hash of the secret', () => {
    const { h, o, x, id, state } = setup();
    invite(h, o, 'viewer');
    const forOwner = projectSnapshot(state(), id(o))!;
    expect(forOwner.invitations.length).toBeGreaterThan(0);
    expect(JSON.stringify(forOwner.invitations)).not.toContain('secretHash');
    expect(projectSnapshot(state(), id(x))!.invitations).toEqual([]);
    const types = (who: Who) => projectEvents(state(), id(who), h.log.events(0, 1000), h.log.registry).flatMap((p) => (p.kind === 'event' ? [p.event.type] : []));
    expect(types(x)).not.toContain('invite.create');
    expect(types(o)).toContain('invite.create');
  });

  it('tells holders of the old scope only that a resource left, never where it went', () => {
    const { h, i, x, id, state } = setup();
    expect(brief(h.send(i, 'resource.declare', { resourceId: opaque('moving'), kind: 'doc', name: 'Draft', scopeId: PROJECT_SCOPE }))).toBe('accepted');
    expect(brief(h.send(i, 'resource.update', { resourceId: opaque('moving'), scopeId: SECRET_SCOPE, name: 'Draft (restricted)' }))).toBe('accepted');
    const moved = h.log.events(0, 1000).at(-1)!;
    const forOutsider = projectEvents(state(), id(x), [moved], h.log.registry);
    expect(forOutsider).toEqual([{ kind: 'withdrawn', seq: moved.seq, target: { type: 'resource', id: opaque('moving') } }]);
    expect(JSON.stringify(forOutsider)).not.toContain(SECRET_SCOPE);
    expect(JSON.stringify(forOutsider)).not.toContain('restricted');
    expect(projectSnapshot(state(), id(x))!.resources.map((r) => r.id)).not.toContain(opaque('moving'));
    expect(projectEvents(state(), id(i), [moved], h.log.registry)).toMatchObject([{ kind: 'event', redacted: false, event: { withdrawFrom: PROJECT_SCOPE } }]);
  });
});

describe('cursors bound to access', () => {
  it('stays valid across changes that do not touch the recipient\'s access, and returns the events after it', () => {
    const { h, x, o, id, state } = setup();
    const cursor = makeCursor(KEY, state(), id(x));
    expect(brief(h.send(o, 'resource.declare', { resourceId: opaque('later'), kind: 'doc', name: 'Later', scopeId: PROJECT_SCOPE }))).toBe('accepted');
    const plan = planSync(KEY, state(), id(x), cursor);
    expect(plan).toEqual({ kind: 'events', afterSeq: state().head.seq - 1 });
    if (plan.kind !== 'events') return;
    expect(projectEvents(state(), id(x), h.log.events(plan.afterSeq), h.log.registry).map((p) => p.kind === 'event' && p.event.target.id)).toEqual([opaque('later')]);
  });

  it('dies when a grant changes what the recipient may have, and a fresh permitted snapshot replaces it', () => {
    const { h, x, o, i, id, state } = setup();
    const cursor = makeCursor(KEY, state(), id(x));
    const before = state().members[id(x)]!.accessRevision;
    // the outsider is added to the restricted scope: the cursor no longer describes what they may have
    expect(brief(h.send(o, 'scope.set', { scopeId: SECRET_SCOPE, label: SECRET_LABEL, restricted: true, overrides: [{ personId: id(i), add: [], remove: [] }, { personId: id(x), add: [], remove: [] }] }))).toBe('accepted');
    expect(state().members[id(x)]!.accessRevision).toBe(before + 1);
    expect(openCursor(KEY, cursor, state(), id(x))).toEqual({ ok: false, code: 'access-changed' });
    const plan = planSync(KEY, state(), id(x), cursor);
    expect(plan).toMatchObject({ kind: 'snapshot', reason: 'access-changed' });
    if (plan.kind !== 'snapshot') return;
    expect(plan.snapshot.resources.map((r) => r.id)).toContain(SECRET_RESOURCE);
    expect(openCursor(KEY, plan.cursor, state(), id(x))).toEqual({ ok: true, seq: state().head.seq });
    // and taken away again: the new cursor dies too, and the snapshot no longer has it
    h.send(o, 'scope.set', { scopeId: SECRET_SCOPE, label: SECRET_LABEL, restricted: true, overrides: [{ personId: id(i), add: [], remove: [] }] });
    const again = planSync(KEY, state(), id(x), plan.cursor);
    expect(again).toMatchObject({ kind: 'snapshot', reason: 'access-changed' });
    if (again.kind === 'snapshot') expect(leaks(again.snapshot)).toEqual([]);
    // a role change counts as well; the insider, whose access did not change, keeps their cursor
    const insiderCursor = makeCursor(KEY, state(), id(i));
    h.send(o, 'member.role.set', { personId: id(x), role: 'viewer' });
    expect(planSync(KEY, state(), id(x), again.kind === 'snapshot' ? again.cursor : '')).toMatchObject({ kind: 'snapshot', reason: 'access-changed' });
    expect(openCursor(KEY, insiderCursor, state(), id(i)).ok).toBe(true);
  });

  it('refuses a forged, foreign, malformed or departed member\'s cursor', () => {
    const { h, x, i, o, id, state } = setup();
    const cursor = makeCursor(KEY, state(), id(x));
    const [body, mac] = cursor.slice(3).split('.') as [string, string];
    const tampered = JSON.parse(Buffer.from(body, 'base64url').toString());
    const forged = `c1.${Buffer.from(JSON.stringify({ ...tampered, a: 99 })).toString('base64url')}.${mac}`;
    expect(openCursor(KEY, forged, state(), id(x))).toEqual({ ok: false, code: 'forged' });
    expect(openCursor(new Uint8Array(32).fill(8), cursor, state(), id(x))).toEqual({ ok: false, code: 'forged' });
    expect(openCursor(KEY, cursor, state(), id(i))).toEqual({ ok: false, code: 'other-recipient' });
    for (const bad of ['', 'c1.', 'c2.abc.def', `${cursor}.extra`, 'c1.!!.!!', 'x'.repeat(2000)]) expect(openCursor(KEY, bad, state(), id(x)).ok, bad.slice(0, 20)).toBe(false);
    h.send(o, 'member.remove', { personId: id(x) });
    expect(openCursor(KEY, cursor, state(), id(x))).toEqual({ ok: false, code: 'not-member' });
    expect(planSync(KEY, state(), id(x), cursor)).toEqual({ kind: 'none', reason: 'not-member' });
    expect(projectEvents(state(), id(x), h.log.events(0, 1000), h.log.registry)).toEqual([]);
  });
});

describe('standby eligibility', () => {
  it('requires every scope and every audience, and names no scope it lacks', () => {
    const { h, o, i, x, id, state } = setup();
    expect(standbyEligibility(state(), id(o))).toEqual({ eligible: true, missingScopes: 0, missingCapabilities: [] });
    // the insider holds every scope but cannot see invitations
    expect(standbyEligibility(state(), id(i))).toEqual({ eligible: false, missingScopes: 0, missingCapabilities: ['members.manage'] });
    expect(standbyEligibility(state(), id(x))).toMatchObject({ eligible: false, missingScopes: 1 });
    // a maintainer with delegated membership who holds every scope is eligible
    h.send(o, 'member.role.set', { personId: id(i), role: 'maintainer' });
    h.send(o, 'member.grant.set', { personId: id(i), capability: 'members.manage', granted: true });
    expect(standbyEligibility(state(), id(i)).eligible).toBe(true);
    expect(standbyEligibility(state(), 'pid1_' + 'q'.repeat(43)).eligible).toBe(false);
  });
});

describe('seeded people stay distinct', () => {
  it('gives each fixture person their own keys', () => {
    const random = seededRandom('distinct');
    const ids = new Set(Array.from({ length: 5 }, (_, n) => makePerson(random, `P${n}`).key.personId));
    expect(ids.size).toBe(5);
    expect(new Harness(random, as(makePerson(random, 'Q'))).projectId).toMatch(/^sp_[0-9a-f]{32}$/);
  });
});
