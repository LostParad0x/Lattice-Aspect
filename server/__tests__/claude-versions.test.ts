import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ClaudeManagedAdapter, CLAUDE_CONTRACT, CLAUDE_MEASURED, claudeCommandLine, claudeLaunchFlags } from '../agents/managed/claude.js';
import { claudeCapabilityVersion, claudeSdkBuild, claudeVersion } from '../agents/managed/claude-preflight.js';
import { declared, neededBy } from '../agents/managed/cli-checks.js';
import type { RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { VersionReport } from '../agents/managed/runtime-versions.js';
import type { EffectivePolicy } from '../../shared/unified.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { tmpDir } from './helpers.js';

/**
 * Claude Code without a version pin (2026-11-11): managed turns check the flags they pass against the build's own help
 * (CLAUDE_CONTRACT) before any input, record the build the init message reports, and say on a build its guarantees were not
 * measured on which ones. The expected build comes from the Agent SDK package. The real SDK transport drives the synthetic
 * runtime (managed-runtime-fixture.ts); nothing here starts the real Claude CLI or reaches an account.
 */
function turn(mode: string, patch: (source: string) => string = (s) => s, opts: { fallback?: { mode: string; patch?: (source: string) => string }; config?: Partial<RuntimeSpec['config']>; spec?: Partial<RuntimeSpec> } = {}) {
  const root = tmpDir('aos-claude-versions-'), home = path.join(root, 'home'); fs.mkdirSync(home);
  const script = runtimeFixture(root, 'claude', mode);
  fs.writeFileSync(script, WHO('installed')(patch(fs.readFileSync(script, 'utf8'))));
  const binary = { path: process.execPath, prefixArgs: [script], needsShell: false };
  // the bundled build (2026-11-11), when a test gives one: a second stand-in, logging into the same calls.jsonl
  let fallbackScript: string | undefined;
  if (opts.fallback) { const other = tmpDir('aos-claude-bundled-'); fallbackScript = runtimeFixture(other, 'claude', opts.fallback.mode); fs.writeFileSync(fallbackScript, WHO('bundled')((opts.fallback.patch ?? ((s: string) => s))(fs.readFileSync(fallbackScript, 'utf8')))); }
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AOS_FIXTURE_ROOT: root };
  const adapter = new ClaudeManagedAdapter(binary, env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' }, undefined, fallbackScript ? { path: process.execPath, prefixArgs: [fallbackScript], needsShell: false } : undefined);
  const events: Array<{ kind: string; text: string }> = [], versions: VersionReport[] = [], stages: string[] = [], processes: unknown[] = [];
  let policy: EffectivePolicy | undefined;
  const sink: RuntimeSink = {
    binding: (_id, p) => { policy = p; }, acknowledged: () => undefined, resolved: () => undefined,
    event: (e) => { events.push({ kind: e.kind, text: e.text }); }, stage: (s) => { stages.push(s); }, runtimeVersion: (r) => { versions.push(r); }, process: (p) => { processes.push(p); },
    request: (request) => { void request.respond(request.kind === 'input' ? { decision: 'answer', answers: { '0': ['one'] } } : { decision: 'allow-once' }); },
  };
  const spec: RuntimeSpec = { osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'Fixture only', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, ...opts.config }, ...opts.spec };
  // the runtime writes its log only once the SDK has started it for a turn (its --version and --help write nothing)
  // a line the runtime is still writing is skipped, not thrown on: the callers poll, and the next read has it whole
  // (2026-11-25: under a full run a half-written last line failed test D with "Unexpected end of JSON input")
  const calls = () => { const log = path.join(root, 'calls.jsonl'); return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []; };
  const run = async () => { const handle = adapter.start(spec, sink); try { return await handle.done; } finally { await handle.close(); } };
  const start = () => adapter.start(spec, sink);
  return { run, start, spec, events, versions, stages, processes, policy: () => policy, calls, script, fallbackScript };
}

