import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HardwareProfile } from '@shared/local-hardware';
import type { DetectionReport } from '@shared/local-backends';
import { LocalModelsView } from '../LocalModels';

/** Local models (upgrade plan 4.1 and 4.2, 2026-11-10): the rows as drawn. */

const GIB = 1024 ** 3, MIB = 1024 ** 2;
const AT = new Date(Date.now() - 20_000).toISOString();
const PROFILE: HardwareProfile = {
  at: AT, tookMs: 900, platform: 'win32',
  gpus: [
    { id: '1002-7551-0', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', vendorId: '1002', deviceId: '7551', driver: '32.0.32015.7029', integrated: { value: false, source: 'vulkaninfo' },
      dedicatedTotalBytes: { value: 31.72 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 9 * MIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 31.71 * GIB, source: 'gpu-counters', note: 'Computed: the total (DirectX record) less the dedicated usage.' } },
    { id: '10de-2702-0', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: '621.14', integrated: { value: false, source: 'vulkaninfo' },
      dedicatedTotalBytes: { value: 16376 * MIB, source: 'nvidia-smi' }, dedicatedUsedBytes: { value: 4240 * MIB, source: 'nvidia-smi' }, dedicatedFreeBytes: { value: 11806 * MIB, source: 'nvidia-smi' } },
    { id: '1002-13c0-0', name: 'AMD Radeon(TM) Graphics', vendor: 'amd', vendorId: '1002', deviceId: '13c0', driver: null, integrated: { value: true, source: 'vulkaninfo' },
      dedicatedTotalBytes: { value: 1.97 * GIB, source: 'dxgi-registry', note: 'The processor\'s own graphics.' }, dedicatedUsedBytes: { value: null, source: 'none', note: 'no counter' }, dedicatedFreeBytes: { value: null, source: 'none', note: 'needs both' } },
  ],
  left: [{ name: 'VirtualMonitor Device', why: 'a virtual display adapter' }],
  memory: { totalBytes: { value: 61.5 * GIB, source: 'node-os' }, freeBytes: { value: 6 * GIB, source: 'node-os' } },
  routes: [
    { name: 'CUDA', state: 'available', evidence: 'nvcuda.dll is in System32 and the NVIDIA driver is 621.14.', source: 'system32' },
    { name: 'Vulkan', state: 'available', evidence: 'vulkan-1.dll is in System32.', source: 'system32' },
    { name: 'HIP', state: 'not-found', evidence: 'No AMD runtime.', source: 'system32' },
  ],
  sources: [{ name: 'nvidia-smi', state: 'read', detail: '1 card' }, { name: 'vulkaninfo', state: 'absent', detail: 'Not installed' }],
  notes: [],
};

const install = (line: string, url?: string, nativeWindows = true) => ({ line, ...(url ? { url } : {}), nativeWindows });
const REPORT: DetectionReport = {
  at: AT, tookMs: 1200,
  backends: [
    { kind: 'llama-cpp', label: 'llama.cpp server', role: 'first', installed: true, where: [], running: true, processes: [{ name: 'llama-server.exe', pid: 4242 }], note: 'Running from a folder not among the usual places.',
      ports: [{ host: '127.0.0.1', port: 9931, origin: 'native', originDetail: 'llama-server.exe (PID 4242)', models: [{ id: 'qwen3-8b-q4_k_m', sizeBytes: 5_027_783_488, quantization: 'Q4_K_M', contextMax: 40960, contextServed: 8192, loaded: true }] }],
      install: install('Run winget install llama.cpp.', 'https://github.com/ggml-org/llama.cpp/releases') },
    { kind: 'ollama', label: 'Ollama', role: 'second', installed: true, where: ['C:\\Users\\u\\AppData\\Local\\Programs\\Ollama\\ollama.exe'], running: false, processes: [], ports: [], install: install('Run OllamaSetup.exe.', 'https://ollama.com/download/windows') },
    { kind: 'lm-studio', label: 'LM Studio', role: 'linked', installed: false, where: [], running: false, processes: [], ports: [], install: install('Install LM Studio from its site and start its server.', 'https://lmstudio.ai/download') },
    { kind: 'vllm', label: 'vLLM', role: 'linked', installed: true, where: ['Docker container qwen38 (vllm/vllm-openai-rocm, running)'], running: true, processes: [], note: 'Inside WSL it is not looked for.',
      ports: [{ host: '127.0.0.1', port: 8080, origin: 'docker', originDetail: 'container qwen38 (vllm/vllm-openai-rocm)', reachableFromNetwork: true, models: [{ id: 'qwen3.8-27b', contextServed: 262144, loaded: true }] }],
      install: install('No native Windows build.', 'https://docs.vllm.ai/', false) },
    { kind: 'openai', label: 'Any OpenAI-compatible server', role: 'linked', installed: null, where: [], running: true, processes: [],
      ports: [{ host: '127.0.0.1', port: 11434, origin: 'native', originDetail: 'ollama.exe (PID 9)', models: [{ id: 'gpt-oss:120b-cloud', remote: true }] }, { host: '127.0.0.1', port: 5001, origin: 'unknown', asksForKey: true, endpoint: { id: 'mine', label: 'My server' }, models: [], modelsError: 'It asks for its key.' }],
      install: install('Any server on this PC that answers /v1/models.') },
  ],
  wsl: { present: true, distros: [{ name: 'Ubuntu-26.04', state: 'Stopped', version: 2, isDefault: true }] },
  docker: { present: true, engineRunning: true, containers: [{ name: 'qwen38', image: 'vllm/vllm-openai-rocm', state: 'running', ports: [] }] },
  configured: [{ id: 'old', label: 'Old server', host: '127.0.0.1:8081', answering: false }],
  probed: [], notes: [],
};

