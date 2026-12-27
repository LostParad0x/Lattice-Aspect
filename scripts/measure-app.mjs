// Upgrade plan, package 0.0: one reproducible set of measurements of a running Agentic OS, so each speed fix can show
// a before and an after taken the same way. Read-only: GET requests to routes that change nothing, and a process
// sampler (measure-app-procs.ps1) that only reads the process list. It never calls /api/overview or /api/home/projects,
// because those register newly found vault projects as they read.
// Usage: node scripts/measure-app.mjs [--url http://127.0.0.1:4871] [--data <its data folder>] [--seconds 60] [--label text] [--out file.json]
// Hard limits: 5 to 120 seconds; the sampler is killed 30 seconds after that at the latest.
// The routes it times answer only to the page key since 2026-11-10 (security review H2). The key is read only when --data
// names the app's data folder (review of claude/upgrade-sec-reads, finding 7: never by default), and sent only once the app
// on --url proved it holds it (H1, scripts/service-proof.mjs). Without it only /api/health is timed and the result says
// what was not measured; a build from before that answers those routes without the key. --data naming the real data
// folder reads the real page.key, which an agent does only with the owner's OK (AGENTS.md rule 3).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { provenCookie } from './service-proof.mjs';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
};
const base = arg('url', 'http://127.0.0.1:4871');
const seconds = Number(arg('seconds', '60'));
const label = arg('label', '');
const out = arg('out', '');
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error('--url must be a loopback address, http://127.0.0.1:<port>.');
if (!Number.isInteger(seconds) || seconds < 5 || seconds > 120) throw new Error('--seconds must be a whole number from 5 to 120.');
const data = arg('data', '');
const cookie = data ? await provenCookie(Number(base.split(':').pop()), path.resolve(data)) : undefined;
if (data && !cookie) console.error(`The app at ${base} did not prove it holds the page key in ${path.resolve(data)}, so the key was not sent.`);

/** One GET: how long it took and how many bytes came back. Never throws; a failure is recorded as such. */
const get = (route) => new Promise((resolve) => {
  const started = performance.now();
  const req = http.get(base + route, { timeout: 5000, headers: cookie ? { cookie } : {} }, (res) => {
    let bytes = 0;
    res.on('data', (d) => { bytes += d.length; });
    res.on('end', () => resolve({ ms: performance.now() - started, bytes, status: res.statusCode }));
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', (err) => resolve({ ms: performance.now() - started, bytes: 0, status: 0, error: err.message }));
});

const summary = (values) => {
  const s = [...values].sort((a, b) => a - b);
  const at = (q) => (s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))] * 10) / 10 : null);
  return { count: s.length, p50: at(0.5), p95: at(0.95), max: at(1), over250ms: s.filter((v) => v > 250).length };
};

const first = await get('/api/health');
if (first.status !== 200) throw new Error(`The app did not answer at ${base}: ${first.error ?? first.status}`);

const here = path.dirname(fileURLToPath(import.meta.url));
const sampler = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'measure-app-procs.ps1'), '-Seconds', String(seconds)], { windowsHide: true });
let sampled = '';
let samplerError = '';
sampler.stdout.on('data', (d) => { sampled += d; });
sampler.stderr.on('data', (d) => { samplerError += d; });
const samplerDone = new Promise((resolve) => sampler.on('close', resolve));
const kill = setTimeout(() => sampler.kill(), (seconds + 30) * 1000);

const health = [];
// The agents list as the page's own poll asks for it since upgrade plan 0.4b (ended=recent: without the observed sessions
// that ended over a day ago). A build from before it ignores the parameter and answers in full, which is what the 0.0
// baselines recorded as /api/agents: the same three requests either way, so the figures compare.
const routes = { '/api/agents?ended=recent': [], '/api/managed/status': [], '/api/tasks': [] };
const sizes = {};
const failures = [];
// A build since 2026-11-10 refuses them without the key (403), asked once here; one from before answers them without it.
const guardedOpen = !!cookie || (await get('/api/tasks')).status !== 403;
const end = performance.now() + seconds * 1000;
let tick = 0;
while (performance.now() < end) {
  const h = await get('/api/health');
  if (h.status === 200) health.push(h.ms); else failures.push({ route: '/api/health', ...h });
  // the heavier routes every 5 seconds, one after another, the way the client's polls arrive
  if (guardedOpen && tick % 20 === 0) {
    for (const route of Object.keys(routes)) {
      const r = await get(route);
      if (r.status === 200) { routes[route].push(r.ms); sizes[route] = r.bytes; } else failures.push({ route, ...r });
    }
  }
  tick++;
  await wait(250);
}
await samplerDone;
clearTimeout(kill);

let processes;
try {
  processes = JSON.parse(sampled);
} catch {
  processes = { error: (samplerError || sampled || 'the process sampler gave no answer').trim().slice(0, 400) };
}
const result = {
  label,
  takenAt: new Date().toISOString(),
  base,
  seconds,
  health: summary(health),
  routes: Object.fromEntries(Object.entries(routes).map(([route, ms]) => [route, { ...summary(ms), bytes: sizes[route] ?? null }])),
  failures: failures.slice(0, 10),
  processes,
  notMeasured: [
    ...(guardedOpen ? [] : [`${Object.keys(routes).join(', ')}: they answer only to the page key, and ${data ? `the app did not prove it holds the key in ${path.resolve(data)}` : 'no --data named the folder to read it from'}`]),
    'GPU load directly (the GPU process CPU time stands in for it)', 'renderer re-renders', 'git processes that live under 400 ms can be missed',
  ],
};
const text = JSON.stringify(result, null, 2);
if (out) {
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, text + '\n');
}
console.log(text);
