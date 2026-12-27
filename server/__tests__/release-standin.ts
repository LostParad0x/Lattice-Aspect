import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpDir, waitFor } from './helpers.js';
import { standInGateway } from './release-gateway-standin.js';

/**
 * Stand-ins for `release.mjs install --restart` (upgrade plan 1.5). Nothing here is the real app, its port, its build,
 * its data or its backups: a stage is a folder of the test's own with
 *   repo/      a tiny "repository": package.json whose build writes dist/, as npm run build does for the real one
 *   shell/     launcher.mjs, the stand-in desktop shell: it loads repo/dist/app.mjs and keeps running, as the installed
 *              app loads the repository's dist. A good build serves /api/health and the routes the idle check reads.
 *   close.mjs  the stand-in for scripts/quit-app.ps1: asks the app to quit by its PID (a file named for that PID, which
 *              the app looks for, is what the session-end request is to the real one) and waits; with --leftover it ends,
 *              by that PID, a start that has no window to ask
 *   open.mjs   the stand-in for scripts/open-app.ps1: starts the shell detached
 *   data/ backups/ leases/ updating.json   the data folder, the snapshots, the lease folder and the gateway's marker
 * and two loopback ports of its own. Every stand-in app ends by itself after 90 s, leaves when ctl/quit-all appears, and
 * is ended by its PID at the end of its test if it is still there and can be told to be that stand-in (standInAlive:
 * its id and heartbeat, never its number alone).
 */
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const RELEASE = path.join(repoRoot, 'scripts', 'release.mjs');
/** good: healthy. unhealthy: listens and has a window, but its health route answers 500. never-listens: stays, with no
 * window and nothing listening (an app stopped at an error dialog). fail: the build itself fails part-way. */
export type BuildKind = 'good' | 'unhealthy' | 'never-listens' | 'fail';

/** gatewayBackend: where the stand-in gateway says whether it reads from the app (AOS_GATEWAY_BACKEND); gatewayEntry and
 * gatewayStart: its entry file and the script that starts a new one, for --restart-gateway. */
export interface Stage { root: string; repo: string; data: string; backups: string; ctl: string; leases: string; marker: string; port: number; gatewayPort: number; exe: string; closer: string; opener: string; wrapper: string; gatewayBackend: string; gatewayEntry: string; gatewayStart: string }

/**
 * How old a stand-in's heartbeat may be for it to count as running. The launcher moves its alive file's time every 200 ms
 * and removes the file when it leaves; one ended by force stops moving it. So a process number alone never stands for a
 * stand-in: Windows hands numbers out again quickly, and a number that came back belongs to someone else (2026-11-10, a
 * security review: the rollback test once took a reused number for an app it had closed, and the cleanup ended any
 * listed number that looked alive). Ten seconds, so a stand-in starved for a few seconds on a busy PC is not read as gone
 * (a second review); a stand-in ended by force is told apart sooner, by the beats it no longer makes after the kill, and
 * its alive file is then removed.
 */
const BEAT_MS = 10_000;

const BUILD = (ctl: string) => `
import fs from 'node:fs';
import path from 'node:path';
const ctl = ${JSON.stringify(ctl)}, dist = path.join(process.cwd(), 'dist');
const next = JSON.parse(fs.readFileSync(path.join(ctl, 'next-build.json'), 'utf8'));
let marker = null;
try { marker = JSON.parse(fs.readFileSync(process.env.AOS_UPDATE_MARKER, 'utf8')); } catch { /* none */ }
fs.writeFileSync(path.join(ctl, 'build-ran.json'), JSON.stringify({ at: new Date().toISOString(), marker }));
console.log('stand-in build: ' + next.kind + ' ' + next.label);
if (next.hold) {
  fs.writeFileSync(path.join(ctl, 'build-waiting'), '');
  const until = Date.now() + 20000;
  while (!fs.existsSync(path.join(ctl, 'build-go')) && Date.now() < until) await new Promise((r) => setTimeout(r, 40));
}
if (next.kind === 'fail') {
  // as a real build that fails part-way: some of the build that was there is already gone
  fs.rmSync(path.join(dist, 'client'), { recursive: true, force: true });
  console.error('stand-in build: failed on purpose');
  process.exit(1);
}
const put = (rel, text) => { const file = path.join(dist, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
put('server/server/orchestration/store.js', 'export const ORCH_SCHEMA = 7;\\n');
put('server/shared/access.js', 'export const ACCESS_CONTRACT = 5;\\n');
// a build with the service's proof to the gateway carries its module (release.mjs gatewayMismatch); "older" is one from before
if (!next.older) put('server/server/lib/delivery-proof.js', 'export const DELIVERY_PROOF_ROUTE = "/api/platform/mcp/proof";\\n');
else fs.rmSync(path.join(dist, 'server', 'server', 'lib', 'delivery-proof.js'), { force: true });
put('client/index.html', '<title>' + next.label + '</title>\\n');
// the stamp release.mjs fixed before this build ran (Issues and Releases A2), compiled in as the page's is
if (process.env.AOS_BUILD_STAMP) put('client/stamp.txt', process.env.AOS_BUILD_STAMP + '\\n');
put('app.mjs', fs.readFileSync(path.join(process.cwd(), 'app.template.mjs'), 'utf8').replace('__KIND__', next.kind).replace('__LABEL__', next.label).replace('__IDENTITY__', next.identity === false ? 'false' : 'true'));
`;

