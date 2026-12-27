import { describe, expect, it } from 'vitest';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import { seededRandom } from '../../core/__tests__/fixtures.js';
import type { MemberWork } from '../host.js';
import { MemoryReplicaStore } from '../replica.js';
import { World, randomId, seededFloat } from './sim.js';

/**
 * Package 2C, third fix pass (2026-11-22): the rule in host.ts, tested as a property. Three reviews in a row found a way
 * for a member left out of a restricted scope to learn that something happened there (a cursor's length, a notice's
 * timing, a cache key). This test runs the same seeded workload twice, identically except that one run also has hidden
 * activity, and requires the observed member's complete received traffic to be byte-identical in the two runs (every
 * message, its time, channel and bytes, sealed cursors included, nothing blanked) and the host's work on that member's
 * behalf (events read for them, snapshots built or reused, signatures verified, cursors opened) to be identical.
 *
 * The hidden activity: events in a restricted scope the observed member is not in (by the owner and by an insider, in
 * bursts, including during the member's reconnects, snapshots and catch-ups), new restricted scopes created and then
 * emptied of everyone (the core has no scope deletion), resources moved between hidden scopes, another member's access to
 * a hidden scope added and taken away, grants naming only hidden scopes (an event in the project scope that the member
 * is not sent), invitations made and cancelled (which only those who manage membership receive), and the insider's
 * presence focused on hidden resources (where the other run has no focus). The public workload: a maintainer and the
 * observed member work in the project scope and a public scope, move resources between them, the member goes offline
 * and catches up, restarts and resumes from its cursor, comes back with an empty store (a cursorless snapshot, twice in a
 * row sometimes), has its role changed (a snapshot after an access change), and quiet stretches let deduplication
 * generations pass on schedule.
 *
 * Every random choice is drawn before either run, so both runs make the same public moves at the same moments; each
 * public actor draws its ids from its own source, and hidden ids come from another. The host itself draws nothing for a
 * member (cursors are sealed deterministically), so no per-member random stream is needed to compare the runs.
 *
 * Hard limits: `SEEDS` workloads of `STEPS` steps; every `run` is bounded by the simulator's step limit and every `settle`
 * by its simulated time.
 */

const SEEDS = 16;
const STEPS = 60;

type Kind =
  | 'm-declare' | 'm-update' | 'm-move' | 'x-declare' | 'x-presence' | 'i-presence' | 'x-restart' | 'x-fresh' | 'x-role' | 'quiet' | 'x-offline' | 'x-online'
  | 'o-burst' | 'i-work' | 'o-scope' | 'o-retire' | 'o-move-hidden' | 'o-access' | 'i-grant' | 'o-invite' | 'o-cancel';
interface Step { kind: Kind; hidden: boolean; dt: number; n: number; pick: number; id: string; id2: string }

const PUBLIC: Kind[] = ['m-declare', 'm-declare', 'm-update', 'm-move', 'x-declare', 'x-declare', 'x-presence', 'i-presence', 'x-restart', 'x-fresh', 'x-role', 'quiet'];
const HIDDEN: Kind[] = ['o-burst', 'o-burst', 'i-work', 'i-work', 'o-scope', 'o-retire', 'o-move-hidden', 'o-access', 'i-grant', 'o-invite', 'o-cancel'];

/** The whole workload, drawn from the seed before either run. */
function plan(seed: string): Step[] {
  const rnd = seededFloat(`plan:${seed}`), ids = seededRandom(`ids:${seed}`);
  const steps: Step[] = [];
  let offline = 0;
  for (let i = 0; i < STEPS; i++) {
    const hidden = rnd() < 0.45;
    let kind: Kind = hidden ? HIDDEN[Math.floor(rnd() * HIDDEN.length)]! : PUBLIC[Math.floor(rnd() * PUBLIC.length)]!;
    // a stretch offline now and then: it ends a few steps later, hidden work in between
    if (!hidden && offline === 0 && rnd() < 0.12) { kind = 'x-offline'; offline = 2 + Math.floor(rnd() * 4); }
    else if (offline > 0 && --offline === 0) kind = 'x-online';
    steps.push({ kind, hidden: hidden && kind !== 'x-online', dt: 5 + Math.floor(rnd() * 400), n: 1 + Math.floor(rnd() * 40), pick: rnd(), id: randomId(ids, 'res'), id2: randomId(ids, 'scope') });
  }
  if (offline > 0) steps.push({ kind: 'x-online', hidden: false, dt: 100, n: 1, pick: 0, id: randomId(ids, 'res'), id2: randomId(ids, 'scope') });
  return steps;
}