const render = (props: Parameters<typeof LocalModelsView>[0]) => renderToStaticMarkup(createElement(LocalModelsView, props));
/** The backends list lives on the Engines tab since the four tabs (cockpit plan C4). */
const engines = (props: Parameters<typeof LocalModelsView>[0]) => render({ tab: 'engines', ...props });

describe('Local models: the four tabs (cockpit plan C4)', () => {
  const parts = { engines: createElement('p', null, 'ENGINES PART'), models: createElement('p', null, 'MODELS PART'), profiles: createElement('p', null, 'SERVERS PART') };
  it('draws Hardware, Engines, Models and Servers in that order in the app\'s segmented control, the one shown pressed', () => {
    const html = render({ profile: PROFILE, report: REPORT, ...parts });
    const tabs = [...html.matchAll(/<button type="button" role="tab"[^>]*aria-selected="(true|false)"[^>]*>([^<]+)<\/button>/g)].map((m) => [m[2], m[1]]);
    expect(tabs).toEqual([['Hardware', 'true'], ['Engines', 'false'], ['Models', 'false'], ['Servers', 'false']]);
    expect(html).toContain('class="seg small lm-tabs" role="tablist" aria-label="Local models tabs"');
    expect(html).toContain('role="tabpanel"');
    // a panel of its own (2026-11-22): the tabs stand in the head, the tab's content in the body that scrolls by itself
    expect(html.indexOf('class="lm-head"')).toBeLessThan(html.indexOf('role="tablist"'));
    expect(html.indexOf('role="tablist"')).toBeLessThan(html.indexOf('class="tl-scroll lm-body"'));
    expect(html.indexOf('class="tl-scroll lm-body"')).toBeLessThan(html.indexOf('role="tabpanel"'));
  });

  it('each tab holds its own part and only that: the cards and Will it fit, the engines and the backends, the models, the servers', () => {
    const hw = render({ profile: PROFILE, report: REPORT, ...parts });
    expect(hw).toContain('AMD Radeon AI PRO R9700');
    expect(hw).toContain('Will it fit?');
    for (const other of ['ENGINES PART', 'MODELS PART', 'SERVERS PART', 'Model servers on this PC']) expect(hw).not.toContain(other);
    const en = render({ tab: 'engines', profile: PROFILE, report: REPORT, ...parts });
    expect(en).toContain('ENGINES PART');
    expect(en).toContain('Model servers on this PC');
    expect(en).toContain('running on 127.0.0.1:9931');
    for (const other of ['Will it fit?', 'Graphics cards', 'MODELS PART', 'SERVERS PART']) expect(en).not.toContain(other);
    const mo = render({ tab: 'models', profile: PROFILE, report: REPORT, ...parts });
    expect(mo).toContain('MODELS PART');
    for (const other of ['ENGINES PART', 'SERVERS PART', 'Will it fit?', 'Model servers on this PC']) expect(mo).not.toContain(other);
    const se = render({ tab: 'servers', profile: PROFILE, report: REPORT, ...parts });
    expect(se).toContain('SERVERS PART');
    for (const other of ['ENGINES PART', 'MODELS PART', 'Will it fit?']) expect(se).not.toContain(other);
    expect(se).toMatch(/aria-selected="true" aria-pressed="true">Servers</);
    // the readings' line and Check again are on every tab
    for (const html of [hw, en, mo, se]) expect(html).toContain('Check again');
  });

  it('the Hardware tab says Will it fit waits while the backends are still being checked', () => {
    expect(render({ profile: PROFILE })).toContain('Will it fit? waits for the check of the model servers on this PC.');
  });
});