const APP = `
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const KIND = '__KIND__', LABEL = '__LABEL__';
// a build that reports the identity it loaded (Issues and Releases A2); false: one from before identity reporting
const IDENTITY = __IDENTITY__;
const DEFAULTS = { terminals: { sessions: [] }, voice: { call: null }, pause: { level: 'off', work: [], counts: { running: 0, held: 0, draining: 0, cancelling: 0, stopped: 0 } } };
export async function start({ port, ctl, data }) {
  if (KIND === 'never-listens') return { window: false };
  // as the service (server/system/build-records.ts): the manifest beside the running code, read once at start with a new
  // boot id, and never read again, whatever the disk holds later
  let loaded;
  if (IDENTITY) {
    const bootId = crypto.randomUUID(), startedAt = new Date().toISOString();
    try {
      const m = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'build-manifest.json'), 'utf8'));
      loaded = Object.freeze({ identityVersion: 1, known: true, buildId: m.buildId, stamp: m.stamp, builtAt: m.builtAt, bootId, startedAt });
    } catch { loaded = Object.freeze({ identityVersion: 1, known: false, reason: 'missing', bootId, startedAt }); }
  }
  fs.appendFileSync(path.join(ctl, 'loaded.log'), JSON.stringify({ label: LABEL, pid: process.pid, build: loaded ?? null }) + '\\n');
  const state = () => { try { return JSON.parse(fs.readFileSync(path.join(ctl, 'state.json'), 'utf8')); } catch { return {}; } };
  // the page key and the gateway's delivery key, kept in the data folder as the real service keeps them
  // (server/lib/page-key.ts, server/platform/mcp-inbox.ts)
  const kept = (file) => {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch { /* made below */ }
    const made = crypto.randomBytes(32).toString('base64url');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, made + '\\n');
    return made;
  };
  const key = kept(path.join(data, 'page.key')), delivery = kept(path.join(data, 'mcp', 'delivery.key'));
  const server = http.createServer((req, res) => {
    const s = state(), url = req.url.split('?')[0], query = new URL(req.url, 'http://127.0.0.1').searchParams;
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    // as the service since 2026-11-10 (security review H1 and H2): the proof under its key, and its reads only to that
    // key's cookie. legacy: a build from before, whose health names its folder, whose reads need no key and which has no
    // proof. otherKey: the service of another data folder, which proves a key of its own.
    const gateway = url === '/api/health' && req.headers['x-agentic-os-mcp-delivery'] === delivery;
    // legacy: true, or the label of the one build that is from before (the first install's rehearsal: v1 older, v2 new)
    const legacy = s.legacy === true || s.legacy === LABEL, held = legacy || gateway || (req.headers.cookie ?? '').split(';').some((part) => part.trim() === 'aos-page-' + port + '=' + key);
    // every request in order, with whether it carried a cookie, and the ones that did: what a test reads to see who was
    // sent the key, and when
    fs.appendFileSync(path.join(ctl, 'requests.log'), url + (req.headers.cookie ? ' cookie' : '') + '\\n');
    // every request that carried a cookie, by its path: what a test reads to see who was sent the key
    if (req.headers.cookie) fs.appendFileSync(path.join(ctl, 'cookies.log'), url + '\\n');
    // and the service's proof to the MCP gateway (server/lib/delivery-proof.ts), under the delivery key
    if (url === '/api/platform/mcp/proof' && !legacy) return send(200, { proof: crypto.createHmac('sha256', delivery).update('agentic-os gateway proof 1\\n127.0.0.1:' + port + '\\n' + (query.get('nonce') ?? '')).digest('base64url') });
    if (url === '/api/page/proof' && !legacy) return send(200, { proof: crypto.createHmac('sha256', s.otherKey ? 'o'.repeat(43) : key).update('agentic-os page proof 1\\n127.0.0.1:' + port + '\\n' + (query.get('nonce') ?? '')).digest('base64url') });
    if (url === '/api/health') return KIND === 'unhealthy' ? send(500, { ok: false }) : send(200, held ? { ok: true, name: 'agentic-os', version: LABEL, ...(loaded ? { build: loaded } : {}), platform: process.platform, time: new Date().toISOString(), dataDir: s.dataDir ?? data, vault: { available: false }, memory: { canonicalWritesEnabled: false } } : { ok: true, name: 'agentic-os', version: LABEL });
    if (!held) return send(403, { error: 'stand-in: the page key is needed', code: 'FORBIDDEN' });
    if (url === '/api/managed/status') return send(200, { sessions: s.managed ?? [] });
    for (const [route, key] of [['/api/terminals', 'terminals'], ['/api/voice/status', 'voice'], ['/api/pause', 'pause']]) {
      if (url !== route) continue;
      return typeof s[key] === 'number' ? send(s[key], { error: 'stand-in' }) : send(200, s[key] ?? DEFAULTS[key]);
    }
    send(404, { error: 'not found' });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { server, window: true };
}
`;

