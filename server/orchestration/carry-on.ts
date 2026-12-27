import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { Store } from '../store.js';
import type { AgentService } from '../agents/service.js';
import type { ManagedSessions } from '../agents/managed/service.js';
import type { OrchestrationService } from './service.js';
import type { RuntimeDetectionReport } from '../../shared/runtime-contract.js';
import { RUNTIME_KEYS, type RuntimeKey } from '../../shared/runtimes.js';
import type { ManagedAction, ManagedConfig, ManagedEvent, ManagedSession } from '../../shared/unified.js';
import type { DispatchView } from '../../shared/orchestration.js';
import { exhaustedReading, limitWords, localOfRuntime, noReset, providerOfRuntime, resetTime, runtimeName, type CarryOnChoice, type CarryOnOffer, type LimitFinding } from '../../shared/limits.js';
import { creditsText, paidPast } from '../../shared/usage-credits.js';
import { BODY_MAX, CARRY_ON_OBJECTIVE, buildCarryOnDraft, touchedFiles, withoutContextPacket } from './handoff.js';
import { coded } from '../lib/http.js';
import { newId, nowIso } from '../lib/ids.js';

/**
 * Carry on when a limit is hit (upgrade plan addition A, 2026-11-11). When a managed conversation's turn stopped at a
 * limit (its action carries a LimitFinding, shared/limits.ts), this offers the task to another runtime that can take it on
 * this PC now, with the context so far, and hands it over through the existing handoff path only when the owner chooses:
 *  - The offer (GET) reads and starts nothing: which runtimes are installed and signed in (runtime-detection.ts, its kept
 *    answer or a new detection, exactly as System › Runtimes reads it), which can run managed turns here (activation),
 *    which providers' own usage readings show a window used up, and a draft built from the conversation's own record.
 *  - The hand-over (POST, the page key, the app's origin and this start's approval token) creates the new managed agent
 *    with the configuration the owner set in the same dialog (creating one starts nothing) and prepares a handoff in the
 *    outbox (OrchestrationService.prepare). Nothing is sent: the owner confirms it there, as every handoff, and the send
 *    goes through the outbox's own checks, its fair slot and the pause.
 *  - The conversation that stopped is left as it is; its action records where the task went (handedTo).
 */

export interface CarryOnDeps {
  config: AppConfig;
  store: Store;
  agents: AgentService;
  managed: ManagedSessions;
  orchestration: OrchestrationService;
  /** The runtimes found on this PC and whether each is signed in: the kept detection, or a new one. */
  detection(): Promise<RuntimeDetectionReport | undefined>;
  worktrees?: { isAgentWorktree(cwd: string, projectRoot: string): boolean };
  /** Every session a team lists (the team service's): a teammate is never taken back (ManagedSessions.withdraw). */
  teamMembers?: () => ReadonlySet<string>;
}

export interface HandOverInput { idempotencyKey: string; runtime: RuntimeKey; title?: string; config: ManagedConfig; text: string; objective?: string; tree?: string }

/** Paths a conversation's tool and change events name (newest first), resolved against its folder; what touchedFiles reads. */
export function workPaths(events: readonly ManagedEvent[], root: string): string[] {
  const out: string[] = [];
  const take = (v: unknown) => {
    if (typeof v !== 'string' || !v.trim() || v.length > 1024 || /[\r\n]/.test(v)) return;
    out.push(path.isAbsolute(v) ? v : path.join(root, v));
  };
  for (let i = events.length - 1; i >= 0 && out.length < 64; i--) {
    const d = (events[i]!.detail ?? {}) as Record<string, unknown>;
    const args = (d.arguments ?? d.input) as Record<string, unknown> | undefined;
    if (args && typeof args === 'object') for (const k of ['file_path', 'path', 'notebook_path']) take(args[k]);
    take(d.path);
    if (Array.isArray(d.changes)) for (const c of d.changes) take((c as { path?: unknown } | null)?.path);
    const info = d.info && typeof d.info === 'object' ? d.info as Record<string, unknown> : undefined;
    if (info) for (const k of ['path', 'file_path', 'AbsolutePath', 'TargetFile']) take(info[k]);
  }
  return out;
}

export class CarryOn {
  constructor(private readonly deps: CarryOnDeps) {}

  /** The conversation and the send that stopped at a limit; refused when its newest send recognised none. */
  private stopped(sessionId: string): { s: ManagedSession; action: ManagedAction; limit: LimitFinding } {
    const s = this.deps.managed.get(sessionId);
    const found = this.deps.managed.limitOf(s.id);
    if (!found) throw coded('This conversation did not stop at a limit Lattice Aspect recognised, so there is nothing to carry on from here.', 'CONFLICT');
    return { s, ...found };
  }

