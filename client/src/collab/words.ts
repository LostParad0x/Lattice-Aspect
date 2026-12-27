import { SYNC_STATES, type SyncState } from '@shared/collab/sync';
import { COLLAB_INVITATION_DEFAULT_MINUTES, COLLAB_INVITATION_MAX_MINUTES, type CollabIdentityGate, type CollabInterfaceAddress, type CollabInviteRole, type CollabProjectSummary, type CollabReachSummary } from '@shared/collab/api';
import type { IdentityFileKind, IdentityLabelHint, IdentityReadFailure, IdentityReadProblem, IdentityState, IdentityStatus } from '@shared/collab/identity-api';
import type { Role } from '@shared/collab/access';
import { IDENTITY_SLOTS } from '@shared/identity';

/**
 * Shared projects in plain words (package 3A). Every state the service can report has its sentence here, in tables the
 * tests walk, so a new state without wording fails a test rather than reaching the page as an engine code. Each says
 * where things stand and, when the person can do something, what.
 */

export type Tone = 'ok' | 'busy' | 'warn' | 'bad' | 'idle';
/** What the page can offer for a state; the panel shows the ones that apply to the project's role. */
export type StateAction = 'retry' | 'leave' | 'open' | 'forget' | 'raise-floor' | 'identity' | 'join-again';
export interface StateWords { label: string; tone: Tone; next: string | null; actions: readonly StateAction[] }

/**
 * The states a project is shown in: every replica state the session layer has (shared/collab/sync.ts SYNC_STATES), split
 * where the brief names two (connected directly or through the relay), and the host's own (hosting, read-only), and the
 * service's `closed` (not syncing) and `left`.
 */
export const DISPLAY_STATES = [
  ...SYNC_STATES.filter((s) => s !== 'connected'), 'connected-direct', 'connected-relay', 'hosting', 'hosting-connected', 'read-only', 'closed', 'left',
] as const;
export type DisplayState = (typeof DISPLAY_STATES)[number];

