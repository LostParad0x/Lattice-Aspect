import path from 'node:path';
import { ZodError as ZodV4Error } from 'zod/v4';
import { ZodError as ZodV3Error } from 'zod/v3';
import type { AppContext } from '../app.js';
import type { HostTool } from '../agents/managed/host-tools.js';
import type { TurnScope } from '../agents/managed/network-grants.js';
import { redactMcpText } from '../lib/mcp-text.js';
import { coded, type ErrWithCode } from '../lib/http.js';
import { takesAppTools } from '../vault/agent-tools.js';
import { runsTrusted } from '../../shared/access.js';
import type { ManagedAction, ManagedSession } from '../../shared/unified.js';
import {
  describeSource, effectiveMembership, fixReportSchema, issueCreateSchema, issueLinkSchema, issueTransitionSchema, issueUpdateSchema, parseIssueKey,
  verificationInputSchema, versionCreateSchema, versionUpdateSchema,
  type BuildRecord, type IssueActor, type IssueChangeEvent, type IssueDetail, type IssueListItem, type IssueProjectSummary, type PlannedVersion, type ReleaseRecord,
} from '../../shared/issues.js';
import {
  ISSUE_TOOL_COMPACT_DESCRIPTIONS, ISSUE_TOOL_DESCRIPTIONS, ISSUE_TOOL_LIMITS, ISSUE_TOOL_NOTICE, issueReadResult, issueToolHelp, issueWriteResult, issuesReadCompactInput,
  issuesReadInput, issuesWriteCompactInput, issuesWriteInput,
  type IssueToolName, type IssueToolResult, type IssuesReadInput, type IssuesWriteInput,
} from '../../shared/issue-tools.js';
import type { IssueService } from './service.js';
import { notesFor } from './notes.js';
import { CheckoutSources, type CheckoutSource } from './checkout-source.js';

/**
 * The issue tools for agents and assistants (package D, 2026-11-19; shared/issue-tools.ts, docs/issues/notes/D.md): one
 * toolset, run for three kinds of caller through the one domain service (BUILD-RECORD rule 2):
 *
 * - a managed agent in its turn (issueToolsFor, as Agentic OS's own tools: host-tools.ts), whose actor is
 *   `{ kind: 'agent', id: <its session>, via: 'managed-tool' }` and whose projects are its own and its teams' (every
 *   project when it runs Trusted, as its other tools do);
 * - an external assistant through the MCP gateway (server/platform/mcp-issues.ts), `{ kind: 'assistant', id: <the
 *   client the gateway authenticated>, via: 'mcp' }`, every project, at the level the owner set for it;
 * - the owner by voice (server/voice/actions.ts), `{ kind: 'owner', via: 'voice' }`, reading and filing only.
 *
 * The caller is made from the server's own records at every call (`IssueCaller`), never from a tool argument: the input
 * schemas are strict and have no field for an actor, a provenance or a trust level. Every record and every piece of
 * evidence is looked up inside a project this caller may see, and one outside it is "not found", the same answer as one
 * that does not exist. So are both issues of `link_issue` (2026-11-21, the owner: "Build the link action now"), which links two
 * issues the caller may see as blocking, whatever their projects, and is not offered by voice; and `get` lists an issue's
 * linked issues only from the caller's projects. The service decides the provenance from the actor's kind, so an agent's checks
 * are its report and never an observed check, build membership, install or running state; and no operation here builds,
 * restarts, installs, publishes, sends a message or starts an agent.
 */

export interface IssueCaller {
  kind: 'agent' | 'assistant' | 'owner';
  /** Who the change is recorded as, made now from the server's records. */
  actor(): IssueActor;
  /** The projects this caller may read and change now; 'all' for every project. Asked at every call. */
  projects(): ReadonlySet<string> | 'all';
  /** The teams whose tasks it may link or name in a report; 'all' for every team. */
  teams(): ReadonlySet<string> | 'all';
  /** Throws (coded) when this caller may not read, or act, now: revoked, archived, turned off. Asked at every call. */
  check(action: 'read' | 'act', tool: IssueToolName, ref: string): void;
  /** A managed turn's own task, which a report on an issue linked to it carries. */
  turnTask?: { teamId: string; taskId: string };
}

export interface IssueToolDeps {
  issues: IssueService | undefined;
  /** What a caller is told while the issues module is off. */
  offText: () => string;
  /** G1: a registered project's checkout source, read by the service (checkout-source.ts); absent, `source` is refused. */
  source?: (projectId: string) => Promise<CheckoutSource>;
}

const LIMIT = ISSUE_TOOL_LIMITS;
/** Redacted before it is cut (the gateway's own redactor: credentials, bearer tokens, gateway keys, control characters but
 * line breaks and tabs), then cut to `max` with an ellipsis. Links and paths stay: an issue's words are the owner's. */
