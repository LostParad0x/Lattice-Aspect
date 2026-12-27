import { describe, it, expect } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { BackendDetector, detectBackends, getOnce, identify, isLoopback, modelsFromLmStudio, modelsFromOllama, modelsFromOpenAI, originOf, parseDockerPs, parseNetstat, parseTasklist, parseWslList, probeAllowed, type Answer, type DetectDeps } from '../local/detect.js';
import { BACKENDS, DEFAULT_PORTS, expandPlace } from '../local/backends.js';
import { localDetector } from '../local/routes.js';
import type { CommandResult, RunCommand } from '../local/hardware.js';
import type { LocalEndpointConfig } from '../local/endpoints.js';

/** Backend detection (upgrade plan 4.2, 2026-11-10): every command and every server a stand-in; nothing real runs. */

const SYS32 = 'C:\\Windows\\System32', LAD = 'C:\\Users\\u\\AppData\\Local';
const ENV = { SystemRoot: 'C:\\Windows', PATH: 'C:\\Tools', LOCALAPPDATA: LAD, USERPROFILE: 'C:\\Users\\u', ProgramFiles: 'C:\\Program Files' };
const ok = (stdout: string): CommandResult => ({ ok: true, code: 0, stdout, stderr: '', timedOut: false });

// what each tool prints
const TASKLIST = ['"System Idle Process","0","Services","0","8 K"', '"llama-server.exe","4242","Console","1","5,120,000 K"', '"com.docker.backend.exe","5151","Console","1","90,000 K"', '"wslrelay.exe","6161","Console","1","9,000 K"'].join('\r\n');
const NETSTAT = ['', 'Active Connections', '', '  Proto  Local Address          Foreign Address        State           PID', '  TCP    127.0.0.1:9931         0.0.0.0:0              LISTENING       4242', '  TCP    0.0.0.0:8080           0.0.0.0:0              ABHÖREN         5151',
  '  TCP    [::]:8080              [::]:0                 LISTENING       5151', '  TCP    127.0.0.1:8000         0.0.0.0:0              LISTENING       6161', '  TCP    127.0.0.1:50000        127.0.0.1:9931         ESTABLISHED     7777', '  UDP    0.0.0.0:5353           *:*                                    1234'].join('\r\n');
const utf16AsUtf8 = (s: string) => s.split('').join('\0');
const WSL = utf16AsUtf8('  NAME              STATE           VERSION\r\n* Ubuntu-26.04      Running         2\r\n  docker-desktop    Stopped         2\r\n');
const DOCKER = [JSON.stringify({ Names: 'qwen38-dflash-262k', Image: 'vllm/vllm-openai-rocm:latest', State: 'running', Ports: '0.0.0.0:8080->8080/tcp, [::]:8080->8080/tcp' }), 'not json'].join('\n');