export const STATE_WORDS: Record<DisplayState, StateWords> = {
  idle: { label: 'Not started', tone: 'idle', next: 'Lattice Aspect starts it for you. If it stays here, choose Try again.', actions: ['retry'] },
  connecting: { label: 'Trying to connect…', tone: 'busy', next: 'On this network first, then at the host’s public address.', actions: ['leave'] },
  // package Z2: one plain state; what to do is said beside it
  'waiting-for-host': { label: 'Can’t reach the other device', tone: 'warn', next: 'The host’s computer can’t be reached from here just now. Lattice Aspect keeps trying. Ask the host to open Lattice Aspect. If their network changed too, ask them for a reconnect link (in the project, Copy a reconnect link) and paste it into Join.', actions: ['retry', 'leave'] },
  'verifying-invitation': { label: 'Verifying the invitation', tone: 'busy', next: null, actions: ['leave'] },
  joining: { label: 'Joining', tone: 'busy', next: null, actions: ['leave'] },
  synchronising: { label: 'Synchronising', tone: 'busy', next: 'Receiving the project from its host.', actions: ['leave'] },
  'connected-direct': { label: 'Connected directly', tone: 'ok', next: null, actions: ['leave'] },
  'connected-relay': { label: 'Connected through the relay', tone: 'ok', next: 'The relay forwards the encrypted connection. It cannot read the project.', actions: ['leave'] },
  reconnecting: { label: 'Trying to connect…', tone: 'warn', next: 'The connection dropped. Lattice Aspect is trying again at the addresses the host last gave.', actions: ['retry', 'leave'] },
  'invitation-expired': { label: 'Invitation expired', tone: 'bad', next: 'Ask the person who invited you for a new invitation, then forget this one.', actions: ['forget'] },
  'invitation-used': { label: 'Invitation already used', tone: 'bad', next: 'An invitation works once. Ask for a new one, then forget this one.', actions: ['forget'] },
  'invitation-cancelled': { label: 'Invitation cancelled', tone: 'bad', next: 'The person who invited you cancelled it. Ask for a new one if you still mean to join.', actions: ['forget'] },
  'invitation-refused': { label: 'Invitation not accepted', tone: 'bad', next: 'The host did not accept the invitation. Ask for a new one.', actions: ['forget'] },
  'wrong-peer': { label: 'Wrong host answered', tone: 'bad', next: 'Another device answered at the invitation’s address, not the host it names, so nothing was sent to it. Check the network with the host, then try again.', actions: ['retry', 'forget'] },
  'version-incompatible': { label: 'Versions do not match', tone: 'bad', next: 'One of you has an older Lattice Aspect. Update it, then try again.', actions: ['retry', 'forget'] },
  'access-removed': { label: 'Access removed', tone: 'bad', next: 'The project’s owner removed this device or person. Your local copy stays until you forget it.', actions: ['forget'] },
  'delegation-refused': { label: 'This device needs a new authorisation', tone: 'bad', next: 'Authorise this device again from the copy of Lattice Aspect that holds your identity, then try again.', actions: ['identity', 'retry'] },
  'floor-too-low': { label: 'Your identity needs to be raised', tone: 'bad', next: 'The host knows a newer restore of your identity than this device’s authorisation. Look at what raising it would do, then confirm.', actions: ['raise-floor'] },
  'too-large': { label: 'Too large for this device', tone: 'bad', next: 'The project is larger than this device accepts. Leave it, or try again once the host has made it smaller.', actions: ['retry', 'leave', 'forget'] },
  stopped: { label: 'Ended', tone: 'idle', next: 'Syncing has ended for this project. Open it to sync again, or forget it.', actions: ['open', 'forget'] },
  // package 7A's two states (the hosting page that offers recognising a recovered project comes with its own package)
  recovered: { label: 'Recovered on another device', tone: 'warn', next: 'This project was recovered from a copy on another device and continues there. Recognise it to go on.', actions: ['leave'] },
  'hosting-here': { label: 'Becoming the host', tone: 'busy', next: 'Hosting is moving to this PC.', actions: [] },
  hosting: { label: 'Hosting', tone: 'ok', next: 'This PC hosts the project. No one else is connected right now.', actions: [] },
  'hosting-connected': { label: 'Hosting', tone: 'ok', next: null, actions: [] },
  'read-only': { label: 'Read-only', tone: 'warn', next: 'A newer version of Lattice Aspect wrote this project. Update to change it here.', actions: [] },
  closed: { label: 'Not syncing', tone: 'idle', next: 'It is not open just now. Open it to sync again.', actions: ['open', 'forget'] },
  left: { label: 'Not syncing: you left', tone: 'idle', next: 'Your membership and local copy stay. Open it to sync again, or forget it to remove this PC’s copy.', actions: ['open', 'forget'] },
};

const isSync = (s: string): s is SyncState => (SYNC_STATES as readonly string[]).includes(s);

/** Which of the states above a project is in, from the service's summary. */
export function displayState(p: Pick<CollabProjectSummary, 'state' | 'connection' | 'role' | 'active' | 'connectedDevices'>): DisplayState | null {
  if (p.state === 'connected') return p.connection === 'relay' ? 'connected-relay' : 'connected-direct';
  if (p.state === 'hosting') return p.connectedDevices > 0 ? 'hosting-connected' : 'hosting';
  if (p.state === 'closed') return p.active ? 'closed' : 'left';
  if (p.state === 'read-only') return 'read-only';
  // 'connected' was answered above, so what is left of the session layer's states is a display state of its own
  return isSync(p.state) ? (p.state as Exclude<SyncState, 'connected'>) : null;
}

/**
 * The words for a project; an engine word this page does not know is shown as the service labelled it. An ended project
 * (its access removed, or a join that never completed) says why in the service's own sentence and offers Forget alone: it
 * cannot be opened again.
 */
