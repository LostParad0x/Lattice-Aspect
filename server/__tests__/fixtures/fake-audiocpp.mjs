// A stand-in for audio.cpp's audiocpp_server.exe (2026-11-23; server/voice/talk/speech/audiocpp-host.ts and audiocpp.ts).
// Run as
//   node fake-audiocpp.mjs <log file> <modes> --config <file.json>
// It reads the config the host wrote and listens where it says (127.0.0.1 and its port): GET /health answers
// {"status":"ok"} at once, as the real server does before its model is loaded; POST /v1/audio/speech with
// stream_format "audio" streams raw 16-bit mono PCM at 44,100 Hz in chunks; without stream_format it answers a whole WAV
// file. The first speech request loads the model (the lazy load, as measured on the real server): it waits `load=<ms>`
// before its first chunk (default 0). Each request's body is logged.
// <modes> is a comma list: one of ok, slow (a 400 ms first chunk on every request), error (every speech request after the
// load is refused with audio.cpp's error shape), cut (it exits in the middle of the first stream after the load), oom and
// bind (a line on stderr and an exit before it listens), silent (never healthy), crash (healthy, answers the load, then
// ends by itself when the next speech request arrives: an event, never a timer, so it always follows the load); and any of
// load=<ms> (how long the load takes), loadfail (the load is refused), nosound (the load answers with no sound) and route
// (it offers POST /v1/models/load, which waits the load and answers 200; without it that route answers 404, as a server
// that does not offer it). It touches no GPU and reaches nothing, and it ends by itself after 60 seconds whatever happens.
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import http from 'node:http';
import process from 'node:process';
import { setTimeout } from 'node:timers';

const [log, modes = 'ok', ...argv] = process.argv.slice(2);
const flags = modes.split(',');
const mode = flags[0];
const has = (f) => flags.includes(f);
const loadMs = Number(flags.find((f) => f.startsWith('load='))?.slice(5) ?? 0);
const write = (event) => fs.appendFileSync(log, JSON.stringify({ ...event, pid: process.pid, at: Date.now() }) + '\n');
setTimeout(() => process.exit(0), 60_000);
const env = { noColor: process.env.NO_COLOR ?? null, keys: Object.keys(process.env).filter((k) => /KEY|TOKEN|SECRET|PROXY|NODE_OPTIONS/i.test(k)).sort() };
const at = argv.indexOf('--config');
const configFile = at >= 0 ? argv[at + 1] : undefined;
const config = configFile ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {};
write({ event: 'serve', argv, env, cwd: process.cwd(), config });
process.stdout.write('audio.cpp 0.9.6\nbackends: cpu,cuda\n');
const failWith = (line, code = 1) => setTimeout(() => { process.stderr.write(line + '\n'); process.exit(code); }, 50);

/** One 20 ms frame of a 440 Hz tone at 44,100 Hz: loud enough that the misfire guard hears sound. */
function frame() {
  const n = 882, b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 44100)), i * 2);
  return b;
}

function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8, 'latin1'); h.write('fmt ', 12, 'latin1');
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(44100, 24); h.writeUInt32LE(88200, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36, 'latin1'); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const refuse = (res, message) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message, type: 'server_error' } })); };

if (mode === 'oom') failWith('ggml_cuda: CUDA error: out of memory while loading drama-3');
else if (mode === 'bind') failWith('server: failed to bind 127.0.0.1: address already in use');
else {
  let loaded = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      if (mode === 'silent') { res.writeHead(503); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok', models: ['drama-3'], loaded: loaded ? ['drama-3'] : [] })); return;
    }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* logged as it came */ }
      if (req.url === '/v1/models/load' && req.method === 'POST' && has('route')) {
        write({ event: 'load-route', body });
        setTimeout(() => { loaded = true; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"loaded"}'); }, loadMs);
        return;
      }
      if (req.url !== '/v1/audio/speech' || req.method !== 'POST') { write({ event: 'other', method: req.method, url: req.url }); res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":{"message":"not found","type":"invalid_request_error"}}'); return; }
      const loading = !loaded;
      write({ event: 'speech', body, loading });
      if (!loading && mode === 'crash') { write({ event: 'crash' }); process.exit(5); }
      if (loading && has('loadfail')) { refuse(res, 'the model could not be loaded'); return; }
      if (!loading && mode === 'error') { refuse(res, 'the model could not be loaded'); return; }
      const frames = Math.max(5, Math.min(100, String(body.input ?? '').split(/\s+/).length * 10));
      const begin = () => {
        loaded = true;
        if (loading && has('nosound')) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(); return; }
        if (body.stream_format !== 'audio') { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(wav(Buffer.concat(Array.from({ length: frames }, frame)))); return; }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' });
        let sent = 0;
        const next = () => {
          if (res.destroyed) return;
          if (mode === 'cut' && !loading && sent === 3) { write({ event: 'cut' }); process.exit(7); }
          if (sent >= frames) { res.end(); return; }
          res.write(frame()); sent++;
          setTimeout(next, 2);
        };
        setTimeout(next, mode === 'slow' ? 400 : 20);
      };
      if (loading && loadMs) setTimeout(begin, loadMs); else begin();
    });
  });
  server.listen(Number(config.port), config.host, () => { write({ event: 'listening' }); });
}
