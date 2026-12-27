import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { ComputeAllocationManager } from '../compute/manager.js';
import { registerPlatformRoutes } from '../platform/routes.js';
import { byDay, calendar, localDay } from '../../shared/usage-analytics.js';
import { dayOf } from '../../shared/usage-tokens.js';
import { modelId, projectLookup, type Attribution } from '../platform/usage-evidence.js';
import { SessionTokens, tokenSessionsFile } from '../platform/usage-sessions.js';
import { TokenUsage, tokenUsageFile } from '../platform/usage-tokens.js';
import { NO_PAGE_KEY, call, testApp, tmpDir } from './helpers.js';

const now = new Date().setHours(13, 0, 0, 0);
const timestamp = new Date(now - 60000).toISOString();
const session = 'd4bc3786-adc2-44bb-881c-cebb01234567';
const project = { id: 'p1', name: 'Fixture', rootPath: 'C:\\example', repo: { rootPath: 'C:\\example', worktreePath: 'D:\\trees\\branch', observedAt: timestamp } };
const attribution: Attribution = { projects: [project], sessions: [{ id: 's', agentId: 'persona', cwd: project.rootPath, provider: 'codex', projectId: project.id, binding: { nativeId: session, writer: 'os', executor: 'owned-process' } }] };
const line = (o: object) => JSON.stringify({ timestamp, ...o }) + '\n';
const meta = line({ type: 'session_meta', payload: { id: session, cwd: 'D:\\trees\\branch\\lib' } });
const task = line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'a' } });
const context = line({ type: 'turn_context', payload: { turn_id: 'a', model: 'example-model' } });
const response = (id: string, output: number) => line({ type: 'token_usage_record', payload: { response_id: id, turn_id: 'a', usage: { input_tokens: 70, cache_write_input_tokens: 5, cached_input_tokens: 35, output_tokens: output, reasoning_output_tokens: 7, total_tokens: 70 + output } } });
function fixture() {
  const dataDir = tmpDir(), claudeProjects = tmpDir(), codexSessions = tmpDir();
  const projectDir = path.join(claudeProjects, 'fake');
  const dateDir = path.join(codexSessions, '2026', '12', '16');
  fs.mkdirSync(projectDir);
  fs.mkdirSync(dateDir, { recursive: true });
  const create = () => {
    const sessions = new SessionTokens({ dataDir, dirs: () => ({ claudeProjects, codexSessions }), now: () => now, projects: () => projectLookup(attribution) });
    return { sessions, usage: new TokenUsage(dataDir, { now: () => now, sessions }) };
  };
  return { dataDir, claude: path.join(projectDir, session + '.jsonl'), codex: path.join(dateDir, 'rollout-example.jsonl'), create };
}

