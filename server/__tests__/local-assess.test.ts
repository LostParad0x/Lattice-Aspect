import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testApp, call, NO_PAGE_KEY, waitFor } from './helpers.js';
import { ModelLibrary, type DriveSpace } from '../local/models.js';
import { LaunchProfiles } from '../local/profiles.js';
import { HEADER_CUT_WORDS, hubCompare, hubOpened, localCatalog, localHardware, oneClickDeps, watchVerifiedStarts } from '../local/routes.js';
import { OneClick, type OneClickSteps } from '../local/oneclick.js';
import { ONECLICK_STEPS } from '../../shared/local-oneclick.js';
import { NOT_FOUND_WHY, TERMS_NOT_ACCEPTED_WHY, launchChoice, rankCompared, spokenAnswer, spokenCompareAnswer, type AssessmentView, type CompareItemView } from '../../shared/local-assessment-view.js';
import { elsewhereOnly, localAssessor } from '../local/assess.js';
import { HfRevisionCache } from '../local/hf-cache.js';
import { OnDemandAssessmentService } from '../local/hf-on-demand.js';
import { LocalIntelligenceStore } from '../local/intelligence.js';
import { localModelToolsFor } from '../local/agent-tools.js';
import { LOCAL_ACTIONS } from '../voice/local-actions.js';
import type { HardwareProfiler } from '../local/hardware.js';
import type { GpuFact, HardwareProfile } from '../../shared/local-hardware.js';
import type { BenchmarkRecord } from '../../shared/local-intelligence.js';
import type { ManagedSession } from '../../shared/unified.js';

/**
 * "Can it run here?" (Model Intelligence slice 1, 2026-11-24): the open and assess routes, the agents' local_models_open and
 * the voice's, against a stand-in Hugging Face on 127.0.0.1 that this test starts and closes (recorded answers in its shape).
 * Nothing reaches the network, no token is real, no model server starts; every file is under the test's own folders.
 */

const GIB = 1024 ** 3;
const REPO = 'someone/Tiny-8B-GGUF', GATED = 'meta/Locked-GGUF', REV = 'c'.repeat(40);
const servers: http.Server[] = [], libraries: ModelLibrary[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
});
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function gguf(fill: number, seed: number): Buffer {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  const kv: Array<[string, Buffer]> = [
    ['general.architecture', Buffer.concat([u32(8), str('llama')])], ['llama.block_count', Buffer.concat([u32(4), u32(32)])], ['llama.context_length', Buffer.concat([u32(4), u32(131072)])],
    ['llama.embedding_length', Buffer.concat([u32(4), u32(4096)])], ['llama.attention.head_count', Buffer.concat([u32(4), u32(32)])], ['llama.attention.head_count_kv', Buffer.concat([u32(4), u32(8)])],
    ['tokenizer.ggml.tokens', Buffer.concat([u32(9), u32(8), u64(500_000)])],
  ];
  const parts: Buffer[] = [Buffer.from('GGUF'), u32(3), u64(291), u64(kv.length)];
  for (const [k, v] of kv) parts.push(str(k), v);
  return Buffer.concat([...parts, Buffer.from(Array.from({ length: fill }, (_, i) => (i * seed + seed) & 0xff))]);
}
const Q4 = gguf(40_000, 3), Q8 = gguf(70_000, 5);
const FILES: Record<string, Buffer> = { 'Tiny-8B-Q4_K_M.gguf': Q4, 'Tiny-8B-Q8_0.gguf': Q8 };
const LISTING = { id: REPO, sha: REV, gated: false, tags: ['gguf', 'license:mit'], pipeline_tag: 'text-generation', gguf: { total: 8_030_261_248, architecture: 'llama', context_length: 131072 },
  siblings: [{ rfilename: 'README.md', size: 10 }, ...Object.entries(FILES).map(([p, b]) => ({ rfilename: p, size: b.length, lfs: { sha256: sha(b), size: b.length } }))] };
// a gated repository Hugging Face lists to anyone (its files need its terms and a sign-in), and a private one it lists only
// with a sign-in (401 without, as for a repository that does not exist)
const PRIV = 'someone/Private-8B-GGUF';
const HUGE = 'someone/Huge-70B-GGUF';
const LOCKED = { ...LISTING, id: GATED, gated: 'manual' };
const PRIVATE = { ...LISTING, id: PRIV };
const HUGE_LISTING = { ...LISTING, id: HUGE, siblings: [{ rfilename: 'Huge-70B-Q4_K_M.gguf', size: 32 * GIB, lfs: { sha256: sha(Q4), size: 32 * GIB } }] };

interface Seen { path: string; auth?: string }
async function standin(): Promise<{ base: string; seen: Seen[]; hang: { on: boolean; header?: boolean; refuseGated?: boolean; bodyStall?: boolean } }> {
  const seen: Seen[] = [], hang: { on: boolean; header?: boolean; refuseGated?: boolean; bodyStall?: boolean } = { on: false };
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    seen.push({ path: p, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}) });
    if (hang.on) return; // never answers: the deadline ends the wait
    // header: the file list answers, the first megabyte never does (a slow file host)
    if (hang.header && (p.includes('/resolve/') || p.startsWith('/storage/'))) return;
    const json = (b: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(b));
    if (p === `/api/models/${REPO}`) return void json(LISTING);
    if (p === `/api/models/${GATED}`) return void json(LOCKED);
    if (p === `/api/models/${HUGE}`) return void json(HUGE_LISTING);
    if (p === `/api/models/${PRIV}`) return void (req.headers.authorization ? json(PRIVATE) : res.writeHead(401).end());
    for (const repo of [REPO, GATED, PRIV, HUGE]) {
      const resolve = `/${repo}/resolve/${REV}/`;
      if (!p.startsWith(resolve)) continue;
      if ((repo === GATED || repo === PRIV) && !req.headers.authorization) return void res.writeHead(401).end();
      // refuseGated: his token is good, but his account has not accepted the gated model's terms (403)
      if (repo === GATED && hang.refuseGated) return void res.writeHead(403).end();
      return void res.writeHead(302, { location: `/storage/${encodeURIComponent(p.slice(resolve.length))}` }).end();
    }
    const b = p.startsWith('/storage/') ? (FILES[p.slice('/storage/'.length)] ?? (p === '/storage/Huge-70B-Q4_K_M.gguf' ? Q4 : undefined)) : undefined;
    if (!b) return void res.writeHead(404).end();
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = m ? Number(m[1]) : 0, end = m && m[2] ? Math.min(Number(m[2]), b.length - 1) : b.length - 1, part = b.subarray(start, end + 1);
    // bodyStall: the headers and the first bytes arrive, then the body stalls (review R1)
    if (hang.bodyStall) return void res.writeHead(m ? 206 : 200, { 'content-length': part.length }).write(part.subarray(0, 64));
    res.writeHead(m ? 206 : 200, { 'content-length': part.length }).end(part);
  });
  servers.push(server);
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  return { base: `http://127.0.0.1:${port}`, seen, hang };
}
const DRIVE: DriveSpace = { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };
const gpu: GpuFact = { id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'gpu-counters' } };
const NV16: HardwareProfile = { at: new Date().toISOString(), tookMs: 1, platform: 'win32', gpus: [gpu], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] };

/** A test app with the stand-in as its Hugging Face, a token saved (it must never be sent by an agent or the voice), the 16 GiB card. */
async function setup(o: { modulesOff?: string[]; deadlineMs?: number; hw?: HardwareProfile } = {}) {
  const s = await standin();
  const h = testApp(o.modulesOff ? { modulesOff: o.modulesOff as never } : {});
  const hubAuth = { readyHasToken: async () => true, authorizationFor: async () => 'Bearer test-only-not-a-token' } as never;
  const lib = new ModelLibrary({ dataDir: h.config.dataDir, pause: h.ctx.pause, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: s.base, hubAuth });
  libraries.push(lib);
  h.ctx.localModels = lib;
  // the token's own routes, stood in: they never hold or send a real token here
  h.ctx.localHubAuth = { clear: async () => ({ ok: true }), save: async () => ({ ok: true }) } as never;
  const hw = o.hw ?? NV16;
  localHardware(h.ctx, { latest: () => hw, read: async () => hw } as unknown as HardwareProfiler);
  if (o.deadlineMs) {
    const cache = new HfRevisionCache({ dataDir: h.config.dataDir }), intelligence = new LocalIntelligenceStore({ dataDir: h.config.dataDir });
    localAssessor(h.ctx, { replace: { cache, intelligence, service: new OnDemandAssessmentService({ cache, intelligence, defaultDeadlineMs: o.deadlineMs }) } });
  }
  const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
  return { s, h, lib, owner };
}
const listings = (seen: Seen[], repo = REPO) => seen.filter((x) => x.path === `/api/models/${repo}`).length;