// what each server answers
type Route = { status: number; json?: unknown } | 'refused' | 'hang' | { redirect: string };
const LLAMA: Record<string, Route> = {
  '/v1/models': { status: 200, json: { object: 'list', data: [{ id: 'qwen3-8b-q4_k_m', object: 'model', owned_by: 'llamacpp', meta: { size: 5_027_783_488, n_params: 8_190_735_360, n_ctx_train: 40960 } }] } },
  '/health': { status: 200, json: { status: 'ok' } },
  '/props': { status: 200, json: { default_generation_settings: { n_ctx: 8192 } } },
};
const OLLAMA: Record<string, Route> = {
  '/v1/models': { status: 200, json: { object: 'list', data: [{ id: 'llama3.2:3b', object: 'model', owned_by: 'library' }] } },
  '/health': { status: 404 },
  '/api/tags': { status: 200, json: { models: [{ name: 'llama3.2:3b', size: 2_019_393_189, details: { parameter_size: '3.2B', quantization_level: 'Q4_K_M' } }, { name: 'gpt-oss:120b-cloud', remote_host: 'https://ollama.com:443', details: {} }] } },
  '/api/ps': { status: 200, json: { models: [{ name: 'llama3.2:3b', context_length: 4096, size_vram: 2_500_000_000 }] } },
};
const VLLM: Record<string, Route> = { '/v1/models': { status: 200, json: { object: 'list', data: [{ id: 'qwen3.8-27b', owned_by: 'vllm', max_model_len: 262144 }] } }, '/health': { status: 200 } };
const STRATA: Record<string, Route> = { '/v1/models': { status: 200, json: { data: [{ id: 'qwen3.8-flash-next', meta: { n_ctx: 262144 }, status: { value: 'loaded' } }] } }, '/health': { status: 200, json: { status: 'ok', service: 'strata' } } };
const LMSTUDIO: Record<string, Route> = {
  '/v1/models': { status: 200, json: { data: [{ id: 'qwen/qwen3-8b', owned_by: 'organization_owner' }] } },
  '/health': { status: 200, json: { error: 'Unexpected endpoint or method. (GET /health)' } },
  '/api/tags': { status: 200, json: { error: 'Unexpected endpoint or method. (GET /api/tags)' } },
  '/api/v1/models': { status: 200, json: { models: [{ type: 'llm', key: 'qwen/qwen3-8b', size_bytes: 5_000_000_000, quantization: { name: 'Q4_K_M', bits_per_weight: 4 }, max_context_length: 40960, loaded_instances: [{ id: 'q', config: { context_length: 16384 } }] }, { type: 'embedding', key: 'nomic-embed-text' }] } },
};
const GENERIC: Record<string, Route> = { '/v1/models': { status: 200, json: { data: [{ id: 'my-model' }] } } };
const HERMES: Record<string, Route> = { '/v1/models': { status: 401 }, '/health': { status: 200, json: { status: 'ok', platform: 'hermes-agent', version: '0.23.0' } } };

/** A stand-in PC: files that exist, commands' output, servers on loopback ports. Records every request and command. */
function pc(opts: { files?: string[]; outputs?: Record<string, CommandResult>; servers?: Record<string, Record<string, Route>>; pipes?: string[]; endpoints?: LocalEndpointConfig[]; now?: () => number; dirs?: Record<string, string[]>; platform?: NodeJS.Platform } = {}) {
  const files = new Set(opts.files ?? [`${SYS32}\\tasklist.exe`, `${SYS32}\\netstat.exe`]);
  const outputs = opts.outputs ?? { 'tasklist.exe': ok(''), 'netstat.exe': ok('') };
  const requests: Array<{ url: string; redirect?: string }> = [], commands: string[] = [];
  let inFlight = 0, maxInFlight = 0;
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)), routes = opts.servers?.[`${url.hostname}:${url.port}`];
    requests.push({ url: String(input), redirect: init?.redirect });
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise(r => setTimeout(r, 1));
      const route = routes?.[url.pathname] ?? (routes ? { status: 404 } : 'refused');
      if (route === 'refused') throw new TypeError('fetch failed');
      if (route === 'hang') return await new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
      if ('redirect' in route) return new Response(null, { status: 302, headers: { location: route.redirect } });
      return new Response(route.json === undefined ? '' : JSON.stringify(route.json), { status: route.status });
    } finally { inFlight--; }
  }) as typeof fetch;
  let cmdInFlight = 0, cmdMax = 0;
  const run: RunCommand = async (file, args, timeoutMs) => {
    commands.push(`${file.split('\\').pop()} ${args.join(' ')} (${timeoutMs} ms)`);
    cmdInFlight++; cmdMax = Math.max(cmdMax, cmdInFlight);
    await new Promise(r => setTimeout(r, 1));
    cmdInFlight--;
    return outputs[file.split('\\').pop()!] ?? { ok: false, code: 1, stdout: '', stderr: 'not found', timedOut: false };
  };
  const deps: Partial<DetectDeps> = { run, fetch: fakeFetch, platform: opts.platform ?? 'win32', env: ENV, exists: (f) => files.has(f), listDir: (d) => opts.dirs?.[d] ?? [], pipeExists: (p) => (opts.pipes ?? []).includes(p), endpoints: () => opts.endpoints ?? [], now: opts.now ?? Date.now, probeMs: 200 };
  return { deps, requests, commands, concurrency: () => ({ requests: maxInFlight, commands: cmdMax }) };
}
const row = (r: Awaited<ReturnType<typeof detectBackends>>, kind: string) => r.backends.find(b => b.kind === kind)!;
const endpoint = (id: string, label: string, baseUrl: string): LocalEndpointConfig => ({ id, label, baseUrl, healthPath: '/v1/models', startTimeoutSec: 300 });