  /** The most handoff text a runtime is given: BODY_MAX, or for a local model server whose window is set and small, that
   * many characters (about a quarter of its window, at four characters a token). */
  budget(runtime: RuntimeKey): number {
    if (runtime !== 'local-strata') return BODY_MAX;
    const windows = (this.deps.config.local?.endpoints ?? []).map((e) => e.contextTokens).filter((n): n is number => typeof n === 'number' && n > 0);
    return windows.length ? Math.max(1000, Math.min(BODY_MAX, ...windows)) : BODY_MAX;
  }

  /** Every runtime, each available or not with the reason; and, when none is, what to do instead. */
  async choices(s: ManagedSession, finding: LimitFinding): Promise<{ choices: CarryOnChoice[]; none?: string }> {
    let detection: RuntimeDetectionReport | undefined;
    try { detection = await this.deps.detection(); } catch { detection = undefined; }
    let usage: ReturnType<OrchestrationService['providerUsage']>['providers'] = [];
    try { usage = this.deps.orchestration.providerUsage().providers; } catch { usage = []; }
    const project = s.projectId ? this.deps.store.state.projects.find((p) => p.id === s.projectId && !p.archived && p.rootPath) : undefined;
    const where = project ? `in ${project.name}` : 'in a new scratch folder (the files this conversation made in its scratch folder aren’t there)';
    const choices = RUNTIME_KEYS.map((runtime): CarryOnChoice => {
      const provider = providerOfRuntime(runtime), localRuntime = localOfRuntime(runtime), label = runtimeName(runtime), budget = this.budget(runtime);
      const base = { runtime, provider, ...(localRuntime ? { localRuntime } : {}), label, budget };
      const no = (why: string): CarryOnChoice => ({ ...base, available: false, why, sentence: '' });
      if (runtime === finding.runtime && finding.kind !== 'context') return no(`This is the one that stopped at ${finding.kind === 'billing' ? 'a billing limit' : finding.kind === 'rate' ? 'a rate limit' : 'its usage limit'}.`);
      const blocked = this.deps.managed.activation(provider, 'admission');
      if (blocked) return no(blocked);
      const row = detection?.runtimes.find((r) => r.key === runtime);
      if (!row) return no('Lattice Aspect couldn’t check whether it’s on this PC just now. Click Check again in System › AI tools.');
      if (!row.installed) return no(row.where ?? `${label} was not found on this PC.`);
      if (row.signedIn === 'no') return no(`It isn’t signed in.${row.signInCommand ? ` Run \`${row.signInCommand}\` in a terminal.` : ''}`);
      const out = provider === 'local' ? undefined : exhaustedReading(usage, provider);
      if (out) return no(`Its ${out.window} is used up.${out.resetsAt ? ` It resets ${resetTime(out.resetsAt)}.` : ''}`);
      // its limit is used up and credits serve it: offered, and said before the person confirms
      const usageRow = usage?.find((p) => p.provider === provider), paid = usageRow && paidPast(usageRow, Date.now());
      const signedIn = row.signedIn === 'yes' || row.signedIn === 'not-needed' ? row.signedIn : 'unknown';
      const fresh = runtime === finding.runtime ? 'a fresh' : 'a new';
      // what is delivered, said as it is: the text edited here (up to the budget), after the repository's facts that
      // prepare() reads afresh and puts in front (renderedHandoff), and the vault notes of its context pack
      let sentence = `Starts ${fresh} ${label} agent ${where} with the permissions you set below. Once you confirm, it gets the text you edit here (what was asked, what was done, what is left and the files touched, up to ${budget.toLocaleString('en')} characters). Lattice Aspect puts the repository's current facts in front of it, and adds the notes its trust settings give a new agent.`;
      if (signedIn === 'unknown') sentence += ` Lattice Aspect can’t tell whether ${label} is signed in. If it isn’t, its first reply says so.`;
      if (paid) { const amount = creditsText(usageRow.credits!); sentence += ` It spends ${usageRow.credits!.name}: a limit of its plan is used up${amount ? ` (${amount})` : ''}.`; }
      if (runtime === 'local-strata') sentence += ' If its model server isn’t running, the conversation offers to start it.';
      return { ...base, available: true, signedIn, sentence };
    });
    if (choices.some((c) => c.available)) return { choices };
    const name = runtimeName(finding.runtime);
    const reset = finding.kind === 'context' ? '' : finding.resetsAt ? ` ${name} resets ${resetTime(finding.resetsAt)}. You can carry on in this conversation then.` : ` ${noReset(finding)} You can carry on in this conversation once ${name} takes requests again.`;
    return { choices, none: `No other AI tool on this PC can take this task right now.${reset}` };
  }

