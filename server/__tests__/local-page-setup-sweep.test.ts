import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testApp, call } from './helpers.js';
import { ModelLibrary, type DriveSpace } from '../local/models.js';
import { localCatalog, localHardware, oneClickDeps } from '../local/routes.js';
import { OneClick, type OneClickSteps } from '../local/oneclick.js';
import { ONECLICK_STEPS } from '../../shared/local-oneclick.js';
import { LAYOUT_UNREAD_WHY, besideProjector, launchChoice, type AssessmentView } from '../../shared/local-assessment-view.js';
import { repoFolderName } from '../../shared/local-hub.js';
import type { HardwareProfiler } from '../local/hardware.js';
import type { GpuFact, HardwareProfile } from '../../shared/local-hardware.js';

/**
 * The model page, its window table and Download and set up tell one story (MG1, W1, MG2; the reviews of 658e9c5f and
 * d39a9f57 found each by sweeping by hand). A bounded grid: two hardware readings (an RTX 4080 SUPER at 16 GiB with 14 free
 * and an R9700 at 32 GiB with 31 free, the card left to the app or each picked; and the 4080 alone driving the display, so
 * the estimator's reserve applies), three kinds of repository (its GGUF header read; no header but a config.json; header
 * and a vision projector, selected), file sizes at the band edges, f16 and q8_0, and every window the page offers. For each,
 * the page is opened as the owner against a stand-in Hugging Face on 127.0.0.1 this test starts and closes, and set-up is
 * pressed with exactly what the page hands over (launchChoice), with stand-in steps. Nothing reaches the network, no model
 * server starts, no token is real.
 */

const GIB = 1024 ** 3, MIB = 1024 ** 2;
const REV = 'd'.repeat(40);
const DRIVE: DriveSpace = { freeBytes: 2000 * GIB, totalBytes: 4000 * GIB };
const servers: http.Server[] = [], libraries: ModelLibrary[] = [], runs: OneClick[] = [];
afterEach(async () => {
  for (const r of runs.splice(0)) await r.shutdown();
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
});
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** The start of a GGUF file: 48 layers, 8 KV heads of 128, a 262,144-token limit (the reviewer's facts). */
function gguf(tensors = 435): Buffer {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  const kv: Array<[string, Buffer]> = [
    ['general.architecture', Buffer.concat([u32(8), str('llama')])], ['llama.block_count', Buffer.concat([u32(4), u32(48)])], ['llama.context_length', Buffer.concat([u32(4), u32(262144)])],
    ['llama.embedding_length', Buffer.concat([u32(4), u32(4096)])], ['llama.attention.head_count', Buffer.concat([u32(4), u32(32)])], ['llama.attention.head_count_kv', Buffer.concat([u32(4), u32(8)])],
  ];
  const parts: Buffer[] = [Buffer.from('GGUF'), u32(3), u64(tensors), u64(kv.length)];
  for (const [k, v] of kv) parts.push(str(k), v);
  return Buffer.concat([...parts, Buffer.alloc(4096, 7)]);
}
const HEAD = gguf();
const LOCAL_HEAD = gguf(0);
const CONFIG = Buffer.from(JSON.stringify({ architectures: ['LlamaForCausalLM'], model_type: 'llama', num_hidden_layers: 48, num_attention_heads: 32, num_key_value_heads: 8, hidden_size: 4096, head_dim: 128, max_position_embeddings: 262144 }));

type Kind = 'header' | 'config' | 'projector';
/** File sizes at the band edges: well inside both cards; at the 4080's last plain fit; in its W1 band; at the R9700's edge. */
const SIZES = [4, 12.5, 14, 29];
const repoOf = (kind: Kind, gib: number) => `sweep/${kind}-${String(gib).replace('.', 'p')}-GGUF`;
const FILE = 'Model-Q4_K_M.gguf', MMPROJ = 'mmproj-Model-F16.gguf';

async function standin(): Promise<string> {
  const listings = new Map<string, unknown>(), files = new Map<string, Buffer>();
  for (const kind of ['header', 'config', 'projector'] as Kind[]) for (const gib of SIZES) {
    const repo = repoOf(kind, gib), bytes = Math.round(gib * GIB);
    const siblings = [{ rfilename: FILE, size: bytes, lfs: { sha256: sha(HEAD), size: bytes } }, ...(kind === 'config' ? [{ rfilename: 'config.json', size: CONFIG.length }] : []), ...(kind === 'projector' ? [{ rfilename: MMPROJ, size: GIB, lfs: { sha256: 'e'.repeat(64), size: GIB } }] : [])];
    listings.set(`/api/models/${repo}`, { id: repo, sha: REV, gated: false, tags: ['gguf', 'license:mit'], pipeline_tag: 'text-generation', gguf: { total: Math.round(gib * 2e9), architecture: 'llama', context_length: 262144 }, siblings });
    // the header kinds serve their first megabyte; the config kind serves none (its file refused), only config.json
    if (kind !== 'config') files.set(`/storage/${repo}/${FILE}`, HEAD);
    else files.set(`/storage/${repo}/config.json`, CONFIG);
  }
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    const listing = listings.get(p);
    if (listing) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(listing));
    const m = /^\/(sweep\/[^/]+)\/resolve\/[0-9a-f]{40}\/(.+)$/.exec(p);
    if (m) return void res.writeHead(302, { location: `/storage/${m[1]}/${encodeURIComponent(m[2]!)}` }).end();
    const b = files.get(p);
    if (!b) return void res.writeHead(404).end();
    const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = r ? Number(r[1]) : 0, end = r && r[2] ? Math.min(Number(r[2]), b.length - 1) : b.length - 1, part = b.subarray(start, end + 1);
    res.writeHead(r ? 206 : 200, { 'content-length': part.length }).end(part);
  });
  servers.push(server);
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  return `http://127.0.0.1:${port}`;
}

