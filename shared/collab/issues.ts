import { z } from 'zod/v3';
import { ISSUE_PRIORITIES, ISSUE_STATUSES, ISSUE_TYPES, OPEN_STATUSES, sameSource, sourceIdentitySchema, type IssueStatus, type SourceIdentity } from '../issues.js';
import { deviceIdSchema, hashSchema, isReservedName, msSchema, personIdSchema, seqSchema, sharedProjectIdSchema, tokenSchema } from './ids.js';
import { artifactPathSchema, workAnswer, workCursor, workPageLimit, workRequestKey, workWritten } from './artifacts.js';
import { ownerSchema, plainText, recordIdSchema, roomActorSchema } from './room.js';

/**
 * Shared projects package 3C: shared issues and evidence (docs/collab/progress/3C.md; BRIEF 8.4 and 12). An issue in a
 * shared project is the Issues board's record carried in the project log: the same statuses, types, priorities, source
 * identities and verification rules (shared/issues.ts), with owners, dependencies, acceptance criteria and links to the
 * room's tasks and decisions, artifact versions (proposals) and evidence, every edit on a signed command that names the
 * revision it was made against (a concurrent edit is refused with the issue as it is now, never silently lost).
 *
 * The chain is the board's: issue → task (the room's, with its one execution owner) → attempt (started by that owner) →
 * reported fix (changes and the source it is on) → verification → build and running state (evidence). Closing an issue
 * as resolved is subject to its verification policy: a message saying "done", a reported fix or an agent's claim is
 * never verification. A verification is a person's, bound to the attempt and the source the fix is on now; a passing
 * test counts only for the revision and environment it was recorded against.
 *
 * Evidence records who acted (person and agent), on which device, against which source or document snapshot, with what
 * command or check, in what environment, producing which artifact versions and which build, keeping apart a reported
 * fix, a tested revision, a packaged artifact and observed installed behaviour. Everything is ordered by the project
 * log's sequence and by what caused what, never by a clock; a receipt replayed from the same device under the same key
 * is the record it already is.
 *
 * This file imports no Node module (the page imports it).
 */

export const SHARED_ISSUE_LIMITS = {
  issues: 4096,
  titleChars: 300,
  descriptionChars: 20_000,
  criteria: 32,
  criterionChars: 500,
  owners: 8,
  dependsOn: 32,
  links: 32,
  attempts: 32,
  verifications: 64,
  changes: 32,
  reasonChars: 1000,
  summaryChars: 4000,
  evidence: 16_384,
  outputs: 16,
  envEntries: 12,
  envChars: 200,
  commandChars: 2000,
  pageItems: 100,
} as const;

/** How closing an issue as resolved is checked: a person's verification bound to test evidence, any person's acceptance by a maintainer, or a reported fix alone. */
export const VERIFICATION_POLICIES = ['check', 'acceptance', 'none'] as const;
export type VerificationPolicy = (typeof VERIFICATION_POLICIES)[number];

