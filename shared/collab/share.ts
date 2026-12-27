import { z } from 'zod/v3';
import { deviceIdSchema, personIdSchema, sharedProjectIdSchema, type DeviceId, type PersonId } from './ids.js';
import { DURABILITY_STATES } from './protocol.js';

/**
 * Shared projects package 6B: offered terminal sessions and offered app previews (BRIEF.md 8.5; docs/collab/progress/6B.md).
 * A device's owner offers one particular terminal session, or one running local service by its port, to a shared project.
 * Watching a terminal and typing into it are two grants; a preview has one grant, to interact with it (a web preview can
 * always submit the application's actions, so it is never offered as "read-only"). A project role alone never exposes
 * either: only the owner's grant does. The records are commands in the project log; what flows (terminal output, input,
 * HTTP and WebSocket bytes) goes engine to engine on the `tunnel` lane, never through the log.
 *
 * Compute shares (2026-12-22, docs/SHARED-COMPUTE.md) are a third kind: a computer whose owner lets a named person send it
 * certain jobs. A grant names the person and the jobs, no role holds one, and it ends with that person's membership. The
 * jobs reach one small door on the owner's PC (server/compute), never a port, a shell or a path the other person names.
 *
 * No Node import: the service, the engine and the page all read this file.
 */

export const SHARE_LIMITS = {
  terminalsPerProject: 16,
  previewsPerProject: 16,
  computesPerProject: 16,
  /** People one share is granted to. */
  grantees: 32,
  labelChars: 120,
  /** Stopped shares the state keeps, newest; older ones go with their revisions. */
  stoppedKept: 32,
  /** What the engine keeps of an offered terminal's output, and of a watched one's (characters). */
  scrollbackChars: 256 * 1024,
  /** A fresh paint sends at most this much of the scrollback. */
  paintChars: 64 * 1024,
  /** One output frame on the lane. */
  frameChars: 16 * 1024,
  /** Output frames to one viewer not yet written before that viewer is held back (and repainted once it drains). */
  inflightFrames: 8,
  /** One read op's answer. */
  readChars: 64 * 1024,
  /** One feed op from the service. */
  feedChars: 64 * 1024,
  /** One input op, and one input frame. */
  inputChars: 4096,
  /** Input one viewer may send per second; more is dropped. */
  inputPerSecond: 64 * 1024,
  /** Attribution entries kept per offered terminal (who typed, when, how much; never what). */
  attribution: 200,
  /** Frames the host forwards to one device and has not written yet; past it, output is dropped (the viewer repaints). */
  forwardInflight: 32,
  /** Preview streams one viewer's tunnel holds at once, and one offered preview across all viewers. */
  streamsPerTunnel: 32,
  streamsPerShare: 64,
  /** Bytes one stream may have in flight in each direction before the far side credits them back. */
  windowBytes: 256 * 1024,
  /** One data frame's body. */
  dataFrameBytes: 64 * 1024,
  /** Request or response headers, all together. */
  headerBytes: 32 * 1024,
  headerCount: 100,
  pathChars: 8192,
  /** A stream with no bytes either way for this long is reset (a WebSocket gets the longer one). */
  idleMs: 60_000,
  wsIdleMs: 10 * 60_000,
  /** A job's request may wait this long for its first word: a model reads a long conversation before it answers. */
  computeIdleMs: 10 * 60_000,
  /** Preview tunnels one engine holds open for its viewer at once. */
  tunnelsPerEngine: 16,
  /** Ports the service names that a preview may never be (the app's own service, door and gateway). */
  reservedPorts: 16,
} as const;

export const TERMINAL_SHARE_ID_RE = /^st_[0-9a-f]{32}$/;
export const PREVIEW_SHARE_ID_RE = /^sv_[0-9a-f]{32}$/;
export const COMPUTE_SHARE_ID_RE = /^sc_[0-9a-f]{32}$/;
export const terminalShareIdSchema = z.string().regex(TERMINAL_SHARE_ID_RE, 'not an offered terminal\'s id');
export const previewShareIdSchema = z.string().regex(PREVIEW_SHARE_ID_RE, 'not an offered preview\'s id');
export const computeShareIdSchema = z.string().regex(COMPUTE_SHARE_ID_RE, 'not a shared computer\'s id');
export const portSchema = z.number().int().min(1).max(65_535);

