import { z } from 'zod/v3';
import { CAPABILITIES, EXECUTION_ACTIONS, ROLES } from './access.js';
import { COLLAB_LIMITS } from './limits.js';
import { agentRefSchema, detailSchema, deviceIdSchema, hashSchema, labelSchema, msSchema, personIdSchema, seqSchema, sharedProjectIdSchema, tokenSchema } from './ids.js';
import { DURABILITY_STATES } from './protocol.js';

/**
 * Shared projects package 7B: a project's lifecycle (leave a live session, leave the project, stop hosting, transfer
 * ownership, archive and restore, delete, remove this device's copy), its administration view, backup and export,
 * retention, and what the unattended host reads. The payloads of the command types it adds to the core's registry, the
 * engine's ops (spread into shared/collab/ipc.ts), the route bodies, and the portable export's format. No Node import.
 *
 * Every change to what the project is (archive, restore, delete, hosting's availability, retention, ownership) is a signed
 * command in the project log, checked by the host like any other. Leaving a live session, removing a local copy, backups,
 * exports and imports change this device only.
 */

// ---------------------------------------------------------------- command types (server/collab/core/commands-lifecycle.ts)

export const LIFECYCLE_COMMAND_TYPES = ['project.archive', 'project.restore', 'project.delete', 'hosting.notice', 'project.retention.set'] as const;
export type LifecycleCommandType = (typeof LIFECYCLE_COMMAND_TYPES)[number];

/** Archived: read-only history; no new tasks, messages, documents or runs. Restored by an owner with `project.restore`. */
export const projectArchivePayload = z.object({ note: detailSchema.default('') }).strict();
export const projectRestorePayload = z.object({ note: detailSchema.default('') }).strict();
/**
 * Deleted: an owner's explicit decision, naming the project as it is called (so a stale page cannot delete the wrong one),
 * how long the host keeps the history before its copy may be removed, and whether an export was taken first. Copies
 * already on other devices are not reached by it: each member's device keeps what it holds until its person removes it.
 */
export const projectDeletePayload = z.object({
  confirmName: labelSchema,
  retainDays: z.number().int().min(0).max(3650),
  exportTaken: z.boolean(),
  note: detailSchema.default(''),
}).strict();
/** The host says, in the log every member receives, that it is about to make the project unavailable (or is back). */
export const hostingNoticePayload = z.object({ state: z.enum(['unavailable', 'available']), note: detailSchema.default('') }).strict();

/**
 * What a project keeps and for how long (BRIEF.md 14). Each field says which part of a device's storage it governs; a
 * retention run applies what this build can apply and says which fields it could not (lifecycle/retention.ts).
 */
export const retentionPolicySchema = z.object({
  /** Content no record references any more (earlier versions of an artifact) is removed after this many days. */
  artifactHistoryDays: z.number().int().min(0).max(3650),
  /** Output of shared runs (no shared runs exist yet: recorded, nothing to remove). */
  runOutputDays: z.number().int().min(0).max(3650),
  /** Media and call transcripts (not built yet: recorded, nothing to remove). */
  mediaDays: z.number().int().min(0).max(3650),
  /** Earlier document epochs kept beside the current one; the log keeps one snapshot of its own state. */
  snapshotsKept: z.number().int().min(1).max(64),
  /** Tombstones of deleted messages and documents: the log keeps them for good (history is never rewritten). */
  tombstoneDays: z.number().int().min(0).max(3650),
  /** Transfers that stopped part way are dropped after this many hours. */
  incompleteTransferHours: z.number().int().min(1).max(720),
}).strict();
export type RetentionPolicy = z.infer<typeof retentionPolicySchema>;
export const DEFAULT_RETENTION: RetentionPolicy = { artifactHistoryDays: 30, runOutputDays: 30, mediaDays: 30, snapshotsKept: 2, tombstoneDays: 3650, incompleteTransferHours: 48 };
export const projectRetentionPayload = z.object({ policy: retentionPolicySchema }).strict();

/** What the host keeps of these commands in `ProjectState.ext.lifecycle`. */
export interface LifecycleExt {
  archived: { by: string; seq: number; note: string } | null;
  deleted: { by: string; seq: number; retainDays: number; exportTaken: boolean; note: string } | null;
  hosting: { state: 'available' | 'unavailable'; seq: number; note: string } | null;
  retention: RetentionPolicy | null;
  restoredSeq: number | null;
}
export const EMPTY_LIFECYCLE_EXT: LifecycleExt = { archived: null, deleted: null, hosting: null, retention: null, restoredSeq: null };

