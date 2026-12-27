import { z } from 'zod/v3';
import {
  AGENT_LIMITS, agentAssignPayload, agentClaimPayload, agentReportPayload, agentTermsPayload, isAgentType,
  type AgentTerms, type Cancellation, type ReceiptView, type RunInitiating, type RunOutput, type RunSource, type RunStatus, type RunUsage, type WorkCategory,
} from '../../../shared/collab/agents.js';
import { agentKey, agentRefSchema, personIdSchema, type AgentRef, type PersonId, type ScopeId } from '../../../shared/collab/ids.js';
import type { AgentRows } from '../store/agent-rows.js';

/**
 * One device's copy of the project's offered agents' terms and runs (package 5A), built from the events it received
 * (already projected for its person: the host's log through the core's projection, or a replica's copy). It answers the
 * engine's reads and is kept in the project's own store (store/agent-rows.ts), so a replica keeps what its copy folds away.
 *
 * Applying is idempotent: every run event names the run's revision, and an event at or below the revision held is a
 * duplicate or a replay and changes nothing. A payload is checked against its shape before it is applied (a replica
 * trusts its host for the log's content, never for its own store); a malformed one is skipped and counted.
 */

export interface TermsRecord extends AgentTerms { revision: number }

export interface RunRecord {
  runId: string;
  operationId: string;
  attempt: number;
  agent: AgentRef;
  requester: PersonId;
  requestedBy: AgentRef | null;
  category: WorkCategory;
  scopeId: ScopeId;
  taskId: string | null;
  expectedTaskRevision: number | null;
  dependsOn: string[];
  source: RunSource;
  brief: string;
  budget: { turns: number };
  output: RunOutput;
  initiating: RunInitiating;
  discussionOnly: boolean;
  parentRunId: string | null;
  hop: number;
  grantId: string | null;
  authority: { incarnationId: string; epoch: number };
  idempotent: boolean;
  status: RunStatus;
  cancelRequested: boolean;
  cancellation: Cancellation | null;
  reason: string | null;
  result: string | null;
  outputHash: string | null;
  externalId: string | null;
  usage: RunUsage | null;
  receipts: ReceiptView[];
  receiptCount: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface AppliedEvent {
  type: string;
  payload?: unknown;
  revision: number;
  issuedAt: number;
  target: { type: string; id: string };
}

export type ModelChange = { change: 'offer' | 'run'; runId: string | null };

const assignEvent = agentAssignPayload.extend({
  requester: personIdSchema, hop: z.number().int().min(0).max(AGENT_LIMITS.hopsMax), by: agentRefSchema.nullable(),
  authority: z.object({ incarnationId: z.string().max(40), epoch: z.number().int().min(1) }).strict(),
}).strict();
const reportEvent = agentReportPayload.extend({ late: z.boolean() }).strict();
const cancelEvent = z.object({ runId: z.string().max(200), effect: z.enum(['stopped', 'requested']) }).strict();
const retryEvent = z.object({ runId: z.string().max(200), attempt: z.number().int().min(1).max(1000) }).strict();

export class AgentModel {
  readonly rows: AgentRows;
  private readonly terms = new Map<string, TermsRecord>();
  private readonly runs = new Map<string, RunRecord>();
  /** Runs in the order this device first held them. */
  private order: string[] = [];
  skipped = 0;

  constructor(rows: AgentRows) {
    this.rows = rows;
    for (const r of rows.all('terms')) { try { this.terms.set(r.id, JSON.parse(r.body) as TermsRecord); } catch { this.skipped += 1; } }
    for (const r of rows.all('run')) { try { this.runs.set(r.id, JSON.parse(r.body) as RunRecord); this.order.push(r.id); } catch { this.skipped += 1; } }
  }

  termsOf(agent: Pick<AgentRef, 'deviceId' | 'localAgentId'>): TermsRecord | null { return this.terms.get(agentKey(agent)) ?? null; }
  allTerms(): TermsRecord[] { return [...this.terms.values()]; }
  run(runId: string): RunRecord | null { return this.runs.get(runId) ?? null; }
  /** Newest first. */
  allRuns(): RunRecord[] { return this.order.map((id) => this.runs.get(id)!).filter(Boolean).reverse(); }
  position(runId: string): number { return this.order.indexOf(runId) + 1; }

  private saveRun(r: RunRecord): void {
    if (!this.runs.has(r.runId)) this.order.push(r.runId);
    this.runs.set(r.runId, r);
    this.rows.put('run', r.runId, JSON.stringify(r));
  }

  /** Applies one projected event of the agents' types; answers what changed. */
  apply(event: AppliedEvent): ModelChange[] {
    if (!isAgentType(event.type)) return [];
    try {
      switch (event.type) {
        case 'agent.terms.set': return this.applyTerms(event);
        case 'agent.assign': return this.applyAssign(event);
        default: return this.applyRunEvent(event);
      }
    } catch {
      this.skipped += 1;
      return [];
    }
  }

  private applyTerms(event: AppliedEvent): ModelChange[] {
    const p = agentTermsPayload.safeParse(event.payload);
    if (!p.success) { this.skipped += 1; return []; }
    const key = agentKey(p.data.agent), held = this.terms.get(key);
    if (held && held.revision >= event.revision) return [];
    const rec: TermsRecord = { ...p.data, revision: event.revision };
    this.terms.set(key, rec);
    this.rows.put('terms', key, JSON.stringify(rec));
    return [{ change: 'offer', runId: null }];
  }