// eslint-disable-next-line no-control-regex -- a label refuses exactly these characters
const CONTROL_RE = /[\u0000-\u001F\u007F]/;
const labelSchema = z.string().min(1).max(SHARE_LIMITS.labelChars).refine((s) => !CONTROL_RE.test(s), 'a label is plain text on one line');

export const TERMINAL_ACCESS = ['none', 'read', 'input'] as const;
export type TerminalAccess = (typeof TERMINAL_ACCESS)[number];

/** What one person may send to another's computer. Building or checking a project is not here: that runs the project's own code. */
export const COMPUTE_JOBS = ['text', 'picture', 'video'] as const;
export type ComputeJob = (typeof COMPUTE_JOBS)[number];
export const COMPUTE_JOB_LABEL: Record<ComputeJob, string> = { text: 'Text models', picture: 'Pictures', video: 'Video' };
const computeJobsSchema = z.array(z.enum(COMPUTE_JOBS)).max(COMPUTE_JOBS.length).refine((l) => new Set(l).size === l.length, 'each job once');
/** The headers the owner's engine stamps on a job's request for the door: its key, and who asks as the project knows them. */
export const COMPUTE_HEADER = { prefix: 'x-lattice-', key: 'x-lattice-key', share: 'x-lattice-share', person: 'x-lattice-person', device: 'x-lattice-device', jobs: 'x-lattice-jobs' } as const;

// ---------------------------------------------------------------- command payloads (server/collab/core/commands-share.ts)

export const terminalOfferPayload = z.object({ terminalId: terminalShareIdSchema, label: labelSchema }).strict();
export const terminalGrantPayload = z.object({ terminalId: terminalShareIdSchema, personId: personIdSchema, access: z.enum(TERMINAL_ACCESS) }).strict();
export const terminalControlPayload = z.object({ terminalId: terminalShareIdSchema, take: z.boolean() }).strict();
export const terminalReclaimPayload = z.object({ terminalId: terminalShareIdSchema }).strict();
export const terminalStopPayload = z.object({ terminalId: terminalShareIdSchema }).strict();
export const previewOfferPayload = z.object({ previewId: previewShareIdSchema, label: labelSchema, port: portSchema }).strict();
export const previewGrantPayload = z.object({ previewId: previewShareIdSchema, personId: personIdSchema, interact: z.boolean() }).strict();
export const previewStopPayload = z.object({ previewId: previewShareIdSchema }).strict();
export const computeOfferPayload = z.object({ computeId: computeShareIdSchema, label: labelSchema }).strict();
/** No job at all takes the person's access away. */
export const computeGrantPayload = z.object({ computeId: computeShareIdSchema, personId: personIdSchema, jobs: computeJobsSchema }).strict();
export const computeStopPayload = z.object({ computeId: computeShareIdSchema }).strict();

export const SHARE_COMMAND_TYPES = [
  'share.terminal.offer', 'share.terminal.grant', 'share.terminal.control', 'share.terminal.reclaim', 'share.terminal.stop',
  'share.preview.offer', 'share.preview.grant', 'share.preview.stop',
  'share.compute.offer', 'share.compute.grant', 'share.compute.stop',
] as const;
export const isShareType = (type: string): boolean => (SHARE_COMMAND_TYPES as readonly string[]).includes(type);

// ---------------------------------------------------------------- what one person sees of the shares

/** One offered terminal as one person sees it. Grants are listed for its owner only. */
export const terminalShareViewSchema = z.object({
  terminalId: terminalShareIdSchema,
  owner: personIdSchema,
  deviceId: deviceIdSchema,
  label: labelSchema,
  /** Who holds input control now (null: nobody but the owner at their own PC). */
  holder: personIdSchema.nullable(),
  mine: z.enum(['owner', 'read', 'input']),
  grants: z.array(z.object({ personId: personIdSchema, access: z.enum(['read', 'input']) }).strict()).max(SHARE_LIMITS.grantees),
  stopped: z.boolean(),
  ownerActive: z.boolean(),
  deviceOk: z.boolean(),
  revision: z.number().int().nonnegative(),
}).strict();
export type TerminalShareView = z.infer<typeof terminalShareViewSchema>;

