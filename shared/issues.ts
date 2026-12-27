import { z } from 'zod/v3';

/**
 * Issues and Releases (2026-11-19; docs/issues/BUILD-RECORD.md, docs/issues/notes/A1.md): the shared records, the input
 * schemas every surface sends through, and the pure derived views every surface shows. The one writer is the domain
 * service (server/issues/service.ts); the page, the remote view, agents, the gateway, imports and the release-record
 * reader all go through it.
 *
 * Six facts stay apart and each has its own record: a task's completion (TeamTask), integration (the team's integration
 * record, consumed here as an observed change), verification (verification records and observed checks, bound to the
 * source they checked), build inclusion (a build's membership, worked out once when the build is taken in), installation
 * (receipts) and observed running state (runtime observations). No status or label folds two together, and every label
 * below is derived from the records and claims no more than they show.
 *
 * Trust comes from the channel, never the payload: the route layer builds the actor, and the service decides the
 * provenance class from the actor's kind. Only a collector actor (minted inside the service process, never from a request,
 * tool or import) produces observed facts.
 */

export const ISSUES_SCHEMA_VERSION = 1;
/** The oldest reader that can read what this version writes (data/issues/schema.json; BUILD-RECORD "Build identity"). */
export const ISSUES_MIN_READER = 1;

export const ISSUE_LIMITS = {
  title: 200, description: 20_000, text: 8000, label: 40, labels: 20, criteria: 20, criterion: 500, releaseNote: 2000,
  technical: 8000, reason: 1000, note: 2000, environment: 120, links: 200, attempts: 50, verifications: 300, changes: 50,
  checks: 20, command: 600, result: 2000, summary: 4000, idempotencyKey: 120, search: 200,
  /** Issues one project keeps (a capture past it is refused, never evicted). */
  issuesPerProject: 20_000,
  page: { default: 50, max: 200 },
  /** Activity events kept per project (the oldest are compacted away past it; the issue records themselves keep their history). */
  activityPerProject: 20_000, activityPage: 200, activityText: 600,
  /** The idempotency ledger: at most this many keys, none older than this many days (docs/issues/notes/A1.md). */
  idempotencyEntries: 5000, idempotencyDays: 30,
  versions: 500, releasesPerProject: 2000, buildsPerProject: 10_000, receiptsPerProject: 20_000,
  /** Observations kept per instance and component (the newest; the older ones are history nobody reads). */
  observationsPerComponent: 50, observedChecks: 5000,
  artifacts: 50, components: 20, ancestry: 500, issueKeysPerCommit: 20, receiptDetail: 2000, outbox: 500,
  /** In-process change events held for a subscriber that reconnects (memory only). */
  changeEvents: 500,
  prefix: { min: 2, max: 8 }, aliases: 20,
} as const;

/** Evidence an issue owns (server/issues/evidence.ts): explicit limits; at capacity an upload is refused, never evicting. */
export const EVIDENCE_LIMITS = {
  fileBytes: 25 * 1024 * 1024,
  perIssueFiles: 40,
  perIssueBytes: 200 * 1024 * 1024,
  totalBytes: 2 * 1024 * 1024 * 1024,
  /** A retained text excerpt (a message, test output, a log). */
  excerptChars: 20_000,
  /** What an agent's brief or a list carries of an excerpt; the rest is fetched on demand. */
  agentExcerptChars: 2000,
  previewChars: 4000,
  nameChars: 120,
} as const;

/** How long a runtime observation counts as current; past it the instance's state is stale (unknown), the last one dated. */
export const RUNTIME_FRESH_MS = 15 * 60_000;

// ---------------------------------------------------------------- vocabulary

export const ISSUE_STATUSES = ['inbox', 'backlog', 'ready', 'in-progress', 'blocked', 'testing', 'closed', 'cancelled'] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];
export const ISSUE_STATUS_LABEL: Record<IssueStatus, string> = { inbox: 'Inbox', backlog: 'Backlog', ready: 'Ready', 'in-progress': 'In progress', blocked: 'Blocked', testing: 'Testing', closed: 'Closed', cancelled: 'Cancelled' };
export const OPEN_STATUSES: readonly IssueStatus[] = ['inbox', 'backlog', 'ready', 'in-progress', 'blocked', 'testing'];
export const isOpenStatus = (s: IssueStatus) => OPEN_STATUSES.includes(s);
export const ISSUE_TYPES = ['bug', 'idea', 'improvement', 'general'] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];
export const ISSUE_PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;
export type IssuePriority = (typeof ISSUE_PRIORITIES)[number];
export const PRIORITY_RANK: Record<IssuePriority, number> = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 };

/**
 * Who acted, and through what. Built by the route layer or the service, never read from a payload. `claimedAuthor`: for an
 * import, the author the imported report names, kept apart from the principal that submitted it (`id`, `label`).
 */
export const ACTOR_KINDS = ['owner', 'agent', 'assistant', 'import', 'collector'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];
export const ACTOR_VIA = ['page', 'remote', 'mcp', 'managed-tool', 'voice', 'import', 'release-controller'] as const;
export type ActorVia = (typeof ACTOR_VIA)[number];
export interface IssueActor {
  kind: ActorKind; id: string; label: string; via: ActorVia;
  claimedAuthor?: { label: string; id?: string };
}

/** Verification provenance (assignment section 4). */
export type ProvenanceClass = 'agent-reported' | 'observed-check' | 'owner-accepted' | 'imported';
export const PROVENANCE_LABEL: Record<ProvenanceClass, string> = { 'agent-reported': 'Agent reported', 'observed-check': 'Observed check', 'owner-accepted': 'Owner accepted', imported: 'Imported report' };
/** Provenance of a fact about builds, installs and running state: only a collector observes. */
export type FactProvenance = 'observed' | 'manual' | 'agent-reported' | 'imported';
export const FACT_PROVENANCE_LABEL: Record<FactProvenance, string> = { observed: 'Observed', manual: 'Recorded manually', 'agent-reported': 'Agent reported', imported: 'Imported' };

/** The class a verification record gets from who recorded it: decided here, from the actor, never from the payload. */
export function verificationClassOf(actor: Pick<IssueActor, 'kind'>): ProvenanceClass {
  switch (actor.kind) {
    case 'collector': return 'observed-check';
    case 'owner': return 'owner-accepted';
    case 'import': return 'imported';
    default: return 'agent-reported';
  }
}
export function factProvenanceOf(actor: Pick<IssueActor, 'kind'>): FactProvenance {
  switch (actor.kind) {
    case 'collector': return 'observed';
    case 'owner': return 'manual';
    case 'import': return 'imported';
    default: return 'agent-reported';
  }
}

// ---------------------------------------------------------------- source identity and changes

const hex = (min: number, max: number) => z.string().regex(new RegExp(`^[a-f0-9]{${min},${max}}$`));
const shortText = (max: number) => z.string().trim().max(max);
const isoTime = z.string().max(40).datetime({ offset: true });
const safeId = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);

/** The exact source or artifact a fix was made on or a check ran against. */
export const sourceIdentitySchema = z.object({
  commit: hex(7, 64).optional(),
  dirty: z.boolean().optional(),
  /** The fingerprint of the exact (possibly dirty) source tree. */
  fingerprint: z.string().regex(/^[A-Za-z0-9:_-]{8,160}$/).optional(),
  buildId: z.string().regex(/^[A-Za-z0-9:_-]{4,160}$/).optional(),
  artifactSha256: hex(64, 64).optional(),
}).strict();
export type SourceIdentity = z.infer<typeof sourceIdentitySchema>;

/**
 * Whether two identities name the same source: at least one strong key both carry agrees (the fingerprint; the commit when
 * both say clean; the build id; the artifact hash) and no key both carry disagrees. Anything less is not the same source.
 */
export function sameSource(a: SourceIdentity | undefined, b: SourceIdentity | undefined): boolean {
  if (!a || !b) return false;
  let agree = false;
  if (a.fingerprint && b.fingerprint) { if (a.fingerprint !== b.fingerprint) return false; agree = true; }
  if (a.commit && b.commit) {
    const short = Math.min(a.commit.length, b.commit.length);
    if (a.commit.slice(0, short) !== b.commit.slice(0, short)) return false;
    if (a.dirty === false && b.dirty === false) agree = true;
  }
  if (a.dirty !== undefined && b.dirty !== undefined && a.dirty !== b.dirty) return false;
  if (a.buildId && b.buildId) { if (a.buildId !== b.buildId) return false; agree = true; }
  if (a.artifactSha256 && b.artifactSha256) { if (a.artifactSha256 !== b.artifactSha256) return false; agree = true; }
  return agree;
}
export function describeSource(s: SourceIdentity | undefined): string {
  if (!s) return 'no source identity';
  const parts = [s.commit ? `commit ${s.commit.slice(0, 10)}${s.dirty ? ' with uncommitted changes' : s.dirty === false ? ' (clean)' : ''}` : '', s.fingerprint ? `fingerprint ${s.fingerprint.slice(0, 16)}` : '', s.buildId ? `build ${s.buildId.slice(0, 16)}` : '', s.artifactSha256 ? `artifact ${s.artifactSha256.slice(0, 12)}` : ''].filter(Boolean);
  return parts.join(', ') || 'no source identity';
}