describe('usage attribution from the existing accounting readers', () => {
  it('keeps matched native actions as metadata, even with a copied history and duplicate delivery', async () => {
    const f = fixture(), { sessions, usage } = f.create();
    const contents = meta + task + context + response('one', 10) + line({ type: 'other', content: 'secret fixture prompt' });
    fs.writeFileSync(f.codex, contents);
    fs.writeFileSync(f.codex.replace('example', 'copy'), contents);
    for (let i = 0; i < 2; i++) {
      usage.observe('a1', { text: 'Provider usage (v3)', detail: { totalTokens: 9999, costUsd: .17 } });
      usage.finish({ actionId: 'a1', sessionId: 's', runtime: 'codex', nativeId: session, nativeTurnId: 'a', projectId: 'p1', taskId: 'task1', runId: 'run1', swarm: true });
    }
    await sessions.pass();
    const result = f.create().usage.analytics(attribution);
    expect(byDay(result.facts)).toEqual(usage.report(90).rows);
    expect(result.facts).toHaveLength(2);
    expect(result.costs).toHaveLength(1);
    expect(result.costs[0]?.reportedCostUsd).toBe(.17);
    expect(result.facts.find(r => r.total)).toMatchObject({ projectId: 'p1', model: 'example-model', agentId: 'persona', input: 30, cacheRead: 35, cacheWrite: 5, total: 80, output: 10, reasoning: 7, taskId: 'task1', runId: 'run1', swarm: true });
    expect(JSON.stringify(result)).not.toMatch(/secret fixture|trees|branch|rollout|9999/);
  });

  it('does not assign another participant’s shared session or a worker to its parent', async () => {
    const f = fixture(), { sessions, usage } = f.create();
    fs.writeFileSync(f.codex, meta + task + context + response('one', 8));
    const worker = line({ type: 'session_meta', payload: { id: 'child', thread_source: 'subagent' } }) + task + response('two', 15);
    fs.writeFileSync(f.codex.replace('example', 'worker'), worker);
    await sessions.pass();
    const owner = attribution.sessions![0]!;
    const r = usage.analytics({ ...attribution, sessions: [owner, { ...owner, id: 's2', agentId: 'other' }] });
    expect(r.facts.every(x => !x.agentId)).toBe(true);
    expect(r.facts.find(x => x.worker)).toMatchObject({ total: 85, turns: 0 });
    expect(r.report.rows[0]?.runtimes.codex).toMatchObject({ turns: 1, counted: 2, total: 163 });
    expect(byDay(r.facts)).toEqual(r.report.rows);
  });

  it('handles late corrections, fragment completion, replacement, disappearance and restart', async () => {
    const f = fixture();
    const msg = (id: string, output: number) => line({ type: 'assistant', sessionId: session, cwd: 'C:\\example', message: { model: 'model-1', id, usage: { input_tokens: 5, output_tokens: output }, content: 'private answer' } });
    fs.writeFileSync(f.claude, msg('first', 10) + msg('second', 2) + msg('third', 1) + msg('first', 20).trimEnd());
    await f.create().sessions.pass();
    expect(f.create().usage.analytics().incomplete).toBe(true);
    fs.appendFileSync(f.claude, '\n');
    await f.create().sessions.pass();
    let current = f.create().usage.analytics();
    expect(current.facts).toHaveLength(1);
    expect(current.facts[0]).toMatchObject({ counted: 3, total: 38, projectId: 'p1', hour: 12 });
    expect(byDay(current.facts)).toEqual(current.report.rows);
    expect(fs.readFileSync(tokenSessionsFile(f.dataDir), 'utf8')).not.toContain('private answer');
    fs.writeFileSync(f.claude, msg('first', 2));
    await f.create().sessions.pass();
    fs.unlinkSync(f.claude);
    await f.create().sessions.pass();
    expect(f.create().usage.analytics().facts[0]?.total).toBe(7);
    fs.writeFileSync(f.claude, msg('first', 2));
    await f.create().sessions.pass();
    current = f.create().usage.analytics();
    expect(current.report.rows[0]?.runtimes.claude?.total).toBe(7);
    expect(current.facts).toHaveLength(1);
  });

  it('retains old totals until a budgeted replay is complete and leaves retired days unassigned', async () => {
    const f = fixture();
    fs.writeFileSync(f.codex, meta + task + context + response('one', 10));
    await f.create().sessions.pass();
    const file = tokenSessionsFile(f.dataDir), saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const state of Object.values(saved.files) as Record<string, unknown>[]) delete state.samples;
    saved.retired.claude = { [dayOf(now)]: { turns: 3, counted: 2, total: 100 } };
    fs.writeFileSync(file, JSON.stringify(saved));
    const old = f.create().usage.report(90);
    let n = 0;
    do {
      const { sessions, usage } = f.create();
      const pass = await sessions.pass({ bytes: 40 });
      expect(usage.report(90).rows).toEqual(old.rows);
      expect(byDay(usage.analytics().facts)).toEqual(old.rows);
      if (!pass.pendingBytes) break;
      expect(sessions.source('codex').reading).toEqual({ files: pass.pendingFiles, bytes: pass.pendingBytes });
      expect(sessions.source('claude').reading).toBeUndefined();
    } while (++n < 20);
    expect(n).toBeGreaterThan(0);
    const result = f.create().usage.analytics();
    expect(result.facts.filter(r => r.legacy)).toEqual([expect.objectContaining({ runtime: 'claude', total: 100 })]);
    expect(result.facts.find(r => r.runtime === 'codex' && !!r.total)?.model).toBe('example-model');
  });

  it('reconciles mixed managed sources with missing and zero fields, aliases, replay and old rollups', () => {
    const f = fixture(), { usage } = f.create();
    for (const [i, localRuntime] of (['strata', 'hermes', 'hermes'] as const).entries()) {
      const actionId = 'turn-' + i;
      usage.observe(actionId, { text: 'usage', detail: { inputTokens: 10 + i, outputTokens: 0 } });
      usage.finish({ actionId, sessionId: localRuntime, runtime: 'local', localRuntime, agentId: 'stable', model: 'test' });
    }
    usage.finish({ actionId: 'empty', sessionId: 'g', runtime: 'grok' });
    const replay = f.create().usage;
    replay.finish({ actionId: 'empty', sessionId: 'g', runtime: 'grok' });
    const report = replay.analytics();
    expect(byDay(report.facts)).toEqual(report.report.rows);
    expect(report.facts.filter(x => x.runtime === 'local').map(x => x.total)).toEqual([10, 11, 1]);
    expect(report.facts.find(x => x.runtime === 'grok')?.total).toBeUndefined();
    expect(report.facts.find(x => x.localRuntime === 'strata')?.output).toBe(0);
    expect(report.facts.filter(fact => fact.agentId === 'stable')).toHaveLength(3);
    const file = tokenUsageFile(f.dataDir), old = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete old.observations;
    fs.writeFileSync(file, JSON.stringify(old));
    expect(f.create().usage.analytics().facts.every(x => x.legacy)).toBe(true);
  });

  it('groups a participant’s earlier bindings without merging distinct sessions, teams or projects', () => {
    const { usage } = fixture().create();
    const participants = ['first', 'second', 'third'].map((sessionId, i) => ({
      sessionId, participantId: 'member', name: 'Same handle', teamId: i === 2 ? 'other' : 'one', team: 'Fixture',
    }));
    for (const p of participants) {
      usage.observe(p.sessionId, { text: 'usage', detail: { inputTokens: 100, outputTokens: 4 } });
      usage.finish({ actionId: p.sessionId, sessionId: p.sessionId, projectId: 'p-' + p.sessionId, teamId: p.teamId, runtime: 'grok' });
    }
    const result = usage.analytics({ projects: [], participants });
    expect(new Set(result.facts.map(r => r.agentId)).size).toBe(2);
    expect(new Set(result.facts.map(r => r.projectId)).size).toBe(3);
    expect(new Set(result.facts.map(r => r.sessionId)).size).toBe(3);
    expect(byDay(result.facts)).toEqual(result.report.rows);
  });

  it('only matches stable, unambiguous roots at a path boundary', () => {
    const lookup = projectLookup({ projects: [project, { id: 'sub', name: 'nested', rootPath: 'C:\\example\\sub' }] });
    expect(lookup('d:/TREES/branch/src')).toBe('p1');
    expect(lookup('C:\\example\\sub\\test')).toBe('sub');
    expect(lookup('C:\\example-other')).toBeUndefined();
    expect(projectLookup({ projects: [project, { ...project, id: 'ambiguous' }] })('C:\\example')).toBeUndefined();
  });

  it('does not count duplicate prompts or cumulative counters in old rollouts copied to a second folder', async () => {
    const f = fixture();
    const text = meta + line({ type: 'event_msg', payload: { type: 'user_message', message: 'private prompt' } }) +
      line({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 70 } } } });
    fs.writeFileSync(f.codex, text);
    fs.writeFileSync(f.codex.replace('example', 'backup'), text);
    const { sessions, usage } = f.create();
    await sessions.pass();
    expect(usage.report(7).rows[0]?.runtimes.codex).toMatchObject({ turns: 1, total: 70, counted: 1 });
    expect(byDay(usage.analytics().facts)).toEqual(usage.report(90).rows);
  });

  it('reduces dense histories to hourly groups without losing a correction or turning unknown cache into zero', async () => {
    const f = fixture(), { sessions, usage } = f.create();
    const text = Array.from({ length: 1200 }, (_, i) => response('dense-' + i, 10)).join('');
    fs.writeFileSync(f.codex, meta + task + context + text + response('dense-0', 20) + line({
      type: 'token_usage_record', payload: { response_id: 'partial', turn_id: 'a', usage: { total_tokens: 19 } },
    }));
    await sessions.pass();
    const result = usage.analytics();
    expect(result.facts).toHaveLength(3);
    expect(result.facts.find(r => r.counted === 1200)?.total).toEqual(96010);
    expect(result.facts.find(r => r.total === 19)?.cacheRead).toBeUndefined();
    expect(byDay(result.facts)).toEqual(result.report.rows);
  });

  it('reclassifies cache supplied by a later copy, preserving the original day and single response', async () => {
    const f = fixture();
    const first = line({ type: 'token_usage_record', payload: { response_id: 'r', usage: { input_tokens: 70, output_tokens: 10, total_tokens: 80 } } });
    const echo = line({ type: 'event_msg', payload: { type: 'user_message', message: 'sensitive' } });
    fs.writeFileSync(f.codex, meta + context + task + echo + first);
    await f.create().sessions.pass();
    fs.writeFileSync(f.codex.replace('example', 'copy'), meta + task + context + response('r', 20));
    await f.create().sessions.pass();
    const result = f.create().usage.analytics();
    expect(result.report.rows[0]?.runtimes.codex).toMatchObject({ turns: 1, counted: 1, input: 30, cacheRead: 35, cacheWrite: 5, output: 20, total: 90 });
    expect(result.facts.find(r => r.total)?.model).toBe('example-model');
    expect(byDay(result.facts)).toEqual(result.report.rows);
    expect(fs.readFileSync(tokenSessionsFile(f.dataDir), 'utf8')).not.toContain('sensitive');
  });

  it('accepts namespaced model identifiers and rejects paths, addresses and prose', () => {
    expect(modelId('provider/model:7b')).toBe('provider/model:7b');
    for (const value of ['C:/private/path', 'a/b/../../doc', 'https://example.invalid', 'agent@example.invalid', 'private prompt']) {
      expect(modelId(value)).toBeUndefined();
    }
  });

  it('does not attach an ambiguous time match, and refuses to infer a different Codex turn', async () => {
    const f = fixture(), { sessions, usage } = f.create();
    fs.writeFileSync(f.codex, meta + task + context + response('r', 42));
    await sessions.pass();
    for (let i = 0; i < 2; i++) {
      usage.finish({ runtime: 'codex', sessionId: 's', nativeId: session, nativeTurnId: 'different-' + i,
        startedAt: now - 100000, actionId: 'a' + i, runId: 'r' + i });
      expect(usage.analytics().facts.some(r => r.runId)).toBe(false);
    }
  });

  it('only projects saved remote estimates and never calls a driver or includes allocation metadata', () => {
    const allocations = ['estimated_rate_with_hard_duration_cap', 'local_host_zero_spend', 'standin_fixture', 'unknown'];
    const at = new Date(now).toISOString();
    const rawDb = new DatabaseSync(':memory:');
    rawDb.exec('CREATE TABLE compute_allocation_events (allocation_id TEXT, metadata_json TEXT, created_at TEXT)');
    const add = rawDb.prepare('INSERT INTO compute_allocation_events VALUES (?, ?, ?)');
    for (const id of allocations) {
      add.run(id, JSON.stringify({ billingBasis: id, lastMeteredAt: at, highWaterUsd: 0.22, startedAtMs: now - 300000, estimatedUsdPerHour: 1, spec: 'private input' }), at);
      add.run(id, '{}', new Date(now + 1000).toISOString());
    }
    rawDb.exec('PRAGMA query_only=ON');
    const manager = Object.assign(Object.create(ComputeAllocationManager.prototype), {
      db: { rawDb },
      listAllocations: () => allocations.map(id => ({ id, driverId: 'example', projectId: 'p' })), meterAllocation: vi.fn(),
    }) as ComputeAllocationManager;
    const readings = (() => { try { return manager.recordedUsage(); } finally { rawDb.close(); } })();
    expect(readings).toHaveLength(1);
    expect(readings[0]).toMatchObject({ projectId: 'p', amount: .22, at, elapsedSeconds: 300, hourlyUsd: 1 });
    expect(JSON.stringify(readings)).not.toContain('private input');
    expect(manager.meterAllocation).not.toHaveBeenCalled();
  });

  it('uses calendar days across both DST changes', () => {
    for (const last of ['2026-03-10', '2026-11-03']) {
      const window = calendar(last, 7);
      expect(window.map((_, i) => localDay(new Date(last + 'T00:15:00').getTime(), i - 6))).toEqual(window);
    }
  });

  it('requires a page and exposes neither file paths nor raw input on the owner route', async () => {
    const { ctx, app } = testApp();
    const route = '/api/platform/usage/analytics';
    expect((await call(app, 'GET', route, undefined, NO_PAGE_KEY)).status).toBe(403);
    const remote = new Hono();
    remote.use('*', async (c, next) => {
      c.set('listener', { door: true, origins: [], device: { id: 'paired', name: 'Test' } });
      await next();
    });
    registerPlatformRoutes(remote, ctx);
    expect((await remote.request('/platform/usage/analytics')).status).toBe(403);
    const previous = (await call(app, 'GET', route)).json;
    expect(previous.revision).toMatch(/^[a-f0-9]{64}$/);
    const headers = { 'X-Usage-Revision': previous.revision };
    expect((await call(app, 'GET', route, undefined, headers)).json).toEqual({ unchanged: true });
    expect((await remote.request('/platform/usage/analytics', { headers })).status).toBe(403);
    ctx.tokenUsage!.observe('turn1', { text: 'secret words', detail: { inputTokens: 10, raw: 'private' } });
    ctx.tokenUsage!.finish({ runtime: 'grok', sessionId: 'fixture', actionId: 'turn1' });
    const { status, json } = await call(app, 'GET', route, undefined, headers);
    expect(json.revision).not.toBe(previous.revision);
    expect(status).toBe(200);
    expect(json.facts).toHaveLength(1);
    expect(JSON.stringify(json)).not.toMatch(/secret words|private|[A-Z]:\\\\/);
  });
});
