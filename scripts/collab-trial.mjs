// The Shared projects trial (package T1, 2026-11-22; docs/collab/TRIAL.md): two copies of Lattice Aspect on this PC, A on
// 127.0.0.1:4961 and B on 127.0.0.1:4962, each with its own stand-in data, home, session stores, vault, worktrees,
// attachments, backups and temp folders under one trial folder (C:\Temp\aos-collab-trial by default), the collaboration
// module on and every module that reaches out (news, the MCP gateway, the remote door, voice, notifications, local
// models) off. Both run this checkout's build (dist/; built if it is missing, or again with --build), or with --source
// the service from source through tsx (the shared documents service cannot load then; see below).
//
// Nothing here touches the owner's own app or data: no port from 4870 to 4877, never a checkout's data/ folder, no real
// session store (each copy's are empty folders of its own), no real CLI (each copy's claude, codex, agy, grok, cursor,
// hermes and graphify are a stand-in that only says it is one), and the home folder each copy sees is its own. The two
// engines reach each other over loopback only: an invitation lists 127.0.0.1, and nearby discovery stays off (it starts
// only from Connection's switch, which the trial leaves alone).
//
//   node scripts/collab-trial.mjs                 start both, print the two addresses, stop both on Ctrl+C
//   node scripts/collab-trial.mjs --fresh         the same, from an empty trial folder (identities and projects go)
//   node scripts/collab-trial.mjs --stop          stop a trial started from another terminal
//   node scripts/collab-trial.mjs --restart a     stop copy A (or b) of the running trial and start it again, as an app
//                                                 restart does (its data and settings stay)
//   options: --dir <folder>  --minutes <n> (240; both are stopped then)  --build (rebuild dist/ first)  --source
//            --auto  leave each copy's Shared projects connection unsaved, so it runs in the app's automatic mode: it
//                    listens on this PC's own network addresses (not loopback alone) on the port its device id gives,
//                    with nearby discovery as the app's default; the router is still never asked
//                    (AGENTIC_OS_COLLAB_ROUTER=off). Join with this PC's own LAN address, which needs no firewall rule.
//            --compute  local models and Creative Studio on in both copies, and a stand-in for ssh in copy A: a computer
//                    "my-workstation" whose state is a/there/state.json (server/machines/standin/ssh.mjs), for sharing a
//                    computer between two people (docs/SHARED-COMPUTE.md, qa/shared-compute-two.mjs)
//
// Every process it starts is stopped by its PID when it ends: the two services (each stops its own engine), and only
// those. Node built-ins only, beside this checkout's own tsx.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setInterval, setTimeout } from 'node:timers';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { provenCookie } from './service-proof.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => { const at = args.indexOf(name); return at >= 0 && args[at + 1] ? args[at + 1] : fallback; };
const trialDir = path.resolve(option('--dir', 'C:\\Temp\\aos-collab-trial'));
const minutes = Math.max(1, Math.min(24 * 60, Number(option('--minutes', '240')) || 240));
const MARK = path.join(trialDir, 'collab-trial.marker');
const PIDS = path.join(trialDir, 'collab-trial.pids.json');
const STOP = path.join(trialDir, 'collab-trial.stop');
const RESTART = (id) => path.join(trialDir, `collab-trial.restart-${id}`);
const automatic = flag('--auto');
const compute = flag('--compute');
const COPIES = [
  { id: 'a', port: 4961, person: 'Trial A', project: 'Garden notes' },
  { id: 'b', port: 4962, person: 'Trial B', project: 'Garden notes (B\'s clone)' },
];

const say = (line) => console.log(`[collab-trial] ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- guards ---------------------------------------------------------------------------------------------------------

const mainCheckout = repo.split(/[\\/]\.claude[\\/]worktrees[\\/]/i)[0];
for (const own of [path.join(repo, 'data'), path.join(mainCheckout, 'data')]) {
  const rel = path.relative(own, trialDir);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error(`The trial folder may not be inside ${own}.`);
}
if (path.parse(trialDir).root.toLowerCase() === trialDir.toLowerCase()) throw new Error('The trial folder may not be a whole drive.');

// ---- --stop ---------------------------------------------------------------------------------------------------------

/** The process's start time as Windows reports it, or null: a recorded PID is stopped only while it is still that process. */
function startedAt(pid) {
  if (process.platform !== 'win32') return null;
  const r = childProcess.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().ToString('o')`], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  const out = (r.stdout ?? '').trim();
  return out || null;
}