/**
 * A change an attempt names. `integration` with `observed: true` is written only by the service from the team's own
 * integration record (built from the worktree, never from the agent's report); one sent in a payload is kept with
 * `observed: false`.
 */
export type ChangeRef =
  | { kind: 'commit'; sha: string; summary?: string }
  | { kind: 'integration'; teamId: string; taskId: string; integrationId: string; at: string; files: Array<{ path: string; after: string | null }>; commit?: string; observed: boolean }
  | { kind: 'fingerprint'; fingerprint: string }
  | { kind: 'file'; path: string; summary?: string }
  | { kind: 'manual'; text: string };
export const changeInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('commit'), sha: hex(7, 64), summary: shortText(300).optional() }).strict(),
  z.object({ kind: z.literal('fingerprint'), fingerprint: z.string().regex(/^[A-Za-z0-9:_-]{8,160}$/) }).strict(),
  z.object({ kind: z.literal('file'), path: shortText(400).pipe(z.string().min(1)), summary: shortText(300).optional() }).strict(),
  z.object({ kind: z.literal('manual'), text: shortText(1000).pipe(z.string().min(1)) }).strict(),
  // an integration named in a payload is a claim: kept, never observed
  z.object({ kind: z.literal('integration'), teamId: safeId, taskId: safeId, integrationId: safeId, files: z.array(z.object({ path: shortText(400), after: z.string().max(80).nullable() }).strict()).max(200).default([]), commit: hex(7, 64).optional() }).strict(),
]);

// ---------------------------------------------------------------- records

export interface IssueLink {
  id: string;
  kind: 'task' | 'run' | 'conversation' | 'message' | 'issue' | 'change';
  /** For an issue link: how the other issue relates. */
  relation?: 'duplicate-of' | 'duplicated-by' | 'related' | 'blocks' | 'blocked-by' | 'regression-of' | 'regressed-by';
  /** The attempt this link belongs to, when it was made for one (a task linked to attempt 2). */
  attemptId?: string;
  ref: {
    teamId?: string; taskId?: string; runId?: string; sessionId?: string; roomId?: string; seq?: number;
    /** An observed session's provider and the transcript event a message link points at (G1). */
    provider?: 'claude' | 'codex'; event?: string;
    issueId?: string; projectId?: string; change?: ChangeRef; url?: string;
  };
  /** What was true when it was linked, kept so an archived or deleted target still reads (a task's title, its team). */
  summary: { title: string; status?: string; teamName?: string; number?: number; kind?: string; owner?: string; note?: string };
  addedAt: string; addedBy: IssueActor;
  removedAt?: string; removedBy?: IssueActor;
}

export interface ResolutionAttempt {
  id: string; number: number;
  state: 'open' | 'reported' | 'failed' | 'superseded';
  startedAt: string; startedBy: IssueActor;
  /** Why this attempt started (a reopen's reason), and whether it is a regression of an earlier fix. */
  reason?: string; regression?: boolean; previousAttemptId?: string;
  reportedAt?: string; reportedBy?: IssueActor; provenance?: ProvenanceClass;
  cause?: string; changes: ChangeRef[]; limitations?: string; proposedVerification?: string;
  releaseNote?: string; technical?: string;
  /** The source the fix is on now, and each earlier one (a verification bound to an earlier one is stale). */
  source?: SourceIdentity;
  sourceHistory: Array<{ source: SourceIdentity; at: string; by: IssueActor }>;
  closedAt?: string;
}

export interface VerificationRecord {
  id: string; attemptId: string;
  kind: 'check' | 'acceptance' | 'waiver';
  method: string; scope?: string; result: 'passed' | 'failed';
  provenance: ProvenanceClass; performer: IssueActor; at: string;
  /** The exact source or artifact checked. */
  source?: SourceIdentity;
  command?: string; exitCode?: number; summary?: string; evidenceIds: string[];
  /** An observed check this record came from (collector). */
  checkId?: string;
}

export type EvidenceKind = 'file' | 'screenshot' | 'message-excerpt' | 'test-output' | 'log-excerpt';
export interface EvidenceRecord {
  id: string; kind: EvidenceKind; name: string;
  /** Bytes in the issue's evidence store (content addressed); absent for a text excerpt kept inline. */
  blob?: { sha256: string; bytes: number; type: string; image?: boolean };
  /** A text excerpt, bounded (EVIDENCE_LIMITS.excerptChars). */
  text?: string; truncated?: boolean;
  /** Where it came from: an upload, a conversation's attachment, a message. */
  origin: { kind: 'upload' | 'attachment' | 'message' | 'text'; conversationKind?: 'managed' | 'room' | 'observed'; conversationId?: string; attachmentId?: string; seq?: number; label?: string; provider?: 'claude' | 'codex'; event?: string };
  attemptId?: string;
  addedAt: string; addedBy: IssueActor; provenance: FactProvenance;
  /** Removed: the tombstone keeps who, when and why; the bytes are unavailable. */
  removed?: { at: string; by: IssueActor; reason: string };
}

export interface IssueStatusReason { kind: 'blocked' | 'cancelled' | 'duplicate' | 'reopened' | 'resolved' | 'note'; text: string; at: string; by: IssueActor }

export interface Issue {
  schema: number; id: string; projectId: string; number: number;
  /** The key when it was created, kept for history (the current key is the project's prefix and the number). */
  createdKey: string;
  title: string; description: string; type: IssueType; priority: IssuePriority; labels: string[];
  status: IssueStatus; statusReason?: IssueStatusReason;
  /** Set when closed: resolved (needs verification or the owner's acceptance) or a duplicate of another issue. */
  resolution?: 'resolved' | 'duplicate'; duplicateOf?: string;
  affected?: { buildId?: string; buildLabel?: string; environment?: string; instanceId?: string };
  targetVersionId?: string;
  details: { expected?: string; actual?: string; repro?: string; acceptance: string[] };
  /** User-facing release-note text, separate from the technical resolution. */
  releaseNote?: string; technicalResolution?: string;
  createdBy: IssueActor;
  source: { channel: ActorVia; conversation?: { kind: 'managed' | 'room' | 'observed'; id: string; seq?: number; provider?: 'claude' | 'codex'; event?: string }; note?: string };
  createdAt: string; updatedAt: string; revision: number;
  links: IssueLink[]; attempts: ResolutionAttempt[]; currentAttemptId?: string;
  verifications: VerificationRecord[]; evidence: EvidenceRecord[];
  /** Status history (bounded by ISSUE_LIMITS.links): every transition with its reason. */
  history: Array<{ from: IssueStatus; to: IssueStatus; at: string; by: IssueActor; reason?: string }>;
  archived?: { at: string; by: IssueActor; reason: string };
  /** Where an issue imported from a file came from (2026-11-20, additive; shared/issue-import.ts). Set only by an import. */
  origin?: IssueOrigin;
}

/**
 * An imported issue's origin (2026-11-20; shared/issue-import.ts): the file's own id for the item (`ref`), the author the
 * file names (a claim, kept apart from `createdBy`, who submitted it), where the item says it came from, the file's name.
 * `via` (2026-11-20, additive): 'drop-folder' when the issues drop folder filed it (server/issues/drop-folder.ts), unset
 * when the owner imported the file himself.
 */
export interface IssueOrigin { kind: 'import-file'; ref: string; author?: string; source?: string; file?: string; via?: 'drop-folder'; importedAt: string }

/** One project's issue settings: its key prefix and the aliases older keys still resolve through. */
export interface IssueProjectMeta {
  projectId: string; prefix: string; aliases: string[]; nextNumber: number; nextBuildNumber: number;
  archived?: { at: string; by: IssueActor; reason: string };
  revision: number; createdAt: string; updatedAt: string;
}

export interface PlannedVersion {
  id: string; projectId: string; label: string; notesDraft: string;
  state: 'planning' | 'frozen' | 'released' | 'abandoned';
  createdAt: string; updatedAt: string; createdBy: IssueActor; revision: number;
}

