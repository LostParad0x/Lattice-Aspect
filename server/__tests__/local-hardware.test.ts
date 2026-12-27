import { describe, it, expect } from 'vitest';
import { testApp, call } from './helpers.js';
import { accelRoutes, findTool, HardwareProfiler, mergeGpus, parseNvidiaSmi, parseVulkanSummary, parseWindowsGpuJson, pciIds, readHardware, WINDOWS_GPU_SCRIPT, type CommandResult, type HardwareDeps, type RunCommand } from '../local/hardware.js';
import { localHardware } from '../local/routes.js';

/** The hardware profile (upgrade plan 4.1, 2026-11-10): every source parsed from fixtures, every command a stand-in. */

const MIB = 1024 ** 2, GIB = 1024 ** 3;

// what the research PC's sources said (docs/research/local-backends-windows.md §2), as each tool prints it
const NVIDIA_SMI = '0, 16376, 4240, 11806, 621.14, NVIDIA GeForce RTX 4080 SUPER\r\n';
const VULKAN = [
  '==========', 'VULKANINFO', '==========', '', 'Vulkan Instance Version: 1.4.359', '', 'Instance Extensions: count = 24', '\tVK_KHR_surface = 25', '', 'Devices:', '========',
  'GPU0:', '\tapiVersion         = 1.4.357', '\tvendorID           = 0x10de', '\tdeviceID           = 0x2702', '\tdeviceType         = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU', '\tdeviceName         = NVIDIA GeForce RTX 4080 SUPER',
  'GPU1:', '\tvendorID           = 0x1002', '\tdeviceID           = 0x13c0', '\tdeviceType         = PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU', '\tdeviceName         = AMD Radeon(TM) Graphics',
  'GPU2:', '\tvendorID           = 0x1002', '\tdeviceID           = 0x7551', '\tdeviceType         = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU', '\tdeviceName         = AMD Radeon AI PRO R9700', '',
].join('\r\n');
const WINDOWS = JSON.stringify({
  controllers: [
    { name: 'AMD Radeon AI PRO R9700', pnp: 'PCI\\VEN_1002&DEV_7551&SUBSYS_24171002&REV_C0\\6&1A2B3C4D&0&00000019', driver: '32.0.32015.7029', status: 'OK', adapterRam: 4293918720 },
    { name: 'NVIDIA GeForce RTX 4080 SUPER', pnp: 'PCI\\VEN_10DE&DEV_2702&SUBSYS_51861043&REV_A1\\4&2B3C4D5E&0&0008', driver: '32.0.16.2114', status: 'OK', adapterRam: 4293918720 },
    { name: 'AMD Radeon(TM) Graphics', pnp: 'PCI\\VEN_1002&DEV_13C0&SUBSYS_88771043&REV_C1\\4&3C4D5E6F&0&0041', driver: '32.0.21045.16010', status: 'OK', adapterRam: 2147483648 },
    { name: 'VirtualMonitor Device', pnp: 'ROOT\\DISPLAY\\0000', driver: '1.0.0.0', status: 'OK', adapterRam: null },
  ],
  // a key of removed hardware (the previous build's Intel graphics) stays in the registry
  classKeys: [
    { desc: 'Intel(R) Graphics', match: 'pci\\ven_8086&dev_7d67', mem: 2147483648 },
    { desc: 'AMD Radeon AI PRO R9700', match: 'pci\\ven_1002&dev_7551', mem: 34208743424 },
    { desc: 'NVIDIA GeForce RTX 4080 SUPER', match: 'pci\\ven_10de&dev_2702&subsys_51861043', mem: 17171480576 },
    { desc: 'AMD Radeon(TM) Graphics', match: 'pci\\ven_1002&dev_13c0', mem: 2147483648 },
  ],
  // an old DirectX record (LUID 0) of the same R9700 model sits beside the live one
  dx: [
    { desc: 'AMD Radeon AI PRO R9700', luid: '0000000000000000', dedicated: 1, shared: 1, ven: 4098, dev: 30033 },
    { desc: 'AMD Radeon AI PRO R9700', luid: '000000000000d1c6', dedicated: 34058821632, shared: 33023655936, ven: 4098, dev: 30033 },
    { desc: 'NVIDIA GeForce RTX 4080 SUPER', luid: '000000000000e2d7', dedicated: 16825647104, shared: 33023655936, ven: 4318, dev: 9986 },
    { desc: 'AMD Radeon(TM) Graphics', luid: '000000000000f3e8', dedicated: 2115244032, shared: 33023655936, ven: 4098, dev: 5056 },
  ],
  usage: [
    { name: 'luid_0x00000000_0x0000D1C6_phys_0', dedicated: 9 * MIB, shared: 0 },
    { name: 'luid_0x00000000_0x0000E2D7_phys_0', dedicated: 4288 * MIB, shared: 120 * MIB },
    { name: 'luid_0x00000000_0x0000F3E8_phys_0', dedicated: 2 * MIB, shared: 0 },
  ],
});

