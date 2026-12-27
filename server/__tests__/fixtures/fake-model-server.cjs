/* global require, process, setTimeout */
/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';
// A stand-in for a local model server (upgrade plan 4.4 tests): llama.cpp's server (--port N) or Ollama's (OLLAMA_HOST).
// Loopback only, and it ends itself after STANDIN_LIFE_MS (20 s by default) whatever happens.
// STANDIN_MODE: ok (answers /health, /v1/models and /api/tags), silent (listens, health answers 503 forever),
// crash (writes an error and exits 3 before listening). Cockpit plan C2: props-<n> is ok and also answers GET /props with a
// served window of n tokens and image input on; props-broken is ok and answers /props with text that is not JSON.
const http = require('node:http');

const args = process.argv.slice(2);
const at = args.indexOf('--port');
const host = process.env.OLLAMA_HOST || '';
const port = at >= 0 ? Number(args[at + 1]) : Number(host.split(':')[1] || 0);
const given = process.env.STANDIN_MODE || 'ok';
const props = /^props-(\d+|broken)$/.exec(given);
const mode = props ? 'ok' : given;
const life = Number(process.env.STANDIN_LIFE_MS || 20000);
setTimeout(() => process.exit(0), life).unref();

process.stderr.write(`standin: args=${JSON.stringify(args)} ollama_host=${host || '-'} ctx=${process.env.OLLAMA_CONTEXT_LENGTH || '-'} secret=${process.env.STANDIN_SECRET_TOKEN ? 'present' : 'absent'}\n`);
if (mode === 'crash') {
  process.stderr.write('standin: error: could not load the model\n');
  process.exit(3);
}
const server = http.createServer((req, res) => {
  const route = (req.url || '/').split('?')[0];
  const json = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  if (mode === 'silent') return json(503, { error: { message: 'Loading model' } });
  if (route === '/health') return json(200, { status: 'ok' });
  if (route === '/v1/models') return json(200, { object: 'list', data: [{ id: 'standin-model', object: 'model', owned_by: 'llamacpp' }] });
  if (route === '/api/tags') return json(200, { models: [{ name: 'standin:latest', size: 1000 }] });
  if (route === '/props' && props && props[1] === 'broken') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('not json'); }
  if (route === '/props' && props) return json(200, { default_generation_settings: { n_ctx: Number(props[1]) }, modalities: { vision: true, audio: false } });
  return json(404, { error: { message: 'not found' } });
});
server.listen(port, '127.0.0.1', () => process.stderr.write(`standin: listening on 127.0.0.1:${port}\n`));
process.on('SIGTERM', () => process.exit(0));
