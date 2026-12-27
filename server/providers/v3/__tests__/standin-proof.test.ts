import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp, createContext, type AppContext } from '../../../app.js';
import { pageCookieOf } from '../../../__tests__/helpers.js';
import { AGY_HELP } from '../../../__tests__/fixtures/cli-help.js';
import { startStandIn, STANDIN_MODEL, type StandIn } from '../../../__tests__/local-standin.js';
import { NEBULA_DENY, type AntigravityPaths } from '../../../agents/managed/antigravity-settings.js';
import type { ProviderV3StampedAction } from '../../../agents/managed/service.js';
import { loadConfig } from '../../../config.js';
import {
  PAUSE_STATE_RELATIVE_PATH,
  SEND_LEDGER_CORRUPT_ALERT_RELATIVE_PATH,
  SEND_LEDGER_RELATIVE_PATH,
  type OpenCodeKeptSiblingsHandoff,
} from '../index.js';

/**
 * Stand-in `agy` CLI modeled on v1 `server/__tests__/nebula-runtime.test.ts` (`--version`, `--help`,
 * `models`, `init`, stdin JSON user message, `step_update`, `result`), with an optional
 * `AOS_AGY_DELAY_OPEN_MS` hook during `--version` to test Fault 3 (stop while opening) deterministically.
 */
const AGY_STAND_IN_SCRIPT = `
const fs = require('fs'), path = require('path');
const root = process.env.AOS_FIXTURE_ROOT;
const args = process.argv.slice(2);
const log = (x) => fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(x) + '\\n');
if (args[0] === '--version') {
  const delayMs = Number(process.env.AOS_AGY_DELAY_OPEN_MS || '0');
  if (delayMs > 0) {
    fs.writeFileSync(path.join(root, 'opening.marker'), 'opening');
    setTimeout(() => { process.stdout.write('1.5.0\\n'); process.exit(0); }, delayMs);
    return;
  }
  process.stdout.write('1.5.0\\n');
  process.exit(0);
}
if (args[0] === '--help') {
  process.stderr.write(${JSON.stringify(AGY_HELP)} + '\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write('Fetching available models...\\ngemini-fixture-high\\tGemini Fixture (high, xhigh)\\n');
  process.exit(0);
}
log({ args, cwd: process.cwd() });
const resumed = args.find((a) => a.startsWith('--conversation='));
const id = resumed ? resumed.slice(15) : 'c0ffee00-1111-4222-8333-444455556666';
const out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
out({
  event: 'init',
  conversation_id: id,
  init: {
    cwd: process.cwd(),
    tools: ['view_file', 'write_to_file', 'run_command'],
    permission_mode: args.includes('--dangerously-skip-permissions') ? 'always-proceed' : 'request-review',
  },
});
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  if (!input) return;
  log({ input });
  const m = JSON.parse(input.trim());
  const promptText = String(m?.message?.content?.[0]?.text ?? '');
  out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'ACTIVE', step_type: 'PLANNER_RESPONSE', text_delta: 'Stand-in reply: ' } });
  out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 1, state: 'DONE', step_type: 'PLANNER_RESPONSE', text_delta: 'len=' + promptText.length } });
  out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'Stand-in reply: len=' + promptText.length, usage: { input_tokens: 7, output_tokens: 5 } } });
});
`;

