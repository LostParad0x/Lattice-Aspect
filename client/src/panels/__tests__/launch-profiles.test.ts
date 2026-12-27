import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HardwareProfile } from '@shared/local-hardware';
import type { DetectionReport } from '@shared/local-backends';
import type { CapabilitiesReport, LaunchProfile, LlamaCapabilities, ProfileView, ProfilesReport } from '@shared/local-profiles';
import { ProfileForm, ProfilesView, asksCapabilities, modelsFor, programsFor, profileStatus, specLabel } from '../LaunchProfiles';

/** Local models › Profiles (upgrade plan 4.4, 2026-11-10): the rows and the form as drawn. */

const GIB = 1024 ** 3;
const AGO = new Date(Date.now() - 5 * 60_000).toISOString();
const HARDWARE: HardwareProfile = {
  at: AGO, tookMs: 500, platform: 'win32',
  gpus: [{ id: '10de-2702-0', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: '621.14', integrated: { value: false, source: 'vulkaninfo' },
    dedicatedTotalBytes: { value: 16 * GIB, source: 'nvidia-smi' }, dedicatedUsedBytes: { value: 1 * GIB, source: 'nvidia-smi' }, dedicatedFreeBytes: { value: 15 * GIB, source: 'nvidia-smi' } }],
  left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [],
};
const base = (over: Partial<LaunchProfile>): LaunchProfile => ({ id: 'a1b2c3d4', name: 'Qwen 8B', backend: 'llama-cpp', executable: 'C:\\llama\\llama-server.exe', model: 'D:\\Models\\qwen3-8b.gguf', port: 9100, contextTokens: 8192, extraArgs: [], leaveRunning: false, startTimeoutSec: 180, ...over });
const cmd = { command: 'C:\\llama\\llama-server.exe', args: ['-m', 'D:\\Models\\qwen3-8b.gguf', '--host', '127.0.0.1', '--port', '9100', '-c', '8192'], env: {}, line: 'C:\\llama\\llama-server.exe -m D:\\Models\\qwen3-8b.gguf --host 127.0.0.1 --port 9100 -c 8192' };
const view = (over: Partial<ProfileView>, p: Partial<LaunchProfile> = {}): ProfileView => ({ profile: base(p), backendLabel: 'llama.cpp server', startable: true, command: cmd, state: 'stopped', ...over });
const BACKENDS: ProfilesReport['backends'] = [
  { kind: 'llama-cpp', label: 'llama.cpp server', startable: true, health: '/health', defaultPort: 9931 },
  { kind: 'ollama', label: 'Ollama', startable: true, health: '/api/tags', defaultPort: 11434 },
  { kind: 'vllm', label: 'vLLM', startable: false, health: '/health', defaultPort: 8000 },
];
const DETECTION: DetectionReport = {
  at: AGO, tookMs: 900, configured: [], probed: [], notes: [], wsl: { present: false, distros: [] }, docker: { present: false, engineRunning: false, containers: [] },
  backends: [
    { kind: 'llama-cpp', label: 'llama.cpp server', role: 'first', installed: true, where: ['C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links\\llama-server.exe', 'Docker container llama (ghcr.io/ggml-org/llama.cpp, running)'], running: false, processes: [], ports: [], install: { line: 'x', nativeWindows: true } },
    { kind: 'ollama', label: 'Ollama', role: 'second', installed: true, where: ['C:\\Users\\u\\AppData\\Local\\Programs\\Ollama\\ollama.exe'], running: true, processes: [], install: { line: 'x', nativeWindows: true },
      ports: [{ host: '127.0.0.1', port: 11434, origin: 'native', models: [{ id: 'qwen3:8b', sizeBytes: 5 * GIB }, { id: 'big:70b', sizeBytes: 40 * GIB }, { id: 'cloud:1t', remote: true }] }] },
  ],
};

const render = (report: ProfilesReport) => renderToStaticMarkup(createElement(ProfilesView, { report, hardware: HARDWARE, detection: DETECTION }));

