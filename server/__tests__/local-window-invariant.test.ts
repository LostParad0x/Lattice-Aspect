import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, submitLikeARuntime, waitFor } from './helpers.js';
import { randomUUID } from 'node:crypto';
import type { ModelChoiceBody } from '../../shared/components-model.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { modelCards } from '../local/component.js';
import { LaunchProfiles } from '../local/profiles.js';
import { OneClick, oneClickSteps, type OneClickDeps } from '../local/oneclick.js';
import { oneClickDeps } from '../local/routes.js';
import { localModelToolsFor } from '../local/agent-tools.js';
import { LOCAL_ACTIONS } from '../voice/local-actions.js';
import { WINDOW_REQUIRED, type LaunchProfile, type ProfilesReport } from '../../shared/local-profiles.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import type { DetectionReport } from '../../shared/local-backends.js';
import type { EngineInstall, EngineRowView, EnginesReport } from '../../shared/local-engines.js';
import type { GgufFacts, LibraryModel, LibraryReport } from '../../shared/local-models.js';
import type { CatalogModel, CatalogProfile, CatalogReport } from '../../shared/local-catalog.js';
import type { HubPick } from '../../shared/local-hub-search.js';
import type { OneClickRunView } from '../../shared/local-oneclick.js';
import { setupSteps, type SetupState } from '../../shared/local-setup.js';
import { SetupView, setupMoreSettingsPrefill } from '../../client/src/panels/LocalSetup.js';
import { launchPrefill } from '../../client/src/panels/LocalCatalog.js';
import { ProfileForm, ProfilesView } from '../../client/src/panels/LaunchProfiles.js';

/**
 * Window invariant across every path that can create or start a launch profile (2026-11-24, "Yes, show tight"):
 * a launch profile for a startable model server always carries an explicit window that the person or a plain fit chose;
 * Lattice Aspect never saves or starts one with no window, and never fills a tight window in silently.
 *
 * Walks all 8 paths in both:
 *  - tight-only: 8.3 GiB model on an RTX 4080 SUPER driving a Windows display with 11.26 GiB free (only 4,096 fits, tight)
 *  - plain-fit:  4.0 GiB model on the same card (16,384+ fits plainly)
 */

const GIB = 1024 ** 3, MIB = 1024 ** 2;
const STANDIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-model-server.cjs');
const AT = new Date().toISOString();
const REV = 'c'.repeat(40), SHA_TIGHT = '1'.repeat(64), SHA_PLAIN = '2'.repeat(64);

const children: ChildProcess[] = [];
const dirs: string[] = [];
const ocRuns: OneClick[] = [];

afterEach(async () => {
  for (const r of ocRuns.splice(0)) await r.shutdown();
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* log still open */ } }
});

function sandbox() {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'win-inv-'));
  dirs.push(dir);
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const llama = path.join(bin, 'llama-server.exe'), ollama = path.join(bin, 'ollama.exe');
  const tightFile = path.join(dir, 'Llama-8.3G.gguf'), plainFile = path.join(dir, 'Llama-4.0G.gguf');
  fs.writeFileSync(llama, ''); fs.writeFileSync(ollama, '');
  fs.writeFileSync(tightFile, Buffer.alloc(1024)); fs.writeFileSync(plainFile, Buffer.alloc(1024));
  return { dir, data: path.join(dir, 'data'), llama, ollama, tightFile, plainFile };
}

const freePort = (): Promise<number> => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
});

function standinSpawn(seen: Array<{ command: string; args: string[] }> = []) {
  return (command: string, args: string[], options: SpawnOptions) => {
    seen.push({ command, args });
    const c = nodeSpawn(process.execPath, [STANDIN, ...args], { ...options, env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '20000' } });
    children.push(c);
    return c;
  };
}

/**
 * The launch profiles with a default llama.cpp port of this test's own (2026-11-26). One-click and the walk pick the first
 * port from the backend's default (9931) that no profile uses, and starting refuses a port another program holds, as it
 * should. Other test files start stand-in servers on 9931 and up in parallel workers, so under a busy fast check this
 * file's one-click runs found 9931 taken and failed in about 100 ms ("already in use by another program"), four tests at
 * once, and passed alone. The default here is a port the system just handed out, with the next few free too.
 */
async function testProfiles(h: ReturnType<typeof testApp>, seen: Array<{ command: string; args: string[] }>): Promise<LaunchProfiles> {
  const base = await freeRun(8);
  class Profiles extends LaunchProfiles {
    override report(): ProfilesReport {
      const r = super.report();
      return { ...r, backends: r.backends.map((b) => (b.kind === 'llama-cpp' ? { ...b, defaultPort: base } : b)) };
    }
  }
  return new Profiles({ dataDir: h.config.dataDir, spawn: standinSpawn(seen), pause: h.ctx.pause, pollMs: 100, graceMs: 500 });
}

const portFree = (port: number): Promise<boolean> => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
});

/** A port the system hands out whose next `count - 1` ports are free as well (a few tries, then the last one found). */
async function freeRun(count: number): Promise<number> {
  let port = await freePort();
  for (let tries = 0; tries < 20; tries++, port = await freePort()) {
    if (port + count > 65535) continue;
    let all = true;
    for (let p = port + 1; p < port + count && all; p++) all = await portFree(p);
    if (all) return port;
  }
  return port;
}

const RTX_4080_1126: HardwareProfile = {
  at: AT, tookMs: 5, platform: 'win32',
  gpus: [{
    id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: '581.57',
    integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: true, source: 'display-config' },
    dedicatedTotalBytes: { value: 16376 * MIB, source: 'nvidia-smi' },
    dedicatedUsedBytes: { value: Math.round(4.42 * GIB), source: 'nvidia-smi' },
    dedicatedFreeBytes: { value: Math.round(11.263 * GIB), source: 'nvidia-smi' },
  }],
  left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } },
  routes: [], sources: [], notes: [],
};

const LLAMA_FACTS: GgufFacts = {
  version: 3, architecture: 'llama', name: 'Llama 8B', sizeLabel: '8B', quantization: 'Q6_K', quantSource: 'header',
  contextLength: 131072, layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, parameters: 8e9, tensorCount: 291,
  headerBytes: 4096, splitCount: null, kind: null, notes: [],
};

const BACKENDS: ProfilesReport['backends'] = [
  { kind: 'llama-cpp', label: 'llama.cpp server', startable: true, health: '/health', defaultPort: 9931 },
  { kind: 'ollama', label: 'Ollama', startable: true, health: '/api/tags', defaultPort: 11434 },
  { kind: 'vllm', label: 'vLLM', startable: false, health: '/health', defaultPort: 8000 },
];

const libModel = (id: string, filePath: string, bytes: number, name: string): LibraryModel => ({
  id, folder: path.dirname(filePath), path: filePath, relative: path.basename(filePath), fileName: path.basename(filePath),
  format: 'gguf', role: 'model', bytes, parts: { found: 1, expected: null }, modifiedAt: AT,
  header: { state: 'read', facts: { ...LLAMA_FACTS, name }, readBytes: 4096 }, usedBy: [],
});