  /** The draft for one choice, from the conversation's own record and the repository's facts read now. */
  private async draft(s: ManagedSession, action: ManagedAction, limit: LimitFinding, pick: CarryOnChoice): Promise<NonNullable<CarryOnOffer['draft']>> {
    const facts = await this.deps.orchestration.carryOnFacts({ provider: s.provider, sessionId: s.id });
    const root = facts.root ?? s.cwd;
    // Claude's and Codex's native transcripts hold the message as their adapter sent it, the context packet in front of the
    // owner's text (claude.ts, codex.ts): what was asked is the text after it
    const asked = facts.events.filter((e) => e.role === 'user' && e.kind === 'text' && !e.sidechain && e.text?.trim()).map((e) => ({ text: withoutContextPacket(e.text!), ...(e.at ? { at: e.at } : {}), ...(e.handoff ? { handoff: true } : {}) })).filter((a) => a.text.trim()).slice(-6);
    const files = touchedFiles(workPaths(this.deps.managed.workEvents(s), root), root);
    let plan: ReturnType<AgentService['plan']>;
    try { plan = this.deps.agents.plan(s.provider, s.id); } catch { plan = undefined; }
    const open = plan?.steps.filter((x) => x.status !== 'completed').map((x) => x.text) ?? [];
    const said = limitWords(limit);
    const out = buildCarryOnDraft({ ref: newId('cry').slice(4, 14), ...(facts.project ? { project: { name: facts.project.name } } : {}), source: { title: s.title, runtime: runtimeName(limit.runtime), sessionId: s.id }, stopped: [`${said.title}.`, said.detail, said.reset].filter(Boolean).join(' '), ...(limit.words ? { stoppedWords: limit.words } : {}), asked, ...(action.text ? { stoppedRequest: action.text } : {}), events: facts.events, files, ...(plan ? { plan: { open, done: plan.steps.length - open.length, total: plan.steps.length } } : {}), root, receiver: pick.label, budget: pick.budget, outcomeUnknown: limit.outcome === 'unknown' });
    return { runtime: pick.runtime, text: out.text, budget: pick.budget, facts: facts.facts, warnings: [...facts.warnings, ...out.warnings], ...(facts.refs?.tree ? { tree: facts.refs.tree } : {}), objective: out.objective };
  }

  /** The offer: the finding, every runtime with whether it can take the task now, and a draft for the chosen (or first) one. */
  async offer(sessionId: string, chosen?: RuntimeKey): Promise<CarryOnOffer> {
    const { s, action, limit } = this.stopped(sessionId);
    const { choices, none } = await this.choices(s, limit);
    const pick = choices.find((c) => c.available && c.runtime === chosen) ?? choices.find((c) => c.available);
    const draft = pick ? await this.draft(s, action, limit, pick) : undefined;
    const c = s.config;
    const sourcePermissions = { policy: c.policy, ...(c.role ? { role: c.role } : {}), ...(c.access ? { access: c.access } : {}), ...(c.network ? { network: c.network } : {}), ...(c.domains?.length ? { domains: c.domains } : {}), ...(c.locations?.length ? { locations: c.locations } : {}), ...(c.approvals ? { approvals: c.approvals } : {}) };
    const outboxOff = this.outboxOff();
    return { sessionId: s.id, key: s.key, title: s.title, provider: s.provider, actionId: action.id, finding: limit, sourcePermissions, choices, ...(none ? { none } : {}), ...(outboxOff ? { outboxOff } : {}), ...(draft ? { draft } : {}), checkedAt: nowIso() };
  }

  /** Why a hand-over cannot be prepared now, said before the owner chooses: the outbox is turned off or read-only. */
  private outboxOff(): string | undefined {
    const o = this.deps.orchestration;
    return o.enabled ? undefined : `A hand-over cannot be prepared: the outbox is off or read-only (${(o.disabledReason ?? 'orchestration is turned off').replace(/\.\s*$/, '')}). Nothing would be created or sent. You can carry on in this conversation once its limit resets.`;
  }

