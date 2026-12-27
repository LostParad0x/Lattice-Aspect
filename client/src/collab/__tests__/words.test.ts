import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SYNC_STATES } from '@shared/collab/sync';
import { ROLES } from '@shared/collab/access';
import { COLLAB_INVITE_ROLES, type CollabProjectDetail, type CollabProjectsAnswer, type CollabProjectSummary } from '@shared/collab/api';
import { IDENTITY_STATES, type IdentityReadFailure } from '@shared/collab/identity-api';
import {
  DISPLAY_STATES, ENDED_NEXT, ENGINE_STATES, ENGINE_WORDS, FAILURE_WORDS, FILE_WORDS, HOST_ADDRESS_WORDS, IDENTITY_ACTION_LABEL, IDENTITY_SCREEN_STATES, IDENTITY_WORDS, INVITE_ROLES, LIFETIMES, NAMES_NOTE,
  NO_NAMES_NOTE, PRESENCE_WORDS, ROLE_ABOUT, STATE_WORDS,
  addressWords, codeGroups, displayState, engineWords, identityScreenState, idSlot, labelHints, linkRefusedWords, nextStep, problemWords, projectWords, shortId,
} from '../words';
import { ProjectDetail, ProjectList, pendingWords } from '../ProjectsView';

/**
 * Package 3A's words: every state the service can report has a sentence, table-driven, so a state added to the session
 * layer, the host, the identity service or the engine without wording fails here first; and the list and detail say each
 * state, presence and pending item in words (colour only repeats them).
 */

const PROJECT = 'sp_' + '0123456789abcdef'.repeat(2);
const HOST = '12D3KooW' + 'A'.repeat(44);
const ME = '12D3KooW' + 'B'.repeat(44);
const PERSON = 'pid1_' + 'C'.repeat(43);
export const summary = (over: Partial<CollabProjectSummary> = {}): CollabProjectSummary => ({
  projectId: PROJECT, name: 'Atlas', localProjectId: 'proj_1', localName: 'Atlas', role: 'replica', memberRole: 'contributor', hostDeviceId: HOST, thisDeviceHosts: false,
  state: 'connected', stateLabel: 'Connected', joined: true, open: true, active: true, ended: null, endedReason: null, endedAction: null, members: 2, connectedDevices: 1, connection: 'direct',
  pending: { commands: 0, drafts: 0 }, openInvitations: 0, needsYou: null, lastError: null, updatedAt: 1, ...over,
});

describe('connection and join states in words', () => {
  it('every replica state of the session layer has a display state with a label and a tone', () => {
    for (const s of SYNC_STATES) {
      const d = displayState(summary({ state: s }));
      expect(d, s).not.toBeNull();
      const w = STATE_WORDS[d!];
      expect(w.label.length, s).toBeGreaterThan(2);
      expect(['ok', 'busy', 'warn', 'bad', 'idle']).toContain(w.tone);
    }
  });
  it('the table has exactly the display states, each with words, and a final state says what to do next', () => {
    expect(Object.keys(STATE_WORDS).sort()).toEqual([...DISPLAY_STATES].sort());
    for (const s of ['invitation-expired', 'invitation-used', 'invitation-cancelled', 'wrong-peer', 'version-incompatible', 'access-removed', 'too-large', 'floor-too-low'] as const) expect(STATE_WORDS[s].next, s).toMatch(/\w/);
    expect(STATE_WORDS['floor-too-low'].actions).toContain('raise-floor');
    expect(STATE_WORDS['wrong-peer'].label).toMatch(/Wrong host/);
  });
  it('connected is split by route, hosting by whether anyone is connected, closed by whether it was left', () => {
    expect(projectWords(summary({ state: 'connected', connection: 'relay' })).label).toBe('Connected through the relay');
    expect(projectWords(summary({ state: 'connected', connection: 'direct' })).label).toBe('Connected directly');
    expect(displayState(summary({ state: 'hosting', role: 'host', connectedDevices: 0 }))).toBe('hosting');
    expect(displayState(summary({ state: 'hosting', role: 'host', connectedDevices: 2 }))).toBe('hosting-connected');
    expect(displayState(summary({ state: 'closed', active: false }))).toBe('left');
    expect(displayState(summary({ state: 'closed', active: true }))).toBe('closed');
    expect(projectWords(summary({ state: 'read-only' })).tone).toBe('warn');
  });
  it('an ended project says why in the service\'s sentence and offers Forget alone', () => {
    const removed = projectWords(summary({ state: 'closed', open: false, ended: { state: 'access-removed', code: null, at: 1 }, endedReason: 'Your access to this project was removed. It cannot be opened again: forget it to remove this PC\'s copy.', endedAction: 'forget' }));
    expect(removed).toMatchObject({ label: 'Access removed', tone: 'bad', actions: ['forget'] });
    expect(removed.next).toMatch(/cannot be opened again/);
    expect(projectWords(summary({ state: 'closed', ended: { state: 'something-new', code: null, at: 1 }, endedReason: null, endedAction: 'forget' }))).toMatchObject({ label: 'Ended', actions: ['forget'], next: ENDED_NEXT });
  });
  it('an engine word this page does not know is shown as the service labelled it, never dropped', () => {
    expect(projectWords(summary({ state: 'something-new', stateLabel: 'Something new' })).label).toBe('Something new');
  });
  it('the engine as a whole: every state has its sentence (or none when running)', () => {
    expect(Object.keys(ENGINE_WORDS).sort()).toEqual([...ENGINE_STATES].sort());
    expect(engineWords('ready', null)).toBeNull();
    expect(engineWords('restarting', 'exit 3')).toMatch(/starting again.*\(exit 3\)/);
    expect(engineWords('odd', null)).toMatch(/odd/);
  });
});

