import { deriveAvailability, deriveInstances, deriveVerification, issueLabels, type BuildRecord, type Issue, type IssueActor, type IssueDetail, type ResolutionAttempt, type RuntimeObservation, type VerificationRecord } from '@shared/issues';

/** Fixture records for the Issues panel's tests: built as the service stores them, viewed through the shared derivations. */

export const OWNER: IssueActor = { kind: 'owner', id: 'owner', label: 'Robin', via: 'page' };
export const AGENT: IssueActor = { kind: 'agent', id: 'ag_builder', label: 'Builder', via: 'managed-tool' };
export const COLLECTOR: IssueActor = { kind: 'collector', id: 'check-isolated', label: 'check-isolated', via: 'release-controller' };
export const T0 = '2026-11-19T10:00:00.000Z';
const SRC = { commit: 'abc1234def', dirty: false } as const;

export function attempt(over: Partial<ResolutionAttempt> = {}): ResolutionAttempt {
  return { id: 'att_1', number: 1, state: 'reported', startedAt: T0, startedBy: AGENT, reportedAt: '2026-11-19T11:00:00.000Z', reportedBy: AGENT, provenance: 'agent-reported', changes: [{ kind: 'commit', sha: 'abc1234def' }], source: { ...SRC }, sourceHistory: [], ...over };
}
export function ver(over: Partial<VerificationRecord>): VerificationRecord {
  return { id: `ver_${Math.random().toString(36).slice(2, 8)}`, attemptId: 'att_1', kind: 'check', method: 'npm run check:isolated', result: 'passed', provenance: 'agent-reported', performer: AGENT, at: '2026-11-19T11:30:00.000Z', source: { ...SRC }, evidenceIds: [], ...over };
}
export function issue(over: Partial<Issue> = {}): Issue {
  return {
    schema: 1, id: 'iss_142', projectId: 'agentic-os', number: 142, createdKey: 'AOS-142', title: 'Panel loses its filter after a restart', description: 'The board shows every status again.',
    type: 'bug', priority: 'high', labels: [], status: 'testing', details: { expected: 'The filter is kept.', actual: 'It is reset.', acceptance: ['The filter survives a restart'] },
    createdBy: OWNER, source: { channel: 'page' }, createdAt: T0, updatedAt: '2026-11-19T12:00:00.000Z', revision: 5,
    links: [], attempts: [attempt()], currentAttemptId: 'att_1', verifications: [], evidence: [], history: [{ from: 'inbox', to: 'in-progress', at: T0, by: OWNER }], ...over,
  };
}
export function build(label: string, buildId: string, membership: BuildRecord['membership'] = [], builtAt = '2026-11-19T12:30:00.000Z'): BuildRecord {
  return { schema: 1, id: `b_${label}`, buildId, projectId: 'agentic-os', number: Number(label.slice(1)), label, builtAt, recordedAt: builtAt, provenance: 'observed', recordedBy: COLLECTOR, source: { commit: 'abc1234def', dirty: false }, components: [], artifacts: [], ancestry: [], membership, corrections: [], verification: [] };
}
export function observation(buildId: string, at: string, over: Partial<RuntimeObservation> = {}): RuntimeObservation {
  return { observationId: `obs_${at}`, projectId: 'agentic-os', instanceId: 'this-pc', instanceLabel: 'This instance', component: 'service', identity: { buildId, verified: true }, source: 'self', at, recordedAt: at, provenance: 'observed', recordedBy: COLLECTOR, ...over };
}
/** An IssueDetail as the service makes it: the shared derivations applied to the records. */
export function detailOf(i: Issue, builds: BuildRecord[] = [], observations: RuntimeObservation[] = [], now = Date.parse('2026-11-19T13:00:00.000Z')): IssueDetail {
  const verification = deriveVerification(i);
  const instances = deriveInstances([], observations, now);
  const availability = deriveAvailability(i, builds, instances);
  return { issue: i, key: `AOS-${i.number}`, aliases: [], projectName: 'Lattice Aspect', registered: true, verification, availability, labels: issueLabels(i, verification, availability), tasks: [] };
}
