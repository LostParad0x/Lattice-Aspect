import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Package 3A's flows with the routes stood in at the request boundary (client/src/api.ts request and approvalToken): what
 * each step sends, with the approval token on every change, and what each step's screen shows. The client tests run in
 * Node with no DOM (the repository has no jsdom), so a flow is driven through its step functions and each step's screen
 * is rendered as markup.
 */
const h = vi.hoisted(() => {
  const calls: Array<{ method: string; url: string; body: unknown; headers?: Record<string, string> }> = [];
  const answers: Array<(c: { method: string; url: string; body: unknown }) => unknown> = [];
  return { calls, answers };
});
vi.mock('../../api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../api');
  return {
    ...actual,
    approvalToken: async () => 'tok-1',
    request: async (method: string, url: string, body?: unknown, headers?: Record<string, string>) => {
      const c = { method, url, body, ...(headers ? { headers } : {}) };
      h.calls.push(c);
      const next = h.answers.shift();
      if (!next) throw new Error(`no stand-in answer for ${method} ${url}`);
      return next(c);
    },
  };
});

import { ApiError } from '../../api';
import { collabApi } from '../api';
import { detailQuery, heldValues, identityQuery, projectsQuery } from '../data';
import {
  afterJoin, afterLeave, checkName, checkPassphrase, commitImport, forgetProject, inviteProblems, joinDestination, joinRefusalWords, leaveQuestion, makeInvitation, otherActiveMembers, previewFloor, previewImport,
  previewJoin, raiseFloor, refusalOf, relayReady, voidedNames,
} from '../flows';
import { collabRequestWaiting, requestCollab, takeCollabRequest, LINK_HOLD_MS } from '../requests';
import { handleJoinLink } from '../JoinLinks';
import { CreateForm, BackupBody, ImportBody, IdentityCard, confirmOf } from '../IdentityView';
import { FloorBody, InviteBody, JoinBody, ShareBody } from '../Dialogs';
import { useApp } from '../../store';
import type { CollabConnectionView, CollabInvitationAnswer, CollabJoinPreview, CollabProjectDetail } from '@shared/collab/api';
import type { IdentityFloorPreview } from '@shared/collab/identity-api';

const PROJECT = 'sp_' + 'ab'.repeat(16);
const DEV = '12D3KooW' + 'D'.repeat(44);
const PERSON = 'pid1_' + 'P'.repeat(43);
const reply = (v: unknown) => () => v;
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const noop = () => undefined;
const changes = () => h.calls.filter((c) => c.method !== 'GET');

beforeEach(() => { h.calls.length = 0; h.answers.length = 0; });
afterEach(() => { expect(h.answers.length, 'every stand-in answer was used').toBe(0); });

describe('every change carries the approval token; reads do not need it', () => {
  it('a share, an unlock and a leave each send x-agentic-os-approval', async () => {
    h.answers.push(reply({ projectId: PROJECT }), reply({ unlocked: true }), reply({ left: true }));
    await collabApi.share('proj_1', undefined, 'key-12345678');
    await collabApi.unlock();
    await collabApi.leave(PROJECT);
    expect(changes().every((c) => c.headers?.['x-agentic-os-approval'] === 'tok-1')).toBe(true);
  });
});

describe('create an identity', () => {
  it('the name is checked as it is typed, with the service\'s own rules', () => {
    expect(checkName('')).toMatchObject({ ok: false, empty: true });
    expect(checkName('Robin\u202e')).toMatchObject({ ok: false, empty: false });
    expect(checkName('  Ada  ')).toEqual({ ok: true, value: 'Ada' });
    expect(html(createElement(CreateForm, { name: 'a\u0007', deviceLabel: '', problem: null, busy: false, onName: noop, onDevice: noop, onSubmit: noop }))).toContain('control characters');
    const ok = html(createElement(CreateForm, { name: 'Ada', deviceLabel: '', problem: null, busy: false, onName: noop, onDevice: noop, onSubmit: noop }));
    expect(ok).toContain('This name can be used');
    expect(ok).not.toMatch(/<button[^>]*disabled[^>]*>Create my identity/);
  });
  it('sends the checked name, and the state card says the next step for each state', async () => {
    h.answers.push(reply({ state: 'ready' }));
    await collabApi.create('Ada', 'Desk PC');
    expect(h.calls[0]).toMatchObject({ method: 'POST', url: '/api/collab/identity/create', body: { displayName: 'Ada', deviceLabel: 'Desk PC' } });
    expect(html(createElement(IdentityCard, { state: 'locked', onAction: noop }))).toContain('>Unlock<');
    const partial = html(createElement(IdentityCard, { state: 'partial', status: { state: 'partial', recovery: ['restore', 'fresh'] } as never, onAction: noop }));
    expect(partial).toContain('Restore from a backup');
    expect(partial).not.toContain('Make a new key for this device');
  });
});

