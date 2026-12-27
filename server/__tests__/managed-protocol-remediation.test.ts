import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { tmpDir, waitFor } from './helpers.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { ClaudeManagedAdapter } from '../agents/managed/claude.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { STANDARD_WRITE_PROFILE } from '../agents/managed/codex-access.js';
import type { RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { onCodexVersionRan, type CodexRan } from '../agents/managed/codex-contract.js';

function setup(provider: 'claude' | 'codex', mode: string) {
  const root = tmpDir('aos-protocol-remediation-'), actionId = randomUUID();
  const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, provider, mode)], needsShell: false };
  const env = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, AOS_FIXTURE_ROOT: root, AOS_EXPECT_ACTION: actionId, CLAUDE_CONFIG_DIR: root, CODEX_HOME: root, NODE_OPTIONS: '--require=SYNTHETIC-INJECTION-MUST-NOT-RUN', OPENAI_BASE_URL: 'https://never-contact.invalid', HTTPS_PROXY: 'https://never-contact.invalid', OPENAI_API_KEY: 'SYNTHETIC-UNAPPROVED', ANTHROPIC_AUTH_TOKEN: 'SYNTHETIC-UNAPPROVED' };
  const adapter = provider === 'claude' ? new ClaudeManagedAdapter(binary, env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' }) : new CodexManagedAdapter(binary, env, { account: 'chatgpt', modelProvider: 'openai' });
  const spec: RuntimeSpec = { osId: randomUUID(), actionId, cwd: root, text: 'synthetic remediation input', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } };
  const stages: string[] = [], events: any[] = [], requests: any[] = [], raw: unknown[] = [], identities: any[] = []; let acknowledged = 0;
  const sink: RuntimeSink = { stage: stage => { stages.push(stage); }, binding: () => undefined, identified: (id, provenance) => identities.push({ id, provenance }), acknowledged: () => { acknowledged++; }, resolved: () => undefined, event: e => events.push(e), raw: r => raw.push(r), request: request => { requests.push(request); void request.respond(request.kind === 'input' ? { decision: 'answer', answers: { q: ['one'], '0': ['one'] } } : { decision: request.decisions.includes('allow-turn') ? 'allow-turn' : provider === 'claude' ? 'allow-once' : 'deny' }); } };
  const calls = () => fs.existsSync(path.join(root, 'calls.jsonl')) ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return { root, adapter, spec, sink, stages, events, requests, raw, identities, calls, acks: () => acknowledged };
}
describe('schema-pinned corrective preflight and exact lifecycle schedules', () => {
  it.each(['normal', 'standard-write-missing', 'standard-write-writable'])('checks the app stores before Codex Standard Local sends input with %s config', async mode => {
    const h = setup('codex', mode);
    const protectedRoots = ['data', 'indexes'].map(folder => path.join(h.root, folder));
    for (const dir of protectedRoots) fs.mkdirSync(dir);
    const spec = { ...h.spec, protectedRoots, config: { ...h.spec.config, access: 'standard', network: 'on' } } as const;
    const turn = h.adapter.start(spec, h.sink);
    const expected = mode === 'normal' ? { state: 'finished' } : { state: 'failed', error: 'Codex did not confirm read-only access to the app’s protected folders, so no message was sent.' };
    try { expect(await turn.done).toMatchObject(expected); } finally { await turn.close(); }
    const calls = h.calls(), start = calls.find(c => c.method === 'thread/start');
    const config = { default_permissions: STANDARD_WRITE_PROFILE, windows: { sandbox: 'unelevated' }, permissions: { [STANDARD_WRITE_PROFILE]: { filesystem: { ':root': 'read', ':project_roots': 'write', [protectedRoots[0]!]: 'read', [protectedRoots[1]!]: 'read' }, network: { enabled: true } } } };
    expect(start?.params).toMatchObject({ permissions: STANDARD_WRITE_PROFILE, config });
    expect(start?.params).not.toHaveProperty('sandbox');
    expect(calls.find(c => c.fixture === 'argv' && c.args.includes('app-server'))?.args).toContain(`default_permissions="${STANDARD_WRITE_PROFILE}"`);
    const readback = calls.findIndex(c => c.method === 'config/read' && c.params?.cwd === h.root);
    const input = calls.findIndex(c => c.method === 'turn/start');
    expect(readback).toBeGreaterThan(calls.indexOf(start));
    if (mode !== 'normal') { expect(input).toBe(-1); return; }
    expect(input).toBeGreaterThan(readback);
    const resume = h.adapter.start({ ...spec, actionId: randomUUID(), nativeId: h.identities[0].id }, h.sink);
    try { expect(await resume.done).toMatchObject(expected); } finally { await resume.close(); }
    expect(h.calls().find(c => c.method === 'thread/resume')?.params).toMatchObject({ permissions: STANDARD_WRITE_PROFILE, config });
  });

  it('keeps ordinary Standard Local and own-source Trusted on their original Codex sandbox paths', async () => {
    const h = setup('codex', 'normal');
    const other = path.join(h.root, 'other'); fs.mkdirSync(other);
    const protectedRoots = ['data', 'indexes'].map(folder => path.join(h.root, folder));
    for (const dir of [...protectedRoots, path.join(other, 'data'), path.join(other, 'indexes')]) fs.mkdirSync(dir);
    const cases = [{ cwd: other, approvals: 'scoped' }, { cwd: h.root, approvals: 'trusted' }] as const;
    for (const { cwd, approvals } of cases) {
      const call = h.adapter.start({ ...h.spec, actionId: randomUUID(), cwd, protectedRoots, config: { ...h.spec.config, access: 'standard', approvals } }, h.sink);
      try { expect(await call.done).toMatchObject({ state: 'finished' }); } finally { await call.close(); }
    }
    const starts = h.calls().filter(c => c.method === 'thread/start').map(c => c.params);
    expect(starts.map(p => p.sandbox)).toEqual(['workspace-write', 'danger-full-access']);
    expect(starts.every(p => p.permissions === undefined && p.config.permissions === undefined)).toBe(true);
  });

  it.each(['missing-hooks', 'wrong-auth', 'wrong-model', 'wider-tools', 'unknown-tools', 'startup-delay'])('stabilization Claude %s preserves a caller-reserved ID through refusal/cancel and deliberate retry', async mode => {
    const h = setup('claude', mode), first = h.adapter.start(h.spec, h.sink);
    if (mode === 'startup-delay') { await waitFor(() => h.calls().some(c => c.request?.subtype === 'initialize')); await first.interrupt(); }
    try { expect((await first.done).state).toBe('failed'); } finally { await first.close(); }
    expect(h.calls().some(c => c.type === 'user')).toBe(false);
    const reserved = h.identities[0]; expect(reserved).toMatchObject({ provenance: { nativeIdentityReserved: true } }); expect(reserved.id).toMatch(/^[a-f0-9-]{36}$/);
    runtimeFixture(h.root, 'claude', 'normal');
    for (let continuation = 0; continuation < 3; continuation++) {
      const spec = { ...h.spec, actionId: randomUUID(), nativeId: reserved.id, nativeIdentityReserved: continuation === 0 ? true as const : undefined };
      const next = h.adapter.start(spec, h.sink); try { expect(await next.done).toMatchObject({ state: 'finished' }); } finally { await next.close(); }
    }
    expect(new Set(h.identities.map(i => i.id))).toEqual(new Set([reserved.id]));
    const argv = h.calls().filter(c => c.fixture === 'argv').map(c => c.args);
    expect(argv[0]).toContain(`--session-id=${reserved.id}`); expect(argv[1]).toContain(`--session-id=${reserved.id}`);
    expect(argv.slice(2).every(args => args.includes(`--resume=${reserved.id}`))).toBe(true); expect(h.calls().filter(c => c.type === 'user')).toHaveLength(3);
  });
  it('stabilization Claude rejects a different init identity instead of binding a replacement thread', async () => {
    const h = setup('claude', 'wrong-native'), handle = h.adapter.start(h.spec, h.sink); try { expect(await handle.done).toMatchObject({ state: 'unknown', error: expect.stringContaining('identity') }); } finally { await handle.close(); }
    expect(h.identities).toHaveLength(1); expect(h.identities[0].provenance.nativeIdentityReserved).toBe(true); expect(h.acks()).toBe(0);
  });
  it('keeps previous Codex sessions resumable when the selected CLI cannot attach a new one', async () => {
    const h = setup('codex', 'schema-no-attachment'), first = h.adapter.start(h.spec, h.sink);
    try { expect(await first.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/Codex sidebar.*Update.*Nothing was sent/) }); }
    finally { await first.close(); }
    expect(h.acks()).toBe(0);
    expect(h.calls().some(c => ['thread/start', 'thread/fork', 'turn/start'].includes(c.method))).toBe(false);
    const nativeId = '01a09001-1111-7222-8333-000000000018';
    const existing = h.adapter.start({ ...h.spec, actionId: randomUUID(), nativeId }, h.sink);
    try { expect((await existing.done).state).toBe('finished'); } finally { await existing.close(); }
    expect(h.calls().find(c => c.method === 'turn/start')?.params.threadId).toBe(nativeId);
    expect(h.calls().some(c => ['thread/start', 'thread/fork'].includes(c.method))).toBe(false);
  });
  it('stabilization Codex records a created native ID before a provider refusal and resumes that exact thread', async () => {
    const h = setup('codex', 'wrong-provider'), first = h.adapter.start(h.spec, h.sink); try { expect((await first.done).state).toBe('failed'); } finally { await first.close(); }
    expect(h.calls().some(c => c.method === 'turn/start')).toBe(false); expect(h.identities).toHaveLength(1);
    const nativeId = h.identities[0].id; runtimeFixture(h.root, 'codex', 'normal');
    const next = h.adapter.start({ ...h.spec, actionId: randomUUID(), nativeId }, h.sink); try { expect((await next.done).state).toBe('finished'); } finally { await next.close(); }
    expect(h.calls().filter(c => c.method === 'thread/start')).toHaveLength(1); expect(h.calls().find(c => c.method === 'thread/resume')?.params.threadId).toBe(nativeId);
  });
  // The exact 0.160.0 gate (round 3) was replaced on 2026-11-10 (the owner: "Pinning to one version is not a solution"): any release, fork or
  // prerelease runs once its own schema offers what each reader uses; a Codex that lacks something is refused naming it, before account/read.
  for (const version of ['10.160.0', '0.160.0-alpha.3', '0.160.0+fork', '0.199.0']) for (const reader of ['create', 'models', 'observe'] as const) it(`any release: ${reader} runs on ${version} when its schema offers what it uses`, async () => {
    const h = setup('codex', 'wrong-version'), entry = path.join(h.root, 'codex.cjs'); fs.writeFileSync(entry, fs.readFileSync(entry, 'utf8').replace('fixture/9.9.9', `fixture/${version}`));
    if (reader === 'create') { const handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); } }
    else if (reader === 'models') expect((await h.adapter.models!(h.root)).length).toBeGreaterThan(0);
    else expect(await h.adapter.observe!({ cwd: h.root, nativeId: 'fixture' })).toHaveProperty('acknowledged');
    expect(h.calls().some(c => c.method === 'account/read')).toBe(true);
  });
  for (const [mode, missing] of [['schema-no-reviewer', 'thread/start: response.approvalsReviewer is missing'], ['schema-no-full-access', 'thread/start: params.sandbox does not offer danger-full-access'], ['schema-no-turn-completed', 'the notification turn/completed is not sent']] as const) it(`contract: a Codex whose schema lacks what a turn uses is refused naming it (${mode}), and a read that does not use it still runs`, async () => {
    const h = setup('codex', mode), handle = h.adapter.start(h.spec, h.sink);
    let result; try { result = await handle.done; } finally { await handle.close(); }
    expect(result).toMatchObject({ state: 'failed', error: expect.stringContaining(missing) }); expect(result.error).toMatch(/not its version number/); expect(result.error).not.toMatch(/exact|wrong version/i);
    expect(h.calls().filter(c => c.method === 'initialize')).toHaveLength(1); expect(h.calls().some(c => ['account/read', 'thread/start', 'turn/start'].includes(c.method))).toBe(false);
    expect((await h.adapter.models!(h.root)).length).toBeGreaterThan(0);
  });
  it('feature rule, second review (2026-11-11): the API-key route turns off the whole confined list, refuses one reported on, and names one no longer listed', async () => {
    const h = setup('codex', 'normal'), handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); }
    expect(h.calls().find(c => c.method === 'thread/start')?.params.config.features).toMatchObject({ daemon_auto_start: false, view_image: false, guardian_approval: false, workspace_dependencies: false, browser_use_external: false, multi_agent: false, code_mode_host: true });
    for (const name of ['daemon_auto_start', 'guardian_approval']) {
      const r = setup('codex', `enabled-${name}`), t = r.adapter.start(r.spec, r.sink);
      try { expect(await t.done).toMatchObject({ state: 'failed', error: expect.stringContaining(`Codex reports ${name} on after Lattice Aspect turned it off for this turn`) }); } finally { await t.close(); }
      expect(r.calls().some(c => c.method === 'turn/start')).toBe(false);
    }
    const u = setup('codex', 'unlisted-view_image'); let policy: any; u.sink.binding = (_id, p) => { policy = p; };
    const t = u.adapter.start(u.spec, u.sink); try { expect((await t.done).state).toBe('finished'); } finally { await t.close(); }
    expect(policy.runtime.features).toEqual({ notListed: ['view_image'] }); expect(policy.limitations.join('\n')).toMatch(/Codex no longer lists view_image/);
  });
  it('subagents (second review, 2026-11-11): what a subagent of this turn does is recorded in Runtime activity under it, its request refused; another thread stays out', async () => {
    for (const mode of ['subagent', 'subagent-collab'] as const) {
      const h = setup('codex', mode), handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); }
      const who = mode === 'subagent' ? 'Ada (explorer)' : 'subagent sub-2', notes = h.events.filter(e => e.kind === 'diagnostic').map(e => e.text);
      if (mode === 'subagent') expect(notes).toContain('Ada (explorer) started, a subagent of this agent\'s turn: what it does is recorded here');
      expect(notes).toContain(`${who}: ran npm test (exit 0)`);
      expect(notes).toContain(`${who}: changed ${path.join(h.root, 'sub-note.md')}`);
      expect(notes).toContain(`${who} asked for approval (item/commandExecution/requestApproval): refused, since Lattice Aspect answers only the agent's own turn; nothing was granted.`);
      expect(h.calls().find(c => c.id === 'sub-req')).toMatchObject({ error: { code: -32600 } });
      // never in the conversation, and nothing of a thread that is not this turn's subagent
      expect(h.events.some(e => e.kind !== 'diagnostic' && /npm test|sub-note/.test(JSON.stringify(e)))).toBe(false);
      expect(h.events.some(e => /not mine/.test(JSON.stringify(e)))).toBe(false);
      const change = h.events.find(e => e.detail?.type === 'fileChange' && e.detail?.subagent);
      expect(change).toMatchObject({ kind: 'diagnostic', detail: { subagent: { name: who }, phase: 'completed', changes: [{ path: path.join(h.root, 'sub-note.md') }] } });
    }
  });
  it('contract: the usage read needs account/rateLimits/read and a turn does not', async () => {
    const h = setup('codex', 'schema-no-ratelimits');
    await expect(h.adapter.rateLimits!(h.root)).rejects.toThrow(/the request account\/rateLimits\/read is not offered/);
    const handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); }
  });
  it('contract: a Codex that cannot write its schema, or names no release, is refused before account/read', async () => {
    for (const [mode, says] of [['schema-fails', /could not read this Codex's protocol schema/], ['no-version', /did not say which release it is/]] as const) {
      const h = setup('codex', mode), handle = h.adapter.start(h.spec, h.sink);
      try { expect(await handle.done).toMatchObject({ state: 'failed', error: expect.stringMatching(says) }); } finally { await handle.close(); }
      expect(h.calls().some(c => c.method === 'account/read')).toBe(false);
    }
  });
  it('a Codex never seen before (0.199.0, with features Lattice Aspect has not classified) runs: the policy carries its release, names the features and says its unread overrides are unmeasured', async () => {
    const ran: CodexRan[] = [], stop = onCodexVersionRan(r => ran.push(r));
    try {
      const h = setup('codex', 'newer-codex'); let policy: any; h.sink.binding = (_id, p) => { policy = p; };
      const handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); }
      expect(policy.version).toBe('codex-0.199.0/restricted-2'); expect(policy.runtime.features).toEqual({ unclassified: ['future_helper'] });
      expect(policy.limitations.join('\n')).toMatch(/not classified: future_helper\./); expect(policy.limitations.join('\n')).not.toMatch(/cli_daybreak/);
      expect(policy.limitations.join('\n')).toMatch(/Codex 0\.199\.0 does not report back web_search, notify, agents\.max_depth: .*measured on Codex 0\.160\.0, not on this release/);
      expect(h.events.some(e => e.kind === 'diagnostic' && /not classified: future_helper/.test(e.text))).toBe(true);
      expect(ran.filter(r => r.version === '0.199.0')).toHaveLength(1);
    } finally { stop(); }
  });
  it('round 3 Codex cancellation during deferred executable inspection cannot create a later process', async () => {
    const h = setup('codex', 'normal'), handle = h.adapter.start(h.spec, h.sink); await handle.interrupt(); await handle.close(); expect((await handle.done).state).toBe('failed'); expect(h.calls()).toEqual([]);
  });
  it.each(['claude', 'codex'] as const)('round 3 %s rejects executable-chain mutation during final asynchronous evidence check', async provider => {
    const h = setup(provider, 'normal'), file = path.join(h.root, `${provider}.cjs`); h.sink.beforeSubmit = async () => { fs.appendFileSync(file, '\n// changed while fresh evidence yielded\n'); };
    const handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('failed'); } finally { await handle.close(); } expect(h.calls().some(c => c.type === 'user' || c.method === 'turn/start')).toBe(false);
  });
  it.each(['claude', 'codex'] as const)('R-M2: %s child never receives synthetic injection, proxy or unapproved credentials', async provider => {
    const h = setup(provider, 'normal'), handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); }
    expect(h.calls().find(c => c.fixture === 'environment')?.injectionPresent).toEqual([]);
  });
  it.each(['no-account', 'api-account', 'no-auth-required', 'enabled-collab', 'enabled-js_repl', 'enabled-image_generation', 'missing-hook-warnings', 'hook-warning', 'missing-hook-errors', 'missing-plugin-installed', 'missing-plugin-enabled', 'missing-skill-errors'])('R-M2/M3 Codex %s refuses before input', async mode => {
    const h = setup('codex', mode), handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('failed'); } finally { await handle.close(); } expect(h.calls().some(c => c.method === 'turn/start')).toBe(false);
  });
  it('R-L10: 750 exact pre-ack events survive a finite buffer; overflow remains unknown', async () => {
    for (const mode of ['pre-ack-burst', 'pre-ack-overflow']) {
      const h = setup('codex', mode), handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe(mode === 'pre-ack-burst' ? 'finished' : 'unknown'); } finally { await handle.close(); }
      if (mode === 'pre-ack-burst') expect(h.events.filter(e => e.itemId === 'early-reply')).toHaveLength(750);
      expect(h.calls().filter(c => c.method === 'turn/start')).toHaveLength(1);
    }
  });
  it.each(['adaptive-history', 'oversized-item'])('R-L9: %s uses bounded read-only pages and reports indivisible oversize', async mode => {
    const h = setup('codex', mode); const result = await h.adapter.observe?.({ cwd: h.root, nativeId: 'saved-native', actionId: h.spec.actionId });
    expect(result?.acknowledged).toBe(mode === 'adaptive-history');
    if (mode === 'oversized-item') expect(result?.detail).toMatch(/Oversized native history item/);
    expect(h.calls().filter(c => c.method === 'thread/turns/list').map(c => c.params.limit)).toEqual(mode === 'adaptive-history' ? [10, 2] : [10, 2, 1]);
    expect(h.calls().some(c => ['turn/start', 'thread/resume'].includes(c.method))).toBe(false);
  });
  it('R-L11: immediate same-tick Claude cancellation never yields user input', async () => {
    const h = setup('claude', 'normal'), handle = h.adapter.start(h.spec, h.sink); await handle.interrupt(); expect((await handle.done).state).toBe('failed'); await handle.close(); expect(h.calls().some(c => c.type === 'user')).toBe(false);
  });
  it('original H7 residual: changed selected entrypoint after version preflight is refused', async () => {
    const h = setup('claude', 'preflight-swap'), handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('failed'); } finally { await handle.close(); } expect(h.calls().some(c => c.type === 'user')).toBe(false);
  });
  it('Codex accepts a 750-event burst immediately after acknowledgement without a false pre-ack overflow', async () => {
    const h = setup('codex', 'long'), handle = h.adapter.start(h.spec, h.sink);
    try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); }
    expect(h.events.filter(e => e.kind === 'text')).toHaveLength(751); expect(h.requests).toHaveLength(3);
  });
  // 2026-11-11: a build of another version is no longer refused (the owner: "Pinning to one version is not a solution"); a
  // build whose help lacks a flag the turn passes (claude-no-restricted) takes its place here, refused before input as well
  for (const mode of ['claude-no-restricted', 'missing-hooks', 'wrong-auth', 'wrong-model', 'wider-tools', 'unknown-tools']) it(`H7/H8 Claude ${mode} is refused before the real SDK yields any user input`, async () => {
    const h = setup('claude', mode), handle = h.adapter.start(h.spec, h.sink);
    try { expect((await handle.done).state).toBe('failed'); } finally { await handle.close(); }
    expect(h.calls().filter(c => c.type === 'user')).toHaveLength(0); expect(h.stages).not.toContain('submission-begun'); expect(h.acks()).toBe(0);
  });
  it('H7/H8 since 2026-11-11: a Claude build of another version runs; the build its init message reports is recorded', async () => {
    const h = setup('claude', 'wrong-version'), handle = h.adapter.start(h.spec, h.sink);
    try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); }
    expect(h.calls().filter(c => c.type === 'user')).toHaveLength(1);
    expect(h.events.some(e => e.kind === 'diagnostic' && /reported build 2\.1\.285 in its init message; its --version said 9\.9\.9/.test(e.text))).toBe(true);
  });
  it('M13: Stop while initialization is held never releases a later first input', async () => {
    const h = setup('claude', 'startup-delay'), handle = h.adapter.start(h.spec, h.sink);
    await waitFor(() => h.calls().some(c => c.request?.subtype === 'initialize')); await handle.interrupt();
    expect((await handle.done).state).toBe('failed'); const a = handle.close(), b = handle.close(); expect(a).toBe(b); await a;
    expect(h.calls().filter(c => c.type === 'user')).toHaveLength(0);
  });
  for (const [mode, state] of [['result-error', 'failed'], ['result-interrupted', 'interrupted'], ['result-unrelated', 'unknown']] as const) it(`L12: Claude ${mode} classifies the terminal result and exact user-message identity`, async () => {
    const h = setup('claude', mode), handle = h.adapter.start(h.spec, h.sink); try { const result = await handle.done; expect(result.state, JSON.stringify(result)).toBe(state); } finally { await handle.close(); }
    const calls = h.calls(), firstInput = calls.findIndex(c => c.type === 'user');
    for (const subtype of ['initialize', 'set_permission_mode', 'get_context_usage', 'mcp_status']) expect(calls.findIndex(c => c.request?.subtype === subtype)).toBeLessThan(firstInput);
    expect(calls.find(c => c.request?.subtype === 'get_context_usage')?.request.detail).toBe('summary');
    expect(h.events.filter(e => e.text === 'Claude turn usage')).toHaveLength(mode === 'result-unrelated' ? 0 : 1);
  });
  // Real-turn proof, 2026-11-20 (Claude Code 2.1.329): after Stop ended a background shell, the next turn's Claude Code first
  // answered that task's stored notification as a turn of its own (a result naming another message), then this message. That
  // first result is passed over before this turn's reply begins; after it began, a result naming another message is unknown.
  for (const [mode, state] of [['task-notification-first', 'finished'], ['task-notification-late', 'unknown']] as const) it(`L12: Claude ${mode}: a background task's notification turn before this message's`, async () => {
    const h = setup('claude', mode), handle = h.adapter.start(h.spec, h.sink); try { const result = await handle.done; expect(result.state, JSON.stringify(result)).toBe(state); } finally { await handle.close(); }
    expect(h.events.some(e => e.kind === 'diagnostic' && e.text === 'Claude\'s background task bq072xpye stopped.')).toBe(true);
    expect(h.events.filter(e => e.kind === 'diagnostic' && /first answered the notification of a background task/.test(e.text))).toHaveLength(mode === 'task-notification-first' ? 1 : 0);
    expect(h.events.filter(e => e.text === 'Claude turn usage')).toHaveLength(mode === 'task-notification-first' ? 1 : 0);
  });
  for (const mode of ['schema-no-reviewer', 'guardian', 'enabled-feature', 'callable-app', 'enabled-hook', 'enabled-plugin', 'enabled-skill']) it(`H7/M14/M15 Codex ${mode} fails before turn/start`, async () => {
    const h = setup('codex', mode), handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('failed'); } finally { await handle.close(); }
    expect(h.calls().filter(c => c.method === 'turn/start')).toHaveLength(0); expect(h.stages).not.toContain('submission-begun');
  });
  it('H6/M7/U6: resume avoids an 8.4 MB command/diff history and observation finds a clientId on page nine', async () => {
    const h = setup('codex', 'big-history'); h.spec.nativeId = 'saved-native';
    const handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); }
    expect(await h.adapter.observe?.({ cwd: h.root, nativeId: 'saved-native', actionId: h.spec.actionId })).toMatchObject({ acknowledged: true, execution: 'finished' });
    const calls = h.calls(); expect(calls.filter(c => c.method === 'thread/read').every(c => c.params.includeTurns === false)).toBe(true); expect(calls.find(c => c.method === 'thread/resume')?.params.excludeTurns).toBe(true);
    expect(calls.filter(c => c.method === 'thread/turns/list')).toHaveLength(9); expect(calls.filter(c => c.method === 'thread/turns/list').every(c => c.params.limit === 10 && c.params.itemsView === 'summary')).toBe(true);
    expect(calls.filter(c => c.method === 'initialize').every(c => c.params.capabilities.requestAttestation === false)).toBe(true); expect(calls.filter(c => c.method === 'turn/start')).toHaveLength(1);
  });
  it('M7: a bounded recent-history miss remains unknown rather than proof of non-delivery', async () => {
    const h = setup('codex', 'normal'); expect(await h.adapter.observe?.({ cwd: h.root, nativeId: 'native', actionId: h.spec.actionId })).toMatchObject({ acknowledged: false, execution: 'unknown' }); expect(h.calls().some(c => c.method === 'turn/start')).toBe(false);
  });
  it('L9: secret input is refused without persisting question content or collecting an answer', async () => {
    const h = setup('codex', 'secret-question'), handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); }
    expect(h.requests).toHaveLength(0); expect(JSON.stringify([h.events, h.raw])).not.toContain('SYNTHETIC_SECRET_QUESTION'); expect(h.calls().find(c => c.id === 'q1')?.error.code).toBe(-32602);
  });
  for (const mode of ['late-turn', 'early-terminal']) it(`L10: ${mode} only settles the exact submitted native turn`, async () => {
    const h = setup('codex', mode), handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); }
    if (mode === 'late-turn') { expect(h.calls().find(c => c.id === 'wrong-turn-request')?.error.code).toBe(-32600); expect(h.requests.map(r => r.itemId)).toContain('question'); }
    expect(h.calls().filter(c => c.method === 'turn/start')).toHaveLength(1);
  });
  it('L11: an unexpected model substitution visibly stops the turn without replay', async () => {
    const h = setup('codex', 'reroute'), handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('unknown'); } finally { await handle.close(); }
    expect(h.events.some(e => /substitution/.test(e.text))).toBe(true); expect(h.calls().filter(c => c.method === 'turn/start')).toHaveLength(1);
  });
  it('U4/L18: listed disabled MCP is not active; actual thread parent/fork provenance is retained', async () => {
    const h = setup('codex', 'disabled-mcp'), handle = h.adapter.start(h.spec, h.sink); try { expect((await handle.done).state).toBe('finished'); } finally { await handle.close(); }
    expect(h.calls().find(c => c.method === 'thread/start')?.params.config.mcp_servers.foreign.enabled).toBe(false);
    expect(h.calls().find(c => c.method === 'thread/fork')?.params).toMatchObject({ threadId: 'fixture-fork', attachToSource: true, config: { mcp_servers: { foreign: { enabled: false } } } });
    expect(h.identities[0]?.provenance).toEqual({ forkedFromId: 'fixture-fork', hostTools: [] });
    expect(h.calls().find(c => c.method === 'turn/start')?.params.threadId).toBe(h.identities[0].id);
    const old = setup('codex', 'disabled-mcp'), prior = old.adapter.start({ ...old.spec, nativeId: h.identities[0].id }, old.sink);
    try { expect((await prior.done).state).toBe('finished'); } finally { await prior.close(); }
    expect(old.calls().some(c => ['thread/start', 'thread/fork', 'thread/name/set'].includes(c.method))).toBe(false);
    expect(old.identities[0]?.provenance).toEqual({ parentThreadId: 'fixture-parent', forkedFromId: 'fixture-fork' });
  });
});
