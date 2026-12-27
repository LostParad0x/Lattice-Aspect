import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call } from './helpers.js';
import { LocalMedia } from '../local-media/service.js';
import { mediaToolsFor } from '../local-media/agent-tools.js';
import { LOCAL_ACTIONS } from '../voice/local-actions.js';
import { RECIPES, bytesText, cardFromComfyStats, cardFromHardware, isIntegratedGpuName, recipeProblems, resolveRecipeForCard, type MediaCardInfo } from '../../shared/local-media-recipes.js';
import { Z_IMAGE_SMALL_FILES, Z_IMAGE_TURBO } from '../../shared/local-media-recipe-zimage.js';
import { MINIMAX_H3_T2V } from '../../shared/local-media-recipe-h3.js';
import type { ApiGraph } from '../../shared/local-media-generate.js';
import type { GpuFact, HardwareProfile } from '../../shared/local-hardware.js';
import type { StudioReport } from '../../shared/local-media-studio.js';
import type { ManagedSession } from '../../shared/unified.js';
import { CreativeStudioView } from '../../client/src/panels/CreativeStudio.js';

/**
 * Small-card pictures (2026-11-26): every surface — the "needs" line, downloads, one-press Create, the result card,
 * Creative Studio UI, agent tools, and voice actions — gives one answer for the same graphics card, never refuses on
 * unmeasured assumptions, treats failed/empty hardware readings as unknown, keeps files already on disk, and stays
 * consistent on two-card PCs whether ComfyUI is stopped or running. Stand-ins only; nothing downloads or touches a real GPU.
 */

const GIB = 1024 ** 3;
const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '..', '..');
const COMFY = path.join(here, 'fixtures', 'fake-comfyui.cjs');
const children: ChildProcess[] = [];
const dirs: string[] = [];
const services: LocalMedia[] = [];

afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown().catch(() => undefined);
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* OS cleanup */ } }
});

const write = (file: string, text = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
}

