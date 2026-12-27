import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { AntigravityManagedAdapter, agyReportedEfforts, nebulaConfigProblem, agyVersion, AGY_CONTRACT } from '../agents/managed/antigravity.js';
import type { VersionReport } from '../agents/managed/runtime-versions.js';
import type { EffectivePolicy } from '../../shared/unified.js';
import { addNebulaRules, nebulaRules, nebulaSessionSettings, projectHooks, NEBULA_DENY, type AntigravityPaths } from '../agents/managed/antigravity-settings.js';
import { RuntimeNotStarted, type RuntimeSink, type RuntimeSpec } from '../agents/managed/contract.js';
import { describeAccess, permissionOptions, permissionProblem } from '../../shared/access.js';
import { callsigns, setCrewNames } from '../../shared/identity.js';
import { testApp, tmpDir } from './helpers.js';
import { scopedAgentConfig } from '../orchestration/v2/live-bridges.js';
import { swarmLeadProtocol } from '../orchestration/v2/lead-tools.js';
import { AGY_HELP } from './fixtures/cli-help.js';

/**
 * Nebula (Gemini through the Antigravity CLI, 2026-10-25) with a stand-in `agy`: the init event, the message on stdin,
 * the deny rules in a stand-in settings file. Nothing here starts the real agy or reaches an account.
 */

// AOS_AGY_VERSION: the release --version prints; AOS_AGY_HELP_DROP: options left out of its help (printed on stderr, as
// agy does), comma-separated (2026-11-11, cli-checks.ts)
const STAND_IN = `
const fs = require('fs'), path = require('path');
const root = process.env.AOS_FIXTURE_ROOT, mode = process.env.AOS_AGY_MODE || 'ok', args = process.argv.slice(2);
const log = (x) => fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(x) + '\\n');
if (args[0] === '--version') { process.stdout.write((process.env.AOS_AGY_VERSION || '1.5.0') + '\\n'); process.exit(0); }
if (args[0] === '--help') { const drop = (process.env.AOS_AGY_HELP_DROP || '').split(',').filter(Boolean); process.stderr.write(${JSON.stringify(AGY_HELP)}.split('\\n').filter(l => !drop.includes(l.trim().split(' ')[0])).join('\\n') + '\\n'); process.exit(0); }
if (args[0] === 'models') { process.stdout.write('Fetching available models...\\ngemini-fixture-high\\tGemini Fixture (high, xhigh)\\ngemini-unknown-high\\tGemini Unknown (Thinking)\\n'); process.exit(0); }
log({ args, cwd: process.cwd() });
if (mode === 'early-stderr') {
  process.stderr.write('invalid model selection. API_');
  setTimeout(() => { process.stderr.end('KEY=synthetic-secret-91', () => process.exit(1)); }, 25);
  return;
}
const resumed = args.find(a => a.startsWith('--conversation='));
const id = resumed ? resumed.slice(15) : 'c0ffee00-1111-4222-8333-444455556666';
const out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
out({ event: 'init', conversation_id: id, init: { cwd: mode === 'cwd' ? 'C:\\\\elsewhere' : process.cwd(), tools: ['view_file', 'write_to_file', 'run_command'], permission_mode: mode === 'unsafe' || (mode !== 'stubborn' && args.includes('--dangerously-skip-permissions')) ? 'always-proceed' : 'request-review' } });
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  if (!input) return;
  log({ input });
  const m = JSON.parse(input.trim());
  if (mode === 'workspace-files') {
    const settings = args.find(a => a.startsWith('--settings='));
    const deny = settings ? JSON.parse(fs.readFileSync(settings.slice(11), 'utf8')).permissions.deny : [];
    const files = ['source.txt', 'data/marker.txt', 'indexes/marker.txt'].map(rel => {
      const file = path.resolve(rel);
      const blocked = action => deny.some(rule => {
        if (!rule.startsWith(action + '(') || !rule.endsWith(')')) return false;
        const root = rule.slice(action.length + 1, -1);
        const subpath = path.relative(root, file);
        return subpath === '' || (!path.isAbsolute(subpath) && subpath !== '..' && !subpath.startsWith('..' + path.sep));
      });
      const read = blocked('read_file') ? null : fs.readFileSync(file, 'utf8');
      const wrote = !blocked('read_file') && !blocked('write_file');
      if (wrote) fs.appendFileSync(file, ' edited');
      return { rel, read, wrote };
    });
    log({ files });
  }
  out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'ACTIVE', step_type: 'PLANNER_RESPONSE', text_delta: 'Read ' } });
  out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 1, state: 'DONE', step_type: 'VIEW_FILE', tool_name: 'view_file' } });
  if (mode === 'refused') process.stderr.write('run_command was soft-denied: no approval available\\n');
  if (mode !== 'api-failed') out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 2, state: 'DONE', step_type: 'PLANNER_RESPONSE', text_delta: 'done: ' + m.message.content[0].text.length } });
  if (mode === 'retried' || mode === 'api-failed') out({ event: 'result', result: { conversation_id: id, status: 'ERROR', error: 'API error (attempt 1): UNAVAILABLE (code 503): The service is currently unavailable.', usage: { input_tokens: 3, output_tokens: 2 } } });
  else out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'done', usage: { input_tokens: 3, output_tokens: 2 } } });
});
`;

const roots: string[] = [];
afterEach(() => { roots.splice(0); });

function setup(mode = 'ok', settings: unknown = { colorScheme: 'dark', permissions: { allow: ['command(git)'], deny: [...NEBULA_DENY] } }, env: Record<string, string> = {}) {
  // null: no settings file at all
  const root = tmpDir('aos-nebula-'); roots.push(root);
  const work = path.join(root, 'work'); fs.mkdirSync(work);
  const home = path.join(root, 'home'), paths: AntigravityPaths = { settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), customization: path.join(home, '.gemini', 'config') };
  fs.mkdirSync(path.dirname(paths.settings), { recursive: true }); fs.mkdirSync(paths.customization, { recursive: true });
  if (settings !== null) fs.writeFileSync(paths.settings, JSON.stringify(settings, null, 2));
  const script = path.join(root, 'agy-stand-in.cjs'); fs.writeFileSync(script, STAND_IN);
  const adapter = new AntigravityManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, paths, { ...process.env, AOS_FIXTURE_ROOT: root, AOS_AGY_MODE: mode, ...env });
  const calls = () => fs.existsSync(path.join(root, 'calls.jsonl')) ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  return { root, work, paths, adapter, calls };
}

