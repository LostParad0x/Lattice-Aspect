import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { AgentEvent, AgentSummary, AgentTurn } from '../../shared/types.js';
import { activeMark, SNOOZE_MS, type AttentionMark } from '../../shared/orchestration.js';
import type { AttentionReport, ContentOrigin, DispatchKind, DispatchRecord, DispatchRoute, DispatchView, HandoffDraft, OrchestrationStatus, ProjectRole, ProviderUsage, SessionIdentity, UsageReport, WorkState } from '../../shared/orchestration.js';
import type { AppConfig } from '../config.js';
import type { Store } from '../store.js';
import type { ProviderRegistry } from '../providers/index.js';
import type { AgentService } from '../agents/service.js';
import { defaultAgentDirs } from '../agents/transcripts.js';
import { deliveredText, type Provenance } from '../agents/relay-note.js';
import { newId, nowIso } from '../lib/ids.js';
import { treeState, repositoryRoot, type TreeState } from '../lib/git.js';
import { gitMissingReason } from '../lib/git-safety.js';
import { handoffEvidence, recordedEvidence } from '../lib/evidence.js';
import { Cancelled } from './fair-slots.js';
import { OrchestrationStore, type DurableWriter } from './store.js';
import type { LatticeDb } from '../db/lattice-db.js';
import { APPROVAL_TTL_MS, bindingHash, sha256, toView, touch, transition, managedNonDelivery } from './dispatch.js';
import { describeChange, identityOf, modeOf } from './identity.js';
import { BODY_MAX, buildHandoffDraft, describeTreeChange, renderedHandoff, type HandoffKind } from './handoff.js';
import type { DraftStore } from '../drafts/store.js';
import { managedDraft } from '../drafts/managed.js';
import { findDelivered, transcriptSize, workAfter, type Cursor } from './observe.js';
import { deriveAttention } from './attention.js';
import { claudeLimitType, claudeStatusLineFile, claudeUsage, codexUsage, readClaudeStatusLine, slotViews, turnCosts } from './usage.js';
import { mergeStoredSignIn } from '../platform/signin/scheduler.js';
import { SESSION_ID_RE } from '../agents/transcripts.js';
import type { CollaborationLink, LinkKind, ProjectAssociation } from '../../shared/canvas.js';
import { managedOnly } from '../../shared/crew-runtimes.js';
import type { PauseGate } from '../../shared/pause.js';

/**
 * Handoffs between existing sessions, through a durable outbox (see dispatch.ts for the state machine). Every send
 * still goes through AgentService.deliver, the same path and checks as a message typed in the composer; this service
 * adds what a send on the owner’s behalf needs around it:
 *  - an approval bound to the exact action (dispatch.bindingHash), given with the per-start approval token;
 *  - fair admission to a slot (fair-slots.ts), FIFO within a project;
 *  - identity, ownership, permissions, destination and repository state checked again just before sending;
 *  - "dispatching" written before the side effect; on restart it becomes delivery-unknown and is never re-sent;
 *  - read-only reconciliation from the receiving session's transcript, and read-only observation of its work.
 * Nothing here runs on its own: approvals come from the owner, and observation happens when a page asks.
 * While the pause holds (upgrade plan 1.2, server/pause/control.ts) a confirmed entry is not sent: it stays confirmed,
 * says the pause holds it, and goes out when the pause is released, after the same checks as any other.
 */

type DispatchCursor = DispatchRecord & { cursor?: Cursor };

export interface PrepareInput {
  restoredDraft?: DispatchRecord['restoredDraft'];
  idempotencyKey: string;
  kind: DispatchKind;
  projectId?: string;
  target: { provider: AgentSummary['provider']; sessionId: string };
  route: DispatchRoute;
  text: string;
  objective?: string;
  /** For a handoff: the source session. */
  source?: { provider: AgentSummary['provider']; sessionId: string };
  /** For a handoff: the repository fingerprint of the draft the owner reviewed. */
  tree?: string;
  /** The owner chose a session in another project on purpose. */
  allowCrossProject?: boolean;
}

function err(message: string, code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { code, ...extra });
}

/**
 * The repository a project folder is, when it is one: only a repository rooted at the folder itself counts, never a
 * parent folder's (the same rule as project discovery, projects/discover.ts). `outer` names a parent repository found
 * instead, so the draft can say why it has no branch facts.
 */
export function projectTree(root: string | undefined): { tree?: TreeState; outer?: string } {
  if (!root) return {};
  const top = repositoryRoot(root);
  if (!top) return {};
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  return norm(top) === norm(root) ? { tree: treeState(root) } : { outer: top };
}

/** Server-resolved session/project identity selects this once with the same rule at draft and preparation. */
function sourceEvidence(source: AgentSummary | undefined, projectRoot: string | undefined, since?: string) {
  return handoffEvidence({ cwd: source?.cwd, projectRoot, managedScratch: !!source?.managedId && !source.projectId, since });
}

/** Live relationships of each kind; removals are remembered (as tombstones) for 30 days, at most 1000 of them. */
const RELATION_LIMIT = 2000;
const TOMBSTONE_DAYS = 30;
const TOMBSTONE_MAX = 1000;
/** Needs-you row marks kept at most; the oldest go first. */
const NEEDS_MARKS_MAX = 500;

const OBSERVE_EVERY_MS = 4000;
const OBSERVE_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const TEXT_MAX: Record<DispatchKind, number> = { handoff: BODY_MAX, nudge: 4000 };

export class OrchestrationService {
  drafts?: DraftStore;
  readonly bootId = newId('boot');
  /** Sent back with every approval. It changes on every start, so nothing recorded earlier can approve anything. */
  readonly approvalToken = randomBytes(24).toString('hex');
  readonly store: OrchestrationStore;
  private readonly configuredOffReason?: string;
  private enabledOverride?: boolean;
  private disabledReasonOverride?: string;
  private hasDisabledReasonOverride = false;
  private sealed = false;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly waiting = new Map<string, AbortController>();
  private readonly observedAt = new Map<string, number>();
  private readonly evidenceCheckedAt = new Map<string, number>();
  private readonly evidenceInFlight = new Set<string>();
  private readonly codexSessions: string;

  constructor(
    private readonly ctx: { config: AppConfig; store: Store; agents: AgentService; providers: ProviderRegistry; pause?: PauseGate },
    opts: { enabled?: boolean; writer?: DurableWriter; codexSessions?: string; agentsSqliteEnabled?: boolean; sqliteDb?: LatticeDb | (() => LatticeDb | undefined) } = {},
  ) {
    this.store = new OrchestrationStore(
      ctx.config.dataDir,
      opts.writer,
      {
        ...(opts.agentsSqliteEnabled !== undefined ? { agentsSqliteEnabled: opts.agentsSqliteEnabled } : {}),
        ...(opts.sqliteDb !== undefined ? { sqliteDb: opts.sqliteDb } : {}),
      },
    );
    this.codexSessions = opts.codexSessions ?? defaultAgentDirs().codexSessions;
    this.configuredOffReason = opts.enabled === false ? 'Orchestration is turned off in config (orchestration.enabled or AGENTIC_OS_ORCHESTRATION=off). History stays visible; nothing is sent.' : undefined;
    ctx.providers.onUsage = (provider, info, at) => this.recordUsage(provider, info, at);
    // manual project associations (the Canvas) feed the one membership resolver in AgentService
    ctx.agents.membership = (key) => this.store.state.associations.filter((a) => a.sessionKey === key && !a.removedAt);
  }

  get enabled(): boolean {
    return this.enabledOverride !== undefined ? this.enabledOverride : (!this.configuredOffReason && !this.store.readOnly);
  }

  set enabled(value: boolean) {
    this.enabledOverride = value;
  }

  get disabledReason(): string | undefined {
    return this.hasDisabledReasonOverride ? this.disabledReasonOverride : (this.configuredOffReason ?? this.store.readOnlyReason);
  }

  set disabledReason(value: string | undefined) {
    this.hasDisabledReasonOverride = true;
    this.disabledReasonOverride = value;
  }

  /**
   * On start: anything that was being sent when the service stopped may or may not have arrived, so it becomes
   * delivery-unknown and is never re-sent; anything confirmed but not yet sent is held for a fresh confirmation, so a
   * backlog is never burst into live sessions; missing events are written once.
   */
  start(): void {
    if (this.store.readOnly) return;
    this.store.mutate((s) => {
      s.bootCount++;
      for (const d of s.dispatches) {
        const action = s.managed.actions.find(a => a.dispatchId === d.id && a.kind === 'send');
        const unsent = managedNonDelivery(action, action?.custody ?? (action ? this.ctx.agents.managed?.custody.get(action.sessionId) : undefined));
        if (unsent && ['dispatching', 'delivery-unknown'].includes(d.state)) transition(d, unsent, { stateReason: `The exact managed action proves ${unsent} before input submission. Text retained; nothing was replayed.` });
        else if (d.state === 'dispatching') transition(d, 'delivery-unknown', { stateReason: 'Lattice Aspect stopped while this was being sent, so whether it arrived is not known.' });
        else if (d.state === 'approved') transition(d, 'held', { stateReason: 'Lattice Aspect restarted before this was sent. Confirm it again to send it.', queue: undefined });
        else if (!this.enabled && d.state === 'pending-approval') transition(d, 'held', { stateReason: this.disabledReason });
      }
    });
    this.reconcileEvents();
    this.store.archiveOld();
    for (const record of this.store.state.dispatches) if (record.state === 'acknowledged') { try { this.consumeRestoredDraft(record); } catch { record.stateReason = 'Delivery acknowledged; the matching restored draft remains recoverable because its removal failed.'; } }
  }