export function projectWords(p: Pick<CollabProjectSummary, 'state' | 'stateLabel' | 'connection' | 'role' | 'active' | 'connectedDevices'> & Partial<Pick<CollabProjectSummary, 'ended' | 'endedReason'>>): StateWords {
  if (p.ended) {
    const ended = displayState({ ...p, state: p.ended.state });
    return { label: ended ? STATE_WORDS[ended].label : 'Ended', tone: 'bad', next: p.endedReason ?? ENDED_NEXT, actions: ['forget'] };
  }
  const d = displayState(p);
  if (d) return STATE_WORDS[d];
  return { label: p.stateLabel || p.state, tone: 'idle', next: null, actions: [] };
}
/** An ended project's next step when the service gave no sentence (it always does today). */
export const ENDED_NEXT = 'This project cannot be opened again on this PC. Forget it to remove this PC’s copy.';

/** The route of the connected devices, said beside "Hosting". */
export function hostingRoute(p: Pick<CollabProjectSummary, 'connectedDevices' | 'connection'>): string | null {
  if (!p.connectedDevices) return null;
  const n = `${p.connectedDevices} device${p.connectedDevices === 1 ? '' : 's'} connected`;
  return p.connection === 'relay' ? `${n} through the relay` : p.connection === 'mixed' ? `${n}, some directly, some through the relay` : `${n} directly`;
}

/** The collaboration engine as a whole (shared/collab/ipc.ts CollabEngineState); null when it is running and nothing needs saying. */
export const ENGINE_STATES = ['off', 'starting', 'ready', 'restarting', 'stopped'] as const;
export const ENGINE_WORDS: Record<(typeof ENGINE_STATES)[number], string | null> = {
  off: 'Shared projects is not running yet. It starts with Lattice Aspect. If this stays, open Connection › Diagnostics.',
  starting: 'Shared projects is starting.',
  ready: null,
  restarting: 'Shared projects stopped unexpectedly and is starting again. Nothing waiting is lost.',
  stopped: 'Shared projects has stopped. Restart Lattice Aspect to start it again.',
};
export const engineWords = (state: string, reason: string | null): string | null => {
  const w = (ENGINE_WORDS as Record<string, string | null>)[state];
  if (w === undefined) return `Shared projects reports “${state}”.${reason ? ` ${reason}` : ''}`;
  return w && reason && state !== 'starting' ? `${w} (${reason})` : w;
};

/** Presence of a device in a project, as the service reports it; `away` comes with the members the engine lists. */
export const PRESENCE_WORDS: Record<'connected' | 'away' | 'disconnected', string> = { connected: 'Connected', away: 'Away', disconnected: 'Device disconnected' };

// ---------------------------------------------------------------- identity

/** The states the identity screen shows: the identity service's, its passing failure (busy) and the service's lock. */
export const IDENTITY_SCREEN_STATES = ['none', 'pending', 'ready', 'unreadable', 'partial', 'blocked', 'blocked-folder', 'held', 'busy', 'locked'] as const satisfies ReadonlyArray<IdentityState | 'blocked-folder' | 'busy' | 'locked'>;
export type IdentityScreenState = (typeof IDENTITY_SCREEN_STATES)[number];
export type IdentityAction = 'create' | 'restore' | 'prepare-device' | 'fresh' | 'recover-device' | 'reload' | 'unlock' | 'backup' | 'devices';