// ---------------------------------------------------------------- files this device keeps (under <data folder>/collab/lifecycle)

export const BACKUP_ID_RE = /^bk_[0-9a-f]{32}$/;
export const EXPORT_ID_RE = /^ex_[0-9a-f]{32}$/;
export const IMPORT_ID_RE = /^im_[0-9a-f]{32}$/;
export const INCOMING_ID_RE = /^in_[0-9a-f]{32}$/;
export const KEPT_ID_RE = /^kd_[0-9a-f]{32}$/;
export const backupIdSchema = z.string().regex(BACKUP_ID_RE);
export const exportIdSchema = z.string().regex(EXPORT_ID_RE);
export const importIdSchema = z.string().regex(IMPORT_ID_RE);
export const incomingIdSchema = z.string().regex(INCOMING_ID_RE);
export const keptIdSchema = z.string().regex(KEPT_ID_RE);

/** A backup's passphrase: the person's own, never stored or logged. */
export const backupPassphraseSchema = z.string().min(12).max(1024);
/** The largest backup or export file read or written (content held in memory while it is built or checked). */
export const LIFECYCLE_FILE_MAX = 256 * 1024 * 1024;
/** The largest file the routes take in a restore or an import. */
export const LIFECYCLE_UPLOAD_MAX = 256 * 1024 * 1024;

// ---------------------------------------------------------------- the portable export (documented in docs/collab/progress/7B.md)

export const LATTICE_EXPORT_FORMAT = 'lattice-project-export';
export const LATTICE_EXPORT_VERSION = 1;
export const EXPORT_SECTIONS = ['members', 'conversations', 'messages', 'tasks', 'decisions', 'documents', 'artifacts', 'history'] as const;
export type ExportSection = (typeof EXPORT_SECTIONS)[number];

const count = z.number().int().nonnegative().safe();
const shortText = (n: number) => z.string().max(n);
const roleOrNull = z.enum(ROLES).nullable();
const lifecycleText = z.enum(['active', 'archived', 'deleted']);
const actorView = z.object({ personId: personIdSchema, deviceId: deviceIdSchema, agent: shortText(100).nullable() }).strict();
const targetView = z.object({ type: shortText(80), id: shortText(240) }).strict();
const recordJson = z.unknown();

export const exportFileSchema = z.object({
  format: z.literal(LATTICE_EXPORT_FORMAT),
  v: z.literal(LATTICE_EXPORT_VERSION),
  manifest: z.object({
    projectId: sharedProjectIdSchema,
    name: labelSchema,
    lifecycle: lifecycleText,
    exportedAt: msSchema,
    exportedBy: z.object({ personId: personIdSchema, deviceId: deviceIdSchema }).strict(),
    /** How far the export reaches: the host's log head, or a member's place in its copy. */
    revision: z.object({ headSeq: seqSchema.nullable(), copyItems: count.nullable() }).strict(),
    /** The exporting person's role and the scopes they held: nothing outside them is in the file. */
    scope: z.object({ role: roleOrNull, scopes: z.array(tokenSchema).max(COLLAB_LIMITS.scopes) }).strict(),
    exclusions: z.array(shortText(400)).max(32),
    /** Each section's item count and SHA-256 over its canonical JSON. */
    sections: z.object(Object.fromEntries(EXPORT_SECTIONS.map((s) => [s, z.object({ count, sha256: hashSchema }).strict()])) as Record<ExportSection, z.ZodObject<{ count: typeof count; sha256: typeof hashSchema }>>).strict(),
  }).strict(),
  members: z.array(z.object({ personId: personIdSchema, label: labelSchema, role: z.enum(ROLES), status: z.enum(['active', 'removed', 'left']) }).strict()).max(COLLAB_LIMITS.members),
  conversations: z.array(z.object({ id: shortText(200), scope: tokenSchema, record: recordJson }).strict()).max(4096),
  messages: z.array(z.object({ id: shortText(200), scope: tokenSchema, conversation: shortText(200).nullable(), parent: shortText(200).nullable(), author: personIdSchema.nullable(), at: msSchema, deleted: z.boolean(), record: recordJson }).strict()).max(200_000),
  tasks: z.array(z.object({ id: shortText(200), scope: tokenSchema, status: shortText(40).nullable(), record: recordJson }).strict()).max(4096),
  decisions: z.array(z.object({ id: shortText(200), scope: tokenSchema, status: shortText(40).nullable(), record: recordJson }).strict()).max(4096),
  documents: z.array(z.object({
    docId: z.string().regex(/^doc_[0-9a-f]{32}$/), path: z.string().min(1).max(1024), scopeId: tokenSchema, state: z.enum(['live', 'deleted', 'versioned-only']),
    text: z.string().max(160 * 1024).nullable(), textHash: hashSchema.nullable(), excluded: shortText(300).nullable(),
  }).strict()).max(2048),
  artifacts: z.array(z.object({ resourceId: tokenSchema, kind: tokenSchema, name: z.string().min(1).max(COLLAB_LIMITS.name), scopeId: tokenSchema, hashes: z.array(hashSchema).max(256) }).strict()).max(100_000),
  history: z.array(z.object({ seq: seqSchema, type: shortText(80), actor: actorView, target: targetView, issuedAt: msSchema, redacted: z.boolean() }).strict()).max(500_000),
}).strict();
export type ExportFile = z.infer<typeof exportFileSchema>;

