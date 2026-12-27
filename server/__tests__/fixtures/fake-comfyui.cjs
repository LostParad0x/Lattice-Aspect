/* global require, process, setTimeout, Buffer, URL, Request */
/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';
// A stand-in for ComfyUI (cockpit plan M1 and M3 tests and the QA stand-in): run by node in place of python.exe with the
// argument list a ComfyUI profile builds; it reads --port N and answers on 127.0.0.1 only, in the shapes ComfyUI's own server
// gives: GET /system_stats; POST /prompt, GET /history/<id>, GET /view, POST /interrupt and POST /queue (the Generate tab).
// It runs nothing: a "run" is a timer, and its "files" are a small picture it draws itself and a few bytes named .mp4.
// It ends itself after STANDIN_LIFE_MS (20 s by default) whatever happens.
// STANDIN_MODE: ok (answers at once), slow-<ms> (listens after that long), never (listens, every route answers 503
// forever), crash (writes an error and exits 3 before listening), emoji (logs an emoji the way a custom node does and exits 4
// unless PYTHONUTF8=1, as Python's cp1252 default does when its output goes to a file).
// A workflow sent to /prompt steers the stand-in by its own nodes: a node of class_type StandinRefuse makes /prompt refuse it
// with node_errors; StandinFail makes the run end with an execution_error; any node's input standin_ms sets how long the run
// takes (300 ms by default). SaveImage names <filename_prefix>_00001_.png (a subfolder when the prefix has one), PreviewImage a
// temp picture, SaveVideo and VHS_VideoCombine an .mp4. The picture is the size an EmptyLatentImage's width and height say,
// held to 64-768 pixels. GET /standin/calls lists what it was sent (tests read it).
// ComfyUI-Manager's restart (the Advanced Workflow Editor, 2026-11-22), as its manager_server.py does it: POST
// /v2/manager/reboot, with __COMFY_CLI_SESSION__ set, writes "<that>.reboot" and exits 0 (without it, it answers 500: the
// legacy os.execv is not imitated). STANDIN_MODE reboot-at-start does the same before it listens, as the Manager's
// prestartup script does after installing a node's dependencies.
// Creative Studio (2026-11-22): GET /models/<folder> lists the model files STANDIN_MODELS names (a JSON object, folder ->
// file names; none by default), and GET /object_info/<class> lists them for the loaders a recipe uses; with
// STANDIN_MODELS_VIA=object_info /models/<folder> answers 404, as an older ComfyUI does. Every file a run names is also
// written where ComfyUI writes it, the output (or temp) folder beside main.py in its working folder, so a result can be read
// from disk; STANDIN_VIDEO_DIR names a folder of real video files to copy in turn in place of the stand-in bytes, and
// STANDIN_RUN_MS how long a run takes when its graph does not say (300 ms by default).
// Add to Creative Studio (2026-11-23): GET /history?max_items=N lists the newest N runs that have ended, oldest first, as
// ComfyUI 0.42.1's PromptQueue.get_history does (insertion order, offset len - N); GET /queue lists the runs still going under
// queue_running. Each kept run is [number, prompt_id, graph, extra_data, outputs_to_execute] with the extra_data /prompt was
// sent (create_time added; the sign-in keys taken out, as ComfyUI does), and its status messages carry ms timestamps. A test
// "runs a workflow in the editor" by POSTing /prompt here as ComfyUI's page does, extra_data and all.
// Download the missing files (2026-11-23): GET /internal/folder_paths answers each kind's folders as ComfyUI's own route does
// (models\<kind> beside main.py, in folder_paths.py's order), and GET /models/<folder> also lists the model files really in
// those folders, so a file downloaded there is listed as ComfyUI would list it.
const http = require('node:http');
const fs = require('node:fs');
const zlib = require('node:zlib');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const args = process.argv.slice(2);
const at = args.indexOf('--port');
const port = at >= 0 ? Number(args[at + 1]) : 0;
const mode = process.env.STANDIN_MODE || 'ok';
const life = Number(process.env.STANDIN_LIFE_MS || 20000);
const mainArg = args[args.indexOf('-s') + 1] || 'main.py';
const comfyDir = path.join(process.cwd(), path.dirname(mainArg));
let models = {};
try { models = JSON.parse(process.env.STANDIN_MODELS || '{}'); } catch { models = {}; }
const videoDir = process.env.STANDIN_VIDEO_DIR;
const videos = videoDir && fs.existsSync(videoDir) ? fs.readdirSync(videoDir).filter((f) => /\.(mp4|webm)$/i.test(f)).sort().map((f) => path.join(videoDir, f)) : [];
/** An add-on (2026-12-26): STANDIN_ADDON=<folder>:<node>. Its node is known when its folder was in custom_nodes as this started. */
const [addonDir, addonNode] = (process.env.STANDIN_ADDON || ':').split(':');
const addonLoaded = !!addonDir && fs.existsSync(path.join(comfyDir, 'custom_nodes', addonDir, '__init__.py'));
const LOADERS = { UNETLoader: ['unet_name', 'diffusion_models'], CLIPLoader: ['clip_name', 'text_encoders'], VAELoader: ['vae_name', 'vae'], LoraLoaderModelOnly: ['lora_name', 'loras'], CheckpointLoaderSimple: ['ckpt_name', 'checkpoints'] };
/** Write a file where ComfyUI would: <working folder>\<main.py's folder>\output (or temp)\<subfolder>\<name>. */
function save(type, subfolder, name, bytes) {
  try {
    const dir = path.join(comfyDir, type === 'temp' ? 'temp' : 'output', ...subfolder.split('/').filter(Boolean));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), bytes);
  } catch { /* a stand-in: the run still answers */ }
}
/** The model folders as ComfyUI 0.42.1's folder_paths.py lists them (diffusion_models: unet first; text_encoders: clip second). */
function folderPaths() {
  if (process.env.STANDIN_FOLDER_PATHS && process.env.STANDIN_FOLDER_PATHS !== 'none') { try { return JSON.parse(process.env.STANDIN_FOLDER_PATHS); } catch { return {}; } }
  const m = path.join(comfyDir, 'models');
  return { checkpoints: [path.join(m, 'checkpoints')], loras: [path.join(m, 'loras')], vae: [path.join(m, 'vae')], text_encoders: [path.join(m, 'text_encoders'), path.join(m, 'clip')], diffusion_models: [path.join(m, 'unet'), path.join(m, 'diffusion_models')] };
}
setTimeout(() => process.exit(0), life).unref();
const GIB = 1024 ** 3, MIB = 1024 ** 2;