function clip(value: string | undefined | null, max: number): string {
  const s = redactMcpText(String(value ?? ''));
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
const clipOrNull = (value: string | undefined | null, max: number): string | null => (value ? clip(value, max) : null);
const actorView = (a: IssueActor) => ({ kind: a.kind, label: clip(a.label, 160), via: a.via });
const offsetOf = (cursor: string | undefined): number => (cursor && /^\d{1,7}$/.test(cursor) ? Number(cursor) : 0);
const pageOf = (total: number, offset: number, limit: number) => ({ total, next_cursor: offset + limit < total ? String(offset + limit) : null });

// ---------------------------------------------------------------- callers

/**
 * A managed agent, read from its live record at every call: an archived or removed agent can do nothing. Its projects are
 * its own project and those of the teams it is an active member of; Trusted (runsTrusted), every project, as its other
 * tools reach everything. Its teams are the teams it is a member of (Trusted: every team).
 */
export function agentCaller(ctx: Pick<AppContext, 'agents' | 'rooms'>, sessionId: string, turn?: TurnScope): IssueCaller {
  const live = (): ManagedSession => {
    let s: ManagedSession | undefined;
    try { s = ctx.agents.managed?.get(sessionId); } catch { s = undefined; }
    if (!s || s.archivedAt) throw coded('This agent is archived or no longer exists, so it has no issue tools now. Nothing was read or changed.', 'FORBIDDEN');
    return s;
  };
  return {
    kind: 'agent',
    actor: () => { const s = live(); return { kind: 'agent', id: s.id, label: clip(s.title || 'An agent', 120), via: 'managed-tool' }; },
    projects: () => agentProjects(ctx, live()),
    teams: () => { const s = live(); return runsTrusted(s.provider, s.config) ? 'all' : new Set(memberTeams(ctx, s)); },
    check: () => { live(); },
    ...(turn?.teamId && turn.taskId ? { turnTask: { teamId: turn.teamId, taskId: turn.taskId } } : {}),
  };
}
function memberTeams(ctx: Pick<AppContext, 'rooms'>, s: Pick<ManagedSession, 'id'>): string[] {
  try { return ctx.rooms.teams.members().filter((m) => m.sessionId === s.id && !m.archived).map((m) => m.teamId); } catch { return []; }
}
/** A managed agent's projects, from its record: its own and its teams'; Trusted, every project. */
function agentProjects(ctx: Pick<AppContext, 'rooms'>, s: Pick<ManagedSession, 'id' | 'provider' | 'config' | 'projectId'>): ReadonlySet<string> | 'all' {
  if (runsTrusted(s.provider, s.config)) return 'all';
  const out = new Set<string>(s.projectId ? [s.projectId] : []);
  for (const teamId of memberTeams(ctx, s)) { try { const p = ctx.rooms.teams.team(teamId).projectId; if (p) out.add(p); } catch { /* a team gone since */ } }
  return out;
}

const sees = (projects: ReadonlySet<string> | 'all', id: string) => projects === 'all' || projects.has(id);

// ---------------------------------------------------------------- views

function rowView(e: IssueListItem): z_IssueRow {
  return { id: e.id, key: clip(e.key, 20), project_id: e.projectId, project_name: clip(e.projectName, 200), title: clip(e.title, 200), type: e.type, priority: e.priority, status: e.status, labels: e.labels.slice(0, 20).map((l) => clip(l, 40)), target_version: e.targetVersionId ?? null, revision: e.revision, updated_at: e.updatedAt, attempt: e.attempt ?? null, evidence: e.evidence, archived: e.archived };
}
type z_IssueRow = NonNullable<IssueToolResult['issues']>[number];

function rowOfDetail(d: IssueDetail): z_IssueRow {
  const i = d.issue, att = i.attempts.find((a) => a.id === i.currentAttemptId) ?? i.attempts.at(-1);
  return { id: i.id, key: clip(d.key, 20), project_id: i.projectId, project_name: clip(d.projectName, 200), title: clip(i.title, 200), type: i.type, priority: i.priority, status: i.status, labels: i.labels.slice(0, 20).map((l) => clip(l, 40)), target_version: i.targetVersionId ?? null, revision: i.revision, updated_at: i.updatedAt, attempt: att?.state ?? null, evidence: i.evidence.filter((e) => !e.removed).length, archived: !!i.archived };
}

function detailView(issues: IssueService, d: IssueDetail, caller: IssueCaller): NonNullable<IssueToolResult['issue']> {
  const i = d.issue, v = d.verification;
  const evidence = issues.listEvidence(i.projectId, i.id, { agent: true });
  // linked issues as `list` treats records: one in a project this caller may not see is left out and not counted
  const projects = caller.projects(), linked = issues.linkedIssues(i).filter((l) => sees(projects, l.projectId));
  const affected = i.affected ? [i.affected.buildLabel ?? i.affected.buildId, i.affected.instanceId && `on ${i.affected.instanceId}`, i.affected.environment && `(${i.affected.environment})`].filter(Boolean).join(' ') : '';
  return {
    ...rowOfDetail(d),
    description: clip(i.description, LIMIT.description), description_chars: i.description.length,
    expected: clipOrNull(i.details.expected, LIMIT.detail), actual: clipOrNull(i.details.actual, LIMIT.detail), repro: clipOrNull(i.details.repro, LIMIT.detail),
    acceptance: i.details.acceptance.slice(0, 20).map((c) => clip(c, 500)), release_note: clipOrNull(i.releaseNote, 2000), affected: affected ? clip(affected, 300) : null,
    status_reason: i.statusReason ? clip(`${i.statusReason.kind}: ${i.statusReason.text}`, 1000) : null,
    resolution: i.resolution ?? null, duplicate_of: i.duplicateOf ?? null, created_by: actorView(i.createdBy), created_at: i.createdAt,
    summary: d.labels.slice(0, 20).map((l) => clip(l, 300)),
    verification: {
      state: v.state, label: clip(v.label, 200), provenance: v.provenance ?? null, owner_accepted: v.ownerAccepted, waived: v.waived,
      applicable: v.applicable.length, stale: v.stale.length, failed: v.failed.length,
      recent: [...v.applicable, ...v.stale].sort((a, b) => b.at.localeCompare(a.at)).slice(0, LIMIT.verifications).map((r) => ({ id: r.id, attempt_id: r.attemptId, kind: r.kind, method: clip(r.method, 600), result: r.result, provenance: r.provenance, by: actorView(r.performer), at: r.at, summary: clipOrNull(r.summary, LIMIT.excerpt) })),
    },
    availability: {
      builds: d.availability.builds.slice(-LIMIT.builds).map((b) => ({ build_id: clip(b.buildId, 160), label: clip(b.label, 20), built_at: b.builtAt, attempt_number: b.attemptNumber, current: b.current, certainty: b.certainty, basis: b.basis, provenance: b.provenance })),
      instances: d.availability.instances.slice(0, LIMIT.instances).map((x) => ({ instance_id: x.instanceId, label: clip(x.label, 120), freshness: x.freshness, last_build: x.last?.buildId ? clip(x.last.buildId, 160) : null, last_build_label: x.last?.buildLabel ? clip(x.last.buildLabel, 20) : null, last_at: x.last?.at ?? null, last_provenance: x.last?.provenance ?? null, running_fix: x.runningFix })),
    },
    current_attempt: i.currentAttemptId ?? null,
    attempts: i.attempts.slice(-LIMIT.attempts).reverse().map((a) => ({ id: a.id, number: a.number, state: a.state, reported_by: a.reportedBy ? actorView(a.reportedBy) : null, provenance: a.provenance ?? null, cause: clipOrNull(a.cause, LIMIT.detail), changes: a.changes.length, source: a.source ? clip(describeSource(a.source), 300) : null, limitations: clipOrNull(a.limitations, LIMIT.detail), release_note: clipOrNull(a.releaseNote, LIMIT.detail), regression: !!a.regression })),
    attempts_total: i.attempts.length,
    evidence_items: evidence.slice(0, LIMIT.evidence).map((e) => ({ id: e.id, kind: e.kind, name: clip(e.name, 120), provenance: e.provenance, available: e.available, removed: !!e.removed, file: e.blob ? { type: clip(e.blob.type, 120), bytes: e.blob.bytes } : null, excerpt: e.text ? clip(e.text.replace(/\s+/g, ' '), LIMIT.excerpt) : null, excerpt_chars: i.evidence.find((x) => x.id === e.id)?.text?.length ?? 0 })),
    tasks: d.tasks.slice(0, LIMIT.tasks).map((t) => ({ team_id: t.teamId, task_id: t.taskId, team_name: clip(t.teamName, 200), number: t.number ?? null, title: clip(t.title, 200), status: t.status ? clip(t.status, 40) : null, gone: t.gone })),
    tasks_total: d.tasks.length,
    links: linked.slice(0, LIMIT.links).map((l) => ({ key: clip(l.key, 20), relation: l.relation, title: clip(l.title, 200), status: l.status })),
    links_total: linked.length,
  };
}

const versionRow = (v: PlannedVersion) => ({ id: v.id, label: clip(v.label, 60), state: v.state, revision: v.revision, updated_at: v.updatedAt, notes_draft: clip(v.notesDraft, LIMIT.notes), notes_chars: v.notesDraft.length });
const buildRow = (b: BuildRecord) => ({ build_id: clip(b.buildId, 160), label: clip(b.label, 20), built_at: b.builtAt, provenance: b.provenance, commit: b.source.commit ? clip(b.source.commit, 64) : null, dirty: b.source.dirty ?? null, holds: effectiveMembership(b).filter((m) => m.certainty !== 'excluded').length });
const releaseView = (r: ReleaseRecord, labels: Map<string, string>) => ({ id: r.id, label: clip(r.label, 60), channel: clip(r.channel, 60), state: r.state, revision: r.revision, builds: r.buildIds.slice(0, 50).map((b) => clip(labels.get(b) ?? b, 20)), notes_draft: clip(r.notes.draft, LIMIT.notes), notes_draft_chars: r.notes.draft.length, notes_draft_revision: r.notes.draftRevision, finalized: r.notes.finalized ? { text: clip(r.notes.finalized.text, LIMIT.notes), chars: r.notes.finalized.text.length, revision: r.notes.finalized.revision, at: r.notes.finalized.at } : null });
const projectView = (p: IssueProjectSummary) => ({ id: p.projectId, name: clip(p.name, 200), prefix: clip(p.prefix, 8), archived: p.archived, registered: p.registered, open: p.counts.open, total: p.counts.total });

/** A change event as a caller may see it: ids and the kind of change only, never a title or content. */
export function changeView(e: IssueChangeEvent, me: IssueActor) {
  return { seq: e.seq, at: e.at, project_id: e.projectId, kind: e.kind, op: clip(e.op, 40), issue_id: e.refs.issueId ?? null, build_id: e.refs.buildId ? clip(e.refs.buildId, 160) : null, release_id: e.refs.releaseId ?? null, version_id: e.refs.versionId ?? null, instance_id: e.refs.instanceId ?? null, by_you: !!e.actor && e.actor.kind === me.kind && e.actor.id === me.id };
}

// ---------------------------------------------------------------- the toolset

class Refusal extends Error { constructor(readonly code: string, message: string, readonly currentRevision?: number) { super(message); } }

/** A domain refusal as an ordinary answer: what was refused and why, in the service's own words. */
function refusalOf(error: unknown): Refusal | undefined {
  if (error instanceof Refusal) return error;
  if (error instanceof ZodV3Error || error instanceof ZodV4Error) return new Refusal('BAD_REQUEST', `Invalid input. ${(error.issues as Array<{ path: PropertyKey[]; message: string }>).slice(0, 5).map((i) => `${i.path.length ? i.path.map(String).join('.') : 'input'}: ${i.message}`).join('; ')}`.slice(0, 600));
  const e = error as ErrWithCode;
  if (e?.code === 'TURNED_OFF') return undefined;
  if (e?.code && ['CONFLICT', 'NOT_FOUND', 'BAD_REQUEST', 'FORBIDDEN', 'TOO_LARGE', 'GONE', 'UNAVAILABLE', 'MODULE_OFF'].includes(e.code)) {
    const current = e.current as { issue?: { revision?: unknown }; revision?: unknown } | undefined;
    const rev = typeof current?.issue?.revision === 'number' ? current.issue.revision : typeof current?.revision === 'number' ? current.revision : undefined;
    return new Refusal(e.code, clip(e.message, 1800), rev);
  }
  return undefined;
}

/**
 * Runs one call of either tool for one caller. Returns the answer, with `refused` set for a refusal the caller should read
 * (a stale revision, a record it may not see, a rule of the domain); throws only for what is not an answer: the caller
 * may not act at all now (TURNED_OFF, an archived agent) and a fault of the service. The answer is checked against its
 * own schema before it leaves, so its bounds hold whatever the records hold.
 */
export function runIssueTool(deps: IssueToolDeps, caller: IssueCaller, tool: IssueToolName, raw: unknown, ref: string, pre: Pre = {}): IssueToolResult {
  const reading = tool === 'issues_read', parsed = (reading ? issuesReadInput : issuesWriteInput).safeParse(raw ?? {});
  // each tool's own answer shape: a write's answer can hold nothing a read returns, and the other way round
  const shape = reading ? issueReadResult : issueWriteResult, actions = shape.shape.action.options as readonly string[];
  const asked = raw && typeof raw === 'object' && typeof (raw as { action?: unknown }).action === 'string' ? (raw as { action: string }).action : '';
  const known = (actions.includes(asked) ? asked : actions[0]) as IssueToolResult['action'];
  const base = (a: IssueToolResult['action']) => ({ action: a, refused: null, code: null, notice: ISSUE_TOOL_NOTICE });
  caller.check(reading ? 'read' : 'act', tool, ref);
  try {
    if (!parsed.success) throw parsed.error;
    if (!deps.issues) throw new Refusal('MODULE_OFF', deps.offText());
    const out = reading ? read(deps.issues, caller, parsed.data as IssuesReadInput, pre) : write(deps.issues, caller, parsed.data as IssuesWriteInput, pre);
    return shape.parse({ ...base(parsed.data.action), ...out }) as IssueToolResult;
  } catch (error) {
    const r = refusalOf(error);
    if (!r) throw error;
    return shape.parse({ ...base(known), refused: r.message, code: r.code, ...(!reading && r.currentRevision !== undefined ? { current_revision: r.currentRevision } : {}) }) as IssueToolResult;
  }
}

/** What an asynchronous read handed the synchronous toolset: the checkout's source, read by the service before the call. */
interface Pre { checkout?: { projectId: string; source: CheckoutSource } }

/**
 * runIssueTool for the callers that can wait (a managed turn's host tools, the gateway): the two uses of a checkout's source
 * (`source`, and `report_resolution` with `source_from_checkout`) read it first, through the service's bounded reader, and
 * only for a project this caller may see (the same "not found" otherwise); everything else is runIssueTool as it is.
 */
export async function runIssueToolAsync(deps: IssueToolDeps, caller: IssueCaller, tool: IssueToolName, raw: unknown, ref: string): Promise<IssueToolResult> {
  const reading = tool === 'issues_read', parsed = (reading ? issuesReadInput : issuesWriteInput).safeParse(raw ?? {});
  if (!parsed.success || !deps.issues || !deps.source) return runIssueTool(deps, caller, tool, raw, ref);
  let projectId: string | undefined;
  try {
    if (reading && parsed.data.action === 'source') { caller.check('read', tool, ref); projectId = needProject(deps.issues, caller, parsed.data.project); }
    else if (!reading && parsed.data.action === 'report_resolution' && (parsed.data as IssuesWriteInput).source_from_checkout) {
      caller.check('act', tool, ref);
      // a retried request answers as the first did, never from a second reading of a checkout that has moved on since
      if (!deps.issues.idempotentDone('call', caller.actor(), (parsed.data as IssuesWriteInput).request_id)) projectId = findIssue(deps.issues, caller, (parsed.data as IssuesWriteInput).issue!, (parsed.data as IssuesWriteInput).project).projectId;
    }
  } catch (error) { if (!(error instanceof Refusal)) throw error; projectId = undefined; }
  if (!projectId) return runIssueTool(deps, caller, tool, raw, ref);
  return runIssueTool(deps, caller, tool, raw, ref, { checkout: { projectId, source: await deps.source(projectId) } });
}

/** The tools' reader of project checkouts, one per service: the scripts folder of the app this service runs from. */
const readers = new WeakMap<IssueService, CheckoutSources>();
export function checkoutSourceFor(ctx: Pick<AppContext, 'issues' | 'store' | 'config'>): ((projectId: string) => Promise<CheckoutSource>) | undefined {
  const issues = ctx.issues;
  if (!issues) return undefined;
  let r = readers.get(issues);
  if (!r) { r = new CheckoutSources({ module: path.join(ctx.config.appRoot, 'scripts', 'build-identity.mjs') }); readers.set(issues, r); }
  const reader = r;
  return async (projectId) => {
    const p = ctx.store.state.projects.find((x) => x.id === projectId);
    if (!p?.rootPath) return { clean: false, files: 0, at: new Date().toISOString(), reused: false, problem: 'This project has no folder registered in Lattice Aspect.' };
    return reader.of(p.rootPath);
  };
}

const sourceView = (projectId: string, s: CheckoutSource) => ({ project_id: projectId, commit: s.commit ? clip(s.commit, 64) : null, clean: s.clean, dirty: !s.clean, fingerprint: s.fingerprint ? clip(s.fingerprint, 160) : null, capture: s.capture ?? null, files: s.files, at: s.at, reused: s.reused, problem: s.problem ? clip(s.problem, 300) : null });

/** The issue as this caller may see it, by key or id, inside its projects; anything else is "not found". */
function findIssue(issues: IssueService, caller: IssueCaller, ref: string, project?: string): { projectId: string; id: string } {
  const projects = caller.projects();
  const candidates = project ? [project] : issues.projects().map((p) => p.projectId);
  const visible = candidates.filter((p) => sees(projects, p));
  const key = parseIssueKey(ref);
  for (const pid of visible) {
    try {
      const i = key && !ref.includes('_') ? issues.resolveKey(ref, pid) : issues.get(pid, ref);
      return { projectId: i.projectId, id: i.id };
    } catch { /* not in this project */ }
  }
  throw new Refusal('NOT_FOUND', 'Issue not found.');
}
function needProject(issues: IssueService, caller: IssueCaller, project: string | undefined): string {
  if (!project || !sees(caller.projects(), project) || !issues.projects().some((p) => p.projectId === project)) throw new Refusal('NOT_FOUND', 'Project not found.');
  return project;
}

function read(issues: IssueService, caller: IssueCaller, a: IssuesReadInput, pre: Pre = {}): Partial<IssueToolResult> {
  const limit = a.limit ?? LIMIT.page, offset = offsetOf(a.cursor), projects = caller.projects();
  switch (a.action) {
    case 'help':
      return { help: clip(issueToolHelp(a.topic), LIMIT.help) };
    case 'source': {
      const pid = needProject(issues, caller, a.project);
      if (!pre.checkout || pre.checkout.projectId !== pid) throw new Refusal('UNAVAILABLE', 'A checkout\'s source is read only through a managed turn or the MCP gateway. Nothing was read.');
      return { source: sourceView(pid, pre.checkout.source) };
    }
    case 'release_notes': {
      const pid = needProject(issues, caller, a.project);
      const v = notesFor(issues).draftForRelease(pid, a.release!);
      return { release_notes: { release_id: v.release.id, label: clip(v.release.label, 60), state: v.release.state, revision: v.release.revision, notes_revision: v.notesRevision, frozen: v.frozen, builds: v.doc.builds.slice(0, 50).map((b) => clip(b.label, 20)), items: v.doc.items.slice(0, LIMIT.notesItems).map((i) => ({ issue_id: i.issueId, key: clip(i.key, 20), title: clip(i.title, 200), included: i.included, certainty: i.certainty, note: clipOrNull(i.note, 2000), wording: clipOrNull(i.text, 2000), missing_note: i.missingNote })), items_total: v.doc.items.length, dropped: v.doc.dropped.length } };
    }
    case 'projects':
      return { projects: issues.projects().filter((p) => sees(projects, p.projectId)).slice(0, 200).map(projectView) };
    case 'list': {
      const q = { ...(a.status ? { status: a.status } : {}), ...(a.type ? { type: a.type } : {}), ...(a.query ? { text: a.query } : {}), ...(a.version ? { targetVersionId: a.version } : {}) };
      if (a.project || projects !== 'all') {
        // one project, or the caller's own projects merged: each read whole from its index (bounded per project), then paged
        const ids = a.project ? [needProject(issues, caller, a.project)] : issues.projects().map((p) => p.projectId).filter((p) => sees(projects, p));
        const rows: IssueListItem[] = [];
        for (const pid of ids) for (let cursor: string | undefined = '0'; cursor !== undefined;) { const pageRows = issues.list({ ...q, projectId: pid, cursor, limit: 200 }); rows.push(...pageRows.items); cursor = pageRows.nextCursor; }
        rows.sort((x, y) => y.updatedAt.localeCompare(x.updatedAt) || x.id.localeCompare(y.id));
        return { issues: rows.slice(offset, offset + limit).map(rowView), page: pageOf(rows.length, offset, limit) };
      }
      const page = issues.list({ ...q, cursor: String(offset), limit });
      return { issues: page.items.map(rowView), page: pageOf(page.total, offset, limit) };
    }
    case 'get': {
      const t = findIssue(issues, caller, a.issue!, a.project);
      return { issue: detailView(issues, issues.detail(t.projectId, t.id), caller) };
    }
    case 'brief': {
      const t = findIssue(issues, caller, a.issue!, a.project);
      return { brief: clip(issues.brief(t.projectId, t.id), LIMIT.brief) };
    }
    case 'evidence': {
      const t = findIssue(issues, caller, a.issue!, a.project);
      // looked up on this issue only: an id of another issue's evidence is "not found" here
      const e = issues.listEvidence(t.projectId, t.id, { agent: true }).find((x) => x.id === a.evidence);
      if (!e) throw new Refusal('NOT_FOUND', 'Evidence not found on this issue.');
      if (e.removed) throw new Refusal('GONE', 'This evidence was removed; only its record is kept.');
      if (!e.blob && e.text !== undefined) {
        const page = issues.evidenceExcerpt(t.projectId, t.id, e.id, { offset: a.offset ?? 0, max: LIMIT.evidencePage });
        return { evidence: { id: e.id, kind: e.kind, name: clip(e.name, 120), text: clip(page.text, LIMIT.evidencePage), offset: page.offset, total: page.total, next_offset: page.more ? page.offset + LIMIT.evidencePage : null, file: null } };
      }
      // a file is described and never sent: its bytes stay with the issue, for the owner's page to open
      return { evidence: { id: e.id, kind: e.kind, name: clip(e.name, 120), text: null, offset: 0, total: 0, next_offset: null, file: e.blob ? { type: clip(e.blob.type, 120), bytes: e.blob.bytes } : null } };
    }
    case 'versions': {
      const pid = needProject(issues, caller, a.project);
      if (a.version) {
        const v = issues.versionView(pid, a.version);
        return { version: { version: versionRow(v.version), planned: v.planned.slice(0, LIMIT.planned).map(rowView), planned_total: v.planned.length, built: v.built.slice(-LIMIT.builds).map((b) => ({ build_id: clip(b.buildId, 160), label: clip(b.label, 20), built_at: b.builtAt, holds: b.membership.filter((m) => m.certainty !== 'excluded').length })), releases: v.releases.slice(0, LIMIT.builds).map((r) => ({ id: r.id, label: clip(r.label, 60), channel: clip(r.channel, 60), state: r.state })) } };
      }
      const all = [...issues.versions(pid)].reverse();
      return { versions: all.slice(offset, offset + limit).map(versionRow), page: pageOf(all.length, offset, limit) };
    }
    case 'builds': {
      const pid = needProject(issues, caller, a.project);
      if (a.build) {
        const b = issues.build(pid, a.build), members = effectiveMembership(b);
        return { build: { ...buildRow(b), membership: members.slice(0, LIMIT.membership).map((m) => ({ issue_id: m.issueId, issue_key: clip(m.issueKey, 20), attempt_number: m.attemptNumber, certainty: m.certainty, basis: m.basis, why: clip(m.why, LIMIT.why), corrected: !!m.corrected })), membership_total: members.length } };
      }
      const all = issues.listBuilds(pid);
      return { builds: all.slice(offset, offset + limit).map(buildRow), page: pageOf(all.length, offset, limit) };
    }
    case 'releases': {
      const pid = needProject(issues, caller, a.project);
      const labels = new Map(issues.listBuilds(pid).map((b) => [b.buildId, b.label]));
      const all = [...issues.listReleases(pid)].reverse();
      return { releases: all.slice(offset, offset + limit).map((r) => releaseView(r, labels)), page: pageOf(all.length, offset, limit) };
    }
    case 'runtime': {
      const pid = needProject(issues, caller, a.project);
      return { instances: issues.runtime(pid).instances.slice(0, LIMIT.instances).map((x) => ({ instance_id: x.instanceId, label: clip(x.label, 120), freshness: x.freshness, current_build: x.current ? clip(x.current.buildId, 160) : null, last_build: x.last?.buildId ? clip(x.last.buildId, 160) : null, last_at: x.last?.at ?? null, last_provenance: x.last?.provenance ?? null, last_verified: !!x.last?.verified, install: x.install ? { expected_build: clip(x.install.expectedBuildId, 160), outcome: x.install.outcome, last_stage: x.install.stages.at(-1)!.stage } : null })) };
    }
    case 'changes': {
      if (a.project) needProject(issues, caller, a.project);
      const w = issues.changeWindow(), me = caller.actor();
      let after = Math.max(w.oldest - 1, w.head - limit), gap = false;
      if (a.cursor) {
        const m = /^([a-f0-9-]{36}):(\d{1,15})$/.exec(a.cursor);
        if (!m) throw new Refusal('BAD_REQUEST', 'That is not a changes cursor: pass the cursor a changes answer gave.');
        // another run's cursor (the service restarted), one ahead of this run, or one older than what is held: some changes
        // were missed. The answer says gap: true and starts from the oldest held, so the reader re-reads what it cares about
        const seq = Number(m[2]);
        if (m[1] !== w.epoch || seq > w.head || seq < w.oldest - 1) { gap = true; after = w.oldest - 1; } else after = seq;
      }
      const mine = issues.changesSince(after).events.filter((e) => sees(projects, e.projectId) && (!a.project || e.projectId === a.project));
      const shown = mine.slice(0, limit), more = mine.length > shown.length;
      const cursor = `${w.epoch}:${more ? shown.at(-1)!.seq : w.head}`;
      return { changes: shown.map((e) => changeView(e, me)), cursor, gap, page: { total: mine.length, next_cursor: more ? cursor : null } };
    }
  }
}

/**
 * A write, once per request id for this caller: the id is bound to the whole request (its action and every field) before
 * the action runs, so reusing it for anything else, another action included, is refused; the same request again answers
 * as the first did, each action itself being idempotent underneath (the service's creates and reports by key, its edits
 * through IssueService.idempotent).
 */
function write(issues: IssueService, caller: IssueCaller, a: IssuesWriteInput, pre: Pre = {}): Partial<IssueToolResult> {
  const run = () => writeOnce(issues, caller, a, pre);
  // a report whose source the service read from the checkout replays from the record, never from a second reading of a
  // checkout that may have moved on since (which would read as another request)
  const replay = a.action === 'report_resolution' && a.source_from_checkout ? () => { const t = findIssue(issues, caller, a.issue!, a.project), d = issues.detail(t.projectId, t.id); return { row: rowOfDetail(d), replayed: true as const, ...(d.issue.currentAttemptId ? { attempt_id: d.issue.currentAttemptId } : {}) }; } : run;
  return issues.idempotent('call', caller.actor(), a.request_id, a, run, replay).value;
}

function writeOnce(issues: IssueService, caller: IssueCaller, a: IssuesWriteInput, pre: Pre = {}): Partial<IssueToolResult> {
  const actor = caller.actor(), key = a.request_id;
  const done = (projectId: string, id: string, replayed: boolean, extra: Partial<IssueToolResult> = {}): Partial<IssueToolResult> => ({ row: rowOfDetail(issues.detail(projectId, id)), ...(replayed ? { replayed: true as const } : {}), ...extra });
  const teamOk = (teamId: string) => { const t = caller.teams(); if (t !== 'all' && !t.has(teamId)) throw new Refusal('NOT_FOUND', 'That task was not found in a team you may name.'); };
  switch (a.action) {
    case 'create': {
      const projectId = needProject(issues, caller, a.project);
      const input = issueCreateSchema.parse({ idempotencyKey: key, projectId, title: a.title, ...pick(a, { description: 'description', type: 'type', priority: 'priority', labels: 'labels', status: 'status', acceptance: 'acceptance', expected: 'expected', actual: 'actual', repro: 'repro', release_note: 'releaseNote' }), ...(a.target_version ? { targetVersionId: a.target_version } : {}) });
      const r = issues.create(input, actor);
      return done(projectId, r.issue.id, r.replayed);
    }
    case 'update': {
      const t = findIssue(issues, caller, a.issue!, a.project);
      const input = issueUpdateSchema.parse({ expectedRevision: a.expected_revision, ...pick(a, { title: 'title', description: 'description', type: 'type', priority: 'priority', labels: 'labels', acceptance: 'acceptance', expected: 'expected', actual: 'actual', repro: 'repro', release_note: 'releaseNote', technical_resolution: 'technicalResolution' }), ...(a.target_version !== undefined ? { targetVersionId: a.target_version } : {}) });
      const r = issues.idempotent('update', actor, key, { ...t, input }, () => issues.update(t.projectId, t.id, input, actor), () => issues.get(t.projectId, t.id));
      return done(t.projectId, t.id, r.replayed);
    }
    case 'transition': {
      const t = findIssue(issues, caller, a.issue!, a.project);
      const dup = a.duplicate_of ? findIssue(issues, caller, a.duplicate_of) : undefined;
      // no `accept`: an acceptance or a waiver is the owner's, and the tool has no field for one
      const input = issueTransitionSchema.parse({ expectedRevision: a.expected_revision, to: a.to, ...(a.reason ? { reason: a.reason } : {}), ...(a.regression !== undefined ? { regression: a.regression } : {}), ...(a.to === 'closed' ? (dup ? { resolution: 'duplicate', duplicateOf: dup.id } : { resolution: 'resolved' }) : {}) });
      const r = issues.idempotent('transition', actor, key, { ...t, input }, () => issues.transition(t.projectId, t.id, input, actor), () => issues.get(t.projectId, t.id));
      return done(t.projectId, t.id, r.replayed);
    }
    case 'link_task': {
      const t = findIssue(issues, caller, a.issue!, a.project);
      teamOk(a.team_id!);
      const input = issueLinkSchema.parse({ kind: 'task', expectedRevision: a.expected_revision, teamId: a.team_id, taskId: a.task_id, ...(a.attempt_id ? { attemptId: a.attempt_id } : {}) });
      const r = issues.idempotent('link', actor, key, { ...t, input }, () => issues.link(t.projectId, t.id, input, actor), () => issues.get(t.projectId, t.id));
      return done(t.projectId, t.id, r.replayed);
    }
    case 'link_issue': {
      // both looked up inside the caller's projects ("not found" otherwise), the other one by its own key or id in any of
      // them: two issues it may see are linked whatever their projects, as the service and the board link them
      const t = findIssue(issues, caller, a.issue!, a.project), o = findIssue(issues, caller, a.other_issue!);
      const input = issueLinkSchema.parse({ kind: 'issue', expectedRevision: a.expected_revision, issueId: o.id, projectId: o.projectId, relation: a.relation });
      const r = issues.idempotent('link', actor, key, { ...t, input }, () => issues.link(t.projectId, t.id, input, actor), () => issues.get(t.projectId, t.id));
      return done(t.projectId, t.id, r.replayed);
    }
    case 'report_resolution': {
      const t = findIssue(issues, caller, a.issue!, a.project);
      const tasks = (a.task_ids ?? []).map((x) => { teamOk(x.team_id); return { teamId: x.team_id, taskId: x.task_id }; });
      // the task this turn works on, when the issue is linked to it: the report then carries both references
      const turn = caller.turnTask, issue = issues.get(t.projectId, t.id);
      if (turn && !tasks.some((x) => x.teamId === turn.teamId && x.taskId === turn.taskId) && issue.links.some((l) => l.kind === 'task' && !l.removedAt && l.ref.teamId === turn.teamId && l.ref.taskId === turn.taskId)) tasks.push({ teamId: turn.teamId, taskId: turn.taskId });
      // the project checkout's source, as the service read it just before this call (runIssueToolAsync), in the attempt's form
      let fromCheckout: CheckoutSource | undefined;
      if (a.source_from_checkout) {
        const c = pre.checkout;
        if (!c || c.projectId !== t.projectId) throw new Refusal('UNAVAILABLE', 'The checkout\'s source is read only through a managed turn or the MCP gateway. Nothing was reported.');
        if (!c.source.fingerprint) throw new Refusal('UNAVAILABLE', `The project checkout's source could not be read (${c.source.problem ?? 'no fingerprint'}). Nothing was reported.`);
        fromCheckout = c.source;
      }
      const input = fixReportSchema.parse({
        expectedRevision: a.expected_revision, idempotencyKey: key, ...(a.attempt_id ? { attemptId: a.attempt_id } : {}),
        ...pick(a, { cause: 'cause', limitations: 'limitations', proposed_verification: 'proposedVerification', release_note: 'releaseNote', technical: 'technical' }),
        changes: (a.changes ?? []).map((c) => (c.kind === 'commit' ? { kind: 'commit', sha: c.sha, ...(c.summary ? { summary: c.summary } : {}) } : c.kind === 'file' ? { kind: 'file', path: c.path, ...(c.summary ? { summary: c.summary } : {}) } : c.kind === 'fingerprint' ? { kind: 'fingerprint', fingerprint: c.fingerprint } : { kind: 'manual', text: c.text })),
        ...(a.source ? { source: sourceOf(a.source) } : {}),
        ...(fromCheckout ? { source: { ...(fromCheckout.commit ? { commit: fromCheckout.commit } : {}), dirty: !fromCheckout.clean, fingerprint: fromCheckout.fingerprint } } : {}),
        checks: (a.checks ?? []).map((c) => ({ command: c.command, result: c.result, passed: c.passed })),
        taskIds: tasks,
      });
      const r = issues.reportFix(t.projectId, t.id, input, actor);
      const att = r.issue.attempts.find((x) => x.id === r.issue.currentAttemptId);
      return done(t.projectId, t.id, r.replayed, { ...(att ? { attempt_id: att.id } : {}), ...(fromCheckout ? { source: sourceView(t.projectId, fromCheckout) } : {}) });
    }
    case 'reword_release_notes': {
      // F's rule (2026-11-20): an agent or assistant helps with a release's wording only by rewording items its builds hold,
      // through the notes draft; it never changes what is included, the introduction, the builds, or writes the notes as text
      const projectId = needProject(issues, caller, a.project);
      const items = a.wording!.map((w) => ({ issueId: findIssue(issues, caller, w.issue, projectId).id, text: w.text }));
      const notes = notesFor(issues);
      const r = issues.idempotent('notes-reword', actor, key, { projectId, release: a.release, expectedRevision: a.expected_revision, items }, () => notes.saveDraft(projectId, a.release!, { expectedRevision: a.expected_revision!, items }, actor), () => notes.draftForRelease(projectId, a.release!));
      return { release_saved: { id: r.value.release.id, label: clip(r.value.release.label, 60), revision: r.value.release.revision, notes_revision: r.value.notesRevision }, ...(r.replayed ? { replayed: true as const } : {}) };
    }
    case 'report_verification': {
      const t = findIssue(issues, caller, a.issue!, a.project);
      // always a check: the tool has no acceptance or waiver, and the service stores an agent's check as agent-reported
      const input = verificationInputSchema.parse({ expectedRevision: a.expected_revision, idempotencyKey: key, kind: 'check', method: a.method, result: a.result, ...(a.attempt_id ? { attemptId: a.attempt_id } : {}), ...pick(a, { scope: 'scope', command: 'command', summary: 'summary', exit_code: 'exitCode' }), ...(a.source ? { source: sourceOf(a.source) } : {}), evidenceIds: [] });
      const r = issues.recordVerification(t.projectId, t.id, input, actor);
      return done(t.projectId, t.id, r.replayed, { verification_id: r.verification.id, attempt_id: r.verification.attemptId });
    }
    case 'create_version': {
      const projectId = needProject(issues, caller, a.project);
      const r = issues.createVersion(projectId, versionCreateSchema.parse({ idempotencyKey: key, label: a.label, ...(a.notes_draft !== undefined ? { notesDraft: a.notes_draft } : {}), state: 'planning' }), actor);
      return { version_row: versionRow(r.version), ...(r.replayed ? { replayed: true as const } : {}) };
    }
    case 'update_version': {
      const projectId = needProject(issues, caller, a.project);
      const input = versionUpdateSchema.parse({ expectedRevision: a.expected_revision, ...pick(a, { label: 'label', notes_draft: 'notesDraft', version_state: 'state' }) });
      const r = issues.idempotent('version-update', actor, key, { projectId, version: a.version, input }, () => issues.updateVersion(projectId, a.version!, input, actor), () => { const v = issues.versions(projectId).find((x) => x.id === a.version); if (!v) throw new Refusal('NOT_FOUND', 'Planned version not found.'); return v; });
      return { version_row: versionRow(r.value), ...(r.replayed ? { replayed: true as const } : {}) };
    }
  }
}

/** The fields of `a` named in `map`, under the service's names, only those that were given. */
function pick<T extends object>(a: T, map: Partial<Record<keyof T, string>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [from, to] of Object.entries(map) as Array<[keyof T, string]>) if (a[from] !== undefined) out[to] = a[from];
  return out;
}
const sourceOf = (s: NonNullable<IssuesWriteInput['source']>) => ({ ...(s.commit ? { commit: s.commit } : {}), ...(s.dirty !== undefined ? { dirty: s.dirty } : {}), ...(s.fingerprint ? { fingerprint: s.fingerprint } : {}), ...(s.build_id ? { buildId: s.build_id } : {}), ...(s.artifact_sha256 ? { artifactSha256: s.artifact_sha256 } : {}) });

