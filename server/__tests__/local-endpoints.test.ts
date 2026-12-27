import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn, type SpawnOptions } from 'node:child_process';
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { StandIns } from './stand-in-ends.js';
import { DEFAULT_LOCAL_ENDPOINTS, parseEndpoints, resolveEndpoints, endpointFor, type LocalEndpointConfig } from '../local/endpoints.js';
import { v0LocalEndpoints } from '../config/legacy-v0.js';
import { LocalServers, launcherEnv } from '../local/servers.js';
import { localServers } from '../local/routes.js';
import { endpointUsageRow, LocalUsage, pendingUsageRow } from '../platform/local-usage.js';
import { loadConfig, DEFAULT_STRATA_URL } from '../config.js';
import { localConfigProblem, LocalManagedAdapter } from '../agents/managed/local.js';
import { parseModelList } from '../agents/managed/local-client.js';
import { localServerView, pickServer } from '../../client/src/agents/local-server.js';
import type { LocalServerState } from '../../shared/local-runtimes.js';

/**
 * Starting a Local model server from the app (WP11c, 2026-11-04, docs/LOCAL-MODELS.md §8): the endpoint list and its
 * seeding, the start route's guards, the start flow against a stand-in launcher (running, timeout, failure with the
 * launcher's last lines, one launch for repeated clicks, one server per GPU), the usage rows and what the conversation
 * shows in each state. No real launcher, Strata, Docker, WSL or model server is run or called.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const LAUNCHER = path.join(here, 'fixtures', 'fake-launcher.cjs');
const freePort = () => new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aos-wp11c-'));
const until = async (fn: () => Promise<boolean>, ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 100)); } return false; };
/** Every process a test started, recorded as it starts and ended at the end only by its exact identity: by then a number may be
 * another process's (stand-in-ends.ts; open fault 2, 2026-11-23). */
const started = new StandIns();
const ownSpawn = (command: string, args: string[], options: SpawnOptions) => { const c = spawn(command, args, options); started.push(c.pid); return c; };
/** One the test has just started or just read the number of, while it runs. */
const kill = (pid: number) => { try { process.kill(pid); } catch { /* already gone */ } };
afterAll(async () => { await started.endAll(); }, 60_000);

const node = (mode: string, ...args: string[]) => ({ command: process.execPath, args: [LAUNCHER, mode, ...args] });
/** The two servers a config.json from before versions is read with (config/legacy-v0.ts); no install defaults to them. */
const V0 = v0LocalEndpoints();
const ep = (over: Partial<LocalEndpointConfig> & { id: string; port: number }): LocalEndpointConfig => ({ label: over.id, baseUrl: `http://127.0.0.1:${over.port}/v1`, healthPath: '/health', startTimeoutSec: 20, ...over });