  status(): OrchestrationStatus {
    return { enabled: this.enabled, ...(this.disabledReason ? { disabledReason: this.disabledReason } : {}), schemaVersion: this.store.state.schemaVersion, bootId: this.bootId, slots: this.slots(), recovery: [...this.store.recovery] };
  }

  private slots() {
    const r = this.ctx.providers.runner;
    return slotViews(r.owned.snapshot(), r.deliveries.snapshot());
  }

  private assertOpen(): void {
    if (!this.enabled) throw err(this.disabledReason ?? 'Orchestration is turned off.', 'UNAVAILABLE');
    if (this.sealed) throw err('Lattice Aspect is shutting down.', 'UNAVAILABLE');
  }

  // ------------------------------------------------------------------ targets and drafts

  private async identity(provider: AgentSummary['provider'], sessionId: string, fresh = false): Promise<{ agent: AgentSummary; identity: SessionIdentity }> {
    const agent = await this.ctx.agents.get(provider, sessionId, { fresh });
    const available = agent.managedId ? !this.ctx.agents.managed?.activation(provider, 'admission') : !managedOnly(provider) && ((await this.ctx.providers.status(provider).catch(() => undefined))?.available ?? false);
    return { agent, identity: identityOf(agent, provider === 'claude' && !agent.managedId ? this.ctx.agents.peerEpoch(agent.sessionId) : undefined, nowIso(), available) };
  }

  /** Sessions a handoff could go to, nearest first: the project's own, then the rest, each with what reaches it. */
  async targets(projectId?: string, excludeKey?: string): Promise<SessionIdentity[]> {
    const list = await this.ctx.agents.list();
    const statuses = await this.ctx.providers.all().catch(() => []);
    const available = (p: string) => statuses.find((s) => s.provider === p)?.available ?? false;
    const roles = this.store.state.roles.filter((r) => r.projectId === projectId);
    const rank = (a: AgentSummary) => (roles.some((r) => r.sessionKey === a.key) ? 0 : a.projectId === projectId ? 1 : 2) * 10 + (a.state === 'working' || a.state === 'idle' ? 0 : a.state === 'active' ? 1 : 2);
    return list.agents
      .filter((a) => a.key !== excludeKey && !a.sessionId.startsWith('turn_') && (a.managedId || a.state !== 'ended' || a.projectId === projectId))
      .sort((x, y) => rank(x) - rank(y) || (y.lastActivityAt ?? '').localeCompare(x.lastActivityAt ?? ''))
      .slice(0, 40)
      .map((a) => identityOf(a, a.provider === 'claude' && !a.managedId ? this.ctx.agents.peerEpoch(a.sessionId) : undefined, nowIso(), a.managedId ? !this.ctx.agents.managed?.activation(a.provider, 'view') : available(a.provider)));
  }

  /** A first draft, assembled without a model from git (read now) and the source's transcript (its claims). */
  async draft(input: { kind: HandoffKind; projectId?: string; source: { provider: AgentSummary['provider']; sessionId: string }; target: { provider: AgentSummary['provider']; sessionId: string }; objective?: string }): Promise<HandoffDraft> {
    const source = await this.ctx.agents.get(input.source.provider, input.source.sessionId);
    const { identity } = await this.identity(input.target.provider, input.target.sessionId);
    const projectId = input.projectId ?? source.projectId ?? identity.projectId;
    const project = projectId ? this.ctx.store.state.projects.find((p) => p.id === projectId) : undefined;
    const { tree: git, outer, root, commits } = await sourceEvidence(source, project?.rootPath, source.startedAt ?? new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString());
    const page = this.ctx.agents.transcript(source.provider, source.sessionId, {});
    const facts = source.managedId ? undefined : (await this.ctx.agents.attentionFacts()).facts.get(source.key);
    const now = nowIso();
    const out = buildHandoffDraft({
      kind: input.kind,
      ref: newId('hnd').slice(4, 14),
      ...(project ? { project: { name: project.name, ...(project.rootPath ? { rootPath: project.rootPath } : {}) } } : {}),
      source: { key: source.key, title: source.title, provider: source.provider, sessionId: source.sessionId, app: !!source.app, ...(source.startedAt ? { startedAt: source.startedAt } : {}) },
      target: identity,
      events: page.events.slice(-300),
      ...(facts?.paths ? { paths: facts.paths } : {}),
      ...(git ? { git } : {}),
      baseline: this.store.state.managed.actions.filter((a) => a.sessionId === source.managedId && a.kind === 'send' && a.evidence).at(-1)?.evidence?.before,
      ...(root ? { root } : {}),
      ...(outer ? { gitNote: `The project folder is inside another repository (${outer}), not one of its own, so its branch and commits are left out.` } : {}),
      commits,
      ...(input.objective ? { objective: input.objective } : {}),
      now,
    });
    return { ...out, source: { key: source.key, title: source.title, provider: source.provider }, target: identity, draftedAt: now };
  }

  /**
   * What a carry-on's draft rests on (upgrade plan addition A), before the agent that takes it exists: the repository's
   * facts read now (as a draft reads them) and the source conversation's own record. Read only.
   */
  async carryOnFacts(source: { provider: AgentSummary['provider']; sessionId: string }): Promise<{ agent: AgentSummary; facts: HandoffDraft['facts']; warnings: string[]; refs?: HandoffDraft['refs']; events: AgentEvent[]; project?: { name: string; rootPath?: string }; root?: string }> {
    const agent = await this.ctx.agents.get(source.provider, source.sessionId);
    const project = agent.projectId ? this.ctx.store.state.projects.find((p) => p.id === agent.projectId) : undefined;
    const { tree: git, outer, root, commits } = await sourceEvidence(agent, project?.rootPath, agent.startedAt ?? new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString());
    const events = this.ctx.agents.transcript(agent.provider, agent.sessionId, {}).events.slice(-300);
    const target = { key: 'carry-on:not-yet-created' } as SessionIdentity;
    const out = buildHandoffDraft({ kind: 'handoff', ref: 'carry-on', ...(project ? { project: { name: project.name } } : {}), source: { key: agent.key, title: agent.title, provider: agent.provider, sessionId: agent.sessionId }, target, events, ...(git ? { git } : {}), baseline: this.store.state.managed.actions.filter((a) => a.sessionId === agent.managedId && a.kind === 'send' && a.evidence).at(-1)?.evidence?.before, ...(root ? { root } : {}), ...(outer ? { gitNote: `The project folder is inside another repository (${outer}), not one of its own, so its branch and commits are left out.` } : {}), commits, now: nowIso() });
    return { agent, facts: out.facts, warnings: out.warnings.filter((w) => !/no assistant message/.test(w)), ...(out.refs ? { refs: out.refs } : {}), events, ...(project ? { project: { name: project.name, ...(project.rootPath ? { rootPath: project.rootPath } : {}) } } : {}), ...(root ? { root } : {}) };
  }

  // ------------------------------------------------------------------ the outbox

  private viewOf(d: DispatchRecord): DispatchView {
    const view = toView(d);
    if (d.state === 'dispatching' && this.ctx.agents.managed?.canCancelDispatch(d.id)) view.canCancel = true;
    // a confirmed entry the pause holds says so, whatever it was waiting for before the pause began
    const held = d.state === 'approved' ? this.ctx.pause?.holding() : undefined;
    if (held) view.queue = { since: d.queue?.since ?? d.updatedAt, detail: `${held} It is sent when the pause is released.` };
    return view;
  }

  /**
   * The entries that are confirmed and not sent yet, and those being sent now, for the pause control's one list (upgrade
   * plan 1.2). Read-only. A turn or managed send an entry started is listed by the runner or the managed service.
   */
  work(): Array<{ id: string; title: string; kind: DispatchKind; state: 'approved' | 'dispatching'; since: string; waiting?: string }> {
    return this.store.state.dispatches.filter((d) => d.state === 'approved' || d.state === 'dispatching').map((d) => ({ id: d.id, title: d.target.title, kind: d.kind, state: d.state as 'approved' | 'dispatching', since: d.approval.approvedAt ?? d.updatedAt, ...(d.queue?.detail ? { waiting: d.queue.detail } : {}) }));
  }

  list(filter: { projectId?: string; sessionKey?: string; includeArchive?: boolean } = {}): DispatchView[] {
    this.checkEvidence();
    const all = [...this.store.state.dispatches, ...(filter.includeArchive ? this.store.readArchive(100) : [])];
    return all
      .filter((d) => (!filter.projectId || d.projectId === filter.projectId) && (!filter.sessionKey || d.target.key === filter.sessionKey || d.source.key === filter.sessionKey))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((d) => this.viewOf(d));
  }

