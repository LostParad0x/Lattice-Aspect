import { describe, expect, it } from 'vitest';
import { CollabView } from '../view.js';

// Package T2 (the live trial's re-run): after Leave, a member's page still showed the host's device connected, because the
// members came from the last status read before the project closed. Once the project is not open here, no member's
// device is shown connected.

const PID = `sp_${'ab'.repeat(16)}`;
const HOST = `12D3KooW${'H'.repeat(44)}`, ME = `12D3KooW${'M'.repeat(44)}`;
const status = () => ({
  projectId: PID, role: 'replica' as const, state: 'connected', label: 'Garden notes', members: 2,
  peers: [{ deviceId: HOST, personId: null, route: 'direct' as const }], pending: 0, drafts: 0, lastError: null,
  people: [
    { personId: `pid1_${'A'.repeat(43)}`, role: 'owner', status: 'active', label: 'Ada', labelChosenBy: 'self', devices: [{ deviceId: HOST, connection: 'connected' }] },
    { personId: `pid1_${'B'.repeat(43)}`, role: 'contributor', status: 'active', label: 'Ben', labelChosenBy: 'self', devices: [{ deviceId: ME, connection: 'connected' }] },
  ],
  peopleNext: null,
});
const connections = (v: CollabView) => v.projects.get(PID)!.people!.flatMap((p) => p.devices.map((d) => d.connection));

describe("a closed project's members are not shown connected", () => {
  it('after markClosed (the engine says the project closed)', () => {
    const v = new CollabView(() => 1000);
    v.applyStatus(status() as never);
    expect(connections(v)).toEqual(['connected', 'connected']);
    v.markClosed(PID);
    expect(connections(v)).toEqual(['disconnected', 'disconnected']);
  });

  it('after a list that says it is not open', () => {
    const v = new CollabView(() => 1000);
    v.applyStatus(status() as never);
    v.applyList([{ projectId: PID, role: 'replica', active: true, open: false, state: 'closed', label: null, ended: null }] as never);
    expect(connections(v)).toEqual(['disconnected', 'disconnected']);
  });
});