describe('Local endpoints: the list and its seeding', () => {
  it('has no built-in server (upgrade plan 1.10); the two it used to default to are only how a config.json from before versions is read', () => {
    expect(DEFAULT_LOCAL_ENDPOINTS).toEqual([]);
    const [strata, qwen] = V0;
    expect(strata).toMatchObject({ id: 'strata-flash-next', label: 'Strata · Flash Next', baseUrl: 'http://127.0.0.1:8081/v1', healthPath: '/health', startTimeoutSec: 300, gpu: 'R9700', contextTokens: 262144,
      // the --ready-file its server leaves when killed, which its launcher then refuses to run over (the owner’s first click, 2026-11-04)
      staleFiles: ['F:\\Local AI\\Strata\\reports\\server-262144-ready.json'],
      launcher: { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-File', 'F:\\Local AI\\Strata\\app\\start-strata.ps1', '-Context', '262144'], cwd: 'F:\\Local AI\\Strata' },
      stop: { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-File', 'F:\\Local AI\\Strata\\app\\stop-strata.ps1'] } });
    expect(qwen).toMatchObject({ id: 'qwen-27b-dflash', label: 'Qwen 27B · DFlash', baseUrl: 'http://127.0.0.1:8080/v1', healthPath: '/health', startTimeoutSec: 1200, contextTokens: 262144,
      // the container in Docker Desktop, started the way the owner starts it; its repository's qwen38.ps1 runs as root inside WSL,
      // where Docker Desktop's integration serves only his user, and dies "not set up yet" (his clicks, 2026-11-04)
      // qwen38-dflash-262k: the DFlash setup at 0.96 utilization, proven at 262,144 by its own log on 2026-11-04 (274,132 KV tokens)
      launcher: { command: expect.stringMatching(/\\Programs\\DockerDesktop\\resources\\bin\\docker\.exe$/), args: ['start', 'qwen38-dflash-262k'] },
      requires: [{ label: 'Docker Desktop', pipe: 'dockerDesktopLinuxEngine' }],
      stop: { command: expect.stringMatching(/docker\.exe$/), args: ['stop', 'qwen38-dflash-262k'] } });
    expect(JSON.stringify(V0)).not.toMatch(/qwen38\.ps1|wsl/);
    // the owner, 2026-11-04: each at its native full window (262,144 in both models' GGUF headers)
    expect(V0.map(e => e.contextTokens)).toEqual([262144, 262144]);
    expect(JSON.stringify(V0)).not.toMatch(/Bypass|docker start/);
  });

  it('defaults Strata\'s address to 8081 (not the desktop app\'s 18500); names no endpoint without a config.json, and the two for one from before versions', () => {
    const dir = tmp();
    const saved = process.env.AGENTIC_OS_STRATA_URL; delete process.env.AGENTIC_OS_STRATA_URL;
    try {
      expect(DEFAULT_STRATA_URL).toBe('http://127.0.0.1:8081');
      const c = loadConfig({ dataDir: dir });
      expect(c.local?.strataUrl).toBe('http://127.0.0.1:8081');
      // an install that set nothing up has no model server to offer (upgrade plan 1.10)
      expect(c.local?.endpoints).toEqual([]);
      // a config.json written before versions existed, in a folder that was written by hand (nothing else in it), means none
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ownerName: 'Sam' }));
      expect(loadConfig({ dataDir: dir }).local?.endpoints).toEqual([]);
      // and in an earlier install's folder (its state beside it, config/origin.ts), the two servers it was written against
      fs.writeFileSync(path.join(dir, 'workspace.json'), '{}');
      expect(loadConfig({ dataDir: dir }).local?.endpoints?.map(e => e.id)).toEqual(['strata-flash-next', 'qwen-27b-dflash']);
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ local: { endpoints: [{ id: 'mine', label: 'Mine', baseUrl: 'http://127.0.0.1:9100/v1', healthPath: '/health', launcher: { command: 'node.exe', args: ['x.js'] }, startTimeoutSec: 30 }] } }));
      const d = loadConfig({ dataDir: dir });
      expect(d.local).toMatchObject({ strataUrl: 'http://127.0.0.1:9100', configured: true, endpoints: [{ id: 'mine', launcher: { command: 'node.exe', args: ['x.js'] }, startTimeoutSec: 30 }] });
    } finally { if (saved !== undefined) process.env.AGENTIC_OS_STRATA_URL = saved; }
  });

  it('an address set the WP11 way is one endpoint with no launcher, so a stand-in setup cannot start the real Strata', () => {
    expect(resolveEndpoints(undefined, 'http://127.0.0.1:4932')).toEqual({ endpoints: [{ id: 'strata', label: 'Strata', baseUrl: 'http://127.0.0.1:4932', healthPath: '/v1/models', startTimeoutSec: 300 }], problems: [] });
  });

  it('keeps only usable entries and says why the others were dropped', () => {
    const { endpoints, problems } = parseEndpoints([
      { id: 'ok', label: 'OK', baseUrl: 'http://127.0.0.1:9000/v1', healthPath: '/health', launcher: { command: 'run.exe', args: ['--go'], cwd: 'C:\\Tools' }, stop: { command: 'stop.exe' }, gpu: 'R9700' },
      { id: 'lan', label: 'LAN', baseUrl: 'http://192.168.1.50:8080/v1' },
      { id: 'BAD ID', label: 'x', baseUrl: 'http://127.0.0.1:1' },
      { id: 'ok', label: 'twice', baseUrl: 'http://127.0.0.1:2' },
      { id: 'inject', label: 'x', baseUrl: 'http://127.0.0.1:3', launcher: { command: 'cmd.exe', args: ['/c', 'a\r\ncalc'] } },
      { id: 'relcwd', label: 'x', baseUrl: 'http://127.0.0.1:4', launcher: { command: 'a.exe', cwd: 'relative' } },
      { id: 'slow', label: 'x', baseUrl: 'http://127.0.0.1:5', startTimeoutSec: 99999 },
      { id: 'ctx', label: 'x', baseUrl: 'http://127.0.0.1:6', contextTokens: 'all of it' },
    ]);
    expect(problems.join('\n')).toMatch(/\[7\].*contextTokens/);
    expect(parseEndpoints([{ id: 'c', label: 'C', baseUrl: 'http://127.0.0.1:7/v1', contextTokens: 262144 }]).endpoints[0]?.contextTokens).toBe(262144);
    // the owner's own figure for the model's window (review of 4.5), checked as contextTokens is
    expect(parseEndpoints([{ id: 'w', label: 'W', baseUrl: 'http://127.0.0.1:7/v1', contextTokens: 262144, windowTokens: 131072 }]).endpoints[0]).toMatchObject({ contextTokens: 262144, windowTokens: 131072 });
    expect(parseEndpoints([{ id: 'w', label: 'W', baseUrl: 'http://127.0.0.1:7/v1', windowTokens: 512 }])).toEqual({ endpoints: [], problems: ['local.endpoints[0]: "windowTokens" must be a whole number of tokens (1,024 to 4,194,304).'] });
    expect(endpoints).toEqual([{ id: 'ok', label: 'OK', baseUrl: 'http://127.0.0.1:9000/v1', healthPath: '/health', launcher: { command: 'run.exe', args: ['--go'], cwd: 'C:\\Tools' }, stop: { command: 'stop.exe', args: [] }, startTimeoutSec: 300, gpu: 'R9700' }]);
    expect(problems.join('\n')).toMatch(/\[1\].*baseUrl/);
    expect(problems.join('\n')).toMatch(/\[2\].*id/);
    expect(problems.join('\n')).toMatch(/\[3\].*used twice/);
    expect(problems.join('\n')).toMatch(/\[4\]\.launcher.*args/);
    expect(problems.join('\n')).toMatch(/\[5\]\.launcher.*cwd/);
    expect(problems.join('\n')).toMatch(/\[6\].*startTimeoutSec/);
    // a list with no usable entry: none, and told so; a config.json from before versions falls back to its two
    expect(resolveEndpoints([{ id: 'x' }], undefined)).toMatchObject({ endpoints: [], problems: expect.arrayContaining(['No usable entry in "local.endpoints", so no local model server is set up.']) });
    expect(resolveEndpoints([{ id: 'x' }], undefined, V0).endpoints.map(e => e.id)).toEqual(['strata-flash-next', 'qwen-27b-dflash']);
    expect(resolveEndpoints([{ id: 'x' }], undefined, V0).problems.at(-1)).toBe('No usable entry in "local.endpoints"; the defaults are used.');
    expect(resolveEndpoints(undefined, undefined)).toEqual({ endpoints: [], problems: [] });
  });

  it('with no endpoint at all, a Local agent is told that no model server is set up, not sent to a port', async () => {
    const adapter = new LocalManagedAdapter({ url: 'http://127.0.0.1:1', keyEnv: 'X', dataDir: tmp(), endpoints: [] });
    expect(adapter.endpoints()).toEqual([]);
    await expect(adapter.endpointModels()).rejects.toThrow('No local model server is set up on this install. Name one under "local": { "endpoints": [...] } in data/config.json and restart.');
    await expect(adapter.strataModels()).rejects.toThrow('No Local endpoint is configured.');
    // and the routes list none, where they listed the two built-in servers
    const h = testApp();
    h.ctx.config.local = { strataUrl: 'http://127.0.0.1:9', keyEnv: 'AOS_TEST_NO_KEY', configured: false, endpoints: [] };
    expect((await call(h.app, 'GET', '/api/local/endpoints')).json).toEqual({ endpoints: [] });
  });

  it('an agent with no endpoint uses the first; one that names an unknown endpoint gets none; Hermes takes none', () => {
    const list = V0;
    expect(endpointFor(list, undefined)?.id).toBe('strata-flash-next');
    expect(endpointFor(list, 'qwen-27b-dflash')?.id).toBe('qwen-27b-dflash');
    expect(endpointFor(list, 'gone')).toBeUndefined();
    expect(localConfigProblem({ model: 'strata:x', policy: 'review', trustRuntime: true, localEndpoint: 'qwen-27b-dflash' })).toBeUndefined();
    expect(localConfigProblem({ model: 'strata:x', policy: 'review', trustRuntime: true, localEndpoint: 'Not Valid' })).toMatch(/not valid/);
    expect(localConfigProblem({ model: 'hermes:default', policy: 'review', trustRuntime: true, localRuntime: 'hermes', access: 'standard', network: 'on', localEndpoint: 'qwen-27b-dflash' })).toMatch(/Hermes/);
  });

  it('reads the 27B\'s vLLM model list (max_model_len) and names the endpoint in "not running"', async () => {
    expect(parseModelList({ data: [{ id: 'Qwen3.8-DFlash', object: 'model', max_model_len: 201520 }] })).toEqual([{ id: 'Qwen3.8-DFlash', context: 201520, loaded: true }]);
    const port = await freePort();
    const adapter = new LocalManagedAdapter({ url: 'http://127.0.0.1:1', keyEnv: 'X', dataDir: tmp(), endpoints: [ep({ id: 'qwen', label: 'Qwen 27B · DFlash', port })] });
    await expect(adapter.endpointModels('qwen')).rejects.toThrow(`Qwen 27B · DFlash is not running at 127.0.0.1:${port}`);
    await expect(adapter.endpointModels('nope')).rejects.toThrow(/not in data\/config\.json/);
  });

  it('gives a launcher the app\'s environment without anything named like a credential', () => {
    expect(launcherEnv({ PATH: 'p', SystemRoot: 'C:\\Windows', STRATA_API_KEY: 'k', GITHUB_TOKEN: 't', AGENTIC_OS_DATA: 'd', MY_SECRET: 's', DB_PASSWORD: 'x' })).toEqual({ PATH: 'p', SystemRoot: 'C:\\Windows' });
  });

  it('"staleFiles" must be absolute paths, at most 8; an entry with a bad list is dropped', () => {
    const base = { id: 'a', label: 'A', baseUrl: 'http://127.0.0.1:9/v1' };
    expect(parseEndpoints([{ ...base, staleFiles: ['C:\\x\\ready.json', '/tmp/ready.json'] }]).endpoints[0]?.staleFiles).toEqual(['C:\\x\\ready.json', '/tmp/ready.json']);
    expect(parseEndpoints([{ ...base, staleFiles: [] }]).endpoints[0]).not.toHaveProperty('staleFiles');
    for (const bad of [['ready.json'], 'C:\\x\\ready.json', Array.from({ length: 9 }, (_, i) => `C:\\x\\${i}.json`), ['C:\\x\\a\nb']]) {
      const r = parseEndpoints([{ ...base, staleFiles: bad }]);
      expect(r.endpoints).toHaveLength(0);
      expect(r.problems.join('\n')).toMatch(/"staleFiles" must be a list of at most 8 absolute file paths/);
    }
  });

  it('"requires" is a short list of { label, pipe } (the pipe name only); a bad list drops the entry', () => {
    const base = { id: 'a', label: 'A', baseUrl: 'http://127.0.0.1:9/v1' };
    expect(parseEndpoints([{ ...base, requires: [{ label: ' Docker Desktop ', pipe: 'dockerDesktopLinuxEngine' }] }]).endpoints[0]?.requires).toEqual([{ label: 'Docker Desktop', pipe: 'dockerDesktopLinuxEngine' }]);
    expect(parseEndpoints([{ ...base, requires: [] }]).endpoints[0]).not.toHaveProperty('requires');
    expect(parseEndpoints([{ ...base, requires: [{ label: 'Docker Desktop', pipe: 'd', start: { command: 'C:\\x\\Docker Desktop.exe' }, startTimeoutSec: 120 }] }]).endpoints[0]?.requires).toEqual([{ label: 'Docker Desktop', pipe: 'd', start: { command: 'C:\\x\\Docker Desktop.exe', args: [] }, startTimeoutSec: 120 }]);
    expect(parseEndpoints([{ ...base, requires: [{ label: 'x', pipe: 'd', startTimeoutSec: 2 }] }]).endpoints).toHaveLength(0);
    expect(parseEndpoints([{ ...base, requires: [{ label: 'x', pipe: 'd', start: { command: '' } }] }]).endpoints).toHaveLength(0);
    // The owner’s 27B entry starts Docker Desktop itself (2026-11-04) and waits up to 3 minutes for its engine pipe
    expect(V0[1]!.requires).toEqual([{ label: 'Docker Desktop', pipe: 'dockerDesktopLinuxEngine', start: { command: expect.stringMatching(/\\Programs\\DockerDesktop\\Docker Desktop\.exe$/), args: [] }, startTimeoutSec: 180 }]);
    for (const bad of [[{ label: 'x', pipe: '\\\\.\\pipe\\x' }], [{ pipe: 'x' }], 'x', Array.from({ length: 5 }, () => ({ label: 'x', pipe: 'x' }))]) {
      const r = parseEndpoints([{ ...base, requires: bad }]);
      expect(r.endpoints).toHaveLength(0);
      expect(r.problems.join('\n')).toMatch(/"requires" must be a list of at most 4/);
    }
  });
});