describe('identity states in words', () => {
  it('every state of the identity service, its passing failure and the lock has a title, one or two sentences and its actions', () => {
    for (const s of IDENTITY_STATES) expect(IDENTITY_SCREEN_STATES as readonly string[]).toContain(s);
    expect(Object.keys(IDENTITY_WORDS).sort()).toEqual([...IDENTITY_SCREEN_STATES].sort());
    for (const s of IDENTITY_SCREEN_STATES) {
      const w = IDENTITY_WORDS[s];
      expect(w.title.length, s).toBeGreaterThan(3);
      expect(w.text.split(/(?<=\.)\s/).length, s).toBeLessThanOrEqual(3);
      for (const a of w.actions) expect(IDENTITY_ACTION_LABEL[a], `${s}:${a}`).toBeTruthy();
    }
    expect(IDENTITY_WORDS.locked.actions).toEqual(['unlock']);
    expect(IDENTITY_WORDS.busy.actions).toEqual(['reload']);
    // held and a folder on the way: one sentence or two, and Try again only (the identity service offers `retry` alone)
    expect(IDENTITY_WORDS.held.actions).toEqual(['reload']);
    expect(IDENTITY_WORDS['blocked-folder'].actions).toEqual(['reload']);
    expect(IDENTITY_WORDS['blocked-folder'].text).toMatch(/won’t move it/);
    expect(IDENTITY_ACTION_LABEL.reload).toBe('Try again');
  });
  it('every way a read can fail and every file it can be about has words; a problem names the file relative to the data folder', () => {
    const failures: IdentityReadFailure[] = ['missing', 'held', 'denied', 'io', 'not-a-file', 'folder', 'damaged', 'unanswered', 'decrypt-refused', 'mismatch'];
    expect(Object.keys(FAILURE_WORDS).sort()).toEqual([...failures].sort());
    expect(Object.keys(FILE_WORDS).sort()).toEqual(['device-key', 'identity', 'person-key']);
    expect(problemWords({ file: 'device-key', path: 'collab/identity/device-key.2.json', failure: 'denied', code: 'EPERM' }))
      .toBe('This PC’s device key (collab/identity/device-key.2.json, in Lattice Aspect’s data folder) cannot be read: Windows refuses Lattice Aspect access to it (EPERM).');
  });
  it('each hint beside a name has its words: a name to replace, a name that mixes alphabets', () => {
    expect(labelHints({ needsNewName: true })).toEqual(['needs a new name']);
    expect(labelHints({ mixedScript: true })).toEqual(['this name mixes alphabets']);
    expect(labelHints({ needsNewName: true, mixedScript: true })).toHaveLength(2);
    expect(labelHints(undefined)).toEqual([]);
  });
  it('the screen state: busy and locked win, then the identity\'s own state, then the gate', () => {
    expect(identityScreenState('busy', undefined, false)).toBe('busy');
    expect(identityScreenState('ready', undefined, true)).toBe('busy');
    expect(identityScreenState('locked', { state: 'ready' } as never, false)).toBe('locked');
    expect(identityScreenState('none', { state: 'partial' } as never, false)).toBe('partial');
    expect(identityScreenState('pending', undefined, false)).toBe('pending');
    expect(identityScreenState(undefined, undefined, false)).toBe('none');
    // a file held open past the bound is its own state, even while the gate says busy; a folder on the way is its own too
    expect(identityScreenState('busy', { state: 'held' } as never, false)).toBe('held');
    expect(identityScreenState('unreadable', { state: 'blocked', blocked: { reason: 'folder', path: 'collab', code: 'ENOTDIR', entry: 'e' } } as never, false)).toBe('blocked-folder');
    expect(identityScreenState('unreadable', { state: 'blocked', blocked: { reason: 'not-a-file', path: 'collab/identity/identity.json', code: 'EISDIR', entry: 'e' } } as never, false)).toBe('blocked');
  });
});

