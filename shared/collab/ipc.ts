import { z } from 'zod/v3';
import { roleSchema } from './access.js';
import { B64URL_RE, SHARED_PROJECT_ID_RE, deviceIdSchema, jsonValueSchema, labelSchema, personIdSchema, seqSchema, sharedProjectIdSchema, tokenSchema } from './ids.js';
import { DURABILITY_STATES, signedStatementSchema } from './protocol.js';
import { ROOM_EVENTS, ROOM_OPS, ROOM_OP_DEADLINE_MS, ROOM_OP_NAMES } from './room.js';
import { KNOWLEDGE_EVENTS, KNOWLEDGE_OPS, KNOWLEDGE_OP_DEADLINE_MS, KNOWLEDGE_OP_NAMES } from './knowledge.js';
import { AGENT_EVENTS, AGENT_OPS, AGENT_OP_DEADLINE_MS, AGENT_OP_NAMES } from './agents.js';
import { SOURCE_EVENTS, SOURCE_OPS, SOURCE_OP_DEADLINE_MS, SOURCE_OP_NAMES } from './source.js';
import { SHARE_EVENTS, SHARE_OPS, SHARE_OP_DEADLINE_MS, SHARE_OP_NAMES } from './share.js';
import { LIFECYCLE_OPS, LIFECYCLE_OP_DEADLINE_MS, LIFECYCLE_OP_NAMES } from './lifecycle.js';
import { ARTIFACT_OPS, ARTIFACT_OP_DEADLINE_MS, ARTIFACT_OP_NAMES } from './artifacts.js';
import { SHARED_ISSUE_OPS, SHARED_ISSUE_OP_DEADLINE_MS, SHARED_ISSUE_OP_NAMES, WORK_EVENTS } from './issues.js';
import { CALL_EVENTS, CALL_OPS, CALL_OP_DEADLINE_MS, CALL_OP_NAMES } from './call.js';
import { DOC_LIVE_OPS, DOC_LIVE_OP_DEADLINE_MS, DOC_LIVE_OP_NAMES } from './doc-live.js';
import { HOSTING_OPS, HOSTING_OP_DEADLINE_MS, HOSTING_OP_NAMES } from './hosting.js';

/**
 * The messages between the service and the Shared projects engine (docs/collab/ARCHITECTURE.md, decisions 1 and 16;
 * package 1B). The engine is a separate Node process the service starts with an IPC channel, so a busy engine never stalls
 * the window the service shares a process with. Every message either side sends is one of the unions below, checked with
 * zod where it arrives, and none is larger than COLLAB_IPC_MAX_BYTES once written out as JSON.
 *
 * Requests go from the service to the engine. Each carries an id the reply brings back and a deadline, in milliseconds
 * since the epoch on this PC's clock (both processes read the same one): the engine does not start a request whose deadline
 * has passed, and answers DEADLINE for one it could not finish by then; the service gives up on it at the same moment. A
 * reply is ok with the op's result, or an error with a code from COLLAB_IPC_ERROR_CODES and words a person can read. Events
 * go from the engine to the service unasked: ready (it listens for requests), heartbeat (it is alive) and stopping (it is
 * about to exit).
 *
 * Versions. The first request is hello, carrying the service's protocol and build. The engine refuses it with
 * VERSION_MISMATCH when either differs from its own, then exits; the service keeps it stopped rather than starting it again,
 * since a second start would load the same mismatched files. Any other request before an accepted hello is NOT_READY.
 *
 * Adding an op (a later package): one entry in COLLAB_OPS with its body and result schemas, one variant in
 * collabRequestSchema, and a handler its engine service registers (server/collab/engine/host.ts, EngineService.register).
 * Raise COLLAB_IPC_PROTOCOL whenever a message changes shape, so an engine and a service of different shapes refuse each
 * other at hello instead of misreading each other later.
 *
 * Nothing here touches a file, a socket or a clock: it is shared by both processes and type-checked for the page too.
 */

/** Raised whenever a message changes shape. */
export const COLLAB_IPC_PROTOCOL = 1;
/** The largest message either side sends or accepts, measured as UTF-8 JSON. Bulk data never goes over this channel. */
export const COLLAB_IPC_MAX_BYTES = 256 * 1024;
/** The longest a request may be given; a later deadline is cut to this, so nothing waits on the engine without end. */
export const COLLAB_IPC_MAX_DEADLINE_MS = 120_000;

/** How the engine ends, so the service can tell a crash from what it asked for. */
export const COLLAB_ENGINE_EXIT = {
  /** It was asked to stop and did. */
  stopped: 0,
  /** Node's own exit code for an uncaught error. */
  crashed: 1,
  /** Its IPC channel closed: the service that started it is gone, so it exits rather than run on unowned. */
  parentGone: 2,
  /** It refused the service's hello: the two are not the same build. */
  refused: 3,
  /** It was started without an IPC channel (by hand), which it never serves. */
  noChannel: 4,
  /**
   * An error nothing handled (an unhandled rejection or an uncaught exception) reached it, so it ended itself rather than
   * run on in a state nobody knows (server/collab/engine/fatal.ts). The supervisor restarts it within its limit.
   */
  fault: 5,
} as const;

export const COLLAB_IPC_ERROR_CODES = ['BAD_REQUEST', 'UNKNOWN_OP', 'NOT_READY', 'VERSION_MISMATCH', 'DEADLINE', 'BUSY', 'TOO_LARGE', 'STOPPING', 'FAILED', 'ENGINE_GONE'] as const;
export type CollabIpcErrorCode = (typeof COLLAB_IPC_ERROR_CODES)[number];

const id = z.string().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/);
const time = z.number().int().nonnegative().safe();
const count = z.number().int().nonnegative().safe();
const protocol = z.number().int().min(1).max(1_000_000);
/** A build as both sides name it: the build manifest's id, `source` when run from the checkout, `unknown` when a build has no readable manifest. */
const build = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const words = (max: number) => z.string().max(max);

export const COLLAB_BUILD_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const collabVersionsSchema = z.object({ protocol, build }).strict();
export type CollabVersions = z.infer<typeof collabVersionsSchema>;

/** One engine service as the engine reports it: registered at boot, started after hello, failed to start, or stopped. */
export const collabServiceStateSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  state: z.enum(['registered', 'started', 'failed', 'stopped']),
  detail: words(300).optional(),
}).strict();
export type CollabServiceState = z.infer<typeof collabServiceStateSchema>;

const helloBody = z.object({ protocol, build, heartbeatMs: z.number().int().min(50).max(60_000) }).strict();
const helloResult = z.object({ protocol, build, pid: z.number().int().positive(), node: words(40), startedAt: time, services: z.array(collabServiceStateSchema).max(32) }).strict();
const statusResult = z.object({
  protocol, build, pid: z.number().int().positive(), startedAt: time, uptimeMs: count, inFlight: count,
  services: z.array(collabServiceStateSchema).max(32),
  memory: z.object({ rss: count, heapUsed: count }).strict(),
}).strict();