export const IDENTITY_WORDS: Record<IdentityScreenState, { title: string; text: string; actions: readonly IdentityAction[] }> = {
  none: { title: 'Set up your identity', text: 'Shared projects need an identity: a name others see and a key kept on this PC. Create one here, restore one from a backup, or make this PC another device of an identity you already have elsewhere.', actions: ['create', 'restore', 'prepare-device'] },
  pending: { title: 'Waiting for this device’s authorisation', text: 'This PC has a device key and is waiting for your other copy of Lattice Aspect to authorise it. Paste this PC’s code there, then paste the code it gives back here.', actions: ['prepare-device'] },
  ready: { title: 'Your identity', text: 'Your identity is set up on this PC.', actions: ['backup', 'devices'] },
  unreadable: { title: 'Your identity cannot be read', text: 'The keys are on this PC but this Windows sign-in cannot read them (as after a Windows reset), or the identity file is damaged. Restore from your backup, make this PC another device of your identity, or start a new identity.', actions: ['restore', 'prepare-device', 'fresh'] },
  partial: { title: 'Part of your identity cannot be read', text: 'One of the two keys can be read and the other can’t. Choose one of the options below. Nothing changes until you confirm.', actions: ['recover-device', 'restore', 'fresh'] },
  blocked: { title: 'Something is in the identity file’s place', text: 'The identity file can’t be read, and this won’t fix itself. Restoring or starting again moves what’s there aside first. Nothing is deleted.', actions: ['restore', 'fresh', 'prepare-device'] },
  'blocked-folder': { title: 'A folder on the way to your identity is the problem', text: 'A folder that holds your identity isn’t a folder, or can’t be read. Lattice Aspect won’t move it. Fix it in the data folder, then try again.', actions: ['reload'] },
  held: { title: 'A file of your identity is held open', text: 'Another program has a file of your identity open, so it can’t be read. The keys in it may be fine. Close that program, then try again.', actions: ['reload'] },
  busy: { title: 'Windows did not answer just now', text: 'The identity couldn’t be read just now, perhaps because a file is open in another program or Windows was slow. Nothing was changed. Try again in a moment.', actions: ['reload'] },
  locked: { title: 'Your identity is locked', text: 'You locked it, so Lattice Aspect does not share, join or reconnect. Unlock it to carry on.', actions: ['unlock'] },
};

export const IDENTITY_ACTION_LABEL: Record<IdentityAction, string> = {
  create: 'Create an identity', restore: 'Restore from a backup', 'prepare-device': 'Use an identity I have elsewhere', fresh: 'Start a new identity', 'recover-device': 'Make a new key for this device',
  reload: 'Try again', unlock: 'Unlock', backup: 'Back up', devices: 'Devices',
};

/** The identity screen's state from the gate the projects list gives and, once read, the identity's own status. */
export function identityScreenState(gate: CollabIdentityGate | undefined, status: IdentityStatus | undefined, busy: boolean): IdentityScreenState {
  if (busy) return 'busy';
  // a file held open past the identity service's bound is a state of its own (Try again only), not a passing busy
  if (status?.state === 'held') return 'held';
  if (gate === 'busy') return 'busy';
  if (gate === 'locked') return 'locked';
  if (status?.state === 'blocked' && status.blocked?.reason === 'folder') return 'blocked-folder';
  if (status) return status.state;
  if (gate === 'ready' || gate === 'none' || gate === 'pending' || gate === 'unreadable') return gate;
  return 'none';
}

/** Which file a read problem is about, in words. */
export const FILE_WORDS: Record<IdentityFileKind, string> = { identity: 'The identity file', 'person-key': 'Your person key', 'device-key': 'This PC’s device key' };
/** How a read failed (the identity service's failure table), in words. */
export const FAILURE_WORDS: Record<IdentityReadFailure, string> = {
  missing: 'is not there',
  held: 'is held open by another program',
  denied: 'cannot be read: Windows refuses Lattice Aspect access to it',
  io: 'cannot be read from the disk',
  'not-a-file': 'has something other than a file in its place',
  folder: 'is in a folder that is not a folder, or cannot be read',
  damaged: 'is damaged: it reads, but is not what it should be',
  unanswered: 'could not be unlocked: Windows did not answer',
  'decrypt-refused': 'cannot be unlocked on this Windows sign-in (as after a Windows reset)',
  mismatch: 'holds a different key from the one your identity names',
};
/** One problem in a sentence: which file, where in the data folder, and what is wrong, with Windows' code when it gave one. */
export function problemWords(p: IdentityReadProblem): string {
  return `${FILE_WORDS[p.file]} (${p.path}, in Lattice Aspect’s data folder) ${FAILURE_WORDS[p.failure]}${p.code ? ` (${p.code})` : ''}.`;
}

/** The hints the identity service puts beside a name, in words: shown beside the name, never instead of it. */
export const LABEL_HINT_WORDS: Record<keyof Required<IdentityLabelHint>, string> = {
  needsNewName: 'needs a new name',
  mixedScript: 'this name mixes alphabets',
};
export function labelHints(hint: IdentityLabelHint | undefined | null): string[] {
  if (!hint) return [];
  return (Object.keys(LABEL_HINT_WORDS) as Array<keyof typeof LABEL_HINT_WORDS>).filter((k) => hint[k]).map((k) => LABEL_HINT_WORDS[k]);
}

