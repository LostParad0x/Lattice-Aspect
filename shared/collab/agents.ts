import { z } from 'zod/v3';
import type { Capability, ExecutionAction } from './access.js';
import { agentRefSchema, hashSchema, labelSchema, localAgentIdSchema, opaqueIdSchema, personIdSchema, seqSchema, sharedProjectIdSchema, tokenSchema } from './ids.js';
import { DURABILITY_STATES } from './protocol.js';
import { plainText, recordIdSchema } from './room.js';
import { ARTIFACT_LIMITS, artifactPathSchema, localFileSchema } from './artifacts.js';
import { PROPOSAL_STATUSES, SOURCE_LIMITS, branchNameSchema, lineAnchorSchema } from './source.js';

/**
 * Shared projects package 5A: both people's agents in a shared project (BRIEF.md section 9; docs/collab/progress/5A.md).
 *
 * A person says which of their offered agents a project may use and for what (the offer's terms: provider, capacity,
 * scopes, kinds of work, paused, how much usage detail is shared). A member asks for work with an assignment: one logical
 * invocation per initiating event, recorded with its task, run and attempt, requester, chosen agent and device, authority
 * lineage and epoch, expected task revision, source snapshot, effective grant, budget and output destination. The host
 * accepts it; the agent's own device claims it durably before it starts, reports each stage with a receipt, and confirms a
 * stop. All of it is commands in the project log (server/collab/core/commands-agents.ts), so it has the log's order,
 * deduplication and per-recipient projection.
 *
 * This file holds the payloads the host checks, the views, the engine's ops (spread into shared/collab/ipc.ts), its events
 * and the route bodies. It imports no Node module.
 */

// ---------------------------------------------------------------- bounds

export const AGENT_LIMITS = {
  /** Runs the host keeps in the project's state; past it the oldest finished ones go. */
  runsKept: 2048,
  /** Runs not finished in one project at once, and per agent owner. */
  activePerProject: 16,
  activePerOwner: 8,
  /** What an offer may say. */
  capacityMax: 8,
  scopesPerOffer: 16,
  turnsMax: 200,
  hopsMax: 4,
  dependsOn: 8,
  briefChars: 16_000,
  observationChars: 2_000,
  outputChars: 8_000,
  /** Receipts each device keeps per run (replicated ones); the executor keeps its own until they are acknowledged. */
  receiptsPerRun: 64,
  pageItems: 100,
  /** A run whose device has been unreachable this long while it ran is shown as outcome unknown. */
  unknownAfterMs: 60_000,
  /** How often the engine says again that an accepted run on this device is ready, while it still is. */
  readyRepeatMs: 2_000,
} as const;

// ---------------------------------------------------------------- kinds of work, states

/** What an offered agent may be asked to do (BRIEF 9.2). Publishing and deploying always need explicit grants. */
export const WORK_CATEGORIES = ['discussion', 'research', 'planning', 'editing', 'testing', 'review', 'artifact', 'publish', 'deploy'] as const;
export type WorkCategory = (typeof WORK_CATEGORIES)[number];
export const workCategorySchema = z.enum(WORK_CATEGORIES);
export const WORK_CATEGORY_LABEL: Record<WorkCategory, string> = {
  discussion: 'Discussion', research: 'Research', planning: 'Planning', editing: 'Editing', testing: 'Testing', review: 'Review',
  artifact: 'Artifacts', publish: 'Publishing', deploy: 'Deploying',
};
/** The project capability the requester (and the agent's owner) must have for each kind of work. */
export const CATEGORY_CAPABILITY: Record<WorkCategory, Capability> = {
  discussion: 'discuss', research: 'discuss', planning: 'discuss', review: 'discuss',
  editing: 'edit', testing: 'edit', artifact: 'edit', publish: 'edit', deploy: 'edit',
};
/** The execution actions each kind of work needs from the device's owner, besides running the agent. */
export const CATEGORY_ACTIONS: Record<WorkCategory, ExecutionAction[]> = {
  discussion: ['agent.run'], research: ['agent.run'], planning: ['agent.run'], review: ['agent.run'],
  editing: ['agent.run'], testing: ['agent.run'], artifact: ['agent.run'], publish: ['agent.run', 'publish'], deploy: ['agent.run', 'deploy'],
};