// ---------------------------------------------------------------- a managed agent's turn

/**
 * The two tools as Agentic OS's own tools in a managed turn (agents/managed/host-tools.ts): answered by the service, the
 * caller bound to the session when the turn starts. A refusal comes back as a failed result the agent reads, with the
 * service's reason (a stale revision names the current one).
 */
export function issueHostTools(deps: IssueToolDeps, caller: IssueCaller, opts: { compact?: boolean } = {}): HostTool[] {
  const tool = (name: IssueToolName, strict: typeof issuesReadInput | typeof issuesWriteInput, open: typeof issuesReadCompactInput | typeof issuesWriteCompactInput): HostTool => ({
    name, description: (opts.compact ? ISSUE_TOOL_COMPACT_DESCRIPTIONS : ISSUE_TOOL_DESCRIPTIONS)[name], input: (opts.compact ? open : strict) as unknown as HostTool['input'],
    run: async (args, ctx) => {
      // compact: the model-facing schema is open, so the strict one is applied here, refusing exactly as hostTools() does
      if (opts.compact) { const p = strict.safeParse(args ?? {}); if (!p.success) throw new Error(`Invalid arguments: ${p.error.issues.slice(0, 4).map((i) => `${i.path.map(String).join('.') || 'input'}: ${i.message}`).join('; ')}`); }
      const r = await runIssueToolAsync(deps, caller, name, args, ctx.callId);
      if (r.refused) throw new Error(`${r.refused}${r.current_revision !== undefined ? ` (current revision ${r.current_revision})` : ''} [${r.code}]`);
      return JSON.stringify(r);
    },
  });
  return [tool('issues_read', issuesReadInput, issuesReadCompactInput), tool('issues_write', issuesWriteInput, issuesWriteCompactInput)];
}