export const EVIDENCE_KINDS = ['reported-fix', 'tested-revision', 'packaged-artifact', 'installed-behaviour'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
export const EVIDENCE_KIND_LABEL: Record<EvidenceKind, string> = {
  'reported-fix': 'Reported fix', 'tested-revision': 'Tested revision', 'packaged-artifact': 'Packaged artifact', 'installed-behaviour': 'Observed installed behaviour',
};

const unique = <T>(key: (v: T) => string) => (list: T[]) => new Set(list.map(key)).size === list.length;

/** What an issue may point at, by type and id; an artifact link may name one version (a proposal). */
export const issueLinkSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task'), id: recordIdSchema }).strict(),
  z.object({ type: z.literal('decision'), id: recordIdSchema }).strict(),
  z.object({ type: z.literal('message'), id: recordIdSchema }).strict(),
  z.object({ type: z.literal('document'), id: tokenSchema }).strict(),
  z.object({ type: z.literal('artifact'), id: recordIdSchema, versionId: recordIdSchema.nullable() }).strict(),
  z.object({ type: z.literal('evidence'), id: recordIdSchema }).strict(),
  z.object({ type: z.literal('issue'), id: recordIdSchema, relation: z.enum(['related', 'blocks', 'duplicate-of', 'regression-of']) }).strict(),
]);
export type IssueLinkRef = z.infer<typeof issueLinkSchema>;
const linksSchema = z.array(issueLinkSchema).max(SHARED_ISSUE_LIMITS.links).refine(unique((l: IssueLinkRef) => `${l.type}:${l.id}:${'versionId' in l ? l.versionId : ''}`), 'a link is named once');
const ownersSchema = z.array(ownerSchema).max(SHARED_ISSUE_LIMITS.owners).refine(unique((o: z.infer<typeof ownerSchema>) => (o.kind === 'person' ? o.personId : `${o.agent.deviceId}:${o.agent.localAgentId}`)), 'an owner is named once');
const depsSchema = z.array(recordIdSchema).max(SHARED_ISSUE_LIMITS.dependsOn).refine(unique((t: string) => t), 'an issue is named once');
const criteriaSchema = z.array(plainText(SHARED_ISSUE_LIMITS.criterionChars, 1)).max(SHARED_ISSUE_LIMITS.criteria);
const titleSchema = plainText(SHARED_ISSUE_LIMITS.titleChars, 1);

/** A source identity that names something: at least one of its keys. */
export const namedSourceSchema = sourceIdentitySchema.refine((s) => !!(s.commit || s.fingerprint || s.buildId || s.artifactSha256), 'a source names a commit, a fingerprint, a build or an artifact hash');

/** A change a fix names: a commit, a source fingerprint, a project file, an artifact version, or words. */
export const sharedChangeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('commit'), sha: z.string().regex(/^[a-f0-9]{7,64}$/), summary: plainText(300).optional() }).strict(),
  z.object({ kind: z.literal('fingerprint'), fingerprint: z.string().regex(/^[A-Za-z0-9:_-]{8,160}$/) }).strict(),
  z.object({ kind: z.literal('file'), path: artifactPathSchema, summary: plainText(300).optional() }).strict(),
  z.object({ kind: z.literal('artifact'), artifactId: recordIdSchema, versionId: recordIdSchema }).strict(),
  z.object({ kind: z.literal('manual'), text: plainText(1000, 1) }).strict(),
]);
export type SharedChange = z.infer<typeof sharedChangeSchema>;

// ---------------------------------------------------------------- issue command payloads

export const issueFieldsSchema = z.object({
  title: titleSchema,
  description: plainText(SHARED_ISSUE_LIMITS.descriptionChars),
  type: z.enum(ISSUE_TYPES),
  priority: z.enum(ISSUE_PRIORITIES),
  criteria: criteriaSchema,
  owners: ownersSchema,
  dependsOn: depsSchema,
  links: linksSchema,
  policy: z.enum(VERIFICATION_POLICIES),
});
export const issueCreatePayload = issueFieldsSchema.extend({ scopeId: tokenSchema, status: z.enum(OPEN_STATUSES as unknown as [IssueStatus, ...IssueStatus[]]) }).strict();
export const issueUpdatePayload = z.object({ issueId: recordIdSchema, set: issueFieldsSchema.partial().strict().refine((s) => Object.keys(s).length > 0, 'name at least one field') }).strict();
export const issueTransitionPayload = z.object({
  issueId: recordIdSchema,
  to: z.enum(ISSUE_STATUSES),
  reason: plainText(SHARED_ISSUE_LIMITS.reasonChars),
  /** For `closed`: resolved (subject to the verification policy) or a duplicate of another issue. */
  resolution: z.enum(['resolved', 'duplicate']).nullable(),
  duplicateOf: recordIdSchema.nullable(),
}).strict();
/** An attempt is started by the execution owner of the room task it is done under. */
export const issueAttemptPayload = z.object({ issueId: recordIdSchema, taskId: recordIdSchema, reason: plainText(SHARED_ISSUE_LIMITS.reasonChars) }).strict();
export const issueFixPayload = z.object({
  issueId: recordIdSchema,
  attemptId: recordIdSchema,
  changes: z.array(sharedChangeSchema).max(SHARED_ISSUE_LIMITS.changes),
  source: namedSourceSchema,
  summary: plainText(SHARED_ISSUE_LIMITS.summaryChars),
}).strict();
/**
 * A person's verification of the current attempt's reported fix. With evidence, a check: every piece is a tested revision
 * or observed installed behaviour of this issue, recorded against the source the fix is on now and with the same
 * result. Without evidence, an acceptance: an owner's or a maintainer's only.
 */
