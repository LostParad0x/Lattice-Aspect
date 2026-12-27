import { describe, expect, it } from 'vitest';
import { CORE_COMMAND_TYPES, inviteCreatePayload, scopeSetPayload } from '../../../../shared/collab/commands.js';
import { COLLAB_LIMITS } from '../../../../shared/collab/limits.js';
import { DEVICE_ID_RE, PERSON_ID_RE, jsonValueSchema, jsonWithin, labelSchema, tokenSchema } from '../../../../shared/collab/ids.js';
import { commandSchema, invitationTokenSchema, logEventSchema } from '../../../../shared/collab/protocol.js';
import { CanonicalError, canonicalJson, fromB64url, parseBoundedJson, utf8 } from '../bytes.js';
import { coreRegistry } from '../commands.js';
import { createDeviceKey, createPersonKey } from '../identity.js';
import { Harness, as, makePerson, seededRandom } from './fixtures.js';

// The shared schemas are bounded (strings, arrays, nesting) and strict, and the byte helpers refuse what they cannot
// carry faithfully.

describe('bounded, strict schemas', () => {
  it('matches the ids the keys produce', () => {
    const random = seededRandom('schemas');
    for (let i = 0; i < 20; i++) {
      expect(createDeviceKey(random).deviceId).toMatch(DEVICE_ID_RE);
      expect(createPersonKey(random).personId).toMatch(PERSON_ID_RE);
    }
  });

  it('bounds strings, arrays and nesting of every payload', () => {
    expect(labelSchema.safeParse('x'.repeat(COLLAB_LIMITS.label)).success).toBe(true);
    expect(labelSchema.safeParse('x'.repeat(COLLAB_LIMITS.label + 1)).success).toBe(false);
    expect(tokenSchema.safeParse('has/slash').success).toBe(false);
    expect(tokenSchema.safeParse('x'.repeat(161)).success).toBe(false);
    // nesting up to the bound is fine, one more level is not
    let deep: unknown = 1;
    for (let i = 0; i < COLLAB_LIMITS.depth; i++) deep = { d: deep };
    expect(jsonValueSchema.safeParse(deep).success).toBe(true);
    expect(jsonValueSchema.safeParse([deep]).success).toBe(false);
    expect(jsonValueSchema.safeParse(Array(COLLAB_LIMITS.arrayItems + 1).fill(0)).success).toBe(false);
    expect(jsonValueSchema.safeParse('x'.repeat(COLLAB_LIMITS.stringChars + 1)).success).toBe(false);
    expect(jsonWithin({ a: [1, 'two', null, true, { b: 2 }] })).toBe(true);
    expect(jsonWithin({ a: Number.NaN })).toBe(false);
    expect(jsonWithin(new Date())).toBe(false);
    expect(jsonValueSchema.safeParse(undefined).success).toBe(false);
    expect(scopeSetPayload.safeParse({ scopeId: 's', label: 'S', restricted: false, overrides: Array(COLLAB_LIMITS.overridesPerScope + 1).fill({ personId: 'pid1_' + 'a'.repeat(43), add: [], remove: [] }) }).success).toBe(false);
  });

  it('refuses fields it does not know, in commands, events, payloads and tokens', () => {
    const random = seededRandom('strict');
    const alice = makePerson(random, 'Alice'), h = new Harness(random, as(alice));
    const command = h.command(as(alice), 'project.create', { name: 'P', creatorLabel: 'Alice' });
    expect(commandSchema.safeParse(command).success).toBe(true);
    expect(commandSchema.safeParse({ ...command, admin: true }).success).toBe(false);
    expect(commandSchema.safeParse({ ...command, actor: { ...command.actor, role: 'owner' } }).success).toBe(false);
    expect(inviteCreatePayload.safeParse({ invitationId: 'i', role: 'viewer', secretHash: 'a'.repeat(64), expiresAt: 1, secret: 'leak' }).success).toBe(false);
    expect(invitationTokenSchema.safeParse({}).success).toBe(false);
    h.create();
    const event = h.log.events(0, 1)[0];
    expect(logEventSchema.safeParse(event).success).toBe(true);
    expect(logEventSchema.safeParse({ ...event, extra: 1 }).success).toBe(false);
  });

  it('registers every core command type, each once', () => {
    // later packages register their types after the core's (package 4C: documents; package 3B: the room's), each once
    expect(coreRegistry().types().slice(0, CORE_COMMAND_TYPES.length)).toEqual([...CORE_COMMAND_TYPES]);
  });
});

describe('bytes', () => {
  it('encodes one value one way', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'x'], c: undefined })).toBe('{"a":[true,null,"x"],"b":1}');
    expect(canonicalJson({ a: { d: 1, c: 2 } })).toBe(canonicalJson({ a: { c: 2, d: 1 } }));
    for (const bad of [Number.POSITIVE_INFINITY, [undefined], new Uint8Array(2), () => 1, 10n]) expect(() => canonicalJson(bad)).toThrow(CanonicalError);
  });

  it('decodes only what it would have written, within bounds', () => {
    expect(fromB64url('AQID')).toEqual(new Uint8Array([1, 2, 3]));
    expect(fromB64url('AQID=')).toBeNull();
    expect(fromB64url('AQ+D')).toBeNull();
    expect(fromB64url('AQJ')).toBeNull();
    expect(parseBoundedJson(utf8('[[[1]]]'), 100, 2)).toMatchObject({ ok: false });
    expect(parseBoundedJson(utf8('["[[[[", 1]'), 100, 2)).toMatchObject({ ok: true });
    expect(parseBoundedJson(utf8('{"a":1}'), 3, 4)).toMatchObject({ ok: false });
    expect(parseBoundedJson(new Uint8Array([0xff, 0xfe]), 10, 4)).toMatchObject({ ok: false, reason: 'not UTF-8' });
  });
});