/** One open project store as the engine reports it (package 1C, server/collab/store/project-store.ts). */
export const collabStoreStatusSchema = z.object({
  projectId: z.string().regex(SHARED_PROJECT_ID_RE),
  path: words(1024),
  schemaVersion: count, codeVersion: count,
  readOnly: z.boolean(),
  readOnlyReason: words(300).optional(),
  eventCount: count, lastSeq: count, blobCount: count, blobBytes: count, pendingOutbox: count,
}).strict();
export type CollabStoreStatus = z.infer<typeof collabStoreStatusSchema>;
const storeProject = z.object({ projectId: z.string().regex(SHARED_PROJECT_ID_RE) }).strict();

// ---------------------------------------------------------------- the engine binding (package 2D)
//
// The ops by which the service drives shared projects in the engine: hand it this device's identity, set how it may be
// reached, and create, join, open, leave and act in projects (docs/collab/progress/2D.md has the order to call them in).
// Each answers `{ ok: true, ... }` or a coded refusal `{ ok: false, code, message }`; a body that fails its schema is
// still the host's BAD_REQUEST. The device key goes in (identity.provide) and never comes back out of any of them.

/** Why a binding op did not do what it was asked; the message says it in words a person can read. */
export const COLLAB_BINDING_CODES = [
  'no-identity', 'identity-mismatch', 'not-found', 'exists', 'wrong-role', 'not-open', 'too-many', 'no-route', 'wrong-mode',
  'invitation-malformed', 'invitation-unsupported', 'invitation-code-mismatch', 'invitation-expired', 'not-joined', 'access-removed',
  'invalid-command', 'limit', 'read-only', 'network', 'rendezvous', 'relay', 'failed', 'has-members', 'confirm-required',
] as const;
/**
 * A caller's idempotency key (package 2D's fix pass) for create, invite, join and submit: a retry with the same key, after
 * a lost answer or a DEADLINE, returns the first result and makes nothing new.
 */
const requestKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export type CollabBindingCode = (typeof COLLAB_BINDING_CODES)[number];
/**
 * Codes added by package 2D's second fix pass, kept beside COLLAB_BINDING_CODES rather than in it so that code mapping
 * every CollabBindingCode (the service's route table) still compiles until it names these; a refusal carries either.
 * - `key-reused`: a requestKey already used for another op or another body; nothing was done.
 * - `in-doubt`: a requestKey whose first run began and was never recorded as finished (the engine stopped or crashed in the
 *   middle); nothing was run again. The service settles it by reading what exists (project.list, project.commands).
 * - `devices-stranded`: project.forget of a hosted project that this person's other devices hold; the refusal names them
 *   (`devices`), and the call is made again with them in `strand` once the person confirms.
 */
export const COLLAB_BINDING_CODES_2 = ['key-reused', 'in-doubt', 'devices-stranded'] as const;
export type CollabBindingCode2 = (typeof COLLAB_BINDING_CODES_2)[number];
const bindingRefusal = z.object({ ok: z.literal(false), code: z.enum(COLLAB_BINDING_CODES), message: words(500) }).strict();
const answer = <T extends z.ZodRawShape>(shape: T) => z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }).strict(), bindingRefusal]);
/** The refusal of the ops that may answer a COLLAB_BINDING_CODES_2 code: the keyed ops and project.forget. */
const bindingRefusal2 = z.object({ ok: z.literal(false), code: z.enum([...COLLAB_BINDING_CODES, ...COLLAB_BINDING_CODES_2]), message: words(500) }).strict();
const answer2 = <T extends z.ZodRawShape>(shape: T) => z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }).strict(), bindingRefusal2]);
/**
 * Codes added by package 2D's third fix pass, beside the others for the same reason.
 * - `already-shown`: project.invite asked again with the request key of an invitation already made; its text and code
 *   are given out once and never kept, so the answer carries only the invitation's id (`invitationId`).
 */
export const COLLAB_BINDING_CODES_3 = ['already-shown'] as const;
export type CollabBindingCode3 = (typeof COLLAB_BINDING_CODES_3)[number];
const bindingRefusal3 = z.object({ ok: z.literal(false), code: z.enum([...COLLAB_BINDING_CODES, ...COLLAB_BINDING_CODES_2, ...COLLAB_BINDING_CODES_3]), message: words(500), invitationId: tokenSchema.optional() }).strict();
/**
 * Package Z3: `invitation-unknown`: invitation.fetch found no open invitation for that invite code at the address it names
 * (a wrong, used, cancelled or expired code, and one that never existed, all answered alike), or what answered there could
 * not prove it knows the code.
 */
export const COLLAB_BINDING_CODES_4 = ['invitation-unknown'] as const;
export type CollabBindingCode4 = (typeof COLLAB_BINDING_CODES_4)[number];
const bindingRefusal4 = z.object({ ok: z.literal(false), code: z.enum([...COLLAB_BINDING_CODES, ...COLLAB_BINDING_CODES_4]), message: words(500) }).strict();
/** Package Z3: an invite code as text (groups of four of Crockford's alphabet, any case, spaces or dashes). */
const inviteCodeText = z.string().min(20).max(120).regex(/^[0-9A-Za-z -]+$/);
/** A short machine code from the engine or a peer (a state, a reason): lower-case words and dashes. */
const code = z.string().regex(/^[a-z0-9-]{1,48}$/);
/** A multiaddr as text: printable, bounded; the engine parses and checks it again. */
const multiaddrText = z.string().min(4).max(256).regex(/^\/[\x21-\x7e]+$/);
const netMode = z.enum(['off', 'lan', 'relay-only']);
const projectRole = z.enum(['host', 'replica']);
const statement = signedStatementSchema;
/** The engine's own words for where a project stands: a replica's sync state, or `hosting`, `read-only`, `closed`. */
const projectState = code;