export const issueVerifyPayload = z.object({
  issueId: recordIdSchema,
  attemptId: recordIdSchema,
  evidenceIds: z.array(recordIdSchema).max(16).refine(unique((t: string) => t), 'evidence is named once'),
  result: z.enum(['passed', 'failed']),
  note: plainText(SHARED_ISSUE_LIMITS.reasonChars),
}).strict();

// ---------------------------------------------------------------- evidence

const envKey = z.string().regex(/^[a-z][a-z0-9_.-]{0,31}$/).refine((k) => !isReservedName(k), 'a built-in object property name cannot be a key');
/** The environment a check ran in: a few short named values the recorder chose (operating system, runtime, app build). */
export const environmentSchema = z.record(envKey, plainText(SHARED_ISSUE_LIMITS.envChars)).refine((e) => Object.keys(e).length <= SHARED_ISSUE_LIMITS.envEntries, `at most ${SHARED_ISSUE_LIMITS.envEntries} environment values`);
export const checkSchema = z.object({
  command: plainText(SHARED_ISSUE_LIMITS.commandChars, 1),
  exitCode: z.number().int().min(-2_147_483_648).max(4_294_967_295).nullable(),
  result: z.enum(['passed', 'failed']),
  summary: plainText(SHARED_ISSUE_LIMITS.summaryChars),
}).strict();
export const documentSnapshotSchema = z.object({ docId: tokenSchema, revision: seqSchema }).strict();
export const buildRefSchema = z.object({ buildId: z.string().regex(/^[A-Za-z0-9:_-]{4,160}$/).nullable(), artifactSha256: hashSchema.nullable(), label: plainText(120) }).strict()
  .refine((b) => !!(b.buildId || b.artifactSha256), 'a build names its id or its artifact hash');

export const evidenceRecordPayload = z.object({
  kind: z.enum(EVIDENCE_KINDS),
  /** The issue it belongs to (its scope), or none and a scope of its own. */
  issueId: recordIdSchema.nullable(),
  attemptId: recordIdSchema.nullable(),
  scopeId: tokenSchema.nullable(),
  source: namedSourceSchema.nullable(),
  document: documentSnapshotSchema.nullable(),
  check: checkSchema.nullable(),
  environment: environmentSchema,
  outputs: z.array(z.object({ artifactId: recordIdSchema, versionId: recordIdSchema }).strict()).max(SHARED_ISSUE_LIMITS.outputs),
  build: buildRefSchema.nullable(),
  /** For observed installed behaviour: which installed application (each is verified separately). */
  instance: plainText(120).nullable(),
  /** The execution device's own key for this receipt: a replay under it is the record already made. */
  receiptKey: tokenSchema.nullable(),
  /** What caused it: an earlier evidence record or an attempt. */
  causedBy: recordIdSchema.nullable(),
  summary: plainText(SHARED_ISSUE_LIMITS.summaryChars),
  /** The recorder's clock, shown only; never used to order or to judge anything. */
  reportedAt: msSchema,
}).strict().superRefine((p, ctx) => {
  const need = (ok: boolean, message: string) => { if (!ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message }); };
  need(!!p.issueId !== !!p.scopeId, 'evidence names an issue or a scope, not both');
  need(!p.attemptId || !!p.issueId, 'an attempt is named with its issue');
  if (p.kind === 'tested-revision') need(!!p.check && !!(p.source || p.document), 'a tested revision names its check and the source or document snapshot it ran against');
  if (p.kind === 'packaged-artifact') need(!!p.build || p.outputs.length > 0, 'a packaged artifact names its build or its artifact versions');
  if (p.kind === 'installed-behaviour') need(!!p.instance && !!p.build, 'observed installed behaviour names the installed application and its build');
  if (p.kind === 'reported-fix') need(!!p.source || p.summary.length > 0, 'a reported fix names its source or says what was done');
});
export type EvidenceRecordPayload = z.infer<typeof evidenceRecordPayload>;

