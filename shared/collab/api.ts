import { z } from 'zod/v3';
import type { Role } from './access.js';
import { safeLabelSchema } from './identity-api.js';
import { deviceIdSchema, sharedProjectIdSchema, type DeviceId, type PersonId } from './ids.js';
import { COLLAB_LIMITS } from './limits.js';
import { DURABILITY_STATES, type DurabilityState, type SignedStatement } from './protocol.js';
import { COMMAND_DURABILITY_LABEL, SYNC_LIMITS, SYNC_STATES, SYNC_STATE_LABEL } from './sync.js';

/**
 * What the page sends to and reads from the service's Shared projects routes (package 2E; docs/collab/progress/2E.md):
 * every request body as a bounded, strict zod schema the route checks, and every answer as a type. The routes put the
 * collaboration engine behind the app's own service; the page never talks to the engine or to a peer.
 *
 * Every change needs the page key, the app's own Origin and this start's approval token, checked before the body is
 * read, and no body above COLLAB_BODY_MAX is read at all. Changes that make something new (share, invitation, join) carry
 * a `requestKey`, passed to the engine, so sending the same request again after a lost answer makes nothing twice.
 *
 * No Node import: the page type-checks against this file.
 */

/** The largest body a Shared projects route reads (an invitation's text with a destination fits with room to spare). */
export const COLLAB_BODY_MAX = 32 * 1024;
/** An invitation's default lifetime (BRIEF.md 5.2), and the longest an inviter may set (the core's own bound). */
export const COLLAB_INVITATION_DEFAULT_MINUTES = 15;
export const COLLAB_INVITATION_MAX_MINUTES = Math.floor(COLLAB_LIMITS.invitationLifetimeMs / 60_000);
/** At most this many listen addresses and relays in the connection settings (the engine's own bounds). */
export const COLLAB_ADDRESSES_MAX = 8;
export const COLLAB_RELAYS_MAX = 8;

/** The roles an invitation may propose (BRIEF.md 4.1). Ownership is never handed out by an invitation: it is transferred. */
export const COLLAB_INVITE_ROLES = ['maintainer', 'contributor', 'reviewer', 'viewer'] as const satisfies readonly Role[];
export type CollabInviteRole = (typeof COLLAB_INVITE_ROLES)[number];

/**
 * Why a Shared projects route did not do what it was asked, beyond the app's usual codes (FORBIDDEN, BAD_REQUEST,
 * TOO_LARGE, MODULE_OFF). The message beside each is a sentence for the page. The identity states (IDENTITY_*) tell the
 * page which step to offer: set up an identity, wait for this device's authorisation, recover it, or unlock it.
 */
export const COLLAB_API_CODES = [
  'IDENTITY_NEEDED', 'IDENTITY_PENDING', 'IDENTITY_UNREADABLE', 'IDENTITY_LOCKED', 'IDENTITY_MISMATCH', 'BUSY',
  'ENGINE_NOT_RUNNING', 'ENGINE_TIMEOUT', 'ENGINE_FAILED',
  'NOT_FOUND', 'NOT_HOST', 'NOT_OPEN', 'NOT_JOINED', 'ACCESS_REMOVED', 'ALREADY_SHARED', 'ALREADY_ATTACHED', 'ALREADY_JOINED', 'OWN_PROJECT',
  'NO_ROUTE', 'RELAY_NOT_SET_UP', 'ADDRESS_NOT_AVAILABLE', 'NETWORK',
  'INVITATION_MALFORMED', 'INVITATION_UNSUPPORTED', 'INVITATION_CHANGED', 'INVITATION_EXPIRED', 'VERSION_INCOMPATIBLE',
  'HAS_MEMBERS', 'CONFIRM_REQUIRED', 'READ_ONLY', 'LIMIT', 'LOCAL_PROJECT_FAILED',
  // the follow-on to the engine binding's second fix pass (docs/collab/progress/2E.md, "Follow-on"):
  // KEY_REUSED: the request key was already used for a different request; nothing was done (send a new key for a new request).
  // IN_DOUBT: a request with this key began before the engine stopped and was never recorded as finished; the service read
  //   what exists and could not find it made (`inDoubt.outcome` 'not-made') or could not tell ('unknown'). Never retried by itself.
  // DEVICES_STRANDED: forgetting this hosted project strands this person's other devices (`devices`): ask again, then send
  //   the same forget with `strand` naming them all.
  'KEY_REUSED', 'IN_DOUBT', 'DEVICES_STRANDED',
  // the first review's fixes (docs/collab/progress/2E.md, "Follow-on"):
  // ALREADY_SHOWN: the invitation made with this request key was already answered once; its text and code are never
  //   shown again (`invitationId` says which). Cancel it and make a new one if they were lost.
  // INVITATION_UNSAFE: the invitation's host addresses point at Lattice Aspect's own ports on this PC.
  'ALREADY_SHOWN', 'INVITATION_UNSAFE',
  // package Z2: INVITATION_TYPO: a typed invite code whose check does not match (a character mistyped);
  // RECONNECT_LINK: what was pasted is a reconnect link, not an invitation (`projectId` says which project): reconnect instead
  'INVITATION_TYPO', 'RECONNECT_LINK',
  // package Z3: INVITATION_UNKNOWN: an invite code that leads to no open invitation (wrong, used, cancelled, expired or
  // never made: one answer, in the same words and time)
  'INVITATION_UNKNOWN',
  // 2026-11-26: INVITATION_BUSY: the invitation could not be checked just now (its comparison code's key derivation
  // failed); that says nothing about the text, and nothing was changed: try again (503)
  'INVITATION_BUSY',
] as const;
export type CollabApiCode = (typeof COLLAB_API_CODES)[number];