describe('backup', () => {
  it('the passphrase: its minimum, entered twice, said as it is typed', () => {
    expect(checkPassphrase('short', 'short')[0]).toMatch(/At least 12 characters \(5 so far\)/);
    expect(checkPassphrase('long enough passphrase', '')).toEqual(['Enter it a second time.']);
    expect(checkPassphrase('long enough passphrase', 'long enough passphrasx')).toEqual(['The two passphrases differ.']);
    expect(checkPassphrase('long enough passphrase', 'long enough passphrase')).toEqual([]);
  });
  it('the form says a lost passphrase cannot be recovered and the backup holds the person key only', () => {
    const out = html(createElement(BackupBody, { pass: '', again: '', problem: null, onPass: noop, onAgain: noop }));
    expect(out).toContain('A lost passphrase cannot be recovered');
    expect(out).toContain('holds your person key only');
    expect(out).toContain('type="password"');
  });
});

describe('import a device authorisation: preview first, then commit bound to the issuer shown', () => {
  it('previews (keeping nothing), shows the issuer and the comparison code, then imports with that person', async () => {
    const preview = { personId: PERSON, fingerprint: 'ABCD-EFGH-JKMN-PQRS', deviceId: DEV, delegationSeq: 3, offeredName: 'Ada' };
    h.answers.push(reply(preview), reply({ state: 'ready' }));
    const p = await previewImport(collabApi, '  LDG1-xyz  ');
    expect(h.calls[0]).toMatchObject({ url: '/api/collab/identity/devices/import/preview', body: { code: 'LDG1-xyz' } });
    const shown = html(createElement(ImportBody, { preview: p, problem: null, own: null }));
    for (const s of ['PPPP…PPPP', 'ABCD', 'PQRS', 'Import only if the two are the same', 'not checked']) expect(shown, s).toContain(s);
    await commitImport(collabApi, 'LDG1-xyz', p);
    expect(h.calls[1]).toMatchObject({ url: '/api/collab/identity/devices/import', body: { code: 'LDG1-xyz', personId: PERSON } });
  });
});