const ok = (stdout: string): CommandResult => ({ ok: true, code: 0, stdout, stderr: '', timedOut: false });
const SYS32 = 'C:\\Windows\\System32';
const PS = `${SYS32}\\WindowsPowerShell\\v1.0\\powershell.exe`;

/** A stand-in Windows PC: which files exist and what each command prints. Nothing real runs. */
function standIn(over: { files?: string[]; outputs?: Record<string, CommandResult>; system32?: string[]; now?: () => number } = {}) {
  const files = new Set(over.files ?? [PS, `${SYS32}\\nvidia-smi.exe`, `${SYS32}\\vulkaninfo.exe`]);
  const outputs = over.outputs ?? { 'powershell.exe': ok(WINDOWS), 'nvidia-smi.exe': ok(NVIDIA_SMI), 'vulkaninfo.exe': ok(VULKAN) };
  const calls: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
  const run: RunCommand = async (file, args, timeoutMs) => { calls.push({ file, args, timeoutMs }); const name = file.split('\\').pop()!; return outputs[name] ?? { ok: false, code: null, stdout: '', stderr: 'not found', timedOut: false }; };
  const deps: Partial<HardwareDeps> = { run, platform: 'win32', env: { SystemRoot: 'C:\\Windows', PATH: 'C:\\Tools' }, exists: (f) => files.has(f), listDir: () => over.system32 ?? ['nvcuda.dll', 'vulkan-1.dll', 'amdhip64_6.dll', 'amdhip64_7.dll', 'directml.dll', 'kernel32.dll'],
    totalmem: () => 61.5 * GIB, freemem: () => 6171 * MIB, now: over.now ?? Date.now };
  return { deps, calls };
}

describe('Hardware profile: each source parsed', () => {
  it('nvidia-smi: total, used and free in MiB, the driver, a name with a comma, and [N/A] as unknown', () => {
    expect(parseNvidiaSmi(NVIDIA_SMI)).toEqual([{ index: 0, totalMib: 16376, usedMib: 4240, freeMib: 11806, driver: '621.14', name: 'NVIDIA GeForce RTX 4080 SUPER' }]);
    expect(parseNvidiaSmi('1, [N/A], [N/A], [N/A], 621.14, Tesla, Inc. Card\n')).toEqual([{ index: 1, totalMib: null, usedMib: null, freeMib: null, driver: '621.14', name: 'Tesla, Inc. Card' }]);
    expect(parseNvidiaSmi('NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver.')).toEqual([]);
  });

  it('vulkaninfo --summary: each device with its type, the processor\'s graphics as integrated', () => {
    expect(parseVulkanSummary(VULKAN)).toEqual([
      { name: 'NVIDIA GeForce RTX 4080 SUPER', type: 'discrete', vendorId: '10de', deviceId: '2702' },
      { name: 'AMD Radeon(TM) Graphics', type: 'integrated', vendorId: '1002', deviceId: '13c0' },
      { name: 'AMD Radeon AI PRO R9700', type: 'discrete', vendorId: '1002', deviceId: '7551' },
    ]);
    expect(parseVulkanSummary('')).toEqual([]);
  });

  it('the PowerShell JSON: adapters, registry entries, DirectX records with their LUIDs, counters by LUID; malformed is empty', () => {
    const w = parseWindowsGpuJson(`\uFEFF${WINDOWS}`);
    expect(w.controllers).toHaveLength(4);
    expect(w.dx[1]).toMatchObject({ luid: '000000000000d1c6', ven: '1002', dev: '7551', dedicated: 34058821632 });
    expect(w.usage[0]).toEqual({ luid: '000000000000d1c6', dedicated: 9 * MIB, shared: 0 });
    expect(parseWindowsGpuJson('not json')).toEqual({ controllers: [], classKeys: [], dx: [], usage: [] });
    // a single adapter comes out of PowerShell as an object, not a list
    expect(parseWindowsGpuJson(JSON.stringify({ controllers: { name: 'One', pnp: 'PCI\\VEN_10DE&DEV_2702', driver: '1', status: 'OK', adapterRam: 1 } })).controllers).toHaveLength(1);
    expect(pciIds('PCI\\VEN_10DE&DEV_2702&SUBSYS_1')).toEqual({ ven: '10de', dev: '2702' });
    expect(pciIds('ROOT\\DISPLAY\\0000')).toEqual({ ven: null, dev: null });
  });
});