function recorder() {
  const order: string[] = [], events: Array<{ kind: string; text: string }> = [];
  const completed: Array<string | undefined> = [], versions: VersionReport[] = [];
  let nativeId: string | undefined, policy: unknown;
  const sink: RuntimeSink = {
    identityPending: () => { order.push('pending'); },
    identified: (id) => { order.push(`identified:${id}`); },
    binding: (id, p) => { nativeId = id; policy = p; order.push('binding'); },
    stage: (s) => { order.push(s); },
    acknowledged: (t) => { order.push(`ack:${t.split(':')[0]}`); },
    event: (e) => { events.push({ kind: e.kind, text: e.text }); },
    messageCompleted: id => { completed.push(id); },
    request: () => { throw new Error('Nebula never raises a request'); },
    resolved: () => undefined,
    runtimeVersion: (report) => { versions.push(report); },
  };
  return { sink, order, events, completed, versions, native: () => nativeId, policy: () => policy as EffectivePolicy | undefined };
}

const spec = (cwd: string, extra: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd, text: 'Please review the README.', config: { model: 'gemini-fixture-high', policy: 'review', access: 'restricted', trustRuntime: true }, ...extra });

describe('agy: what it can do, in place of a version pin (2026-11-11)', () => {
  it('reads its version as it prints it, and every option the adapter passes is declared in AGY_CONTRACT', async () => {
    expect(agyVersion('1.5.3\r\n')).toBe('1.5.3');
    expect(agyVersion('')).toBeUndefined();
    // every kind of turn's command line uses only what the contract declares, so the check and the code cannot drift
    const { adapter, work, calls } = setup();
    const kinds: Array<RuntimeSpec['config']> = [
      { model: 'gemini-fixture-high', policy: 'review', access: 'restricted', trustRuntime: true },
      { model: '', policy: 'workspace', access: 'restricted', trustRuntime: true, effort: 'high' },
      { model: '', policy: 'review', access: 'standard', network: 'on', trustRuntime: true },
      { model: '', policy: 'workspace', access: 'standard', network: 'on', approvals: 'trusted', grants: ['skills'], trustRuntime: true },
    ];
    for (const config of kinds) { const h = adapter.start(spec(work, { config, nativeId: 'c0ffee00-1111-4222-8333-444455556666' }), recorder().sink); try { expect(await h.done).toMatchObject({ state: 'finished' }); } finally { await h.close(); } }
    const used = calls().filter(c => c.args).flatMap(c => c.args as string[]).filter(a => a.startsWith('--')).map(a => a.split('=')[0]!);
    expect(new Set(used)).toEqual(new Set(['--output-format', '--input-format', '--print-timeout', '--sandbox', '--mode', '--model', '--conversation', '--effort', '--settings', '--disable-slash-commands', '--dangerously-skip-permissions']));
    expect(used.filter(f => !AGY_CONTRACT.flags['']!.includes(f))).toEqual([]);
  }, 90_000);

  it('a release it has not seen runs: agy 1.6.0 with everything in its help takes the turn, and its policy says what was not measured on it', async () => {
    const { work, adapter } = setup('ok', undefined, { AOS_AGY_VERSION: '1.6.0' });
    const r = recorder();
    const handle = adapter.start(spec(work), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const policy = r.policy()!;
    expect(policy.version).toBe('agy-1.6.0/nebula-2');
    expect(policy.runtime).toMatchObject({ reportedVersion: '1.6.0', unconfirmed: ['agy reading the four deny rules from your settings file and applying them to a headless turn', '--sandbox restricting its terminal'] });
    expect(policy.runtime.unmeasured).toMatchObject({ on: '1.6.0', measuredOn: ['1.5.0', '1.5.3'] });
    expect(policy.limitations[0]).toMatch(/^Not measured on agy 1\.6\.0 \(these were measured on 1\.5\.0 and 1\.5\.3\)/);
    // reported once its input has gone, with its checks
    expect(r.versions).toEqual([{ runtime: 'antigravity', binary: expect.stringMatching(/agy-stand-in\.cjs$/), version: '1.6.0', checks: { result: 'passed' } }]);
    expect(r.order.indexOf('submission-begun')).toBeGreaterThan(r.order.indexOf('binding'));
  }, 90_000);

  it('on a measured release nothing is said to be unconfirmed', async () => {
    const { work, adapter } = setup('ok', undefined, { AOS_AGY_VERSION: '1.5.3' });
    const r = recorder();
    const handle = adapter.start(spec(work), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(r.policy()!.runtime.unconfirmed).toBeUndefined();
    expect(r.policy()!.limitations.join(' ')).not.toMatch(/Not measured on/);
  }, 90_000);

  it('a release whose help lacks an option the turn uses is refused before agy starts, naming the option; another turn that does not use it runs', async () => {
    const { work, adapter, calls } = setup('ok', undefined, { AOS_AGY_VERSION: '1.6.0', AOS_AGY_HELP_DROP: '--sandbox' });
    const r = recorder();
    const refused = adapter.start(spec(work), r.sink);
    try { expect(await refused.done).toEqual({ state: 'failed', error: 'agy 1.6.0 does not list --sandbox (the sandbox of its terminal), which Lattice Aspect passes to keep this agent\'s restrictions, so this agent cannot run on it as configured. Nothing was sent.' }); } finally { await refused.close(); }
    expect(r.order).not.toContain('submission-begun');
    expect(calls()).toEqual([]);
    // recorded as this release seen with its checks failed, no turn counted
    expect(r.versions).toEqual([{ runtime: 'antigravity', binary: expect.any(String), version: '1.6.0', checks: { result: 'missing', missing: ['--sandbox'] }, refused: true, reason: expect.stringMatching(/^agy 1\.6\.0 does not list --sandbox/) }]);
    // the kept help decides the next start at once, synchronously, with the same words
    expect(() => adapter.start(spec(work), recorder().sink)).toThrow(/does not list --sandbox/);
    // Standard Local passes no --sandbox: it runs on the same binary
    const r2 = recorder();
    const ok = adapter.start(spec(work, { config: { model: '', policy: 'review', access: 'standard', network: 'on', trustRuntime: true } }), r2.sink);
    try { expect(await ok.done).toMatchObject({ state: 'finished' }); } finally { await ok.close(); }
  }, 90_000);

  it('a release that prints no version is refused before it starts', async () => {
    const { work, adapter } = setup('ok', undefined, { AOS_AGY_VERSION: ' ' });
    const handle = adapter.start(spec(work), recorder().sink);
    try { expect(await handle.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/^agy did not report a version/) }); } finally { await handle.close(); }
  }, 60_000);
});