export const SHARED_ISSUE_COMMAND_TYPES = ['issue.create', 'issue.update', 'issue.transition', 'issue.attempt', 'issue.fix', 'issue.verify', 'evidence.record'] as const;
export type SharedIssueCommandType = (typeof SHARED_ISSUE_COMMAND_TYPES)[number];

// ---------------------------------------------------------------- verification, one rule for the host and every device

export interface AttemptFacts { id: string; state: 'open' | 'reported' | 'failed' | 'superseded'; source: SourceIdentity | null }
export interface VerificationFacts { attemptId: string; kind: 'check' | 'acceptance'; result: 'passed' | 'failed'; source: SourceIdentity | null; seq: number }
export type SharedVerificationState = 'passed' | 'failed' | 'stale' | 'unverified';

/**
 * Verification of an attempt (the board's `deriveVerification`, on log order instead of times): a record applies when
 * it was made for this attempt against the source the fix is on now; one made against an earlier source is stale. A
 * failed check stands until a later check passes (an acceptance never turns a failed check into a pass); otherwise a
 * passing check decides, then a passing acceptance after the last failed one.
 */
export function sharedVerification(attempt: AttemptFacts | null, records: readonly VerificationFacts[]): { state: SharedVerificationState; kind: 'check' | 'acceptance' | null } {
  if (!attempt) return { state: 'unverified', kind: null };
  const mine = records.filter((v) => v.attemptId === attempt.id);
  const applies = (v: VerificationFacts) => (attempt.source ? !!v.source && sameSource(v.source, attempt.source) : !v.source);
  const applicable = mine.filter(applies), stale = mine.filter((v) => !applies(v));
  const last = (list: VerificationFacts[]) => list.reduce<VerificationFacts | null>((a, v) => (!a || v.seq > a.seq ? v : a), null);
  const checks = applicable.filter((v) => v.kind === 'check'), accepts = applicable.filter((v) => v.kind === 'acceptance');
  const failCheck = last(checks.filter((v) => v.result === 'failed'));
  const passCheck = checks.some((v) => v.result === 'passed' && (!failCheck || v.seq > failCheck.seq));
  if (failCheck && !passCheck) return { state: 'failed', kind: 'check' };
  if (passCheck) return { state: 'passed', kind: 'check' };
  const failAccept = last(accepts.filter((v) => v.result === 'failed'));
  if (accepts.some((v) => v.result === 'passed' && (!failAccept || v.seq > failAccept.seq))) return { state: 'passed', kind: 'acceptance' };
  if (failAccept) return { state: 'failed', kind: 'acceptance' };
  return { state: stale.length ? 'stale' : 'unverified', kind: null };
}