describe('Hardware profile: the sources joined', () => {
  it('the research PC: NVIDIA from nvidia-smi, AMD from the live DirectX record and the counters, the processor graphics marked integrated, the virtual monitor left out', () => {
    const { gpus, left } = mergeGpus(parseWindowsGpuJson(WINDOWS), parseNvidiaSmi(NVIDIA_SMI), parseVulkanSummary(VULKAN));
    expect(left).toEqual([{ name: 'VirtualMonitor Device', why: 'a virtual display adapter' }]);
    const [r9700, nv, igpu] = gpus;
    expect(r9700).toMatchObject({ name: 'AMD Radeon AI PRO R9700', vendor: 'amd', integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 34058821632, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 9 * MIB, source: 'gpu-counters' } });
    expect(r9700.dedicatedFreeBytes).toMatchObject({ value: 34058821632 - 9 * MIB, source: 'gpu-counters' });
    expect(r9700.dedicatedFreeBytes.note).toMatch(/^Computed/);
    expect(nv).toMatchObject({ vendor: 'nvidia', driver: '621.14', dedicatedTotalBytes: { value: 16376 * MIB, source: 'nvidia-smi' }, dedicatedUsedBytes: { value: 4240 * MIB, source: 'nvidia-smi' }, dedicatedFreeBytes: { value: 11806 * MIB, source: 'nvidia-smi' } });
    expect(igpu).toMatchObject({ name: 'AMD Radeon(TM) Graphics', integrated: { value: true, source: 'vulkaninfo' } });
    expect(igpu.dedicatedTotalBytes.note).toMatch(/processor's own graphics/);
  });

  it('without vulkaninfo the processor graphics is still integrated, by its name; AdapterRAM over 4 GiB is never a total', () => {
    const w = parseWindowsGpuJson(WINDOWS);
    const { gpus } = mergeGpus(w, null, null);
    expect(gpus[2].integrated).toMatchObject({ value: true, source: 'name' });
    expect(gpus[0].integrated).toMatchObject({ value: false });
    // only the CIM record left: the saturated 32-bit AdapterRAM is unknown, not 4 GiB
    const bare = mergeGpus({ ...w, dx: [], classKeys: [] }, null, null).gpus;
    expect(bare[0].dedicatedTotalBytes.value).toBeNull();
    expect(bare[0].dedicatedFreeBytes.value).toBeNull();
    expect(bare[2].dedicatedTotalBytes).toMatchObject({ value: 2147483648, source: 'cim' });
  });

  it('drivesDisplay: joined strictly from QueryDisplayConfig active LUIDs, never inferred from memory in use, unknown when unreadable', () => {
    // R9700 holds 20 GiB from another model server, yet has no active display path; 4080 SUPER has active display LUID 000000000000e2d7
    const withDisplay = JSON.stringify({
      ...JSON.parse(WINDOWS),
      usage: [
        { name: 'luid_0x00000000_0x0000D1C6_phys_0', dedicated: 20 * GIB, shared: 0 },
        { name: 'luid_0x00000000_0x0000E2D7_phys_0', dedicated: 4500 * MIB, shared: 120 * MIB },
        { name: 'luid_0x00000000_0x0000F3E8_phys_0', dedicated: 2 * MIB, shared: 0 },
      ],
      display: { source: 'display-config', activeLuids: ['000000000000e2d7', 'not-a-luid'] },
    });
    const parsed = parseWindowsGpuJson(withDisplay);
    expect(parsed.display).toEqual({ source: 'display-config', activeLuids: ['000000000000e2d7'] });
    const { gpus } = mergeGpus(parsed, parseNvidiaSmi(NVIDIA_SMI), parseVulkanSummary(VULKAN));
    expect(gpus[0]!.drivesDisplay).toMatchObject({ value: false, source: 'display-config' }); // R9700 holding 20 GiB is NOT a display card
    expect(gpus[1]!.drivesDisplay).toMatchObject({ value: true, source: 'display-config' });  // 4080 SUPER drives display
    expect(gpus[2]!.drivesDisplay).toMatchObject({ value: false, source: 'display-config' }); // iGPU headless

    // Missing or failed QueryDisplayConfig: drivesDisplay stays unknown (never guessed from used VRAM or vendor)
    const missing = mergeGpus(parseWindowsGpuJson(WINDOWS), parseNvidiaSmi(NVIDIA_SMI), parseVulkanSummary(VULKAN)).gpus;
    expect(missing.every(g => g.drivesDisplay?.value === null && g.drivesDisplay?.source === 'none')).toBe(true);
    const failed = mergeGpus(parseWindowsGpuJson(JSON.stringify({ ...JSON.parse(WINDOWS), display: { source: 'none', activeLuids: [], error: 'QueryDisplayConfig returned 5' } })), null, null).gpus;
    expect(failed[0]!.drivesDisplay).toMatchObject({ value: null, source: 'none' });
    expect(failed[0]!.drivesDisplay?.note).toMatch(/QueryDisplayConfig returned 5/);

    // L2: if GPU counters failed (usage empty), a non-matching DirectX record may be stale -> unknown, NOT confident false
    const noCounters = mergeGpus(parseWindowsGpuJson(JSON.stringify({
      ...JSON.parse(WINDOWS),
      usage: [],
      display: { source: 'display-config', activeLuids: ['000000000000e2d7'] },
    })), parseNvidiaSmi(NVIDIA_SMI), parseVulkanSummary(VULKAN)).gpus;
    expect(noCounters[0]!.drivesDisplay).toMatchObject({ value: null, source: 'none' }); // R9700 LUID unconfirmed by counters -> unknown
    expect(noCounters[1]!.drivesDisplay).toMatchObject({ value: true, source: 'display-config' }); // 4080 LUID is actively scanning out -> true

    // L3: QueryDisplayConfig succeeding with 0 active outputs (service / session-0 / remote) -> unknown for EVERY card, not headless
    const zeroActive = mergeGpus(parseWindowsGpuJson(JSON.stringify({
      ...JSON.parse(WINDOWS),
      display: { source: 'display-config', activeLuids: [] },
    })), parseNvidiaSmi(NVIDIA_SMI), parseVulkanSummary(VULKAN)).gpus;
    expect(zeroActive.every(g => g.drivesDisplay?.value === null && g.drivesDisplay?.source === 'none')).toBe(true);
    expect(zeroActive[0]!.drivesDisplay?.note).toMatch(/no active display outputs/i);
  });

  it('L6: display helper guards Add-Type per process and HardwareProfiler reuses cached display ownership across automatic refreshes', async () => {
    expect(WINDOWS_GPU_SCRIPT).toContain("PSTypeName]'AosDisplayConfig'");
    let t = 1_000_000;
    const withDisplay = JSON.stringify({ ...JSON.parse(WINDOWS), display: { source: 'display-config', activeLuids: ['000000000000e2d7'] } });
    const { deps, calls } = standIn({ outputs: { 'powershell.exe': ok(withDisplay), 'nvidia-smi.exe': ok(NVIDIA_SMI), 'vulkaninfo.exe': ok(VULKAN) }, now: () => t });
    const h = new HardwareProfiler(deps);
    const decodePs = (args: string[]) => Buffer.from(args[args.indexOf('-EncodedCommand') + 1]!, 'base64').toString('utf16le');

    const first = await h.read();
    expect(first.gpus[1]!.drivesDisplay).toMatchObject({ value: true, source: 'display-config' });
    expect(decodePs(calls[0]!.args)).toContain('Add-Type');

    // After 61 s (automatic cache expiry): re-reads counters without recompiling C# Add-Type, keeping display ownership
    t += 61_000;
    const second = await h.read();
    expect(second.gpus[1]!.drivesDisplay).toMatchObject({ value: true, source: 'display-config' });
    expect(decodePs(calls[3]!.args)).not.toContain('Add-Type');

    // Explicit fresh read re-queries display ownership
    t += 10_000;
    await h.read(true);
    expect(decodePs(calls[6]!.args)).toContain('Add-Type');
  });

  it('acceleration routes from driver files: CUDA with the driver, Vulkan with vulkaninfo\'s devices, HIP, DirectML said unused', () => {
    const { gpus } = mergeGpus(parseWindowsGpuJson(WINDOWS), parseNvidiaSmi(NVIDIA_SMI), parseVulkanSummary(VULKAN));
    const routes = accelRoutes({ system32: ['nvcuda.dll', 'vulkan-1.dll', 'amdhip64_7.dll', 'directml.dll'], gpus, env: {}, vulkan: parseVulkanSummary(VULKAN), nvidiaDriver: '621.14', windows: true });
    expect(routes.map(r => [r.name, r.state])).toEqual([['CUDA', 'available'], ['Vulkan', 'available'], ['HIP', 'available'], ['DirectML', 'available'], ['CPU', 'available']]);
    expect(routes[0].evidence).toContain('621.14');
    expect(routes[1].evidence).toContain('AMD Radeon(TM) Graphics (integrated)');
    expect(routes[3].evidence).toMatch(/None of the backends/);
    const none = accelRoutes({ system32: [], gpus: [], env: {}, vulkan: null, nvidiaDriver: null, windows: true });
    expect(none.filter(r => r.state === 'available').map(r => r.name)).toEqual(['CPU']);
  });
});