const identityProvideBody = z.object({
  personId: personIdSchema,
  deviceId: deviceIdSchema,
  /** libp2p's protobuf private key, base64url. Private: kept in engine memory only, never written, logged or returned. */
  deviceKey: z.string().min(16).max(512).regex(B64URL_RE),
  delegation: statement,
  /** The person's name as other members see it (the creator's and a guest's label in the project). */
  label: labelSchema,
  revocations: z.array(statement).max(64).default([]),
}).strict();
const netConfigureBody = z.object({
  /** Listening on the local network, on exactly these TCP addresses (port 0 lets the system choose). */
  lan: z.object({ listen: z.array(multiaddrText).min(1).max(8), allowWildcard: z.boolean().default(false) }).strict().nullable(),
  /** Relay multiaddrs, each ending in /p2p/<relay id>. */
  relays: z.array(multiaddrText).max(8),
  /** No inbound listener at all: every connection goes through a relay. */
  relayOnly: z.boolean(),
  /** The relay service's HTTP base address (rendezvous records); https unless the host is loopback. */
  rendezvous: z.string().min(8).max(512).nullable(),
  /** The service grant. A secret: held in engine memory, never logged or returned. */
  grant: z.string().min(8).max(2048).regex(/^[\x21-\x7e]+$/).nullable(),
  /**
   * Package Z2 (AGENTS.md rule 6, third exception): while listening for a shared or joined project, ask the home router to
   * forward the listener's port (PCP, NAT-PMP, UPnP IGD) and open IPv6 pinholes; removed when listening stops. Off when absent.
   */
  map: z.boolean().optional(),
  /**
   * Package Z2: a member's device listens on the LAN addresses too while it is in a project (not only its host), so its host
   * can reach it after the host's own address changed and tell it where it is now. Its gate still admits only its hosts.
   */
  members: z.boolean().optional(),
}).strict();
/** Package Z2: whether this device can be reached from other networks, and how (server/collab/reach/mapper.ts). */
const reachView = z.object({
  state: z.enum(['off', 'trying', 'mapped', 'unavailable']),
  protocol: z.enum(['pcp', 'nat-pmp', 'upnp']).nullable(),
  /** The router's forwarding: its public address and port (an IPv4 TCP address in the peer layer's written form). */
  external: words(120).nullable(),
  reason: z.enum(['no-router', 'refused', 'shared-address', 'double-nat', 'no-public-address']).nullable(),
  /** The address the router named as its own when that is why hosting cannot work (provider-shared or private). */
  routerAddress: words(64).nullable(),
  ipv6: z.array(z.object({ address: words(64), pinhole: z.boolean() }).strict()).max(8),
  firewall: z.enum(['off', 'allowed', 'blocked', 'prompt', 'unknown']),
  /** Where this device is reached now, each ending in its peer id: what an invitation or a reconnect link carries. */
  addresses: z.array(words(300)).max(8),
}).strict();
export type CollabReachView = z.infer<typeof reachView>;
const projectSummary = z.object({
  projectId: sharedProjectIdSchema,
  role: projectRole,
  state: projectState,
  label: words(120).nullable(),
  members: count,
  peers: z.array(z.object({ deviceId: deviceIdSchema, personId: personIdSchema.nullable(), route: z.enum(['direct', 'relay']).nullable() }).strict()).max(64),
  pending: count,
  drafts: count,
  lastError: z.object({ code, detail: words(300), floor: seqSchema.optional() }).strict().nullable(),
  /**
   * The members this device's person may see (third fix pass), oldest id first, at most COLLAB_PEOPLE_PAGE per answer;
   * `peopleNext` is the person id to pass as project.status's `peopleAfter` for the next page, null on the last. `label` is
   * the name the person chose for themselves (`labelChosenBy: 'self'`): for display only, cleaned of control and
   * direction characters, never used to decide anything. Absent from an engine older than this pass.
   */
  people: z.array(z.object({
    personId: personIdSchema, role: roleSchema, status: z.enum(['active', 'removed', 'left']), label: words(120), labelChosenBy: z.literal('self'),
    devices: z.array(z.object({ deviceId: deviceIdSchema, connection: z.enum(['connected', 'away', 'disconnected']) }).strict()).max(16),
  }).strict()).max(64).optional(),
  peopleNext: personIdSchema.nullable().optional(),
}).strict();
/** How many members one project.status answer lists (third fix pass). */
export const COLLAB_PEOPLE_PAGE = 64;

// ---------------------------------------------------------------- shared documents (package 4C)
//
// The ops by which the service (and through it, later, the page) works with a project's shared documents in the engine
// (docs/collab/progress/4C.md). Each answers `{ ok: true, ... }` or a coded refusal `{ ok: false, code, message }` with a
// code from COLLAB_DOC_CODES. Bytes travel as base64url inside the JSON, bounded so every message stays under the IPC's
// 256 KiB: a page's update at most 160 KiB, a document's state read in parts of at most 160 KiB.

export const COLLAB_DOC_CODES = [
  'no-identity', 'not-found', 'not-open', 'forbidden', 'not-live', 'no-client-id', 'moved', 'too-large', 'busy', 'limit', 'pending',
  'bad-root', 'root-taken', 'invalid', 'failed', 'read-only', 'deleted', 'unknown-editor', 'not-attached', 'refused',
] as const;
export type CollabDocCode = (typeof COLLAB_DOC_CODES)[number];
const docRefusal = z.object({ ok: z.literal(false), code: z.enum(COLLAB_DOC_CODES), message: words(500) }).strict();
const docAnswer = <T extends z.ZodRawShape>(shape: T) => z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }).strict(), docRefusal]);
const docIdText = z.string().regex(/^doc_[0-9a-f]{32}$/);
const docRef = { projectId: sharedProjectIdSchema, docId: docIdText };
const editorIdText = z.string().regex(/^ed_[0-9a-f]{32}$/);
const b64Of = (maxBytes: number) => z.string().max(Math.ceil((maxBytes * 4) / 3) + 4).regex(B64URL_RE);
const docPath = z.string().min(1).max(1024);
const scopeText = tokenSchema;
const syncStateText = z.enum(['saved-local', 'pending-sync', 'accepted', 'conflict', 'draft', 'versioned-only']);
const docStateText = z.enum(['live', 'deleted', 'versioned-only']);
const docCommandResult = { commandKey: words(240), durability: z.enum(DURABILITY_STATES), code: code.nullable() };
const textFormatBody = z.object({
  encoding: z.enum(['utf-8', 'utf-8-bom', 'utf-16le-bom', 'utf-16be-bom']), newline: z.enum(['lf', 'crlf', 'mixed', 'none']), finalNewline: z.boolean(),
  indentation: z.object({ kind: z.enum(['spaces', 'tabs', 'mixed', 'none']), width: z.number().int().min(1).max(16).nullable() }).strict(),
}).strict();
const docListItem = z.object({
  docId: docIdText, path: docPath, scopeId: words(160), state: docStateText, epoch: count, revision: count,
  writable: z.boolean(), discuss: z.boolean(), suggest: z.boolean(), loaded: z.boolean(), sync: syncStateText, pending: count,
}).strict();
const anchorView = z.object({ status: z.enum(['anchored', 'orphaned', 'invalid']), from: count.nullable(), to: count.nullable(), quote: words(1000), quoteChanged: z.boolean() }).strict();
const actorView = z.object({ personId: personIdSchema, deviceId: deviceIdSchema, agent: z.string().max(100).nullable() }).strict();
const threadView = z.object({
  id: tokenSchema, author: actorView, body: words(4000), anchor: anchorView, resolved: z.boolean(),
  replies: z.array(z.object({ id: tokenSchema, author: actorView, body: words(4000) }).strict()).max(64),
}).strict();
const suggestionView = z.object({ id: tokenSchema, author: actorView, replacement: words(64 * 1024), note: words(4000), status: z.enum(['open', 'accepted', 'declined', 'withdrawn', 'conflict']), anchor: anchorView }).strict();
const draftView = z.object({
  id: z.string().regex(/^draft_[0-9a-f]{32}$/), docId: docIdText, epoch: count, reason: code, detail: words(300),
  choice: z.enum(['restore-or-keep-draft', 'keep-draft']), author: actorView, at: time, hasText: z.boolean(), hasUpdate: z.boolean(),
}).strict();
const bridgeFileView = z.object({ path: docPath, docId: docIdText.nullable(), state: code, detail: words(300).nullable() }).strict();