export type MembershipBasis = 'integration' | 'commit' | 'source-fingerprint' | 'manual';
export type MembershipCertainty = 'confirmed' | 'candidate' | 'uncertain' | 'manual' | 'excluded';
export const CERTAINTY_LABEL: Record<MembershipCertainty, string> = { confirmed: 'Confirmed', candidate: 'Candidate', uncertain: 'Uncertain', manual: 'Asserted manually', excluded: 'Excluded' };
export interface BuildMembership {
  issueId: string; issueKey: string; attemptId: string; attemptNumber: number;
  change?: ChangeRef; basis: MembershipBasis; certainty: MembershipCertainty; why: string;
  /** Carried from the previous build (its change is still in the ancestry, not reverted). */
  carriedFrom?: string;
}
export interface MembershipCorrection {
  id: string; issueId: string; attemptId: string; certainty: Exclude<MembershipCertainty, 'confirmed' | 'candidate'>;
  basis: MembershipBasis; note: string; by: IssueActor; at: string;
}
export interface BuildRecord {
  schema: number; id: string; buildId: string; projectId: string; number: number; label: string;
  builtAt: string; recordedAt: string; provenance: FactProvenance; recordedBy: IssueActor;
  repository?: string;
  source: { commit?: string; dirty?: boolean; fingerprint?: string };
  components: Array<{ name: string; identity?: string; verified?: boolean }>;
  artifacts: Array<{ name: string; sha256: string; bytes: number }>;
  ancestry: Array<{ sha: string; reverts?: string[]; issueKeys: string[] }>;
  previousBuildCommit?: string;
  /** Membership as worked out when the build was taken in: never worked out again. */
  membership: BuildMembership[];
  /** Attributable reconciliation, appended. */
  corrections: MembershipCorrection[];
  /** Verification that applied to each included attempt when the build was taken in (a snapshot). */
  verification: Array<{ issueId: string; attemptId: string; state: VerificationState; provenance?: ProvenanceClass }>;
  versionId?: string;
}

export interface ReleaseRecord {
  id: string; projectId: string; label: string; channel: string; versionId?: string; buildIds: string[];
  notes: { draft: string; draftRevision: number; finalized?: { text: string; revision: number; at: string; by: IssueActor; builds: Array<{ buildId: string; label: string }> } };
  events: Array<{ id: string; kind: 'distributed' | 'published' | 'withdrawn' | 'note'; at: string; by: IssueActor; provenance: FactProvenance; target?: string; note?: string }>;
  state: 'draft' | 'finalized';
  createdAt: string; updatedAt: string; createdBy: IssueActor; revision: number;
}

export const RECEIPT_STAGES = ['artifact-produced', 'install-delivered', 'restart-attempted', 'health-observed', 'identity-confirmed', 'failed', 'rolled-back'] as const;
export type ReceiptStage = (typeof RECEIPT_STAGES)[number];
export interface InstallReceipt {
  receiptId: string; projectId: string; attemptId: string; stage: ReceiptStage;
  instance: { id: string; label: string }; environment?: string; expectedBuildId: string;
  observed?: { buildId: string | null; stamp?: string; bootId?: string; legacy?: boolean };
  at: string; detail?: string; recordedAt: string; provenance: FactProvenance; recordedBy: IssueActor;
}
/**
 * What an attempt was (package G, 2026-11-20): an install, a rollback by hand, or a restore by hand. Read from the release
 * controller's own words: the wiring starts every observed receipt's detail with the controller's `via` (install,
 * install-restart, rollback or restore; server/issues/wiring.ts receiptFactOf). It matters for the words: a rollback or a
 * restore by hand names the build it PUT BACK as its expected build, where an install names the build it brought in, so
 * "install of B1, rolled back" said of a rollback to B1 was the opposite of what happened. A manually recorded receipt is
 * an install (its detail is a person's). The rollback phase of an install --restart is part of that install.
 */
export type AttemptKind = 'install' | 'rollback' | 'restore';
export function attemptKindOf(receipts: ReadonlyArray<Pick<InstallReceipt, 'provenance' | 'detail' | 'at'>>): AttemptKind {
  const first = [...receipts].filter((r) => r.provenance === 'observed').sort((a, b) => a.at.localeCompare(b.at))[0];
  const via = first?.detail?.split(';')[0]?.trim();
  return via === 'rollback' ? 'rollback' : via === 'restore' ? 'restore' : 'install';
}
/** A rollback the controller refused with nothing changed (its data compatibility check): one failed receipt that says so. */
export function refusedRollback(receipts: ReadonlyArray<Pick<InstallReceipt, 'provenance' | 'detail' | 'at' | 'stage'>>): boolean {
  return attemptKindOf(receipts) === 'rollback' && receipts.length === 1 && receipts[0]!.stage === 'failed' && /refused before anything changed/.test(receipts[0]!.detail ?? '');
}
export const RUNTIME_COMPONENTS = ['service', 'page', 'shell', 'gateway'] as const;
export type RuntimeComponent = (typeof RUNTIME_COMPONENTS)[number];
export interface RuntimeObservation {
  observationId: string; projectId: string; instanceId: string; instanceLabel?: string; component: RuntimeComponent;
  identity: { buildId?: string; stamp?: string; verified: boolean; legacy?: boolean };
  bootId?: string; source: 'self' | 'installer' | 'manual'; at: string;
  recordedAt: string; provenance: FactProvenance; recordedBy: IssueActor;
  /** When this same identity was first observed, kept when a collector refreshes the observation (`at` is the newest; A3). */
  firstAt?: string;
}
export interface ObservedCheck {
  checkId: string; command: string; exitCode: number; result: 'passed' | 'failed'; startedAt: string; endedAt: string;
  source: SourceIdentity; summary?: string; collector: string; projectId?: string; recordedAt: string;
}

export interface ActivityEvent {
  id: string; at: string; projectId: string; actor: IssueActor; op: string;
  refs: { issueId?: string; key?: string; attemptId?: string; verificationId?: string; evidenceId?: string; buildId?: string; releaseId?: string; versionId?: string; receiptId?: string; observationId?: string; taskId?: string; teamId?: string; linkId?: string };
  text: string;
}

/** What the service tells subscribers (the page's stream, later the gateway's events and notifications): no content. */
export interface IssueChangeEvent {
  seq: number; id: string; at: string; projectId: string;
  kind: 'issue' | 'evidence' | 'version' | 'build' | 'release' | 'runtime' | 'project';
  op: string; refs: { issueId?: string; buildId?: string; releaseId?: string; versionId?: string; instanceId?: string };
  /** Who made it, by kind and id only (package D): never shown, used so a subscriber's own change never wakes it. */
  actor?: { kind: ActorKind; id: string };
}

/** The reciprocal reference a team task carries (shared/teams.ts TeamTask.issues): the issue's stable id is the link. */
export interface TaskIssueRef { issueId: string; projectId: string; key: string; at: string }

// ---------------------------------------------------------------- restricted ingestion inputs (collector only)

/** A build as the release controller recorded it (A2's manifest maps onto this in the wiring step). */
export const buildFactSchema = z.object({
  buildId: z.string().regex(/^[A-Za-z0-9:_-]{8,160}$/),
  builtAt: isoTime,
  projectId: safeId,
  repository: shortText(300).optional(),
  source: z.object({ commit: hex(7, 64).optional(), dirty: z.boolean().optional(), fingerprint: z.string().regex(/^[A-Za-z0-9:_-]{8,160}$/).optional() }).strict(),
  components: z.array(z.object({ name: shortText(60), identity: shortText(200).optional(), verified: z.boolean().optional() }).strict()).max(ISSUE_LIMITS.components).default([]),
  artifacts: z.array(z.object({ name: shortText(200), sha256: hex(64, 64), bytes: z.number().int().min(0) }).strict()).max(ISSUE_LIMITS.artifacts).default([]),
  ancestry: z.array(z.object({ sha: hex(7, 64), reverts: z.array(hex(7, 64)).max(20).optional(), issueKeys: z.array(z.string().max(40)).max(ISSUE_LIMITS.issueKeysPerCommit).default([]) }).strict()).max(ISSUE_LIMITS.ancestry).default([]),
  previousBuildCommit: hex(7, 64).optional(),
  /** Optional: the blob id of each source file in the frozen tree, so an integration's files can be checked exactly. */
  sourceBlobs: z.record(z.string().max(400), z.string().max(80)).optional(),
  /** Optional (A3): for a text file, the content id of its CRLF form (shared/build-identity.ts buildSourcesSchema `eol`):
   * what an integration into a checkout that converts line endings wrote, once git stores the file with LF. */
  sourceBlobsEol: z.record(z.string().max(400), z.string().max(80)).optional(),
}).strict();
export type BuildFact = z.infer<typeof buildFactSchema>;

