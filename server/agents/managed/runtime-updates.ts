import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Hono } from 'hono';
import type { AppContext } from '../../app.js';
import { coded, fail } from '../../lib/http.js';
import { randomUUID } from 'node:crypto';
import { runCliOffThread } from '../../providers/cli-thread.js';
import { childEnv, displayName, spawnArgs, type CliResult, type ResolvedBinary } from '../../providers/common.js';
import { compareReleases } from '../../../shared/runtime-contract.js';
import type { AgentUpdate, AgentUpdateReport, AgentUpdateResult } from '../../../shared/agent-updates.js';
import type { Backend } from '../../../shared/unified.js';
import type { RuntimeKey } from '../../../shared/runtimes.js';
import { ownedProcess } from './owned-process.js';
import { locateFromConfig, runtimeDetector, type Located } from './runtime-detection.js';
import { runtimeJobs } from './runtime-job.js';
import { spawnRuntime, type StarterRuntime } from './runtime-starter.js';

/**
 * Checking for, and asking for, an update of each agent program (the owner, 2026-12-23; shared/agent-updates.ts). The installed
 * version is the program's own `--version`, read again only when its file changes. The newest is read where that program's
 * own updater reads it, or asked of the program (Grok, Hermes), and kept six hours. Only programs found on this PC are asked
 * about, and only when a page asks. An update is the program's own command, one at a time, ended after ten minutes with
 * everything it started.
 */
export const LATEST_KEEP_MS = 6 * 60 * 60_000;
export const UPDATE_LIMIT_MS = 10 * 60_000;
/** How soon a newest version that could not be read is asked for again: long enough not to ask at every page. */
export const LATEST_RETRY_MS = 5 * 60_000;
const ASK_MS = 20_000, FETCH_MS = 10_000, MAX_BYTES = 1024 * 1024;

export type UpdatableKey = Exclude<RuntimeKey, 'cursor' | 'local-strata'>;
interface Program { name: string; command: string; args: string[]; byHand?: string }
export const PROGRAMS: Record<UpdatableKey, Program> = {
  claude: { name: 'Claude Code', command: 'claude update', args: ['update'] },
  codex: { name: 'Codex', command: 'codex update', args: ['update'] },
  antigravity: { name: 'Antigravity CLI', command: 'agy update', args: ['update'] },
  grok: { name: 'Grok CLI', command: 'grok update', args: ['update'] },
  opencode: { name: 'OpenCode', command: 'opencode upgrade', args: ['upgrade'] },
  // its update rebuilds its Python environment, restarts its services and sets aside changes made in its folder
  'local-hermes': { name: 'Hermes', command: 'hermes update', args: ['update'], byHand: 'Its update restarts Hermes services and sets aside changes in its folder, so run it yourself in a terminal.' },
};
const KEYS = Object.keys(PROGRAMS) as UpdatableKey[];
export const isUpdatable = (key: string): key is UpdatableKey => Object.hasOwn(PROGRAMS, key);

export interface UpdateDeps {
  locate(key: RuntimeKey, options?: { fresh: boolean }): Promise<Located>;
  run?(bin: ResolvedBinary, args: string[], timeoutMs: number): Promise<CliResult>;
  /** The text at an address, under a time and size limit. */
  read?(url: string): Promise<string>;
  /** Claude Code's update channel, as its own settings name it. */
  claudeChannel?(): 'latest' | 'stable';
  /** Why this program's version is not to be changed here (a profile that fixes its exact file). */
  fixed?(key: UpdatableKey): string | undefined;
  /** Holds new messages to this program's agents; refuses while one is replying. The answer lets them go. */
  hold?(provider: Backend, program: string): Promise<() => void>;
  /** The program's file may have changed: anything read from it is read again. */
  changed?(key: UpdatableKey): void;
  now?: () => number;
}

/** The first release number in a line ("codex-cli 0.169.0", "opencode v2.4.1"). */
export const releaseIn = (text: string): string | undefined => /\d+\.\d+(?:\.\d+)*/.exec(text)?.[0];
/** The npm package an installed program came from, by its folder. */
export const npmPackageOf = (file: string): string | undefined => /[\\/]node_modules[\\/]((?:@[\w.-]+[\\/])?[\w.-]+)[\\/]/.exec(file)?.[1]?.replace('\\', '/');
// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/[^\S\n]+/g, ' ');
/** What a program said last, for a person: one line, no paths of the user's folder. */
const lastWords = (r: CliResult) => plain(`${r.stdout}\n${r.stderr}`).split('\n').map((l) => l.trim()).filter((l) => l && !/^npm warn/i.test(l)).at(-1)?.replaceAll(os.homedir(), '~').slice(0, 240);

