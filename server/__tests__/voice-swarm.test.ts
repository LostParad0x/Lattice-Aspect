import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({
  inspectWindowsProcess: async () => ({ state: 'gone' }),
}));
vi.mock('../providers/common.js', async (original) => ({
  ...await original<object>(),
  endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); },
}));

import type { Backend, OwnedProcessIdentity } from '../../shared/unified.js';
import type { VoiceCallView, VoicePageEvent } from '../../shared/voice.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { readNativeHostFlags } from '../native-hosts/flags.js';
import { NativeHostsManager } from '../native-hosts/manager.js';
import { createSingleUseOwnerApproval, verifySwarmApprovalToken } from '../orchestration/v2/owner-verifier.js';
import { ensureOwnerReviewAgent, syncManagedAgentsToRegistry, toContractProjectId, toPersistentAgentId } from '../orchestration/v2/live-bridges.js';
import type { SwarmStateResponse } from '../orchestration/v2/routes.js';
import { ACTION_BY_NAME, offeredAction, offeredActions, panelSaid, plannerTools, withSwarm, type ActionEnv, type Prepared } from '../voice/actions.js';
import { handoffGuide, interpreterGuide } from '../voice/router.js';
import type { VoiceEngine } from '../voice/engine.js';
import type { LiveSession } from '../voice/live-worker.js';
import { ScriptedPlanner, type PlannerInput } from '../voice/planner.js';
import { BrainPlanner } from '../voice/talk/brain-planner.js';
import { brainTools } from '../voice/talk/brain/tools.js';
import { ToolGroups } from '../voice/talk/brain/tool-structure.js';
import { NOT_YET } from '../voice/talk/claim-check.js';
import type { BrainAnswer, BrainAskHandlers, BrainStartOptions, VoiceBrain } from '../voice/talk/types.js';
import { parseTier0 } from '../voice/tier0.js';
import { call, submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * Stand-in end-to-end proof for Voice-to-Swarm (2026-12-04):
 * - Zero real provider turns, zero real CLI spawns, zero real voice calls, isolated temp data folder only.
 * - Uses real Hono HTTP routes (`/api/voice/*` and `/api/native-hosts/swarm/*`), real `VoiceService`,
 *   real `ManagedSessions` backed by stand-in `ScriptedRuntime` adapters on two distinct providers
 *   (`claude` and `codex`), real `NativeHostsManager` (`orchestrationV2` + `shadowDb`), and real
 *   `createAppHumanOwnerVerifier` + `SingleUseOwnerApproval`.
 */

const SDP = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n';
const LOCAL_ORIGIN = 'http://127.0.0.1:4871';
const VOICE_PAGE = 'voicepage0123456789ab';

function makeSyntheticIdentity(pid: number): OwnedProcessIdentity {
  return {
    pid,
    createdAt: `133700000000${String(pid)}`,
    executable: 'C:\\synthetic\\standin-runtime.exe',
  };
}

class MockVoiceEngine implements VoiceEngine {
  readonly kind = 'mock' as const;
  onExit?: () => void;
  starts = 0;
  async start(): Promise<LiveSession> {
    this.starts += 1;
    return { answer: 'v=0\r\nanswer', threadId: `thread_swarm_${this.starts}` };
  }
  async interrupt(): Promise<boolean> { return true; }
  async stop(): Promise<void> { /* no-op */ }
}

class StandInProviderRuntime implements RuntimeAdapter {
  readonly id: string;
  readonly received: RuntimeSpec[] = [];
  replyText = 'Completed stand-in Swarm task cleanly.';
  constructor(readonly provider: Backend, readonly pid: number) {
    this.id = `standin-${provider}`;
  }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    let exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    const exited = new Promise<void>((r) => { exit = r; });
    sink.process?.(makeSyntheticIdentity(this.pid));
    const submitted = submitLikeARuntime(
      sink,
      (error) => { finish({ state: 'failed', error }); exit(); },
      () => {
        sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`);
        sink.acknowledged(`turn-${spec.actionId}`);
      },
    );
    setTimeout(() => {
      void submitted.then((ok) => {
        if (!ok) return;
        sink.event({ kind: 'text', text: this.replyText, nativeTurnId: `turn-${spec.actionId}` });
        finish({ state: 'finished' });
        exit();
      });
    }, 5);
    return {
      generation: spec.generation!,
      done,
      exited,
      cleanupCause: () => 'cooperative',
      close: async () => { finish({ state: 'unknown' }); exit(); },
      interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; },
    };
  }
}

type Plan = { calls: Array<{ name: string; args: unknown }>; text?: string };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

async function createStandInHarness(options: { readonly orchestrationOn?: boolean } = {}) {
  const orchestrationOn = options.orchestrationOn ?? true;
  const plans: Array<Plan | ((input: PlannerInput) => Plan | Promise<Plan>)> = [];
  const planner = new ScriptedPlanner(async (input) => {
    const next = plans.shift();
    return typeof next === 'function' ? await next(input) : next ?? { calls: [] };
  });

  const t = testApp({
    voice: {
      engine: () => new MockVoiceEngine(),
      planner,
      waits: { uiMs: 200 },
    },
  });
  const ctx = t.ctx;
  t.config.providers.codexManagedRoute = { account: 'chatgpt', modelProvider: 'openai' };
  const projectDir = path.join(t.root, 'swarm-proj');
  fs.mkdirSync(projectDir, { recursive: true });
  ctx.store.state.projects.push({
    id: 'alpha',
    name: 'Alpha Project',
    rootPath: projectDir,
    archived: false,
  } as never);

  const claudeRuntime = new StandInProviderRuntime('claude', 700401);
  const codexRuntime = new StandInProviderRuntime('codex', 700402);
  const managed = new ManagedSessions({
    config: t.config,
    store: ctx.store,
    providers: ctx.providers,
    operations: ctx.orchestration.store,
    files: ctx.files,
    notes: ctx.notes,
    adapters: { claude: claudeRuntime, codex: codexRuntime },
    checkWriter: async () => undefined,
    inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector,
  });
  ctx.agents.managed = managed;

  const claudeSession = managed.create({
    provider: 'claude',
    title: 'Builder',
    projectId: 'alpha',
    idempotencyKey: randomUUID(),
    config: { model: 'claude-standin', policy: 'workspace', trustRuntime: true },
  });
  const codexSession = managed.create({
    provider: 'codex',
    title: 'Reviewer',
    projectId: 'alpha',
    idempotencyKey: randomUUID(),
    config: { model: 'codex-standin', policy: 'review', trustRuntime: true },
  });
  // Seed a retired cursor session to verify exclusion & refusal.
  const cursorSession = {
    ...claudeSession,
    id: 'sess-cursor-retired',
    title: 'Legacy Cursor',
    provider: 'cursor' as Backend,
  };
  const origList = managed.list.bind(managed);
  vi.spyOn(managed, 'list').mockImplementation(() => [...origList(), cursorSession]);

  let pauseReason: string | undefined;
  ctx.pause = {
    holding: () => pauseReason,
  } as unknown as typeof ctx.pause;

  const nativeHosts = new NativeHostsManager({
    dataDir: t.config.dataDir,
    live: false,
    flags: orchestrationOn
      ? { orchestrationV2: true, voiceSwarm: true, shadowDb: true }
      : { orchestrationV2: false, shadowDb: false },
    ownerApprovalToken: () => ctx.orchestration.approvalToken,
    liveOrchestrationDeps: {
      getManaged: () => managed,
      getIssues: () => ctx.issues,
      getProjects: () => ctx.store.state.projects,
      getPause: () => ctx.pause,
    },
  });
  await nativeHosts.start();
  ctx.nativeHosts = nativeHosts;

  cleanups.push(async () => {
    await ctx.voice?.stop();
    await managed.shutdown();
    managed.detachForQuit(false);
    await nativeHosts.stop();
  });

  const approval = ctx.orchestration.approvalToken;
  const authHeaders = (extra: Record<string, string> = {}) => ({
    origin: LOCAL_ORIGIN,
    'x-agentic-os-approval': approval,
    'x-agentic-os-voice-page': VOICE_PAGE,
    ...extra,
  });

  // Enable Voice and start a stand-in call through the real HTTP routes.
  const patchRes = await call(t.app, 'PATCH', '/api/voice/settings', { enabled: true }, authHeaders());
  expect(patchRes.status).toBe(200);

  const startRes = await call(t.app, 'POST', '/api/voice/calls', { sdp: SDP, path: 'live' }, authHeaders());
  expect(startRes.status).toBe(200);
  const startBody = startRes.json as { call: VoiceCallView };
  const callId = startBody.call.id;

  let seq = 0;
  let timeSec = 1;
  const sendEvents = async (list: Array<Omit<VoicePageEvent, 'seq' | 't'>>) => {
    const res = await call(
      t.app,
      'POST',
      `/api/voice/calls/${callId}/events`,
      {
        events: list.map((e) => ({
          seq: ++seq,
          t: ++timeSec,
          type: e.type,
          body: e.body,
        })),
      },
      authHeaders(),
    );
    expect(res.status).toBe(200);
    return res.json as VoiceCallView;
  };

  await sendEvents([{ type: 'session.started', body: {} }]);

  const viewer = { door: false, pageId: VOICE_PAGE };
  const delegate = async (requestText: string, plan: Plan) => {
    plans.push(plan);
    await sendEvents([
      { type: 'input_transcript.added', body: { item: { text: requestText } } },
      {
        type: 'delegation.created',
        body: { item: { id: `del_${seq + 1}`, type: 'delegation', content: [{ type: 'input_text', text: requestText }] } },
      },
    ]);
  };

  const snapCall = (): VoiceCallView => ctx.voice!.poll(callId, viewer, false);

  const pollCall = async (): Promise<VoiceCallView> => {
    const res = await call(t.app, 'GET', `/api/voice/calls/${callId}`, undefined, {
      'x-agentic-os-voice-page': VOICE_PAGE,
    });
    expect(res.status).toBe(200);
    return res.json as VoiceCallView;
  };

  const decidePending = async (
    pendingId: string,
    confirm: boolean,
    headerOverride?: Record<string, string>,
  ) => call(
    t.app,
    'POST',
    `/api/voice/calls/${callId}/pending/${pendingId}`,
    { confirm },
    headerOverride ?? authHeaders(),
  );

  return {
    t,
    ctx,
    managed,
    nativeHosts,
    claudeRuntime,
    codexRuntime,
    claudeSession,
    codexSession,
    approval,
    callId,
    authHeaders,
    sendEvents,
    delegate,
    snapCall,
    pollCall,
    decidePending,
    setPause: (reason?: string) => { pauseReason = reason; },
  };
}

describe('Voice-to-Swarm end-to-end stand-in walkthrough', () => {
  it('creates a Swarm run from an approved proposal, dispatches separately approved tasks across Claude and Codex, returns progress and decision requests through Voice, and never leaks owner credentials', async () => {
    const h = await createStandInHarness({ orchestrationOn: true });
    const orch = h.nativeHosts.orchestrationV2!;

    // --- 1. Voice proposes creating a Swarm run (0 runs before owner approves on screen) ---
    await h.delegate('Create a swarm run called Release Check in Alpha Project', {
      calls: [{ name: 'swarm_create_run', args: { title: 'Release Check', project: 'Alpha Project', coordinator: 'Builder', start: true } }],
    });
    await waitFor(() => h.snapCall().pending.length === 1);
    const afterProposeRun = await h.pollCall();
    const runPending = afterProposeRun.pending[0]!;
    expect(runPending.action).toBe('swarm_create_run');
    expect(runPending.risk).toBe('sensitive');
    expect(runPending.spokenAllowed).toBe(false);
    expect(orch.runs.listRecentRuns(10)).toHaveLength(0);

    // Spoken confirmation MUST be refused for risk: 'sensitive'.
    await h.sendEvents([{ type: 'input_transcript.added', body: { item: { text: 'Yes go ahead' } } }]);
    await h.delegate('confirm', { calls: [{ name: 'confirm_pending', args: { id: runPending.id } }] });
    await waitFor(() => h.snapCall().activity.some((a) => a.text.includes('Confirm button on the screen')));
    expect(orch.runs.listRecentRuns(10)).toHaveLength(0);

    // HTTP confirm without x-agentic-os-approval OR with untrusted Origin MUST fail closed (403).
    const noApprovalRes = await h.decidePending(runPending.id, true, {
      origin: LOCAL_ORIGIN,
      'x-agentic-os-voice-page': VOICE_PAGE,
    });
    expect(noApprovalRes.status).toBe(403);
    const badOriginRes = await h.decidePending(runPending.id, true, {
      origin: 'https://evil.example',
      'x-agentic-os-approval': h.approval,
      'x-agentic-os-voice-page': VOICE_PAGE,
    });
    expect(badOriginRes.status).toBe(403);
    expect(orch.runs.listRecentRuns(10)).toHaveLength(0);

    // Owner approves p1 on screen with trusted Origin + x-agentic-os-approval -> creates the ONE run in OrchestrationV2Facade.
    const approveRunRes = await h.decidePending(runPending.id, true);
    expect(approveRunRes.status).toBe(200);
    expect((approveRunRes.json as VoiceCallView).activity[0]).toMatchObject({ outcome: 'done' });
    expect(orch.runs.listRecentRuns(10)).toHaveLength(1);
    const createdRun = orch.runs.listRecentRuns(10)[0]!;
    expect(createdRun.title).toBe('Release Check');
    expect(createdRun.status).toBe('running');
    expect(createdRun.projectId).toBe(toContractProjectId('alpha'));

    // Same run appears in Swarm workspace route (no second orchestration engine).
    const swarmStateRes = await call(h.t.app, 'GET', '/api/native-hosts/swarm/state');
    expect(swarmStateRes.status).toBe(200);
    const swarmState = swarmStateRes.json as SwarmStateResponse;
    expect(swarmState.runs.map((r) => r.id)).toEqual([createdRun.id]);

    // Re-confirming p1 does NOT create a second run.
    await h.decidePending(runPending.id, true);
    expect(orch.runs.listRecentRuns(10)).toHaveLength(1);

    // --- 2. Voice proposes TWO cross-provider tasks (Claude + Codex) simultaneously ---
    // Use compact JSON `value` wire form AND a >300-char description to verify full-text confirmation display (Item 1 & Item 3).
    const longDescription = 'Add strict payload validation across POST /api/items, ensure error payloads strip stack traces, preserve deterministic idempotency keys on retries, add boundary tests for 400/403/409 responses, and verify zero secret tokens appear in any audit log entry or structured error detail returned to callers.';
    expect(longDescription.length).toBeGreaterThan(280);
    await h.delegate('Dispatch API patch to Builder and API review to Reviewer', {
      calls: [
        { name: 'swarm_dispatch_task', args: { value: JSON.stringify({ run: createdRun.id, title: 'Build API patch', description: longDescription, agent: 'Builder' }) } },
        { name: 'swarm_dispatch_task', args: { value: JSON.stringify({ run: createdRun.id, title: 'Audit API patch', description: 'Check guards and verify no cross-project leaks', agent: 'Reviewer' }) } },
      ],
    });
    await waitFor(() => h.snapCall().pending.length === 2);
    const twoPending = (await h.pollCall()).pending;
    const claudePending = twoPending.find((p) => p.summary.includes('Builder (Claude)'))!;
    const codexPending = twoPending.find((p) => p.summary.includes('Reviewer (Codex)'))!;
    expect(claudePending).toBeTruthy();
    expect(codexPending).toBeTruthy();
    expect(claudePending.spokenAllowed).toBe(false);
    expect(codexPending.spokenAllowed).toBe(false);
    // Item 1: dispatch confirmation shows the FULL untruncated description text the agent will be told.
    expect(claudePending.summary).toContain(longDescription);
    expect(codexPending.summary).toContain('Check guards and verify no cross-project leaks');
    expect(orch.runs.listTasks(createdRun.id)).toHaveLength(0);
    expect(h.claudeRuntime.received).toHaveLength(0);
    expect(h.codexRuntime.received).toHaveLength(0);

    // Approving claudePending authorizes ONLY the Claude task; codexPending MUST remain pending with 0 wakes!
    const approveClaudeRes = await h.decidePending(claudePending.id, true);
    expect(approveClaudeRes.status).toBe(200);
    expect((approveClaudeRes.json as VoiceCallView).activity[0]).toMatchObject({ outcome: 'done' });
    await waitFor(() => h.claudeRuntime.received.length === 1);
    expect(h.codexRuntime.received).toHaveLength(0);
    expect((await h.pollCall()).pending.map((p) => p.id)).toEqual([codexPending.id]);
    expect(orch.runs.listTasks(createdRun.id)).toHaveLength(1);

    const claudeTask = orch.runs.listTasks(createdRun.id)[0]!;
    expect(claudeTask.status).toBe('in_progress');
    expect(claudeTask.assignedAgentId).toBe(toPersistentAgentId(h.claudeSession.id));
    // Verify Swarm message provenance AND that the full description shown in confirmation reached the agent verbatim.
    const claudeActions = h.managed.snapshot(h.claudeSession.id).actions;
    const claudeSwarmAction = claudeActions.find((a) => a.messageOrigin === 'swarm' && a.key.startsWith('swarm-mail:mail_v_'));
    expect(claudeSwarmAction).toBeTruthy();
    expect(claudeSwarmAction!.text).toContain(longDescription);
    expect(h.claudeRuntime.received[0]!.text).toContain(longDescription);

    // Now owner separately approves codexPending -> dispatches ONLY the Codex task.
    const approveCodexRes = await h.decidePending(codexPending.id, true);
    expect(approveCodexRes.status).toBe(200);
    expect((approveCodexRes.json as VoiceCallView).activity[0]).toMatchObject({ outcome: 'done' });
    await waitFor(() => h.codexRuntime.received.length === 1);
    expect((await h.pollCall()).pending).toHaveLength(0);
    expect(orch.runs.listTasks(createdRun.id)).toHaveLength(2);
    const codexTask = orch.runs.listTasks(createdRun.id).find((x) => x.id !== claudeTask.id)!;
    expect(codexTask.status).toBe('in_progress');
    expect(codexTask.assignedAgentId).toBe(toPersistentAgentId(h.codexSession.id));
    const codexActions = h.managed.snapshot(h.codexSession.id).actions;
    expect(codexActions.some((a) => a.messageOrigin === 'swarm' && a.key.startsWith('swarm-mail:mail_v_'))).toBe(true);

    // --- 3. Run progress & decision requests come back through Voice (push AND pull) ---
    orch.runs.transitionTask(claudeTask.id, 'completed');
    const decisionMail = orch.mailbox.send({
      recipientAgentId: 'agent_owner',
      senderKind: 'agent',
      senderId: toPersistentAgentId(h.codexSession.id),
      runId: createdRun.id,
      taskId: codexTask.id,
      kind: 'approval_needed',
      payload: { summary: 'Approve waiving advisory lint note for release' },
    }).message;
    const review = orch.reviews.createReview({
      projectId: toContractProjectId('alpha'),
      taskId: codexTask.id,
      reviewerAgentId: toPersistentAgentId(h.codexSession.id),
      targetRef: 'commit:abc1234',
    });
    const blockingFinding = orch.reviews.fileFinding({
      reviewId: review.id,
      severity: 'blocking_defect',
      criterionRef: 'AC-1',
      summary: 'Confirm temporary exception on rate limit threshold',
      evidence: 'Observed in stand-in review',
    });

    // Trigger background watcher tick -> progress + decision request + blocking finding spoken ONCE.
    h.ctx.voice!.tickWatchers(h.callId);
    await waitFor(() => h.snapCall().transcript.some((l) => l.text.includes('Decision requested') && l.text.includes('Blocking review finding')));
    const afterFirstTick = await h.pollCall();
    const progressMatchesBefore = afterFirstTick.transcript.filter((l) => l.text.includes(decisionMail.id)).length;
    expect(progressMatchesBefore).toBe(1);
    expect(afterFirstTick.transcript.some((l) => l.text.includes('Builder (Claude)') && l.text.includes('completed'))).toBe(true);

    // Second tick with no new changes MUST NOT duplicate the announcement.
    h.ctx.voice!.tickWatchers(h.callId);
    const afterSecondTick = await h.pollCall();
    expect(afterSecondTick.transcript.filter((l) => l.text.includes(decisionMail.id)).length).toBe(1);

    // Pull check via swarm_status & get_needs_you (strictly read-only).
    const readEnv: ActionEnv = {
      ctx: h.ctx,
      ui: {},
      navigate: async () => ({ ok: true }),
      callUsage: () => ({}),
    };
    const statusOut = await ACTION_BY_NAME.get('swarm_status')!.run(readEnv, { run: createdRun.id } as never);
    expect('status' in statusOut && statusOut.status).toBe('answer');
    const statusData = ('data' in statusOut ? statusOut.data : {}) as {
      runs: Array<{ tasks: Array<{ provider?: string; status: string }> }>;
      decisionRequests: { mailbox: Array<{ id: string }>; blockingFindings: Array<{ id: string }> };
      agents: Array<{ provider: string }>;
    };
    expect(statusData.runs[0]!.tasks.map((t) => t.provider)).toEqual(expect.arrayContaining(['Claude', 'Codex']));
    expect(statusData.decisionRequests.mailbox.map((m) => m.id)).toContain(decisionMail.id);
    expect(statusData.decisionRequests.blockingFindings.map((f) => f.id)).toContain(blockingFinding.id);
    expect(statusData.agents.some((a) => a.provider.toLowerCase() === 'cursor')).toBe(false);

    const needsOut = await ACTION_BY_NAME.get('get_needs_you')!.run(readEnv, {} as never);
    const needsJson = JSON.stringify(needsOut);
    expect(needsJson).toContain(decisionMail.id);
    expect(needsJson).toContain(blockingFinding.id);

    // --- 4. Owner answers the decision request through Voice (`swarm_decide` via compact JSON `value`) ---
    await h.delegate('Approve the exception and waive the blocking finding', {
      calls: [{
        name: 'swarm_decide',
        args: {
          value: JSON.stringify({
            project: 'Alpha Project',
            scope: 'task',
            targets: [codexTask.id],
            revisionRef: 'commit:abc1234',
            decision: 'Approved temporary exception for release',
            waiveFindings: [blockingFinding.id],
            ackMailIds: [decisionMail.id],
          }),
        },
      }],
    });
    await waitFor(() => h.snapCall().pending.length === 1);
    const decidePending = (await h.pollCall()).pending[0]!;
    expect(decidePending.action).toBe('swarm_decide');
    expect(decidePending.spokenAllowed).toBe(false);
    // Item 1: decision confirmation names each waived finding and answered request with scope and revision, NOT counts.
    expect(decidePending.summary).toContain('scope: task');
    expect(decidePending.summary).toContain('revision: commit:abc1234');
    expect(decidePending.summary).toContain(blockingFinding.id);
    expect(decidePending.summary).toContain('Confirm temporary exception on rate limit threshold');
    expect(decidePending.summary).toContain(decisionMail.id);
    expect(decidePending.summary).toContain('Approve waiving advisory lint note for release');
    expect(decidePending.summary).not.toMatch(/waiving \d+ finding|answering \d+ request/i);

    const approveDecideRes = await h.decidePending(decidePending.id, true);
    expect(approveDecideRes.status).toBe(200);
    expect((approveDecideRes.json as VoiceCallView).activity[0]).toMatchObject({ outcome: 'done' });
    expect(orch.decisions.listRecentDecisions(5)).toHaveLength(1);
    const storedDecision = orch.decisions.listRecentDecisions(5)[0]!;
    expect(orch.reviews.getFinding(blockingFinding.id)?.status).toBe('waived');
    expect(orch.mailbox.getMessage(decisionMail.id)?.status).toBe('acknowledged');

    // Complete run -> watcher announces completion once and unregisters.
    orch.runs.transitionTask(codexTask.id, 'completed');
    orch.runs.transitionRun(createdRun.id, 'completed');
    h.ctx.voice!.tickWatchers(h.callId);
    await waitFor(() => h.snapCall().transcript.some((l) => l.text.includes('2 of 2 tasks completed')));

    // --- 5. ZERO owner credential or signature exposure anywhere ---
    const finalCallView = await h.pollCall();
    const finalSwarmState = (await call(h.t.app, 'GET', '/api/native-hosts/swarm/state')).json;
    const allSerialized = JSON.stringify({
      finalCallView,
      finalSwarmState,
      statusOut,
      needsOut,
      claudeSpecs: h.claudeRuntime.received,
      codexSpecs: h.codexRuntime.received,
    });
    expect(allSerialized).not.toContain(h.approval);
    expect(allSerialized).not.toContain(storedDecision.signature);
  }, 30_000);
});

describe('Voice-to-Swarm security & failure-mode invariants', () => {
  it('enforces single-use owner approval (consume once, invalidate revokes, non-serializable, fail-closed without approval)', async () => {
    const expected = 'boot-approval-secret-token-xyz';
    expect(verifySwarmApprovalToken(expected, expected)).toBe(true);
    expect(verifySwarmApprovalToken('wrong', expected)).toBe(false);
    expect(verifySwarmApprovalToken('', expected)).toBe(false);
    expect(verifySwarmApprovalToken(undefined, expected)).toBe(false);

    const oneShot = createSingleUseOwnerApproval(expected, () => expected);
    expect(oneShot.available).toBe(true);
    expect(JSON.stringify(oneShot)).not.toContain(expected);
    expect(oneShot.consume()).toBe(expected);
    expect(oneShot.available).toBe(false);
    expect(oneShot.consume()).toBeUndefined();

    const invalidated = createSingleUseOwnerApproval(expected, () => expected);
    invalidated.invalidate();
    expect(invalidated.available).toBe(false);
    expect(invalidated.consume()).toBeUndefined();

    const bad = createSingleUseOwnerApproval('wrong-token', () => expected);
    expect(bad.available).toBe(false);
    expect(bad.consume()).toBeUndefined();

    // Direct execute() without ownerApproval fails closed and writes 0 rows.
    const h = await createStandInHarness({ orchestrationOn: true });
    const envWithoutApproval: ActionEnv = {
      ctx: h.ctx,
      ui: {},
      navigate: async () => ({ ok: true }),
      callUsage: () => ({}),
    };
    const prep = await ACTION_BY_NAME.get('swarm_create_run')!.run(envWithoutApproval, { title: 'Should Not Run' } as never) as Prepared;
    expect(prep.kind).toBe('prepared');
    const out = await prep.execute('voice-no-approval-key');
    expect(out.status).toBe('refused');
    expect(h.nativeHosts.orchestrationV2!.runs.listRecentRuns(10)).toHaveLength(0);
  });

  it('fails closed on v1/switch-off (0 SQLite files), respects Pause Everything, refuses retired cursor, detects stale runs, and reports non-delivered wakes honestly', async () => {
    // 1. Switch OFF -> Swarm actions are NOT offered anywhere (byte-for-byte pre-Swarm parity), refused directly, 0 SQLite files.
    const offHarness = await createStandInHarness({ orchestrationOn: false });
    const offOffered = offHarness.ctx.voice!.offered;
    expect(offOffered.swarm).toBe(false);
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const offShared = JSON.stringify(plannerTools(offOffered, 'talk'));
    expect([Buffer.byteLength(offShared), sha(offShared)]).toEqual([27_168, 'f02916d4f0aff349ee2328ca9e35a97c32acc777f75138d3c85ee3fdea27a3af']);
    const offWire = JSON.stringify(brainTools(offOffered).map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })));
    expect([Buffer.byteLength(offWire), sha(offWire)]).toEqual([27_048, 'a323c205b3813123b33a11b8661d67b959669442ef349879922050d8c6a85ebb']);
    expect(handoffGuide(offOffered)).not.toContain('swarm_');
    expect(handoffGuide(offOffered)).not.toContain('native-workspace');
    expect(interpreterGuide(offOffered)).not.toContain('swarm_');
    expect(interpreterGuide(offOffered)).not.toContain('native-workspace');
    expect(new ToolGroups(brainTools(offOffered)).offered).not.toContain('swarm');
    expect(offeredActions(offOffered).some((a) => a.name.startsWith('swarm_'))).toBe(false);
    expect(offeredAction('swarm_create_run', offOffered, 'talk')).toBeUndefined();
    const offHermesHelp = await offHarness.ctx.voice!.get(offHarness.callId).bridge('help', {});
    expect(JSON.stringify(offHermesHelp)).not.toContain('swarm_');
    const offHermesSwarm = await offHarness.ctx.voice!.get(offHarness.callId).bridge('swarm_status', {});
    expect(offHermesSwarm.status).toBe('refused');
    const offEnv: ActionEnv = {
      ctx: offHarness.ctx,
      ui: {},
      navigate: async () => ({ ok: true }),
      callUsage: () => ({}),
    };
    expect(await ACTION_BY_NAME.get('open_panel')!.run(offEnv, { panel: 'native-workspace' } as never)).toMatchObject({ status: 'refused' });
    for (const [name, args] of [
      ['swarm_status', {}],
      ['swarm_create_run', { title: 'Off Run' }],
      ['swarm_dispatch_task', { title: 'Off Task', agent: 'Builder' }],
      ['swarm_decide', { project: 'Alpha Project', decision: 'No' }],
    ] as const) {
      const res = await ACTION_BY_NAME.get(name)!.run(offEnv, args as never);
      expect('status' in res && res.status).toBe('refused');
    }
    expect(fs.existsSync(path.join(offHarness.t.config.dataDir, 'lattice', 'lattice.sqlite'))).toBe(false);

    // 2. Switch ON -> cursor refused, Pause Everything blocks dispatch, stale run refused, non-delivered wake honest.
    const h = await createStandInHarness({ orchestrationOn: true });
    const orch = h.nativeHosts.orchestrationV2!;
    const run = orch.runs.createRun({ title: 'Guard Run', projectId: toContractProjectId('alpha'), initialStatus: 'running' });

    const baseEnv: ActionEnv = {
      ctx: h.ctx,
      ui: {},
      navigate: async () => ({ ok: true }),
      callUsage: () => ({}),
    };

    // Retired cursor refused as coordinator and task assignee.
    const cursorRun = await ACTION_BY_NAME.get('swarm_create_run')!.run(baseEnv, { title: 'Bad Coord', coordinator: 'Legacy Cursor' } as never);
    expect('status' in cursorRun && cursorRun.status).toBe('refused');
    const cursorTask = await ACTION_BY_NAME.get('swarm_dispatch_task')!.run(baseEnv, { run: run.id, title: 'Bad Task', agent: 'Legacy Cursor' } as never);
    expect('status' in cursorTask && cursorTask.status).toBe('refused');

    // Pause Everything blocks swarm_dispatch_task.
    h.setPause('Owner pressed Pause Everything');
    const pausedRes = await ACTION_BY_NAME.get('swarm_dispatch_task')!.run(baseEnv, { run: run.id, title: 'Paused Task', agent: 'Builder' } as never);
    expect('status' in pausedRes && pausedRes.status).toBe('refused');
    h.setPause(undefined);

    // Stale fingerprint: run cancelled between proposal and confirmation -> refused as stale, 0 tasks created.
    await h.delegate('Dispatch task before cancel', {
      calls: [{ name: 'swarm_dispatch_task', args: { run: run.id, title: 'Stale Task', agent: 'Builder' } }],
    });
    await waitFor(() => h.snapCall().pending.length === 1);
    const stalePending = (await h.pollCall()).pending[0]!;
    orch.runs.transitionRun(run.id, 'cancelled');
    await h.decidePending(stalePending.id, true);
    expect(orch.runs.listTasks(run.id)).toHaveLength(0);
    expect((await h.pollCall()).activity.some((a) => a.text.includes('changed since I asked'))).toBe(true);

    // Non-delivered wake (disconnected capability): task stays 'ready', NEVER says "sent" or "delivered".
    const run2 = orch.runs.createRun({ title: 'Disconnected Wake Run', projectId: toContractProjectId('alpha'), initialStatus: 'running' });
    const discApproval = createSingleUseOwnerApproval(h.approval, () => h.approval);
    const prepDisc = await ACTION_BY_NAME.get('swarm_dispatch_task')!.run(
      { ...baseEnv, ownerApproval: discApproval },
      { run: run2.id, title: 'Queued Only Task', agent: 'Builder' } as never,
    ) as Prepared;
    // Register Builder as polling_only right after sync inside execute? Better: mock dispatchMessageWake to return queued_for_pull.
    vi.spyOn(orch.mailbox, 'dispatchMessageWake').mockResolvedValueOnce({
      outcome: 'queued_for_pull',
      mode: 'polling_only',
      strategy: 'retain_for_pull',
      turnExecutionClaimed: false,
      retainedPending: true,
      message: {
        id: 'mail_v_stub',
        recipientAgentId: toPersistentAgentId(h.claudeSession.id),
        senderKind: 'human',
        senderId: 'owner',
        kind: 'wake_notice',
        payloadJson: '{}',
        status: 'pending',
        createdAt: new Date().toISOString(),
      },
      outboxItem: {
        operationId: 'op_stub',
        orderingScope: 'mailbox:stub',
        fencingEpoch: 1,
        kind: 'mailbox_wake',
        state: 'completed',
        requiresConservativeReconciliation: true,
        attempts: 1,
        nextAttemptAt: new Date().toISOString(),
        payloadJson: '{}',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      detail: 'Agent is polling_only',
    });
    const discOut = await prepDisc.execute('voice-disc-key');
    expect(discOut.status).toBe('done');
    expect(discOut.say).toContain('no wake went out');
    expect(discOut.say).not.toMatch(/\bsent\b|\bdelivered\b/i);
    expect(orch.runs.listTasks(run2.id)[0]!.status).toBe('ready');

    // Hermes bridge cannot confirm pending Swarm actions and can only propose an on-screen card.
    const liveCall = h.ctx.voice!.get(h.callId);
    const hermesConfirm = await liveCall.bridge('confirm_pending', {});
    expect(hermesConfirm.status).toBe('refused');
    const hermesCreate = await liveCall.bridge('swarm_create_run', { title: 'Hermes Proposed Run' });
    expect(hermesCreate.status).toBe('needs-confirmation');
    expect(orch.runs.listRecentRuns(10).some((r) => r.title === 'Hermes Proposed Run')).toBe(false);
  });

  it('supports Tier 0 "open swarm", Talk ToolGroups preload for Swarm, and claim-check refusal of premature claims', async () => {
    expect(parseTier0('open swarm', { pending: false })).toEqual({
      kind: 'action',
      action: 'open_panel',
      args: { panel: 'native-workspace' },
    });
    expect(panelSaid('native-workspace')).toBe('Swarm');

    const groups = new ToolGroups(brainTools(withSwarm(() => true)));
    expect(groups.offered).toContain('swarm');
    expect(groups.preload('Create a new swarm run for alpha')).toEqual(['swarm']);
    expect(groups.list().map((t) => t.name)).toEqual(
      expect.arrayContaining(['swarm_status', 'swarm_create_run', 'swarm_dispatch_task', 'swarm_decide']),
    );
    // Compact JSON `value` schema enforces exact strict Zod validation (rejects bad JSON, unknown keys, missing required fields).
    expect(ACTION_BY_NAME.get('swarm_create_run')!.args.safeParse({ value: '{not json' }).success).toBe(false);
    expect(ACTION_BY_NAME.get('swarm_create_run')!.args.safeParse({ value: JSON.stringify({ title: 'Ok', extra: 1 }) }).success).toBe(false);
    expect(ACTION_BY_NAME.get('swarm_dispatch_task')!.args.safeParse({ value: JSON.stringify({ title: 'Missing Agent' }) }).success).toBe(false);
    expect(ACTION_BY_NAME.get('swarm_decide')!.args.safeParse({ value: JSON.stringify({ project: 'Alpha', decision: 'Ok', scope: 'bogus' }) }).success).toBe(false);
    expect(ACTION_BY_NAME.get('swarm_create_run')!.args.safeParse({ value: JSON.stringify({ title: 'Valid Run', again: true }) })).toMatchObject({ success: true, data: { title: 'Valid Run', again: true } });

    // Scripted Talk brain claims "I've started the Swarm run" when tool returned needs-confirmation -> claim-check catches it.
    class ScriptedTalkBrain implements VoiceBrain {
      options?: BrainStartOptions;
      async start(o: BrainStartOptions): Promise<void> { this.options = o; }
      async ask(_text: string, on: BrainAskHandlers): Promise<BrainAnswer> {
        on.tool('swarm_create_run');
        await this.options!.call('swarm_create_run', { value: JSON.stringify({ title: 'Test Run' }) });
        const reply = "Done, I've started the Swarm run.";
        on.text(reply);
        return { text: reply };
      }
      async stop(): Promise<void> { /* no-op */ }
    }
    const planner = new BrainPlanner({ brain: new ScriptedTalkBrain(), offered: withSwarm(() => true) });
    const res = await planner.run(
      { request: 'Create a swarm run', transcript: [], ui: '', pending: [], recent: [], state: '{}' },
      async () => ({ status: 'needs-confirmation', say: 'Create and start Swarm run "Test Run"? Please confirm it on the screen.', pendingId: 'p1' }),
      new AbortController().signal,
    );
    expect(res.text).toContain(NOT_YET);
  });

  it('reuses the first attempt task and mailbox rows on retry after a failed wake and refuses blind replay on uncertain wake', async () => {
    const h = await createStandInHarness({ orchestrationOn: true });
    const orch = h.nativeHosts.orchestrationV2!;
    const run = orch.runs.createRun({
      title: 'Retry Wake Run',
      projectId: toContractProjectId('alpha'),
      initialStatus: 'running',
    });

    // Attempt 1: stand-in managed.send fails once -> task stays 'ready', mailbox stays 'pending', outbox becomes 'failed'.
    const origSend = h.managed.send.bind(h.managed);
    const sendSpy = vi.spyOn(h.managed, 'send').mockImplementationOnce(async () => {
      throw new Error('Simulated transient provider failure');
    });

    const args = {
      value: JSON.stringify({
        run: run.id,
        title: 'Build retryable module',
        description: 'Implement module cleanly and verify unit tests pass.',
        agent: 'Builder',
      }),
    };
    await h.delegate('Dispatch retryable module to Builder', { calls: [{ name: 'swarm_dispatch_task', args }] });
    await waitFor(() => h.snapCall().pending.length === 1);
    const p1 = (await h.pollCall()).pending[0]!;
    const res1 = await h.decidePending(p1.id, true);
    expect(res1.status).toBe(200);
    expect((res1.json as VoiceCallView).activity[0]).toMatchObject({ outcome: 'failed' });

    const tasksAfterFail = orch.runs.listTasks(run.id);
    expect(tasksAfterFail).toHaveLength(1);
    const firstTaskId = tasksAfterFail[0]!.id;
    expect(tasksAfterFail[0]!.status).toBe('ready');
    const mailRowsAfterFail = orch.db.rawDb
      .prepare('SELECT id, status, operation_id FROM mailbox WHERE run_id = ?')
      .all(run.id) as Array<{ id: string; status: string; operation_id: string }>;
    expect(mailRowsAfterFail).toHaveLength(1);
    const firstMailId = mailRowsAfterFail[0]!.id;
    expect(mailRowsAfterFail[0]!.status).toBe('pending');
    expect(orch.outbox.getByOperationId(mailRowsAfterFail[0]!.operation_id)?.state).toBe('failed');

    // Attempt 2: restore real managed.send -> new on-screen confirmation p2 retries wake and REUSES exact task & mailbox rows.
    sendSpy.mockImplementation(origSend);
    await h.delegate('Retry dispatching retryable module to Builder', { calls: [{ name: 'swarm_dispatch_task', args }] });
    await waitFor(() => h.snapCall().pending.length === 1);
    const p2 = (await h.pollCall()).pending[0]!;
    expect(p2.id).not.toBe(p1.id);
    expect(p2.summary).toContain(firstTaskId);
    expect(p2.summary).toContain('Implement module cleanly and verify unit tests pass.');

    const res2 = await h.decidePending(p2.id, true);
    expect(res2.status).toBe(200);
    expect((res2.json as VoiceCallView).activity[0]).toMatchObject({ outcome: 'done' });
    await waitFor(() => h.claudeRuntime.received.length === 1);

    const tasksAfterRetry = orch.runs.listTasks(run.id);
    expect(tasksAfterRetry).toHaveLength(1);
    expect(tasksAfterRetry[0]!.id).toBe(firstTaskId);
    expect(tasksAfterRetry[0]!.status).toBe('in_progress');

    const mailRowsAfterRetry = orch.db.rawDb
      .prepare('SELECT id, status FROM mailbox WHERE run_id = ?')
      .all(run.id) as Array<{ id: string; status: string }>;
    expect(mailRowsAfterRetry).toHaveLength(1);
    expect(mailRowsAfterRetry[0]!.id).toBe(firstMailId);
    expect(mailRowsAfterRetry[0]!.status).toBe('delivered');
    expect(h.managed.snapshot(h.claudeSession.id).actions.some((a) => a.messageOrigin === 'swarm')).toBe(true);

    // The second run reuses Builder. Arrival at the stand-in precedes the end of its
    // first turn. Wait for that exact action to finish before testing a different run.
    const priorWake = h.claudeRuntime.received[0]!.actionId;
    const finished = await waitFor(() => {
      const outcome = h.managed.actionOutcome(priorWake);
      return outcome?.settled ? outcome : undefined;
    });
    expect(finished).toMatchObject({ uncertain: false, action: { sessionId: h.claudeSession.id, terminalResult: { state: 'finished' } } });

    // Uncertain wake: must reuse rows (0 duplicates) and refuse blind automatic replay.
    const runUncertain = orch.runs.createRun({
      title: 'Uncertain Wake Run',
      projectId: toContractProjectId('alpha'),
      initialStatus: 'running',
    });
    const uncArgs = {
      value: JSON.stringify({
        run: runUncertain.id,
        title: 'Uncertain Task',
        description: 'Should not auto-replay while uncertain.',
        agent: 'Builder',
      }),
    };
    const baseEnv: ActionEnv = { ctx: h.ctx, ui: { selectedProjectId: 'alpha' }, navigate: async () => ({ ok: true }), callUsage: () => ({}) };
    const prepU1 = await ACTION_BY_NAME.get('swarm_dispatch_task')!.run(
      { ...baseEnv, ownerApproval: createSingleUseOwnerApproval(h.approval, () => h.approval) },
      ACTION_BY_NAME.get('swarm_dispatch_task')!.args.parse(uncArgs) as never,
    ) as Prepared;
    // Simulate wake throwing inside adapter? Mark the created outbox item uncertain after queued-without-wake.
    const outU1 = await prepU1.execute('voice-unc-1');
    expect(outU1.status).toBe('done');
    const uTask = orch.runs.listTasks(runUncertain.id)[0]!;
    const uMail = (orch.db.rawDb.prepare('SELECT id, operation_id FROM mailbox WHERE run_id = ?').get(runUncertain.id) as { id: string; operation_id: string });
    // Force task back to ready and mailbox/outbox into pending+uncertain to simulate mid-flight crash state.
    orch.db.rawDb.prepare("UPDATE tasks SET status = 'ready' WHERE id = ?").run(uTask.id);
    orch.db.rawDb.prepare("UPDATE mailbox SET status = 'pending', delivered_at = NULL WHERE id = ?").run(uMail.id);
    orch.db.rawDb.prepare("UPDATE outbox SET state = 'uncertain', lease_owner = NULL, lease_until = NULL WHERE operation_id = ?").run(uMail.operation_id);

    const prepU2 = await ACTION_BY_NAME.get('swarm_dispatch_task')!.run(
      { ...baseEnv, ownerApproval: createSingleUseOwnerApproval(h.approval, () => h.approval) },
      ACTION_BY_NAME.get('swarm_dispatch_task')!.args.parse(uncArgs) as never,
    ) as Prepared;
    const outU2 = await prepU2.execute('voice-unc-2');
    expect(outU2.status).toBe('failed');
    expect(outU2.say).toContain('uncertain');
    expect(orch.runs.listTasks(runUncertain.id)).toHaveLength(1);
    expect(orch.db.rawDb.prepare('SELECT id FROM mailbox WHERE run_id = ?').all(runUncertain.id)).toHaveLength(1);
  }, 20_000);

  it('enforces project isolation on the production path: Voice in Alpha cannot read, dispatch to, or decide on Beta runs, agents, mailbox items, or findings', async () => {
    const h = await createStandInHarness({ orchestrationOn: true });
    const orch = h.nativeHosts.orchestrationV2!;

    // Seed a second project `beta` with its own agent, run, task, mailbox decision request, blocking finding, and decision.
    const betaDir = path.join(h.t.root, 'swarm-beta');
    fs.mkdirSync(betaDir, { recursive: true });
    h.ctx.store.state.projects.push({
      id: 'beta',
      name: 'Beta Project',
      rootPath: betaDir,
      archived: false,
    } as never);
    const betaSession = h.managed.create({
      provider: 'codex',
      title: 'Beta Worker',
      projectId: 'beta',
      idempotencyKey: randomUUID(),
      config: { model: 'codex-standin', policy: 'review', trustRuntime: true },
    });
    ensureOwnerReviewAgent(orch.db, orch.wakeNegotiator);
    syncManagedAgentsToRegistry({
      db: orch.db,
      wakeNegotiator: orch.wakeNegotiator,
      sessions: h.managed.list(),
    });

    const alphaRun = orch.runs.createRun({
      title: 'Alpha Live Run',
      projectId: toContractProjectId('alpha'),
      initialStatus: 'running',
    });
    const betaRun = orch.runs.createRun({
      title: 'Beta Secret Run',
      projectId: toContractProjectId('beta'),
      initialStatus: 'running',
    });
    const betaTask = orch.runs.createTask({
      runId: betaRun.id,
      projectId: toContractProjectId('beta'),
      title: 'Beta Private Task',
      description: 'Sensitive beta work',
    });
    const betaMail = orch.mailbox.send({
      recipientAgentId: 'agent_owner',
      senderKind: 'agent',
      senderId: toPersistentAgentId(betaSession.id),
      runId: betaRun.id,
      taskId: betaTask.id,
      kind: 'approval_needed',
      payload: { summary: 'Beta secret approval request' },
    }).message;
    const betaReview = orch.reviews.createReview({
      projectId: toContractProjectId('beta'),
      taskId: betaTask.id,
      reviewerAgentId: toPersistentAgentId(betaSession.id),
      targetRef: 'commit:beta999',
    });
    const betaFinding = orch.reviews.fileFinding({
      reviewId: betaReview.id,
      severity: 'blocking_defect',
      criterionRef: 'BETA-1',
      summary: 'Beta secret blocking defect',
      evidence: 'Beta evidence',
    });
    orch.decisions.recordDecision({
      projectId: toContractProjectId('beta'),
      scope: 'project',
      targetIds: [toContractProjectId('beta')],
      revisionRef: 'commit:beta999',
      decisionText: 'Beta confidential decision',
      authority: 'human_owner',
      caller: { kind: 'human_owner', actorId: 'owner', ownerCredential: h.approval },
    });

    // Lock the Voice UI session to Alpha Project via real HTTP PUT /api/voice/calls/:id/context.
    const ctxRes = await call(h.t.app, 'PUT', `/api/voice/calls/${h.callId}/context`, { selectedProjectId: 'alpha' }, {
      origin: LOCAL_ORIGIN,
      'x-agentic-os-approval': h.approval,
      'x-agentic-os-voice-page': VOICE_PAGE,
    });
    expect(ctxRes.status).toBe(200);
    const alphaEnv: ActionEnv = {
      ctx: h.ctx,
      ui: { selectedProjectId: 'alpha' },
      navigate: async () => ({ ok: true }),
      callUsage: () => ({}),
    };

    // 1. Reads scoped to Alpha MUST NOT leak ANY Beta run, agent, mailbox item, blocking finding, or decision.
    const statusAlpha = await ACTION_BY_NAME.get('swarm_status')!.run(alphaEnv, {} as never);
    const statusAlphaJson = JSON.stringify(statusAlpha);
    expect(statusAlphaJson).toContain(alphaRun.id);
    expect(statusAlphaJson).toContain('Builder');
    expect(statusAlphaJson).not.toContain(betaRun.id);
    expect(statusAlphaJson).not.toContain('Beta Secret Run');
    expect(statusAlphaJson).not.toContain('Beta Worker');
    expect(statusAlphaJson).not.toContain(betaMail.id);
    expect(statusAlphaJson).not.toContain(betaFinding.id);
    expect(statusAlphaJson).not.toContain('Beta confidential decision');

    const needsAlpha = JSON.stringify(await ACTION_BY_NAME.get('get_needs_you')!.run(alphaEnv, {} as never));
    expect(needsAlpha).not.toContain(betaMail.id);
    expect(needsAlpha).not.toContain(betaFinding.id);
    expect(needsAlpha).not.toContain('Beta secret');

    const overviewAlpha = JSON.stringify(await ACTION_BY_NAME.get('get_overview')!.run(alphaEnv, {} as never));
    expect(overviewAlpha).not.toContain(betaRun.id);
    expect(overviewAlpha).not.toContain('Beta Secret Run');
    expect(overviewAlpha).not.toContain(betaFinding.id);

    // Direct cross-project reads (naming Beta project or Beta run ID or Beta run title) MUST be refused without leaking details.
    for (const badRead of [
      { project: 'Beta Project' },
      { run: betaRun.id },
      { run: 'Beta Secret Run' },
    ]) {
      const r = await ACTION_BY_NAME.get('swarm_status')!.run(alphaEnv, badRead as never);
      expect('status' in r && r.status).toBe('refused');
      expect(JSON.stringify(r)).not.toContain('Beta Secret Run');
    }

    // 2. Creating a run in Beta or with Beta's coordinator while in Alpha MUST be refused on production HTTP path.
    await h.delegate('Try cross-project run creation', {
      calls: [
        { name: 'swarm_create_run', args: { value: JSON.stringify({ title: 'Cross Proj Run', project: 'Beta Project' }) } },
        { name: 'swarm_create_run', args: { value: JSON.stringify({ title: 'Cross Coord Run', coordinator: 'Beta Worker' }) } },
      ],
    });
    await waitFor(() => h.snapCall().activity.filter((a) => a.outcome === 'refused').length >= 2);
    expect((await h.pollCall()).pending).toHaveLength(0);
    expect(orch.runs.listRecentRuns(20).some((r) => r.title.startsWith('Cross '))).toBe(false);

    // 3. Dispatching to Beta's run OR assigning Beta's agent to Alpha's run MUST be refused on production HTTP path.
    await h.delegate('Try cross-project task dispatches', {
      calls: [
        { name: 'swarm_dispatch_task', args: { value: JSON.stringify({ run: betaRun.id, title: 'Hijack Beta Run', agent: 'Builder' }) } },
        { name: 'swarm_dispatch_task', args: { value: JSON.stringify({ run: alphaRun.id, title: 'Hijack Beta Agent', agent: 'Beta Worker' }) } },
      ],
    });
    await waitFor(() => h.snapCall().activity.filter((a) => a.outcome === 'refused').length >= 4);
    expect((await h.pollCall()).pending).toHaveLength(0);
    expect(orch.runs.listTasks(alphaRun.id)).toHaveLength(0);
    expect(orch.runs.listTasks(betaRun.id)).toHaveLength(1); // only original betaTask
    expect(h.claudeRuntime.received).toHaveLength(0);
    expect(h.codexRuntime.received).toHaveLength(0);

    // 4. Deciding on Beta project, waiving Beta's finding, answering Beta's mail, or targeting Beta's run MUST be refused.
    await h.delegate('Try cross-project decisions', {
      calls: [
        { name: 'swarm_decide', args: { value: JSON.stringify({ project: 'Beta Project', decision: 'Cross project' }) } },
        { name: 'swarm_decide', args: { value: JSON.stringify({ project: 'Alpha Project', revisionRef: 'commit:beta999', decision: 'Waive beta finding', waiveFindings: [betaFinding.id] }) } },
        { name: 'swarm_decide', args: { value: JSON.stringify({ project: 'Alpha Project', decision: 'Ack beta mail', ackMailIds: [betaMail.id] }) } },
        { name: 'swarm_decide', args: { value: JSON.stringify({ project: 'Alpha Project', scope: 'workstream', targets: [betaRun.id], decision: 'Target beta run' }) } },
      ],
    });
    await waitFor(() => h.snapCall().activity.filter((a) => a.outcome === 'refused').length >= 8);
    expect((await h.pollCall()).pending).toHaveLength(0);
    expect(orch.reviews.getFinding(betaFinding.id)?.status).toBe('open');
    expect(orch.mailbox.getMessage(betaMail.id)?.status).toBe('pending');
    expect(orch.decisions.listDecisions({ projectId: toContractProjectId('alpha') })).toHaveLength(0);
    expect(orch.decisions.listDecisions({ projectId: toContractProjectId('beta') })).toHaveLength(1);
  }, 20_000);

  it('keeps Voice-to-Swarm off by default in v2, where the Swarm engine is on, and the engine switch never turns it on (2026-12-10)', () => {
    const v2Default = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' });
    expect(v2Default.orchestrationV2).toBe(true);
    expect(v2Default.voiceSwarm).toBe(false);
    expect(v2Default.providerV3).toBe(true);
    expect(v2Default.worktreePool).toBe(true);
    expect(v2Default.worktreePoolUse).toBe(false);

    const v2OptIn = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_ORCHESTRATION: 'on' });
    expect(v2OptIn.orchestrationV2).toBe(true);
    expect(v2OptIn.voiceSwarm).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_VOICE_SWARM: 'on' }).voiceSwarm).toBe(true);
  });
});