describe('the routes', () => {
  it('open and assess hold the page key, the approval token and the Origin; at most 4 KiB; off with the module', async () => {
    const { s, h, owner } = await setup();
    for (const headers of [{ ...owner, ...NO_PAGE_KEY }, { origin: 'http://127.0.0.1:4871' }, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }]) {
      expect((await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/models/hub/assess', { target: REPO }, headers)).status).toBe(403);
    }
    const big = await call(h.app, 'POST', '/api/local/models/hub/assess', { target: REPO, pad: 'x'.repeat(5000) }, owner);
    expect([big.status, big.json.code]).toEqual([413, 'TOO_LARGE']);
    expect((await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO, pad: 'x'.repeat(5000) }, owner)).status).toBe(413);
    // a body that is not { target, options?, refresh? }, and options that are not the selectors
    expect((await call(h.app, 'POST', '/api/local/models/hub/assess', { target: REPO, other: 1 }, owner)).json.code).toBe('BAD_REQUEST');
    expect((await call(h.app, 'POST', '/api/local/models/hub/assess', { target: REPO, options: { kv: 'q2' } }, owner)).json.code).toBe('BAD_REQUEST');
    expect((await call(h.app, 'POST', '/api/local/models/hub/open', { repo: 'https://example.com/a/b' }, owner)).json.code).toBe('BAD_REQUEST');
    expect(s.seen).toHaveLength(0);
    const off = await setup({ modulesOff: ['local-models'] });
    const offAnswer = await call(off.h.app, 'POST', '/api/local/models/hub/assess', { target: REPO }, off.owner);
    expect([offAnswer.status, offAnswer.json.code]).toEqual([404, 'MODULE_OFF']);
    expect(off.s.seen).toHaveLength(0);
  });

  it('a link opens the model with the three answers; the file list is read once; a selector asks the saved copy, sending nothing', async () => {
    const { s, h, owner } = await setup();
    const opened = await call(h.app, 'POST', '/api/local/models/hub/open', { repo: `https://huggingface.co/${REPO}/blob/main/Tiny-8B-Q4_K_M.gguf` }, owner);
    expect(opened.status).toBe(200);
    const a = opened.json.assessment;
    // the link's file is the one judged; the window the ladder's largest that fits (128 KiB a token: 65,536 on 14 GiB free)
    expect(a).toMatchObject({ repo: REPO, verdict: 'likely-compatible', says: 'Should run here (estimate)', style: 'dashed', how: { label: 'Q4_K_M', window: 65536, card: 'NVIDIA GeForce RTX 4080 SUPER', engine: 'llama.cpp' }, howWell: { kind: 'not-measured' }, fresh: { status: 'live', commit: REV } });
    expect(a.sources.find((x: { kind: string }) => x.kind === 'estimate').lines.at(-1)).toBe('Worked out from the repository\'s files, not run. Your PC will differ.');
    expect(listings(s.seen)).toBe(1);
    expect(s.seen.filter((x) => x.path.startsWith(`/${REPO}/resolve/`))).toHaveLength(1);
    // a selector: asked again from the saved copy; nothing new reaches the stand-in
    const before = s.seen.length;
    const q8 = await call(h.app, 'POST', '/api/local/models/hub/assess', { target: REPO, options: { kv: 'q8_0', choice: '/Tiny-8B-Q8_0' } }, owner);
    expect(q8.json.assessment).toMatchObject({ how: { label: 'Q8_0' }, fresh: { status: 'saved', commit: REV }, changed: true, selectors: { kv: { value: 'q8_0' } } });
    expect(q8.json.assessment.how.window).toBeGreaterThan(65536);
    // the link as pasted keeps its file through a selector's change (L5)
    const link = await call(h.app, 'POST', '/api/local/models/hub/assess', { target: `https://huggingface.co/${REPO}/blob/main/Tiny-8B-Q4_K_M.gguf`, options: { kv: 'q8_0' } }, owner);
    expect(link.json.assessment.how.label).toBe('Q4_K_M');
    expect(q8.json.opened.choices.map((c: { label: string }) => c.label)).toEqual(['Q4_K_M', 'Q8_0']);
    expect(s.seen.length).toBe(before);
    // refresh: read again, the file list once more
    const again = await call(h.app, 'POST', '/api/local/models/hub/assess', { target: REPO, refresh: true }, owner);
    expect(again.json.assessment.fresh.status).toBe('live');
    expect(listings(s.seen)).toBe(2);
    // only the repository's name went out: no hardware fact, no sign-in on a public repository
    expect(s.seen.every((x) => x.path.startsWith(`/api/models/${REPO}`) || x.path.startsWith(`/${REPO}/resolve/`) || x.path.startsWith('/storage/'))).toBe(true);
    expect(s.seen.some((x) => x.auth)).toBe(false);
  });

  it('while paused nothing is sent: without a saved copy it is refused; with one it answers, saying so', async () => {
    const { s, h, owner } = await setup();
    await h.ctx.pause.setLevel('hold', 'test');
    try {
      const refused = await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, owner);
      expect([refused.status, refused.json.code]).toEqual([409, 'PAUSED']);
      expect(refused.json.error).toMatch(/Nothing was sent to Hugging Face, and someone\/Tiny-8B-GGUF has no saved copy on this PC yet\.$/);
      expect(s.seen).toHaveLength(0);
    } finally { await h.ctx.pause.setLevel('off', 'test'); }
    await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, owner);
    const seen = s.seen.length;
    await h.ctx.pause.setLevel('hold', 'test');
    try {
      for (const [route, body] of [['/api/local/models/hub/open', { repo: REPO }], ['/api/local/models/hub/assess', { target: REPO, refresh: true }]] as const) {
        const r = await call(h.app, 'POST', route, body, owner);
        const view = r.json.assessment;
        expect(view.fresh).toMatchObject({ status: 'paused', commit: REV, says: expect.stringMatching(/^Lattice Aspect is paused, so nothing was sent to Hugging Face: this is the copy read on \d{4}-\d{2}-\d{2} at commit ccccccc\.$/) });
      }
      // an agent and the voice are answered from it too, and nothing is sent
      expect((await hubOpened(h.ctx, REPO)).assessment.fresh.status).toBe('paused');
    } finally { await h.ctx.pause.setLevel('off', 'test'); }
    expect(s.seen.length).toBe(seen);
  });

  it('past the deadline: the saved copy with its date and commit; without one, the reason to try again', async () => {
    const { s, h, owner } = await setup({ deadlineMs: 2_000 });
    await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, owner);
    s.hang.on = true;
    const late = await call(h.app, 'POST', '/api/local/models/hub/assess', { target: REPO, refresh: true }, owner);
    expect(late.json.assessment.fresh).toMatchObject({ status: 'offline', commit: REV, says: expect.stringMatching(/^Couldn't reach Hugging Face \(Hugging Face did not answer within 2 seconds\); showing what was read on \d{4}-\d{2}-\d{2} at commit ccccccc\.$/) });
    const none = await call(h.app, 'POST', '/api/local/models/hub/open', { repo: 'someone/Other-GGUF' }, owner);
    expect([none.status, none.json.code, none.json.error]).toEqual([503, 'UNAVAILABLE', 'Hugging Face did not answer within 2 seconds. Nothing was kept from this try.']);
  }, 20_000);
});

describe('the service\'s rules', () => {
  const service = () => { const h = testApp(); const cache = new HfRevisionCache({ dataDir: h.config.dataDir }), intelligence = new LocalIntelligenceStore({ dataDir: h.config.dataDir }); return new OnDemandAssessmentService({ cache, intelligence }); };

  it('each open has 15 seconds in all, then ends at once whatever its reads are doing (fake timers)', async () => {
    vi.useFakeTimers();
    const svc = service();
    let aborted = false;
    const p = svc.run((signal) => new Promise((_r) => { signal.addEventListener('abort', () => { aborted = true; }); }));
    const settled = p.then(() => 'answered', (e: Error & { code?: string }) => `${e.code}: ${e.message}`);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await settled).toBe('UNAVAILABLE: Hugging Face did not answer within 15 seconds. Nothing was kept from this try.');
    expect(aborted).toBe(true);
    expect(svc.activeInspections()).toBe(0);
  });

  it('at most three run at once; a fourth waits for a slot, within its own deadline', async () => {
    const svc = service();
    const gates: Array<() => void> = [];
    let running = 0, most = 0;
    // the owner's page's opens use all three (an agent's leave one for the owner's, below)
    const job = () => svc.run(() => new Promise<string>((r) => { running += 1; most = Math.max(most, running); gates.push(() => { running -= 1; r('done'); }); }), { owner: true });
    const all = [job(), job(), job(), job()];
    await new Promise((r) => setTimeout(r, 20));
    expect([running, svc.activeInspections(), gates.length]).toEqual([3, 3, 3]);
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 20));
    expect([running, gates.length]).toEqual([3, 3]);
    while (gates.length) gates.shift()!();
    await new Promise((r) => setTimeout(r, 20));
    while (gates.length) gates.shift()!();
    expect(await Promise.all(all)).toEqual(['done', 'done', 'done', 'done']);
    expect([most, svc.activeInspections()]).toEqual([3, 0]);
  });
});