const nv: GpuFact = { id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'gpu-counters' } };
const amd: GpuFact = { ...nv, id: 'amd-7551', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', deviceId: '7551', dedicatedTotalBytes: { value: 32 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 1 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 31 * GIB, source: 'gpu-counters' } };
const machine = (gpus: GpuFact[]): HardwareProfile => ({ at: new Date().toISOString(), tookMs: 1, platform: 'win32', gpus, left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 40 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] });
const READINGS: Array<{ name: string; hw: HardwareProfile; card?: string }> = [
  { name: 'two cards, auto', hw: machine([nv, amd]) },
  { name: 'two cards, 4080 picked', hw: machine([nv, amd]), card: nv.id },
  { name: 'two cards, R9700 picked', hw: machine([nv, amd]), card: amd.id },
  { name: '4080 driving the display', hw: machine([{ ...nv, drivesDisplay: { value: true, source: 'display-config' }, dedicatedTotalBytes: { value: 16376 * MIB, source: 'nvidia-smi' } }]) },
];

/** The need and the room (or free) the why states, in GiB: the room words and the older fallback alike. */
function needAndRoom(why: string): { need: number; room: number } | null {
  const a = /needs about ([\d.]+) GiB, more than the ([\d.]+) GiB your card has room for/.exec(why);
  if (a) return { need: Number(a[1]), room: Number(a[2]) };
  const b = /Needs about ([\d.]+) GiB; your card has ([\d.]+) GiB free/.exec(why);
  return b ? { need: Number(b[1]), room: Number(b[2]) } : null;
}
const RUNS = new Set(['verified-working', 'measured-same-card', 'likely-compatible']);
/** The changes the page makes itself: a shorter window it offers, or the projector set-up leaves out (and a split it names). */
const CHANGES_MADE = new Set(['a shorter window', 'without the vision projector', 'split across both cards']);

async function assessed(app: Parameters<typeof call>[0], target: string, options: Record<string, unknown>, owner: Record<string, string>) {
  const { status, json } = await call(app, 'POST', '/api/local/models/hub/assess', { target, options }, owner);
  if (status !== 200 || !json?.opened?.assessment) {
    throw new Error('Assessment for ' + target + ' ' + JSON.stringify(options) + ' returned HTTP ' + status + ': ' + JSON.stringify(json));
  }
  return json.opened as { sha: string; assessment: AssessmentView; choices: Array<{ here?: string }> };
}

