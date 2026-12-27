import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Package Z2's page: sharing and joining with nothing to set up. The routes are stood in at the request boundary, as in
 * flows.test.ts, and each screen is rendered as markup (no DOM in these tests). What it proves: Share makes the
 * invitation by itself, reached automatically, and says the router sentence once; the invitation shows the link, the
 * typed code and the comparison code; the router's every answer and the firewall's prompt are said in plain words, with
 * what works instead when this network cannot host; Join takes a link or a code, says a typo as a typo and offers to
 * reconnect with a host's reconnect link; Connection keeps today's settings under Advanced with the router switch.
 */
const h = vi.hoisted(() => {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  const answers: Array<(c: { method: string; url: string; body: unknown }) => unknown> = [];
  return { calls, answers };
});
vi.mock('../../api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../api');
  return {
    ...actual,
    approvalToken: async () => 'tok-1',
    request: async (method: string, url: string, body?: unknown) => {
      h.calls.push({ method, url, body });
      const next = h.answers.shift();
      if (!next) throw new Error(`no stand-in answer for ${method} ${url}`);
      return next({ method, url, body });
    },
  };
});

import { ApiError } from '../../api';
import { collabApi } from '../api';
import { joinRefusalWords, makeInvitation, refusalOf } from '../flows';
import { AUTO_INVITE, InviteBody, JoinBody, ReachNote, ShareBody } from '../Dialogs';
import { SettingsForm, draftOf, settingsInput } from '../ConnectionView';
import { ROUTER_SENTENCE, firewallWords, reachWords } from '../words';
import type { CollabConnectionView, CollabReachSummary } from '@shared/collab/api';

const PROJECT = 'sp_' + 'ab'.repeat(16);
const reply = (v: unknown) => () => v;
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const noop = () => undefined;
const reach = (over: Partial<CollabReachSummary> = {}): CollabReachSummary => ({ automatic: true, mapping: true, state: 'off', protocol: null, external: null, reason: null, routerAddress: null, firewall: 'unknown', globalIpv6: 0, pinholes: 0, sameNetwork: 1, ...over });
const connection = (over: Partial<CollabConnectionView> = {}): CollabConnectionView => ({
  settings: { lan: { enabled: false, addresses: [], port: 0 }, nearby: false, relayOnly: false, relays: [], rendezvous: null }, saved: false, grant: 'not set', grantNote: null,
  interfaces: [{ name: 'Ethernet', address: '192.168.1.20', family: 'IPv4', loopback: false, linkLocal: false, selectable: true, note: null }],
  network: null, note: 'Saving opens nothing.', nearbyState: { state: 'off', note: null }, reach: reach(), ...over,
});

beforeEach(() => { h.calls.length = 0; h.answers.length = 0; });
afterEach(() => { expect(h.answers.length, 'every stand-in answer was used').toBe(0); });

describe('share: the link and the code with nothing to choose', () => {
  it('the preview says the router sentence; the invitation Share makes is a contributor reached automatically', async () => {
    const preview = { localProjectId: 'proj_1', localName: 'Atlas', name: 'Atlas', memberRole: 'owner' as const, alreadyShared: null, identity: 'ready' as const, listens: false as const, what: ['This PC hosts it.'], content: { shared: false as const, note: 'Nothing from the project\'s folder is shared yet.' } };
    const shown = html(createElement(ShareBody, { step: 'preview', projects: [{ id: 'proj_1', name: 'Atlas' }], localProjectId: 'proj_1', name: '', preview, answer: null, problem: null, onPick: noop, onName: noop }));
    expect(shown).toContain(ROUTER_SENTENCE.replace(/’/g, '’'));
    expect(shown).toContain('a link and an invite code');
    expect(AUTO_INVITE).toEqual({ role: 'contributor', lifetimeMinutes: 15, route: { kind: 'auto' } });
    h.answers.push(reply({ invitationId: 'inv_1' }));
    await makeInvitation(collabApi, PROJECT, AUTO_INVITE, 'key-auto-1');
    expect(h.calls[0]).toMatchObject({ method: 'POST', url: `/api/collab/projects/${PROJECT}/invitations`, body: { role: 'contributor', lifetimeMinutes: 15, route: { kind: 'auto' }, requestKey: 'key-auto-1' } });
  });

  it('the Invite form reaches automatically, with the old choices folded under Advanced', () => {
    const out = html(createElement(InviteBody, { form: AUTO_INVITE, connection: connection(), answer: null, problem: null, onForm: noop }));
    expect(out).toContain(ROUTER_SENTENCE);
    expect(out).toContain('Advanced: how they connect');
    expect(out).toMatch(/<details class="shp-details">/); // closed while automatic
    expect(out).toContain('Automatically');
  });
});