describe('Local endpoints: starting a server with a stand-in launcher', () => {
  let servers: LocalServers | undefined;
  afterEach(() => { servers = undefined; });

  it('runs the launcher, reports starting with its output, then running once the health check answers; it stays running', async () => {
    const dir = tmp(), port = await freePort(), log = path.join(dir, 'launches.txt');
    const e = ep({ id: 'standin', label: 'Stand-in', port, launcher: { ...node('serve', String(port), '1200') }, stop: node('stop'), gpu: 'TEST' });
    servers = new LocalServers({ dataDir: dir, endpoints: () => [e], env: { ...process.env, FAKE_LAUNCHER_LOG: log }, spawn: ownSpawn, pollMs: 100 });
    expect((await servers.state('standin')).state).toBe('not-running');
    const first = await servers.start('standin');
    expect(first).toMatchObject({ state: 'starting', label: 'Stand-in', canStart: true, canStop: true });
    // repeated clicks while it starts do nothing
    expect((await servers.start('standin')).state).toBe('starting');
    expect((await servers.start('standin')).state).toBe('starting');
    expect(await until(async () => (await servers!.state('standin')).state === 'running', 15_000)).toBe(true);
    const running = await servers.state('standin', true);
    expect(running).toMatchObject({ state: 'running', model: 'standin-model', context: 201520, models: [{ id: 'standin-model', context: 201520, loaded: true }] });
    expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'local-servers', 'standin.json'), 'utf8'));
    expect(record).toMatchObject({ id: 'standin', phase: 'running', pid: expect.any(Number) });
    expect(fs.readFileSync(record.log, 'utf8')).toMatch(/starting Stand-in[\s\S]*loading the model[\s\S]*ready: http:\/\/127\.0\.0\.1/);
    // starting it again while it answers launches nothing
    expect((await servers.start('standin')).state).toBe('running');
    expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
    // the app never stops it: it still answers after the manager is gone
    servers = undefined;
    expect(await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok)).toBe(true);
    kill(record.pid);
  }, 30_000);

  it('Strata\'s shape: a launcher that exits at once while the server comes up later still ends running', async () => {
    const dir = tmp(), port = await freePort();
    servers = new LocalServers({ dataDir: dir, endpoints: () => [ep({ id: 'detached', port, launcher: node('detach', String(port), '800') })], spawn: ownSpawn, pollMs: 100 });
    await servers.start('detached');
    expect(await until(async () => (await servers!.state('detached')).state === 'running', 15_000)).toBe(true);
    const pid = Number(/"Pid":(\d+)/.exec(fs.readFileSync(JSON.parse(fs.readFileSync(path.join(dir, 'local-servers', 'detached.json'), 'utf8')).log, 'utf8'))?.[1]);
    expect(pid).toBeGreaterThan(0); kill(pid);
  }, 30_000);

  it('compares the window the server reports with the one its launcher is set up for, and says when it is smaller', async () => {
    const dir = tmp(), port = await freePort();
    // the stand-in serves max_model_len 201,520 (the 27B's served window on 2026-10-29) for an endpoint set up for 262,144
    const short = ep({ id: 'short', label: 'Qwen 27B · DFlash', port, launcher: node('serve', String(port), '0'), contextTokens: 262144 });
    servers = new LocalServers({ dataDir: dir, endpoints: () => [short, { ...short, id: 'enough', contextTokens: 200000 }, { ...short, id: 'unset', contextTokens: undefined }], spawn: ownSpawn, pollMs: 100 });
    expect((await servers.state('short')).contextTokens).toBe(262144);
    await servers.start('short');
    expect(await until(async () => (await servers!.state('short')).state === 'running', 15_000)).toBe(true);
    const s = await servers.state('short', true);
    expect(s).toMatchObject({ state: 'running', context: 201520, contextTokens: 262144, contextShort: true });
    expect(localServerView(s)).toEqual({ tone: 'warn', text: 'Qwen 27B · DFlash · running · standin-model. Qwen 27B · DFlash is serving a 201,520 tokens window, less than the 262,144 tokens it is set up for.', stop: false, sendBlocked: false });
    expect(endpointUsageRow(s, false).notes).toEqual(['local · no quota', 'running · standin-model loaded · 201,520 tokens of 262,144 set up', 'Qwen 27B · DFlash is serving a 201,520 tokens window, less than the 262,144 tokens it is set up for.']);
    expect((await servers.state('enough', true)).contextShort).toBeUndefined();
    expect((await servers.state('unset', true)).contextShort).toBeUndefined();
    kill(JSON.parse(fs.readFileSync(path.join(dir, 'local-servers', 'short.json'), 'utf8')).pid);
  }, 30_000);

  it('a launcher that fails shows its exit code and last lines; Try again launches once more', async () => {
    const dir = tmp(), port = await freePort(), log = path.join(dir, 'launches.txt');
    servers = new LocalServers({ dataDir: dir, endpoints: () => [ep({ id: 'refuses', label: 'Refuses', port, launcher: node('fail') })], env: { ...process.env, FAKE_LAUNCHER_LOG: log }, spawn: ownSpawn, pollMs: 100 });
    await servers.start('refuses');
    expect(await until(async () => (await servers!.state('refuses')).state === 'failed', 15_000)).toBe(true);
    const failed = await servers.state('refuses');
    expect(failed.detail).toMatch(/exit code 3 before Refuses answered/);
    expect(failed.lines?.join('\n')).toMatch(/reading the model[\s\S]*ERROR: An inference engine is already running/);
    expect(localServerView(failed)).toMatchObject({ tone: 'error', start: 'Try again: Start Refuses', sendBlocked: true });
    await servers.start('refuses');
    expect(await until(async () => fs.readFileSync(log, 'utf8').trim().split('\n').length === 2, 10_000)).toBe(true);
  }, 30_000);

  it('sets a stale file aside before launching (never deleted, said in the log) and spawns the launcher with a console, not detached', async () => {
    // The owner’s first real click (2026-11-04): Strata's launcher refused a --ready-file left by a server killed on 2026-10-29,
    // and PowerShell 5.1 spawned detached (no console) exits 0 without running its script at all
    const dir = tmp(), port = await freePort(), stale = path.join(dir, 'server-262144-ready.json'), missing = path.join(dir, 'never-there.json');
    fs.writeFileSync(stale, '{"ready":true}');
    const options: SpawnOptions[] = [];
    const seeing = (command: string, args: string[], o: SpawnOptions) => { options.push(o); return ownSpawn(command, args, o); };
    servers = new LocalServers({ dataDir: dir, endpoints: () => [ep({ id: 'marked', label: 'Marked', port, launcher: node('fail'), staleFiles: [stale, missing] })], spawn: seeing, pollMs: 100 });
    await servers.start('marked');
    expect(await until(async () => (await servers!.state('marked')).state === 'failed', 15_000)).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
    const aside = fs.readdirSync(dir).filter(f => f.startsWith('server-262144-ready.json.stale-'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, aside[0]!), 'utf8')).toBe('{"ready":true}');
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'local-servers', 'marked.json'), 'utf8'));
    expect(fs.readFileSync(record.log, 'utf8')).toMatch(/set aside .*server-262144-ready\.json \(left by an earlier server\) as server-262144-ready\.json\.stale-[\s\S]*starting Marked/);
    expect(fs.readFileSync(record.log, 'utf8')).not.toMatch(/never-there/);
    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({ windowsHide: true, shell: false });
    expect(options[0]).not.toHaveProperty('detached');
    // nothing to set aside the second time: the launch line is the first
    await servers.start('marked');
    expect(await until(async () => fs.readdirSync(path.join(dir, 'local-servers')).filter(f => f.startsWith('marked-')).length === 2, 10_000)).toBe(true);
    expect(fs.readdirSync(dir).filter(f => f.startsWith('server-262144-ready.json.stale-'))).toHaveLength(1);
  }, 30_000);

  it('refuses to launch while something the launcher needs is not running (a named pipe that does not exist), and says so in "not running"', async () => {
    const dir = tmp(), port = await freePort(), log = path.join(dir, 'launches.txt'), pipe = `aos-test-${process.pid}-${port}`;
    const e = ep({ id: 'docker', label: 'Qwen 27B · DFlash', port, launcher: node('fail'), requires: [{ label: 'Docker Desktop', pipe }] });
    servers = new LocalServers({ dataDir: dir, endpoints: () => [e], env: { ...process.env, FAKE_LAUNCHER_LOG: log }, spawn: ownSpawn, pollMs: 100 });
    expect(await servers.state('docker')).toMatchObject({ state: 'not-running', detail: `Qwen 27B · DFlash is not running at 127.0.0.1:${port}. Docker Desktop is not running either; Qwen 27B · DFlash's launcher needs it.` });
    await expect(servers.start('docker')).rejects.toThrow(/Docker Desktop is not running \(no \\\\\.\\pipe\\aos-test-.*\), and Qwen 27B · DFlash's launcher needs it\. Start Docker Desktop, then Start Qwen 27B · DFlash\./);
    expect(fs.existsSync(log)).toBe(false);
    // with the pipe there (a listener the test owns), the launcher runs
    const owner = net.createServer(); await new Promise<void>(r => owner.listen(`\\\\.\\pipe\\${pipe}`, () => r()));
    try {
      expect((await servers.state('docker', true)).detail).toBe(`Qwen 27B · DFlash is not running at 127.0.0.1:${port}.`);
      await servers.start('docker');
      expect(await until(async () => (await servers!.state('docker')).state === 'failed', 15_000)).toBe(true);
      expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
    } finally { await new Promise<void>(r => owner.close(() => r())); }
  }, 30_000);

  it('starts what the launcher needs when it has a start command (Docker Desktop), waits for its pipe, then runs the launcher', async () => {
    // the owner, 2026-11-04
    const dir = tmp(), port = await freePort(), log = path.join(dir, 'launches.txt'), pipe = `aos-dd-${process.pid}-${port}`;
    const options: SpawnOptions[] = [];
    const seeing = (command: string, args: string[], o: SpawnOptions) => { options.push(o); return ownSpawn(command, args, o); };
    const e = ep({ id: 'dd', label: 'Qwen 27B · DFlash', port, launcher: node('fail'), requires: [{ label: 'Docker Desktop', pipe, start: node('pipe', pipe, '600', '8000'), startTimeoutSec: 10 }] });
    servers = new LocalServers({ dataDir: dir, endpoints: () => [e], env: { ...process.env, FAKE_LAUNCHER_LOG: log }, spawn: seeing, pollMs: 100 });
    expect(await servers.start('dd')).toMatchObject({ state: 'starting' });
    expect(await until(async () => (await servers!.state('dd')).state === 'failed', 20_000)).toBe(true);
    const failed = await servers.state('dd');
    expect(failed.detail).toMatch(/exit code 3 before Qwen 27B · DFlash answered/);
    const text = fs.readFileSync(JSON.parse(fs.readFileSync(path.join(dir, 'local-servers', 'dd.json'), 'utf8')).log, 'utf8');
    expect(text).toMatch(/starting Docker Desktop \(Qwen 27B · DFlash's launcher needs it\): .*fake-launcher\.cjs pipe[\s\S]*Docker Desktop is up after \d+ s\.[\s\S]*starting Qwen 27B · DFlash: [\s\S]*reading the model/);
    expect(fs.readFileSync(log, 'utf8').trim().split('\n').map(l => l.split(' ')[0])).toEqual(['pipe', 'fail']);
    // the starter is detached (a desktop app that outlives the service); the launcher is not
    expect(options).toHaveLength(2);
    expect(options[0]).toMatchObject({ detached: true, stdio: 'ignore' });
    expect(options[1]).not.toHaveProperty('detached');
  }, 40_000);

  it('a requirement that never comes up fails at its own timeout and the launcher is never run', async () => {
    const dir = tmp(), port = await freePort(), log = path.join(dir, 'launches.txt');
    const e = ep({ id: 'never', label: 'Never', port, launcher: node('fail'), requires: [{ label: 'Docker Desktop', pipe: `aos-never-${process.pid}-${port}`, start: node('silent', '3000'), startTimeoutSec: 1 }] });
    servers = new LocalServers({ dataDir: dir, endpoints: () => [e], env: { ...process.env, FAKE_LAUNCHER_LOG: log }, spawn: ownSpawn, pollMs: 100 });
    await servers.start('never');
    expect(await until(async () => (await servers!.state('never')).state === 'failed', 15_000)).toBe(true);
    expect((await servers.state('never')).detail).toMatch(/Docker Desktop did not come up within 1 seconds \(no \\\\\.\\pipe\\aos-never-.*\), so Never was not started\./);
    expect(fs.readFileSync(log, 'utf8')).not.toMatch(/^fail/m);
  }, 30_000);

  it('a server that never answers fails at the timeout, says the launcher is still running, and is not stopped', async () => {
    const dir = tmp(), port = await freePort();
    servers = new LocalServers({ dataDir: dir, endpoints: () => [ep({ id: 'quiet', label: 'Quiet', port, startTimeoutSec: 1, launcher: node('silent', '20000') })], spawn: ownSpawn, pollMs: 100 });
    await servers.start('quiet');
    expect(await until(async () => (await servers!.state('quiet')).state === 'failed', 10_000)).toBe(true);
    const failed = await servers.state('quiet');
    expect(failed.detail).toMatch(new RegExp(`did not answer at 127\\.0\\.0\\.1:${port}/health within 1 seconds\\. Its launcher \\(PID \\d+\\) is still running; Lattice Aspect does not stop it\\.`));
    expect(failed.lines?.join('\n')).toMatch(/never serves/);
    const pid = Number(/PID (\d+)/.exec(failed.detail!)?.[1]);
    expect(() => process.kill(pid, 0)).not.toThrow();
    kill(pid);
  }, 30_000);

  it('refuses to start a second server on the same GPU while the first answers, and an endpoint with no launcher', async () => {
    const dir = tmp(), a = await freePort(), b = await freePort();
    const one = ep({ id: 'one', label: 'One', port: a, launcher: node('serve', String(a), '0'), gpu: 'R9700' }), two = ep({ id: 'two', label: 'Two', port: b, launcher: node('serve', String(b), '0'), gpu: 'R9700' });
    servers = new LocalServers({ dataDir: dir, endpoints: () => [one, two, ep({ id: 'manual', label: 'Manual', port: b })], spawn: ownSpawn, pollMs: 100 });
    await servers.start('one');
    expect(await until(async () => (await servers!.state('one')).state === 'running', 15_000)).toBe(true);
    await expect(servers.start('two')).rejects.toThrow('One is using the R9700. Stop it before starting Two');
    await expect(servers.start('manual')).rejects.toThrow(/has no launcher/);
    await expect(servers.stop('manual')).rejects.toThrow(/has no clean stop/);
    await expect(servers.start('nope')).rejects.toThrow(/no Local endpoint with that id/);
    kill(JSON.parse(fs.readFileSync(path.join(dir, 'local-servers', 'one.json'), 'utf8')).pid);
  }, 30_000);

  it('Stop runs the configured clean stop and waits for it', async () => {
    const dir = tmp(), port = await freePort(), log = path.join(dir, 'launches.txt');
    servers = new LocalServers({ dataDir: dir, endpoints: () => [ep({ id: 'stoppable', port, launcher: node('fail'), stop: node('stop') })], env: { ...process.env, FAKE_LAUNCHER_LOG: log }, spawn: ownSpawn });
    expect((await servers.stop('stoppable')).state).toBe('not-running');
    expect(fs.readFileSync(log, 'utf8')).toMatch(/^stop /);
  }, 20_000);
});

describe('Local endpoints: the routes', () => {
  it('explicit model refresh bypasses the cached endpoint reading', async () => {
    const port = await freePort(), h = testApp();
    h.ctx.config.local = { strataUrl: `http://127.0.0.1:${port}`, keyEnv: 'AOS_TEST_NO_KEY', configured: false, endpoints: [ep({ id: 'standin', port })] };
    const state = vi.spyOn(localServers(h.ctx), 'state');
    try {
      expect((await call(h.app, 'GET', '/api/local/endpoints')).status).toBe(200);
      expect((await call(h.app, 'GET', '/api/local/endpoints?fresh=1')).status).toBe(200);
      expect(state.mock.calls).toEqual([['standin', false], ['standin', true]]);
    } finally { state.mockRestore(); }
  });

  it('refuses Start without the page key, without the approval token or for an unknown id, and never takes a command from the request', async () => {
    const port = await freePort(), h = testApp();
    {
      h.ctx.config.local = { strataUrl: `http://127.0.0.1:${port}`, keyEnv: 'AOS_TEST_NO_KEY', configured: false, endpoints: [ep({ id: 'standin', label: 'Stand-in', port, launcher: node('fail') })] };
      const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
      expect((await call(h.app, 'POST', '/api/local/endpoints/standin/start', {}, { ...headers, ...NO_PAGE_KEY })).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/endpoints/standin/start', {}, { origin: 'http://127.0.0.1:4871' })).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/endpoints/not-configured/start', {}, headers)).status).toBe(404);
      expect((await call(h.app, 'POST', '/api/local/endpoints/..%2F..%2Fcalc/start', {}, headers)).status).toBe(404);
      const listed = await call(h.app, 'GET', '/api/local/endpoints');
      expect(listed.json.endpoints).toMatchObject([{ id: 'standin', state: 'not-running', canStart: true, canStop: false }]);
      // a command in the body is ignored: only the configured launcher runs
      const res = await call(h.app, 'POST', '/api/local/endpoints/standin/start', { command: 'calc.exe', args: ['/x'] }, { ...headers });
      expect(res.status).toBe(200);
      expect(res.json).toMatchObject({ id: 'standin', state: 'starting' });
      expect(await until(async () => (await call(h.app, 'GET', '/api/local/endpoints/standin')).json.state === 'failed', 10_000)).toBe(true);
      const record = JSON.parse(fs.readFileSync(path.join(h.ctx.config.dataDir, 'local-servers', 'standin.json'), 'utf8'));
      expect(record.command).toContain('fake-launcher.cjs fail');
      expect(record.command).not.toMatch(/calc/);
      expect(localServers(h.ctx)).toBe(localServers(h.ctx));
    }
  }, 30_000);
});

describe('Local endpoints: what the conversation and the usage row show', () => {
  const base: LocalServerState = { id: 'strata-flash-next', label: 'Strata · Flash Next', host: '127.0.0.1:8081', state: 'not-running', canStart: true, canStop: true, timeoutSec: 300 };
  it('not running → Start; starting → progress, Send blocked; running → Send open; failed → reason, lines and Try again', () => {
    expect(localServerView(base)).toEqual({ tone: 'warn', text: 'Strata · Flash Next is not running.', start: 'Start Strata · Flash Next', stop: false, sendBlocked: true });
    expect(localServerView({ ...base, state: 'starting', elapsedSec: 12, lines: ['loading'] })).toEqual({ tone: 'progress', text: 'Starting Strata · Flash Next · 12 s (up to 300 s). Send unlocks when it answers.', stop: false, lines: ['loading'], sendBlocked: true });
    expect(localServerView({ ...base, state: 'running', model: 'qwen3.8-flash-next-iq3_xxs', context: 262144, contextTokens: 262144 })).toEqual({ tone: 'quiet', text: 'Strata · Flash Next · running · qwen3.8-flash-next-iq3_xxs · 262,144 tokens', stop: true, sendBlocked: false });
    expect(localServerView({ ...base, contextTokens: 262144 }).text).toBe('Strata · Flash Next is not running. It is set up for 262,144 tokens.');
    expect(localServerView({ ...base, state: 'failed', detail: 'exit code 1', lines: ['ERROR'] })).toMatchObject({ tone: 'error', start: 'Try again: Start Strata · Flash Next', lines: ['ERROR'], sendBlocked: true });
    // a server the app can't start names where one it can start is set up, never a settings file (2026-12-23)
    expect(localServerView({ ...base, canStart: false }).start).toBeUndefined();
    expect(localServerView({ ...base, canStart: false }).text).toMatch(/is not running\. .*open Local models/);
    expect(localServerView({ ...base, canStart: false }).text).not.toMatch(/config\.json|launcher/);
    expect(pickServer([base, { ...base, id: 'qwen-27b-dflash' }], undefined)?.id).toBe('strata-flash-next');
    expect(pickServer([base, { ...base, id: 'qwen-27b-dflash' }], 'qwen-27b-dflash')?.id).toBe('qwen-27b-dflash');
  });

  it('one usage row per endpoint, the first keeping the id "local"', () => {
    expect(endpointUsageRow(base, true)).toMatchObject({ id: 'local', name: 'Local · Strata · Flash Next', state: 'unknown', notes: ['not running', 'local · no quota'] });
    expect(endpointUsageRow({ ...base, contextTokens: 262144 }, true).notes[0]).toBe('not running · set up for 262,144 tokens');
    expect(endpointUsageRow({ ...base, id: 'qwen-27b-dflash', label: 'Qwen 27B · DFlash', state: 'starting', elapsedSec: 40, timeoutSec: 1200 }, false)).toMatchObject({ id: 'local-qwen-27b-dflash', notes: ['starting · 40 s of up to 1200 s', 'local · no quota'] });
    expect(endpointUsageRow({ ...base, state: 'running', model: 'qwen3.8-flash-next-iq3_xxs', loaded: true, context: 262144, decodeTokensPerSecond: 92.3 }, true).notes).toEqual(['local · no quota', 'running · qwen3.8-flash-next-iq3_xxs loaded · 262,144 tokens · 92.3 tokens/s on its last reply']);
    expect(endpointUsageRow({ ...base, state: 'failed', detail: 'it did not answer' }, true).notes[0]).toBe('start failed: it did not answer');
  });

  it('carries the server state as data on the row (wave 5 P2), so the lists say "no quota · not running"', () => {
    expect(endpointUsageRow({ ...base, contextTokens: 262144 }, true).local).toEqual({ kind: 'server', endpoint: 'strata-flash-next', state: 'not-running', contextTokens: 262144 });
    expect(endpointUsageRow({ ...base, state: 'starting', elapsedSec: 3 }, true).local).toMatchObject({ state: 'starting' });
    expect(endpointUsageRow({ ...base, state: 'failed', detail: 'x' }, true).local).toMatchObject({ state: 'failed' });
    expect(endpointUsageRow({ ...base, state: 'running', model: 'qwen3.8-flash-next-iq3_xxs', context: 262144, contextTokens: 262144 }, true).local).toEqual({ kind: 'server', endpoint: 'strata-flash-next', state: 'running', model: 'qwen3.8-flash-next-iq3_xxs', context: 262144, contextTokens: 262144 });
    expect(endpointUsageRow({ ...base, id: 'qwen-27b-dflash', label: 'Qwen 27B · DFlash', state: 'running', model: 'm', context: 201520, contextTokens: 262144, contextShort: true }, false).local).toMatchObject({ state: 'running', context: 201520, contextShort: true });
    // a server that is not running reports no model or window of its own
    expect(endpointUsageRow({ ...base, state: 'not-running', model: 'old', context: 1 }, true).local).not.toHaveProperty('model');
  });

  it('a read slower than the two-second wait still lists each endpoint ("not read yet"), and the late reading lands for the next poll', async () => {
    const eps = [{ id: 'strata-flash-next', label: 'Strata · Flash Next', baseUrl: 'http://127.0.0.1:8081/v1' }, { id: 'qwen-27b-dflash', label: 'Qwen 27B · DFlash', baseUrl: 'http://127.0.0.1:8080/v1' }];
    // Windows takes about two seconds to refuse a closed loopback port: the stand-in answers after 2.4 s
    const slow = { list: () => eps, state: (id: string) => new Promise<LocalServerState>(r => setTimeout(() => r({ ...base, id, label: eps.find(e => e.id === id)!.label }), 2400)) };
    const usage = new LocalUsage(() => ({ strataUrl: 'http://127.0.0.1:9/v1', keyEnv: 'X', configured: true }), () => false, {}, undefined, slow);
    const first = await usage.rows();
    expect(first.map(r => [r.id, r.name, r.local])).toEqual([['local', 'Local · Strata · Flash Next', { kind: 'server', endpoint: 'strata-flash-next' }], ['local-qwen-27b-dflash', 'Local · Qwen 27B · DFlash', { kind: 'server', endpoint: 'qwen-27b-dflash' }]]);
    expect(first[0]!.notes[0]).toBe('not read yet: the server did not answer within two seconds');
    await new Promise(r => setTimeout(r, 600));
    // the first instance kept its late reading: the next poll (whose own read also outlasts the wait) has the states
    const second = await usage.rows();
    expect(second.map(r => r.local.state)).toEqual(['not-running', 'not-running']);
    expect(pendingUsageRow({ id: 'x' }, false)).toMatchObject({ id: 'local-x', name: 'Local · x', state: 'unknown', local: { kind: 'server', endpoint: 'x' } });
  }, 15_000);
});