// ---------------------------------------------------------------- roles, ids, addresses, codes

/** One line each: what a role allows (BRIEF.md 4.1). What each role may do in the project's room, documents, source and the rest. */
export const ROLE_ABOUT: Record<Role, string> = {
  owner: 'Holds the project: invites and removes people, and decides about deletion and hosting.',
  maintainer: 'Reads, discusses, edits and manages tasks, and integrates accepted changes.',
  contributor: 'Reads, discusses and edits shared documents, and proposes changes for review.',
  reviewer: 'Reads, comments and suggests changes, and sets review status. Does not edit.',
  viewer: 'Reads what the project shares. Does not comment or change anything.',
};
export const INVITE_ROLES: readonly CollabInviteRole[] = ['contributor', 'reviewer', 'viewer', 'maintainer'];

/** A short, readable form of a person, device or project id: never the whole key, never mistaken for a name. */
export function shortId(id: string | null | undefined): string {
  if (!id) return 'unknown';
  const body = id.replace(/^(pid1_|sp_|12D3KooW)/, '');
  return body.length <= 10 ? body : `${body.slice(0, 4)}…${body.slice(-4)}`;
}
/** A stable identity slot for a person or device id, so the same id has the same mark everywhere (always beside its text). */
export function idSlot(id: string | null | undefined): number {
  let h = 0;
  for (const ch of id ?? '') h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % IDENTITY_SLOTS;
}
/** Beside the members: what a name is and is not (two people can choose the same one). */
export const NAMES_NOTE = 'Each name is the one that person chose for themselves, so it is shown beside their short id: two people can choose the same name. The same id is the same person or device everywhere.';
/** When the engine has not listed the members yet (an older engine, or a project not read since it opened). */
export const NO_NAMES_NOTE = 'Members’ names are not known here yet: people and devices show as short ids until the project has been read with its members.';
/** The quiet marker beside a name. */
export const CHOSEN_MARK = 'chose this name';

/** How an address of this PC reads in the invitation and settings, and whether it can be chosen. */
export function addressWords(a: Pick<CollabInterfaceAddress, 'name' | 'address' | 'family' | 'loopback' | 'linkLocal' | 'selectable' | 'note'>): { label: string; note: string | null; selectable: boolean } {
  const label = `${a.address} (${a.name}, ${a.family})`;
  if (a.loopback) return { label, note: 'Reaches this PC only, not another computer.', selectable: a.selectable };
  if (a.linkLocal) return { label, note: 'Link-local: cannot be used for an invitation.', selectable: false };
  return { label, note: a.note, selectable: a.selectable };
}

/**
 * A comparison code as its groups, for large grouped display: an invitation's is twelve digits in three groups of four
 * ("1234 5678 9012"), an identity's four groups of four ("ABCD-EFGH-…"). Twelve digits sent ungrouped are grouped here.
 */
export function codeGroups(code: string): string[] {
  const groups = code.split(/[\s-]+/).filter(Boolean);
  if (groups.length === 1 && /^\d{12}$/.test(groups[0]!)) return groups[0]!.match(/\d{4}/g)!;
  return groups;
}

/** A host address an invitation names, by the kind the service marks it with: loopback and private ones said plainly. */
export const HOST_ADDRESS_WORDS: Record<'loopback' | 'private' | 'link-local' | 'public' | 'name', string> = {
  loopback: 'Reaches this PC only. An invitation from another computer shouldn’t point here.',
  private: 'Private: a local or Tailscale network.',
  'link-local': 'Link-local: this network segment only.',
  public: 'Public: on the internet.',
  name: 'A name, looked up when joining.',
};

/** A join link the desktop shell refused before it reached the page: plain words, with the shell's code beside them. */
export function linkRefusedWords(code: string): string {
  return `A join link opened Lattice Aspect, but it was not a whole invitation, so nothing was opened and nothing was joined (${code}). Ask for the invitation again, or paste it with Paste invitation.`;
}