describe('the router and the firewall in plain words', () => {
  it('every state has its words; when this network cannot host, what works instead is listed', () => {
    expect(reachWords(reach({ state: 'mapped', protocol: 'upnp', external: '/ip4/203.0.113.7/tcp/41000' }))).toMatchObject({ tone: 'ok', elsewhere: false, lines: [expect.stringContaining('UPnP')] });
    expect(reachWords(reach({ state: 'trying' })).title).toBe('Asking your router…');
    expect(reachWords(reach({ state: 'off' })).lines).toEqual([ROUTER_SENTENCE]);
    const cases: Array<[CollabReachSummary['reason'], string]> = [
      ['shared-address', 'shares one public address among many customers'], ['double-nat', 'behind another router'], ['refused', 'would not forward a port'],
      ['no-router', 'No router answered'], ['no-public-address', 'did not say a public address'],
    ];
    for (const [reason, words] of cases) {
      const w = reachWords(reach({ state: 'unavailable', reason, routerAddress: reason === 'shared-address' ? '100.64.0.9' : null }));
      expect([reason, w.tone, w.elsewhere, w.lines[0]!.includes(words), w.lines[1]]).toEqual([reason, 'warn', true, true, 'People on the same network as this PC can still join.']);
    }
    expect(reachWords(reach({ state: 'unavailable', reason: 'shared-address', routerAddress: '100.64.0.9' })).lines[0]).toContain('100.64.0.9');
    expect(reachWords(reach({ mapping: false })).title).toBe('Only people on this network can join');
    const note = html(createElement(ReachNote, { reach: reach({ state: 'unavailable', reason: 'double-nat', firewall: 'blocked' }) }));
    for (const s of ['What works instead', 'The other person shares the project instead', 'Hosting tab', 'Tailscale', 'Allow an app through firewall']) expect(note, s).toContain(s);
    expect(firewallWords('prompt')).toContain('Windows asks once');
    expect(firewallWords('allowed')).toBeNull();
    expect(firewallWords('off')).toBeNull();
  });
});

describe('join: a link or a code; a typo; a reconnect link', () => {
  it('the paste step asks for a link or a code, says a typo as a typo, and offers Reconnect for a host\'s reconnect link', async () => {
    const out = html(createElement(JoinBody, { step: 'paste', text: '', preview: null, choice: { kind: 'new', name: '', folder: '' }, projects: [], problem: null, fromLink: false, joined: null, onText: noop, onChoice: noop }));
    expect(out).toContain('Invitation link or code');
    expect(joinRefusalWords({ message: 'x', code: 'INVITATION_TYPO' })).toContain('has a typo');
    const r = refusalOf(new ApiError('This is a reconnect link.', 409, 'RECONNECT_LINK', undefined, { projectId: PROJECT }));
    expect(r).toMatchObject({ code: 'RECONNECT_LINK', projectId: PROJECT });
    const again = html(createElement(JoinBody, { step: 'paste', text: 'x', preview: null, choice: { kind: 'new', name: '', folder: '' }, projects: [], problem: r, fromLink: false, joined: null, onText: noop, onChoice: noop }));
    expect(again).toContain('This is a reconnect link from a project’s host.');
    h.answers.push(reply({ projectId: PROJECT, state: 'reconnecting', stateLabel: 'Reconnecting' }), reply({ link: 'lattice-aspect://join/lsi4.X', code: 'XXXX', addresses: 1 }));
    await collabApi.reconnect('  lattice-aspect://join/lsi4.X ');
    await collabApi.reconnectLink(PROJECT);
    expect(h.calls.map((c) => [c.method, c.url])).toEqual([['POST', '/api/collab/join/reconnect'], ['GET', `/api/collab/projects/${PROJECT}/reconnect-link`]]);
  });
});