const LAUNCHER = `
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const arg = (name) => process.argv[process.argv.indexOf('--' + name) + 1];
const repo = arg('repo'), ctl = arg('ctl'), port = Number(arg('port')), data = arg('data');
// who this stand-in is: its start and an id of its own, and a heartbeat (the file's time, moved every 200 ms) while it
// runs, so a process that only got its number again from Windows is never taken for it
const mine = path.join(ctl, 'alive-' + process.pid), id = randomUUID();
fs.writeFileSync(mine, JSON.stringify({ startedAt: new Date().toISOString(), id }));
setInterval(() => { try { const t = new Date(); fs.utimesSync(mine, t, t); } catch { /* it is leaving */ } }, 200);
fs.writeFileSync(path.join(ctl, 'app.pid'), String(process.pid));
fs.appendFileSync(path.join(ctl, 'pids.log'), process.pid + ' ' + id + '\\n');
let server;
const leave = (code) => {
  for (const file of [mine, path.join(ctl, 'window-' + process.pid)]) { try { fs.unlinkSync(file); } catch { /* not there */ } }
  if (server) { server.close(); server.closeAllConnections(); }
  process.exit(code);
};
// every stand-in has a time limit of its own
setTimeout(() => leave(0), 90000);
const state = () => { try { return JSON.parse(fs.readFileSync(path.join(ctl, 'state.json'), 'utf8')); } catch { return {}; } };
setInterval(() => {
  if (fs.existsSync(path.join(ctl, 'quit-all'))) leave(0);
  // the graceful request, by PID: what the session-end request is to the real app. A stubborn one ignores it.
  if (!fs.existsSync(path.join(ctl, 'quit-' + process.pid)) || state().stubborn) return;
  // as an app whose quit could not settle a runtime: it records the custody it leaves unresolved, and quits
  if (state().custodyOnQuit) {
    fs.mkdirSync(path.join(data, 'orchestration'), { recursive: true });
    fs.writeFileSync(path.join(data, 'orchestration', 'custody.json'), JSON.stringify({ version: 1, records: [{ sessionId: 'b'.repeat(32), actionId: 'c'.repeat(32), state: 'cleanup-pending' }] }));
  }
  leave(0);
}, 40);
try {
  const build = await import(pathToFileURL(path.join(repo, 'dist', 'app.mjs')).href);
  const started = await build.start({ port, ctl, data });
  server = started.server;
  if (started.window) fs.writeFileSync(path.join(ctl, 'window-' + process.pid), '');
} catch (error) {
  fs.appendFileSync(path.join(ctl, 'crashes.log'), String(error && error.message || error) + '\\n');
  leave(1);
}
`;