describe('Local models: the hardware', () => {
  it('shows each card with its video memory, free memory and their sources, the integrated graphics marked and not counted', () => {
    const html = render({ profile: PROFILE });
    for (const text of ['Local models', 'AMD Radeon AI PRO R9700', 'AMD card', '31.7 GiB · Windows&#x27; DirectX adapter record', 'NVIDIA card', '16.0 GiB · nvidia-smi (the NVIDIA driver)', '11.5 GiB · nvidia-smi', 'integrated graphics, not counted', 'shared with system RAM', 'Driver', '621.14']) expect(html).toContain(text);
  });

  it('shows system RAM, the routes, what was left out, how each source fared, and the age of the reading', () => {
    const html = render({ profile: PROFILE });
    for (const text of ['System RAM', '6.0 GiB free of 61.5 GiB', 'CUDA available', 'Vulkan available', 'HIP not found', 'Not counted: VirtualMonitor Device (a virtual display adapter).', 'nvidia-smi: read (1 card)', 'vulkaninfo: not present (Not installed)', 'Hardware read', 'kept a minute', 'Check again']) expect(html).toContain(text);
  });

  it('says unknown with the reason, an error in words, and reading while it reads', () => {
    const unknown: HardwareProfile = { ...PROFILE, gpus: [{ ...PROFILE.gpus[0]!, dedicatedTotalBytes: { value: null, source: 'none', note: 'No source gave it' }, dedicatedFreeBytes: { value: null, source: 'none', note: 'needs both' } }] };
    expect(render({ profile: unknown })).toContain('unknown (No source gave it)');
    expect(render({ hardwareError: 'timed out' })).toContain('The hardware could not be read: timed out');
    expect(render({})).toContain('Reading this PC');
    expect(render({ busy: true })).toContain('Checking…');
  });
});

describe('Local models: the backends', () => {
  it('a backend running natively: its port, its process, where it runs and its models with size, quantisation and window', () => {
    const html = engines({ profile: PROFILE, report: REPORT });
    for (const text of ['llama.cpp server', 'running on 127.0.0.1:9931', 'llama-server.exe (PID 4242)', 'Runs natively: llama-server.exe (PID 4242)', 'qwen3-8b-q4_k_m · 4.7 GiB · Q4_K_M · 8,192 tokens served · loaded', 'Running from a folder not among the usual places.']) expect(html).toContain(text);
  });

  it('installed and stopped shows where; not installed shows its one line and its link, and nothing to start or stop', () => {
    const html = engines({ profile: PROFILE, report: REPORT });
    for (const text of ['installed, not running', 'C:\\Users\\u\\AppData\\Local\\Programs\\Ollama\\ollama.exe', 'not installed', 'Install LM Studio from its site and start its server.', 'href="https://lmstudio.ai/download"', 'lmstudio.ai/download']) expect(html).toContain(text);
    expect(html).not.toMatch(/>Start\b|>Stop\b/);
    // a running or installed backend does not repeat its install line
    expect(html).not.toContain('Run winget install llama.cpp.');
    expect(html).not.toContain('Run OllamaSetup.exe.');
  });

  it('linked in Docker: where it runs, the network warning, and that it is never started, stopped or replaced; a key asked for; WSL and Docker in a line', () => {
    const html = engines({ profile: PROFILE, report: REPORT });
    for (const text of ['Runs in Docker: container qwen38 (vllm/vllm-openai-rocm)', 'other machines on the network may reach it', 'Linked: Lattice Aspect uses it and shows its state; it never starts, stops, changes or replaces it.', 'qwen3.8-27b · 262,144 tokens served · loaded', 'Configured as My server. Asks for its key', 'It asks for its key.', 'WSL: Ubuntu-26.04 stopped (default). Docker: qwen38 (running).', 'Old server at 127.0.0.1:8081 (not answering)', 'gpt-oss:120b-cloud · hosted elsewhere, not offered', 'Backends checked', 'kept five minutes']) expect(html).toContain(text);
  });

  it('will it fit: a model picked from a running backend, the estimate with its arithmetic and what cannot be known; hosted models never offered', () => {
    const html = render({ profile: PROFILE, report: REPORT, initialPick: 'llama-cpp|127.0.0.1:9931|qwen3-8b-q4_k_m' });
    for (const text of ['Will it fit?', 'qwen3-8b-q4_k_m · llama.cpp server on 127.0.0.1:9931 · 4.7 GiB', 'value="8192"', 'The weights fit on AMD Radeon AI PRO R9700', 'Weights ≈ the file size: 4.7 GiB (Q4_K_M).', 'AMD Radeon(TM) Graphics is left out', 'What cannot be known without loading it', 'Speed: how fast it reads a prompt']) expect(html).toContain(text);
    expect(html).toContain('<option value="vllm|127.0.0.1:8080|qwen3.8-27b"');
    expect(html).not.toContain('<option value="openai|127.0.0.1:11434|gpt-oss:120b-cloud"');
    // vLLM gives no size: the answer says so instead of guessing
    expect(render({ profile: PROFILE, report: REPORT, initialPick: 'vllm|127.0.0.1:8080|qwen3.8-27b' })).toContain('Not enough is known about this model to say whether it fits.');
  });

  it('nothing running: nothing to pick, said so; an error in words; checking while it checks', () => {
    const idle: DetectionReport = { ...REPORT, backends: REPORT.backends.map((b) => ({ ...b, running: false, ports: [] })) };
    expect(render({ profile: PROFILE, report: idle })).toContain('None is running now, so there is nothing to pick.');
    expect(engines({ backendsError: 'refused' })).toContain('The backends could not be checked: refused');
    expect(engines({ profile: PROFILE })).toContain('Checking for local model servers…');
  });
});