/**
 * What a refusal's body holds: always `error` (a sentence) and `code`; with DEVICES_STRANDED the devices that would be
 * stranded; with IN_DOUBT what the service found when it read what exists.
 */
export interface CollabErrorBody {
  error: string;
  code: string;
  devices?: DeviceId[];
  inDoubt?: CollabInDoubtView;
  /** With ALREADY_SHOWN: the invitation that request made. */
  invitationId?: string;
  /**
   * Integration pass: with HAS_MEMBERS, how many active members other than you hold the project through this PC, its
   * only host (the engine binding's third fix pass counts them).
   */
  otherMembers?: number;
  /** Package Z2: with RECONNECT_LINK, the project the link is for. */
  projectId?: string;
}

/**
 * A request whose first run the engine never recorded as finished (it stopped in the middle), as the service settled it by
 * reading what exists: `made` is answered as the request's ordinary success (with `recovered: true`), so a refusal carries
 * only `not-made` (nothing exists: send it again with a new request key) or `unknown` (the engine could not be read).
 */
export interface CollabInDoubtView {
  request: 'share' | 'invite' | 'join';
  outcome: 'not-made' | 'unknown';
  projectId: string | null;
}

/** Where a shared project can stand, as the engine says it: a replica's sync state, or a host's `hosting`, `read-only`, `closed`. */
export const COLLAB_PROJECT_STATES = [...SYNC_STATES, 'hosting', 'read-only', 'closed'] as const;
export type CollabProjectState = (typeof COLLAB_PROJECT_STATES)[number];
/** The words for each state; the page's wording table (`stateLabel` in every answer is the same words). */
export const COLLAB_PROJECT_STATE_LABEL: Record<CollabProjectState, string> = {
  ...SYNC_STATE_LABEL, hosting: 'Hosting', 'read-only': 'Read-only: a newer version wrote this project', closed: 'Not syncing',
};
/**
 * Where one of this device's commands stands. `reconcile` means "may have been accepted": an earlier send may have reached
 * the host, so the person checks the project before doing it again; it is never shown as not accepted.
 */
export const COLLAB_DURABILITY_STATES = DURABILITY_STATES;
export type CollabDurabilityState = DurabilityState;
export const COLLAB_DURABILITY_LABEL: Record<CollabDurabilityState, string> = COMMAND_DURABILITY_LABEL;

/**
 * The engine's own error codes (its `collab-error` events) the service has a sentence for; an unknown one is shown with
 * the engine's words. `lastError.code` carries the code, `lastError.message` the sentence.
 */
export const COLLAB_ENGINE_ERROR_CODES = [
  'engine-fault', 'restart-failed', 'end-unrecorded', 'forget-unfinished', 'reopen-failed', 'creation-unfinished', 'events-dropped', 'mode-failed',
  // integration pass: the engine's record of recent request keys could not be read at its start (set aside, never deleted)
  'keys-unreadable',
] as const;
export type CollabEngineErrorCode = (typeof COLLAB_ENGINE_ERROR_CODES)[number];
/**
 * Why the engine's network is in its mode (`network.reason`). `dial-only`: this PC only connects out to a host (a loopback
 * listener for the length of a dial, nothing another device can reach).
 */