describe('Profiles: the rows', () => {
  it('draws each state with its controls: stopped with Start, running with Stop and its endpoint, failed with its log, linked with no Stop', () => {
    const html = render({ backends: BACKENDS, profiles: [
      view({ state: 'stopped' }, { id: 'aaaaaaa1', name: 'Stopped one' }),
      view({ state: 'running', since: AGO, pid: 4242, endpointId: 'profile-aaaaaaa2', detail: 'Answered /health after 7 s.' }, { id: 'aaaaaaa2', name: 'Running one' }),
      view({ state: 'failed', detail: 'Failed one ended with exit code 3 before it answered /health on 127.0.0.1:9100.', lines: ['load_model: error loading model', '[agentic-os] ended with exit code 3.'] }, { id: 'aaaaaaa3', name: 'Failed one' }),
      view({ state: 'linked', command: undefined, startable: false, backendLabel: 'vLLM', endpointId: 'profile-aaaaaaa4', health: { at: AGO, answering: true, status: 200, ours: false } }, { id: 'aaaaaaa4', name: 'vLLM in WSL', backend: 'vllm', executable: undefined, model: 'qwen3.8-27b', port: 8000 }),
    ] });
    const row = (name: string) => html.slice(html.indexOf(`aria-label="Profile ${name}"`), html.indexOf('</li>', html.indexOf(`aria-label="Profile ${name}"`)));
    expect(row('Stopped one')).toMatch(/>stopped</);
    expect(row('Stopped one')).toMatch(/>Start</);
    expect(row('Stopped one')).not.toMatch(/>Stop</);
    expect(row('Stopped one')).toContain('Command: <code class="sy-path">C:\\llama\\llama-server.exe -m D:\\Models\\qwen3-8b.gguf --host 127.0.0.1 --port 9100 -c 8192</code>');
    expect(row('Running one')).toMatch(/running since [^<]*\d{2}[^<]* \(PID 4242\)/);
    expect(row('Running one')).toMatch(/>Stop</);
    expect(row('Running one')).not.toMatch(/>Start</);
    expect(row('Running one')).toContain('Local agents can use it now, as Running one.');
    expect(row('Running one')).not.toMatch(/>Remove</);
    expect(row('Failed one')).toMatch(/>failed</);
    expect(row('Failed one')).toContain('load_model: error loading model');
    expect(row('Failed one')).toMatch(/>Start</);
    expect(row('vLLM in WSL')).toContain('linked: answering, not started by Lattice Aspect');
    expect(row('vLLM in WSL')).toContain('Linked only: Lattice Aspect does not start or stop vLLM');
    expect(row('vLLM in WSL')).not.toMatch(/>Start<|>Stop</);
    expect(row('vLLM in WSL')).toMatch(/>Health</);
    expect(html).toMatch(/>Add a profile</);
  });

  it('warns plainly when the model would not fit, and Start stays there', () => {
    const html = render({ backends: BACKENDS, profiles: [view({ modelBytes: 40 * GIB }, { name: 'Too big' }), view({ modelBytes: 5 * GIB }, { id: 'bbbbbbb2', name: 'Fits' })] });
    const big = html.slice(html.indexOf('aria-label="Profile Too big"'), html.indexOf('aria-label="Profile Fits"'));
    expect(big).toMatch(/By this PC&#x27;s hardware the model likely does not fit: .* You can still start it\./);
    expect(big).toMatch(/<button type="button" class="ide-link">Start<\/button>/);
    expect(html.slice(html.indexOf('aria-label="Profile Fits"'))).not.toMatch(/does not fit/);
  });

  it('says why there is nothing yet, and a failed read', () => {
    expect(render({ backends: BACKENDS, profiles: [] })).toMatch(/No launch profile yet/);
    expect(renderToStaticMarkup(createElement(ProfilesView, { error: 'boom' }))).toMatch(/could not be read: boom/);
    expect(profileStatus(view({ state: 'stopped', startable: false, command: undefined }, { backend: 'vllm' })).text).toBe('linked only, not answering at its last check');
  });
});

describe('Profiles: the form', () => {
  it('offers the programs and models detection found, and shows the command it would run', () => {
    expect(programsFor('llama-cpp', DETECTION)).toEqual(['C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links\\llama-server.exe']);
    expect(modelsFor('ollama', DETECTION)).toEqual(['qwen3:8b', 'big:70b']);
    const html = renderToStaticMarkup(createElement(ProfileForm, { backends: BACKENDS, detection: DETECTION, initial: view({}, { name: 'Edit me', gpuLayers: 40, extraArgs: ['--jinja'] }), onSave: async () => undefined, onCancel: () => undefined }));
    expect(html).toContain('value="C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links\\llama-server.exe"');
    expect(html).toContain('Command: <code class="sy-path">C:\\llama\\llama-server.exe -m D:\\Models\\qwen3-8b.gguf --host 127.0.0.1 --port 9100 -c 8192 -ngl 40 --alias edit-me --jinja</code>');
    expect(html).toMatch(/Leave it running when the app quits/);
    expect(html).not.toMatch(/checked=""/);
    expect(html).toMatch(/vLLM \(linked only\)/);
  });
});

// cockpit plan C2: what build 12395 lists (read from its --help in server/__tests__/local-capabilities.test.ts), and an
// older build that lists none of the settings
const EXE = 'C:\\llama\\llama-server.exe';
const B12395: LlamaCapabilities = {
  flags: ['--alias', '-a', '--mmproj', '-mm', '--spec-type', '--spec-draft-model', '-md', '--spec-draft-n-max', '--cache-type-k', '-ctk', '--cache-type-v', '-ctv', '--flash-attn', '-fa', '--load-mode', '-lm', '-b', '--batch-size', '-ub', '--ubatch-size', '-np', '--parallel', '--list-devices'],
  specTypes: ['none', 'draft-simple', 'draft-eagle3', 'draft-mtp', 'draft-dflash', 'draft-dspark', 'draft-dflash2'], kvTypes: ['f32', 'f16', 'bf16', 'f8_e4m3', 'q8_0', 'q4_0', 'q4_1', 'iq4_nl', 'q5_0', 'q5_1'],
  loadModes: ['auto', 'none', 'mmap'], flashAttention: true, at: AGO,
};
const OLD: LlamaCapabilities = { flags: ['-m', '--model', '-fa', '--flash-attn', '--no-mmap'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: false, at: AGO };
const form = (p: Partial<LaunchProfile>, capabilities?: CapabilitiesReport, devices?: Parameters<typeof ProfileForm>[0]['devices']) =>
  renderToStaticMarkup(createElement(ProfileForm, { backends: BACKENDS, detection: DETECTION, initial: view({}, p), onSave: async () => undefined, onCancel: () => undefined, capabilities, devices }));
/** The markup of one labelled field, from its label's text to the label's end. */
const field = (html: string, text: string) => { const at = html.indexOf(text); return html.slice(html.lastIndexOf('<label', at), html.indexOf('</label>', at)); };

describe('Profiles: the server settings (cockpit plan C2)', () => {
  it('groups a llama.cpp profile\'s settings under Model, Memory, Speculative decoding, Throughput, Devices and Advanced, in that order', () => {
    const html = form({ name: 'Grouped' });
    // each section is a group named by its heading
    const headings = (h: string) => [...h.matchAll(/<div class="lp-sec" role="group" aria-labelledby="([^"]+)"><h5 class="lp-h" id="([^"]+)">([^<]+)<\/h5>/g)].map(m => (expect(m[2]).toBe(m[1]), m[3]));
    expect(headings(html)).toEqual(['Model', 'Memory', 'Speculative decoding', 'Throughput', 'Devices', 'Advanced']);
    const order = ['Model file', 'Name on the server', 'Vision projector', 'Window (tokens)', 'Layers on the card', 'KV cache type', 'Flash attention', 'Load without memory mapping', 'Method', 'Batch', 'Micro-batch', 'Concurrent requests', 'Discover devices', 'Extra arguments'];
    const at = order.map(t => html.indexOf(t));
    expect(at.every(i => i >= 0), order.filter((_, i) => at[i]! < 0).join(', ')).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // the name on the server shows what is sent when it is left empty; the command carries it
    expect(field(html, 'Name on the server')).toContain('placeholder="grouped"');
    expect(html).toContain('--alias grouped');
    // until the build answers, every field is offered
    expect(html).not.toMatch(/disabled=""/);
    expect(html).not.toMatch(/This build of llama\.cpp/);
    // Ollama has none of them
    const ollama = form({ backend: 'ollama', executable: 'C:\\o\\ollama.exe', model: 'qwen3:8b', port: 11434 });
    expect(headings(ollama)).toEqual(['Advanced']);
    expect(ollama).not.toMatch(/Name on the server|Speculative decoding|Concurrent requests/);
  });

  it('offers the build\'s speculative methods by plain name, the draft file only for a draft method, draft tokens also for MTP', () => {
    const caps = { executable: EXE, capabilities: B12395 };
    const off = form({ name: 'Off' }, caps);
    expect(off).toContain('<option value="none" selected="">Disabled</option>');
    expect(off).toContain('<option value="draft-mtp">MTP (head in the model file)</option>');
    expect(off).toContain('<option value="draft-simple">Draft model</option>');
    expect(off).toContain('<option value="draft-dflash2">DFlash2</option>');
    expect(off).toContain('<option value="draft-dspark">DSpark</option>');
    expect(off).toContain('<option value="draft-eagle3">EAGLE-3</option>');
    expect(off).toContain('<option value="draft-dflash">DFlash</option>');
    // the chosen method's own value sits beside its name, faint; one with no plain name is shown by its value alone
    expect(off).not.toContain('lp-flag');
    expect(field(form({ name: 'MTP', speculative: { method: 'draft-mtp' } }, caps), 'Method')).toContain('<span class="lp-flag faint">draft-mtp</span>');
    expect(field(form({ name: 'Lili', speculative: { method: 'draft-lilicorr' } }, caps), 'Method')).not.toContain('lp-flag');
    expect(off).not.toMatch(/Draft model file|Draft tokens/);
    const mtp = form({ name: 'MTP', speculative: { method: 'draft-mtp', draftTokens: 3 } }, caps);
    expect(mtp).not.toContain('Draft model file');
    expect(mtp).toContain('Draft tokens');
    expect(mtp).toContain('--spec-type draft-mtp --spec-draft-n-max 3');
    const draft = form({ name: 'Draft', speculative: { method: 'draft-simple', draftModel: 'F:\\m\\draft.gguf' } }, caps);
    expect(draft).toContain('Draft model file');
    expect(draft).toContain('--spec-type draft-simple --spec-draft-model F:\\m\\draft.gguf');
    // KV cache types: the build's, less any a profile cannot take (f8_e4m3 has no known size here)
    expect(field(off, 'KV cache type')).toContain('<option value="q8_0">q8_0</option>');
    expect(field(off, 'KV cache type')).not.toContain('f8_e4m3');
    expect(specLabel('ngram-mod')).toBe('N-gram (mod)');
    expect(specLabel('draft-lilicorr')).toBe('draft-lilicorr');
    // before the build answers, the form offers the four methods it started with
    expect([...form({ name: 'Unread' }).matchAll(/<option value="((?:draft|ngram)-[^"]+)"/g)].map(m => m[1])).toEqual(['draft-mtp', 'draft-simple', 'draft-dflash2', 'draft-dspark']);
  });

  it('disables what the build cannot do, each with its reason; a build that could not be read offers everything and says so', () => {
    const html = form({ name: 'Old build' }, { executable: EXE, capabilities: OLD });
    for (const [label, reason] of [
      ['Name on the server', 'This build of llama.cpp has no --alias, so the model&#x27;s name on the server cannot be set.'],
      ['Vision projector', 'This build of llama.cpp has no --mmproj, so a vision projector cannot be set.'],
      ['KV cache type', 'This build of llama.cpp has no --cache-type-k, so the KV cache type cannot be set.'],
      ['Flash attention', 'This build of llama.cpp lists --flash-attn without on, off or auto, so flash attention cannot be set from here.'],
      ['Load without memory mapping', 'This build of llama.cpp has no --load-mode, so loading without memory mapping cannot be set. It lists --no-mmap, which can go in the extra arguments.'],
      ['Method', 'This build of llama.cpp has no --spec-type, so speculative decoding cannot be set.'],
      ['Micro-batch', 'This build of llama.cpp has no -ub, so the micro-batch size cannot be set.'],
      ['Concurrent requests', 'This build of llama.cpp has no -np, so concurrent requests cannot be set.'],
    ] as const) {
      expect(field(html, label), label).toMatch(/disabled=""/);
      expect(field(html, label), label).toContain(reason);
    }
    // each stays in the form, disabled, its one-line reason directly under the control
    expect(field(html, 'Method')).toMatch(/<\/select><span class="lp-reason faint tiny" role="note">This build of llama\.cpp has no --spec-type/);
    expect(field(html, 'Concurrent requests')).toMatch(/disabled="" [^>]*\/><span class="lp-reason faint tiny" role="note">This build of llama\.cpp has no -np/);
    // a read for another program does not count
    expect(form({ name: 'Other' }, { executable: 'C:\\other\\llama-server.exe', capabilities: OLD })).not.toMatch(/disabled=""/);
    const failed = form({ name: 'Failed' }, { executable: EXE, problem: 'llama-server --help did not finish within 15 seconds and was ended.' });
    expect(failed).toContain('What this build can do could not be read: llama-server --help did not finish within 15 seconds and was ended. Every setting is offered; Start checks again.');
    expect(failed).not.toMatch(/disabled=""/);
    expect(asksCapabilities(EXE)).toBe(true);
    expect(asksCapabilities('llama-server.exe')).toBe(false);
    expect(asksCapabilities('C:\\Windows\\System32\\cmd.exe')).toBe(false);
  });

  it('lists the devices the build reports, one row each to tick, ticked when the devices field names it, under one caption', () => {
    const devices = { executable: EXE, devices: [
      { id: 'Vulkan0', name: 'NVIDIA GeForce RTX 4080 SUPER', totalMiB: 16045, freeMiB: 15277 },
      { id: 'Vulkan1', name: 'AMD Radeon AI PRO R9700', totalMiB: 32624, freeMiB: 31707 },
    ] };
    const html = form({ name: 'Devices', devices: 'Vulkan1' }, undefined, devices);
    expect(html).toContain('aria-label="Devices the build reports"');
    expect(field(html, '>Vulkan1<')).toMatch(/checked=""/);
    expect(field(html, '>Vulkan0<')).not.toMatch(/checked=""/);
    expect(field(html, '>Vulkan0<')).toContain('<span class="lp-dev-id">Vulkan0</span><span class="lp-dev-name">NVIDIA GeForce RTX 4080 SUPER</span><span class="lp-dev-mem">15.7 GiB</span><span class="lp-dev-mem">14.9 GiB free</span>');
    expect(html.match(/as the build reports/g)).toEqual(['as the build reports']);
    expect(html).toContain('The free figures are as the build reports them.');
    expect(form({ name: 'None' }, undefined, { executable: EXE, devices: [] })).toContain('The build reports no device it can use.');
    expect(form({ name: 'Refused' }, undefined, { executable: EXE, problem: 'llama-server --list-devices failed' })).toContain('The devices could not be listed: llama-server --list-devices failed');
  });

  it('each running row shows the window it serves, and the amber line when it is less than it is set up for', () => {
    const html = render({ backends: BACKENDS, profiles: [
      view({ state: 'running', since: AGO, servedWindow: 32768, vision: true, detail: 'Answered /health after 7 s.' }, { id: 'ccccccc1', name: 'Full', contextTokens: 32768 }),
      view({ state: 'running', since: AGO, servedWindow: 201520, detail: 'Short is serving a 201,520 tokens window, less than the 262,144 tokens it is set up for.' }, { id: 'ccccccc2', name: 'Short', contextTokens: 262144 }),
    ] });
    const full = html.slice(html.indexOf('aria-label="Profile Full"'), html.indexOf('aria-label="Profile Short"'));
    expect(full).toContain('Serving a 32,768 tokens window.');
    expect(full).toContain('Image input is on.');
    expect(full).not.toContain('sy-warn');
    const short = html.slice(html.indexOf('aria-label="Profile Short"'));
    expect(short).toContain('<p class="sy-warn tiny" role="note">Short is serving a 201,520 tokens window, less than the 262,144 tokens it is set up for.</p>');
    expect(short).not.toContain('Serving a 201,520');
  });
});
