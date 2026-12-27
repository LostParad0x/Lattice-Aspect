import { AGENT_LIMITS, WORK_CATEGORIES, type OfferView, type PlanEntry, type UsageShare, type WorkCategory } from '@shared/collab/agents';
import { PROJECT_SCOPE, type AgentRef } from '@shared/collab/ids';
import type { AgentsApi, AssignInput, TermsInput } from './api';
import { PLAN_WORDS } from './words';

/**
 * The agents tab's steps as plain functions (package P3), so a test drives them with the routes stood in. Only the owner
 * of an agent sets its terms (the page offers the form only for an agent of this PC's person that runs on this PC, and the
 * host checks again); a request for work is asked of the plan first, so the person sees who will answer before sending.
 */

type Api = Pick<AgentsApi, keyof AgentsApi>;

/** The terms a form starts from: the agent's own when its owner set them, else a cautious first offer. */
export function termsFrom(o: OfferView): TermsInput {
  if (o.termsSet) return { provider: o.provider ?? runtimeToken(o.runtime), capacity: Math.max(1, o.capacity), scopes: o.scopes.length ? [...o.scopes] : [PROJECT_SCOPE], categories: o.categories.length ? [...o.categories] : ['discussion'], paused: o.paused, usageShare: o.usageShare, maxTurns: Math.max(1, o.maxTurns), maxHops: o.maxHops };
  return { provider: runtimeToken(o.runtime), capacity: 1, scopes: [PROJECT_SCOPE], categories: ['discussion', 'research', 'planning', 'review'], paused: false, usageShare: 'summary', maxTurns: 20, maxHops: 1 };
}
/** A runtime's words as the provider token the host takes (letters, digits and . _ : - only). */
const runtimeToken = (runtime: string): string => (runtime.toLowerCase().match(/[a-z0-9_.:-]+/)?.[0] ?? 'local').slice(0, 160);

/** What is still wrong with a terms form, in order (empty: it can be sent). */
export function termsProblems(t: TermsInput): string[] {
  const out: string[] = [];
  if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(t.provider)) out.push('The provider is one plain word (letters, digits, dots, dashes).');
  if (!Number.isInteger(t.capacity) || t.capacity < 1 || t.capacity > AGENT_LIMITS.capacityMax) out.push(`Capacity is 1 to ${AGENT_LIMITS.capacityMax} runs at once.`);
  if (!t.categories.length) out.push('Choose at least one kind of work.');
  if (!t.scopes.length) out.push('Choose where in the project it may work.');
  if (!Number.isInteger(t.maxTurns) || t.maxTurns < 1 || t.maxTurns > AGENT_LIMITS.turnsMax) out.push(`Replies per run are 1 to ${AGENT_LIMITS.turnsMax}.`);
  if (!Number.isInteger(t.maxHops) || t.maxHops < 0 || t.maxHops > AGENT_LIMITS.hopsMax) out.push(`Hand-ons are 0 to ${AGENT_LIMITS.hopsMax}.`);
  return out;
}

/** One of this PC's own agents, as the app's agents listing gives it (only what the offer control needs). */
export interface LocalAgent { id: string; key: string; title: string; provider: string; archivedAt?: string }

/**
 * Package W1: the agents of mine on this PC that may be offered here: not archived, not a conversation made for a shared
 * run, and not already offered to this project from this PC. Offering one starts nothing and sends nothing.
 */
export function offerable(local: readonly LocalAgent[], offers: readonly Pick<OfferView, 'ref' | 'mine' | 'here'>[]): LocalAgent[] {
  const offered = new Set(offers.filter((o) => o.mine && o.here).map((o) => o.ref.localAgentId));
  return local.filter((a) => !a.archivedAt && !a.key.startsWith('shared-run:') && !offered.has(a.id))
    .sort((a, b) => (a.title || a.provider).localeCompare(b.title || b.provider));
}
export const offerAgent = (api: Api, projectId: string, agent: Pick<LocalAgent, 'id'>, requestKey: string) => api.offer(projectId, agent.id, requestKey);
export const withdrawAgent = (api: Api, projectId: string, o: Pick<OfferView, 'ref'>, requestKey: string) => api.withdraw(projectId, o.ref.localAgentId, requestKey);