/** What the log records of a run. */
export const RUN_STATUSES = ['accepted', 'starting', 'running', 'waiting', 'stopped', 'completed', 'failed', 'outcome-unknown'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
/** What a person sees: the recorded status with the link's health and a pending stop folded in (BRIEF 9.3). */
export const RUN_STATES = ['queued', 'accepted', 'starting', 'running', 'waiting', 'cancel-requested', 'stopped', 'completed', 'failed', 'disconnected', 'outcome-unknown'] as const;
export type RunState = (typeof RUN_STATES)[number];
export const RUN_STATE_LABEL: Record<RunState, string> = {
  queued: 'Queued', accepted: 'Accepted', starting: 'Starting', running: 'Running', waiting: 'Waiting', 'cancel-requested': 'Stop requested',
  stopped: 'Stopped', completed: 'Completed', failed: 'Failed', disconnected: 'Disconnected', 'outcome-unknown': 'Outcome unknown',
};
export const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>(['stopped', 'completed', 'failed']);
/** Claimed and not finished: these hold a slot of the agent's capacity. */
export const ACTIVE_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>(['starting', 'running', 'waiting', 'outcome-unknown']);
/** The task's outcome, kept apart from whether the executing device can be reached. */
export type RunOutcome = 'pending' | 'completed' | 'failed' | 'stopped' | 'unknown';
export type RunLink = 'connected' | 'disconnected' | 'unknown';

/** What an executor reports a run moved to. From `accepted` only a decline (`failed`) or a stop. */
export const REPORT_STATUSES = ['running', 'waiting', 'completed', 'failed', 'stopped', 'outcome-unknown'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export const RECEIPT_STAGES = ['started', 'tool', 'progress', 'finished', 'declined', 'stop-confirmed', 'reconciled'] as const;
export type ReceiptStage = (typeof RECEIPT_STAGES)[number];
export const CANCELLATIONS = ['before-start', 'confirmed', 'not-confirmed'] as const;
export type Cancellation = (typeof CANCELLATIONS)[number];
export const USAGE_SHARES = ['none', 'summary', 'detail'] as const;
export type UsageShare = (typeof USAGE_SHARES)[number];

// ---------------------------------------------------------------- secrets never leave the executor in a receipt

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
];
const LABELLED_SECRET = /\b(bearer|token|password|passwd|secret|api[_-]?key|authorization)(\s*[:=]\s*|\s+)("[^"]*"|'[^']*'|\S+)/gi;

/** Text with anything that looks like a credential replaced by `[redacted]`: receipts and outputs pass through this. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out.replace(LABELLED_SECRET, (_m, label: string, sep: string) => `${label}${sep}[redacted]`);
}

/** A path on the agent owner's PC (a drive, a share, a home or system folder): what a member never needs and never reads. */
const LOCAL_PATHS: RegExp[] = [
  /\b[A-Za-z]:[\\/][^\s"'<>|*?,;)]*/g,
  /\\\\[^\s\\/"'<>|*?,;)]+[\\/][^\s"'<>|*?,;)]*/g,
  /(?<![\w.:/~-])\/(?:Users|home|root|private|Volumes|mnt|var|tmp|etc|opt)\/[^\s"'<>|*?,;)]*/g,
];
export const LOCAL_PATH_WORDS = '[a path on its owner\'s PC]';

/**
 * Room wake-ups (list 2, 2026-11-23; docs/collab/WAKE.md): what a shared run puts where members read it (its reply in the
 * room, its result and observations in receipts) has anything that looks like a credential and every path on its owner's
 * PC taken out. A project-relative path (`src/app.ts`) stays.
 */
export function redactForProject(text: string): string {
  let out = redactSecrets(text);
  for (const re of LOCAL_PATHS) out = out.replace(re, LOCAL_PATH_WORDS);
  return out;
}

// ---------------------------------------------------------------- command payloads (checked again by the host)

/** `run_` and 32 hex: a run; `op_` and 32 hex: its logical operation, kept across retries. */
export const runIdSchema = opaqueIdSchema.refine((s) => s.startsWith('run_'), 'not a run id');
export const operationIdSchema = opaqueIdSchema.refine((s) => s.startsWith('op_'), 'not an operation id');

/** What an owner offers one of their agents for. Only the owner sets it; a role or an agent's message never widens it. */
export const agentTermsPayload = z.object({
  agent: agentRefSchema,
  /** Which provider the agent's runtime uses on its own device (its sign-in stays there). */
  provider: tokenSchema,
  capacity: z.number().int().min(1).max(AGENT_LIMITS.capacityMax),
  scopes: z.array(tokenSchema).min(1).max(AGENT_LIMITS.scopesPerOffer),
  categories: z.array(workCategorySchema).min(1).max(WORK_CATEGORIES.length),
  paused: z.boolean(),
  usageShare: z.enum(USAGE_SHARES),
  maxTurns: z.number().int().min(1).max(AGENT_LIMITS.turnsMax),
  maxHops: z.number().int().min(0).max(AGENT_LIMITS.hopsMax),
}).strict();
export type AgentTerms = z.infer<typeof agentTermsPayload>;

export const runSourceSchema = z.object({
  kind: z.enum(['none', 'document', 'checkpoint', 'commit']),
  ref: tokenSchema.nullable(),
  hash: hashSchema.nullable(),
}).strict();
export type RunSource = z.infer<typeof runSourceSchema>;
export const runOutputSchema = z.object({ kind: z.enum(['conversation', 'task', 'draft']), id: tokenSchema.nullable() }).strict();
export type RunOutput = z.infer<typeof runOutputSchema>;
/** What started the work: a message (mirrored with its stable id), a task, or a person's direct request. */
export const runInitiatingSchema = z.object({ kind: z.enum(['message', 'task', 'request']), id: tokenSchema }).strict();
export type RunInitiating = z.infer<typeof runInitiatingSchema>;

export const agentAssignPayload = z.object({
  runId: runIdSchema,
  operationId: operationIdSchema,
  agent: agentRefSchema,
  category: workCategorySchema,
  scopeId: tokenSchema,
  taskId: recordIdSchema.nullable(),
  expectedTaskRevision: seqSchema.nullable(),
  dependsOn: z.array(runIdSchema).max(AGENT_LIMITS.dependsOn),
  source: runSourceSchema,
  brief: plainText(AGENT_LIMITS.briefChars, 1),
  budget: z.object({ turns: z.number().int().min(1).max(AGENT_LIMITS.turnsMax) }).strict(),
  output: runOutputSchema,
  initiating: runInitiatingSchema,
  /** Discussion only: the run may answer and may not change anything. */
  discussionOnly: z.boolean(),
  /** An agent's delegation: the run it is part of (its hop is one more). */
  parentRunId: runIdSchema.nullable(),
  /** The owner's grant to use, when the requester is not the owner (otherwise the host finds one). */
  grantId: tokenSchema.nullable(),
  /** The destination accepts the operation id as an idempotency key, so an unknown outcome may be retried. */
  idempotent: z.boolean(),
}).strict();
export type AgentAssignPayload = z.infer<typeof agentAssignPayload>;

export const agentClaimPayload = z.object({ runId: runIdSchema, attempt: z.number().int().min(1).max(1000) }).strict();

export const runUsageSchema = z.object({
  kind: z.enum(['measured', 'estimated', 'unavailable']),
  tokensIn: z.number().int().nonnegative().safe().nullable(),
  tokensOut: z.number().int().nonnegative().safe().nullable(),
  durationMs: z.number().int().nonnegative().safe().nullable(),
}).strict();
export type RunUsage = z.infer<typeof runUsageSchema>;

export const receiptSchema = z.object({
  stage: z.enum(RECEIPT_STAGES),
  inputHash: hashSchema,
  outputHash: hashSchema.nullable(),
  /** The destination's own id for what it did, where it gives one. */
  externalId: tokenSchema.nullable(),
  /** The executor's clock: shown to people, never used to order anything. */
  at: z.number().int().nonnegative().safe(),
  observation: plainText(AGENT_LIMITS.observationChars),
  cancellation: z.enum(CANCELLATIONS).nullable(),
  usage: runUsageSchema.nullable(),
  /** The run's answer, for the output destination (redacted). */
  output: plainText(AGENT_LIMITS.outputChars).nullable(),
}).strict();
export type Receipt = z.infer<typeof receiptSchema>;

export const agentReportPayload = z.object({
  runId: runIdSchema,
  attempt: z.number().int().min(1).max(1000),
  status: z.enum(REPORT_STATUSES),
  /** Why a run failed or was declined, as a code ('access', 'provider-unavailable', 'local-authorization', ...). */
  reason: z.string().regex(/^[a-z0-9-]{1,48}$/).nullable(),
  receipt: receiptSchema,
}).strict();
export type AgentReportPayload = z.infer<typeof agentReportPayload>;

export const agentCancelPayload = z.object({ runId: runIdSchema }).strict();
export const agentRetryPayload = z.object({ runId: runIdSchema }).strict();

export const AGENT_COMMAND_TYPES = ['agent.terms.set', 'agent.assign', 'agent.run.claim', 'agent.run.report', 'agent.run.cancel', 'agent.run.retry'] as const;
export type AgentCommandType = (typeof AGENT_COMMAND_TYPES)[number];
export const isAgentType = (t: string): t is AgentCommandType => (AGENT_COMMAND_TYPES as readonly string[]).includes(t);

// ---------------------------------------------------------------- views

const time = z.number().int().nonnegative().safe();
const count = z.number().int().nonnegative().safe();
const code = z.string().regex(/^[a-z0-9-]{1,48}$/);
const words = (max: number) => z.string().max(max);

export const offerViewSchema = z.object({
  ref: agentRefSchema,
  label: words(120),
  runtime: words(160),
  /** False until its owner said what it may do here: an offered agent with no terms takes no work. */
  termsSet: z.boolean(),
  provider: words(160).nullable(),
  capacity: count,
  scopes: z.array(tokenSchema).max(AGENT_LIMITS.scopesPerOffer),
  categories: z.array(workCategorySchema).max(WORK_CATEGORIES.length),
  paused: z.boolean(),
  usageShare: z.enum(USAGE_SHARES),
  maxTurns: count,
  maxHops: count,
  available: z.boolean(),
  active: count,
  queued: count,
  /** This device's person owns it. */
  mine: z.boolean(),
  /** It runs on this device. */
  here: z.boolean(),
}).strict();
export type OfferView = z.infer<typeof offerViewSchema>;

export const receiptViewSchema = z.object({
  operationId: operationIdSchema,
  runId: runIdSchema,
  attempt: count,
  requester: personIdSchema,
  agent: agentRefSchema,
  deviceId: agentRefSchema.shape.deviceId,
  authority: z.object({ incarnationId: z.string().max(40), epoch: count }).strict(),
  category: workCategorySchema,
  status: z.enum(REPORT_STATUSES),
  reason: code.nullable(),
  /** A result from an earlier attempt that arrived after a retry: kept and attributed, never the run's status. */
  late: z.boolean(),
  ...receiptSchema.shape,
}).strict();
export type ReceiptView = z.infer<typeof receiptViewSchema>;

export const runViewSchema = z.object({
  runId: runIdSchema,
  operationId: operationIdSchema,
  attempt: count,
  agent: agentRefSchema,
  agentLabel: words(120),
  requester: personIdSchema,
  /** The agent that asked, for a delegation. */
  requestedBy: agentRefSchema.nullable(),
  category: workCategorySchema,
  scopeId: tokenSchema,
  taskId: recordIdSchema.nullable(),
  expectedTaskRevision: seqSchema.nullable(),
  dependsOn: z.array(runIdSchema).max(AGENT_LIMITS.dependsOn),
  source: runSourceSchema,
  brief: words(AGENT_LIMITS.briefChars),
  budget: z.object({ turns: count }).strict(),
  output: runOutputSchema,
  initiating: runInitiatingSchema,
  discussionOnly: z.boolean(),
  parentRunId: runIdSchema.nullable(),
  hop: count,
  grantId: tokenSchema.nullable(),
  authority: z.object({ incarnationId: z.string().max(40), epoch: count }).strict(),
  idempotent: z.boolean(),
  /** What the log records. */
  status: z.enum(RUN_STATUSES),
  /** What a person sees. */
  state: z.enum(RUN_STATES),
  outcome: z.enum(['pending', 'completed', 'failed', 'stopped', 'unknown']),
  link: z.enum(['connected', 'disconnected', 'unknown']),
  cancelRequested: z.boolean(),
  cancellation: z.enum(CANCELLATIONS).nullable(),
  /** Why an accepted run waits (capacity, a dependency, the agent paused), in words. */
  waiting: words(300).nullable(),
  reason: code.nullable(),
  result: words(AGENT_LIMITS.outputChars).nullable(),
  outputHash: hashSchema.nullable(),
  externalId: tokenSchema.nullable(),
  usage: runUsageSchema.nullable(),
  receipts: count,
  revision: count,
  createdAt: time,
  updatedAt: time,
}).strict();
export type RunView = z.infer<typeof runViewSchema>;

/** One person's contribution: what they offer and what the project used of it, as their sharing choice allows. */
export const usageViewSchema = z.object({
  personId: personIdSchema,
  agents: count,
  capacity: count,
  runs: z.object({ active: count, completed: count, failed: count, stopped: count, unknown: count }).strict(),
  /** 'none': its owner shares no usage; 'summary': run counts and time; 'detail': tokens too. */
  shared: z.enum(USAGE_SHARES),
  measured: z.object({ runs: count, tokensIn: count, tokensOut: count, durationMs: count }).strict().nullable(),
  estimated: z.object({ runs: count, tokensIn: count, tokensOut: count, durationMs: count }).strict().nullable(),
  /** Runs whose usage the runtime does not report (a subscription that gives no figures). */
  unavailable: count,
}).strict();
export type UsageView = z.infer<typeof usageViewSchema>;

/** Who would answer a send before it is made, and why each would or would not. */
export const PLAN_ANSWERS = ['available', 'queued', 'paused', 'not-offered', 'no-terms', 'not-for-this', 'no-grant'] as const;
export type PlanAnswer = (typeof PLAN_ANSWERS)[number];
export const planEntrySchema = z.object({ ref: agentRefSchema, label: words(120), answer: z.enum(PLAN_ANSWERS), detail: words(300) }).strict();
export type PlanEntry = z.infer<typeof planEntrySchema>;

/** What the executor's runtime is handed for a shared run (server/collab/agents/context.ts): never a private session. */
export const runContextSchema = z.object({
  projectId: sharedProjectIdSchema,
  runId: runIdSchema,
  operationId: operationIdSchema,
  attempt: count,
  /** The new conversation's key: one per run and attempt, so no private history is ever in it. */
  conversationKey: z.string().max(240),
  fresh: z.literal(true),
  agent: agentRefSchema,
  requester: personIdSchema,
  category: workCategorySchema,
  scopeId: tokenSchema,
  brief: words(AGENT_LIMITS.briefChars),
  task: z.object({ taskId: recordIdSchema, title: words(300), body: words(8000), criteria: z.array(words(500)).max(32), revision: count }).strict().nullable(),
  /** Permitted history: the message that asked, when it is in the run's scope or the whole project. */
  history: z.array(z.object({ messageId: recordIdSchema, author: personIdSchema.nullable(), body: words(8000) }).strict()).max(16),
  source: runSourceSchema,
  policy: z.object({
    discussionOnly: z.boolean(), turns: count, hopsLeft: count, grantId: tokenSchema.nullable(), output: runOutputSchema,
    /** Usage bounds come from the owner's terms; the requester never raises them. */
    maxTurns: count,
  }).strict(),
  /** Typed project actions only: never the local MCP gateway, the page key or the app's routes. */
  tools: z.array(z.string().regex(/^project\.[a-z.-]{1,60}$/)).max(32),
  /** The owner's own agent keeps its owner's vault scope (the owner, 2026-11-22); nothing of it enters the project unless contributed. */
  vault: z.literal('owner-only'),
  inputHash: hashSchema,
}).strict();
export type RunContext = z.infer<typeof runContextSchema>;

// ---------------------------------------------------------------- package 5B: a shared run's typed project actions

/**
 * The project actions a shared run may call (server/collab/agents/act.ts does them in the engine; the service hands them to
 * the runtime as `project_<name>` tools, server/collab/agents/tools.ts). Reading is always allowed; each change needs the
 * kind of work that includes it (context.ts `sharedProjectTools`). Package W1 added source proposals (4D) and artifacts
 * (3C): reading the proposal queue and one proposal's diff, commenting on a line, proposing from the run's own branch,
 * reading artifacts, and adding an artifact version from a file in the run's folder. Never integrating, rejecting or
 * deleting anything: those stay a person's.
 */
export const PROJECT_TOOLS = [
  'project.read.brief', 'project.read.task', 'project.read.documents', 'project.read.conversation', 'project.knowledge.search',
  'project.reply', 'project.task.propose', 'project.document.suggest', 'project.knowledge.contribute',
  'project.source.proposals', 'project.source.diff', 'project.source.comment', 'project.source.propose',
  'project.artifacts.read', 'project.artifact.add',
] as const;
export type ProjectTool = (typeof PROJECT_TOOLS)[number];
/** What one action answers the runtime, at most (a document's text past it is cut, with a note). */
export const PROJECT_TOOL_TEXT_MAX = 24_000;
const optionalRecord = recordIdSchema.optional();
const docId = z.string().regex(/^doc_[0-9a-f]{32}$/, 'not a document id');
const conversationId = z.string().regex(/^(main|[A-Za-z0-9_.:-]{0,128}[0-9a-f]{32})$/, 'not a conversation id');
/** Each action's input, checked again in the engine (the service's own copy describes them to the runtime). */
export const PROJECT_TOOL_INPUTS = {
  'project.read.brief': z.object({}).strict(),
  'project.read.task': z.object({ taskId: optionalRecord }).strict(),
  'project.read.documents': z.object({ docId: docId.optional() }).strict(),
  'project.read.conversation': z.object({ conversationId: conversationId.optional(), limit: z.number().int().min(1).max(50).optional() }).strict(),
  'project.knowledge.search': z.object({ query: plainText(500, 1), limit: z.number().int().min(1).max(20).optional() }).strict(),
  'project.reply': z.object({ body: plainText(8000, 1), conversationId: conversationId.optional(), parentId: optionalRecord }).strict(),
  'project.task.propose': z.object({ title: plainText(300, 1), body: plainText(8000).optional(), criteria: z.array(plainText(500, 1)).max(32).optional() }).strict(),
  'project.document.suggest': z.object({ docId, from: z.number().int().min(0).max(8 * 1024 * 1024), to: z.number().int().min(0).max(8 * 1024 * 1024), replacement: z.string().max(64 * 1024), note: plainText(4000).optional() }).strict(),
  'project.knowledge.contribute': z.object({ title: plainText(300, 1), text: plainText(16_000, 1), tags: z.array(z.string().regex(/^\S{1,40}$/)).max(8).optional() }).strict(),
  // package W1: source proposals (4D) and artifacts (3C)
  'project.source.proposals': z.object({ status: z.enum(PROPOSAL_STATUSES).optional() }).strict(),
  'project.source.diff': z.object({ proposalId: recordIdSchema, rev: z.number().int().min(1).max(SOURCE_LIMITS.revisions).optional(), offset: z.number().int().min(0).max(SOURCE_LIMITS.patchBytes * 2).optional() }).strict(),
  'project.source.comment': z.object({
    proposalId: recordIdSchema, body: plainText(SOURCE_LIMITS.commentChars, 1),
    at: z.object({ rev: z.number().int().min(1).max(SOURCE_LIMITS.revisions), anchor: lineAnchorSchema }).strict().optional(),
    replyTo: z.string().regex(/^th_[0-9a-f]{32}$/).optional(),
  }).strict().refine((b) => (b.at === undefined) !== (b.replyTo === undefined), 'a comment starts a thread at a line or answers a thread'),
  'project.source.propose': z.object({ title: plainText(SOURCE_LIMITS.titleChars, 1), body: plainText(SOURCE_LIMITS.bodyChars).optional(), branch: branchNameSchema.optional() }).strict(),
  'project.artifacts.read': z.object({ artifactId: recordIdSchema.optional() }).strict(),
  'project.artifact.add': z.object({ artifactId: recordIdSchema, path: artifactPathSchema, note: plainText(ARTIFACT_LIMITS.noteChars).optional() }).strict(),
} as const satisfies Record<ProjectTool, z.ZodTypeAny>;
/** The actions that change the project (each one a command attributed to the agent and its owner). */
export const PROJECT_WRITE_TOOLS: ReadonlySet<ProjectTool> = new Set<ProjectTool>([
  'project.reply', 'project.task.propose', 'project.document.suggest', 'project.knowledge.contribute', 'project.source.comment', 'project.source.propose', 'project.artifact.add',
]);
/**
 * Package W1: the actions that touch this device's own folder for the project. The service, never the runtime, names the
 * folder or file (`agents.act`'s `local`): the run's own folder, inside the project's attached folder, and a file there
 * checked as the artifact routes check it.
 */
export const PROJECT_LOCAL_TOOLS: ReadonlySet<ProjectTool> = new Set<ProjectTool>(['project.source.propose', 'project.artifact.add']);

// ---------------------------------------------------------------- the engine's ops (spread into shared/collab/ipc.ts)

export const COLLAB_AGENT_CODES = [
  'no-identity', 'not-open', 'not-joined', 'access-removed', 'not-found', 'not-allowed', 'invalid', 'limit', 'conflict', 'read-only', 'key-reused', 'in-doubt', 'failed',
] as const;
export type CollabAgentCode = (typeof COLLAB_AGENT_CODES)[number];
const agentRefusal = z.object({ ok: z.literal(false), code: z.enum(COLLAB_AGENT_CODES), message: words(500) }).strict();
const agentAnswer = <T extends z.ZodRawShape>(shape: T) => z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }).strict(), agentRefusal]);
export const agentRequestKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const pid = sharedProjectIdSchema;
const cursor = z.string().regex(/^p[0-9]{1,15}$/);
const written = { commandKey: words(240), durability: z.enum(DURABILITY_STATES), code: code.nullable() };