export const COLLAB_NET_REASONS = ['off', 'lan', 'relay-only', 'dial-only', 'idle', 'waiting', 'no-relay', 'not-configured', 'stopped', 'identity-changed', 'identity-forgotten', 'identity-idle', 'mode-failed'] as const;
export type CollabNetReason = (typeof COLLAB_NET_REASONS)[number];
/** Nearby discovery as the connection route reports it: off, on, wanted but waiting for a hosted project to listen, or refused. */
export type CollabNearbyState = 'off' | 'on' | 'waiting' | 'refused';

// ---------------------------------------------------------------- request bodies

/** A caller's idempotency key: the same key again returns the first result and makes nothing new (the engine keeps it 10 minutes). */
export const collabRequestKeySchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'a request key is 8 to 64 letters, digits, dashes or underscores');
/** A local project's id (server/lib/ids.ts newId('proj')). */
export const localProjectIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/, 'not a project id');
/** An IP address as text; the service checks it is one of this PC's own interface addresses now. */
const ipAddress = z.string().min(2).max(64).regex(/^[0-9A-Fa-f:.]+$/, 'not an IP address');

/** POST /api/collab/projects/preview: what sharing this local project would do. Changes nothing. */
export const collabSharePreviewSchema = z.object({ localProjectId: localProjectIdSchema, name: safeLabelSchema.optional() }).strict();
/** POST /api/collab/projects: share an existing local project as a new shared project hosted on this device. */
export const collabShareSchema = z.object({ localProjectId: localProjectIdSchema, name: safeLabelSchema.optional(), requestKey: collabRequestKeySchema }).strict();

/** How a guest reaches this device: on the local network at exactly these addresses of this PC, or through the relay service. */
export const collabInviteRouteSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('lan'), addresses: z.array(ipAddress).min(1).max(COLLAB_ADDRESSES_MAX) }).strict(),
  z.object({ kind: z.literal('relay') }).strict(),
  // package Z2: no choice to make: the addresses this PC listens on by itself, and its router's public address when the
  // router forwards a port (the inviting device hosts)
  z.object({ kind: z.literal('auto') }).strict(),
]);
/** POST /api/collab/projects/:id/invitations. */
export const collabInviteSchema = z.object({
  role: z.enum(COLLAB_INVITE_ROLES),
  lifetimeMinutes: z.number().int().min(1).max(COLLAB_INVITATION_MAX_MINUTES).default(COLLAB_INVITATION_DEFAULT_MINUTES),
  route: collabInviteRouteSchema,
  note: z.string().max(500).optional(),
  requestKey: collabRequestKeySchema,
}).strict();

const invitationText = z.string().min(1).max(SYNC_LIMITS.invitationChars + 64);
/** POST /api/collab/join/preview: reads a pasted invitation. Connects to nothing and keeps nothing. */
export const collabJoinPreviewSchema = z.object({ text: invitationText }).strict();
/** Where a joined project lives on this PC: a new local project in a folder (made when it is not there yet), or an existing local project. */
export const collabJoinDestinationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('new'), name: safeLabelSchema, folder: z.string().min(3).max(1000) }).strict(),
  z.object({ kind: z.literal('attach'), localProjectId: localProjectIdSchema }).strict(),
]);
/** POST /api/collab/join: starts the join and answers at once; its states arrive through the project's view. */
export const collabJoinSchema = z.object({ text: invitationText, destination: collabJoinDestinationSchema, requestKey: collabRequestKeySchema }).strict();

/**
 * POST /api/collab/projects/:id/forget: `confirm` repeats the project's id. `strand` (follow-on): this person's other
 * devices that hold a hosted project through this one, exactly as a DEVICES_STRANDED refusal named them, sent only after the
 * person confirmed a second time that those devices lose the project.
 */
export const collabForgetSchema = z.object({ confirm: sharedProjectIdSchema, strand: z.array(deviceIdSchema).max(64).optional() }).strict();
/**
 * POST /api/collab/projects/:id/attach (follow-on): attaches a shared project this PC holds but no local project carries
 * (a join whose local side failed, or one found after a crash) to a new local project in a folder, or an existing one.
 */