/** The document ops, kept apart so COLLAB_OPS below gains them in one line. */
const COLLAB_DOC_OPS = {
  /** The documents of a project this person may see on this device, with each one's save and sync state. */
  'doc.list': { body: z.object({ projectId: sharedProjectIdSchema }).strict(), result: docAnswer({ docs: z.array(docListItem).max(2048) }) },
  /**
   * A new shared document (a project command). A live one starts empty and `text`, when given, becomes its creator's first
   * change; a versioned-only one names why. `requestKey` makes a retry name the same document.
   */
  'doc.create': {
    body: z.object({
      projectId: sharedProjectIdSchema, path: docPath, scopeId: scopeText.default('project'), text: z.string().max(160 * 1024).optional(),
      format: textFormatBody.optional(),
      versionedOnly: z.object({ reason: z.enum(['binary', 'unknown-encoding', 'too-large', 'round-trip']), detail: words(300), contentHash: z.string().regex(/^[0-9a-f]{64}$/).nullable() }).strict().optional(),
      requestKey: requestKey.optional(),
    }).strict(),
    result: docAnswer({ docId: docIdText, ...docCommandResult }),
  },
  'doc.rename': { body: z.object({ ...docRef, path: docPath }).strict(), result: docAnswer(docCommandResult) },
  'doc.delete': { body: z.object(docRef).strict(), result: docAnswer(docCommandResult) },
  'doc.restore': { body: z.object(docRef).strict(), result: docAnswer(docCommandResult) },
  'doc.scope': { body: z.object({ ...docRef, scopeId: scopeText }).strict(), result: docAnswer(docCommandResult) },
  /** Text edits by this device's person (or one of its offered agents), against the text whose hash is `expectHash`. */
  'doc.edit': {
    body: z.object({
      ...docRef, edits: z.array(z.object({ from: count, to: count, insert: z.string().max(160 * 1024) }).strict()).min(1).max(1000),
      expectHash: z.string().regex(/^[0-9a-f]{64}$/).optional(), agent: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/).optional(),
    }).strict(),
    result: docAnswer({ status: z.enum(['applied', 'unchanged']), hash: z.string().regex(/^[0-9a-f]{64}$/) }),
  },
  /** The document's text when it fits one answer (else `text` is null), its hash and where it stands. */
  'doc.text': {
    body: z.object(docRef).strict(),
    result: docAnswer({ text: z.string().max(160 * 1024).nullable(), hash: z.string().regex(/^[0-9a-f]{64}$/), length: count, epoch: count, revision: count, sync: syncStateText }),
  },
  /** Opens the document for the page's editor: its client id (null until the host gives one) and the size of its state. */
  'doc.open': { body: z.object(docRef).strict(), result: docAnswer({ editorId: editorIdText, epoch: count, clientId: z.number().int().min(1).max(2 ** 32 - 1).nullable(), parts: z.number().int().min(1).max(1024), stateBytes: count, sync: syncStateText }) },
  /** One part of the state taken at open (or at the last read of part 0), for a newly opened editor. */
  'doc.read': { body: z.object({ ...docRef, editorId: editorIdText, part: z.number().int().min(0).max(1023) }).strict(), result: docAnswer({ part: count, parts: count, data: b64Of(160 * 1024) }) },
  /** The editor's own Yjs update (under its client id) and its cursor; answered once the engine took or refused it. */
  'doc.push': {
    body: z.object({ ...docRef, editorId: editorIdText, update: b64Of(160 * 1024).optional(), awareness: b64Of(4096).optional() }).strict(),
    result: docAnswer({ status: z.enum(['applied', 'duplicate', 'held', 'rejected', 'refused', 'none']), code: code.nullable() }),
  },
  /**
   * What the editor lacks, given its state vector: the page asks when it is ready for more, which is the backpressure.
   * A difference larger than `maxBytes` is not sent (`tooLarge`): the editor reads the state again in parts.
   */
  'doc.pull': {
    body: z.object({ ...docRef, editorId: editorIdText, stateVector: b64Of(64 * 1024), maxBytes: z.number().int().min(1024).max(160 * 1024).optional() }).strict(),
    result: docAnswer({
      update: b64Of(160 * 1024).nullable(), tooLarge: z.boolean(), epoch: count, clientId: z.number().int().min(1).max(2 ** 32 - 1).nullable(), sync: syncStateText,
      awareness: z.array(z.object({ deviceId: deviceIdSchema, data: b64Of(4096) }).strict()).max(64),
    }),
  },
  'doc.close': { body: z.object({ ...docRef, editorId: editorIdText }).strict(), result: docAnswer({ closed: z.boolean() }) },
  /** The save and sync state of one document: saved on this device, pending, accepted, conflict or a draft. */
  'doc.state': { body: z.object(docRef).strict(), result: docAnswer({ sync: syncStateText, pending: count, drafts: count, epoch: count, revision: count, state: docStateText, health: code, setAside: count.optional() }) },
  /** A reproducible checkpoint of the accepted text, recorded in the project log. */
  'doc.checkpoint': {
    body: z.object(docRef).strict(),
    result: docAnswer({ checkpointId: z.string().regex(/^cp_[0-9a-f]{32}$/), textHash: z.string().regex(/^[0-9a-f]{64}$/), fileHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(), stateHash: z.string().regex(/^[0-9a-f]{64}$/), seq: count, ...docCommandResult }),
  },
  'doc.comments': { body: z.object(docRef).strict(), result: docAnswer({ threads: z.array(threadView).max(256), suggestions: z.array(suggestionView).max(256) }) },
  'doc.comment': { body: z.object({ ...docRef, from: count, to: count, body: z.string().min(1).max(4000), replyTo: tokenSchema.optional() }).strict(), result: docAnswer(docCommandResult) },
  'doc.comment.resolve': { body: z.object({ ...docRef, threadId: tokenSchema, resolved: z.boolean() }).strict(), result: docAnswer(docCommandResult) },
  'doc.suggest': { body: z.object({ ...docRef, from: count, to: count, replacement: z.string().max(64 * 1024), note: z.string().max(4000).optional() }).strict(), result: docAnswer(docCommandResult) },
  'doc.suggestion.decide': {
    body: z.object({ ...docRef, suggestionId: tokenSchema, decision: z.enum(['accepted', 'declined', 'withdrawn']) }).strict(),
    result: docAnswer({ ...docCommandResult, applied: z.boolean() }),
  },
  /** Work kept for this device's people that did not enter a shared document (refused, deleted, a new epoch, access removed). */
  'doc.drafts': { body: z.object({ projectId: sharedProjectIdSchema }).strict(), result: docAnswer({ drafts: z.array(draftView).max(500) }) },
  /** `restore`: restore the deleted document and apply the draft again; `reapply`: apply it again as a change now; `discard`. */
  'doc.draft.resolve': { body: z.object({ projectId: sharedProjectIdSchema, draftId: z.string().regex(/^draft_[0-9a-f]{32}$/), choice: z.enum(['restore', 'reapply', 'discard']) }).strict(), result: docAnswer({ done: z.boolean(), code: code.nullable() }) },
  /**
   * Bridges a checkout folder to the project's documents (the disk bridge runs in the engine). The service checks the root
   * against the app's own project roots first; the engine checks again that it is an absolute folder that exists, is not
   * a drive root, a device or network path, inside its data folder, or overlapping another bridged folder.
   */
  'doc.bridge.attach': { body: z.object({ projectId: sharedProjectIdSchema, root: z.string().min(3).max(1024) }).strict(), result: docAnswer({ status: code, reason: code.nullable() }) },
  'doc.bridge.detach': { body: z.object({ projectId: sharedProjectIdSchema }).strict(), result: docAnswer({ detached: z.boolean() }) },
  'doc.bridge.status': {
    body: z.object({ projectId: sharedProjectIdSchema }).strict(),
    result: docAnswer({ status: code, reason: code.nullable(), files: z.array(bridgeFileView).max(2048), extraLocal: count, collisions: count }),
  },
  /** After a pause (a root that moved or was replaced, a base mismatch): `acceptRoot` takes the folder now at the path. */
  'doc.bridge.resume': { body: z.object({ projectId: sharedProjectIdSchema, acceptRoot: z.boolean().default(false) }).strict(), result: docAnswer({ status: code }) },
  'doc.bridge.resolve': {
    body: z.object({ projectId: sharedProjectIdSchema, path: docPath, choice: z.enum(['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later']) }).strict(),
    result: docAnswer({ state: code.nullable() }),
  },
} as const;