describe('agents and the voice', () => {
  it('local_models_open takes a link and answers can_run, how, how_well, sources and fresh; never a sign-in, even on a gated repository', async () => {
    const { s, h } = await setup();
    const session = { id: 'sess-mi1', provider: 'claude', config: { policy: 'standard', access: 'standard', approvals: 'trusted', network: 'on' } } as unknown as ManagedSession;
    const managed = h.ctx.agents.managed!, own = managed.get.bind(managed);
    managed.get = ((id: string) => (id === session.id ? session : own(id))) as typeof managed.get;
    const tool = localModelToolsFor(h.ctx, session, { networkGranted: true }).find((t) => t.name === 'local_models_open')!;
    const runOpts = { callId: 'c-mi1', signal: new AbortController().signal };
    const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
    const got = JSON.parse(text(await tool.run({ repo: `https://huggingface.co/${REPO}` }, runOpts)));
    expect(got).toMatchObject({ repo: REPO, can_run: { verdict: 'likely-compatible', says: 'Should run here (estimate)' }, how: { label: 'Q8_0', window: 65536, card: 'NVIDIA GeForce RTX 4080 SUPER' }, how_well: { kind: 'not-measured', figure: null }, fresh: { status: 'live', commit: REV } });
    const added = ['can_run', 'how', 'how_well', 'sources', 'fresh'].reduce((n, k) => n + Buffer.byteLength(JSON.stringify({ [k]: got[k] })), 0);
    expect(added).toBeLessThan(1_536);
    expect(text(got)).not.toMatch(/GPU-resident|tok\/s|Level [1-5]/);
    const gated = JSON.parse(text(await tool.run({ repo: GATED }, runOpts)));
    expect(gated.can_run).toMatchObject({ verdict: 'unknown-missing-evidence', why: expect.stringMatching(/The owner must accept its terms on Hugging Face first\.$/) });
    // the voice: the shared words, said
    const env = { ctx: h.ctx, confirming: false } as Parameters<(typeof LOCAL_ACTIONS)[number]['run']>[0];
    const voice = LOCAL_ACTIONS.find((x) => x.name === 'local_models_open')!;
    const said = await voice.run(env, { repo: REPO } as never) as { status: string; say: string; data: Record<string, unknown> };
    expect(said.status).toBe('answer');
    expect(said.say).toMatch(/^It should run on your RTX 4080 SUPER at 65,536 tokens\. That's an estimate: nobody has measured it on this card\./);
    expect(said.data).toMatchObject({ can_run: { verdict: 'likely-compatible' }, how_well: { kind: 'not-measured' } });
    const saidGated = await voice.run(env, { repo: GATED } as never) as { status: string; say: string };
    expect(saidGated.say).toMatch(/^I can't tell yet\. Hugging Face hides its files until you accept its terms\. The owner must accept its terms/);
    // a token is saved, and still no request from an agent or the voice carried it
    expect(s.seen.length).toBeGreaterThan(0);
    expect(s.seen.some((x) => x.auth)).toBe(false);
  });

  it('local_models_open surfaces the page\'s setup block and sentence to agents and the voice when set-up is blocked (zero prompt-byte growth)', async () => {
    const { h } = await setup();
    const session = { id: 'sess-mi-block', provider: 'claude', config: { policy: 'standard', access: 'standard', approvals: 'trusted', network: 'on' } } as unknown as ManagedSession;
    const managed = h.ctx.agents.managed!, own = managed.get.bind(managed);
    managed.get = ((id: string) => (id === session.id ? session : own(id))) as typeof managed.get;
    const tool = localModelToolsFor(h.ctx, session, { networkGranted: true }).find((t) => t.name === 'local_models_open')!;
    const runOpts = { callId: 'c-mi-block', signal: new AbortController().signal };
    const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
    // HUGE (32 GiB on 14 GiB free 4080): too large -> page blocks set-up; agent and voice both carry setup.blocked and the sentence
    const got = JSON.parse(text(await tool.run({ repo: HUGE }, runOpts)));
    expect(got.can_run.verdict).toBe('insufficient-resources');
    expect(got.setup).toMatchObject({ blocked: true, why: expect.stringMatching(/not offered|Choose a smaller/i) });
    expect(got.next).toMatch(/not offered|Choose a smaller/i);
    const env = { ctx: h.ctx, confirming: false } as Parameters<(typeof LOCAL_ACTIONS)[number]['run']>[0];
    const voice = LOCAL_ACTIONS.find((x) => x.name === 'local_models_open')!;
    const said = await voice.run(env, { repo: HUGE } as never) as { status: string; say: string; data: Record<string, unknown> };
    expect(said.status).toBe('answer');
    expect(said.data.setup).toMatchObject({ blocked: true, why: expect.stringMatching(/not offered|Choose a smaller/i) });
    expect(said.data.next).toMatch(/not offered|Choose a smaller/i);
  });
});

describe('the owner\'s token: gated and private repositories (review of 2026-11-24)', () => {
  it('opened on his page they leave NO saved copy and NO copy an agent or the voice can read: paused, theirs are refused', async () => {
    const { s, h, owner } = await setup();
    for (const repo of [GATED, PRIV]) {
      const r = await call(h.app, 'POST', '/api/local/models/hub/open', { repo }, owner);
      expect([repo, r.status]).toEqual([repo, 200]);
    }
    // the token was used on his page only (the private listing's retry, both first megabytes)
    expect(s.seen.filter((x) => x.auth).length).toBeGreaterThanOrEqual(3);
    // nothing was kept on disk for either
    const a = localAssessor(h.ctx);
    expect([a.cache.getLatest(GATED), a.cache.getLatest(PRIV)]).toEqual([null, null]);
    // paused: an agent's local_models_open and the voice's of each find no copy at all, so they are refused and send nothing
    const session = { id: 'sess-mi2', provider: 'claude', config: { policy: 'standard', access: 'standard', approvals: 'trusted', network: 'on' } } as unknown as ManagedSession;
    const managed = h.ctx.agents.managed!, own = managed.get.bind(managed);
    managed.get = ((id: string) => (id === session.id ? session : own(id))) as typeof managed.get;
    const tool = localModelToolsFor(h.ctx, session, { networkGranted: true }).find((t) => t.name === 'local_models_open')!;
    const voice = LOCAL_ACTIONS.find((x) => x.name === 'local_models_open')!;
    const env = { ctx: h.ctx, confirming: false } as Parameters<(typeof LOCAL_ACTIONS)[number]['run']>[0];
    const before = s.seen.length;
    await h.ctx.pause.setLevel('hold', 'test');
    try {
      for (const repo of [GATED, PRIV]) {
        await expect(hubOpened(h.ctx, repo)).rejects.toMatchObject({ code: 'PAUSED' });
        await expect(tool.run({ repo }, { callId: `c-${repo}`, signal: new AbortController().signal })).rejects.toThrow(/\[PAUSED\]|PAUSED|paused/);
        expect((await voice.run(env, { repo } as never) as { status: string }).status).toBe('refused');
      }
      // his own page, paused, still has his open sheet (the last one, in memory): the private repository
      expect((await call(h.app, 'POST', '/api/local/models/hub/assess', { target: PRIV }, owner)).json.assessment.fresh.status).toBe('paused');
    } finally { await h.ctx.pause.setLevel('off', 'test'); }
    expect(s.seen.length).toBe(before);
  });

  it('M1: a gated repository his token opened is judged with the header his token read; the three answers agree', async () => {
    const { h, owner } = await setup();
    const a = (await call(h.app, 'POST', '/api/local/models/hub/open', { repo: GATED }, owner)).json.assessment;
    expect(a).toMatchObject({ verdict: 'likely-compatible', failure: 'none', how: { label: 'Q8_0', window: 65536, card: 'NVIDIA GeForce RTX 4080 SUPER' } });
    expect(a.why).toMatch(/65,536 tokens is the largest window/);
    expect(a.sources.find((x: { kind: string }) => x.kind === 'repository').lines).toContain('The layer facts, from the first megabyte of Tiny-8B-Q4_K_M.gguf.');
    // an agent asking the same repository is told it is gated, with no window from his read
    const anon = (await hubOpened(h.ctx, GATED)).assessment;
    expect([anon.failure, anon.how?.window ?? null]).toEqual(['gated-access', null]);
  });

  it('M2: a selector\'s change on his open sheet sends nothing; once the sheet closes it reads again, with the token', async () => {
    const { s, h, owner } = await setup();
    await call(h.app, 'POST', '/api/local/models/hub/open', { repo: GATED }, owner);
    const before = s.seen.length;
    const kv = await call(h.app, 'POST', '/api/local/models/hub/assess', { target: GATED, options: { kv: 'q8_0' } }, owner);
    expect(kv.json.assessment).toMatchObject({ fresh: { status: 'saved' }, verdict: 'likely-compatible' });
    expect(s.seen.length).toBe(before);
    // the sheet closes: the copy is dropped, and the next change reads the file list and the first megabyte again
    expect((await call(h.app, 'POST', '/api/local/models/hub/close', {}, owner)).json).toEqual({ ok: true });
    const again = await call(h.app, 'POST', '/api/local/models/hub/assess', { target: GATED, options: { kv: 'q8_0' } }, owner);
    expect(again.json.assessment.fresh.status).toBe('live');
    expect(listings(s.seen.slice(before), GATED)).toBe(1);
    expect(s.seen.slice(before).some((x) => x.auth && x.path.includes('/resolve/'))).toBe(true);
  });

  it('L1: an agent asking a repository that is not there (or private) is told "not found", the same with a token saved or not', async () => {
    const { h } = await setup();
    const session = { id: 'sess-mi3', provider: 'claude', config: { policy: 'standard', access: 'standard', approvals: 'trusted', network: 'on' } } as unknown as ManagedSession;
    const managed = h.ctx.agents.managed!, own = managed.get.bind(managed);
    managed.get = ((id: string) => (id === session.id ? session : own(id))) as typeof managed.get;
    const tool = localModelToolsFor(h.ctx, session, { networkGranted: true }).find((t) => t.name === 'local_models_open')!;
    const ask = async (repo: string) => { const r = await tool.run({ repo }, { callId: 'c', signal: new AbortController().signal }); return JSON.parse(typeof r === 'string' ? r : JSON.stringify(r)); };
    const typo = (await ask('someone/Tnny-8B-GGUF')).can_run, priv = (await ask(PRIV)).can_run;
    expect(typo).toEqual(priv);
    expect(typo.why).toBe(NOT_FOUND_WHY);
    expect(typo.why).not.toMatch(/accept its terms/);
  });

  it('L2: while paused the search answers only the starting list already asked, saying so, and sends nothing', async () => {
    const { s, h, owner } = await setup();
    await call(h.app, 'POST', '/api/local/models/hub/search', {}, owner).catch(() => undefined);
    await h.ctx.pause.setLevel('hold', 'test');
    try {
      const before = s.seen.length;
      const term = await call(h.app, 'POST', '/api/local/models/hub/search', { term: 'tiny' }, owner);
      expect([term.status, term.json.code]).toEqual([409, 'PAUSED']);
      expect(term.json.error).toMatch(/Nothing was sent to Hugging Face/);
      expect(s.seen.length).toBe(before);
    } finally { await h.ctx.pause.setLevel('off', 'test'); }
  });
});

describe('M3: Download and set up runs what the answer shows', () => {
  it('the window, the card and the KV type shown are the ones the one-press run receives', async () => {
    const { h, owner } = await setup();
    const runs: OneClick[] = [];
    const steps: OneClickSteps = { run: Object.fromEntries(ONECLICK_STEPS.map((id) => [id, async () => ({ detail: `${id} done.` })])) as OneClickSteps['run'], cancel: async () => undefined };
    const press = async (options: Record<string, unknown>) => {
      h.ctx.localOneClick = new OneClick({ dataDir: h.config.dataDir, steps, deps: () => ({ ...oneClickDeps(h.ctx), hardware: () => NV16, catalog: () => localCatalog(h.ctx).report(NV16), drive: async () => DRIVE }) });
      runs.push(h.ctx.localOneClick);
      const opened = (await call(h.app, 'POST', '/api/local/models/hub/assess', { target: REPO, options }, owner)).json.opened;
      const v = opened.assessment;
      const run = (await call(h.app, 'POST', '/api/local/oneclick/start', launchChoice({ repo: REPO, revision: opened.sha, choice: v.how.choice }, v), owner)).json;
      await h.ctx.localOneClick.settled();
      return { v, run };
    };
    try {
      // as it opens: the window and card shown are handed over, at f16
      const plain = await press({});
      expect(plain.v.launch).toMatchObject({ choice: plain.v.how.choice, window: plain.v.how.window, cardId: 'nvidia-2702', kv: 'f16', notes: [] });
      expect(plain.run).toMatchObject({ state: 'running', window: plain.v.how.window, card: { id: 'nvidia-2702' } });
      // with q8_0 the answer shows a longer window; the launch keeps f16, says so before the press, and hands over f16's window
      const q8 = await press({ kv: 'q8_0' });
      expect(q8.v.how.window).toBeGreaterThan(q8.v.launch.window);
      expect(q8.v.launch.window).toBe(plain.v.how.window);
      expect(q8.v.launch.notes[0]).toBe('Download and set up runs the standard KV cache (f16), not q8_0, so it saves 65,536 tokens, the largest window that fits that way. The KV cache can be changed afterwards under Advanced › Servers.');
      expect(q8.run).toMatchObject({ window: q8.v.launch.window, card: { id: 'nvidia-2702' } });
      // a window asked for is the one handed over
      const short = await press({ window: 32768 });
      expect([short.v.how.window, short.v.launch.window, short.run.window]).toEqual([32768, 32768, 32768]);
    } finally { for (const r of runs) await r.shutdown(); }
  }, 30_000);
});

describe('MG1: the page\'s verdict, the window it says and what the press then does give one answer (2026-11-25)', () => {
  /** The 16 GiB card with this much free, driving a display (the estimator's reserve and its "tight, may spill" band). */
  const on = (free: number): HardwareProfile => ({ ...NV16, gpus: [{ ...gpu, drivesDisplay: { value: true, source: 'display-config' }, dedicatedUsedBytes: { value: 16 * GIB - Math.round(free * GIB), source: 'gpu-counters' }, dedicatedFreeBytes: { value: Math.round(free * GIB), source: 'gpu-counters' } }] });
  const FULL = 'NVIDIA GeForce RTX 4080 SUPER';
  /** Open the page on that card with these selectors, then press Download and set up with what the page hands it. */
  async function pageThenPress(hw: HardwareProfile) {
    const { h, owner } = await setup({ hw });
    const runs: OneClick[] = [];
    const steps: OneClickSteps = { run: Object.fromEntries(ONECLICK_STEPS.map((id) => [id, async () => ({ detail: `${id} done.` })])) as OneClickSteps['run'], cancel: async () => undefined };
    const press = async (options: Record<string, unknown>) => {
      h.ctx.localOneClick = new OneClick({ dataDir: h.config.dataDir, steps, deps: () => ({ ...oneClickDeps(h.ctx), hardware: () => hw, catalog: () => localCatalog(h.ctx).report(hw), drive: async () => DRIVE }) });
      runs.push(h.ctx.localOneClick);
      const opened = (await call(h.app, 'POST', '/api/local/models/hub/assess', { target: REPO, options }, owner)).json.opened;
      const v = opened.assessment;
      const sent = launchChoice({ repo: REPO, revision: opened.sha, choice: v.how.choice }, v);
      const run = (await call(h.app, 'POST', '/api/local/oneclick/start', sent, owner)).json;
      await h.ctx.localOneClick.settled();
      return { v, sent, run };
    };
    return { press, done: async () => { for (const r of runs) await r.shutdown(); } };
  }

  it('only 16,384 fits plainly: the page shows 16,384 and the run is set up at 16,384', async () => {
    const t = await pageThenPress(on(5.2));
    try {
      const { v, sent, run } = await t.press({});
      expect([v.verdict, v.how.window, v.launch.window, sent.window]).toEqual(['likely-compatible', 16384, 16384, 16384]);
      expect(v.ladderNote).toMatch(/^Shorter than the usual list: 16,384 tokens/);
      expect(v.launch.says).toMatch(/^Download and set up runs Q\S+ at 16,384 tokens on your RTX 4080 SUPER/);
      expect(run).toMatchObject({ state: 'running', window: 16384 });
    } finally { await t.done(); }
  }, 30_000);

  it('only a tight window fits: no set-up until it is chosen (the route refuses in the same words if called anyway), then it starts at that window', async () => {
    const t = await pageThenPress(on(3.0));
    try {
      const first = await t.press({});
      const words = `No window fits your ${FULL} plainly: only 4,096 tokens fits, and it is tight, may spill. Choose that window above if you want to try it, or choose a smaller model.`;
      expect([first.v.tight, first.v.how.window, first.v.launch.needsChoice, first.v.launch.window, first.v.launch.says]).toEqual([true, null, true, null, words]);
      expect(first.sent).not.toHaveProperty('window');
      expect(first.run).toMatchObject({ code: 'CONFLICT', error: words });
      const chosen = await t.press({ window: 4096 });
      expect([chosen.v.how.window, chosen.v.launch.window, chosen.v.launch.needsChoice, chosen.sent.window]).toEqual([4096, 4096, undefined, 4096]);
      expect(chosen.run).toMatchObject({ state: 'running', window: 4096 });
    } finally { await t.done(); }
  }, 30_000);

  it('another KV type (L): q8_0 fits plainly on the page, f16 only tightly, so set-up waits as one-click would; chosen, it starts at that window', async () => {
    const t = await pageThenPress(on(3.1));
    try {
      const q8 = await t.press({ kv: 'q8_0' });
      expect([q8.v.verdict, q8.v.how.window, q8.v.launch.needsChoice, q8.v.launch.window]).toEqual(['likely-compatible', 4096, true, null]);
      expect(q8.v.launch.says).toMatch(new RegExp(`^No window fits your ${FULL} plainly: only 4,096 tokens fits, and it is tight, may spill\\.`));
      expect(q8.v.launch.notes[0]).toMatch(/^Download and set up runs the standard KV cache \(f16\), not q8_0, so its window is judged that way\./);
      expect(q8.run).toMatchObject({ code: 'CONFLICT', error: q8.v.launch.says });
      const chosen = await t.press({ kv: 'q8_0', window: 4096 });
      expect(chosen.v.launch.notes).toContain('As Download and set up loads it, 4,096 tokens is tight, may spill.');
      expect([chosen.sent.window, chosen.run.state, chosen.run.window]).toEqual([4096, 'running', 4096]);
    } finally { await t.done(); }
  }, 30_000);

  it('nothing fits: "Too large for this PC", no set-up, no window handed over, and the route refuses if called anyway', async () => {
    const t = await pageThenPress(on(2.0));
    try {
      const { v, sent, run } = await t.press({});
      expect([v.says, v.launch.blocked, v.launch.window]).toEqual(['Too large for this PC', true, null]);
      expect(v.launch.says).toBe(`No window fits your ${FULL} plainly: 4,096 tokens is unlikely to fit, so Download and set up is not offered. Choose a smaller file or a smaller model.`);
      expect(sent).not.toHaveProperty('window');
      expect(run).toMatchObject({ code: 'CONFLICT', error: expect.stringMatching(new RegExp(`^No window fits your ${FULL} plainly: 4,096 tokens is unlikely to fit\\.`)) });
    } finally { await t.done(); }
  }, 30_000);
});

describe('Find a model\'s own changes (2026-11-24)', () => {
  const r9700: GpuFact = { ...gpu, id: 'amd-7551', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', deviceId: '7551', dedicatedTotalBytes: { value: 32 * GIB, source: 'dxgi-registry' }, dedicatedFreeBytes: { value: 31 * GIB, source: 'gpu-counters' } };
  const TWO: HardwareProfile = { ...NV16, gpus: [gpu, r9700] };

  it('the card picked judges the page and every choice for that card alone; the selector still lists both', async () => {
    const { h, owner } = await setup({ hw: TWO });
    const on = async (card?: string) => (await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO, ...(card ? { options: { card } } : {}) }, owner)).json;
    const nv = await on('nvidia-2702'), amd = await on('amd-7551');
    expect(nv.assessment.how.card).toBe('NVIDIA GeForce RTX 4080 SUPER');
    expect(amd.assessment.how.card).toBe('AMD Radeon AI PRO R9700');
    // each choice's fit names the card judged for, and the bigger card keeps a longer window
    for (const c of nv.choices.filter((x: { offered: boolean }) => x.offered)) expect(c.card).toBe('NVIDIA GeForce RTX 4080 SUPER');
    for (const c of amd.choices.filter((x: { offered: boolean }) => x.offered)) expect(c.card).toBe('AMD Radeon AI PRO R9700');
    expect(amd.assessment.how.window).toBeGreaterThan(nv.assessment.how.window);
    expect(Math.max(...amd.choices.map((c: { window: number | null }) => c.window ?? 0))).toBeGreaterThan(Math.max(...nv.choices.map((c: { window: number | null }) => c.window ?? 0)));
    expect(amd.assessment.selectors.card.options.map((o: { value: string }) => o.value)).toEqual(['nvidia-2702', 'amd-7551']);
    // without a pick, the app's own choice; the page says when the cards' free memory was read
    expect((await on()).hardwareAt).toBe(TWO.at);
  });

  it('"close" as the first call after a start still makes the assessor with the catalog\'s measured runs', async () => {
    const { h, owner } = await setup();
    expect((await call(h.app, 'POST', '/api/local/models/hub/close', {}, owner)).json).toEqual({ ok: true });
    const a = localAssessor(h.ctx);
    expect(typeof (a.intelligence as unknown as { opts: { catalog?: unknown } }).opts.catalog).toBe('function');
  });

  it('saving or removing the token drops his open sheet at once: the next change reads again', async () => {
    const { s, h, owner } = await setup();
    for (const route of ['/api/local/models/hub/auth/clear', '/api/local/models/hub/auth']) {
      await call(h.app, 'POST', '/api/local/models/hub/open', { repo: GATED }, owner);
      expect(localAssessor(h.ctx).owner).toBeTruthy();
      expect((await call(h.app, 'POST', route, route.endsWith('clear') ? {} : { token: 'hf_test_only_not_a_token' }, owner)).status).toBe(200);
      expect(localAssessor(h.ctx).owner).toBeFalsy();
      const before = s.seen.length;
      const again = await call(h.app, 'POST', '/api/local/models/hub/assess', { target: GATED, options: { kv: 'q8_0' } }, owner);
      expect(again.json.assessment.fresh.status).toBe('live');
      expect(listings(s.seen.slice(before), GATED)).toBe(1);
    }
  });

  it('a token his account has not accepted the terms with: the gated answer says so, in its own words', async () => {
    const { s, h, owner } = await setup();
    s.hang.refuseGated = true;
    const opened = (await call(h.app, 'POST', '/api/local/models/hub/open', { repo: GATED }, owner)).json;
    const a = opened.assessment;
    expect(a).toMatchObject({ failure: 'gated-access', why: TERMS_NOT_ACCEPTED_WHY, how: null });
    // no choice is offered, so no Download that would fail with Hugging Face's 403 (L8); each says why
    expect(opened).toMatchObject({ termsNotAccepted: true, pick: null });
    expect(opened.choices.length).toBeGreaterThan(0);
    for (const c of opened.choices) expect(c).toMatchObject({ offered: false, why: TERMS_NOT_ACCEPTED_WHY });
    // an agent is told what it always was (the owner must accept), never his account's state
    expect((await hubOpened(h.ctx, GATED)).assessment.why).toMatch(/The owner must accept its terms on Hugging Face first\.$/);
  });

  it('a slow first megabyte: the file list still answers with a note before the deadline; nothing is kept from it', async () => {
    const { s, h, owner } = await setup({ deadlineMs: 2_000 });
    s.hang.header = true;
    const t0 = Date.now();
    const r = await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, owner);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r.status).toBe(200);
    expect(r.json.header).toMatchObject({ read: false, problem: HEADER_CUT_WORDS });
    expect(r.json.choices.map((c: { label: string }) => c.label)).toEqual(['Q4_K_M', 'Q8_0']);
    expect(r.json.assessment.fresh.status).toBe('live');
    // never saved to disk; held in the owner's sheet (L6), so a selector's change sends nothing, as the panel says
    expect(localAssessor(h.ctx).cache.getLatest(REPO)).toBeNull();
    expect(localAssessor(h.ctx).owner).toBeTruthy();
    const before = s.seen.length;
    const kv = await call(h.app, 'POST', '/api/local/models/hub/assess', { target: REPO, options: { kv: 'q8_0' } }, owner);
    expect(kv.json.assessment.fresh.status).toBe('saved');
    expect(kv.json.opened.header.problem).toBe(HEADER_CUT_WORDS);
    expect(s.seen.length).toBe(before);
  }, 20_000);

  it('R1: a first megabyte whose headers arrive and whose body then stalls is cut short too: noted, not saved to disk, held for the owner', async () => {
    const { s, h, owner } = await setup({ deadlineMs: 2_000 });
    s.hang.bodyStall = true;
    const t0 = Date.now();
    const r = await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, owner);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r.status).toBe(200);
    expect(r.json.header).toMatchObject({ read: false, problem: HEADER_CUT_WORDS });
    expect(r.json.choices.map((c: { label: string }) => c.label)).toEqual(['Q4_K_M', 'Q8_0']);
    expect(localAssessor(h.ctx).cache.getLatest(REPO)).toBeNull();
    expect(localAssessor(h.ctx).owner).toBeTruthy();
    // the storage answered with headers (the stall was in the body), so this is the case the words alone missed
    expect(s.seen.some((x) => x.path.startsWith('/storage/'))).toBe(true);
  }, 20_000);

  it('one slot is always left for the owner\'s page: an agent\'s or the voice\'s opens use two of the three', async () => {
    const h = testApp();
    const cache = new HfRevisionCache({ dataDir: h.config.dataDir }), intelligence = new LocalIntelligenceStore({ dataDir: h.config.dataDir });
    const svc = new OnDemandAssessmentService({ cache, intelligence });
    const gates: Array<() => void> = [];
    let running = 0;
    const job = (owner: boolean) => svc.run(() => new Promise<string>((r) => { running += 1; gates.push(() => { running -= 1; r(owner ? 'owner' : 'agent'); }); }), { owner });
    const agents = [job(false), job(false), job(false)];
    await new Promise((r) => setTimeout(r, 20));
    expect(running).toBe(2);
    // the owner's open starts at once in the slot kept for it
    const mine = job(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(running).toBe(3);
    // the owner's finishes: its slot is not handed to the waiting agent, which waits for an agent's slot
    gates.pop()!();
    expect(await mine).toBe('owner');
    await new Promise((r) => setTimeout(r, 20));
    expect(running).toBe(2);
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 20));
    expect(running).toBe(2);
    while (gates.length) gates.shift()!();
    await new Promise((r) => setTimeout(r, 20));
    while (gates.length) gates.shift()!();
    expect(await Promise.all(agents)).toEqual(['agent', 'agent', 'agent']);
    expect(svc.activeInspections()).toBe(0);
  });
});