function fixture(s: ReturnType<typeof sandbox>) {
  const tightBytes = Math.round(8.3 * GIB), plainBytes = Math.round(4.0 * GIB);
  const tight = libModel('tight83', s.tightFile, tightBytes, 'Llama 8.3G');
  const plain = libModel('plain4', s.plainFile, plainBytes, 'Llama 4.0G');
  const install: EngineInstall = {
    engine: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', kind: 'llama-cpp', route: 'vulkan', tag: 'b12628',
    dir: path.dirname(s.llama), binary: s.llama, files: 1, bytes: 90 * MIB, installedAt: AT, assets: [],
  };
  const engineRow: EngineRowView = {
    id: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', origin: 'shipped', from: 'shipped', kind: 'llama-cpp',
    homepage: 'https://github.com/ggml-org/llama.cpp', licence: 'MIT', verdict: { applies: true, why: 'Runs on every card.' },
    route: 'vulkan', source: 'github-release', repo: 'ggml-org/llama.cpp', installable: { ok: true }, installs: [install],
  };
  const engines: EnginesReport = {
    folder: { path: path.dirname(s.llama), freeBytes: 500 * GIB, totalBytes: 1000 * GIB },
    engines: [engineRow], detected: [], install: null, catalogFolder: s.data, problems: [], hardwareAt: AT, detectedAt: AT,
  };
  const detection: DetectionReport = {
    at: AT, tookMs: 5, wsl: { present: false, distros: [] }, docker: { present: false, engineRunning: false, containers: [] },
    configured: [], probed: [], notes: [],
    backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', role: 'first', installed: true, where: [s.llama], running: false, processes: [], ports: [], install: { line: '', nativeWindows: true } }],
  };
  const catTight: CatalogModel = {
    id: 'tight-83', name: 'Llama 8.3G (Q6_K)', kind: 'text', quantization: 'Q6_K', contextTokens: 131072,
    source: { kind: 'huggingface', repo: 'example/Llama-8.3G-GGUF', revision: REV },
    files: [{ path: 'Llama-8.3G.gguf', role: 'model', bytes: tightBytes, sha256: SHA_TIGHT }], origin: 'shipped', from: 'shipped',
  };
  const catPlain: CatalogModel = {
    id: 'plain-4', name: 'Llama 4.0G (Q4_K_M)', kind: 'text', quantization: 'Q4_K_M', contextTokens: 131072,
    source: { kind: 'huggingface', repo: 'example/Llama-4.0G-GGUF', revision: REV },
    files: [{ path: 'Llama-4.0G.gguf', role: 'model', bytes: plainBytes, sha256: SHA_PLAIN }], origin: 'shipped', from: 'shipped',
  };
  const profTight: CatalogProfile = {
    id: 'tight-83-p', name: 'Llama 8.3G · 32,768', engine: 'llama-cpp-vulkan', model: 'tight-83',
    hardware: { minVramGiB: 10 }, settings: { contextTokens: 32768, gpuLayers: 999 }, origin: 'shipped', from: 'shipped',
    verdict: { applies: true, why: '' },
  };
  const profPlain: CatalogProfile = {
    id: 'plain-4-p', name: 'Llama 4.0G · 32,768', engine: 'llama-cpp-vulkan', model: 'plain-4',
    hardware: { minVramGiB: 6 }, settings: { contextTokens: 32768, gpuLayers: 999 }, origin: 'shipped', from: 'shipped',
    verdict: { applies: true, why: '' },
  };
  const catalog: CatalogReport = {
    catalog: { engines: [], models: [catTight, catPlain], profiles: [profTight, profPlain] },
    folder: s.data, files: [], problems: [], hardwareAt: AT,
  };
  const library = (models: LibraryModel[]): LibraryReport => ({
    at: AT, tookMs: 5,
    folders: [{ path: s.dir, state: 'ok', modelCount: models.length, modelBytes: 0, folderBytes: 0, fileCount: 0, drive: { freeBytes: 500 * GIB, totalBytes: 1000 * GIB }, partials: [] }],
    models, download: null, notes: [], set: null,
  });
  const hubTight: HubPick = {
    repo: 'example/Hub-8.3G-GGUF', revision: REV, choice: 'Q6_K', label: 'Q6_K', name: 'Hub 8.3G', fullName: 'Hub 8.3G (Q6_K)',
    files: [{ path: 'Hub-8.3G.gguf', bytes: tightBytes, sha256: SHA_TIGHT }],
    facts: { ...LLAMA_FACTS, name: 'Hub 8.3G' }, contextMax: 131072, licence: 'apache-2.0',
  };
  const hubPlain: HubPick = {
    repo: 'example/Hub-4.0G-GGUF', revision: REV, choice: 'Q4_K_M', label: 'Q4_K_M', name: 'Hub 4.0G', fullName: 'Hub 4.0G (Q4_K_M)',
    files: [{ path: 'Hub-4.0G.gguf', bytes: plainBytes, sha256: SHA_PLAIN }],
    facts: { ...LLAMA_FACTS, name: 'Hub 4.0G', quantization: 'Q4_K_M' }, contextMax: 131072, licence: 'apache-2.0',
  };
  return { tight, plain, engines, detection, catalog, library, catTight, catPlain, profTight, profPlain, hubTight, hubPlain };
}

