import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { call, ownerAct, pageCookieOf, testApp } from './helpers.js';
import { StandInProtector } from './fixtures/stand-in-protector.js';
import { collaborationModule } from '../collab/module.js';
import { CollabService } from '../collab/service.js';
import { CHEAP, STAND_IN_INTERFACES, rk, until } from '../collab/projects/__tests__/standin.js';
import { LocalMedia } from '../local-media/service.js';
import { attachStudioShare } from '../local-media/share.js';
import { shownValues, type StudioValues } from '../../shared/local-media-recipes.js';
import { Z_IMAGE_TURBO } from '../../shared/local-media-recipe-zimage.js';
import { MEDIA_FILE_VERSION } from '../../shared/local-media.js';

/**
 * Sharing what you make, between two installations (2026-11-23): the Shared projects code's own two-app pattern
 * (server/collab/projects/__tests__/two-apps.test.ts: two real service contexts in one test process, each with its own
 * temporary data folder and its own real engine, on 127.0.0.1). App A (the owner) shares a project and B joins it as a
 * contributor; then A shares a Creative Studio picture to it with one press. B, the second participant, receives exactly
 * one artifact (its name, path and note, its bytes verified and served by Shared projects' own preview) and exactly one
 * message in the project's conversation, and reaches nothing of A's: not A's Studio, gallery, result files or folders.
 *
 * A's picture is a finished Studio run as its run store keeps it (runs.json beside an added install's output file), so no
 * ComfyUI runs. Caps: at most 3 engine processes in this file (it starts 2), each started through `counted`, ended through
 * its handle and then by its pid in afterEach, and checked gone; every wait has its own limit; this PC's addresses are a
 * stand-in naming only 127.0.0.1, so nothing listens beyond this PC; nearby discovery is never turned on; DPAPI is a
 * stand-in.
 */

const MAX_PROCESSES = 3;
let started = 0;
const children: ChildProcess[] = [];
const services: CollabService[] = [];
const medias: LocalMedia[] = [];
const temps: string[] = [];
const exited = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;

function counted(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  if (started >= MAX_PROCESSES) throw new Error(`test cap: at most ${MAX_PROCESSES} engine processes in this file`);
  started += 1;
  const child = spawn(command, [...args], options);
  children.push(child);
  return child;
}

afterEach(async () => {
  for (const m of medias.splice(0)) await m.shutdown().catch(() => undefined);
  for (const s of services.splice(0)) await s.stop().catch(() => undefined);
  for (const c of children) if (!exited(c)) { try { c.kill(); } catch { /* gone */ } }
  // judged by the exit Node saw through its own handle, never by the number, which another process may hold once that exit
  // has let it go (open fault 2, 2026-11-23)
  for (const c of children) await until(() => exited(c), 6_000, `process ${c.pid} to exit`).catch(() => undefined);
  for (const c of children.splice(0)) expect([c.pid, exited(c)]).toEqual([c.pid, true]);
  for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
}, 40_000);
afterAll(() => { expect(started).toBeLessThanOrEqual(MAX_PROCESSES); });

