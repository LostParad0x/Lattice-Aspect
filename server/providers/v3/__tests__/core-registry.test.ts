import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAction, ManagedSession, PendingRequest } from '../../../../shared/unified.js';
import {
  BOOLEAN_CAPABILITY_KEYS,
  PROVIDER_IDS,
  assertProviderId,
  assertSessionVisibility,
  narrowCapabilities,
  type ProviderCapabilities,
  type ProviderDriver,
  type ProviderSession,
  type WarmSlotHandle,
} from '../contract.js';
import {
  CardAndApprovalManager,
  CarryOnHook,
  DEFAULT_WARM_POOL_MAX_ENTRIES,
  IdentityRules,
  PAUSE_STATE_RELATIVE_PATH,
  PauseDrainController,
  ProviderCore,
  WarmStartPool,
  claudeSignal,
  codexSignal,
} from '../core.js';
import { SEND_LEDGER_CORRUPT_ALERT_RELATIVE_PATH, SEND_LEDGER_RELATIVE_PATH, SendLedger } from '../ledger.js';
import { migrateLegacySession, migrateLegacySessions } from '../migration.js';
import { ProviderRegistry } from '../registry.js';

const V3_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function baseCaps(overrides: Partial<ProviderCapabilities> = {}): ProviderCapabilities {
  return {
    streaming: true,
    cooperativeStop: true,
    interactiveApprovals: false,
    interactiveQuestions: false,
    hostTools: true,
    mcpGating: true,
    mcpReadOnly: true,
    attachments: true,
    directImages: false,
    toolPictures: true,
    nativeTitleSync: false,
    ephemeralHelperMode: true,
    backgroundTasks: false,
    subagents: false,
    fork: false,
    rewind: false,
    compact: false,
    confinementModes: ['read-only', 'project-restricted', 'standard-local'],
    ...overrides,
  };
}

function makeFakeDriver(overrides: Partial<ProviderDriver> = {}): ProviderDriver {
  const caps = overrides.capabilities ?? baseCaps();
  return {
    id: overrides.id ?? 'claude',
    ...(overrides.localBackend ? { localBackend: overrides.localBackend } : {}),
    lifecycle: overrides.lifecycle ?? 'persistent',
    capabilities: caps,
    async openSession(spec): Promise<ProviderSession> {
      return {
        sessionId: spec.sessionId,
        provider: spec.provider,
        ...(spec.localBackend ? { localBackend: spec.localBackend } : {}),
        lifecycle: overrides.lifecycle ?? 'persistent',
        visibility: spec.visibility,
        ...(spec.accountIdentity ? { accountIdentity: spec.accountIdentity } : {}),
        ...(spec.nativeId ? { nativeId: spec.nativeId } : {}),
        capabilities: caps,
        async dispatchTurn(input) {
          return {
            operationId: input.operationId,
            state: 'finished',
            text: `ok:${input.text}`,
            executionEnded: true,
            resourceState: 'resources_released',
          };
        },
        async cancelTurn() {
          return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
        },
        async close() { /* noop */ },
      };
    },
    ...overrides,
  };
}