/** Every op the engine can be asked, with what its request carries and what its reply holds. */
export const COLLAB_OPS = {
  ...COLLAB_DOC_OPS,
  /** The first request: versions are compared, the engine's services start, and the heartbeat begins. */
  hello: { body: helloBody, result: helloResult },
  /** What the engine is running now. */
  status: { body: z.object({}).strict(), result: statusResult },
  /** A round trip, for a test or a check that the engine still answers. */
  ping: { body: z.object({ sentAt: time }).strict(), result: z.object({ sentAt: time, engineAt: time }).strict() },
  /** Stop: the engine answers, says it is stopping, stops its services and exits with COLLAB_ENGINE_EXIT.stopped. */
  stop: { body: z.object({ reason: words(200) }).strict(), result: z.object({ stopping: z.literal(true) }).strict() },
  /** Opens a shared project's store (creating it on first use) after reconciling what a crash interrupted; reports it. */
  'store.open': { body: storeProject, result: collabStoreStatusSchema },
  /** Closes a project's store; `closed` is false when it was not open. */
  'store.close': { body: storeProject, result: z.object({ closed: z.boolean() }).strict() },
  /** The store's root state and every open project store, or only the one named. `root` is null when the engine was not given its data folder. */
  'store.status': {
    body: z.object({ projectId: z.string().regex(SHARED_PROJECT_ID_RE).optional() }).strict(),
    result: z.object({ root: words(1024).nullable(), marker: z.enum(['absent', 'current', 'newer', 'unreadable']), stores: z.array(collabStoreStatusSchema).max(256) }).strict(),
  },
  /** Hands the engine this device's private key and delegation (from the identity service's engineIdentity()). */
  'identity.provide': { body: identityProvideBody, result: answer({ deviceId: deviceIdSchema }) },
  /** Drops the key: every session closes and the peer node stops. Projects stay registered and reopen on the next provide. */
  'identity.forget': { body: z.object({ reason: words(200) }).strict(), result: answer({ dropped: z.boolean() }) },
  /** A delegation re-issued above a host's floor (after `floor-too-low`); waiting commands go again with their bytes. */
  'identity.delegation': { body: z.object({ delegation: statement, revocation: statement.nullable() }).strict(), result: answer({ retried: count }) },
  /** How this device may be reached. Kept in engine memory for the engine's life; the service sends it at every start. */
  'net.configure': { body: netConfigureBody, result: answer({ mode: netMode }) },
  /** The peer node's state and each peer's route, for the connectivity diagnostic. */
  'net.status': {
    body: z.object({}).strict(),
    result: answer({
      mode: netMode, reason: code, identity: z.boolean(), peerId: deviceIdSchema.nullable(), listen: z.array(words(300)).max(16),
      relays: z.array(z.object({ address: words(300), state: code, grant: code }).strict()).max(8),
      peers: z.array(z.object({ peer: deviceIdSchema, state: code, route: z.enum(['direct', 'relay']).nullable(), projects: count }).strict()).max(64),
      nearby: z.boolean(),
      counters: z.object({ strikes: count, dropped: count, bans: count, eventsDropped: count }).strict(),
      configured: z.object({ lan: z.boolean(), relayOnly: z.boolean(), relays: count, rendezvous: z.boolean(), grant: z.boolean() }).strict(),
      reach: reachView.optional(),
    }),
  },
  /** Nearby discovery (mDNS) on or off; lan mode only. */
  'net.nearby': { body: z.object({ enabled: z.boolean() }).strict(), result: answer({ enabled: z.boolean() }) },
  /** A new shared project hosted on this device, with this person as its owner. */
  'project.create': { body: z.object({ name: labelSchema, requestKey: requestKey.optional() }).strict(), result: answer2({ projectId: sharedProjectIdSchema }) },
  /** An invitation's text (for the guest) and comparison code (read out loud); `internet` publishes a rendezvous record. */
  'project.invite': {
    // package Z3: `inviteCode` asks for an invite code beside the text (where to reach this device and a secret)
    body: z.object({ projectId: sharedProjectIdSchema, role: roleSchema, lifetimeMs: z.number().int().min(60_000).max(30 * 24 * 3600_000).optional(), note: words(1000).optional(), internet: z.boolean().default(false), requestKey: requestKey.optional(), inviteCode: z.boolean().optional() }).strict(),
    // a repeat of a made invitation's key: `already-shown` with its id (third fix pass); package Z3: the invite code, and
    // one that also holds this device's same-network address when the first names its public one
    result: z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), invitationId: tokenSchema, text: z.string().max(4096), code: z.string().regex(/^\d{4} \d{4} \d{4}$/), expiresAt: time, rendezvous: z.boolean(), inviteCode: inviteCodeText.optional(), inviteCodeLocal: inviteCodeText.optional() }).strict(), bindingRefusal3]),
  },
  /**
   * Package Z3: an invite code read on the joiner's device: dials the address it names, the two sides prove to each other
   * that they know its secret, and only then the host sends the invitation's text, which joining reads as ever.
   */
  'invitation.fetch': { body: z.object({ code: inviteCodeText }).strict(), result: z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), text: z.string().min(1).max(4096) }).strict(), bindingRefusal4]) },
  'project.invite.cancel': { body: z.object({ projectId: sharedProjectIdSchema, invitationId: tokenSchema }).strict(), result: answer({ cancelled: z.boolean() }) },
  /** Joins from invitation text, or, for another device of a member, from the project and its host. */
  'project.join': {
    body: z.union([
      z.object({ text: z.string().min(1).max(4160), requestKey: requestKey.optional() }).strict(),
      z.object({ projectId: sharedProjectIdSchema, host: z.object({ peerId: deviceIdSchema, addrs: z.array(multiaddrText).max(8) }).strict(), requestKey: requestKey.optional() }).strict(),
    ]),
    // `keptDrafts` (third fix pass): a copy that ended with `access-removed` replaced by this join; how many of the
    // person's commands the host never accepted were kept, as drafts
    result: answer2({ projectId: sharedProjectIdSchema, state: projectState, keptDrafts: count.optional() }),
  },
  /**
   * One typed project action from the core's registry. Its durability changes arrive as `command-state` events, which are
   * hints: the service reads the states with project.commands (fix pass), which never loses one.
   */
  'project.submit': {
    body: z.object({ projectId: sharedProjectIdSchema, type: tokenSchema, payload: jsonValueSchema, expectedRevision: seqSchema.optional(), requestKey: requestKey.optional() }).strict(),
    result: answer2({ commandKey: words(240), durability: z.enum(DURABILITY_STATES), code: code.nullable() }),
  },
  /** This device's commands in a project and where each stands, oldest first, a page at a time (`after` is the last `seq` read). */
  'project.commands': {
    body: z.object({ projectId: sharedProjectIdSchema, after: seqSchema.optional(), limit: z.number().int().min(1).max(200).optional() }).strict(),
    result: answer({
      commands: z.array(z.object({ seq: seqSchema, commandKey: words(240), type: tokenSchema, durability: z.enum(DURABILITY_STATES), code: code.nullable(), createdAt: time, attempts: count }).strict()).max(200),
      next: seqSchema.nullable(),
    }),
  },
  /**
   * Removes a project's local copy from this engine, after the person's explicit choice (`confirm` repeats the project's
   * id). Never a hosted project that has other members (`has-members`): leaving it, or handing it over, comes first.
   */
  'project.forget': {
    /**
     * `strand` (second fix pass): this person's other devices that hold a hosted project and lose it with this copy, as a
     * `devices-stranded` refusal named them; the call goes through only when it names every one.
     */
    body: z.object({ projectId: sharedProjectIdSchema, confirm: sharedProjectIdSchema, strand: z.array(deviceIdSchema).max(64).optional() }).strict(),
    /**
     * `forgotten` false (second fix pass): the copy is closed, recorded as being forgotten and never reopened, but its
     * folder could not be removed yet (a file in use); the engine finishes at its next start, or at the next forget.
     */
    result: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), forgotten: z.boolean() }).strict(),
      // `otherMembers` (third fix pass): with `has-members`, how many active members other than this device's person hold
      // the project through this device, its only host
      bindingRefusal2.extend({ devices: z.array(deviceIdSchema).max(64).optional(), otherMembers: count.optional() }),
    ]),
  },
  /** A joined project's "try again": other addresses for its host (a changed route), or simply now, after a refusal that waits for the person. */
  'project.retry': {
    body: z.object({ projectId: sharedProjectIdSchema, addrs: z.array(multiaddrText).max(8).optional() }).strict(),
    result: answer({ state: projectState }),
  },
  /** Stops syncing and keeps membership and local data; not reopened at the next start until opened again. */
  /**
   * `otherMembers` (third fix pass): present when this device hosts the project and other active members hold it through
   * this device alone; they cannot sync until it is opened again.
   */
  'project.leave': { body: z.object({ projectId: sharedProjectIdSchema }).strict(), result: answer({ left: z.boolean(), otherMembers: count.optional() }) },
  /** Opens a project this engine holds (one left before, or closed). */
  'project.open': { body: z.object({ projectId: sharedProjectIdSchema }).strict(), result: answer({ state: projectState }) },
  /** Closes a project for this run of the engine only; it reopens at the next start. */
  'project.close': { body: z.object({ projectId: sharedProjectIdSchema }).strict(), result: answer({ closed: z.boolean(), otherMembers: count.optional() }) },
  'project.list': {
    body: z.object({}).strict(),
    result: answer({
      projects: z.array(z.object({
        projectId: sharedProjectIdSchema, role: projectRole, active: z.boolean(), open: z.boolean(), state: projectState, label: words(120).nullable(),
        /** A replica whose attempt or access ended for good (fix pass): closed, not reopened, kept until the person forgets it. */
        ended: z.object({ state: projectState, code: code.nullable(), at: time }).strict().nullable(),
      }).strict()).max(256),
    }),
  },
  /** `peopleAfter` (third fix pass): the summary's `peopleNext`, for the next page of its `people`. */
  'project.status': { body: z.object({ projectId: sharedProjectIdSchema, peopleAfter: personIdSchema.optional() }).strict(), result: answer({ status: projectSummary }) },
  ...ROOM_OPS, // package 3B: the shared room's ops (shared/collab/room.ts)
  ...KNOWLEDGE_OPS, // package 3D: shared knowledge and the decision log (shared/collab/knowledge.ts)
  ...AGENT_OPS, // package 5A: offered agents and their runs (shared/collab/agents.ts)
  ...SOURCE_OPS, // package 4D: source proposals, review and integration (shared/collab/source.ts)
  ...SHARE_OPS, // package 6B: offered terminals and previews (shared/collab/share.ts)
  ...LIFECYCLE_OPS, // package 7B: lifecycle, administration, backup, export, retention (shared/collab/lifecycle.ts)
  ...ARTIFACT_OPS, ...SHARED_ISSUE_OPS, // package 3C: artifacts, shared issues and evidence (shared/collab/artifacts.ts, issues.ts)
  ...CALL_OPS, // package 6A: the shared call's signalling and ICE (shared/collab/call.ts)
  ...DOC_LIVE_OPS, // package 4E: conflict proposals and a draft's text (shared/collab/doc-live.ts)
  ...HOSTING_OPS, // package 7A: standby, moving hosting, recovery (shared/collab/hosting.ts)
} as const;
export type CollabOp = keyof typeof COLLAB_OPS;