/** Whether an issue may be closed as resolved now: a reported fix on the current attempt, verified as its policy asks. */
export function closeProblem(policy: VerificationPolicy, attempt: AttemptFacts | null, records: readonly VerificationFacts[]): string | null {
  if (!attempt || attempt.state !== 'reported') return 'An issue is closed as resolved only after a fix is reported on its current attempt.';
  if (policy === 'none') return null;
  const v = sharedVerification(attempt, records);
  if (policy === 'check') return v.state === 'passed' && v.kind === 'check' ? null : 'This issue closes as resolved only after a person verifies the fix with test evidence recorded against the revision it is on now.';
  return v.state === 'passed' ? null : 'This issue closes as resolved only after an owner or a maintainer accepts the fix, or a person verifies it with test evidence.';
}

export const VERIFICATION_LABEL: Record<SharedVerificationState, string> = {
  passed: 'Verified', failed: 'Verification failed', stale: 'Verification stale: the fix moved to another revision since it was checked', unverified: 'Not verified',
};

// ---------------------------------------------------------------- what the page reads

const time = z.number().int().nonnegative().safe();
const count = z.number().int().nonnegative().safe();
const words = (max: number) => z.string().max(max);

export const attemptViewSchema = z.object({
  attemptId: recordIdSchema,
  number: count,
  taskId: recordIdSchema,
  /** The task's execution owner who started it: a person, or an agent and its owner. */
  executor: roomActorSchema,
  state: z.enum(['open', 'reported', 'failed', 'superseded']),
  reason: words(SHARED_ISSUE_LIMITS.reasonChars),
  changes: z.array(sharedChangeSchema).max(SHARED_ISSUE_LIMITS.changes),
  source: sourceIdentitySchema.nullable(),
  sourceHistory: z.array(sourceIdentitySchema).max(SHARED_ISSUE_LIMITS.attempts),
  summary: words(SHARED_ISSUE_LIMITS.summaryChars),
  reportedBy: roomActorSchema.nullable(),
}).strict();
export type AttemptView = z.infer<typeof attemptViewSchema>;

export const verificationViewSchema = z.object({
  attemptId: recordIdSchema,
  kind: z.enum(['check', 'acceptance']),
  result: z.enum(['passed', 'failed']),
  source: sourceIdentitySchema.nullable(),
  evidenceIds: z.array(recordIdSchema).max(16),
  by: personIdSchema,
  note: words(SHARED_ISSUE_LIMITS.reasonChars),
  /** Whether it applies to the source the attempt is on now. */
  applies: z.boolean(),
}).strict();

export const sharedIssueViewSchema = z.object({
  issueId: recordIdSchema,
  scopeId: tokenSchema,
  title: words(SHARED_ISSUE_LIMITS.titleChars),
  description: words(SHARED_ISSUE_LIMITS.descriptionChars),
  type: z.enum(ISSUE_TYPES),
  priority: z.enum(ISSUE_PRIORITIES),
  status: z.enum(ISSUE_STATUSES),
  resolution: z.enum(['resolved', 'duplicate']).nullable(),
  duplicateOf: recordIdSchema.nullable(),
  criteria: z.array(words(SHARED_ISSUE_LIMITS.criterionChars)).max(SHARED_ISSUE_LIMITS.criteria),
  owners: z.array(ownerSchema).max(SHARED_ISSUE_LIMITS.owners),
  dependsOn: z.array(recordIdSchema).max(SHARED_ISSUE_LIMITS.dependsOn),
  links: z.array(issueLinkSchema).max(SHARED_ISSUE_LIMITS.links),
  policy: z.enum(VERIFICATION_POLICIES),
  attempts: z.array(attemptViewSchema).max(SHARED_ISSUE_LIMITS.attempts),
  currentAttemptId: recordIdSchema.nullable(),
  verifications: z.array(verificationViewSchema).max(SHARED_ISSUE_LIMITS.verifications),
  verification: z.object({ state: z.enum(['passed', 'failed', 'stale', 'unverified']), kind: z.enum(['check', 'acceptance']).nullable(), label: words(200) }).strict(),
  history: z.array(z.object({ from: z.enum(ISSUE_STATUSES), to: z.enum(ISSUE_STATUSES), by: roomActorSchema, reason: words(SHARED_ISSUE_LIMITS.reasonChars) }).strict()).max(64),
  evidence: count,
  createdBy: roomActorSchema,
  at: time,
  revision: seqSchema,
  /** The local Issues board issue this was shared from, on this device only (never in the log). */
  local: z.object({ projectId: z.string().max(160), issueId: z.string().max(160) }).strict().nullable(),
}).strict();
export type SharedIssueView = z.infer<typeof sharedIssueViewSchema>;
export const sharedIssueSummarySchema = sharedIssueViewSchema.omit({ description: true, attempts: true, verifications: true, history: true }).strict();
export type SharedIssueSummary = z.infer<typeof sharedIssueSummarySchema>;