describe('the page, its window table and set-up tell one story (a bounded sweep)', () => {
  it('preserves a safe transport code in the log and assessment failure, without exposing the fetch error', async () => {
    const h = testApp(), base = await standin();
    const lib = new ModelLibrary({ dataDir: h.config.dataDir, pause: h.ctx.pause, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: base });
    libraries.push(lib);
    h.ctx.localModels = lib;
    const hw = READINGS[0]!.hw;
    localHardware(h.ctx, { latest: () => hw, read: async () => hw } as unknown as HardwareProfiler);
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const network = vi.spyOn(globalThis, 'fetch');
    try {
      for (const [code, safe] of [['ECONNRESET', 'ECONNRESET'], ['ENOTFOUND', 'ENOTFOUND'], ['PRIVATE_VALUE', 'UNKNOWN']] as const) {
        const cause = Object.assign(new Error('PRIVATE_DETAIL'), { code });
        network.mockRejectedValue(code === 'ENOTFOUND' ? cause : new TypeError('PRIVATE_URL', { cause }));
        const message = await assessed(h.app, 'sweep/' + code + '-GGUF', {}, owner).then(() => 'unexpected success', (e: Error) => e.message);
        expect(message).toContain('returned HTTP 503');
        expect(message).toContain('Hugging Face could not be reached (no network, or the site is down). Nothing was read.');
        expect(message).toContain('Transport ' + safe);
        expect(message.split('returned HTTP')[1]).not.toContain('PRIVATE_');
        expect(log).toHaveBeenCalledWith('[local/hub] Hugging Face transport failure', safe);
        expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_');
      }
    } finally { network.mockRestore(); log.mockRestore(); }
  });

  it('every window offered starts there on that card; nothing is sent while waiting or blocked; no "runs" over a need that does not fit; no "Too large" where set-up alone starts', async () => {
    const base = await standin();
    const steps: OneClickSteps = { run: Object.fromEntries(ONECLICK_STEPS.map((id) => [id, async () => ({ detail: `${id} done.` })])) as OneClickSteps['run'], cancel: async () => undefined };
    const problems: string[] = [];
    let cases = 0, pressed = 0;
    const began = Date.now();
    for (const reading of READINGS) {
      const h = testApp();
      const lib = new ModelLibrary({ dataDir: h.config.dataDir, pause: h.ctx.pause, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: base });
      libraries.push(lib);
      h.ctx.localModels = lib;
      localHardware(h.ctx, { latest: () => reading.hw, read: async () => reading.hw } as unknown as HardwareProfiler);
      h.ctx.localOneClick = new OneClick({ dataDir: h.config.dataDir, steps, deps: () => ({ ...oneClickDeps(h.ctx), hardware: () => reading.hw, catalog: () => localCatalog(h.ctx).report(reading.hw), drive: async () => DRIVE }) });
      runs.push(h.ctx.localOneClick);
      const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
      const open = async (repo: string, options: Record<string, unknown>) => await assessed(h.app, repo, options, owner);
      for (const kind of ['header', 'config', 'projector'] as Kind[]) for (const gib of SIZES) for (const kv of ['f16', 'q8_0']) {
        const repo = repoOf(kind, gib);
        const sel = { ...(reading.card ? { card: reading.card } : {}), ...(kv !== 'f16' ? { kv } : {}), ...(kind === 'projector' ? { projector: true } : {}) };
        const first = await open(repo, sel);
        const windows = (first.assessment.selectors.window?.options ?? []).map((o) => o.value);
        for (const w of [undefined, ...windows]) {
          const label = `${reading.name} · ${kind} ${gib} GiB · ${kv} · ${w ?? 'default'}`;
          const opened = w === undefined ? first : await open(repo, { ...sel, window: w });
          const v = opened.assessment, l = v.launch;
          if (!v.how || !l) { problems.push(`${label}: no run said (${v.verdict})`); continue; }
          const sent = launchChoice({ repo, revision: opened.sha, choice: v.how.choice! }, v);
          cases++;
          // pressed where the answer is checked: a window offered (1), and "Too large" (where set-up alone must not start)
          const offered = l.window !== null && !l.blocked && !l.needsChoice;
          let run: { state?: string; window?: number; card?: { id: string }; code?: string } = {};
          if (offered || v.verdict === 'insufficient-resources') {
            run = (await call(h.app, 'POST', '/api/local/oneclick/start', sent, owner)).json;
            await h.ctx.localOneClick.settled();
            pressed++;
          }
          const started = run.state === 'running';
          // (1) a window the page offers is the window set-up starts at, on the page's card
          if (offered && !(started && run.window === l.window && run.card?.id === l.cardId)) problems.push(`${label}: offered ${l.window} on ${l.cardId}, set-up ${started ? `started at ${run.window} on ${run.card?.id}` : `refused (${run.code})`}`);
          // (2) nothing is sent while the page waits or blocks
          if ((l.blocked || l.needsChoice) && 'window' in sent) problems.push(`${label}: a window was sent while ${l.blocked ? 'blocked' : 'waiting'}`);
          const shown = v.ladder.find((r) => r.tokens === v.how!.window);
          const nr = needAndRoom(v.why);
          // (3) never "runs" where the page's own table or its stated need says it does not fit
          if (RUNS.has(v.verdict) && shown && !shown.fits && shown.known !== 'not known') problems.push(`${label}: "${v.says}" while the table says ${v.how.window} does not fit`);
          if ((RUNS.has(v.verdict) || (v.verdict === 'compatible-with-changes' && !CHANGES_MADE.has(v.detail ?? ''))) && nr && nr.need > nr.room) problems.push(`${label}: "${v.says}${v.detail ? `: ${v.detail}` : ''}" over "${v.why}"`);
          // ... and never "Too large" where set-up alone starts (blocked, the page hands no window: what set-up does is its own)
          if (v.verdict === 'insufficient-resources' && started) problems.push(`${label}: "Too large" while set-up started at ${run.window}`);
          // (4) "needs" never reads at or below "has room for" when the verdict is too large
          if (v.verdict === 'insufficient-resources' && nr && nr.need <= nr.room) problems.push(`${label}: too large over "${v.why}"`);
          // (5) Agent path (M3, ownerPage: false): plain fit starts at offered window; tight-only and blocked refuse (including explicit tight, not-fitting, or off-ladder windows)
          const agentChoice = { hub: { repo, revision: opened.sha, choice: v.how.choice! }, another: true, ...(l.cardId ? { card: l.cardId } : {}) };
          const launchTight = l.notes.some((n) => /tight, may spill/i.test(n));
          if (offered && !launchTight) {
            const aRun = await h.ctx.localOneClick.begin({ ...agentChoice, window: l.window! });
            await h.ctx.localOneClick.settled();
            if (!(aRun.state === 'running' && aRun.window === l.window && aRun.card?.id === l.cardId)) problems.push(`${label}: agent offered ${l.window} on ${l.cardId}, got ${aRun.window} on ${aRun.card?.id}`);
          } else if (l.needsChoice) {
            const tightW = v.ladder.find((r) => r.tight)?.tokens ?? l.window;
            for (const attempt of [agentChoice, ...(tightW ? [{ ...agentChoice, window: tightW }] : [])]) {
              let ok = false;
              try { await h.ctx.localOneClick.begin(attempt); await h.ctx.localOneClick.settled(); ok = true; } catch { /* refused as required */ }
              if (ok) problems.push(`${label}: agent started tight-only model (${'window' in attempt ? attempt.window : 'default'}) without ownerPage`);
            }
          } else if (offered && launchTight) {
            let ok = false;
            try { await h.ctx.localOneClick.begin({ ...agentChoice, window: l.window! }); await h.ctx.localOneClick.settled(); ok = true; } catch { /* refused as required */ }
            if (ok) problems.push(`${label}: agent started tight window (${l.window}) without ownerPage`);
          } else if (v.verdict === 'insufficient-resources') {
            for (const badW of [undefined, 4096, 12345]) {
              let ok = false;
              try { await h.ctx.localOneClick.begin({ ...agentChoice, ...(badW !== undefined ? { window: badW } : {}) }); await h.ctx.localOneClick.settled(); ok = true; } catch { /* refused as required */ }
              if (ok) problems.push(`${label}: agent started too-large model with window=${badW ?? 'default'}`);
            }
          } else if (l.blocked && w !== undefined) {
            for (const badW of [w, 12345]) {
              let ok = false;
              try { await h.ctx.localOneClick.begin({ ...agentChoice, window: badW }); await h.ctx.localOneClick.settled(); ok = true; } catch { /* refused as required */ }
              if (ok) problems.push(`${label}: agent started blocked window=${badW}`);
            }
          }
        }
      }
    }
    // N1: beside projectors large enough to step down (4 GiB + 4 GiB projector, 6 GiB + 2 GiB projector), both to download
    // and already in the library, checked with the sweep's own assertions (page offer == one-click start, plus librarySubject)
    const n1Hw = machine([nv, amd]);
    const n1Pairs: Array<{ repo: string; fileGiB: number; projGiB: number; here: boolean }> = [
      { repo: 'sweep/n1-dl-4-p4-GGUF', fileGiB: 4, projGiB: 4, here: false },
      { repo: 'sweep/n1-dl-6-p2-GGUF', fileGiB: 6, projGiB: 2, here: false },
      { repo: 'sweep/n1-lib-4-p4-GGUF', fileGiB: 4, projGiB: 4, here: true },
      { repo: 'sweep/n1-lib-6-p2-GGUF', fileGiB: 6, projGiB: 2, here: true },
    ];
    const n1Listings = new Map<string, unknown>();
    for (const pair of n1Pairs) {
      const bytes = Math.round(pair.fileGiB * GIB);
      n1Listings.set(`/api/models/${pair.repo}`, { id: pair.repo, sha: REV, gated: false, tags: ['gguf', 'license:mit'], pipeline_tag: 'text-generation', gguf: { total: Math.round(pair.fileGiB * 2e9), architecture: 'llama', context_length: 262144 }, siblings: [{ rfilename: FILE, size: bytes, lfs: { sha256: sha(HEAD), size: bytes } }] });
    }
    const n1Server = http.createServer((req, res) => {
      const p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
      const listing = n1Listings.get(p);
      if (listing) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(listing));
      const m = /^\/(sweep\/[^/]+)\/resolve\/[0-9a-f]{40}\/(.+)$/.exec(p);
      if (m) return void res.writeHead(302, { location: `/storage/${m[1]}/${encodeURIComponent(m[2]!)}` }).end();
      if (!p.startsWith('/storage/')) return void res.writeHead(404).end();
      const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = r ? Number(r[1]) : 0, end = r && r[2] ? Math.min(Number(r[2]), HEAD.length - 1) : HEAD.length - 1, part = HEAD.subarray(start, end + 1);
      res.writeHead(r ? 206 : 200, { 'content-length': part.length }).end(part);
    });
    servers.push(n1Server);
    const n1Port = await new Promise<number>((r) => n1Server.listen(0, '127.0.0.1', () => r((n1Server.address() as AddressInfo).port)));
    const n1H = testApp();
    const n1Root = path.join(n1H.config.paths!.home, 'Lattice Aspect', 'models');
    const sizeByPath = new Map<string, number>();
    for (const pair of n1Pairs) {
      const dir = path.join(n1Root, repoFolderName(pair.repo));
      fs.mkdirSync(dir, { recursive: true });
      const pPath = path.join(dir, MMPROJ);
      fs.writeFileSync(pPath, Buffer.alloc(4096));
      sizeByPath.set(pPath.toLowerCase(), Math.round(pair.projGiB * GIB));
      if (pair.here) {
        const mPath = path.join(dir, FILE);
        fs.writeFileSync(mPath, LOCAL_HEAD);
        sizeByPath.set(mPath.toLowerCase(), Math.round(pair.fileGiB * GIB));
      }
    }
    const n1Lib = new ModelLibrary({ dataDir: n1H.config.dataDir, pause: n1H.ctx.pause, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: `http://127.0.0.1:${n1Port}` });
    n1Lib.addFolder(n1Root);
    const origN1Report = n1Lib.report.bind(n1Lib);
    n1Lib.report = async (fresh?: boolean) => {
      const rep = await origN1Report(fresh);
      return { ...rep, models: rep.models.map((m) => ({ ...m, bytes: sizeByPath.get(m.path.toLowerCase()) ?? m.bytes })) };
    };
    libraries.push(n1Lib);
    n1H.ctx.localModels = n1Lib;
    localHardware(n1H.ctx, { latest: () => n1Hw, read: async () => n1Hw } as unknown as HardwareProfiler);
    n1H.ctx.localOneClick = new OneClick({ dataDir: n1H.config.dataDir, steps, deps: () => ({ ...oneClickDeps(n1H.ctx), hardware: () => n1Hw, catalog: () => localCatalog(n1H.ctx).report(n1Hw), drive: async () => DRIVE }) });
    runs.push(n1H.ctx.localOneClick);
    const n1Owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': n1H.ctx.orchestration.approvalToken };
    const n1LibReport = await n1Lib.report(true);
    for (const pair of n1Pairs) {
      const first = await assessed(n1H.app, pair.repo, { card: nv.id }, n1Owner);
      const windows = (first.assessment.selectors.window?.options ?? []).map((o) => o.value);
      for (const w of [undefined, ...windows]) {
        const label = `N1 ${pair.here ? 'library' : 'download'} ${pair.fileGiB} GiB + ${pair.projGiB} GiB proj · 4080 · ${w ?? 'default'}`;
        const opened = w === undefined ? first : await assessed(n1H.app, pair.repo, { card: nv.id, window: w }, n1Owner);
        const v = opened.assessment, l = v.launch;
        if (!v.how || !l) { problems.push(`${label}: no run said (${v.verdict})`); continue; }
        const sent = launchChoice({ repo: pair.repo, revision: opened.sha, choice: v.how.choice! }, v);
        cases++;
        const offered = l.window !== null && !l.blocked && !l.needsChoice;
        if (offered) {
          const run = (await call(n1H.app, 'POST', '/api/local/oneclick/start', sent, n1Owner)).json as { state?: string; window?: number; card?: { id: string }; code?: string; error?: string };
          await n1H.ctx.localOneClick.settled();
          pressed++;
          if (!(run.state === 'running' && run.window === l.window && run.card?.id === l.cardId)) problems.push(`${label}: offered ${l.window} on ${l.cardId}, set-up ${run.state === 'running' ? `started at ${run.window} on ${run.card?.id}` : `refused (${run.code}: ${run.error})`}`);
          // Agent path agrees too when plain-fitting
          const launchTight = l.notes.some((n) => /tight, may spill/i.test(n));
          if (!launchTight) {
            try {
              const aRun = await n1H.ctx.localOneClick.begin({ hub: { repo: pair.repo, revision: opened.sha, choice: v.how.choice! }, another: true, card: l.cardId!, window: l.window! });
              await n1H.ctx.localOneClick.settled();
              if (!(aRun.state === 'running' && aRun.window === l.window && aRun.card?.id === l.cardId)) problems.push(`${label}: agent offered ${l.window} on ${l.cardId}, got ${aRun.window} on ${aRun.card?.id}`);
            } catch (e) { problems.push(`${label}: agent refused offered ${l.window}: ${(e as Error).message}`); }
          }
        }
      }
      // For a file already in the library, one-click's librarySubject (`file:<id>`) must also count the beside projector and step down identically
      if (pair.here) {
        const libEntry = n1LibReport.models.find((m) => m.role === 'model' && m.path.toLowerCase().includes(repoFolderName(pair.repo).toLowerCase()));
        if (!libEntry) { problems.push(`N1 library ${pair.repo}: missing library entry`); continue; }
        const label = `N1 librarySubject ${pair.fileGiB} GiB + ${pair.projGiB} GiB proj · 4080`;
        cases++;
        const expectedWin = first.assessment.launch!.window!;
        const plan = (await n1H.ctx.localOneClick.report({ model: `file:${libEntry.id}`, card: nv.id, another: true })).plan;
        if (plan.model?.window !== expectedWin) problems.push(`${label}: page offered ${expectedWin}, librarySubject planned ${plan.model?.window}`);
        const run = (await call(n1H.app, 'POST', '/api/local/oneclick/start', { model: `file:${libEntry.id}`, card: nv.id, window: expectedWin, another: true }, n1Owner)).json as { state?: string; window?: number; card?: { id: string }; code?: string; error?: string };
        await n1H.ctx.localOneClick.settled();
        pressed++;
        if (!(run.state === 'running' && run.window === expectedWin && run.card?.id === nv.id)) problems.push(`${label}: offered ${expectedWin} on ${nv.id}, set-up ${run.state === 'running' ? `started at ${run.window}` : `refused (${run.code}: ${run.error})`}`);
      }
    }
    console.log(`sweep: ${cases} cases, ${pressed} pressed, ${((Date.now() - began) / 1000).toFixed(1)} s, ${problems.length} problems${problems.length ? `:\n${problems.join('\n')}` : ''}`);
    expect(problems.slice(0, 20)).toEqual([]);
    expect(cases).toBeGreaterThan(300);
  }, 120_000);

  it('MG2: a 4 GiB model whose first megabyte was refused but whose config.json was read, on the picked 4080: fit not known yet, no window handed over, set-up picks its own', async () => {
    const base = await standin();
    const steps: OneClickSteps = { run: Object.fromEntries(ONECLICK_STEPS.map((id) => [id, async () => ({ detail: `${id} done.` })])) as OneClickSteps['run'], cancel: async () => undefined };
    const hw = machine([nv, amd]);
    const h = testApp();
    const lib = new ModelLibrary({ dataDir: h.config.dataDir, pause: h.ctx.pause, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: base });
    libraries.push(lib);
    h.ctx.localModels = lib;
    localHardware(h.ctx, { latest: () => hw, read: async () => hw } as unknown as HardwareProfiler);
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const repo = repoOf('config', 4);
    const seen: string[] = [];
    for (const window of [262144, 131072, 65536, undefined]) {
      h.ctx.localOneClick = new OneClick({ dataDir: h.config.dataDir, steps, deps: () => ({ ...oneClickDeps(h.ctx), hardware: () => hw, catalog: () => localCatalog(h.ctx).report(hw), drive: async () => DRIVE }) });
      runs.push(h.ctx.localOneClick);
      const opened = await assessed(h.app, repo, { card: nv.id, ...(window ? { window } : {}) }, owner);
      const v = opened.assessment;
      expect([v.verdict, v.says, v.why]).toEqual(['unknown-missing-evidence', 'Can\'t tell yet', LAYOUT_UNREAD_WHY]);
      expect(v.how?.says).toMatch(/\(whether it fits is not known\)/);
      expect(v.launch).toMatchObject({ window: null, cardId: nv.id });
      expect([v.launch?.blocked, v.launch?.needsChoice]).toEqual([undefined, undefined]);
      expect(v.launch?.says).toBe(`Download and set up runs Q4_K_M on your RTX 4080 SUPER and picks the window itself${window ? ', not the one chosen here' : ''}, by its own rules, since no window can be judged here.`);
      const sent = launchChoice({ repo, revision: opened.sha, choice: v.how!.choice! }, v);
      expect(sent).not.toHaveProperty('window');
      const run = (await call(h.app, 'POST', '/api/local/oneclick/start', sent, owner)).json as { state?: string; window?: number; card?: { id: string } };
      await h.ctx.localOneClick.settled();
      // one-click chooses by its own ladder and rules, on the card the page names
      expect([run.state, run.card?.id]).toEqual(['running', nv.id]);
      seen.push(`${window ?? 'default'}: ${v.says} · set-up started at ${run.window}`);
    }
    console.log(`MG2 4 GiB on the picked 4080:\n${seen.join('\n')}`);
  }, 60_000);

  it('widened sweep: beside projector (root and quant subfolder), file already in library, and catalog-model file all tell one story', async () => {
    // 1. Subfolder projector matching (besideProjector matches serverDraft's dirOf(model.path) for quant subfolders)
    const subChoice = { id: 'Q4_K_M/Model-Q4_K_M.gguf', label: 'Q4_K_M', folder: 'Q4_K_M', files: [{ path: 'Q4_K_M/Model-Q4_K_M.gguf', bytes: 4 * GIB, sha256: sha(HEAD) }], parts: null, totalBytes: 4 * GIB, offered: true, window: 65536, how: 'estimate', short: false, weightsFit: true, says: '', basedOn: '' };
    const subRepo = 'sweep/sub-4-GGUF';
    const rootProj = { path: `D:\\Models\\${repoFolderName(subRepo)}\\mmproj-root.gguf`, role: 'projector', bytes: GIB };
    const subProj = { path: `D:\\Models\\${repoFolderName(subRepo)}\\Q4_K_M\\mmproj-sub.gguf`, role: 'projector', bytes: 2 * GIB };
    expect(besideProjector(subChoice, subRepo, { folder: 'D:\\Models', models: [rootProj] })).toBe(0);
    expect(besideProjector(subChoice, subRepo, { folder: 'D:\\Models', models: [subProj] })).toBe(2 * GIB);
    expect(besideProjector(subChoice, subRepo, { folder: 'D:\\Models', models: [rootProj, subProj] })).toBe(2 * GIB);

    // 2. Live stand-in with: (a) subfolder quant + projector already beside it on disk, (b) file already in library (choice.here),
    //    and (c) a shipped catalog-model file (Qwen3.5-4B-Q4_K_M.gguf, planned through catalogSubject).
    const listings = new Map<string, unknown>(), files = new Map<string, Buffer>();
    const repoSub = 'sweep/sub-proj-GGUF', subPath = 'Q4_K_M/Model-Q4_K_M.gguf';
    listings.set(`/api/models/${repoSub}`, { id: repoSub, sha: REV, gated: false, tags: ['gguf', 'license:mit'], pipeline_tag: 'text-generation', gguf: { total: 8e9, architecture: 'llama', context_length: 262144 }, siblings: [{ rfilename: subPath, size: 11 * GIB, lfs: { sha256: sha(HEAD), size: 11 * GIB } }] });
    files.set(`/storage/${repoSub}/${subPath}`, HEAD);
    const repoHere = 'sweep/already-here-GGUF';
    listings.set(`/api/models/${repoHere}`, { id: repoHere, sha: REV, gated: false, tags: ['gguf', 'license:mit'], pipeline_tag: 'text-generation', gguf: { total: 8e9, architecture: 'llama', context_length: 262144 }, siblings: [{ rfilename: FILE, size: HEAD.length, lfs: { sha256: sha(HEAD), size: HEAD.length } }] });
    files.set(`/storage/${repoHere}/${FILE}`, HEAD);
    // Catalog model (Qwen3.5 4B from shipped catalog)
    const hCat = testApp();
    const catModel = localCatalog(hCat.ctx).read().catalog.models.find((m) => m.id === 'qwen35-4b-q4km')!;
    const catMain = catModel.files.find((f) => f.role === 'model')!;
    const catRepo = catModel.source.repo;
    listings.set(`/api/models/${catRepo}`, { id: catRepo, sha: catModel.source.revision, gated: false, tags: ['gguf', 'license:apache-2.0'], pipeline_tag: 'text-generation', gguf: { total: 4e9, architecture: 'qwen35', context_length: 262144 }, siblings: [{ rfilename: catMain.path, size: catMain.bytes, lfs: { sha256: catMain.sha256, size: catMain.bytes } }] });
    files.set(`/storage/${catRepo}/${catMain.path}`, HEAD);

    const server = http.createServer((req, res) => {
      const p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
      const listing = listings.get(p);
      if (listing) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(listing));
      const m = /^\/([^/]+\/[^/]+)\/resolve\/[0-9a-f]{40}\/(.+)$/.exec(p);
      if (m) return void res.writeHead(302, { location: `/storage/${m[1]}/${encodeURIComponent(m[2]!)}` }).end();
      const b = files.get(p);
      if (!b) return void res.writeHead(404).end();
      const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = r ? Number(r[1]) : 0, end = r && r[2] ? Math.min(Number(r[2]), b.length - 1) : b.length - 1, part = b.subarray(start, end + 1);
      res.writeHead(r ? 206 : 200, { 'content-length': part.length }).end(part);
    });
    servers.push(server);
    const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
    const base = `http://127.0.0.1:${port}`;

    const hw = machine([nv, amd]);
    const h = testApp();
    const modelsRoot = path.join(h.config.paths!.home, 'Lattice Aspect', 'models');
    // Put a 2 GiB-sized projector record (sparse file on disk is tiny; use real file matching library scan) inside the quant's subfolder
    const subDir = path.join(modelsRoot, repoFolderName(repoSub), 'Q4_K_M');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, MMPROJ), Buffer.alloc(4096));
    // Put the "already here" model file in the library so choice.here is populated
    const hereDir = path.join(modelsRoot, repoFolderName(repoHere));
    fs.mkdirSync(hereDir, { recursive: true });
    fs.writeFileSync(path.join(hereDir, FILE), HEAD);

    const lib = new ModelLibrary({ dataDir: h.config.dataDir, pause: h.ctx.pause, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: base });
    lib.addFolder(modelsRoot);
    libraries.push(lib);
    h.ctx.localModels = lib;
    localHardware(h.ctx, { latest: () => hw, read: async () => hw } as unknown as HardwareProfiler);
    const steps: OneClickSteps = { run: Object.fromEntries(ONECLICK_STEPS.map((id) => [id, async () => ({ detail: `${id} done.` })])) as OneClickSteps['run'], cancel: async () => undefined };
    h.ctx.localOneClick = new OneClick({ dataDir: h.config.dataDir, steps, deps: () => ({ ...oneClickDeps(h.ctx), hardware: () => hw, catalog: () => localCatalog(h.ctx).report(hw), drive: async () => DRIVE }) });
    runs.push(h.ctx.localOneClick);
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };

    // (a) Subfolder quant with projector already beside it -> page notes the beside projector and set-up starts at the offered window
    const openSub = await assessed(h.app, repoSub, { card: nv.id }, owner);
    expect(openSub.assessment.launch?.notes.some((n) => /vision projector already beside the model/.test(n))).toBe(true);
    const subSent = launchChoice({ repo: repoSub, revision: openSub.sha, choice: openSub.assessment.how!.choice! }, openSub.assessment);
    const subRun = (await call(h.app, 'POST', '/api/local/oneclick/start', subSent, owner)).json as { state: string; window: number; card?: { id: string } };
    await h.ctx.localOneClick.settled();
    expect([subRun.state, subRun.window, subRun.card?.id]).toEqual(['running', openSub.assessment.launch!.window, nv.id]);

    // (b) File already in library (choice.here) -> page and set-up agree
    const openHere = await assessed(h.app, repoHere, { card: nv.id }, owner);
    expect(openHere.choices[0]?.here).toBeTruthy();
    const hereSent = launchChoice({ repo: repoHere, revision: openHere.sha, choice: openHere.assessment.how!.choice! }, openHere.assessment);
    const hereRun = (await call(h.app, 'POST', '/api/local/oneclick/start', hereSent, owner)).json as { state: string; window: number; card?: { id: string } };
    await h.ctx.localOneClick.settled();
    expect([hereRun.state, hereRun.window, hereRun.card?.id]).toEqual(['running', openHere.assessment.launch!.window, nv.id]);

    // (c) Catalog-model file (Qwen3.5 4B) -> page and catalogSubject one-click agree on window and card
    const openCat = await assessed(h.app, catRepo, { card: nv.id }, owner);
    expect(openCat.assessment.launch?.window).toBeGreaterThanOrEqual(32768);
    const catSent = launchChoice({ repo: catRepo, revision: openCat.sha, choice: openCat.assessment.how!.choice! }, openCat.assessment);
    const catRun = (await call(h.app, 'POST', '/api/local/oneclick/start', catSent, owner)).json as { state: string; window: number; card?: { id: string } };
    await h.ctx.localOneClick.settled();
    expect([catRun.state, catRun.window, catRun.card?.id]).toEqual(['running', openCat.assessment.launch!.window, nv.id]);
  }, 60_000);
});
