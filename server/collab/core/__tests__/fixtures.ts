import { createHash } from 'node:crypto';
import type { Role } from '../../../../shared/collab/access.js';
import { COLLAB_PROTOCOL, type Command, type SignedStatement } from '../../../../shared/collab/protocol.js';
import { isOpaqueId, type AgentRef } from '../../../../shared/collab/ids.js';
import type { ProjectState } from '../../../../shared/collab/records.js';
import type { CommandRegistry } from '../registry.js';
import type { RandomSource } from '../bytes.js';
import { createDelegation, createDeviceKey, createPersonKey, type DeviceKey, type PersonKey } from '../identity.js';
import { newCommandId, signCommand, type SignedEnvelope } from '../envelope.js';
import { newInvitation, type NewInvitation } from '../invitations.js';
import { ProjectLog, type SubmitResult } from '../log.js';
import { MemoryLogStore } from '../store.js';

/**
 * Test fixtures for the collaboration core: a seeded random source, people with devices and delegations, and a harness
 * that builds, signs and submits commands to a log on an in-memory store with a clock the test moves. No file, no
 * network, no real clock.
 */

/** Deterministic bytes from a seed (SHA-256 in counter mode): the same seed gives the same keys and ids every run. */
export function seededRandom(seed: string): RandomSource {
  let counter = 0;
  return (n) => {
    const out = new Uint8Array(n);
    for (let at = 0; at < n; at += 32) {
      const block = createHash('sha256').update(`${seed}:${counter++}`).digest();
      out.set(block.subarray(0, Math.min(32, n - at)), at);
    }
    return out;
  };
}

export const T0 = Date.parse('2026-11-22T12:00:00.000Z');

export interface Person {
  key: PersonKey;
  label: string;
  devices: DeviceKey[];
  delegations: Map<string, SignedStatement>;
  /** The person's own statement counter (delegations and revocations share it). */
  seq: number;
}

export interface Who {
  person: Person;
  device: DeviceKey;
  agent?: AgentRef;
}

export function makePerson(random: RandomSource, label: string, now = T0): Person {
  const p: Person = { key: createPersonKey(random), label, devices: [], delegations: new Map(), seq: 0 };
  addDevice(p, random, now);
  return p;
}

export function addDevice(p: Person, random: RandomSource, now = T0, notAfter: number | null = null): DeviceKey {
  const device = createDeviceKey(random);
  p.devices.push(device);
  p.delegations.set(device.deviceId, createDelegation(p.key, { deviceId: device.deviceId, seq: ++p.seq, notBefore: now - 60_000, notAfter }));
  return device;
}

export const as = (person: Person, device = 0, agent?: AgentRef): Who => ({ person, device: person.devices[device]!, ...(agent ? { agent } : {}) });

export class Harness {
  readonly store = new MemoryLogStore();
  log: ProjectLog;
  now = T0;
  readonly projectId: string;
  readonly incarnationId: string;

  constructor(readonly random: RandomSource, readonly host: Who, options: { snapshotEvery?: number } = {}) {
    this.projectId = `sp_${Buffer.from(random(16)).toString('hex')}`;
    this.incarnationId = `inc_${Buffer.from(random(16)).toString('hex')}`;
    this.log = ProjectLog.open(this.store, { localDeviceId: host.device.deviceId, ...options });
  }

  /** Reopens the log from the store, as a restart would. */
  reopen(options: { snapshotEvery?: number } = {}): ProjectLog {
    this.log = ProjectLog.open(this.store, { localDeviceId: this.host.device.deviceId, ...options });
    return this.log;
  }

  /** A command from `who`, with the target its type names, based on the current head. */
  command(who: Who, type: string, payload: unknown, over: Partial<Command> = {}): Command {
    const actor = { personId: who.person.key.personId, deviceId: who.device.deviceId, ...(who.agent ? { agent: who.agent } : {}) };
    const base: Command = {
      protocol: { ...COLLAB_PROTOCOL }, projectId: this.projectId, incarnationId: this.incarnationId, authorityEpoch: 1,
      commandId: newCommandId(this.random), causationId: null, basisSeq: this.log.state?.head.seq ?? 0, issuedAt: this.now,
      actor, target: { type: 'none', id: 'none' }, type, payload,
    };
    const spec = this.log.registry.get(type);
    const parsed = spec?.payload.safeParse(payload);
    if (spec && parsed?.success) base.target = spec.target(parsed.data, base, { ...actor, delegationSeq: 0, delegationNotAfter: null });
    return { ...base, ...over };
  }