describe('share and invite', () => {
  const connection = (over: Partial<CollabConnectionView> = {}): CollabConnectionView => ({
    settings: { lan: { enabled: false, addresses: [], port: 0 }, nearby: false, relayOnly: false, relays: [], rendezvous: null }, saved: false, grant: 'not set', grantNote: null,
    interfaces: [
      { name: 'Ethernet', address: '192.168.1.20', family: 'IPv4', loopback: false, linkLocal: false, selectable: true, note: null },
      { name: 'Loopback', address: '127.0.0.1', family: 'IPv4', loopback: true, linkLocal: false, selectable: true, note: null },
      { name: 'Ethernet', address: 'fe80::1', family: 'IPv6', loopback: false, linkLocal: true, selectable: false, note: null },
    ], network: null, note: 'Saving opens nothing.', nearbyState: { state: 'off', note: null },
    reach: { automatic: true, mapping: true, state: 'off', protocol: null, external: null, reason: null, routerAddress: null, firewall: 'unknown', globalIpv6: 0, pinholes: 0, sameNetwork: 1 }, ...over,
  });
  it('the preview says plainly that nothing of the folder is shared yet, then the share is made with one request key', async () => {
    h.answers.push(reply({ localProjectId: 'proj_1', localName: 'Atlas', name: 'Atlas', memberRole: 'owner', alreadyShared: null, identity: 'ready', listens: false, what: ['This PC hosts it.'], content: { shared: false, note: 'Nothing from the project\'s folder is shared yet.' } }));
    const preview = await collabApi.previewShare('proj_1');
    const shown = html(createElement(ShareBody, { step: 'preview', projects: [{ id: 'proj_1', name: 'Atlas' }], localProjectId: 'proj_1', name: '', preview, answer: null, problem: null, onPick: noop, onName: noop }));
    expect(shown).toContain('Nothing from the project&#x27;s folder is shared yet.');
    expect(shown).toContain('This PC hosts it.');
    h.answers.push(reply({ projectId: PROJECT, name: 'Atlas' }), reply({ projectId: PROJECT, name: 'Atlas' }));
    await collabApi.share('proj_1', 'Atlas', 'same-key-123');
    await collabApi.share('proj_1', 'Atlas', 'same-key-123');
    expect(h.calls.slice(1).map((c) => (c.body as { requestKey: string }).requestKey)).toEqual(['same-key-123', 'same-key-123']);
  });
  it('the invitation form: roles each with a line, loopback marked, link-local not choosable, the relay only when set up, the firewall said', () => {
    const form = { role: 'contributor' as const, lifetimeMinutes: 15, route: { kind: 'lan' as const, addresses: [] as string[] } };
    const out = html(createElement(InviteBody, { form, connection: connection(), answer: null, problem: null, onForm: noop }));
    for (const s of ['Contributor', 'Reviewer', 'Viewer', 'Maintainer', 'Reaches this PC only', 'cannot be used for an invitation', 'Not available: set the relay', 'firewall', '15 minutes (default)']) expect(out, s).toContain(s);
    expect(inviteProblems(form, connection())).toEqual(['Choose at least one address of this PC for the other person to reach.']);
    expect(relayReady(connection())).toBe(false);
    expect(relayReady(connection({ grant: 'set', settings: { lan: { enabled: false, addresses: [], port: 0 }, nearby: false, relayOnly: false, relays: ['/dns4/r.example.com/tcp/443/wss/p2p/x'], rendezvous: 'https://r.example.com' } }))).toBe(true);
  });
  it('the invitation is shown once: its text, a copy button, the code large and grouped, the read-out sentence; then nothing of it stays anywhere', async () => {
    const answer: CollabInvitationAnswer = {
      invitationId: 'inv_1', text: 'lsi2.SECRETTEXTabcdef', code: '1234 5678 9012', expiresAt: Date.now() + 15 * 60_000, role: 'contributor', route: 'lan', reachableAt: ['192.168.1.20'], rendezvous: false, connectionChanged: false, once: 'This is the only time it is shown.',
      link: 'lattice-aspect://join/lsi4.SECRETLINKabc', inviteCode: 'SECR-ETCO-DE12-3456-789A-BCDE-FGHJ', inviteCodeLocal: null, reach: { automatic: true, mapping: true, state: 'mapped', protocol: 'pcp', external: '/ip4/203.0.113.7/tcp/41000', reason: null, routerAddress: null, firewall: 'prompt', globalIpv6: 0, pinholes: 0, sameNetwork: 1 },
    };
    h.answers.push(reply(answer));
    const got = await makeInvitation(collabApi, PROJECT, { role: 'contributor', lifetimeMinutes: 15, route: { kind: 'lan', addresses: ['192.168.1.20'] } }, 'invite-key-1');
    expect(h.calls[0]).toMatchObject({ method: 'POST', url: `/api/collab/projects/${PROJECT}/invitations`, body: { role: 'contributor', lifetimeMinutes: 15, route: { kind: 'lan', addresses: ['192.168.1.20'] }, requestKey: 'invite-key-1' } });
    const shown = html(createElement(InviteBody, { form: { role: 'contributor', lifetimeMinutes: 15, route: { kind: 'lan', addresses: [] } }, connection: connection(), answer: got, problem: null, onForm: noop }));
    // package Z2: the link first, the typed code, the comparison code, the router's answer in plain words and the firewall's one prompt
    // package Z3: the invite code first, then "or send a link", then the comparison code
    expect(shown.indexOf('SECR-ETCO-DE12-3456-789A-BCDE-FGHJ')).toBeLessThan(shown.indexOf('Or send a link'));
    expect(shown.indexOf('Or send a link')).toBeLessThan(shown.indexOf('Comparison code'));
    expect(shown).not.toContain('groups of four');
    for (const s of ['lattice-aspect://join/lsi4.SECRETLINKabc', 'Copy link', 'Send this invite code', 'Copy code', '>1234<', '>5678<', '>9012<', 'over another channel', 'shown this once',
      'People on other networks can reach this PC', '203.0.113.7, port 41000', 'Windows asks once', 'The full invitation text', 'lsi2.SECRETTEXTabcdef']) expect(shown, s).toContain(s);
    expect(shown).not.toContain('now listen on exactly the addresses you chose');
    // the reads the page makes after: the list, the project, the identity; none returns the text, and no store keeps it
    h.answers.push(reply({ engine: { state: 'ready', reason: null }, identity: 'ready', network: null, projects: [], live: { sessions: 0, unsent: 0 }, lastError: null }));
    h.answers.push(reply({ projectId: PROJECT, invitations: [{ invitationId: 'inv_1', role: 'contributor', route: 'lan', createdAt: 1, expiresAt: 2, state: 'open' }] }));
    h.answers.push(reply({ state: 'ready' }));
    vi.stubGlobal('window', { setTimeout: (f: () => void) => { void f; return 0; }, clearTimeout: noop });
    try {
      projectsQuery.refresh(); detailQuery(PROJECT).refresh(); identityQuery.refresh();
      for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
    } finally { vi.unstubAllGlobals(); }
    const everything = JSON.stringify([heldValues(), useApp.getState()]);
    expect(everything).not.toContain('SECRETTEXT');
    expect(everything).not.toContain('SECRETLINK');
    expect(everything).not.toContain('SECR-ETCO');
    expect(everything).not.toContain('1234 5678 9012');
    expect(collabRequestWaiting()).toBe(false);
  });
  it('a repeated invitation (ALREADY_SHOWN) says it cannot be shown again and offers to cancel it and make a new one; the id comes through, never a text', () => {
    const r = refusalOf(new ApiError('This invitation was already shown once.', 409, 'ALREADY_SHOWN', undefined, { invitationId: 'inv_seen_1' }));
    expect(r).toEqual({ message: 'This invitation was already shown once.', code: 'ALREADY_SHOWN', invitationId: 'inv_seen_1' });
    const out = html(createElement(InviteBody, { form: { role: 'contributor', lifetimeMinutes: 15, route: { kind: 'lan', addresses: ['192.168.1.20'] } }, connection: connection(), answer: null, problem: r, onForm: noop }));
    expect(out).toContain('This invitation was already shown, and cannot be shown again.');
    expect(out).toContain('cancel it and make a new one');
  });
});

