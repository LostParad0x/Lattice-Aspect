import { describe, expect, it } from 'vitest';
import { makeCursor } from '../../core/projection.js';
import { projectSnapshot } from '../../core/projection.js';
import { fromB64url } from '../../core/bytes.js';
import { seededRandom, team } from '../../core/__tests__/fixtures.js';
import { CursorSealer } from '../cursor.js';
import { draftInvitation, invitationCode, parseInvitationText, encodeInvitationText } from '../invitation.js';
import { snapshotItems, assembleSnapshot, toWireEvent, toWireSnapshot } from '../wire.js';

// Package 2C, the pieces every byte to a member passes through: sealed cursors, events and snapshots without the log's
// global sequence, snapshots in bounded parts, and the invitation code. Last, a finding in the core, kept as a test
// that is expected to fail until the core changes.

const KEY = new Uint8Array(32).fill(7);

describe('sealed cursors', () => {
  // since the third fix pass a cursor is the member's place in their own lists, sealed deterministically (SIV): the host
  // checks recipient, incarnation, access revision and place when it opens one (host.ts `openCursor`; the property test)
  it('carry nothing a recipient can read, open only with the host\'s key, and the same place always gives the same bytes', () => {
    const { who, id, state } = team('wire-cursor');
    const sealer = new CursorSealer(KEY, seededRandom('seal'));
    const body = { projectId: state().projectId, incarnationId: state().authority.incarnationId, personId: id(who.viewer), accessRevision: 2, anchor: { k: 'K'.repeat(22), o: 41, t: 'T'.repeat(22) } };
    const sealed = sealer.seal(body);
    expect(sealed.startsWith('s3.')).toBe(true);
    const bytes = Buffer.from(fromB64url(sealed.slice(3))!).toString('latin1');
    expect(bytes).not.toMatch(/"o":|"p":|sp_|pid1_|KKKK/);
    expect(sealer.unseal(sealed)).toEqual({ ok: true, body });
    // deterministic: the same place, the same bytes (whatever happened elsewhere); another place, other bytes
    expect(sealer.seal(body)).toBe(sealed);
    expect(sealer.seal({ ...body, anchor: { ...body.anchor, o: 42 } })).not.toBe(sealed);
    expect(sealer.seal({ ...body, accessRevision: 3 })).not.toBe(sealed);
    expect(new CursorSealer(new Uint8Array(32).fill(8)).unseal(sealed)).toMatchObject({ ok: false, code: 'forged' });
    const flipped = sealed.slice(0, -2) + (sealed.endsWith('A') ? 'B' : 'A') + sealed.slice(-1);
    expect(sealer.unseal(flipped).ok).toBe(false);
    for (const junk of ['', 's2.', 's3.!!', 'c1.abc.def', 'x'.repeat(5000), `s2.${sealed.slice(3)}`]) expect(sealer.unseal(junk).ok).toBe(false);
  });
});

describe('what leaves the host', () => {
  it('events and snapshots go without the global sequence, the hash chain or the sequence records were made at', () => {
    const { h, who, id, state } = team('wire-strip');
    const [e] = h.log.events(3, 1);
    const wire = toWireEvent(e!);
    expect(Object.keys(wire)).not.toEqual(expect.arrayContaining(['seq']));
    expect(wire).not.toHaveProperty('prevHash');
    expect(wire).not.toHaveProperty('hash');
    const snap = toWireSnapshot(projectSnapshot(state(), id(who.owner))!);
    expect(JSON.stringify(snap)).not.toMatch(/"(headSeq|createdSeq|closedSeq|givenSeq|offeredSeq|usedSeq)"/);
    // in parts no longer than the bound, and back together the same
    const items = snapshotItems(snap, 'CURSOR');
    expect(items[0]!.k).toBe('snap-begin');
    expect(items[items.length - 1]).toEqual({ k: 'snap-end', cursor: 'CURSOR' });
    const parts = items.filter((i): i is Extract<typeof i, { k: 'snap-part' }> => i.k === 'snap-part');
    expect(assembleSnapshot((items[0] as Extract<(typeof items)[0], { k: 'snap-begin' }>).base, parts)).toEqual(snap);
  });

  it('the code read out loud covers the host the invitation names, so a changed host is caught', () => {
    const { h, who } = team('wire-code');
    const draft = draftInvitation({
      random: seededRandom('inv'), projectId: h.projectId, inviter: { personId: who.maintainer.person.key.personId, deviceId: who.maintainer.device.deviceId },
      host: { peerId: who.owner.device.deviceId, addrs: ['/ip4/192.0.2.1/tcp/4001'] }, role: 'viewer', now: h.now,
    });
    expect(parseInvitationText(draft.text, h.now)).toEqual({ ok: true, payload: draft.payload });
    // someone who changed the host on the way (to a device of their own) also has to change the code, which both people compare
    const redirected = { ...draft.payload, host: { ...draft.payload.host, peerId: who.reviewer.device.deviceId } };
    expect(parseInvitationText(encodeInvitationText(redirected), h.now)).toMatchObject({ ok: false, code: 'code-mismatch' });
    expect(invitationCode(redirected)).not.toBe(draft.payload.code);
    // since format 2 every field is covered, the routing hints too
    const moved = { ...draft.payload, host: { ...draft.payload.host, addrs: ['/ip4/198.51.100.7/tcp/4001'] } };
    expect(parseInvitationText(encodeInvitationText(moved), h.now)).toMatchObject({ ok: false, code: 'code-mismatch' });
  });
});

describe('findings in the core (package 1A), reported and worked around here', () => {
  // CORE DEFECT, reported: the core's cursor (projection.ts `makeCursor`) is called opaque but its body is readable
  // base64url JSON holding the log's global sequence (`s`). A member who reads two cursors learns how many events
  // happened between them, hidden ones included. The session layer never sends a core cursor: it seals it
  // (cursor.ts, AES-256-GCM). This test fails today on purpose (`it.fails`); when the core makes its cursor opaque it will
  // pass, vitest will report it, and this marker and the seal can be reconsidered.
  it.fails('CORE DEFECT: a core cursor must not show the global sequence to whoever holds it', () => {
    const { who, id, state } = team('wire-core-cursor');
    const cursor = makeCursor(KEY, state(), id(who.viewer));
    const body = JSON.parse(Buffer.from(fromB64url(cursor.slice(3).split('.')[0]!)!).toString('utf8')) as Record<string, unknown>;
    expect(body).not.toHaveProperty('s');
  });
});