  view(id: string): DispatchView {
    this.checkEvidence();
    const d = this.store.get(id);
    if (!d) throw err('Outbox entry not found', 'NOT_FOUND');
    return this.viewOf(d);
  }

  /**
   * Record the intended send, bound to its exact words, target identity and permissions, before anything happens. The
   * same idempotency key returns the same entry (a second click, a reconnect); the same key with different contents is
   * refused.
   */
  async prepare(input: PrepareInput): Promise<DispatchView> {
    this.assertOpen();
    const existing = this.store.state.dispatches.find((d) => d.idempotencyKey === input.idempotencyKey);
    const origin: ContentOrigin = input.kind === 'handoff' ? 'agent-assisted' : 'human';
    const provenance: Provenance = origin === 'agent-assisted' ? { kind: 'handoff', ref: input.idempotencyKey.slice(0, 12) } : { kind: 'user' };
    let text = input.text.trim();
    const authoredText = text;
    if (!text) throw err('The message is empty.', 'BAD_REQUEST');
    if (text.length > TEXT_MAX[input.kind]) throw err(`The message is longer than ${TEXT_MAX[input.kind]} characters.`, 'BAD_REQUEST');
    let payloadHash = sha256(deliveredText(input.route, provenance, text));
    if (existing) {
      if (existing.kind === input.kind && existing.source.key === (input.source ? `${input.source.provider}:${input.source.sessionId.toLowerCase()}` : undefined) && (!input.projectId || existing.projectId === input.projectId) && existing.target.key === `${input.target.provider}:${input.target.sessionId.toLowerCase()}` && existing.route === input.route && (existing.authoredText === authoredText || existing.authoredText === undefined && existing.payloadHash === payloadHash) && JSON.stringify(existing.restoredDraft) === JSON.stringify(input.restoredDraft)) return toView(existing);
      throw err('This send was already prepared with different contents. Start a new one.', 'CONFLICT');
    }
    const { agent, identity } = await this.identity(input.target.provider, input.target.sessionId, true);
    const cap = identity.routes.find((r) => r.route === input.route);
    if (!cap || cap.state === 'unsupported' || cap.state === 'unavailable') throw err(`That session cannot take a message by ${input.route} right now: ${cap?.detail ?? 'it is not offered for this session.'}`, 'UNSUPPORTED');
    if (input.projectId && agent.projectId && agent.projectId !== input.projectId && !input.allowCrossProject) throw err('That session belongs to a different project. Choose it again with "another project" if you mean it.', 'BAD_REQUEST');
    let source: DispatchRecord['source'] = { kind: 'user', label: 'You' };
    let sourceAgent: AgentSummary | undefined;
    if (input.kind === 'handoff') {
      if (!input.source) throw err('A handoff needs its source session.', 'BAD_REQUEST');
      const s = await this.ctx.agents.get(input.source.provider, input.source.sessionId);
      sourceAgent = s;
      source = { kind: 'session', label: s.title.slice(0, 120), key: s.key, provider: s.provider };
    }
    const projectId = input.projectId ?? sourceAgent?.projectId ?? agent.projectId;
    const project = projectId ? this.ctx.store.state.projects.find((p) => p.id === projectId) : undefined;
    if (input.restoredDraft) {
      const restored = input.restoredDraft, current = this.drafts && managedDraft(this.drafts, agent.key);
      if (!agent.managedId || restored.sessionId !== agent.managedId || input.kind !== 'handoff' || current?.version !== restored.version || current.handoffDispatchId !== restored.dispatchId) throw err('The exact restored draft or its origin changed. Reload it before reviewing a replacement handoff.', 'STALE');
    }
    let refs: DispatchRecord['refs'];
    if (input.kind === 'handoff') {
      const g = (await sourceEvidence(sourceAgent, project?.rootPath)).tree;
      if (input.tree && (!g || input.tree !== g.tree)) throw err('The repository changed or can no longer be read since this draft was made. Refresh the draft and review it again.', 'STALE');
      if (g) refs = { root: g.root, scope: { version: 1, sourceCwd: sourceAgent?.cwd ?? g.root, ...(sourceAgent?.managedId && !sourceAgent.projectId ? { managedScratch: true } : { projectRoot: project?.rootPath }) }, ...(g.branch ? { branch: g.branch } : {}), ...(g.head ? { head: g.head } : {}), dirty: g.dirty, tree: g.tree, files: g.files, strength: g.strength, omittedFiles: g.omittedFiles, baseline: this.store.state.managed.actions.filter((a) => a.sessionId === sourceAgent?.managedId && a.kind === 'send' && a.evidence).at(-1)?.evidence?.before, observedAt: nowIso() };
      text = renderedHandoff(authoredText, refs); payloadHash = sha256(deliveredText(input.route, provenance, text));
    }
    const now = nowIso();
    const rec: DispatchCursor = {
      id: newId('dsp'),
      idempotencyKey: input.idempotencyKey,
      kind: input.kind,
      correlationId: newId('cor'),
      ...(projectId ? { projectId } : {}),
      origin,
      source,
      target: { key: agent.key, provider: agent.provider, sessionId: agent.sessionId, title: agent.title.slice(0, 160), ...(agent.app ? { appConversationId: agent.app.sessionId } : {}) },
      route: input.route,
      text,
      authoredText,
      ...(input.restoredDraft ? { restoredDraft: input.restoredDraft } : {}),
      payloadHash,
      ...(input.objective ? { objective: input.objective.slice(0, 500) } : {}),
      ...(refs ? { refs } : {}),
      targetFingerprint: identity.fingerprint,
      permissions: cap.permissions,
      writeCapable: cap.writeCapable,
      state: 'pending-approval',
      approval: { bindingHash: '', requestedAt: now, expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(), bootId: this.bootId },
      attempts: [],
      receipts: [],
      work: { state: 'not-observed' },
      rev: 1,
      eventRev: 0,
      createdAt: now,
      updatedAt: now,
    };
    rec.approval.bindingHash = bindingHash(rec, this.bootId);
    // a second request with the same key that arrived while this one was looking the target up: one entry, not two
    const raced = this.store.state.dispatches.find((d) => d.idempotencyKey === input.idempotencyKey);
    if (raced) {
      if (raced.kind === rec.kind && raced.source.key === rec.source.key && raced.projectId === rec.projectId && raced.target.key === rec.target.key && raced.route === rec.route && raced.authoredText === rec.authoredText && raced.refs?.tree === rec.refs?.tree && JSON.stringify(raced.restoredDraft) === JSON.stringify(rec.restoredDraft)) return toView(raced);
      throw err('This send was already prepared with different contents. Start a new one.', 'CONFLICT');
    }
    this.assertOpen();
    if (input.restoredDraft) { const current = this.drafts && managedDraft(this.drafts, agent.key); if (current?.version !== input.restoredDraft.version || current.handoffDispatchId !== input.restoredDraft.dispatchId) throw err('The restored draft changed during evidence collection. Reload it before review.', 'STALE'); }
    this.store.mutate((s) => {
      s.dispatches.push(rec);
    });
    this.emit(rec, `${input.kind === 'handoff' ? 'Handoff' : 'Follow-up'} to ${rec.target.title} prepared; waiting for your confirmation`);
    return toView(rec);
  }

  /**
   * Confirm one prepared send. The binding must match what the server computes now from the current target identity,
   * permissions, repository state and this service start; otherwise the entry is refreshed and the confirmation refused.
   * A second confirmation of an entry already confirmed changes nothing.
   */
  async approve(id: string, binding: string): Promise<DispatchView> {
    this.assertOpen();
    const rec = this.store.get(id) as DispatchCursor | undefined;
    if (!rec) throw err('Outbox entry not found', 'NOT_FOUND');
    if (rec.state !== 'pending-approval') {
      if (rec.state === 'held') throw err(rec.stateReason ?? 'This entry is on hold and needs reviewing again.', 'STALE', { proposal: toView(rec) });
      return toView(rec); // already confirmed: a repeated click or a reconnect
    }
    if (Date.parse(rec.approval.expiresAt) <= Date.now()) {
      this.change(rec, 'held', { stateReason: 'The confirmation window (15 minutes) passed before you confirmed. Review it and confirm again.' }, 'expired before confirmation');
      throw err(rec.stateReason!, 'STALE', { proposal: toView(rec) });
    }
    const { identity } = await this.identity(rec.target.provider, rec.target.sessionId, true);
    // a second confirmation that arrived while this one was checking: the first one decides, this one changes nothing
    if (rec.state !== 'pending-approval') return toView(rec);
    const cap = identity.routes.find((r) => r.route === rec.route);
    const changed = identity.fingerprint !== rec.targetFingerprint || !cap || cap.permissions !== rec.permissions;
    const restarted = rec.approval.bootId !== this.bootId;
    if (changed || restarted) {
      // refresh what is shown, and ask again: an approval of the old state cannot be reused for the new one
      this.store.mutate(() => {
        touch(rec, { targetFingerprint: identity.fingerprint, ...(cap ? { permissions: cap.permissions, writeCapable: cap.writeCapable } : {}), approval: { ...rec.approval, bootId: this.bootId, requestedAt: nowIso(), expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(), bindingHash: '' } });
        rec.approval.bindingHash = bindingHash(rec, this.bootId);
      });
      if (!cap || cap.state === 'unsupported' || cap.state === 'unavailable') {
        this.change(rec, 'held', { stateReason: `That session can no longer take a message by ${rec.route}: ${cap?.detail ?? 'not offered now.'}` }, 'target no longer reachable');
        throw err(rec.stateReason!, 'STALE', { proposal: toView(rec) });
      }
      throw err(restarted ? 'Lattice Aspect restarted since this was prepared. Review it and confirm again.' : describeChange(undefined, identity) + ` It now runs with ${rec.permissions}. Review it and confirm again.`, 'STALE', { proposal: toView(rec) });
    }
    if (binding !== rec.approval.bindingHash || bindingHash(rec, this.bootId) !== binding) throw err('That confirmation does not match this entry as it is now. Review it and confirm again.', 'STALE', { proposal: toView(rec) });
    this.change(rec, 'approved', { approval: { ...rec.approval, approvedAt: nowIso() } }, 'confirmed by you');
    this.kick(rec.id);
    return toView(rec);
  }