/**
 * The deadline the service gives each binding op (package 2D's fix pass), fitted to what it does: a join may wait behind
 * other project changes, open a store and ask the relay service for a record (5 s); an invite may publish one (5 s); a
 * read answers from memory. Work queued behind another op checks its own deadline before it writes anything, so an op
 * answered DEADLINE never runs later; create, invite, join and submit also take a `requestKey`, so retrying after a lost
 * answer returns the first result instead of doing it twice.
 */
export const COLLAB_OP_DEADLINE_MS = {
  'identity.provide': 20_000, 'identity.forget': 15_000, 'identity.delegation': 15_000,
  'net.configure': 15_000, 'net.status': 5_000, 'net.nearby': 10_000,
  'invitation.fetch': 25_000,
  'project.create': 15_000, 'project.invite': 20_000, 'project.invite.cancel': 15_000, 'project.join': 30_000, 'project.submit': 10_000,
  'project.retry': 5_000, 'project.commands': 5_000, 'project.forget': 15_000, 'project.leave': 15_000, 'project.open': 15_000,
  'project.close': 15_000, 'project.list': 5_000, 'project.status': 5_000,
  // package 4C: reads from memory are quick; an edit, a create or a sync may wait for the host or a store write
  'doc.list': 5_000, 'doc.create': 15_000, 'doc.rename': 10_000, 'doc.delete': 10_000, 'doc.restore': 10_000, 'doc.scope': 10_000, 'doc.edit': 15_000,
  'doc.text': 15_000, 'doc.open': 15_000, 'doc.read': 10_000, 'doc.push': 10_000, 'doc.pull': 10_000, 'doc.close': 5_000, 'doc.state': 5_000,
  'doc.checkpoint': 10_000, 'doc.comments': 15_000, 'doc.comment': 10_000, 'doc.comment.resolve': 10_000, 'doc.suggest': 10_000, 'doc.suggestion.decide': 15_000,
  'doc.drafts': 5_000, 'doc.draft.resolve': 15_000, 'doc.bridge.attach': 30_000, 'doc.bridge.detach': 15_000, 'doc.bridge.status': 5_000, 'doc.bridge.resume': 30_000,
  'doc.bridge.resolve': 15_000,
  ...ROOM_OP_DEADLINE_MS, // package 3B
  ...KNOWLEDGE_OP_DEADLINE_MS, // package 3D
  ...AGENT_OP_DEADLINE_MS, // package 5A
  ...SOURCE_OP_DEADLINE_MS, // package 4D
  ...SHARE_OP_DEADLINE_MS, // package 6B
  ...LIFECYCLE_OP_DEADLINE_MS, // package 7B
  ...ARTIFACT_OP_DEADLINE_MS, ...SHARED_ISSUE_OP_DEADLINE_MS, // package 3C
  ...CALL_OP_DEADLINE_MS, // package 6A
  ...DOC_LIVE_OP_DEADLINE_MS, // package 4E
  ...HOSTING_OP_DEADLINE_MS, // package 7A
} as const satisfies Partial<Record<CollabOp, number>>;
export type CollabBody<O extends CollabOp> = z.infer<(typeof COLLAB_OPS)[O]['body']>;
export type CollabResult<O extends CollabOp> = z.infer<(typeof COLLAB_OPS)[O]['result']>;
export const isCollabOp = (op: unknown): op is CollabOp => typeof op === 'string' && Object.prototype.hasOwnProperty.call(COLLAB_OPS, op);