  envelope(who: Who, command: Command): SignedEnvelope {
    return signCommand(command, who.device, who.person.delegations.get(who.device.deviceId)!);
  }

  submit(envelope: SignedEnvelope, transportPeer: string): SubmitResult {
    return this.log.submit({ envelope, transportPeer, now: this.now });
  }

  /** Builds, signs and submits in one go, from the device it names. */
  send(who: Who, type: string, payload: unknown, over: Partial<Command> = {}): SubmitResult {
    return this.submit(this.envelope(who, this.command(who, type, payload, over)), who.device.deviceId);
  }

  create(name = 'Shared project'): SubmitResult {
    return this.send(this.host, 'project.create', { name, creatorLabel: this.host.person.label });
  }
}

/** Makes an invitation on `who`'s device and sends it; returns the invitation (with its secret) and the host's answer. */
export function invite(h: Harness, who: Who, role: Role, over: { lifetimeMs?: number; invitee?: string | null } = {}): { inv: NewInvitation; result: SubmitResult } {
  const inv = newInvitation({ random: h.random, projectId: h.projectId, inviter: { personId: who.person.key.personId, deviceId: who.device.deviceId }, role, now: h.now, lifetimeMs: over.lifetimeMs ?? 3_600_000, invitee: over.invitee ?? null });
  return { inv, result: h.send(who, 'invite.create', inv.payload) };
}

export const redeem = (h: Harness, who: Who, inv: NewInvitation, secret = inv.secret): SubmitResult =>
  h.send(who, 'invite.redeem', { invitationId: inv.invitationId, secret, label: who.person.label });

/** Invites and joins in one go; throws if either step is not accepted. */
export function join(h: Harness, inviter: Who, joiner: Who, role: Role): void {
  const { inv, result } = invite(h, inviter, role);
  if (brief(result) !== 'accepted') throw new Error(`invite: ${brief(result)}`);
  const joined = redeem(h, joiner, inv);
  if (brief(joined) !== 'accepted') throw new Error(`redeem: ${brief(joined)}`);
}

/**
 * A project with an owner, a maintainer, a contributor, a reviewer and a viewer, each on their own device. With a
 * registry, the log runs that registry (a test's probe command types beside the core ones).
 */
export function team(seed: string, registry?: CommandRegistry) {
  const random = seededRandom(seed);
  const people = { owner: makePerson(random, 'Owner'), maintainer: makePerson(random, 'Maintainer'), contributor: makePerson(random, 'Contributor'), reviewer: makePerson(random, 'Reviewer'), viewer: makePerson(random, 'Viewer') };
  const who = Object.fromEntries(Object.entries(people).map(([k, p]) => [k, as(p)])) as Record<keyof typeof people, Who>;
  const h = new Harness(random, who.owner);
  if (registry) h.log = ProjectLog.open(h.store, { localDeviceId: who.owner.device.deviceId, registry });
  if (brief(h.create()) !== 'accepted') throw new Error('the project was not created');
  for (const role of ['maintainer', 'contributor', 'reviewer', 'viewer'] as const) join(h, who.owner, who[role], role);
  const id = (w: Who) => w.person.key.personId;
  const state = () => h.log.state as ProjectState;
  return { h, who, id, state, random, people };
}

/**
 * An opaque id, as every new resource, scope and grant needs: a prefix and 32 hex characters, derived from the prefix so
 * a test can name the same one twice. An id that is already opaque is returned as it is.
 */
export const opaque = (prefix: string): string => (isOpaqueId(prefix) ? prefix : `${prefix}_${createHash('sha256').update(prefix).digest('hex').slice(0, 32)}`);

/** What a delivery answered: the outcome, or the refusal. */
export const answer = (r: SubmitResult) => (r.kind === 'outcome' ? r.outcome : r.refusal);

/** The outcome's status and code, for compact assertions. */
export function brief(result: SubmitResult): string {
  if (result.kind === 'refused') return `refused:${result.refusal.code}`;
  return result.outcome.status === 'accepted' ? 'accepted' : `rejected:${result.outcome.code}`;
}