  /** Drop an entry that has not been sent. One being sent right now cannot be called back. */
  cancel(id: string): DispatchView {
    const rec = this.store.get(id);
    if (!rec) throw err('Outbox entry not found', 'NOT_FOUND');
    if (rec.state === 'cancelled') return toView(rec);
    if (rec.state === 'dispatching') { this.ctx.agents.managed?.cancelDispatch(id); if (!['cancelled'].includes(rec.state)) throw err('The exact queued managed action is unavailable; nothing was recalled.', 'CONFLICT'); this.emit(rec, 'cancelled before managed submission', 'cancelled'); return toView(rec); }
    if (rec.state !== 'pending-approval' && rec.state !== 'approved' && rec.state !== 'held') throw err('It was already sent.', 'CONFLICT');
    this.waiting.get(id)?.abort();
    this.change(rec, 'cancelled', { queue: undefined }, 'cancelled by you');
    return toView(rec);
  }

  /** Review an entry on hold again: it returns to waiting for confirmation with a fresh binding. */
  async refresh(id: string): Promise<DispatchView> {
    this.assertOpen();
    const rec = this.store.get(id) as DispatchCursor | undefined;
    if (!rec) throw err('Outbox entry not found', 'NOT_FOUND');
    if (rec.state !== 'held') return toView(rec);
    const previousBinding = rec.approval.bindingHash;
    const { identity } = await this.identity(rec.target.provider, rec.target.sessionId, true);
    const cap = identity.routes.find((r) => r.route === rec.route);
    if (!cap || cap.state === 'unsupported' || cap.state === 'unavailable') throw err(`That session cannot take a message by ${rec.route} right now: ${cap?.detail ?? 'not offered.'}`, 'UNSUPPORTED');
    let refs = rec.refs;
    if (rec.kind === 'handoff' && rec.refs?.root) {
      const g = await this.reviewedTree(rec);
      // a git that cannot be found is said as such, with where it was looked for (review of 2026-11-11)
      if (!g) throw err(`${gitMissingReason() ?? 'Repository evidence is temporarily unavailable.'} The approved content is unchanged; retry observation when the repository is available.`, 'EVIDENCE_UNAVAILABLE');
      if (g.tree !== rec.refs.tree) throw err(`${describeTreeChange(rec.refs, g)} Start a new handoff from a fresh draft.`, 'STALE');
      refs = g ? { ...rec.refs, observedAt: nowIso() } : rec.refs;
    }
    this.assertOpen();
    if (rec.state !== 'held' || rec.approval.bindingHash !== previousBinding) throw err('The held handoff changed while its evidence was checked. Reload it.', 'STALE');
    this.store.mutate(() => {
      transition(rec, 'pending-approval', { targetFingerprint: identity.fingerprint, permissions: cap.permissions, writeCapable: cap.writeCapable, ...(refs ? { refs } : {}), approval: { bindingHash: '', requestedAt: nowIso(), expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(), bootId: this.bootId } });
      rec.approval.bindingHash = bindingHash(rec, this.bootId);
    });
    this.emit(rec, 'reviewed again; waiting for your confirmation', 'pending-approval');
    return toView(rec);
  }

  /** The owner’s verdict on a handoff: resolved, or blocked. Recorded as his, and never changes what was delivered. */
  resolve(id: string, state: 'resolved' | 'blocked', note?: string): DispatchView {
    const rec = this.store.get(id);
    if (!rec) throw err('Outbox entry not found', 'NOT_FOUND');
    if (rec.state === 'pending-approval' || rec.state === 'approved' || rec.state === 'dispatching') throw err('It has not been sent yet. Cancel it instead.', 'CONFLICT');
    this.store.mutate(() => touch(rec, { resolution: { state, at: nowIso(), ...(note ? { note: note.slice(0, 500) } : {}) } }));
    this.emit(rec, `marked ${state} by you${note ? `: ${note.slice(0, 120)}` : ''}`, `resolution.${state}`);
    return toView(rec);
  }

  /** The owner’s own answer to "did it arrive?" for an entry whose delivery is unknown. Recorded as his claim. */
  verdict(id: string, arrived: boolean): DispatchView {
    const rec = this.store.get(id);
    if (!rec) throw err('Outbox entry not found', 'NOT_FOUND');
    if (rec.state !== 'delivery-unknown') throw err('Only an entry whose delivery is unknown takes a verdict.', 'CONFLICT');
    this.change(rec, arrived ? 'acknowledged' : 'failed', { receipts: [...rec.receipts, { kind: 'user-verdict', at: nowIso(), source: 'you', detail: arrived ? 'You said it arrived.' : 'You said it did not arrive.' }], ...(arrived ? {} : { stateReason: 'You said it did not arrive.' }) }, arrived ? 'you said it arrived' : 'you said it did not arrive');
    return toView(rec);
  }

  /** Look for the message in the receiving session's transcript, read-only. Never sends anything. */
  async reconcile(id: string): Promise<DispatchView> {
    const rec = this.store.get(id) as DispatchCursor | undefined;
    if (!rec) throw err('Outbox entry not found', 'NOT_FOUND');
    if (rec.state === 'delivery-unknown') this.reconcileOne(rec);
    return toView(rec);
  }

  private reconcileOne(rec: DispatchCursor): void {
    const managed = this.store.state.managed.actions.find(a => a.dispatchId === rec.id && a.kind === 'send');
    const unsent = managedNonDelivery(managed, managed?.custody ?? (managed ? this.ctx.agents.managed?.custody.get(managed.sessionId) : undefined));
    if (unsent) { this.change(rec, unsent, { stateReason: `Exact managed command was ${unsent} before input submission; no delivery occurred.` }, 'confirmed never transmitted'); return; }
    const file = this.ctx.agents.transcriptFile(rec.target.provider, rec.target.sessionId);
    const payload = deliveredText(rec.route, rec.origin === 'agent-assisted' ? { kind: 'handoff', ref: '' } : { kind: 'user' }, rec.text);
    const r = findDelivered(rec.target.provider, file, rec.cursor ?? { offset: 0 }, payload);
    if (r.found) {
      this.change(rec, 'acknowledged', { cursor: r.cursor, receipts: [...rec.receipts, { kind: 'reconciled', at: nowIso(), source: "the session's transcript", detail: `The message is in its transcript${r.found.at ? ` (recorded ${r.found.at})` : ''}.` }], work: { state: 'received', observedAt: r.found.at ?? nowIso() } } as Partial<DispatchCursor>, 'found in the receiving transcript');
    } else {
      this.store.mutate(() => touch(rec, { cursor: r.cursor, stateReason: `Not found in the session's transcript as of ${new Date().toLocaleTimeString()}. It may still be waiting there (Claude can hold a message for approval without saying so). Lattice Aspect will not send it again by itself.` } as Partial<DispatchCursor>));
    }
  }

  // ------------------------------------------------------------------ sending

  private kick(id: string): void {
    if (this.inFlight.has(id)) return;
    const p = this.run(id).catch((e) => console.error('[orchestration]', (e as Error).message));
    this.inFlight.set(id, p);
    void p.finally(() => this.inFlight.delete(id));
  }

  /**
   * One confirmed entry's way out. While the pause holds, the slots admit nobody, so the entry waits there with its
   * place kept. A pause that begins between its slot and its send puts it back to waiting, still confirmed.
   */
  private async run(id: string): Promise<void> {
    // sealed (Quit): no further attempt (2026-11-20 cross-check, C2)
    while (await this.attempt(id) === 'paused' && !this.sealed) await new Promise((resolve) => setTimeout(resolve, 250));
  }