describe('Connection: automatic, with today\'s settings under Advanced', () => {
  it('says it chooses by itself, keeps the router switch under Advanced, and sends it', () => {
    const view = connection();
    const draft = { ...draftOf(view.settings), routerMapping: false };
    const out = html(createElement(SettingsForm, { view, draft, problem: null, saved: false, busy: false, onDraft: noop, onSave: noop }));
    for (const s of ['chooses how this PC is reached', 'Advanced', 'Ask my router to let invited people reach this PC', 'Relay addresses']) expect(out, s).toContain(s);
    const checked = settingsInput(draft);
    expect(checked.ok && checked.input.routerMapping).toBe(false);
    expect(draftOf({ ...view.settings }).routerMapping).toBe(true);
  });
});

describe('package Z3: the short invite code first', () => {
  it('Share shows the code with Copy, the same-network code when there is one, then "or send a link", then the comparison code', () => {
    const answer = {
      invitationId: 'inv_1', text: 'lsi3.x', code: '4821 0937 5560', expiresAt: Date.now() + 60_000, role: 'contributor' as const, route: 'auto' as const, reachableAt: [], rendezvous: false, connectionChanged: false, once: 'once',
      link: 'lattice-aspect://join/lsi4.LINK', inviteCode: '3JR0-E43T-6X01-081G-8186-0W40-J2MY', inviteCodeLocal: '5JR0-E43T-6X60-N00H-98VM-0410-6105-0R3G-G28A-W000', reach: reach({ state: 'mapped', protocol: 'pcp', external: '/ip4/203.0.113.7/tcp/41844' }),
    };
    const out = html(createElement(InviteBody, { form: AUTO_INVITE, connection: undefined, answer, problem: null, onForm: noop }));
    const at = (s: string) => out.indexOf(s);
    expect(at('3JR0-E43T-6X01-081G-8186-0W40-J2MY')).toBeGreaterThan(-1);
    expect(at('3JR0-E43T-6X01-081G-8186-0W40-J2MY')).toBeLessThan(at('If they are on the same network as you'));
    expect(at('If they are on the same network as you')).toBeLessThan(at('Or send a link'));
    expect(at('Or send a link')).toBeLessThan(at('Comparison code'));
    expect(out).toContain('Copy code');
    // with no local code, no same-network line; the 72-group code is gone everywhere
    const plain = html(createElement(InviteBody, { form: AUTO_INVITE, connection: undefined, answer: { ...answer, inviteCodeLocal: null }, problem: null, onForm: noop }));
    expect(plain).not.toContain('same network as you');
    expect(plain).not.toContain('groups of four');
  });

  it('Join takes the code in the one box; an unknown code is said in one sentence for every reason', () => {
    const out = html(createElement(JoinBody, { step: 'paste', text: '3JR0-E43T-6X01-081G-8186-0W40-J2MY', preview: null, choice: { kind: 'new', name: '', folder: '' }, projects: [], problem: { message: 'x', code: 'INVITATION_UNKNOWN' }, fromLink: false, joined: null, onText: noop, onChoice: noop }));
    expect(out).toContain('Invitation link or code');
    expect(out).toContain('does not lead to an open invitation: it may be mistyped, already used, cancelled or expired');
  });
});