const LOOPBACK_ONLY = STAND_IN_INTERFACES.filter((i) => i.address === '127.0.0.1');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
/** A real 1 × 1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function app(name: string) {
  const h = testApp();
  const service = new CollabService({
    dataDir: h.config.dataDir,
    identity: { protector: new StandInProtector(`user-${name}`), backupCost: CHEAP },
    supervisor: { spawn: counted, requireJob: false, readyMs: 20_000, helloMs: 20_000, heartbeatMs: 1000, stopMs: 4000, killMs: 3000 },
    interfaces: () => LOOPBACK_ONLY.map((i) => ({ ...i })),
    changeWindowMs: 20,
  });
  services.push(service);
  h.ctx.collab = service;
  collaborationModule.start!(h.ctx, { real: true });
  const act = async (method: string, url: string, body?: unknown) => {
    const response = await call(h.app, method, url, body, ownerAct(h.ctx));
    // A grouped run returned 503 during setup. Preserve the failing operation
    // and engine state without printing the invitation or either identity.
    if (response.status >= 500) {
      const code = response.json?.code;
      const reason = typeof code === 'string' && /^[A-Z_]{1,60}$/.test(code) ? code : 'no error code';
      throw new Error(`Peer ${name} ${method} ${url} returned ${response.status} (${reason}), engine ${service.status().state}.`);
    }
    return response;
  };
  const get = (url: string) => call(h.app, 'GET', url);
  return { ...h, service, act, get };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = (server.address() as net.AddressInfo).port; server.close(() => resolve(port)); });
  });
}

/** A finished Creative Studio picture in app A, as the run store keeps one: an added install, its output file, runs.json. */
async function seedPicture(x: Awaited<ReturnType<typeof app>>, prompt: string): Promise<{ runId: string; file: string; outputDir: string }> {
  await x.ctx.localMedia?.shutdown();
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lat-')), root = path.join(dir, 'ComfyUI_windows_portable');
  temps.push(dir);
  const put = (file: string, data: string | Buffer) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };
  put(path.join(root, 'python_embeded', 'python.exe'), 'not a real python');
  put(path.join(root, 'ComfyUI', 'main.py'), '# stand-in main.py\n');
  fs.mkdirSync(path.join(root, 'ComfyUI', 'comfy'), { recursive: true });
  put(path.join(root, 'ComfyUI', 'comfyui_version.py'), '__version__ = "0.42.1"\n');
  const first = new LocalMedia({ dataDir: x.config.dataDir, pause: x.ctx.pause, commandLineOf: async () => null, guardEveryMs: 60_000 });
  await first.addInstalls({ folder: root });
  const install = first.report().installs[0]!.install.id;
  await first.shutdown();
  const outputDir = path.join(root, 'ComfyUI', 'output', 'studio'), file = path.join(outputDir, 'Z_Image_Turbo_00001_.png');
  put(file, PNG);
  const values: StudioValues = { prompt, shape: 'square', size: 'standard', seed: 7 };
  const at = new Date(Date.now() - 60_000).toISOString();
  const run = {
    id: 'a1b2c3d4', profile: 'b1b2b3b4', profileName: 'ComfyUI', install, workflow: Z_IMAGE_TURBO.id, workflowName: Z_IMAGE_TURBO.name, state: 'done', startedAt: at, endedAt: new Date().toISOString(), seconds: 6,
    limitMin: 20, settings: [], files: [{ filename: 'Z_Image_Turbo_00001_.png', subfolder: 'studio', type: 'output', node: '9', kind: 'image' }],
    studio: { recipe: Z_IMAGE_TURBO.id, recipeName: Z_IMAGE_TURBO.name, kind: 'image', prompt, values, shown: shownValues(Z_IMAGE_TURBO, values), requestedAt: at },
  };
  put(path.join(x.config.dataDir, 'local-media', 'runs.json'), JSON.stringify({ version: MEDIA_FILE_VERSION, runs: [run] }));
  const media = new LocalMedia({ dataDir: x.config.dataDir, pause: x.ctx.pause, commandLineOf: async () => null, guardEveryMs: 60_000 });
  medias.push(media);
  x.ctx.localMedia = media;
  attachStudioShare(x.ctx);
  expect({ results: media.studio.report().results.map((r) => r.id), problems: media.generate.report().problems ?? [] }).toEqual({ results: [run.id], problems: [] });
  return { runId: run.id, file, outputDir };
}