const request = <O extends CollabOp>(op: O) => z.object({ kind: z.literal('request'), id, deadline: time, op: z.literal(op), body: COLLAB_OPS[op].body }).strict();
export const collabRequestSchema = z.discriminatedUnion('op', [
  request('hello'), request('status'), request('ping'), request('stop'), request('store.open'), request('store.close'), request('store.status'),
  request('identity.provide'), request('identity.forget'), request('identity.delegation'), request('net.configure'), request('net.status'), request('net.nearby'),
  request('invitation.fetch'),
  request('project.create'), request('project.invite'), request('project.invite.cancel'), request('project.join'), request('project.submit'), request('project.retry'),
  request('project.commands'), request('project.forget'),
  request('project.leave'), request('project.open'), request('project.close'), request('project.list'), request('project.status'),
  // package 4C: shared documents
  request('doc.list'), request('doc.create'), request('doc.rename'), request('doc.delete'), request('doc.restore'), request('doc.scope'), request('doc.edit'),
  request('doc.text'), request('doc.open'), request('doc.read'), request('doc.push'), request('doc.pull'), request('doc.close'), request('doc.state'),
  request('doc.checkpoint'), request('doc.comments'), request('doc.comment'), request('doc.comment.resolve'), request('doc.suggest'), request('doc.suggestion.decide'),
  request('doc.drafts'), request('doc.draft.resolve'), request('doc.bridge.attach'), request('doc.bridge.detach'), request('doc.bridge.status'), request('doc.bridge.resume'),
  request('doc.bridge.resolve'),
  ...ROOM_OP_NAMES.map((op) => request(op)), // package 3B: one request schema per room op, each with its own body
  ...KNOWLEDGE_OP_NAMES.map((op) => request(op)), // package 3D
  ...AGENT_OP_NAMES.map((op) => request(op)), // package 5A: one request schema per agents op
  ...SOURCE_OP_NAMES.map((op) => request(op)), // package 4D
  ...SHARE_OP_NAMES.map((op) => request(op)), // package 6B
  ...LIFECYCLE_OP_NAMES.map((op) => request(op)), // package 7B
  ...[...ARTIFACT_OP_NAMES, ...SHARED_ISSUE_OP_NAMES].map((op) => request(op)), // package 3C
  ...CALL_OP_NAMES.map((op) => request(op)), // package 6A: the call's ops
  ...DOC_LIVE_OP_NAMES.map((op) => request(op)), // package 4E
  ...HOSTING_OP_NAMES.map((op) => request(op)), // package 7A
]);
export type CollabRequest = z.infer<typeof collabRequestSchema>;

const errorSchema = z.object({ code: z.enum(COLLAB_IPC_ERROR_CODES), message: words(500), engine: collabVersionsSchema.optional() }).strict();
export type CollabIpcErrorBody = z.infer<typeof errorSchema>;
/** A reply's result is checked against its op's result schema by the side that asked, which knows the op. */
export const collabReplySchema = z.discriminatedUnion('ok', [
  z.object({ kind: z.literal('reply'), id, ok: z.literal(true), result: z.unknown() }).strict(),
  z.object({ kind: z.literal('reply'), id, ok: z.literal(false), error: errorSchema }).strict(),
]);
export type CollabReply = z.infer<typeof collabReplySchema>;