describe('Hardware profile: reading with stand-in commands', () => {
  it('runs PowerShell, nvidia-smi and vulkaninfo in turn, each with a time limit, and reports facts with sources and an as-of time', async () => {
    const { deps, calls } = standIn();
    const p = await readHardware(deps);
    expect(calls.map(c => c.file.split('\\').pop())).toEqual(['powershell.exe', 'nvidia-smi.exe', 'vulkaninfo.exe']);
    expect(calls.every(c => c.timeoutMs > 0 && c.timeoutMs <= 15_000)).toBe(true);
    expect(calls[0].args).toContain('-EncodedCommand');
    expect(p.gpus.map(g => g.name)).toEqual(['AMD Radeon AI PRO R9700', 'NVIDIA GeForce RTX 4080 SUPER', 'AMD Radeon(TM) Graphics']);
    expect(p.memory).toMatchObject({ totalBytes: { value: 61.5 * GIB, source: 'node-os' }, freeBytes: { value: 6171 * MIB, source: 'node-os' } });
    expect(Date.parse(p.at)).not.toBeNaN();
    expect(p.sources.find(s => s.name === 'nvidia-smi')).toMatchObject({ state: 'read', detail: '1 card' });
  });

  it('a missing tool is "not present", never an error: no nvidia-smi, no vulkaninfo', async () => {
    const { deps, calls } = standIn({ files: [PS], outputs: { 'powershell.exe': ok(WINDOWS) } });
    const p = await readHardware(deps);
    expect(calls).toHaveLength(1);
    expect(p.sources.find(s => s.name === 'nvidia-smi')?.state).toBe('absent');
    expect(p.sources.find(s => s.name === 'vulkaninfo')?.state).toBe('absent');
    // the NVIDIA card's figures then come from Windows: the DirectX total and the counters' usage
    expect(p.gpus[1]).toMatchObject({ dedicatedTotalBytes: { source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 4288 * MIB, source: 'gpu-counters' } });
    expect(p.gpus[2].integrated.source).toBe('name');
  });

  it('PowerShell timing out leaves the adapters unknown but keeps what nvidia-smi said; a tool on PATH is found', async () => {
    const { deps } = standIn({ files: [PS, 'C:\\Tools\\nvidia-smi.exe'], outputs: { 'powershell.exe': { ok: false, code: null, stdout: '', stderr: 'CLI timed out.', timedOut: true }, 'nvidia-smi.exe': ok(NVIDIA_SMI) } });
    const p = await readHardware(deps);
    expect(p.sources[1]).toMatchObject({ state: 'timed-out' });
    expect(p.gpus).toHaveLength(1);
    expect(p.gpus[0]).toMatchObject({ name: 'NVIDIA GeForce RTX 4080 SUPER', dedicatedFreeBytes: { value: 11806 * MIB, source: 'nvidia-smi' } });
    expect(p.notes.join(' ')).toMatch(/only what nvidia-smi reported/);
    expect(findTool('nvidia-smi.exe', { env: { SystemRoot: 'C:\\Windows', PATH: '"C:\\Tools"' }, exists: (f) => f === 'C:\\Tools\\nvidia-smi.exe' })).toBe('C:\\Tools\\nvidia-smi.exe');
  });

  it('nothing found at all: no cards, the processor as the only route, said in words', async () => {
    const { deps } = standIn({ files: [], outputs: {}, system32: [] });
    const p = await readHardware(deps);
    expect(p.gpus).toEqual([]);
    expect(p.routes.filter(r => r.state === 'available').map(r => r.name)).toEqual(['CPU']);
    expect(p.notes.join(' ')).toMatch(/No graphics card was found/);
  });

  it('off Windows: memory only, the graphics reading skipped', async () => {
    const { deps, calls } = standIn();
    const p = await readHardware({ ...deps, platform: 'linux' });
    expect(calls).toHaveLength(0);
    expect(p.gpus).toEqual([]);
    expect(p.sources.find(s => s.name === 'Graphics cards')?.state).toBe('skipped');
  });
});

