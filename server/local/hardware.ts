import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCliOffThread } from '../providers/cli-thread.js';
import { unknownFact, type AccelRoute, type Fact, type FactSource, type GpuFact, type GpuVendor, type HardwareProfile, type SourceRun } from '../../shared/local-hardware.js';

/**
 * The hardware profile for local models (upgrade plan 4.1, 2026-11-10; docs/research/local-backends-windows.md §4).
 * Read on Windows without administrator rights, every command on a worker thread (providers/cli-thread.ts) with a time
 * limit, one command at a time, nothing written. Which source gives which number, and how far to trust it:
 *
 * - Adapters present, vendor and device id, driver version: Win32_VideoController through CIM (`Name`, `PNPDeviceID`,
 *   `DriverVersion`). Reliable for what is present. Its `AdapterRAM` is a 32-bit field, so above 4 GiB it saturates at
 *   about 4,293,918,720 (research §4 row 2): used only below that, as the last resort.
 * - NVIDIA total, used and free video memory: `nvidia-smi --query-gpu`, the driver's own figures, the most trustworthy.
 * - Any card's total dedicated memory: the DirectX adapter record (HKLM\SOFTWARE\Microsoft\DirectX\<n>,
 *   `DedicatedVideoMemory`), the figure DXGI and Task Manager show. It worked for every card on the research PC, but
 *   Microsoft does not document the key, and records of removed hardware stay (with LUID 0 or an old one), so a record
 *   counts only when its vendor and device match a present adapter, preferring one whose LUID the counters know. Next,
 *   the display driver's own registry entry (Class\{4d36e968…}\00NN, `HardwareInformation.qwMemorySize`), right for
 *   both cards there; keys of removed hardware remain, so it is joined by vendor and device id.
 * - Used, for AMD, Intel and as the general fallback: Windows' GPU memory counters (`Dedicated Usage` per adapter LUID,
 *   read through CIM's GPUAdapterMemory class, whose names are not translated). On the research PC they agreed with
 *   nvidia-smi within 48 MiB. Free is then total less that usage: computed, so marked so.
 * - Integrated graphics: `vulkaninfo --summary`'s deviceType when vulkaninfo is present, the most direct; otherwise the
 *   adapter's name (AMD's "Radeon(TM) Graphics", Intel's UHD and Iris) or a dedicated figure under 2 GiB, both inferred.
 *   Vulkan reports the processor's graphics with a large "memory" that is shared system RAM (48,690 MiB on the research
 *   PC), so that figure is never used as video memory.
 * - System RAM total and free: Node's os.totalmem and os.freemem (Windows' GlobalMemoryStatusEx; free is the available
 *   physical memory). No command.
 * - Acceleration routes: driver files in System32 (nvcuda.dll for CUDA, vulkan-1.dll for Vulkan, amdhip64_*.dll for HIP,
 *   directml.dll for DirectML), the NVIDIA driver version, and the SDK variables (CUDA_PATH, HIP_PATH, VULKAN_SDK) for
 *   building only. A present runtime is not proof a backend runs on a card: only the backend's own device list is.
 * - Never a backend's own "free" figure: llama.cpp said 15,061 MiB free when nvidia-smi said 11,806 (research §4 row 7).
 *
 * Cached a minute; read again on demand, one reading at a time.
 */

const GIB = 1024 ** 3, MIB = 1024 ** 2;
export const HARDWARE_KEEP_MS = 60_000;
/** A reading asked for "fresh" is reused when it is younger than this, so a page cannot make it run back to back. */
const FRESH_FLOOR_MS = 5_000;
const PS_TIMEOUT_MS = 15_000, TOOL_TIMEOUT_MS = 8_000;

export interface CommandResult { ok: boolean; code: number | null; stdout: string; stderr: string; timedOut: boolean }
export type RunCommand = (file: string, args: string[], timeoutMs: number) => Promise<CommandResult>;
/** Every command through a worker thread, so the service's thread never stalls on a start; always time-limited. */
export const runOffThread: RunCommand = (file, args, timeoutMs) => runCliOffThread({ path: file, needsShell: false }, args, { timeoutMs });

export interface HardwareDeps {
  run: RunCommand;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists: (file: string) => boolean;
  listDir: (dir: string) => string[];
  totalmem: () => number;
  freemem: () => number;
  now: () => number;
}

const defaults = (): HardwareDeps => ({
  run: runOffThread, platform: process.platform, env: process.env,
  exists: (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } },
  listDir: (d) => { try { return fs.readdirSync(d); } catch { return []; } },
  totalmem: os.totalmem, freemem: os.freemem, now: Date.now,
});

// ------------------------------------------------------------------------------------------------------------ parsers

const num = (v: unknown): number | null => { const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) ? n : null; };
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === null || v === undefined ? [] : [v]);
const str = (v: unknown): string => (typeof v === 'string' ? v.replace(/[\0\r\n]/g, '').trim().slice(0, 200) : '');
const hex4 = (v: unknown): string | null => { const n = num(v); return n === null ? null : (n >>> 0).toString(16).padStart(4, '0').slice(-4); };

