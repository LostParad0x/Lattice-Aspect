import { randomUUID } from 'node:crypto';
import { bounded } from '../../lib/process-scope.js';
import { coded } from '../../lib/http.js';
import type { RuntimeTree } from '../../../shared/unified.js';
import type { ResolvedBinary } from '../../providers/common.js';
import { ACP_PROTOCOL, AcpClient } from './acp-turn.js';
import { RuntimeNotStarted } from './contract.js';
import { JsonRpcProcess } from './json-rpc.js';
import { runtimeJobs, type OpenCodeProbeMeasurement, type StartReply } from './runtime-job.js';
import { isStartedChild, OPEN_CODE_PROBE_START_MS } from './runtime-starter.js';
import { OpenCodeProbeBlocked, probeOwnerRefusal, type OpenCodeProbeAgent } from './opencode-probe-owner.js';
import type { ProbeProcessIdentity } from './opencode-probe-evidence.js';

const REQUEST_MS = 15_000, END_MS = 15_000, RETRY_MS = 60_000, DRAIN_MS = 3_000;
const UNCONFIRMED = 'OpenCode’s safety check couldn’t be confirmed stopped. Nothing was sent. Click Stop this program in Unfinished programs to try again.';
export class OpenCodeProbeRuntimePending extends OpenCodeProbeBlocked {
  constructor(agent?: OpenCodeProbeAgent) { super(probeOwnerRefusal(agent, 'held').message); }
}

export interface OpenCodeProbeCustody {
  agent?: OpenCodeProbeAgent;
  blocked(): boolean;
  reserve(key: string): void;
  clear(key: string): void;
  retain(key: string): void;
}

/** Undefined tree is an explicit starter refusal before any process ran, with any created process confirmed ended. */
export type OpenCodeProbeEnd = { tree?: RuntimeTree; measurement?: OpenCodeProbeMeasurement };
interface HeldProbe {
  key: string;
  agent?: OpenCodeProbeAgent;
  start?: Promise<StartReply>;
  proof?: OpenCodeProbeEnd;
  detached?: true;
  retained: boolean;
  releasing?: Promise<void>;
  onRetainedEnd: () => Promise<void>;
}

// Only one job can be starting, checked, or retained. A broker failure is never evicted to make room for another.
let held: HeldProbe | undefined;
export function assertOpenCodeProbeCustody(custody?: OpenCodeProbeCustody): asserts custody is OpenCodeProbeCustody {
  if (!custody) throw new OpenCodeProbeBlocked('Lattice Aspect can only run the OpenCode safety check for a message sent from the agent’s conversation. Send from there. Nothing was started or sent.');
  if (!custody.blocked()) return;
  if (held?.agent && held.agent.id === custody.agent?.id) throw probeOwnerRefusal(held.agent, probeState(held));
  throw probeOwnerRefusal(custody.agent, 'prior');
}

function probeState(probe: HeldProbe) { return probe.retained && !probe.releasing ? 'held' : 'active'; }

export function assertOpenCodeProbeResolved(custody?: OpenCodeProbeCustody): asserts custody is OpenCodeProbeCustody {
  assertOpenCodeProbeCustody(custody);
  if (held) throw probeOwnerRefusal(held.agent, probeState(held));
}
export function canRetryOpenCodeProbe(key: string) { return held?.key === key && held.retained && !held.releasing; }
export function hasOpenCodeProbe(key: string) { return held?.key === key; }

async function proveEnd(probe: HeldProbe, recover = false): Promise<OpenCodeProbeEnd> {
  if (probe.proof) return probe.proof;
  if (!probe.start) throw new OpenCodeProbeRuntimePending(probe.agent);
  const budget = recover ? RETRY_MS : END_MS, deadline = performance.now() + budget;
  const start = await bounded(probe.start, budget, UNCONFIRMED).catch(() => undefined);
  if (!start || performance.now() >= deadline) throw new OpenCodeProbeRuntimePending(probe.agent);
  if (start.result === 'cancelled' || start.result === 'failed' && (start.probeEmpty || start.retry)) return probe.proof = {};
  const end = await bounded(runtimeJobs.endJob(probe.key, { openCodeProbe: { recover, beforeDeadline: () => performance.now() < deadline } }), Math.ceil(deadline - performance.now()), UNCONFIRMED).catch(() => undefined);
  if (performance.now() >= deadline || end?.result !== 'ended' || end.remaining !== 0) throw new OpenCodeProbeRuntimePending(probe.agent);
  return probe.proof = { tree: { job: 'attached', endedJob: true, atExit: { live: 0, at: new Date().toISOString() } }, ...(end.measurement ? { measurement: end.measurement } : {}) };
}

function detachConfirmedJob(probe: HeldProbe) {
  if (probe.proof?.tree && !probe.detached) { runtimeJobs.detach(probe.key); probe.detached = true; }
}