/** One offered preview as one person sees it. Its port is its owner's own detail; grants are listed for its owner only. */
export const previewShareViewSchema = z.object({
  previewId: previewShareIdSchema,
  owner: personIdSchema,
  deviceId: deviceIdSchema,
  label: labelSchema,
  port: portSchema.nullable(),
  mine: z.enum(['owner', 'interact']),
  grants: z.array(z.object({ personId: personIdSchema }).strict()).max(SHARE_LIMITS.grantees),
  stopped: z.boolean(),
  ownerActive: z.boolean(),
  deviceOk: z.boolean(),
  revision: z.number().int().nonnegative(),
}).strict();
export type PreviewShareView = z.infer<typeof previewShareViewSchema>;

/** One shared computer as one person sees it: its name and the jobs they may send. Grants are listed for its owner only. */
export const computeShareViewSchema = z.object({
  computeId: computeShareIdSchema,
  owner: personIdSchema,
  deviceId: deviceIdSchema,
  label: labelSchema,
  mine: z.enum(['owner', 'use']),
  jobs: computeJobsSchema,
  grants: z.array(z.object({ personId: personIdSchema, jobs: computeJobsSchema }).strict()).max(SHARE_LIMITS.grantees),
  stopped: z.boolean(),
  ownerActive: z.boolean(),
  deviceOk: z.boolean(),
  revision: z.number().int().nonnegative(),
}).strict();
export type ComputeShareView = z.infer<typeof computeShareViewSchema>;

export const shareStateSchema = z.object({
  terminals: z.array(terminalShareViewSchema).max(SHARE_LIMITS.terminalsPerProject + SHARE_LIMITS.stoppedKept),
  previews: z.array(previewShareViewSchema).max(SHARE_LIMITS.previewsPerProject + SHARE_LIMITS.stoppedKept),
  /** Only when the person sees any, so a version from before them still reads the rest. */
  computes: z.array(computeShareViewSchema).max(SHARE_LIMITS.computesPerProject + SHARE_LIMITS.stoppedKept).optional(),
}).strict();
export type ShareState = z.infer<typeof shareStateSchema>;

/** What a check of one share reads: the same whether it comes from the host's state or from its owner's own view. */
export interface ShareFacts {
  owner: PersonId;
  deviceId: DeviceId;
  stopped: boolean;
  ownerActive: boolean;
  deviceOk: boolean;
  holder: PersonId | null;
  /** Each grantee who is an active member, with what they were granted. */
  grants: ReadonlyMap<PersonId, 'read' | 'input' | 'interact' | 'use'>;
}
export type ShareNeed = 'read' | 'input' | 'interact' | 'use';

/**
 * The one check of a share, used by the host on every command and every frame it forwards, and by the device that runs
 * the share on every frame it takes: the share is live (not stopped, its owner a member, its device still authorised by
 * them), and the person is its owner or holds the grant the action needs. Typing needs the input grant and input control.
 * A role never enters into it.
 */
export function shareAllows(f: ShareFacts | null, personId: PersonId, need: ShareNeed): boolean {
  if (!f || f.stopped || !f.ownerActive || !f.deviceOk) return false;
  if (personId === f.owner) return true;
  const g = f.grants.get(personId);
  if (need === 'read') return g === 'read' || g === 'input';
  if (need === 'input') return g === 'input' && f.holder === personId;
  return g === need;
}

/** A share's facts from a view of it (its owner's view holds every grant). */
export function factsOfTerminalView(v: TerminalShareView): ShareFacts {
  return { owner: v.owner, deviceId: v.deviceId, stopped: v.stopped, ownerActive: v.ownerActive, deviceOk: v.deviceOk, holder: v.holder, grants: new Map(v.grants.map((g) => [g.personId, g.access])) };
}
export function factsOfPreviewView(v: PreviewShareView): ShareFacts {
  return { owner: v.owner, deviceId: v.deviceId, stopped: v.stopped, ownerActive: v.ownerActive, deviceOk: v.deviceOk, holder: null, grants: new Map(v.grants.map((g) => [g.personId, 'interact' as const])) };
}