const CLOSE = (ctl: string) => `
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { provenCookie } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, 'scripts', 'service-proof.mjs')).href)};
const ctl = ${JSON.stringify(ctl)};
const args = process.argv.slice(2), opt = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined; }, flag = (name) => args.includes('--' + name);
fs.appendFileSync(path.join(ctl, 'calls.log'), JSON.stringify({ helper: 'close', port: opt('port'), executable: opt('executable'), waitSeconds: opt('waitSeconds'), force: flag('force'), leftover: flag('leftover'), startedAfter: opt('startedAfter') }) + '\\n');
const done = (result, code, message, pids = []) => { console.log(message); console.log(JSON.stringify({ result, pids, message })); process.exit(code); };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
// this stage's stand-in, not just its number: a process with it whose alive file's heartbeat is fresh (release-standin.ts)
const ours = (pid) => { if (!alive(pid)) return false; try { return Date.now() - fs.statSync(path.join(ctl, 'alive-' + pid)).mtimeMs < ${BEAT_MS}; } catch { return false; } };
const gone = async (pid, ms) => { const until = Date.now() + ms; while (ours(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 40)); return !ours(pid); };
const port = Number(opt('port')), wait = Number(opt('waitSeconds')) * 1000;
let pid = 0;
try { pid = Number(fs.readFileSync(path.join(ctl, 'app.pid'), 'utf8')); } catch { /* no app was started */ }
if (!pid || !ours(pid)) done('not-running', 0, 'The stand-in app is not running.');
if (flag('leftover')) {
  let began = NaN;
  try { began = Date.parse(JSON.parse(fs.readFileSync(path.join(ctl, 'alive-' + pid), 'utf8')).startedAt); } catch { /* it left meanwhile */ }
  if (!(began >= Date.parse(opt('startedAfter')))) done('not-running', 0, 'No stand-in process was started since ' + opt('startedAfter') + '.');
  const listening = await new Promise((resolve) => { const s = net.connect({ host: '127.0.0.1', port }); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); });
  if (listening) done('refused', 3, 'Something listens on port ' + port + ', so PID ' + pid + ' is not ended by force. Nothing was ended.', [pid]);
  // by the PID the process this stage's own opener started reported
  const killedAt = Date.now(), file = path.join(ctl, 'alive-' + pid);
  process.kill(pid);
  // ended: its number is gone, or it has not beaten since it was ended (a number Windows handed out again does not beat)
  const beat = () => { try { return fs.statSync(file).mtimeMs; } catch { return -Infinity; } };
  const ended = () => !alive(pid) || (Date.now() - killedAt > 1000 && beat() <= killedAt);
  const until = Date.now() + wait;
  while (!ended() && Date.now() < until) await new Promise((r) => setTimeout(r, 40));
  if (ended()) { try { fs.unlinkSync(file); } catch { /* it left it already */ } done('ended', 0, 'Ended PID ' + pid + ': started since ' + opt('startedAfter') + ', with no window to ask and nothing listening on port ' + port + '.', [pid]); }
  done('still-running', 4, 'PID ' + pid + ' is still running.', [pid]);
}
if (!fs.existsSync(path.join(ctl, 'window-' + pid))) done('not-running', 0, 'No window belongs to the stand-in app: nothing to ask.');
if (!flag('force')) {
  let busy = 0;
  // as scripts/quit-app.ps1: the page key of --dataDir, sent only once the service proved it holds it
  const cookie = opt('dataDir') ? await provenCookie(port, opt('dataDir')) : undefined;
  try { busy = (await (await fetch('http://127.0.0.1:' + port + '/api/managed/status', { signal: AbortSignal.timeout(5000), headers: cookie ? { cookie } : {} })).json()).sessions.filter((s) => ['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested'].includes(s.execution)).length; }
  catch { done('refused', 3, 'The service on port ' + port + ' did not say whether work is running; nothing sent.', [pid]); }
  if (busy) done('refused', 3, busy + ' managed session(s) are working; nothing sent.', [pid]);
}
fs.writeFileSync(path.join(ctl, 'quit-' + pid), '');
if (await gone(pid, wait)) done('exited', 0, 'The stand-in app (PID ' + pid + ') exited.', [pid]);
done('still-running', 4, 'The stand-in app (PID ' + pid + ') is still running ' + opt('waitSeconds') + ' s after it was asked to quit.', [pid]);
`;