process.stdout.write(`standin comfyui: args=${JSON.stringify(args)} utf8=${process.env.PYTHONUTF8 || '-'} io=${process.env.PYTHONIOENCODING || '-'} secret=${process.env.STANDIN_SECRET_TOKEN ? 'present' : 'absent'} cwd=${process.cwd()} session=${process.env.__COMFY_CLI_SESSION__ ? 'set' : '-'}\n`);
const session = process.env.__COMFY_CLI_SESSION__;
if (mode === 'reboot-at-start' && session) {
  fs.writeFileSync(`${session}.reboot`, '');
  process.stdout.write('[ComfyUI-Manager] Restarting to reapply dependency installation.\n');
  process.exit(0);
}
if (mode === 'crash') {
  process.stderr.write('Traceback (most recent call last):\nstandin: error: could not import torch\n');
  process.exit(3);
}
if (mode === 'emoji') {
  if (process.env.PYTHONUTF8 !== '1') {
    process.stderr.write("UnicodeEncodeError: 'charmap' codec can't encode character '\\u2705'\n");
    process.exit(4);
  }
  process.stdout.write('custom node loaded \u2705\n');
}
const vramMib = Number(process.env.STANDIN_VRAM_MIB || 32624);
const deviceName = process.env.STANDIN_DEVICE || 'cuda:0 AMD Radeon AI PRO R9700 : native';
const stats = {
  system: { os: 'nt', ram_total: 64 * GIB, ram_free: 40 * GIB, comfyui_version: '0.42.1', python_version: '3.12.10 (stand-in)', pytorch_version: '2.9.1+rocm7.2.1', embedded_python: true, argv: ['ComfyUI\\main.py', ...args] },
  devices: [{ name: deviceName, type: 'cuda', index: 0, vram_total: vramMib * MIB, vram_free: Math.max(512, vramMib - 924) * MIB, torch_vram_total: 0, torch_vram_free: 0 }],
};