describe('Hardware profile: kept a minute, one reading at a time', () => {
  it('reuses a reading for a minute, reads again after it or on fresh (not within a few seconds), and joins a reading under way', async () => {
    let t = 1_000_000;
    const { deps, calls } = standIn({ now: () => t });
    const h = new HardwareProfiler(deps);
    expect(h.latest()).toBeNull();
    const [a, b] = await Promise.all([h.read(), h.read(true)]);
    expect(a).toBe(b);
    expect(calls).toHaveLength(3);
    t += 30_000; expect(await h.read()).toBe(a); expect(calls).toHaveLength(3);
    t += 31_000; const c = await h.read(); expect(c).not.toBe(a); expect(calls).toHaveLength(6);
    t += 2_000; expect(await h.read(true)).toBe(c);
    t += 4_000; expect(await h.read(true)).not.toBe(c); expect(calls).toHaveLength(9);
    expect(h.latest()).not.toBeNull();
  });

  it('GET /api/local/hardware answers { profile }, and fresh=1 reads again', async () => {
    let t = 5_000_000;
    const { deps, calls } = standIn({ now: () => t });
    const h = testApp();
    localHardware(h.ctx, new HardwareProfiler(deps));
    const first = await call(h.app, 'GET', '/api/local/hardware');
    expect(first.status).toBe(200);
    expect(first.json.profile.gpus).toHaveLength(3);
    expect(first.json.profile.gpus[0].dedicatedTotalBytes).toEqual({ value: 34058821632, source: 'dxgi-registry' });
    await call(h.app, 'GET', '/api/local/hardware');
    expect(calls).toHaveLength(3);
    t += 10_000;
    await call(h.app, 'GET', '/api/local/hardware?fresh=1');
    expect(calls).toHaveLength(6);
  });

  it('L7: drops the 5-minute display cache immediately when a driver reset changes the live LUID set or adapter list changes', async () => {
    let t = 10_000_000;
    let phase: 'initial' | 'reset-luid' | 'adapter-removed' = 'initial';
    const psScripts: string[] = [];
    const baseWin = JSON.parse(WINDOWS) as Record<string, unknown>;
    const winWithDisplay = JSON.stringify({ ...baseWin, display: { source: 'display-config', activeLuids: ['000000000000e2d7'], error: null } });
    const deps: Partial<HardwareDeps> = {
      ...standIn({ now: () => t }).deps,
      run: async (file, args) => {
        if (file.endsWith('powershell.exe')) {
          const encIdx = args.indexOf('-EncodedCommand');
          const script = encIdx >= 0 ? Buffer.from(args[encIdx + 1]!, 'base64').toString('utf16le') : '';
          psScripts.push(script);
          const hasDisplay = script.includes('Add-Type');
          if (phase === 'initial') return ok(winWithDisplay);
          if (phase === 'reset-luid') {
            // Driver reset: NVIDIA LUID changed from 000000000000e2d7 -> 0000000000099999
            const mutated = winWithDisplay.replace(/000000000000e2d7/gi, '0000000000099999').replace(/luid_0x00000000_0x0000E2D7/gi, 'luid_0x00000000_0x00099999');
            if (!hasDisplay) {
              const noDisp = JSON.parse(mutated);
              noDisp.display = { source: 'none', activeLuids: [], error: null };
              return ok(JSON.stringify(noDisp));
            }
            return ok(mutated);
          }
          // Adapter list changed (e.g. a card removed / display driver changed)
          const reduced: Record<string, unknown> = { ...baseWin, controllers: (baseWin.controllers as unknown[]).slice(0, 2), display: { source: 'display-config', activeLuids: ['000000000000e2d7'], error: null } };
          if (!hasDisplay) reduced.display = { source: 'none', activeLuids: [], error: null };
          return ok(JSON.stringify(reduced));
        }
        if (file.endsWith('nvidia-smi.exe')) return ok(NVIDIA_SMI);
        return ok(VULKAN);
      },
    };
    const h = new HardwareProfiler(deps);
    // 1. Initial read populates display cache
    const p1 = await h.read();
    expect(p1.gpus[1]!.drivesDisplay).toMatchObject({ value: true, source: 'display-config' });
    expect(psScripts).toHaveLength(1);
    expect(psScripts[0]).toContain('Add-Type');

    // 2. Driver reset within 5 minutes: first PS sees new LUID -> cache dropped -> re-runs Add-Type -> NVIDIA still drivesDisplay: true (never stale false!)
    t += 65_000;
    phase = 'reset-luid';
    const p2 = await h.read();
    expect(psScripts).toHaveLength(3); // 1 (initial) + 1 (NO_DISPLAY detects LUID change) + 1 (fresh Add-Type re-read)
    expect(psScripts[1]).not.toContain('Add-Type');
    expect(psScripts[2]).toContain('Add-Type');
    expect(p2.gpus[1]!.drivesDisplay).toMatchObject({ value: true, source: 'display-config' });

    // 3. Adapter list change within 5 minutes: cache dropped and re-read
    t += 65_000;
    phase = 'adapter-removed';
    const p3 = await h.read();
    expect(psScripts).toHaveLength(5);
    expect(psScripts[4]).toContain('Add-Type');
    expect(p3.gpus).toHaveLength(2);
    expect(p3.gpus[1]!.drivesDisplay).toMatchObject({ value: true, source: 'display-config' });
  });
});