export interface NvidiaGpu { index: number; name: string; totalMib: number | null; usedMib: number | null; freeMib: number | null; driver: string | null }

/** nvidia-smi --query-gpu=index,memory.total,memory.used,memory.free,driver_version,name --format=csv,noheader,nounits
 * (the name last, so a comma in it cannot shift the numbers). "[N/A]" and "[Not Supported]" are unknown. */
export function parseNvidiaSmi(stdout: string): NvidiaGpu[] {
  const out: NvidiaGpu[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const raw = line.split(','), f = raw.map(s => s.trim()), [index = '', total = '', used = '', free = '', driver = ''] = f;
    if (f.length < 6 || !/^\d+$/.test(index)) continue;
    const mib = (s: string) => (/^\d+(\.\d+)?$/.test(s) ? Number(s) : null);
    out.push({ index: Number(index), totalMib: mib(total), usedMib: mib(used), freeMib: mib(free), driver: /^[\d.]+$/.test(driver) ? driver : null, name: raw.slice(5).join(',').trim().slice(0, 200) });
  }
  return out;
}

export interface VulkanDevice { name: string; type: 'integrated' | 'discrete' | 'virtual' | 'cpu' | 'other'; vendorId: string | null; deviceId: string | null }

/** vulkaninfo --summary: the "GPUn:" blocks, each with deviceName, deviceType, vendorID and deviceID. */
export function parseVulkanSummary(stdout: string): VulkanDevice[] {
  const out: VulkanDevice[] = [];
  let cur: Record<string, string> | undefined;
  const flush = () => { if (cur?.deviceName) out.push({ name: cur.deviceName.slice(0, 200), type: vkType(cur.deviceType), vendorId: hex4(parseInt(cur.vendorID ?? '', 16)), deviceId: hex4(parseInt(cur.deviceID ?? '', 16)) }); cur = undefined; };
  for (const raw of stdout.split(/\r?\n/)) {
    if (/^GPU\d+:\s*$/.test(raw.trim())) { flush(); cur = {}; continue; }
    const m = /^\s+(\w+)\s*=\s*(.*?)\s*$/.exec(raw);
    if (cur && m) cur[m[1] ?? ''] = m[2] ?? '';
    else if (cur && raw.trim() && !/^\s/.test(raw)) flush();
  }
  flush();
  return out;
}
function vkType(t: string | undefined): VulkanDevice['type'] {
  if (!t) return 'other';
  if (/INTEGRATED/.test(t)) return 'integrated';
  if (/DISCRETE/.test(t)) return 'discrete';
  if (/VIRTUAL/.test(t)) return 'virtual';
  if (/CPU/.test(t)) return 'cpu';
  return 'other';
}

export interface WindowsGpuRead {
  controllers: Array<{ name: string; pnp: string; driver: string; status: string; adapterRam: number | null }>;
  classKeys: Array<{ desc: string; match: string; mem: number | null }>;
  dx: Array<{ desc: string; luid: string | null; dedicated: number | null; shared: number | null; ven: string | null; dev: string | null }>;
  usage: Array<{ luid: string; dedicated: number | null; shared: number | null }>;
  /** Active display outputs read from Windows QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS) (2026-11-24). */
  display?: { source: 'display-config' | 'none'; activeLuids: string[]; error?: string };
}

/** The PowerShell script's JSON (CIM adapters, the driver registry, the DirectX records, the GPU memory counters, and
 * active display ownership via QueryDisplayConfig). Lenient: a part that is missing or malformed is empty, never an error. */
export function parseWindowsGpuJson(stdout: string): WindowsGpuRead {
  let v: Record<string, unknown> = {};
  try { const parsed = JSON.parse(stdout.replace(/^\uFEFF/, '').trim() || '{}'); if (parsed && typeof parsed === 'object') v = parsed as Record<string, unknown>; } catch { /* nothing usable */ }
  const rec = (x: unknown) => (x && typeof x === 'object' ? x as Record<string, unknown> : {});
  let display: WindowsGpuRead['display'];
  if (v.display && typeof v.display === 'object') {
    const d = rec(v.display);
    const src = str(d.source) === 'display-config' ? 'display-config' : 'none';
    const activeLuids = arr(d.activeLuids).map(str).filter(s => /^[0-9a-f]{16}$/i.test(s)).map(s => s.toLowerCase());
    const err = str(d.error);
    display = { source: src, activeLuids, ...(err ? { error: err } : {}) };
  }
  return {
    controllers: arr(v.controllers).map(rec).filter(c => str(c.name)).map(c => ({ name: str(c.name), pnp: str(c.pnp), driver: str(c.driver), status: str(c.status), adapterRam: num(c.adapterRam) })),
    classKeys: arr(v.classKeys).map(rec).map(c => ({ desc: str(c.desc), match: str(c.match).toLowerCase(), mem: num(c.mem) })),
    dx: arr(v.dx).map(rec).filter(d => str(d.desc)).map(d => ({ desc: str(d.desc), luid: /^[0-9a-f]{16}$/i.test(str(d.luid)) ? str(d.luid).toLowerCase() : null, dedicated: num(d.dedicated), shared: num(d.shared), ven: hex4(d.ven), dev: hex4(d.dev) })),
    usage: arr(v.usage).map(rec).flatMap(u => { const m = /luid_0x([0-9a-f]{8})_0x([0-9a-f]{8})/i.exec(str(u.name)); return m ? [{ luid: `${m[1]}${m[2]}`.toLowerCase(), dedicated: num(u.dedicated), shared: num(u.shared) }] : []; }),
    ...(display ? { display } : {}),
  };
}

