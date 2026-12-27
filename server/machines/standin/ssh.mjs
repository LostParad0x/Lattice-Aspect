// A stand-in for ssh and for the computer behind it (tests and QA only, 2026-12-22): AGENTIC_OS_SSH_STANDIN names a script
// that calls standIn(folder). The folder is that computer: state.json says what runs there, helper-*.mjs is its helper.
// It reaches no network. state.json: { "servers": [{ unit, label, kind, port, state, slow?, listens?, model?, vram?, crashes?, burst? }], "deny": [ports],
// "programs": [{ name, pid, memoryMib, card?, compute? }], "gpus": [cards], "whole": false, "status": "fail", "refuse": "words ssh would say", "node": false }
// A server of kind "comfyui" (its unit lattice-comfyui.service, port 8188) is a ComfyUI that makes one small picture: "engine" is
// what the helper says of it, "comfy" what it was sent ({ "pause": true } keeps a run going, "fail" ends it, "bad" names a file
// outside its folder, "cut" ends a file early), and "cleaned" what was deleted after.
// `listens`: the port it really uses, seen only while it runs. Two servers may name one port: the first that runs has it.
// `vram`: what it holds of the card while it runs. `crashes`: a start fails; after `burst` starts it is refused, as systemd does.
/* global setTimeout, URL */
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { agreed, clearsCount, refusedBefore } from '../helper.mjs';