export const collabAttachSchema = z.object({ destination: collabJoinDestinationSchema }).strict();
/** The body of a change that takes nothing (leave, open, retry, unlock). */
export const collabEmptySchema = z.object({}).strict();

const relayAddress = z.string().min(8).max(256).regex(/^\/[\x21-\x7e]+$/, 'not a relay address');
/** POST /api/collab/connection: how this device may be reached. Saving it opens nothing: the engine uses it only while a project needs the network. */
export const collabConnectionSchema = z.object({
  lan: z.object({ enabled: z.boolean(), addresses: z.array(ipAddress).max(COLLAB_ADDRESSES_MAX), port: z.number().int().min(0).max(65_535) }).strict(),
  /** Nearby discovery (mDNS) while this device listens on the local network. */
  nearby: z.boolean(),
  /** No inbound listener at all: every connection goes through a relay. */
  relayOnly: z.boolean(),
  relays: z.array(relayAddress).max(COLLAB_RELAYS_MAX),
  /** The relay service's HTTPS base address, for invitations over the internet. */
  rendezvous: z.string().min(8).max(512).regex(/^https?:\/\/[\x21-\x7e]+$/, 'not a web address').nullable(),
  /**
   * Package Z2 (AGENTS.md rule 6, third exception): while a project is shared or joined, ask the router to forward one port
   * to Lattice Aspect. On unless the person turns it off under Advanced.
   */
  routerMapping: z.boolean().default(true),
}).strict();
/** Package Z2, POST /api/collab/join/reconnect: a reconnect link the host gave, for a project this PC holds. */
export const collabReconnectSchema = z.object({ text: z.string().min(1).max(1000) }).strict();
/** POST /api/collab/connection/grant: the relay service's grant, a secret; null clears it. Never returned. */
export const collabGrantSchema = z.object({ grant: z.string().min(8).max(2048).regex(/^[\x21-\x7e]+$/, 'a grant is printable text with no spaces').nullable() }).strict();

export type CollabSharePreviewInput = z.output<typeof collabSharePreviewSchema>;
export type CollabShareInput = z.output<typeof collabShareSchema>;
export type CollabInviteInput = z.output<typeof collabInviteSchema>;
export type CollabJoinPreviewInput = z.output<typeof collabJoinPreviewSchema>;
export type CollabJoinInput = z.output<typeof collabJoinSchema>;
export type CollabConnectionInput = z.output<typeof collabConnectionSchema>;
export type CollabReconnectInput = z.output<typeof collabReconnectSchema>;

// ---------------------------------------------------------------- answers

/**
 * Whether this device can use its identity for Shared projects now, read without decrypting anything: `ready`,
 * `none` (set one up), `pending` (waiting for its authorisation from the person's other device), `unreadable` (the keys
 * cannot be read on this Windows sign-in, or the file is damaged), `locked` (the person locked it: unlock to share or
 * join), `busy` (the identity file could not be read just now).
 */
export type CollabIdentityGate = 'ready' | 'none' | 'pending' | 'unreadable' | 'locked' | 'busy';

/** Whether sharing a project sends anything of its folder by itself: never. Members see only what someone puts into the project (package T2: the words say what is shared now). */
export interface CollabContentNote { shared: false; note: string }
export const COLLAB_CONTENT_NOTE: CollabContentNote = {
  shared: false,
  note: 'Nothing from the project’s folder is shared automatically. Members see only what someone puts into the project, such as messages, tasks, decisions, shared documents, artifacts, knowledge and source proposals.',
};

export interface CollabErrorView { code: string; message: string; at: number }

/** One device of a member as this device has seen it in the project (this device included when it hosts). */
export interface CollabDeviceView {
  deviceId: DeviceId;
  personId: PersonId | null;
  connection: 'connected' | 'disconnected';
  route: 'direct' | 'relay' | null;
  thisDevice: boolean;
  /** When this device last saw it change. */
  seenAt: number;
}

/** An invitation made here, as it is kept: never its text, secret or comparison code again. */
export interface CollabInvitationView {
  invitationId: string;
  role: CollabInviteRole;
  route: 'lan' | 'relay';
  createdAt: number;
  expiresAt: number;
  state: 'open' | 'used' | 'expired' | 'cancelled';
}

/**
 * A host refused this device as below a restore's floor (package 2D): the verified number, what confirming would void,
 * and what the page passes to POST /api/collab/identity/raise-floor (`statement`, `confirm`). `verified` is false when this
 * installation could not check the floor (a device holds no person key): the person confirms from their own installation.
 */