/** "PCI\VEN_10DE&DEV_2702&SUBSYS_…" → { ven: '10de', dev: '2702' }; anything else (a virtual adapter) → nulls. */
export function pciIds(pnp: string): { ven: string | null; dev: string | null } {
  const m = /VEN_([0-9a-f]{4}).*?DEV_([0-9a-f]{4})/i.exec(pnp);
  return m ? { ven: (m[1] ?? '').toLowerCase(), dev: (m[2] ?? '').toLowerCase() } : { ven: null, dev: null };
}
const VENDORS: Record<string, GpuVendor> = { '10de': 'nvidia', '1002': 'amd', '1022': 'amd', '8086': 'intel' };
const vendorOf = (ven: string | null, name: string): GpuVendor => (ven && VENDORS[ven]) || (/nvidia/i.test(name) ? 'nvidia' : /amd|radeon/i.test(name) ? 'amd' : /intel/i.test(name) ? 'intel' : 'other');

/** Adapters that are not graphics hardware a model can use: left out, each with why. */
function notHardware(c: WindowsGpuRead['controllers'][number]): string | undefined {
  if (/Microsoft Basic (Render|Display)/i.test(c.name)) return "Microsoft's basic display driver, not a graphics card";
  if (/Remote Display|Virtual|Parsec|Indirect Display|Mirage/i.test(c.name) || /^(ROOT|SWD)\\/i.test(c.pnp)) return 'a virtual display adapter';
  return undefined;
}
const INTEGRATED_NAME = /^AMD Radeon\(TM\) Graphics$|^AMD Radeon Graphics$|Radeon\(TM\) \d{3,4}M\b|Intel\(R\) (UHD|HD|Iris|Graphics)|^Intel\(R\) Graphics$/i;

/**
 * The adapters as facts, joined across sources: CIM lists them; nvidia-smi gives an NVIDIA card's memory; the DirectX
 * record (else the driver registry, else AdapterRAM below 4 GiB) its total; the counters its use; Vulkan its type.
 */