describe('Backend detection: each command parsed', () => {
  it('tasklist, netstat (listeners only, whatever language the state is in), wsl -l -v in UTF-16, docker ps JSON lines', () => {
    expect(parseTasklist(TASKLIST)).toContainEqual({ name: 'llama-server.exe', pid: 4242 });
    expect(parseNetstat(NETSTAT)).toEqual([{ address: '127.0.0.1', port: 9931, pid: 4242 }, { address: '0.0.0.0', port: 8080, pid: 5151 }, { address: '[::]', port: 8080, pid: 5151 }, { address: '127.0.0.1', port: 8000, pid: 6161 }]);
    expect(parseWslList(WSL)).toEqual([{ name: 'Ubuntu-26.04', state: 'Running', version: 2, isDefault: true }, { name: 'docker-desktop', state: 'Stopped', version: 2, isDefault: false }]);
    expect(parseWslList(utf16AsUtf8('Windows Subsystem for Linux has no installed distributions.\r\n'))).toEqual([]);
    expect(parseDockerPs(DOCKER)).toEqual([{ name: 'qwen38-dflash-262k', image: 'vllm/vllm-openai-rocm:latest', state: 'running', ports: [{ hostIp: '0.0.0.0', hostPort: 8080, containerPort: 8080 }, { hostIp: '::', hostPort: 8080, containerPort: 8080 }] }]);
  });

  it('model lists: llama.cpp sizes and windows, Ollama with what is loaded and hosted models marked, LM Studio\'s quantisation and loaded window', () => {
    expect(modelsFromOpenAI((LLAMA['/v1/models'] as { json: unknown }).json, 'llama-cpp', 8192)).toEqual([{ id: 'qwen3-8b-q4_k_m', quantization: 'Q4_K_M', sizeBytes: 5_027_783_488, parameters: 8_190_735_360, contextMax: 40960, contextServed: 8192, loaded: true }]);
    expect(modelsFromOpenAI((STRATA['/v1/models'] as { json: unknown }).json, 'strata')).toEqual([{ id: 'qwen3.8-flash-next', contextServed: 262144, loaded: true }]);
    expect(modelsFromOllama((OLLAMA['/api/tags'] as { json: unknown }).json, (OLLAMA['/api/ps'] as { json: unknown }).json)).toEqual([
      { id: 'llama3.2:3b', loaded: true, sizeBytes: 2_019_393_189, quantization: 'Q4_K_M', parameters: 3.2e9, contextServed: 4096 },
      { id: 'gpt-oss:120b-cloud', loaded: false, remote: true },
    ]);
    expect(modelsFromLmStudio((LMSTUDIO['/api/v1/models'] as { json: unknown }).json)).toEqual([{ id: 'qwen/qwen3-8b', sizeBytes: 5_000_000_000, quantization: 'Q4_K_M', contextMax: 40960, loaded: true, contextServed: 16384 }]);
    expect(modelsFromOpenAI({ data: [{ id: 'C:\\bad\nid' }, { id: 7 }] }, 'openai')).toEqual([]);
  });
});