describe('measured on this PC', () => {
  it('only a record Lattice Aspect wrote counts: a file\'s this-PC claim is read as measured elsewhere', () => {
    const r = { id: 'r', modelId: 'm', provenance: { evidenceTier: 'first-party-local', confidence: 'high', sourceName: 'my file', recordedAt: '2026-11-01T00:00:00Z', reproducible: true, measuredOnThisPc: true } } as unknown as BenchmarkRecord;
    expect(elsewhereOnly([r])[0]!.provenance).toMatchObject({ measuredOnThisPc: false, evidenceTier: 'published-benchmark' });
  });
});

describe('Model Intelligence slice 3: Compare', () => {
  it('rankCompared orders by verdict tier -> longest plain-fit window -> measured speed on this card -> larger file -> errors last', () => {
    const item = (repo: string, verdict: AssessmentView['verdict'], o: { win?: number; blocked?: true; needsChoice?: true; speedKind?: AssessmentView['howWell']['kind']; speed?: string; bytes?: number } = {}): Omit<CompareItemView, 'rank'> => ({
      target: repo,
      repo,
      opened: { repo, name: repo, author: 'a', page: `https://huggingface.co/${repo}`, sha: REV, gated: false, licence: 'mit', projectors: 0, pick: { id: 'q', why: 'ok' }, choices: [{ id: 'q', label: 'Q4', offered: true, totalBytes: o.bytes ?? 4 * GIB, files: [], weightsFit: true, window: o.win ?? null, short: false, says: '', basedOn: '', how: 'estimate' }], notes: [] },
      assessment: {
        repo, verdict, says: verdict, signal: 'info', style: 'dashed', failure: 'none', why: '',
        how: o.win ? { choice: 'q', label: 'Q4', window: o.win, card: 'RTX 4080 SUPER', engine: 'llama.cpp', backend: 'Vulkan', says: '' } : null,
        howWell: { kind: o.speedKind ?? 'not-measured', figure: o.speed ?? null, atWindow: o.win ?? null, source: null, url: null, date: null, differs: [], says: '' },
        memory: { lines: [], weightsGiB: null, needGiB: null, freeGiB: null, basis: 'estimated', window: o.win ?? null },
        ladder: [], ladderNote: null, constraints: [], sources: [],
        selectors: { card: null, backend: { value: 'vulkan', options: [] }, choice: null, window: null, kv: { value: 'f16', options: [] }, projector: { value: false, offered: false } },
        changed: false,
        launch: { choice: 'q', window: o.win ?? null, cardId: 'c1', card: 'RTX 4080 SUPER', says: '', notes: [], ...(o.blocked ? { blocked: true } : {}), ...(o.needsChoice ? { needsChoice: true } : {}) },
        fresh: { status: 'live', at: '', commit: REV, says: '' }, missing: [],
      },
    });
    const ranked = rankCompared([
      { target: 'x/err', repo: 'x/err', error: 'Timed out' },
      item('a/too-big', 'insufficient-resources', { win: 0, bytes: 32 * GIB }),
      item('z/verified-blocked', 'verified-working', { win: 4096, blocked: true, bytes: 32 * GIB }),
      item('y/measured-blocked', 'measured-same-card', { win: 4096, blocked: true, speedKind: 'measured-your-card', speed: '90 tokens a second', bytes: 16 * GIB }),
      item('b/tight-only', 'likely-compatible', { win: 4096, needsChoice: true, bytes: 8 * GIB }),
      item('c/win-32k', 'likely-compatible', { win: 32768, bytes: 8 * GIB }),
      item('d/win-128k-small', 'likely-compatible', { win: 131072, bytes: 4 * GIB }),
      item('e/win-128k-big', 'likely-compatible', { win: 131072, bytes: 6 * GIB }),
      item('f/win-128k-other-card', 'likely-compatible', { win: 131072, speedKind: 'measured-other-card', speed: '99 tokens a second', bytes: 3 * GIB }),
      item('g/win-128k-this-card', 'likely-compatible', { win: 131072, speedKind: 'measured-your-card', speed: '45 tokens a second', bytes: 3 * GIB }),
      item('h/measured-card', 'measured-same-card', { win: 65536, speedKind: 'measured-your-card', speed: '60 tokens a second', bytes: 4 * GIB }),
      item('i/verified', 'verified-working', { win: 32768, bytes: 4 * GIB }),
    ]);
    // M2: fit class comes first (plain fit < tight-only < blocked even if verified/measured < errors)
    expect(ranked.map((r) => [r.rank, r.repo])).toEqual([
      [1, 'i/verified'],
      [2, 'h/measured-card'],
      [3, 'g/win-128k-this-card'],
      [4, 'e/win-128k-big'],
      [5, 'd/win-128k-small'],
      [6, 'f/win-128k-other-card'],
      [7, 'c/win-32k'],
      [8, 'b/tight-only'],
      [9, 'z/verified-blocked'],
      [10, 'y/measured-blocked'],
      [11, 'a/too-big'],
      [12, 'x/err'],
    ]);

    // L4: spokenAnswer uses howWell.atWindow (not plan window) and includes the set-up block on verified/measured verdicts;
    // spokenCompareAnswer preserves "PC" capitalization
    const blockedVerified = item('z/verified-blocked', 'verified-working', { win: 4096, bytes: 32 * GIB });
    blockedVerified.assessment!.howWell = { kind: 'measured-here', figure: null, atWindow: 65536, source: 'Lattice Aspect on this PC', url: null, date: '2026-11-25', differs: [], says: 'Verified on this PC at 65,536 tokens; speed not measured.' };
    blockedVerified.assessment!.launch = { ...blockedVerified.assessment!.launch!, blocked: true, window: null, says: 'No window fits your RTX 4080 SUPER plainly: 4,096 tokens is unlikely to fit.' };
    const spoken = spokenAnswer(blockedVerified.assessment!, (t) => t);
    expect(spoken).toContain('at 65,536 tokens');
    expect(spoken).not.toContain('at 4,096 tokens');
    expect(spoken).toContain('No window fits your RTX 4080 SUPER plainly');

    const cmpSpoken = spokenCompareAnswer({ rankedBy: 'fit', card: 'RTX 4080 SUPER', items: [
      { rank: 1, ...item('someone/TooBig-GGUF', 'insufficient-resources', { win: 0, blocked: true }), assessment: { ...item('someone/TooBig-GGUF', 'insufficient-resources').assessment!, says: 'Too large for this PC' } },
    ] }, (t) => t);
    expect(cmpSpoken).toContain('too large for this PC');
    expect(cmpSpoken).not.toContain('for this pc');
  });

  it('POST /api/local/models/hub/compare ranks models, caps at 3, keeps other targets when one fails, enforces shared deadline, and serves agents/voice without token', async () => {
    const { s, h, owner } = await setup();
    // 0 or >3 rejected
    expect((await call(h.app, 'POST', '/api/local/models/hub/compare', { targets: [] }, owner)).status).toBe(400);
    expect((await call(h.app, 'POST', '/api/local/models/hub/compare', { targets: [REPO, HUGE, GATED, PRIV] }, owner)).status).toBe(400);
    // owner route compares REPO (fits) + HUGE (too large) + missing (error entry) -> REPO ranks #1, HUGE #2, missing #3
    const r = await call(h.app, 'POST', '/api/local/models/hub/compare', { targets: [HUGE, 'someone/Missing-GGUF', REPO] }, owner);
    expect(r.status).toBe(200);
    expect(r.json.items.map((x: { rank: number; repo: string }) => [x.rank, x.repo])).toEqual([[1, REPO], [2, HUGE], [3, 'someone/Missing-GGUF']]);
    expect(r.json.items[0].assessment.verdict).toBe('likely-compatible');
    expect(r.json.items[1].assessment.verdict).toBe('insufficient-resources');
    expect(r.json.items[2].error).toBeTruthy();

    // paused: saved public copy answers without network; uncached repo returns paused error
    const seenBefore = s.seen.length;
    await h.ctx.pause.setLevel('hold', 'test');
    try {
      const paused = await call(h.app, 'POST', '/api/local/models/hub/compare', { targets: [REPO, 'someone/Uncached-GGUF'] }, owner);
      expect(paused.status).toBe(200);
      expect(s.seen.length).toBe(seenBefore);
      expect(paused.json.items[0]).toMatchObject({ rank: 1, repo: REPO });
      expect(paused.json.items[0].assessment.fresh.status).toBe('paused');
      expect(paused.json.items[1].error).toMatch(/paused/i);
    } finally { await h.ctx.pause.setLevel('off', 'test'); }

    // agent tool & voice action: never send owner token, private repo reads identical to missing (NOT_FOUND_WHY)
    const beforeAgent = s.seen.length;
    const session = { id: 'm-cmp', provider: 'claude', config: { access: 'standard', approvals: 'scoped', role: 'review', policy: 'review', network: 'on' } } as unknown as ManagedSession;
    const managed = h.ctx.agents.managed!, own = managed.get.bind(managed);
    managed.get = ((id: string) => (id === session.id ? session : own(id))) as typeof managed.get;
    const tool = localModelToolsFor(h.ctx, session, { networkGranted: true }).find((t) => t.name === 'local_models_compare')!;
    const rawAgent = await tool.run({ targets: [HUGE, PRIV, REPO] }, { callId: 'c-cmp', signal: new AbortController().signal });
    const aRes = JSON.parse(typeof rawAgent === 'string' ? rawAgent : JSON.stringify(rawAgent));
    expect(aRes.models.map((m: { rank: number; repo: string }) => [m.rank, m.repo])).toEqual([[1, REPO], [2, HUGE], [3, PRIV]]);
    expect(aRes.models[2].error).toBe(NOT_FOUND_WHY);
    expect(s.seen.slice(beforeAgent).every((x) => !x.auth)).toBe(true);

    const voice = LOCAL_ACTIONS.find((x) => x.name === 'local_models_compare')!;
    const vRes = await voice.run({ ctx: h.ctx, now: Date.now, scrub: (x) => x } as never, { targets: [HUGE, REPO] });
    expect(vRes.status).toBe('answer');
    expect(vRes.say).toMatch(/Compared 2: 1\. Tiny-8B-GGUF/);
    expect((vRes.data as { models: Array<{ repo: string }> }).models[0]!.repo).toBe(REPO);

    // shared compare deadline cuts off hung target cleanly
    s.hang.on = true;
    const t0 = Date.now();
    const timed = await hubCompare(h.ctx, ['someone/Slow-A', 'someone/Slow-B'], { ownerPage: true, compareDeadlineMs: 250 });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(timed.items.every((i) => !i.assessment && /compare limit|did not answer/i.test(i.error ?? ''))).toBe(true);
  }, 30_000);
});