// ---------------------------------------------------------------- the engine's ops (spread into shared/collab/ipc.ts)

export const COLLAB_LIFECYCLE_CODES = [
  'no-identity', 'not-open', 'not-found', 'wrong-role', 'not-allowed', 'confirm-required', 'has-members', 'devices-stranded', 'move-hosting', 'read-only',
  'key-reused', 'in-doubt', 'invalid', 'too-large', 'wrong-passphrase', 'tampered', 'not-a-backup', 'unsupported', 'inconsistent', 'exists', 'bad-path',
  'bad-hash', 'bad-lineage', 'not-an-export', 'rejected', 'limit', 'failed',
] as const;
export type CollabLifecycleCode = (typeof COLLAB_LIFECYCLE_CODES)[number];

const words = (n: number) => z.string().max(n);
const code = z.string().regex(/^[a-z0-9-]{1,48}$/);
const requestKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const pid = sharedProjectIdSchema;
const refusal = z.object({ ok: z.literal(false), code: z.enum(COLLAB_LIFECYCLE_CODES), message: words(500), otherMembers: count.optional(), devices: z.array(deviceIdSchema).max(64).optional() }).strict();
const answer = <T extends z.ZodRawShape>(shape: T) => z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }).strict(), refusal]);
const written = { commandKey: words(240), durability: z.enum(DURABILITY_STATES), code: code.nullable() };
const notes = z.array(words(400)).max(12);
const keptDrafts = z.object({ keptId: keptIdSchema.nullable(), commands: count, documents: count }).strict();

export const backupInfoSchema = z.object({
  backupId: backupIdSchema, projectId: pid, createdAt: msSchema, bytes: count, headSeq: seqSchema, headHash: hashSchema.nullable(), events: count, blobs: count, documents: count, madeBy: deviceIdSchema,
}).strict();
export type BackupInfo = z.infer<typeof backupInfoSchema>;
export const exportInfoSchema = z.object({
  exportId: exportIdSchema, projectId: pid, createdAt: msSchema, bytes: count, sections: z.object(Object.fromEntries(EXPORT_SECTIONS.map((s) => [s, count])) as Record<ExportSection, typeof count>).strict(), exclusions: z.array(words(400)).max(32),
}).strict();
export type ExportInfo = z.infer<typeof exportInfoSchema>;
export const importInfoSchema = z.object({
  importId: importIdSchema, projectId: pid, name: labelSchema, exportedAt: msSchema, exportedBy: z.object({ personId: personIdSchema, deviceId: deviceIdSchema }).strict(),
  sections: z.object(Object.fromEntries(EXPORT_SECTIONS.map((s) => [s, count])) as Record<ExportSection, typeof count>).strict(),
  /** Imported checks are historical: they say the file is the export it claims to be, not that anything was proved again here. */
  verification: z.literal('historical'),
  checks: z.array(words(200)).max(16),
  executed: z.literal('nothing'),
  importedAt: msSchema,
}).strict();
export type ImportInfo = z.infer<typeof importInfoSchema>;

