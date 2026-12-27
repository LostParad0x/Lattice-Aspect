import { describe, expect, it } from 'vitest';
import { COLLAB_TRANSFER_DEFAULTS } from '../../../../shared/collab/limits.js';
import type { LogEvent, ProtocolOffer } from '../../../../shared/collab/protocol.js';
import { coreRegistry } from '../commands.js';
import { coreOffer, negotiate, partitionEvents } from '../negotiate.js';

// Version negotiation (BRIEF.md 6.3; acceptance A43): a safe mode or an actionable refusal, never silently dropped state.

const local = coreOffer('Lattice Aspect test build');
const peer = (change: (o: ProtocolOffer) => void = () => {}): ProtocolOffer => { const o = structuredClone(local); change(o); return o; };
const codes = (r: ReturnType<typeof negotiate>) => (r.ok ? r.notes.map((n) => n.code) : r.reasons.map((n) => n.code));

describe('version negotiation (A43)', () => {
  it('agrees with an identical peer, in full', () => {
    expect(negotiate(local, peer())).toMatchObject({ ok: true, localMode: 'full', remoteMode: 'full', protocol: { major: 1, minor: 0 }, bounds: COLLAB_TRANSFER_DEFAULTS });
  });

  it('refuses another protocol major and says which app to update', () => {
    const r = negotiate(local, peer((o) => { o.protocol = { major: 2, minor: 0 }; }));
    expect(r).toMatchObject({ ok: false, reasons: [{ code: 'protocol-major', detail: expect.stringContaining('Update this app') }] });
    expect(negotiate(local, peer((o) => { o.protocol = { major: 0, minor: 9 }; }))).toMatchObject({ ok: false, reasons: [{ detail: expect.stringContaining('Update the other app') }] });
  });

  it('speaks the lower minor', () => {
    expect(negotiate({ ...local, protocol: { major: 1, minor: 4 } }, peer((o) => { o.protocol = { major: 1, minor: 2 }; }))).toMatchObject({ ok: true, protocol: { major: 1, minor: 2 } });
  });

  it('refuses when either side lacks a feature the other requires', () => {
    expect(codes(negotiate(local, peer((o) => { o.requires.push('docs.yjs-v2'); })))).toEqual(['missing-feature']);
    expect(codes(negotiate(local, peer((o) => { o.features = o.features.filter((f) => f !== 'envelope.v1'); })))).toEqual(['peer-missing-feature']);
  });

  it('gives the older side read-only access when it can read but not safely write, and refuses when it cannot read', () => {
    const newer = peer((o) => { o.schemas['collab.log'] = { version: 2, minReader: 1, required: true }; });
    expect(negotiate(local, newer)).toMatchObject({ ok: true, localMode: 'read-only', remoteMode: 'full' });
    expect(codes(negotiate(local, newer))).toEqual(['schema-older']);
    expect(negotiate(newer, local)).toMatchObject({ ok: true, localMode: 'full', remoteMode: 'read-only' });
    const unreadable = peer((o) => { o.schemas['collab.log'] = { version: 3, minReader: 3, required: true }; });
    expect(negotiate(local, unreadable)).toMatchObject({ ok: false, reasons: [{ code: 'schema-unreadable', detail: expect.stringContaining('Update this app') }] });
    expect(codes(negotiate(unreadable, local))).toEqual(['peer-schema-unreadable']);
  });

  it('refuses a durable schema it does not know when the peer requires it, and carries one it does not need', () => {
    expect(codes(negotiate(local, peer((o) => { o.schemas['collab.docs'] = { version: 1, minReader: 1, required: true }; })))).toEqual(['schema-unknown-required']);
    const optional = negotiate(local, peer((o) => { o.schemas['collab.presence'] = { version: 1, minReader: 1, required: false }; }));
    expect(optional).toMatchObject({ ok: true, localMode: 'full' });
    expect(codes(optional)).toEqual(['schema-unknown']);
    expect(codes(negotiate(local, peer((o) => { delete o.schemas['collab.log']; })))).toEqual(['peer-schema-unknown-required']);
  });

  it('takes the smaller transfer bounds, and refuses bounds below the floor', () => {
    const r = negotiate(local, peer((o) => { o.bounds = { frameBytes: 256 * 1024, chunkBytes: 512 * 1024, inFlightChunks: 2, bulkTransfers: 8 }; }));
    expect(r).toMatchObject({ ok: true, bounds: { frameBytes: 256 * 1024, chunkBytes: 512 * 1024, inFlightChunks: 2, bulkTransfers: 4 } });
    expect(codes(negotiate(local, peer((o) => { o.bounds.frameBytes = 1024; })))).toEqual(['bounds']);
  });

  it('refuses an unreadable offer, collecting every reason in one answer', () => {
    for (const bad of [null, 'v1', {}, { ...local, protocol: { major: '1', minor: 0 } }, { ...local, extra: true }, { ...local, features: Array(200).fill('f') }]) {
      expect(negotiate(local, bad)).toMatchObject({ ok: false, reasons: [{ code: 'malformed' }] });
    }
    const many = negotiate(local, peer((o) => { o.protocol.major = 3; o.requires.push('x.y'); o.bounds.chunkBytes = 1; }));
    expect(codes(many)).toEqual(['protocol-major', 'missing-feature', 'bounds']);
  });

  it('carries events of unknown types instead of discarding them', () => {
    const event = (type: string, seq: number) => ({ type, seq }) as unknown as LogEvent;
    const { known, unknown } = partitionEvents([event('project.create', 1), event('doc.update', 2), event('member.role.set', 3), event('task.claim', 4)], coreRegistry());
    expect(known.map((e) => e.seq)).toEqual([1, 3]);
    expect(unknown.map((e) => e.type)).toEqual(['doc.update', 'task.claim']);
  });
});
