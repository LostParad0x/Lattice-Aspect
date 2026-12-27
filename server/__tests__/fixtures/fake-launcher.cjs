/* global require, process, setTimeout, console, __filename */
/* eslint-disable @typescript-eslint/no-require-imports */
// A stand-in for a local model server's launcher (WP11c, 2026-11-04): what Strata's start-strata.ps1 and the 27B's
// qwen38.ps1 start do, without a model. Loopback only; it never touches a real port the app or the owner’s servers use.
//   node fake-launcher.cjs serve  <port> <delayMs>   prints progress, then serves /health and /v1/models on <port> (stays up)
//   node fake-launcher.cjs detach <port> <delayMs>   starts a detached "serve" child and exits 0 at once (Strata's shape)
//   node fake-launcher.cjs fail                      prints a few lines and exits 3 (a launcher that refuses)
//   node fake-launcher.cjs silent <ms>               prints a line, never serves, exits 0 after <ms>
//   node fake-launcher.cjs stop                      prints a line and exits 0 (a clean stop)
//   node fake-launcher.cjs pipe <name> <delayMs> <lifeMs>  after <delayMs> listens on \\.\pipe\<name> for <lifeMs> (a Docker Desktop stand-in)
// Every run appends its mode and arguments to $FAKE_LAUNCHER_LOG when set, so a test can count launches.
const http = require('node:http');
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');
const [mode, a, b, c] = process.argv.slice(2);
if (process.env.FAKE_LAUNCHER_LOG) fs.appendFileSync(process.env.FAKE_LAUNCHER_LOG, `${mode} ${a ?? ''} ${b ?? ''} pid=${process.pid}\n`);
if (mode === 'pipe') {
  setTimeout(() => { const s = net.createServer().listen(`\\\\.\\pipe\\${a}`); setTimeout(() => s.close(() => process.exit(0)), Math.min(Number(c) || 5000, 60000)); }, Number(b) || 0);
}
const forbidden = [4871, 4872, 4873, 4875, 4876, 4877, 4878, 8080, 8081, 8095, 18500];
const port = Number(a);
if ((mode === 'serve' || mode === 'detach') && (!Number.isInteger(port) || forbidden.includes(port))) { console.error('refusing that port'); process.exit(2); }
if (mode === 'serve') {
  // a hard cap on its life, so a stand-in left behind by a failed test still ends (default 2 minutes)
  setTimeout(() => process.exit(0), Number(process.env.FAKE_LAUNCHER_LIFE_MS) || 120000);
  console.log('[stand-in] loading the model (stand-in) ...');
  setTimeout(() => {
    http.createServer((req, res) => {
      const path = (req.url || '/').split('?')[0];
      const json = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      if (path === '/health') return json(200, { status: 'ok', model: 'standin-model', loaded: true, service: 'strata' });
      if (path === '/v1/models') return json(200, { object: 'list', data: [{ id: 'standin-model', object: 'model', max_model_len: 201520 }] });
      json(404, { error: { message: 'not found' } });
    }).listen(port, '127.0.0.1', () => console.log(`ready: http://127.0.0.1:${port}/v1`));
  }, Number(b) || 0);
} else if (mode === 'detach') {
  console.log('[stand-in] starting the server in the background');
  const child = spawn(process.execPath, [__filename, 'serve', a, b], { detached: true, stdio: 'ignore', windowsHide: true });
  console.log(JSON.stringify({ Pid: child.pid }));
  child.unref();
} else if (mode === 'fail') {
  console.log('[stand-in] reading the model ...');
  console.error('ERROR: An inference engine is already running. Inspect GPU occupancy before loading another model.');
  process.exit(3);
} else if (mode === 'silent') {
  console.log('[stand-in] waiting forever (never serves)');
  setTimeout(() => process.exit(0), Math.min(Number(a) || 60000, 120000));
} else if (mode === 'stop') {
  console.log('Stopped only the task-owned stand-in service.');
} else if (mode === 'pipe') {
  console.log(`[stand-in] Docker Desktop stand-in: pipe ${a} after ${b} ms`);
} else { console.error(`unknown mode ${mode}`); process.exit(2); }