/** How long an invitation lasts: the choices, the default first. */
export const LIFETIMES: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: COLLAB_INVITATION_DEFAULT_MINUTES, label: '15 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 24 * 60, label: '1 day' },
  { minutes: 7 * 24 * 60, label: '7 days' },
].filter((l) => l.minutes <= COLLAB_INVITATION_MAX_MINUTES);

/** When something happens or happened, in words. */
export function whenWords(at: number, now = Date.now()): string {
  const diff = at - now, m = Math.round(Math.abs(diff) / 60_000);
  const span = m < 1 ? 'less than a minute' : m < 60 ? `${m} minute${m === 1 ? '' : 's'}` : m < 48 * 60 ? `${Math.round(m / 60)} hour${Math.round(m / 60) === 1 ? '' : 's'}` : `${Math.round(m / 1440)} days`;
  return diff >= 0 ? `in ${span}` : `${span} ago`;
}

export const INVITATION_STATE_WORDS: Record<'open' | 'used' | 'expired' | 'cancelled', string> = { open: 'Open', used: 'Used', expired: 'Expired', cancelled: 'Cancelled' };

/** What to do next after a refusal, by its code; the service's own sentence is shown first. */
export function nextStep(code: string | undefined): string | null {
  switch (code) {
    case 'IDENTITY_NEEDED': return 'Set up your identity first: Identity, above.';
    case 'IDENTITY_PENDING': return 'Finish authorising this device from your other copy of Lattice Aspect first.';
    case 'IDENTITY_UNREADABLE': return 'Open Identity to restore it or start again.';
    case 'IDENTITY_LOCKED': return 'Unlock your identity, then try again.';
    case 'BUSY': case 'ENGINE_TIMEOUT': case 'INVITATION_BUSY': return 'Nothing was changed. Try again in a moment.';
    case 'ENGINE_NOT_RUNNING': case 'ENGINE_FAILED': return 'Open Connection › Diagnostics to see why.';
    case 'RELAY_NOT_SET_UP': return 'Set the relay addresses, the service address and the grant in Connection first.';
    case 'ADDRESS_NOT_AVAILABLE': return 'That address is no longer this PC’s. Choose another.';
    case 'INVITATION_EXPIRED': return 'Ask for a new invitation.';
    case 'INVITATION_MALFORMED': case 'INVITATION_CHANGED': return 'Copy the whole invitation again, exactly as it was sent.';
    case 'INVITATION_UNSUPPORTED': case 'VERSION_INCOMPATIBLE': return 'Update Lattice Aspect, then try again.';
    case 'HAS_MEMBERS': return 'You can still stop hosting with Leave: nothing is removed.';
    case 'DEVICES_STRANDED': return 'Your other devices hold this project through this PC: confirm again to forget it anyway.';
    case 'IN_DOUBT': return 'Look at your shared projects before trying again. If it is not there, try again.';
    case 'KEY_REUSED': return 'Close this and start again: a new request is made fresh.';
    case 'ALREADY_SHOWN': return 'Cancel that invitation and make a new one.';
    case 'INVITATION_UNSAFE': return 'Ask the person who invited you for a new invitation.';
    case 'CONFIRM_STALE': return 'This changed while you were deciding: look again.';
    case 'CHANGED_ELSEWHERE': return 'Another Lattice Aspect window changed this: look again.';
    case 'BLOCKED': return 'Fix the folder in Lattice Aspect’s data folder, then try again.';
    case 'ALREADY_ABOVE': return 'Nothing needed raising: try again to reconnect.';
    case 'READ_ONLY': return 'A newer version of Lattice Aspect wrote these files. Update to change them.';
    case 'FORBIDDEN': return 'This can be done only in Lattice Aspect on the PC.';
    case 'WRONG_PASSPHRASE': return 'Check the passphrase and try again.';
    case 'CONFIRM_REQUIRED': return 'Something changed since you looked. Look again, then confirm.';
    default: return null;
  }
}

// ---------------------------------------------------------------- package Z2: how this PC is reached