describe('Model Intelligence slice 4: Evidence and Verified on this PC', () => {
  it('GET /api/local/models/evidence makes zero network calls, works while paused, and downgrades user *.intel.json this-PC claims', async () => {
    const { s, h, owner } = await setup();
    // empty state with zero network calls even while paused
    await h.ctx.pause.setLevel('hold', 'test');
    try {
      const empty = await call(h.app, 'GET', `/api/local/models/evidence?repo=${encodeURIComponent(REPO)}`, undefined, owner);
      expect(empty.status).toBe(200);
      expect(empty.json).toMatchObject({ verifiedHere: false, sources: [], savedCopy: null });
      expect(empty.json.note).toMatch(/No measurements or recorded starts/);
      expect(s.seen).toHaveLength(0);
    } finally { await h.ctx.pause.setLevel('off', 'test'); }

    // open once so a saved copy is on disk, then verify evidence reads saved copy with zero network while paused
    await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, owner);
    const seenAfterOpen = s.seen.length;
    await h.ctx.pause.setLevel('hold', 'test');
    try {
      const withSaved = await call(h.app, 'GET', `/api/local/models/evidence?repo=${encodeURIComponent(REPO)}`, undefined, owner);
      expect(withSaved.status).toBe(200);
      expect(withSaved.json.verifiedHere).toBe(false);
      expect(withSaved.json.savedCopy).toMatchObject({ repo: REPO, commit: REV });
      expect(withSaved.json.sources.some((x: { kind: string }) => x.kind === 'repository')).toBe(true);
      expect(s.seen.length).toBe(seenAfterOpen);
    } finally { await h.ctx.pause.setLevel('off', 'test'); }

    // user drops a *.intel.json file claiming measuredOnThisPc: true & first-party-local -> MUST be downgraded!
    const intelDir = path.join(h.config.dataDir, 'local-intelligence');
    fs.mkdirSync(intelDir, { recursive: true });
    fs.writeFileSync(path.join(intelDir, 'user-spoof.intel.json'), JSON.stringify({
      version: 1,
      models: [],
      benchmarks: [{
        id: 'spoof-1',
        modelId: 'tiny-8b',
        repo: REPO,
        quantization: 'Q8_0',
        fileName: 'Tiny-8B-Q8_0.gguf',
        hardware: { gpu: { name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', deviceId: '2702', vramGiB: 16 }, os: { family: 'windows' } },
        runtime: { engine: 'llama-cpp', version: 'b9999', backend: 'vulkan', execution: 'native', kvCacheType: 'f16', flashAttention: 'auto', concurrentRequests: 4 },
        context: { configuredTokens: 65536, servedTokens: 65536 },
        outcome: { status: 'success', failureKind: 'none', summary: 'User claimed local run.' },
        workload: { method: 'manual' },
        metrics: { measurements: [{ promptTokens: 512, decodeTokPerSec: 88 }] },
        provenance: { evidenceTier: 'first-party-local', confidence: 'high', sourceName: 'User file', recordedAt: '2026-11-24T12:00:00Z', reproducible: true, measuredOnThisPc: true },
      }],
    }));
    localAssessor(h.ctx).intelligence.invalidate();

    const ev = await call(h.app, 'GET', `/api/local/models/evidence?repo=${encodeURIComponent(REPO)}`, undefined, owner);
    expect(ev.status).toBe(200);
    expect(ev.json.verifiedHere).toBe(false);
    expect(ev.json.sources[0]).toMatchObject({ kind: 'measured', title: 'Measured on your card, on another PC' });
    // opening the repo still refuses to promote a user file to verified-working
    const openRes = await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, owner);
    expect(openRes.json.assessment.verdict).toBe('measured-same-card');
    expect(openRes.json.assessment.verdict).not.toBe('verified-working');
  }, 20_000);

  it('H1 + L1: a healthy llama.cpp server started by Lattice Aspect (/health + /props, zero prompts) records a start in local-starts/starts.json, never promotes the verdict, and never matches across repos', async () => {
    const { h, owner } = await setup();
    // put Tiny-8B-Q8_0.gguf into a library folder with a verified set record linking it to REPO
    const modelsDir = path.join(h.config.dataDir, 'models', 'someone--Tiny-8B-GGUF');
    fs.mkdirSync(modelsDir, { recursive: true });
    const modelPath = path.join(modelsDir, 'Tiny-8B-Q8_0.gguf');
    fs.writeFileSync(modelPath, Q8);
    const st = fs.statSync(modelPath);
    fs.writeFileSync(path.join(modelsDir, '.agentic-os-set.json'), JSON.stringify({
      version: 1, repo: REPO, revision: REV,
      files: [{ path: 'Tiny-8B-Q8_0.gguf', bytes: st.size, sha256: sha(Q8), verified: true, mtimeMs: st.mtimeMs }],
    }));
    h.ctx.localModels!.addFolder(path.join(h.config.dataDir, 'models'));

    // find a free port so LaunchProfiles.create sees it free, then the spawned child binds it and serves /health + /props
    const probeSrv = net.createServer();
    const port = await new Promise<number>((r) => probeSrv.listen(0, '127.0.0.1', () => r((probeSrv.address() as AddressInfo).port)));
    await new Promise<void>((r) => probeSrv.close(() => r()));

    const hitLog = path.join(h.config.dataDir, 'standin-hits.log');
    const serverScript = `
      const http = require('node:http');
      const fs = require('node:fs');
      const srv = http.createServer((req, res) => {
        const p = (req.url || '/').split('?')[0];
        fs.appendFileSync(${JSON.stringify(hitLog)}, p + '\\n');
        if (p === '/health') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok' }));
        if (p === '/props') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ default_generation_settings: { n_ctx: 65536 }, modalities: { vision: false }, model_alias: 'Tiny 8B', total_slots: 4 }));
        res.writeHead(404).end();
      });
      srv.listen(${port}, '127.0.0.1');
    `;

    const fakeExe = path.join(h.config.dataDir, 'engines', 'b12395', 'llama-server.exe');
    fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
    fs.writeFileSync(fakeExe, 'stand-in');

    const profiles = new LaunchProfiles({
      dataDir: h.config.dataDir,
      pause: h.ctx.pause,
      pollMs: 25,
      graceMs: 200,
      spawn: () => nodeSpawn(process.execPath, ['-e', serverScript], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }),
    });
    h.ctx.localProfiles = profiles;
    watchVerifiedStarts(h.ctx);

    try {
      const created = await profiles.create({
        name: 'Tiny 8B',
        backend: 'llama-cpp',
        executable: fakeExe,
        model: modelPath,
        port,
        contextTokens: 65536,
        kvCacheType: 'f16',
        flashAttention: 'auto',
        concurrentRequests: 4,
        cardName: 'NVIDIA GeForce RTX 4080 SUPER',
        devices: 'Vulkan0',
      });
      await profiles.start(created.profile.id);
      await profiles.settled(created.profile.id);

      // wait for async start record to land in the app-owned local-starts folder (never local-intelligence/)
      const startsFile = path.join(h.config.dataDir, 'local-starts', 'starts.json');
      await waitFor(() => (fs.existsSync(startsFile) ? true : undefined), 5_000);
      expect(fs.existsSync(path.join(h.config.dataDir, 'local-starts', 'install.id'))).toBe(true);
      expect(fs.existsSync(path.join(h.config.dataDir, 'local-intelligence', 'verified-here.json'))).toBe(false);

      // prove nothing was sent to the model (only /health and /props)
      const hitPaths = fs.readFileSync(hitLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      expect(hitPaths.every((p) => p === '/health' || p === '/props')).toBe(true);
      expect(hitPaths).toContain('/health');
      expect(hitPaths).toContain('/props');

      // evidence route reports verifiedHere: false and an honest "Started on this PC" sheet naming file & repo
      const ev = await call(h.app, 'GET', `/api/local/models/evidence?repo=${encodeURIComponent(REPO)}&sha256=${sha(Q8)}`, undefined, owner);
      expect(ev.status).toBe(200);
      expect(ev.json.verifiedHere).toBe(false);
      expect(ev.json.sources[0]).toMatchObject({ kind: 'started', title: 'Started on this PC', card: 'NVIDIA GeForce RTX 4080 SUPER', source: 'Lattice Aspect on this PC' });
      const lines = ev.json.sources[0].lines.join(' ');
      expect(lines).toContain('answered /health and /props, serving 65,536 tokens');
      expect(lines).toContain('Whether every layer was on the card and whether memory spilled were not checked; speed was not measured.');
      expect(lines).toContain(`File: Tiny-8B-Q8_0.gguf (${REPO}).`);

      // L1: querying another repo with the same filename NEVER matches this repo's start record
      const crossRepo = await call(h.app, 'GET', '/api/local/models/evidence?repo=other/Different-GGUF&file=Tiny-8B-Q8_0.gguf', undefined, owner);
      expect(crossRepo.status).toBe(200);
      expect(crossRepo.json.verifiedHere).toBe(false);
      expect(crossRepo.json.sources).toEqual([]);
      // matching repo + file returns the start sheet
      const sameRepo = await call(h.app, 'GET', `/api/local/models/evidence?repo=${encodeURIComponent(REPO)}&file=Tiny-8B-Q8_0.gguf`, undefined, owner);
      expect(sameRepo.json.sources[0]).toMatchObject({ kind: 'started', title: 'Started on this PC' });

      // H1: opening the repo does NOT promote to verified-working; verdict stays estimate while sources show the start sheet
      const opened = await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, owner);
      expect(opened.status).toBe(200);
      expect(opened.json.assessment.verdict).toBe('likely-compatible');
      expect(opened.json.assessment.verdict).not.toBe('verified-working');
      expect(opened.json.assessment.says).not.toContain('Verified on this PC');
      expect(opened.json.assessment.sources.some((x: { kind: string; title: string }) => x.kind === 'started' && x.title === 'Started on this PC')).toBe(true);
      await profiles.stop(created.profile.id);
    } finally {
      await profiles.shutdown();
    }
  }, 30_000);

  it('H1 probe: a 32 GiB model on the 16 GiB card stays "Too large" after a recorded start on the page, for agents, for voice, and in Compare', async () => {
    const { h, owner } = await setup();
    // Before: Huge-70B (32 GiB) on 16 GiB RTX 4080 SUPER is "Too large for this PC"
    const before = await call(h.app, 'POST', '/api/local/models/hub/open', { repo: HUGE }, owner);
    expect(before.status).toBe(200);
    expect(before.json.assessment).toMatchObject({ verdict: 'insufficient-resources', says: 'Too large for this PC' });
    expect(before.json.assessment.launch?.blocked).toBe(true);

    // Record exactly what a healthy start records (65,536 tokens on RTX 4080 SUPER)
    localAssessor(h.ctx).intelligence.recordLocalStart({
      modelId: 'huge-70b',
      repo: HUGE,
      fileName: 'Huge-70B-Q4_K_M.gguf',
      fileBytes: 32 * GIB,
      quantization: 'Q4_K_M',
      gpuName: 'NVIDIA GeForce RTX 4080 SUPER',
      gpuVendor: 'nvidia',
      gpuDeviceId: '2702',
      vramGiB: 16,
      osFamily: 'windows',
      backend: 'vulkan',
      build: 'b12395',
      kvCacheType: 'f16',
      flashAttention: 'auto',
      slots: 4,
      requestedContextTokens: 65536,
      servedContextTokens: 65536,
    });

    // 1. Page open: still "Too large for this PC", blocked, never verified-working; sources honestly show Started on this PC
    const afterPage = await call(h.app, 'POST', '/api/local/models/hub/open', { repo: HUGE }, owner);
    expect(afterPage.json.assessment).toMatchObject({ verdict: 'insufficient-resources', says: 'Too large for this PC' });
    expect(afterPage.json.assessment.launch?.blocked).toBe(true);
    expect(afterPage.json.assessment.sources.some((x: { kind: string; title: string }) => x.kind === 'started' && x.title === 'Started on this PC')).toBe(true);

    // 2. Agent local_models_open: still too large
    const session = { id: 'm-h1', provider: 'claude', config: { access: 'standard', approvals: 'scoped', role: 'review', policy: 'review', network: 'on' } } as unknown as ManagedSession;
    const managed = h.ctx.agents.managed!, own = managed.get.bind(managed);
    managed.get = ((id: string) => (id === session.id ? session : own(id))) as typeof managed.get;
    const openTool = localModelToolsFor(h.ctx, session, { networkGranted: true }).find((t) => t.name === 'local_models_open')!;
    const agentOpen = JSON.parse(String(await openTool.run({ repo: HUGE }, { callId: 'c-h1', signal: new AbortController().signal })));
    expect(agentOpen.can_run.verdict).toBe('insufficient-resources');
    expect(agentOpen.can_run.says).toBe('Too large for this PC');

    // 3. Voice local_models_open: still "too large for this PC", never "verified on this PC"
    const voiceOpen = LOCAL_ACTIONS.find((x) => x.name === 'local_models_open')!;
    const voiceRes = await voiceOpen.run({ ctx: h.ctx, now: Date.now, scrub: (x) => x } as never, { repo: HUGE });
    expect(voiceRes.say).toMatch(/too large for this PC/i);
    expect(voiceRes.say).not.toMatch(/verified on this PC/i);

    // 4. Compare [Tiny-8B, Huge-70B] on page, agent, and voice: Tiny-8B ranks #1, Huge-70B ranks #2
    const cmpPage = await call(h.app, 'POST', '/api/local/models/hub/compare', { targets: [HUGE, REPO] }, owner);
    expect(cmpPage.json.items.map((x: { rank: number; repo: string }) => [x.rank, x.repo])).toEqual([[1, REPO], [2, HUGE]]);
    const cmpTool = localModelToolsFor(h.ctx, session, { networkGranted: true }).find((t) => t.name === 'local_models_compare')!;
    const agentCmp = JSON.parse(String(await cmpTool.run({ targets: [HUGE, REPO] }, { callId: 'c-h1c', signal: new AbortController().signal })));
    expect(agentCmp.models.map((m: { rank: number; repo: string }) => [m.rank, m.repo])).toEqual([[1, REPO], [2, HUGE]]);
    const voiceCmp = LOCAL_ACTIONS.find((x) => x.name === 'local_models_compare')!;
    const vCmpRes = await voiceCmp.run({ ctx: h.ctx, now: Date.now, scrub: (x) => x } as never, { targets: [HUGE, REPO] });
    expect(vCmpRes.say).toMatch(/1\. Tiny-8B-GGUF/);
    expect(vCmpRes.say).toContain('too large for this PC');
  }, 30_000);

  it('M1 probe: a starts.json copied from another PC reads as "Started on another PC", never "Started on this PC" or Verified', async () => {
    const { h, owner } = await setup();
    const otherDir = path.join(h.config.dataDir, 'other-pc-data');
    const otherStore = new LocalIntelligenceStore({ dataDir: otherDir });
    otherStore.recordLocalStart({
      modelId: 'tiny-8b',
      repo: REPO,
      fileName: 'Tiny-8B-Q8_0.gguf',
      sha256: sha(Q8),
      fileBytes: Q8.length,
      quantization: 'Q8_0',
      gpuName: 'NVIDIA GeForce RTX 4080 SUPER',
      gpuVendor: 'nvidia',
      gpuDeviceId: '2702',
      vramGiB: 16,
      osFamily: 'windows',
      backend: 'vulkan',
      build: 'b12395',
      kvCacheType: 'f16',
      flashAttention: 'auto',
      slots: 4,
      requestedContextTokens: 65536,
      servedContextTokens: 65536,
    });
    // Copy the other PC's starts.json into both local-starts/ and local-intelligence/
    const startsDir = path.join(h.config.dataDir, 'local-starts');
    fs.mkdirSync(startsDir, { recursive: true });
    fs.copyFileSync(path.join(otherDir, 'local-starts', 'starts.json'), path.join(startsDir, 'starts.json'));
    const intelDir = path.join(h.config.dataDir, 'local-intelligence');
    fs.mkdirSync(intelDir, { recursive: true });
    fs.copyFileSync(path.join(otherDir, 'local-starts', 'starts.json'), path.join(intelDir, 'verified-here.json'));
    localAssessor(h.ctx).intelligence.invalidate();

    const ev = await call(h.app, 'GET', `/api/local/models/evidence?repo=${encodeURIComponent(REPO)}&sha256=${sha(Q8)}`, undefined, owner);
    expect(ev.status).toBe(200);
    expect(ev.json.verifiedHere).toBe(false);
    expect(ev.json.sources[0]).toMatchObject({ kind: 'started', title: 'Started on another PC' });
    expect(ev.json.sources[0].lines.join(' ')).toContain('another PC');
    expect(ev.json.sources.some((x: { title: string }) => x.title === 'Started on this PC' || x.title === 'Verified on this PC')).toBe(false);

    const opened = await call(h.app, 'POST', '/api/local/models/hub/open', { repo: REPO }, owner);
    expect(opened.json.assessment.verdict).toBe('likely-compatible');
    expect(opened.json.assessment.verdict).not.toBe('verified-working');
  }, 20_000);
});