export function mergeGpus(win: WindowsGpuRead, nvidia: NvidiaGpu[] | null, vulkan: VulkanDevice[] | null): { gpus: GpuFact[]; left: HardwareProfile['left'] } {
  const gpus: GpuFact[] = [], left: HardwareProfile['left'] = [], usedNv = new Set<number>(), usedDx = new Set<number>(), luids = new Set(win.usage.map(u => u.luid));
  // L3: QueryDisplayConfig succeeding with 0 active outputs (e.g. a service / session-0 / remote session) gives unknown, never headless.
  const activeDisplayLuids = win.display?.source === 'display-config' && win.display.activeLuids.length > 0 ? new Set(win.display.activeLuids) : null;
  const zeroActiveOutputs = win.display?.source === 'display-config' && win.display.activeLuids.length === 0;
  const seen = new Map<string, number>();
  for (const c of win.controllers) {
    const skip = notHardware(c);
    if (skip) { left.push({ name: c.name, why: skip }); continue; }
    const { ven, dev } = pciIds(c.pnp), vendor = vendorOf(ven, c.name), key = `${ven ?? 'x'}:${dev ?? 'x'}`, nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    // DirectX record: same vendor and device, not taken yet, preferring one whose LUID the counters know (a live one)
    const dxCandidates = win.dx.map((d, i) => ({ d, i })).filter(({ d, i }) => !usedDx.has(i) && d.ven === ven && d.dev === dev && ven !== null);
    const dxLive = dxCandidates.find(({ d }) => d.luid && luids.has(d.luid));
    const dxPick = dxLive ?? dxCandidates.find(({ d }) => d.luid && !/^0+$/.test(d.luid)) ?? dxCandidates[0];
    if (dxPick) usedDx.add(dxPick.i);
    const dx = dxPick?.d;
    const luidIsLive = !!dxLive;
    const reg = ven && dev ? win.classKeys.find(k => k.match.includes(`ven_${ven}`) && k.match.includes(`dev_${dev}`) && k.mem) : undefined;
    const usage = dx?.luid ? win.usage.find(u => u.luid === dx.luid) : undefined;
    const nvIdx = vendor === 'nvidia' && nvidia ? nvidia.findIndex((n, i) => !usedNv.has(i) && n.name.toLowerCase() === c.name.toLowerCase()) : -1;
    const nvAny = vendor === 'nvidia' && nvidia && nvIdx < 0 ? nvidia.findIndex((_, i) => !usedNv.has(i)) : -1;
    const nv = nvIdx >= 0 ? nvidia![nvIdx] : nvAny >= 0 ? nvidia![nvAny] : undefined;
    if (nv) usedNv.add(nvIdx >= 0 ? nvIdx : nvAny);
    const vk = vulkan?.find(v => v.vendorId === ven && v.deviceId === dev && ven !== null);

    let total: Fact<number>;
    if (nv?.totalMib) total = { value: nv.totalMib * MIB, source: 'nvidia-smi' };
    else if (dx?.dedicated && dx.dedicated > 0) total = { value: dx.dedicated, source: 'dxgi-registry' };
    else if (reg?.mem && reg.mem > 0) total = { value: reg.mem, source: 'class-registry' };
    else if (c.adapterRam && c.adapterRam > 0 && c.adapterRam < 0xfff00000) total = { value: c.adapterRam, source: 'cim', note: 'AdapterRAM, a 32-bit field: right only below 4 GiB.' };
    else total = unknownFact('No source gave this adapter\'s dedicated memory.');

    let used: Fact<number>;
    if (nv?.usedMib !== null && nv?.usedMib !== undefined) used = { value: nv.usedMib * MIB, source: 'nvidia-smi' };
    else if (usage?.dedicated !== null && usage?.dedicated !== undefined) used = { value: usage.dedicated, source: 'gpu-counters' };
    else used = unknownFact(dx?.luid ? 'The GPU memory counters have no entry for this adapter.' : 'This adapter could not be matched to the GPU memory counters.');

    let free: Fact<number>;
    if (nv?.freeMib !== null && nv?.freeMib !== undefined) free = { value: nv.freeMib * MIB, source: 'nvidia-smi' };
    else if (total.value !== null && used.value !== null) free = { value: Math.max(0, total.value - used.value), source: used.source, note: `Computed: the total (${total.source === 'dxgi-registry' ? 'DirectX record' : total.source}) less the dedicated usage.` };
    else free = unknownFact('Free memory needs both the total and the usage.');

    let integrated: Fact<boolean>;
    if (vk && (vk.type === 'integrated' || vk.type === 'discrete')) integrated = { value: vk.type === 'integrated', source: 'vulkaninfo' };
    else if (vendor === 'nvidia') integrated = { value: false, source: 'name', note: 'NVIDIA makes no integrated graphics for Windows PCs.' };
    else if (INTEGRATED_NAME.test(c.name)) integrated = { value: true, source: 'name', note: 'Inferred from its name.' };
    else if (total.value !== null && total.value < 2 * GIB) integrated = { value: true, source: total.source, note: 'Inferred: under 2 GiB of dedicated memory.' };
    else if (total.value !== null) integrated = { value: false, source: total.source, note: 'Inferred from its dedicated memory.' };
    else integrated = unknownFact('Neither Vulkan nor its memory said.');
    // the processor's graphics: whatever "memory" a source reports is shared system RAM, never video memory to fit into
    if (integrated.value === true) { total = { ...total, note: 'The processor\'s own graphics: a small carve-out of system RAM, left out of every fit.' }; }

    // Display ownership: read strictly from QueryDisplayConfig active paths joined by live adapter LUID (never inferred from memory in use).
    // L2: if GPU counters did not confirm dx.luid is live, do not report a confident false (may be a stale DirectX record).
    // L3: if QueryDisplayConfig succeeded with zero active outputs (service / session-0 / remote session), report unknown.
    let drivesDisplay: Fact<boolean>;
    if (activeDisplayLuids && dx?.luid && activeDisplayLuids.has(dx.luid)) {
      drivesDisplay = { value: true, source: 'display-config', note: 'Drives an active display output in Windows QueryDisplayConfig.' };
    } else if (activeDisplayLuids && dx?.luid && luidIsLive) {
      drivesDisplay = { value: false, source: 'display-config', note: 'No active display output in Windows QueryDisplayConfig.' };
    } else if (activeDisplayLuids && dx?.luid) {
      drivesDisplay = unknownFact('GPU memory counters did not confirm this DirectX adapter LUID is live, so display ownership is unknown.');
    } else if (zeroActiveOutputs) {
      drivesDisplay = unknownFact('Windows QueryDisplayConfig returned no active display outputs (such as a service or remote session), so display ownership is unknown.');
    } else if (win.display?.error) {
      drivesDisplay = unknownFact(`Active display outputs could not be read (${win.display.error}).`);
    } else if (activeDisplayLuids) {
      drivesDisplay = unknownFact('No live DirectX adapter LUID was available to match against Windows active display paths.');
    } else {
      drivesDisplay = unknownFact('Windows active display paths were not read.');
    }

    gpus.push({ id: `${ven ?? 'x'}-${dev ?? 'x'}-${nth}`, name: c.name, vendor, vendorId: ven, deviceId: dev, driver: nv?.driver ?? (c.driver || null), integrated, drivesDisplay, dedicatedTotalBytes: total, dedicatedUsedBytes: used, dedicatedFreeBytes: free });
  }
  return { gpus, left };
}

