import { createHash } from 'node:crypto';
import type {
  ComputeAllocationLookupResult,
  ComputeAllocationProvider,
  ComputeCostEstimate,
  ComputeDestroyOutcome,
  ComputeJobBundleSpec,
  ComputeLeaseRequest,
  ComputeProviderCapabilities,
  ComputeUsageSample,
} from '../../../shared/native-architecture-contracts.js';

export interface FixtureComputeArtifactPayload {
  readonly relativePath: string;
  readonly content: Buffer | string;
  readonly mediaType: string;
}

export interface FixtureComputeFaultConfig {
  /** When set (`true` or error message), `provision()` throws to test write-ahead failure recovery. */
  failProvision?: boolean | string;
  /**
   * Controls teardown fault injection:
   * - `true` or `'outcome'`: `destroy()` returns `{ outcome: 'cleanup_uncertain' }`.
   * - `'throw'`: `destroy()` throws an error to verify the manager transitions to `'cleanup_uncertain'` (never `'cleaned'`).
   */
  failDestroyUncertain?: boolean | 'outcome' | 'throw';
  /** When `true`, `collectArtifacts()` returns a tampered SHA-256 digest that mismatches `contentBase64`. */
  corruptArtifactHash?: boolean;
  /** Exit code returned by `submitJob()` (defaults to `0`). */
  jobExitCode?: number;
  /** Optional custom artifact generator for testing size caps, unsafe paths, or multi-file outputs. */
  customArtifacts?: (externalInstanceRef: string, operationId: string) => readonly FixtureComputeArtifactPayload[];
  /** Optional metered USD override for testing mid-run live budget cap enforcement. */
  overrideMeteredUsd?: number | ((externalInstanceRef: string) => number);
  /** Optional extra spend accrued per submitted job (defaults to `0`). */
  spendPerJobUsd?: number;
  /** Optional hook invoked during `provision()` before returning `externalInstanceRef` (for race/Stop/expiry tests). */
  onProvision?: (allocationId: string, spec: ComputeLeaseRequest) => Promise<void> | void;
  /** Optional hook invoked while a job is actively in `'running'` state (for mid-execution metering/TTL/cancel tests). */
  onJobExecution?: (
    externalInstanceRef: string,
    bundle: ComputeJobBundleSpec,
    signal: AbortSignal,
  ) => Promise<void> | void;
  /** Controls `cancelJob()` fault injection for testing timeout/cancel escalation. */
  failCancelJob?: boolean | 'return_false' | 'throw' | 'hang';
  /** When set (`true` or error message), `meterUsage()` throws to test independent TTL and conservative metering. */
  failMeterUsage?: boolean | string;
  /** When set (`true` or error message), `findAllocationById()` throws to test conservative reconciliation. */
  failFindAllocation?: boolean | string;
  /** When `true`, `findAllocationById()` returns `{ found: false, conclusiveAbsent: false, pendingCreate: true }` for missing refs. */
  inconclusiveFindAllocation?: boolean;
}

export interface FixtureComputeProviderOptions {
  readonly driverId?: string;
  readonly displayName?: string;
  readonly usdPerHour?: number;
  readonly maxTtlSeconds?: number;
  readonly available?: boolean;
  readonly unavailableReason?: string;
  readonly notes?: string;
  readonly faults?: FixtureComputeFaultConfig;
  readonly now?: () => Date;
}

export type FixtureInstanceLifecycleState = 'ready' | 'running' | 'suspended' | 'destroyed' | 'cleanup_uncertain';

export interface FixtureRecordedJob {
  readonly operationId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly fileCount: number;
  readonly exitCode: number;
  readonly summary: string;
  readonly artifacts: readonly {
    readonly relativePath: string;
    readonly contentBase64: string;
    readonly sha256: string;
    readonly mediaType: string;
  }[];
}

export interface FixtureActiveJobRecord {
  readonly operationId: string;
  readonly controller: AbortController;
  cancelled: boolean;
  cancelledReason?: string;
}