function killTree(pid) {
  if (process.platform === 'win32') childProcess.spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 15_000, windowsHide: true });
  else { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}

if (flag('--stop')) {
  if (!fs.existsSync(PIDS)) { say(`no trial is recorded as running in ${trialDir}.`); process.exit(0); }
  fs.writeFileSync(STOP, String(Date.now()));
  say('asked the running trial to stop; waiting up to 40 s...');
  for (let i = 0; i < 40 && fs.existsSync(PIDS); i++) await sleep(1000);
  if (fs.existsSync(PIDS)) {
    // the trial's own script is gone (its terminal closed): stop what it recorded, each only while it is still that process
    const recorded = JSON.parse(fs.readFileSync(PIDS, 'utf8'));
    for (const p of recorded.processes ?? []) {
      if (p.started && startedAt(p.pid) === p.started) { killTree(p.pid); say(`stopped ${p.what} (PID ${p.pid}).`); }
    }
    fs.rmSync(PIDS, { force: true });
  }
  fs.rmSync(STOP, { force: true });
  say('stopped.');
  process.exit(0);
}

if (flag('--restart')) {
  const id = String(option('--restart', '')).toLowerCase();
  if (!COPIES.some((c) => c.id === id)) throw new Error('--restart takes a or b.');
  if (!fs.existsSync(PIDS)) { say(`no trial is recorded as running in ${trialDir}.`); process.exit(1); }
  fs.writeFileSync(RESTART(id), String(Date.now()));
  say(`asked the running trial to restart copy ${id.toUpperCase()}; waiting up to 150 s...`);
  for (let i = 0; i < 150 && fs.existsSync(RESTART(id)); i++) await sleep(1000);
  say(fs.existsSync(RESTART(id)) ? 'the running trial did not take the restart (see its terminal).' : `copy ${id.toUpperCase()} restarted.`);
  process.exit(fs.existsSync(RESTART(id)) ? 1 : 0);
}

// ---- the folders ----------------------------------------------------------------------------------------------------

if (fs.existsSync(PIDS)) {
  const recorded = JSON.parse(fs.readFileSync(PIDS, 'utf8'));
  if ((recorded.processes ?? []).some((p) => p.started && startedAt(p.pid) === p.started)) throw new Error(`A trial is already running from ${trialDir}. Stop it first: node scripts/collab-trial.mjs --stop`);
  fs.rmSync(PIDS, { force: true });
}
if (flag('--fresh') && fs.existsSync(trialDir)) {
  if (!fs.existsSync(MARK)) throw new Error(`${trialDir} is not a trial folder this script made (no collab-trial.marker); it is left alone.`);
  // only what this script makes: the two copies' folders and the stand-in CLIs
  for (const part of [...COPIES.map((c) => c.id), 'bin']) fs.rmSync(path.join(trialDir, part), { recursive: true, force: true, maxRetries: 3 });
  say(`removed the two copies' folders from ${trialDir}.`);
}
fs.mkdirSync(trialDir, { recursive: true });
fs.writeFileSync(MARK, 'Made by scripts/collab-trial.mjs. Everything in this folder belongs to the Shared projects trial.\n');
fs.rmSync(STOP, { force: true });

// a stand-in for every CLI the app could start: it runs nothing and says so
const bin = path.join(trialDir, 'bin');
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(path.join(bin, 'standin.cjs'), "process.stderr.write('This is the Shared projects trial\\'s stand-in CLI: it runs no agent.\\n');\nprocess.exit(1);\n");
const CLIS = ['claude', 'codex', 'agy', 'grok', 'cursor', 'hermes', 'graphify'];
for (const name of CLIS) fs.writeFileSync(path.join(bin, `${name}.cmd`), `@ECHO off\r\n"${process.execPath}" "%~dp0standin.cjs" %*\r\n`);