export function factsOfComputeView(v: ComputeShareView): ShareFacts {
  return { owner: v.owner, deviceId: v.deviceId, stopped: v.stopped, ownerActive: v.ownerActive, deviceOk: v.deviceOk, holder: null, grants: new Map(v.grants.map((g) => [g.personId, 'use' as const])) };
}

// ---------------------------------------------------------------- the engine's ops (spread into shared/collab/ipc.ts)

export const COLLAB_SHARE_CODES = [
  'no-identity', 'not-open', 'not-joined', 'access-removed', 'not-found', 'not-allowed', 'invalid', 'limit', 'read-only', 'key-reused', 'in-doubt',
  'unreachable', 'failed',
] as const;
export type CollabShareCode = (typeof COLLAB_SHARE_CODES)[number];

const words = (max: number) => z.string().max(max);
const code = z.string().regex(/^[a-z0-9-]{1,48}$/);
const count = z.number().int().nonnegative().safe();
const shareRefusal = z.object({ ok: z.literal(false), code: z.enum(COLLAB_SHARE_CODES), message: words(500) }).strict();
const shareAnswer = <T extends z.ZodRawShape>(shape: T) => z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }).strict(), shareRefusal]);
const requestKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const pid = sharedProjectIdSchema;
const tid = terminalShareIdSchema;
const vid = previewShareIdSchema;
const cid = computeShareIdSchema;
const written = { commandKey: words(240), durability: z.enum(DURABILITY_STATES), code: code.nullable() };

/** A watch's or a tunnel's connection on this device. */
export const SHARE_LINK_STATES = ['connecting', 'live', 'disconnected'] as const;
export const shareLinkSchema = z.object({ status: z.enum(SHARE_LINK_STATES), reason: code.nullable() }).strict();

export const terminalListItemSchema = terminalShareViewSchema.extend({
  /** This device runs it (the service fed it from one of its own Terminal sessions). */
  offeredHere: z.boolean(),
  /** This device watches it. */
  watch: shareLinkSchema.nullable(),
}).strict();
export const previewListItemSchema = previewShareViewSchema.extend({
  offeredHere: z.boolean(),
  /** This device's loopback tunnel to it, while open. */
  tunnel: shareLinkSchema.extend({ port: portSchema.nullable() }).strict().nullable(),
}).strict();
export const computeListItemSchema = computeShareViewSchema.extend({
  /** This device runs its jobs, and its door is open now. */
  offeredHere: z.boolean(),
  /** This device's way to it, while open. */
  tunnel: shareLinkSchema.nullable(),
}).strict();
const doorSchema = { port: portSchema, key: z.string().regex(/^[A-Za-z0-9_-]{43}$/) };

