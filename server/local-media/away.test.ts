import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RECIPES } from '../../shared/local-media-recipes.js';
import type { StudioItem } from '../../shared/local-media-studio.js';
import { ENGINE_UNIT, type StartQuestion } from '../../shared/machines.js';
import { Machines } from '../machines/service.js';
import { resolveTarget, spawnSsh } from '../machines/ssh.js';
import { LocalMedia } from './service.js';

/** Creative Studio on another computer, through the stand-in for ssh and the ComfyUI behind it. No network, no graphics card. */
const Z = RECIPES.find((r) => r.id.startsWith('z-image'))!, MODELS = Z.files.map((f) => ({ folder: f.folder, name: f.name, bytes: f.bytes! }));
/** A recipe with files whose checksum it does not have. */
const V = RECIPES.find((r) => r.id === 'minimax-h3-t2v')!;
const COMFY = { unit: ENGINE_UNIT, label: 'Pictures and video', kind: 'comfyui', port: 8188, state: 'stopped' }, QWEN = { unit: 'qwen.service', label: 'Qwen4 35B', kind: 'strata', port: 8095, state: 'stopped' };
const ENGINE = { state: 'ready', version: '0.49.0', card: { name: 'Radeon AI PRO R9700', memoryMib: 32624 }, freeBytes: 1.5e12, models: MODELS };
interface There { servers: Array<{ unit: string; state: string; runs?: number }>; comfy?: { uploaded?: string; sent?: number; interrupted?: boolean; graph?: Record<string, { inputs: Record<string, unknown> }> } & Record<string, unknown>; cleaned?: Array<{ files: Array<{ filename: string }>; inputs: string[] }>; asked?: Array<{ do: string; files?: Array<Record<string, unknown>> }>; engine?: Record<string, unknown>; [k: string]: unknown }
let dir: string, there: string, env: NodeJS.ProcessEnv, machines: Machines, media: LocalMedia, clock = 0;
const read = () => JSON.parse(fs.readFileSync(path.join(there, 'state.json'), 'utf8')) as There;
/** Whole or not at all, since the stand-in reads it at any time. A test edits only what the stand-in is not writing just then. */
const edit = (fn: (s: There) => void) => { const s = read(), to = path.join(there, 'state.json'); fn(s); fs.writeFileSync(`${to}.edit`, JSON.stringify(s)); fs.renameSync(`${to}.edit`, to); };
const arrived = () => until(() => read().comfy?.sent);
const until = async <T>(what: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> => { const end = Date.now() + ms; for (;;) { const v = await what(); if (v) return v as NonNullable<T>; if (Date.now() > end) throw Error('waited too long'); await new Promise((r) => setTimeout(r, 20)); } };
/** Under way, and written down by the stand-in too: until then it would write over an edit made here. */
const making = async (id: string) => { await until(async () => (await item(id))?.state === 'running'); await arrived(); };
const place = () => media.away.places()[0]!.id;
const item = async (id: string): Promise<StudioItem | undefined> => { const r = await media.studioReport(place()); return [r.current, ...r.results].find((x) => x?.id === id); };
const ended = (id: string) => until(async () => { const i = await item(id); return i && !['preparing', 'running'].includes(i.state) ? i : undefined; });
const create = (more: Record<string, unknown> = {}) => media.studioOn(place()).create({ recipe: Z.id, values: { prompt: 'a red kite' }, ...more });
const PICTURE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
/** The publisher's file list, as Hugging Face answers it. */
let listed: Array<{ rfilename: string; lfs: { sha256?: string; size: number } }> = [], asked: string[] = [];
const makeMedia = () => new LocalMedia({ fetch: { fetch: async (url) => { asked.push(url); return Response.json({ id: 'x', sha: url.match(/[a-f0-9]{40}/)?.[0], gated: false, siblings: listed }); } }, dataDir: path.join(dir, 'data'), machines: () => machines, followEveryMs: 25, minuteMs: 60_000, now: () => Date.now() + clock, find: { roots: [] } });

beforeEach(async () => {
  clock = 0; asked = []; dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-away-')); there = path.join(dir, 'there'); fs.mkdirSync(there);
  const script = path.join(dir, 'ssh.mjs');
  fs.writeFileSync(script, `import { standIn } from ${JSON.stringify(pathToFileURL(path.resolve('server/machines/standin/ssh.mjs')).href)};\nstandIn(${JSON.stringify(there)});\n`);
  env = { ...process.env, AGENTIC_OS_SSH_STANDIN: script };
  fs.writeFileSync(path.join(there, 'state.json'), JSON.stringify({ servers: [QWEN, COMFY], engine: ENGINE }));
  machines = new Machines({ dataDir: path.join(dir, 'data'), home: dir, spawn: spawnSsh(env), resolve: (s, h) => resolveTarget(s, h, env), retryMs: [30], beatMs: 60_000, settleMs: 0, changed: () => media?.away.sync() });
  media = makeMedia();
  await machines.add({ ssh: 'my-workstation' }); await machines.installHelper('my-workstation'); await machines.choose('my-workstation', { units: ['qwen.service'] });
});
afterEach(async () => { await media.shutdown(); await machines.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

describe('Creative Studio on another computer', () => {
  it('starts ComfyUI there, makes the picture, brings it here and leaves nothing behind', async () => {
    const before = await media.studioReport(place());
    expect(before).toMatchObject({ on: place(), comfy: { state: 'stopped' }, card: { name: 'Radeon AI PRO R9700' } });
    expect(before.places!.map((p) => [p.label, p.kind, p.ready])).toEqual([['This PC', 'pc', true], ['my-workstation', 'mine', true]]);
    expect(before.recipes.find((r) => r.recipe.id === Z.id)).toMatchObject({ readiness: 'ready', missing: [] });
    const made = await ended((await create({ picture: { bytes: PICTURE }, strength: 0.5 })).id);
    expect(made).toMatchObject({ state: 'done', profileName: 'ComfyUI on my-workstation', files: [{ kind: 'image', filename: 'z_00001_.png' }] });
    expect(made.files[0]!.missing).toBeUndefined();
    expect(fs.readFileSync(made.files[0]!.path!)).toEqual(Buffer.from(PICTURE, 'base64'));
    const now = read();
    expect(now.servers.find((s) => s.unit === ENGINE_UNIT)!.state).toBe('running');
    expect(JSON.stringify(now.comfy!.graph)).toContain('a red kite');
    expect(await until(() => read().cleaned)).toEqual([{ files: [{ filename: 'z_00001_.png', subfolder: 'studio', type: 'output' }], inputs: [now.comfy!.uploaded] }]);
    // Use again reads the starting picture from here, since it is gone there
    expect(media.studio.savedPicture(made.id).name).toBe(now.comfy!.uploaded);
  });
  it('keeps two results apart though ComfyUI there names both alike', async () => {
    const a = await ended((await create()).id), b = await ended((await create()).id);
    expect(a.files[0]!.path).not.toBe(b.files[0]!.path);
    expect([a, b].every((x) => fs.existsSync(x.files[0]!.path!))).toBe(true);
  });
  it('never offers ComfyUI to agents as a model server', async () => {
    await machines.startServer('my-workstation', 'lattice-comfyui');
    expect(machines.pictures()[0]!.port).toBeGreaterThan(0);
    expect(machines.endpoints()).toEqual([]); expect(machines.states().map((s) => s.label)).toEqual(['Qwen4 35B on my-workstation']);
  });
  it('asks before it stops a model server there, and starts nothing without the answer', async () => {
    await machines.startServer('my-workstation', 'qwen');
    const e = await create().then(() => undefined, (x: Error & { code?: string; current?: StartQuestion }) => x);
    expect(e).toMatchObject({ code: 'CONFIRM_REQUIRED', current: { running: [{ label: 'Qwen4 35B' }] } });
    expect(read().servers.map((s) => s.state)).toEqual(['running', 'stopped']);
    const made = await ended((await create({ start: { switch: e!.current!.running!.map(({ id, run }) => ({ id, run })) } })).id);
    expect(made.state).toBe('done'); expect(read().servers.map((s) => s.state)).toEqual(['stopped', 'running']);
  });
  it('says which model files are missing before anything is started, and has that computer download them', async () => {
    edit((s) => { s.engine = { ...ENGINE, models: MODELS.slice(1) }; });
    await machines.look('my-workstation', true);
    const r = (await media.studioReport(place())).recipes.find((x) => x.recipe.id === Z.id)!;
    expect(r).toMatchObject({ readiness: 'missing', missing: [MODELS[0]!.name], fetch: { fetchCount: 1, fetchBytes: MODELS[0]!.bytes } });
    await expect(create()).rejects.toThrow(/does not have 1 of the files/);
    expect(read().servers.map((s) => s.state)).toEqual(['stopped', 'stopped']);
    await media.startFetch({ on: place(), recipe: Z.id });
    expect(read().asked).toEqual([expect.objectContaining({ do: 'engine-models', files: [expect.objectContaining({ name: MODELS[0]!.name, commit: Z.files[0]!.source!.commit, sha256: Z.files[0]!.sha256 })] })]);
    edit((s) => { s.engine = { ...ENGINE, models: MODELS.slice(1), job: { kind: 'models', state: 'working', step: 'download', received: 5, total: 10, files: [{ name: MODELS[0]!.name, bytes: 10, received: 5 }], at: new Date().toISOString() } }; });
    await machines.look('my-workstation', true);
    expect((await media.studioReport(place())).fetch).toMatchObject({ recipe: Z.id, state: 'running', receivedBytes: 5, totalBytes: 10 });
  });
  it('has the publisher say what a file without a checksum in the recipe must be, and that computer check it by that', async () => {
    const bare = V.files.filter((f) => !f.sha256); expect(bare.length).toBeGreaterThan(0);
    listed = bare.map((f, i) => ({ rfilename: f.source!.path, lfs: { sha256: String(i + 1).repeat(64), size: f.bytes! } }));
    const report = (await media.studioReport(place())).recipes.find((x) => x.recipe.id === V.id)!;
    expect(report.fetch).toMatchObject({ fetchCount: V.files.length, fetchBytes: V.files.reduce((n, f) => n + f.bytes!, 0) });
    expect(report.fetch!.files.some((f) => f.self)).toBe(false);
    await media.startFetch({ on: place(), recipe: V.id });
    expect(asked).toEqual([expect.stringContaining(bare[0]!.source!.commit)]);
    const sent = (read().asked![0] as unknown as { files: Array<{ name: string; sha256: string }> }).files;
    expect(sent.map((f) => [f.name, f.sha256])).toEqual(V.files.map((f) => [f.name, f.sha256 ?? String(bare.indexOf(f) + 1).repeat(64)]));
  });
  it('downloads nothing there when the publisher’s file is not the one the recipe names, or can’t be checked', async () => {
    const bare = V.files.filter((f) => !f.sha256), one = (x: { sha256?: string; size: number }) => bare.map((f) => ({ rfilename: f.source!.path, lfs: x }));
    listed = one({ sha256: 'a'.repeat(64), size: 5 }); await expect(media.startFetch({ on: place(), recipe: V.id })).rejects.toThrow(/5 bytes in .* Nothing was downloaded/);
    listed = bare.map((f) => ({ rfilename: f.source!.path, lfs: { size: f.bytes! } })); await expect(media.startFetch({ on: place(), recipe: V.id })).rejects.toThrow(/could not be checked/);
    listed = []; await expect(media.startFetch({ on: place(), recipe: V.id })).rejects.toThrow(/is not in/);
    expect(read().asked).toBeUndefined();
  });
  it('waits for a connection that drops while a run goes on', async () => {
    edit((s) => { s.comfy = { pause: true }; });
    const id = (await create()).id; await arrived();
    (machines as unknown as { live: Map<string, { link?: { child?: { kill(): void } } }> }).live.get('my-workstation')!.link!.child!.kill();
    edit((s) => { s.comfy = { ...s.comfy, pause: false }; });
    expect((await ended(id)).state).toBe('done');
  });
  it('finds a picture there when the answer to sending it was lost', async () => {
    edit((s) => { s.comfy = { lose: 'answer', pause: true }; });
    const id = (await create()).id; await arrived();
    await new Promise((r) => setTimeout(r, 300)); expect((await item(id))?.state).toBe('running');
    edit((s) => { s.comfy = { ...s.comfy, pause: false }; });
    expect((await ended(id)).state).toBe('done'); expect(read().comfy!.sent).toBe(1);
  });
  it('says so when a picture never arrived there', async () => {
    edit((s) => { s.comfy = { lose: 'arrival' }; });
    expect(await ended((await create()).id)).toMatchObject({ state: 'failed', failure: expect.stringMatching(/^ComfyUI on my-workstation doesn’t have it/) });
  });
  it('goes on with a run after Lattice Aspect was closed', async () => {
    edit((s) => { s.comfy = { pause: true }; });
    const id = (await create()).id; await making(id);
    await arrived(); await media.shutdown(); media = makeMedia();
    expect((await media.studioReport(place())).current).toMatchObject({ id, state: 'running' });
    edit((s) => { s.comfy = { ...s.comfy, pause: false }; });
    expect((await ended(id)).state).toBe('done');
  });
  it('ends a run whose ComfyUI was stopped or started again there', async () => {
    edit((s) => { s.comfy = { pause: true }; });
    const id = (await create()).id; await making(id);
    edit((s) => { const c = s.servers.find((x) => x.unit === ENGINE_UNIT)!; c.runs = (c.runs ?? 1) + 1; });
    await machines.look('my-workstation', true);
    expect(await ended(id)).toMatchObject({ state: 'failed', failure: 'ComfyUI on my-workstation ended before it was finished.' });
  });
  it('cancels there, and clears the starting picture', async () => {
    edit((s) => { s.comfy = { pause: true }; });
    const id = (await create({ picture: { bytes: PICTURE } })).id; await making(id);
    expect((await media.studioWith(id).cancel(id)).state).toBe('stopped');
    expect(read().comfy!.interrupted).toBe(true);
    expect((await until(() => read().cleaned))[0]).toMatchObject({ files: [], inputs: [read().comfy!.uploaded] });
  });
  it('refuses a file name that points outside its folder, and writes nothing', async () => {
    edit((s) => { s.comfy = { bad: true }; });
    expect(await ended((await create()).id)).toMatchObject({ state: 'failed', failure: 'It ended on my-workstation without a picture or a video Lattice Aspect can bring here.' });
    expect(fs.existsSync(path.join(dir, 'data/local-media/away', place().slice(5), 'output'))).toBe(false);
  });
  it('tries again when a file arrives cut short', async () => {
    edit((s) => { s.comfy = { cut: true }; });
    const id = (await create()).id; await until(() => read().comfy!.sent); await new Promise((r) => setTimeout(r, 150));
    expect((await item(id))!.state).toBe('running');
    edit((s) => { s.comfy = { ...s.comfy, cut: false }; });
    expect((await ended(id)).state).toBe('done');
  });
  it('says so when that computer is off or its SSH keeps the port closed', async () => {
    await machines.setConnect('my-workstation', false);
    expect(media.away.places()[0]).toMatchObject({ ready: false, note: expect.stringContaining('isn’t connected') });
    await expect(create()).rejects.toThrow(/isn’t connected/);
    edit((s) => { s.deny = [8188]; s.servers.find((x) => x.unit === ENGINE_UNIT)!.state = 'running'; });
    await machines.setConnect('my-workstation', true);
    expect(media.away.places()[0]).toMatchObject({ ready: false, note: expect.stringContaining('Allow 127.0.0.1:8188 in PermitOpen') });
  });
  it('leaves this PC as it was when no other computer can make pictures', async () => {
    edit((s) => { s.engine = undefined; s.servers = [QWEN] as There['servers']; });
    await machines.look('my-workstation', true);
    const r = await media.studioReport(); expect(r.places).toBeUndefined(); expect(r.comfy.state).toBe('none');
    await expect(media.studioReport('away-00000000')).rejects.toThrow(/not in the list any more/);
  });
});
