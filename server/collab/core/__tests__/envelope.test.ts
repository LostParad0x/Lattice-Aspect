import { describe, expect, it } from 'vitest';
import { COLLAB_LIMITS } from '../../../../shared/collab/limits.js';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import { canonicalBytes, utf8 } from '../bytes.js';
import { SIGNING_DOMAINS, signBytes } from '../identity.js';
import { decodeEnvelope, encodeEnvelope, signCommand, verifyEnvelope } from '../envelope.js';
import { Harness, as, brief, join, makePerson, opaque, seededRandom } from './fixtures.js';

// Signed command envelopes and connection-bound identity (architecture record decision 10; acceptance A23): a member
// cannot act as another by editing envelope fields, and an agent must be its owner's, on its device.

function pair() {
  const random = seededRandom('envelope');
  const alice = makePerson(random, 'Alice'), bob = makePerson(random, 'Bob');
  const a = as(alice), b = as(bob);
  const h = new Harness(random, a);
  expect(brief(h.create())).toBe('accepted');
  join(h, a, b, 'contributor');
  return { h, alice, bob, a, b, random };
}
const declare = (id: string) => ({ resourceId: opaque(id), kind: 'doc', name: `Doc ${id}`, scopeId: PROJECT_SCOPE });

describe('a forged actor (A23)', () => {
  it("refuses Bob's device claiming to be Alice, however the fields are arranged", () => {
    const { h, alice, a, b } = pair();
    const aliceActor = { personId: alice.key.personId, deviceId: a.device.deviceId };
    // 1. Bob names Alice as the person, keeps his own device and delegation: the delegation names Bob
    const c1 = h.command(b, 'resource.declare', declare('x1'), { actor: { personId: alice.key.personId, deviceId: b.device.deviceId } });
    expect(brief(h.submit(signCommand(c1, b.device, b.person.delegations.get(b.device.deviceId)!), b.device.deviceId))).toBe('refused:bad-delegation');
    // 2. Bob attaches Alice's (public) delegation, still on his own device: the delegation names another device
    expect(brief(h.submit(signCommand(c1, b.device, alice.delegations.get(a.device.deviceId)!), b.device.deviceId))).toBe('refused:bad-delegation');
    // 3. Bob names Alice's device too, signs with his key, sends over his connection: the transport says it is Bob's device
    const c3 = h.command(b, 'resource.declare', declare('x3'), { actor: aliceActor });
    const forged = { command: canonicalBytes(c3), signature: signBytes(b.device.seed, SIGNING_DOMAINS.command, canonicalBytes(c3)), delegation: alice.delegations.get(a.device.deviceId)! };
    expect(brief(h.submit(forged, b.device.deviceId))).toBe('refused:wrong-peer');
    // 4. ... and if it reached the host as if over Alice's connection, the signature is not her device's
    expect(brief(h.submit(forged, a.device.deviceId))).toBe('refused:bad-signature');
    // 5. Bob replays a command Alice signed, over his own connection
    const real = h.envelope(a, h.command(a, 'resource.declare', declare('x5')));
    expect(brief(h.submit(real, b.device.deviceId))).toBe('refused:wrong-peer');
    expect(h.log.state!.resources[opaque('x1')]).toBeUndefined();
    expect(h.log.state!.resources[opaque('x3')]).toBeUndefined();
    expect(h.log.state!.resources[opaque('x5')]).toBeUndefined();
    // and the real one, from Alice's connection, is accepted
    expect(brief(h.submit(real, a.device.deviceId))).toBe('accepted');
  });

  it('refuses a command whose bytes changed after signing', () => {
    const { h, a } = pair();
    const env = h.envelope(a, h.command(a, 'resource.declare', declare('y')));
    const text = Buffer.from(env.command).toString('utf8').replace('Doc y', 'Doc z');
    expect(brief(h.submit({ ...env, command: utf8(text) }, a.device.deviceId))).toBe('refused:bad-signature');
  });
});