const OPEN = (s: Pick<Stage, 'ctl' | 'repo' | 'data' | 'port'>, launcher: string) => `
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const ctl = ${JSON.stringify(s.ctl)}, launcher = ${JSON.stringify(launcher)};
const args = process.argv.slice(2), exe = args[args.indexOf('--executable') + 1];
const log = path.join(ctl, 'calls.log');
fs.appendFileSync(log, JSON.stringify({ helper: 'open', executable: exe }) + '\\n');
const opens = fs.readFileSync(log, 'utf8').split('\\n').filter((line) => line.includes('"helper":"open"')).length;
let mode = 'ok';
try { mode = fs.readFileSync(path.join(ctl, 'open-mode'), 'utf8').trim(); } catch { /* the usual one */ }
// fail: refuses. nothing: says it opened the app and starts none. once: starts it the first time it is asked, and none after.
// later: starts none the first time it is asked, and starts it every time after.
if (mode === 'fail') { console.log('Refused: the stand-in opener was told to fail; nothing was started.'); process.exit(3); }
if (mode === 'nothing' || (mode === 'once' && opens > 1) || (mode === 'later' && opens === 1)) { console.log('Asked nobody to open ' + exe + ' (stand-in).'); process.exit(0); }
const child = spawn(process.execPath, [launcher, '--repo', ${JSON.stringify(s.repo)}, '--port', ${JSON.stringify(String(s.port))}, '--ctl', ctl, '--data', ${JSON.stringify(s.data)}], { cwd: path.dirname(launcher), env: process.env, detached: true, stdio: 'ignore', windowsHide: true });
child.unref();
console.log('Asked the stand-in shell to open ' + exe + ' (PID ' + child.pid + ').');
`;

/** The stand-in for the MCP gateway: release-gateway-standin.ts. */
const GATEWAY = standInGateway;

/** Runs release.mjs as it is, and turns the word "interrupt" on its input into the signal Ctrl+C raises (Node cannot send one to a child on Windows). */
const WRAPPER = `
import { pathToFileURL } from 'node:url';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { if (chunk.includes('interrupt')) process.emit('SIGINT'); });
const [release, ...rest] = process.argv.slice(2);
process.argv = [process.argv[0], release, ...rest];
await import(pathToFileURL(release).href);
`;

/** A loopback port nothing listens on at this moment (never one of the app's own). */
export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
  if (port >= 4870 && port <= 4880) throw new Error('an app port was handed out');
  return port;
}

/** Something that accepts connections on a port, as a gateway does: the fake gateway. */
export async function listenOn(port: number): Promise<() => Promise<void>> {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return () => new Promise<void>((resolve) => { server.close(() => resolve()); });
}

/** older: a build from before the service's proof to the gateway (it carries no server/lib/delivery-proof.js). identity:
 * false makes a build from before identity reporting (Issues and Releases A2): its health names no build at all. */
