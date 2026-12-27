// Stand-ins for scripts/measure-estimator.mts --stand-in <dir> (2026-11-24): a fake llama-server, a fake GPU counter
// sampler, a fake nvidia-smi. No GPU, no network beyond 127.0.0.1. Driven by files in <dir>:
//   state.json   { freeRamGiB?, stallSamplerAfter? (samples), stallSamplerMs?, nvSilentAfterMs? }
//   servers/<pid>.json   written by each fake server: { dedMiB, shrMiB }
//   leak.json    { MiB }: card memory that stays after a server ends
// A fake server's behaviour comes from STAND_IN_SPEC (the run's standIn object): { readyAfterMs, neverReady, hangPrompt,
// dedMiB, shrMiB, leakMiB, deviceLost, dieAfterMs, layersOff }. Every fake server ignores a polite stop.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setInterval, setTimeout } from 'node:timers';

const [, , mode, dir, ...rest] = process.argv;
const LUID = '0000000000005a17', MIB = 1024 * 1024;
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return d; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const startedAt = Date.now();

if (mode === 'sampler') {
  const parent = Number(rest[0]);
  let n = 0;
  const tick = async () => {
    if (!alive(parent)) process.exit(0);
    n++;
    const st = read('state.json', {});
    if (st.stallSamplerAfter && n === st.stallSamplerAfter) await new Promise((r) => setTimeout(r, st.stallSamplerMs ?? 6000));
    let ded = 600 * MIB, shr = 150 * MIB;
    const procs = [];
    const sdir = path.join(dir, 'servers');
    for (const f of fs.existsSync(sdir) ? fs.readdirSync(sdir) : []) {
      const pid = Number(f.replace('.json', ''));
      if (!alive(pid)) continue;
      const v = read(path.join('servers', f), {});
      ded += (v.dedMiB ?? 0) * MIB; shr += (v.shrMiB ?? 0) * MIB;
      procs.push([pid, LUID, (v.dedMiB ?? 0) * MIB, (v.shrMiB ?? 0) * MIB]);
    }
    ded += (read('leak.json', {}).MiB ?? 0) * MIB;
    process.stdout.write(`${JSON.stringify({ t: Date.now(), ms: 1, adapters: { [LUID]: [ded, shr] }, procs })}\n`);
    setTimeout(tick, 1000);
  };
  tick();
} else if (mode === 'nvidia-smi') {
  setInterval(() => {
    const st = read('state.json', {});
    if (st.nvSilentAfterMs && Date.now() - startedAt > st.nvSilentAfterMs) return;
    process.stdout.write('4200, 16376, 331, 11845\n');
  }, 1000);
} else if (mode === 'server') {
  const args = rest;
  if (args.includes('--version')) { console.log('version: 0 (stand-in)\nbuilt with nothing for stand-ins'); process.exit(0); }
  if (args.includes('--list-devices')) {
    const all = ['Stand-in Desktop Card (16376 MiB, 12000 MiB free)', 'Stand-in Card (32624 MiB, 31000 MiB free)'];
    const v = process.env.GGML_VK_VISIBLE_DEVICES;
    const shown = v !== undefined && v !== '' ? [all[Number(v)]] : all;
    console.log('Available devices:');
    shown.forEach((d, i) => console.log(`  Vulkan${i}: ${d}`));
    process.exit(0);
  }
  const spec = JSON.parse(process.env.STAND_IN_SPEC || '{}');
  const port = Number(args[args.indexOf('--port') + 1]), ctx = Number(args[args.indexOf('-c') + 1]);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGBREAK']) process.on(sig, () => console.error(`stand-in: ignoring ${sig}`));
  fs.mkdirSync(path.join(dir, 'servers'), { recursive: true });
  const me = path.join(dir, 'servers', `${process.pid}.json`);
  console.error(`stand-in server ${process.env.STAND_IN_ROLE}: loading, -c ${ctx}`);
  let ready = false;
  if (spec.leakMiB) fs.writeFileSync(path.join(dir, 'leak.json'), JSON.stringify({ MiB: spec.leakMiB }));
  if (spec.deviceLost) { setTimeout(() => { console.error('ggml_vulkan: Device memory allocation failed: ErrorDeviceLost'); process.exit(1); }, 1500); }
  if (spec.dieAfterMs) setTimeout(() => { console.error('stand-in: dying as asked'); process.exit(7); }, spec.dieAfterMs);
  setTimeout(() => {
    if (spec.neverReady) return;
    fs.writeFileSync(me, JSON.stringify({ dedMiB: spec.dedMiB ?? 3000, shrMiB: spec.shrMiB ?? 20 }));
    console.error(`load_tensors: offloaded ${spec.layersOff ? 30 : 33}/33 layers to GPU`);
    console.error(`load_tensors:      Vulkan0 model buffer size =  2600.00 MiB`);
    console.error(`llama_kv_cache:    Vulkan0 KV buffer size =  ${(ctx / 1024).toFixed(2)} MiB`);
    console.error(`llama_context:     Vulkan0 compute buffer size =   300.00 MiB`);
    if (spec.setState) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...read('state.json', {}), ...spec.setState }));
    ready = true;
  }, spec.readyAfterMs ?? 1000);
  http.createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/health') return ready ? send(200, { status: 'ok' }) : send(503, { error: 'loading' });
    if (req.url === '/props') return send(200, { default_generation_settings: { n_ctx: ctx } });
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/tokenize') return send(200, { tokens: Array.from({ length: 14000 }, (_, i) => i % 1000) });
      if (req.url === '/completion') {
        if (spec.hangPrompt) return; // never answers
        const n = JSON.parse(body).prompt.length;
        return setTimeout(() => send(200, { content: 'x', timings: { prompt_n: n, prompt_ms: 100, prompt_per_second: n * 10, predicted_n: 64, predicted_per_second: 100 } }), 200);
      }
      send(404, {});
    });
  }).listen(port, '127.0.0.1');
} else if (mode === 'sleeper') {
  setTimeout(() => process.exit(0), Number(rest[0] ?? 60000));
} else {
  console.error('mode: sampler | nvidia-smi | server | sleeper');
  process.exit(2);
}