export const collabEventSchema = z.discriminatedUnion('event', [
  z.object({ kind: z.literal('event'), event: z.literal('ready'), protocol, build, pid: z.number().int().positive(), at: time }).strict(),
  z.object({ kind: z.literal('event'), event: z.literal('heartbeat'), at: time, uptimeMs: count, inFlight: count }).strict(),
  z.object({ kind: z.literal('event'), event: z.literal('stopping'), at: time, reason: words(200) }).strict(),
  // the engine binding (package 2D): ids and small facts only, coalesced where they can come fast
  /** The engine holds projects to reopen (or was asked to network) and has no identity: send identity.provide. */
  z.object({ kind: z.literal('event'), event: z.literal('identity-needed'), reason: z.enum(['reopen', 'network']), revocationSeq: count, projects: count }).strict(),
  z.object({ kind: z.literal('event'), event: z.literal('net-state'), mode: netMode, reason: code, listen: z.array(words(300)).max(16) }).strict(),
  z.object({ kind: z.literal('event'), event: z.literal('relay-state'), address: words(300), state: code, code: code.nullable() }).strict(),
  // package Z2: the router's forwarding changed (made, renewed with another public address, refused, removed)
  z.object({ kind: z.literal('event'), event: z.literal('reach-state'), reach: reachView }).strict(),
  z.object({ kind: z.literal('event'), event: z.literal('sync-state'), projectId: sharedProjectIdSchema, role: projectRole, state: projectState, joined: z.boolean(), code: code.nullable() }).strict(),
  z.object({ kind: z.literal('event'), event: z.literal('peer-state'), projectId: sharedProjectIdSchema, deviceId: deviceIdSchema, personId: personIdSchema.nullable(), connection: z.enum(['connected', 'disconnected']), route: z.enum(['direct', 'relay']).nullable() }).strict(),
  z.object({ kind: z.literal('event'), event: z.literal('command-state'), projectId: sharedProjectIdSchema, commandKey: words(240), durability: z.enum(DURABILITY_STATES), code: code.nullable() }).strict(),
  z.object({ kind: z.literal('event'), event: z.literal('invitation-state'), projectId: sharedProjectIdSchema, invitationId: tokenSchema, state: z.enum(['used', 'expired', 'cancelled']) }).strict(),
  /**
   * A host refused this device as below a revocation floor, with the person-signed statement that sets it (verified by the
   * replica). The page shows it (reportFloorTooLow); only the person's confirmation re-issues above it (identity route).
   */
  z.object({ kind: z.literal('event'), event: z.literal('floor-too-low'), projectId: sharedProjectIdSchema, personId: personIdSchema, deviceId: deviceIdSchema, floor: seqSchema, statement }).strict(),
  z.object({ kind: z.literal('event'), event: z.literal('collab-error'), code, message: words(300), projectId: sharedProjectIdSchema.nullable() }).strict(),
  // package 4C: shared documents. Hints, coalesced per document; the ops are the record (doc.list, doc.state, doc.pull)
  /** A document's text, record or sync state moved, or it left this device's lists (`gone`). */
  z.object({ kind: z.literal('event'), event: z.literal('doc-changed'), projectId: sharedProjectIdSchema, docId: z.string().regex(/^doc_[0-9a-f]{32}$/), why: z.enum(['text', 'record', 'gone', 'sync']) }).strict(),
  /** Work was kept as a draft for its author (doc.drafts lists it). */
  z.object({ kind: z.literal('event'), event: z.literal('doc-draft'), projectId: sharedProjectIdSchema, docId: z.string().regex(/^doc_[0-9a-f]{32}$/), reason: code }).strict(),
  /** A bridged folder's state: running, paused (with why), stopped; and how many files are held for the person. */
  z.object({ kind: z.literal('event'), event: z.literal('bridge-state'), projectId: sharedProjectIdSchema, status: code, reason: code.nullable(), held: count }).strict(),
  ...ROOM_EVENTS, // package 3B: ids-only hints, notices and the agent-mention seam (shared/collab/room.ts)
  ...KNOWLEDGE_EVENTS, // package 3D: ids-only hints (shared/collab/knowledge.ts)
  ...AGENT_EVENTS, // package 5A: ids-only hints, and the executor's ready and stop asks (shared/collab/agents.ts)
  ...SOURCE_EVENTS, // package 4D: ids-only hints (shared/collab/source.ts)
  ...SHARE_EVENTS, // package 6B: share hints, input for an offered terminal, an offered terminal's end (shared/collab/share.ts)
  ...WORK_EVENTS, // package 3C: ids-only hints for artifacts, shared issues and evidence (shared/collab/issues.ts)
  ...CALL_EVENTS, // package 6A: the call's roster hint, signals for the page, departures, utterances (shared/collab/call.ts)
]);
export type CollabEvent = z.infer<typeof collabEventSchema>;

/** What the engine sends: a reply to a request, or an event. */
export type CollabEngineMessage = CollabReply | CollabEvent;

/** An error with one of the codes above; both sides throw it, and a reply carries its code and words. */
export class CollabIpcError extends Error {
  readonly code: CollabIpcErrorCode;
  /** The engine's own versions, on a VERSION_MISMATCH. */
  readonly engine?: CollabVersions;
  constructor(code: CollabIpcErrorCode, message: string, engine?: CollabVersions) {
    super(message);
    this.name = 'CollabIpcError';
    this.code = code;
    if (engine) this.engine = engine;
  }
}

const encoder = new TextEncoder();
/** A message's size as UTF-8 JSON, the measure COLLAB_IPC_MAX_BYTES bounds; Infinity for one that cannot be written out. */
export function collabIpcSize(message: unknown): number {
  try {
    const text = JSON.stringify(message);
    return typeof text === 'string' ? encoder.encode(text).length : Infinity;
  } catch {
    return Infinity;
  }
}

/** The supervisor's states (server/collab/supervisor.ts): not started, starting, answering, waiting to start again after a
 * failure, or stopped (by the service, or for good after a failure it will not retry, with the reason). */
export type CollabEngineState = 'off' | 'starting' | 'ready' | 'restarting' | 'stopped';

/** GET /api/collab/status: what the supervisor knows of the engine and what the engine said of itself. */
export interface CollabEngineStatus {
  state: CollabEngineState;
  /** When it entered this state (ISO). */
  since: string;
  /** Why it is in this state, in words, when that is not plain from the state: why it stopped, why it is restarting. */
  reason?: string;
  /** Restarts after a failure since the engine last ran steadily, and how many are allowed before it stays stopped. */
  restarts: number;
  maxRestarts: number;
  /** While restarting: when the next start is due (ISO). */
  nextStartAt?: string;
  /** The latest engine process: when it was started, when it answered hello, when it exited (ISO). */
  startedAt?: string;
  readyAt?: string;
  exitedAt?: string;
  lastHeartbeatAt?: string;
  lastError?: { code: string; message: string; at: string };
  /** What the service expects the engine to be. */
  service: CollabVersions;
  /** What the engine said at hello, while one is running or was last seen. */
  engine?: { protocol: number; build: string; pid: number; node: string; startedAt: string; services: CollabServiceState[] };
}