const connection = z.enum(['connected', 'away', 'disconnected']);
export const adminViewSchema = z.object({
  project: z.object({
    projectId: pid, name: words(COLLAB_LIMITS.label), lifecycle: lifecycleText, role: z.enum(['host', 'replica']), hostDeviceId: deviceIdSchema, epoch: count,
    headSeq: seqSchema.nullable(), hosting: z.enum(['available', 'unavailable']), hostingNote: words(COLLAB_LIMITS.detail),
  }).strict(),
  members: z.array(z.object({
    personId: personIdSchema, label: words(COLLAB_LIMITS.label), role: z.enum(ROLES), status: z.enum(['active', 'removed', 'left']),
    capabilities: z.array(z.enum(CAPABILITIES)).max(CAPABILITIES.length), capabilitiesFrom: z.enum(['host', 'role']),
    devices: z.array(z.object({ deviceId: deviceIdSchema, connection, thisDevice: z.boolean() }).strict()).max(COLLAB_LIMITS.devicesPerPerson),
  }).strict()).max(COLLAB_LIMITS.members),
  owners: z.array(personIdSchema).max(COLLAB_LIMITS.members),
  transfer: z.object({ from: personIdSchema, to: personIdSchema }).strict().nullable(),
  agents: z.array(z.object({ ref: agentRefSchema, label: words(COLLAB_LIMITS.label), runtime: words(160) }).strict()).max(1024),
  grants: z.array(z.object({
    grantId: tokenSchema, deviceId: deviceIdSchema, grantedBy: personIdSchema, grantee: z.union([z.object({ kind: z.literal('person'), personId: personIdSchema }).strict(), z.object({ kind: z.literal('members') }).strict()]),
    agents: z.union([z.literal('all'), z.array(words(100)).max(COLLAB_LIMITS.agentsPerGrant)]), actions: z.array(z.enum(EXECUTION_ACTIONS)).max(COLLAB_LIMITS.actionsPerGrant),
    scopes: z.array(tokenSchema).max(COLLAB_LIMITS.scopesPerGrant), duration: z.enum(['once', 'session', 'membership']), expiresAt: msSchema.nullable(),
  }).strict()).max(256),
  grantsMore: z.boolean(),
  connection: z.object({ state: words(48), peers: count, direct: count, relayed: count }).strict(),
  storage: z.object({ events: count, lastSeq: seqSchema, blobs: count, blobBytes: count, pendingOutbox: count, readOnly: z.boolean(), dedupFloorSeq: seqSchema.nullable() }).strict(),
  retention: z.object({ policy: retentionPolicySchema, from: z.enum(['project', 'defaults']) }).strict(),
  activeRuns: z.object({ available: z.literal(false), count: z.literal(0), note: words(300) }).strict(),
  standby: z.object({ available: z.literal(false), note: words(300) }).strict(),
  backups: z.array(backupInfoSchema).max(64),
}).strict();
export type AdminView = z.infer<typeof adminViewSchema>;

export const accessViewSchema = z.object({
  scope: z.object({ scopeId: tokenSchema, label: words(COLLAB_LIMITS.label), restricted: z.boolean() }).strict(),
  resource: z.object({ resourceId: tokenSchema, kind: tokenSchema, name: words(COLLAB_LIMITS.name) }).strict().nullable(),
  people: z.array(z.object({ personId: personIdSchema, label: words(COLLAB_LIMITS.label), role: z.enum(ROLES), why: z.enum(['owner', 'listed', 'member']), capabilities: z.array(z.enum(CAPABILITIES)).max(CAPABILITIES.length) }).strict()).max(COLLAB_LIMITS.members),
  /** Devices whose owner lets other members' requests run agents or tools in this scope. */
  devices: z.array(z.object({ deviceId: deviceIdSchema, grantedBy: personIdSchema, actions: z.array(z.enum(EXECUTION_ACTIONS)).max(COLLAB_LIMITS.actionsPerGrant), forWhom: z.union([personIdSchema, z.literal('members')]) }).strict()).max(256),
  basis: z.enum(['host', 'copy']),
}).strict();
export type AccessView = z.infer<typeof accessViewSchema>;