/** The routes a backend could use, from driver files and the cards found. None of this runs a model. */
export function accelRoutes(input: { system32: string[]; gpus: GpuFact[]; env: NodeJS.ProcessEnv; vulkan: VulkanDevice[] | null; nvidiaDriver: string | null; windows: boolean }): AccelRoute[] {
  if (!input.windows) return [{ name: 'CPU', state: 'available', evidence: 'Every backend can run on the processor, slowly.', source: 'none' }];
  const has = (re: RegExp) => input.system32.filter(f => re.test(f));
  const nvidia = input.gpus.some(g => g.vendor === 'nvidia'), amd = input.gpus.some(g => g.vendor === 'amd' && g.integrated.value !== true);
  const routes: AccelRoute[] = [];
  const cuda = has(/^nvcuda\.dll$/i).length > 0;
  routes.push(cuda && nvidia ? { name: 'CUDA', state: 'available', evidence: `nvcuda.dll is in System32${input.nvidiaDriver ? ` and the NVIDIA driver is ${input.nvidiaDriver}` : ''}${input.env.CUDA_PATH ? '; a CUDA toolkit is installed (CUDA_PATH)' : ''}.`, source: 'system32' }
    : { name: 'CUDA', state: 'not-found', evidence: nvidia ? 'An NVIDIA card is present but nvcuda.dll is not in System32.' : 'No NVIDIA card was found.', source: 'system32' });
  const vk = has(/^vulkan-1\.dll$/i).length > 0, vkReal = input.vulkan?.filter(d => d.type === 'discrete' || d.type === 'integrated');
  routes.push(vk ? { name: 'Vulkan', state: 'available', evidence: `vulkan-1.dll is in System32${vkReal ? (vkReal.length ? `; vulkaninfo lists ${vkReal.map(d => `${d.name} (${d.type})`).join(', ')}` : '; vulkaninfo lists no graphics device') : ''}.`, source: vkReal ? 'vulkaninfo' : 'system32' }
    : { name: 'Vulkan', state: 'not-found', evidence: 'vulkan-1.dll is not in System32: no graphics driver installed the Vulkan loader.', source: 'system32' });
  const hip = has(/^amdhip64(_\d+)?\.dll$/i);
  routes.push(hip.length ? { name: 'HIP', state: 'available', evidence: `${hip.join(', ')} ${hip.length === 1 ? 'is' : 'are'} in System32 (AMD's driver runtime)${input.env.HIP_PATH ? '; the HIP SDK is installed (HIP_PATH)' : ''}${amd ? '' : ', but no AMD card was found'}. Whether a backend's HIP build runs on this card is only known by running it.`, source: 'system32' }
    : { name: 'HIP', state: 'not-found', evidence: amd ? 'An AMD card is present but no amdhip64 DLL is in System32.' : 'No AMD runtime (amdhip64) is in System32.', source: 'system32' });
  const dml = has(/^directml\.dll$/i).length > 0;
  routes.push({ name: 'DirectML', state: dml ? 'available' : 'not-found', evidence: dml ? 'directml.dll is in System32. None of the backends in the catalog uses it.' : 'directml.dll is not in System32.', source: 'system32' });
  routes.push({ name: 'CPU', state: 'available', evidence: 'Every backend can run on the processor, much more slowly than on a card.', source: 'none' });
  return routes;
}

// ------------------------------------------------------------------------------------------------------------ reading

const WINDOWS_GPU_SCRIPT_BASE = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  "$o = [ordered]@{ controllers = @(); classKeys = @(); dx = @(); usage = @(); display = [ordered]@{ source = 'none'; activeLuids = @(); error = $null } }",
  'try { $o.controllers = @(Get-CimInstance -ClassName Win32_VideoController -OperationTimeoutSec 8 | ForEach-Object { [ordered]@{ name = [string]$_.Name; pnp = [string]$_.PNPDeviceID; driver = [string]$_.DriverVersion; status = [string]$_.Status; adapterRam = $_.AdapterRAM } }) } catch {}',
  "try { $o.classKeys = @(Get-ChildItem -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' | Where-Object { $_.PSChildName -match '^\\d{4}$' } | ForEach-Object { $p = Get-ItemProperty -LiteralPath $_.PSPath; $m = $p.'HardwareInformation.qwMemorySize'; if ($m -is [byte[]]) { $m = [BitConverter]::ToUInt64(([byte[]]($m + (New-Object byte[] 8)))[0..7], 0) }; [ordered]@{ desc = [string]$p.DriverDesc; match = [string]$p.MatchingDeviceId; mem = $m } }) } catch {}",
  "try { $o.dx = @(Get-ChildItem -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\DirectX' | ForEach-Object { $p = Get-ItemProperty -LiteralPath $_.PSPath; if ($p.Description) { [ordered]@{ desc = [string]$p.Description; luid = $(if ($null -ne $p.AdapterLuid) { '{0:x16}' -f [int64]$p.AdapterLuid } else { $null }); dedicated = $p.DedicatedVideoMemory; shared = $p.SharedSystemMemory; ven = $p.VendorId; dev = $p.DeviceId } } }) } catch {}",
  'try { $o.usage = @(Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory -OperationTimeoutSec 8 | ForEach-Object { [ordered]@{ name = [string]$_.Name; dedicated = $_.DedicatedUsage; shared = $_.SharedUsage } }) } catch {}',
];