describe('Backend detection: telling a server by what it answers', () => {
  const answers = (routes: Record<string, Route>) => async (route: string): Promise<Answer> => {
    const r = routes[route];
    if (r === undefined) return { kind: 'http', status: 404 };
    if (r === 'refused') return { kind: 'refused' };
    if (r === 'hang') return { kind: 'timeout' };
    if ('redirect' in r) return { kind: 'redirect', status: 302 };
    return { kind: 'http', status: r.status, ...(r.json !== undefined ? { json: r.json } : {}) };
  };
  it('each fingerprint: llama.cpp, Ollama, vLLM, Strata, LM Studio, any OpenAI server, Hermes left out', async () => {
    expect((await identify(answers(LLAMA))).kind).toBe('llama-cpp');
    expect((await identify(answers(OLLAMA))).kind).toBe('ollama');
    expect((await identify(answers(VLLM))).kind).toBe('vllm');
    expect((await identify(answers(STRATA))).kind).toBe('strata');
    expect((await identify(answers(LMSTUDIO))).kind).toBe('lm-studio');
    expect((await identify(answers(GENERIC))).kind).toBe('openai');
    expect(await identify(answers(HERMES))).toMatchObject({ kind: 'hermes', models: [] });
  });
  it('nothing listening, no answer in time, a key asked for, a redirect, and a server that says nothing about itself told by its process', async () => {
    expect(await identify(answers({ '/v1/models': 'refused' }))).toMatchObject({ answering: false, result: 'nothing listening' });
    expect(await identify(answers({ '/v1/models': 'hang' }))).toMatchObject({ answering: false, result: 'listening, but no answer within the time limit' });
    expect(await identify(answers({ '/v1/models': { status: 401 } }))).toMatchObject({ answering: true, kind: 'openai', asksForKey: true, modelsError: expect.stringMatching(/asks for its key/) });
    expect(await identify(answers({ '/v1/models': { redirect: 'http://192.168.1.9/' } }))).toMatchObject({ answering: true, kind: null, result: expect.stringMatching(/redirect \(302\), not followed/) });
    expect((await identify(answers(GENERIC), 'llama-cpp')).kind).toBe('llama-cpp');
  });
  it('where a port\'s server runs: a container, Docker Desktop\'s process, WSL\'s relay, a native process, or an inference', () => {
    const inputs = { listeners: parseNetstat(NETSTAT), processes: parseTasklist(TASKLIST), containers: [] as ReturnType<typeof parseDockerPs>, distros: parseWslList(WSL) };
    expect(originOf(9931, inputs)).toEqual({ origin: 'native', detail: 'llama-server.exe (PID 4242)', reachable: false });
    expect(originOf(8080, inputs)).toMatchObject({ origin: 'docker', detail: 'held by com.docker.backend.exe (Docker Desktop)', reachable: true });
    expect(originOf(8080, { ...inputs, containers: parseDockerPs(DOCKER) })).toEqual({ origin: 'docker', detail: 'container qwen38-dflash-262k (vllm/vllm-openai-rocm:latest)', reachable: true });
    expect(originOf(8000, inputs)).toMatchObject({ origin: 'wsl', detail: expect.stringMatching(/wslrelay/) });
    expect(originOf(1234, inputs)).toMatchObject({ origin: 'wsl', detail: expect.stringMatching(/^inferred/) });
    expect(originOf(1234, { ...inputs, distros: [] })).toMatchObject({ origin: 'unknown' });
    expect(originOf(1234, { ...inputs, listeners: null })).toMatchObject({ origin: 'unknown', detail: expect.stringMatching(/netstat could not be read/) });
  });
});