describe('the third passes\' answers in the flows', () => {
  it('HAS_MEMBERS carries how many others hold the project; leaving a hosted project says who waits', () => {
    expect(refusalOf(new ApiError('2 other people are still members.', 409, 'HAS_MEMBERS', undefined, { otherMembers: 2 }))).toMatchObject({ code: 'HAS_MEMBERS', otherMembers: 2 });
    expect(refusalOf(new ApiError('x', 409, 'HAS_MEMBERS', undefined, { otherMembers: -1, invitationId: 'bad id with spaces' }))).toEqual({ message: 'x', code: 'HAS_MEMBERS' });
    expect(leaveQuestion('Atlas', false, null)).toMatchObject({ title: 'Leave “Atlas”?', confirmLabel: 'Leave “Atlas”' });
    const host = leaveQuestion('Atlas', true, 2);
    expect(host).toMatchObject({ title: 'Stop hosting “Atlas”?', confirmLabel: 'Stop hosting' });
    expect(host.message).toMatch(/2 other members cannot sync until you open it again here.*move hosting to another device first/);
    expect(afterLeave('Atlas', { projectId: PROJECT, left: true, otherMembers: 1, note: 'One other member holds this project through this PC and cannot sync until you open it again here.' })).toMatch(/^Stopped syncing “Atlas” on this PC\. One other member/);
    const people = [{ you: true, status: 'active' }, { you: false, status: 'active' }, { you: false, status: 'left' }] as never;
    expect(otherActiveMembers(people)).toBe(1);
    expect(otherActiveMembers(null)).toBeNull();
  });
  it('a join that was already done, or that kept drafts from before, says so', () => {
    expect(afterJoin({})).toEqual([]);
    expect(afterJoin({ recovered: true })).toEqual(['This was already done: the join began before the Shared projects engine stopped, and it is there.']);
    expect(afterJoin({ keptDrafts: 3 })).toEqual(['3 of your earlier changes the host never accepted were kept as drafts.']);
    expect(joinRefusalWords({ message: 'x', code: 'IN_DOUBT' })).toMatch(/could not tell whether this join happened/);
    expect(joinRefusalWords({ message: 'x', code: 'KEY_REUSED' })).toMatch(/nothing was done/);
  });
  it('attaching a held project sends its destination with the approval token', async () => {
    h.answers.push(reply({ projectId: PROJECT, localProjectId: 'proj_9', localName: 'Atlas' }));
    await collabApi.attach(PROJECT, { kind: 'attach', localProjectId: 'proj_9' });
    expect(h.calls[0]).toMatchObject({ method: 'POST', url: `/api/collab/projects/${PROJECT}/attach`, body: { destination: { kind: 'attach', localProjectId: 'proj_9' } }, headers: { 'x-agentic-os-approval': 'tok-1' } });
  });
  it('the next page of members is the detail read again with peopleAfter', async () => {
    h.answers.push(reply({ people: [], peopleNext: null }));
    await collabApi.projectPeople(PROJECT, PERSON);
    expect(h.calls[0]).toMatchObject({ method: 'GET', url: `/api/collab/projects/${PROJECT}?peopleAfter=${PERSON}` });
  });
});