/** PowerShell read without compiling the C# QueryDisplayConfig helper (L6: used when cached display ownership is reused). */
export const WINDOWS_GPU_SCRIPT_NO_DISPLAY = [
  ...WINDOWS_GPU_SCRIPT_BASE,
  'ConvertTo-Json -InputObject $o -Depth 4 -Compress',
].join('\n');

/** One PowerShell run, read-only: CIM adapters, the display driver registry entries, the DirectX records, the GPU
 * memory counters, and Windows active display paths (QueryDisplayConfig, scripts/display-ownership.ps1), as JSON. No
 * administrator rights; each part that fails is left empty and never breaks the others. Guards Add-Type so the helper
 * compiles at most once per PowerShell process (L6). */
export const WINDOWS_GPU_SCRIPT = [
  ...WINDOWS_GPU_SCRIPT_BASE,
  `try {
  if (-not ([System.Management.Automation.PSTypeName]'AosDisplayConfig').Type) {
    Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AosDisplayConfig {
  [DllImport("user32.dll")] public static extern int GetDisplayConfigBufferSizes(uint flags, out uint numPaths, out uint numModes);
  [DllImport("user32.dll")] public static extern int QueryDisplayConfig(uint flags, ref uint numPaths, IntPtr paths, ref uint numModes, IntPtr modes, IntPtr topology);
  public static long[] ActiveSourceAdapters() {
    const uint QDC_ONLY_ACTIVE_PATHS = 2;
    for (int attempt = 0; attempt < 4; attempt++) {
      uint np, nm;
      int rc = GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, out np, out nm);
      if (rc != 0) throw new Exception("GetDisplayConfigBufferSizes returned " + rc);
      IntPtr paths = Marshal.AllocHGlobal((int)Math.Max(1, np) * 72), modes = Marshal.AllocHGlobal((int)Math.Max(1, nm) * 64);
      try {
        rc = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, ref np, paths, ref nm, modes, IntPtr.Zero);
        if (rc == 122) continue;
        if (rc != 0) throw new Exception("QueryDisplayConfig returned " + rc);
        long[] luids = new long[np];
        for (int i = 0; i < np; i++) {
          IntPtr p = new IntPtr(paths.ToInt64() + i * 72);
          uint low = (uint)Marshal.ReadInt32(p, 0); int high = Marshal.ReadInt32(p, 4);
          luids[i] = ((long)high << 32) | low;
        }
        return luids;
      } finally { Marshal.FreeHGlobal(paths); Marshal.FreeHGlobal(modes); }
    }
    throw new Exception("QueryDisplayConfig kept answering ERROR_INSUFFICIENT_BUFFER");
  }
}
'@
  }
  $active = [AosDisplayConfig]::ActiveSourceAdapters()
  $o.display = [ordered]@{ source = 'display-config'; activeLuids = @($active | ForEach-Object { '{0:x16}' -f $_ } | Sort-Object -Unique); error = $null }
} catch { $o.display = [ordered]@{ source = 'none'; activeLuids = @(); error = $_.Exception.Message } }`,
  'ConvertTo-Json -InputObject $o -Depth 4 -Compress',
].join('\n');

const sourceState = (r: CommandResult): SourceRun['state'] => (r.timedOut ? 'timed-out' : r.ok ? 'read' : 'failed');
const shortErr = (r: CommandResult) => (r.timedOut ? 'did not finish within its time limit' : (r.stderr || `exit code ${r.code}`).replace(/\s+/g, ' ').trim().slice(0, 200));

/** A tool by name: System32 first, then each PATH folder. Only a file check; nothing runs. */
export function findTool(name: string, deps: Pick<HardwareDeps, 'env' | 'exists'>): string | undefined {
  const sys = path.win32.join(deps.env.SystemRoot ?? deps.env.windir ?? 'C:\\Windows', 'System32', name);
  if (deps.exists(sys)) return sys;
  for (const dir of (deps.env.PATH ?? deps.env.Path ?? '').split(';').map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    const f = path.win32.join(dir, name);
    if (deps.exists(f)) return f;
  }
  return undefined;
}

/** Fingerprint of live GPU adapter LUIDs and CIM controllers used to detect driver resets or display/adapter changes (L7). */
function displayCacheFingerprint(win: WindowsGpuRead): { liveLuids: Set<string>; liveLuidsKey: string; adaptersKey: string } {
  const usageLuids = win.usage.map(u => u.luid);
  const dxLuids = win.dx.map(d => d.luid).filter((l): l is string => !!l && !/^0+$/.test(l));
  const liveLuids = new Set(usageLuids.length ? usageLuids : dxLuids);
  const liveLuidsKey = [...liveLuids].sort().join(',');
  const adaptersKey = win.controllers.map(c => `${c.name}|${c.pnp}|${c.driver}|${c.status}`).sort().join(';');
  return { liveLuids, liveLuidsKey, adaptersKey };
}