export interface CollabFloorView {
  floor: number;
  verified: boolean;
  devicesVoided: DeviceId[];
  confirm: { personId: PersonId; deviceId: DeviceId } | null;
  statement: SignedStatement;
  problem: string | null;
}

export type CollabNeedsYou = 'floor-too-low' | 'access-removed' | 'delegation-refused' | 'identity' | null;

export interface CollabProjectSummary {
  projectId: string;
  name: string | null;
  /** The local project it is attached to, from the side table (null when none). */
  localProjectId: string | null;
  localName: string | null;
  /** How this device holds it: as its host, or as a replica of another device's. */
  role: 'host' | 'replica';
  /** This person's role in the project, as created (owner) or invited. */
  memberRole: Role | null;
  hostDeviceId: DeviceId | null;
  thisDeviceHosts: boolean;
  /** The engine's own word for where it stands (a replica's sync state, or hosting, read-only, closed). */
  state: string;
  stateLabel: string;
  joined: boolean;
  open: boolean;
  /** Reopened when the app starts; false once left. */
  active: boolean;
  ended: { state: string; code: string | null; at: number } | null;
  /** Follow-on: why it ended, in a sentence, while `ended` is set (null otherwise). */
  endedReason: string | null;
  /** Follow-on: what the person can do with an ended project: forget it (it cannot be opened again). Null otherwise. */
  endedAction: 'forget' | null;
  members: number;
  connectedDevices: number;
  connection: 'direct' | 'relay' | 'mixed' | 'none';
  pending: { commands: number; drafts: number };
  openInvitations: number;
  needsYou: CollabNeedsYou;
  lastError: CollabErrorView | null;
  updatedAt: number;
}

/**
 * Integration pass: one member of a project, as the engine lists the members this person may see. `label` is the name that
 * person chose for themselves (`labelChosenBy: 'self'`), cleaned again here for display and used for nothing else: two
 * people can choose the same name, so the page always shows it beside the person's short id, never alone. `labelHint`
 * marks a name that mixes alphabets, or one only shown cleaned (`needsNewName`). Each device's `connection` is the
 * engine's, `away` included.
 */
export interface CollabPersonView {
  personId: PersonId;
  role: Role;
  status: 'active' | 'removed' | 'left';
  label: string | null;
  labelChosenBy: 'self';
  labelHint: { needsNewName?: true; mixedScript?: true };
  /** This PC's own person. */
  you: boolean;
  devices: Array<{ deviceId: DeviceId; connection: 'connected' | 'away' | 'disconnected'; thisDevice: boolean }>;
}

export interface CollabProjectDetail extends CollabProjectSummary {
  devices: CollabDeviceView[];
  /**
   * Integration pass: the members, a page at a time (at most 64), oldest person id first; null when the engine has not
   * listed them yet (an engine from before its third fix pass, or a project not read since it opened). `peopleNext` is the
   * person id to pass as `?peopleAfter=` on this route for the next page, null on the last.
   */
  people: CollabPersonView[] | null;
  peopleNext: PersonId | null;
  invitations: CollabInvitationView[];
  floor: CollabFloorView | null;
  /** The latest durability the engine hinted for this device's commands; GET …/commands is the record. */
  durability: Array<{ commandKey: string; durability: string; code: string | null; at: number; label: string }>;
  content: CollabContentNote;
}

export interface CollabEngineView { state: string; reason: string | null }
/** `reasonLabel` (follow-on): `reason` in a sentence. */
export interface CollabNetworkView { mode: string; reason: string; listening: number; nearby: boolean | null; reasonLabel: string }

/** GET /api/collab/projects. */
export interface CollabProjectsAnswer {
  engine: CollabEngineView;
  identity: CollabIdentityGate;
  network: CollabNetworkView | null;
  projects: CollabProjectSummary[];
  /** Shared projects connected to at least one other device now, and commands not yet accepted: what an install would interrupt. */
  live: { sessions: number; unsent: number };
  lastError: CollabErrorView | null;
}

/** GET …/commands; answered for open, closed, left and ended projects alike (the engine reads its store). `label`: the durability's words. */
export interface CollabCommandsAnswer {
  commands: Array<{ seq: number; commandKey: string; type: string; durability: string; code: string | null; createdAt: number; attempts: number; label: string }>;
  next: number | null;
}