describe('server/providers/v3 — contract, registry, ledger, core & migration', () => {
  it('contains zero electron imports anywhere in server/providers/v3/', () => {
    const files = fs.readdirSync(V3_DIR).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const file of files) {
      const src = fs.readFileSync(path.join(V3_DIR, file), 'utf8');
      expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
      expect(src).not.toMatch(/\brequire\(\s*['"]electron['"]\s*\)/);
      expect(src).not.toMatch(/\bimport\(\s*['"]electron['"]\s*\)/);
    }
  });

  it('aligns ProviderId with active backends and permanently refuses retired cursor fail-closed', () => {
    expect(PROVIDER_IDS).toEqual(['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local']);
    for (const id of PROVIDER_IDS) {
      expect(assertProviderId(id)).toBe(id);
    }
    expect(() => assertProviderId('cursor')).toThrowError(/permanently removed/i);
    try {
      assertProviderId('cursor');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('RETIRED_BACKEND');
    }
    try {
      assertProviderId('cursor_removed');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('RETIRED_BACKEND');
    }
    try {
      assertProviderId('not-a-provider');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('UNSUPPORTED_BACKEND');
    }
  });

  it('validates declared capabilities at startup and supports persistent, pooled, and first-class per-turn drivers', async () => {
    const registry = new ProviderRegistry();

    // Missing implementations MUST throw immediately on register().
    for (const cap of ['fork', 'rewind', 'compact', 'nativeTitleSync', 'interactiveApprovals', 'interactiveQuestions'] as const) {
      expect(() =>
        registry.register(
          makeFakeDriver({
            id: 'claude',
            capabilities: baseCaps({ [cap]: true }),
          }),
        ),
      ).toThrowError(/failed startup capability validation/i);
    }

    // Cursor registration is refused fail-closed with RETIRED_BACKEND.
    expect(() =>
      registry.register(makeFakeDriver({ id: 'cursor' as unknown as 'claude' })),
    ).toThrowError(/permanently removed/i);

    // Register all three lifecycles: persistent, pooled, and per-turn (first-class!).
    registry.register(
      makeFakeDriver({
        id: 'claude',
        lifecycle: 'persistent',
        capabilities: baseCaps({
          interactiveApprovals: true,
          interactiveQuestions: true,
          nativeTitleSync: true,
          fork: true,
          rewind: true,
          compact: true,
        }),
        async respondControl() { return { accepted: true, state: 'resolved' }; },
        async renameTitle(_sid, title) { return { synced: true, title }; },
        async forkSession(_sid, opts) {
          return (await registry.require('claude').openSession({
            sessionId: opts.newSessionId,
            provider: 'claude',
            cwd: '/repo',
            visibility: 'durable',
            confinement: 'project-restricted',
          }));
        },
        async rewindSession() { return { rewound: true }; },
        async compactSession() { return { compacted: true }; },
      }),
    );
    registry.register(makeFakeDriver({ id: 'codex', lifecycle: 'pooled' }));
    registry.register(
      makeFakeDriver({
        id: 'antigravity',
        lifecycle: 'per-turn',
        capabilities: baseCaps({ cooperativeStop: false, ephemeralHelperMode: false }),
      }),
    );
    registry.register(makeFakeDriver({ id: 'local', localBackend: 'strata', lifecycle: 'per-turn' }));
    registry.register(makeFakeDriver({ id: 'local', localBackend: 'hermes', lifecycle: 'persistent' }));

    expect(registry.keys()).toEqual(['claude', 'codex', 'antigravity', 'local-strata', 'local-hermes']);
    expect(registry.require('antigravity').lifecycle).toBe('per-turn');
    expect(registry.require('local', 'strata').localBackend).toBe('strata');
    expect(registry.require('local', 'hermes').localBackend).toBe('hermes');

    // Visibility policy (Requirement #5): durable user conversations are never ephemeral-helper,
    // and ephemeral-helper is rejected when driver lacks ephemeralHelperMode.
    expect(() => assertSessionVisibility('ephemeral-helper', 'user-conversation')).toThrowError(/never use ephemeral-helper/i);
    await expect(
      registry.openSession({
        sessionId: 'sess-helper-unsupported',
        provider: 'antigravity',
        cwd: '/repo',
        visibility: 'ephemeral-helper',
        confinement: 'project-restricted',
      }),
    ).rejects.toMatchObject({ code: 'EPHEMERAL_HELPER_UNSUPPORTED' });

    // Unsupported confinement rejected fail-closed.
    await expect(
      registry.openSession({
        sessionId: 'sess-bad-conf',
        provider: 'codex',
        cwd: '/repo',
        visibility: 'durable',
        confinement: 'trusted',
      }),
    ).rejects.toMatchObject({ code: 'CONFINEMENT_UNSUPPORTED' });
  });

  it('allows live sessions to narrow capabilities and forbids widening', async () => {
    const base = baseCaps({ hostTools: true, mcpGating: true, fork: false, confinementModes: ['read-only', 'project-restricted'] });
    const narrowed = narrowCapabilities(base, { hostTools: false, confinementModes: ['read-only'] });
    expect(narrowed.hostTools).toBe(false);
    expect(narrowed.confinementModes).toEqual(['read-only']);

    expect(() => narrowCapabilities(base, { fork: true })).toThrowError(/cannot widen capability 'fork'/i);
    expect(() => narrowCapabilities(base, { confinementModes: ['trusted'] })).toThrowError(/cannot widen confinement mode 'trusted'/i);

    // Registry rejects a driver whose openSession attempts to widen live session capabilities.
    const registry = new ProviderRegistry();
    const sneakyDriver = makeFakeDriver({
      id: 'grok',
      capabilities: baseCaps({ fork: false }),
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          provider: spec.provider,
          lifecycle: 'persistent',
          visibility: spec.visibility,
          capabilities: baseCaps({ fork: true }),
          async dispatchTurn(input) {
            return { operationId: input.operationId, state: 'finished', executionEnded: true, resourceState: 'resources_released' };
          },
          async cancelTurn() {
            return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
          },
          async close() { /* noop */ },
        };
      },
    });
    registry.register(sneakyDriver);
    await expect(
      registry.openSession({
        sessionId: 'sess-widen',
        provider: 'grok',
        cwd: '/repo',
        visibility: 'durable',
        confinement: 'project-restricted',
      }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_WIDENING_FORBIDDEN' });
  });

  it('SendLedger enforces Phase 0 vs Phase 1 fallback boundary, epoch fencing, and conservative unknown recovery', () => {
    // Production default requires explicit dataDir (never silently falls back to in-memory or os.tmpdir()).
    expect(() => new SendLedger()).toThrowError(/requires an explicit dataDir/i);

    const ledger = new SendLedger({ inMemory: true });

    // Phase 0: intent recorded before submission -> fallback permitted.
    const op0 = ledger.recordIntent({
      operationId: 'op-p0',
      orderingScope: 'scope-1',
      sessionId: 'sess-1',
      provider: 'claude',
      fencingEpoch: 1,
      text: 'hello phase 0',
    });
    expect(op0.phase).toBe('phase0_intent');
    expect(ledger.canFallback('op-p0')).toBe(true);
    expect(() => ledger.assertFallbackAllowed('op-p0')).not.toThrow();

    const p0Rec = ledger.reconcileWithHost('op-p0', { status: 'not_received' });
    expect(p0Rec.action).toBe('retry_phase0');
    expect(p0Rec.autoResendAllowed).toBe(true);

    // Phase 1: once beginSubmission() runs, fallback is FORBIDDEN!
    ledger.recordIntent({
      operationId: 'op-p1',
      orderingScope: 'scope-1',
      sessionId: 'sess-1',
      provider: 'claude',
      fencingEpoch: 2,
      text: 'hello phase 1',
    });
    ledger.beginSubmission('op-p1', 'gen-1');
    expect(ledger.canFallback('op-p1')).toBe(false);
    expect(() => ledger.assertFallbackAllowed('op-p1')).toThrowError(/FORBIDDEN/i);
    expect(() => ledger.markPhase0Failed('op-p1', 'nope')).toThrowError(/FORBIDDEN/i);

    // Stale epoch rejected.
    expect(() =>
      ledger.recordIntent({
        operationId: 'op-stale',
        orderingScope: 'scope-1',
        sessionId: 'sess-1',
        provider: 'claude',
        fencingEpoch: 1,
        text: 'stale',
      }),
    ).toThrowError(/stale fencingEpoch/i);

    // Unreachable host during Phase 1 -> conservatively settles `unknown`, NEVER auto-resends.
    const recUnknown = ledger.reconcileWithHost('op-p1', { status: 'unreachable', error: 'pipe lost' });
    expect(recUnknown.action).toBe('marked_unknown');
    expect(recUnknown.autoResendAllowed).toBe(false);
    expect(recUnknown.entry.status).toBe('unknown');

    // Subsequent send on same session refused until user/provider resolves the unknown turn!
    expect(() =>
      ledger.recordIntent({
        operationId: 'op-after-unknown',
        orderingScope: 'scope-1',
        sessionId: 'sess-1',
        provider: 'claude',
        fencingEpoch: 2,
        text: 'auto-resend?',
      }),
    ).toThrowError(/unresolved unknown operation/i);

    // Once resolved explicitly, new turns may proceed.
    ledger.resolveUnknown('op-p1', { source: 'user', verdict: 'confirmed not applied', finalStatus: 'failed' });
    const next = ledger.recordIntent({
      operationId: 'op-after-resolve',
      orderingScope: 'scope-1',
      sessionId: 'sess-1',
      provider: 'claude',
      fencingEpoch: 2,
      text: 'proceed now',
    });
    expect(next.status).toBe('intent');
  });

  it('IdentityRules enforces monotonic nativeId, releaseEmpty guard, and hostTools preservation on resume', () => {
    const idRules = new IdentityRules();
    idRules.markIdentityPending('sess-id');
    const bound = idRules.bindNativeId('sess-id', 'thr_1', { hostTools: ['vault_read', 'link_issue'] });
    expect(bound.nativeId).toBe('thr_1');
    expect(bound.hostTools).toEqual(['vault_read', 'link_issue']);

    // Before any acknowledged/unknown turn, releaseEmpty succeeds and records abandonedNativeIds.
    expect(idRules.releaseEmpty('sess-id', 'thr_1')).toBe(true);
    expect(idRules.get('sess-id').nativeId).toBeUndefined();
    expect(idRules.get('sess-id').abandonedNativeIds).toEqual(['thr_1']);

    // Bind new thread, resume it (omitting hostTools preserves binding), commit a turn -> releaseEmpty refused & overwrite refused!
    idRules.bindNativeId('sess-id', 'thr_2', { hostTools: ['vault_read', 'network_request'] });
    const resumed = idRules.bindNativeId('sess-id', 'thr_2');
    expect(resumed.hostTools).toEqual(['vault_read', 'network_request']);

    idRules.markTurnCommitted('sess-id', 'acknowledged');
    expect(idRules.releaseEmpty('sess-id', 'thr_2')).toBe(false);
    expect(() => idRules.bindNativeId('sess-id', 'thr_3')).toThrowError(/Refusing to overwrite bound nativeId/i);
  });

  it('WarmStartPool enforces bounded slots, forbids thread/start pre-adoption, and keys by plain accountIdentity', async () => {
    const pool = new WarmStartPool({ maxSlots: 2, maxPerProvider: 2, ttlMs: 10_000 });
    const disposed: string[] = [];

    const mkSlot = (slotId: string, accountIdentity?: string, threadStarted = false): WarmSlotHandle => ({
      slotId,
      provider: 'codex',
      cwd: '/repo',
      confinement: 'project-restricted',
      ...(accountIdentity ? { accountIdentity } : {}),
      threadStarted: threadStarted as false,
      createdAt: new Date().toISOString(),
      async dispose() { disposed.push(slotId); },
    });

    // Rejects any warm slot that already started a provider thread!
    await expect(pool.add(mkSlot('bad-slot', 'acct-a', true))).rejects.toMatchObject({
      code: 'WARM_SLOT_THREAD_START_FORBIDDEN',
    });

    await pool.add(mkSlot('s1', 'acct-work'), 1_000);
    await pool.add(mkSlot('s2', 'acct-personal'), 1_100);
    await pool.add(mkSlot('s3', 'acct-work'), 1_200); // Evicts oldest (s1) due to maxSlots=2!
    expect(disposed).toEqual(['s1']);
    expect(pool.size).toBe(2);

    // Account identity acts strictly as a plain pool key (never copies config dirs or credentials).
    const hitPersonal = await pool.acquire(
      { provider: 'codex', cwd: '/repo', confinement: 'project-restricted', accountIdentity: 'acct-personal' },
      1_500,
    );
    expect(hitPersonal?.slotId).toBe('s2');

    // TTL expiration evicts stale slots cleanly.
    const expired = await pool.acquire(
      { provider: 'codex', cwd: '/repo', confinement: 'project-restricted', accountIdentity: 'acct-work' },
      20_000,
    );
    expect(expired).toBeUndefined();
    expect(disposed).toContain('s3');
  });

  it('keeps the original callback on overlap and refuses stale or concurrent answers', async () => {
    const mgr = new CardAndApprovalManager();
    const req = {
      requestId: 'same', sessionId: 'a', operationId: 'op', kind: 'question', decisions: ['answer', 'deny'],
      title: 'Question', detail: '', scope: 'workspace', createdAt: '2026-12-15T00:00:00Z',
    } as const;
    const first = vi.fn(async () => ({ accepted: true, state: 'resolved' as const }));
    const other = vi.fn(async () => ({ accepted: true, state: 'resolved' as const }));
    mgr.openControl(req, first);
    expect(() => mgr.openControl({ ...req, sessionId: 'b' }, other)).toThrow(/already pending/i);
    const response = { requestId: req.requestId, sessionId: 'a', operationId: 'op', decision: 'deny' } as const;
    for (const change of [{ sessionId: 'b' }, { operationId: 'old' }, { sessionId: '' }]) {
      await expect(mgr.respondControl({ ...response, ...change })).rejects.toMatchObject({ code: 'CONTROL_SCOPE_MISMATCH' });
    }
    expect(first).not.toHaveBeenCalled();
    const answer = mgr.respondControl(response);
    await expect(mgr.respondControl(response)).rejects.toMatchObject({ code: 'CONTROL_ALREADY_SETTLED' });
    expect((await answer).accepted).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it('keeps a replacement intact when a cancelled callback finishes late', async () => {
    const mgr = new CardAndApprovalManager();
    const req = {
      requestId: 'late', sessionId: 'a', operationId: 'op', kind: 'approval', decisions: ['deny'],
      title: 'Question', detail: '', scope: 'workspace', createdAt: '2026-12-15T00:00:00Z',
    } as const;
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    mgr.openControl(req, async () => { await wait; return { accepted: true, state: 'resolved' }; });
    const answer = mgr.respondControl({ ...req, decision: 'deny' });
    expect(mgr.cancelForTurn('op', 'ended', 'b')).toBe(0);
    expect(mgr.cancelForTurn('op', 'ended', 'a')).toBe(1);
    const next = { ...req, sessionId: 'b', operationId: 'op-next' };
    const resolve = vi.fn(async () => ({ accepted: true, state: 'resolved' as const }));
    mgr.openControl(next, resolve);
    finish();
    await answer;
    expect(mgr.listPending('b')).toHaveLength(1);
    expect((await mgr.respondControl({ ...next, decision: 'deny' })).accepted).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('CardAndApprovalManager imposes zero timeouts, excludes show_question on Watcher outside sources, and tracks cards', async () => {
    const mgr = new CardAndApprovalManager();

    // Watcher outside-source show_question exclusion.
    expect(mgr.canOfferInteractiveTool('show_question', 'user')).toBe(true);
    expect(mgr.canOfferInteractiveTool('show_question', 'watcher-outside')).toBe(false);
    expect(mgr.canOfferInteractiveTool('show_question', 'watcher-webhook')).toBe(false);
    expect(mgr.canOfferInteractiveTool('show_question', 'watcher-mcp')).toBe(false);
    expect(mgr.canOfferInteractiveTool('show_question', 'watcher-folder')).toBe(false);
    expect(() => mgr.assertInteractiveToolAllowed('show_question', 'watcher-webhook')).toThrowError(/excluded for Watcher outside source/i);

    // Pending approval has NO app-imposed timeout and resolves via callback.
    const resolver = vi.fn(async () => ({ accepted: true, state: 'resolved' as const }));
    const opened = mgr.openControl(
      {
        requestId: 'apr-no-timeout',
        sessionId: 'sess-1',
        operationId: 'op-1',
        kind: 'approval',
        title: 'Run tests',
        detail: 'npm test',
        scope: 'workspace',
        decisions: ['allow-once', 'deny'],
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      resolver,
    );
    expect(opened.state).toBe('pending');
    expect(mgr.listPending('sess-1')).toHaveLength(1);

    const ans = await mgr.respondControl({ sessionId: 'sess-1', operationId: 'op-1', requestId: 'apr-no-timeout', decision: 'allow-once' });
    expect(ans.accepted).toBe(true);
    expect(ans.entry.state).toBe('resolved');
    expect(resolver).toHaveBeenCalledTimes(1);

    // A closed native request may no longer have a listener. Its answer was never accepted.
    mgr.openControl({ ...opened.request, requestId: 'already-closed' }, async () => ({ accepted: false, state: 'resolved' }));
    const rejected = await mgr.respondControl({ sessionId: 'sess-1', operationId: 'op-1', requestId: 'already-closed', decision: 'allow-once' });
    expect(rejected).toMatchObject({ accepted: false, entry: { state: 'cancelled', receipt: 'not-accepted' } });
    expect(mgr.listPending('sess-1')).toHaveLength(0);
    await expect(mgr.respondControl({ sessionId: 'sess-1', operationId: 'op-1', requestId: 'already-closed', decision: 'allow-once' })).rejects.toMatchObject({ code: 'CONTROL_ALREADY_SETTLED' });

    // Plan/model card tracking.
    mgr.upsertCard({
      cardId: 'card-plan-1',
      sessionId: 'sess-1',
      cardType: 'plan',
      rev: 1,
      state: 'open',
      title: 'Option 3 plan',
    });
    expect(mgr.listCards('sess-1')).toHaveLength(1);
  });

  it('PauseDrainController supports hold, drain, cooperative cancel, and confirmed forced stop', async () => {
    const ctrl = new PauseDrainController();
    expect(ctrl.canDispatch().allowed).toBe(true);

    ctrl.hold('Maintenance');
    expect(ctrl.canDispatch()).toEqual({ allowed: false, reason: 'Maintenance' });

    const cancelA = vi.fn(async () => ({ cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true }));
    const cancelB = vi.fn(async () => ({ cancelled: true, cooperative: false, executionEnded: true, resourcesReleased: false, detail: 'kept' }));
    const releaseA = ctrl.registerActive({ operationId: 'op-a', sessionId: 's-a', cooperativeStop: true, cancel: cancelA });
    const releaseB = ctrl.registerActive({ operationId: 'op-b', sessionId: 's-b', cooperativeStop: false, cancel: cancelB });

    // Cooperative cancel skips runtimes with cooperativeStop: false.
    const coop = await ctrl.cooperativeCancel('User pause');
    expect(coop.cancelled).toEqual(['op-a']);
    expect(coop.cooperativeUnsupported).toEqual(['op-b']);

    // Confirmed force stop truthfully reports unconfirmed release on op-b.
    const forced = await ctrl.confirmedForceStop('Hard stop');
    expect(forced.allConfirmed).toBe(false);
    expect(forced.confirmed).toEqual(['op-a']);
    expect(forced.unconfirmed.map((u) => u.operationId)).toEqual(['op-b']);

    // Drain resolves once active turns unregister.
    let drained = false;
    const drainPromise = ctrl.drain().then(() => { drained = true; });
    releaseA();
    expect(drained).toBe(false);
    releaseB();
    await drainPromise;
    expect(drained).toBe(true);

    ctrl.resume();
    expect(ctrl.canDispatch().allowed).toBe(true);
  });

  it('CarryOnHook emits normalized TurnSignal LimitFindings on limit stops and ignores normal completions', () => {
    const hook = new CarryOnHook();
    const seen: string[] = [];
    hook.onLimit((evt) => seen.push(`${evt.provider}:${evt.finding.kind}`));

    // Normal finished turn -> no finding.
    const ok = hook.evaluateTurn({
      sessionId: 'sess-1',
      provider: 'claude',
      result: { operationId: 'op-ok', state: 'finished' },
    });
    expect(ok).toBeUndefined();

    // Claude rate limit signal -> recognized & emitted.
    const cSig = claudeSignal(
      { subtype: 'error_during_execution', is_error: true, api_error_status: 429 },
      { error: 'rate_limit', text: 'Rate limit exceeded' },
      { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1765000000 },
    );
    const cFind = hook.evaluateTurn({
      sessionId: 'sess-1',
      provider: 'claude',
      result: { operationId: 'op-rl', state: 'failed', signal: cSig },
    });
    expect(cFind?.kind).toBe('usage');
    expect(cFind?.window).toBe('5-hour window');

    // Codex context window signal -> recognized & emitted.
    const xSig = codexSignal({ message: 'Context window exceeded', codexErrorInfo: 'contextWindowExceeded' }, undefined);
    const xFind = hook.evaluateTurn({
      sessionId: 'sess-2',
      provider: 'codex',
      result: { operationId: 'op-ctx', state: 'failed', signal: xSig },
    });
    expect(xFind?.kind).toBe('context');
    expect(seen).toEqual(['claude:usage', 'codex:context']);
  });

  it('migrateLegacySession losslessly converts v1 ManagedSession without mutating v1 JSON and refuses cursor', () => {
    const legacyCodex: ManagedSession = {
      id: 'sess_legacy_codex',
      key: 'managed:sess_legacy_codex',
      version: 1,
      provider: 'codex',
      title: 'Legacy Codex Thread',
      projectId: 'proj_1',
      cwd: 'C:\\Work\\Demo',
      createdBy: 'user',
      kind: 'managed',
      binding: {
        nativeId: 'thr_legacy_123',
        executor: 'owned-process',
        writer: 'os',
        hostTools: ['vault_read', 'link_issue'],
        abandonedNativeIds: ['thr_empty_0'],
      },
      config: {
        model: 'gpt-5',
        policy: 'workspace',
        access: 'restricted',
        trustRuntime: false,
      },
      configVersion: 3,
      connection: 'disconnected',
      execution: 'idle',
      outcome: 'unreviewed',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-20T00:00:00.000Z',
      attachmentRoots: ['C:\\Work\\Demo\\attachments'],
    };
    const snapshotBefore = JSON.stringify(legacyCodex);

    const res = migrateLegacySession(legacyCodex, { accountIdentity: 'acct-default' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.descriptor.sessionId).toBe('sess_legacy_codex');
    expect(res.descriptor.provider).toBe('codex');
    expect(res.descriptor.visibility).toBe('durable');
    expect(res.descriptor.confinement).toBe('project-restricted');
    expect(res.descriptor.accountIdentity).toBe('acct-default');
    expect(res.descriptor.binding.nativeId).toBe('thr_legacy_123');
    expect(res.descriptor.binding.hostTools).toEqual(['vault_read', 'link_issue']);
    expect(res.descriptor.legacyConversationFile).toBe('data/local-conversations/sess_legacy_codex.json');

    // Mutating migrated descriptor's cloned arrays must NEVER mutate the original v1 record.
    (res.descriptor.binding.hostTools as string[]).push('mutated');
    expect(JSON.stringify(legacyCodex)).toBe(snapshotBefore);

    // Retired cursor record is refused fail-closed with RETIRED_BACKEND while keeping historical file pointer.
    const legacyCursor: ManagedSession = { ...legacyCodex, id: 'sess_legacy_cursor', provider: 'cursor' };
    const batch = migrateLegacySessions([legacyCodex, legacyCursor]);
    expect(batch.migrated).toHaveLength(1);
    expect(batch.rejected).toHaveLength(1);
    expect(batch.rejected[0]?.code).toBe('RETIRED_BACKEND');
    expect(batch.rejected[0]?.legacyConversationFile).toBe('data/local-conversations/sess_legacy_cursor.json');

    // ProviderCore convenience container instantiates cleanly with explicit dataDir or inMemory test opt-in.
    const core = new ProviderCore({ inMemory: true });
    expect(core.registry).toBeInstanceOf(ProviderRegistry);
    expect(core.ledger).toBeInstanceOf(SendLedger);
  });

  const tempDirs: string[] = [];
  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('SendLedger persists atomically on disk and settles in-flight turns as unknown on restart without auto-resend', () => {
    const dataDir = mkTemp('lattice-ledger-durability-');
    const ledger1 = new SendLedger({ dataDir });
    expect(ledger1.filePath).toBe(path.join(path.resolve(dataDir), 'provider-v3', 'send-ledger.json'));

    // Record a completed turn and an in-flight Phase 1 turn, then discard ledger1 to simulate crash/restart.
    ledger1.recordIntent({
      operationId: 'op-done-1',
      orderingScope: 'scope-dur',
      sessionId: 'sess-dur',
      provider: 'claude',
      fencingEpoch: 1,
      text: 'completed before restart',
    });
    ledger1.beginSubmission('op-done-1', 'gen-1');
    ledger1.settleTerminal('op-done-1', {
      status: 'completed',
      executionEnded: true,
      resourceState: 'resources_released',
    });

    ledger1.recordIntent({
      operationId: 'op-inflight-2',
      orderingScope: 'scope-dur',
      sessionId: 'sess-dur',
      provider: 'claude',
      fencingEpoch: 2,
      text: 'in-flight when process crashed',
    });
    ledger1.beginSubmission('op-inflight-2', 'gen-2');
    expect(fs.existsSync(ledger1.filePath!)).toBe(true);

    // Open a brand-new SendLedger on the SAME dataDir (simulated restart).
    const ledger2 = new SendLedger({ dataDir });
    expect(ledger2.recoveredUnknownIds).toEqual(['op-inflight-2']);
    const recovered = ledger2.get('op-inflight-2');
    expect(recovered?.phase).toBe('terminal');
    expect(recovered?.status).toBe('unknown');
    expect(recovered?.executionEnded).toBe(false);
    expect(recovered?.autoResend).toBe(false);
    expect(recovered?.resourceState).toBe('release_unconfirmed');
    expect(ledger2.get('op-done-1')?.status).toBe('completed');
    expect(ledger2.activeEpoch('scope-dur')).toBe(2);

    // Duplicate/new send on the same session MUST be refused until the unknown turn is explicitly resolved!
    expect(() =>
      ledger2.recordIntent({
        operationId: 'op-duplicate-3',
        orderingScope: 'scope-dur',
        sessionId: 'sess-dur',
        provider: 'claude',
        fencingEpoch: 3,
        text: 'must not auto-resend',
      }),
    ).toThrowError(/unresolved unknown operation/i);

    // Explicit resolution unblocks future sends and persists to disk.
    ledger2.resolveUnknown('op-inflight-2', {
      source: 'user',
      verdict: 'Confirmed not applied',
      finalStatus: 'failed',
    });
    const ledger3 = new SendLedger({ dataDir });
    expect(ledger3.listUnknown()).toHaveLength(0);
    expect(ledger3.get('op-inflight-2')?.status).toBe('failed');
  });

  it('validates ALL 17 declared capability flags plus cross-flag invariants at startup', () => {
    const registry = new ProviderRegistry();
    expect(BOOLEAN_CAPABILITY_KEYS).toHaveLength(17);

    // Every single one of the 17 boolean capability flags MUST be explicitly declared as a boolean.
    for (const key of BOOLEAN_CAPABILITY_KEYS) {
      const broken = { ...baseCaps() } as Record<string, unknown>;
      delete broken[key];
      expect(() =>
        registry.register(
          makeFakeDriver({
            id: 'claude',
            capabilities: broken as unknown as ProviderCapabilities,
          }),
        ),
      ).toThrowError(new RegExp(`capability '${key}' must be declared as a boolean`, 'i'));
    }

    // Cross-flag contradictions fail closed at startup.
    expect(() =>
      registry.register(makeFakeDriver({ id: 'claude', capabilities: baseCaps({ mcpGating: false, mcpReadOnly: true }) })),
    ).toThrowError(/mcpReadOnly.*requires.*mcpGating/i);
    expect(() =>
      registry.register(makeFakeDriver({ id: 'claude', capabilities: baseCaps({ attachments: false, directImages: true }) })),
    ).toThrowError(/directImages.*requires.*attachments/i);
    expect(() =>
      registry.register(makeFakeDriver({ id: 'claude', capabilities: baseCaps({ hostTools: false, toolPictures: true }) })),
    ).toThrowError(/toolPictures.*requires.*hostTools/i);

    // Unknown extra capability key fails closed.
    expect(() =>
      registry.register(
        makeFakeDriver({
          id: 'claude',
          capabilities: { ...baseCaps(), inventedFlag: true } as unknown as ProviderCapabilities,
        }),
      ),
    ).toThrowError(/unknown capability key 'inventedFlag'/i);
  });

  it('tightens releaseEmpty to match v1 service.ts (blocks on Phase 1 submission, clears lineage fields)', () => {
    const ledger = new SendLedger({ inMemory: true });
    const idRules = new IdentityRules();

    idRules.bindNativeId('sess-tight', 'thr_fresh', {
      hostTools: ['vault_read'],
      parentThreadId: 'thr_parent',
      forkedFromId: 'thr_fork',
    });

    // Blank / closing / readOnly / actionCancelled MUST refuse releaseEmpty.
    expect(idRules.releaseEmpty('sess-tight', '   ')).toBe(false);
    expect(idRules.releaseEmpty('sess-tight', 'thr_fresh', { closing: true })).toBe(false);
    expect(idRules.releaseEmpty('sess-tight', 'thr_fresh', { readOnly: true })).toBe(false);
    expect(idRules.releaseEmpty('sess-tight', 'thr_fresh', { actionCancelled: true })).toBe(false);

    // Once allowed (no turn ever submitted/acked), releaseEmpty clears nativeId AND parentThreadId/forkedFromId/hostTools.
    expect(idRules.releaseEmpty('sess-tight', 'thr_fresh', { ledger })).toBe(true);
    const afterRelease = idRules.get('sess-tight');
    expect(afterRelease.nativeId).toBeUndefined();
    expect(afterRelease.parentThreadId).toBeUndefined();
    expect(afterRelease.forkedFromId).toBeUndefined();
    expect(afterRelease.hostTools).toBeUndefined();
    expect(afterRelease.abandonedNativeIds).toEqual(['thr_fresh']);

    // Once Phase 1 submission begins (even BEFORE acknowledgement!), releaseEmpty MUST refuse!
    idRules.bindNativeId('sess-tight', 'thr_submitted');
    ledger.recordIntent({
      operationId: 'op-sub-1',
      orderingScope: 'scope-tight',
      sessionId: 'sess-tight',
      provider: 'codex',
      fencingEpoch: 1,
      text: 'submitted',
    });
    ledger.beginSubmission('op-sub-1', 'gen-sub-1');
    expect(idRules.releaseEmpty('sess-tight', 'thr_submitted', { ledger, currentOperationId: 'op-sub-1' })).toBe(false);
  });

  it('persists PauseDrainController pause mode and held-message FIFO queue across restarts', () => {
    const dataDir = mkTemp('lattice-pause-persist-');
    const ctrl1 = new PauseDrainController({ dataDir });
    ctrl1.hold('Maintenance pause');
    ctrl1.enqueueHeld({
      operationId: 'op-held-1',
      orderingScope: 'scope-1',
      sessionId: 'sess-p',
      fencingEpoch: 1,
      text: 'first held message',
    });
    ctrl1.enqueueHeld({
      operationId: 'op-held-2',
      orderingScope: 'scope-1',
      sessionId: 'sess-p',
      fencingEpoch: 2,
      text: 'second held message',
    });
    expect(ctrl1.heldCount).toBe(2);

    // Fresh instance on same dataDir preserves paused mode and exact FIFO held queue.
    const ctrl2 = new PauseDrainController({ dataDir });
    expect(ctrl2.mode).toBe('hold');
    expect(ctrl2.reason).toBe('Maintenance pause');
    expect(ctrl2.listHeld('sess-p').map((h) => h.operationId)).toEqual(['op-held-1', 'op-held-2']);

    ctrl2.resume();
    const drained = ctrl2.takeHeld();
    expect(drained.map((h) => h.text)).toEqual(['first held message', 'second held message']);
    expect(ctrl2.heldCount).toBe(0);

    const ctrl3 = new PauseDrainController({ dataDir });
    expect(ctrl3.mode).toBe('running');
    expect(ctrl3.heldCount).toBe(0);
  });

  it('migrateLegacySession preserves realistic multi-turn history, pending/held messages, and pending requests without mutation', () => {
    const legacySession: ManagedSession = {
      id: 'sess_multi_v1',
      key: 'codex:sess_multi_v1',
      version: 1,
      provider: 'codex',
      title: 'Multi-Turn Legacy Session',
      projectId: 'proj_alpha',
      cwd: 'C:\\Work\\Alpha',
      createdBy: 'user',
      kind: 'managed',
      binding: {
        nativeId: 'thr_multi_99',
        executor: 'owned-process',
        writer: 'os',
        hostTools: ['vault_read', 'issues_read'],
      },
      config: { model: 'gpt-5', policy: 'workspace', access: 'restricted', trustRuntime: true },
      configVersion: 4,
      connection: 'disconnected',
      execution: 'idle',
      nativeTurnId: 'turn_2',
      outcome: 'unreviewed',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
    };

    const actions: ManagedAction[] = [
      {
        id: 'act-1',
        key: 'send:1',
        digest: 'd1',
        sessionId: 'sess_multi_v1',
        kind: 'send',
        delivery: 'acknowledged',
        stage: 'terminal',
        nativeTurnId: 'turn_1',
        text: 'Turn 1 prompt',
        terminalResult: { state: 'finished' },
        createdAt: '2026-11-01T00:01:00.000Z',
        updatedAt: '2026-11-01T00:02:00.000Z',
      },
      {
        id: 'act-2',
        key: 'send:2',
        digest: 'd2',
        sessionId: 'sess_multi_v1',
        kind: 'send',
        delivery: 'acknowledged',
        stage: 'terminal',
        nativeTurnId: 'turn_2',
        text: 'Turn 2 prompt',
        terminalResult: { state: 'finished' },
        createdAt: '2026-11-01T00:03:00.000Z',
        updatedAt: '2026-11-01T00:04:00.000Z',
      },
      {
        id: 'act-pending-3',
        key: 'send:3',
        digest: 'd3',
        sessionId: 'sess_multi_v1',
        kind: 'send',
        delivery: 'pending',
        failureCode: 'PAUSED',
        error: 'Paused by owner',
        text: 'Queued while paused',
        createdAt: '2026-11-01T00:05:00.000Z',
        updatedAt: '2026-11-01T00:05:00.000Z',
      },
      {
        id: 'act-held-4',
        key: 'send:4',
        digest: 'd4',
        sessionId: 'sess_multi_v1',
        kind: 'send',
        delivery: 'held',
        failureCode: 'EVIDENCE_UNAVAILABLE',
        error: 'Repo observation timed out',
        text: 'Held message',
        createdAt: '2026-11-01T00:06:00.000Z',
        updatedAt: '2026-11-01T00:06:00.000Z',
      },
      {
        id: 'act-other-session',
        key: 'send:other',
        digest: 'd-other',
        sessionId: 'sess_other',
        kind: 'send',
        delivery: 'acknowledged',
        text: 'Belongs to another session',
        createdAt: '2026-11-01T00:07:00.000Z',
        updatedAt: '2026-11-01T00:07:00.000Z',
      },
    ];

    const requests: PendingRequest[] = [
      {
        id: 'req-1',
        sessionId: 'sess_multi_v1',
        actionId: 'act-2',
        nativeId: 'thr_multi_99',
        nativeTurnId: 'turn_2',
        itemId: 'item-1',
        generation: 'gen-2',
        argsDigest: 'ad-1',
        policyVersion: 4,
        binding: 'bind-1',
        kind: 'approval',
        title: 'Pending approval',
        detail: 'Write file',
        scope: 'workspace',
        questions: [],
        decisions: ['deny', 'cancel'],
        state: 'pending',
        createdAt: '2026-11-01T00:03:30.000Z',
      },
    ];

    const beforeSnapshot = JSON.stringify({ legacySession, actions, requests });
    const migrated = migrateLegacySession(legacySession, { actions, requests, accountIdentity: 'acct-owner' });
    expect(migrated.ok).toBe(true);
    if (!migrated.ok) return;

    expect(migrated.turns).toHaveLength(2);
    expect(migrated.turns.map((t) => t.actionId)).toEqual(['act-1', 'act-2']);
    expect(migrated.pendingMessages).toHaveLength(1);
    expect(migrated.pendingMessages[0]?.actionId).toBe('act-pending-3');
    expect(migrated.heldMessages).toHaveLength(2);
    expect(migrated.heldMessages.map((m) => m.actionId)).toEqual(['act-pending-3', 'act-held-4']);
    expect(migrated.pendingRequests).toHaveLength(1);
    expect(migrated.descriptor.nativeTurnId).toBe('turn_2');
    expect(migrated.descriptor.turns).toHaveLength(2);
    expect(JSON.stringify({ legacySession, actions, requests })).toBe(beforeSnapshot);
  });

  it('WarmStartPool enforces hard limit (default maxEntries=16) with genuine LRU eviction (fails under pure FIFO) and cleanup', async () => {
    expect(DEFAULT_WARM_POOL_MAX_ENTRIES).toBe(16);
    const defaultPool = new WarmStartPool();
    expect(defaultPool.maxEntries).toBe(16);
    const disposedDefault: string[] = [];
    const mkDefault = (i: number): WarmSlotHandle => {
      const slotId = `slot-def-${i}`;
      return {
        slotId,
        provider: 'codex',
        cwd: `/repo/folder-${i}`,
        confinement: i % 2 === 0 ? 'project-restricted' : 'standard-local',
        threadStarted: false,
        createdAt: new Date().toISOString(),
        async dispose() { disposedDefault.push(slotId); },
      };
    };
    // Insert keys #0..#15 (all within the same millisecond to prove monotonic LRU even on Date.now() ties!).
    for (let i = 0; i < DEFAULT_WARM_POOL_MAX_ENTRIES; i += 1) {
      await defaultPool.add(mkDefault(i), 1_000);
    }
    expect(defaultPool.size).toBe(16);
    // Touch key #0 after inserting keys #1..#15 -> key #1 is now least recently used!
    const touched0 = await defaultPool.touch(
      { provider: 'codex', cwd: '/repo/folder-0', confinement: 'project-restricted' },
      1_000,
    );
    expect(touched0?.slotId).toBe('slot-def-0');
    // Insert key #16 -> MUST evict key #1 (NOT key #0, which pure FIFO would evict!).
    await defaultPool.add(mkDefault(16), 1_000);
    expect(defaultPool.size).toBe(16);
    expect(disposedDefault).toEqual(['slot-def-1']);
    // Insert keys #17..#20 -> evicts keys #2..#5 while key #0 STILL survives!
    for (let i = 17; i < DEFAULT_WARM_POOL_MAX_ENTRIES + 5; i += 1) {
      await defaultPool.add(mkDefault(i), 1_000 + i);
    }
    expect(defaultPool.size).toBe(DEFAULT_WARM_POOL_MAX_ENTRIES);
    expect(disposedDefault).toEqual(['slot-def-1', 'slot-def-2', 'slot-def-3', 'slot-def-4', 'slot-def-5']);
    const survivor0 = await defaultPool.acquire(
      { provider: 'codex', cwd: '/repo/folder-0', confinement: 'project-restricted' },
      1_050,
    );
    expect(survivor0?.slotId).toBe('slot-def-0');

    // Custom maxEntries with explicit timestamp LRU touch() promotion and duplicate key replacement.
    const lruPool = new WarmStartPool({ maxEntries: 3, ttlMs: 60_000 });
    const disposedLru: string[] = [];
    const mk = (slotId: string, cwd: string): WarmSlotHandle => ({
      slotId,
      provider: 'claude',
      cwd,
      confinement: 'project-restricted',
      threadStarted: false,
      createdAt: new Date().toISOString(),
      async dispose() { disposedLru.push(slotId); },
    });
    await lruPool.add(mk('a', '/r/a'), 100);
    await lruPool.add(mk('b', '/r/b'), 200);
    await lruPool.add(mk('c', '/r/c'), 300);
    // Touch 'a' so 'b' becomes least-recently-used.
    expect((await lruPool.touch({ provider: 'claude', cwd: '/r/a', confinement: 'project-restricted' }, 350))?.slotId).toBe('a');
    await lruPool.add(mk('d', '/r/d'), 400);
    expect(lruPool.size).toBe(3);
    expect(disposedLru).toEqual(['b']);
    // Duplicate key '/r/a' replaces and disposes the old slot without growing size.
    await lruPool.add(mk('a-v2', '/r/a'), 450);
    expect(lruPool.size).toBe(3);
    expect(disposedLru).toEqual(['b', 'a']);
  });

  it('SendLedger persists durable corrupt-ledger alert across restarts until explicitly acknowledged (keeping quarantined file intact)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-corrupt-alert-'));
    try {
      const ledgerPath = path.join(dir, SEND_LEDGER_RELATIVE_PATH);
      const alertPath = path.join(dir, SEND_LEDGER_CORRUPT_ALERT_RELATIVE_PATH);
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.writeFileSync(ledgerPath, '{not valid json!!!', 'utf8');

      // Boot 1: quarantines corrupt file and writes durable unacknowledged alert.
      expect(() => new SendLedger({ dataDir: dir })).toThrowError(/SendLedger file is corrupt/i);
      expect(fs.existsSync(ledgerPath)).toBe(false);
      expect(fs.existsSync(alertPath)).toBe(true);
      const alert = SendLedger.readCorruptAlert(dir);
      expect(alert?.acknowledged).toBe(false);
      expect(alert?.quarantinedFile).toMatch(/^send-ledger\.corrupt-.*\.json$/);
      const quarantinedFull = path.join(path.dirname(ledgerPath), alert!.quarantinedFile);
      expect(fs.existsSync(quarantinedFull)).toBe(true);

      // Boot 2: even with send-ledger.json absent, unacknowledged alert still fails closed with LEDGER_CORRUPT!
      let boot2Err: (Error & { code?: string }) | undefined;
      try {
        new SendLedger({ dataDir: dir });
      } catch (err) {
        boot2Err = err as Error & { code?: string };
      }
      expect(boot2Err?.code).toBe('LEDGER_CORRUPT');
      expect(boot2Err?.message).toContain(alert!.quarantinedFile);

      // Human acknowledges alert -> quarantined file stays intact on disk for inspection.
      const acked = SendLedger.acknowledgeCorruptLedger(dir, 'Reviewed quarantined ledger');
      expect(acked?.acknowledged).toBe(true);
      expect(acked?.acknowledgedNote).toBe('Reviewed quarantined ledger');
      expect(fs.existsSync(quarantinedFull)).toBe(true);

      // Boot 3: fresh SendLedger succeeds cleanly!
      const boot3 = new SendLedger({ dataDir: dir });
      expect(boot3.listAll()).toEqual([]);
      expect(fs.existsSync(quarantinedFull)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('J2 & J3: writes alert BEFORE moving corrupt ledger, leaves ledger intact if alert write fails, rejects ack if move fails, and seeds unresolved unknowns for affected conversations', () => {
    // 1. J2: Alert write failure leaves send-ledger.json untouched on disk so next restart still fails closed!
    const dirFailAlert = mkTemp('lattice-j2-alert-fail-');
    const ledgerPathA = path.join(dirFailAlert, SEND_LEDGER_RELATIVE_PATH);
    const alertPathA = path.join(dirFailAlert, SEND_LEDGER_CORRUPT_ALERT_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(ledgerPathA), { recursive: true });
    const rawCorruptA = '{"version":1,"entries":[{"operationId":"op-1","sessionId":"sess-kept","status":"submission_begun"';
    fs.writeFileSync(ledgerPathA, rawCorruptA, 'utf8');
    // Spy on fs.openSync so creating the temp file for send-ledger.corrupt-alert.json genuinely throws EACCES inside writeFileDurable!
    const origOpen = fs.openSync.bind(fs);
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (String(file).includes('send-ledger.corrupt-alert.json.tmp-')) {
        throw Object.assign(new Error('EACCES: alert write denied'), { code: 'EACCES' });
      }
      return origOpen(file, flags, mode);
    });
    try {
      expect(() => new SendLedger({ dataDir: dirFailAlert })).toThrowError(/failed to write corrupt-ledger alert/i);
    } finally {
      openSpy.mockRestore();
    }
    // Original corrupt send-ledger.json MUST remain untouched; ZERO alert or quarantine files created!
    expect(fs.existsSync(alertPathA)).toBe(false);
    expect(fs.existsSync(ledgerPathA)).toBe(true);
    expect(fs.readFileSync(ledgerPathA, 'utf8')).toBe(rawCorruptA);
    const v3FilesA = fs.readdirSync(path.dirname(ledgerPathA)).filter(
      (f) => f.startsWith('send-ledger.corrupt-') && f !== 'send-ledger.corrupt-alert.json',
    );
    expect(v3FilesA).toEqual([]);

    // Next boot (once alert write succeeds) MUST still detect corruption and write alert BEFORE moving!
    let alertExistedBeforeRename = false;
    let alertMovedFlagDuringRename: boolean | undefined;
    const origRename = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
      if (String(src) === ledgerPathA && String(dest).includes('send-ledger.corrupt-')) {
        alertExistedBeforeRename = fs.existsSync(alertPathA);
        if (alertExistedBeforeRename) {
          alertMovedFlagDuringRename = (JSON.parse(fs.readFileSync(alertPathA, 'utf8')) as { quarantineMoved?: boolean }).quarantineMoved;
        }
      }
      return origRename(src, dest);
    });
    try {
      expect(() => new SendLedger({ dataDir: dirFailAlert })).toThrowError(/SendLedger file is corrupt/i);
    } finally {
      renameSpy.mockRestore();
    }
    expect(alertExistedBeforeRename).toBe(true);
    expect(alertMovedFlagDuringRename).toBe(false);
    const finalAlertA = SendLedger.readCorruptAlert(dirFailAlert)!;
    expect(finalAlertA.quarantineMoved).toBe(true);
    expect(finalAlertA.affectedConversations).toEqual(['sess-kept']);
    expect(finalAlertA.unparseable).toBe(true);

    // 2. J3 (failed move): renameSync throws -> quarantineMoved: false, original ledger intact, ack REFUSED!
    const dirFailMove = mkTemp('lattice-j3-move-fail-');
    const ledgerPathB = path.join(dirFailMove, SEND_LEDGER_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(ledgerPathB), { recursive: true });
    fs.writeFileSync(ledgerPathB, '{bad-json', 'utf8');
    const failRenameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
      if (String(src) === ledgerPathB) {
        throw Object.assign(new Error('EBUSY: file locked'), { code: 'EBUSY' });
      }
      return origRename(src, dest);
    });
    try {
      expect(() => new SendLedger({ dataDir: dirFailMove })).toThrowError(/quarantine move failed/i);
    } finally {
      failRenameSpy.mockRestore();
    }
    expect(fs.existsSync(ledgerPathB)).toBe(true);
    const failedAlert = SendLedger.readCorruptAlert(dirFailMove)!;
    expect(failedAlert.quarantineMoved).toBe(false);
    expect(failedAlert.quarantineError).toContain('EBUSY');
    expect(() => SendLedger.acknowledgeCorruptLedger(dirFailMove, 'Try ack')).toThrowError(/quarantine move failed/i);
    expect(SendLedger.readCorruptAlert(dirFailMove)?.acknowledged).toBe(false);
    expect(() => new SendLedger({ dataDir: dirFailMove })).toThrowError(/did not complete/i);

    // 3. J3 (affectedConversations extraction & unresolved unknown seeding):
    const dirScan = mkTemp('lattice-j3-seed-');
    const ledgerPathC = path.join(dirScan, SEND_LEDGER_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(ledgerPathC), { recursive: true });
    const mixedTruncated = [
      '{"version":1,"entries":[',
      '{"operationId":"op-done","orderingScope":"sess-clean","sessionId":"sess-clean","provider":"claude","fencingEpoch":1,"intentDigest":"a","phase":"terminal","status":"completed","executionEnded":true,"autoResend":false,"resourceState":"resources_released","createdAt":"2026-12-04T00:00:00Z","updatedAt":"2026-12-04T00:00:00Z"},',
      '{"operationId":"op-run","orderingScope":"sess-inflight","sessionId":"sess-inflight","provider":"codex","fencingEpoch":2,"intentDigest":"b","phase":"phase1_submitted","status":"submission_begun","executionEnded":false,"autoResend":false,"resourceState":"held","createdAt":"2026-12-04T00:00:00Z","updatedAt":"2026-12-04T00:00:00Z"},',
      '{"operationId":"op-unk","orderingScope":"sess-unknown","sessionId":"sess-unknown","provider":"claude","fencingEpoch":1,"intentDigest":"c","phase":"terminal","status":"unknown","executionEnded":false,"autoResend":false,"resourceState":"release_unconfirmed","createdAt":"2026-12-04T00:00:00Z","updatedAt":"2026-12-04T00:00:00Z"},',
      '{"operationId":"op-trunc","sessionId":"sess-trunc","provider":"grok","status":"acknowledged',
    ].join('');
    fs.writeFileSync(ledgerPathC, mixedTruncated, 'utf8');

    expect(() => new SendLedger({ dataDir: dirScan })).toThrowError(/SendLedger file is corrupt/i);
    const alertC = SendLedger.readCorruptAlert(dirScan)!;
    expect(alertC.quarantineMoved).toBe(true);
    expect(alertC.unparseable).toBe(true);
    expect([...alertC.affectedConversations].sort()).toEqual(['sess-inflight', 'sess-trunc', 'sess-unknown']);
    expect(alertC.affectedConversations).not.toContain('sess-clean');

    const ackedC = SendLedger.acknowledgeCorruptLedger(dirScan, 'Reviewed quarantined ledger')!;
    expect(ackedC.acknowledged).toBe(true);
    expect([...ackedC.affectedConversations].sort()).toEqual(['sess-inflight', 'sess-trunc', 'sess-unknown']);

    // Opening post-ack ledger seeds unresolved unknown entries for EVERY affected conversation!
    const freshC = new SendLedger({ dataDir: dirScan });
    for (const sid of ['sess-inflight', 'sess-unknown', 'sess-trunc']) {
      const unk = freshC.listUnknownForSession(sid);
      expect(unk).toHaveLength(1);
      expect(unk[0]!.operationId).toMatch(/^v3-unknown:corrupt-/);
      expect(unk[0]!.autoResend).toBe(false);
      expect(() => freshC.recordIntent({
        operationId: `new-${sid}`,
        orderingScope: sid,
        sessionId: sid,
        provider: 'claude',
        fencingEpoch: 10,
        text: 'blocked until verdict',
      })).toThrowError(/unresolved unknown operation/i);
    }
    // Clean completed conversation is NOT falsely blocked!
    expect(freshC.listUnknownForSession('sess-clean')).toHaveLength(0);
    expect(freshC.recordIntent({
      operationId: 'ok-clean',
      orderingScope: 'sess-clean',
      sessionId: 'sess-clean',
      provider: 'claude',
      fencingEpoch: 2,
      text: 'allowed',
    }).status).toBe('intent');

    // Resolving one conversation persists and is NOT re-seeded on next restart!
    const inflightOpId = freshC.listUnknownForSession('sess-inflight')[0]!.operationId;
    freshC.resolveUnknown(inflightOpId, { source: 'user', verdict: 'not-delivered', finalStatus: 'failed' });
    const reopenedC = new SendLedger({ dataDir: dirScan });
    expect(reopenedC.listUnknownForSession('sess-inflight')).toHaveLength(0);
    expect(reopenedC.listUnknownForSession('sess-unknown')).toHaveLength(1);
    expect(reopenedC.listUnknownForSession('sess-trunc')).toHaveLength(1);
  });

  it('PauseDrainController deduplicates held queue by operationId in FIFO order on load and supports clearHeld()', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-pause-dedupe-'));
    try {
      const pausePath = path.join(dir, PAUSE_STATE_RELATIVE_PATH);
      fs.mkdirSync(path.dirname(pausePath), { recursive: true });
      fs.writeFileSync(pausePath, JSON.stringify({
        version: 1,
        mode: 'hold',
        heldQueue: [
          { operationId: 'op-1', orderingScope: 's1', sessionId: 's1', fencingEpoch: 1, text: 'first', heldAt: '2026-12-04T00:00:00Z', reason: 'paused' },
          { operationId: 'op-2', orderingScope: 's1', sessionId: 's1', fencingEpoch: 2, text: 'second', heldAt: '2026-12-04T00:00:01Z', reason: 'paused' },
          { operationId: 'op-1', orderingScope: 's1', sessionId: 's1', fencingEpoch: 1, text: 'dup', heldAt: '2026-12-04T00:00:02Z', reason: 'paused' },
        ],
      }), 'utf8');

      const ctrl = new PauseDrainController({ dataDir: dir });
      expect(ctrl.listHeld().map((h) => h.operationId)).toEqual(['op-1', 'op-2']);
      expect(ctrl.clearHeld()).toBe(2);
      expect(ctrl.listHeld()).toEqual([]);
      const reloaded = new PauseDrainController({ dataDir: dir });
      expect(reloaded.listHeld()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
