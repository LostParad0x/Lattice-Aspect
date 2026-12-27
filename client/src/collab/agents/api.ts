import type { AgentTerms, OfferView, PlanEntry, ReceiptView, RunView, UsageView, WorkCategory } from '@shared/collab/agents';
import type { AgentRef } from '@shared/collab/ids';
import type { DurabilityState } from '@shared/collab/protocol';
import { change, enc, projectBase, read } from '../tabkit/client';
import { projectRead } from '../tabkit/reads';

/**
 * The agents tab's client over package 5A's nine routes and W1's two (server/collab/agents/routes.ts). Reads: the offered
 * agents, the runs (newest first, a page at a time), one run with its receipts, and each person's usage. Changes: offering
 * one of this PC's own agents and withdrawing it, an owner's terms for one of this PC's offered agents, who would answer,
 * a request for work, a stop and a retry, each with a request key so a lost answer is never a second request.
 */

export interface Written { commandKey: string; durability: DurabilityState; code: string | null }
export type TermsInput = Omit<AgentTerms, 'agent'>;
export interface AssignInput {
  agent: AgentRef;
  category: WorkCategory;
  scopeId: string;
  taskId: string | null;
  expectedTaskRevision: number | null;
  dependsOn: string[];
  source: { kind: 'none' | 'document' | 'checkpoint' | 'commit'; ref: string | null; hash: string | null };
  brief: string;
  budget: { turns: number };
  output: { kind: 'conversation' | 'task' | 'draft'; id: string | null };
  initiating: { kind: 'message' | 'task' | 'request'; id: string };
  discussionOnly: boolean;
  parentRunId: string | null;
  grantId: string | null;
  idempotent: boolean;
}

const agents = (id: string) => `${projectBase(id)}/agents`;
const runs = (id: string) => `${projectBase(id)}/runs`;

export const agentsApi = {
  offers: (projectId: string) => read<{ offers: OfferView[] }>(agents(projectId)),
  usage: (projectId: string) => read<{ people: UsageView[] }>(`${agents(projectId)}/usage`),
  runs: (projectId: string, after?: string) => read<{ runs: RunView[]; next: string | null }>(`${runs(projectId)}${after ? `?after=${enc(after)}` : ''}`),
  run: (projectId: string, runId: string) => read<{ run: RunView; receipts: ReceiptView[] }>(`${runs(projectId)}/${enc(runId)}`),
  /** Package W1: offer one of this PC's own agents (by its conversation id); the service reads its name and runtime. Starts nothing. */
  offer: (projectId: string, localAgentId: string, requestKey: string) => change<Written>(`${agents(projectId)}/offer`, { localAgentId, requestKey }),
  /** Package W1: withdraw one of this PC's offered agents: it takes no new work here. */
  withdraw: (projectId: string, localAgentId: string, requestKey: string) => change<Written>(`${agents(projectId)}/${enc(localAgentId)}/withdraw`, { requestKey }),
  setTerms: (projectId: string, localAgentId: string, terms: TermsInput, requestKey: string) => change<Written>(`${agents(projectId)}/${enc(localAgentId)}/offer`, { ...terms, requestKey }),
  plan: (projectId: string, body: { agents: AgentRef[]; category: WorkCategory; scopeId: string }) => change<{ entries: PlanEntry[] }>(`${agents(projectId)}/plan`, body),
  assign: (projectId: string, body: AssignInput, requestKey: string) => change<Written & { runId: string; operationId: string; current: RunView | null }>(runs(projectId), { ...body, requestKey }),
  cancel: (projectId: string, runId: string, requestKey: string) => change<Written & { current: RunView | null }>(`${runs(projectId)}/${enc(runId)}/cancel`, { requestKey }),
  retry: (projectId: string, runId: string, requestKey: string) => change<Written & { current: RunView | null }>(`${runs(projectId)}/${enc(runId)}/retry`, { requestKey }),
};
export type AgentsApi = typeof agentsApi;

export const offersRead = projectRead((id) => agentsApi.offers(id));
export const usageRead = projectRead((id) => agentsApi.usage(id), 15_000, 60_000);
/** The newest page of runs (a person pages further with Show older runs, read straight from the route). */
export const runsRead = projectRead((id) => agentsApi.runs(id), 3_000, 15_000);