/**
 * POST …/open. `opened` false (follow-on): the project ended (its access was removed, or a join never completed) and
 * cannot be opened again; `ended` and `endedReason` say why, and forgetting it is the action. Not a failure: 200.
 */
export interface CollabOpenAnswer {
  projectId: string;
  state: string;
  stateLabel: string;
  opened: boolean;
  ended: { state: string; code: string | null; at: number } | null;
  endedReason: string | null;
  endedAction: 'forget' | null;
}

/**
 * POST …/forget. `deferred` true (follow-on): the copy is closed and will never be opened again, but its folder could not
 * be removed yet (a file in use); Lattice Aspect finishes it at the engine's next start. The project leaves the list at
 * once either way. `note` says it in a sentence when deferred.
 */
export interface CollabForgetAnswer {
  projectId: string;
  forgotten: boolean;
  localProjectId: string | null;
  deferred: boolean;
  note: string | null;
}

/** POST /api/collab/projects/preview. */
export interface CollabSharePreview {
  localProjectId: string;
  localName: string;
  name: string;
  memberRole: 'owner';
  alreadyShared: string | null;
  identity: CollabIdentityGate;
  /** Sharing makes nothing listen: this device is reachable only once an invitation is made or a member connects. */
  listens: false;
  what: string[];
  content: CollabContentNote;
}

/** POST /api/collab/projects. */
export interface CollabShareAnswer {
  projectId: string;
  localProjectId: string;
  name: string;
  role: 'host';
  memberRole: 'owner';
  listening: boolean;
  content: CollabContentNote;
  /** Follow-on: true when the engine had begun this share before it stopped, and the service found the project it made. */
  recovered?: boolean;
}

/** POST /api/collab/projects/:id/invitations: the only answer that ever holds the text and the comparison code. */
export interface CollabInvitationAnswer {
  invitationId: string;
  text: string;
  code: string;
  expiresAt: number;
  role: CollabInviteRole;
  route: 'lan' | 'relay' | 'auto';
  /** Where the invitation says this device can be reached. */
  reachableAt: string[];
  /**
   * Package Z2: the link to send (`lattice-aspect://join/…`): the compact form when the invitation packs, the long text
   * otherwise. No lookup service exists, so it carries everything, the host's addresses included.
   */
  link: string;
  /**
   * Package Z3: the invite code: where to reach this PC and the invitation's secret, in groups of four (28 characters for
   * an IPv4 address, 48 for an IPv6 one); everything else the joiner's app learns from this PC once both have proved they
   * know it. Null through a relay.
   */
  inviteCode: string | null;
  /** Package Z3: when the code names this PC's public address, a longer one (40 characters) holding its same-network address too. */
  inviteCodeLocal: string | null;
  /** Package Z2: whether people on other networks can reach this PC now, at the moment the invitation was made. */
  reach: CollabReachSummary;
  rendezvous: boolean;
  /**
   * Always false since the follow-on: an invitation's chosen addresses belong to it and never rewrite the saved connection
   * settings (this PC listens on what open invitations and members need beside the saved addresses). Kept for the page.
   */
  connectionChanged: boolean;
  once: string;
}

/** POST /api/collab/join/preview. */
export interface CollabJoinPreview {
  projectId: string;
  name: string | null;
  inviter: { personId: PersonId; deviceId: DeviceId };
  hostDeviceId: DeviceId;
  role: Role;
  expiresAt: number;
  /** Compare it with the code the inviter reads out over another channel. */
  code: string;
  routes: { addresses: number; relay: boolean };
  /**
   * Follow-on: the host addresses the invitation names, each marked, so one aimed at this PC's own loopback looks
   * different from one on the local network: `loopback` (this PC only), `private` (a local or Tailscale network),
   * `link-local`, `public`, or `name` (a DNS name). An invitation naming Lattice Aspect's own ports here is refused.
   */
  hostAddresses: Array<{ address: string; kind: 'loopback' | 'private' | 'link-local' | 'public' | 'name' }>;
  alreadyHeld: 'host' | 'replica' | null;
  identity: CollabIdentityGate;
  what: string[];
}

/** POST /api/collab/join: the join has started; its states arrive through the project's view and the live stream. */
export interface CollabJoinAnswer {
  projectId: string; localProjectId: string | null; state: string; stateLabel: string;
  /** Follow-on: true when the engine had begun this join before it stopped, and the service found the project it joined. */
  recovered?: boolean;
  /**
   * Integration pass: this join replaced a copy whose access had been removed, and kept this many of your changes the
   * host never accepted, as drafts.
   */
  keptDrafts?: number;
}

