import { describe, expect, it } from 'vitest';
import { DEFAULT_RETENTION, LIFECYCLE_COMMAND_TYPES } from '../../../../shared/collab/lifecycle.js';
import { lifecycleExt } from '../commands-lifecycle.js';
import { coreRegistry } from '../commands.js';
import { addDevice, as, brief, opaque, team } from './fixtures.js';

/**
 * Package 7B's command types through the host's log (core/commands-lifecycle.ts): who may archive, restore and delete; that
 * an archived project takes nothing but what is allowed while archived; that a deleted one takes nothing at all; that only
 * the hosting device says whether the project is available; retention is an owner's; and that ownership changing hands
 * changes roles only, never the host authority or anyone's execution grant.
 *
 * Caps: no process, network or file; a fake clock.
 */

const declare = (name: string) => ({ resourceId: opaque(`res-${name}`), kind: 'doc', name, scopeId: 'project' });

describe('lifecycle command types', () => {
  it('are registered once, after the room\'s', () => {
    const types = coreRegistry().types();
    expect(types.filter((t) => (LIFECYCLE_COMMAND_TYPES as readonly string[]).includes(t))).toEqual([...LIFECYCLE_COMMAND_TYPES]); // other packages register after the core's too
    expect(new Set(types).size).toBe(types.length);
  });

  it('archive is an owner\'s; an archived project takes no change until an owner restores it', () => {
    const { h, who, state } = team('lifecycle-archive');
    expect(brief(h.send(who.maintainer, 'project.archive', {}))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'project.archive', { note: 'Paused for the winter' }))).toBe('accepted');
    expect(state().lifecycle).toBe('archived');
    expect(lifecycleExt(state()).archived).toMatchObject({ by: who.owner.person.key.personId, note: 'Paused for the winter' });
    // read-only: no resource, no task, no message, no grant, not even a leave
    expect(brief(h.send(who.contributor, 'resource.declare', declare('notes.md')))).toBe('rejected:project-closed');
    expect(brief(h.send(who.contributor, 'member.leave', {}))).toBe('rejected:project-closed');
    expect(brief(h.send(who.owner, 'project.archive', {}))).toBe('rejected:project-closed');
    // restoring: owners only, only while archived
    expect(brief(h.send(who.maintainer, 'project.restore', {}))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'project.restore', {}))).toBe('accepted');
    expect(state().lifecycle).toBe('active');
    expect(lifecycleExt(state()).archived).toBeNull();
    expect(brief(h.send(who.owner, 'project.restore', {}))).toBe('rejected:no-change');
    expect(brief(h.send(who.contributor, 'resource.declare', declare('notes.md')))).toBe('accepted');
    // replay reaches the same state
    const before = JSON.stringify(state());
    h.reopen();
    expect(JSON.stringify(state())).toBe(before);
  });

  it('delete is an owner\'s, names the project as it is called, works from archived, and ends everything', () => {
    const { h, who, state } = team('lifecycle-delete');
    expect(brief(h.send(who.maintainer, 'project.delete', { confirmName: 'Shared project', retainDays: 30, exportTaken: false }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'project.delete', { confirmName: 'Another project', retainDays: 30, exportTaken: false }))).toBe('rejected:invalid-payload');
    expect(brief(h.send(who.owner, 'project.archive', {}))).toBe('accepted');
    expect(brief(h.send(who.owner, 'project.delete', { confirmName: 'Shared project', retainDays: 30, exportTaken: true }))).toBe('accepted');
    expect(state().lifecycle).toBe('deleted');
    expect(lifecycleExt(state()).deleted).toMatchObject({ retainDays: 30, exportTaken: true });
    for (const [type, payload] of [['project.restore', {}], ['hosting.notice', { state: 'unavailable' }], ['project.retention.set', { policy: DEFAULT_RETENTION }], ['resource.declare', declare('x.md')]] as const) {
      expect([type, brief(h.send(who.owner, type, payload))]).toEqual([type, 'rejected:project-closed']);
    }
  });

  it('only the hosting device, for someone who manages hosting, says whether the project is available; allowed while archived', () => {
    const { h, who, state, people, random } = team('lifecycle-hosting');
    // The owner from another of their devices: not the host
    addDevice(people.owner, random);
    expect(brief(h.send(as(people.owner, 1), 'hosting.notice', { state: 'unavailable' }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.maintainer, 'hosting.notice', { state: 'unavailable' }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'hosting.notice', { state: 'available' }))).toBe('rejected:no-change');
    expect(brief(h.send(who.owner, 'project.archive', {}))).toBe('accepted');
    expect(brief(h.send(who.owner, 'hosting.notice', { state: 'unavailable', note: 'Moving house' }))).toBe('accepted');
    expect(lifecycleExt(state()).hosting).toMatchObject({ state: 'unavailable', note: 'Moving house' });
  });

  it('retention is an owner\'s, checked against its schema, and allowed while archived', () => {
    const { h, who, state } = team('lifecycle-retention');
    const policy = { ...DEFAULT_RETENTION, artifactHistoryDays: 7 };
    expect(brief(h.send(who.maintainer, 'project.retention.set', { policy }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'project.retention.set', { policy: { ...policy, snapshotsKept: 0 } }))).toBe('rejected:invalid-payload');
    expect(brief(h.send(who.owner, 'project.retention.set', { policy }))).toBe('accepted');
    expect(brief(h.send(who.owner, 'project.retention.set', { policy }))).toBe('rejected:no-change');
    expect(lifecycleExt(state()).retention).toEqual(policy);
    expect(brief(h.send(who.owner, 'project.archive', {}))).toBe('accepted');
    expect(brief(h.send(who.owner, 'project.retention.set', { policy: DEFAULT_RETENTION }))).toBe('accepted');
  });

  it('ownership changing hands changes roles only: the host authority and execution grants stay as they were', () => {
    const { h, who, id, state } = team('lifecycle-ownership');
    const grant = { grantId: opaque('grant-run'), grantee: { kind: 'person', personId: id(who.contributor) }, agents: 'all', actions: ['agent.run'], scopes: ['project'], duration: { kind: 'membership' }, expiresAt: null };
    expect(brief(h.send(who.maintainer, 'grant.set', grant))).toBe('accepted');
    const authority = JSON.stringify(state().authority), grants = JSON.stringify(state().grants);
    expect(brief(h.send(who.owner, 'ownership.offer', { to: id(who.maintainer) }))).toBe('accepted');
    expect(brief(h.send(who.maintainer, 'ownership.accept', {}))).toBe('accepted');
    expect([state().members[id(who.maintainer)]!.role, state().members[id(who.owner)]!.role]).toEqual(['owner', 'maintainer']);
    expect(JSON.stringify(state().authority)).toBe(authority);
    expect(JSON.stringify(state().grants)).toBe(grants);
  });
});
