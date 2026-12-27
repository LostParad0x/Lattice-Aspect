import { describe, expect, it } from 'vitest';
import { createDeviceKey, createPersonKey, cryptoRandom } from '../../core/identity.js';
import { draftInvitation, encodeInvitationText, invitationCode, parseInvitationText } from '../../session/invitation.js';
import { canonicalAddress, compactCode, compactLink, packInvitation, packInviteCode, packReconnect, readJoinInput } from '../compact.js';
import { codeKey, guestProof, hostProof, openDetails, sameProof, sealDetails } from '../../binding/invite-code.js';
import { parseJoinLink } from '../../../../desktop/policy.js';

describe('package Z3: the short invite code', () => {
  const secret = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  it('round-trips one IPv4 endpoint in 28 characters, two in 40, one IPv6 in 48, IPv4 and IPv6 in 60', () => {
    const cases: Array<[Array<{ ip: string; port: number }>, number]> = [
      [[{ ip: '203.0.113.7', port: 41844 }], 28],
      [[{ ip: '203.0.113.7', port: 41844 }, { ip: '192.168.1.20', port: 41844 }], 40],
      [[{ ip: '2001:db8:4f2::20', port: 41844 }], 48],
      [[{ ip: '203.0.113.7', port: 1 }, { ip: '2001:db8::1', port: 65535 }], 60],
    ];
    for (const [endpoints, length] of cases) {
      const code = packInviteCode(endpoints, secret)!;
      expect([length, code.replace(/-/g, '').length, code.split('-').every((g) => g.length === 4)]).toEqual([length, length, true]);
      expect(readJoinInput(code.toLowerCase().replace(/-/g, ' '))).toEqual({ ok: true, kind: 'code', endpoints, secret });
      expect(readJoinInput(`  ${code.replace(/1/g, 'l').replace(/0/g, 'O')} `)).toMatchObject({ ok: true, kind: 'code' });
    }
    console.log(`Z3 codes: ${cases.map(([e]) => packInviteCode(e, secret)).join(" | ")}`);
  });
  it('catches a typo; refuses what it cannot pack', () => {
    const code = packInviteCode([{ ip: '203.0.113.7', port: 41844 }], secret)!;
    const i = 12, typo = code.slice(0, i) + (code[i] === 'A' ? 'B' : 'A') + code.slice(i + 1);
    expect(readJoinInput(typo)).toMatchObject({ ok: false, code: 'typo' });
    expect(packInviteCode([{ ip: 'example.com', port: 1 }], secret)).toBeNull();
    expect(packInviteCode([{ ip: '203.0.113.7', port: 0 }], secret)).toBeNull();
    expect(packInviteCode([{ ip: '203.0.113.7', port: 1 }], new Uint8Array(9))).toBeNull();
    expect(packInviteCode([{ ip: '1.1.1.1', port: 1 }, { ip: '1.1.1.2', port: 1 }, { ip: '1.1.1.3', port: 1 }], secret)).toBeNull();
  });
  it('the proofs: each side\'s is bound to both peers and the nonce; a forged host proof and a wrong key fail', async () => {
    const k = await codeKey(secret), other = await codeKey(new Uint8Array(10));
    const n = new Uint8Array(16).fill(3);
    expect(sameProof(hostProof(k, 'H', 'G', n), hostProof(k, 'H', 'G', n))).toBe(true);
    expect(sameProof(hostProof(k, 'H', 'G', n), guestProof(k, 'H', 'G', n))).toBe(false);
    expect(sameProof(hostProof(k, 'H', 'G', n), hostProof(k, 'X', 'G', n))).toBe(false);
    expect(sameProof(hostProof(k, 'H', 'G', n), hostProof(other, 'H', 'G', n))).toBe(false);
    const sealed = sealDetails(k, 'lsi3.text', (m) => new Uint8Array(m).fill(1));
    expect(openDetails(k, sealed)).toBe('lsi3.text');
    expect(openDetails(other, sealed)).toBeNull();
  });
});

/**
 * Package Z2: the invitation as a link and a typed code, with no lookup service. Pure: no socket, no process.
 * What it proves: a compact invitation reads back to exactly the payload the inviter made (so the comparison code both
 * people see is the same), a typo is caught as a typo, a changed byte that passes the check changes the comparison code,
 * and what cannot be packed is said rather than guessed. The lengths are printed for the progress note.
 */

function invitation(o: { addrs?: (peer: string) => string[]; label?: string; otherInviter?: boolean } = {}) {
  const person = createPersonKey(cryptoRandom), device = createDeviceKey(cryptoRandom), other = createDeviceKey(cryptoRandom);
  const host = device.deviceId;
  return draftInvitation({
    random: cryptoRandom, projectId: `sp_${'ab'.repeat(16)}`, ...(o.label !== undefined ? { projectLabel: o.label } : { projectLabel: 'Plan' }),
    inviter: { personId: person.personId, deviceId: o.otherInviter ? other.deviceId : host },
    host: { peerId: host, addrs: o.addrs ? o.addrs(host) : [`/ip4/203.0.113.7/tcp/41000/p2p/${host}`, `/ip4/192.168.1.20/tcp/41000/p2p/${host}`, `/ip6/2a01:4f8::20/tcp/41000/p2p/${host}`] },
    role: 'contributor', now: Date.now(),
  });
}

