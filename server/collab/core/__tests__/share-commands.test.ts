import { describe, expect, it } from 'vitest';
import type { PersonId } from '../../../../shared/collab/ids.js';
import { SHARE_COMMAND_TYPES, shareAllows } from '../../../../shared/collab/share.js';
import { coreRegistry } from '../commands.js';
import { previewFacts, shareExt, shareStateFor, terminalFacts } from '../commands-share.js';
import { projectEvents } from '../projection.js';
import { brief, opaque, team, type Who } from './fixtures.js';

/**
 * Package 6B's command types through the core's host, deterministically (the core's harness: a seeded random source, a
 * fake clock, an in-memory store; no file, socket or timer): offering, granting watching and typing as separate grants,
 * input control taken, given up and reclaimed, stopping, previews and their port; a project role alone exposes nothing,
 * and the events reach only each share's audience.
 *
 * Caps: no process, no network, no file; every test has its own timeout.
 */

type Team = ReturnType<typeof team>;
const tid = (name: string) => `st_${opaque(name).slice(-32)}`;
const vid = (name: string) => `sv_${opaque(name).slice(-32)}`;

/** The share events one person receives from the whole log so far. */
function received(t: Team, who: Who) {
  const events = t.h.store.readEvents(0, 100_000);
  return projectEvents(t.state(), t.id(who), events, t.h.log.registry).filter((e) => e.kind === 'event' && e.event.type.startsWith('share.')).map((e) => (e.kind === 'event' ? e.event : null)!);
}

describe('offered terminals and previews are command types', () => {
  it('registers each share type once, after the room', { timeout: 10_000 }, () => {
    const types = coreRegistry().types();
    expect(types.filter((t) => (SHARE_COMMAND_TYPES as readonly string[]).includes(t))).toEqual([...SHARE_COMMAND_TYPES]); // other packages register after the core's too
    expect(new Set(types).size).toBe(types.length);
  });
});