export const evidenceViewSchema = z.object({
  evidenceId: recordIdSchema,
  kind: z.enum(EVIDENCE_KINDS),
  scopeId: tokenSchema,
  issueId: recordIdSchema.nullable(),
  attemptId: recordIdSchema.nullable(),
  /** Who recorded it (person, device, agent) and the device it ran on. */
  actor: roomActorSchema,
  executionDevice: deviceIdSchema,
  source: sourceIdentitySchema.nullable(),
  document: documentSnapshotSchema.nullable(),
  check: checkSchema.nullable(),
  environment: z.record(z.string(), words(SHARED_ISSUE_LIMITS.envChars)),
  outputs: z.array(z.object({ artifactId: recordIdSchema, versionId: recordIdSchema }).strict()).max(SHARED_ISSUE_LIMITS.outputs),
  build: z.object({ buildId: z.string().nullable(), artifactSha256: z.string().nullable(), label: words(120) }).strict().nullable(),
  instance: words(120).nullable(),
  receiptKey: tokenSchema.nullable(),
  causedBy: recordIdSchema.nullable(),
  summary: words(SHARED_ISSUE_LIMITS.summaryChars),
  reportedAt: time,
  /** This device's place in the project's order (by sequence): what the list sorts by. */
  order: count,
  /** For a tested revision of an issue: whether its source is the one the current attempt is on now. */
  current: z.boolean().nullable(),
}).strict();
export type EvidenceView = z.infer<typeof evidenceViewSchema>;

// ---------------------------------------------------------------- the engine's ops

const pid = sharedProjectIdSchema;
const rk = workRequestKey.optional();
const current = { current: sharedIssueViewSchema.nullable() };
const localLink = z.object({ projectId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/), issueId: z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/) }).strict();