export interface CachedDisplayEntry {
  display: NonNullable<WindowsGpuRead['display']>;
  liveLuidsKey: string;
  adaptersKey: string;
}

/** Read the profile once. Each command runs in turn with its own time limit; whatever fails is unknown, not an error. */
export async function readHardware(partial: Partial<HardwareDeps> = {}, opts: { cachedDisplay?: CachedDisplayEntry; onDisplay?: (entry: CachedDisplayEntry) => void; onDisplayInvalidate?: () => void } = {}): Promise<HardwareProfile> {
  const deps = { ...defaults(), ...partial }, started = deps.now(), sources: SourceRun[] = [], notes: string[] = [];
  const memory = { totalBytes: { value: deps.totalmem(), source: 'node-os' as FactSource }, freeBytes: { value: deps.freemem(), source: 'node-os' as FactSource, note: 'Available physical memory.' } };
  sources.push({ name: 'System memory', state: 'read', detail: 'Node os.totalmem and os.freemem' });
  if (deps.platform !== 'win32') {
    sources.push({ name: 'Graphics cards', state: 'skipped', detail: 'The graphics reading is written for Windows.' });
    return { at: new Date(deps.now()).toISOString(), tookMs: deps.now() - started, platform: deps.platform, gpus: [], left: [], memory, routes: accelRoutes({ system32: [], gpus: [], env: deps.env, vulkan: null, nvidiaDriver: null, windows: false }), sources, notes: ['Graphics cards are read on Windows only.'] };
  }
  const system32Dir = path.win32.join(deps.env.SystemRoot ?? deps.env.windir ?? 'C:\\Windows', 'System32');
  // 1. CIM, the registry and the counters, in one PowerShell (L6: skip Add-Type compilation when cached display ownership is reused;
  // L7: drop cached display ownership and re-read immediately if the live LUID set or adapter list changed, e.g. after a driver reset)
  let win: WindowsGpuRead = { controllers: [], classKeys: [], dx: [], usage: [] };
  const ps = path.win32.join(system32Dir, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (deps.exists(ps)) {
    const runPs = (script: string) => deps.run(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], PS_TIMEOUT_MS);
    const r = await runPs(opts.cachedDisplay ? WINDOWS_GPU_SCRIPT_NO_DISPLAY : WINDOWS_GPU_SCRIPT);
    win = parseWindowsGpuJson(r.stdout);
    const fp = displayCacheFingerprint(win);
    if (opts.cachedDisplay) {
      const activeStillLive = opts.cachedDisplay.display.activeLuids.every(l => fp.liveLuids.has(l));
      const unchanged = fp.liveLuidsKey === opts.cachedDisplay.liveLuidsKey && fp.adaptersKey === opts.cachedDisplay.adaptersKey && activeStillLive;
      if (unchanged) {
        win = { ...win, display: opts.cachedDisplay.display };
      } else {
        opts.onDisplayInvalidate?.();
        const freshR = await runPs(WINDOWS_GPU_SCRIPT);
        const freshWin = parseWindowsGpuJson(freshR.stdout);
        win = { ...win, ...(freshWin.controllers.length ? { controllers: freshWin.controllers, classKeys: freshWin.classKeys, dx: freshWin.dx, usage: freshWin.usage } : {}), ...(freshWin.display ? { display: freshWin.display } : {}) };
        if (win.display && opts.onDisplay) {
          const freshFp = displayCacheFingerprint(win);
          opts.onDisplay({ display: win.display, liveLuidsKey: freshFp.liveLuidsKey, adaptersKey: freshFp.adaptersKey });
        }
      }
    } else if (win.display && opts.onDisplay) {
      opts.onDisplay({ display: win.display, liveLuidsKey: fp.liveLuidsKey, adaptersKey: fp.adaptersKey });
    }
    sources.push({ name: 'Win32_VideoController, the driver registry, DirectX records, GPU memory counters (PowerShell)', state: win.controllers.length ? 'read' : sourceState(r) === 'read' ? 'failed' : sourceState(r), detail: win.controllers.length ? `${win.controllers.length} adapter${win.controllers.length === 1 ? '' : 's'}, ${win.dx.length} DirectX record${win.dx.length === 1 ? '' : 's'}, ${win.usage.length} counter${win.usage.length === 1 ? '' : 's'}` : shortErr(r) || 'no adapters in its answer' });
  } else sources.push({ name: 'PowerShell', state: 'absent', detail: ps });
  // 2. nvidia-smi, when present
  let nvidia: NvidiaGpu[] | null = null;
  const smi = findTool('nvidia-smi.exe', deps);
  if (smi) {
    const r = await deps.run(smi, ['--query-gpu=index,memory.total,memory.used,memory.free,driver_version,name', '--format=csv,noheader,nounits'], TOOL_TIMEOUT_MS);
    nvidia = r.ok ? parseNvidiaSmi(r.stdout) : null;
    sources.push({ name: 'nvidia-smi', state: nvidia ? 'read' : sourceState(r), detail: nvidia ? `${nvidia.length} card${nvidia.length === 1 ? '' : 's'}` : shortErr(r) });
  } else sources.push({ name: 'nvidia-smi', state: 'absent', detail: 'Not in System32 or on PATH (no NVIDIA driver, or an older one).' });
  // 3. vulkaninfo, when present (it ships with some drivers and the Vulkan SDK)
  let vulkan: VulkanDevice[] | null = null;
  const vkTool = findTool('vulkaninfo.exe', deps) ?? (deps.env.VULKAN_SDK && deps.exists(path.win32.join(deps.env.VULKAN_SDK, 'Bin', 'vulkaninfo.exe')) ? path.win32.join(deps.env.VULKAN_SDK, 'Bin', 'vulkaninfo.exe') : undefined);
  if (vkTool) {
    const r = await deps.run(vkTool, ['--summary'], TOOL_TIMEOUT_MS);
    const parsed = parseVulkanSummary(r.stdout);
    vulkan = parsed.length ? parsed : null;
    sources.push({ name: 'vulkaninfo', state: vulkan ? 'read' : sourceState(r) === 'read' ? 'failed' : sourceState(r), detail: vulkan ? `${vulkan.length} device${vulkan.length === 1 ? '' : 's'}` : shortErr(r) || 'no devices in its answer' });
  } else sources.push({ name: 'vulkaninfo', state: 'absent', detail: 'Not installed; integrated graphics are told by name or memory instead.' });

  const { gpus, left } = mergeGpus(win, nvidia, vulkan);
  if (!win.controllers.length && nvidia?.length) {
    // CIM failed but nvidia-smi answered: its cards still count
    for (const n of nvidia) gpus.push({ id: `10de-x-${n.index}`, name: n.name, vendor: 'nvidia', vendorId: '10de', deviceId: null, driver: n.driver, integrated: { value: false, source: 'name' },
      drivesDisplay: unknownFact('Windows active display paths were not read.'),
      dedicatedTotalBytes: n.totalMib === null ? unknownFact('nvidia-smi did not say.') : { value: n.totalMib * MIB, source: 'nvidia-smi' },
      dedicatedUsedBytes: n.usedMib === null ? unknownFact('nvidia-smi did not say.') : { value: n.usedMib * MIB, source: 'nvidia-smi' },
      dedicatedFreeBytes: n.freeMib === null ? unknownFact('nvidia-smi did not say.') : { value: n.freeMib * MIB, source: 'nvidia-smi' } });
    notes.push('Windows did not list the adapters, so only what nvidia-smi reported is shown.');
  }
  if (!gpus.length) notes.push('No graphics card was found. Local models would run on the processor, slowly.');
  const routes = accelRoutes({ system32: deps.listDir(system32Dir).filter(f => /^(nvcuda|vulkan-1|amdhip64(_\d+)?|directml)\.dll$/i.test(f)), gpus, env: deps.env, vulkan, nvidiaDriver: nvidia?.[0]?.driver ?? null, windows: true });
  sources.push({ name: 'Driver files in System32', state: 'read' });
  return { at: new Date(deps.now()).toISOString(), tookMs: deps.now() - started, platform: deps.platform, gpus, left, memory, routes, sources, notes };
}