describe('compact invitations', () => {
  it('reads back the same invitation, by link and by typed code, with the same comparison code', () => {
    const d = invitation();
    const bytes = packInvitation(d.payload)!;
    expect(bytes).not.toBeNull();
    const link = compactLink(bytes), code = compactCode(bytes);
    console.log(`Z2 lengths: ${bytes.length} bytes; link ${link.length} characters; code ${code.replace(/-/g, '').length} characters in ${code.split('-').length} groups (public IPv4, private IPv4, global IPv6, name "Plan"); long text ${d.text.length}`);
    for (const input of [link, code, code.toLowerCase(), code.replace(/-/g, ' '), code.replace(/1/g, 'l').replace(/0/g, 'o'), ` ${link}\n`]) {
      const r = readJoinInput(input);
      expect(r.ok && r.kind).toBe('invitation');
      if (!r.ok || r.kind !== 'invitation') continue;
      expect(r.payload).toEqual((({ code: _c, ...rest }) => rest)(d.payload));
      expect(invitationCode(r.payload)).toBe(d.payload.code);
      const long = encodeInvitationText({ ...r.payload, code: invitationCode(r.payload) });
      expect(parseInvitationText(long, Date.now())).toMatchObject({ ok: true });
    }
  });

  it('catches a typo as a typo, and a change that passes the check shows as another comparison code', () => {
    const d = invitation();
    const code = compactCode(packInvitation(d.payload)!);
    const i = 30, swap = code[i] === 'A' ? 'B' : 'A';
    expect(readJoinInput(code.slice(0, i) + swap + code.slice(i + 1))).toMatchObject({ ok: false, code: 'typo' });
    // someone who changes the bytes on purpose recomputes the check: the reader takes it, and the comparison code differs
    const bytes = packInvitation({ ...d.payload, host: { ...d.payload.host, addrs: [`/ip4/198.51.100.66/tcp/1/p2p/${d.payload.host.peerId}`] } })!;
    const r = readJoinInput(compactCode(bytes));
    expect(r.ok && r.kind === 'invitation' && invitationCode(r.payload) !== d.payload.code).toBe(true);
  });

  it('keeps an inviter that is not the host, a long name and every kind of address; refuses what it cannot pack', () => {
    const d = invitation({ otherInviter: true, label: 'Ünïcode project ✓' });
    const r = readJoinInput(compactLink(packInvitation(d.payload)!));
    expect(r.ok && r.kind === 'invitation' && invitationCode(r.payload)).toBe(d.payload.code);
    expect(packInvitation(invitation({ addrs: (p) => [`/dns4/example.com/tcp/1/p2p/${p}`] }).payload)).toBeNull();
    expect(packInvitation(invitation({ addrs: (p) => [`/ip4/1.2.3.4/tcp/1/p2p/${p}/p2p-circuit`] }).payload)).toBeNull();
    // an address in another written form than the canonical one is not packed (it would read back differently)
    expect(packInvitation(invitation({ addrs: (p) => [`/ip6/2a01:04f8:0::20/tcp/1/p2p/${p}`] }).payload)).toBeNull();
    expect(canonicalAddress('/ip6/2a01:04f8:0::20/tcp/1', '12D3KooWx')).toBe('/ip6/2a01:4f8::20/tcp/1/p2p/12D3KooWx');
    expect(canonicalAddress('/ip4/1.2.3.4/tcp/0', 'x')).toBeNull();
  });

  it('reads a reconnect link, which carries no secret', () => {
    const d = invitation();
    const bytes = packReconnect(d.payload.projectId, d.payload.host.peerId, [`/ip4/198.51.100.9/tcp/42000`])!;
    const r = readJoinInput(compactLink(bytes));
    expect(r).toEqual({ ok: true, kind: 'reconnect', projectId: d.payload.projectId, host: { peerId: d.payload.host.peerId, addrs: [`/ip4/198.51.100.9/tcp/42000/p2p/${d.payload.host.peerId}`] } });
    expect(bytes.length).toBeLessThan(70);
  });

  it('the shell takes the compact link as it is (its join links accept any lsi<n>. form), so opening it opens Join', () => {
    const d = invitation();
    const link = compactLink(packInvitation(d.payload)!);
    const got = parseJoinLink(link);
    expect(got.kind).toBe('join');
    const r = got.kind === 'join' ? readJoinInput(got.text) : null;
    expect(r && r.ok && r.kind === 'invitation' && invitationCode(r.payload)).toBe(d.payload.code);
  });

  it('passes the long text through, refuses noise without repeating it', () => {
    const d = invitation();
    expect(readJoinInput(`lattice-aspect://join/${d.text}`)).toEqual({ ok: true, kind: 'long', text: d.text });
    const secretish = 'hello-this-is-not-a-code';
    const r = readJoinInput(secretish);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(secretish);
    expect(readJoinInput('lsi4.!!')).toMatchObject({ ok: false, code: 'malformed' });
    expect(readJoinInput('x'.repeat(5000))).toMatchObject({ ok: false });
  });
});