/**
 * POST …/leave (integration pass). `otherMembers`: for a project this PC hosts, how many other active members hold it
 * through this PC; they cannot sync until it is opened again here (`note` says so). 0 otherwise.
 */
export interface CollabLeaveAnswer { projectId: string; left: boolean; otherMembers: number; note: string | null }

/** POST /api/collab/projects/:id/attach. */
export interface CollabAttachAnswer { projectId: string; localProjectId: string; localName: string }

/** One address of this PC as GET /api/collab/connection offers it. */
export interface CollabInterfaceAddress {
  name: string;
  address: string;
  family: 'IPv4' | 'IPv6';
  loopback: boolean;
  linkLocal: boolean;
  /** Loopback addresses reach this PC only; link-local ones cannot be used (they need a zone). */
  selectable: boolean;
  note: string | null;
}

export interface CollabConnectionSettings {
  lan: { enabled: boolean; addresses: string[]; port: number };
  nearby: boolean;
  relayOnly: boolean;
  relays: string[];
  rendezvous: string | null;
  /** Package Z2: ask the router to forward a port while sharing or joined; absent (an older file) is on. */
  routerMapping?: boolean;
}

/**
 * Package Z2: how this PC is reached from other networks, for the Share dialog and Connection. `automatic`: no Advanced
 * settings are saved, so the app chooses the addresses itself. `mapping`: whether asking the router is on. `state`: off (not
 * sharing now, or asking is off), trying, mapped (the router forwards a port: `external` is the public address and port), or
 * unavailable with `reason`: `no-router` (no router answered PCP, NAT-PMP or UPnP), `refused` (it answered and said no),
 * `shared-address` (the router's own address `routerAddress` is in 100.64.0.0/10: the provider shares one public address
 * among customers), `double-nat` (the router's own address is private: it sits behind another router),
 * `no-public-address`. `firewall`: what Windows Firewall will do with the listener. `globalIpv6`: global IPv6 addresses
 * this PC listens on (reachable when the router lets them in; `pinholes` of them opened). `sameNetwork`: local-network
 * addresses an invitation names.
 */
export interface CollabReachSummary {
  automatic: boolean;
  mapping: boolean;
  state: 'off' | 'trying' | 'mapped' | 'unavailable';
  protocol: 'pcp' | 'nat-pmp' | 'upnp' | null;
  external: string | null;
  reason: 'no-router' | 'refused' | 'shared-address' | 'double-nat' | 'no-public-address' | null;
  routerAddress: string | null;
  firewall: 'off' | 'allowed' | 'blocked' | 'prompt' | 'unknown';
  globalIpv6: number;
  pinholes: number;
  sameNetwork: number;
}

/** Package Z2, GET /api/collab/projects/:id/reconnect-link: where this PC hosts the project now, for members whose addresses both changed. */
export interface CollabReconnectLink { link: string; code: string; addresses: number }
/** Package Z2, POST /api/collab/join/reconnect. */
export interface CollabReconnectAnswer { projectId: string; state: string; stateLabel: string }

/** GET /api/collab/connection. The grant is only ever `set` or `not set` (or `unreadable` after a Windows reinstall). */
export interface CollabConnectionView {
  settings: CollabConnectionSettings;
  saved: boolean;
  grant: 'set' | 'not set' | 'checking' | 'unreadable';
  grantNote: string | null;
  interfaces: CollabInterfaceAddress[];
  network: CollabNetworkView | null;
  note: string;
  /**
   * Follow-on: nearby discovery as it stands. `waiting`: it is on in the settings, but runs only while a hosted project
   * listens on the local network (the engine refuses it while this PC only connects out); `refused`: the engine could not
   * start it, `note` says why.
   */
  nearbyState: { state: CollabNearbyState; note: string | null };
  /** Package Z2: how this PC is reached from other networks now. */
  reach: CollabReachSummary;
}

/** The kinds of change the live stream says (ids only): read the matching route again. */
export const COLLAB_CHANGE_KINDS = ['projects', 'project', 'invitations', 'connection', 'identity', 'engine'] as const;
export type CollabChangeKind = (typeof COLLAB_CHANGE_KINDS)[number];