describe('Backend detection: a whole pass on stand-in PCs', () => {
  it('nothing installed: every backend not installed (vLLM and any OpenAI server "not found", never "not installed"), each with its install line and link', async () => {
    const { deps } = pc();
    const r = await detectBackends(deps);
    expect(r.backends.map(b => [b.kind, b.installed, b.running])).toEqual([['llama-cpp', false, false], ['ollama', false, false], ['lm-studio', false, false], ['strata', false, false], ['vllm', null, false], ['openai', null, false]]);
    expect(row(r, 'llama-cpp').install).toMatchObject({ url: 'https://github.com/ggml-org/llama.cpp/releases', nativeWindows: true });
    expect(row(r, 'vllm').install.nativeWindows).toBe(false);
    expect(r.probed.map(p => p.port)).toEqual([...DEFAULT_PORTS]);
    expect(r.probed.every(p => p.result === 'nothing listening')).toBe(true);
  });

  it('installed and stopped: Ollama in its own folder and AMD\'s bundle, llama.cpp from winget, Strata\'s engine, found by file only', async () => {
    const files = [`${SYS32}\\tasklist.exe`, `${SYS32}\\netstat.exe`, `${LAD}\\Programs\\Ollama\\ollama.exe`, `${LAD}\\AMD\\AI_Bundle\\Ollama\\ollama.exe`, `${LAD}\\Microsoft\\WinGet\\Packages\\ggml.llamacpp_Microsoft.Winget.Source_8wekyb3d8bbwe\\llama-server.exe`, `${LAD}\\Strata\\components\\engine\\0.1.55-windows-x86_64-hip-rx9070\\strata.exe`];
    const { deps } = pc({ files, dirs: { [`${LAD}\\Microsoft\\WinGet\\Packages`]: ['ggml.llamacpp_Microsoft.Winget.Source_8wekyb3d8bbwe', 'Other.Package'], [`${LAD}\\Strata\\components\\engine`]: ['0.1.55-windows-x86_64-hip-rx9070'] } });
    const r = await detectBackends(deps);
    expect(row(r, 'ollama')).toMatchObject({ installed: true, running: false, where: [`${LAD}\\Programs\\Ollama\\ollama.exe`, `${LAD}\\AMD\\AI_Bundle\\Ollama\\ollama.exe`] });
    expect(row(r, 'llama-cpp')).toMatchObject({ installed: true, running: false });
    expect(row(r, 'strata').where[0]).toMatch(/hip-rx9070\\strata\.exe$/);
    expect(row(r, 'lm-studio').installed).toBe(false);
  });

  it('running natively: llama-server holds 9931 and lists its model with size and window; a configured endpoint answering as any OpenAI server', async () => {
    const { deps, requests } = pc({ outputs: { 'tasklist.exe': ok(TASKLIST), 'netstat.exe': ok(NETSTAT) }, servers: { '127.0.0.1:9931': LLAMA, '127.0.0.1:5001': GENERIC }, endpoints: [endpoint('mine', 'My server', 'http://127.0.0.1:5001/v1')] });
    const r = await detectBackends(deps);
    const llama = row(r, 'llama-cpp');
    expect(llama).toMatchObject({ installed: true, running: true, processes: [{ name: 'llama-server.exe', pid: 4242 }], note: 'Running from a folder not among the usual places.' });
    expect(llama.ports).toEqual([{ host: '127.0.0.1', port: 9931, origin: 'native', originDetail: 'llama-server.exe (PID 4242)', models: [{ id: 'qwen3-8b-q4_k_m', quantization: 'Q4_K_M', sizeBytes: 5_027_783_488, parameters: 8_190_735_360, contextMax: 40960, contextServed: 8192, loaded: true }] }]);
    expect(row(r, 'openai').ports).toMatchObject([{ host: '127.0.0.1', port: 5001, endpoint: { id: 'mine', label: 'My server' }, models: [{ id: 'my-model' }] }]);
    expect(requests.every(q => q.redirect === 'manual')).toBe(true);
  });

  it('Ollama answering with its local model and a hosted one, LM Studio, and Strata on 8080', async () => {
    const { deps } = pc({ servers: { '127.0.0.1:11434': OLLAMA, '127.0.0.1:1234': LMSTUDIO, '127.0.0.1:8080': STRATA } });
    const r = await detectBackends(deps);
    expect(row(r, 'ollama').ports[0]!.models.map(m => [m.id, !!m.remote])).toEqual([['llama3.2:3b', false], ['gpt-oss:120b-cloud', true]]);
    expect(row(r, 'lm-studio').ports[0]!.models[0]).toMatchObject({ id: 'qwen/qwen3-8b', contextServed: 16384 });
    expect(row(r, 'strata')).toMatchObject({ running: true, installed: true });
    expect(row(r, 'llama-cpp').running).toBe(false);
  });

  it('linked in Docker: vLLM in a container that publishes 8080 on every address, read with docker ps only because the engine pipe exists; WSL listed, never entered', async () => {
    const files = [`${SYS32}\\tasklist.exe`, `${SYS32}\\netstat.exe`, `${SYS32}\\wsl.exe`, 'C:\\Tools\\docker.exe'];
    const { deps, commands } = pc({ files, outputs: { 'tasklist.exe': ok(TASKLIST), 'netstat.exe': ok(NETSTAT), 'wsl.exe': ok(WSL), 'docker.exe': ok(DOCKER) }, pipes: ['dockerDesktopLinuxEngine'], servers: { '127.0.0.1:8080': VLLM } });
    const r = await detectBackends(deps);
    const vllm = row(r, 'vllm');
    expect(vllm).toMatchObject({ installed: true, running: true, where: ['Docker container qwen38-dflash-262k (vllm/vllm-openai-rocm:latest, running)'] });
    expect(vllm.ports[0]).toMatchObject({ origin: 'docker', reachableFromNetwork: true, models: [{ id: 'qwen3.8-27b', contextServed: 262144 }] });
    expect(r.wsl).toMatchObject({ present: true, distros: [{ name: 'Ubuntu-26.04', state: 'Running' }, { name: 'docker-desktop' }] });
    expect(commands.map(c => c.split(' (')[0])).toEqual(['tasklist.exe /FO CSV /NH', 'netstat.exe -ano', 'wsl.exe -l -v', 'docker.exe ps --no-trunc --format {{json .}}']);
    expect(commands.every(c => /\((\d+) ms\)$/.test(c) && Number(/\((\d+) ms\)$/.exec(c)![1]) <= 10_000)).toBe(true);
  });

  it('WSL and Docker absent: "not present", and neither is run; a Docker CLI whose engine is down is not run either', async () => {
    const { deps, commands } = pc();
    const r = await detectBackends(deps);
    expect(r.wsl).toEqual({ present: false, distros: [], note: 'WSL is not present.' });
    expect(r.docker).toEqual({ present: false, engineRunning: false, containers: [], note: 'Docker is not present.' });
    expect(commands.some(c => /wsl|docker/.test(c))).toBe(false);
    const down = pc({ files: [`${SYS32}\\tasklist.exe`, `${SYS32}\\netstat.exe`, 'C:\\Tools\\docker.exe'] });
    const r2 = await detectBackends(down.deps);
    expect(r2.docker).toMatchObject({ present: true, engineRunning: false, note: expect.stringMatching(/not started to look/) });
    expect(down.commands.some(c => /docker/.test(c))).toBe(false);
  });

  it('loopback only: every request goes to 127.0.0.1 unless the host is a configured endpoint; Hermes is left out with a note', async () => {
    expect(isLoopback('127.0.0.1') && isLoopback('localhost') && isLoopback('[::1]')).toBe(true);
    expect(probeAllowed('192.168.1.20', new Set())).toBe(false);
    expect(probeAllowed('192.168.1.20', new Set(['192.168.1.20']))).toBe(true);
    const { deps, requests } = pc({ servers: { '127.0.0.1:8642': HERMES }, endpoints: [endpoint('hermes', 'Hermes', 'http://127.0.0.1:8642/v1')] });
    const r = await detectBackends(deps);
    expect(requests.every(q => new URL(q.url).hostname === '127.0.0.1')).toBe(true);
    expect(r.notes).toContain('127.0.0.1:8642 is Hermes Agent, an agent rather than a model server; it is left out.');
    expect(r.configured).toEqual([{ id: 'hermes', label: 'Hermes', host: '127.0.0.1:8642', answering: true }]);
    // a host already in the user's configured endpoints may be asked; nothing else beyond loopback is
    const lan = pc({ servers: { '192.168.1.20:8000': GENERIC }, endpoints: [endpoint('lan', 'LAN box', 'http://192.168.1.20:8000/v1')] });
    const r2 = await detectBackends(lan.deps);
    expect(new Set(lan.requests.map(q => new URL(q.url).hostname))).toEqual(new Set(['192.168.1.20', '127.0.0.1']));
    expect(row(r2, 'openai').ports[0]).toMatchObject({ host: '192.168.1.20', port: 8000 });
  });

  it('one command and one request at a time, and the pass stops asking when its time is up', async () => {
    const { deps, concurrency } = pc({ outputs: { 'tasklist.exe': ok(TASKLIST), 'netstat.exe': ok(NETSTAT) }, servers: { '127.0.0.1:9931': LLAMA, '127.0.0.1:11434': OLLAMA } });
    await detectBackends(deps);
    expect(concurrency()).toEqual({ requests: 1, commands: 1 });
    let t = 0;
    const slow = pc({ servers: { '127.0.0.1:9931': { '/v1/models': 'hang' } }, now: () => (t += 20_000) });
    const r = await detectBackends({ ...slow.deps, passMs: 45_000 });
    expect(r.probed.filter(p => p.result === 'not asked: the check ran out of time').length).toBeGreaterThan(0);
    expect(r.probed[0]!.result).toBe('listening, but no answer within the time limit');
  });

  it('getOnce never follows a redirect and reads a refused connection as nothing listening', async () => {
    const { deps } = pc({ servers: { '127.0.0.1:1': { '/x': { redirect: 'http://10.0.0.1/' } } } });
    expect(await getOnce(deps.fetch!, 'http://127.0.0.1:1/x', 200)).toEqual({ kind: 'redirect', status: 302 });
    expect(await getOnce(deps.fetch!, 'http://127.0.0.1:2/x', 200)).toEqual({ kind: 'refused' });
  });

  it('the catalog: every backend says how to find it and how to install it; install places expand only with this PC\'s variables', () => {
    for (const b of BACKENDS) { expect(b.install.line.length).toBeGreaterThan(20); expect(b.health.startsWith('/')).toBe(true); expect(b.models.startsWith('/')).toBe(true); }
    expect(BACKENDS.map(b => b.kind)).toEqual(['llama-cpp', 'ollama', 'lm-studio', 'strata', 'vllm', 'openai']);
    expect(JSON.stringify(BACKENDS.map(b => [b.places, b.nested]))).not.toMatch(/[A-Z]:\\\\/);
    expect(expandPlace('%LOCALAPPDATA%\\Programs\\Ollama\\ollama.exe', { localappdata: 'D:\\L' })).toBe('D:\\L\\Programs\\Ollama\\ollama.exe');
    expect(expandPlace('%LOCALAPPDATA%\\x', {})).toBeUndefined();
  });
});