describe('roles, ids, addresses, codes', () => {
  it('every role has one line; an invitation offers exactly the invitable roles', () => {
    for (const r of ROLES) expect(ROLE_ABOUT[r].length, r).toBeGreaterThan(20);
    expect([...INVITE_ROLES].sort()).toEqual([...COLLAB_INVITE_ROLES].sort());
  });
  it('ids are short and readable, never the whole key; the same id always has the same mark', () => {
    expect(shortId(PERSON)).toBe('CCCC…CCCC');
    expect(shortId(HOST)).toBe('AAAA…AAAA');
    expect(shortId(PROJECT)).toBe('0123…cdef');
    expect(shortId(null)).toBe('unknown');
    expect(idSlot(HOST)).toBe(idSlot(HOST));
    // a name is the one that person chose, and is shown beside the short id because two people can choose the same one
    expect(NAMES_NOTE).toMatch(/chose for themselves.*short id.*same name/);
  });
  it('loopback addresses are marked as this PC only; link-local ones cannot be chosen', () => {
    const base = { name: 'Ethernet', family: 'IPv4' as const, note: null };
    expect(addressWords({ ...base, address: '192.168.1.20', loopback: false, linkLocal: false, selectable: true })).toEqual({ label: '192.168.1.20 (Ethernet, IPv4)', note: null, selectable: true });
    const lo = addressWords({ ...base, name: 'Loopback', address: '127.0.0.1', loopback: true, linkLocal: false, selectable: true });
    expect(lo.note).toMatch(/this PC only/);
    const ll = addressWords({ ...base, family: 'IPv6', address: 'fe80::1', loopback: false, linkLocal: true, selectable: true });
    expect(ll.selectable).toBe(false);
    expect(ll.note).toMatch(/Link-local/);
  });
  it('a comparison code is split into its groups, whichever separator the service used: twelve digits as three groups of four', () => {
    expect(codeGroups('1234 5678 9012')).toEqual(['1234', '5678', '9012']);
    expect(codeGroups('123456789012')).toEqual(['1234', '5678', '9012']);
    expect(codeGroups('ABCD-EFGH-JKMN-PQRS')).toEqual(['ABCD', 'EFGH', 'JKMN', 'PQRS']);
  });
  it('every kind of host address an invitation can name has its words; loopback says this PC only', () => {
    for (const k of ['loopback', 'private', 'link-local', 'public', 'name'] as const) expect(HOST_ADDRESS_WORDS[k], k).toMatch(/\w/);
    expect(HOST_ADDRESS_WORDS.loopback).toMatch(/this PC only/);
    expect(HOST_ADDRESS_WORDS.private).toMatch(/^Private/);
  });
  it('a refused join link is one plain message with the shell\'s code, never a mention of web pages', () => {
    const w = linkRefusedWords('bad-invitation');
    expect(w).toMatch(/not a whole invitation.*nothing was joined \(bad-invitation\).*Paste invitation/);
    expect(w).not.toMatch(/web|browser|page/i);
  });
  it('an invitation lasts 15 minutes by default, the first choice', () => {
    expect(LIFETIMES[0]).toEqual({ minutes: 15, label: '15 minutes' });
  });
  it('a refusal says what to do next for the codes a person can act on', () => {
    for (const c of ['IDENTITY_NEEDED', 'IDENTITY_LOCKED', 'RELAY_NOT_SET_UP', 'INVITATION_EXPIRED', 'HAS_MEMBERS', 'FORBIDDEN', 'WRONG_PASSPHRASE', 'CONFIRM_REQUIRED']) expect(nextStep(c), c).toMatch(/\w/);
    // the third passes' codes, each with its own step
    for (const c of ['IN_DOUBT', 'KEY_REUSED', 'ALREADY_SHOWN', 'INVITATION_UNSAFE', 'DEVICES_STRANDED', 'CONFIRM_STALE', 'CHANGED_ELSEWHERE', 'BLOCKED', 'ALREADY_ABOVE']) expect(nextStep(c), c).toMatch(/\w/);
    expect(nextStep('CONFIRM_STALE')).toBe('This changed while you were deciding: look again.');
    expect(nextStep('CHANGED_ELSEWHERE')).toBe('Another Lattice Aspect window changed this: look again.');
    expect(nextStep('SOMETHING_ELSE')).toBeNull();
  });
});