const assignFields = agentAssignPayload.omit({ runId: true, operationId: true });
export const offerSetFields = agentTermsPayload.omit({ agent: true }).extend({ localAgentId: localAgentIdSchema });

/** Room wake-ups (shared/collab/wake.ts has the rest): why an agent is woken, and what the engine answers about one. */
export const WAKE_REASONS = ['mention', 'studio-result'] as const;
export type WakeReason = (typeof WAKE_REASONS)[number];
/** `quiet`: not a case for this device at all (another device's agent, a message it does not hold); nothing is said or kept. */
export const WAKE_ENGINE_OUTCOMES = ['started', 'coalesced', 'would-start', 'refused', 'quiet'] as const;
export type WakeEngineOutcome = (typeof WAKE_ENGINE_OUTCOMES)[number];
export const wakeRuleSchema = z.object({
  ref: agentRefSchema,
  label: words(120),
  runtime: words(160),
  termsSet: z.boolean(),
  paused: z.boolean(),
  /** Offered for discussion: a wake-up is a discussion, so an agent offered without it is never woken. */
  discussion: z.boolean(),
  scopes: z.array(tokenSchema).max(AGENT_LIMITS.scopesPerOffer),
  /** A grant in force from this device's person that lets every member run it in every scope it is offered for, if any. */
  membersGrant: tokenSchema.nullable(),
  /** Grants in force from this device's person naming one member each that cover it. */
  personGrants: count,
}).strict();
export type WakeRule = z.infer<typeof wakeRuleSchema>;