export const receiptFactSchema = z.object({
  receiptId: z.string().regex(/^[A-Za-z0-9:_-]{6,160}$/),
  projectId: safeId,
  attemptId: z.string().regex(/^[A-Za-z0-9:_-]{4,160}$/),
  stage: z.enum(RECEIPT_STAGES),
  instance: z.object({ id: safeId, label: shortText(120) }).strict(),
  environment: shortText(ISSUE_LIMITS.environment).optional(),
  expectedBuildId: z.string().regex(/^[A-Za-z0-9:_-]{4,160}$/),
  observed: z.object({ buildId: z.string().regex(/^[A-Za-z0-9:_-]{4,160}$/).nullable(), stamp: shortText(160).optional(), bootId: shortText(160).optional(), legacy: z.boolean().optional() }).strict().optional(),
  at: isoTime,
  detail: z.string().max(ISSUE_LIMITS.receiptDetail).optional(),
}).strict();
export type ReceiptFact = z.infer<typeof receiptFactSchema>;

export const observationFactSchema = z.object({
  observationId: z.string().regex(/^[A-Za-z0-9:_-]{6,160}$/),
  projectId: safeId,
  instanceId: safeId,
  instanceLabel: shortText(120).optional(),
  component: z.enum(RUNTIME_COMPONENTS),
  identity: z.object({ buildId: z.string().regex(/^[A-Za-z0-9:_-]{4,160}$/).optional(), stamp: shortText(160).optional(), verified: z.boolean(), legacy: z.boolean().optional() }).strict(),
  bootId: shortText(160).optional(),
  source: z.enum(['self', 'installer', 'manual']),
  at: isoTime,
}).strict();
export type ObservationFact = z.infer<typeof observationFactSchema>;

export const observedCheckFactSchema = z.object({
  checkId: z.string().regex(/^[A-Za-z0-9:_-]{6,160}$/),
  command: shortText(ISSUE_LIMITS.command).pipe(z.string().min(1)),
  exitCode: z.number().int(),
  result: z.enum(['passed', 'failed']),
  startedAt: isoTime, endedAt: isoTime,
  source: sourceIdentitySchema,
  summary: z.string().max(ISSUE_LIMITS.summary).optional(),
  collector: shortText(120).pipe(z.string().min(1)),
  projectId: safeId.optional(),
}).strict();
export type ObservedCheckFact = z.infer<typeof observedCheckFactSchema>;

// ---------------------------------------------------------------- inputs (every surface)

const title = z.string().trim().min(1, 'Give the issue a title.').max(ISSUE_LIMITS.title);
const labels = z.array(z.string().trim().min(1).max(ISSUE_LIMITS.label)).max(ISSUE_LIMITS.labels);
const criteria = z.array(z.string().trim().min(1).max(ISSUE_LIMITS.criterion)).max(ISSUE_LIMITS.criteria);
const idempotencyKey = z.string().regex(/^[A-Za-z0-9:_.-]{8,120}$/, 'An idempotency key is 8 to 120 letters, digits or :_.-');
const revision = z.number().int().min(1);
const text = (max: number) => z.string().max(max);
const affected = z.object({ buildId: shortText(160).optional(), buildLabel: shortText(40).optional(), environment: shortText(ISSUE_LIMITS.environment).optional(), instanceId: safeId.optional() }).strict();

/** Quick capture: only a title and a resolved project are required. */
/**
 * Where a captured issue or a message excerpt came from (G1, 2026-11-20, additive): a managed conversation or a shared room
 * by its 32-hex id and message number, or a session the app only observes (a Claude or Codex transcript it reads, never
 * runs) by its provider, session id and the transcript event's id. The retained excerpt stays the evidence; the reference
 * only says where it was taken from.
 */
const OBSERVED_SESSION = /^[A-Za-z0-9_-]{8,128}$/, OBSERVED_EVENT = /^[A-Za-z0-9:._-]{1,80}$/, HEX32 = /^[a-f0-9]{32}$/;
const refRule = (kind: string, id: string, extra: { provider?: unknown; event?: unknown; seq?: unknown }, ctx: z.RefinementCtx) => {
  if (kind === 'observed') {
    if (!OBSERVED_SESSION.test(id)) ctx.addIssue({ code: 'custom', message: 'Not an observed session id.', path: ['id'] });
    if (!extra.provider) ctx.addIssue({ code: 'custom', message: 'An observed session names its provider.', path: ['provider'] });
    if (extra.seq !== undefined) ctx.addIssue({ code: 'custom', message: 'An observed session\'s message is named by its event, not a number.', path: ['seq'] });
  } else {
    if (!HEX32.test(id)) ctx.addIssue({ code: 'custom', message: 'Not a conversation id.', path: ['id'] });
    if (extra.provider !== undefined || extra.event !== undefined) ctx.addIssue({ code: 'custom', message: 'Only an observed session takes a provider and an event.', path: ['provider'] });
  }
};
export const conversationRefSchema = z.object({ kind: z.enum(['managed', 'room', 'observed']), id: z.string().max(128), seq: z.number().int().min(0).optional(), provider: z.enum(['claude', 'codex']).optional(), event: z.string().regex(OBSERVED_EVENT).optional() }).strict()
  .superRefine((v, ctx) => refRule(v.kind, v.id, v, ctx));
export const messageRefSchema = z.object({ conversationKind: z.enum(['managed', 'room', 'observed']), id: z.string().max(128), seq: z.number().int().min(0).optional(), provider: z.enum(['claude', 'codex']).optional(), event: z.string().regex(OBSERVED_EVENT).optional(), label: shortText(200).optional() }).strict()
  .superRefine((v, ctx) => refRule(v.conversationKind, v.id, v, ctx));
export const issueCreateSchema = z.object({
  idempotencyKey,
  projectId: safeId,
  title,
  description: text(ISSUE_LIMITS.description).default(''),
  type: z.enum(ISSUE_TYPES).default('general'),
  priority: z.enum(ISSUE_PRIORITIES).default('none'),
  labels: labels.default([]),
  status: z.enum(['inbox', 'backlog', 'ready']).default('inbox'),
  affected: affected.optional(),
  targetVersionId: safeId.optional(),
  expected: text(ISSUE_LIMITS.text).optional(), actual: text(ISSUE_LIMITS.text).optional(), repro: text(ISSUE_LIMITS.text).optional(),
  acceptance: criteria.default([]),
  releaseNote: text(ISSUE_LIMITS.releaseNote).optional(),
  conversation: conversationRefSchema.optional(),
}).strict();
export type IssueCreateInput = z.infer<typeof issueCreateSchema>;

export const issueUpdateSchema = z.object({
  expectedRevision: revision,
  title: title.optional(),
  description: text(ISSUE_LIMITS.description).optional(),
  type: z.enum(ISSUE_TYPES).optional(),
  priority: z.enum(ISSUE_PRIORITIES).optional(),
  labels: labels.optional(),
  affected: affected.nullable().optional(),
  targetVersionId: safeId.nullable().optional(),
  expected: text(ISSUE_LIMITS.text).nullable().optional(), actual: text(ISSUE_LIMITS.text).nullable().optional(), repro: text(ISSUE_LIMITS.text).nullable().optional(),
  acceptance: criteria.optional(),
  releaseNote: text(ISSUE_LIMITS.releaseNote).nullable().optional(),
  technicalResolution: text(ISSUE_LIMITS.technical).nullable().optional(),
}).strict();
export type IssueUpdateInput = z.infer<typeof issueUpdateSchema>;

export const issueTransitionSchema = z.object({
  expectedRevision: revision,
  to: z.enum(ISSUE_STATUSES),
  reason: z.string().trim().max(ISSUE_LIMITS.reason).optional(),
  resolution: z.enum(['resolved', 'duplicate']).optional(),
  duplicateOf: safeId.optional(),
  /** The owner's acceptance or waiver in the same step as closing (refused for anyone but the owner). */
  accept: z.object({ kind: z.enum(['acceptance', 'waiver']), scope: z.string().trim().min(1).max(ISSUE_LIMITS.note), note: z.string().max(ISSUE_LIMITS.note).optional() }).strict().optional(),
  /** Reopening: whether this is a regression of the earlier fix. */
  regression: z.boolean().optional(),
}).strict();
export type IssueTransitionInput = z.infer<typeof issueTransitionSchema>;