/** The one sentence the Share dialog says about the router (the owner’s wording, 2026-11-22). */
export const ROUTER_SENTENCE = 'While you share, Lattice Aspect asks your router to let invited people reach this PC. It stops when you stop sharing.';

/** What works instead when this network cannot host: said whenever hosting from here cannot reach other networks. */
export const HOST_ELSEWHERE = [
  'The other person shares the project instead, so their Lattice Aspect hosts it.',
  'Or move hosting to someone whose network allows it, in the project’s Hosting tab.',
  'Or, under Connection › Advanced, use a relay or a private network such as Tailscale.',
] as const;

export interface ReachWords { tone: Tone; title: string; lines: string[]; elsewhere: boolean }

/**
 * Whether people on other networks can reach this PC, in plain words (shared/collab/api.ts CollabReachSummary). People on
 * the same network can join in every case but relay-only; the words say so when the internet path does not work.
 */
export function reachWords(r: CollabReachSummary): ReachWords {
  const same = 'People on the same network as this PC can still join.';
  if (!r.mapping) return { tone: 'idle', title: 'Only people on this network can join', lines: ['Asking your router is turned off (Connection › Advanced), so people on other networks cannot reach this PC unless a relay is set there.'], elsewhere: true };
  switch (r.state) {
    case 'off': return { tone: 'idle', title: 'Your router is asked when you share', lines: [ROUTER_SENTENCE], elsewhere: false };
    case 'trying': return { tone: 'busy', title: 'Asking your router…', lines: ['Lattice Aspect is asking your router to forward one port to this PC.'], elsewhere: false };
    case 'mapped': {
      const v6 = r.globalIpv6 ? ` This PC also has ${r.globalIpv6 === 1 ? 'a global IPv6 address' : `${r.globalIpv6} global IPv6 addresses`}, which the link names too.` : '';
      return { tone: 'ok', title: 'People on other networks can reach this PC', lines: [`Your router forwards a port to Lattice Aspect while you share (${r.protocol === 'upnp' ? 'UPnP' : r.protocol === 'nat-pmp' ? 'NAT-PMP' : 'PCP'}), at ${r.external?.replace(/^\/ip4\/([^/]+)\/tcp\/(\d+)$/, '$1, port $2') ?? 'its public address'}.${v6}`], elsewhere: false };
    }
    case 'unavailable': {
      const why = r.reason === 'shared-address'
        ? `Your internet provider shares one public address among many customers (your router’s own address, ${r.routerAddress ?? 'in 100.64.0.0/10'}, is a shared one), so nobody on the internet can reach this PC through it.`
        : r.reason === 'double-nat'
          ? `Your router sits behind another router (its own address, ${r.routerAddress ?? 'a private one'}, is private), so a port it forwards does not reach the internet.`
          : r.reason === 'refused'
            ? 'Your router answered but would not forward a port (port forwarding, UPnP or NAT-PMP may be switched off in its settings).'
            : r.reason === 'no-public-address'
              ? 'Your router forwarded a port but did not say a public address it can be reached at.'
              : 'No router answered (none of PCP, NAT-PMP or UPnP), so people on other networks probably cannot reach this PC.';
      const v6 = r.globalIpv6 ? ` The link still names this PC’s global IPv6 address${r.globalIpv6 === 1 ? '' : 'es'}, which works for someone with IPv6 if your router lets it in.` : '';
      return { tone: 'warn', title: 'People on other networks may not reach this PC', lines: [`${why}${v6}`, same], elsewhere: true };
    }
  }
}

/** What Windows Firewall will do with the listener, when there is something to say. */
export function firewallWords(state: CollabReachSummary['firewall']): string | null {
  if (state === 'prompt') return 'Windows asks once whether Lattice Aspect may accept connections. Choose Allow (private networks is enough at home). If you cancel, people cannot reach this PC.';
  if (state === 'blocked') return 'Windows Firewall blocks Lattice Aspect, so people cannot reach this PC. Allow it in Windows Security › Firewall & network protection › Allow an app through firewall (this needs an administrator).';
  return null;
}