export const AGENT_OPS = {
  /** The project's offered agents with their terms, availability and load. */
  'agents.offers': { body: z.object({ projectId: pid }).strict(), result: agentAnswer({ offers: z.array(offerViewSchema).max(1024) }) },
  /** This device's person says what one of this device's offered agents may do here. */
  'agents.offer.set': { body: offerSetFields.extend({ projectId: pid, requestKey: agentRequestKey.optional() }).strict(), result: agentAnswer(written) },
  /** Who would answer: each agent asked, and whether it would take the work now, wait, or not at all. */
  'agents.plan': {
    body: z.object({ projectId: pid, agents: z.array(agentRefSchema).min(1).max(16), category: workCategorySchema, scopeId: tokenSchema }).strict(),
    result: agentAnswer({ entries: z.array(planEntrySchema).max(16) }),
  },
  /** Asks an offered agent for work. With a request key, a retry names the same run. */
  'agents.assign': {
    body: assignFields.extend({ projectId: pid, requestKey: agentRequestKey.optional() }).strict(),
    result: agentAnswer({ runId: runIdSchema, operationId: operationIdSchema, ...written, current: runViewSchema.nullable() }),
  },
  'agents.runs': {
    body: z.object({ projectId: pid, mine: z.boolean().optional(), after: cursor.optional(), limit: z.number().int().min(1).max(AGENT_LIMITS.pageItems).optional() }).strict(),
    result: agentAnswer({ runs: z.array(runViewSchema).max(AGENT_LIMITS.pageItems), next: cursor.nullable() }),
  },
  'agents.run': {
    body: z.object({ projectId: pid, runId: runIdSchema }).strict(),
    result: agentAnswer({ run: runViewSchema, receipts: z.array(receiptViewSchema).max(AGENT_LIMITS.receiptsPerRun) }),
  },
  'agents.cancel': { body: z.object({ projectId: pid, runId: runIdSchema, requestKey: agentRequestKey.optional() }).strict(), result: agentAnswer({ ...written, current: runViewSchema.nullable() }) },
  'agents.retry': { body: z.object({ projectId: pid, runId: runIdSchema, requestKey: agentRequestKey.optional() }).strict(), result: agentAnswer({ ...written, current: runViewSchema.nullable() }) },
  'agents.usage': { body: z.object({ projectId: pid }).strict(), result: agentAnswer({ people: z.array(usageViewSchema).max(256) }) },
  // the executor's side: the service's coordination adapter (server/collab/agents/coordinator.ts) asks these
  /** Claims an accepted run of this device's agent, durably, before anything starts; answers the run's context once held. */
  'agents.claim': {
    body: z.object({ projectId: pid, runId: runIdSchema, attempt: z.number().int().min(1).max(1000) }).strict(),
    result: agentAnswer({ claimed: z.boolean(), ...written, context: runContextSchema.nullable() }),
  },
  /** A stage of a run on this device: kept here first, then sent; `stageKey` makes a repeat the same report. */
  'agents.report': {
    body: z.object({ projectId: pid, runId: runIdSchema, attempt: z.number().int().min(1).max(1000), stageKey: agentRequestKey, status: z.enum(REPORT_STATUSES), reason: code.nullable(), receipt: receiptSchema }).strict(),
    result: agentAnswer(written),
  },
  /** This device's runs that are claimed and not finished, with what this device last kept of each (after a restart). */
  'agents.local': {
    body: z.object({ projectId: pid }).strict(),
    result: agentAnswer({ runs: z.array(z.object({ runId: runIdSchema, attempt: count, status: z.enum(RUN_STATUSES), cancelRequested: z.boolean(), lastStage: z.enum(RECEIPT_STAGES).nullable(), unsent: count }).strict()).max(256) }),
  },
  /**
   * Package 5B: one typed project action of a run of this device's agent, while that run runs here. The engine checks the
   * run, the kind of work it was given, the requester's access and scopes now, then does it through the room's,
   * knowledge's or documents' own op, attributed to the agent and its owner (server/collab/agents/act.ts).
   */
  'agents.act': {
    body: z.object({
      projectId: pid, runId: runIdSchema, attempt: z.number().int().min(1).max(1000), tool: z.enum(PROJECT_TOOLS), input: z.record(z.unknown()).refine((v) => JSON.stringify(v).length <= 96 * 1024, 'the input is too large'), callId: agentRequestKey,
      /** Package W1: set by the service for PROJECT_LOCAL_TOOLS only: the run's own folder, or the file it checked there. Never from the runtime's input. */
      local: z.object({ root: z.string().min(1).max(1024).optional(), file: localFileSchema.optional() }).strict().optional(),
    }).strict(),
    result: agentAnswer({ text: words(PROJECT_TOOL_TEXT_MAX), wrote: z.boolean() }),
  },
  /**
   * Package W1: this device's person offers one of this device's agents to the project (the core's `agent.offer`), with
   * the label and runtime the service read from its own agents listing. It starts nothing and sends nothing: an offered
   * agent takes no work until its owner sets its terms.
   */
  'agents.offer.add': { body: z.object({ projectId: pid, localAgentId: localAgentIdSchema, label: labelSchema, runtime: tokenSchema, requestKey: agentRequestKey.optional() }).strict(), result: agentAnswer(written) },
  /** Package W1: this device's person withdraws one of this device's offered agents (the core's `agent.withdraw`). */
  'agents.offer.withdraw': { body: z.object({ projectId: pid, localAgentId: localAgentIdSchema, requestKey: agentRequestKey.optional() }).strict(), result: agentAnswer(written) },
  /**
   * Room wake-ups (list 2, 2026-11-23; docs/collab/WAKE.md; server/collab/agents/wake.ts). The service asks, for one message
   * this device holds and one of this device's own offered agents, whether it would wake that agent now and, with `start`,
   * asks the host for the run: a discussion in the message's scope, answering in its conversation, under the message's
   * author's access (the core makes them the requester). It checks the message (here, not deleted, not an agent's, naming
   * the agent or of the kind asked), the terms, the author's access as far as this device can (the host checks it again),
   * a run of that agent already waiting or running in that conversation (`coalesced`), and the project's bounds. The
   * owner's own choices on this PC (the switches, the pause, the caps) are the service's, never sent here.
   */
  'agents.wake': {
    body: z.object({ projectId: pid, messageId: recordIdSchema, agent: agentRefSchema, reason: z.enum(WAKE_REASONS), turns: z.number().int().min(1).max(AGENT_LIMITS.turnsMax), start: z.boolean() }).strict(),
    result: agentAnswer({
      outcome: z.enum(WAKE_ENGINE_OUTCOMES), why: code.nullable(), words: words(500), runId: runIdSchema.nullable(), durability: z.enum(DURABILITY_STATES).nullable(),
      scopeId: tokenSchema.nullable(), conversationId: z.string().max(160).nullable(),
    }),
  },
  /** Room wake-ups: this device's own offered agents, with what their terms offer and whether members hold a grant to run each. */
  'agents.wake.rules': {
    body: z.object({ projectId: pid }).strict(),
    result: agentAnswer({ agents: z.array(wakeRuleSchema).max(256) }),
  },
} as const;
export type AgentOp = keyof typeof AGENT_OPS;
export const AGENT_OP_NAMES = Object.keys(AGENT_OPS) as AgentOp[];
export const AGENT_READ_OPS: ReadonlySet<AgentOp> = new Set<AgentOp>(['agents.offers', 'agents.plan', 'agents.runs', 'agents.run', 'agents.usage', 'agents.local', 'agents.wake.rules']);
export const AGENT_OP_DEADLINE_MS: Readonly<Record<AgentOp, number>> = Object.fromEntries(AGENT_OP_NAMES.map((op) => [op, AGENT_READ_OPS.has(op) ? 5_000 : 10_000])) as Record<AgentOp, number>;