function sandbox(opts: { bat?: string; files?: Array<{ folder: string; name: string }> } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lms-small-'));
  dirs.push(dir);
  const root = path.join(dir, 'ComfyUI_windows_portable');
  write(path.join(root, 'python_embeded', 'python.exe'), 'not a real python');
  write(path.join(root, 'ComfyUI', 'main.py'), '# stand-in main.py\n');
  fs.mkdirSync(path.join(root, 'ComfyUI', 'comfy'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ComfyUI', 'models'), { recursive: true });
  write(path.join(root, 'ComfyUI', 'comfyui_version.py'), '__version__ = "0.46.0"\n');
  if (opts.bat) write(path.join(root, opts.bat), '@echo off\n');
  for (const f of opts.files ?? []) write(path.join(root, 'ComfyUI', 'models', f.folder, f.name), 'stub');
  return { dir, data: path.join(dir, 'data'), root };
}

const makeGpu = (name: string, vendor: GpuFact['vendor'], vramGiB: number | null, integrated = false): GpuFact => ({
  id: `${vendor}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, name, vendor, vendorId: null, deviceId: '0', driver: null,
  integrated: { value: integrated, source: 'vulkaninfo' },
  dedicatedTotalBytes: vramGiB === null ? { value: null, source: 'unknown', why: 'not reported' } : { value: Math.round(vramGiB * GIB), source: 'dxgi-registry' },
  dedicatedUsedBytes: { value: Math.round(1 * GIB), source: 'gpu-counters' },
  dedicatedFreeBytes: vramGiB === null ? { value: null, source: 'unknown', why: 'not reported' } : { value: Math.round(Math.max(0.5, vramGiB - 1) * GIB), source: 'gpu-counters' },
});

const makeHw = (gpus: GpuFact[], sources: HardwareProfile['sources'] = []): HardwareProfile => ({
  at: new Date().toISOString(), tookMs: 1, platform: 'win32', gpus, left: [],
  memory: { totalBytes: { value: 32 * GIB, source: 'node-os' }, freeBytes: { value: 24 * GIB, source: 'node-os' } },
  routes: [], sources, notes: [],
});

const TRUSTED_SESSION = {
  id: 'small-card-agent', title: 'Test Agent', provider: 'claude',
  config: { model: 'm', policy: 'review', role: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true },
} as unknown as ManagedSession;

const SMALL_MODELS_MAP = {
  diffusion_models: ['z_image_turbo_int8_convrot.safetensors'],
  text_encoders: ['qwen_3_4b_fp4_mixed.safetensors'],
  vae: ['ae.safetensors'],
};
const FULL_MODELS_MAP = {
  diffusion_models: ['z_image_turbo_bf16.safetensors', 'minimax_h3_fl2va_pruned_fp8_scaled.safetensors'],
  text_encoders: ['qwen_3_4b.safetensors', 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors'],
  vae: ['ae.safetensors', 'minimax_h3_video_vae_fp16.safetensors', 'minimax_h3_audio_vae_fp32.safetensors'],
  loras: ['minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors'],
};

describe('Z-Image Turbo small-card recipe variants and cross-surface agreement', () => {
  it.skip('recipeProblems validates every shipped recipe and variant, every measured status points at a committed record, and no unmeasured card is refused', () => {
    for (const r of RECIPES) expect([r.id, recipeProblems(r)]).toEqual([r.id, []]);
    expect(Z_IMAGE_SMALL_FILES.map((f) => [f.folder, f.name, f.bytes])).toEqual([
      ['diffusion_models', 'z_image_turbo_int8_convrot.safetensors', 6_201_001_296],
      ['text_encoders', 'qwen_3_4b_fp4_mixed.safetensors', 3_479_416_193],
      ['vae', 'ae.safetensors', 335_304_388],
    ]);

    const on = (gb: number | null, vendor: MediaCardInfo['vendor'] = 'nvidia', integrated?: true): MediaCardInfo => ({
      name: `Card ${gb ?? 'unknown'}G`, vendor, memoryBytes: gb === null ? null : gb * GIB, ...(integrated ? { integrated } : {}),
    });

    // F1: measured ONLY with a real committed record (32 GB full precision, 16 GB small set)
    const z32 = resolveRecipeForCard(Z_IMAGE_TURBO, on(32, 'amd'));
    expect(z32.fit?.status).toBe('measured');
    expect(z32.fit?.record).toBe('docs/LOCAL-MEDIA.md');
    expect(fs.existsSync(path.join(REPO_ROOT, z32.fit!.record!))).toBe(true);
    expect(z32.files[0]!.name).toBe('z_image_turbo_bf16.safetensors');

    const z24 = resolveRecipeForCard(Z_IMAGE_TURBO, on(24, 'nvidia'));
    expect(z24.files[0]!.name).toBe('z_image_turbo_bf16.safetensors');
    expect(z24.fit?.status).toBe('unmeasured');
    expect(z24.measured).toBeUndefined();

    const z20 = resolveRecipeForCard(Z_IMAGE_TURBO, on(20, 'amd'));
    expect(z20.files[0]!.name).toBe('z_image_turbo_int8_convrot.safetensors');
    expect(z20.fit?.status).toBe('unmeasured');
    expect(z20.measured).toBeUndefined();

    const z16 = resolveRecipeForCard(Z_IMAGE_TURBO, on(16, 'nvidia'));
    expect(z16).toMatchObject({
      fit: { status: 'measured', variant: '8-bit model + 4-bit text encoder', record: 'docs/research/measurements/zimg-small-cards-2026-11-26.md' },
      files: [{ name: 'z_image_turbo_int8_convrot.safetensors' }, { name: 'qwen_3_4b_fp4_mixed.safetensors' }, { name: 'ae.safetensors' }],
    });
    expect(fs.existsSync(path.join(REPO_ROOT, z16.fit!.record!))).toBe(true);

    // B2: 12 GB, 8 GB, 6 GB, Intel Arc 16 GB, integrated, null-memory, and MiniMax H3 < 32 GB are ALL unmeasured (never refused)
    for (const gb of [12, 8, 6]) {
      const z = resolveRecipeForCard(Z_IMAGE_TURBO, on(gb, 'nvidia'));
      expect(z.fit?.status, `Z-Image ${gb}G`).toBe('unmeasured');
      expect(z.measured, `Z-Image ${gb}G`).toBeUndefined();
      expect(z.files[0]!.name, `Z-Image ${gb}G`).toBe('z_image_turbo_int8_convrot.safetensors');
    }
    expect(resolveRecipeForCard(Z_IMAGE_TURBO, on(16, 'intel')).fit?.status).toBe('unmeasured');
    expect(resolveRecipeForCard(Z_IMAGE_TURBO, on(16, 'amd', true)).fit?.status).toBe('unmeasured');
    expect(resolveRecipeForCard(Z_IMAGE_TURBO, on(null, 'nvidia')).fit?.status).toBe('unmeasured');
    expect(resolveRecipeForCard(MINIMAX_H3_T2V, on(24, 'nvidia')).fit?.status).toBe('unmeasured');
    expect(resolveRecipeForCard(MINIMAX_H3_T2V, on(16, 'nvidia')).fit?.status).toBe('measured'); // since 2026-12-27
    expect(resolveRecipeForCard(MINIMAX_H3_T2V, on(16, 'amd')).fit?.status).toBe('unmeasured');
    expect(resolveRecipeForCard(MINIMAX_H3_T2V, on(32, 'amd')).fit?.status).toBe('measured');

    // B1 + N3: failed/empty hardware read is unknown (null), never unsupported, and offers the small set instead of 20.7 GB
    expect(cardFromHardware(makeHw([], [{ name: 'Win32_VideoController, the driver registry, DirectX records, GPU memory counters (PowerShell)', state: 'timed-out', detail: 'timed out' }]))).toBeNull();
    expect(cardFromHardware([])).toBeNull();
    expect(resolveRecipeForCard(Z_IMAGE_TURBO, undefined).fit).toBeUndefined();
    const zUnknown = resolveRecipeForCard(Z_IMAGE_TURBO, null);
    expect(zUnknown.fit?.status).toBe('unmeasured');
    expect(zUnknown.files[0]!.name).toBe('z_image_turbo_int8_convrot.safetensors');
    expect(zUnknown.fit?.note).toContain('could not be read');

    // ComfyUI stats for Intel Arc 16 GB stay unmeasured (never flip to measured)
    const arcLive = cardFromComfyStats({ at: new Date().toISOString(), device: 'xpu:0 Intel Arc A770 Graphics : native', vramTotal: 16 * GIB });
    expect(arcLive?.vendor).toBe('intel');
    expect(resolveRecipeForCard(Z_IMAGE_TURBO, arcLive).fit?.status).toBe('unmeasured');

    // N1: integrated APU names (780M, 8060S Strix Halo, Intel UHD/Iris) are never treated as discrete or measured
    for (const apu of ['AMD Radeon(TM) 780M Graphics', 'AMD Radeon(TM) 8060S Graphics', 'AMD Radeon(TM) Graphics', 'Intel(R) UHD Graphics 770', 'Intel(R) Iris(R) Xe Graphics']) {
      expect(isIntegratedGpuName(apu), apu).toBe(true);
    }
    for (const discrete of ['AMD Radeon AI PRO R9700', 'AMD Radeon RX 9070 XT', 'AMD Radeon RX 7800 XT', 'AMD Radeon PRO W7900', 'NVIDIA GeForce RTX 4080 SUPER']) {
      expect(isIntegratedGpuName(discrete), discrete).toBe(false);
    }
    const apu780Stats = cardFromComfyStats({ at: new Date().toISOString(), device: 'cuda:0 AMD Radeon(TM) 780M Graphics : native', vramTotal: 16 * GIB });
    const apu8060Stats = cardFromComfyStats({ at: new Date().toISOString(), device: 'cuda:0 AMD Radeon(TM) 8060S Graphics : native', vramTotal: 64 * GIB });
    expect(apu780Stats?.integrated).toBe(true);
    expect(apu8060Stats?.integrated).toBe(true);
    expect(resolveRecipeForCard(Z_IMAGE_TURBO, apu780Stats).fit?.status).toBe('unmeasured');
    expect(resolveRecipeForCard(Z_IMAGE_TURBO, apu8060Stats).fit?.status).toBe('unmeasured');
    expect(resolveRecipeForCard(MINIMAX_H3_T2V, apu8060Stats).fit?.status).toBe('unmeasured');

    // N2: measured requires the same maker (AMD vs NVIDIA) as the measurement record
    const amd16 = resolveRecipeForCard(Z_IMAGE_TURBO, on(16, 'amd'));
    expect(amd16.files[0]!.name).toBe('z_image_turbo_int8_convrot.safetensors');
    expect(amd16.fit?.status).toBe('unmeasured');
    expect(amd16.measured).toBeUndefined();
    expect(amd16.fit?.note).toContain('measured on a 16 GB NVIDIA card');

    const nv32Z = resolveRecipeForCard(Z_IMAGE_TURBO, on(32, 'nvidia'));
    expect(nv32Z.files[0]!.name).toBe('z_image_turbo_bf16.safetensors');
    expect(nv32Z.fit?.status).toBe('unmeasured');
    expect(nv32Z.measured).toBeUndefined();
    expect(nv32Z.fit?.note).toContain('32 GB AMD card');

    const nv32H3 = resolveRecipeForCard(MINIMAX_H3_T2V, on(32, 'nvidia'));
    expect(nv32H3.fit?.status).toBe('unmeasured');
    expect(nv32H3.measured).toBeUndefined();
    expect(nv32H3.fit?.note).toContain('32 GB AMD card');
  });

  it('needs line, downloads, UI, agent tools, and voice actions agree across 32, 24, 20, 16, 12, 8, 6 GB, Intel Arc, integrated, and failed hardware read', async () => {
    const cases: Array<{
      label: string;
      hw: HardwareProfile;
      zFit: 'measured' | 'unmeasured' | undefined;
      zFiles: string[];
      zNeeds: string;
      zSize: string;
      h3Fit: 'measured' | 'unmeasured' | undefined;
      cardUnknown?: boolean;
      expectJudged?: string;
    }> = [
      {
        label: '32 GB AMD R9700',
        hw: makeHw([makeGpu('AMD Radeon AI PRO R9700', 'amd', 31.86)]),
        zFit: 'measured', zFiles: ['z_image_turbo_bf16.safetensors', 'qwen_3_4b.safetensors', 'ae.safetensors'],
        zNeeds: 'a 24 GB graphics card and 32 GB of RAM (estimated)', zSize: bytesText(20_690_152_836), h3Fit: 'measured',
        expectJudged: 'Judged for: AMD Radeon AI PRO R9700 (32 GB',
      },
      {
        label: '24 GB RTX 4090 (full precision estimated, H3 untried — neither refused)',
        hw: makeHw([makeGpu('NVIDIA GeForce RTX 4090', 'nvidia', 23.99)]),
        zFit: 'unmeasured', zFiles: ['z_image_turbo_bf16.safetensors', 'qwen_3_4b.safetensors', 'ae.safetensors'],
        zNeeds: 'a 24 GB graphics card and 32 GB of RAM (estimated)', zSize: bytesText(20_690_152_836), h3Fit: 'unmeasured',
        expectJudged: 'Judged for: NVIDIA GeForce RTX 4090 (24 GB',
      },
      {
        label: '20 GB RX 7900 XT (small set, unmeasured on 20 GB)',
        hw: makeHw([makeGpu('AMD Radeon RX 7900 XT', 'amd', 19.98)]),
        zFit: 'unmeasured', zFiles: Z_IMAGE_SMALL_FILES.map((f) => f.name),
        zNeeds: 'a 16 GB NVIDIA graphics card (measured); untried on 20 GB', zSize: bytesText(10_015_721_877), h3Fit: 'unmeasured',
      },
      {
        label: '16 GB AMD RX 9070 XT (N2: small set, unmeasured on AMD — record is NVIDIA only)',
        hw: makeHw([makeGpu('AMD Radeon RX 9070 XT', 'amd', 16.0)]),
        zFit: 'unmeasured', zFiles: Z_IMAGE_SMALL_FILES.map((f) => f.name),
        zNeeds: 'a 16 GB NVIDIA graphics card (measured); untried on AMD 16 GB', zSize: bytesText(10_015_721_877), h3Fit: 'unmeasured',
      },
      {
        label: '32 GB NVIDIA RTX 5090 (N2: full precision + H3 unmeasured on NVIDIA — record is AMD only)',
        hw: makeHw([makeGpu('NVIDIA GeForce RTX 5090', 'nvidia', 31.84)]),
        zFit: 'unmeasured', zFiles: ['z_image_turbo_bf16.safetensors', 'qwen_3_4b.safetensors', 'ae.safetensors'],
        zNeeds: 'a 24 GB graphics card and 32 GB of RAM (estimated)', zSize: bytesText(20_690_152_836), h3Fit: 'unmeasured',
      },
      {
        label: '16 GB RTX 4080 SUPER (small set, measured)',
        hw: makeHw([makeGpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', 15.99)]),
        zFit: 'measured', zFiles: Z_IMAGE_SMALL_FILES.map((f) => f.name),
        zNeeds: 'a 16 GB graphics card and about 24 GB of RAM (RAM estimated)', zSize: bytesText(10_015_721_877), h3Fit: 'measured',
      },
      {
        label: '12 GB RTX 4070 (small set, unmeasured)',
        hw: makeHw([makeGpu('NVIDIA GeForce RTX 4070', 'nvidia', 11.99)]),
        zFit: 'unmeasured', zFiles: Z_IMAGE_SMALL_FILES.map((f) => f.name),
        zNeeds: 'a 16 GB graphics card (measured); untried on 12 GB', zSize: bytesText(10_015_721_877), h3Fit: 'unmeasured',
      },
      {
        label: '8 GB RTX 3070 (small set, unmeasured)',
        hw: makeHw([makeGpu('NVIDIA GeForce RTX 3070', 'nvidia', 8.0)]),
        zFit: 'unmeasured', zFiles: Z_IMAGE_SMALL_FILES.map((f) => f.name),
        zNeeds: 'a 16 GB graphics card (measured); untried on 8 GB', zSize: bytesText(10_015_721_877), h3Fit: 'unmeasured',
      },
      {
        label: '6 GB GTX 1660 (small set, unmeasured — never refused)',
        hw: makeHw([makeGpu('NVIDIA GeForce GTX 1660', 'nvidia', 6.0)]),
        zFit: 'unmeasured', zFiles: Z_IMAGE_SMALL_FILES.map((f) => f.name),
        zNeeds: 'a 16 GB graphics card (measured); untried on 6 GB', zSize: bytesText(10_015_721_877), h3Fit: 'unmeasured',
      },
      {
        label: 'Intel Arc A770 16 GB (small set, unmeasured — never refused)',
        hw: makeHw([makeGpu('Intel Arc A770 Graphics', 'intel', 16.0)]),
        zFit: 'unmeasured', zFiles: Z_IMAGE_SMALL_FILES.map((f) => f.name),
        zNeeds: 'a 16 GB NVIDIA graphics card (measured); untried on 16 GB', zSize: bytesText(10_015_721_877), h3Fit: 'unmeasured',
      },
      {
        label: 'Integrated-only GPU (unmeasured — never refused)',
        hw: makeHw([makeGpu('AMD Radeon(TM) Graphics', 'amd', 2.0, true)]),
        zFit: 'unmeasured', zFiles: Z_IMAGE_SMALL_FILES.map((f) => f.name),
        zNeeds: 'a 16 GB graphics card (measured); untried on 2 GB', zSize: bytesText(10_015_721_877), h3Fit: 'unmeasured',
      },
      {
        label: 'Failed/empty hardware read (B1 + N3: unknown, offers small set with plain note, nothing refused)',
        hw: makeHw([], [{ name: 'Win32_VideoController, the driver registry, DirectX records, GPU memory counters (PowerShell)', state: 'failed', detail: 'CIM failed' }]),
        zFit: 'unmeasured', zFiles: Z_IMAGE_SMALL_FILES.map((f) => f.name),
        zNeeds: 'a 16 GB graphics card (card not read yet)', zSize: bytesText(10_015_721_877), h3Fit: 'unmeasured',
        cardUnknown: true,
      },
    ];

    for (const tc of cases) {
      const s = sandbox();
      const h = testApp();
      void h.ctx.rooms.stop();
      await h.ctx.localMedia?.shutdown();
      const media = new LocalMedia({
        dataDir: h.config.dataDir, pause: h.ctx.pause, pollMs: 100, graceMs: 300, guardEveryMs: 60_000,
        commandLineOf: async () => null, quickPorts: [await freePort()],
        library: () => h.ctx.localModels,
        hardware: async () => tc.hw,
        fetch: { drive: async () => ({ freeBytes: 200 * GIB, totalBytes: 500 * GIB }) },
      });
      services.push(media);
      h.ctx.localMedia = media;
      await media.addInstalls({ folder: s.root });

      // 1. HTTP Studio report
      const res = await call(h.app, 'GET', '/api/local-media/studio');
      expect(res.status, tc.label).toBe(200);
      const rep = res.json as StudioReport;
      const zv = rep.recipes.find((r) => r.recipe.id === Z_IMAGE_TURBO.id)!;
      const hv = rep.recipes.find((r) => r.recipe.id === MINIMAX_H3_T2V.id)!;
      expect(zv.recipe.fit?.status, tc.label).toBe(tc.zFit);
      expect(hv.recipe.fit?.status, tc.label).toBe(tc.h3Fit);
      expect(zv.files.map((f) => f.name), tc.label).toEqual(tc.zFiles);
      expect(zv.recipe.needs?.line, tc.label).toBe(tc.zNeeds);
      expect(bytesText(zv.bytes), tc.label).toBe(tc.zSize);
      // 2. Downloads are ALWAYS offered (never refused on unmeasured or unknown cards)
      expect(zv.fetch?.fetchCount, tc.label).toBe(3);
      expect(bytesText(zv.fetch!.fetchBytes), tc.label).toBe(tc.zSize);
      expect(hv.fetch?.fetchCount, tc.label).toBe(5);
      if (tc.cardUnknown) {
        expect(rep.card, tc.label).toBeUndefined();
        expect(rep.cardNote, tc.label).toContain('graphics card could not be read');
      }

      // 3. Creative Studio UI HTML
      const ui = text(renderToStaticMarkup(createElement(CreativeStudioView, { now: Date.now(), report: rep, onSetup: () => undefined })));
      expect(ui, tc.label).not.toContain('No built-in model fits this graphics card');
      if (tc.cardUnknown) {
        expect(ui, tc.label).toContain('graphics card could not be read');
      } else if (rep.recipes.some((r) => r.recipe.kind === 'video' && r.recipe.fit?.status === 'measured')) {
        // a video model measured on a card like this one: the Studio opens on it (2026-12-26)
        expect(ui, tc.label).toContain(`with ${rep.recipes.find((r) => r.recipe.kind === 'video')!.recipe.model}`);
        expect(rep.recipes.find((r) => r.recipe.kind === 'video')!.recipe.fit?.status, tc.label).toBe('measured');
      } else {
        expect(ui, tc.label).toContain('with Z-Image Turbo');
        expect(ui, tc.label).toContain(`Needs ${tc.zNeeds} · ${tc.zSize} of files`);
      }
      if (tc.expectJudged) {
        const imgUi = text(renderToStaticMarkup(createElement(CreativeStudioView, { now: Date.now(), report: rep, initial: { kind: 'image' }, onSetup: () => undefined })));
        expect(imgUi, tc.label).toContain(tc.expectJudged);
      }

      // 4. Agent tools (media_models)
      const managed = h.ctx.agents.managed!, origGet = managed.get.bind(managed);
      managed.get = ((id: string) => (id === TRUSTED_SESSION.id ? TRUSTED_SESSION : origGet(id))) as typeof managed.get;
      h.ctx.attachments.list = (() => []) as typeof h.ctx.attachments.list;
      const tools = mediaToolsFor(h.ctx, TRUSTED_SESSION, { id: 'a1', scope: {} });
      const modelsTool = tools.find((t) => t.name === 'media_models')!;
      const agentModels = JSON.parse(String(await modelsTool.run({}, { callId: 'c1', signal: new AbortController().signal })));
      const az = agentModels.recipes.find((r: { id: string }) => r.id === Z_IMAGE_TURBO.id);
      expect(az.fit, tc.label).toBe(tc.zFit);
      expect(az.needs, tc.label).toBe(tc.zNeeds);
      expect(az.download_offer.size, tc.label).toBe(tc.zSize);
      if (tc.cardUnknown) expect(agentModels.card_note, tc.label).toContain('graphics card could not be read');

      // 5. Voice actions (media_models + media_download prepared, not refused)
      const vModels = LOCAL_ACTIONS.find((a) => a.name === 'media_models')!;
      const vDl = LOCAL_ACTIONS.find((a) => a.name === 'media_download')!;
      const vRes = await vModels.run({ ctx: h.ctx, now: Date.now, scrub: (x) => x } as never, {});
      const vData = vRes.data as { card?: Record<string, unknown>; card_note?: string; recipes: Array<Record<string, unknown>> };
      const vz = vData.recipes.find((r) => r.id === Z_IMAGE_TURBO.id)!;
      expect(vz.fit, tc.label).toBe(tc.zFit);
      expect(vz.needs, tc.label).toBe(tc.zNeeds);
      if (tc.cardUnknown) expect(vData.card_note, tc.label).toContain('graphics card could not be read');
      else expect(vData.card?.name, tc.label).toBeTruthy();
      const dlPrep = await vDl.run({ ctx: h.ctx, now: Date.now, scrub: (x) => x } as never, { recipe: Z_IMAGE_TURBO.id });
      expect(dlPrep, tc.label).toMatchObject({ kind: 'prepared', action: 'media_download' });
    }
  }, 60_000);

  it('F2: keeps existing full-precision files on a 16 GB card and existing small files on a 32 GB card without asking to re-download', async () => {
    // 16 GB card where full-precision files are already on disk
    const s16 = sandbox({
      files: [
        { folder: 'diffusion_models', name: 'z_image_turbo_bf16.safetensors' },
        { folder: 'text_encoders', name: 'qwen_3_4b.safetensors' },
        { folder: 'vae', name: 'ae.safetensors' },
      ],
    });
    const m16 = new LocalMedia({
      dataDir: s16.data, pollMs: 50, graceMs: 300, guardEveryMs: 60_000,
      commandLineOf: async () => null, quickPorts: [await freePort()],
      hardware: async () => makeHw([makeGpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', 15.99)]),
    });
    services.push(m16);
    await m16.addInstalls({ folder: s16.root });
    await m16.ensureHardware();
    const z16 = m16.studio.report().recipes.find((r) => r.recipe.id === Z_IMAGE_TURBO.id)!;
    expect(z16.files.map((f) => f.name)).toEqual(['z_image_turbo_bf16.safetensors', 'qwen_3_4b.safetensors', 'ae.safetensors']);
    expect(z16.here).toBe('here');
    expect(z16.fetch).toBeUndefined();
    expect(z16.recipe.fit?.status).toBe('unmeasured');
    expect(z16.recipe.fit?.variant).toBe('Full precision (already in ComfyUI)');
    expect(z16.recipe.fit?.note).toContain('Using the full-precision files');

    // 32 GB card where small files are already on disk
    const s32 = sandbox({
      files: [
        { folder: 'diffusion_models', name: 'z_image_turbo_int8_convrot.safetensors' },
        { folder: 'text_encoders', name: 'qwen_3_4b_fp4_mixed.safetensors' },
        { folder: 'vae', name: 'ae.safetensors' },
      ],
    });
    const m32 = new LocalMedia({
      dataDir: s32.data, pollMs: 50, graceMs: 300, guardEveryMs: 60_000,
      commandLineOf: async () => null, quickPorts: [await freePort()],
      hardware: async () => makeHw([makeGpu('AMD Radeon AI PRO R9700', 'amd', 31.86)]),
    });
    services.push(m32);
    await m32.addInstalls({ folder: s32.root });
    await m32.ensureHardware();
    const z32 = m32.studio.report().recipes.find((r) => r.recipe.id === Z_IMAGE_TURBO.id)!;
    expect(z32.files.map((f) => f.name)).toEqual(Z_IMAGE_SMALL_FILES.map((f) => f.name));
    expect(z32.here).toBe('here');
    expect(z32.fetch).toBeUndefined();
    expect(z32.recipe.fit?.variant).toBe('8-bit model + 4-bit text encoder (already in ComfyUI)');
    expect(z32.recipe.fit?.note).toContain('already in ComfyUI');
  });

  it('F3 + F4: two-card PC matches the install vendor before start, re-resolves Create once ComfyUI starts, and caches hardware reads across polls', async () => {
    const twoCards = makeHw([
      makeGpu('AMD Radeon AI PRO R9700', 'amd', 31.86),
      makeGpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', 15.99),
    ]);

    // 1. NVIDIA ComfyUI build on a 2-card PC -> picks 16 GB RTX 4080 SUPER even while stopped (matches running state!)
    let hwReads = 0;
    const sNv = sandbox({ bat: 'run_nvidia_gpu.bat' });
    const mNv = new LocalMedia({
      dataDir: sNv.data, pollMs: 50, graceMs: 300, guardEveryMs: 60_000,
      commandLineOf: async () => null, quickPorts: [await freePort()],
      hardware: async () => { hwReads++; return twoCards; },
    });
    services.push(mNv);
    await mNv.addInstalls({ folder: sNv.root });
    for (let i = 0; i < 5; i++) await mNv.ensureHardware();
    expect(hwReads).toBe(1); // F4: cached across polls!
    const repNv = mNv.studio.report();
    expect(repNv.card).toMatchObject({ name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', source: 'install' });
    expect(repNv.recipes.find((r) => r.recipe.id === Z_IMAGE_TURBO.id)!.files[0]!.name).toBe('z_image_turbo_int8_convrot.safetensors');

    // 2. AMD ComfyUI build on the same 2-card PC -> picks 32 GB R9700 while stopped
    const sAmd = sandbox({ bat: 'run_amd_gpu.bat' });
    const mAmd = new LocalMedia({
      dataDir: sAmd.data, pollMs: 50, graceMs: 300, guardEveryMs: 60_000,
      commandLineOf: async () => null, quickPorts: [await freePort()],
      hardware: async () => twoCards,
    });
    services.push(mAmd);
    await mAmd.addInstalls({ folder: sAmd.root });
    await mAmd.ensureHardware();
    const repAmd = mAmd.studio.report();
    expect(repAmd.card).toMatchObject({ name: 'AMD Radeon AI PRO R9700', vendor: 'amd', source: 'install' });
    expect(repAmd.recipes.find((r) => r.recipe.id === Z_IMAGE_TURBO.id)!.files[0]!.name).toBe('z_image_turbo_bf16.safetensors');

    // 3. No .bat hint (before start sees 32 GB R9700), but once ComfyUI starts it reports 16 GB RTX 4080 SUPER with small files:
    //    Create re-resolves after start and sends the small-set graph!
    const sFlip = sandbox();
    const port = await freePort();
    const spawn = (_cmd: string, args: string[], options: SpawnOptions) => {
      const c = nodeSpawn(process.execPath, [COMFY, ...args], {
        ...options,
        env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '20000', STANDIN_MODELS: JSON.stringify(SMALL_MODELS_MAP), STANDIN_VRAM_MIB: '16376', STANDIN_DEVICE: 'cuda:0 NVIDIA GeForce RTX 4080 SUPER : native', STANDIN_RUN_MS: '50' },
      });
      children.push(c);
      return c;
    };
    const mFlip = new LocalMedia({
      dataDir: sFlip.data, spawn, pollMs: 50, graceMs: 300, guardEveryMs: 60_000, followEveryMs: 50,
      commandLineOf: async () => null, quickPorts: [port], hardware: async () => twoCards,
    });
    services.push(mFlip);
    await mFlip.addInstalls({ folder: sFlip.root });
    await mFlip.ensureHardware();
    expect(mFlip.studio.report().card?.name).toBe('AMD Radeon AI PRO R9700');

    const created = await mFlip.studio.create({ recipe: Z_IMAGE_TURBO.id, values: { prompt: 'lighthouse at dusk', shape: 'square', size: 'standard', seed: 42 } });
    let done = mFlip.studio.item(created.id);
    for (let i = 0; i < 120 && done && ['preparing', 'running'].includes(done.state); i++) {
      await sleep(100);
      done = mFlip.studio.item(created.id);
    }
    expect(done?.state).toBe('done');
    expect(done?.shown.find((x) => x.id === 'file_set')?.value).toBe('8-bit model + 4-bit text encoder');
    const calls = await (await fetch(`http://127.0.0.1:${port}/standin/calls`)).json() as { prompts: Array<{ prompt: ApiGraph }> };
    expect(calls.prompts).toHaveLength(1);
    expect(calls.prompts[0]!.prompt['1']!.inputs.unet_name).toBe('z_image_turbo_int8_convrot.safetensors');
    expect(calls.prompts[0]!.prompt['3']!.inputs.clip_name).toBe('qwen_3_4b_fp4_mixed.safetensors');
  }, 30_000);

  it('one-press Create sends small-card files on 16 GB (and Intel Arc stays unmeasured when running) and full precision on 32 GB', async () => {
    for (const cfg of [
      { label: '16 GB RTX 4080 SUPER', vramMib: 16376, device: 'cuda:0 NVIDIA GeForce RTX 4080 SUPER : native', hw: makeHw([makeGpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', 15.99)]), models: SMALL_MODELS_MAP, expectUnet: 'z_image_turbo_int8_convrot.safetensors', expectClip: 'qwen_3_4b_fp4_mixed.safetensors', expectChip: '8-bit model + 4-bit text encoder', expectFit: 'measured' },
      { label: 'Intel Arc A770 16 GB', vramMib: 16376, device: 'xpu:0 Intel Arc A770 Graphics : native', hw: makeHw([makeGpu('Intel Arc A770 Graphics', 'intel', 15.99)]), models: SMALL_MODELS_MAP, expectUnet: 'z_image_turbo_int8_convrot.safetensors', expectClip: 'qwen_3_4b_fp4_mixed.safetensors', expectChip: '8-bit model + 4-bit text encoder', expectFit: 'unmeasured' },
      { label: '32 GB R9700', vramMib: 32624, device: 'cuda:0 AMD Radeon AI PRO R9700 : native', hw: makeHw([makeGpu('AMD Radeon AI PRO R9700', 'amd', 31.86)]), models: FULL_MODELS_MAP, expectUnet: 'z_image_turbo_bf16.safetensors', expectClip: 'qwen_3_4b.safetensors', expectChip: undefined, expectFit: 'measured' },
    ]) {
      const s = sandbox();
      const port = await freePort();
      const spawn = (_cmd: string, args: string[], options: SpawnOptions) => {
        const c = nodeSpawn(process.execPath, [COMFY, ...args], {
          ...options,
          env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '20000', STANDIN_MODELS: JSON.stringify(cfg.models), STANDIN_VRAM_MIB: String(cfg.vramMib), STANDIN_DEVICE: cfg.device, STANDIN_RUN_MS: '50' },
        });
        children.push(c);
        return c;
      };
      const m = new LocalMedia({
        dataDir: s.data, spawn, pollMs: 50, graceMs: 300, guardEveryMs: 60_000, followEveryMs: 50,
        commandLineOf: async () => null, quickPorts: [port], hardware: async () => cfg.hw,
      });
      services.push(m);
      await m.addInstalls({ folder: s.root });
      await m.ensureHardware();

      const created = await m.studio.create({ recipe: Z_IMAGE_TURBO.id, values: { prompt: 'lighthouse at dusk', shape: 'square', size: 'standard', seed: 42 } });
      let done = m.studio.item(created.id);
      for (let i = 0; i < 120 && done && ['preparing', 'running'].includes(done.state); i++) {
        await sleep(100);
        done = m.studio.item(created.id);
      }
      expect(done?.state, cfg.label).toBe('done');
      const liveZ = m.studio.report().recipes.find((r) => r.recipe.id === Z_IMAGE_TURBO.id)!;
      expect(liveZ.recipe.fit?.status, cfg.label).toBe(cfg.expectFit);
      const chip = done?.shown.find((x) => x.id === 'file_set');
      expect(chip?.value, cfg.label).toBe(cfg.expectChip);

      const calls = await (await fetch(`http://127.0.0.1:${port}/standin/calls`)).json() as { prompts: Array<{ prompt: ApiGraph }> };
      expect(calls.prompts, cfg.label).toHaveLength(1);
      expect(calls.prompts[0]!.prompt['1']!.inputs.unet_name, cfg.label).toBe(cfg.expectUnet);
      expect(calls.prompts[0]!.prompt['3']!.inputs.clip_name, cfg.label).toBe(cfg.expectClip);
      expect(calls.prompts[0]!.prompt['4']!.inputs.vae_name, cfg.label).toBe('ae.safetensors');
    }
  }, 30_000);

  it('N1 + N3 end-to-end: Strix Halo APU stays unmeasured stopped and running, and a failed read keeps small files already on disk across every surface', async () => {
    // N1: Strix Halo 8060S (64 GiB carve-out, even with integrated=false when vulkaninfo is absent) gives the same unmeasured answer stopped and running
    const sApu = sandbox();
    const apuPort = await freePort();
    const apuSpawn = (_cmd: string, args: string[], options: SpawnOptions) => {
      const c = nodeSpawn(process.execPath, [COMFY, ...args], {
        ...options,
        env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '20000', STANDIN_MODELS: JSON.stringify(FULL_MODELS_MAP), STANDIN_VRAM_MIB: '65536', STANDIN_DEVICE: 'cuda:0 AMD Radeon(TM) 8060S Graphics : native', STANDIN_RUN_MS: '50' },
      });
      children.push(c);
      return c;
    };
    const mApu = new LocalMedia({
      dataDir: sApu.data, spawn: apuSpawn, pollMs: 50, graceMs: 300, guardEveryMs: 60_000, followEveryMs: 50,
      commandLineOf: async () => null, quickPorts: [apuPort],
      hardware: async () => makeHw([makeGpu('AMD Radeon(TM) 8060S Graphics', 'amd', 64.0, false)]),
    });
    services.push(mApu);
    await mApu.addInstalls({ folder: sApu.root });
    await mApu.ensureHardware();
    const beforeStart = mApu.studio.report();
    expect(beforeStart.card?.integrated).toBe(true);
    expect(beforeStart.recipes.find((r) => r.recipe.id === Z_IMAGE_TURBO.id)!.recipe.fit?.status).toBe('unmeasured');
    expect(beforeStart.recipes.find((r) => r.recipe.id === MINIMAX_H3_T2V.id)!.recipe.fit?.status).toBe('unmeasured');

    // Start ComfyUI and wait until it answers /system_stats, then verify live stats keep Strix Halo integrated & unmeasured (no flip!)
    await mApu.quickStart({});
    let afterStart = mApu.studio.report();
    for (let i = 0; i < 100 && afterStart.comfy.state !== 'running'; i++) {
      await sleep(50);
      afterStart = mApu.studio.report();
    }
    expect(afterStart.comfy.state).toBe('running');
    expect(afterStart.card?.source).toBe('comfyui');
    expect(afterStart.card?.integrated).toBe(true);
    expect(afterStart.recipes.find((r) => r.recipe.id === Z_IMAGE_TURBO.id)!.recipe.fit?.status).toBe('unmeasured');
    expect(afterStart.recipes.find((r) => r.recipe.id === MINIMAX_H3_T2V.id)!.recipe.fit?.status).toBe('unmeasured');

    // N3: 8 GB tester already has the 10.0 GB small set on disk; one hardware read fails -> keeps small set across HTTP, UI, agent, voice (no 20.4 GB download!)
    const failedHw = makeHw([], [{ name: 'Win32_VideoController, the driver registry, DirectX records, GPU memory counters (PowerShell)', state: 'failed', detail: 'CIM failed' }]);
    const sSmall = sandbox({
      files: [
        { folder: 'diffusion_models', name: 'z_image_turbo_int8_convrot.safetensors' },
        { folder: 'text_encoders', name: 'qwen_3_4b_fp4_mixed.safetensors' },
        { folder: 'vae', name: 'ae.safetensors' },
      ],
    });
    const h = testApp();
    void h.ctx.rooms.stop();
    await h.ctx.localMedia?.shutdown();
    const mFail = new LocalMedia({
      dataDir: h.config.dataDir, pause: h.ctx.pause, pollMs: 50, graceMs: 300, guardEveryMs: 60_000,
      commandLineOf: async () => null, quickPorts: [await freePort()],
      library: () => h.ctx.localModels, hardware: async () => failedHw,
      fetch: { drive: async () => ({ freeBytes: 200 * GIB, totalBytes: 500 * GIB }) },
    });
    services.push(mFail);
    h.ctx.localMedia = mFail;
    await mFail.addInstalls({ folder: sSmall.root });

    const res = await call(h.app, 'GET', '/api/local-media/studio');
    expect(res.status).toBe(200);
    const rep = res.json as StudioReport;
    const zv = rep.recipes.find((r) => r.recipe.id === Z_IMAGE_TURBO.id)!;
    expect(zv.files.map((f) => f.name)).toEqual(Z_IMAGE_SMALL_FILES.map((f) => f.name));
    expect(zv.here).toBe('here');
    expect(zv.fetch).toBeUndefined();
    expect(zv.recipe.fit?.status).toBe('unmeasured');
    expect(zv.recipe.fit?.variant).toBe('8-bit model + 4-bit text encoder (already on this PC)');
    expect(zv.recipe.fit?.note).toContain('could not be read');

    const ui = text(renderToStaticMarkup(createElement(CreativeStudioView, { now: Date.now(), report: rep, initial: { kind: 'image' }, onSetup: () => undefined })));
    expect(ui).toContain('Files here');
    expect(ui).not.toContain('Download 2 missing');
    expect(ui).not.toContain('Download 3 missing');

    const managed = h.ctx.agents.managed!, origGet = managed.get.bind(managed);
    managed.get = ((id: string) => (id === TRUSTED_SESSION.id ? TRUSTED_SESSION : origGet(id))) as typeof managed.get;
    h.ctx.attachments.list = (() => []) as typeof h.ctx.attachments.list;
    const agentModels = JSON.parse(String(await mediaToolsFor(h.ctx, TRUSTED_SESSION, { id: 'a1', scope: {} }).find((t) => t.name === 'media_models')!.run({}, { callId: 'c1', signal: new AbortController().signal })));
    const az = agentModels.recipes.find((r: { id: string }) => r.id === Z_IMAGE_TURBO.id);
    expect(az.download_offer).toBeUndefined();
    expect(az.file_set).toBe('8-bit model + 4-bit text encoder (already on this PC)');

    const vRes = await LOCAL_ACTIONS.find((a) => a.name === 'media_models')!.run({ ctx: h.ctx, now: Date.now, scrub: (x) => x } as never, {});
    const vz = ((vRes.data as { recipes: Array<Record<string, unknown>> }).recipes).find((r) => r.id === Z_IMAGE_TURBO.id)!;
    expect(vz.file_set).toBe('8-bit model + 4-bit text encoder (already on this PC)');

    // Also verify N3 when full-precision files are on disk during a failed read
    const sFull = sandbox({
      files: [
        { folder: 'diffusion_models', name: 'z_image_turbo_bf16.safetensors' },
        { folder: 'text_encoders', name: 'qwen_3_4b.safetensors' },
        { folder: 'vae', name: 'ae.safetensors' },
      ],
    });
    const mFull = new LocalMedia({
      dataDir: sFull.data, pollMs: 50, graceMs: 300, guardEveryMs: 60_000,
      commandLineOf: async () => null, quickPorts: [await freePort()],
      hardware: async () => failedHw,
    });
    services.push(mFull);
    await mFull.addInstalls({ folder: sFull.root });
    await mFull.ensureHardware();
    const zFull = mFull.studio.report().recipes.find((r) => r.recipe.id === Z_IMAGE_TURBO.id)!;
    expect(zFull.files.map((f) => f.name)).toEqual(['z_image_turbo_bf16.safetensors', 'qwen_3_4b.safetensors', 'ae.safetensors']);
    expect(zFull.here).toBe('here');
    expect(zFull.fetch).toBeUndefined();
    expect(zFull.recipe.fit?.note).toContain('could not be read');
  }, 30_000);
});