export function standIn(folder) {
  const file = path.join(folder, 'state.json'), args = process.argv.slice(2), command = args.at(-1) ?? '';
  const state = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const change = (fn) => { const s = state(); fn(s); fs.writeFileSync(`${file}.new`, JSON.stringify(s)); fs.renameSync(`${file}.new`, file); };
  const helpers = () => fs.readdirSync(folder).filter((f) => /^helper-\w+\.mjs$/.test(f));
  if (args[0] === '-G') { process.stdout.write(`user robin\nhostname ${args.at(-1).replace(/^.*@/, '')}\nport 22\nidentityfile ~/.ssh/none\nuserknownhostsfile ${file}\nproxyjump none\n`); return; }
  const s = state();
  if (s.refuse) { process.stderr.write(`${s.refuse}\n`); process.exitCode = 255; return; }
  if (command.includes('LATTICE-INSTALLED')) {
    const chunks = [];
    process.stdin.on('data', (d) => chunks.push(d)).on('end', () => {
      const body = Buffer.concat(chunks), want = Number(/-eq (\d+)/.exec(command)[1]), name = /helper-\w+\.mjs/.exec(command)[0];
      if (body.length !== want) { process.stdout.write('LATTICE-NOT-INSTALLED\n'); return; }
      for (const f of helpers()) fs.rmSync(path.join(folder, f));
      fs.writeFileSync(path.join(folder, name), body); process.stdout.write('LATTICE-INSTALLED\n');
    });
    return;
  }
  if (command.includes('LATTICE-REMOVED')) { for (const f of helpers()) fs.rmSync(path.join(folder, f)); process.stdout.write('LATTICE-REMOVED\n'); return; }
  const want = /helper-(\w+)\.mjs/.exec(command)[1];
  if (s.node === false) { process.stdout.write('LATTICE-NO-NODE\n'); return; }
  if (!helpers().includes(`helper-${want}.mjs`)) { process.stdout.write(helpers().length ? 'LATTICE-OLD-HELPER\n' : 'LATTICE-NO-HELPER\n'); return; }

  const since = new Map();
  const up = (x) => x.state === 'running' && Date.now() - (since.get(x.unit) ?? 0) >= (x.slow ?? 0);
  /** The one server that has a port now. */
  const holder = (port) => state().servers.find((v) => up(v) && (v.listens ?? v.port) === port);
  const forwards = args.flatMap((a, i) => (args[i - 1] === '-L' ? [a.split(':')] : [])).map(([, local, , remote]) => ({ local: Number(local), remote: Number(remote) }));
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const comfy = (req, res, x) => {
    const json = (o, code = 200) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); }, url = new URL(req.url, 'http://127.0.0.1'), now = state(), did = now.comfy ?? {};
    const body = (then) => { const parts = []; req.on('data', (d) => parts.push(d)).on('end', () => then(Buffer.concat(parts))); };
    if (url.pathname === '/system_stats') return json({ system: { comfyui_version: '0.49.0' }, devices: [{ name: 'cuda:0 AMD Radeon AI PRO R9700 : native', vram_total: 34208743424, vram_free: 33000000000 }] });
    if (url.pathname.startsWith('/models/')) return json((now.engine?.models ?? []).filter((m) => m.folder === url.pathname.slice(8)).map((m) => m.name));
    if (url.pathname === '/upload/image') return body((b) => { const name = /filename="([^"]+)"/.exec(b.toString('latin1'))[1]; change((s) => { s.comfy = { ...s.comfy, uploaded: name }; }); json({ name, subfolder: 'studio-inputs', type: 'input' }); });
    if (url.pathname === '/prompt') return body((b) => {
      if (did.lose === 'arrival') return req.socket.destroy();
      const n = (did.sent ?? 0) + 1, sent = JSON.parse(b), id = sent.prompt_id ?? `prompt-${n}`;
      change((s) => { s.comfy = { ...s.comfy, sent: n, id, graph: sent.prompt, run: x.runs ?? 1 }; });
      if (did.lose === 'answer') return req.socket.destroy();
      json({ prompt_id: id, number: n, node_errors: {} });
    });
    if (url.pathname === '/queue' && req.method === 'GET') return json({ queue_running: did.pause && did.id && did.run === (x.runs ?? 1) ? [[1, did.id, {}, {}, []]] : [], queue_pending: [] });
    if (url.pathname.startsWith('/history/')) {
      const id = url.pathname.slice(9), made = { filename: did.bad ? '..\\..\\evil.png' : 'z_00001_.png', subfolder: 'studio', type: 'output' };
      if (did.pause || id !== did.id || did.run !== (x.runs ?? 1)) return json({});
      return json({ [id]: did.fail ? { status: { status_str: 'error', completed: false, messages: [['execution_error', { node_type: 'KSampler', exception_message: 'out of memory' }]] }, outputs: {} } : { status: { status_str: 'success', completed: true, messages: [] }, outputs: { 9: { images: [made] } } } });
    }
    if (url.pathname === '/view') { if (did.cut) { res.setHeader('content-length', String(PNG.length)); res.write(PNG.subarray(0, 10)); return setTimeout(() => req.socket.destroy(), 20); } res.setHeader('content-type', 'image/png'); res.setHeader('content-length', String(PNG.length)); return res.end(PNG); }
    if (url.pathname === '/interrupt' || url.pathname === '/queue') return body(() => { if (url.pathname === '/interrupt') change((s) => { s.comfy = { ...s.comfy, interrupted: true }; }); json({}); });
    return json({}, 404);
  };
  for (const f of forwards) {
    const server = http.createServer((req, res) => {
      const x = holder(f.remote);
      if (!x) return req.socket.destroy();
      if (x.kind === 'comfyui') return comfy(req, res, x);
      const model = x.model ?? 'stand-in-model', json = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
      if (req.url.startsWith('/v1/models')) return json({ object: 'list', data: [{ id: model, object: 'model', status: { value: 'unloaded' }, meta: { n_ctx: 131072 }, max_model_len: 131072 }] });
      if (req.url.startsWith('/health') || req.url.startsWith('/v1/status')) return json({ status: 'ok', model, max_context: 131072, loaded: false });
      if (req.url.startsWith('/v1/chat/completions')) {
        res.setHeader('content-type', 'text/event-stream');
        for (const t of ['Hello ', 'from ', 'the workstation.']) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      res.statusCode = 404; res.end();
    });
    server.on('connection', (socket) => { if ((state().deny ?? []).includes(f.remote)) { process.stderr.write('channel 1: open failed: administratively prohibited: open failed\r\n'); socket.destroy(); } });
    server.listen(f.local, '127.0.0.1');
  }
  const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  process.stdout.write('Welcome to the stand-in.\n'); // a login message, which the app must pass over
  say({ hello: { protocol: 1, version: want, os: 'Stand-in Linux', node: 'v24.0.0' } });
  const view = (x) => {
    const port = up(x) ? x.listens ?? x.port : x.port, has = holder(port)?.unit, at = ['running', 'starting'].includes(x.state);
    return { unit: x.unit, label: x.label, kind: x.kind ?? 'llama.cpp', port, healthPath: x.kind === 'comfyui' ? '/system_stats' : '/health', state: x.state, owns: has === x.unit, taken: !!has && has !== x.unit, ...(at ? { run: `${x.unit}#${x.runs ?? 1}` } : {}), result: x.result ?? 'success' };
  };
  const one = (unit) => { const x = state().servers.find((v) => v.unit === unit); if (!x) throw Error(`There is no service named ${unit} here any more.`); return x; };
  const edit = (unit, fn) => { one(unit); change((v) => fn(v.servers.find((x) => x.unit === unit))); };
  const set = (unit, to) => edit(unit, (x) => { if (to === 'running') { since.set(unit, Date.now()); x.runs = (x.runs ?? 1) + 1; } x.state = to; x.result = 'success'; });
  const answer = (q) => {
    const now = state(), n = Math.floor(Date.now() / 1000) % 9, CARD = '0000:17:00.0';
    if (q.do === 'status') {
      if (now.status === 'fail') throw Error('The helper failed: no reading.');
      const programs = (now.programs ?? []).map((p) => ({ card: CARD, ...p })), held = now.servers.filter((x) => up(x) && x.vram).map((x) => ({ unit: x.unit, card: CARD, memoryMib: x.vram }));
      const gpus = now.gpus ?? [{ id: CARD, name: 'Radeon AI PRO R9700', busyPercent: 40 + n, memoryUsedMib: 80 + [...programs, ...held].reduce((a, p) => a + p.memoryMib, 0), memoryTotalMib: 32624, temperatureC: 64, powerW: 218 }];
      return { at: new Date().toISOString(), cpu: { name: 'Stand-in Xeon 6132', threads: 56, busyPercent: 3 + n, temperatureC: 61 }, memory: { usedMib: 6044, totalMib: 128586 }, gpus, gpuPrograms: programs, held: held.filter((h) => q.units?.includes(h.unit)), whole: now.whole !== false };
    }
    if (q.do === 'discover') return now.servers.map(view);
    if (q.do === 'server') return view(one(q.unit));
    if (q.do === 'start') {
      const s = view(one(q.unit)), running = (q.among ?? []).map((u) => view(one(u))).filter((x) => ['running', 'starting'].includes(x.state)).map((x) => ({ unit: x.unit, run: x.run }));
      if (['running', 'starting'].includes(s.state) || !agreed(running, q.stop ?? {})) return { changed: true, running, state: s.state };
      if (refusedBefore(s, running, q.recover)) return { limit: true, stopped: [] };
      for (const x of running) set(x.unit, 'stopped');
      if (clearsCount(s, q.recover)) edit(q.unit, (x) => { x.count = 0; });
      const x = one(q.unit);
      if ((x.count ?? 0) >= (x.burst ?? 99)) { edit(q.unit, (v) => { v.state = 'failed'; v.result = 'start-limit-hit'; }); return { limit: true, stopped: running.map((v) => v.unit) }; }
      set(q.unit, 'running'); edit(q.unit, (v) => { v.count = (v.count ?? 0) + 1; if (v.crashes) { v.state = 'failed'; v.result = 'exit-code'; } });
      return view(one(q.unit));
    }
    if (q.do === 'stop') { set(q.unit, 'stopped'); return view(one(q.unit)); }
    if (q.do === 'engine') return now.engine ?? { state: 'none', card: { name: 'Radeon AI PRO R9700', memoryMib: 32624 }, downloadBytes: 3.7e9, roomBytes: 16e9, freeBytes: 1.5e12, models: [] };
    if (q.do === 'engine-setup' || q.do === 'engine-models' || q.do === 'engine-cancel' || q.do === 'engine-remove') { change((s) => { s.asked = [...(s.asked ?? []), q]; }); return {}; }
    if (q.do === 'engine-clean') { change((s) => { s.cleaned = [...(s.cleaned ?? []), { files: q.files, inputs: q.inputs }]; }); return { gone: 1 }; }
    if (q.do === 'log') return ['stand-in log line 1', 'stand-in log line 2'];
    throw Error('This helper does not know that question.');
  };
  readline.createInterface({ input: process.stdin }).on('line', (line) => { const q = JSON.parse(line); try { say({ id: q.id, value: answer(q) }); } catch (e) { say({ id: q.id, error: e.message }); } }).on('close', () => process.exit(0));
}
