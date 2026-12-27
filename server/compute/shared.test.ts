import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { StudioItem } from '../../shared/local-media-studio.js';
import { RECIPES } from '../../shared/local-media-recipes.js';
import { ENGINE_UNIT } from '../../shared/machines.js';
import { localEndpoint, listModels, streamChat } from '../agents/managed/local-client.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot, waitFor } from '../collab/binding/__tests__/harness.js';
import { ShareTestEngine, stopAll } from '../collab/share/__tests__/harness.js';
import { LocalMedia } from '../local-media/service.js';
import { Machines } from '../machines/service.js';
import { resolveTarget, spawnSsh } from '../machines/ssh.js';
import type { DoorModel } from './door.js';
import { SharedCompute, type ComputeCollab } from './shared.js';

/**
 * Two people, each with their own Lattice Aspect: the owner shares computers with Sam through a shared project, and Sam's agents
 * and Creative Studio use them (docs/SHARED-COMPUTE.md). Real engines, the real door and the real Studio on both sides. The
 * workstation is the stand-in for ssh and the ComfyUI behind it; the model server is a small stand-in too.
 *
 * Caps: 2 libp2p nodes, 127.0.0.1 only, everything closed in afterAll.
 */
const Z = RECIPES.find((r) => r.id.startsWith('z-image'))!, H3 = RECIPES.find((r) => r.kind === 'video')!;
const COMFY = { unit: ENGINE_UNIT, label: 'Pictures and video', kind: 'comfyui', port: 8188, state: 'running' }, QWEN = { unit: 'qwen.service', label: 'Qwen4 35B', kind: 'strata', port: 8095, state: 'stopped' };
const ENGINE = { state: 'ready', version: '0.49.0', card: { name: 'Radeon AI PRO R9700', memoryMib: 32624 }, freeBytes: 1.5e12, models: Z.files.map((f) => ({ folder: f.folder, name: f.name, bytes: f.bytes! })) };
const PICTURE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const caps = new Caps(3), LAPTOP = 'my-workstation';
interface There { comfy?: Record<string, unknown> & { sent?: number; graph?: unknown; interrupted?: boolean }; cleaned?: unknown[] }
let dir: string, there: string, project: string, sam: string, robin: string, a: ShareTestEngine, b: ShareTestEngine, machines: Machines, robins: LocalMedia, sams: LocalMedia, owner: SharedCompute, guest: SharedCompute, model: http.Server;
let asked: Array<Record<string, unknown>> = [], holdWords = false;
const read = () => JSON.parse(fs.readFileSync(path.join(there, 'state.json'), 'utf8')) as There;
const edit = (fn: (s: There) => void) => { const s = read(), to = path.join(there, 'state.json'); fn(s); fs.writeFileSync(`${to}.edit`, JSON.stringify(s)); fs.renameSync(`${to}.edit`, to); };
const until = async <T>(what: () => T | Promise<T>, name: string, ms = 12_000): Promise<NonNullable<T>> => { const end = Date.now() + ms; for (;;) { const v = await what(); if (v) return v as NonNullable<T>; if (Date.now() > end) throw Error(`waited too long for ${name}`); await new Promise((r) => setTimeout(r, 25)); } };