describe('window invariant: every way a profile can be created or started', () => {
  it('blocks every path without a window in the 8.3 GiB tight-only example, and succeeds on every path when a window fits plainly', async () => {
    const s = sandbox(), f = fixture(s), seen: Array<{ command: string; args: string[] }> = [];
    const h = testApp();
    h.ctx.localProfiles = await testProfiles(h, seen);
    h.ctx.localModels = { report: async () => f.library([f.tight, f.plain]), setView: () => null, download: () => null } as never;
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const emptyProfiles: ProfilesReport = { profiles: [], backends: BACKENDS };

    const createAndStart = async (input: Partial<LaunchProfile>) => {
      const port = await freePort();
      const created = await call(h.app, 'POST', '/api/local/profiles', { ...input, port, startTimeoutSec: 10 }, headers);
      expect(created.status, `create ${input.name}`).toBe(200);
      const id = created.json.profile.id as string;
      const started = await call(h.app, 'POST', `/api/local/profiles/${id}/start`, {}, headers);
      expect(started.status, `start ${input.name}`).toBe(200);
      await h.ctx.localProfiles!.settled(id);
      expect(h.ctx.localProfiles!.get(id).state).toBe('running');
      await h.ctx.localProfiles!.stop(id);
      await h.ctx.localProfiles!.remove(id);
      return created.json.profile as LaunchProfile;
    };

    // ------------------------------------------------------------------ 1. Setup walk Save
    const walkTightState: SetupState = { hardware: RTX_4080_1126, engines: f.engines, detection: f.detection, library: f.library([f.tight]), profiles: emptyProfiles, chosenModel: f.tight.id };
    const walkTightPlan = setupSteps(walkTightState);
    expect(walkTightPlan.draft!.windowNeedsChoice).toBe(true);
    expect(walkTightPlan.draft!.contextTokens).toBeUndefined();
    expect(walkTightPlan.draft!.input.contextTokens).toBeUndefined();
    const walkTightHtml = renderToStaticMarkup(createElement(SetupView, { plan: walkTightPlan, engines: f.engines, library: walkTightState.library }));
    expect(walkTightHtml).toContain('Choose a window — none fits plainly');
    expect(walkTightHtml).toMatch(/<button type="submit" class="btn sm primary" disabled="">Save this profile<\/button>/);
    const walkTightPost = await call(h.app, 'POST', '/api/local/profiles', { ...walkTightPlan.draft!.input, port: await freePort() }, headers);
    expect(walkTightPost.status).toBe(400);
    expect(walkTightPost.json.error).toBe(WINDOW_REQUIRED);

    const walkPlainState: SetupState = { hardware: RTX_4080_1126, engines: f.engines, detection: f.detection, library: f.library([f.plain]), profiles: emptyProfiles, chosenModel: f.plain.id };
    const walkPlainPlan = setupSteps(walkPlainState);
    expect(walkPlainPlan.draft!.windowNeedsChoice).toBeUndefined();
    expect(walkPlainPlan.draft!.contextTokens).toBeGreaterThanOrEqual(16384);
    const walkPlainHtml = renderToStaticMarkup(createElement(SetupView, { plan: walkPlainPlan, engines: f.engines, library: walkPlainState.library }));
    expect(walkPlainHtml).toMatch(/<button type="submit" class="btn sm primary">Save this profile<\/button>/);
    const walkSaved = await createAndStart(walkPlainPlan.draft!.input);
    expect(walkSaved.contextTokens).toBe(walkPlainPlan.draft!.contextTokens);

    // ------------------------------------------------------------------ 2. Setup walk "More settings" then Save
    const moreTightPrefill = setupMoreSettingsPrefill(walkTightPlan.draft!.input, walkTightPlan.draft!, 1);
    expect(moreTightPrefill.input.contextTokens).toBeUndefined();
    expect(moreTightPrefill.windows?.needsChoice).toBe(true);
    expect(moreTightPrefill.windows?.options.some((o) => o.tokens === 4096 && o.tight)).toBe(true);
    const moreTightHtml = renderToStaticMarkup(createElement(ProfilesView, { report: emptyProfiles, prefill: moreTightPrefill }));
    expect(moreTightHtml).toContain('No window fits this card plainly, so none was set.');
    expect(moreTightHtml).toMatch(/<button type="submit" class="btn sm primary" disabled="">Save<\/button>/);
    const moreTightPost = await call(h.app, 'POST', '/api/local/profiles', { ...moreTightPrefill.input, port: await freePort() }, headers);
    expect(moreTightPost.status).toBe(400);
    expect(moreTightPost.json.error).toBe(WINDOW_REQUIRED);

    const morePlainPrefill = setupMoreSettingsPrefill(walkPlainPlan.draft!.input, walkPlainPlan.draft!, 2);
    expect(morePlainPrefill.input.contextTokens).toBe(walkPlainPlan.draft!.contextTokens);
    expect(morePlainPrefill.windows?.needsChoice).toBeUndefined();
    const morePlainHtml = renderToStaticMarkup(createElement(ProfilesView, { report: emptyProfiles, prefill: morePlainPrefill }));
    expect(morePlainHtml).toMatch(/<button type="submit" class="btn sm primary">Save<\/button>/);
    const moreSaved = await createAndStart(morePlainPrefill.input);
    expect(moreSaved.contextTokens).toBe(walkPlainPlan.draft!.contextTokens);

    // ------------------------------------------------------------------ 3. Catalog launch prefill
    const catTightPrefill = launchPrefill(f.profTight, f.catTight, [f.tight], { hardware: RTX_4080_1126, catalog: f.catalog });
    expect(catTightPrefill.input.contextTokens).toBeUndefined();
    expect(catTightPrefill.windows?.needsChoice).toBe(true);
    const catTightHtml = renderToStaticMarkup(createElement(ProfilesView, { report: emptyProfiles, prefill: { key: 3, ...catTightPrefill } }));
    expect(catTightHtml).toMatch(/<button type="submit" class="btn sm primary" disabled="">Save<\/button>/);
    const catTightPost = await call(h.app, 'POST', '/api/local/profiles', { ...catTightPrefill.input, executable: s.llama, port: await freePort() }, headers);
    expect(catTightPost.status).toBe(400);
    expect(catTightPost.json.error).toBe(WINDOW_REQUIRED);

    const catPlainPrefill = launchPrefill(f.profPlain, f.catPlain, [f.plain], { hardware: RTX_4080_1126, catalog: f.catalog });
    expect(catPlainPrefill.input.contextTokens).toBeGreaterThanOrEqual(16384);
    expect(catPlainPrefill.windows?.needsChoice).toBeUndefined();
    const catPlainHtml = renderToStaticMarkup(createElement(ProfilesView, { report: emptyProfiles, prefill: { key: 4, ...catPlainPrefill } }));
    expect(catPlainHtml).toMatch(/<button type="submit" class="btn sm primary">Save<\/button>/);
    const catSaved = await createAndStart({ ...catPlainPrefill.input, executable: s.llama });
    expect(catSaved.contextTokens).toBe(catPlainPrefill.input.contextTokens);

    // ------------------------------------------------------------------ 4. Launch-profile form directly (no prefill)
    const blankFormHtml = renderToStaticMarkup(createElement(ProfileForm, { backends: BACKENDS, detection: f.detection, onSave: async () => undefined, onCancel: () => undefined }));
    expect(blankFormHtml).toContain('placeholder="choose a window"');
    expect(blankFormHtml).toContain(WINDOW_REQUIRED);
    expect(blankFormHtml).toMatch(/<button type="submit" class="btn sm primary" disabled="">Save<\/button>/);

    const validFormHtml = renderToStaticMarkup(createElement(ProfileForm, {
      backends: BACKENDS, detection: f.detection,
      initial: { profile: { id: 'p1234567', name: 'Manual Plain', backend: 'llama-cpp', executable: s.llama, model: s.plainFile, port: 9931, contextTokens: 16384, extraArgs: [], leaveRunning: false, startTimeoutSec: 10 }, backendLabel: 'llama.cpp server', startable: true, state: 'stopped' },
      onSave: async () => undefined, onCancel: () => undefined,
    }));
    expect(validFormHtml).toContain('-c 16384');
    expect(validFormHtml).toMatch(/<button type="submit" class="btn sm primary">Save<\/button>/);

    // ------------------------------------------------------------------ 5 & 7. One-click new & Hub's Download and set up
    const ocDeps = (modelsList: LibraryModel[], hubByChoice?: HubPick): OneClickDeps => ({
      ...oneClickDeps(h.ctx), home: s.dir, hardware: () => RTX_4080_1126, catalog: () => f.catalog, detection: () => f.detection,
      engines: () => ({ report: async () => f.engines }) as never,
      models: () => ({ report: async () => f.library(modelsList) }) as never,
      profiles: () => h.ctx.localProfiles,
      endpoints: () => h.ctx.localProfiles!.endpoints(),
      drive: async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }),
      ...(hubByChoice ? { hubPick: async () => hubByChoice } : {}),
    });

    // 5a: One-click new (tight-only) -> refused by begin(), offering 4,096 tight; explicit window choice clears the block
    const ocTight = new OneClick({ dataDir: path.join(s.data, 'oc-tight'), deps: () => ocDeps([f.tight]) });
    ocRuns.push(ocTight);
    const tightPlan = (await ocTight.report({ model: 'tight-83' })).plan;
    expect(tightPlan.model).toMatchObject({ window: 4096, windowNeedsChoice: true });
    expect(tightPlan.blocked).toMatch(/only 4,096 tokens fits, and it is tight, may spill/);
    await expect(ocTight.begin({ model: 'tight-83' })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/No window fits .* plainly/) });
    expect(h.ctx.localProfiles.report().profiles).toHaveLength(0);

    // Explicit window choice by the owner on the page clears the one-click block and starts the stand-in server at the chosen window
    const ocTightExplicit = new OneClick({ dataDir: path.join(s.data, 'oc-tight-explicit'), deps: () => ocDeps([f.tight]) });
    ocRuns.push(ocTightExplicit);
    await ocTightExplicit.begin({ model: 'tight-83', window: 4096 }, { ownerPage: true });
    await ocTightExplicit.settled();
    expect(ocTightExplicit.view()).toMatchObject({ state: 'done' });
    const explicitId = ocTightExplicit.view()!.facts.profileId!;
    expect(h.ctx.localProfiles.get(explicitId).profile.contextTokens).toBe(4096);
    expect(h.ctx.localProfiles.get(explicitId).state).toBe('running');
    await h.ctx.localProfiles.stop(explicitId);
    await h.ctx.localProfiles.remove(explicitId);

    // 7a: Hub Download and set up (tight-only) -> refused by begin(), nothing saved
    const ocHubTight = new OneClick({ dataDir: path.join(s.data, 'oc-hub-tight'), deps: () => ocDeps([], f.hubTight) });
    ocRuns.push(ocHubTight);
    await expect(ocHubTight.begin({ hub: { repo: f.hubTight.repo, revision: REV, choice: f.hubTight.choice } })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/No window fits .* plainly/) });
    expect(h.ctx.localProfiles.report().profiles).toHaveLength(0);

    // 5b: One-click new (plain-fit) -> real profile + start steps run and succeed
    const ocPlain = new OneClick({ dataDir: path.join(s.data, 'oc-plain'), deps: () => ocDeps([f.plain]) });
    ocRuns.push(ocPlain);
    await ocPlain.begin({ model: 'plain-4' });
    await ocPlain.settled();
    expect(ocPlain.view()).toMatchObject({ state: 'done' });
    const ocPlainId = ocPlain.view()!.facts.profileId!;
    expect(h.ctx.localProfiles.get(ocPlainId).profile.contextTokens).toBeGreaterThanOrEqual(16384);
    expect(h.ctx.localProfiles.get(ocPlainId).state).toBe('running');
    await h.ctx.localProfiles.stop(ocPlainId);
    await h.ctx.localProfiles.remove(ocPlainId);

    // 7b: Hub Download and set up (plain-fit) -> plan is unblocked and carries plain-fit window
    const ocHubPlain = new OneClick({
      dataDir: path.join(s.data, 'oc-hub-plain'),
      deps: () => ocDeps([f.plain], f.hubPlain),
      steps: {
        run: {
          folders: async () => ({ skipped: 'ready' }),
          engine: async () => ({ skipped: 'ready', facts: { program: s.llama } }),
          model: async () => ({ skipped: 'ready', facts: { modelPath: s.plainFile } }),
          profile: oneClickSteps(() => ocDeps([f.plain], f.hubPlain)).run.profile,
          start: oneClickSteps(() => ocDeps([f.plain], f.hubPlain)).run.start,
          connect: oneClickSteps(() => ocDeps([f.plain], f.hubPlain)).run.connect,
        },
        cancel: async () => undefined,
      },
    });
    ocRuns.push(ocHubPlain);
    await ocHubPlain.begin({ hub: { repo: f.hubPlain.repo, revision: REV, choice: f.hubPlain.choice } });
    await ocHubPlain.settled();
    expect(ocHubPlain.view()).toMatchObject({ state: 'done' });
    const hubPlainId = ocHubPlain.view()!.facts.profileId!;
    expect(h.ctx.localProfiles.get(hubPlainId).profile.contextTokens).toBeGreaterThanOrEqual(16384);
    expect(h.ctx.localProfiles.get(hubPlainId).state).toBe('running');
    await h.ctx.localProfiles.stop(hubPlainId);
    await h.ctx.localProfiles.remove(hubPlainId);

    // ------------------------------------------------------------------ 6. One-click resumed (old run with run.window === undefined)
    const resumedRun = (model: { id: string; name: string }): OneClickRunView => ({
      id: 'resumed1', state: 'running', step: 'profile', model, folders: { models: s.dir, engines: path.dirname(s.llama) },
      steps: [], facts: {}, startedAt: AT,
    });
    await expect(oneClickSteps(() => ocDeps([f.tight])).run.profile({
      run: resumedRun({ id: 'tight-83', name: 'Llama 8.3G' }),
      facts: { modelPath: s.tightFile, program: s.llama }, signal: new AbortController().signal, ownerPage: true, progress: () => undefined,
    })).rejects.toThrow(/No window fits .* plainly/);
    expect(h.ctx.localProfiles.report().profiles).toHaveLength(0);

    const resumedPlainOut = await oneClickSteps(() => ocDeps([f.plain])).run.profile({
      run: resumedRun({ id: 'plain-4', name: 'Llama 4.0G' }),
      facts: { modelPath: s.plainFile, program: s.llama }, signal: new AbortController().signal, ownerPage: true, progress: () => undefined,
    });
    const resumedId = resumedPlainOut.facts!.profileId!;
    expect(resumedPlainOut.facts!.window).toBeGreaterThanOrEqual(16384);
    await oneClickSteps(() => ocDeps([f.plain])).run.start({
      run: resumedRun({ id: 'plain-4', name: 'Llama 4.0G' }),
      facts: { profileId: resumedId }, signal: new AbortController().signal, ownerPage: true, progress: () => undefined,
    });
    expect(h.ctx.localProfiles.get(resumedId).state).toBe('running');
    await h.ctx.localProfiles.stop(resumedId);
    await h.ctx.localProfiles.remove(resumedId);

    // ------------------------------------------------------------------ 8. Routes directly (create, update, and start on a legacy on-disk profile)
    const directNoWin = await call(h.app, 'POST', '/api/local/profiles', { name: 'Direct No Window', backend: 'llama-cpp', executable: s.llama, model: s.tightFile, port: await freePort(), extraArgs: [] }, headers);
    expect(directNoWin.status).toBe(400);
    expect(directNoWin.json).toMatchObject({ code: 'BAD_REQUEST', error: WINDOW_REQUIRED });

    // A2: Ollama is unaffected — saves and starts without a window (OLLAMA_CONTEXT_LENGTH unset)
    const ollamaNoWin = await call(h.app, 'POST', '/api/local/profiles', { name: 'Ollama No Window', backend: 'ollama', executable: s.ollama, model: 'qwen3:8b', port: await freePort(), extraArgs: [], startTimeoutSec: 10 }, headers);
    expect(ollamaNoWin.status).toBe(200);
    expect(ollamaNoWin.json.commandProblem).toBeUndefined();
    expect(ollamaNoWin.json.command.env.OLLAMA_CONTEXT_LENGTH).toBeUndefined();
    const ollamaId = ollamaNoWin.json.profile.id as string;
    const ollamaStart = await call(h.app, 'POST', `/api/local/profiles/${ollamaId}/start`, {}, headers);
    expect(ollamaStart.status).toBe(200);
    await h.ctx.localProfiles.settled(ollamaId);
    expect(h.ctx.localProfiles.get(ollamaId).state).toBe('running');
    await h.ctx.localProfiles.stop(ollamaId);
    await h.ctx.localProfiles.remove(ollamaId);
    const ollamaFormHtml = renderToStaticMarkup(createElement(ProfileForm, {
      backends: BACKENDS, detection: f.detection,
      initial: { profile: { id: '011a0001', name: 'Ollama', backend: 'ollama', executable: s.ollama, model: 'qwen3:8b', port: 11434, extraArgs: [], leaveRunning: false, startTimeoutSec: 10 }, backendLabel: 'Ollama', startable: true, state: 'stopped' },
      onSave: async () => undefined, onCancel: () => undefined,
    }));
    expect(ollamaFormHtml).toContain('placeholder="the backend&#x27;s default"');
    expect(ollamaFormHtml).toMatch(/<button type="submit" class="btn sm primary">Save<\/button>/);

    // Legacy on-disk profile with no window: loads in GET, disabled in UI, refused by POST /:id/start and by window-clearing POST /:id
    const legacyPort = await freePort();
    const legacy = { id: 'dead0001', name: 'Legacy No Window', backend: 'llama-cpp', executable: s.llama, model: s.plainFile, port: legacyPort, extraArgs: [], leaveRunning: false, startTimeoutSec: 10 };
    fs.mkdirSync(path.join(h.config.dataDir, 'local-profiles'), { recursive: true });
    fs.writeFileSync(path.join(h.config.dataDir, 'local-profiles', 'profiles.json'), JSON.stringify({ version: 1, profiles: [legacy] }));
    h.ctx.localProfiles = await testProfiles(h, seen);

    const listed = await call(h.app, 'GET', '/api/local/profiles');
    expect(listed.status).toBe(200);
    expect(listed.json.profiles).toHaveLength(1);
    expect(listed.json.profiles[0]).toMatchObject({ commandProblem: WINDOW_REQUIRED });
    expect(listed.json.profiles[0].command).toBeUndefined();

    const legacyUi = renderToStaticMarkup(createElement(ProfilesView, { report: listed.json as ProfilesReport }));
    expect(legacyUi).toContain(`The command cannot be built: ${WINDOW_REQUIRED}`);
    expect(legacyUi).toMatch(/<button type="button" class="ide-link" disabled="">Start<\/button>/);
    expect(legacyUi).toMatch(/<button type="button" class="ide-link">Edit<\/button>/);

    const spawnsBefore = seen.length;
    const startLegacy = await call(h.app, 'POST', '/api/local/profiles/dead0001/start', {}, headers);
    expect(startLegacy.status).toBe(400);
    expect(startLegacy.json).toMatchObject({ code: 'BAD_REQUEST', error: WINDOW_REQUIRED });
    expect(seen.length).toBe(spawnsBefore);

    const updateStillNoWin = await call(h.app, 'POST', '/api/local/profiles/dead0001', { ...legacy, name: 'Still No Window' }, headers);
    expect(updateStillNoWin.status).toBe(400);
    expect(updateStillNoWin.json).toMatchObject({ code: 'BAD_REQUEST', error: WINDOW_REQUIRED });

    // Once given a plain-fit window, update + start succeed, and clearing the window again is refused
    const fixed = await call(h.app, 'POST', '/api/local/profiles/dead0001', { ...legacy, contextTokens: 16384 }, headers);
    expect(fixed.status).toBe(200);
    expect(fixed.json.profile.contextTokens).toBe(16384);
    const clearWin = await call(h.app, 'POST', '/api/local/profiles/dead0001', { ...legacy }, headers);
    expect(clearWin.status).toBe(400);
    expect(clearWin.json).toMatchObject({ code: 'BAD_REQUEST', error: WINDOW_REQUIRED });

    const startFixed = await call(h.app, 'POST', '/api/local/profiles/dead0001/start', {}, headers);
    expect(startFixed.status).toBe(200);
    await h.ctx.localProfiles.settled('dead0001');
    expect(h.ctx.localProfiles.get('dead0001').state).toBe('running');
    await h.ctx.localProfiles.stop('dead0001');
  }, 60_000);

  it('A1: one-click steps down to short windows on an all-"no" main list (27.5 GiB on headless R9700 @ 31.27 GiB free -> 16,384 plain fit) and blocks only when no window fits plainly', async () => {
    const s = sandbox(), f = fixture(s), seen: Array<{ command: string; args: string[] }> = [];
    const h = testApp();
    h.ctx.localProfiles = await testProfiles(h, seen);
    h.ctx.localModels = { report: async () => f.library([f.tight, f.plain]), setView: () => null, download: () => null } as never;
    const bigFile = path.join(s.dir, 'Llama-27.5G.gguf'), hugeFile = path.join(s.dir, 'Llama-29.9G.gguf');
    fs.writeFileSync(bigFile, Buffer.alloc(1024)); fs.writeFileSync(hugeFile, Buffer.alloc(1024));
    const bigBytes = Math.round(27.5 * GIB), hugeBytes = Math.round(29.9 * GIB);
    const bigLib = libModel('big275', bigFile, bigBytes, 'Llama 27.5G');
    const hugeLib = libModel('huge299', hugeFile, hugeBytes, 'Llama 29.9G');

    const R9700_HEADLESS: HardwareProfile = {
      at: AT, tookMs: 5, platform: 'win32',
      gpus: [{
        id: 'amd-7551', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', vendorId: '1002', deviceId: '7551', driver: '25.10',
        integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: false, source: 'display-config' },
        dedicatedTotalBytes: { value: 32 * GIB, source: 'dxgi-registry' },
        dedicatedUsedBytes: { value: Math.round((32 - 31.27) * GIB), source: 'gpu-counters' },
        dedicatedFreeBytes: { value: Math.round(31.27 * GIB), source: 'gpu-counters' },
      }],
      left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } },
      routes: [], sources: [], notes: [],
    };
    const catBig: CatalogModel = {
      id: 'big-275', name: 'Llama 27.5G (Q6_K)', kind: 'text', quantization: 'Q6_K', contextTokens: 131072,
      source: { kind: 'huggingface', repo: 'example/Llama-27.5G-GGUF', revision: REV },
      files: [{ path: 'Llama-27.5G.gguf', role: 'model', bytes: bigBytes, sha256: '3'.repeat(64) }], origin: 'shipped', from: 'shipped',
    };
    const profBig: CatalogProfile = {
      id: 'big-275-p', name: 'Llama 27.5G · 32,768', engine: 'llama-cpp-vulkan', model: 'big-275',
      hardware: { minVramGiB: 28 }, settings: { contextTokens: 32768, gpuLayers: 999 }, origin: 'shipped', from: 'shipped',
      verdict: { applies: true, why: '' },
    };
    const catHuge: CatalogModel = {
      id: 'huge-299', name: 'Llama 29.9G (Q8_0)', kind: 'text', quantization: 'Q8_0', contextTokens: 131072,
      source: { kind: 'huggingface', repo: 'example/Llama-29.9G-GGUF', revision: REV },
      files: [{ path: 'Llama-29.9G.gguf', role: 'model', bytes: hugeBytes, sha256: '4'.repeat(64) }], origin: 'shipped', from: 'shipped',
    };
    const profHuge: CatalogProfile = {
      id: 'huge-299-p', name: 'Llama 29.9G · 32,768', engine: 'llama-cpp-vulkan', model: 'huge-299',
      hardware: { minVramGiB: 28 }, settings: { contextTokens: 32768, gpuLayers: 999 }, origin: 'shipped', from: 'shipped',
      verdict: { applies: true, why: '' },
    };
    const catReport: CatalogReport = { catalog: { engines: [], models: [catBig, catHuge], profiles: [profBig, profHuge] }, folder: s.data, files: [], problems: [], hardwareAt: AT };
    const deps = (modelsList: LibraryModel[]): OneClickDeps => ({
      ...oneClickDeps(h.ctx), home: s.dir, hardware: () => R9700_HEADLESS, catalog: () => catReport, detection: () => f.detection,
      engines: () => ({ report: async () => f.engines }) as never,
      models: () => ({ report: async () => f.library(modelsList) }) as never,
      profiles: () => h.ctx.localProfiles,
      endpoints: () => h.ctx.localProfiles!.endpoints(),
      drive: async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }),
    });

    // 27.5 GiB on 31.27 GiB free R9700: 32K/64K/128K all read "no", but 16,384 fits plainly -> becomes default, not blocked
    const ocBig = new OneClick({ dataDir: path.join(s.data, 'oc-r9700-275'), deps: () => deps([bigLib]) });
    ocRuns.push(ocBig);
    const bigPlan = (await ocBig.report({ model: 'big-275' })).plan;
    expect(bigPlan.blocked).toBeUndefined();
    expect(bigPlan.model).toMatchObject({ window: 16384, windowDefault: 16384 });
    expect(bigPlan.model!.windowNeedsChoice).toBeUndefined();
    expect(bigPlan.model!.windowNote).toMatch(/^Shorter than the usual list: 16,384 tokens .* no window from 32,768 tokens up fits your AMD Radeon AI PRO R9700/);
    expect(bigPlan.model!.windows.find((w) => w.tokens === 32768)?.fits).toBe(false);
    expect(bigPlan.model!.windows.find((w) => w.tokens === 16384)).toMatchObject({ fits: true });
    await ocBig.begin({ model: 'big-275' });
    await ocBig.settled();
    expect(ocBig.view()).toMatchObject({ state: 'done' });
    const bigId = ocBig.view()!.facts.profileId!;
    expect(h.ctx.localProfiles.get(bigId).profile.contextTokens).toBe(16384);
    expect(h.ctx.localProfiles.get(bigId).state).toBe('running');
    await h.ctx.localProfiles.stop(bigId);
    await h.ctx.localProfiles.remove(bigId);

    // 29.9 GiB on 31.27 GiB free R9700: weights fit one card (0.37 GiB spare), but even 4,096 needs 0.5 GiB -> blocked until explicitly chosen
    const ocHuge = new OneClick({ dataDir: path.join(s.data, 'oc-r9700-299'), deps: () => deps([hugeLib]) });
    ocRuns.push(ocHuge);
    const hugePlan = (await ocHuge.report({ model: 'huge-299' })).plan;
    expect(hugePlan.model).toMatchObject({ window: 4096, windowNeedsChoice: true });
    expect(hugePlan.blocked).toBe('No window fits your AMD Radeon AI PRO R9700 plainly: 4,096 tokens is unlikely to fit. Choose a smaller file or a smaller model.');
    await expect(ocHuge.begin({ model: 'huge-299' })).rejects.toMatchObject({ code: 'CONFLICT' });
  }, 60_000);

  it('post-download fit re-check: an unjudged 12 GiB "Can\'t tell yet" run re-judges its downloaded header on disk (steps down or refuses)', async () => {
    const s = sandbox(), f = fixture(s), seen: Array<{ command: string; args: string[] }> = [];
    const h = testApp();
    h.ctx.localProfiles = await testProfiles(h, seen);
    h.ctx.localModels = { report: async () => f.library([f.tight, f.plain]), setView: () => null, download: () => null } as never;
    const f12 = path.join(s.dir, 'Model-12G.gguf');
    fs.writeFileSync(f12, Buffer.alloc(1024));
    const bytes12 = Math.round(12 * GIB);
    const facts48: GgufFacts = { ...LLAMA_FACTS, name: 'Model 12G', layers: 48, kvHeads: 8, keyLength: 128, valueLength: 128, contextLength: 262144 };
    const lib12: LibraryModel = { ...libModel('m12', f12, bytes12, 'Model 12G'), header: { state: 'read', facts: facts48, readBytes: 4096 } };
    // HubPick whose remote header could NOT be read before download (facts: null) -> plan starts unjudged at 32,768
    const hubUnjudged: HubPick = {
      repo: 'example/Model-12G-GGUF', revision: REV, choice: 'Q4_K_M', label: 'Q4_K_M', name: 'Model 12G', fullName: 'Model 12G (Q4_K_M)',
      files: [{ path: 'Model-12G.gguf', bytes: bytes12, sha256: '5'.repeat(64) }], facts: null, contextMax: 262144, licence: 'mit',
    };
    const rtxHeadless14: HardwareProfile = {
      ...RTX_4080_1126,
      gpus: [{ ...RTX_4080_1126.gpus[0]!, drivesDisplay: { value: false, source: 'display-config' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'nvidia-smi' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'nvidia-smi' } }],
    };
    const rtxDisplay14: HardwareProfile = {
      ...RTX_4080_1126,
      gpus: [{ ...RTX_4080_1126.gpus[0]!, drivesDisplay: { value: true, source: 'display-config' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'nvidia-smi' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'nvidia-smi' } }],
    };
    const makeDeps = (hw: HardwareProfile, downloaded: boolean): OneClickDeps => ({
      ...oneClickDeps(h.ctx), home: s.dir, hardware: () => hw, catalog: () => f.catalog, detection: () => f.detection,
      engines: () => ({ report: async () => f.engines }) as never,
      models: () => ({ report: async () => f.library(downloaded ? [lib12] : []) }) as never,
      profiles: () => h.ctx.localProfiles,
      endpoints: () => h.ctx.localProfiles!.endpoints(),
      drive: async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }),
      hubPick: async () => hubUnjudged,
    });
    const runWith = (hw: HardwareProfile, dirName: string) => {
      let downloaded = false;
      const deps = () => makeDeps(hw, downloaded);
      const real = oneClickSteps(deps);
      const oc = new OneClick({
        dataDir: path.join(s.data, dirName), deps,
        steps: {
          run: {
            folders: async () => ({ skipped: 'ready' }),
            engine: async () => ({ skipped: 'ready', facts: { program: s.llama } }),
            model: async () => { downloaded = true; return { detail: 'Downloaded.', facts: { modelPath: f12 } }; },
            profile: real.run.profile,
            start: real.run.start,
            connect: real.run.connect,
          },
          cancel: async () => undefined,
        },
      });
      ocRuns.push(oc);
      return oc;
    };

    // (a) Headless 4080 @ 14 GiB free: 32K/16K/8K do not fit, 4,096 fits plainly -> steps down to 4,096 instead of 32,768
    const ocStepDown = runWith(rtxHeadless14, 'oc-recheck-stepdown');
    const started = await ocStepDown.begin({ hub: { repo: hubUnjudged.repo, revision: REV, choice: hubUnjudged.choice } });
    expect(started.window).toBe(32768);
    expect(started.windowUnjudged).toBe(true);
    await ocStepDown.settled();
    expect(ocStepDown.view()).toMatchObject({ state: 'done' });
    const id = ocStepDown.view()!.facts.profileId!;
    expect(h.ctx.localProfiles.get(id).profile.contextTokens).toBe(4096);
    expect(ocStepDown.view()!.steps.find((st) => st.id === 'profile')?.detail).toMatch(/After reading the downloaded file's layout, the window was set to 4,096 tokens instead of 32,768 tokens/);
    await h.ctx.localProfiles.stop(id);
    await h.ctx.localProfiles.remove(id);

    // (b) Display-driving 4080 @ 14 GiB free (1.2 GiB reserve + 1.0 GiB margin = 11.8 GiB room): 11.4 GiB weights fit
    //     unjudged before download, then the 48-layer header shows even 4,096 needs 12.15 GiB > 11.8 GiB -> refuses, saves nothing
    const f114 = path.join(s.dir, 'Model-11.4G.gguf');
    fs.writeFileSync(f114, Buffer.alloc(1024));
    const bytes114 = Math.round(11.4 * GIB);
    const lib114: LibraryModel = { ...libModel('m114', f114, bytes114, 'Model 11.4G'), header: { state: 'read', facts: facts48, readBytes: 4096 } };
    const hub114: HubPick = {
      repo: 'example/Model-11.4G-GGUF', revision: REV, choice: 'Q4_K_M', label: 'Q4_K_M', name: 'Model 11.4G', fullName: 'Model 11.4G (Q4_K_M)',
      files: [{ path: 'Model-11.4G.gguf', bytes: bytes114, sha256: '6'.repeat(64) }], facts: null, contextMax: 262144, licence: 'mit',
    };
    let dl114 = false;
    const deps114 = (): OneClickDeps => ({
      ...oneClickDeps(h.ctx), home: s.dir, hardware: () => rtxDisplay14, catalog: () => f.catalog, detection: () => f.detection,
      engines: () => ({ report: async () => f.engines }) as never,
      models: () => ({ report: async () => f.library(dl114 ? [lib114] : []) }) as never,
      profiles: () => h.ctx.localProfiles,
      endpoints: () => h.ctx.localProfiles!.endpoints(),
      drive: async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }),
      hubPick: async () => hub114,
    });
    const real114 = oneClickSteps(deps114);
    const ocRefuse = new OneClick({
      dataDir: path.join(s.data, 'oc-recheck-refuse'), deps: deps114,
      steps: {
        run: {
          folders: async () => ({ skipped: 'ready' }),
          engine: async () => ({ skipped: 'ready', facts: { program: s.llama } }),
          model: async () => { dl114 = true; return { detail: 'Downloaded.', facts: { modelPath: f114 } }; },
          profile: real114.run.profile,
          start: real114.run.start,
          connect: real114.run.connect,
        },
        cancel: async () => undefined,
      },
    });
    ocRuns.push(ocRefuse);
    await ocRefuse.begin({ hub: { repo: hub114.repo, revision: REV, choice: hub114.choice } });
    await ocRefuse.settled();
    expect(ocRefuse.view()).toMatchObject({ state: 'failed', step: 'profile' });
    expect(ocRefuse.view()!.detail).toMatch(/After reading the downloaded file's layout: No window fits .* plainly: 4,096 tokens is unlikely to fit/);
    expect(h.ctx.localProfiles.report().profiles).toHaveLength(0);
  }, 60_000);

  it('M3 + L3: fitting, tight, not-fitting, and off-ladder windows enforced across page, agent tool, voice action, resumed run, and direct begin', async () => {
    const s = sandbox(), f = fixture(s), seen: Array<{ command: string; args: string[] }> = [];
    const h = testApp();
    h.ctx.localProfiles = await testProfiles(h, seen);
    h.ctx.localModels = { report: async () => f.library([f.tight, f.plain]), setView: () => null, download: () => null } as never;
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const deps = (): OneClickDeps => ({
      ...oneClickDeps(h.ctx), home: s.dir, hardware: () => RTX_4080_1126, catalog: () => f.catalog, detection: () => f.detection,
      engines: () => ({ report: async () => f.engines }) as never,
      models: () => ({ report: async () => f.library([f.tight, f.plain]) }) as never,
      profiles: () => h.ctx.localProfiles,
      endpoints: () => h.ctx.localProfiles!.endpoints(),
      drive: async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }),
    });
    const freshOc = (tag: string) => {
      const oc = new OneClick({ dataDir: path.join(s.data, `m3-${tag}`), deps });
      ocRuns.push(oc);
      h.ctx.localOneClick = oc;
      return oc;
    };
    const clearProfiles = async () => {
      for (const p of h.ctx.localProfiles!.report().profiles) {
        if (p.state === 'running' || p.state === 'starting') await h.ctx.localProfiles!.stop(p.profile.id);
        await h.ctx.localProfiles!.remove(p.profile.id);
      }
    };
    const capture: RuntimeAdapter = { id: 'capture', start(sp: RuntimeSpec, sink: RuntimeSink) {
      let finish!: (r: { state: 'finished' | 'failed'; error?: string }) => void;
      const done = new Promise<{ state: 'finished' | 'failed'; error?: string }>((r) => { finish = r; });
      sink.process?.({ pid: 700651, createdAt: '133700000000000651', executable: 'C:\\synthetic\\runtime.exe' });
      const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(`native-${sp.osId}`); sink.acknowledged(`turn-${sp.actionId}`); });
      setTimeout(() => void submitted.then((ok) => { if (ok) finish({ state: 'finished' }); }), 5);
      return { generation: sp.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative' as const, close: async () => { finish({ state: 'finished' }); }, interrupt: async () => 'fixture' };
    } } as RuntimeAdapter;
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { grok: capture }, trust: h.ctx.trust, checkWriter: async () => undefined, turnTools: { registry: h.ctx.turnTools }, componentActions: (type) => (type === 'model-choice' || type === 'model-compare' ? modelCards(h.ctx).port : undefined) });
    h.ctx.agents.managed = managed;
    const session = managed.create({ provider: 'grok', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'review', role: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true } });
    const nextTurn = async () => {
      const before = managed.snapshot(session.id).actions.length;
      await managed.send(session.id, { idempotencyKey: randomUUID(), text: 'Set up a local model.' });
      await waitFor(() => (managed.snapshot(session.id).actions.length > before && ['finished', 'failed', 'interrupted', 'unknown'].includes(managed.get(session.id).execution) ? true : undefined), 20_000);
      return managed.snapshot(session.id).actions.at(-1)!;
    };
    const voiceSetup = LOCAL_ACTIONS.find((a) => a.name === 'local_models_setup')!;

    type Kind = 'fitting' | 'tight' | 'not-fitting' | 'off-ladder';
    const cases: Array<{ kind: Kind; model: string; window: number; pageOk: boolean; nonOwnerOk: boolean; expectMsg?: RegExp }> = [
      { kind: 'fitting', model: 'plain-4', window: 32768, pageOk: true, nonOwnerOk: true },
      { kind: 'tight', model: 'tight-83', window: 4096, pageOk: true, nonOwnerOk: false, expectMsg: /Only the owner can choose a tight window on the model's page/ },
      { kind: 'not-fitting', model: 'tight-83', window: 32768, pageOk: false, nonOwnerOk: false, expectMsg: /does not fit/ },
      { kind: 'off-ladder', model: 'tight-83', window: 12345, pageOk: false, nonOwnerOk: false, expectMsg: /not one of the windows offered/ },
    ];

    for (const tc of cases) {
      // 1. Owner page route (POST /api/local/oneclick/start -> ownerPage: true)
      const ocPage = freshOc(`page-${tc.kind}`);
      const rPage = await call(h.app, 'POST', '/api/local/oneclick/start', { model: tc.model, window: tc.window }, headers);
      if (tc.pageOk) {
        expect(rPage.status).toBe(200);
        expect(rPage.json).toMatchObject({ state: 'running', window: tc.window, windowChosen: true, windowOwner: true });
        await ocPage.settled();
        expect(ocPage.view()).toMatchObject({ state: 'done' });
        await clearProfiles();
      } else {
        expect(rPage.status).toBe(409);
        expect(rPage.json.error).toMatch(tc.expectMsg!);
        expect(h.ctx.localProfiles.report().profiles).toHaveLength(0);
      }

      // 2. Agent tool (local_models_setup places a model-choice card; never starts directly; owner press enforces window rule)
      const ocAgent = freshOc(`agent-${tc.kind}`);
      const turnAction = await nextTurn();
      const agentTool = localModelToolsFor(h.ctx, session, turnAction).find((t) => t.name === 'local_models_setup')!;
      const res = JSON.parse(String(await agentTool.run({ model: tc.model, window: tc.window }, { callId: `c-${tc.kind}`, signal: new AbortController().signal }))) as { card: string; card_id?: string };
      expect(res.card_id).toBeTruthy();
      expect(ocAgent.view()).toBeNull();
      expect(h.ctx.localProfiles.report().profiles).toHaveLength(0);
      const card = managed.component(session.id, res.card_id!);
      const body = card.body as ModelChoiceBody;
      if (tc.nonOwnerOk) {
        // Plain fitting window kept as the agent's suggestion; owner pressing setup-1 runs it
        expect(body.madeBy).toEqual({ tool: 'setup', window: tc.window });
        await managed.actComponent(session.id, card.id, { rev: card.rev, interactionId: `act-${tc.kind}-1`, action: 'setup-1', option: tc.window });
        expect(ocAgent.view()).toMatchObject({ window: tc.window, windowChosen: true, windowOwner: true });
        await ocAgent.settled();
        expect(ocAgent.view()).toMatchObject({ state: 'done' });
        await clearProfiles();
      } else {
        // Tight, not-fitting, or off-ladder window is NEVER kept as a suggestion or pre-selected on the card
        expect(body.madeBy).toEqual({ tool: 'setup' });
        if (tc.kind === 'tight') {
          // Pressing without an explicit option is refused; pressing with the owner's explicit tight pick succeeds
          await expect(managed.actComponent(session.id, card.id, { rev: card.rev, interactionId: `act-${tc.kind}-no`, action: 'setup-1' })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: /Only a tight window fits/ });
          await managed.actComponent(session.id, card.id, { rev: card.rev, interactionId: `act-${tc.kind}-yes`, action: 'setup-1', option: tc.window });
          expect(ocAgent.view()).toMatchObject({ window: tc.window, windowChosen: true, windowOwner: true });
          await ocAgent.settled();
          expect(ocAgent.view()).toMatchObject({ state: 'done' });
          await clearProfiles();
        } else {
          // Not-fitting and off-ladder windows are refused even on owner press
          await expect(managed.actComponent(session.id, card.id, { rev: card.rev, interactionId: `act-${tc.kind}-bad`, action: 'setup-1', option: tc.window })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: /not one this card offers/ });
          expect(h.ctx.localProfiles.report().profiles).toHaveLength(0);
        }
      }

      // 3. Voice action (local_models_setup -> ownerPage: false)
      const ocVoice = freshOc(`voice-${tc.kind}`);
      const vPrep = await voiceSetup.run({ ctx: h.ctx, now: Date.now, scrub: (x) => x } as never, { model: tc.model, window: tc.window });
      if (tc.nonOwnerOk) {
        expect(vPrep).toMatchObject({ kind: 'prepared' });
        const vExec = await (vPrep as { execute: () => Promise<{ status: string }> }).execute();
        expect(vExec.status).toBe('done');
        await ocVoice.settled();
        expect(ocVoice.view()).toMatchObject({ state: 'done' });
        await clearProfiles();
      } else {
        expect(vPrep).toMatchObject({ status: 'refused' });
        expect((vPrep as { say: string }).say).toMatch(tc.expectMsg!);
        expect(h.ctx.localProfiles.report().profiles).toHaveLength(0);
      }

      // 4. Direct OneClick.begin without ownerPage
      const ocDirect = freshOc(`direct-${tc.kind}`);
      if (tc.nonOwnerOk) {
        const dRun = await ocDirect.begin({ model: tc.model, window: tc.window });
        expect(dRun).toMatchObject({ state: 'running', window: tc.window, windowChosen: true });
        await ocDirect.settled();
        expect(ocDirect.view()).toMatchObject({ state: 'done' });
        await clearProfiles();
      } else {
        await expect(ocDirect.begin({ model: tc.model, window: tc.window })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(tc.expectMsg!) });
        expect(h.ctx.localProfiles.report().profiles).toHaveLength(0);
      }

      // 5. Resumed run reaching profile step (run.json from before profile)
      const modelFile = tc.model === 'plain-4' ? s.plainFile : s.tightFile;
      const resumed: OneClickRunView = {
        id: `res-${tc.kind}`, state: 'running', step: 'profile', model: { id: tc.model, name: tc.model },
        folders: { models: s.dir, engines: path.dirname(s.llama) }, window: tc.window, windowChosen: true,
        steps: [], facts: {}, startedAt: AT,
      };
      const stepRun = oneClickSteps(deps).run.profile({
        run: resumed, facts: { modelPath: modelFile, program: s.llama },
        signal: new AbortController().signal, ownerPage: false, progress: () => undefined,
      });
      if (tc.nonOwnerOk) {
        const out = await stepRun;
        expect(out.facts?.window).toBe(tc.window);
        await clearProfiles();
      } else {
        await expect(stepRun).rejects.toThrow(tc.expectMsg!);
        expect(h.ctx.localProfiles.report().profiles).toHaveLength(0);
      }
    }

    // L3: pre-judged automatic run (not chosen, not unjudged) whose window no longer fits on disk is re-judged (refused when only tight exists)
    const staleAuto: OneClickRunView = {
      id: 'l3-stale', state: 'running', step: 'profile', model: { id: 'tight-83', name: 'Llama 8.3G' },
      folders: { models: s.dir, engines: path.dirname(s.llama) }, window: 32768,
      steps: [], facts: {}, startedAt: AT,
    };
    await expect(oneClickSteps(deps).run.profile({
      run: staleAuto, facts: { modelPath: s.tightFile, program: s.llama },
      signal: new AbortController().signal, ownerPage: true, progress: () => undefined,
    })).rejects.toThrow(/No window fits .* plainly: only 4,096 tokens fits/);
    expect(h.ctx.localProfiles.report().profiles).toHaveLength(0);
    void managed.shutdown();
    managed.detachForQuit(false);
  }, 90_000);
});
