import { createHash } from 'node:crypto';
import { z } from 'zod/v4';

/**
 * Issue and release events (package D, 2026-11-19; docs/issues/notes/D.md): what the gateway reads from the service's
 * issue change feed, what a subscription selects and what one callback carries. Two names, so a subscriber chooses:
 * `issue.changed` for a project's issues (an issue, its evidence, the project's issue settings) and `release.changed` for
 * its versions, builds, releases and runtime facts. Each needs the issues_read scope; message events are unchanged.
 *
 * A callback carries ids and the kind of change only: never a title, a description, a note, a name or who made it. Its
 * reader reads the record with issues_read, where its access is checked again. A gap (the service restarted, or more
 * changed than it holds) is said as its own callback, kind "gap", so a reader knows to read again.
 */
export const ISSUE_CHANGED = 'issue.changed' as const;
export const RELEASE_CHANGED = 'release.changed' as const;
export const ISSUE_EVENT_NAMES = [ISSUE_CHANGED, RELEASE_CHANGED] as const;
export type IssueEventName = (typeof ISSUE_EVENT_NAMES)[number];
export const isIssueEventName = (name: unknown): name is IssueEventName => (ISSUE_EVENT_NAMES as readonly unknown[]).includes(name);

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const kind = z.enum(['issue', 'evidence', 'version', 'build', 'release', 'runtime', 'project']);
/** One change as the service's feed gives it (server/platform/mcp-issues.ts eventRecord). `actor` stays on the PC. */
export const issueEventRecord = z.object({
  seq: z.number().int().positive().safe(), at: z.iso.datetime({ offset: true }), projectId: id, kind, op: z.string().regex(/^[a-z.-]{1,40}$/),
  refs: z.object({ issueId: id.optional(), buildId: z.string().regex(/^[A-Za-z0-9:_-]{1,160}$/).optional(), releaseId: id.optional(), versionId: id.optional(), instanceId: id.optional() }).strict(),
  actor: z.object({ kind: z.enum(['owner', 'agent', 'assistant', 'import', 'collector']), id: z.string().max(200) }).strict().optional(),
}).strict();
export type IssueEventRecord = z.infer<typeof issueEventRecord>;

export const issueEventFilters = z.object({ project_id: id.optional(), all_projects: z.literal(true).optional() }).strict()
  .refine((f) => !!f.project_id !== !!f.all_projects, { message: 'Select one project, or all projects.' });
export type IssueEventFilters = z.infer<typeof issueEventFilters>;

export const issueEventPayload = z.object({
  // '*': a gap of a subscription to every project
  project_id: z.string().regex(/^(?:\*|[A-Za-z0-9_-]{1,160})$/), kind: z.enum([...kind.options, 'gap']), op: z.string().max(40),
  issue_id: id.nullable(), build_id: z.string().max(160).nullable(), release_id: id.nullable(), version_id: id.nullable(), instance_id: id.nullable(),
}).strict();
export type IssueEventPayload = z.infer<typeof issueEventPayload>;

const ISSUE_KINDS: readonly string[] = ['issue', 'evidence', 'project'];
export const eventNameOf = (record: Pick<IssueEventRecord, 'kind'>): IssueEventName => (ISSUE_KINDS.includes(record.kind) ? ISSUE_CHANGED : RELEASE_CHANGED);

/**
 * Whether one change goes to one subscription: its name and project match, and it was not this subscriber's own change (a
 * subscriber's write never wakes it: its owner principal is compared with the change's actor, kind assistant).
 */
export function matchesIssueEvent(name: IssueEventName, filters: IssueEventFilters, principal: string, record: IssueEventRecord): boolean {
  if (eventNameOf(record) !== name) return false;
  if (filters.project_id && filters.project_id !== record.projectId) return false;
  return !(record.actor?.kind === 'assistant' && record.actor.id === principal);
}

/** The same change of the same run has the same event id, after a retry, a replay or a second subscription's copy. */
export function issueEvent(name: IssueEventName, epoch: string, record: IssueEventRecord, cursor: string) {
  return {
    eventId: `evt_${createHash('sha256').update(`${name}:${epoch}:${record.seq}`).digest('hex')}`,
    name, timestamp: record.at,
    data: issueEventPayload.parse({ project_id: record.projectId, kind: record.kind, op: record.op, issue_id: record.refs.issueId ?? null, build_id: record.refs.buildId ?? null, release_id: record.refs.releaseId ?? null, version_id: record.refs.versionId ?? null, instance_id: record.refs.instanceId ?? null }),
    cursor,
  };
}

/** A gap said once per subscription and per position it was found at: some changes of a project may have been missed. */
export function gapEvent(name: IssueEventName, subscription: string, filters: IssueEventFilters, from: string, to: string, at: string) {
  return {
    eventId: `evt_${createHash('sha256').update(`${name}:gap:${subscription}:${from}:${to}`).digest('hex')}`,
    name, timestamp: at,
    data: issueEventPayload.parse({ project_id: filters.project_id ?? '*', kind: 'gap', op: 'missed', issue_id: null, build_id: null, release_id: null, version_id: null, instance_id: null }),
    cursor: to,
  };
}

const settings = {
  type: 'object',
  properties: {
    project_id: { type: 'string', description: 'One project\'s id (issues_read action "projects" lists them). Specify a project, or all projects.' },
    all_projects: { type: 'boolean', description: 'Set to true for every project; omit project_id.' },
  },
  required: [],
  additionalProperties: false,
};
export const issueChangedDefinition = {
  name: ISSUE_CHANGED,
  description: 'An issue in a Lattice Aspect project changed: created, edited, moved, linked, reported on, verified, or its evidence changed. Ids and the kind of change only; read it with issues_read. Your own changes are not sent to you. kind "gap" means some changes may have been missed: read the project again.',
  delivery: ['webhook'], inputSchema: settings, payloadSchema: z.toJSONSchema(issueEventPayload, { target: 'draft-7' }),
};
export const releaseChangedDefinition = {
  name: RELEASE_CHANGED,
  description: 'A planned version, build, release or runtime fact of a Lattice Aspect project was recorded or changed. Ids and the kind of change only; read it with issues_read (versions, builds, releases, runtime). kind "gap" means some changes may have been missed.',
  delivery: ['webhook'], inputSchema: settings, payloadSchema: z.toJSONSchema(issueEventPayload, { target: 'draft-7' }),
};