describe('identity: the third pass\'s states and hints', () => {
  const blocked = { state: 'blocked', personId: null, deviceId: null, confirmNeeded: true, recovery: ['restore', 'fresh', 'prepare-device'], blocked: { reason: 'not-a-file', path: 'collab/identity/identity.json', code: 'EISDIR', entry: 'E'.repeat(43) } } as never;
  it('held: one sentence and Try again only; a folder on the way: which folder, that Lattice Aspect will not move it, Try again only', () => {
    const held = html(createElement(IdentityCard, { state: 'held', status: { state: 'held', recovery: ['retry'], problems: [{ file: 'device-key', path: 'collab/identity/device-key.1.json', failure: 'held', code: 'EBUSY' }] } as never, onAction: noop }));
    expect(held).toContain('A file of your identity is held open');
    expect(held).toContain('This PC’s device key (collab/identity/device-key.1.json, in Lattice Aspect’s data folder) is held open by another program (EBUSY).');
    expect(held.match(/<button[^>]*>([^<]+)<\/button>/g)!.map((b) => b.replace(/<[^>]+>/g, ''))).toEqual(['Try again']);
    const folder = html(createElement(IdentityCard, { state: 'blocked-folder', status: { state: 'blocked', recovery: ['retry'], blocked: { reason: 'folder', path: 'collab/identity', code: 'ENOTDIR', entry: 'E'.repeat(43) } } as never, onAction: noop }));
    expect(folder).toContain('The folder collab/identity, in Lattice Aspect’s data folder, is the problem (ENOTDIR). Lattice Aspect will not move it.');
    expect(folder.match(/<button[^>]*>([^<]+)<\/button>/g)!.map((b) => b.replace(/<[^>]+>/g, ''))).toEqual(['Try again']);
  });
  it('unreadable names which key; a blocked identity\'s confirm carries the exact entry shown', () => {
    const out = html(createElement(IdentityCard, { state: 'unreadable', status: { state: 'unreadable', recovery: ['restore', 'fresh'], problems: [{ file: 'person-key', path: 'collab/identity/person-key.1.json', failure: 'denied', code: 'EACCES' }] } as never, onAction: noop }));
    expect(out).toContain('Your person key (collab/identity/person-key.1.json');
    expect(confirmOf(blocked)).toEqual({ confirm: { personId: null, deviceId: null, blocked: 'E'.repeat(43) } });
    expect(confirmOf({ state: 'unreadable', personId: PERSON, deviceId: DEV, confirmNeeded: true } as never)).toEqual({ confirm: { personId: PERSON, deviceId: DEV } });
    expect(confirmOf({ state: 'none', confirmNeeded: false } as never)).toEqual({});
  });
  it('the import preview says when the offered name mixes alphabets', () => {
    const preview = { personId: PERSON, fingerprint: 'ABCD-EFGH-JKMN-PQRS', deviceId: DEV, delegationSeq: 3, offeredName: 'Tоny', offeredNameHint: { mixedScript: true as const } };
    expect(html(createElement(ImportBody, { preview, problem: null, own: null }))).toContain('this name mixes alphabets');
  });
});