describe('Backend detection: on demand, kept five minutes, one pass at a time', () => {
  it('reuses a report for five minutes, runs again on fresh, and a second caller joins the pass under way', async () => {
    let t = 1_000_000;
    const { deps, commands } = pc({ now: () => t });
    const d = new BackendDetector(deps);
    expect(d.latest()).toBeNull();
    const [a, b] = await Promise.all([d.check(), d.check(true)]);
    expect(a).toBe(b);
    expect(commands).toHaveLength(2);
    t += 4 * 60_000; expect(await d.check()).toBe(a);
    t += 2 * 60_000; const c = await d.check(); expect(c).not.toBe(a); expect(commands).toHaveLength(4);
    expect(await d.check(true)).not.toBe(c); expect(commands).toHaveLength(6);
    expect(d.busy()).toBe(false);
  });

  it('GET /api/local/backends never checks; POST …/check holds the page key and the approval token, and answers { report }', async () => {
    const { deps, commands } = pc({ servers: { '127.0.0.1:11434': OLLAMA } });
    const h = testApp();
    localDetector(h.ctx, new BackendDetector(deps));
    expect((await call(h.app, 'GET', '/api/local/backends')).json).toEqual({ report: null, checking: false });
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    expect((await call(h.app, 'POST', '/api/local/backends/check', { fresh: true }, { ...headers, ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/local/backends/check', { fresh: true }, { origin: 'http://127.0.0.1:4871' })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/local/backends/check', { fresh: true }, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken })).status).toBe(403);
    expect(commands).toHaveLength(0);
    const res = await call(h.app, 'POST', '/api/local/backends/check', {}, headers);
    expect(res.status).toBe(200);
    expect(res.json.report.backends.find((b: { kind: string }) => b.kind === 'ollama')).toMatchObject({ running: true, ports: [{ port: 11434 }] });
    const later = await call(h.app, 'GET', '/api/local/backends');
    expect(later.json.report.at).toBe(res.json.report.at);
    expect(commands).toHaveLength(2);
  });
});