describe('the list and the detail', () => {
  const noop = () => undefined;
  const answer = (over: Partial<CollabProjectsAnswer> = {}): CollabProjectsAnswer => ({ engine: { state: 'ready', reason: null }, identity: 'ready', network: null, projects: [], live: { sessions: 0, unsent: 0 }, lastError: null, ...over });
  const list = (props: Partial<Parameters<typeof ProjectList>[0]>) => renderToStaticMarkup(createElement(ProjectList, { onOpen: noop, onShare: noop, onJoin: noop, onIdentity: noop, onReload: noop, ...props }));

  it('loading, failed, empty and stale each say so, with what to do', () => {
    expect(list({})).toContain('Reading shared projects…');
    const failed = list({ error: 'The service did not answer.' });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('Read again');
    const empty = list({ answer: answer() });
    expect(empty).toContain('No shared projects yet');
    expect(empty).toContain('Share a project…');
    expect(empty).toContain('Paste invitation…');
    expect(empty).toContain('This PC isn’t open to the network until');
    expect(list({ answer: answer(), error: 'lost' })).toContain('Showing what was read last');
  });
  it('the identity gate and a stopped engine are said above the list, with their one action', () => {
    expect(list({ answer: answer({ identity: 'none' }) })).toContain('Open Identity');
    expect(list({ answer: answer({ identity: 'locked' }), onUnlock: noop })).toContain('>Unlock<');
    expect(list({ answer: answer({ engine: { state: 'stopped', reason: null } }) })).toContain('Shared projects has stopped');
  });
  it('a row says the name, the role, the host by short id, the state in words, members and what waits on the person', () => {
    const html = list({ answer: answer({ projects: [summary({ state: 'waiting-for-host', pending: { commands: 2, drafts: 1 }, needsYou: 'floor-too-low', lastError: { code: 'NETWORK', message: 'The host is not reachable.', at: 1 } })] }) });
    for (const s of ['Atlas', 'Contributor', 'AAAA…AAAA', 'Can’t reach the other device', '2 members', 'Needs you: raise your identity', '2 changes not yet accepted', 'The host is not reachable.']) expect(html, s).toContain(s);
    expect(pendingWords(summary({ openInvitations: 1 }))).toEqual(['1 open invitation']);
  });
  const hosted = (over: Partial<CollabProjectDetail> = {}): CollabProjectDetail => ({
    ...summary({ role: 'host', thisDeviceHosts: true, state: 'hosting', connectedDevices: 0, memberRole: 'owner' }),
    devices: [
      { deviceId: ME, personId: PERSON, connection: 'connected', route: null, thisDevice: true, seenAt: 1 },
      { deviceId: HOST, personId: null, connection: 'disconnected', route: null, thisDevice: false, seenAt: 1 },
    ],
    people: null, peopleNext: null,
    invitations: [{ invitationId: 'inv_1', role: 'reviewer', route: 'lan', createdAt: Date.now() - 1000, expiresAt: Date.now() + 10 * 60_000, state: 'open' }],
    floor: null, durability: [], content: { shared: false, note: 'Nothing from the project\'s folder is shared yet.' }, ...over,
  });
  const detailHtml = (props: Partial<Parameters<typeof ProjectDetail>[0]>) => renderToStaticMarkup(createElement(ProjectDetail, { onBack: noop, onAction: noop, onInvite: noop, onCancelInvitation: noop, onReload: noop, ...props }));

  it('the detail without members listed: devices by short id with presence in words, the note why, invitations by state and expiry only, Stop hosting and Forget each explained', () => {
    const html = detailHtml({ detail: hosted() });
    for (const s of ['Hosting', 'No one else is connected right now', 'BBBB…BBBB', 'Device disconnected', NO_NAMES_NOTE.slice(0, 40), 'Reviewer', 'Open', 'expires in', 'Invite someone…', 'Stop hosting', 'Stop hosting closes the project', 'Forget removes this PC', 'Move hosting to another member’s device first', 'Nothing from the project']) expect(html, s).toContain(s.replace(/'/g, '&#x27;'));
    expect(html).not.toContain('inv_1');
  });
  it('members by the name each chose, marked as theirs, always beside the short id; hints said; away in words; more members on request', () => {
    const people = [
      { personId: PERSON, role: 'owner' as const, status: 'active' as const, label: 'Ada', labelChosenBy: 'self' as const, labelHint: {}, you: true, devices: [{ deviceId: ME, connection: 'connected' as const, thisDevice: true }] },
      { personId: 'pid1_' + 'D'.repeat(43), role: 'contributor' as const, status: 'active' as const, label: 'Ada', labelChosenBy: 'self' as const, labelHint: { mixedScript: true as const }, you: false, devices: [{ deviceId: HOST, connection: 'away' as const, thisDevice: false }] },
      { personId: 'pid1_' + 'E'.repeat(43), role: 'viewer' as const, status: 'left' as const, label: 'Old name', labelChosenBy: 'self' as const, labelHint: { needsNewName: true as const }, you: false, devices: [] },
    ];
    const html = detailHtml({ detail: hosted({ members: 70, people, peopleNext: 'pid1_' + 'E'.repeat(43) }), onMorePeople: noop });
    // two people chose "Ada": each is told apart by the short id beside the name
    expect(html.match(/<b>Ada<\/b>/g)).toHaveLength(2);
    for (const s of ['CCCC…CCCC', 'DDDD…DDDD', 'EEEE…EEEE', 'you chose this name', '>chose this name<', 'this name mixes alphabets', 'needs a new name', 'Contributor', 'Viewer', 'Left the project', PRESENCE_WORDS.away, 'No device of theirs seen yet', 'Show more members (3 of 70 shown)', 'Members · 70']) expect(html, s).toContain(s);
    expect(html).toContain('chose for themselves');
    // the next page read: no button once there is none after it
    expect(detailHtml({ detail: hosted({ people, peopleNext: 'x' }), morePeople: [], peopleNext: null, onMorePeople: noop })).not.toContain('Show more members');
  });
  it('a notification\'s focus marks the invitation or the member it was about', () => {
    expect(detailHtml({ detail: hosted(), focus: { invitationId: 'inv_1' } })).toMatch(/<li class="focus" aria-current="true"><span>Reviewer/);
    const people = [{ personId: PERSON, role: 'owner' as const, status: 'active' as const, label: 'Ada', labelChosenBy: 'self' as const, labelHint: {}, you: false, devices: [] }];
    expect(detailHtml({ detail: hosted({ people }), focus: { personId: PERSON } })).toContain('class="focus" aria-current="true"');
  });
  it('an ended project shows its reason and Forget as its one action; a held project with no local project offers Attach', () => {
    const ended = hosted({ role: 'replica', thisDeviceHosts: false, state: 'closed', open: false, ended: { state: 'access-removed', code: null, at: 1 }, endedReason: 'Your access to this project was removed. It cannot be opened again: forget it to remove this PC\'s copy.', endedAction: 'forget', invitations: [] });
    const html = detailHtml({ detail: ended, onAttach: noop });
    expect(html).toContain('Access removed');
    expect(html).toContain('It cannot be opened again');
    expect(html.match(/<button[^>]*>([^<]+)<\/button>/g)!.map((b) => b.replace(/<[^>]+>/g, '')).filter((t) => !/All shared projects/.test(t))).toEqual(['Forget…']);
    const unattached = detailHtml({ detail: hosted({ role: 'replica', thisDeviceHosts: false, state: 'connected', localProjectId: null, localName: null }), onAttach: noop });
    expect(unattached).toContain('Attach to a local project…');
    expect(unattached).toContain('Not attached');
  });
});