  private applyAssign(event: AppliedEvent): ModelChange[] {
    const p = assignEvent.safeParse(event.payload);
    if (!p.success) { this.skipped += 1; return []; }
    const d = p.data;
    if (this.runs.has(d.runId)) return [];
    this.saveRun({
      runId: d.runId, operationId: d.operationId, attempt: 1, agent: d.agent, requester: d.requester, requestedBy: d.by, category: d.category,
      scopeId: d.scopeId, taskId: d.taskId, expectedTaskRevision: d.expectedTaskRevision, dependsOn: d.dependsOn, source: d.source, brief: d.brief,
      budget: d.budget, output: d.output, initiating: d.initiating, discussionOnly: d.discussionOnly, parentRunId: d.parentRunId, hop: d.hop,
      grantId: d.grantId, authority: d.authority, idempotent: d.idempotent, status: 'accepted', cancelRequested: false, cancellation: null,
      reason: null, result: null, outputHash: null, externalId: null, usage: null, receipts: [], receiptCount: 0, revision: event.revision,
      createdAt: event.issuedAt, updatedAt: event.issuedAt,
    });
    this.trim();
    return [{ change: 'run', runId: d.runId }];
  }

  private applyRunEvent(event: AppliedEvent): ModelChange[] {
    const r = this.runs.get(event.target.id);
    // an event for a run this device does not hold (its assignment is before what this device received) is skipped
    if (!r || r.revision >= event.revision) return [];
    const next: RunRecord = { ...r, revision: event.revision, updatedAt: Math.max(r.updatedAt, event.issuedAt) };
    if (event.type === 'agent.run.claim') {
      const p = agentClaimPayload.safeParse(event.payload);
      if (!p.success) { this.skipped += 1; return []; }
      next.status = 'starting';
    } else if (event.type === 'agent.run.report') {
      const p = reportEvent.safeParse(event.payload);
      if (!p.success) { this.skipped += 1; return []; }
      const d = p.data, rc = d.receipt;
      const receipt: ReceiptView = {
        operationId: r.operationId, runId: r.runId, attempt: d.attempt, requester: r.requester, agent: r.agent, deviceId: r.agent.deviceId,
        authority: r.authority, category: r.category, status: d.status, reason: d.reason, late: d.late, ...rc,
      };
      next.receipts = [...r.receipts, receipt].slice(-AGENT_LIMITS.receiptsPerRun);
      next.receiptCount = r.receiptCount + 1;
      if (!d.late) {
        next.status = d.status;
        if (d.reason) next.reason = d.reason;
        if (rc.output !== null) next.result = rc.output;
        if (rc.outputHash) next.outputHash = rc.outputHash;
        if (rc.externalId) next.externalId = rc.externalId;
        if (rc.usage) next.usage = rc.usage;
        if (rc.cancellation) next.cancellation = rc.cancellation;
        else if (d.status === 'stopped' && r.cancelRequested) next.cancellation = 'confirmed';
      }
    } else if (event.type === 'agent.run.cancel') {
      const p = cancelEvent.safeParse(event.payload);
      if (!p.success) { this.skipped += 1; return []; }
      if (p.data.effect === 'stopped') { next.status = 'stopped'; next.cancellation = 'before-start'; } else next.cancelRequested = true;
    } else if (event.type === 'agent.run.retry') {
      const p = retryEvent.safeParse(event.payload);
      if (!p.success) { this.skipped += 1; return []; }
      Object.assign(next, { attempt: p.data.attempt, status: 'accepted' as RunStatus, cancelRequested: false, cancellation: null, reason: null });
    } else return [];
    this.saveRun(next);
    return [{ change: 'run', runId: r.runId }];
  }

  /** Runs and terms of scopes this person no longer holds go at once; true when anything went. */
  reconcileScopes(held: ReadonlySet<ScopeId>): boolean {
    let changed = false;
    for (const id of [...this.order]) {
      const r = this.runs.get(id);
      if (r && !held.has(r.scopeId)) {
        this.runs.delete(id);
        this.order = this.order.filter((x) => x !== id);
        this.rows.remove('run', id);
        changed = true;
      }
    }
    for (const [key, t] of this.terms) {
      const scopes = t.scopes.filter((s) => held.has(s));
      if (scopes.length !== t.scopes.length) {
        const rec = { ...t, scopes };
        this.terms.set(key, rec);
        this.rows.put('terms', key, JSON.stringify(rec));
        changed = true;
      }
    }
    return changed;
  }

  /** Keeps this device's copy bounded: past the bound, the oldest finished runs go. */
  private trim(): void {
    const limit = AGENT_LIMITS.runsKept * 2;
    if (this.order.length <= limit) return;
    for (const id of [...this.order]) {
      if (this.order.length <= limit) break;
      const r = this.runs.get(id);
      if (r && ['completed', 'failed', 'stopped'].includes(r.status)) {
        this.runs.delete(id);
        this.order = this.order.filter((x) => x !== id);
        this.rows.remove('run', id);
      }
    }
  }
}