export const SHARE_OPS = {
  /** The offered terminals and previews this device's person may see, with this device's own part in each. */
  'share.list': {
    body: z.object({ projectId: pid }).strict(),
    result: shareAnswer({ terminals: z.array(terminalListItemSchema).max(64), previews: z.array(previewListItemSchema).max(64), computes: z.array(computeListItemSchema).max(64) }),
  },
  /** Offers one of this device's terminal sessions; the service feeds its output with share.terminal.feed afterwards. */
  'share.terminal.offer': {
    body: z.object({ projectId: pid, label: labelSchema, requestKey: requestKey.optional() }).strict(),
    result: shareAnswer({ terminalId: tid, ...written }),
  },
  /** Output of an offered terminal, from the service: more output, a fresh paint of its screen, or its end. */
  'share.terminal.feed': {
    body: z.object({ projectId: pid, terminalId: tid, kind: z.enum(['out', 'paint', 'exit']), data: z.string().max(SHARE_LIMITS.feedChars) }).strict(),
    result: shareAnswer({ accepted: z.boolean() }),
  },
  'share.terminal.grant': {
    body: z.object({ projectId: pid, terminalId: tid, personId: personIdSchema, access: z.enum(TERMINAL_ACCESS), requestKey: requestKey.optional() }).strict(),
    result: shareAnswer(written),
  },
  /** A grantee takes input control, or whoever holds it gives it up. */
  'share.terminal.control': {
    body: z.object({ projectId: pid, terminalId: tid, take: z.boolean(), requestKey: requestKey.optional() }).strict(),
    result: shareAnswer(written),
  },
  /** The owner takes input control back. On the device that runs it, remote input stops at once (`immediate`). */
  'share.terminal.reclaim': {
    body: z.object({ projectId: pid, terminalId: tid, requestKey: requestKey.optional() }).strict(),
    result: shareAnswer({ ...written, immediate: z.boolean() }),
  },
  'share.terminal.stop': {
    body: z.object({ projectId: pid, terminalId: tid, requestKey: requestKey.optional() }).strict(),
    result: shareAnswer({ ...written, immediate: z.boolean() }),
  },
  /** This device starts or stops watching an offered terminal. Nothing is recorded in the project for it. */
  'share.terminal.watch': {
    body: z.object({ projectId: pid, terminalId: tid, on: z.boolean() }).strict(),
    result: shareAnswer({ watch: shareLinkSchema.nullable() }),
  },
  /**
   * What this device holds of a watched terminal's output after `after` (a character offset this op gave). `reset`: the
   * screen was repainted (or `after` is older than what is kept), and `data` is all that is kept, from `from`.
   */
  'share.terminal.read': {
    body: z.object({ projectId: pid, terminalId: tid, after: count.optional() }).strict(),
    result: shareAnswer({ watch: shareLinkSchema.nullable(), from: count, offset: count, reset: z.boolean(), data: words(SHARE_LIMITS.readChars) }),
  },
  /** Keys typed by this device's person, sent to the device that runs it; taken there only with the grant and control. */
  'share.terminal.input': {
    body: z.object({ projectId: pid, terminalId: tid, data: z.string().min(1).max(SHARE_LIMITS.inputChars) }).strict(),
    result: shareAnswer({ sent: z.boolean() }),
  },
  /** Who typed into a terminal this device runs: person, device, time and how many characters, never what. */
  'share.terminal.attribution': {
    body: z.object({ projectId: pid, terminalId: tid }).strict(),
    result: shareAnswer({ entries: z.array(z.object({ personId: personIdSchema, deviceId: deviceIdSchema, at: count, chars: count }).strict()).max(SHARE_LIMITS.attribution) }),
  },
  /** Offers one running local service by its port (on 127.0.0.1); `reservedPorts` are the app's own, refused. */
  'share.preview.offer': {
    body: z.object({ projectId: pid, label: labelSchema, port: portSchema, reservedPorts: z.array(portSchema).max(SHARE_LIMITS.reservedPorts), requestKey: requestKey.optional() }).strict(),
    result: shareAnswer({ previewId: vid, ...written }),
  },
  'share.preview.grant': {
    body: z.object({ projectId: pid, previewId: vid, personId: personIdSchema, interact: z.boolean(), requestKey: requestKey.optional() }).strict(),
    result: shareAnswer(written),
  },
  'share.preview.stop': {
    body: z.object({ projectId: pid, previewId: vid, requestKey: requestKey.optional() }).strict(),
    result: shareAnswer({ ...written, immediate: z.boolean() }),
  },
  /** Opens this device's loopback tunnel to an offered preview (one port for that preview only). */
  'share.preview.open': {
    body: z.object({ projectId: pid, previewId: vid }).strict(),
    result: shareAnswer({ port: portSchema, url: words(64) }),
  },
  'share.preview.close': {
    body: z.object({ projectId: pid, previewId: vid }).strict(),
    result: shareAnswer({ closed: z.boolean() }),
  },
  /** Shares one computer's jobs, taken by the service's door on this PC. The door's port and key stay here: neither is in the project. */
  'share.compute.offer': {
    body: z.object({ projectId: pid, label: labelSchema, ...doorSchema, requestKey: requestKey.optional() }).strict(),
    result: shareAnswer({ computeId: cid, ...written }),
  },
  /** The door of a computer this device shared before (the service or the engine started again). */
  'share.compute.attach': {
    body: z.object({ projectId: pid, computeId: cid, ...doorSchema }).strict(),
    result: shareAnswer({ attached: z.boolean() }),
  },
  'share.compute.grant': {
    body: z.object({ projectId: pid, computeId: cid, personId: personIdSchema, jobs: computeJobsSchema, requestKey: requestKey.optional() }).strict(),
    result: shareAnswer(written),
  },
  'share.compute.stop': {
    body: z.object({ projectId: pid, computeId: cid, requestKey: requestKey.optional() }).strict(),
    result: shareAnswer({ ...written, immediate: z.boolean() }),
  },
  /** This device's way to a computer shared with its person: a loopback port that answers only below /<this key>/. */
  'share.compute.open': {
    body: z.object({ projectId: pid, computeId: cid }).strict(),
    result: shareAnswer(doorSchema),
  },
  'share.compute.close': {
    body: z.object({ projectId: pid, computeId: cid }).strict(),
    result: shareAnswer({ closed: z.boolean() }),
  },
} as const;
export type ShareOp = keyof typeof SHARE_OPS;
export const SHARE_OP_NAMES = Object.keys(SHARE_OPS) as ShareOp[];
const SHARE_READ_OPS: ReadonlySet<ShareOp> = new Set<ShareOp>(['share.list', 'share.terminal.read', 'share.terminal.attribution', 'share.terminal.feed', 'share.terminal.input']);
export const SHARE_OP_DEADLINE_MS: Readonly<Record<ShareOp, number>> = Object.fromEntries(SHARE_OP_NAMES.map((op) => [op, SHARE_READ_OPS.has(op) ? 5_000 : 10_000])) as Record<ShareOp, number>;