describe('a terminal is exposed only by its owner\'s grant, never by a role', () => {
  it('watching and typing are separate grants; input control is taken, given up, reclaimed; stop ends every grant', { timeout: 30_000 }, () => {
    const t = team('share-terminal');
    const { owner, maintainer, contributor, reviewer, viewer } = t.who;
    const id = tid('term-a');
    expect(brief(t.h.send(contributor, 'share.terminal.offer', { terminalId: id, label: 'Build shell' }))).toBe('accepted');
    // the same id again is taken
    expect(brief(t.h.send(reviewer, 'share.terminal.offer', { terminalId: id, label: 'Mine' }))).toBe('rejected:exists');
    const rec = shareExt(t.state()).terminals[id]!;
    expect([rec.owner, rec.deviceId, rec.holder, rec.read]).toEqual([t.id(contributor), contributor.device.deviceId, null, []]);

    // nobody else, the project's owner included, sees it, grants it or types into it: the role is not a grant
    for (const who of [owner, maintainer, reviewer, viewer]) {
      expect(shareStateFor(t.state(), t.id(who), t.h.now).terminals).toEqual([]);
      expect(brief(t.h.send(who, 'share.terminal.grant', { terminalId: id, personId: t.id(viewer), access: 'read' }))).toBe('rejected:unknown-resource');
      expect(brief(t.h.send(who, 'share.terminal.control', { terminalId: id, take: true }))).toBe('rejected:unknown-resource');
      expect(shareAllows(terminalFacts(t.state(), id, t.h.now), t.id(who), 'read')).toBe(false);
    }

    // The owner grants watching to the viewer and typing to the reviewer
    expect(brief(t.h.send(contributor, 'share.terminal.grant', { terminalId: id, personId: t.id(viewer), access: 'read' }))).toBe('accepted');
    expect(brief(t.h.send(contributor, 'share.terminal.grant', { terminalId: id, personId: t.id(reviewer), access: 'input' }))).toBe('accepted');
    expect(brief(t.h.send(contributor, 'share.terminal.grant', { terminalId: id, personId: t.id(viewer), access: 'read' }))).toBe('rejected:no-change');
    // a grantee grants nothing
    expect(brief(t.h.send(viewer, 'share.terminal.grant', { terminalId: id, personId: t.id(maintainer), access: 'read' }))).toBe('rejected:not-allowed');
    const f = () => terminalFacts(t.state(), id, t.h.now);
    expect([shareAllows(f(), t.id(viewer), 'read'), shareAllows(f(), t.id(viewer), 'input'), shareAllows(f(), t.id(reviewer), 'read')]).toEqual([true, false, true]);
    // input needs input control as well as the grant
    expect(shareAllows(f(), t.id(reviewer), 'input')).toBe(false);
    expect(brief(t.h.send(viewer, 'share.terminal.control', { terminalId: id, take: true }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(reviewer, 'share.terminal.control', { terminalId: id, take: true }))).toBe('accepted');
    expect([f()!.holder, shareAllows(f(), t.id(reviewer), 'input')]).toEqual([t.id(reviewer), true]);
    // what each sees: the owner every grant; a grantee the share without anyone's grant; others nothing
    expect(shareStateFor(t.state(), t.id(contributor), t.h.now).terminals[0]!.grants).toEqual([{ personId: t.id(reviewer), access: 'input' }, { personId: t.id(viewer), access: 'read' }].sort((a, b) => (a.personId < b.personId ? -1 : 1)));
    expect(shareStateFor(t.state(), t.id(viewer), t.h.now).terminals.map((x) => [x.mine, x.grants, x.holder])).toEqual([['read', [], t.id(reviewer)]]);

    // The owner reclaims: nobody holds it; the reviewer takes it again, then gives it up
    expect(brief(t.h.send(contributor, 'share.terminal.reclaim', { terminalId: id }))).toBe('accepted');
    expect(f()!.holder).toBeNull();
    expect(brief(t.h.send(contributor, 'share.terminal.reclaim', { terminalId: id }))).toBe('rejected:no-change');
    expect(brief(t.h.send(reviewer, 'share.terminal.control', { terminalId: id, take: true }))).toBe('accepted');
    expect(brief(t.h.send(reviewer, 'share.terminal.control', { terminalId: id, take: false }))).toBe('accepted');
    expect(f()!.holder).toBeNull();
    // lowering typing to watching takes input control with it
    expect(brief(t.h.send(reviewer, 'share.terminal.control', { terminalId: id, take: true }))).toBe('accepted');
    expect(brief(t.h.send(contributor, 'share.terminal.grant', { terminalId: id, personId: t.id(reviewer), access: 'read' }))).toBe('accepted');
    expect([f()!.holder, shareAllows(f(), t.id(reviewer), 'read')]).toEqual([null, true]);

    // the events reach the audience only: the owner and the grantees, never the others (labels included)
    for (const who of [owner, maintainer]) expect(received(t, who)).toEqual([]);
    expect(received(t, viewer).length).toBeGreaterThan(0);
    expect(JSON.stringify(received(t, owner))).not.toContain('Build shell');

    // stop: every grant ends, the viewer is told (the event reaches it), nothing allows any more
    expect(brief(t.h.send(viewer, 'share.terminal.stop', { terminalId: id }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(contributor, 'share.terminal.stop', { terminalId: id }))).toBe('accepted');
    expect(received(t, viewer).at(-1)!.type).toBe('share.terminal.stop');
    expect([shareAllows(f(), t.id(viewer), 'read'), shareAllows(f(), t.id(contributor), 'read')]).toEqual([false, false]);
    expect(brief(t.h.send(contributor, 'share.terminal.grant', { terminalId: id, personId: t.id(viewer), access: 'read' }))).toBe('rejected:not-allowed');
  });

  it('a removed grantee loses the grant; at most the bound of offers at once', { timeout: 30_000 }, () => {
    const t = team('share-terminal-removed');
    const { owner, viewer, contributor } = t.who;
    const id = tid('term-b');
    expect(brief(t.h.send(contributor, 'share.terminal.offer', { terminalId: id, label: 'Logs' }))).toBe('accepted');
    expect(brief(t.h.send(contributor, 'share.terminal.grant', { terminalId: id, personId: t.id(viewer), access: 'input' }))).toBe('accepted');
    expect(brief(t.h.send(owner, 'member.remove', { personId: t.id(viewer) }))).toBe('accepted');
    expect(shareAllows(terminalFacts(t.state(), id, t.h.now), t.id(viewer), 'read')).toBe(false);
    expect(brief(t.h.send(contributor, 'share.terminal.grant', { terminalId: id, personId: t.id(viewer), access: 'read' }))).toBe('rejected:unknown-member');
    for (let i = 1; i < 16; i++) expect(brief(t.h.send(contributor, 'share.terminal.offer', { terminalId: tid(`many-${i}`), label: `T${i}` }))).toBe('accepted');
    expect(brief(t.h.send(contributor, 'share.terminal.offer', { terminalId: tid('one-too-many'), label: 'No' }))).toBe('rejected:limit');
  });
});

describe('a preview is exposed only by its owner\'s grant to interact', () => {
  it('the port is the owner\'s own; grants, stop and the audience', { timeout: 30_000 }, () => {
    const t = team('share-preview');
    const { maintainer, contributor, viewer } = t.who;
    const id = vid('prev-a');
    expect(brief(t.h.send(contributor, 'share.preview.offer', { previewId: id, label: 'Docs site', port: 5173 }))).toBe('accepted');
    expect(brief(t.h.send(maintainer, 'share.preview.grant', { previewId: id, personId: t.id(viewer), interact: true }))).toBe('rejected:unknown-resource');
    expect(brief(t.h.send(contributor, 'share.preview.grant', { previewId: id, personId: t.id(viewer), interact: true }))).toBe('accepted');
    const f = () => previewFacts(t.state(), id, t.h.now);
    expect([shareAllows(f(), t.id(viewer), 'interact'), shareAllows(f(), t.id(maintainer), 'interact')]).toEqual([true, false]);
    // the grantee sees the preview without its port, in its records and in the events alike
    expect(shareStateFor(t.state(), t.id(viewer), t.h.now).previews.map((v) => [v.port, v.mine])).toEqual([[null, 'interact']]);
    expect(shareStateFor(t.state(), t.id(contributor), t.h.now).previews.map((v) => v.port)).toEqual([5173]);
    expect(JSON.stringify(received(t, viewer))).not.toContain('5173');
    expect(received(t, maintainer)).toEqual([]);
    expect(brief(t.h.send(contributor, 'share.preview.grant', { previewId: id, personId: t.id(viewer), interact: false }))).toBe('accepted');
    expect(shareAllows(f(), t.id(viewer), 'interact')).toBe(false);
    // the person whose grant ended still receives that event
    expect(received(t, viewer).at(-1)!.type).toBe('share.preview.grant');
    expect(brief(t.h.send(contributor, 'share.preview.stop', { previewId: id }))).toBe('accepted');
    expect(shareAllows(f(), t.id(contributor), 'interact')).toBe(false);
    expect(brief(t.h.send(contributor, 'share.preview.stop', { previewId: id }))).toBe('rejected:no-change');
  });

  it('shareAllows refuses a stopped share, a lapsed owner or device, and anyone without the grant', { timeout: 10_000 }, () => {
    const owner = 'pid1_owner' as PersonId, other = 'pid1_other' as PersonId;
    const base = { owner, deviceId: '12D3KooWx' as never, stopped: false, ownerActive: true, deviceOk: true, holder: null, grants: new Map([[other, 'read' as const]]) };
    expect(shareAllows(base, other, 'read')).toBe(true);
    expect(shareAllows(base, other, 'input')).toBe(false);
    expect(shareAllows({ ...base, stopped: true }, owner, 'read')).toBe(false);
    expect(shareAllows({ ...base, ownerActive: false }, other, 'read')).toBe(false);
    expect(shareAllows({ ...base, deviceOk: false }, owner, 'read')).toBe(false);
    expect(shareAllows(base, 'pid1_nobody' as PersonId, 'read')).toBe(false);
    expect(shareAllows(null, owner, 'read')).toBe(false);
  });
});