describe('Nebula with a stand-in agy', () => {
  it.each([false, true])('keeps nested app stores out of restricted file operations with bridge=%s', async (bridged) => {
    const ownerRules = { permissions: { deny: [...NEBULA_DENY, 'write_file(private.txt)'], allow: ['read_file(*)'] } };
    const { root, work, adapter, calls, paths } = setup('workspace-files', ownerRules);
    const other = path.join(root, 'other');
    for (const dir of [work, other]) {
      fs.mkdirSync(path.join(dir, 'data'), { recursive: true }); fs.mkdirSync(path.join(dir, 'indexes'));
      for (const rel of ['source.txt', 'data/marker.txt', 'indexes/marker.txt']) fs.writeFileSync(path.join(dir, rel), rel);
    }
    const protectedRoots = [path.join(work, 'data'), path.join(work, 'indexes'), path.join(work, 'data', 'backups')];
    const config = { model: 'gemini-fixture-high', policy: 'workspace', access: 'restricted', trustRuntime: true } as const;
    const bridge = { name: 'agentic_os_tools', command: process.execPath, args: [], env: {}, folder: path.join(root, 'bridge') };
    for (const cwd of [work, other]) {
      const h = adapter.start(spec(cwd, { config, protectedRoots, ...(bridged ? { toolBridge: bridge } : {}) }), recorder().sink);
      try { expect(await h.done).toMatchObject({ state: 'finished' }); } finally { await h.close(); }
    }
    expect(calls().filter(c => c.files).map(c => c.files)).toEqual([
      [{ rel: 'source.txt', read: 'source.txt', wrote: true }, { rel: 'data/marker.txt', read: null, wrote: false }, { rel: 'indexes/marker.txt', read: null, wrote: false }],
      ['source.txt', 'data/marker.txt', 'indexes/marker.txt'].map(rel => ({ rel, read: rel, wrote: true })),
    ]);
    const [launch] = calls();
    const settings = JSON.parse(fs.readFileSync(launch.args.find((a: string) => a.startsWith('--settings=')).slice(11), 'utf8'));
    for (const dir of protectedRoots.slice(0, 2)) {
      const name = dir.replace(/\\/g, '/');
      expect(settings.permissions.deny).toEqual(expect.arrayContaining([`read_file(${name})`, `write_file(${name})`]));
    }
    expect(settings.permissions.deny.includes('mcp(*)')).toBe(!bridged);
    expect(JSON.parse(fs.readFileSync(paths.settings, 'utf8'))).toEqual(ownerRules);
  }, 25_000);

  // 2026-11-12, live: four turns in a row answered and were each recorded failed. agy ended them with status ERROR and
  // "API error (attempt 1): UNAVAILABLE (code 503)": one attempt's failure, reported after a later attempt had answered.
  it('a turn whose answer arrived is finished although agy ends it reporting one attempt\'s API error; with no answer it is the failure agy reports', async () => {
    const ok = setup('retried'), r = recorder();
    const handle = ok.adapter.start(spec(ok.work), r.sink);
    let done; try { done = await handle.done; } finally { await handle.close(); }
    expect(done).toMatchObject({ state: 'finished' }); expect(done.error).toBeUndefined();
    const bad = setup('api-failed'), r2 = recorder();
    const failing = bad.adapter.start(spec(bad.work), r2.sink);
    try { expect(await failing.done).toMatchObject({ state: 'failed', error: expect.stringContaining('API error (attempt 1)') }); } finally { await failing.close(); }
  });
  it('names the conversation and checks the policy before the message is written, then streams the turn', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder();
    const handle = adapter.start(spec(work), r.sink);
    // Pause everything's cancel level (upgrade plan 1.2) asks only what a runtime itself offers. agy offers nothing, says
    // so, and refuses; the refusal stops nothing, and the turn finishes as it would have.
    expect(handle.cooperativeStop).toBe(false);
    await expect(handle.interrupt({ cooperative: true })).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('Nothing was stopped.') });
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const id = 'c0ffee00-1111-4222-8333-444455556666';
    // identity and the checked policy come before input; input before the acknowledgement
    expect(r.order).toEqual(['preflight', 'pending', `identified:${id}`, 'binding', 'ready', 'submission-begun', `ack:${id}`, 'acknowledged']);
    expect(r.policy()).toMatchObject({ runtime: { access: 'restricted', mode: 'plan', permissionMode: 'request-review', network: 'off', deny: [...NEBULA_DENY] } });
    const [launch, sent] = calls();
    expect(launch.args).toEqual(expect.arrayContaining(['--output-format=stream-json', '--input-format=stream-json', '--sandbox', '--mode=plan', '--model=gemini-fixture-high']));
    expect(launch.args.some((a: string) => a.includes('dangerously'))).toBe(false);
    expect(JSON.parse(sent.input)).toEqual({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Please review the README.' }] } });
    expect(r.events.filter(e => e.kind === 'text').map(e => e.text).join('')).toBe('Read done: 25');
    expect(r.completed).toEqual(['step-2']);
    expect(r.events.some(e => e.kind === 'tool' && e.text === 'view_file')).toBe(true);
    // the next turn continues the same conversation
    const r2 = recorder();
    const again = adapter.start(spec(work, { nativeId: id, config: { model: '', policy: 'workspace', access: 'restricted', trustRuntime: true } }), r2.sink);
    try { expect(await again.done).toMatchObject({ state: 'finished' }); } finally { await again.close(); }
    expect(r2.order).not.toContain('pending');
    expect(calls()[2].args).toEqual(expect.arrayContaining([`--conversation=${id}`, '--mode=accept-edits']));
    // the first owned runtime of a run starts the Windows job broker, which can take a while on a busy PC
  }, 90_000);

  it('writes nothing when agy reports a mode that runs tools without review, or another folder', async () => {
    for (const mode of ['unsafe', 'cwd']) {
      const { work, adapter, calls } = setup(mode);
      const r = recorder();
      const handle = adapter.start(spec(work), r.sink);
      const result = await handle.done; await handle.close();
      expect(result.state).toBe('failed');
      expect(result.error).toMatch(mode === 'unsafe' ? /always-proceed/ : /different working folder/);
      expect(r.order).not.toContain('submission-begun');
      expect(calls().filter(c => 'input' in c)).toEqual([]);
    }
  });

  it('reports headless refusals from stderr as diagnostics', async () => {
    const { work, adapter } = setup('refused');
    const r = recorder();
    const handle = adapter.start(spec(work), r.sink);
    await handle.done; await handle.close();
    expect(r.events.some(e => e.kind === 'diagnostic' && /soft-denied/.test(e.text))).toBe(true);
  });

  it('records the complete startup refusal across chunks and hides its secret before passing it to the guide', async () => {
    const { work, adapter } = setup('early-stderr'), r = recorder();
    const handle = adapter.start(spec(work), r.sink);
    try { expect((await handle.done).state).toBe('failed'); } finally { await handle.close(); }
    expect(r.events).toContainEqual({ kind: 'diagnostic', text: 'invalid model selection. API_KEY=[redacted]' });
    expect(JSON.stringify(r.events)).not.toContain('synthetic-secret-91');
    expect(r.order).not.toContain('submission-begun');
  });

  it('refuses to start without its deny rules, with hooks, or with a configuration it cannot enforce', () => {
    const missing = setup('ok', { permissions: { deny: ['command(*)'] } });
    expect(() => missing.adapter.start(spec(missing.work), recorder().sink)).toThrow(RuntimeNotStarted);
    expect(() => missing.adapter.start(spec(missing.work), recorder().sink)).toThrow(/read_url\(\*\), execute_url\(\*\), mcp\(\*\)/);
    const wide = setup('ok', { allowNonWorkspaceAccess: true, permissions: { deny: [...NEBULA_DENY] } });
    expect(() => wide.adapter.start(spec(wide.work), recorder().sink)).toThrow(/allowNonWorkspaceAccess/);
    const proceed = setup('ok', { toolPermission: 'always-proceed', permissions: { deny: [...NEBULA_DENY] } });
    expect(() => proceed.adapter.start(spec(proceed.work), recorder().sink)).toThrow(/toolPermission/);
    const hooked = setup();
    fs.writeFileSync(path.join(hooked.paths.customization, 'hooks.json'), '{}');
    expect(() => hooked.adapter.start(spec(hooked.work), recorder().sink)).toThrow(/hooks/);
    const local = setup();
    fs.mkdirSync(path.join(local.work, '.agents')); fs.writeFileSync(path.join(local.work, '.agents', 'hooks.json'), '{}');
    expect(() => local.adapter.start(spec(local.work), recorder().sink)).toThrow(/can run commands outside its rules/);
    const ok = setup();
    expect(() => ok.adapter.start(spec(ok.work, { config: { model: 'x', policy: 'review', access: 'restricted', network: 'on', trustRuntime: true } }), recorder().sink)).toThrow(/network stays off/);
    expect(() => ok.adapter.start(spec(ok.work, { images: ['x.png'] }), recorder().sink)).toThrow(/images/);
    expect(missing.calls()).toEqual([]);
  });

  it('adds only the missing rules when asked, keeps every other setting and saves a copy first', () => {
    const { paths } = setup('ok', { colorScheme: 'dark', trustedWorkspaces: ['C:\\Dev'], permissions: { allow: ['command(git)'], deny: ['write_file(.git/)', 'command(*)'] } });
    expect(nebulaRules(paths)).toMatchObject({ ok: false, missing: ['read_url(*)', 'execute_url(*)', 'mcp(*)'] });
    expect(addNebulaRules(paths)).toEqual({ ok: true, missing: [], problems: [], file: paths.settings });
    expect(JSON.parse(fs.readFileSync(paths.settings, 'utf8'))).toEqual({ colorScheme: 'dark', trustedWorkspaces: ['C:\\Dev'], permissions: { allow: ['command(git)'], deny: ['write_file(.git/)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] } });
    expect(JSON.parse(fs.readFileSync(`${paths.settings}.before-agentic-os.bak`, 'utf8')).permissions.deny).toEqual(['write_file(.git/)', 'command(*)']);
    // a second time changes nothing
    const before = fs.readFileSync(paths.settings, 'utf8');
    addNebulaRules(paths);
    expect(fs.readFileSync(paths.settings, 'utf8')).toBe(before);
    // no settings file at all: it is created with the rules alone
    const fresh = setup('ok', null);
    expect(addNebulaRules(fresh.paths).ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(fresh.paths.settings, 'utf8'))).toEqual({ permissions: { deny: [...NEBULA_DENY] } });
  });

  it('lists its models from agy', async () => {
    const { work, adapter } = setup();
    expect(await adapter.models(work)).toEqual([
      { id: 'gemini-fixture-high', label: 'Gemini Fixture (high, xhigh)', efforts: ['high', 'xhigh'], images: false },
      { id: 'gemini-unknown-high', label: 'Gemini Unknown (Thinking)', efforts: [], images: false },
    ]);
    expect(agyReportedEfforts('Gemini New (minimal, xhigh)')).toEqual(['minimal', 'xhigh']);
    for (const label of ['Gemini Unknown', 'Gemini Preview (Preview)', 'Gemini Thinking (Thinking)', 'Gemini High (High)']) expect(agyReportedEfforts(label)).toEqual([]);
  });
});

/** Standard Local (2026-11-08): his own agy, no sandbox, the four rules lifted per session, locations as workspace folders. */
describe('Nebula Standard Local with a stand-in agy', () => {
  const standard = (cwd: string, extra: Partial<RuntimeSpec['config']> = {}, more: Partial<RuntimeSpec> = {}): RuntimeSpec => spec(cwd, { config: { model: 'gemini-fixture-high', policy: 'workspace', access: 'standard', network: 'on', trustRuntime: true, ...extra }, ...more });

  it('keeps source app stores readable while denying edits below Trusted', async () => {
    const { root, work, adapter, calls } = setup('workspace-files');
    const other = path.join(root, 'other'), files = ['source.txt', 'data/marker.txt', 'indexes/marker.txt'];
    for (const cwd of [work, other]) {
      for (const folder of ['data', 'indexes']) fs.mkdirSync(path.join(cwd, folder), { recursive: true });
      for (const file of files) fs.writeFileSync(path.join(cwd, file), file);
    }
    const protectedRoots = ['data', 'indexes'].map(folder => path.join(work, folder));
    const cases = [{ cwd: work, approvals: 'scoped' }, { cwd: other, approvals: 'scoped' }, { cwd: work, approvals: 'trusted' }] as const;
    for (const { cwd, approvals } of cases) {
      const turn = adapter.start(standard(cwd, { approvals }, { protectedRoots }), recorder().sink);
      try { expect(await turn.done).toMatchObject({ state: 'finished' }); } finally { await turn.close(); }
    }
    const launches = calls().filter(c => c.args);
    for (const [i, launch] of launches.entries()) {
      const settingsFile = launch.args.find((arg: string) => arg.startsWith('--settings=')).slice('--settings='.length);
      const rules = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).permissions.deny;
      for (const dir of protectedRoots) {
        const target = dir.replace(/\\/g, '/');
        expect(rules).not.toContain(`read_file(${target})`);
        expect(rules.includes(`write_file(${target}/)`)).toBe(i === 0);
      }
    }
    const [source, ordinary, trusted] = calls().filter(c => c.files).map(c => c.files);
    expect(source).toEqual(files.map((rel, i) => ({ rel, read: rel, wrote: i === 0 })));
    expect(ordinary).toEqual(files.map(rel => ({ rel, read: rel, wrote: true })));
    expect(trusted).toEqual(files.map((rel, i) => ({ rel, read: i === 0 ? 'source.txt edited' : rel, wrote: true })));
  });

  it('runs without --sandbox, lifts only Lattice Aspect\'s rules through --settings, adds locations with --add-dir and keeps the rest of the file', async () => {
    const { root, work, adapter, calls } = setup('ok', { permissions: { allow: ['command(git)'], deny: ['write_file(.git/)', ...NEBULA_DENY] } });
    const extra = path.join(root, 'extra'); fs.mkdirSync(extra);
    const r = recorder();
    const handle = adapter.start(standard(work, { locations: [{ path: extra, write: true }] }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const [launch] = calls();
    expect(launch.args).not.toContain('--sandbox');
    expect(launch.args).not.toContain('--dangerously-skip-permissions');
    expect(launch.args).toEqual(expect.arrayContaining(['--mode=accept-edits', `--add-dir=${extra}`]));
    const settingsArg = launch.args.find((a: string) => a.startsWith('--settings='));
    expect(settingsArg).toBeDefined();
    // no tool group ticked and no MCP server named: his own rule kept, the four lifted, every group denied for the turn
    expect(JSON.parse(fs.readFileSync(settingsArg.slice('--settings='.length), 'utf8'))).toEqual({ permissions: { deny: ['write_file(.git/)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] } });
    expect(launch.args).toContain('--disable-slash-commands');
    expect(r.policy()).toMatchObject({ runtime: { access: 'standard', mode: 'accept-edits', permissionMode: 'request-review', sandbox: 'none', network: 'on', approvals: 'scoped', lifted: [...NEBULA_DENY], allow: [], slash: false, addDirs: [extra] }, verified: 'documented' });
    expect((r.policy() as { enforcement: string[] }).enforcement.join(' ')).toMatch(/lifted/);
    expect((r.policy() as { enforcement: string[] }).enforcement.join(' ')).toMatch(/--add-dir/);
  });

  it('forwards an explicit pair, including an old model id that looks like an effort, for agy to decide', async () => {
    const { work, adapter, calls } = setup();
    const handle = adapter.start(standard(work, { model: 'gemini-4-neon-high', effort: 'medium' }), recorder().sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls()[0]!.args).toContain('--model=gemini-4-neon-high');
    expect(calls()[0]!.args).toContain('--effort=medium');
  });

  it('Trusted is --dangerously-skip-permissions, confirmed as always-proceed before input; a stubborn agy sends nothing', async () => {
    const ok = setup();
    const r = recorder();
    const handle = ok.adapter.start(standard(ok.work, { approvals: 'trusted' }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(ok.calls()[0].args).toContain('--dangerously-skip-permissions');
    expect(r.policy()).toMatchObject({ runtime: { access: 'standard', permissionMode: 'always-proceed', approvals: 'trusted' } });
    // a Trusted reviewer: since 2026-11-12 its Edit role's mode (accept-edits, no plan mode) with the same flag, always-proceed
    // confirmed the same way (the owner: every tool in every role)
    const review = setup(), r3 = recorder();
    const h3 = review.adapter.start(standard(review.work, { policy: 'review', approvals: 'trusted' }), r3.sink);
    try { expect(await h3.done).toMatchObject({ state: 'finished' }); } finally { await h3.close(); }
    expect(review.calls()[0].args).toEqual(expect.arrayContaining(['--mode=accept-edits', '--dangerously-skip-permissions']));
    expect(review.calls()[0].args).not.toContain('--mode=plan');
    expect(r3.policy()).toMatchObject({ runtime: { mode: 'accept-edits', permissionMode: 'always-proceed', approvals: 'trusted' } });
    const stubborn = setup('stubborn');
    const r2 = recorder();
    const h2 = stubborn.adapter.start(standard(stubborn.work, { approvals: 'trusted' }), r2.sink);
    const result = await h2.done; await h2.close();
    expect(result).toMatchObject({ state: 'failed' });
    expect(result.error).toMatch(/instead of always-proceed/);
    expect(stubborn.calls().filter(c => 'input' in c)).toEqual([]);
  });

  it('needs none of the Project Restricted rules: it runs with the rules missing and with hooks in place', async () => {
    const { work, adapter, calls, paths } = setup('ok', { permissions: { deny: ['write_file(.git/)'] } });
    fs.writeFileSync(path.join(paths.customization, 'hooks.json'), '{}');
    const r = recorder();
    const handle = adapter.start(standard(work), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls()[0].args.some((a: string) => a.startsWith('--settings='))).toBe(true);
    expect(r.policy()).toMatchObject({ runtime: { lifted: [], deny: ['write_file(.git/)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] } });
    // Project Restricted still refuses both
    expect(() => adapter.start(spec(work), recorder().sink)).toThrow(/missing|hooks/);
  });

  it('OR-9 gives Trusted Gemini edit access to the attachment copy', async () => {
    const { root, work, adapter, calls } = setup();
    const files = path.join(root, 'attachments'); fs.mkdirSync(files);
    const h = adapter.start(standard(work, { approvals: 'trusted' }, { attachmentRoots: [files] }), recorder().sink);
    try { expect(await h.done).toMatchObject({ state: 'finished' }); } finally { await h.close(); }
    const [launch] = calls();
    expect(launch.args).toContain(`--add-dir=${files}`);
    expect(launch.args).toContain('--dangerously-skip-permissions');
    const file = launch.args.find((a: string) => a.startsWith('--settings=')).slice('--settings='.length);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).permissions.deny).not.toContain(`write_file(${files.replace(/\\/g, '/')}/)`);
  });

  it('tool boxes and named MCP servers become per-session rules; attachment folders join its workspace (2026-11-08)', async () => {
    const { root, work, adapter, calls, paths } = setup();
    fs.writeFileSync(path.join(paths.customization, 'mcp_config.json'), JSON.stringify({ mcpServers: { maya: { command: 'python.exe', args: ['-m', 'maya_mcp'] }, blender: { serverUrl: 'http://127.0.0.1:9876/mcp' }, off: { command: 'x', disabled: true } } }));
    const files = path.join(root, 'attachments'); fs.mkdirSync(files);
    const r = recorder();
    const handle = adapter.start(standard(work, { grants: ['shell', 'skills'], mcp: ['maya'] }, { attachmentRoots: [files] }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const [launch] = calls();
    expect(launch.args).not.toContain('--disable-slash-commands');
    expect(launch.args).toContain(`--add-dir=${files}`);
    const file = launch.args.find((a: string) => a.startsWith('--settings=')).slice('--settings='.length);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ permissions: { deny: ['read_url(*)', 'execute_url(*)', 'mcp(blender/*)', 'mcp(off/*)', `write_file(${files.replace(/\\/g, '/')}/)`], allow: ['command(*)', 'mcp(maya/*)'] } });
    expect(r.policy()).toMatchObject({ runtime: { grants: ['shell', 'skills'], slash: true, mcpServers: ['maya'], allow: ['command(*)', 'mcp(maya/*)'], addDirs: [files] } });
    expect((r.policy() as { enforcement: string[] }).enforcement.join(' ')).toMatch(/allowed command\(\*\), mcp\(maya\/\*\)/);
    // the same choices, read straight from the settings helper
    const s = nebulaSessionSettings(paths, { grants: ['web'], mcp: [], knownServers: ['maya'] });
    expect(s).toMatchObject({ allow: ['read_url(*)', 'execute_url(*)'], deny: ['command(*)', 'mcp(*)'], slash: false, lifted: [...NEBULA_DENY] });
  });

  it('refuses what Standard Local cannot do, before anything starts', () => {
    const { work, adapter, calls } = setup();
    expect(() => adapter.start(standard(work, { network: 'off' }), recorder().sink)).toThrow(/cannot be kept off/);
    expect(() => adapter.start(standard(work, { approvals: 'ask' }), recorder().sink)).toThrow(/cannot ask/);
    expect(calls()).toEqual([]);
  });

  it('a read-only location (2026-11-10) joins its workspace with its edits denied for the turn; a Review agent gets folders at all', async () => {
    const { root, work, adapter, calls } = setup('ok', { permissions: { deny: ['write_file(.git/)', ...NEBULA_DENY] } });
    const docs = path.join(root, 'docs'), out = path.join(root, 'out'); fs.mkdirSync(docs); fs.mkdirSync(out);
    const r = recorder();
    const handle = adapter.start(standard(work, { locations: [{ path: docs, write: false }, { path: out, write: true }] }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const [launch] = calls();
    expect(launch.args).toEqual(expect.arrayContaining([`--add-dir=${docs}`, `--add-dir=${out}`]));
    const rule = `write_file(${docs.replace(/\\/g, '/')}/)`;
    // the read-only folder's edits are denied for this session only; the writable one has no such rule
    expect(JSON.parse(fs.readFileSync(launch.args.find((a: string) => a.startsWith('--settings=')).slice('--settings='.length), 'utf8')).permissions.deny).toEqual(['write_file(.git/)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)', rule]);
    expect(r.policy()).toMatchObject({ runtime: { addDirs: [docs, out], readOnlyDirs: [docs] } });
    const policy = r.policy() as { enforcement: string[]; limitations: string[] };
    expect(policy.enforcement.join(' ')).toContain(`Read-only locations: ${docs}; edits there denied for this turn by ${rule}`);
    expect(policy.limitations.join(' ')).toMatch(/not measured: a read-only location may still be edited/);
    // a reviewer: the folder joins its workspace in plan mode, with the same rule
    const review = recorder();
    const h2 = adapter.start(standard(work, { policy: 'review', locations: [{ path: docs, write: false }] }), review.sink);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    expect(calls().filter(c => c.args)[1].args).toEqual(expect.arrayContaining(['--mode=plan', `--add-dir=${docs}`]));
    expect((review.policy() as { enforcement: string[] }).enforcement.join(' ')).toMatch(/plan mode refuses edits anyway/);
    // an agent with no locations has no such rule (as before)
    const plain = recorder();
    const h3 = adapter.start(standard(work), plain.sink);
    try { await h3.done; } finally { await h3.close(); }
    expect(calls().filter(c => c.args)[2].args.some((a: string) => a.startsWith('--add-dir='))).toBe(false);
    expect(plain.policy()).not.toMatchObject({ runtime: { readOnlyDirs: expect.anything() } });
  });

  it('is offered beside Project Restricted', async () => {
    const { adapter } = setup('ok', { permissions: { deny: [] } });
    expect(await adapter.access()).toEqual([
      expect.objectContaining({ mode: 'restricted', available: false }),
      { provider: 'antigravity', mode: 'standard', available: true },
    ]);
  });
});

describe('Nebula in the shared permission rules', () => {
  it('offers Project Restricted, network off and no approvals, and says what it cannot do', () => {
    const o = permissionOptions('antigravity', 'restricted', { provider: 'antigravity', mode: 'restricted', available: true });
    expect(o.network.filter(c => c.available).map(c => c.value)).toEqual(['off']);
    expect(o.approvals.filter(c => c.available).map(c => c.value)).toEqual(['scoped']);
    expect(permissionProblem('antigravity', { policy: 'review', network: 'on' })).toMatch(/blocked by rules in your Gemini settings/);
    expect(nebulaConfigProblem({ model: '', policy: 'workspace', role: 'test', trustRuntime: true })).toMatch(/review or edit/);
    expect(nebulaConfigProblem({ model: '', policy: 'workspace', trustRuntime: true })).toBeUndefined();
    const summary = describeAccess({ provider: 'antigravity', config: { policy: 'workspace' }, cwd: 'C:\\work' });
    expect(summary).toMatchObject({ mode: 'restricted', reads: 'folder', network: 'off', writes: ['C:\\work'] });
    expect(summary.limits.join(' ')).toMatch(/can't ask for approval, can't be interrupted partway through a step/);
  });

  it('Standard Local (2026-11-08) offers network on, Within scope and Trusted, locations, and says what stays refused', () => {
    const o = permissionOptions('antigravity', 'standard', { provider: 'antigravity', mode: 'standard', available: true });
    expect(o.network.filter(c => c.available).map(c => c.value)).toEqual(['on']);
    expect(o.network.find(c => c.value === 'off')?.reason).toMatch(/can't keep it offline/);
    expect(o.approvals.filter(c => c.available).map(c => c.value)).toEqual(['scoped', 'trusted']);
    // read-only locations since 2026-11-10, with what keeps them read only said as it stands
    expect(o.locations).toMatchObject({ read: true, write: true });
    expect(o.locations.note).toMatch(/Review role, edits there are refused.*hasn't been tested yet.*might still edit/);
    // network off is not a choice there; a read-only location is, for Review too, and a writable one still needs Edit
    expect(permissionProblem('antigravity', { policy: 'workspace', access: 'standard' })).toMatch(/can't keep it offline/);
    expect(permissionProblem('antigravity', { policy: 'workspace', access: 'standard', network: 'on', locations: [{ path: 'C:\\x', write: false }] })).toBeUndefined();
    expect(permissionProblem('antigravity', { policy: 'review', access: 'standard', network: 'on', locations: [{ path: 'C:\\x', write: false }] })).toBeUndefined();
    expect(permissionProblem('antigravity', { policy: 'review', access: 'standard', network: 'on', locations: [{ path: 'C:\\x', write: true }] })).toMatch(/role that writes/);
    // Project Restricted keeps its folder only
    expect(permissionProblem('antigravity', { policy: 'review', access: 'restricted', locations: [{ path: 'C:\\x', write: false }] })).toMatch(/Read-only folders don't apply/);
    const reading = describeAccess({ provider: 'antigravity', config: { policy: 'review', access: 'standard', network: 'on', locations: [{ path: 'C:\\x', write: false }] }, cwd: 'C:\\work' });
    expect(reading).toMatchObject({ readOnly: ['C:\\x'], writes: [], locations: [{ path: 'C:\\x', write: false }] });
    expect(reading.limits.join(' ')).toMatch(/In Review, edits ask first, so they're refused/);
    expect(describeAccess({ provider: 'antigravity', config: { policy: 'workspace', access: 'standard', network: 'on', locations: [{ path: 'C:\\x', write: false }] }, cwd: 'C:\\work' }).limits.join(' ')).toMatch(/hasn't been tested yet, and it may not cover every way Gemini can edit/);
    expect(permissionProblem('antigravity', { policy: 'workspace', access: 'standard', network: 'on', approvals: 'trusted', locations: [{ path: 'C:\\x', write: true }] })).toBeUndefined();
    // Trusted in any role since 2026-11-10 (the owner: "Why do we keep limiting Codex?!"), with every tool since 2026-11-12: the
    // card says a Trusted reviewer runs as its Edit role does
    expect(nebulaConfigProblem({ model: '', policy: 'review', access: 'standard', network: 'on', approvals: 'trusted', trustRuntime: true })).toBeUndefined();
    const trustedReviewer = describeAccess({ provider: 'antigravity', config: { policy: 'review', access: 'standard', network: 'on', approvals: 'trusted' }, cwd: 'C:\\work' });
    expect(trustedReviewer.limits.join(' ')).toMatch(/Trusted in the Review role: it works like the Edit role, with every tool Gemini has/);
    expect(trustedReviewer.limits.join(' ')).not.toMatch(/In Review, Gemini writes its own plan file/);
    expect(trustedReviewer).toMatchObject({ writes: ['C:\\work'], allTools: true });
    expect(nebulaConfigProblem({ model: '', policy: 'workspace', access: 'restricted', mcp: ['maya'], trustRuntime: true })).toMatch(/denied by its rules in Project Restricted/);
    expect(nebulaConfigProblem({ model: '', policy: 'workspace', access: 'standard', network: 'on', mcp: ['maya'], trustRuntime: true })).toBeUndefined();
    expect(permissionProblem('antigravity', { policy: 'workspace', access: 'restricted', grants: ['shell'] })).toMatch(/Project Restricted denies/);
    expect(permissionProblem('antigravity', { policy: 'workspace', access: 'standard', network: 'on', grants: ['shell', 'web', 'skills'] })).toBeUndefined();
    expect(permissionProblem('antigravity', { policy: 'workspace', access: 'standard', network: 'on', grants: ['browser'] })).toMatch(/no permission rule/);
    const scoped = describeAccess({ provider: 'antigravity', config: { policy: 'workspace', access: 'standard', network: 'on', locations: [{ path: 'C:\\x', write: true }] }, cwd: 'C:\\work' });
    expect(scoped).toMatchObject({ mode: 'standard', reads: 'folder', network: 'on', writes: ['C:\\work', 'C:\\x'] });
    expect(scoped.enforcement).toMatch(/Gemini's own review mode/);
    const trusted = describeAccess({ provider: 'antigravity', config: { policy: 'workspace', access: 'standard', network: 'on', approvals: 'trusted' }, cwd: 'C:\\work' });
    expect(trusted).toMatchObject({ mode: 'standard', reads: 'account' });
    expect(trusted.enforcement).toMatch(/Trusted says yes to every tool, so it can act as you anywhere/);
    expect(trusted.limits.join(' ')).toMatch(/lifted for this agent's replies only/);
  });

  it('is called Nebula in conversations on the owner\'s install', (ctx) => {
    setCrewNames(true);
    ctx.onTestFinished(() => setCrewNames(false));
    expect([...callsigns([{ id: 'a', provider: 'antigravity' }, { id: 'b', provider: 'claude' }, { id: 'c', provider: 'antigravity' }]).values()]).toEqual(['Nebula', 'Orion', 'Nebula 2']);
  });
});

describe('Nebula in the managed service', () => {
  it('creates Nebula agents only as it can run them, and says when agy is missing', async () => {
    const { ctx } = testApp();
    const managed = ctx.agents.managed!;
    expect(managed.activation('antigravity')).toMatch(/agy\) isn’t installed/);
    expect((await managed.accessModes('antigravity')).every(m => !m.available)).toBe(true);
    const base = { model: 'gemini-fixture-high', policy: 'review' as const, trustRuntime: true };
    const s = managed.create({ idempotencyKey: 'nebula-create-0001', provider: 'antigravity', title: 'Nebula reviewer', config: base });
    expect(s).toMatchObject({ provider: 'antigravity', key: `antigravity:${s.id}` });
    expect(() => managed.create({ idempotencyKey: 'nebula-create-0002', provider: 'antigravity', config: { ...base, network: 'on' } })).toThrow(/blocked by rules in your Gemini settings/);
    expect(() => managed.create({ idempotencyKey: 'nebula-create-0003', provider: 'antigravity', config: { ...base, policy: 'workspace', role: 'test' } })).toThrow();
    // Standard Local needs the network on (2026-11-08); with agy missing its availability says so first
    expect(() => managed.create({ idempotencyKey: 'nebula-create-0004', provider: 'antigravity', config: { ...base, access: 'standard' } })).toThrow(/can't keep it offline|was not found/);
    expect(managed.mcpServers('antigravity')).toEqual([]);
  });

  it('a read-only location is a folder outside the vault and the app\'s own: the vault is never one, read only or not (2026-11-10)', () => {
    const { ctx, config, root } = testApp({ vault: true });
    const managed = ctx.agents.managed!;
    // the measured availability, as the editor fetched it (agy itself is not on this test PC)
    (managed as unknown as { measured: Map<string, unknown[]> }).measured.set('antigravity', [{ provider: 'antigravity', mode: 'standard', available: true }]);
    const docs = path.join(root, 'docs'); fs.mkdirSync(docs);
    const reader = { model: 'gemini-fixture-high', policy: 'review' as const, access: 'standard' as const, network: 'on' as const, trustRuntime: true };
    const s = managed.create({ idempotencyKey: 'nebula-ro-0001', provider: 'antigravity', config: { ...reader, locations: [{ path: docs, write: false }] } });
    expect(s.config.locations).toEqual([{ path: fs.realpathSync.native(docs), write: false }]);
    for (const [i, folder] of [config.vaultPath!, path.join(config.vaultPath!, '03 - Projects')].entries()) {
      fs.mkdirSync(folder, { recursive: true });
      expect(() => managed.create({ idempotencyKey: `nebula-ro-vault-${i}`, provider: 'antigravity', config: { ...reader, locations: [{ path: folder, write: false }] } })).toThrow(/vault/);
    }
  });
});

describe('project hooks between the folder and its drive root (2026-11-04)', () => {
  it('a .agents/plugins folder holding only marketplace.json is a catalog, not a plugin; hooks.json and an installed plugin still refuse', () => {
    const base = tmpDir('aos-nebula-hooks-'), cwd = path.join(base, 'home', 'work', 'scratch');
    fs.mkdirSync(cwd, { recursive: true });
    expect(projectHooks(cwd)).toBeUndefined();
    // The owner’s ~/.agents/plugins: a marketplace file naming a plugin that is not installed (his first real Nebula turn was refused on it)
    const plugins = path.join(base, 'home', '.agents', 'plugins');
    fs.mkdirSync(plugins, { recursive: true });
    fs.writeFileSync(path.join(plugins, 'marketplace.json'), '{"name":"personal","plugins":[{"name":"x","source":{"source":"local","path":"./plugins/x"}}]}');
    expect(projectHooks(cwd)).toBeUndefined();
    fs.mkdirSync(path.join(plugins, 'x'));
    expect(projectHooks(cwd)).toBe(plugins);
    fs.rmSync(path.join(plugins, 'x'), { recursive: true });
    fs.mkdirSync(path.join(base, 'home', 'work', '.agents'), { recursive: true });
    fs.writeFileSync(path.join(base, 'home', 'work', '.agents', 'hooks.json'), '{}');
    expect(projectHooks(cwd)).toBe(path.join(base, 'home', 'work', '.agents', 'hooks.json'));
  });
});

// The Swarm redesign (2026-12-09): a new Gemini agent can be a swarm's Coordinator. It is made as a team's Gemini lead is,
// from the Review role (scopedAgentConfig), and its kickoff turn runs with the stand-in agy through the tool bridge that
// carries the Swarm Lead tools, in the mode the owner's starting point gives it.
describe('a swarm\'s Gemini Coordinator with a stand-in agy', () => {
  const bridge = (root: string) => ({ name: 'agentic_os_tools', command: process.execPath, args: [], env: {}, folder: path.join(root, 'bridge') });
  it('confined (no starting point of the owner\'s): Review role, plan mode, its folder only, the bridge allowed', async () => {
    const { root, work, adapter, calls } = setup();
    const config = scopedAgentConfig('antigravity', 'gemini-fixture-high', 'coordinate', {}, undefined);
    expect(config).toMatchObject({ role: 'review', policy: 'review', access: 'restricted' });
    const r = recorder();
    const h = adapter.start(spec(work, { config, text: swarmLeadProtocol('antigravity', config), toolBridge: bridge(root) }), r.sink);
    try { expect(await h.done).toMatchObject({ state: 'finished' }); } finally { await h.close(); }
    const [launch, sent] = calls();
    expect(launch.args).toEqual(expect.arrayContaining(['--sandbox', '--mode=plan', '--model=gemini-fixture-high']));
    const settings = JSON.parse(fs.readFileSync(launch.args.find((a: string) => a.startsWith('--settings=')).slice(11), 'utf8'));
    expect(settings.permissions.deny.includes('mcp(*)')).toBe(false);
    expect(JSON.parse(sent.input).message.content[0].text).toMatch(/swarm_create_task, swarm_dispatch_task/);
    expect(r.policy()).toMatchObject({ runtime: { access: 'restricted', mode: 'plan' } });
  }, 25_000);

  it('with the owner\'s starting point (Standard Local, Trusted): every tool of its runtime from the Review role', async () => {
    const { root, work, adapter, calls } = setup();
    const config = scopedAgentConfig('antigravity', 'gemini-fixture-high', 'coordinate', {}, { access: 'standard', network: 'on', approvals: 'trusted' });
    expect(config).toMatchObject({ role: 'review', access: 'standard', approvals: 'trusted' });
    const r = recorder();
    const h = adapter.start(spec(work, { config, text: swarmLeadProtocol('antigravity', config), toolBridge: bridge(root) }), r.sink);
    try { expect(await h.done).toMatchObject({ state: 'finished' }); } finally { await h.close(); }
    expect(calls()[0].args).toEqual(expect.arrayContaining(['--mode=accept-edits', '--dangerously-skip-permissions']));
    expect(r.policy()).toMatchObject({ runtime: { access: 'standard', permissionMode: 'always-proceed', approvals: 'trusted' } });
  }, 25_000);
});