const AGY_MANIFEST = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/';
const agyPlatform = () => `${process.platform === 'win32' ? 'windows' : process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`;

async function readText(url: string): Promise<string> {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_MS), headers: { 'user-agent': 'Lattice-Aspect (update check)' } });
  if (res.status !== 200 || !res.body) { await res.body?.cancel().catch(() => undefined); throw new Error(`it answered ${res.status}`); }
  const chunks: Uint8Array[] = []; let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += chunk.byteLength) > MAX_BYTES) throw new Error('its answer is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
/** `autoUpdatesChannel` in Claude Code's own settings; its default is latest. */
function claudeChannel(): 'latest' | 'stable' {
  try { return (JSON.parse(fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json'), 'utf8')) as { autoUpdatesChannel?: unknown }).autoUpdatesChannel === 'stable' ? 'stable' : 'latest'; } catch { return 'latest'; }
}
const npmLatest = (text: string) => { const v = (JSON.parse(text) as { latest?: unknown }).latest; return typeof v === 'string' ? releaseIn(v) : undefined; };

/** How the program itself is run to update: through the command the person types when npm installed it, since that is how it
 * knows npm did. It is named from its own folder: a command window misreads a full path with & or (x86) in it. */
export function updaterOf(bin: ResolvedBinary): { bin: ResolvedBinary; cwd?: string } {
  const wrapper = bin.identityFiles?.find((f) => /\.cmd$/i.test(f));
  return wrapper ? { bin: { path: process.env.ComSpec ?? 'cmd.exe', prefixArgs: ['/d', '/c', `.\\${path.basename(wrapper)}`], needsShell: false, ...(bin.display ? { display: bin.display } : {}) }, cwd: path.dirname(path.normalize(wrapper)) } : { bin };
}

/**
 * Runs an update command in a Windows job of its own, as an agent's program is run (owned-process.ts). npm works under a
 * command window that ends at once when it is ended alone, so at the limit the whole job ends and nothing goes on
 * installing behind the app. One that finishes keeps what it started on purpose, as an agent's does.
 */
export function runUpdater(key: UpdatableKey, { bin, cwd }: { bin: ResolvedBinary; cwd?: string }, args: string[], timeoutMs: number): Promise<CliResult> {
  const sp = spawnArgs(bin, args), generation = randomUUID(), command = `${displayName(bin)} ${args.join(' ')}`, keep = 64 * 1024;
  return new Promise((resolve) => {
    const child = spawnRuntime(key as StarterRuntime, sp, { env: childEnv(), ...(cwd ? { cwd } : {}) }, { key: generation, executable: sp.file });
    const owned = ownedProcess(child, undefined, undefined, { jobs: runtimeJobs, key: generation, executable: sp.file });
    void owned.own().catch(() => undefined);
    let stdout = '', stderr = '', timedOut = false, answered = false;
    const answer = (code: number | null, problem = '') => { if (answered) return; answered = true; clearTimeout(timer); resolve({ ok: !timedOut && code === 0, code, stdout, stderr: problem ? `${stderr}\n${problem}`.trim() : stderr, timedOut, command }); };
    const timer = setTimeout(() => { timedOut = true; void owned.end().then(() => answer(null), (error: Error) => answer(null, error.message)); }, timeoutMs);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { stdout = (stdout + d).slice(-keep); });
    child.stderr.on('data', (d: string) => { stderr = (stderr + d).slice(-keep); });
    child.stdin.on('error', () => undefined); child.stdin.end();
    child.on('error', (error) => answer(null, error.message));
    // the exit, not the pipes closing: something it left running on purpose can hold them
    child.on('exit', (code) => { if (!timedOut) setTimeout(() => answer(code), 250); });
  });
}

export class RuntimeUpdates {
  private readonly installed = new Map<UpdatableKey, { identity: string; version?: string }>();
  /** at: when the version was read. A newest that could not be read keeps the one read before, with triedAt. */
  private readonly latest = new Map<UpdatableKey, { at: number; triedAt: number; version?: string; problem?: string }>();
  private readonly updating = new Set<UpdatableKey>();
  private reading?: Promise<AgentUpdateReport>;
  private readingFresh = false;
  private readonly now: () => number;
  constructor(private readonly deps: UpdateDeps) { this.now = deps.now ?? Date.now; }

  /** Each program found on this PC. `fresh` asks for the newest versions again. */
  report(fresh = false): Promise<AgentUpdateReport> {
    if (this.reading) return !fresh || this.readingFresh ? this.reading : this.reading.then(() => this.report(true));
    this.readingFresh = fresh;
    const running = Promise.all(KEYS.map((key) => this.one(key, fresh))).then((found) => ({ checkedAt: new Date(this.now()).toISOString(), programs: found.filter((p): p is AgentUpdate => !!p) })).finally(() => { this.reading = undefined; });
    return (this.reading = running);
  }

  private run(bin: ResolvedBinary, args: string[], ms: number): Promise<CliResult> {
    return (this.deps.run ?? ((b, a, timeoutMs) => runCliOffThread(b, a, { timeoutMs })))(bin, args, ms);
  }
  private async bin(key: UpdatableKey, fresh = false): Promise<ResolvedBinary | undefined> {
    const bin = (await this.deps.locate(key, { fresh }).catch((): Located => ({}))).bin;
    return bin && !bin.needsShell && !bin.unavailableReason ? bin : undefined;
  }
  private async version(key: UpdatableKey, bin: ResolvedBinary): Promise<string | undefined> {
    // the program's own file: with a script behind it, the script changes and what runs it does not
    const identity = [bin.path, ...(bin.prefixArgs ?? [])].map((f) => { const st = fs.statSync(f, { throwIfNoEntry: false }); return `${f}|${st?.size}|${st?.mtimeMs}`; }).join('|'), kept = this.installed.get(key);
    if (kept?.identity === identity && kept.version) return kept.version;
    const r = await this.run(bin, ['--version'], ASK_MS), version = r.ok ? releaseIn(r.stdout) : undefined;
    this.installed.set(key, { identity, ...(version ? { version } : {}) });
    return version;
  }
  private async newest(key: UpdatableKey, bin: ResolvedBinary): Promise<string | undefined> {
    const read = this.deps.read ?? readText;
    switch (key) {
      case 'claude': return releaseIn(await read(`https://downloads.claude.ai/claude-code-releases/${(this.deps.claudeChannel ?? claudeChannel)()}`));
      case 'codex': return npmLatest(await read('https://registry.npmjs.org/-/package/@openai/codex/dist-tags'));
      case 'opencode': return npmLatest(await read(`https://registry.npmjs.org/-/package/${npmPackageOf(bin.path) === 'opencode-ai' ? 'opencode-ai' : '@opencode/cli'}/dist-tags`));
      case 'antigravity': return releaseIn(String((JSON.parse(await read(`${AGY_MANIFEST}${agyPlatform()}.json`)) as { version?: unknown }).version ?? ''));
      case 'grok': {
        const r = await this.run(bin, ['update', '--check', '--json'], ASK_MS);
        if (!r.ok) throw new Error('its own check did not answer');
        return releaseIn(String((JSON.parse(r.stdout) as { latestVersion?: unknown }).latestVersion ?? ''));
      }
      case 'local-hermes': {
        const r = await this.run(bin, ['update', '--check'], ASK_MS), said = plain(`${r.stdout}\n${r.stderr}`);
        if (!r.ok) throw new Error('its own check did not answer');
        return releaseIn(/available:.*$/im.exec(said)?.[0] ?? '') ?? (/up[ -]to[ -]date/i.test(said) ? this.installed.get(key)?.version : undefined);
      }
    }
  }
  private async one(key: UpdatableKey, fresh: boolean): Promise<AgentUpdate | undefined> {
    const bin = await this.bin(key, fresh);
    if (!bin) return undefined;
    const { name, command, byHand } = PROGRAMS[key], installed = await this.version(key, bin);
    let kept = this.latest.get(key);
    // read again after six hours; one that could not be read (this PC was offline) after a few minutes, with what was known kept
    if (fresh || !kept || (kept.problem ? this.now() - kept.triedAt >= LATEST_RETRY_MS : this.now() - kept.at >= LATEST_KEEP_MS)) {
      const version = await this.newest(key, bin).catch(() => undefined), at = this.now();
      kept = version ? { at, triedAt: at, version } : { at: kept?.at ?? at, triedAt: at, ...(kept?.version ? { version: kept.version } : {}), problem: `The newest version of ${name} could not be read.` };
      this.latest.set(key, kept);
    }
    const why = this.deps.fixed?.(key) ?? byHand, latest = kept.version;
    return {
      key, program: name, command, ...(installed ? { installed } : {}), ...(latest ? { latest } : {}),
      available: !!installed && !!latest && compareReleases(latest, installed) === 1,
      ...(why ? { byHand: why } : {}), ...(kept.problem ? { problem: kept.problem } : {}), ...(this.updating.has(key) ? { updating: true as const } : {}),
    };
  }

  /** Runs the program's own update command, on a person's press. */
  async update(key: UpdatableKey): Promise<AgentUpdateResult> {
    const { name, args, byHand, command } = PROGRAMS[key], why = this.deps.fixed?.(key) ?? byHand;
    if (why) throw coded(`${why} (${command})`, 'CONFLICT');
    if (this.updating.size) throw coded(`${PROGRAMS[[...this.updating][0]!].name} is updating. Try again when it finishes.`, 'CONFLICT');
    this.updating.add(key);
    let release: (() => void) | undefined, before: string | undefined, after: string | undefined, ran: CliResult | undefined;
    try {
      const bin = await this.bin(key, true);
      if (!bin) throw coded(`${name} was not found on this PC.`, 'NOT_FOUND');
      release = await this.deps.hold?.(key as Backend, name);
      before = await this.version(key, bin);
      ran = this.deps.run ? await this.run(updaterOf(bin).bin, args, UPDATE_LIMIT_MS) : await runUpdater(key, updaterOf(bin), args, UPDATE_LIMIT_MS);
      const now = await this.bin(key, true);
      this.installed.delete(key);
      after = now ? await this.version(key, now) : undefined;
      this.deps.changed?.(key);
    } finally { this.updating.delete(key); release?.(); }
    const report = await this.report(), entry = report.programs.find((p) => p.key === key);
    if (after && before && compareReleases(after, before) === 1) return { ok: true, message: `${name} is now ${after}.`, report };
    if (after && ran.ok && !entry?.available) return { ok: true, message: `${name} ${after} is up to date.`, report };
    const said = ran.timedOut ? `It did not finish within ten minutes, so it was stopped. Run “${command}” in a terminal to finish it.` : lastWords(ran);
    return { ok: false, message: `${name} did not update${after ? ` and is still ${after}` : ''}.${said ? `${ran.timedOut ? '' : ' It said:'} ${said}` : ''}`, report };
  }
}

/** Before an update: refused while anything here runs that program (a call's brain, a message sent to one of its own sessions, its agents). */
export async function holdProgram(ctx: AppContext, provider: Backend, program: string): Promise<() => void> {
  if (ctx.voice?.inCall()) throw coded(`A voice call is running. Update ${program} when it ends.`, 'CONFLICT');
  if (ctx.providers.runner.inFlight().some((t) => t.turn.provider === provider)) throw coded(`${program} is still answering a message in one of its sessions. Update it when that reply is finished.`, 'CONFLICT');
  return (await ctx.agents.managed?.holdForUpdate(provider, program)) ?? (() => undefined);
}
const kept = new WeakMap<object, RuntimeUpdates>();
export function runtimeUpdates(ctx: AppContext): RuntimeUpdates {
  let u = kept.get(ctx);
  if (!u) kept.set(ctx, (u = new RuntimeUpdates({
    locate: locateFromConfig(ctx),
    fixed: (key) => (key === 'claude' && ctx.config.providers.claudeProfile?.executableSha256 ? 'Your Claude profile fixes the exact file it runs.' : undefined),
    hold: (provider, program) => holdProgram(ctx, provider, program),
    changed: () => { ctx.agents.managed?.invalidateCatalogs(); runtimeDetector(ctx).forget(); },
  })));
  return u;
}

/** GET: what is installed and what is out, or nothing at all while the owner has it off (Settings, Check for updates of your
 * AI tools). POST check: ask for the newest again, on a press. POST update: run one program's own update command. */
export function registerRuntimeUpdateRoutes(api: Hono, ctx: AppContext): void {
  api.get('/runtimes/updates', async (c) => { try { return c.json(ctx.store.state.preferences.toolUpdates === false ? { checkedAt: new Date().toISOString(), programs: [] } satisfies AgentUpdateReport : await runtimeUpdates(ctx).report()); } catch (error) { return fail(c, error); } });
  api.post('/runtimes/updates/check', async (c) => { try { return c.json(await runtimeUpdates(ctx).report(true)); } catch (error) { return fail(c, error); } });
  api.post('/runtimes/updates/:key', async (c) => { try {
    const key = c.req.param('key');
    if (!isUpdatable(key)) throw coded('There is no such agent program.', 'NOT_FOUND');
    return c.json(await runtimeUpdates(ctx).update(key));
  } catch (error) { return fail(c, error); } });
}