export const issueLinkSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('task'), expectedRevision: revision, teamId: safeId, taskId: safeId, attemptId: safeId.optional() }).strict(),
  z.object({ kind: z.literal('issue'), expectedRevision: revision, issueId: safeId, projectId: safeId.optional(), relation: z.enum(['related', 'blocks', 'blocked-by', 'regression-of']) }).strict(),
  z.object({ kind: z.literal('conversation'), expectedRevision: revision, conversationKind: z.enum(['managed', 'room']), id: z.string().regex(/^[a-f0-9]{32}$/), title: shortText(200).optional() }).strict(),
  z.object({ kind: z.literal('message'), expectedRevision: revision, conversationKind: z.enum(['managed', 'room']), id: z.string().regex(/^[a-f0-9]{32}$/), seq: z.number().int().min(0), title: shortText(200).optional() }).strict(),
  z.object({ kind: z.literal('run'), expectedRevision: revision, teamId: safeId, runId: safeId, title: shortText(200).optional() }).strict(),
  z.object({ kind: z.literal('change'), expectedRevision: revision, change: changeInputSchema, attemptId: safeId.optional() }).strict(),
]);
export type IssueLinkInput = z.infer<typeof issueLinkSchema>;

export const attemptStartSchema = z.object({ expectedRevision: revision, reason: z.string().trim().min(1).max(ISSUE_LIMITS.reason) }).strict();

/** A fix report: an agent may move an issue to Testing with one; it never verifies, builds or installs anything. */
export const fixReportSchema = z.object({
  expectedRevision: revision,
  idempotencyKey,
  attemptId: safeId.optional(),
  cause: text(ISSUE_LIMITS.technical).optional(),
  changes: z.array(changeInputSchema).max(ISSUE_LIMITS.changes).default([]),
  limitations: text(ISSUE_LIMITS.text).optional(),
  source: sourceIdentitySchema.optional(),
  checks: z.array(z.object({ command: z.string().trim().min(1).max(ISSUE_LIMITS.command), result: z.string().trim().min(1).max(ISSUE_LIMITS.result), passed: z.boolean() }).strict()).max(ISSUE_LIMITS.checks).default([]),
  proposedVerification: text(ISSUE_LIMITS.text).optional(),
  releaseNote: text(ISSUE_LIMITS.releaseNote).optional(),
  technical: text(ISSUE_LIMITS.technical).optional(),
  taskIds: z.array(z.object({ teamId: safeId, taskId: safeId }).strict()).max(20).default([]),
}).strict();
export type FixReportInput = z.infer<typeof fixReportSchema>;

export const attemptSourceSchema = z.object({ expectedRevision: revision, source: sourceIdentitySchema }).strict();

export const verificationInputSchema = z.object({
  expectedRevision: revision,
  idempotencyKey,
  attemptId: safeId.optional(),
  kind: z.enum(['check', 'acceptance', 'waiver']).default('check'),
  method: z.string().trim().min(1).max(ISSUE_LIMITS.command),
  scope: z.string().trim().max(ISSUE_LIMITS.note).optional(),
  result: z.enum(['passed', 'failed']),
  source: sourceIdentitySchema.optional(),
  command: z.string().max(ISSUE_LIMITS.command).optional(),
  exitCode: z.number().int().optional(),
  summary: z.string().max(ISSUE_LIMITS.summary).optional(),
  evidenceIds: z.array(safeId).max(20).default([]),
}).strict();
export type VerificationInput = z.infer<typeof verificationInputSchema>;

export const evidenceTextSchema = z.object({
  idempotencyKey,
  kind: z.enum(['message-excerpt', 'test-output', 'log-excerpt']),
  name: z.string().trim().min(1).max(EVIDENCE_LIMITS.nameChars),
  text: z.string().min(1).max(EVIDENCE_LIMITS.excerptChars * 4),
  attemptId: safeId.optional(),
  message: messageRefSchema.optional(),
}).strict();
export const evidenceAttachmentSchema = z.object({
  idempotencyKey,
  conversationKind: z.enum(['managed', 'room']),
  conversationId: z.string().regex(/^[a-f0-9]{32}$/),
  attachmentId: z.string().regex(/^a[a-f0-9]{16}$/),
  attemptId: safeId.optional(),
}).strict();
export const evidenceRemoveSchema = z.object({ reason: z.string().trim().min(1).max(ISSUE_LIMITS.reason) }).strict();

export const versionCreateSchema = z.object({ idempotencyKey, label: z.string().trim().min(1).max(60), notesDraft: text(20_000).default(''), state: z.enum(['planning', 'frozen']).default('planning') }).strict();
export const versionUpdateSchema = z.object({ expectedRevision: revision, label: z.string().trim().min(1).max(60).optional(), notesDraft: text(20_000).optional(), state: z.enum(['planning', 'frozen', 'released', 'abandoned']).optional() }).strict();
export const versionMoveSchema = z.object({ to: safeId }).strict();

/** Manual or structured recording for any registered project (the generic adapter boundary; labelled by provenance). */
export const manualBuildSchema = buildFactSchema.omit({ projectId: true }).extend({
  idempotencyKey,
  /** Issues the person recording asserts are in this build: labelled manual. */
  issues: z.array(z.object({ issueId: safeId, attemptId: safeId.optional(), note: z.string().max(ISSUE_LIMITS.note).optional() }).strict()).max(200).default([]),
  versionId: safeId.optional(),
}).strict();
export const manualReceiptSchema = receiptFactSchema.omit({ projectId: true }).extend({ idempotencyKey }).strict();
export const manualObservationSchema = observationFactSchema.omit({ projectId: true }).extend({ idempotencyKey }).strict();
export const membershipCorrectionSchema = z.object({
  issueId: safeId, attemptId: safeId.optional(),
  /** confirmed is asked as an assertion and kept as manual: only a collector's evidence confirms. */
  certainty: z.enum(['confirmed', 'manual', 'uncertain', 'excluded']),
  note: z.string().trim().min(1).max(ISSUE_LIMITS.note),
}).strict();

export const releaseCreateSchema = z.object({ idempotencyKey, label: z.string().trim().min(1).max(60), channel: z.string().trim().min(1).max(60), versionId: safeId.optional(), buildIds: z.array(safeId).max(50).default([]), notesDraft: text(40_000).default('') }).strict();
export const releaseUpdateSchema = z.object({ expectedRevision: revision, label: z.string().trim().min(1).max(60).optional(), channel: z.string().trim().min(1).max(60).optional(), buildIds: z.array(safeId).max(50).optional(), notesDraft: text(40_000).optional() }).strict();
export const releaseFinalizeSchema = z.object({ expectedRevision: revision }).strict();
/** A change that names only the revision it was based on (removing a link). */
export const expectedRevisionSchema = z.object({ expectedRevision: revision }).strict();
export const releaseEventSchema = z.object({ idempotencyKey, kind: z.enum(['distributed', 'published', 'withdrawn', 'note']), target: shortText(200).optional(), note: z.string().max(ISSUE_LIMITS.note).optional() }).strict();

export const projectSettingsSchema = z.object({ expectedRevision: revision, prefix: z.string().trim().regex(/^[A-Z][A-Z0-9]{1,7}$/, 'A prefix is 2 to 8 capital letters or digits, starting with a letter.') }).strict();
export const projectArchiveSchema = z.object({ reason: z.string().trim().min(1).max(ISSUE_LIMITS.reason) }).strict();

export const workPreviewSchema = z.object({ teamId: safeId, kind: z.enum(['implement', 'review', 'verify', 'general']).default('implement'), title: z.string().trim().max(200).optional(), evidenceIds: z.array(safeId).max(20).default([]) }).strict();
export const workCreateSchema = workPreviewSchema.extend({ idempotencyKey, expectedRevision: revision }).strict();
export type WorkPreviewInput = z.infer<typeof workPreviewSchema>;

/** List filters (GET /api/issues). */
export interface IssueQuery {
  projectId?: string; status?: IssueStatus[]; type?: IssueType[]; priority?: IssuePriority[]; targetVersionId?: string;
  teamId?: string; owner?: string; text?: string; includeArchived?: boolean;
  sort?: 'updated' | 'created' | 'priority' | 'number'; cursor?: string; limit?: number;
}

// ---------------------------------------------------------------- views

/** A linked task as an issue shows it: live from the team when it still exists, else the summary kept when it was linked. */
export interface IssueTaskView {
  linkId: string; teamId: string; taskId: string; attemptId?: string; teamName: string; number?: number; title: string;
  status?: string; kind?: string; owner?: string; integrations: number;
  /** The team or task no longer exists: what is shown is the summary kept at link time. */
  gone: boolean; teamArchived: boolean;
}
export interface IssueDetail {
  issue: Issue; key: string; aliases: string[]; projectName: string; registered: boolean;
  verification: VerificationView; availability: AvailabilityView; labels: string[]; tasks: IssueTaskView[];
  targetVersion?: { id: string; label: string };
}
export interface IssueProjectSummary {
  projectId: string; name: string; registered: boolean; archived: boolean; prefix: string; aliases: string[]; revision: number;
  counts: { total: number; open: number };
}
/**
 * The count cards (2026-11-20; docs/ISSUES-RELEASES.md "The count cards"): one project's figures, worked out from its index
 * alone (never an issue file). Archived issues are left out. "Open" is every status but closed and cancelled
 * (OPEN_STATUSES). byStatus counts every status; byType and byPriority count open issues only. `facts` are the few
 * figures the cards' second lines say that the index can give truthfully: urgent bugs, urgent issues in progress, high
 * issues not started (in the Inbox, Backlog or Ready), and when the oldest open bug was filed.
 */