const git = (cwd, ...a) => gitAs('Trial A', cwd, ...a);
const gitAs = (who, cwd, ...a) => {
  const r = childProcess.spawnSync('git', a, { cwd, encoding: 'utf8', timeout: 60_000, windowsHide: true, env: { ...process.env, ...gitIdentity(who) } });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')} failed in ${cwd}: ${(r.stderr || r.stdout || '').trim()}`);
  return r.stdout;
};
function gitIdentity(name) {
  const email = `${name.toLowerCase().replace(/\s+/g, '-')}@trial.invalid`;
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

function prepare(copy) {
  const root = path.join(trialDir, copy.id);
  const dirs = {
    root, data: path.join(root, 'data'), indexes: path.join(root, 'indexes'), worktrees: path.join(root, 'worktrees'),
    attachments: path.join(root, 'attachments'), backups: path.join(root, 'backups'), temp: path.join(root, 'temp'),
    home: path.join(root, 'home'), vault: path.join(root, 'vault'), stores: path.join(root, 'stores'), projects: path.join(root, 'projects'),
    shared: path.join(root, 'shared-projects'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  for (const d of ['claude-projects', 'codex/sessions', 'claude-app', 'claude-sessions']) fs.mkdirSync(path.join(dirs.stores, d), { recursive: true });
  for (const d of ['AppData/Local', 'AppData/Roaming', '.agentic-os']) fs.mkdirSync(path.join(dirs.home, d), { recursive: true });
  const config = path.join(dirs.data, 'config.json');
  if (!fs.existsSync(config)) {
    fs.writeFileSync(config, JSON.stringify({
      configVersion: 1,
      ownerName: copy.person,
      modules: { collaboration: true, news: false, 'mcp-gateway': false, remote: false, voice: false, 'voice-talk': false, notifications: false, 'local-models': compute },
    }, null, 2) + '\n');
  }
  const note = path.join(dirs.vault, '00 - Start Here', 'Home.md');
  if (!fs.existsSync(note)) {
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, `# Home\n\n${copy.person}'s stand-in vault for the Shared projects trial. Nothing real.\n`);
  }
  if (compute && copy.id === 'a') {
    const there = path.join(root, 'there');
    fs.mkdirSync(there, { recursive: true });
    if (!fs.existsSync(path.join(there, 'state.json'))) fs.writeFileSync(path.join(there, 'state.json'), JSON.stringify({ servers: [] }));
    fs.writeFileSync(path.join(root, 'ssh.mjs'), `import { standIn } from ${JSON.stringify(pathToFileURL(path.join(repo, 'server', 'machines', 'standin', 'ssh.mjs')).href)};\nstandIn(${JSON.stringify(there)});\n`);
  }
  return dirs;
}

const dirs = Object.fromEntries(COPIES.map((c) => [c.id, prepare(c)]));

// A's project is a small git repository; B's is a clone of it, so Source can be tried (a member's checkout must hold the
// accepted commit)
const garden = path.join(dirs.a.projects, 'garden');
if (!fs.existsSync(path.join(garden, '.git'))) {
  fs.mkdirSync(garden, { recursive: true });
  fs.writeFileSync(path.join(garden, 'README.md'), '# Garden notes\n\nA small project for the Shared projects trial.\n');
  fs.writeFileSync(path.join(garden, 'plants.md'), '# Plants\n\n- tomatoes\n- basil\n');
  git(garden, 'init', '-q', '-b', 'main');
  git(garden, 'add', '-A');
  git(garden, 'commit', '-q', '-m', 'Garden notes: the first page');
  // a small file outside the commit, to add as an artifact
  fs.writeFileSync(path.join(garden, 'harvest.csv'), 'date,crop,kg\n2026-08-01,tomatoes,3.2\n2026-08-08,basil,0.4\n');
}
const gardenB = path.join(dirs.b.projects, 'garden');
if (!fs.existsSync(path.join(gardenB, '.git'))) {
  git(dirs.b.projects, 'clone', '-q', garden, gardenB);
  // a branch with one commit for B to propose in Source
  gitAs('Trial B', gardenB, 'checkout', '-q', '-b', 'stakes');
  fs.appendFileSync(path.join(gardenB, 'plants.md'), '- stakes for the tomatoes\n');
  gitAs('Trial B', gardenB, 'commit', '-q', '-am', 'Plants: the tomatoes get stakes');
}

// ---- the build ------------------------------------------------------------------------------------------------------

// The built service by default: run from source, the engine's shared documents service cannot load (Node's type
// stripping refuses the parameter properties of the document layer; server/collab/documents/entry.ts), so the
// Documents tab would refuse everything. --source runs the service through tsx anyway, for work on the other parts.
const fromSource = flag('--source');
const SERVICE = path.join(repo, 'dist', 'server', 'server', 'index.js');
if (flag('--build') || !fs.existsSync(path.join(repo, 'dist', 'client', 'index.html'))) {
  say('building the page (dist/client)...');
  const r = childProcess.spawnSync(process.execPath, [path.join(repo, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', 'client/vite.config.ts'], { cwd: repo, stdio: 'inherit', timeout: 10 * 60_000 });
  if (r.status !== 0) throw new Error('The page did not build.');
}
if (!fromSource && (flag('--build') || !fs.existsSync(SERVICE))) {
  say('building the service (dist/server)...');
  const r = childProcess.spawnSync(process.execPath, [path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.server.json'], { cwd: repo, stdio: 'inherit', timeout: 10 * 60_000 });
  if (r.status !== 0) throw new Error('The service did not build.');
}
if (!fromSource) say(`the service built at ${fs.statSync(SERVICE).mtime.toLocaleString()} (after pulling new code, start with --build)`);

// ---- start ----------------------------------------------------------------------------------------------------------

const children = [];
let stopping = false;
const restarting = new Set();

function environment(copy) {
  const d = dirs[copy.id];
  const env = { ...process.env };
  // nothing of this terminal's own Lattice Aspect settings reaches a copy
  for (const k of Object.keys(env)) if (/^(AGENTIC_OS_|AOS_)/i.test(k)) delete env[k];
  Object.assign(env, {
    AGENTIC_OS_INDEXES: d.indexes, AGENTIC_OS_WORKTREES: d.worktrees, AGENTIC_OS_ATTACHMENTS: d.attachments,
    AGENTIC_OS_BACKUPS: d.backups, AGENTIC_OS_TEMP: d.temp, AGENTIC_OS_VAULT: d.vault,
    AGENTIC_OS_CLAUDE_PROJECTS: path.join(d.stores, 'claude-projects'), AGENTIC_OS_CODEX_SESSIONS: path.join(d.stores, 'codex', 'sessions'),
    AGENTIC_OS_CLAUDE_APP_SESSIONS: path.join(d.stores, 'claude-app'), AGENTIC_OS_CLAUDE_SESSIONS: path.join(d.stores, 'claude-sessions'),
    AGENTIC_OS_CLAUDE_BIN: path.join(bin, 'claude.cmd'), AGENTIC_OS_CODEX_BIN: path.join(bin, 'codex.cmd'), AGENTIC_OS_AGY_BIN: path.join(bin, 'agy.cmd'),
    AGENTIC_OS_GROK_BIN: path.join(bin, 'grok.cmd'), AGENTIC_OS_CURSOR_BIN: path.join(bin, 'cursor.cmd'), AGENTIC_OS_HERMES_BIN: path.join(bin, 'hermes.cmd'),
    AGENTIC_OS_GRAPHIFY_BIN: path.join(bin, 'graphify.cmd'),
    AGENTIC_OS_REMOTE_PORT: String(copy.port + 20),
    // a trial copy never asks this PC's real router for a port or looks for one on the network (package Z2's switch)
    AGENTIC_OS_COLLAB_ROUTER: 'off',
    ...(compute && copy.id === 'a' ? { AGENTIC_OS_SSH_STANDIN: path.join(d.root, 'ssh.mjs') } : {}),
    AOS_LEASES_DIR: path.join(d.home, '.agentic-os', 'leases'), AOS_UPDATE_MARKER: path.join(d.home, '.agentic-os', 'updating.json'),
    AOS_ISSUES_INBOX: path.join(d.home, '.agentic-os', 'issues-inbox'),
    USERPROFILE: d.home, HOME: d.home, LOCALAPPDATA: path.join(d.home, 'AppData', 'Local'), APPDATA: path.join(d.home, 'AppData', 'Roaming'),
    TEMP: d.temp, TMP: d.temp,
    ...gitIdentity(copy.person),
  });
  return env;
}

function start(copy) {
  const d = dirs[copy.id];
  const log = fs.openSync(path.join(d.root, 'service.log'), 'a');
  fs.writeSync(log, `\n---- ${new Date().toISOString()} start on ${copy.port}\n`);
  const entry0 = fromSource ? ['--import', 'tsx', path.join('server', 'index.ts')] : [SERVICE];
  const child = childProcess.spawn(process.execPath, [...entry0, '--data', d.data, '--port', String(copy.port)], {
    cwd: repo, env: environment(copy), stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  const entry = { copy, child, log, url: null, started: null };
  const onLine = (line) => {
    fs.writeSync(log, line + '\n');
    const open = /\[agentic-os\] open (http:\/\/127\.0\.0\.1:\d+\/\S+)/.exec(line);
    if (open) entry.url = open[1];
  };
  for (const stream of [child.stdout, child.stderr]) {
    let rest = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { rest += chunk; const lines = rest.split(/\r?\n/); rest = lines.pop() ?? ''; for (const l of lines) onLine(l); });
  }
  child.on('exit', (code, signal) => {
    fs.writeSync(log, `---- exited ${code ?? signal}\n`);
    if (!stopping && !restarting.has(copy.id)) { say(`${copy.id.toUpperCase()} (port ${copy.port}) stopped by itself (${code ?? signal}); see ${path.join(d.root, 'service.log')}. Stopping the other.`); void stopAll(1); }
  });
  children.push(entry);
  return entry;
}

function record() {
  const processes = children.filter((e) => e.child.pid).map((e) => ({ what: `copy ${e.copy.id.toUpperCase()} on ${e.copy.port}`, pid: e.child.pid, started: e.started }));
  fs.writeFileSync(PIDS, JSON.stringify({ script: process.pid, scriptStarted: startedAt(process.pid), processes }, null, 2));
}

async function stopAll(code = 0) {
  if (stopping) return;
  stopping = true;
  say('stopping both copies...');
  for (const e of children) { try { if (e.child.connected) e.child.send('agentic-os:stop'); } catch { /* gone */ } }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && children.some((e) => e.child.exitCode === null && e.child.signalCode === null)) await sleep(250);
  for (const e of children) if (e.child.exitCode === null && e.child.signalCode === null && e.child.pid) { killTree(e.child.pid); say(`ended copy ${e.copy.id.toUpperCase()} (PID ${e.child.pid}) after it did not stop in 30 s.`); }
  for (const f of [PIDS, STOP, path.join(trialDir, 'collab-trial.links.json')]) fs.rmSync(f, { force: true });
  say('both stopped.');
  process.exit(code);
}

process.on('SIGINT', () => void stopAll(0));
process.on('SIGTERM', () => void stopAll(0));

async function ready(entry, ms = 90_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (entry.child.exitCode !== null) return false;
    try { const r = await fetch(`http://127.0.0.1:${entry.copy.port}/api/health`, { signal: AbortSignal.timeout(2000) }); if (r.ok && entry.url) return true; } catch { /* not yet */ }
    await sleep(500);
  }
  return false;
}

/** A local project for the copy, made once through its own routes with its own page key (a stand-in's own, never the owner's). */
async function ensureProject(copy, folder) {
  const d = dirs[copy.id];
  const cookie = await provenCookie(copy.port, d.data);
  if (!cookie) throw new Error(`copy ${copy.id} did not prove it holds its page key`);
  const origin = `http://127.0.0.1:${copy.port}`;
  const headers = { cookie, origin, 'content-type': 'application/json' };
  const state = await (await fetch(`${origin}/api/workspace`, { headers, signal: AbortSignal.timeout(20_000) })).json();
  if ((state.projects ?? []).some((p) => p.name === copy.project)) return;
  const r = await fetch(`${origin}/api/projects`, { method: 'POST', headers, signal: AbortSignal.timeout(20_000), body: JSON.stringify({ name: copy.project, kind: 'code', rootPath: folder, description: 'A stand-in project for the Shared projects trial.' }) });
  if (!r.ok) throw new Error(`copy ${copy.id} refused the project: ${r.status} ${await r.text()}`);
}

/** The copy's Shared projects connection: listen on 127.0.0.1 only, no nearby discovery, no relay, no router mapping. */
async function loopbackOnly(copy) {
  const d = dirs[copy.id];
  const cookie = await provenCookie(copy.port, d.data);
  if (!cookie) throw new Error(`copy ${copy.id} did not prove it holds its page key`);
  const origin = `http://127.0.0.1:${copy.port}`;
  const approval = (await (await fetch(`${origin}/api/page/approval`, { headers: { cookie, origin }, signal: AbortSignal.timeout(20_000) })).json()).token;
  const r = await fetch(`${origin}/api/collab/connection`, {
    method: 'POST', signal: AbortSignal.timeout(20_000),
    headers: { cookie, origin, 'content-type': 'application/json', 'x-agentic-os-approval': approval },
    // a fixed port (copy's port + 43000): with port 0 the engine took a new one on every start, so a member could not
    // reach its host again after a restart without a reconnect link (package T2)
    body: JSON.stringify({ lan: { enabled: true, addresses: ['127.0.0.1'], port: copy.port + 43000 }, nearby: false, relayOnly: false, relays: [], rendezvous: null, routerMapping: false }),
  });
  if (!r.ok) throw new Error(`copy ${copy.id} refused the loopback-only connection settings: ${r.status} ${await r.text()}`);
}

for (const copy of COPIES) {
  for (const port of [copy.port]) {
    try { await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) }); throw new Error(`Something already answers on 127.0.0.1:${port}. Stop it first (node scripts/collab-trial.mjs --stop).`); }
    catch (error) { if (String(error?.message).startsWith('Something')) throw error; }
  }
}
// --auto: the app's automatic mode needs no connection settings saved, so settings an earlier loopback run saved go
if (automatic) for (const copy of COPIES) fs.rmSync(path.join(dirs[copy.id].data, 'collab', 'service', 'connection.json'), { force: true });
const entries = COPIES.map(start);
for (const e of entries) e.started = startedAt(e.child.pid);
record();
for (const e of entries) {
  if (!(await ready(e))) { say(`copy ${e.copy.id.toUpperCase()} did not come up; see ${path.join(dirs[e.copy.id].root, 'service.log')}.`); await stopAll(1); }
}
await ensureProject(COPIES[0], garden);
await ensureProject(COPIES[1], gardenB);
// package T2: since Z2 the app chooses where to listen by itself (every private address of this PC). The trial keeps
// both engines on loopback unless --auto: each copy's Shared projects connection settings name 127.0.0.1 alone, with
// the router left alone (AGENTIC_OS_COLLAB_ROUTER is off as well)
if (!automatic) for (const copy of COPIES) await loopbackOnly(copy);
else say('automatic mode: no connection settings saved; each engine listens on this PC\'s own addresses while a project is shared.');

/** Stops one copy as the app's own quit does and starts it again on the same data, nothing in its page touched. */
async function restartCopy(id) {
  const at = children.findIndex((e) => e.copy.id === id);
  const old = children[at];
  if (!old) return;
  restarting.add(id);
  say(`restarting copy ${id.toUpperCase()} (PID ${old.child.pid})...`);
  try { if (old.child.connected) old.child.send('agentic-os:stop'); } catch { /* gone */ }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && old.child.exitCode === null && old.child.signalCode === null) await sleep(250);
  if (old.child.exitCode === null && old.child.signalCode === null && old.child.pid) killTree(old.child.pid);
  children.splice(at, 1);
  const next = start(old.copy);
  next.started = startedAt(next.child.pid);
  restarting.delete(id);
  record();
  if (!(await ready(next))) { say(`copy ${id.toUpperCase()} did not come up again; see ${path.join(dirs[id].root, 'service.log')}.`); await stopAll(1); return; }
  fs.writeFileSync(path.join(trialDir, 'collab-trial.links.json'), JSON.stringify(Object.fromEntries(children.map((e) => [e.copy.id, e.url])), null, 2));
  say(`copy ${id.toUpperCase()} is up again (PID ${next.child.pid}): open ${next.url}`);
}

say(`trial folder: ${trialDir}`);
// for a script that drives the two pages (each link is the stand-in's own entry code, good for this start only)
fs.writeFileSync(path.join(trialDir, 'collab-trial.links.json'), JSON.stringify(Object.fromEntries(entries.map((e) => [e.copy.id, e.url])), null, 2));
for (const e of entries) say(`${e.copy.person} (copy ${e.copy.id.toUpperCase()}): open ${e.url}`);
say(`plain addresses (these need the page key, so open the links above once per start): http://127.0.0.1:${COPIES[0].port} and http://127.0.0.1:${COPIES[1].port}`);
say(`both stop after ${minutes} minutes, on Ctrl+C, or with: node scripts/collab-trial.mjs --stop${trialDir.toLowerCase() === 'c:\\temp\\aos-collab-trial' ? '' : ` --dir "${trialDir}"`}`);

const limit = setTimeout(() => { say(`the ${minutes}-minute limit is reached.`); void stopAll(0); }, minutes * 60_000);
limit.unref?.();
let restartBusy = false;
setInterval(() => {
  if (fs.existsSync(STOP)) { void stopAll(0); return; }
  if (restartBusy || stopping) return;
  const id = COPIES.map((c) => c.id).find((c) => fs.existsSync(RESTART(c)));
  if (!id) return;
  restartBusy = true;
  void restartCopy(id).finally(() => { fs.rmSync(RESTART(id), { force: true }); restartBusy = false; });
}, 1000);
