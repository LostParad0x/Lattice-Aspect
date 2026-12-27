/**
 * Honest WP-7 feasibility record for Google Colab headless compute allocation.
 *
 * Lattice Aspect does NOT implement non-interactive Google Colab sign-in, cookie/session automation,
 * or undocumented runtime RPCs. Automated headless Colab execution requires explicit provider API
 * and Terms-of-Service authorization; meanwhile, the generic `ComputeAllocationProvider` contract
 * remains completely unblocked for sanctioned independent providers and local stand-in fixtures.
 */
export interface ColabFeasibilityRecord {
  readonly providerKey: 'google-colab';
  readonly displayName: string;
  readonly assessedAt: string;
  readonly status: 'blocked_pending_provider_api_and_tos_authorization';
  readonly evaluationDocPath: 'docs/native-architecture/COLAB-COMPUTE-EVALUATION.md';
  readonly supportsHeadlessColabAuth: false;
  readonly liveAutomationImplemented: false;
  readonly remoteInfraDeployed: false;
  readonly requiresExplicitProviderApiAndTosAuth: true;
  readonly blocksGenericComputeProviderInterface: false;
  readonly rationale: string;
  readonly unblockedPath: string;
  readonly requiredPreconditionsForFutureSupport: readonly string[];
}

export const COLAB_FEASIBILITY_RECORD: ColabFeasibilityRecord = Object.freeze({
  providerKey: 'google-colab',
  displayName: 'Google Colab (Unimplemented / Blocked)',
  assessedAt: '2026-12-06',
  status: 'blocked_pending_provider_api_and_tos_authorization',
  evaluationDocPath: 'docs/native-architecture/COLAB-COMPUTE-EVALUATION.md',
  supportsHeadlessColabAuth: false,
  liveAutomationImplemented: false,
  remoteInfraDeployed: false,
  requiresExplicitProviderApiAndTosAuth: true,
  blocksGenericComputeProviderInterface: false,
  rationale:
    'Google doesn’t offer an approved way for an app like this to run Colab by itself. '
    + 'Lattice Aspect won’t get around that by automating your sign-in, your browser or CAPTCHAs.',
  unblockedPath:
    'The generic ComputeAllocationProvider interface in shared/native-architecture-contracts.ts remains fully unblocked '
    + 'via independent authorized providers and the deterministic local FixtureComputeProvider stand-in.',
  requiredPreconditionsForFutureSupport: Object.freeze([
    'Official non-interactive provider API with documented programmatic lease and teardown lifecycle',
    'Explicit provider Terms-of-Service authorization permitting headless automation from a local tool',
    'Owner-scoped ephemeral credentials with zero ambient vault, SSH, or secret-store mounting',
    'Deterministic remote teardown confirmation to avoid untracked billable runtimes',
  ]),
});