export interface FixtureInstanceRecord {
  readonly externalInstanceRef: string;
  readonly allocationId: string;
  readonly driverId: string;
  readonly ttlSeconds: number;
  readonly budgetCapUsd: number;
  state: FixtureInstanceLifecycleState;
  readonly jobs: Map<string, FixtureRecordedJob>;
  readonly activeJobs: Map<string, FixtureActiveJobRecord>;
  readonly cancelledOperations: Set<string>;
  readonly startedAtMs: number;
  extraSpendUsd: number;
  readonly createdAt: string;
  updatedAt: string;
}

function flipFirstHexNibble(hex: string): string {
  if (!hex) return '0'.repeat(64);
  const first = hex[0] === '0' ? 'f' : '0';
  return `${first}${hex.slice(1)}`;
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Deterministic in-memory stand-in `ComputeAllocationProvider` for WP-7 foundations and automated tests.
 * Performs ZERO network calls, launches ZERO cloud/Colab VMs (`remoteInfraDeployed: false`),
 * and exposes explicit fault-injection hooks for fail-closed, tampering, and uncertain-teardown verification.
 */
export class FixtureComputeProvider implements ComputeAllocationProvider {
  readonly driverId: string;
  private readonly displayName: string;
  private readonly usdPerHour: number;
  private readonly maxTtlSeconds: number;
  private available: boolean;
  private unavailableReason?: string;
  private readonly notes: string;
  private readonly faults: FixtureComputeFaultConfig;
  private readonly now: () => Date;
  private readonly instances = new Map<string, FixtureInstanceRecord>();
  private readonly pendingCreates = new Set<string>();
  private instanceSeq = 0;

  constructor(options: FixtureComputeProviderOptions = {}) {
    const driverId = (options.driverId ?? 'fixture-local').trim();
    if (!driverId || /\bcursor\b/i.test(driverId)) {
      throw new Error(`Invalid fixture compute driverId: ${String(options.driverId)}`);
    }
    this.driverId = driverId;
    this.displayName = options.displayName ?? 'Fixture Compute Provider (Stand-In)';
    this.usdPerHour = options.usdPerHour ?? 1.2;
    this.maxTtlSeconds = options.maxTtlSeconds ?? 7200;
    this.available = options.available ?? true;
    this.unavailableReason = options.unavailableReason;
    this.notes = options.notes ?? 'Local deterministic stand-in compute provider; zero remote infrastructure deployed.';
    this.faults = { ...(options.faults ?? {}) };
    this.now = options.now ?? (() => new Date());
  }

  setFaults(patch: Partial<FixtureComputeFaultConfig>): void {
    Object.assign(this.faults, patch);
  }

  resetFaults(): void {
    delete this.faults.failProvision;
    delete this.faults.failDestroyUncertain;
    delete this.faults.corruptArtifactHash;
    delete this.faults.jobExitCode;
    delete this.faults.customArtifacts;
    delete this.faults.overrideMeteredUsd;
    delete this.faults.spendPerJobUsd;
    delete this.faults.onProvision;
    delete this.faults.onJobExecution;
    delete this.faults.failCancelJob;
    delete this.faults.failMeterUsage;
    delete this.faults.failFindAllocation;
    delete this.faults.inconclusiveFindAllocation;
  }

  recordSpend(externalInstanceRef: string, deltaUsd: number): void {
    const instance = this.instances.get(externalInstanceRef);
    if (!instance) {
      throw new Error(`Fixture instance not found: ${externalInstanceRef}`);
    }
    if (!Number.isFinite(deltaUsd) || deltaUsd < 0) {
      throw new Error(`deltaUsd must be a non-negative finite number, got ${String(deltaUsd)}`);
    }
    instance.extraSpendUsd = Number((instance.extraSpendUsd + deltaUsd).toFixed(6));
    instance.updatedAt = this.now().toISOString();
  }

  setAvailability(available: boolean, reason?: string): void {
    this.available = available;
    this.unavailableReason = reason;
  }

  getInstance(externalInstanceRef: string): FixtureInstanceRecord | undefined {
    return this.instances.get(externalInstanceRef);
  }

  listInstances(): readonly FixtureInstanceRecord[] {
    return [...this.instances.values()];
  }

  getActiveInstanceCount(): number {
    let count = 0;
    for (const inst of this.instances.values()) {
      if (inst.state !== 'destroyed') {
        count += 1;
      }
    }
    return count;
  }

  getActiveJobCount(): number {
    let count = 0;
    for (const inst of this.instances.values()) {
      count += inst.activeJobs.size;
    }
    return count;
  }

  wasOperationCancelled(operationId: string): boolean {
    for (const inst of this.instances.values()) {
      if (inst.cancelledOperations.has(operationId)) {
        return true;
      }
    }
    return false;
  }

  findAllocationById(allocationId: string): ComputeAllocationLookupResult {
    if (this.faults.failFindAllocation) {
      const msg = typeof this.faults.failFindAllocation === 'string'
        ? this.faults.failFindAllocation
        : 'Fixture provider fault injected: findAllocationById failed';
      throw new Error(msg);
    }
    for (const inst of this.instances.values()) {
      if (inst.allocationId === allocationId && inst.state !== 'destroyed') {
        return {
          found: true,
          externalInstanceRef: inst.externalInstanceRef,
          state: inst.state,
          conclusiveAbsent: false,
          pendingCreate: false,
        };
      }
    }
    if (this.pendingCreates.has(allocationId) || this.faults.inconclusiveFindAllocation) {
      return {
        found: false,
        conclusiveAbsent: false,
        pendingCreate: true,
      };
    }
    return {
      found: false,
      conclusiveAbsent: true,
      pendingCreate: false,
    };
  }

  discoverCapabilities(): ComputeProviderCapabilities {
    return {
      driverId: this.driverId,
      displayName: this.displayName,
      isStandIn: true,
      providerKind: 'fixture',
      billingBasis: 'standin_fixture',
      supportsProviderSideHardTtl: false,
      supportsHardBillingCap: false,
      supportsSuspend: true,
      supportsDeterministicDestroy: true,
      supportsHeadlessColabAuth: false,
      maxTtlSeconds: this.maxTtlSeconds,
      notes: this.notes,
    };
  }

  estimateCostAndAvailability(spec: Pick<ComputeLeaseRequest, 'driverId' | 'ttlSeconds' | 'budgetCapUsd'>): ComputeCostEstimate {
    const matchesDriver = spec.driverId === this.driverId;
    const ttlHours = Math.max(0, spec.ttlSeconds) / 3600;
    const estimatedTotalUsd = Number((ttlHours * this.usdPerHour).toFixed(6));
    if (!matchesDriver) {
      return {
        driverId: this.driverId,
        estimatedUsdPerHour: this.usdPerHour,
        estimatedTotalUsd,
        available: false,
        reason: `Driver mismatch: expected ${this.driverId}, got ${spec.driverId}`,
      };
    }
    if (!this.available) {
      return {
        driverId: this.driverId,
        estimatedUsdPerHour: this.usdPerHour,
        estimatedTotalUsd,
        available: false,
        reason: this.unavailableReason ?? 'Fixture compute provider marked unavailable',
      };
    }
    return {
      driverId: this.driverId,
      estimatedUsdPerHour: this.usdPerHour,
      estimatedTotalUsd,
      available: true,
    };
  }

  async provision(allocationId: string, spec: ComputeLeaseRequest): Promise<{ readonly externalInstanceRef: string }> {
    if (this.faults.failProvision) {
      const msg = typeof this.faults.failProvision === 'string'
        ? this.faults.failProvision
        : 'Fixture provider fault injected: provision failed';
      throw new Error(msg);
    }

    // Idempotent by allocationId: return existing non-destroyed instance instead of creating a duplicate.
    for (const existing of this.instances.values()) {
      if (existing.allocationId === allocationId && existing.state !== 'destroyed') {
        return { externalInstanceRef: existing.externalInstanceRef };
      }
    }

    if (typeof this.faults.onProvision === 'function') {
      this.pendingCreates.add(allocationId);
      try {
        await this.faults.onProvision(allocationId, spec);
      } finally {
        this.pendingCreates.delete(allocationId);
      }
    }

    // Re-check after async hook in case a concurrent idempotent call already registered this allocationId.
    for (const existing of this.instances.values()) {
      if (existing.allocationId === allocationId && existing.state !== 'destroyed') {
        return { externalInstanceRef: existing.externalInstanceRef };
      }
    }

    this.instanceSeq += 1;
    const externalInstanceRef = `fixture-inst-${this.instanceSeq}-${allocationId}`;
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    this.instances.set(externalInstanceRef, {
      externalInstanceRef,
      allocationId,
      driverId: this.driverId,
      ttlSeconds: spec.ttlSeconds,
      budgetCapUsd: spec.budgetCapUsd,
      state: 'ready',
      jobs: new Map(),
      activeJobs: new Map(),
      cancelledOperations: new Set(),
      startedAtMs: nowDate.getTime(),
      extraSpendUsd: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    return { externalInstanceRef };
  }

  async submitJob(
    externalInstanceRef: string,
    bundle: ComputeJobBundleSpec,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly exitCode: number; readonly summary: string }> {
    const instance = this.instances.get(externalInstanceRef);
    if (!instance) {
      throw new Error(`Fixture instance not found: ${externalInstanceRef}`);
    }
    if (instance.state !== 'ready') {
      throw new Error(`Fixture instance ${externalInstanceRef} cannot accept job in state ${instance.state}`);
    }

    const controller = new AbortController();
    const activeJob: FixtureActiveJobRecord = {
      operationId: bundle.operationId,
      controller,
      cancelled: false,
    };

    const onExternalAbort = (): void => {
      activeJob.cancelled = true;
      activeJob.cancelledReason = 'Caller signal aborted';
      instance.cancelledOperations.add(bundle.operationId);
      if (!controller.signal.aborted) {
        controller.abort(options?.signal?.reason ?? new Error('Job aborted'));
      }
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        onExternalAbort();
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    instance.state = 'running';
    instance.activeJobs.set(bundle.operationId, activeJob);
    instance.updatedAt = this.now().toISOString();

    try {
      if (controller.signal.aborted) {
        throw new Error(`Fixture job ${bundle.operationId} was cancelled before execution`);
      }

      if (typeof this.faults.onJobExecution === 'function') {
        const execPromise = Promise.resolve(this.faults.onJobExecution(externalInstanceRef, bundle, controller.signal));
        // Prevent unhandled rejection if abort wins the race before execPromise settles.
        execPromise.catch(() => undefined);
        const abortPromise = new Promise<never>((_, reject) => {
          if (controller.signal.aborted) {
            reject(new Error(activeJob.cancelledReason ?? `Fixture job ${bundle.operationId} cancelled`));
            return;
          }
          controller.signal.addEventListener(
            'abort',
            () => reject(new Error(activeJob.cancelledReason ?? `Fixture job ${bundle.operationId} cancelled`)),
            { once: true },
          );
        });
        await Promise.race([execPromise, abortPromise]);
      }

      if (activeJob.cancelled || controller.signal.aborted) {
        throw new Error(activeJob.cancelledReason ?? `Fixture job ${bundle.operationId} was cancelled`);
      }

      if (instance.state !== 'running') {
        throw new Error(`Fixture instance ${externalInstanceRef} was torn down mid-execution (state=${instance.state})`);
      }

      const exitCode = this.faults.jobExitCode ?? 0;
      const summary = `Fixture job ${bundle.operationId} ran "${bundle.command}" (${bundle.files.length} files) with exitCode=${exitCode}`;

      const rawPayloads: readonly FixtureComputeArtifactPayload[] = this.faults.customArtifacts
        ? this.faults.customArtifacts(externalInstanceRef, bundle.operationId)
        : [
            {
              relativePath: `reports/${bundle.operationId}-result.json`,
              mediaType: 'application/json',
              content: JSON.stringify({
                standIn: true,
                driverId: this.driverId,
                allocationId: instance.allocationId,
                operationId: bundle.operationId,
                command: bundle.command,
                args: bundle.args,
                exitCode,
                fileCount: bundle.files.length,
              }, null, 2),
            },
          ];

      const artifacts = rawPayloads.map((item) => {
        const buf = Buffer.isBuffer(item.content) ? item.content : Buffer.from(item.content, 'utf8');
        return {
          relativePath: item.relativePath,
          contentBase64: buf.toString('base64'),
          sha256: sha256Hex(buf),
          mediaType: item.mediaType,
        };
      });

      instance.jobs.set(bundle.operationId, {
        operationId: bundle.operationId,
        command: bundle.command,
        args: [...bundle.args],
        fileCount: bundle.files.length,
        exitCode,
        summary,
        artifacts,
      });

      instance.state = 'ready';
      if (typeof this.faults.spendPerJobUsd === 'number' && Number.isFinite(this.faults.spendPerJobUsd) && this.faults.spendPerJobUsd > 0) {
        instance.extraSpendUsd = Number((instance.extraSpendUsd + this.faults.spendPerJobUsd).toFixed(6));
      }
      instance.updatedAt = this.now().toISOString();
      return { exitCode, summary };
    } finally {
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
      instance.activeJobs.delete(bundle.operationId);
      if (instance.state === 'running') {
        instance.state = 'ready';
        instance.updatedAt = this.now().toISOString();
      }
    }
  }

  async cancelJob(
    externalInstanceRef: string,
    operationId: string,
    reason = 'Job cancelled',
  ): Promise<{ readonly cancelled: boolean; readonly allocationReusable?: boolean; readonly detail?: string }> {
    if (this.faults.failCancelJob === 'hang') {
      return new Promise<never>(() => {
        // Intentionally never resolves to test bounded cancel wait escalation.
      });
    }
    if (this.faults.failCancelJob === 'throw') {
      throw new Error(`Fixture provider fault injected: cancelJob threw for ${operationId}`);
    }
    if (this.faults.failCancelJob === true || this.faults.failCancelJob === 'return_false') {
      return {
        cancelled: false,
        allocationReusable: false,
        detail: `Fixture provider fault injected: cancelJob refused for ${operationId}`,
      };
    }

    const instance = this.instances.get(externalInstanceRef);
    if (!instance) {
      return {
        cancelled: true,
        allocationReusable: false,
        detail: `Fixture instance ${externalInstanceRef} already absent`,
      };
    }

    const activeJob = instance.activeJobs.get(operationId);
    instance.cancelledOperations.add(operationId);
    if (activeJob) {
      activeJob.cancelled = true;
      activeJob.cancelledReason = reason;
      if (!activeJob.controller.signal.aborted) {
        activeJob.controller.abort(new Error(reason));
      }
      instance.activeJobs.delete(operationId);
    }
    if (instance.state === 'running' && instance.activeJobs.size === 0) {
      instance.state = 'ready';
      instance.updatedAt = this.now().toISOString();
    }
    return {
      cancelled: true,
      allocationReusable: instance.state === 'ready',
      detail: `Fixture job ${operationId} cancelled on ${externalInstanceRef}: ${reason}`,
    };
  }

  meterUsage(externalInstanceRef: string): ComputeUsageSample {
    if (this.faults.failMeterUsage) {
      const msg = typeof this.faults.failMeterUsage === 'string'
        ? this.faults.failMeterUsage
        : `Fixture provider fault injected: meterUsage failed for ${externalInstanceRef}`;
      throw new Error(msg);
    }
    const instance = this.instances.get(externalInstanceRef);
    if (!instance) {
      throw new Error(`Fixture instance not found: ${externalInstanceRef}`);
    }
    const nowDate = this.now();
    const elapsedSeconds = Math.max(0, (nowDate.getTime() - instance.startedAtMs) / 1000);
    const computedUsd = (elapsedSeconds / 3600) * this.usdPerHour + instance.extraSpendUsd;
    const overridden = typeof this.faults.overrideMeteredUsd === 'function'
      ? this.faults.overrideMeteredUsd(externalInstanceRef)
      : this.faults.overrideMeteredUsd;
    const accruedUsd = typeof overridden === 'number' && Number.isFinite(overridden)
      ? Math.max(0, Number(overridden.toFixed(6)))
      : Math.max(0, Number(computedUsd.toFixed(6)));
    return {
      accruedUsd,
      elapsedSeconds: Number(elapsedSeconds.toFixed(3)),
      usdPerHour: this.usdPerHour,
      meteredAt: nowDate.toISOString(),
      billingBasis: 'standin_fixture',
      meterUncertain: false,
    };
  }

  async collectArtifacts(
    externalInstanceRef: string,
    operationId: string,
  ): Promise<readonly { readonly relativePath: string; readonly contentBase64: string; readonly sha256: string; readonly mediaType: string }[]> {
    const instance = this.instances.get(externalInstanceRef);
    if (!instance) {
      throw new Error(`Fixture instance not found: ${externalInstanceRef}`);
    }
    if (instance.state === 'destroyed' || instance.state === 'cleanup_uncertain') {
      throw new Error(`Cannot collect artifacts from fixture instance ${externalInstanceRef} in state ${instance.state}`);
    }
    const job = instance.jobs.get(operationId);
    if (!job) {
      throw new Error(`No fixture job recorded for operationId ${operationId} on ${externalInstanceRef}`);
    }

    return job.artifacts.map((art) => ({
      relativePath: art.relativePath,
      contentBase64: art.contentBase64,
      sha256: this.faults.corruptArtifactHash ? flipFirstHexNibble(art.sha256) : art.sha256,
      mediaType: art.mediaType,
    }));
  }

  async suspend(externalInstanceRef: string): Promise<{ readonly suspended: boolean }> {
    const instance = this.instances.get(externalInstanceRef);
    if (!instance) {
      throw new Error(`Fixture instance not found: ${externalInstanceRef}`);
    }
    if (instance.state === 'destroyed' || instance.state === 'cleanup_uncertain') {
      return { suspended: false };
    }
    instance.state = 'suspended';
    instance.updatedAt = this.now().toISOString();
    return { suspended: true };
  }

  async destroy(externalInstanceRef: string): Promise<{ readonly outcome: ComputeDestroyOutcome; readonly detail?: string }> {
    const instance = this.instances.get(externalInstanceRef);
    const nowIso = this.now().toISOString();

    if (instance) {
      for (const activeJob of instance.activeJobs.values()) {
        activeJob.cancelled = true;
        activeJob.cancelledReason = `Instance ${externalInstanceRef} destroying`;
        instance.cancelledOperations.add(activeJob.operationId);
        if (!activeJob.controller.signal.aborted) {
          activeJob.controller.abort(new Error(activeJob.cancelledReason));
        }
      }
      instance.activeJobs.clear();
    }

    if (this.faults.failDestroyUncertain === 'throw') {
      if (instance) {
        instance.state = 'cleanup_uncertain';
        instance.updatedAt = nowIso;
      }
      throw new Error(`Fixture provider fault injected: destroy crashed for ${externalInstanceRef}`);
    }

    if (this.faults.failDestroyUncertain === true || this.faults.failDestroyUncertain === 'outcome') {
      if (instance) {
        instance.state = 'cleanup_uncertain';
        instance.updatedAt = nowIso;
      }
      return {
        outcome: 'cleanup_uncertain',
        detail: `Fixture provider fault injected: teardown confirmation lost for ${externalInstanceRef}`,
      };
    }

    if (instance) {
      instance.state = 'destroyed';
      instance.updatedAt = nowIso;
    }
    return {
      outcome: 'destroyed',
      detail: `Fixture instance ${externalInstanceRef} deterministically destroyed`,
    };
  }
}