/** One run of a workload, with or without its hidden steps: what reached the observed member, and the host's work for them. */
async function run(seed: string, withHidden: boolean): Promise<{ traffic: string[]; work: MemberWork; hiddenEvents: number; kinds: Set<string> }> {
  const w = new World(`prop:${seed}`);
  const owner = w.person('Owner');
  w.createHost(owner, { limits: { basisGenerationMs: 30_000 } });
  const M = await w.join('maintainer', w.person('Maintainer'), 'maintainer');
  const I = await w.join('insider', w.person('Insider'), 'contributor');
  const V = await w.join('viewer', w.person('Viewer'), 'viewer');
  await w.join('x', w.person('Observed'), 'contributor');
  const xId = w.replicas.get('x')!.person.key.personId;
  const project = { projectId: w.host.state.projectId, host: { peerId: w.hostNode.localPeer, addrs: ['/sim/host'] } };
  const X = () => w.replicas.get('x')!;
  // a public scope everyone holds, and a restricted one the observed member is not in, in both runs
  const setup = seededRandom(`setup:${seed}`);
  const publicScope = randomId(setup, 'scope'), hidden1 = randomId(setup, 'scope');
  w.host.submitLocal('scope.set', { scopeId: publicScope, label: 'Public room', restricted: false, overrides: [] });
  w.host.submitLocal('scope.set', { scopeId: hidden1, label: 'Hidden room', restricted: true, overrides: [{ personId: I.person.key.personId, add: [], remove: [] }] });
  const hiddenResource = randomId(setup, 'res');
  w.host.submitLocal('resource.declare', { resourceId: hiddenResource, kind: 'doc', name: 'Hidden seed', scopeId: hidden1 });
  I.session.setPresence('active', null);
  await w.net.run(3000);
  const from = w.net.clock.now, headBefore = w.host.state.head.seq;

  const publicResources: Array<{ id: string; scope: string }> = [];
  const hiddenScopes = [hidden1];
  const hiddenResources: Array<{ id: string; scope: string }> = [{ id: hiddenResource, scope: hidden1 }];
  const invitations: string[] = [];
  let viewerInHidden = false, xRole: 'contributor' | 'reviewer' = 'contributor', publicCount = 0, hiddenCount = 0;
  const kinds = new Set<string>();
  // public and hidden names are counted apart, so the public ones are the same in both runs
  const name = (p: string) => `${p} ${++publicCount}`;
  const hiddenName = (p: string) => `${p} ${++hiddenCount}`;
  const burst = (n: number) => {
    if (!withHidden) return;
    for (let k = 0; k < n; k++) {
      const r = hiddenResources[k % hiddenResources.length]!;
      w.host.submitLocal('resource.update', { resourceId: r.id, name: hiddenName(r.id.slice(-6)) });
    }
  };
  /** Hidden bursts while the member reconnects, takes its snapshot or catches up. */
  const duringReconnect = async () => { for (let k = 0; k < 6; k++) { burst(4); await w.net.run(7); } };

  for (const s of plan(seed)) {
    if (s.hidden && !withHidden) { await w.net.run(s.dt); continue; }
    kinds.add(s.kind);
    switch (s.kind) {
      case 'm-declare': {
        const scope = s.pick < 0.5 ? PROJECT_SCOPE : publicScope;
        M.session.submit('resource.declare', { resourceId: s.id, kind: 'doc', name: name('Public'), scopeId: scope });
        publicResources.push({ id: s.id, scope });
        break;
      }
      case 'm-update': {
        const r = publicResources[Math.floor(s.pick * publicResources.length)];
        if (r) M.session.submit('resource.update', { resourceId: r.id, name: name('Renamed') });
        break;
      }
      case 'm-move': {
        const r = publicResources[Math.floor(s.pick * publicResources.length)];
        if (r) { r.scope = r.scope === PROJECT_SCOPE ? publicScope : PROJECT_SCOPE; M.session.submit('resource.update', { resourceId: r.id, scopeId: r.scope }); }
        break;
      }
      case 'x-declare':
        if (X().session.state !== 'access-removed') { try { X().session.submit('resource.declare', { resourceId: s.id, kind: 'doc', name: name('Observed'), scopeId: PROJECT_SCOPE }); publicResources.push({ id: s.id, scope: PROJECT_SCOPE }); } catch { /* not joined yet after a fresh store */ } }
        break;
      case 'x-presence': {
        const r = publicResources[Math.floor(s.pick * publicResources.length)];
        X().session.setPresence(s.pick < 0.3 ? 'away' : 'active', r ? { scopeId: r.scope, resourceId: r.id } : null);
        break;
      }
      case 'i-presence': {
        // the same call in both runs; only where the focus is differs, and it is somewhere the member cannot see
        const r = hiddenResources[Math.floor(s.pick * hiddenResources.length)]!;
        I.session.setPresence('active', withHidden ? { scopeId: r.scope, resourceId: r.id } : null);
        break;
      }
      case 'x-restart': w.restartReplica('x'); await duringReconnect(); break;
      case 'x-fresh': {
        // an empty store: a cursorless subscription and a snapshot, sometimes twice in a row
        const h = X();
        h.store = new MemoryReplicaStore();
        h.options = { project };
        w.restartReplica('x');
        await duringReconnect();
        if (s.pick < 0.5) { await w.net.run(1500); h.store = new MemoryReplicaStore(); w.restartReplica('x'); await duringReconnect(); }
        break;
      }
      case 'x-role': {
        xRole = xRole === 'contributor' ? 'reviewer' : 'contributor';
        M.session.submit('member.role.set', { personId: xId, role: xRole });
        await duringReconnect();
        break;
      }
      case 'quiet': await w.net.run(31_000); break;
      case 'x-offline': w.net.partition(X().node.localPeer, w.hostNode.localPeer); break;
      case 'x-online': w.net.heal(X().node.localPeer, w.hostNode.localPeer); await duringReconnect(); break;
      // ---- hidden
      case 'o-burst': burst(s.n); break;
      case 'i-work': {
        if (s.pick < 0.5) { I.session.submit('resource.declare', { resourceId: s.id, kind: 'doc', name: hiddenName('Inside'), scopeId: hidden1 }); hiddenResources.push({ id: s.id, scope: hidden1 }); }
        else { const r = hiddenResources.find((x) => x.scope === hidden1)!; I.session.submit('resource.update', { resourceId: r.id, name: hiddenName('Inside renamed') }); }
        break;
      }
      case 'o-scope': {
        w.host.submitLocal('scope.set', { scopeId: s.id2, label: hiddenName('Hidden'), restricted: true, overrides: [{ personId: I.person.key.personId, add: [], remove: [] }] });
        w.host.submitLocal('resource.declare', { resourceId: s.id, kind: 'doc', name: hiddenName('In new hidden'), scopeId: s.id2 });
        hiddenScopes.push(s.id2);
        hiddenResources.push({ id: s.id, scope: s.id2 });
        break;
      }
      case 'o-retire': {
        const scope = hiddenScopes[hiddenScopes.length - 1]!;
        if (scope !== hidden1) w.host.submitLocal('scope.set', { scopeId: scope, label: hiddenName('Retired'), restricted: true, overrides: [] });
        break;
      }
      case 'o-move-hidden': {
        const r = hiddenResources[Math.floor(s.pick * hiddenResources.length)]!;
        const to = hiddenScopes[Math.floor(s.pick * 7919) % hiddenScopes.length]!;
        if (to !== r.scope) { w.host.submitLocal('resource.update', { resourceId: r.id, scopeId: to }); r.scope = to; }
        break;
      }
      case 'o-access': {
        viewerInHidden = !viewerInHidden;
        const overrides = [I.person.key.personId, ...(viewerInHidden ? [V.person.key.personId] : [])].map((personId) => ({ personId, add: [], remove: [] }));
        w.host.submitLocal('scope.set', { scopeId: hidden1, label: 'Hidden room', restricted: true, overrides });
        break;
      }
      case 'i-grant': I.session.submit('grant.set', { grantId: randomId(seededRandom(`grant:${s.id}`), 'grant'), grantee: { kind: 'members' }, agents: 'all', actions: ['agent.run'], scopes: [hidden1], duration: { kind: 'membership' } }); break;
      case 'o-invite': invitations.push(w.host.invite({ role: 'viewer', addrs: ['/sim/host'] }).invitationId); break;
      case 'o-cancel': { const id = invitations.shift(); if (id) w.host.submitLocal('invite.cancel', { invitationId: id }); break; }
    }
    await w.net.run(s.dt);
  }
  w.net.heal(X().node.localPeer, w.hostNode.localPeer);
  await w.net.run(15_000);
  const traffic = w.net.captured.filter((c) => c.to === X().node.localPeer && c.at >= from).map((c) => `${c.at - from} ${c.from === w.hostNode.localPeer ? 'host' : c.from} ${c.channel}:${c.kind} ${c.bytes.byteLength} ${Buffer.from(c.bytes).toString('utf8')}`);
  return { traffic, work: w.host.workFor(xId), hiddenEvents: w.host.state.head.seq - headBefore, kinds };
}

