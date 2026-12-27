// A stand-in for speech.cpp's speech.exe (voice talk package C, server/voice/talk/speech/host.ts). Run as
//   node fake-speech.mjs <log file> <mode> devices --json
//   node fake-speech.mjs <log file> <mode> serve <model> --host H --port P [--device D] [--add-voice NAME=FILE]
// `devices --json` prints a device list as speech.exe does. `serve` writes speech.exe's start-up lines on stderr, then
// listens on its loopback port: GET /health answers {"status":"ok"}, POST /exit ends it. Modes: ok, oom, model, device,
// usage, silent (never healthy), crash (healthy, then ends by itself), nodevices. It touches no GPU and reaches nothing,
// and it ends by itself after 60 seconds whatever happens.
import fs from 'node:fs';
import http from 'node:http';
import process from 'node:process';
import { setTimeout } from 'node:timers';

const [log, mode, ...argv] = process.argv.slice(2);
const write = (event) => fs.appendFileSync(log, JSON.stringify({ ...event, pid: process.pid, at: Date.now() }) + '\n');
setTimeout(() => process.exit(0), 60_000);
const env = { noUpdate: process.env.SPEECH_NO_UPDATE_CHECK ?? null, noColor: process.env.NO_COLOR ?? null, keys: Object.keys(process.env).filter((k) => /KEY|TOKEN|SECRET|PROXY|NODE_OPTIONS/i.test(k)).sort() };

if (argv[0] === 'voice') {
  write({ event: 'voice', argv, env });
  const out = argv.find((a) => /\.voice\.gguf$/i.test(a));
  if (mode === 'voice-fail') {
    if (out) fs.writeFileSync(out, 'corrupt partial voice');
    process.stderr.write('speech: internal: failed midway through voice compile\n');
    process.exit(1);
  }
  if (mode === 'voice-slow') {
    if (out) fs.writeFileSync(out, 'partial slow voice');
    setTimeout(() => process.exit(0), 30_000);
    // keep process open until killed or timed out
  } else {
    if (out) fs.writeFileSync(out, 'compiled voice gguf');
    process.exit(0);
  }
} else if (argv[0] === 'devices') {
  write({ event: 'devices', argv, env });
  if (mode === 'nodevices') { process.stderr.write('speech: internal: the Vulkan loader could not be opened\n'); process.exit(1); }
  process.stdout.write(JSON.stringify({ devices: [
    { name: 'CPU', description: 'AMD Ryzen 9 9950X3D 16-Core Processor', kind: 'cpu', memory_total: 1, memory_free: 1 },
    { name: 'Vulkan0', description: 'NVIDIA GeForce RTX 4080 SUPER', kind: 'gpu', memory_total: 1, memory_free: 1 },
    { name: 'Vulkan2', description: 'AMD Radeon AI PRO R9700', kind: 'gpu', memory_total: 1, memory_free: 1 },
  ] }));
  process.exit(0);
} else {

const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
write({ event: 'serve', argv, env, cwd: process.cwd() });
process.stderr.write('speech.cpp 0.11.0 · serve\n\n');
const failWith = (line, code = 1) => setTimeout(() => { process.stderr.write(line + '\n'); process.exit(code); }, 50);

if (mode === 'oom') failWith('speech: out_of_memory (device): could not allocate 22.1 GB on Vulkan2');
else if (mode === 'model') failWith('speech: model_file (model): not a speech.cpp model file');
else if (mode === 'device') failWith('speech: device (device): no device named Vulkan9');
else if (mode === 'usage') failWith('speech serve has no flag --bogus; see speech serve --help', 2);
else {
  setTimeout(() => {
    process.stderr.write(`  drama-3                           synthesis    ${opt('--device') ?? 'Vulkan0'}  0.05 s\n\n`);
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        if (mode === 'silent') { res.writeHead(503); res.end(); return; }
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"ok"}'); return;
      }
      if (req.url === '/exit' && req.method === 'POST') { res.end('bye'); write({ event: 'exit-asked' }); setTimeout(() => process.exit(0), 10); return; }
      res.writeHead(404); res.end();
    });
    server.listen(Number(opt('--port')), opt('--host'), () => {
      process.stderr.write(`  Ready at http://${opt('--host')}:${opt('--port')}/\n    API at http://${opt('--host')}:${opt('--port')}/v1; Ctrl-C stops the server\n\n`);
      write({ event: 'listening' });
      if (mode === 'crash') setTimeout(() => process.exit(5), 400);
    });
  }, 100);
}
}