describe('join: preview first, then join, then its states', () => {
  const preview: CollabJoinPreview = {
    projectId: PROJECT, name: 'Atlas', inviter: { personId: PERSON, deviceId: DEV }, hostDeviceId: DEV, role: 'reviewer', expiresAt: Date.now() + 600_000, code: '1111 2222 3333', routes: { addresses: 2, relay: false },
    hostAddresses: [{ address: '/ip4/192.168.1.20/tcp/45555', kind: 'private' }, { address: '/ip4/127.0.0.1/tcp/45555', kind: 'loopback' }], alreadyHeld: null, identity: 'ready', what: ['Connects to the host only when you join.'],
  };
  it('the preview shows the project, inviter, host, role, expiry, the code to compare and where the copy goes', async () => {
    h.answers.push(reply(preview));
    const p = await previewJoin(collabApi, '  lsi2.abc  ');
    expect(h.calls[0]).toMatchObject({ url: '/api/collab/join/preview', body: { text: 'lsi2.abc' } });
    const out = html(createElement(JoinBody, { step: 'preview', text: 'lsi2.abc', preview: p, choice: { kind: 'new', name: 'Atlas', folder: '' }, projects: [{ id: 'proj_1', name: 'Mine' }], problem: null, fromLink: false, joined: null, onText: noop, onChoice: noop }));
    for (const s of ['Atlas', 'PPPP…PPPP', 'DDDD…DDDD', 'Reviewer', 'in 10 minutes', '>1111<', '>3333<', 'Join only if the two codes are the same', 'A new local project', 'Attach to a local project I have', '2 addresses']) expect(out, s).toContain(s);
    expect(out).not.toContain('lsi2.abc');
    // the host's addresses as the service marked them: loopback said as this PC only, and set apart
    expect(out).toContain('/ip4/192.168.1.20/tcp/45555');
    expect(out).toMatch(/<li class="warn"><code>\/ip4\/127\.0\.0\.1\/tcp\/45555<\/code><span class="sy-warn tiny">Reaches this PC only/);
    expect(out).toContain('Private: a local or Tailscale network.');
  });
  it('an invitation aimed at Lattice Aspect\'s own ports is refused with a plain reason', () => {
    expect(joinRefusalWords({ message: 'x', code: 'INVITATION_UNSAFE' })).toMatch(/own ports on this PC.*Ask for a new one/);
  });
  it('a wrong, changed, expired or newer invitation says so plainly, never repeating the text', () => {
    expect(joinRefusalWords({ message: 'x', code: 'INVITATION_MALFORMED' })).toMatch(/not a whole invitation/);
    expect(joinRefusalWords({ message: 'x', code: 'INVITATION_EXPIRED' })).toMatch(/expired/);
    expect(joinRefusalWords({ message: 'x', code: 'INVITATION_CHANGED' })).toMatch(/changed/);
    expect(joinRefusalWords({ message: 'x', code: 'INVITATION_UNSUPPORTED' })).toMatch(/newer Lattice Aspect/);
  });
  it('joins only with a complete destination, with the text and a request key', async () => {
    expect(joinDestination({ kind: 'new', name: '', folder: 'D:/x' })).toBeNull();
    expect(joinDestination({ kind: 'attach', localProjectId: '' })).toBeNull();
    const dest = joinDestination({ kind: 'new', name: ' Atlas ', folder: ' D:/Work/Atlas ' })!;
    expect(dest).toEqual({ kind: 'new', name: 'Atlas', folder: 'D:/Work/Atlas' });
    h.answers.push(reply({ projectId: PROJECT, localProjectId: 'proj_2', state: 'connecting', stateLabel: 'Connecting' }));
    await collabApi.join('lsi2.abc', dest, 'join-key-1');
    expect(h.calls[0]).toMatchObject({ url: '/api/collab/join', body: { text: 'lsi2.abc', destination: dest, requestKey: 'join-key-1' } });
  });
  it('a join link waits for the panel, is taken once, never joins, and a refused link carries only its code', () => {
    let opened = 0;
    handleJoinLink({ kind: 'join', text: 'lsi2.linktext', source: 'launch' }, () => { opened++; });
    expect(opened).toBe(1);
    expect(takeCollabRequest()).toEqual({ kind: 'join', text: 'lsi2.linktext', from: 'link' });
    expect(takeCollabRequest()).toBeUndefined();
    handleJoinLink({ kind: 'refused', code: 'bad-invitation', source: 'running' }, () => { opened++; });
    expect(takeCollabRequest()).toEqual({ kind: 'link-refused', code: 'bad-invitation' });
    handleJoinLink({ kind: 'other' }, () => { opened++; });
    handleJoinLink('lsi2.x', () => { opened++; });
    expect(opened).toBe(2);
    expect(h.calls).toEqual([]);
    // a link's text older than the hold is not handed over
    requestCollab({ kind: 'join', text: 'lsi2.old', from: 'link' }, 0);
    expect(takeCollabRequest(LINK_HOLD_MS + 1)).toBeUndefined();
  });
});