// which stand-in wrote a line of calls.jsonl (the installed or the bundled build): its record() tags each line
const WHO = (who: string) => (s: string) => s.replace("const record = (value) => fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(value)", `const record = (value) => fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({ ...value, who: '${who}' })`);
// the installed build writing an unrelated warning that names one of this turn's flags at its start (the review's scenario B)
const WARNS = (s: string) => s.replace("record({fixture:'argv',args:process.argv.slice(2)});", "record({fixture:'argv',args:process.argv.slice(2)});process.stderr.write('warning: unknown tool name in --tools ignored\\n');");
// the bundled build slow to answer initialize, so a Stop lands while it is being prepared
const SLOW = (s: string) => s.replace("if(mode==='startup-delay')await new Promise(r=>setTimeout(r,200));", "await new Promise(r=>setTimeout(r,1500));");
const until = async (ok: () => boolean, ms = 20_000) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 10)); expect(ok()).toBe(true); };

// an agent that runs open is let through the probes the stand-in makes of a confined agent's hook (it allows them)
const OPEN = (s: string) => s.replace("if(result?.hookSpecificOutput?.permissionDecision!=='deny')throw Error('Policy failed to deny '+tool);", "");

describe('Claude Code: what it can do, in place of a version pin (2026-11-11)', () => {
  it('takes the expected build from the Agent SDK package, and every flag a turn passes is declared in CLAUDE_CONTRACT', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(claudeSdkBuild().sdk).toBe(pkg.dependencies['@anthropic-ai/claude-agent-sdk']);
    expect(claudeSdkBuild().claudeCode).toMatch(/^\d+\.\d+\.\d+$/);
    expect(claudeVersion('2.1.285 (Claude Code)\n')).toBe('2.1.285');
    expect(claudeVersion('')).toBeUndefined();
    expect(claudeCapabilityVersion('2.1.322')).toBe(`claude-2.1.322/sdk-${claudeSdkBuild().sdk}/v1`);
    expect(CLAUDE_MEASURED).toEqual(['2.1.285']);
    const all = new Set(declared(CLAUDE_CONTRACT).map((n) => `${n.kind}:${n.name}${n.value ? `=${n.value}` : ''}`));
    for (const chrome of [false, true]) for (const customized of [false, true]) for (const profile of [false, true]) for (const namedMcp of [false, true]) {
      const args = claudeCommandLine({ extraArgs: claudeLaunchFlags({ chrome, customized, profile, namedMcp }), settingSources: [], strictMcpConfig: true, permissionMode: 'default', permissionPrompts: 'host', tools: ['Read'], disallowedTools: ['Bash'] });
      expect(neededBy(args, CLAUDE_CONTRACT).map((n) => `${n.kind}:${n.name}${n.value ? `=${n.value}` : ''}`).filter((n) => !all.has(n))).toEqual([]);
    }
  });

  it('a newer build runs: the turn finishes, its policy says what was not measured on it, and the build its init message reports is recorded', async () => {
    const t = turn('claude-newer');
    expect(await t.run()).toEqual({ state: 'finished', error: undefined });
    const p = t.policy()!;
    expect(p.version).toBe(claudeCapabilityVersion('2.1.322'));
    const sdk = claudeSdkBuild();
    expect(p.runtime).toMatchObject({ reportedVersion: '2.1.322', unconfirmed: ['--restricted confining its file tools to the working folders and ignoring your settings files', `this app's Claude SDK ${sdk.sdk} (made with ${sdk.claudeCode}) driving it`] });
    expect(p.limitations[0]).toMatch(/^Not measured on Claude Code 2\.1\.322 \(these were measured on 2\.1\.285\)/);
    expect(t.versions).toEqual([{ runtime: 'claude', binary: t.script, version: '2.1.322', checks: { result: 'passed' } }]);
    // review of 2026-11-11: a build other than the one the SDK was made with is said in the activity, never refused
    expect(t.events.some((e) => e.kind === 'diagnostic' && e.text.startsWith(`Claude Code 2.1.322 is not the build this app's Claude SDK ${sdk.sdk} was made with (${sdk.claudeCode}): it runs`))).toBe(true);
    // the measured build says nothing of the kind
    const measured = turn('normal');
    expect(await measured.run()).toEqual({ state: 'finished', error: undefined });
    expect(measured.policy()!.runtime.unconfirmed).toBeUndefined();
    expect(measured.versions[0]).toMatchObject({ version: '2.1.285' });
  }, 60_000);

  it('a build whose help lacks a flag the turn passes is refused before any input, with the flag named', async () => {
    const t = turn('claude-no-restricted');
    expect(await t.run()).toEqual({ state: 'failed', error: 'Claude Code 2.1.285 does not list --restricted (restricted mode: its file tools confined and your settings files ignored), which Lattice Aspect passes to keep this agent\'s restrictions, so this agent cannot run on it as configured. Nothing was sent.' });
    expect(t.stages).not.toContain('submission-begun');
    expect(t.calls().filter((c) => c.type === 'user')).toEqual([]);
    expect(t.versions).toEqual([{ runtime: 'claude', binary: t.script, version: '2.1.285', checks: { result: 'missing', missing: ['--restricted'] }, refused: true, reason: expect.stringMatching(/^Claude Code 2\.1\.285 does not list --restricted/) }]);
    // an agent that runs open (Trusted, Standard Local, a role that writes) is not refused for it: said, and the turn runs
    const open = turn('claude-no-restricted', OPEN, { config: { access: 'standard', approvals: 'trusted', network: 'on' } });
    expect(await open.run()).toEqual({ state: 'finished', error: undefined });
    expect(open.policy()!.runtime.helpNotices).toEqual([expect.stringMatching(/^--restricted: passed though Claude Code 2\.1\.285's help does not list it/)]);
  }, 60_000);

  it('the init message comes after the input: a build there unlike its --version is recorded and said, never a reason to stop the turn', async () => {
    const t = turn('normal', (s) => s.replace("claude_code_version:mode==='claude-newer'?'2.1.322':'2.1.285'", "claude_code_version:'2.1.400'"));
    expect(await t.run()).toEqual({ state: 'finished', error: undefined });
    expect(t.events.some((e) => e.kind === 'diagnostic' && e.text === 'Claude Code reported build 2.1.400 in its init message; its --version said 2.1.285 before the turn. The init message\'s is recorded.')).toBe(true);
    expect(t.policy()!.runtime).toMatchObject({ reportedVersion: '2.1.400' });
    expect(t.versions[0]).toMatchObject({ version: '2.1.400' });
  }, 60_000);
});

/**
 * The installed Claude Code first, the bundled build when the installed one cannot be driven (review of 2026-11-11): a
 * failure before any input on the installed build moves the turn to the bundled build once, and says so in the activity,
 * the turn's policy and the versions record. Never after input, never silently, and never for being newer.
 */
describe('Claude Code: the installed build, and the bundled build when this SDK cannot drive it (review of 2026-11-11)', () => {
  it('a confined turn the installed build cannot run moves to the bundled build before any input, and says so everywhere', async () => {
    const t = turn('claude-no-restricted', (s) => s, { fallback: { mode: 'normal' } });
    expect(await t.run()).toEqual({ state: 'finished', error: undefined });
    // one message, on the bundled build only
    expect(t.calls().filter((c) => c.type === 'user')).toHaveLength(1);
    const line = t.events.find((e) => e.kind === 'diagnostic' && e.text.startsWith('Claude Code 2.1.285 could not be driven by this app\'s Claude SDK'));
    expect(line?.text).toMatch(/\(Claude Code 2\.1\.285 does not list --restricted \(restricted mode: its file tools confined and your settings files ignored\), which Lattice Aspect passes to keep this agent's restrictions, so this agent cannot run on it as configured\); this turn runs on the bundled 2\.1\.285\.$/);
    const p = t.policy()!;
    expect(p.runtime).toMatchObject({ reportedVersion: '2.1.285', build: 'bundled', fallback: { from: '2.1.285', ranOn: '2.1.285', reason: expect.stringMatching(/^Claude Code 2\.1\.285 does not list --restricted/) } });
    expect(p.limitations[0]).toMatch(/^Ran on the bundled Claude Code 2\.1\.285: the installed 2\.1\.285 could not be driven by this app's Claude SDK before input \(Claude Code 2\.1\.285 does not list --restricted/);
    expect(t.versions).toEqual([
      { runtime: 'claude', binary: t.script, version: '2.1.285', checks: { result: 'missing', missing: ['--restricted'] }, fallback: { reason: expect.stringMatching(/^Claude Code 2\.1\.285 does not list --restricted/), ranOn: '2.1.285' } },
      { runtime: 'claude', binary: t.fallbackScript, version: '2.1.285', checks: { result: 'passed' } },
    ]);
  }, 90_000);

  it('an installed build that refuses an option at its own start is named as refusing it, and the turn moves to the bundled build', async () => {
    const t = turn('normal', (s) => s.replace("record({fixture:'argv',args:process.argv.slice(2)});", "record({fixture:'argv',args:process.argv.slice(2)});process.stderr.write(\"error: unknown option '--restricted'\\n\");process.exit(1);"), { fallback: { mode: 'normal' } });
    expect(await t.run()).toEqual({ state: 'finished', error: undefined });
    expect(t.calls().filter((c) => c.type === 'user')).toHaveLength(1);
    expect(t.events.some((e) => e.kind === 'diagnostic' && e.text.endsWith('(it refused --restricted, which this turn passes); this turn runs on the bundled 2.1.285.'))).toBe(true);
    expect(t.policy()!.runtime).toMatchObject({ build: 'bundled', fallback: { reason: 'it refused --restricted, which this turn passes' } });
    expect(t.versions[0]).toMatchObject({ binary: t.script, fallback: { reason: 'it refused --restricted, which this turn passes', ranOn: '2.1.285' } });
  }, 90_000);

  it('when the bundled build cannot run the turn either, it is refused with the bundled build\'s reason, and both are said', async () => {
    const t = turn('claude-no-restricted', (s) => s, { fallback: { mode: 'claude-no-restricted' } });
    expect(await t.run()).toEqual({ state: 'failed', error: 'Claude Code 2.1.285 does not list --restricted (restricted mode: its file tools confined and your settings files ignored), which Lattice Aspect passes to keep this agent\'s restrictions, so this agent cannot run on it as configured. Nothing was sent.' });
    expect(t.stages).not.toContain('submission-begun');
    expect(t.calls().filter((c) => c.type === 'user')).toEqual([]);
    expect(t.events.some((e) => e.kind === 'diagnostic' && /could not be driven by this app's Claude SDK before input \(.*\); the bundled 2\.1\.285 was tried, and could not be either\.$/.test(e.text))).toBe(true);
    expect(t.versions).toEqual([{ runtime: 'claude', binary: t.fallbackScript, version: '2.1.285', checks: { result: 'missing', missing: ['--restricted'] }, refused: true, reason: expect.stringMatching(/^Claude Code 2\.1\.285 does not list --restricted/) }]);
  }, 90_000);

  // The second review's scenarios (2026-11-11), with its assertions: exactly one message, delivered by the build that ran;
  // a turn moves only for a failure about the build, with the reason that failure gives; Stop during the move cancels it
  const userBy = (t: ReturnType<typeof turn>) => t.calls().filter((c) => c.type === 'user').map((c) => c.who);
  it('A: a failure that is not about the build (the account route) is that turn\'s failure on the installed build: no move, nothing said against the build', async () => {
    const t = turn('wrong-auth', (s) => s, { fallback: { mode: 'normal' } });
    expect(await t.run()).toMatchObject({ state: 'failed', error: expect.stringMatching(/^Claude Code could not confirm the account chosen for this PC/) });
    expect(userBy(t)).toEqual([]);
    expect(t.calls().filter((c) => c.fixture === 'argv').map((c) => c.who)).toEqual(['installed']);
    expect(t.events.some((e) => /could not be driven/.test(e.text))).toBe(false);
    expect(t.versions.some((v) => v.fallback)).toBe(false);
  }, 90_000);

  it('A2: a failure about the build (no hook control confirmed) moves the turn, and the one message is delivered by the bundled build', async () => {
    const t = turn('missing-hooks', (s) => s, { fallback: { mode: 'normal' } });
    expect(await t.run()).toEqual({ state: 'finished', error: undefined });
    expect(userBy(t)).toEqual(['bundled']);
    expect(t.calls().filter((c) => c.fixture === 'argv').map((c) => c.who)).toEqual(['installed', 'bundled']);
    expect(t.policy()!.runtime).toMatchObject({ build: 'bundled', fallback: { reason: 'Claude did not confirm the restriction hook before input' } });
    expect(t.versions[0]).toMatchObject({ binary: t.script, fallback: { reason: 'Claude did not confirm the restriction hook before input', ranOn: '2.1.285' } });
  }, 90_000);

  it('B: a stray stderr warning naming a flag is not the reason: the failure that stopped the attempt is', async () => {
    const t = turn('missing-hooks', WARNS, { fallback: { mode: 'normal' } });
    expect(await t.run()).toEqual({ state: 'finished', error: undefined });
    expect(userBy(t)).toEqual(['bundled']);
    expect(t.policy()!.runtime).toMatchObject({ fallback: { reason: 'Claude did not confirm the restriction hook before input' } });
    expect(t.events.some((e) => /it refused --tools/.test(e.text))).toBe(false);
    expect(t.versions[0]).toMatchObject({ fallback: { reason: 'Claude did not confirm the restriction hook before input' } });
  }, 90_000);

  it('C: a resumed conversation moves with its own identity: both builds start with it, and only the bundled one receives the message', async () => {
    const id = randomUUID();
    const t = turn('missing-hooks', (s) => s, { fallback: { mode: 'normal' }, spec: { nativeId: id, nativeIdentityReserved: false } });
    expect(await t.run()).toEqual({ state: 'finished', error: undefined });
    expect(userBy(t)).toEqual(['bundled']);
    const starts = t.calls().filter((c) => c.fixture === 'argv');
    expect(starts.map((c) => c.who)).toEqual(['installed', 'bundled']);
    for (const s of starts) expect((s.args as string[]).some((a) => a === `--resume=${id}` || a === id)).toBe(true);
  }, 90_000);

  it('D: Stop while the bundled build is being prepared cancels the turn: no message, and no move said, recorded or shown', async () => {
    const t = turn('missing-hooks', (s) => s, { fallback: { mode: 'normal', patch: SLOW } });
    const h = t.start();
    try {
      await until(() => t.calls().some((c) => c.fixture === 'argv' && c.who === 'bundled'));
      await h.interrupt();
      expect(await h.done).toEqual({ state: 'failed', error: 'Cancelled before submission.' });
    } finally { await h.close(); }
    expect(userBy(t)).toEqual([]);
    expect(t.stages).not.toContain('submission-begun');
    expect(t.events.some((e) => /this turn runs on the bundled|could not be driven/.test(e.text))).toBe(false);
    expect(t.versions).toEqual([]);
  }, 90_000);

  it('D3: Stop as the installed build fails, before the bundled one starts: no move, no message, nothing recorded against the build', async () => {
    const t = turn('missing-hooks', (s) => s, { fallback: { mode: 'normal' } });
    const h = t.start();
    try {
      // the installed build's process is identified just before its hook control is checked (and found missing)
      await until(() => t.processes.length >= 1);
      await h.interrupt();
      expect(await h.done).toMatchObject({ state: 'failed' });
    } finally { await h.close(); }
    expect(userBy(t)).toEqual([]);
    expect(t.stages).not.toContain('submission-begun');
    expect(t.events.some((e) => /this turn runs on the bundled/.test(e.text))).toBe(false);
    expect(t.versions.some((v) => v.fallback)).toBe(false);
  }, 90_000);

  it('an open agent stays on the installed build: a missing option is a notice, not a reason to move', async () => {
    const t = turn('claude-no-restricted', OPEN, { fallback: { mode: 'normal' }, config: { access: 'standard', approvals: 'trusted', network: 'on' } });
    expect(await t.run()).toEqual({ state: 'finished', error: undefined });
    expect(t.policy()!.runtime).toMatchObject({ build: 'installed' });
    expect(t.policy()!.runtime.fallback).toBeUndefined();
    expect(t.events.some((e) => e.kind === 'diagnostic' && e.text.includes('could not be driven'))).toBe(false);
    expect(t.versions).toEqual([{ runtime: 'claude', binary: t.script, version: '2.1.285', checks: { result: 'missing', missing: ['--restricted'] } }]);
  }, 90_000);
});
