import { describe, expect, it } from 'vitest';
import { COMPUTE_JOBS, shareAllows } from '../../../../shared/collab/share.js';
import { computeFacts, shareStateFor } from '../commands-share.js';
import { projectEvents } from '../projection.js';
import { brief, join, opaque, team, type Who } from './fixtures.js';

/**
 * Shared computers as command types (docs/SHARED-COMPUTE.md), through the core's host with its deterministic harness: no
 * role holds one, a grant names one person and the jobs, it ends with that membership, and nobody else learns of it.
 *
 * Caps: no process, no network, no file; every test has its own timeout.
 */

const cid = (name: string) => `sc_${opaque(name).slice(-32)}`;
type Team = ReturnType<typeof team>;
const shared = (t: Team, owner: Who, id: string) => expect(brief(t.h.send(owner, 'share.compute.offer', { computeId: id, label: 'Workstation' }))).toBe('accepted');
const may = (t: Team, id: string, who: Who) => shareAllows(computeFacts(t.state(), id, t.h.now), t.id(who), 'use');
const seen = (t: Team, who: Who) => shareStateFor(t.state(), t.id(who), t.h.now).computes ?? [];

describe('a computer is shared with a person, never with a role', () => {
  it('nobody but its owner knows of it until they are named, the project’s owner included', { timeout: 30_000 }, () => {
    const t = team('compute-named'), { owner, maintainer, contributor, reviewer, viewer } = t.who, id = cid('a');
    shared(t, contributor, id);
    for (const who of [owner, maintainer, reviewer, viewer]) {
      expect(seen(t, who)).toEqual([]);
      expect(may(t, id, who)).toBe(false);
      expect(brief(t.h.send(who, 'share.compute.grant', { computeId: id, personId: t.id(who), jobs: ['text'] }))).toBe('rejected:unknown-resource');
    }
    expect(brief(t.h.send(contributor, 'share.compute.grant', { computeId: id, personId: t.id(viewer), jobs: ['video', 'picture'] }))).toBe('accepted');
    expect(seen(t, viewer)).toEqual([expect.objectContaining({ computeId: id, label: 'Workstation', mine: 'use', jobs: ['picture', 'video'], grants: [] })]);
    expect(seen(t, contributor)[0]).toMatchObject({ mine: 'owner', jobs: [...COMPUTE_JOBS], grants: [{ personId: t.id(viewer), jobs: ['picture', 'video'] }] });
    expect([may(t, id, viewer), may(t, id, reviewer), may(t, id, owner)]).toEqual([true, false, false]);
    // the one it is shared with can't pass it on
    expect(brief(t.h.send(viewer, 'share.compute.grant', { computeId: id, personId: t.id(reviewer), jobs: ['text'] }))).toBe('rejected:not-allowed');
    // nor does anybody else hear of it
    const events = t.h.store.readEvents(0, 100_000);
    const heard = (who: Who) => projectEvents(t.state(), t.id(who), events, t.h.log.registry).filter((e) => e.kind === 'event' && e.event.type.startsWith('share.compute')).length;
    expect([heard(contributor), heard(viewer), heard(reviewer), heard(owner)]).toEqual([2, 1, 0, 0]);
  });

  it('takes only the jobs on the list, and there is no way to name everybody', { timeout: 30_000 }, () => {
    const t = team('compute-jobs'), { contributor, viewer } = t.who, id = cid('b');
    shared(t, contributor, id);
    const grant = (payload: object) => brief(t.h.send(contributor, 'share.compute.grant', { computeId: id, ...payload }));
    expect(grant({ personId: t.id(viewer), jobs: ['shell'] })).toBe('rejected:invalid-payload');
    expect(grant({ personId: t.id(viewer), jobs: ['text', 'text'] })).toBe('rejected:invalid-payload');
    expect(grant({ personId: '*', jobs: ['text'] })).toBe('rejected:invalid-payload');
    expect(grant({ jobs: ['text'] })).toBe('rejected:invalid-payload');
    expect(seen(t, viewer)).toEqual([]);
  });

  it('ends with the grant, with the share, and with the membership it was given in', { timeout: 30_000 }, () => {
    const t = team('compute-ends'), { owner, contributor, reviewer, viewer } = t.who, id = cid('c');
    shared(t, contributor, id);
    const grant = (who: Who, jobs: string[]) => brief(t.h.send(contributor, 'share.compute.grant', { computeId: id, personId: t.id(who), jobs }));
    expect([grant(viewer, ['text']), grant(viewer, ['text']), grant(reviewer, ['text', 'picture'])]).toEqual(['accepted', 'rejected:no-change', 'accepted']);
    expect([grant(viewer, []), may(t, id, viewer), seen(t, viewer).length]).toEqual(['accepted', false, 0]);

    // removed from the project, then invited again: the old yes does not come back with them
    expect(brief(t.h.send(owner, 'member.remove', { personId: t.id(reviewer) }))).toBe('accepted');
    expect(may(t, id, reviewer)).toBe(false);
    join(t.h, owner, reviewer, 'reviewer');
    expect([may(t, id, reviewer), seen(t, reviewer).length]).toEqual([false, 0]);
    expect([grant(reviewer, ['text']), may(t, id, reviewer)]).toEqual(['accepted', true]);

    // The owner of the computer leaves and comes back: it is not shared again by itself
    expect(brief(t.h.send(owner, 'member.remove', { personId: t.id(contributor) }))).toBe('accepted');
    join(t.h, owner, contributor, 'contributor');
    expect(may(t, id, reviewer)).toBe(false);

    const next = cid('d');
    shared(t, contributor, next);
    expect(brief(t.h.send(contributor, 'share.compute.grant', { computeId: next, personId: t.id(viewer), jobs: ['text'] }))).toBe('accepted');
    expect(brief(t.h.send(viewer, 'share.compute.stop', { computeId: next }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(contributor, 'share.compute.stop', { computeId: next }))).toBe('accepted');
    expect([may(t, next, viewer), grantAgain()]).toEqual([false, 'rejected:not-allowed']);
    function grantAgain() { return brief(t.h.send(contributor, 'share.compute.grant', { computeId: next, personId: t.id(viewer), jobs: ['text'] })); }
  });
});