// ---------------------------------------------------------------- the engine's events (spread into shared/collab/ipc.ts)

export const SHARE_EVENTS = [
  /** Something this device's person may see changed: a record, a watched terminal's output, or a link's state. Ids only, coalesced. */
  z.object({ kind: z.literal('event'), event: z.literal('share-change'), projectId: pid, share: z.enum(['terminal', 'preview', 'compute']), id: z.union([tid, vid, cid]), what: z.enum(['record', 'output', 'state']) }).strict(),
  /** Input the device that runs a terminal took, for the service to write into that session; attributed to its sender. */
  z.object({ kind: z.literal('event'), event: z.literal('share-terminal-input'), projectId: pid, terminalId: tid, data: z.string().min(1).max(SHARE_LIMITS.inputChars), personId: personIdSchema, deviceId: deviceIdSchema }).strict(),
  /** An offered terminal this device ran is no longer shared (stopped, its project closed, the engine stopping): the service lets go of it. */
  z.object({ kind: z.literal('event'), event: z.literal('share-terminal-ended'), projectId: pid, terminalId: tid, reason: code }).strict(),
] as const;

// ---------------------------------------------------------------- the service's route bodies (the projectId is in the path)

export const SHARE_BODY_MAX = 16 * 1024;
const localTerminalId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const shareRouteBodies = {
  terminalOffer: z.object({ terminalId: localTerminalId, label: labelSchema, requestKey: requestKey.optional() }).strict(),
  terminalGrant: z.object({ personId: personIdSchema, access: z.enum(TERMINAL_ACCESS), requestKey: requestKey.optional() }).strict(),
  terminalControl: z.object({ take: z.boolean(), requestKey: requestKey.optional() }).strict(),
  keyed: z.object({ requestKey: requestKey.optional() }).strict(),
  empty: z.object({}).strict(),
  watch: z.object({ on: z.boolean() }).strict(),
  input: z.object({ data: z.string().min(1).max(SHARE_LIMITS.inputChars) }).strict(),
  previewOffer: z.object({ port: portSchema, label: labelSchema, requestKey: requestKey.optional() }).strict(),
  previewGrant: z.object({ personId: personIdSchema, interact: z.boolean(), requestKey: requestKey.optional() }).strict(),
  /** Whom this person lets use which of their computers, for what: no job takes it away. */
  computePerson: z.object({ personId: personIdSchema, jobs: computeJobsSchema, computers: z.union([z.literal('all'), z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)).max(32)]) }).strict(),
};