describe('a shared picture reaches a second installation, and nothing else of the owner\'s does', () => {
  it('A shares a Studio picture with one press; B receives one artifact with its bytes and one room message, and reaches nothing of A\'s', { timeout: 180_000 }, async () => {
    const a = await app('a'), b = await app('b');
    await until(() => a.service.status().state === 'ready' && b.service.status().state === 'ready', 25_000, 'both engines ready');
    expect((await a.act('POST', '/api/collab/identity/create', { displayName: 'Ada' })).status).toBe(200);
    expect((await b.act('POST', '/api/collab/identity/create', { displayName: 'Ben' })).status).toBe(200);
    const port = await freePort();
    expect((await a.act('POST', '/api/collab/connection', { lan: { enabled: true, addresses: ['127.0.0.1'], port }, nearby: false, relayOnly: false, relays: [], rendezvous: null })).status).toBe(200);
    const folderA = fs.mkdtempSync(path.join(a.root, 'garden-'));
    const local = (await a.act('POST', '/api/projects', { name: 'Garden plans', rootPath: folderA })).json;
    const projectId: string = (await a.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json.projectId;
    const { text } = (await a.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'contributor', route: { kind: 'lan', addresses: ['127.0.0.1'] }, requestKey: rk() })).json;
    const folderB = path.join(b.root, 'garden-joined');
    expect((await b.act('POST', '/api/collab/join', { text, destination: { kind: 'new', name: 'Garden plans', folder: folderB }, requestKey: rk() })).status).toBe(200);
    await until(async () => { const p = (await b.get(`/api/collab/projects/${projectId}`)).json; return p.state === 'connected' && p.members === 2; }, 45_000, 'B connected with two members');

    // A: the picture, and one press of Share to a project…
    const { runId, file, outputDir } = await seedPicture(a, 'A red fox sitting in fresh snow by a pine.');
    expect((await a.get('/api/local-media/studio/share')).json.projects).toEqual([{ projectId, name: 'Garden plans', canShare: true }]);
    const shared = await a.act('POST', `/api/local-media/studio/results/${runId}/share`, { projectId });
    expect([shared.status, shared.json?.error]).toEqual([200, undefined]);
    expect(shared.json).toMatchObject({ projectId, path: 'Creative Studio/Z_Image_Turbo_00001_.png', by: { kind: 'owner' }, durability: 'accepted', messageId: expect.any(String) });

    // B: exactly one artifact, as A shared it
    const base = `/api/collab/projects/${projectId}`;
    await until(async () => ((await b.get(`${base}/artifacts`)).json?.artifacts ?? []).length > 0, 30_000, 'the artifact at B');
    const listed = (await b.get(`${base}/artifacts`)).json;
    expect(listed.total).toBe(1);
    const art = listed.artifacts[0];
    expect(art).toMatchObject({ artifactId: shared.json.artifactId, path: 'Creative Studio/Z_Image_Turbo_00001_.png', name: 'Z_Image_Turbo_00001_.png', kind: 'file', scopeId: 'project' });
    expect(art.head).toMatchObject({ hash: sha(PNG), length: PNG.length, mediaType: 'image/png' });
    expect(art.head.note).toContain('Description: A red fox sitting in fresh snow by a pine.');
    expect(art.head.note).toContain('Model: Z-Image Turbo · text to image');
    expect(art.head.note).toContain('Made by: the person who shared it, in Creative Studio');
    const aPerson = (await a.get('/api/collab/identity')).json.personId as string;
    expect(art.head.author.personId).toBe(aPerson);
    // its bytes reach B through the project's own transfer and are served by Shared projects' own preview, verified
    await until(async () => (await b.get(`${base}/artifacts/${art.artifactId}`)).json?.versions?.[0]?.availability === 'available', 30_000, 'the bytes at B');
    const preview = await b.app.request(`http://127.0.0.1:4871${base}/artifacts/${art.artifactId}/versions/${art.headId}/preview`, { headers: { cookie: pageCookieOf(b.ctx) } });
    expect([preview.status, preview.headers.get('content-type')]).toEqual([200, 'image/png']);
    expect(sha(Buffer.from(await preview.arrayBuffer()))).toBe(sha(PNG));
    const got = await b.get(`${base}/artifacts/${art.artifactId}`);
    expect(got.json.versions).toHaveLength(1);

    // B: exactly one message in the project's conversation, from A, naming the artifact
    await until(async () => ((await b.get(`${base}/room/conversations/main/messages`)).json?.messages ?? []).length > 0, 30_000, 'the message at B');
    const messages = (await b.get(`${base}/room/conversations/main/messages`)).json.messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ author: { personId: aPerson }, body: 'New picture ready: “A red fox sitting in fresh snow by a pine.” (Z-Image Turbo · text to image). It is in this project\'s artifacts as Creative Studio/Z_Image_Turbo_00001_.png.', mentions: { people: [], agents: [] }, mentionsMe: false });

    // nothing of A's local side in anything B received
    const received = JSON.stringify([listed, got.json, messages]);
    for (const p of [a.config.dataDir, a.root, outputDir, folderA, file]) expect(received).not.toContain(p.replace(/\\/g, '\\\\'));
    // B reaches nothing of A's Studio: its own gallery is empty, and A's run id names nothing on B
    expect((await b.get('/api/local-media/studio')).json.results).toEqual([]);
    expect((await b.get(`/api/local-media/studio/results/${runId}/file?i=0`)).status).toBe(404);
    expect((await b.get('/api/local-media/studio/share')).json).toMatchObject({ collab: true, shares: [], auto: null });
    expect((await b.act('POST', `/api/local-media/studio/results/${runId}/share`, { projectId })).status).toBe(404);
    // A's own record of it, and nothing more sent on a second press
    expect((await a.act('POST', `/api/local-media/studio/results/${runId}/share`, { projectId })).json).toEqual(shared.json);
    await new Promise((r) => setTimeout(r, 500));
    expect(((await b.get(`${base}/room/conversations/main/messages`)).json.messages as unknown[]).length).toBe(1);
    expect((await b.get(`${base}/artifacts`)).json.total).toBe(1);

    await a.service.stop();
    await b.service.stop();
    expect(started).toBe(2);
  });
});