const auditEntry = z.object({ seq: seqSchema, type: words(80), actor: actorView, target: targetView, issuedAt: msSchema, redacted: z.boolean() }).strict();
const ownershipEntry = z.object({ seq: seqSchema, type: z.enum(['project.create', 'ownership.offer', 'ownership.accept', 'ownership.cancel']), from: personIdSchema.nullable(), to: personIdSchema.nullable(), by: personIdSchema, issuedAt: msSchema }).strict();
const retentionReport = z.object({
  at: msSchema,
  removed: z.object({ content: count, untracked: count, transfers: count, documentEpochs: count }).strict(),
  kept: z.object({ referenced: count }).strict(),
  notApplied: z.array(z.object({ field: words(40), reason: words(300) }).strict()).max(12),
}).strict();
const offlineState = z.object({
  supported: words(300),
  /** Commands of this device the host can no longer place: the copy needs a fresh snapshot; the commands are kept as drafts. */
  needsSnapshot: z.boolean(),
  draftsKept: count,
  note: words(400).nullable(),
}).strict();

export const LIFECYCLE_OPS = {
  // reads
  'lifecycle.admin': { body: z.object({ projectId: pid }).strict(), result: answer({ admin: adminViewSchema }) },
  'lifecycle.audit': { body: z.object({ projectId: pid, after: seqSchema.optional(), limit: z.number().int().min(1).max(200).optional() }).strict(), result: answer({ entries: z.array(auditEntry).max(200), next: seqSchema.nullable() }) },
  'lifecycle.access': {
    body: z.object({ projectId: pid, scopeId: tokenSchema.optional(), resourceId: tokenSchema.optional() }).strict().refine((b) => (b.scopeId === undefined) !== (b.resourceId === undefined), 'name a scope or a resource, not both'),
    result: answer({ access: accessViewSchema }),
  },
  'lifecycle.ownership': { body: z.object({ projectId: pid }).strict(), result: answer({ owners: z.array(personIdSchema).max(COLLAB_LIMITS.members), transfer: z.object({ from: personIdSchema, to: personIdSchema }).strict().nullable(), hostDeviceId: deviceIdSchema, history: z.array(ownershipEntry).max(512), historyFrom: z.enum(['log', 'copy']) }) },
  'lifecycle.backup.list': { body: z.object({ projectId: pid }).strict(), result: answer({ backups: z.array(backupInfoSchema).max(64) }) },
  'lifecycle.retention': { body: z.object({ projectId: pid }).strict(), result: answer({ policy: retentionPolicySchema, from: z.enum(['project', 'defaults']), lastRun: retentionReport.nullable(), offline: offlineState }) },
  // this device only
  'lifecycle.session.leave': {
    body: z.object({ projectId: pid }).strict(),
    result: answer({ presence: z.enum(['away', 'not-connected', 'host']), membershipKept: z.literal(true), hosting: z.enum(['this-device', 'another-device']), ownedRuns: count, notes }),
  },
  'lifecycle.copy.remove': {
    body: z.object({ projectId: pid, confirm: pid, keepDrafts: z.boolean(), strand: z.array(deviceIdSchema).max(64).optional() }).strict(),
    result: answer({ removed: z.boolean(), keptDrafts, notes }),
  },
  'lifecycle.backup.create': { body: z.object({ projectId: pid, passphrase: backupPassphraseSchema }).strict(), result: answer({ backup: backupInfoSchema }) },
  'lifecycle.backup.restore': {
    body: z.object({ projectId: pid, incomingId: incomingIdSchema, passphrase: backupPassphraseSchema }).strict(),
    result: answer({ restored: z.object({ projectId: pid, headSeq: seqSchema, headHash: hashSchema.nullable(), events: count, blobs: count, documents: count }).strict(), notes }),
  },
  'lifecycle.export': { body: z.object({ projectId: pid }).strict(), result: answer({ export: exportInfoSchema }) },
  'lifecycle.import': { body: z.object({ projectId: pid, incomingId: incomingIdSchema }).strict(), result: answer({ import: importInfoSchema }) },
  'lifecycle.retention.run': { body: z.object({ projectId: pid }).strict(), result: answer({ report: retentionReport }) },
  // signed commands (the project's truth changes)
  'lifecycle.leave': {
    body: z.object({ projectId: pid, outcome: z.enum(['archive', 'delete']).optional(), keepDrafts: z.boolean(), requestKey: requestKey.optional() }).strict(),
    result: answer({ ...written, left: z.boolean(), stillHosting: z.boolean(), keptDrafts, notes }),
  },
  'lifecycle.hosting.stop': {
    // package 7C: `move` with `to` starts Move hosting to that device (the answer's `moveId`); without `to` it is refused
    body: z.object({ projectId: pid, mode: z.enum(['unavailable', 'archive', 'move']), to: deviceIdSchema.optional(), note: detailSchema.optional(), requestKey: requestKey.optional() }).strict(),
    result: answer({ ...written, mode: z.enum(['unavailable', 'archive', 'move']), stopped: z.boolean(), peersConnected: count, otherMembers: count, notes, moveId: z.string().regex(/^mv_[0-9a-f]{32}$/).optional() }),
  },
  'lifecycle.hosting.resume': { body: z.object({ projectId: pid, requestKey: requestKey.optional() }).strict(), result: answer({ ...written, notes }) },
  'lifecycle.ownership.offer': { body: z.object({ projectId: pid, to: personIdSchema, requestKey: requestKey.optional() }).strict(), result: answer(written) },
  'lifecycle.ownership.accept': { body: z.object({ projectId: pid, requestKey: requestKey.optional() }).strict(), result: answer(written) },
  'lifecycle.ownership.cancel': { body: z.object({ projectId: pid, requestKey: requestKey.optional() }).strict(), result: answer(written) },
  'lifecycle.archive': { body: z.object({ projectId: pid, note: detailSchema.optional(), requestKey: requestKey.optional() }).strict(), result: answer(written) },
  'lifecycle.restore': { body: z.object({ projectId: pid, note: detailSchema.optional(), requestKey: requestKey.optional() }).strict(), result: answer(written) },
  'lifecycle.delete': {
    body: z.object({ projectId: pid, confirmName: labelSchema, retainDays: z.number().int().min(0).max(3650), export: z.boolean(), requestKey: requestKey.optional() }).strict(),
    result: answer({ ...written, exportId: exportIdSchema.nullable(), devicesWithCopies: count, notes }),
  },
  'lifecycle.retention.set': { body: z.object({ projectId: pid, policy: retentionPolicySchema, requestKey: requestKey.optional() }).strict(), result: answer(written) },
} as const;
export type LifecycleOp = keyof typeof LIFECYCLE_OPS;
export const LIFECYCLE_OP_NAMES = Object.keys(LIFECYCLE_OPS) as LifecycleOp[];