export interface IssueTally {
  total: number; open: number;
  byStatus: Record<IssueStatus, number>; byType: Record<IssueType, number>; byPriority: Record<IssuePriority, number>;
  facts: { urgentBugs: number; urgentInProgress: number; highNotStarted: number; oldestOpenBugAt?: string };
}
export interface IssueProjectCounts extends IssueTally { projectId: string; name: string; prefix: string; archived: boolean }
/** GET /api/issues/counts: each registered project with issue data (or the one asked for), their sum, and when it was worked out. */
export interface IssueCounts { projects: IssueProjectCounts[]; totals: IssueTally; at: string }
/** The statuses "not started" means in the cards' second lines. */
export const NOT_STARTED_STATUSES: readonly IssueStatus[] = ['inbox', 'backlog', 'ready'];
export function emptyTally(): IssueTally {
  const zero = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  return { total: 0, open: 0, byStatus: zero(ISSUE_STATUSES), byType: zero(ISSUE_TYPES), byPriority: zero(ISSUE_PRIORITIES), facts: { urgentBugs: 0, urgentInProgress: 0, highNotStarted: 0 } };
}
/** Adds one tally into another (the totals across projects). */
export function addTally(into: IssueTally, t: IssueTally): IssueTally {
  into.total += t.total; into.open += t.open;
  for (const k of ISSUE_STATUSES) into.byStatus[k] += t.byStatus[k];
  for (const k of ISSUE_TYPES) into.byType[k] += t.byType[k];
  for (const k of ISSUE_PRIORITIES) into.byPriority[k] += t.byPriority[k];
  into.facts.urgentBugs += t.facts.urgentBugs; into.facts.urgentInProgress += t.facts.urgentInProgress; into.facts.highNotStarted += t.facts.highNotStarted;
  const old = [into.facts.oldestOpenBugAt, t.facts.oldestOpenBugAt].filter((s): s is string => !!s).sort()[0];
  if (old) into.facts.oldestOpenBugAt = old;
  return into;
}
export interface WorkPreview {
  team: { id: string; name: string; projectId?: string; running: boolean };
  kind: 'implement' | 'review' | 'verify' | 'general'; title: string; brief: string; acceptance: string[];
  evidence: Array<Pick<EvidenceRecord, 'id' | 'name' | 'kind'>>; existing: IssueTaskView[];
  /** Created paused (a Team Run is running on that team): nothing picks it up until you resume it. */
  paused: boolean; warnings: string[];
}
/** labels (G1): the label of each recorded build the view names, so a reader holding only a page of builds can name them. */
export interface RuntimeView { instances: InstanceState[]; receipts: InstallReceipt[]; observations: RuntimeObservation[]; labels?: Record<string, string> }
/** A page of a newest-first list (G1): the whole count, and the cursor of the next page while there is one. */
export interface RecordsPage { total: number; nextCursor?: string }
/** How many records one page of each long list holds by default and at most (assignment sections 7 and 9: bounded reads). */
export const RECORDS_PAGE = { builds: { default: 50, max: 200 }, receipts: { default: 50, max: 200 }, observations: { default: 50, max: 200 } } as const;
export interface VersionView {
  version: PlannedVersion; planned: IssueListItem[];
  built: Array<{ buildId: string; label: string; builtAt: string; membership: Array<BuildMembership & { corrected?: MembershipCorrection }> }>;
  releases: Array<Pick<ReleaseRecord, 'id' | 'label' | 'channel' | 'state'>>;
}

export interface IssueListItem {
  id: string; projectId: string; projectName: string; key: string; number: number; title: string; type: IssueType; priority: IssuePriority;
  labels: string[]; status: IssueStatus; targetVersionId?: string; teamIds: string[]; owners: string[]; archived: boolean;
  createdAt: string; updatedAt: string; revision: number; attempt?: ResolutionAttempt['state']; evidence: number;
}
export interface IssueListPage { items: IssueListItem[]; total: number; counts: { byStatus: Partial<Record<IssueStatus, number>>; byType: Partial<Record<IssueType, number>>; byProject: Record<string, number> }; nextCursor?: string }

export type VerificationState = 'passed' | 'failed' | 'stale' | 'unverified';
export interface VerificationView {
  state: VerificationState;
  /** The class of the passing evidence that decides it (the strongest since the latest failure). */
  provenance?: ProvenanceClass;
  waived: boolean; ownerAccepted: boolean;
  attemptId?: string;
  applicable: VerificationRecord[]; stale: VerificationRecord[]; failed: VerificationRecord[];
  label: string;
}

const RANK: Record<ProvenanceClass, number> = { 'observed-check': 4, 'owner-accepted': 3, 'agent-reported': 2, imported: 1 };
/** An observed check as a verification record, bound to the attempt it applies to. */
export function checkAsVerification(check: ObservedCheck, attemptId: string): VerificationRecord {
  return { id: check.checkId, attemptId, kind: 'check', method: check.command, result: check.result, provenance: 'observed-check', performer: { kind: 'collector', id: check.collector, label: check.collector, via: 'release-controller' }, at: check.endedAt, source: check.source, command: check.command, exitCode: check.exitCode, ...(check.summary ? { summary: check.summary } : {}), evidenceIds: [], checkId: check.checkId };
}

/** The current attempt: the one the issue names, else the newest that is not superseded. */
export function currentAttempt(issue: Pick<Issue, 'attempts' | 'currentAttemptId'>): ResolutionAttempt | undefined {
  return issue.attempts.find((a) => a.id === issue.currentAttemptId) ?? [...issue.attempts].reverse().find((a) => a.state !== 'superseded');
}

/**
 * Verification for the current attempt, from its records and the observed checks: a record applies when it was made for
 * that attempt and its source is the attempt's source now (or names none while the attempt names none); one bound to an
 * earlier source of the attempt is stale and kept with its own identity. A failure newer than the newest pass decides
 * "failed", and stays listed even after a pass or an owner's acceptance; an acceptance never turns a failed check into a
 * passed one (`ownerAccepted` says it separately).
 */
export function deriveVerification(issue: Pick<Issue, 'attempts' | 'currentAttemptId' | 'verifications'>, checks: readonly ObservedCheck[] = []): VerificationView {
  const attempt = currentAttempt(issue);
  const empty: VerificationView = { state: 'unverified', waived: false, ownerAccepted: false, applicable: [], stale: [], failed: [], label: 'Unverified' };
  if (!attempt) return empty;
  const earlier = attempt.sourceHistory.map((h) => h.source);
  const records = [...issue.verifications.filter((v) => v.attemptId === attempt.id)];
  const copied = new Set(records.map((v) => v.checkId).filter(Boolean));
  for (const c of checks) {
    if (copied.has(c.checkId)) continue;
    if (attempt.source && sameSource(c.source, attempt.source)) records.push(checkAsVerification(c, attempt.id));
    else if (earlier.some((s) => sameSource(c.source, s))) records.push(checkAsVerification(c, attempt.id));
  }
  // a record applies to the source the attempt names now; the service stamps each claim with that source when it names none
  const applies = (v: VerificationRecord) => (attempt.source ? !!v.source && sameSource(v.source, attempt.source) : !v.source);
  const applicable = records.filter(applies).sort((a, b) => a.at.localeCompare(b.at));
  const stale = records.filter((v) => !applies(v)).sort((a, b) => a.at.localeCompare(b.at));
  const failed = applicable.filter((v) => v.result === 'failed' && (v.kind === 'check' || v.kind === 'acceptance'));
  const lastFail = failed.at(-1);
  // only a later pass at least as strong as the failure answers it: an agent's claim never outweighs an observed failure
  const passes = applicable.filter((v) => v.result === 'passed' && (!lastFail || (v.at > lastFail.at && RANK[v.provenance] >= RANK[lastFail.provenance])));
  const waived = applicable.some((v) => v.kind === 'waiver' && v.result === 'passed' && (!lastFail || v.at > lastFail.at));
  const ownerAccepted = applicable.some((v) => v.kind === 'acceptance' && v.result === 'passed' && v.provenance === 'owner-accepted' && (!lastFail || v.at > lastFail.at));
  const base = { waived, ownerAccepted, attemptId: attempt.id, applicable, stale, failed };
  if (lastFail && !passes.some((v) => v.kind === 'check')) {
    // a failed check stays failed: the owner's acceptance or waiver is said beside it, never as a pass
    return { ...base, state: 'failed', label: ownerAccepted ? 'Check failed, but the owner accepted the behaviour' : waived ? 'Check failed, but the owner waived it' : 'Verification failed' };
  }
  const best = passes.filter((v) => v.kind === 'check' || v.kind === 'acceptance').sort((a, b) => RANK[b.provenance] - RANK[a.provenance])[0];
  if (best) return { ...base, state: 'passed', provenance: best.provenance, label: best.provenance === 'observed-check' ? 'Verified by an observed check' : best.provenance === 'owner-accepted' ? 'Accepted by the owner' : best.provenance === 'imported' ? 'Imported report says checks passed. Needs verifying' : 'Agent says checks passed. Needs verifying' };
  if (waived) return { ...base, state: 'passed', provenance: 'owner-accepted', label: 'Check waived by the owner' };
  if (stale.length) return { ...base, state: 'stale', label: 'Verification stale: the source changed since it was checked' };
  return { ...base, state: 'unverified', label: attempt.state === 'reported' ? 'Verification needed' : 'Unverified' };
}
/** Verification strong enough to call the fix verified: an observed check, or the owner's acceptance or waiver. */
export const verifiedStrongly = (v: VerificationView) => v.state === 'passed' && (v.provenance === 'observed-check' || v.provenance === 'owner-accepted');