/** What a run's traffic covered, so a pass is known to have exercised the paths that leaked before. */
function coverage(traffic: string[]): { deliveries: number; snapshots: number; cursors: number } {
  const text = traffic;
  return { deliveries: text.filter((m) => m.includes('"t":"deliver"')).length, snapshots: text.filter((m) => m.includes('"k":"snap-begin"')).length, cursors: text.reduce((n, m) => n + (m.match(/s3\./g)?.length ?? 0), 0) };
}

describe('the rule as a property: what reaches a member does not depend on what they cannot see', () => {
  const seeds = Array.from({ length: SEEDS }, (_, i) => `seed-${i}`);
  it.each(seeds)('%s: byte-identical traffic and identical work for the observed member, with and without hidden activity', async (seed) => {
    const without = await run(seed, false), withHidden = await run(seed, true);
    // the hidden runs really did more, and the observed member's stream covered the paths that leaked before
    expect(withHidden.hiddenEvents - without.hiddenEvents).toBeGreaterThan(20);
    const cov = coverage(without.traffic);
    expect(cov.deliveries).toBeGreaterThan(3);
    expect(cov.cursors).toBeGreaterThan(3);
    expect(withHidden.traffic.length).toBe(without.traffic.length);
    for (let i = 0; i < without.traffic.length; i++) expect(withHidden.traffic[i], `${seed}, message ${i}`).toBe(without.traffic[i]);
    expect(withHidden.work).toEqual(without.work);
  }, 60_000);

  it('across the seeds, the workloads covered snapshots, catch-ups, restarts, empty stores and every kind of hidden activity', async () => {
    const kinds = new Set<string>();
    let snapshots = 0;
    for (const seed of seeds.slice(0, 4)) {
      const r = await run(seed, true);
      for (const k of r.kinds) kinds.add(k);
      snapshots += coverage(r.traffic).snapshots;
    }
    expect(snapshots).toBeGreaterThan(4);
    for (const k of ['x-restart', 'x-fresh', 'x-role', 'x-offline', 'o-burst', 'i-work', 'o-scope', 'o-access', 'i-grant', 'o-invite']) expect(kinds, k).toContain(k);
  }, 60_000);
});