describe('Provider V3 Section 3 Stand-In CLI Proof (Antigravity Switch-ON, Vault Context Pack, Real Stand-In Faults & O3 Service Wiring)', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];
  let standin!: StandIn;

  beforeAll(async () => {
    standin = await startStandIn();
  });

  afterAll(async () => {
    await standin?.close();
  });

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function setupAgyFixture(root: string, extraEnv: Record<string, string> = {}) {
    const home = path.join(root, 'agy-home');
    const paths: AntigravityPaths = {
      settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      customization: path.join(home, '.gemini', 'config'),
    };
    fs.mkdirSync(path.dirname(paths.settings), { recursive: true });
    fs.mkdirSync(paths.customization, { recursive: true });
    fs.writeFileSync(
      paths.settings,
      JSON.stringify({ colorScheme: 'dark', permissions: { allow: ['command(git)'], deny: [...NEBULA_DENY] } }, null, 2),
      'utf8',
    );
    const script = path.join(root, 'agy-stand-in.cjs');
    fs.writeFileSync(script, AGY_STAND_IN_SCRIPT, 'utf8');
    const bin = { path: process.execPath, prefixArgs: [script], needsShell: false };
    const env: NodeJS.ProcessEnv = { ...process.env, AOS_FIXTURE_ROOT: root, ...extraEnv };
    const readCalls = () =>
      fs.existsSync(path.join(root, 'calls.jsonl'))
        ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
        : [];
    return { script, bin, paths, env, readCalls };
  }

  function bootApp(
    root: string,
    dataDir: string,
    extraConfig: Parameters<typeof loadConfig>[0] = {},
    ctxOpts: Parameters<typeof createContext>[1] = {},
  ): AppContext {
    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: extraConfig.vaultPath ?? path.join(root, 'missing-vault'),
      roots: [root],
      attachments: { root: path.join(root, 'attachments'), ...(extraConfig.attachments ?? {}) },
      local: { strataUrl: standin.url, keyEnv: 'AOS_TEST_NO_KEY', ...(extraConfig.local ?? {}) },
      providers: { allowManagedSessions: true, ...extraConfig.providers },
      ...extraConfig,
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: true },
      ...ctxOpts,
    });
    void ctx.rooms.stop();
    cleanups.push(async () => {
      await ctx.agents.managed?.shutdown().catch(() => undefined);
      await ctx.nativeHosts?.stop().catch(() => undefined);
    });
    return ctx;
  }

  afterEach(async () => {
    standin.queue.length = 0;
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('Antigravity Switch-ON proof: routes multi-turn antigravity through ManagedSessions -> ProviderV3Facade -> real agy stand-in CLI, delivers vault context pack, transitions status, and writes audit log', async () => {
    const root = mkTemp('lattice-standin-agy-');
    const dataDir = path.join(root, 'data');
    const vaultDir = path.join(root, 'vault');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'Notes'), { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'Notes', 'vision-fact.md'), '# Shared Vision\nUnique marker: VAULT_PACK_MARKER_ANTIGRAVITY_731.\n', 'utf8');

    const agy = setupAgyFixture(root);

    // Respect an outer LATTICE_V3_ROUTE_AUDIT_LOG when set (e.g., Switch-ON audit run); otherwise use a temp file and clean it up.
    const outerAuditLog = process.env.LATTICE_V3_ROUTE_AUDIT_LOG?.trim();
    const localTempAudit = outerAuditLog ? undefined : path.join(root, 'v3-audit.jsonl');
    const auditFile = outerAuditLog || localTempAudit!;
    if (localTempAudit) process.env.LATTICE_V3_ROUTE_AUDIT_LOG = localTempAudit;

    try {
      const ctx = bootApp(
        root,
        dataDir,
        { vaultPath: vaultDir },
        {
          nativeHostsOptions: {
            defaultV3DriversOptions: {
              antigravity: { bin: agy.bin, resolveBin: () => agy.bin },
              antigravityPerTurn: { bin: agy.bin, paths: agy.paths, env: agy.env },
            },
          },
        },
      );
      vi.spyOn(ctx.providers, 'resolve').mockImplementation((p) => (p === 'antigravity' ? agy.bin : undefined));
      await ctx.nativeHosts!.start();
      // Truthful status BEFORE any turn runs: ready-v3-facade (NOT live-v3-facade).
      expect(ctx.nativeHosts!.status().providerV3.routing).toBe('ready-v3-facade');

      const managed = ctx.agents.managed!;
      const facade = ctx.nativeHosts!.providerV3!;
      ctx.store.state.projects.push({ id: 'proj-agy', name: 'AgyStandIn', rootPath: workDir, archived: false } as never);

      const sess = managed.create({
        idempotencyKey: 'create-standin-agy',
        provider: 'antigravity',
        title: 'Antigravity Stand-In Proof',
        projectId: 'proj-agy',
        config: { model: 'gemini-fixture-high', policy: 'review', access: 'restricted', trustRuntime: true },
      });

      // Attach a vault context pack and verify the REAL agy stand-in CLI receives its text on stdin!
      managed.context(
        sess.id,
        [{ kind: 'file', root: 'vault', path: 'Notes/vision-fact.md', reason: 'Verify real stand-in receives context pack' }],
        'Read the vault marker carefully.',
      );

      const send1 = await managed.send(sess.id, { idempotencyKey: 'agy-turn-1', text: 'Turn 1 to antigravity stand-in' });
      await vi.waitFor(() => {
        expect(managed.snapshot(sess.id).session.execution).toBe('finished');
      }, { timeout: 25_000 });

      const snap1 = managed.snapshot(sess.id);
      const act1 = snap1.actions.find((a) => a.id === send1.id) as ProviderV3StampedAction | undefined;
      expect(act1?.handledBy).toBe('provider-v3');
      expect(snap1.session.binding.nativeId).toBe('c0ffee00-1111-4222-8333-444455556666');
      expect(facade.getRoutingStats().byProvider.antigravity?.turnsCompleted).toBeGreaterThanOrEqual(1);
      // Truthful status AFTER live V3 turn: live-v3-facade.
      expect(ctx.nativeHosts!.status().providerV3.routing).toBe('live-v3-facade');

      // Turn 2 resumes the bound conversation (--conversation=<nativeId>) through V3!
      const send2 = await managed.send(sess.id, { idempotencyKey: 'agy-turn-2', text: 'Turn 2 follow-up' });
      await vi.waitFor(() => {
        expect(managed.snapshot(sess.id).actions.find((a) => a.id === send2.id)?.terminalResult?.state).toBe('finished');
      }, { timeout: 25_000 });
      const act2 = managed.snapshot(sess.id).actions.find((a) => a.id === send2.id) as ProviderV3StampedAction | undefined;
      expect(act2?.handledBy).toBe('provider-v3');
      expect(facade.getRoutingStats().byProvider.antigravity?.turnsCompleted).toBeGreaterThanOrEqual(2);

      // Verify what the REAL agy stand-in process received on disk!
      const calls = agy.readCalls();
      const inputRecords = calls.filter((c) => typeof c.input === 'string').map((c) => String(c.input));
      expect(inputRecords.length).toBeGreaterThanOrEqual(2);
      expect(inputRecords[0]).toContain('VAULT_PACK_MARKER_ANTIGRAVITY_731');
      expect(inputRecords[0]).toContain('Turn 1 to antigravity stand-in');
      // D1: Turn 2 passes nothing for context — real agy stand-in must receive strictly the Turn 2 message alone!
      const parsedAgyT2 = JSON.parse(inputRecords[1]!.trim()) as { message?: { content?: Array<{ text?: string }> } };
      expect(parsedAgyT2.message?.content?.[0]?.text).toBe('Turn 2 follow-up');
      expect(inputRecords[1]).not.toContain('VAULT_PACK_MARKER_ANTIGRAVITY_731');
      const argRecords = calls.filter((c) => Array.isArray(c.args)).map((c) => c.args as string[]);
      expect(argRecords.length).toBeGreaterThanOrEqual(2);
      expect(argRecords[0]!.includes('--output-format=stream-json')).toBe(true);
      expect(argRecords[0]!.includes('--sandbox')).toBe(true);
      expect(argRecords[0]!.includes('--mode=plan')).toBe(true);
      expect(argRecords[1]!.includes('--conversation=c0ffee00-1111-4222-8333-444455556666')).toBe(true);

      // Verify mechanical LATTICE_V3_ROUTE_AUDIT_LOG recorded antigravity sendTurn with handledBy: 'provider-v3'!
      expect(fs.existsSync(auditFile)).toBe(true);
      const auditLines = fs
        .readFileSync(auditFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { provider: string; op: string; handledBy: string });
      expect(auditLines.some((e) => e.provider === 'antigravity' && e.op === 'sendTurn' && e.handledBy === 'provider-v3')).toBe(true);
    } finally {
      if (localTempAudit) {
        delete process.env.LATTICE_V3_ROUTE_AUDIT_LOG;
        try { fs.unlinkSync(localTempAudit); } catch { /* ignore */ }
      }
    }
  }, 45_000);

  it('Vault context pack proof (real loopback Local Strata stand-in): HTTP /v1/chat/completions receives initial Turn 1 and updated Turn 2 vault context packs', async () => {
    const root = mkTemp('lattice-standin-ctx-strata-');
    const dataDir = path.join(root, 'data');
    const vaultDir = path.join(root, 'vault');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'Notes'), { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'Notes', 'strata-t1.md'), '# Strata Pack 1\nMarker: VAULT_PACK_MARKER_STRATA_842.\n', 'utf8');
    fs.writeFileSync(path.join(vaultDir, 'Notes', 'strata-t2.md'), '# Strata Pack 2\nMarker: VAULT_PACK_MARKER_STRATA_953.\n', 'utf8');

    const ctx = bootApp(root, dataDir, { vaultPath: vaultDir });
    const managed = ctx.agents.managed!;
    ctx.store.state.projects.push({ id: 'proj-strata-ctx', name: 'StrataCtx', rootPath: workDir, archived: false } as never);

    const sess = managed.create({
      idempotencyKey: 'create-strata-ctx',
      provider: 'local',
      title: 'Strata Context Proof',
      projectId: 'proj-strata-ctx',
      config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true },
    });

    const beforeReqs = standin.requests.length;
    managed.context(sess.id, [{ kind: 'file', root: 'vault', path: 'Notes/strata-t1.md', reason: 'Turn 1 pack' }], 'Use Turn 1 marker');
    await managed.send(sess.id, { idempotencyKey: 'strata-ctx-t1', text: 'First turn check' });
    await vi.waitFor(() => {
      expect(managed.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 15_000 });

    const reqsAfterT1 = standin.requests.slice(beforeReqs).filter((r) => r.path === '/v1/chat/completions');
    expect(reqsAfterT1.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(reqsAfterT1[reqsAfterT1.length - 1]!.body)).toContain('VAULT_PACK_MARKER_STRATA_842');

    // Update vault context pack for Turn 2 and confirm the loopback HTTP server receives the updated pack!
    const beforeT2 = standin.requests.length;
    managed.context(sess.id, [{ kind: 'file', root: 'vault', path: 'Notes/strata-t2.md', reason: 'Turn 2 pack' }], 'Use Turn 2 marker');
    await managed.send(sess.id, { idempotencyKey: 'strata-ctx-t2', text: 'Second turn check' });
    await vi.waitFor(() => {
      expect(managed.snapshot(sess.id).actions.length).toBe(2);
      expect(managed.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 15_000 });

    const reqsAfterT2 = standin.requests.slice(beforeT2).filter((r) => r.path === '/v1/chat/completions');
    expect(reqsAfterT2.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(reqsAfterT2[reqsAfterT2.length - 1]!.body)).toContain('VAULT_PACK_MARKER_STRATA_953');
  }, 30_000);

  it('Fault 1 + Fault 5 + Fault 11 against real loopback Local Strata stand-in: warm start, truthful status transition, and restart fencing epoch seeding', async () => {
    const root = mkTemp('lattice-standin-f1-f5-f11-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    // Boot 1: warmUp + Turn 1 against real stand-in HTTP server.
    const ctx1 = bootApp(root, dataDir);
    await ctx1.nativeHosts!.start();
    expect(ctx1.nativeHosts!.status().providerV3.routing).toBe('ready-v3-facade');
    const managed1 = ctx1.agents.managed!;
    const facade1 = ctx1.nativeHosts!.providerV3!;
    ctx1.store.state.projects.push({ id: 'proj-f1511', name: 'F1511', rootPath: workDir, archived: false } as never);

    const sess = managed1.create({
      idempotencyKey: 'create-standin-f1511',
      provider: 'local',
      title: 'Warm + Restart + Status',
      projectId: 'proj-f1511',
      config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true },
    });

    // Fault 5: warmUp routes through V3 (never pre-builds v1 adapter), Turn 1 hits real loopback stand-in via V3.
    await managed1.warmUp(sess.id);
    expect(ctx1.nativeHosts!.status().providerV3.routing).toBe('ready-v3-facade');

    const beforeT1 = standin.requests.filter((r) => r.path === '/v1/chat/completions').length;
    const send1 = await managed1.send(sess.id, { idempotencyKey: 'f1511-t1', text: 'Warm turn 1' });
    await vi.waitFor(() => {
      expect(managed1.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 15_000 });
    expect((managed1.snapshot(sess.id).actions.find((a) => a.id === send1.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');
    expect(facade1.getRoutingStats().byProvider.local?.turnsCompleted).toBe(1);
    expect(standin.requests.filter((r) => r.path === '/v1/chat/completions').length).toBeGreaterThan(beforeT1);
    // Fault 11: transitions from ready-v3-facade -> live-v3-facade once a real stand-in turn executes.
    expect(ctx1.nativeHosts!.status().providerV3.routing).toBe('live-v3-facade');

    await managed1.shutdown();
    await ctx1.nativeHosts!.stop();

    // Boot 2 on the SAME dataDir: Fault 1 epoch seeded from on-disk ledger -> Turn 2 succeeds with epoch >= 2!
    const ctx2 = bootApp(root, dataDir);
    await ctx2.nativeHosts!.start();
    const managed2 = ctx2.agents.managed!;
    const facade2 = ctx2.nativeHosts!.providerV3!;
    expect(facade2.getHighestEpoch(sess.id)).toBe(1);
    expect(ctx2.nativeHosts!.status().providerV3.routing).toBe('ready-v3-facade');

    const beforeT2 = standin.requests.filter((r) => r.path === '/v1/chat/completions').length;
    const send2 = await managed2.send(sess.id, { idempotencyKey: 'f1511-t2', text: 'After restart turn 2' });
    await vi.waitFor(() => {
      expect(managed2.snapshot(sess.id).actions.find((a) => a.id === send2.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 15_000 });
    expect((managed2.snapshot(sess.id).actions.find((a) => a.id === send2.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');
    expect(facade2.core.ledger.get(send2.id)?.fencingEpoch).toBeGreaterThanOrEqual(2);
    expect(standin.requests.filter((r) => r.path === '/v1/chat/completions').length).toBeGreaterThan(beforeT2);
    expect(ctx2.nativeHosts!.status().providerV3.routing).toBe('live-v3-facade');
  }, 30_000);

  it('Fault 2 & Verdict zero-resend against real loopback Local Strata stand-in: BOTH "not-delivered" (did not run) AND "delivered" (it ran) trigger ZERO auto-resend, then manual send succeeds', async () => {
    for (const verdictCase of [
      { verdict: 'not-delivered' as const, expectedLedgerStatus: 'failed' as const },
      { verdict: 'delivered' as const, expectedLedgerStatus: 'completed' as const },
    ]) {
      const root = mkTemp(`lattice-standin-f2-${verdictCase.verdict}-`);
      const dataDir = path.join(root, 'data');
      const workDir = path.join(root, 'repo');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(workDir, { recursive: true });

      // Dedicated stand-in whose first response stalls mid-stream so Phase 1 is persisted on disk before crash.
      const slowServer = await startStandIn();
      cleanups.push(() => slowServer.close());
      slowServer.queue.push({ stall: 'Partial mid-flight output before crash...' });

      // Boot 1: start real HTTP turn, wait until Phase 1 is in send-ledger.json and server received request, then abruptly detach.
      const ctx1 = bootApp(root, dataDir, { local: { strataUrl: slowServer.url, keyEnv: 'AOS_TEST_NO_KEY' } });
      ctx1.store.state.projects.push({ id: 'proj-f2', name: 'F2Proj', rootPath: workDir, archived: false } as never);
      const managed1 = ctx1.agents.managed!;
      const sess = managed1.create({
        idempotencyKey: `create-f2-${verdictCase.verdict}`,
        provider: 'local',
        title: `Stand-In Unknown ${verdictCase.verdict}`,
        projectId: 'proj-f2',
        config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true },
      });
      const inflight = await managed1.send(sess.id, { idempotencyKey: `f2-inflight-${verdictCase.verdict}`, text: 'Mid-flight before crash' });

      const ledgerPath = path.join(dataDir, SEND_LEDGER_RELATIVE_PATH);
      await vi.waitFor(() => {
        expect(slowServer.requests.filter((r) => r.path === '/v1/chat/completions').length).toBeGreaterThanOrEqual(1);
        expect(fs.existsSync(ledgerPath)).toBe(true);
        const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as { entries: Array<{ operationId: string; status: string }> };
        expect(raw.entries.some((e) => e.operationId === inflight.id && ['submission_begun', 'acknowledged'].includes(e.status))).toBe(true);
      }, { timeout: 10_000 });

      // Abrupt crash without clean shutdown (do NOT call nativeHosts.stop() before Boot 2 so the in-flight entry stays unsettled on disk!).
      managed1.detachForQuit(false);

      // Switch to a clean fresh stand-in server for Boot 2 so request counts are exact.
      const boot2Server = await startStandIn();
      cleanups.push(() => boot2Server.close());

      const ctx2 = bootApp(root, dataDir, { local: { strataUrl: boot2Server.url, keyEnv: 'AOS_TEST_NO_KEY' } });
      const managed2 = ctx2.agents.managed!;
      const facade2 = ctx2.nativeHosts!.providerV3!;

      // Startup reconciled in-flight turn to unknown with ZERO automatic resend.
      expect(facade2.listUnresolvedUnknown(sess.id).some((u) => u.operationId === inflight.id)).toBe(true);
      expect(boot2Server.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(0);
      await expect(managed2.send(sess.id, { idempotencyKey: `blocked-${verdictCase.verdict}`, text: 'Must be blocked' })).rejects.toThrowError(/unresolved/i);
      expect(boot2Server.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(0);

      // Resolve custody (attest old crashed runtime exited) and record human verdict -> settled cleanly with ZERO automatic resend!
      const custody = managed2.custodyFor(sess.id).record;
      if (custody && !['released', 'attested'].includes(custody.state)) {
        managed2.attestCustody(sess.id, custody.actionId, custody.revision, 'Verified old process exited cleanly', true);
      }
      managed2.verdict(sess.id, inflight.id, verdictCase.verdict, `Owner verified ${verdictCase.verdict}`);
      expect(facade2.core.ledger.get(inflight.id)?.status).toBe(verdictCase.expectedLedgerStatus);
      expect(facade2.core.ledger.get(inflight.id)?.autoResend).toBe(false);
      expect(facade2.listUnresolvedUnknown(sess.id)).toHaveLength(0);
      expect(boot2Server.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(0);

      // Deliberate manual send now succeeds once against real loopback stand-in!
      const manual = await managed2.send(sess.id, { idempotencyKey: `manual-${verdictCase.verdict}`, text: 'Deliberate manual follow-up' });
      await vi.waitFor(() => {
        expect(managed2.snapshot(sess.id).actions.find((a) => a.id === manual.id)?.terminalResult?.state).toBe('finished');
      }, { timeout: 15_000 });
      expect((managed2.snapshot(sess.id).actions.find((a) => a.id === manual.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');
      expect(boot2Server.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(1);

      await managed2.shutdown();
      await ctx2.nativeHosts!.stop();
    }
  }, 45_000);

  it('Fault 3 against real grok stand-in CLI: stop() during Phase 0 openSession interrupts cleanly and stand-in NEVER receives a turn prompt', async () => {
    const root = mkTemp('lattice-standin-f3-grok-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    const grokHome = path.join(root, 'grok-home');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(grokHome, { recursive: true });

    // Real wrapper around v1 fake-grok.cjs that introduces a controlled 1000ms delay during `--version` inside AcpDriver.openSession!
    const fakeGrokPath = path.resolve(__dirname, '../../../__tests__/fixtures/fake-grok.cjs');
    const wrapperPath = path.join(root, 'grok-delay-open.cjs');
    fs.writeFileSync(
      wrapperPath,
      [
        'const fs = require("fs"), path = require("path");',
        'const args = process.argv.slice(2);',
        'if (args.includes("--version") || args[0] === "version") {',
        '  fs.writeFileSync(path.join(process.env.AOS_FIXTURE_ROOT, "opening.marker"), "opening");',
        `  setTimeout(() => { require(${JSON.stringify(fakeGrokPath)}); }, 1000);`,
        '} else {',
        `  require(${JSON.stringify(fakeGrokPath)});`,
        '}',
      ].join('\n'),
      'utf8',
    );
    const grokBin = { path: process.execPath, prefixArgs: [wrapperPath], needsShell: false };
    const grokEnv: NodeJS.ProcessEnv = { ...process.env, AOS_FIXTURE_ROOT: root };

    const ctx = bootApp(
      root,
      dataDir,
      {},
      {
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            grok: { bin: grokBin, resolveBin: () => grokBin, env: grokEnv, home: grokHome },
          },
        },
      },
    );
    vi.spyOn(ctx.providers, 'resolve').mockImplementation((p) => (p === 'grok' ? grokBin : undefined));
    ctx.store.state.projects.push({ id: 'proj-f3-grok', name: 'F3Grok', rootPath: workDir, archived: false } as never);
    const managed = ctx.agents.managed!;

    const sess = managed.create({
      idempotencyKey: 'create-f3-grok',
      provider: 'grok',
      title: 'Stop During Open Stand-In',
      projectId: 'proj-f3-grok',
      config: { model: 'grok-4.6', policy: 'review', access: 'standard', network: 'on', trustRuntime: true },
    });

    await managed.send(sess.id, { idempotencyKey: 'f3-grok-turn', text: 'Should never be submitted' });
    await vi.waitFor(() => {
      expect(fs.existsSync(path.join(root, 'opening.marker'))).toBe(true);
    }, { timeout: 10_000 });

    const stopRes = await managed.interrupt(sess.id, 'Stop', { cooperative: true });
    expect(stopRes.error).not.toBe('already-ended');
    expect(stopRes.error).toContain('cancelled-while-opening');

    await vi.waitFor(() => {
      expect(managed.snapshot(sess.id).session.execution).toBe('interrupted');
    }, { timeout: 15_000 });

    // Facade must NEVER have started or submitted any turn, and fake-grok.cjs never received a prompt!
    expect(ctx.nativeHosts!.providerV3!.getRoutingStats().turnsStarted).toBe(0);
    const callsPath = path.join(root, 'calls.jsonl');
    const calls = fs.existsSync(callsPath)
      ? fs.readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
      : [];
    expect(calls.some((c) => c.prompt !== undefined)).toBe(false);
  }, 30_000);

  it('Fault 4 & persistent corrupt-ledger alert against real loopback Local Strata stand-in: survives restart, refuses sends until acknowledged via HTTP route, then Boot 3 real stand-in turn succeeds', async () => {
    const root = mkTemp('lattice-standin-f4-corrupt-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    const ledgerFile = path.join(dataDir, SEND_LEDGER_RELATIVE_PATH);
    const alertFile = path.join(dataDir, SEND_LEDGER_CORRUPT_ALERT_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(ledgerFile, '{not-valid-json', 'utf8');

    // Boot 1: quarantines corrupt ledger + writes alert + refuses real stand-in send.
    const ctx1 = bootApp(root, dataDir);
    await ctx1.nativeHosts!.start();
    ctx1.store.state.projects.push({ id: 'proj-f4', name: 'F4Proj', rootPath: workDir, archived: false } as never);
    expect(ctx1.nativeHosts!.status().providerV3.routing).toBe('error');
    expect(fs.existsSync(alertFile)).toBe(true);
    const s1 = ctx1.agents.managed!.create({
      idempotencyKey: 'create-f4-standin',
      provider: 'local',
      title: 'Corrupt Stand-In',
      projectId: 'proj-f4',
      config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true },
    });
    await expect(ctx1.agents.managed!.send(s1.id, { idempotencyKey: 'f4-b1', text: 'Refused boot 1' })).rejects.toThrowError(/corrupt/i);
    await ctx1.agents.managed!.shutdown();
    await ctx1.nativeHosts!.stop();

    // Boot 2: fresh restart — alert STILL unacknowledged -> STILL refuses real stand-in send!
    const ctx2 = bootApp(root, dataDir);
    await ctx2.nativeHosts!.start();
    expect(ctx2.nativeHosts!.status().providerV3.routing).toBe('error');
    await expect(ctx2.agents.managed!.send(s1.id, { idempotencyKey: 'f4-b2', text: 'Refused boot 2' })).rejects.toThrowError(/corrupt/i);

    // Human acknowledges via HTTP route.
    const app2 = createApp(ctx2);
    const ackRes = await app2.request('http://127.0.0.1:4871/api/managed/provider-v3/ledger/acknowledge', {
      method: 'POST',
      headers: {
        cookie: pageCookieOf(ctx2),
        origin: 'http://127.0.0.1:4871',
        'content-type': 'application/json',
        'x-agentic-os-approval': ctx2.orchestration.approvalToken,
      },
      body: JSON.stringify({ note: 'Inspected quarantined file' }),
    });
    expect(ackRes.status).toBe(200);
    await ctx2.agents.managed!.shutdown();
    await ctx2.nativeHosts!.stop();

    // Boot 3: clean boot + real loopback Local Strata stand-in turn succeeds with handledBy === 'provider-v3'!
    const ctx3 = bootApp(root, dataDir);
    await ctx3.nativeHosts!.start();
    expect(ctx3.nativeHosts!.status().providerV3.routing).toBe('ready-v3-facade');
    const beforeReqs = standin.requests.filter((r) => r.path === '/v1/chat/completions').length;
    const send3 = await ctx3.agents.managed!.send(s1.id, { idempotencyKey: 'f4-b3', text: 'Recovered stand-in turn' });
    await vi.waitFor(() => {
      expect(ctx3.agents.managed!.snapshot(s1.id).actions.find((a) => a.id === send3.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 15_000 });
    expect((ctx3.agents.managed!.snapshot(s1.id).actions.find((a) => a.id === send3.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');
    expect(standin.requests.filter((r) => r.path === '/v1/chat/completions').length).toBeGreaterThan(beforeReqs);
  }, 30_000);

  it('Fault 10 & Fault A against real loopback Local Strata stand-in: single app held-turn authority across restart never replays stale V3 queue, then manual turn hits stand-in once', async () => {
    const root = mkTemp('lattice-standin-f10-hold-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    const pauseFile = path.join(dataDir, PAUSE_STATE_RELATIVE_PATH);
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const server = await startStandIn();
    cleanups.push(() => server.close());

    // Boot 1: hold via app pause authority -> send is held by ManagedSessions only (0 V3 held entries, 0 HTTP calls).
    const ctx1 = bootApp(root, dataDir, { local: { strataUrl: server.url, keyEnv: 'AOS_TEST_NO_KEY' } });
    ctx1.store.state.projects.push({ id: 'proj-f10', name: 'F10Proj', rootPath: workDir, archived: false } as never);
    const managed1 = ctx1.agents.managed!;
    const facade1 = ctx1.nativeHosts!.providerV3!;
    const sess = managed1.create({
      idempotencyKey: 'create-f10-standin',
      provider: 'local',
      title: 'Pause Authority Stand-In',
      projectId: 'proj-f10',
      config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true },
    });

    await ctx1.pause.setLevel('hold', 'Hold all turns');
    await managed1.send(sess.id, { idempotencyKey: 'f10-held-1', text: 'Held while paused' }, { answer: 'recorded' });
    await vi.waitFor(() => { expect(facade1.pauseMode).toBe('hold'); }, { timeout: 5_000 });
    expect(facade1.listHeldTurns()).toEqual([]);
    expect(server.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(0);

    await managed1.shutdown();
    await ctx1.nativeHosts!.stop();

    // Inject a stale legacy held turn into pause-state.json before Boot 2.
    fs.writeFileSync(pauseFile, JSON.stringify({
      version: 1,
      mode: 'hold',
      reason: 'Stale legacy hold',
      heldQueue: [
        { operationId: 'stale-op-standin', orderingScope: sess.id, sessionId: sess.id, fencingEpoch: 1, text: 'DO NOT REPLAY', heldAt: '2026-12-04T00:00:00Z', reason: 'stale' },
      ],
    }), 'utf8');

    // Boot 2: clears stale V3 held queue without replaying (0 HTTP calls to stand-in server!).
    const ctx2 = bootApp(root, dataDir, { local: { strataUrl: server.url, keyEnv: 'AOS_TEST_NO_KEY' } });
    const managed2 = ctx2.agents.managed!;
    const facade2 = ctx2.nativeHosts!.providerV3!;
    expect(facade2.listHeldTurns()).toEqual([]);
    await ctx2.pause.setLevel('off', 'Resume after restart');
    managed2.resumeHeld();
    expect(await facade2.resumeHeld()).toEqual([]);
    expect(server.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(0);

    // Deliberate new turn after unpause runs ONCE against the real loopback stand-in server!
    const after = await managed2.send(sess.id, { idempotencyKey: 'f10-fresh-1', text: 'Fresh turn after resume' });
    await vi.waitFor(() => {
      expect(managed2.snapshot(sess.id).actions.find((a) => a.id === after.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 15_000 });
    expect((managed2.snapshot(sess.id).actions.find((a) => a.id === after.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');
    expect(server.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(1);
  }, 30_000);

  it('O3 OpenCode onKeptSiblings service wiring: registers kept sibling with Stop control when allowed, and calls forceEnd when disallowed', async () => {
    const root = mkTemp('lattice-standin-o3-kept-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const ctx = bootApp(root, dataDir, {
      local: {
        strataUrl: standin.url,
        keyEnv: 'AOS_TEST_NO_KEY',
        endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }],
      },
    });
    const managed = ctx.agents.managed!;
    ctx.store.state.projects.push({ id: 'proj-o3', name: 'O3Proj', rootPath: workDir, archived: false } as never);

    const endedJobs: string[] = [];
    const attachedJobs = new Set<string>(['job-o3-ok']);
    const liveJobs = new Set<string>(['job-o3-ok']);
    const fakeKeptJobs = {
      isAttached: (key: string) => attachedJobs.has(key),
      members: async (key: string) => ({
        attached: attachedJobs.has(key),
        members: liveJobs.has(key)
          ? [{ pid: 51515, createdAt: '133700000000000001', executable: 'C:\\Windows\\System32\\node.exe', role: 'other' as const, state: 'running' as const }]
          : [],
      }),
      endJob: async (key: string) => {
        endedJobs.push(key);
        liveJobs.delete(key);
        return { result: 'ended' as const, remaining: 0 };
      },
      detach: (key: string) => {
        liveJobs.delete(key);
        attachedJobs.delete(key);
      },
      heldFor: () => [],
      claimHeld: () => [],
      releaseHeld: () => undefined,
      isForced: () => false,
    };
    (managed as unknown as { deps: { keptJobs?: unknown } }).deps.keptJobs = fakeKeptJobs;
    (managed.kept as unknown as { jobs: unknown }).jobs = fakeKeptJobs;

    // 1. Allowed workspace OpenCode session -> claims sibling into ManagedSessions.kept, stopKept() ends the job!
    const wsSess = managed.create({
      idempotencyKey: 'create-o3-ws',
      provider: 'opencode',
      title: 'O3 Workspace OpenCode',
      projectId: 'proj-o3',
      config: { model: 'opencode/fixture', policy: 'workspace', access: 'standard', network: 'on', approvals: 'trusted', trustRuntime: true },
    });
    const forceEndedOk = vi.fn(async () => undefined);
    const handoffOk: OpenCodeKeptSiblingsHandoff = {
      sessionId: wsSess.id,
      generation: 'gen-o3-ok',
      cwd: workDir,
      held: [{
        key: 'job-o3-ok',
        command: 'node preview-server.js',
        atExit: {
          live: 1,
          survivors: [{ pid: 51515, createdAt: '133700000000000001', executable: 'C:\\Windows\\System32\\node.exe', reason: 'still running' }],
        },
      }],
      childSessions: [],
      claim: () => ['job-o3-ok'],
      release: () => undefined,
      forceEnd: forceEndedOk,
    };
    const resOk = await managed.handleV3OpenCodeKeptSiblings(handoffOk);
    expect(resOk.ended).toBe(false);
    expect(resOk.kept).toBeDefined();
    expect(forceEndedOk).not.toHaveBeenCalled();
    expect(managed.kept.forSession(wsSess.id)).toHaveLength(1);
    const stopRes = await managed.stopKept(resOk.kept!.id);
    expect(stopRes.ended).toBe(true);
    expect(endedJobs).toContain('job-o3-ok');

    // 2. Disallowed review OpenCode session -> immediately calls forceEnd() and keeps zero untracked siblings!
    const roSess = managed.create({
      idempotencyKey: 'create-o3-ro',
      provider: 'opencode',
      title: 'O3 Review OpenCode',
      projectId: 'proj-o3',
      config: { model: 'lattice-local-fixture/model', localEndpoint: 'fixture', policy: 'review', access: 'standard', network: 'on', approvals: 'ask', trustRuntime: true },
    });
    const forceEndedRo = vi.fn(async () => undefined);
    const handoffRo: OpenCodeKeptSiblingsHandoff = {
      sessionId: roSess.id,
      generation: 'gen-o3-ro',
      cwd: workDir,
      held: [{
        key: 'job-o3-ro',
        command: 'node disallowed-bg.js',
        atExit: {
          live: 1,
          survivors: [{ pid: 51516, createdAt: '133700000000000002', executable: 'C:\\Windows\\System32\\node.exe', reason: 'still running' }],
        },
      }],
      childSessions: [],
      claim: () => ['job-o3-ro'],
      release: () => undefined,
      forceEnd: forceEndedRo,
    };
    const resRo = await managed.handleV3OpenCodeKeptSiblings(handoffRo);
    expect(resRo.ended).toBe(true);
    expect(resRo.kept).toBeUndefined();
    expect(resRo.notice).toMatch(/OpenCode kept sibling ended.*read-only/i);
    expect(forceEndedRo).toHaveBeenCalledTimes(1);
    expect(managed.kept.forSession(roSess.id)).toHaveLength(0);
  }, 20_000);

  it('D1 end-to-end through ManagedSessions (Turn 2 message alone): real loopback Local Strata and real agy-stand-in.cjs deliver Turn-1 vault context pack once and receive strictly the Turn-2 message alone', async () => {
    const root = mkTemp('lattice-standin-d1-t2-alone-');
    const dataDir = path.join(root, 'data');
    const vaultDir = path.join(root, 'vault');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'Notes'), { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'Notes', 'd1-once.md'), '# D1 Once\nMarker: D1_VAULT_CONTEXT_ONCE_519.\n', 'utf8');

    const agy = setupAgyFixture(root);
    const strataServer = await startStandIn();
    cleanups.push(() => strataServer.close());

    const ctx = bootApp(
      root,
      dataDir,
      { vaultPath: vaultDir, local: { strataUrl: strataServer.url, keyEnv: 'AOS_TEST_NO_KEY' } },
      {
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            antigravity: { bin: agy.bin, resolveBin: () => agy.bin },
            antigravityPerTurn: { bin: agy.bin, paths: agy.paths, env: agy.env },
          },
        },
      },
    );
    vi.spyOn(ctx.providers, 'resolve').mockImplementation((p) => (p === 'antigravity' ? agy.bin : undefined));
    const managed = ctx.agents.managed!;
    ctx.store.state.projects.push({ id: 'proj-d1-t2', name: 'D1Turn2Alone', rootPath: workDir, archived: false } as never);

    // 1. Real loopback Local Strata: Turn 1 sends vault context pack -> Turn 2 (no new context) sends strictly the Turn 2 message alone!
    const strataSess = managed.create({
      idempotencyKey: 'create-d1-strata-t2',
      provider: 'local',
      title: 'D1 Strata Turn 2 Alone',
      projectId: 'proj-d1-t2',
      config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true },
    });
    managed.context(
      strataSess.id,
      [{ kind: 'file', root: 'vault', path: 'Notes/d1-once.md', reason: 'D1 Turn 1 context pack' }],
      'D1_STRATA_INSTRUCTIONS_ONCE_519',
    );

    const strataT1 = await managed.send(strataSess.id, { idempotencyKey: 'd1-strata-t1', text: 'Strata turn 1 prompt' });
    await vi.waitFor(() => {
      expect(managed.snapshot(strataSess.id).actions.find((a) => a.id === strataT1.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 15_000 });
    expect((managed.snapshot(strataSess.id).actions.find((a) => a.id === strataT1.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');

    const strataReqs1 = strataServer.requests.filter((r) => r.path === '/v1/chat/completions');
    expect(strataReqs1).toHaveLength(1);
    const strataT1Msgs = (strataReqs1[0]!.body as { messages: Array<{ role: string; content: unknown }> }).messages;
    const strataT1User = [...strataT1Msgs].reverse().find((m) => m.role === 'user');
    expect(String(strataT1User?.content ?? '')).toContain('D1_VAULT_CONTEXT_ONCE_519');
    expect(String(strataT1User?.content ?? '')).toContain('D1_STRATA_INSTRUCTIONS_ONCE_519');
    expect(String(strataT1User?.content ?? '')).toContain('Strata turn 1 prompt');

    // Turn 2: plain follow-up (production passes NO context because v1 deliveredContext already delivered Turn 1's pack).
    const strataT2 = await managed.send(strataSess.id, { idempotencyKey: 'd1-strata-t2', text: 'Strata plain follow-up' });
    await vi.waitFor(() => {
      expect(managed.snapshot(strataSess.id).actions.find((a) => a.id === strataT2.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 15_000 });
    expect((managed.snapshot(strataSess.id).actions.find((a) => a.id === strataT2.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');

    const strataReqs2 = strataServer.requests.filter((r) => r.path === '/v1/chat/completions');
    expect(strataReqs2).toHaveLength(2);
    const strataT2Msgs = (strataReqs2[1]!.body as { messages: Array<{ role: string; content: unknown }> }).messages;
    const strataT2User = [...strataT2Msgs].reverse().find((m) => m.role === 'user');
    expect(strataT2User?.content).toBe('Strata plain follow-up');

    // 2. Real agy-stand-in.cjs: Turn 1 sends vault context pack -> Turn 2 (no new context) sends strictly the Turn 2 message alone!
    const agySess = managed.create({
      idempotencyKey: 'create-d1-agy-t2',
      provider: 'antigravity',
      title: 'D1 Agy Turn 2 Alone',
      projectId: 'proj-d1-t2',
      config: { model: 'gemini-fixture-high', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    managed.context(
      agySess.id,
      [{ kind: 'file', root: 'vault', path: 'Notes/d1-once.md', reason: 'D1 Agy Turn 1 context pack' }],
      'D1_AGY_INSTRUCTIONS_ONCE_519',
    );

    const agyT1 = await managed.send(agySess.id, { idempotencyKey: 'd1-agy-t1', text: 'Agy turn 1 prompt' });
    await vi.waitFor(() => {
      expect(managed.snapshot(agySess.id).actions.find((a) => a.id === agyT1.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 25_000 });
    expect((managed.snapshot(agySess.id).actions.find((a) => a.id === agyT1.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');

    const agyT2 = await managed.send(agySess.id, { idempotencyKey: 'd1-agy-t2', text: 'Agy plain follow-up' });
    await vi.waitFor(() => {
      expect(managed.snapshot(agySess.id).actions.find((a) => a.id === agyT2.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 25_000 });
    expect((managed.snapshot(agySess.id).actions.find((a) => a.id === agyT2.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');

    const agyInputs = agy.readCalls().filter((c) => typeof c.input === 'string').map((c) => JSON.parse(String(c.input).trim()) as { message?: { content?: Array<{ text?: string }> } });
    expect(agyInputs).toHaveLength(2);
    const agyT1Text = agyInputs[0]?.message?.content?.[0]?.text ?? '';
    const agyT2Text = agyInputs[1]?.message?.content?.[0]?.text ?? '';
    expect(agyT1Text).toContain('D1_VAULT_CONTEXT_ONCE_519');
    expect(agyT1Text).toContain('D1_AGY_INSTRUCTIONS_ONCE_519');
    expect(agyT1Text).toContain('Agy turn 1 prompt');
    expect(agyT2Text).toBe('Agy plain follow-up');
  }, 45_000);

  it('D1 end-to-end through ManagedSessions (Turn 1 picture -> Turn 2 accepted): Strata and Grok both accept plain-text Turn 2 after Turn 1 carried a picture, with zero Turn-1 picture resent', async () => {
    // Valid minimal 1x1 PNG (>45 bytes, PNG header + IHDR 1x1 + IDAT + IEND) passing sniffImage/sniffImageFile.
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN9sAAAAASUVORK5CYII=',
      'base64',
    );
    const root = mkTemp('lattice-standin-d1-pic-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    const grokHome = path.join(root, 'grok-home');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(grokHome, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'sample.png'), TINY_PNG);

    const visionStrata = await startStandIn({ inputModalities: ['text', 'image'] });
    cleanups.push(() => visionStrata.close());

    const fakeGrokPath = path.resolve(__dirname, '../../../__tests__/fixtures/fake-grok.cjs');
    const grokBin = { path: process.execPath, prefixArgs: [fakeGrokPath], needsShell: false };
    const grokEnv: NodeJS.ProcessEnv = { ...process.env, AOS_FIXTURE_ROOT: root };
    const readGrokCalls = () =>
      fs.existsSync(path.join(root, 'calls.jsonl'))
        ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
        : [];

    const ctx = bootApp(
      root,
      dataDir,
      { local: { strataUrl: visionStrata.url, keyEnv: 'AOS_TEST_NO_KEY' } },
      {
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            grok: { bin: grokBin, resolveBin: () => grokBin, env: grokEnv, home: grokHome },
          },
        },
      },
    );
    vi.spyOn(ctx.providers, 'resolve').mockImplementation((p) => (p === 'grok' ? grokBin : undefined));
    const managed = ctx.agents.managed!;
    ctx.store.state.projects.push({ id: 'proj-d1-pic', name: 'D1Picture', rootPath: workDir, archived: false } as never);

    // (a1) Strata Turn 1 with an attached PNG (attachmentIds) -> Turn 1 sends image_url; Turn 2 plain text succeeds with ZERO Turn-1 picture resent!
    const strataAttSess = managed.create({
      idempotencyKey: 'create-d1-strata-pic-att',
      provider: 'local',
      title: 'D1 Strata Attached Picture',
      projectId: 'proj-d1-pic',
      config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true },
    });
    const strataAtt = await ctx.attachments.add('managed', strataAttSess.id, 'diagram.png', TINY_PNG);
    visionStrata.queue.push({ text: 'Strata saw the attached diagram.' });
    const strataAttT1 = await managed.send(strataAttSess.id, {
      idempotencyKey: 'd1-strata-pic-att-t1',
      text: 'Inspect attached diagram',
      attachments: [strataAtt.id],
    });
    await vi.waitFor(() => {
      expect(managed.snapshot(strataAttSess.id).actions.find((a) => a.id === strataAttT1.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 15_000 });
    expect((managed.snapshot(strataAttSess.id).actions.find((a) => a.id === strataAttT1.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');

    const strataReqs1 = visionStrata.requests.filter((r) => r.path === '/v1/chat/completions');
    expect(strataReqs1).toHaveLength(1);
    const t1UserContent = [...(strataReqs1[0]!.body as { messages: Array<{ role: string; content: unknown }> }).messages].reverse().find((m) => m.role === 'user')?.content;
    expect(Array.isArray(t1UserContent)).toBe(true);
    expect((t1UserContent as Array<{ type?: string }>).some((p) => p.type === 'image_url')).toBe(true);

    visionStrata.queue.push({ text: 'Strata answered Turn 2.' });
    const strataAttT2 = await managed.send(strataAttSess.id, {
      idempotencyKey: 'd1-strata-pic-att-t2',
      text: 'Strata follow-up without picture',
    });
    await vi.waitFor(() => {
      expect(managed.snapshot(strataAttSess.id).actions.find((a) => a.id === strataAttT2.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 15_000 });
    expect((managed.snapshot(strataAttSess.id).actions.find((a) => a.id === strataAttT2.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');

    const strataReqs2 = visionStrata.requests.filter((r) => r.path === '/v1/chat/completions');
    expect(strataReqs2).toHaveLength(2);
    const t2UserContent = [...(strataReqs2[1]!.body as { messages: Array<{ role: string; content: unknown }> }).messages].reverse().find((m) => m.role === 'user')?.content;
    expect(t2UserContent).toBe('Strata follow-up without picture');

    // (a2) Strata Turn 1 with 5 distinct attached PNGs (triggering `attachmentImagesLeft` on Turn 1!) -> Turn 2 plain text does NOT repeat Turn-1 `attachmentImagesLeft` or resend pictures!
    const strataOverflowSess = managed.create({
      idempotencyKey: 'create-d1-strata-pic-overflow',
      provider: 'local',
      title: 'D1 Strata Attachment Overflow',
      projectId: 'proj-d1-pic',
      config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true },
    });
    const fiveAttIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      // Unique trailing bytes inside valid PNG? Append distinct iTXt-like padding BEFORE IEND? Easier: distinct filenames + distinct valid 1x1 PNGs via unique pixel byte wouldn't change CRC; wait — sniffImage checks PNG signature + IHDR + IEND, and AttachmentStore dedupes by sha256! Build 5 distinct valid PNG buffers by varying bytes between IHDR and IEND.
      const distinctPng = Buffer.concat([TINY_PNG.subarray(0, TINY_PNG.length - 12), Buffer.from(`pad-${i}-xxxx`), TINY_PNG.subarray(TINY_PNG.length - 12)]);
      const rec = await ctx.attachments.add('managed', strataOverflowSess.id, `img-${i}.png`, distinctPng);
      fiveAttIds.push(rec.id);
    }
    visionStrata.queue.push({ text: 'Strata saw 4 pictures.' });
    const strataOvT1 = await managed.send(strataOverflowSess.id, {
      idempotencyKey: 'd1-strata-pic-ov-t1',
      text: 'Five pictures on Turn 1',
      attachments: fiveAttIds,
    });
    await vi.waitFor(() => {
      expect(managed.snapshot(strataOverflowSess.id).actions.find((a) => a.id === strataOvT1.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 15_000 });
    const t1OvDiagnostics = managed.snapshot(strataOverflowSess.id).events
      .filter((e) => e.actionId === strataOvT1.id && e.kind === 'diagnostic')
      .map((e) => e.text);
    expect(t1OvDiagnostics.some((t) => /at most 4 pictures/i.test(t))).toBe(true);

    visionStrata.queue.push({ text: 'Strata plain Turn 2 after overflow.' });
    const strataOvT2 = await managed.send(strataOverflowSess.id, {
      idempotencyKey: 'd1-strata-pic-ov-t2',
      text: 'Strata turn 2 plain text after 5 pictures',
    });
    await vi.waitFor(() => {
      expect(managed.snapshot(strataOverflowSess.id).actions.find((a) => a.id === strataOvT2.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 15_000 });
    expect((managed.snapshot(strataOverflowSess.id).actions.find((a) => a.id === strataOvT2.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');
    const t2OvDiagnostics = managed.snapshot(strataOverflowSess.id).events
      .filter((e) => e.actionId === strataOvT2.id && e.kind === 'diagnostic')
      .map((e) => e.text);
    expect(t2OvDiagnostics.some((t) => /at most 4 pictures/i.test(t))).toBe(false);
    const strataReqsAfterOv = visionStrata.requests.filter((r) => r.path === '/v1/chat/completions');
    const ovT2User = [...(strataReqsAfterOv[strataReqsAfterOv.length - 1]!.body as { messages: Array<{ role: string; content: unknown }> }).messages].reverse().find((m) => m.role === 'user')?.content;
    expect(ovT2User).toBe('Strata turn 2 plain text after 5 pictures');

    // (b1) Grok (fake-grok.cjs) Turn 1 with an attached PNG (attachments) -> Turn 1 delivers image block; Turn 2 plain text succeeds with ZERO image blocks!
    const grokAttSess = managed.create({
      idempotencyKey: 'create-d1-grok-pic-att',
      provider: 'grok',
      title: 'D1 Grok Attached Picture',
      projectId: 'proj-d1-pic',
      config: { model: 'grok-4.6', policy: 'review', access: 'standard', network: 'on', trustRuntime: true },
    });
    const grokAtt = await ctx.attachments.add('managed', grokAttSess.id, 'shot.png', TINY_PNG);
    const grokAttT1 = await managed.send(grokAttSess.id, {
      idempotencyKey: 'd1-grok-pic-att-t1',
      text: 'Look at this Grok screenshot',
      attachments: [grokAtt.id],
    });
    await vi.waitFor(() => {
      expect(managed.snapshot(grokAttSess.id).actions.find((a) => a.id === grokAttT1.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 25_000 });
    expect((managed.snapshot(grokAttSess.id).actions.find((a) => a.id === grokAttT1.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');

    const grokAttT2 = await managed.send(grokAttSess.id, {
      idempotencyKey: 'd1-grok-pic-att-t2',
      text: 'Grok follow-up without picture',
    });
    await vi.waitFor(() => {
      expect(managed.snapshot(grokAttSess.id).actions.find((a) => a.id === grokAttT2.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 25_000 });
    expect((managed.snapshot(grokAttSess.id).actions.find((a) => a.id === grokAttT2.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');

    const grokPromptsAtt = readGrokCalls().filter((c) => typeof c.prompt === 'string');
    expect(grokPromptsAtt).toHaveLength(2);
    expect(grokPromptsAtt[0]!.blocks).toEqual([{ type: 'image', mimeType: 'image/png', bytes: TINY_PNG.length }]);
    expect(grokPromptsAtt[1]!.prompt).toBe('Grok follow-up without picture');
    expect(grokPromptsAtt[1]!.blocks).toBeUndefined();

    // (b2) Verify v1 admission refusal on legacy project-`images` stays intact for Local and Grok (pictures travel via `attachments`).
    await expect(managed.send(grokAttSess.id, {
      idempotencyKey: 'd1-grok-legacy-img-refused',
      text: 'Legacy images rejected at admission',
      images: [{ root: 'project:proj-d1-pic', path: 'sample.png' }],
    })).rejects.toThrowError(/Image attachments are unavailable/i);
    await expect(managed.send(strataAttSess.id, {
      idempotencyKey: 'd1-strata-legacy-img-refused',
      text: 'Legacy images rejected at admission',
      images: [{ root: 'project:proj-d1-pic', path: 'sample.png' }],
    })).rejects.toThrowError(/Image attachments are unavailable/i);
  }, 45_000);
});