const SLOW: ReadonlySet<LifecycleOp> = new Set<LifecycleOp>(['lifecycle.backup.create', 'lifecycle.backup.restore', 'lifecycle.export', 'lifecycle.import', 'lifecycle.delete', 'lifecycle.retention.run', 'lifecycle.copy.remove']);
const READS: ReadonlySet<LifecycleOp> = new Set<LifecycleOp>(['lifecycle.admin', 'lifecycle.audit', 'lifecycle.access', 'lifecycle.ownership', 'lifecycle.backup.list', 'lifecycle.retention']);
/** Backups and exports derive a key and move whole projects: a minute. A read answers from this device: five seconds. */
export const LIFECYCLE_OP_DEADLINE_MS: Readonly<Record<LifecycleOp, number>> = Object.fromEntries(LIFECYCLE_OP_NAMES.map((op) => [op, SLOW.has(op) ? 60_000 : READS.has(op) ? 5_000 : 15_000])) as Record<LifecycleOp, number>;

// ---------------------------------------------------------------- the service's route bodies (the projectId is in the path)

export const LIFECYCLE_BODY_MAX = 16 * 1024;
export const lifecycleRouteBodies = {
  empty: z.object({}).strict(),
  leave: z.object({ outcome: z.enum(['archive', 'delete']).optional(), keepDrafts: z.boolean(), requestKey: requestKey.optional() }).strict(),
  stopHosting: z.object({ mode: z.enum(['unavailable', 'archive', 'move']), to: deviceIdSchema.optional(), note: detailSchema.optional(), requestKey: requestKey.optional() }).strict(),
  keyed: z.object({ requestKey: requestKey.optional() }).strict(),
  offer: z.object({ to: personIdSchema, requestKey: requestKey.optional() }).strict(),
  note: z.object({ note: detailSchema.optional(), requestKey: requestKey.optional() }).strict(),
  remove: z.object({ projectId: pid, keepDrafts: z.boolean(), strand: z.array(deviceIdSchema).max(64).optional() }).strict(),
  delete: z.object({ confirmName: labelSchema, retainDays: z.number().int().min(0).max(3650), export: z.boolean(), requestKey: requestKey.optional() }).strict(),
  backup: z.object({ passphrase: backupPassphraseSchema }).strict(),
  retention: z.object({ policy: retentionPolicySchema, requestKey: requestKey.optional() }).strict(),
};