  /**
   * The owner's choice: a new managed agent with the configuration he set, in the same project (and the same agent
   * worktree when the conversation worked in one), and a handoff to it prepared in the outbox. Nothing is sent here. The
   * same key again returns the same agent and the same outbox entry.
   */
  async handOver(sessionId: string, input: HandOverInput): Promise<{ session: ManagedSession; dispatch: DispatchView }> {
    const { s, action, limit } = this.stopped(sessionId);
    // the outbox off or read-only: prepare() would refuse, so nothing is created
    const off = this.outboxOff();
    if (off) throw coded(off, 'UNAVAILABLE');
    const { choices } = await this.choices(s, limit);
    const pick = choices.find((c) => c.runtime === input.runtime);
    if (!pick?.available) throw coded(pick ? `${pick.label} cannot take this task now: ${pick.why ?? 'it is not available.'}` : 'That runtime is not one Lattice Aspect can offer here.', 'CONFLICT');
    if (pick.provider === 'local' && (input.config.localRuntime ?? 'strata') !== (pick.localRuntime ?? 'strata')) throw coded(`The configuration is for the other Local runtime, not ${pick.label}.`, 'BAD_REQUEST');
    if (input.text.length > pick.budget) throw coded(`The handoff is ${input.text.length.toLocaleString('en')} characters; ${pick.label} is given ${pick.budget.toLocaleString('en')} at most. Shorten it.`, 'BAD_REQUEST');
    const project = s.projectId ? this.deps.store.state.projects.find((p) => p.id === s.projectId && !p.archived && p.rootPath) : undefined;
    const workRoot = project?.rootPath && path.resolve(s.cwd).toLowerCase() !== path.resolve(project.rootPath).toLowerCase() && this.deps.worktrees?.isAgentWorktree(s.cwd, project.rootPath) ? s.cwd : undefined;
    const key = `carry-on:${input.idempotencyKey}`;
    const before = new Set(this.deps.managed.all().map((x) => x.id));
    const session = this.deps.managed.create({ idempotencyKey: key, provider: pick.provider, title: (input.title?.trim() || `Carry on: ${s.title}`).slice(0, 160), ...(project ? { projectId: project.id } : {}), ...(workRoot ? { workRoot } : {}), config: input.config });
    let dispatch: DispatchView;
    try {
      dispatch = await this.deps.orchestration.prepare({ idempotencyKey: key, kind: 'handoff', ...(project ? { projectId: project.id } : {}), target: { provider: pick.provider, sessionId: session.id }, route: 'continue', text: input.text, objective: (input.objective?.trim() || CARRY_ON_OBJECTIVE).slice(0, 500), source: { provider: s.provider, sessionId: s.id }, ...(input.tree ? { tree: input.tree } : {}) });
    } catch (error) {
      // the owner's action was refused, so what it made goes with it (review of addition A): the agent this call created,
      // which has run nothing and no outbox entry names, is taken back (withdraw refuses one that was used or is in a team)
      const reason = (error as Error).message.replace(/\s*$/, '');
      const targeted = this.deps.orchestration.store.state.dispatches.some((d) => d.target.sessionId === session.id || d.target.key.toLowerCase() === session.key.toLowerCase());
      let gone = false, why = '';
      if (!before.has(session.id) && !targeted) {
        try { gone = this.deps.managed.withdraw(session.id, this.deps.teamMembers?.() ?? new Set()); } catch (e) { why = ` (${(e as Error).message.replace(/\.\s*$/, '')})`; }
      }
      const said = gone || !this.deps.managed.all().some((x) => x.id === session.id)
        ? `${reason} Nothing was created: the new ${pick.label} agent was taken back, and nothing was sent.`
        : `${reason} The ${pick.label} agent "${session.title}" stays${before.has(session.id) ? ' (an earlier try made it)' : why ? `: it could not be taken back${why}` : targeted ? ': an outbox entry names it' : ''}. It has run nothing; review the handoff again, or archive it.`;
      throw Object.assign(error as Error, { message: said });
    }
    this.deps.managed.recordCarryOn(action.id, { key: session.key, provider: pick.provider, runtime: pick.runtime, title: session.title, dispatchId: dispatch.id, at: nowIso() });
    try { this.deps.store.appendEvent({ type: 'agent.carry-on', entityType: 'session', entityId: s.key, projectId: s.projectId, actor: { kind: 'user', name: 'user' }, summary: `Carry on: “${s.title.slice(0, 80)}” stopped at a ${limit.kind === 'context' ? 'context-length' : limit.kind} limit; handed to ${pick.label} “${session.title.slice(0, 80)}”, waiting for your confirmation in the outbox`, payload: { dispatchId: dispatch.id, target: session.key } }); } catch { /* the record of events is best-effort; the outbox entry is the record of what is sent */ }
    return { session, dispatch };
  }
}