/** How long a successful display-ownership reading is cached across automatic refreshes (L6: avoids recompiling the C#
 * QueryDisplayConfig helper on every 1-minute hardware poll; explicit `read(true)` always re-reads display ownership). */
const DISPLAY_KEEP_MS = 5 * 60_000;

/** The profile, kept a minute; read again on demand. One reading at a time: a second caller joins the one under way. */
export class HardwareProfiler {
  private cached?: { at: number; profile: HardwareProfile };
  private cachedDisplay?: { at: number; entry: CachedDisplayEntry };
  private running?: Promise<HardwareProfile>;
  private readonly deps: Partial<HardwareDeps>;
  private readonly keepMs: number;
  constructor(deps: Partial<HardwareDeps> = {}, keepMs = HARDWARE_KEEP_MS) { this.deps = deps; this.keepMs = keepMs; }
  private now() { return (this.deps.now ?? Date.now)(); }
  latest(): HardwareProfile | null { return this.cached?.profile ?? null; }
  read(fresh = false): Promise<HardwareProfile> {
    if (this.running) return this.running;
    const now = this.now();
    const age = this.cached ? now - this.cached.at : Infinity;
    if (this.cached && (age < (fresh ? FRESH_FLOOR_MS : this.keepMs))) return Promise.resolve(this.cached.profile);
    const reuseDisplay = !fresh && this.cachedDisplay && (now - this.cachedDisplay.at) < DISPLAY_KEEP_MS ? this.cachedDisplay.entry : undefined;
    const run = readHardware(this.deps, {
      ...(reuseDisplay ? { cachedDisplay: reuseDisplay } : {}),
      onDisplay: (entry) => { if (entry.display.source === 'display-config' && entry.display.activeLuids.length > 0) this.cachedDisplay = { at: this.now(), entry }; },
      onDisplayInvalidate: () => { this.cachedDisplay = undefined; },
    }).then(profile => { this.cached = { at: this.now(), profile }; return profile; }).finally(() => { if (this.running === run) this.running = undefined; });
    this.running = run;
    return run;
  }
}