export const SHARED_ISSUE_OPS = {
  'issue.list': { body: z.object({ projectId: pid, status: z.enum(ISSUE_STATUSES).optional(), after: workCursor.optional(), limit: workPageLimit }).strict(), result: workAnswer({ issues: z.array(sharedIssueSummarySchema).max(SHARED_ISSUE_LIMITS.pageItems), total: count, next: workCursor.nullable() }) },
  'issue.get': { body: z.object({ projectId: pid, issueId: recordIdSchema }).strict(), result: workAnswer({ issue: sharedIssueViewSchema }) },
  'issue.create': { body: issueCreatePayload.extend({ projectId: pid, local: localLink.nullable().optional(), requestKey: rk }).strict(), result: workAnswer({ issueId: recordIdSchema, ...workWritten }) },
  'issue.update': { body: z.object({ projectId: pid, issueId: recordIdSchema, expectedRevision: seqSchema, set: issueUpdatePayload.shape.set, requestKey: rk }).strict(), result: workAnswer({ ...workWritten, ...current }) },
  'issue.transition': { body: issueTransitionPayload.extend({ projectId: pid, expectedRevision: seqSchema, requestKey: rk }).strict(), result: workAnswer({ ...workWritten, ...current }) },
  'issue.attempt': { body: issueAttemptPayload.extend({ projectId: pid, expectedRevision: seqSchema, requestKey: rk }).strict(), result: workAnswer({ attemptId: recordIdSchema, ...workWritten, ...current }) },
  'issue.fix': { body: issueFixPayload.extend({ projectId: pid, expectedRevision: seqSchema, requestKey: rk }).strict(), result: workAnswer({ ...workWritten, ...current }) },
  'issue.verify': { body: issueVerifyPayload.extend({ projectId: pid, expectedRevision: seqSchema, requestKey: rk }).strict(), result: workAnswer({ ...workWritten, ...current }) },
  'evidence.list': { body: z.object({ projectId: pid, issueId: recordIdSchema.optional(), after: workCursor.optional(), limit: workPageLimit }).strict(), result: workAnswer({ evidence: z.array(evidenceViewSchema).max(SHARED_ISSUE_LIMITS.pageItems), total: count, next: workCursor.nullable() }) },
  'evidence.get': { body: z.object({ projectId: pid, evidenceId: recordIdSchema }).strict(), result: workAnswer({ evidence: evidenceViewSchema }) },
  /** Records evidence; a receipt this device already recorded under the same key answers the record it is (`replayed`). */
  'evidence.record': { body: z.object({ projectId: pid, record: evidenceRecordPayload, requestKey: rk }).strict(), result: workAnswer({ evidenceId: recordIdSchema, replayed: z.boolean(), ...workWritten }) },
} as const;
export type SharedIssueOp = keyof typeof SHARED_ISSUE_OPS;
export const SHARED_ISSUE_OP_NAMES = Object.keys(SHARED_ISSUE_OPS) as SharedIssueOp[];
const READS: ReadonlySet<SharedIssueOp> = new Set<SharedIssueOp>(['issue.list', 'issue.get', 'evidence.list', 'evidence.get']);
export const SHARED_ISSUE_OP_DEADLINE_MS: Readonly<Record<SharedIssueOp, number>> = Object.fromEntries(SHARED_ISSUE_OP_NAMES.map((op) => [op, READS.has(op) ? 5_000 : 10_000])) as Record<SharedIssueOp, number>;

// ---------------------------------------------------------------- the engine's events (artifacts, issues and evidence alike)

export const WORK_CHANGE_KINDS = ['artifact', 'comment', 'issue', 'evidence', 'transfer', 'history'] as const;
export const WORK_EVENTS = [
  /** Something the local person may see changed (ids only, coalesced); the service reads the matching op again. */
  z.object({ kind: z.literal('event'), event: z.literal('work-change'), projectId: pid, change: z.enum(WORK_CHANGE_KINDS), id: recordIdSchema.nullable() }).strict(),
] as const;

// ---------------------------------------------------------------- the service's route bodies

export const ISSUE_BODY_MAX = 128 * 1024;
export const sharedIssueRouteBodies = {
  create: issueCreatePayload.extend({ requestKey: rk }).strict(),
  /** Shares an issue from this device's Issues board: its fields are read by the service, the link is kept on this device. */
  share: z.object({ localProjectId: localLink.shape.projectId, issueId: localLink.shape.issueId, scopeId: tokenSchema, policy: z.enum(VERIFICATION_POLICIES).default('check'), requestKey: rk }).strict(),
  update: z.object({ expectedRevision: seqSchema, set: issueUpdatePayload.shape.set, requestKey: rk }).strict(),
  transition: issueTransitionPayload.omit({ issueId: true }).extend({ expectedRevision: seqSchema, requestKey: rk }).strict(),
  attempt: issueAttemptPayload.omit({ issueId: true }).extend({ expectedRevision: seqSchema, requestKey: rk }).strict(),
  fix: issueFixPayload.omit({ issueId: true }).extend({ expectedRevision: seqSchema, requestKey: rk }).strict(),
  verify: issueVerifyPayload.omit({ issueId: true }).extend({ expectedRevision: seqSchema, requestKey: rk }).strict(),
  evidence: z.object({ record: evidenceRecordPayload, requestKey: rk }).strict(),
};