  private async attempt(id: string): Promise<'paused' | void> {
    let rec = this.store.get(id) as DispatchCursor | undefined;
    if (!rec || rec.state !== 'approved') return;
    // Sealed for Quit (2026-11-20 cross-check, C2): an entry that was between two attempts (the 250 ms after the pause sent
    // it back) when stop() aborted the waiting ones was in none of them, and one stop() could not hold (a read-only store, a
    // write that failed) woke and waited for a slot the pause never gives, with Quit waiting for it. It takes no slot now:
    // the hold stop() makes is tried once more, a failure left to the next start, which holds it anyway.
    if (this.sealed) {
      if (!this.store.readOnly) { try { this.change(rec, 'held', { stateReason: 'Lattice Aspect was shutting down before this was sent. Confirm it again to send it.', queue: undefined }, 'held at shutdown'); } catch { /* the next start holds it anyway */ } }
      return;
    }
    const ctl = new AbortController();
    this.waiting.set(id, ctl);
    let release: (() => void) | undefined;
    try {
      release = await this.ctx.providers.runner.acquireSlot({ kind: modeOf(rec.route), projectId: rec.projectId }, {
        signal: ctl.signal,
        onQueued: (info) => {
          const r = this.store.get(id);
          if (r?.state === 'approved') this.store.mutate(() => touch(r, { queue: { since: nowIso(), detail: `Waiting for a free ${rec!.route === 'continue' ? 'turn' : 'delivery'} slot: ${info.held} of ${info.limit} in use${info.positionInKey > 1 ? `, ${info.positionInKey - 1} ahead in this project` : ''}.` } }));
        },
      });
    } catch (e) {
      if (!(e instanceof Cancelled)) {
        const r = this.store.get(id);
        if (r?.state === 'approved') this.change(r, 'held', { stateReason: `Not sent: ${(e as Error).message}`, queue: undefined }, 'could not get a slot');
      }
      return;
    } finally {
      this.waiting.delete(id);
    }
    try {
      rec = this.store.get(id) as DispatchCursor | undefined;
      if (!rec || rec.state !== 'approved') return void release();
      if (this.sealed || !this.enabled) return void (release(), this.change(rec, 'held', { stateReason: this.sealed ? 'Lattice Aspect was shutting down before this was sent.' : this.disabledReason, queue: undefined }, 'not sent'));
      // checked again just before the side effect: identity, ownership, permissions, destination, repository, words
      const check = await this.revalidate(rec);
      // cancelled, or held at shutdown, while the check ran: nothing is sent
      if (rec.state !== 'approved' || this.sealed) return void release();
      if (!check.ok) return void (release(), this.change(rec, 'held', { stateReason: check.reason, queue: undefined }, 'changed before sending'));
      // the pause began while this was being checked: nothing is sent, and it waits for a slot again
      if (this.ctx.pause?.holding()) { release(); release = undefined; return 'paused'; }
      const file = this.ctx.agents.transcriptFile(rec.target.provider, rec.target.sessionId);
      const attempt = { id: newId('att'), startedAt: nowIso() };
      // written before anything is sent: a crash from here on reopens it as delivery-unknown, never as a resend
      this.change(rec, 'dispatching', { attempts: [...rec.attempts, attempt], queue: undefined, cursor: { offset: transcriptSize(file) } } as Partial<DispatchCursor>, 'sending');
      const provenance: Provenance = rec.origin === 'agent-assisted' ? { kind: 'handoff', ref: rec.correlationId } : { kind: 'user' };
      let turn: AgentTurn;
      try {
        turn = await this.ctx.agents.deliver(rec.target.provider, rec.target.sessionId, { text: rec.text, mode: modeOf(rec.route), permission: 'read-only', confirmed: true }, {
          provenance,
          dispatchId: rec.id,
          admitted: release,
          fresh: true,
          hooks: { onExit: (t) => this.onExit(id, attempt.id, t) },
        });
        release = undefined;
        // A turn Agentic OS runs itself has taken the message once its process is running; its end is observed directly.
        const started = this.store.get(id);
        if (rec.route === 'continue' && started?.state === 'dispatching' && started.attempts.at(-1)?.id === attempt.id && turn.state === 'running') {
          this.change(started, 'acknowledged', { receipts: [...started.receipts, { kind: 'transport-ack', at: nowIso(), source: 'Lattice Aspect turn', detail: turn.transport?.detail ?? `Lattice Aspect started its own read-only turn in the session${turn.pid ? ` (process ${turn.pid})` : ''}.` }], work: { state: 'working', observedAt: nowIso() } }, 'the turn started');
        }
      } catch (e) {
        release = undefined; // deliver gives the slot back when it throws
        // nothing was started: the runner refuses before it spawns anything
        const r = this.store.get(id);
        // PAUSED: the pause began in the moment between this entry's last check and its send; it is held for a fresh confirmation
        const uncertain = (e as { code?: string }).code === 'UNKNOWN', stale = ['STALE', 'PAUSED'].includes((e as { code?: string }).code ?? ''), cancelled = (e as { code?: string }).code === 'CANCELLED';
        if (r?.state === 'dispatching') this.change(r, uncertain ? 'delivery-unknown' : stale ? 'held' : cancelled ? 'cancelled' : 'failed', { stateReason: `${uncertain ? 'Delivery unknown' : 'Not sent'}: ${(e as Error).message}`, attempts: r.attempts.map((a) => (a.id === attempt.id ? { ...a, endedAt: nowIso(), outcome: uncertain ? 'unknown' as const : 'refused' as const, detail: (e as Error).message.slice(0, 300) } : a)) }, uncertain ? 'delivery unknown' : 'refused before sending');
        return;
      }
      const r = this.store.get(id);
      if (r) this.store.mutate(() => touch(r, { attempts: r.attempts.map((a) => (a.id === attempt.id ? { ...a, turnId: turn.id } : a)) }));
    } finally {
      release?.();
    }
  }