export async function retryOpenCodeProbe(key: string): Promise<OpenCodeProbeEnd> {
  const probe = held;
  if (!probe || !canRetryOpenCodeProbe(key)) throw coded('The exact OpenCode safety check job is unavailable in this service. Resolve its custody after independent inspection.', 'UNAVAILABLE');
  const proof = await proveEnd(probe, true);
  detachConfirmedJob(probe);
  return proof;
}

/** Called only after the owner-visible custody release is durable. Storage can dispose of the stage now. */
export function releaseRetainedOpenCodeProbe(key: string) {
  if (held?.key !== key || !held.retained || !held.proof) return;
  const probe = held;
  return probe.releasing ??= Promise.resolve().then(probe.onRetainedEnd).finally(() => { held = undefined; });
}

export async function runOpenCodeIsolationProbe({ bin, launch, cwd, env, custody, generation, bindBroker, beforeDispatch, measureLeg, retainStage, onRetainedEnd, validate }: {
  bin: ResolvedBinary; launch: string; cwd: string; env: NodeJS.ProcessEnv; custody?: OpenCodeProbeCustody;
  generation?: string;
  measureLeg?: 'control' | 'treatment';
  bindBroker?(broker: ProbeProcessIdentity): void;
  beforeDispatch?(): Promise<void>;
  retainStage(): void;
  onRetainedEnd: () => Promise<void>;
  validate(opened: any): void;
}) {
  assertOpenCodeProbeResolved(custody);
  const probe: HeldProbe = held = { key: generation ?? randomUUID(), agent: custody?.agent, retained: false, onRetainedEnd };
  const measuringFrom = measureLeg ? performance.now() : undefined;
  let rpc: JsonRpcProcess | undefined;
  let child: ReturnType<typeof probeChild> | undefined;
  let drain: Promise<void> | undefined;
  let refused: { error: unknown } | undefined;
  let reserved = false, startupTimedOut = false;
  try {
    custody.reserve(probe.key);
    reserved = true;
    rpc = new JsonRpcProcess(bin, launch, ['acp'], env, probe.key, undefined, { jobs: runtimeJobs, runtime: 'opencode', openCodeProbe: true, bindProbeBroker: bindBroker, beforeProbeDispatch: beforeDispatch });
    child = probeChild(rpc);
    drain = new Promise<void>(resolve => { child!.once('close', resolve); });
    probe.start = child.openCodeProbeStart!;
    let start: StartReply;
    try { start = await bounded(probe.start, OPEN_CODE_PROBE_START_MS, UNCONFIRMED); }
    catch (error) { startupTimedOut = true; throw error; }
    if (start.result === 'failed' && start.probeRefusal) throw start.probeRefusal;
    if (start.result !== 'started' || !runtimeJobs.isAttached(probe.key)) throw new Error('OpenCode safety check startup was refused.');
    const acp = new AcpClient(rpc);
    acp.onRequest = (id) => { void acp.refuse(id, -32601, 'This check offers no client operations.').catch(() => undefined); };
    const initialized = await acp.request('initialize', { protocolVersion: ACP_PROTOCOL, clientCapabilities: {} }, REQUEST_MS);
    if (initialized?.protocolVersion !== ACP_PROTOCOL || initialized?.agentInfo?.name?.toLowerCase() !== 'opencode') throw new Error('Unexpected OpenCode safety check handshake.');
    validate(await acp.request('session/new', { cwd, mcpServers: [], additionalDirectories: [] }, REQUEST_MS));
  } catch (error) {
    if (!rpc && (!reserved || error instanceof RuntimeNotStarted)) probe.proof = {};
    refused = { error };
  }
  try {
    if (startupTimedOut) throw new OpenCodeProbeRuntimePending(probe.agent);
    const proof = await proveEnd(probe);
    if (proof.tree && drain) await bounded(drain, DRAIN_MS, UNCONFIRMED).catch(() => undefined);
    detachConfirmedJob(probe);
    if (reserved) custody.clear(probe.key);
    held = undefined;
  } catch {
    probe.retained = true;
    retainStage();
    if (reserved) try { custody.retain(probe.key); } catch { /* The start intent was already durable. */ }
    throw new OpenCodeProbeRuntimePending(probe.agent);
  } finally {
    void rpc?.close();
    child?.disconnectOpenCodeProbe();
    if (measuringFrom !== undefined) {
      const measurement = probe.proof?.measurement ?? null;
      try {
        console.error(`OpenCode isolation measurement ${JSON.stringify({ leg: measureLeg, generation: probe.key, elapsedMs: Math.round(performance.now() - measuringFrom),
          acpPassed: !refused, cleanupConfirmed: !!probe.proof?.tree, measurement })}`);
      } catch { /* A diagnostic has no bearing on the check or its custody. */ }
    }
  }
  if (refused) throw refused.error;
}

function probeChild(rpc: JsonRpcProcess) {
  const child = rpc.child;
  if (!isStartedChild(child) || !child.openCodeProbeStart) throw new OpenCodeProbeRuntimePending();
  return child;
}