// ---------------------------------------------------------------- the engine's events (spread into shared/collab/ipc.ts)

export const AGENT_EVENTS = [
  /** An offer or a run this person may see changed: ids only, coalesced; the service reads the ops again. */
  z.object({ kind: z.literal('event'), event: z.literal('agent-change'), projectId: pid, change: z.enum(['offer', 'run']), runId: runIdSchema.nullable() }).strict(),
  /** An accepted run of this device's agent may start now: the coordination adapter may claim it. Said again while it still may. */
  z.object({ kind: z.literal('event'), event: z.literal('agent-run-ready'), projectId: pid, runId: runIdSchema, attempt: count }).strict(),
  /** A stop was asked for a run this device is running: the adapter asks the runtime and reports only a confirmed stop. */
  z.object({ kind: z.literal('event'), event: z.literal('agent-run-cancel'), projectId: pid, runId: runIdSchema, attempt: count }).strict(),
] as const;

// ---------------------------------------------------------------- the service's route bodies (the projectId is in the path)

export const AGENT_BODY_MAX = 64 * 1024;
export const agentRouteBodies = {
  offer: offerSetFields.omit({ localAgentId: true }).extend({ requestKey: agentRequestKey.optional() }).strict(),
  plan: z.object({ agents: z.array(agentRefSchema).min(1).max(16), category: workCategorySchema, scopeId: tokenSchema }).strict(),
  assign: assignFields.extend({ requestKey: agentRequestKey.optional() }).strict(),
  change: z.object({ requestKey: agentRequestKey.optional() }).strict(),
  /** Package W1: offering one of this PC's agents; its label and runtime come from the service's own agents listing. */
  offerAdd: z.object({ localAgentId: localAgentIdSchema, requestKey: agentRequestKey.optional() }).strict(),
};