  private async revalidate(rec: DispatchCursor): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (rec.approval.bootId !== this.bootId) return { ok: false, reason: 'Lattice Aspect restarted since you confirmed. Confirm it again to send it.' };
    let now: { agent: AgentSummary; identity: SessionIdentity };
    try {
      now = await this.identity(rec.target.provider, rec.target.sessionId, true);
    } catch (e) {
      return { ok: false, reason: `The target session cannot be found now (${(e as Error).message}).` };
    }
    const cap = now.identity.routes.find((r) => r.route === rec.route);
    if (!cap || cap.state === 'unsupported' || cap.state === 'unavailable') return { ok: false, reason: `That session can no longer take a message by ${rec.route}: ${cap?.detail ?? 'not offered now.'}` };
    if (now.identity.fingerprint !== rec.targetFingerprint || cap.permissions !== rec.permissions) return { ok: false, reason: `${describeChange(undefined, now.identity)} It now runs with ${cap.permissions}.` };
    const provenance: Provenance = rec.origin === 'agent-assisted' ? { kind: 'handoff', ref: '' } : { kind: 'user' };
    if (sha256(deliveredText(rec.route, provenance, rec.text)) !== rec.payloadHash) return { ok: false, reason: 'The message would not go out exactly as confirmed.' };
    if (rec.kind === 'handoff' && rec.refs?.tree) {
      const g = await this.reviewedTree(rec);
      if (!g) return { ok: false, reason: `${gitMissingReason() ?? 'Repository observation is unavailable.'} Nothing was submitted; retry the observation before approving this unchanged content.` };
      if (g.tree !== rec.refs.tree) return { ok: false, reason: describeTreeChange(rec.refs, g) };
    }
    return { ok: true };
  }

  /**
   * The delivery process ended. Only the attempt the entry is waiting on may change it: a late callback from an earlier
   * attempt cannot touch a newer one (the rule behind Orgtree's per-attempt turn records, engine/backend/orgtree/turnlog.py).
   */
  private onExit(id: string, attemptId: string, t: AgentTurn): void {
    this.checkEvidence(true);
    const rec = this.store.get(id) as DispatchCursor | undefined;
    if (!rec || rec.attempts.at(-1)?.id !== attemptId) return;
    const endAttempt = (outcome: 'acknowledged' | 'refused' | 'unknown', detail?: string) => rec.attempts.map((a) => (a.id === attemptId ? { ...a, endedAt: nowIso(), outcome, ...(detail ? { detail: detail.slice(0, 300) } : {}) } : a));
    const action = this.store.state.managed.actions.find(a => a.dispatchId === id && a.kind === 'send');
    const unsent = managedNonDelivery(action, action?.custody ?? (action ? this.ctx.agents.managed?.custody.get(action.sessionId) : undefined));
    if (unsent && ['dispatching', 'delivery-unknown'].includes(rec.state)) {
      this.change(rec, unsent, { attempts: endAttempt('refused', action?.error), stateReason: action?.error ?? 'The managed action ended before input submission.' }, 'not submitted');
      return;
    }
    if (rec.route === 'continue') {
      if (t.transport && t.transport.outcome !== 'acknowledged' && rec.state === 'dispatching') {
        this.change(rec, t.transport.outcome === 'unknown' ? 'delivery-unknown' : 'failed', { attempts: endAttempt(t.transport.outcome), stateReason: t.error ?? 'No native acknowledgement was observed.', work: { state: 'unknown', observedAt: nowIso() } }, 'native delivery not acknowledged');
        return;
      }
      // Agentic OS owns this turn: its end is the work's end, observed directly
      const work: { state: WorkState; observedAt: string; detail?: string; replyExcerpt?: string } = t.state === 'done' ? { state: 'replied', observedAt: nowIso(), ...(t.resultText ? { replyExcerpt: t.resultText.replace(/\s+/g, ' ').trim().slice(0, 600) } : {}) } : { state: 'stopped', observedAt: nowIso(), detail: (t.error ?? t.state).slice(0, 300) };
      if (rec.state === 'dispatching') {
        if (t.sessionId) this.change(rec, 'acknowledged', { attempts: endAttempt('acknowledged'), work, receipts: [...rec.receipts, { kind: 'turn-ended', at: nowIso(), source: 'Lattice Aspect turn', detail: `The turn ${t.state}.` }] }, `the turn ${t.state}`);
        else this.change(rec, 'failed', { attempts: endAttempt('refused', t.error), stateReason: t.error ?? 'The turn ended before it started.' }, 'the turn did not start');
      } else if (rec.state === 'acknowledged') {
        this.store.mutate(() => touch(rec, { attempts: endAttempt('acknowledged'), work, receipts: [...rec.receipts, { kind: 'turn-ended', at: nowIso(), source: 'Lattice Aspect turn', detail: `The turn ${t.state}.` }] }));
        this.emit(rec, `the turn ${t.state}`, `work.${work.state}`);
      }
      return;
    }
    if (rec.state !== 'dispatching') return;
    const tr = t.transport ?? { outcome: 'unknown' as const, detail: t.error ?? 'No answer from the provider.' };
    const source = rec.route === 'relay' ? "Claude Code's delivery result" : 'codex queue';
    if (tr.outcome === 'acknowledged') {
      this.change(rec, 'acknowledged', { attempts: endAttempt('acknowledged', tr.detail), receipts: [...rec.receipts, { kind: 'transport-ack', at: nowIso(), source, detail: `${tr.detail ?? 'Taken.'}${tr.altered ? ' The relay changed the text on the way, so it may have arrived changed.' : ''}` }] }, tr.altered ? 'delivered, but the relay changed the text' : 'delivered');
    } else if (tr.outcome === 'refused') {
      this.change(rec, 'failed', { attempts: endAttempt('refused', tr.detail), stateReason: tr.detail ?? 'The provider refused it.', receipts: [...rec.receipts, { kind: 'transport-refused', at: nowIso(), source, detail: tr.detail ?? 'refused' }] }, 'not delivered');
    } else {
      this.change(rec, 'delivery-unknown', { attempts: endAttempt('unknown', tr.detail), stateReason: tr.detail ?? 'The delivery ended without an answer.' }, 'delivery unknown');
      this.reconcileOne(rec);
    }
  }

  private consumeRestoredDraft(rec: DispatchRecord) {
    if (!this.drafts || !rec.restoredDraft || rec.state !== 'acknowledged') return;
    const current = managedDraft(this.drafts, rec.target.key);
    if (current.version === rec.restoredDraft.version && current.handoffDispatchId === rec.restoredDraft.dispatchId) this.drafts.remove(`conversation:${rec.target.key}`);
  }

  // ------------------------------------------------------------------ observing the work

  /** Evidence is checked while viewed and when review ends; a reply never silently refreshes its reviewed tree. */
  private checkEvidence(force = false): void {
    if (this.store.readOnly) return;
    let started = 0;
    for (const rec of this.store.state.dispatches) {
      const refs = rec.refs;
      if (!refs?.root || !refs.tree || refs.staleAt || rec.resolution || rec.state === 'cancelled') continue;
      const cacheKey = `${refs.root}:${rec.source.key ?? ''}:${rec.projectId ?? ''}:${JSON.stringify(refs.scope)}`;
      if (this.evidenceInFlight.has(cacheKey) || !force && Date.now() - (this.evidenceCheckedAt.get(cacheKey) ?? 0) < OBSERVE_EVERY_MS) continue;
      if (started++ >= 4) break;
      this.evidenceInFlight.add(cacheKey); this.evidenceCheckedAt.set(cacheKey, Date.now());
      const fingerprint = refs.tree;
      void this.reviewedTree(rec, true).then(current => {
        if (!current || this.store.readOnly || this.sealed) return;
        for (const candidate of this.store.state.dispatches) {
          const value = candidate.refs;
          if (!value || value.tree !== fingerprint || value.staleAt || value.root !== refs.root || JSON.stringify(value.scope) !== JSON.stringify(refs.scope) || candidate.resolution || candidate.state === 'cancelled') continue;
          if (current.tree !== value.tree) this.store.mutate(() => { value.staleAt = nowIso(); value.staleReason = describeTreeChange(value, current); });
        }
      }).catch(() => undefined).finally(() => { this.evidenceInFlight.delete(cacheKey); this.evidenceCheckedAt.set(cacheKey, Date.now()); });
    }
  }
  private async reviewedTree(rec: DispatchRecord, background = false): Promise<TreeState | undefined> {
    const refs = rec.refs, scope = refs?.scope;
    if (!refs?.root || scope?.version !== 1) return undefined;
    const project = rec.projectId ? this.ctx.store.state.projects.find(p => p.id === rec.projectId && !p.archived) : undefined;
    if (scope.projectRoot && (!project?.rootPath || path.resolve(scope.projectRoot).toLowerCase() !== path.resolve(project.rootPath).toLowerCase())) return undefined;
    const source = rec.source.provider && rec.source.key ? this.ctx.agents.managed?.find(rec.source.provider, rec.source.key.slice(rec.source.key.indexOf(':') + 1)) : undefined;
    if (source && path.resolve(source.cwd).toLowerCase() !== path.resolve(scope.sourceCwd).toLowerCase()) return undefined;
    // Older scratch records can be authorized only through the still-owned managed source.
    return recordedEvidence(source && !source.projectId ? { ...refs, scope: { ...scope, managedScratch: true } } : refs, project?.rootPath, { lane: background ? 'background' : 'control' });
  }

  /**
   * Bring delivered entries up to date from the receiving sessions' transcripts: read-only, bounded, at most every few
   * seconds per entry, for a week after sending. Called when a page asks, never on a timer.
   */
  async observe(): Promise<void> {
    if (this.store.readOnly) return;
    const now = Date.now();
    const due = this.store.state.dispatches.filter((d) => !d.resolution && (d.state === 'acknowledged' || d.state === 'delivery-unknown') && d.route !== 'continue' && now - Date.parse(d.updatedAt) < OBSERVE_FOR_MS && d.work.state !== 'replied' && now - (this.observedAt.get(d.id) ?? 0) > OBSERVE_EVERY_MS) as DispatchCursor[];
    if (!due.length) return;
    const list = await this.ctx.agents.list();
    for (const rec of due) {
      this.observedAt.set(rec.id, now);
      if (rec.state === 'delivery-unknown') {
        this.reconcileOne(rec);
        continue;
      }
      const file = this.ctx.agents.transcriptFile(rec.target.provider, rec.target.sessionId);
      let cursor = rec.cursor ?? { offset: 0 };
      const receipts = [...rec.receipts];
      if (cursor.deliveredAt === undefined) {
        const payload = deliveredText(rec.route, rec.origin === 'agent-assisted' ? { kind: 'handoff', ref: '' } : { kind: 'user' }, rec.text);
        const r = findDelivered(rec.target.provider, file, cursor, payload);
        cursor = r.cursor;
        if (r.found) receipts.push({ kind: 'transcript-observed', at: nowIso(), source: "the session's transcript", detail: `The message is in its transcript${r.found.at ? ` (recorded ${r.found.at})` : ''}.` });
      }
      const live = list.agents.find((a) => a.key === rec.target.key);
      const seen = workAfter(rec.target.provider, file, cursor, live ? (live.stateSource === 'file-activity' && live.state === 'active' ? 'unknown' : live.state) : 'unknown');
      const work = cursor.deliveredAt === undefined ? rec.work : { state: seen.state, ...(seen.at ? { observedAt: seen.at } : { observedAt: nowIso() }), ...(seen.detail ? { detail: seen.detail } : {}), ...(seen.reply ? { replyExcerpt: seen.reply } : {}) };
      const changed = work.state !== rec.work.state || receipts.length !== rec.receipts.length;
      if (seen.state === 'replied' && rec.work.state !== 'replied') receipts.push({ kind: 'reply-observed', at: nowIso(), source: "the session's transcript", detail: 'A reply after the message. It is the agent’s account, not verified completion.' });
      if (!changed && cursor.offset === rec.cursor?.offset) continue;
      this.store.mutate(() => touch(rec, { cursor, receipts, work } as Partial<DispatchCursor>));
      if (changed) this.emit(rec, work.state === 'replied' ? 'the receiving session replied; ready for your review' : work.state === 'received' ? 'arrived in the receiving transcript' : work.state === 'working' ? 'the receiving session is working on it' : `the receiving session ${work.state}`, `work.${work.state}`);
    }
  }

  // ------------------------------------------------------------------ attention, usage, roles

  /** facts: the agents list a caller already read for this request (the Canvas), so it is not read twice. */
  async attention(projectId?: string, facts?: Awaited<ReturnType<AgentService['attentionFacts']>>): Promise<AttentionReport> {
    if (!this.enabled) return { checkedAt: nowIso(), items: [], unread: [] };
    await this.observe().catch(() => undefined);
    const f = facts ?? (await this.ctx.agents.attentionFacts());
    const report = deriveAttention({ now: Date.now(), bootId: this.bootId, agents: f.agents, facts: f.facts, claudeLive: f.claudeLive, turns: f.turns, running: this.ctx.providers.runner.running(), dispatches: this.store.state.dispatches, marks: this.store.state.attentionMarks, managed: this.store.state.managed });
    return projectId ? { ...report, items: report.items.filter((i) => i.projectId === projectId) } : report;
  }

  /** Acknowledge, snooze, resolve or reopen an attention item. Only its key is stored; it returns with new evidence. */
  mark(key: string, state: 'acknowledged' | 'snoozed' | 'resolved' | 'open', until?: string): void {
    if (!/^[\w:.@-]{1,300}$/.test(key)) throw err('Not an attention item key.', 'BAD_REQUEST');
    this.store.mutate((s) => {
      if (state === 'open') delete s.attentionMarks[key];
      else s.attentionMarks[key] = { state, at: nowIso(), ...(state === 'snoozed' ? { until: until ?? new Date(Date.now() + SNOOZE_MS).toISOString() } : {}) };
      // A snooze that has run out is forgotten, and so is a live item's mark after two weeks: its key carries the
      // evidence, so the item has long changed. A Needs-you row's mark (`needs:`) is keyed by the row's own words and lasts
      // as long as they do: a summary's resolved rows came back as new after two weeks with nothing new (2026-11-03).
      // Only the oldest go beyond NEEDS_MARKS_MAX.
      const now = Date.now();
      const cutoff = new Date(now - 14 * 24 * 60 * 60 * 1000).toISOString();
      for (const [k, m] of Object.entries(s.attentionMarks)) if ((m.state === 'snoozed' && !activeMark(m, now)) || (!k.startsWith('needs:') && m.at < cutoff)) delete s.attentionMarks[k];
      const rows = Object.entries(s.attentionMarks).filter(([k]) => k.startsWith('needs:')).sort((x, y) => y[1].at.localeCompare(x[1].at));
      for (const [k] of rows.slice(NEEDS_MARKS_MAX)) delete s.attentionMarks[k];
    });
  }

  /** The marks in force now, by key: the Needs-you list applies them to items that are not attention items (2026-10-13). */
  marks(): Record<string, AttentionMark> {
    const now = Date.now();
    const out: Record<string, AttentionMark> = {};
    for (const [k, m] of Object.entries(this.store.state.attentionMarks)) {
      const a = activeMark(m, now);
      if (a) out[k] = a;
    }
    return out;
  }

  /** Codex's account read for the usage row, when the platform routes set one up (server/platform/codex-account-usage.ts). */
  codexAccount?: () => { observedAt: string; info: Record<string, unknown> } | undefined;
  private statusLine() {
    return readClaudeStatusLine(claudeStatusLineFile(this.ctx.config.dataDir));
  }

  async usage(): Promise<UsageReport> {
    const f = await this.ctx.agents.attentionFacts();
    const now = Date.now();
    const u = this.store.state.usage;
    return { checkedAt: nowIso(), providers: mergeStoredSignIn([claudeUsage(u.claude, f.facts, now, u.claudeWindows, this.statusLine()), codexUsage(this.codexSessions, u.codex, now, this.codexAccount?.())], this.storedSignIn?.() ?? []), slots: this.slots(), costs: turnCosts(f.turns, now) };
  }

  /** The live readings through each tool's own sign-in (platform/signin/scheduler.ts), set by createContext; each provider's is off until the owner turns it on. */
  storedSignIn?: () => ProviderUsage[];

  /**
   * The providers' own readings alone, from what is already known: no agent list is read and no CLI is run, so the
   * status bar can ask every minute. Transcript quota records count once a list has read them.
   */
  providerUsage(): Pick<UsageReport, 'checkedAt' | 'providers'> {
    const now = Date.now();
    const u = this.store.state.usage;
    return { checkedAt: nowIso(), providers: mergeStoredSignIn([claudeUsage(u.claude, this.ctx.agents.knownFacts(), now, u.claudeWindows, this.statusLine()), codexUsage(this.codexSessions, u.codex, now, this.codexAccount?.())], this.storedSignIn?.() ?? []) };
  }

  private recordUsage(provider: AgentSummary['provider'], info: unknown, at: string): void {
    if (this.store.readOnly || !info || typeof info !== 'object' || managedOnly(provider)) return;
    // keep only plain values, bounded: the provider's own report, nothing more
    const plain = JSON.parse(JSON.stringify(info, (_k, v) => (typeof v === 'string' ? v.slice(0, 80) : v))) as Record<string, unknown>;
    const type = provider === 'claude' ? claudeLimitType(plain) : undefined;
    try {
      this.store.mutate((s) => {
        s.usage[provider] = { observedAt: at, info: plain };
        if (type) s.usage.claudeWindows = { ...s.usage.claudeWindows, [type]: { observedAt: at, info: plain } };
      });
    } catch {
      // usage is best-effort; a failed write never affects a turn
    }
  }

  /** Point a project's role at a session (or clear it). A role routes suggestions; it grants nothing. */
  setRole(projectId: string, role: ProjectRole['role'], sessionKey: string | null): ProjectRole[] {
    this.store.mutate((s) => {
      s.roles = s.roles.filter((r) => !(r.projectId === projectId && r.role === role));
      if (sessionKey) s.roles.push({ projectId, role, sessionKey, setAt: nowIso() });
    });
    return this.store.state.roles.filter((r) => r.projectId === projectId);
  }

  roles(projectId?: string): ProjectRole[] {
    return this.store.state.roles.filter((r) => !projectId || r.projectId === projectId);
  }

  // ------------------------------------------------------------------ relationships the owner makes (the Canvas)

  /** Project associations and collaboration links in force, and the revision a page passes back when it changes one. */
  relationships(): { associations: ProjectAssociation[]; links: CollaborationLink[]; relationsRev: number } {
    const s = this.store.state;
    return { associations: s.associations.filter((a) => !a.removedAt), links: s.links.filter((l) => !l.removedAt), relationsRev: s.relationsRev };
  }

  /**
   * Refuse a change from a page that loaded relationships at `knownRev` when what it changes was changed or removed
   * after that: a stale window cannot overwrite a newer change or bring back something removed elsewhere.
   */
  private assertFresh(thing: { rev: number; removedRev?: number } | undefined, knownRev: number, what: string): void {
    if (thing && Math.max(thing.rev, thing.removedRev ?? 0) > knownRev) throw err(`${what} changed in another window since this page loaded. Look at it again before changing it.`, 'CONFLICT');
  }

  private assertRelationsWritable(): void {
    if (this.store.readOnly) throw err(this.store.readOnlyReason ?? 'Relationships are read-only.', 'UNAVAILABLE');
  }

  /** The session behind a key, read the way the list reads it (metadata only; nothing is started or resumed). */
  private async sessionFor(sessionKey: string): Promise<AgentSummary> {
    const [, provider, id = ''] = /^(claude|codex):(.+)$/.exec(sessionKey) ?? [];
    if (!provider || !SESSION_ID_RE.test(id)) throw err('Only a Claude Code or Codex session with a session id can be connected.', 'BAD_REQUEST');
    try {
      return await this.ctx.agents.get(provider as AgentSummary['provider'], id);
    } catch {
      throw err('That session was not found on this machine.', 'NOT_FOUND');
    }
  }

  private projectName(projectId: string): string {
    const p = this.ctx.store.state.projects.find((x) => x.id === projectId);
    if (!p) throw err('Project not found', 'NOT_FOUND');
    return p.name;
  }

  /**
   * Show a session as taking part in a project, with an optional role (or change its role). It changes nothing about the
   * session: not its folder, worktree, access, instructions, or the project a handoff to it belongs to. The same one
   * twice returns the existing one.
   */
  async associate(input: { projectId: string; sessionKey: string; role?: ProjectRole['role'] | null; knownRev: number }): Promise<{ association: ProjectAssociation; created: boolean; relationsRev: number }> {
    this.assertRelationsWritable();
    const projectName = this.projectName(input.projectId);
    const agent = await this.sessionFor(input.sessionKey);
    const s = this.store.state;
    const same = (a: ProjectAssociation) => a.projectId === input.projectId && a.sessionKey === agent.key;
    const role = input.role ?? undefined;
    const active = s.associations.find((a) => same(a) && !a.removedAt);
    if (active) {
      if (active.role === role) return { association: active, created: false, relationsRev: s.relationsRev };
      this.assertFresh(active, input.knownRev, 'This project link');
      this.store.mutate((st) => {
        active.rev = ++st.relationsRev;
        if (role) active.role = role;
        else delete active.role;
      });
      this.relationEvent('relationship.role', input.projectId, active.id, `${agent.title.slice(0, 80)} in ${projectName}: ${role ? `role set to ${role}` : 'role cleared'}`);
      return { association: active, created: false, relationsRev: this.store.state.relationsRev };
    }
    this.assertFresh(newestRemoved(s.associations.filter(same)), input.knownRev, 'This project link');
    if (s.associations.filter((a) => !a.removedAt).length >= RELATION_LIMIT) throw err(`There are already ${RELATION_LIMIT} project links.`, 'BAD_REQUEST');
    const association = this.store.mutate((st) => {
      const a: ProjectAssociation = { id: newId('asc'), projectId: input.projectId, sessionKey: agent.key, ...(role ? { role } : {}), createdAt: nowIso(), rev: ++st.relationsRev };
      st.associations = pruneTombstones([...st.associations, a]);
      return a;
    });
    this.relationEvent('relationship.associated', input.projectId, association.id, `${agent.title.slice(0, 80)} shown as taking part in ${projectName}${role ? ` (${role})` : ''}; its folder and access are unchanged`);
    return { association, created: true, relationsRev: this.store.state.relationsRev };
  }

  /** Stop showing a session under a project by hand. Only the association goes; the session and its observed project stay. */
  unassociate(id: string, knownRev: number): { association: ProjectAssociation; relationsRev: number } {
    this.assertRelationsWritable();
    const a = this.store.state.associations.find((x) => x.id === id);
    if (!a) throw err('That project link was not found.', 'NOT_FOUND');
    if (a.removedAt) return { association: a, relationsRev: this.store.state.relationsRev };
    this.assertFresh(a, knownRev, 'This project link');
    this.store.mutate((st) => {
      a.removedRev = ++st.relationsRev;
      a.removedAt = nowIso();
    });
    const name = this.ctx.store.state.projects.find((p) => p.id === a.projectId)?.name ?? a.projectId;
    this.relationEvent('relationship.unassociated', a.projectId, a.id, `A session (${a.sessionKey.slice(0, 20)}…) is no longer shown under ${name} by hand; the session itself is unchanged`);
    return { association: a, relationsRev: this.store.state.relationsRev };
  }

  /**
   * "Review with" or "collaborate with", from one session to another, within a project. Saving it sends nothing and
   * grants nothing: it offers "Request review" and "Hand off now", which go through the handoff dialog and the outbox.
   * The same link twice returns the existing one; the reverse direction is a link of its own.
   */
  async link(input: { projectId: string; sourceKey: string; targetKey: string; kind: LinkKind; knownRev: number }): Promise<{ link: CollaborationLink; created: boolean; relationsRev: number }> {
    this.assertRelationsWritable();
    if (input.sourceKey.toLowerCase() === input.targetKey.toLowerCase()) throw err('An agent cannot be linked with itself.', 'BAD_REQUEST');
    const projectName = this.projectName(input.projectId);
    const source = await this.sessionFor(input.sourceKey);
    const target = await this.sessionFor(input.targetKey);
    const s = this.store.state;
    const same = (l: CollaborationLink) => l.projectId === input.projectId && l.sourceKey === source.key && l.targetKey === target.key && l.kind === input.kind;
    const active = s.links.find((l) => same(l) && !l.removedAt);
    if (active) return { link: active, created: false, relationsRev: s.relationsRev };
    this.assertFresh(newestRemoved(s.links.filter(same)), input.knownRev, 'This collaboration link');
    if (s.links.filter((l) => !l.removedAt).length >= RELATION_LIMIT) throw err(`There are already ${RELATION_LIMIT} collaboration links.`, 'BAD_REQUEST');
    const link = this.store.mutate((st) => {
      const l: CollaborationLink = { id: newId('lnk'), projectId: input.projectId, sourceKey: source.key, targetKey: target.key, kind: input.kind, createdAt: nowIso(), rev: ++st.relationsRev };
      st.links = pruneTombstones([...st.links, l]);
      return l;
    });
    this.relationEvent('relationship.linked', input.projectId, link.id, `${source.title.slice(0, 60)} ${input.kind === 'review' ? 'reviews with' : 'collaborates with'} ${target.title.slice(0, 60)} in ${projectName} (a saved link; nothing was sent)`);
    return { link, created: true, relationsRev: this.store.state.relationsRev };
  }

  /** Remove a collaboration link. Handoffs already prepared or sent between the two are not touched. */
  unlink(id: string, knownRev: number): { link: CollaborationLink; relationsRev: number } {
    this.assertRelationsWritable();
    const l = this.store.state.links.find((x) => x.id === id);
    if (!l) throw err('That collaboration link was not found.', 'NOT_FOUND');
    if (l.removedAt) return { link: l, relationsRev: this.store.state.relationsRev };
    this.assertFresh(l, knownRev, 'This collaboration link');
    this.store.mutate((st) => {
      l.removedRev = ++st.relationsRev;
      l.removedAt = nowIso();
    });
    this.relationEvent('relationship.unlinked', l.projectId, l.id, `Collaboration link removed (${l.kind === 'review' ? 'review with' : 'collaborate with'}); handoffs between the two are unchanged`);
    return { link: l, relationsRev: this.store.state.relationsRev };
  }

  private relationEvent(type: string, projectId: string, entityId: string, summary: string): void {
    try {
      this.ctx.store.appendEvent({ type, entityType: 'relationship', entityId, projectId, actor: { kind: 'user', name: 'user' }, summary });
    } catch {
      // the relationship is saved; its activity line is best-effort
    }
  }

  // ------------------------------------------------------------------ persistence helpers

  private change(rec: DispatchRecord, to: DispatchRecord['state'], patch: Partial<DispatchCursor>, what: string): void {
    this.store.mutate(() => transition(rec, to, patch));
    try { this.consumeRestoredDraft(rec); } catch { rec.stateReason = 'Delivery acknowledged; the matching restored draft could not be removed and remains recoverable. Reload before reviewing it again.'; }
    this.emit(rec, what);
  }

  /** The activity log entry for a record's current revision, written after the state (see store.ts). */
  private emit(rec: DispatchRecord, what: string, kind: string = rec.state): void {
    const label = `${rec.kind === 'handoff' ? 'Handoff' : 'Follow-up'} to ${rec.target.title.slice(0, 80)}`;
    try {
      this.ctx.store.appendEvent({ id: `ev_${rec.id}_r${rec.rev}`, type: `dispatch.${kind}`, entityType: 'dispatch', entityId: rec.id, projectId: rec.projectId, actor: { kind: 'system', name: 'Lattice Aspect outbox' }, summary: `${label}: ${what}`, payload: { dispatchId: rec.id, correlationId: rec.correlationId, rev: rec.rev, state: rec.state, target: rec.target.key, ...(rec.source.key ? { source: rec.source.key } : {}) } });
      rec.eventRev = rec.rev;
    } catch {
      // the state is already saved; the next start writes the missing event (reconcileEvents)
    }
  }

  /** Write, once, the events a crash kept from being written after their state was saved. */
  reconcileEvents(): number {
    const missing = this.store.state.dispatches.filter((d) => d.eventRev < d.rev);
    if (!missing.length) return 0;
    const ids = missing.map((d) => `ev_${d.id}_r${d.rev}`);
    const present = this.ctx.store.eventIdsPresent(ids);
    let written = 0;
    for (const d of missing) {
      if (!present.has(`ev_${d.id}_r${d.rev}`)) {
        this.emit(d, `${d.state} (recorded after a restart)`);
        written++;
      } else d.eventRev = d.rev;
    }
    try {
      this.store.save();
    } catch {
      // the next start tries again; the event ids stay the same, so nothing is duplicated
    }
    return written;
  }

  /** Stop admitting and sending: queued entries are held (not dropped), and sends in progress are left to the runner's shutdown. */
  async stop(): Promise<void> {
    this.sealed = true;
    for (const ctl of this.waiting.values()) ctl.abort();
    for (const d of this.store.state.dispatches) if (d.state === 'approved' && !this.store.readOnly) {
      try {
        this.change(d, 'held', { stateReason: 'Lattice Aspect was shutting down before this was sent. Confirm it again to send it.', queue: undefined }, 'held at shutdown');
      } catch {
        // the next start holds it anyway
      }
    }
    await Promise.allSettled([...this.inFlight.values()]);
  }
}

/** The most recent removal among records of the same relationship. */
function newestRemoved<T extends { removedAt?: string; removedRev?: number }>(list: T[]): T | undefined {
  return list.filter((x) => x.removedAt).sort((a, b) => (b.removedRev ?? 0) - (a.removedRev ?? 0))[0];
}

/** Forget removals older than TOMBSTONE_DAYS, and the oldest beyond TOMBSTONE_MAX. Live relationships are kept. */
function pruneTombstones<T extends { removedAt?: string; removedRev?: number }>(list: T[]): T[] {
  const cutoff = new Date(Date.now() - TOMBSTONE_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const keep = new Set(list.filter((x) => x.removedAt && x.removedAt >= cutoff).sort((a, b) => (b.removedRev ?? 0) - (a.removedRev ?? 0)).slice(0, TOMBSTONE_MAX));
  return list.filter((x) => !x.removedAt || keep.has(x));
}