// ------------------------------------------------------------------------------------------------ a picture of its own

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'ascii'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
/** A PNG of soft bands and rings, w x h, drawn from a seed: a stand-in result, not a generated image. */
function picture(w, h, seed) {
  const rows = [];
  const s = (Number(seed) || 0) % 360;
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    for (let x = 0; x < w; x++) {
      const u = x / w, v = y / h, d = Math.hypot(u - 0.62, v - 0.4);
      const ring = 0.5 + 0.5 * Math.cos(d * 38 - s / 20);
      const glow = Math.max(0, 1 - d * 1.8);
      row[1 + x * 3] = Math.min(255, Math.round(40 + 90 * u + 60 * glow * ring));
      row[2 + x * 3] = Math.min(255, Math.round(30 + 50 * v + 40 * glow));
      row[3 + x * 3] = Math.min(255, Math.round(90 + 110 * (1 - v) * (0.6 + 0.4 * ring) + 50 * glow));
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

// ------------------------------------------------------------------------------------------------ runs

const calls = { prompts: [], interrupts: [], queue: [], views: [] };
/** prompt_id -> { graph, doneAt, outcome: 'done' | 'failed' | 'interrupted' | 'deleted', outputs, failNode } */
const runs = new Map();
/** `${type}/${subfolder}/${filename}` -> { bytes, type } */
const files = new Map();
let counter = 0;

function outputsOf(graph) {
  const outputs = {};
  const latent = Object.values(graph).find((n) => n && n.class_type === 'EmptyLatentImage');
  const side = (v, d) => Math.max(64, Math.min(768, Number.isFinite(Number(v)) ? Math.round(Number(v)) : d));
  const w = side(latent && latent.inputs.width, 512), h = side(latent && latent.inputs.height, 512);
  const seedNode = Object.values(graph).find((n) => n && n.inputs && (typeof n.inputs.seed === 'number' || typeof n.inputs.noise_seed === 'number'));
  const seed = seedNode ? (seedNode.inputs.seed ?? seedNode.inputs.noise_seed) : 0;
  counter++;
  const n = String(counter).padStart(5, '0');
  for (const [id, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    const prefix = String((node.inputs && node.inputs.filename_prefix) || 'ComfyUI');
    const slash = prefix.lastIndexOf('/');
    const subfolder = slash >= 0 ? prefix.slice(0, slash) : '', base = slash >= 0 ? prefix.slice(slash + 1) : prefix;
    if (node.class_type === 'SaveImage') {
      const f = { filename: `${base}_${n}_.png`, subfolder, type: 'output' };
      const bytes = picture(w, h, seed);
      files.set(`output/${subfolder}/${f.filename}`, { bytes, type: 'image/png' });
      save('output', subfolder, f.filename, bytes);
      outputs[id] = { images: [f] };
    } else if (node.class_type === 'PreviewImage') {
      const f = { filename: `ComfyUI_temp_stand_${n}_.png`, subfolder: '', type: 'temp' };
      const bytes = picture(w, h, seed);
      files.set(`temp//${f.filename}`, { bytes, type: 'image/png' });
      save('temp', '', f.filename, bytes);
      outputs[id] = { images: [f] };
    } else if (node.class_type === 'SaveVideo' || node.class_type === 'VHS_VideoCombine') {
      const real = videos.length ? videos[(counter - 1) % videos.length] : undefined;
      const ext = real ? path.extname(real).slice(1).toLowerCase() : 'mp4';
      const f = { filename: `${base}_${n}.${ext}`, subfolder, type: 'output', format: 'video/h264-mp4' };
      const bytes = real ? fs.readFileSync(real) : Buffer.from('not a real video: a stand-in for one');
      files.set(`output/${subfolder}/${f.filename}`, { bytes, type: ext === 'webm' ? 'video/webm' : 'video/mp4' });
      save('output', subfolder, f.filename, bytes);
      outputs[id] = node.class_type === 'SaveVideo' ? { images: [f], animated: [true] } : { gifs: [f] };
    }
  }
  return outputs;
}

function historyOf(id) {
  const r = runs.get(id);
  if (!r || r.outcome === 'deleted') return {};
  const now = Date.now();
  if (r.outcome !== 'interrupted' && now < r.doneAt) return {};
  const start = ['execution_start', { prompt_id: id, timestamp: r.startedAt }];
  let status;
  if (r.outcome === 'interrupted') status = { status_str: 'error', completed: false, messages: [start, ['execution_interrupted', { prompt_id: id, node_id: '3', node_type: 'KSampler', executed: [], timestamp: now }]] };
  else if (r.outcome === 'failed') status = { status_str: 'error', completed: false, messages: [start, ['execution_error', { prompt_id: id, node_id: r.failNode, node_type: r.failType || 'StandinFail', executed: [], exception_message: 'HIP out of memory. Tried to allocate 2.00 GiB', exception_type: 'torch.OutOfMemoryError', traceback: ['(stand-in)'], current_inputs: {}, current_outputs: {}, timestamp: r.doneAt }]] };
  else status = { status_str: 'success', completed: true, messages: [start, ['execution_success', { prompt_id: id, timestamp: r.doneAt }]] };
  return { [id]: { prompt: [r.number, id, r.graph, r.extra || {}, Object.keys(r.outputs)], outputs: r.outcome === 'done' ? r.outputs : {}, status, meta: {} } };
}

/** GET /history?max_items=N: the newest N runs that have ended, oldest first, as ComfyUI's get_history gives them. */
function historyList(max) {
  const ended = [...runs.keys()].filter((id) => Object.keys(historyOf(id)).length);
  const from = Number.isInteger(max) && max >= 0 ? Math.max(0, ended.length - max) : 0;
  return Object.assign({}, ...ended.slice(from).map((id) => historyOf(id)));
}

function readBody(req) {
  return new Promise((resolve) => { const parts = []; req.on('data', (c) => parts.push(c)); req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { resolve(undefined); } }); });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const route = url.pathname;
  const json = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  if (mode === 'never') return json(503, { error: 'starting' });
  if (route === '/system_stats') return json(200, stats);
  if (route === '/' && req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>ComfyUI stand-in</title><p>A stand-in for ComfyUI, not the real program.</p>'); }
  if (route === '/upload/image' && req.method === 'POST') {
    try {
      const form = await new Request(url, { method: 'POST', headers: req.headers, body: req, duplex: 'half' }).formData();
      const image = form.get('image');
      if (form.get('type') !== 'input' || form.get('subfolder') !== 'studio-inputs' || !image || !/^[a-f0-9]{64}\.(png|jpg|webp)$/.test(image.name)) return json(400, {});
      const dest = path.join(comfyDir, 'input', 'studio-inputs');
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, image.name), Buffer.from(await image.arrayBuffer()));
      return json(200, { type: 'input', subfolder: 'studio-inputs', name: image.name });
    } catch { return json(400, {}); }
  }
  if (route === '/prompt' && req.method === 'POST') {
    const body = await readBody(req);
    const graph = body && body.prompt;
    if (!graph || typeof graph !== 'object') return json(400, { error: { type: 'invalid_prompt', message: 'Cannot execute because a node is missing the class_type property.', details: '', extra_info: {} }, node_errors: {} });
    const refuse = Object.entries(graph).find(([, n]) => n && n.class_type === 'StandinRefuse');
    calls.prompts.push({ prompt: graph, refused: !!refuse });
    if (refuse) return json(400, { error: { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation', details: '', extra_info: {} }, node_errors: { [refuse[0]]: { errors: [{ type: 'value_not_in_list', message: 'Value not in list', details: "ckpt_name: 'missing.safetensors' not in ['stand-in.safetensors']", extra_info: {} }], dependent_outputs: [], class_type: 'StandinRefuse' } } });
    // STANDIN_FAIL=<class_type>: a run fails at the first node of that type (a fixed graph, such as a recipe's, has no StandinFail)
    const fail = Object.entries(graph).find(([, n]) => n && (n.class_type === 'StandinFail' || (process.env.STANDIN_FAIL && n.class_type === process.env.STANDIN_FAIL)));
    const msNode = Object.values(graph).find((n) => n && n.inputs && typeof n.inputs.standin_ms === 'number');
    const id = randomUUID(), startedAt = Date.now();
    // the extra data ComfyUI keeps with the run: what was sent, with create_time and without the sign-in keys
    const extra = Object.assign({}, body.extra_data && typeof body.extra_data === 'object' ? body.extra_data : {}, body.client_id ? { client_id: body.client_id } : {}, { create_time: startedAt });
    delete extra.auth_token_comfy_org; delete extra.api_key_comfy_org;
    runs.set(id, { graph, extra, number: runs.size, startedAt, doneAt: startedAt + (msNode ? msNode.inputs.standin_ms : Number(process.env.STANDIN_RUN_MS || 300)), outcome: 'done', outputs: fail ? {} : outputsOf(graph), failNode: fail ? fail[0] : undefined, failType: fail ? fail[1].class_type : undefined });
    if (fail) { const r = runs.get(id); r.outcome = 'failed'; }
    return json(200, { prompt_id: id, number: runs.size - 1, node_errors: {} });
  }
  const hist = /^\/history\/([A-Za-z0-9-]+)$/.exec(route);
  if (hist && req.method === 'GET') return json(200, historyOf(hist[1]));
  if (route === '/history' && req.method === 'GET') {
    const max = url.searchParams.get('max_items');
    (calls.histories = calls.histories || []).push(max);
    return json(200, historyList(max === null ? undefined : Number(max)));
  }
  if (route === '/queue' && req.method === 'GET') {
    const now = Date.now();
    const going = [...runs.entries()].filter(([, r]) => r.outcome === 'done' && now < r.doneAt).map(([id, r]) => [r.number, id, r.graph, r.extra || {}, Object.keys(r.outputs)]);
    return json(200, { queue_running: going.slice(0, 1), queue_pending: going.slice(1) });
  }
  if (route === '/interrupt' && req.method === 'POST') {
    const body = (await readBody(req)) || {};
    calls.interrupts.push(body);
    for (const [id, r] of runs) if ((!body.prompt_id || body.prompt_id === id) && r.outcome === 'done' && Date.now() < r.doneAt) r.outcome = 'interrupted';
    res.writeHead(200); return res.end();
  }
  if (route === '/queue' && req.method === 'POST') {
    const body = (await readBody(req)) || {};
    calls.queue.push(body);
    res.writeHead(200); return res.end();
  }
  if (route === '/view' && req.method === 'GET') {
    const key = `${url.searchParams.get('type') || 'output'}/${url.searchParams.get('subfolder') || ''}/${url.searchParams.get('filename') || ''}`;
    calls.views.push(key);
    const f = files.get(key);
    if (!f) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': f.type, 'content-length': String(f.bytes.length) });
    return res.end(f.bytes);
  }
  const folder = /^\/models\/([a-z_]+)$/.exec(route);
  if (folder && req.method === 'GET') {
    calls.models = (calls.models || 0) + 1;
    if (process.env.STANDIN_MODELS_VIA === 'object_info') { res.writeHead(404); return res.end(); }
    // what STANDIN_MODELS names, and the files really in each folder it lists for that kind (Download the missing files)
    const known = ['checkpoints', 'diffusion_models', 'text_encoders', 'vae', 'loras'];
    const disk = (folderPaths()[folder[1]] || []).flatMap((d) => { try { return fs.readdirSync(d).filter((n) => /\.(safetensors|gguf|pt|ckpt)$/.test(n)); } catch { return []; } });
    return Array.isArray(models[folder[1]]) || known.includes(folder[1]) ? json(200, [...new Set([...(models[folder[1]] || []), ...disk])]) : (res.writeHead(404), res.end());
  }
  // ComfyUI's own list of its model folders (api_server/routes/internal/internal_routes.py: GET /internal/folder_paths, each
  // kind's paths in folder_paths' order); STANDIN_FOLDER_PATHS (JSON) replaces it, STANDIN_FOLDER_PATHS=none answers 404
  if (route === '/internal/folder_paths' && req.method === 'GET') {
    calls.folderPaths = (calls.folderPaths || 0) + 1;
    if (process.env.STANDIN_FOLDER_PATHS === 'none') return json(404, { error: 'not found' });
    return json(200, folderPaths());
  }
  const info = /^\/object_info\/([A-Za-z0-9_]+)$/.exec(route);
  if (info && req.method === 'GET') {
    const l = LOADERS[info[1]];
    if (addonLoaded && info[1] === addonNode) return json(200, { [addonNode]: { input: { required: {} } } });
    if (!l) return json(200, {});
    // the newer combo form, as ComfyUI 0.42 answers it
    return json(200, { [info[1]]: { input: { required: { [l[0]]: ['COMBO', { options: models[l[1]] || [] }] } } } });
  }
  if (route === '/standin/calls') return json(200, calls);
  if (route === '/v2/manager/reboot' && req.method === 'POST') {
    if (!session) return json(500, { error: 'not a launcher session' });
    fs.writeFileSync(`${session}.reboot`, '');
    process.stdout.write('\nRestarting...\n\n');
    res.writeHead(200); return res.end('', () => process.exit(0));
  }
  return json(404, { error: 'not found' });
});
const listen = () => server.listen(port, '127.0.0.1', () => process.stdout.write(`standin comfyui: listening on 127.0.0.1:${port}\n`));
const slow = /^slow-(\d+)$/.exec(mode);
if (slow) setTimeout(listen, Number(slow[1])); else listen();
process.on('SIGTERM', () => process.exit(0));