/** A build's membership with its corrections applied (the newest correction for an attempt wins; additions are manual). */
export function effectiveMembership(build: Pick<BuildRecord, 'membership' | 'corrections'>): Array<BuildMembership & { corrected?: MembershipCorrection }> {
  const out = build.membership.map((m) => ({ ...m })) as Array<BuildMembership & { corrected?: MembershipCorrection }>;
  for (const c of build.corrections) {
    const at = out.findIndex((m) => m.issueId === c.issueId && m.attemptId === c.attemptId);
    if (at >= 0) out[at] = { ...out[at]!, certainty: c.certainty, basis: c.basis, why: c.note, corrected: c };
    else out.push({ issueId: c.issueId, issueKey: '', attemptId: c.attemptId, attemptNumber: 0, basis: c.basis, certainty: c.certainty, why: c.note, corrected: c });
  }
  return out;
}

export interface InstanceState {
  instanceId: string; label: string;
  /** The newest fact about what runs there (an observation or a receipt), whatever its age. */
  last?: { buildId: string | null; at: string; from: 'observation' | 'receipt'; provenance: FactProvenance; verified: boolean; legacy?: boolean; component?: RuntimeComponent; stage?: ReceiptStage };
  freshness: 'fresh' | 'stale' | 'none';
  /** What runs there now, only when the last fact is fresh, observed and verified; otherwise unknown. */
  current?: { buildId: string };
  /** A receipt newer than the last fact that replaced or restarted what runs there (delivered, restart attempted, rolled
   * back) with nothing observed since: what runs now is not known until something is observed again (A3). */
  pending?: { stage: ReceiptStage; at: string };
  /** The newest install attempt, with its stages in order. */
  install?: { attemptId: string; expectedBuildId: string; stages: Array<{ stage: ReceiptStage; at: string; provenance: FactProvenance }>; outcome: 'confirmed' | 'failed' | 'rolled-back' | 'in-progress' };
  components: Array<{ component: RuntimeComponent; buildId?: string; verified: boolean; at: string; provenance: FactProvenance }>;
}

/**
 * What each instance runs, from its receipts and observations: the newest fact decides, an identity-confirmed or
 * rolled-back receipt counting as an observation at its time. Only an observed, verified identity that is still fresh says
 * what runs now; stale, manual or legacy facts are shown with their date as the last report, and the current state is
 * unknown. A rollback simply becomes the newest fact: the failed attempt and the newer build's history stay as they are.
 * A receipt that replaced or restarted what runs (install-delivered, restart-attempted, rolled-back) with no identity
 * observed, newer than the last fact, withholds `current` (A3): a rollback by hand or an install in progress leaves the
 * last report dated and what runs now unknown until the service observes itself, or an installer observes it, again.
 */