describe('the floor: preview, then the person confirms, then the project tries again', () => {
  const statement = { body: 'x' } as never;
  const preview: IdentityFloorPreview = { floor: 9, satisfied: false, personId: PERSON, deviceId: DEV, delegationSeq: 3, devicesVoided: [DEV], voided: [{ deviceId: DEV, label: 'Laptop' }], confirm: { personId: PERSON, deviceId: DEV, digest: 'd'.repeat(43) } };
  it('shows the devices that lose access by label, then raises with the preview\'s confirm unchanged and retries', async () => {
    h.answers.push(reply(preview));
    const p = await previewFloor(collabApi, statement);
    expect(h.calls[0]).toMatchObject({ url: '/api/collab/identity/raise-floor/preview', body: { statement } });
    const project = { projectId: PROJECT, name: 'Atlas', localName: null, floor: { floor: 9, verified: true, devicesVoided: [DEV], confirm: null, statement, problem: null } } as unknown as CollabProjectDetail;
    const out = html(createElement(FloorBody, { project, preview: p, problem: null, loading: false }));
    expect(out).toContain('Devices that will lose access');
    expect(out).toContain('Laptop');
    expect(voidedNames({ ...preview, voided: [{ deviceId: DEV, label: null }] })).toEqual(['device DDDD…DDDD']);
    h.answers.push(reply({ status: {}, engine: true }), reply({ projectId: PROJECT, state: 'connecting', stateLabel: 'Connecting' }));
    await raiseFloor(collabApi, PROJECT, statement, p);
    expect(h.calls.slice(1).map((c) => [c.url, c.body])).toEqual([['/api/collab/identity/raise-floor', { statement, confirm: preview.confirm }], [`/api/collab/projects/${PROJECT}/retry`, {}]]);
  });
  it('a floor already met only tries again', async () => {
    h.answers.push(reply({ projectId: PROJECT, state: 'connecting', stateLabel: 'Connecting' }));
    await raiseFloor(collabApi, PROJECT, statement, { ...preview, satisfied: true, confirm: null, voided: [], devicesVoided: [] });
    expect(h.calls.map((c) => c.url)).toEqual([`/api/collab/projects/${PROJECT}/retry`]);
  });
});

describe('forget', () => {
  const stranded = () => { throw new ApiError('Another of your devices holds this project.', 409, 'DEVICES_STRANDED', undefined, { devices: [DEV] }); };
  it('the confirm names the project; a devices-stranded refusal becomes a second confirm naming them, then forgets with them', async () => {
    const asked: string[] = [];
    h.answers.push(stranded, reply({ projectId: PROJECT, forgotten: true, localProjectId: 'proj_1' }));
    const out = await forgetProject(collabApi, { projectId: PROJECT, name: 'Atlas' }, async (q) => { asked.push(`${q.title} | ${q.confirmLabel} | ${q.message}`); return true; });
    expect(out.done).toBe(true);
    expect(asked[0]).toMatch(/^Forget “Atlas”\? \| Forget “Atlas” \| .*cannot be undone/);
    expect(asked[1]).toMatch(/Your other devices hold “Atlas”.*DDDD…DDDD/);
    expect(h.calls.map((c) => c.body)).toEqual([{ confirm: PROJECT }, { confirm: PROJECT, strand: [DEV] }]);
  });
  it('declining either confirm forgets nothing more', async () => {
    expect((await forgetProject(collabApi, { projectId: PROJECT, name: 'Atlas' }, async () => false)).done).toBe(false);
    expect(h.calls).toEqual([]);
    h.answers.push(stranded);
    let n = 0;
    expect((await forgetProject(collabApi, { projectId: PROJECT, name: 'Atlas' }, async () => ++n === 1)).done).toBe(false);
    expect(h.calls).toHaveLength(1);
  });
  it('any other refusal is not turned into a confirm', async () => {
    h.answers.push(() => { throw new ApiError('Others are members.', 409, 'HAS_MEMBERS'); });
    await expect(forgetProject(collabApi, { projectId: PROJECT, name: 'Atlas' }, async () => true)).rejects.toThrow('Others are members.');
  });
});