/**
 * Which of a managed agent's turns get them (app.ts turnTools), and in which form (G1, 2026-11-20, replacing package D's
 * "only where issues are in use"). While the issues module runs, every managed agent working in a registered project (its
 * own, or a team's; Trusted: every project) has both tools, on every runtime that takes Agentic OS's own tools
 * (vault/agent-tools.ts takesAppTools, the same gate as the vault and team tools), so an agent can file a project's first
 * issue. The owner's two standing rules both hold: an agent has the tools wherever it works, and a turn costs no more than
 * it must. So a turn is handed the compact definitions (ISSUE_TOOL_COMPACT_DESCRIPTIONS and an open input; each action's
 * fields come from `issues_read` `help` when the agent needs them), and the full ones only when it works on a task an issue
 * is linked to, where a report is the expected outcome. The sizes are measured in issues-agent-tools.test.ts. No issue,
 * brief or list is put into a turn either way.
 */
export function issueToolsFor(ctx: AppContext, session: ManagedSession, action: Pick<ManagedAction, 'scope'>): HostTool[] {
  if (!ctx.issues || !takesAppTools(session) || session.archivedAt) return [];
  // decided from the turn's own record; every call is decided again from the live one (agentCaller)
  const projects = agentProjects(ctx, session);
  const registered = new Set(ctx.store.state.projects.map((p) => p.id));
  if (projects !== 'all' && ![...projects].some((p) => registered.has(p))) return [];
  let linked = false;
  if (action.scope?.teamId && action.scope.taskId) { try { linked = !!ctx.rooms.teams.issueTask(action.scope.teamId, action.scope.taskId)?.issues.length; } catch { linked = false; } }
  const source = checkoutSourceFor(ctx);
  return issueHostTools({ issues: ctx.issues, offText: () => ctx.modules.offError('issues').message, ...(source ? { source } : {}) }, agentCaller(ctx, session.id, action.scope ?? undefined), { compact: !linked });
}