const CHANGES_WHAT_RUNS: readonly ReceiptStage[] = ['install-delivered', 'restart-attempted', 'rolled-back'];
export function deriveInstances(receipts: readonly InstallReceipt[], observations: readonly RuntimeObservation[], now = Date.now()): InstanceState[] {
  const ids = new Map<string, string>();
  for (const r of receipts) ids.set(r.instance.id, r.instance.label);
  for (const o of observations) if (!ids.has(o.instanceId)) ids.set(o.instanceId, o.instanceLabel ?? o.instanceId);
  const out: InstanceState[] = [];
  for (const [instanceId, label] of ids) {
    const facts: NonNullable<InstanceState['last']>[] = [];
    // the service's identity stands for the instance; the other components are listed beside it
    for (const o of observations) if (o.instanceId === instanceId && o.component === 'service') facts.push({ buildId: o.identity.buildId ?? null, at: o.at, from: 'observation', provenance: o.provenance, verified: o.identity.verified && o.provenance === 'observed', ...(o.identity.legacy ? { legacy: true } : {}), component: o.component });
    // a receipt's observed identity is what the running process answered (an old process answering health says its own
    // build, which is what runs there; it never confirms the install, which only identity-confirmed with the expected id does)
    for (const r of receipts) if (r.instance.id === instanceId && r.observed && (r.stage === 'identity-confirmed' || r.stage === 'rolled-back' || r.stage === 'health-observed')) facts.push({ buildId: r.observed.buildId, at: r.at, from: 'receipt', provenance: r.provenance, verified: r.observed.buildId !== null && !r.observed.legacy && r.provenance === 'observed', ...(r.observed.legacy ? { legacy: true } : {}), stage: r.stage });
    facts.sort((a, b) => a.at.localeCompare(b.at));
    const last = facts.at(-1);
    const fresh = !!last && now - Date.parse(last.at) <= RUNTIME_FRESH_MS;
    const mine = receipts.filter((r) => r.instance.id === instanceId).sort((a, b) => a.at.localeCompare(b.at));
    const changed = mine.filter((r) => CHANGES_WHAT_RUNS.includes(r.stage) && !r.observed && (!last || r.at > last.at)).at(-1);
    const latestAttempt = mine.at(-1)?.attemptId;
    const stages = mine.filter((r) => r.attemptId === latestAttempt);
    const outcome = stages.some((s) => s.stage === 'rolled-back') ? 'rolled-back' : stages.some((s) => s.stage === 'failed') ? 'failed' : stages.some((s) => s.stage === 'identity-confirmed' && s.provenance === 'observed' && s.observed?.buildId === s.expectedBuildId) ? 'confirmed' : 'in-progress';
    const latest = new Map<RuntimeComponent, RuntimeObservation>();
    for (const o of observations) if (o.instanceId === instanceId && (!latest.get(o.component) || latest.get(o.component)!.at < o.at)) latest.set(o.component, o);
    out.push({
      instanceId, label, freshness: !last ? 'none' : fresh ? 'fresh' : 'stale',
      ...(last ? { last } : {}),
      ...(last && fresh && last.verified && last.buildId && !changed ? { current: { buildId: last.buildId } } : {}),
      ...(changed ? { pending: { stage: changed.stage, at: changed.at } } : {}),
      ...(latestAttempt ? { install: { attemptId: latestAttempt, expectedBuildId: stages[0]!.expectedBuildId, stages: stages.map((s) => ({ stage: s.stage, at: s.at, provenance: s.provenance })), outcome } } : {}),
      components: [...latest.values()].map((o) => ({ component: o.component, ...(o.identity.buildId ? { buildId: o.identity.buildId } : {}), verified: o.identity.verified && o.provenance === 'observed', at: o.at, provenance: o.provenance })),
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

export interface AvailabilityView {
  /** Builds that hold an attempt of this issue, by attempt, with how sure each is. */
  builds: Array<{ buildId: string; label: string; builtAt: string; attemptId: string; attemptNumber: number; current: boolean; certainty: MembershipCertainty; basis: MembershipBasis; provenance: FactProvenance }>;
  instances: Array<{ instanceId: string; label: string; freshness: InstanceState['freshness']; last?: InstanceState['last'] & { buildLabel?: string }; runningFix: 'yes' | 'no' | 'uncertain' | 'unknown'; pending?: InstanceState['pending'] }>;
}

/** Where the issue's fix is: per build (from membership as recorded) and per instance (from what each last reported). */
export function deriveAvailability(issue: Pick<Issue, 'id' | 'attempts' | 'currentAttemptId'>, builds: readonly BuildRecord[], instances: readonly InstanceState[]): AvailabilityView {
  const cur = currentAttempt(issue);
  const rows: AvailabilityView['builds'] = [];
  for (const b of builds) for (const m of effectiveMembership(b)) if (m.issueId === issue.id && m.certainty !== 'excluded') rows.push({ buildId: b.buildId, label: b.label, builtAt: b.builtAt, attemptId: m.attemptId, attemptNumber: issue.attempts.find((a) => a.id === m.attemptId)?.number ?? m.attemptNumber, current: m.attemptId === cur?.id, certainty: m.certainty, basis: m.basis, provenance: b.provenance });
  rows.sort((a, b) => a.builtAt.localeCompare(b.builtAt));
  const byId = new Map(builds.map((b) => [b.buildId, b]));
  const inst = instances.map((i) => {
    const label = i.last?.buildId ? byId.get(i.last.buildId)?.label : undefined;
    let runningFix: 'yes' | 'no' | 'uncertain' | 'unknown' = 'unknown';
    if (i.current && cur) {
      const b = byId.get(i.current.buildId);
      const m = b ? effectiveMembership(b).find((x) => x.issueId === issue.id && x.attemptId === cur.id) : undefined;
      runningFix = !b ? 'unknown' : !m || m.certainty === 'excluded' ? 'no' : m.certainty === 'confirmed' || m.certainty === 'manual' ? 'yes' : 'uncertain';
    }
    return { instanceId: i.instanceId, label: i.label, freshness: i.freshness, ...(i.last ? { last: { ...i.last, ...(label ? { buildLabel: label } : {}) } } : {}), runningFix, ...(i.pending ? { pending: i.pending } : {}) };
  });
  return { builds: rows, instances: inst };
}

const when = (iso: string) => iso.slice(0, 16).replace('T', ' ') + ' UTC';

/**
 * The human labels of section 7, each derived from records and claiming no more than they show: the fix report, the
 * verification, the builds that hold the current attempt and what each instance last reported. Lifecycle is its own
 * label (the status), never folded in here.
 */
export function issueLabels(issue: Pick<Issue, 'id' | 'attempts' | 'currentAttemptId' | 'verifications' | 'status'>, verification: VerificationView, availability: AvailabilityView): string[] {
  const out: string[] = [];
  const cur = currentAttempt(issue);
  if (cur?.state === 'reported') out.push(cur.provenance === 'imported' ? 'Fix reported (imported)' : 'Fix reported');
  else if (cur?.state === 'failed') out.push('Fix attempt failed');
  if (cur?.state === 'reported' || verification.state !== 'unverified') {
    if (verification.state === 'unverified') out.push('Verification needed');
    else out.push(verification.label);
  }
  const mine = availability.builds.filter((b) => b.current);
  const firm = mine.filter((b) => b.certainty === 'confirmed' || b.certainty === 'manual');
  const loose = mine.filter((b) => b.certainty === 'candidate' || b.certainty === 'uncertain');
  if (firm.length) { const b = firm.at(-1)!; out.push(`Included in build ${b.label}${b.certainty === 'manual' ? ' (asserted manually)' : ''}`); }
  else if (loose.length) { const b = loose.at(-1)!; out.push(`Possibly in build ${b.label} (${b.certainty})`); }
  else if (verifiedStrongly(verification)) out.push('Verified, waiting for a build');
  for (const i of availability.instances) {
    if (!i.last) continue;
    const build = i.last.buildLabel ?? (i.last.buildId ? `an unrecorded build (${i.last.buildId.slice(0, 12)})` : i.last.legacy ? 'a build from before exact identity' : 'no identity');
    if (i.pending) out.push(`${i.label} last reported ${build} at ${when(i.last.at)}; ${i.pending.stage === 'rolled-back' ? 'a rollback' : 'an install'} since (${when(i.pending.at)}) leaves what runs there unknown`);
    else if (i.freshness === 'fresh' && i.runningFix === 'yes') out.push(`Running on ${i.label} (${build})`);
    else if (i.freshness === 'fresh' && i.last.verified) out.push(`${i.label} reports ${build}${cur?.state !== 'reported' ? '' : i.runningFix === 'no' ? '; the fix is not in it' : i.runningFix === 'uncertain' ? '; the fix may be in it' : ''}`);
    else out.push(`${i.label} last reported ${build} at ${when(i.last.at)}${i.freshness === 'stale' ? '; its current state is unknown' : i.last.provenance !== 'observed' ? ` (${FACT_PROVENANCE_LABEL[i.last.provenance].toLowerCase()})` : i.last.legacy ? '; its identity is unverified' : ''}`);
  }
  return out;
}

// ---------------------------------------------------------------- keys

/** The default key prefix from a project's name: "Agentic OS" -> AOS, "Harbor-Echo" -> HE, "Lodestone" -> LOD. */
export function defaultPrefix(name: string): string {
  const words = name.normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
  let out = words.length > 1 ? words.map((w) => (w.length <= 3 && w === w.toUpperCase() ? w : w[0]!)).join('') : (words[0] ?? '').slice(0, 3);
  out = out.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z]/.test(out)) out = `P${out}`;
  if (out.length < ISSUE_LIMITS.prefix.min) out = (out + (words.join('').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(1) || 'X')).slice(0, 3);
  return out.slice(0, ISSUE_LIMITS.prefix.max);
}
export const issueKey = (prefix: string, number: number) => `${prefix}-${number}`;
export function parseIssueKey(key: string): { prefix: string; number: number } | undefined {
  const m = /^([A-Z][A-Z0-9]{1,7})-(\d{1,7})$/.exec(key.trim().toUpperCase());
  return m ? { prefix: m[1]!, number: Number(m[2]) } : undefined;
}

/**
 * The compact brief a task carries (section 5): the issue's id and key, the problem, its acceptance criteria, the source
 * or build it concerns, the key evidence by reference and the fields a report must carry. Bounded; agents fetch the rest.
 */
export function taskBrief(input: { key: string; issue: Pick<Issue, 'id' | 'projectId' | 'title' | 'description' | 'type' | 'priority' | 'details' | 'affected' | 'targetVersionId'>; projectName: string; targetVersion?: string; evidence: ReadonlyArray<Pick<EvidenceRecord, 'id' | 'name' | 'kind' | 'text' | 'blob'>>; maxChars?: number }): string {
  const { issue } = input, max = input.maxChars ?? 5000;
  const clip = (s: string | undefined, n: number) => (s ? (s.length > n ? `${s.slice(0, n - 1)}…` : s) : '');
  const lines = [
    `Issue ${input.key} (id ${issue.id}, project ${input.projectName}) · ${issue.type} · priority ${issue.priority}`,
    `Problem: ${issue.title}`,
    ...(issue.description ? [clip(issue.description, 1200)] : []),
    ...(issue.details.expected ? [`Expected: ${clip(issue.details.expected, 500)}`] : []),
    ...(issue.details.actual ? [`Actual: ${clip(issue.details.actual, 500)}`] : []),
    ...(issue.details.repro ? [`Steps to reproduce: ${clip(issue.details.repro, 700)}`] : []),
    'Acceptance criteria:', ...(issue.details.acceptance.length ? issue.details.acceptance.map((c) => `- ${clip(c, 300)}`) : ['- (none written yet: confirm what "fixed" means before changing code)']),
    `Relevant build: ${issue.affected?.buildLabel ?? issue.affected?.buildId ?? 'not recorded'}${issue.affected?.instanceId ? ` on ${issue.affected.instanceId}` : ''}${issue.affected?.environment ? ` (${issue.affected.environment})` : ''}${input.targetVersion ? `; planned for ${input.targetVersion}` : ''}`,
    ...(input.evidence.length ? ['Key evidence (fetch the bytes on demand by id):', ...input.evidence.slice(0, 8).map((e) => `- ${e.id} · ${e.kind} · ${clip(e.name, 80)}${e.blob ? ` · ${e.blob.type} · ${e.blob.bytes} bytes` : ''}${e.text ? `: ${clip(e.text.replace(/\s+/g, ' '), 200)}` : ''}`)] : []),
    'Report back with: root cause; what changed (commits or files); the exact source identity (commit, clean or dirty, fingerprint); each check you ran and its result; limitations; proposed release-note text.',
    'A fix report moves the issue to Testing. It does not verify, build, install or close anything.',
  ];
  const text = lines.join('\n');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