describe('agents belong to their owner and device (A23)', () => {
  it('refuses an agent id that is another device\'s or another person\'s, or one never offered', () => {
    const { h, random, alice, a, b } = pair();
    const second = makePerson(random, 'Spare').devices[0]!;
    const agent = { personId: alice.key.personId, deviceId: a.device.deviceId, localAgentId: 'orion' };
    expect(brief(h.send(as(alice, 0, agent), 'resource.declare', declare('a1')))).toBe('refused:agent-not-offered');
    expect(brief(h.send(a, 'agent.offer', { localAgentId: 'orion', label: 'Orion', runtime: 'claude' }))).toBe('accepted');
    expect(brief(h.send(as(alice, 0, agent), 'resource.declare', declare('a2')))).toBe('accepted');
    expect(h.log.state!.resources[opaque('a2')]).toBeDefined();
    // Alice's device claiming an agent on another device, or one of Bob's
    expect(brief(h.send(as(alice, 0, { ...agent, deviceId: second.deviceId }), 'resource.declare', declare('a3')))).toBe('refused:agent-mismatch');
    expect(brief(h.send(as(alice, 0, { ...agent, personId: b.person.key.personId }), 'resource.declare', declare('a4')))).toBe('refused:agent-mismatch');
    // Bob claiming Alice's offered agent from his own device
    expect(brief(h.send(as(b.person, 0, { ...agent, personId: b.person.key.personId, deviceId: b.device.deviceId }), 'resource.declare', declare('a5')))).toBe('refused:agent-not-offered');
    // an offered agent still cannot make its owner's decisions about access
    expect(brief(h.send(as(alice, 0, agent), 'member.role.set', { personId: b.person.key.personId, role: 'viewer' }))).toBe('rejected:not-allowed');
    expect(brief(h.send(as(alice, 0, agent), 'grant.set', { grantId: opaque('g'), grantee: { kind: 'members' }, agents: 'all', actions: ['agent.run'], scopes: [PROJECT_SCOPE], duration: { kind: 'membership' } }))).toBe('rejected:not-allowed');
  });
});

describe('envelope bytes', () => {
  it('round-trips through the wire form and refuses anything malformed', () => {
    const { h, a } = pair();
    const env = h.envelope(a, h.command(a, 'resource.declare', declare('w')));
    const decoded = decodeEnvelope(encodeEnvelope(env));
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(verifyEnvelope(decoded.envelope, { transportPeer: a.device.deviceId, now: h.now }).ok).toBe(true);
    for (const bad of ['', '{', '[]', '{"v":2}', JSON.stringify({ v: 1, command: '***', signature: 'x', delegation: {} }), JSON.stringify({ ...JSON.parse(Buffer.from(encodeEnvelope(env)).toString()), extra: 1 })]) {
      expect(decodeEnvelope(utf8(bad)), bad).toMatchObject({ ok: false, refusal: { code: 'malformed' } });
    }
  });

  it('refuses a command too large, nested too deeply, with unknown fields, or of another protocol major', () => {
    const { h, a } = pair();
    const sign = (bytes: Uint8Array) => ({ command: bytes, signature: signBytes(a.device.seed, SIGNING_DOMAINS.command, bytes), delegation: a.person.delegations.get(a.device.deviceId)! });
    const base = h.command(a, 'resource.declare', declare('big'));
    const big = { ...base, payload: { ...declare('big'), padding: 'x'.repeat(COLLAB_LIMITS.commandBytes) } };
    expect(brief(h.submit(sign(canonicalBytes(big)), a.device.deviceId))).toBe('refused:malformed');
    let deep: unknown = 'bottom';
    for (let i = 0; i < 40; i++) deep = [deep];
    expect(brief(h.submit(sign(canonicalBytes({ ...base, payload: deep })), a.device.deviceId))).toBe('refused:malformed');
    expect(brief(h.submit(sign(canonicalBytes({ ...base, sneaky: true })), a.device.deviceId))).toBe('refused:malformed');
    const newer = h.submit(sign(canonicalBytes({ ...base, protocol: { major: 2, minor: 0 }, newField: 1 })), a.device.deviceId);
    expect(newer).toMatchObject({ kind: 'refused', refusal: { code: 'protocol-major', detail: expect.stringContaining('Update') } });
    expect(() => signCommand({ ...base, payload: { padding: 'x'.repeat(COLLAB_LIMITS.commandBytes) } }, a.device, a.person.delegations.get(a.device.deviceId)!)).toThrow();
    // a device signs only commands that name it
    expect(() => signCommand(base, makePerson(h.random, 'Other').devices[0]!, a.person.delegations.get(a.device.deviceId)!)).toThrow();
  });
});