const collabOf = (e: () => ShareTestEngine, me: () => string): ComputeCollab => ({
  projects: () => [project],
  members: async () => ({ me: me(), device: e().internals.node!.peerId, people: [{ personId: robin, name: 'Robin', active: true }, { personId: sam, name: 'Sam', active: true }] }),
  ask: async (op, body) => {
    const r = await e().request(op, body) as { ok: boolean; code?: string; message?: string; durability?: string };
    if (!r.ok) throw Object.assign(Error(r.message), { code: r.code!.toUpperCase().replace('-', '_') });
    if (r.durability === 'rejected') throw Object.assign(Error('refused'), { code: r.code!.toUpperCase().replace('-', '_') });
    return r as never;
  },
});
/** What Sam sees once the project and the door were asked again. */
const samSees = async () => { guest.touch(); await guest.tick(); return guest.report(project); };
const place = () => sams.shared.places().find((p) => p.label.includes(LAPTOP))?.id;
const item = async (id: string): Promise<StudioItem | undefined> => { const r = await sams.studioReport(place()); return [r.current, ...r.results].find((x) => x?.id === id); };
const ended = (id: string) => until(() => { const i = sams.shared.made().map((s) => s.item(id)).find(Boolean); return i && !['preparing', 'running'].includes(i.state) ? i : undefined; }, 'the run to end');
const create = (more: Record<string, unknown> = {}) => sams.studioOn(place()).create({ recipe: Z.id, values: { prompt: 'a red kite' }, ...more });
const letSam = (jobs: Array<'text' | 'picture' | 'video'>, computers: 'all' | string[]) => owner.let(project, { personId: sam, jobs, computers });

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-shared-')); there = path.join(dir, 'there'); fs.mkdirSync(there);
  const script = path.join(dir, 'ssh.mjs');
  fs.writeFileSync(script, `import { standIn } from ${JSON.stringify(pathToFileURL(path.resolve('server/machines/standin/ssh.mjs')).href)};\nstandIn(${JSON.stringify(there)});\n`);
  const env = { ...process.env, AGENTIC_OS_SSH_STANDIN: script };
  fs.writeFileSync(path.join(there, 'state.json'), JSON.stringify({ servers: [QWEN, COMFY], engine: ENGINE }));
  model = http.createServer((req, res) => {
    if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ object: 'list', data: [{ id: '/home/robin/models/qwen4-35b.gguf', meta: { n_ctx: 262144 } }] })); return; }
    if (req.url !== '/v1/chat/completions') { res.statusCode = req.url === '/health' ? 200 : 404; res.end('{}'); return; }
    const parts: Buffer[] = [];
    req.on('data', (d: Buffer) => parts.push(d)).on('end', () => {
      asked.push({ ...JSON.parse(Buffer.concat(parts).toString()) as Record<string, unknown>, headers: req.headers });
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello ' } }] })}\n\n`);
      if (!holdWords) res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Sam' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));

  const tp = makePerson('Robin'), sp = makePerson('Sam'), [td, sd] = await Promise.all([makeDevice(tp), makeDevice(sp)]);
  robin = tp.key.personId; sam = sp.key.personId;
  a = await ShareTestEngine.start('cs-robin', testRoot('cs-a'), caps); b = await ShareTestEngine.start('cs-sam', testRoot('cs-b'), caps);
  for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
  await a.provide(td); await b.provide(sd);
  project = (await a.ok('project.create', { name: 'Field station' })).projectId;
  await b.ok('project.join', { text: (await a.ok('project.invite', { projectId: project as never, role: 'contributor', internet: false })).text });
  await waitFor(() => b.replica(project as never).state === 'connected', 20_000, 'Sam connected');

  machines = new Machines({ dataDir: path.join(dir, 'robin'), home: dir, spawn: spawnSsh(env), resolve: (s, h) => resolveTarget(s, h, env), retryMs: [30], beatMs: 60_000, settleMs: 0, changed: () => robins?.away.sync() });
  robins = new LocalMedia({ dataDir: path.join(dir, 'robin'), machines: () => machines, followEveryMs: 25, minuteMs: 60_000, find: { roots: [] } });
  await machines.add({ ssh: LAPTOP }); await machines.installHelper(LAPTOP); await machines.choose(LAPTOP, { units: ['qwen.service'] });
  const models = (): DoorModel[] => [{ id: 'strata', label: 'Strata', baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}`, healthPath: '/health', startTimeoutSec: 30, computer: 'pc' }];
  owner = new SharedCompute({ dataDir: path.join(dir, 'robin'), collab: () => collabOf(() => a, () => robin), computers: () => [{ id: 'pc', label: 'This PC' }, ...machines.names()], models, media: () => robins, changed: () => undefined });
  guest = new SharedCompute({ dataDir: path.join(dir, 'sam'), collab: () => collabOf(() => b, () => sam), computers: () => [{ id: 'pc', label: 'This PC' }], models: () => [], media: () => sams, changed: () => undefined, settled: () => sams.shared.sync() });
  sams = new LocalMedia({ dataDir: path.join(dir, 'sam'), shared: { places: () => guest.places(), look: (id) => guest.lookAt(id) }, followEveryMs: 25, minuteMs: 60_000, find: { roots: [] } });
  await owner.tick(); await guest.tick();
}, 90_000);
afterAll(async () => {
  owner?.shutdown(); guest?.shutdown(); await sams?.shutdown(); await robins?.shutdown(); await machines?.close(); await stopAll();
  model?.closeAllConnections(); model?.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}, 30_000);
beforeEach(() => { asked = []; holdWords = false; edit((s) => { s.comfy = {}; s.cleaned = undefined; }); });

describe('a computer Robin lets Sam use', { timeout: 60_000 }, () => {
  it('is nothing to Sam until Robin names him, and then only what Robin chose', async () => {
    expect((await samSees()).shared).toEqual([]);
    const now = await letSam(['picture'], [LAPTOP]);
    expect(now.people).toEqual([{ personId: sam, jobs: ['picture'], computers: [LAPTOP] }]);
    expect(now.computers).toMatchObject([{ id: 'pc', text: ['Strata'], pictures: false }, { id: LAPTOP, card: 'Radeon AI PRO R9700', pictures: true }]);
    const shared = await until(async () => { const s = (await samSees()).shared[0]; return s?.state === 'ready' ? s : undefined; }, 'the shared computer');
    expect(shared).toMatchObject({ personId: robin, jobs: ['picture'], offer: { places: [{ label: LAPTOP, ready: true, card: 'Radeon AI PRO R9700' }], text: [] } });
    // nothing of the owner's machine in it: no address, no folder, no unit
    expect(JSON.stringify(shared)).not.toMatch(/127\.0\.0\.1|8188|\.service|[A-Z]:\\|\/home/);
    expect(guest.endpoints()).toEqual([]);
    const r = await sams.studioReport(place());
    expect(r.places!.map((p) => [p.label, p.kind, p.ready])).toEqual([['This PC', 'pc', true], [`Robin’s ${LAPTOP}`, 'shared', true]]);
    // pictures only: the video model is not offered there, and it is refused by the owner’s PC whatever Sam's sends
    expect(r.recipes.map((x) => [x.recipe.id, x.readiness])).toEqual([[Z.id, 'ready']]);
    await expect(sams.studioOn(place()).create({ recipe: H3.id, values: { prompt: 'waves' } })).rejects.toThrow();
  });

  it('makes a picture there, brings it to Sam and leaves nothing with Robin', async () => {
    const made = await ended((await create({ picture: { bytes: PICTURE }, strength: 0.5 })).id);
    expect(made).toMatchObject({ state: 'done', profileName: `Robin’s ${LAPTOP}`, files: [{ kind: 'image' }] });
    expect(fs.readFileSync(made.files[0]!.path!)).toEqual(Buffer.from(PICTURE, 'base64'));
    expect(made.files[0]!.path!.startsWith(path.join(dir, 'sam'))).toBe(true);
    // the workflow is the shipped one, made on the owner’s PC from the settings Sam sent
    expect(JSON.stringify(read().comfy!.graph)).toContain('a red kite');
    await until(() => !robins.generate.guestRuns().length && read().cleaned?.length, 'Robin’s PC to have cleared it away');
    expect(robins.studio.report().results).toEqual([]);
    const left = fs.readdirSync(path.join(dir, 'robin', 'local-media'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && /\.(png|part)$/.test(f.name));
    expect(left).toEqual([]);
    expect(owner.report(project).work).toEqual([]);
  });

  it('shows Robin what runs for whom, and Stop ends it on both sides', async () => {
    edit((s) => { s.comfy = { pause: true }; });
    const { id } = await create();
    const work = await until(() => owner.report(project).work.find((w) => w.state === 'making'), 'the work on Robin’s page');
    expect(work).toMatchObject({ personId: sam, kind: 'picture', what: Z.model, where: LAPTOP });
    await until(() => read().comfy!.sent, 'ComfyUI to have it');
    await owner.stopWork(work.id);
    expect(await ended(id)).toMatchObject({ state: 'stopped' });
    expect(read().comfy!.interrupted).toBe(true);
    expect((await item(id))?.files ?? []).toEqual([]);
  });

  it('waits while Robin makes something there himself', async () => {
    edit((s) => { s.comfy = { pause: true }; });
    const his = robins.studioOn(robins.away.places()[0]!.id), mine = await his.create({ recipe: Z.id, values: { prompt: 'a lighthouse' } });
    await until(() => read().comfy!.sent === 1, 'Robin’s own to run');
    const { id } = await create();
    await until(() => owner.report(project).work.some((w) => w.state === 'waiting'), 'Sam’s to wait');
    await until(async () => (await item(id))?.note?.includes('Its owner is using it'), 'Sam to be told');
    expect(read().comfy!.sent).toBe(1);
    edit((s) => { s.comfy = { ...s.comfy, pause: false }; });
    await until(() => his.item(mine.id)?.state === 'done', 'Robin’s own to end');
    expect((await ended(id)).state).toBe('done');
    expect(robins.away.made()[0]!.report().results.map((r) => r.prompt)).toEqual(['a lighthouse']);
  });

  it('answers Sam’s agent from the model on Robin’s PC, and only from what a model needs', async () => {
    await letSam(['text'], 'all');
    const e = await until(async () => { await samSees(); return guest.endpoints()[0]; }, 'the shared model');
    expect(e.label).toBe('Strata (Robin)');
    const at = localEndpoint(e.baseUrl, 'NONE', {}, e.label), [m] = await listModels(at);
    expect(m).toMatchObject({ id: 'qwen4-35b.gguf', context: 262144 });
    expect((await fetch(`${at.origin}/health`)).status).toBe(200);
    let said = '';
    const r = await streamChat(at, { model: m!.id, messages: [{ role: 'user', content: 'Hi' }] as never, tools: [{ type: 'function', function: { name: 'read_file', description: 'Read', parameters: { type: 'object' } } }] }, { text: (d) => { said += d; } }, AbortSignal.timeout(10_000));
    expect([said, r.content]).toEqual(['Hello Sam', 'Hello Sam']);
    expect(asked[0]).toMatchObject({ model: '/home/robin/models/qwen4-35b.gguf', messages: [{ role: 'user', content: 'Hi' }], tools: [{ function: { name: 'read_file' } }] });
    expect(JSON.stringify(asked[0]!.headers)).not.toMatch(/x-lattice/);
    // pictures were taken away with the same press
    expect(sams.shared.places()).toEqual([]);
    // the port on Sam's PC is no use to another program there
    expect((await fetch(`http://127.0.0.1:${new URL(e.baseUrl).port}/offer`)).status).toBe(403);
  });

  it('ends at once when Robin takes it back, with words that say so', async () => {
    holdWords = true;
    const e = guest.endpoints()[0]!, at = localEndpoint(e.baseUrl, 'NONE', {}, e.label);
    const words = streamChat(at, { model: 'qwen4-35b.gguf', messages: [{ role: 'user', content: 'Go on' }] as never }, { text: () => undefined }, AbortSignal.timeout(20_000)).then(() => 'answered', () => 'ended');
    await until(() => owner.report(project).work.some((w) => w.kind === 'text' && w.state === 'making'), 'the words on Robin’s page');
    await letSam([], 'all');
    expect(await words).toBe('ended');
    expect(owner.report(project)).toMatchObject({ people: [], work: [] });
    await until(async () => !(await samSees()).shared.length, 'the share to be gone for Sam');
    expect(guest.endpoints()).toEqual([]);
    expect(guest.serverState(e.id)).toMatchObject({ state: 'not-running', canStart: false, detail: expect.stringContaining('isn’t shared with you any more') });
  });

  it('ends a picture under way when Robin takes it back', async () => {
    await letSam(['picture', 'video'], [LAPTOP]);
    await until(async () => { await samSees(); return place(); }, 'the shared computer again');
    edit((s) => { s.comfy = { pause: true }; });
    const { id } = await create(), studio = sams.shared.made()[0]!;
    await until(() => read().comfy!.sent, 'ComfyUI to have it');
    await letSam([], 'all');
    await until(async () => { await samSees(); return studio.item(id)?.state !== 'running'; }, 'Sam’s to end');
    expect(studio.item(id)).toMatchObject({ state: 'failed', failure: 'That computer isn’t shared with you any more.' });
    await until(() => read().comfy!.interrupted && !robins.generate.guestRuns().length, 'it to end on the workstation');
  });
});