export function nextBuild(stage: Stage, kind: BuildKind, label: string, hold = false, older = false, identity = true): void {
  fs.writeFileSync(path.join(stage.ctl, 'next-build.json'), JSON.stringify({ kind, label, hold, older, identity }));
}
/** What each stand-in app reported loading at its start (its label, PID and build), in the order they started. */
export function loadedBuilds(stage: Stage): Array<{ label: string; pid: number; build: { known: boolean; buildId?: string; stamp?: string; bootId: string } | null }> {
  try { return fs.readFileSync(path.join(stage.ctl, 'loaded.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
}
/** What the stand-in app answers on the routes the idle check reads (terminals, voice, pause: a body, or a status), whether it
 * ignores a quit request (stubborn), and whether it leaves unresolved custody behind as it quits (custodyOnQuit). */
export function setState(stage: Stage, state: Record<string, unknown>): void {
  fs.writeFileSync(path.join(stage.ctl, 'state.json'), JSON.stringify(state));
}

const stages: Stage[] = [];
/** A stage whose dist holds a build of the given kind, labelled v1. No app runs yet. */
export async function makeStage(kind: BuildKind = 'good', options: { isolatedCopy?: boolean } = {}): Promise<Stage> {
  const root = tmpDir('aos-restart-');
  const dir = (name: string) => { const d = path.join(root, name); fs.mkdirSync(d, { recursive: true }); return d; };
  const stage: Stage = {
    root, repo: dir('repo'), data: dir('data'), backups: dir('backups'), ctl: dir('ctl'), leases: dir('leases'), marker: path.join(root, 'updating.json'),
    port: await freePort(), gatewayPort: await freePort(), exe: path.join(dir('app'), 'Agentic OS.exe'), closer: path.join(root, 'close.mjs'), opener: path.join(root, 'open.mjs'), wrapper: path.join(root, 'wrapper.mjs'),
    gatewayBackend: path.join(root, 'gateway-backend.json'), gatewayEntry: path.join(dir('gateway/server/mcp-gateway'), 'index.mjs'), gatewayStart: path.join(root, 'gateway-start.ps1'),
  };
  fs.writeFileSync(stage.gatewayEntry, GATEWAY(stage.ctl));
  // what --restart-gateway runs after it ends the old one: a new stand-in gateway, started as the real start script starts
  // the real one (hidden, not a child of the script)
  const quoted = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const line = gatewayArgs(stage, 'new').map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  fs.writeFileSync(stage.gatewayStart, `Start-Process -FilePath ${quoted(process.execPath)} -ArgumentList ${quoted(line)} -WindowStyle Hidden\r\n`);
  const launcher = path.join(dir('shell'), 'launcher.mjs');
  fs.writeFileSync(launcher, LAUNCHER);
  fs.writeFileSync(stage.closer, CLOSE(stage.ctl));
  fs.writeFileSync(stage.opener, OPEN(stage, launcher));
  fs.writeFileSync(stage.wrapper, WRAPPER);
  fs.writeFileSync(path.join(stage.repo, 'package.json'), JSON.stringify({ name: 'aos-restart-stand-in', version: '0.0.1', private: true, type: 'module', scripts: { build: 'node build.mjs' } }));
  fs.writeFileSync(path.join(stage.repo, 'build.mjs'), BUILD(stage.ctl));
  fs.writeFileSync(path.join(stage.repo, 'app.template.mjs'), APP);
  fs.writeFileSync(path.join(stage.repo, '.gitignore'), 'dist/\n');
  // a repository of its own, so the snapshot's git calls never reach a repository the temp folder happens to sit in
  // A v2 install refuses a primary checkout. Its isolated stage is a standalone source copy outside Git.
  if (!options.isolatedCopy) execFileSync('git', ['init', '-q', stage.repo], { stdio: 'ignore', timeout: 30_000, windowsHide: true, env: process.env });
  nextBuild(stage, kind, 'v1');
  buildNow(stage);
  stages.push(stage);
  return stage;
}
/** Builds the stage's dist now, as nextBuild says, the way makeStage builds v1 (no app is started, no install recorded). */
export function buildNow(stage: Pick<Stage, 'repo' | 'ctl' | 'marker'>): void {
  execFileSync(process.execPath, ['build.mjs'], { cwd: stage.repo, stdio: 'ignore', timeout: 30_000, windowsHide: true, env: { ...process.env, AOS_UPDATE_MARKER: stage.marker } });
  fs.rmSync(path.join(stage.ctl, 'build-ran.json'), { force: true });
}

/** The stand-in app's health answer as anything without its key gets it: up, and its build (security review H2). */
export async function health(stage: Stage): Promise<{ version: string } | undefined> {
  try { const r = await fetch(`http://127.0.0.1:${stage.port}/api/health`, { signal: AbortSignal.timeout(2000) }); const j = await r.json() as { ok?: boolean; version: string }; return j.ok ? j : undefined; } catch { return undefined; }
}
/** The stand-in gateway's command line after node: its entry file first, as the real gateway's names server/mcp-gateway/index.ts. */
export function gatewayArgs(stage: Stage, kind: 'new' | 'old'): string[] {
  return [stage.gatewayEntry, '--port', String(stage.gatewayPort), '--service', String(stage.port), '--data', stage.data, '--file', stage.gatewayBackend, '--kind', kind];
}
/** Starts a stand-in gateway on the stage's gateway port and waits until it listens. It ends with the stage (endStages). */
export async function startGatewayStandIn(stage: Stage, kind: 'new' | 'old'): Promise<number> {
  return (await startGatewayChild(stage, kind)).pid!;
}
/** Keep the original handle when the check must distinguish an exit from reuse of its PID by the next gateway. */
export async function startGatewayChild(stage: Stage, kind: 'new' | 'old'): Promise<ChildProcess> {
  const child = spawn(process.execPath, gatewayArgs(stage, kind), { stdio: 'ignore', windowsHide: true, env: process.env });
  child.unref();
  const t0 = Date.now();
  while (!(await new Promise<boolean>((resolve) => { const s = net.connect({ host: '127.0.0.1', port: stage.gatewayPort }); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); }))) {
    if (Date.now() - t0 > 15_000) throw new Error('the stand-in gateway did not come up');
    await new Promise((r) => setTimeout(r, 50));
  }
  return child;
}
/** Every request to the stand-in app in order: its path, and " cookie" when it carried one. */
export function requests(stage: Stage): string[] {
  try { return fs.readFileSync(path.join(stage.ctl, 'requests.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; }
}
/** The paths of the requests to the stand-in app that carried a cookie, in order. */
export function cookied(stage: Stage): string[] {
  try { return fs.readFileSync(path.join(stage.ctl, 'cookies.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; }
}
const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
/** One start of a stand-in app: its process number and the id it gave itself. */
export interface StartedApp { pid: number; id: string }
const startsIn = (stage: Stage, log: string): StartedApp[] => {
  let lines: string[] = [];
  try { lines = fs.readFileSync(path.join(stage.ctl, log), 'utf8').split('\n').filter(Boolean); } catch { /* none was started */ }
  return lines.map((line) => { const [pid, id] = line.trim().split(' '); return { pid: Number(pid), id: id ?? '' }; });
};
/** Every stand-in app a stage started, oldest first. */
export function startedApps(stage: Stage): StartedApp[] { return startsIn(stage, 'pids.log'); }
/** Every stand-in gateway a stage started (startGatewayStandIn, or --restart-gateway's start script), oldest first. */
export function startedGateways(stage: Stage): StartedApp[] { return startsIn(stage, 'gateway-pids.log'); }
const aliveAs = (stage: Stage, prefix: string, who: number | StartedApp): boolean => {
  const pid = typeof who === 'number' ? who : who.pid;
  if (!pid || !pidAlive(pid)) return false;
  try {
    const file = path.join(stage.ctl, `${prefix}${pid}`);
    if (Date.now() - fs.statSync(file).mtimeMs >= BEAT_MS) return false;
    return typeof who === 'number' || (JSON.parse(fs.readFileSync(file, 'utf8')) as { id?: string }).id === who.id;
  } catch {
    return false;
  }
};
/**
 * Whether a stand-in of this stage still runs: a process with its number, its alive file's heartbeat fresh, and, given a
 * start, the id that start gave itself. Never the number alone.
 */
export function standInAlive(stage: Stage, who: number | StartedApp): boolean { return aliveAs(stage, 'alive-', who); }
/** The same for a stand-in gateway. */
export function gatewayAlive(stage: Stage, who: number | StartedApp): boolean { return aliveAs(stage, 'gateway-alive-', who); }
/** The PID of the stand-in app that started last, when it is still there (by who it is, not by its number). */
export function appPid(stage: Stage): number | undefined {
  try { const pid = Number(fs.readFileSync(path.join(stage.ctl, 'app.pid'), 'utf8')); return pid && standInAlive(stage, pid) ? pid : undefined; } catch { return undefined; }
}
/** Every call the two helper stand-ins got, in order. */
export function calls(stage: Stage): Array<{ helper: 'close' | 'open'; force?: boolean; leftover?: boolean; startedAfter?: string; executable?: string; port?: string }> {
  try { return fs.readFileSync(path.join(stage.ctl, 'calls.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
}
/** Which build dist holds: the label its build wrote. */
export const distLabel = (stage: Stage): string | undefined => { try { return /LABEL = '([^']*)'/.exec(fs.readFileSync(path.join(stage.repo, 'dist', 'app.mjs'), 'utf8'))?.[1]; } catch { return undefined; } };
/** The snapshot folders made so far (their names end in the label). */
export const snapshots = (stage: Stage, label = 'pre-install'): string[] => fs.readdirSync(stage.backups).filter((name) => name.endsWith(`-${label}`)).map((name) => path.join(stage.backups, name));
/** The leases held in the stage's own lease folder. */
export const heldLeases = (stage: Stage): string[] => { try { return fs.readdirSync(path.join(stage.leases, 'held')); } catch { return []; } };

/** Starts the stand-in app through the stage's own opener and waits for its health route. */
export async function openApp(stage: Stage): Promise<number> {
  execFileSync(process.execPath, [stage.opener, '--executable', stage.exe], { stdio: 'ignore', timeout: 30_000, windowsHide: true, env: process.env });
  await waitFor(() => appPid(stage));
  const t0 = Date.now();
  while (!(await health(stage))) { if (Date.now() - t0 > 15_000) throw new Error('the stand-in app did not come up'); await new Promise((r) => setTimeout(r, 50)); }
  fs.rmSync(path.join(stage.ctl, 'calls.log'), { force: true });
  return appPid(stage)!;
}

export interface Run { child: ChildProcess; pid: number; done: Promise<number | null>; out(): string; send(line: string): void }
const runs: Run[] = [];
/** What every run on a stage is given, so that nothing falls back to the real app, its port, its data or its backups. */
const common = (stage: Stage) => ['--repo', stage.repo, '--data', stage.data, '--port', String(stage.port), '--backups', stage.backups, '--no-shell', '--lease-wait', '0'];
/** The flags of install --restart on a stage: its own executable, helpers and gateway port (0: none is looked at), and short limits. */
export const restartArgs = (stage: Stage, opts: { gatewayPort?: number; healthWait?: number } = {}) => ['install', '--restart', '--app-exe', stage.exe, '--close-with', stage.closer, '--open-with', stage.opener, '--gateway-port', String(opts.gatewayPort ?? stage.gatewayPort), '--close-wait', '4', '--health-wait', String(opts.healthWait ?? 5), '--gateway-wait', '2', '--build-minutes', '1'];

/** Runs scripts/release.mjs on a stage. wrapper: through the wrapper that can raise an interrupt in it. bare: without the common flags. */
export function runRelease(stage: Stage, args: string[], opts: { wrapper?: boolean; bare?: boolean } = {}): Run {
  for (const port of [stage.port, stage.gatewayPort]) if (port >= 4870 && port <= 4880) throw new Error('a stage never uses an app port');
  const argv = [...(opts.wrapper ? [stage.wrapper] : []), RELEASE, ...args, ...(opts.bare ? [] : common(stage))];
  // LOCALAPPDATA: the installed app's folder is read from it; a stage has none
  const env = { ...process.env, AOS_LEASES_DIR: stage.leases, AOS_UPDATE_MARKER: stage.marker, AOS_GATEWAY_BACKEND: stage.gatewayBackend, LOCALAPPDATA: path.join(stage.root, 'localappdata'), NPM_CONFIG_UPDATE_NOTIFIER: 'false', NODE_NO_WARNINGS: '1' };
  const child = spawn(process.execPath, argv, { cwd: stage.root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
  child.stdin!.on('error', () => undefined);
  const done = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  // every process a test starts has a time limit of its own
  const limit = setTimeout(() => child.kill(), 90_000);
  void done.then(() => clearTimeout(limit));
  const run: Run = { child, pid: child.pid!, done, out: () => out, send: (line) => { child.stdin!.write(`${line}\n`); } };
  runs.push(run);
  return run;
}

/**
 * Ends what the tests of a file started: each run still going by its PID, each stand-in app asked to leave and, if it
 * stays, ended by its PID, only while it can be told to be that stand-in (standInAlive). A listed number that is alive
 * without its stand-in's heartbeat and id is someone else's process now, and is left alone.
 */
export async function endStages(): Promise<void> {
  for (const run of runs.splice(0)) { if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill(); await run.done; }
  for (const stage of stages.splice(0)) {
    fs.writeFileSync(path.join(stage.ctl, 'quit-all'), '');
    // the stand-in apps and the stand-in gateways, each told by who it is (its id and heartbeat), never by its number alone
    const started = [...startedApps(stage).map((a) => ({ ...a, alive: () => standInAlive(stage, a), file: `alive-${a.pid}` })), ...startedGateways(stage).map((g) => ({ ...g, alive: () => gatewayAlive(stage, g), file: `gateway-alive-${g.pid}` }))];
    const t0 = Date.now();
    while (started.some((s) => s.alive()) && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
    for (const s of started.filter((x) => x.alive())) {
      try { process.kill(s.pid); } catch { /* it left meanwhile */ }
      // once ended, its alive file goes, so its number, if Windows hands it out again, is never taken for it
      try { fs.unlinkSync(path.join(stage.ctl, s.file)); } catch { /* already gone */ }
    }
  }
}