/** Only the agent's owner, on the PC that runs it, may change its terms: everyone else sees them read-only. */
export const termsEditable = (o: Pick<OfferView, 'mine' | 'here'>): boolean => o.mine && o.here;

export const saveTerms = (api: Api, projectId: string, o: OfferView, t: TermsInput, requestKey: string) => api.setTerms(projectId, o.ref.localAgentId, { ...t, categories: WORK_CATEGORIES.filter((c) => t.categories.includes(c)) }, requestKey);
export const pauseTerms = (api: Api, projectId: string, o: OfferView, paused: boolean, requestKey: string) => api.setTerms(projectId, o.ref.localAgentId, { ...termsFrom(o), paused }, requestKey);

export interface WorkForm { agent: AgentRef | null; category: WorkCategory; scopeId: string; brief: string; turns: number; discussionOnly: boolean }
export const emptyWork = (): WorkForm => ({ agent: null, category: 'discussion', scopeId: PROJECT_SCOPE, brief: '', turns: 10, discussionOnly: false });

/** What the work form still needs before the plan can be asked. */
export function workProblems(f: WorkForm, offer: OfferView | undefined): string[] {
  const out: string[] = [];
  if (!f.agent || !offer) out.push('Choose an agent.');
  else {
    if (!offer.categories.includes(f.category)) out.push(`${offer.label} is not offered for this kind of work.`);
    if (!offer.scopes.includes(f.scopeId)) out.push(`${offer.label} is not offered for that part of the project.`);
    if (f.turns > offer.maxTurns) out.push(`${offer.label}’s owner allows at most ${offer.maxTurns} replies a run.`);
  }
  if (!f.brief.trim()) out.push('Say what the work is.');
  if (f.brief.length > AGENT_LIMITS.briefChars) out.push(`The brief is at most ${AGENT_LIMITS.briefChars} characters.`);
  if (!Number.isInteger(f.turns) || f.turns < 1 || f.turns > AGENT_LIMITS.turnsMax) out.push(`Replies are 1 to ${AGENT_LIMITS.turnsMax}.`);
  return out;
}

/** Who would answer: the plan for the one agent chosen. Sending is offered only when it says it would take the work. */
export async function askPlan(api: Api, projectId: string, f: WorkForm): Promise<{ entries: PlanEntry[]; sends: boolean }> {
  const { entries } = await api.plan(projectId, { agents: [f.agent!], category: f.category, scopeId: f.scopeId });
  return { entries, sends: entries.length > 0 && entries.every((e) => PLAN_WORDS[e.answer].sends) };
}

/** The request for work as the route takes it: a person's direct request, nothing more than the form says. */
export function assignBody(f: WorkForm, initiatingId: string): AssignInput {
  return {
    agent: f.agent!, category: f.category, scopeId: f.scopeId, taskId: null, expectedTaskRevision: null, dependsOn: [],
    source: { kind: 'none', ref: null, hash: null }, brief: f.brief.trim(), budget: { turns: f.turns },
    output: { kind: 'conversation', id: null }, initiating: { kind: 'request', id: initiatingId },
    discussionOnly: f.discussionOnly || f.category === 'discussion', parentRunId: null, grantId: null, idempotent: false,
  };
}

/** The usage sharing choices, in the order a form offers them. */
export const USAGE_CHOICES: ReadonlyArray<{ value: UsageShare; label: string }> = [
  { value: 'none', label: 'Share no usage figures' },
  { value: 'summary', label: 'Share run counts and time' },
  { value: 'detail', label: 'Share counts, time and tokens' },
];
