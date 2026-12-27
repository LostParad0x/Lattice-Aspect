// Install and restart (upgrade plan 1.5, 2026-11-10): what `node scripts/release.mjs install --restart` needs around the
// install itself. release.mjs keeps the order of the steps, the snapshot and the rollback. This file holds the parts that
// touch the running app, and each is handed everything it uses (a port, a file, a command), so a rehearsal or a test
// points all of it at a stand-in:
//   - the "updating" marker the MCP gateway reads while the app is down (beginUpdate, updateMarkerFile);
//   - what the running app says it is doing, asked over its own read-only routes (idleProblems);
//   - the two helpers that close and open the app (scripts/quit-app.ps1 and scripts/open-app.ps1, or stand-ins: runHelper);
//   - waits with a limit for the service's health route and for a port (waitForHealth, waitForPort, waitUntilDown);
//   - a command run with a time limit, its output kept in a file (runLimited).
// Nothing here ends a process by name. What it ends, it started itself, by the PID it got when it started it.
//
// The marker. Every install closes the app, and while it is closed the gateway (a separate process) cannot reach it. Before
// this, an outside agent read "Agentic OS is not running" and could not tell an update from a closed app. The install now
// writes <home>/.agentic-os/updating.json (beside the leases folder; AOS_UPDATE_MARKER names another file for tests and
// stand-ins) before it asks the app to quit, and removes it on every way out: when the app is healthy again, on a refusal,
// on an error, on Ctrl+C. It holds when the update began, when the marker stops counting, and the PID of the command that
// wrote it. The gateway reads it only when the service's port refuses the connection, and believes it only while it is
// not past its expiry and its writer is still there (server/mcp-gateway/updating.ts): a command that was killed leaves a
// marker nobody believes. Never under %LOCALAPPDATA%, which the Claude desktop app redirects for the sessions it starts.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { clearTimeout, setTimeout } from 'node:timers';
import { ago, endTree } from './job-lease.mjs';
import { provenCookie } from './service-proof.mjs';
import { assertV2IsolatedPath, resolveInstallChannel, v2ChannelPaths } from './install-channel.mjs';

export const UPDATE_MARKER_ENV = 'AOS_UPDATE_MARKER';
/** How long a marker counts unless its writer says otherwise or writes it again: generous, since it is read only while the app is down. */
export const UPDATE_MARKER_MINUTES = 20;

/** The marker file: AOS_UPDATE_MARKER when it names one, otherwise the channel's updating.json under <home>/.agentic-os. */
export function updateMarkerFile(env = process.env) {
  const named = env[UPDATE_MARKER_ENV];
  const isV2 = resolveInstallChannel({ env }) === 'v2';
  if (!named) {
    if (isV2) return v2ChannelPaths(env).updateMarker;
    return path.join(os.homedir(), '.agentic-os', 'updating.json');
  }
  if (!path.isAbsolute(named)) throw new Error(`${UPDATE_MARKER_ENV} must be an absolute path.`);
  const resolved = path.resolve(named);
  if (isV2) assertV2IsolatedPath(UPDATE_MARKER_ENV, resolved, { env });
  return resolved;
}

/**
 * Writes the marker and returns { file, began, renew(), end() }. renew() writes it again with a new expiry (the same
 * beginning); end() removes it, once, and only while it is still this command's own. It is also removed when the process
 * exits by any way that still runs code. Throws when the file cannot be written: the caller says so and carries on, the
 * gateway then answers as it did before.
 */
export function beginUpdate({ file = updateMarkerFile(), what = 'install', minutes = UPDATE_MARKER_MINUTES } = {}) {
  const began = new Date().toISOString();
  let ended = false;
  const write = () => {
    // written whole under another name and then given its name, so the gateway reads all of it or the one before
    const tmp = `${file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, what, began, expires: new Date(Date.now() + minutes * 60_000).toISOString(), pid: process.pid, host: os.hostname() }));
    fs.renameSync(tmp, file);
  };
  const end = () => {
    if (ended) return false;
    ended = true;
    process.removeListener('exit', end);
    try { if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.unlinkSync(file); } catch { /* gone already, or not this command's to remove */ }
    return true;
  };
  write();
  process.on('exit', end);
  return { file, began, renew: () => { if (!ended) write(); }, end };
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clip = (text, max = 80) => { const line = String(text ?? '').replace(/\s+/g, ' ').trim(); return line.length > max ? `${line.slice(0, max - 1)}…` : line; };

/**
 * One GET of a route on a loopback port: { status, json }, or { status: 0, error } when nothing answered. Never throws.
 * cookie: the page key's, which the service's reads need since 2026-11-10 (security review H2). Pass it only once the
 * listener proved it holds that key (scripts/service-proof.mjs provenCookie), never to whatever answers.
 */
export async function ask(port, route, ms = 5000, cookie = undefined) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(ms), headers: { Accept: 'application/json', ...(cookie ? { Cookie: cookie } : {}) } });
    let json;
    try { json = await r.json(); } catch { json = undefined; }
    return { status: r.status, json };
  } catch (error) {
    return { status: 0, error: error?.cause?.code ?? (error?.name === 'TimeoutError' ? `no answer within ${Math.round(ms / 1000)} s` : error?.message ?? String(error)) };
  }
}

/** The service's own health answer, or undefined when it does not answer as a healthy service. */
export async function healthOf(port, ms = 2000) {
  const r = await ask(port, '/api/health', ms);
  return r.status === 200 && r.json?.ok ? r.json : undefined;
}

/**
 * The MCP gateway's own word on whether it can read from the service with its key (server/mcp-gateway/backend-state.ts;
 * review of claude/upgrade-sec-reads, finding 5): <home>/.agentic-os/gateway-backend.json, or the file AOS_GATEWAY_BACKEND
 * names. A gateway from before that never writes it.
 */
export const GATEWAY_BACKEND_ENV = 'AOS_GATEWAY_BACKEND';
export function gatewayBackendFile(env = process.env) {
  const named = env[GATEWAY_BACKEND_ENV];
  const isV2 = resolveInstallChannel({ env }) === 'v2';
  if (isV2) {
    if (named) {
      if (!path.isAbsolute(named)) throw new Error(`${GATEWAY_BACKEND_ENV} must be an absolute path.`);
      const resolved = path.resolve(named);
      assertV2IsolatedPath(GATEWAY_BACKEND_ENV, resolved, { env });
      return resolved;
    }
    return v2ChannelPaths(env).gatewayBackend;
  }
  if (named && path.isAbsolute(named)) return path.resolve(named);
  return path.join(os.homedir(), '.agentic-os', 'gateway-backend.json');
}
/** That file in exactly its shape, or undefined. */
export function readGatewayBackend(file = gatewayBackendFile()) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    const port = (n) => Number.isInteger(n) && n >= 1 && n <= 65535, when = (s) => typeof s === 'string' && Number.isFinite(Date.parse(s));
    const keys = Object.keys(v ?? {}).sort().join();
    if (keys !== 'backend,checkedAt,pid,port,since,state,version' || v.version !== 1 || !Number.isInteger(v.pid) || v.pid < 1 || !port(v.port) || !port(v.backend) || !['proven', 'older', 'refused', 'absent', 'silent', 'unavailable'].includes(v.state) || !when(v.checkedAt) || !when(v.since)) return undefined;
    return v;
  } catch { return undefined; }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; } };
/**
 * Waits, with a limit, for the gateway on gatewayPort to say, in a check made since `since` by a process that is still
 * there, that the service on servicePort proved it holds the delivery key, which is what its reads need. { ok: true }, or
 * { ok: false, why, kind } in plain words. kind: "old-gateway" (it never says: code from before this change, which a
 * restart fixes), "older-build" (the build on the port is from before the proof: the gateway and the app are different
 * versions, which a restart of the gateway does not fix), "key" (the app answered without the proof), "port", "absent",
 * "silent", "unavailable", "stale". Advice only (backend-state.ts): it decides what is said, never what is sent.
 */
export async function waitForGatewayReads({ file = gatewayBackendFile(), gatewayPort, servicePort, since, limitMs, everyMs = 500 }) {
  let last;
  const r = await until(async () => {
    last = readGatewayBackend(file);
    return !!last && last.state === 'proven' && last.port === gatewayPort && last.backend === servicePort && Date.parse(last.checkedAt) >= since && alive(last.pid);
  }, limitMs, everyMs);
  if (r) return { ok: true };
  const mine = last && last.port === gatewayPort && alive(last.pid);
  if (!mine) return { ok: false, kind: 'old-gateway', why: 'it does not say that it can read from the service with its key, so it runs a build from before that (it keeps the code it started with until it is restarted)' };
  if (last.backend !== servicePort) return { ok: false, kind: 'port', why: `it reads from port ${last.backend}, not ${servicePort}` };
  const states = {
    older: ['older-build', 'the build of Lattice Aspect on the service\'s port is from before the gateway\'s key check (2026-11-10) and the gateway runs newer code: the two are different versions, so every gateway tool, writes included, fails until they match'],
    refused: ['key', 'Lattice Aspect answered without proving it holds the gateway\'s delivery key (the key was replaced while the app ran, or the gateway reads another data folder\'s key)'],
    absent: ['absent', 'it finds nothing listening on the service\'s port'],
    silent: ['silent', 'the service\'s port took its question and did not answer'],
    unavailable: ['unavailable', 'it has no delivery key to ask with'],
    proven: ['stale', 'it has not asked the service since it came back'],
  };
  const [kind, why] = states[last.state];
  return { ok: false, kind, why };
}

/** Whether anything accepts a connection on a loopback port. It sends nothing. */
export function portAnswers(port, ms = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (answer) => { clearTimeout(limit); socket.destroy(); resolve(answer); };
    const limit = setTimeout(() => done(false), ms);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function until(check, limitMs, everyMs) {
  const began = Date.now();
  for (;;) {
    const found = await check();
    if (found) return { found, ms: Date.now() - began };
    if (Date.now() - began >= limitMs) return undefined;
    await sleep(everyMs);
  }
}
/** Waits, with a limit, for the health route to answer. { health, ms } or undefined. */
export const waitForHealth = async (port, limitMs, everyMs = 500) => { const r = await until(() => healthOf(port), limitMs, everyMs); return r && { health: r.found, ms: r.ms }; };

const HEX64 = /^[0-9a-f]{64}$/;
/** The build a health answer reports (shared/build-identity.ts LoadedIdentity), taken field by field: nothing else is kept. */
export function observedBuild(build) {
  if (!build || typeof build !== 'object') return undefined;
  const text = (v, max) => (typeof v === 'string' && v.length <= max ? v : undefined);
  const known = build.known === true && HEX64.test(build.buildId ?? '') && HEX64.test(build.stamp ?? '');
  const bootId = text(build.bootId, 64), startedAt = text(build.startedAt, 40), reason = text(build.reason, 60);
  return { known, ...(known ? { buildId: build.buildId, stamp: build.stamp } : {}), ...(bootId ? { bootId } : {}), ...(startedAt ? { startedAt } : {}), ...(!known && reason ? { reason } : {}) };
}

/**
 * What the service on the port says about the build it loaded (Issues and Releases A2). Its identity is read only from a
 * service that first proves it holds this data folder's page key (service-proof.mjs), with that key's cookie, exactly as
 * the idle check reads: the health route tells a caller without the key nothing of it. { answered: false } when nothing
 * healthy answers; else { answered, proven, version, build? }. A service that does not prove the key (a build from before
 * the proof, or not this data folder's) is never sent the key, and what it says of its build is not read.
 */
export async function observeIdentity({ port, dataDir, prove = provenCookie }) {
  const health = await healthOf(port);
  if (!health) return { answered: false };
  const cookie = await prove(port, dataDir);
  if (!cookie) return { answered: true, proven: false, ...(typeof health.version === 'string' ? { version: health.version.slice(0, 80) } : {}) };
  const r = await ask(port, '/api/health', 5000, cookie);
  const json = r.status === 200 && r.json?.ok ? r.json : undefined;
  const build = observedBuild(json?.build);
  return { answered: true, proven: true, ...(typeof (json ?? health).version === 'string' ? { version: (json ?? health).version.slice(0, 80) } : {}), ...(build ? { build } : {}) };
}

/**
 * Whether what a service reported is the build expected. expected: { buildId, stamp }, or undefined for a build with no
 * manifest (one from before identity reporting), whose identity is then "unknown" whatever answers: health can come back
 * while which build loaded stays unverified. { identity: 'matched' | 'mismatched' | 'unknown', why }.
 */
export function identityVerdict(expected, observed) {
  if (!expected) return { identity: 'unknown', why: 'the build in dist has no build manifest (it is from before identity reporting), so which build loaded is not verified' };
  if (!observed?.answered) return { identity: 'mismatched', why: 'nothing healthy answered' };
  if (!observed.proven) return { identity: 'mismatched', why: 'the service on the port did not prove it holds this data folder\'s page key, so what it says of its build was not read' };
  const b = observed.build;
  if (!b) return { identity: 'mismatched', why: 'it reports no build identity at all (a build from before identity reporting)' };
  if (!b.known) return { identity: 'mismatched', why: `it reports no build manifest of its own (${b.reason ?? 'not known'})` };
  if (b.buildId !== expected.buildId || b.stamp !== expected.stamp) return { identity: 'mismatched', why: `it reports build ${b.buildId.slice(0, 12)}, not ${expected.buildId.slice(0, 12)}` };
  return { identity: 'matched', why: `it reports build ${b.buildId.slice(0, 12)}` };
}

/**
 * Once health answers, waits with a limit for the service to report the expected build (observeIdentity, every everyMs).
 * Returns the last observation with its verdict: { observed, identity, why }. For an expected build of unknown identity
 * it looks once and returns.
 */
export async function waitForIdentity({ port, dataDir, expected, limitMs, everyMs = 500, prove = provenCookie }) {
  const began = Date.now();
  for (;;) {
    const observed = await observeIdentity({ port, dataDir, prove });
    const verdict = identityVerdict(expected, observed);
    if (verdict.identity !== 'mismatched' || Date.now() - began >= limitMs) return { observed, ...verdict };
    await sleep(everyMs);
  }
}
/** Waits, with a limit, for a port to accept a connection. */
export const waitForPort = async (port, limitMs, everyMs = 500) => !!(await until(() => portAnswers(port), limitMs, everyMs));
/** Waits, with a limit, for the health route to stop answering. */
export const waitUntilDown = async (port, limitMs, everyMs = 250) => !!(await until(async () => !(await healthOf(port)), limitMs, everyMs));

/**
 * Checks once whether the reopened app has a visible window or a taskbar-backed tray icon using scripts/check-app-ui.ps1
 * (or a test stand-in .mjs helper). Returns a structured UI evidence record; never throws.
 */
export async function checkAppUi({ helper, port, executable, title, startedAfter, allowHiddenDesktop = false, limitMs = 15_000 }) {
  const named = {
    ...(port ? { port } : {}),
    ...(executable ? { executable } : {}),
    ...(title ? { title } : {}),
    ...(startedAfter ? { startedAfter } : {}),
    ...(allowHiddenDesktop ? { allowHiddenDesktop: true } : {}),
  };
  const r = await runHelper(helper, named, limitMs);
  const parsed = r.result && typeof r.result === 'object' ? r.result : undefined;
  if (parsed && typeof parsed.ok === 'boolean') {
    return {
      ok: r.code === 0 && parsed.ok === true,
      code: r.code,
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      desktop: typeof parsed.desktop === 'string' ? parsed.desktop : '',
      taskbarPresent: parsed.taskbarPresent === true,
      hasVisibleWindow: parsed.hasVisibleWindow === true,
      windowHandle: typeof parsed.windowHandle === 'string' ? parsed.windowHandle : '',
      windowTitle: typeof parsed.windowTitle === 'string' ? parsed.windowTitle : '',
      windowClass: typeof parsed.windowClass === 'string' ? parsed.windowClass : '',
      hasTrayIcon: parsed.hasTrayIcon === true,
      trayHandle: typeof parsed.trayHandle === 'string' ? parsed.trayHandle : '',
      reason: typeof parsed.reason === 'string' ? parsed.reason : (r.code === 0 ? 'ok' : (r.out || `UI check exited with code ${r.code}`)),
    };
  }
  return {
    ok: false,
    code: r.code,
    pid: 0,
    desktop: '',
    taskbarPresent: false,
    hasVisibleWindow: false,
    windowHandle: '',
    windowTitle: '',
    windowClass: '',
    hasTrayIcon: false,
    trayHandle: '',
    reason: r.out || (r.timedOut ? 'UI visibility check timed out' : `UI visibility check exited with code ${r.code}`),
  };
}

/** Polls checkAppUi until ok:true or limitMs elapses; always returns the last observed UI evidence record. */
export async function waitForAppUi({ helper, port, executable, title, startedAfter, allowHiddenDesktop = false, limitMs = 15_000, everyMs = 500 }) {
  const began = Date.now();
  let last;
  for (;;) {
    last = await checkAppUi({ helper, port, executable, title, startedAfter, allowHiddenDesktop, limitMs: Math.max(5000, Math.min(15_000, limitMs)) });
    if (last.ok || Date.now() - began >= limitMs) return last;
    await sleep(everyMs);
  }
}

/** Concise human-readable summary of window/tray UI evidence for release.mjs output. */
export function formatUiEvidence(ui) {
  if (!ui) return 'not checked';
  const parts = [];
  if (ui.hasVisibleWindow) parts.push(`window ${ui.windowHandle || 'visible'}${ui.windowTitle ? ` ("${ui.windowTitle}")` : ''}`);
  if (ui.hasTrayIcon) parts.push(`tray ${ui.trayHandle || 'present'}`);
  if (parts.length) return `${parts.join(', ')} (PID ${ui.pid || '?'}, desktop ${ui.desktop || 'unknown'})`;
  return `NOT visible: ${ui.reason || 'no window or tray icon found'}`;
}

/**
 * Synchronous caller-desktop check using scripts/check-app-ui.ps1 -DesktopOnly (or a stand-in .mjs helper).
 * Keeps restartPlan() synchronous so non-Default desktops are refused before anything is closed or snapshotted.
 */
export function checkCallerDesktop({ helper = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-app-ui.ps1'), limitMs = 15_000, env = process.env } = {}) {
  const ps = /\.ps1$/i.test(helper);
  const args = ps ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, '-DesktopOnly'] : [helper, '--desktopOnly'];
  const r = spawnSync(ps ? powershell() : process.execPath, args, { env, encoding: 'utf8', timeout: limitMs, windowsHide: true });
  const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim();
  const parsed = lastJson(out);
  if (parsed && typeof parsed.ok === 'boolean') {
    const windowStation = typeof parsed.windowStation === 'string' ? parsed.windowStation : '';
    const desktop = typeof parsed.desktop === 'string' ? parsed.desktop : '';
    const ok = r.status === 0 && parsed.ok === true;
    return {
      ok,
      code: r.status ?? 1,
      windowStation,
      desktop,
      reason: typeof parsed.reason === 'string' ? parsed.reason : (ok ? 'ok' : (out || `desktop check exited with code ${r.status ?? 1}`)),
    };
  }
  const why = r.error ? r.error.message : (out || `desktop check exited with code ${r.status ?? 1}`);
  return { ok: false, code: r.status ?? 1, windowStation: '', desktop: '', reason: why };
}

/** Formats a checkCallerDesktop() result into an actionable refusal verdict for install --restart. */
export function callerDesktopVerdict(result) {
  if (result?.ok === true) {
    return {
      ok: true,
      windowStation: result.windowStation || 'WinSta0',
      desktop: result.desktop || 'Default',
      refusal: undefined,
    };
  }
  const winsta = typeof result?.windowStation === 'string' ? result.windowStation : '';
  const desk = typeof result?.desktop === 'string' ? result.desktop : '';
  const where = winsta || desk
    ? `current Win32 desktop is '${winsta || 'unknown'}\\${desk || 'unknown'}', not 'WinSta0\\Default'`
    : `could not confirm interactive Windows desktop 'WinSta0\\Default' (${result?.reason || 'desktop check failed'})`;
  return {
    ok: false,
    windowStation: winsta,
    desktop: desk,
    refusal: `${where}. Opening Lattice Aspect here would launch it where no one can see it. Run install --restart from the interactive Windows desktop (WinSta0\\Default). Nothing was changed.`,
  };
}

/**
 * What the running app is doing that an install would end, each as one plain sentence, asked over five of its
 * read-only routes: a live terminal, a voice call, the pause's one answer to "what runs" (upgrade plan 1.2), the
 * processes agents left running that it keeps (2026-11-20, server/agents/managed/kept-processes.ts), and Shared projects
 * connected to other people's devices or holding commands not yet accepted (2026-11-22, package 2E). A build from before
 * one of them answers 404 for its route, which is "nothing of that kind". Any other failure to answer is a reason of its
 * own: the install does not close an app it could not ask. notes are said, and stop nothing: a kept process is one (the
 * install closes the app through Quit, which ends it, so it is named, never refused for and never ended unsaid). cookie:
 * the page key's, for a service that proved it holds it (ask); a build from before 2026-11-10 answers these without it.
 *
 * Host survival (`preserveHosts`) applies strictly to a restart of the SAME build (`sameBuild: true`, and when either
 * `currentBuildId` or `targetBuildId` is supplied, both must be known and equal). An install/update changes the build and
 * retires previous hosts, so hosted terminals and turns are never treated as "will survive" unless same-build identity is
 * explicitly established.
 */
export async function idleProblems({ port, get = ask, cookie = undefined, preserveHosts = false, sameBuild = false, currentBuildId = undefined, targetBuildId = undefined }) {
  const problems = [], notes = [];
  const hasBuildIds = currentBuildId !== undefined || targetBuildId !== undefined;
  const knownBuildId = (id) => typeof id === 'string' && id.trim().length > 0 && id.trim().toLowerCase() !== 'unknown';
  const buildIdsMatch = !hasBuildIds || (knownBuildId(currentBuildId) && knownBuildId(targetBuildId) && currentBuildId.trim() === targetBuildId.trim());
  const allowSurvive = Boolean(preserveHosts && sameBuild === true && buildIdsMatch);
  const routes = ['/api/terminals', '/api/voice/status', '/api/pause', '/api/managed/kept', '/api/collab/projects'];
  if (allowSurvive) routes.push('/api/native-hosts/status');
  const [terminals, voice, pause, kept, shared, nativeHosts] = await Promise.all(routes.map((route) => get(port, route, 5000, cookie)));
  const unread = (what, r) => problems.push(`The app did not say ${what} (${r.status ? `it answered ${r.status}` : r.error}), so it is not closed unseen.`);

  const nh = allowSurvive && nativeHosts?.status === 200 && nativeHosts.json && typeof nativeHosts.json === 'object' ? nativeHosts.json : undefined;
  const terminalHostSurvives = Boolean(allowSurvive && nh?.terminalHost?.active === true && nh?.terminalHost?.survivesServiceRestart === true);
  const runtimeHostSurvives = Boolean(allowSurvive && nh?.runtimeHost?.standbyReady === true && nh?.runtimeHost?.survivesServiceRestart === true);
  const survivingSessionIds = new Set();
  const survivingOperationIds = new Set();
  if (runtimeHostSurvives && Array.isArray(nh?.runtimeHost?.hostedActiveOperations)) {
    for (const op of nh.runtimeHost.hostedActiveOperations) {
      if (typeof op?.sessionId === 'string' && typeof op?.operationId === 'string' && op.sessionId && op.operationId) {
        survivingSessionIds.add(op.sessionId);
        survivingOperationIds.add(op.operationId);
      }
    }
  }

  if (terminals.status === 200 && Array.isArray(terminals.json?.sessions)) {
    const live = terminals.json.sessions.filter((s) => s?.live);
    const preserved = terminalHostSurvives ? live.filter((s) => s?.hosted === true) : [];
    const blocking = terminalHostSurvives ? live.filter((s) => s?.hosted !== true) : live;
    if (preserved.length) notes.push(`${plural(preserved.length, 'hosted terminal')} will survive the same-build restart in the terminal host (${preserved.slice(0, 3).map((s) => clip(s.title || s.id, 40)).join('; ')}${preserved.length > 3 ? '; …' : ''}).`);
    if (blocking.length) problems.push(`${plural(blocking.length, 'terminal is', 'terminals are')} live (${blocking.slice(0, 3).map((s) => clip(s.title || s.id, 40)).join('; ')}${blocking.length > 3 ? '; …' : ''}): closing the app ends ${blocking.length === 1 ? 'it' : 'them'}. Close ${blocking.length === 1 ? 'it' : 'them'} in Lattice Aspect first.`);
  } else if (terminals.status !== 404) unread('whether a terminal is live', terminals);

  if (voice.status === 200 && voice.json && typeof voice.json === 'object') {
    const call = voice.json.call;
    if (call && ['starting', 'live', 'closing'].includes(call.state)) problems.push(`A voice call is in progress (${call.state}${call.startedAt ? `, since ${call.startedAt}` : ''}): closing the app ends it. End the call first.`);
  } else if (voice.status !== 404) unread('whether a voice call is in progress', voice);

  if (pause.status === 200 && typeof pause.json?.level === 'string') {
    const p = pause.json, work = Array.isArray(p.work) ? p.work : [];
    // a Team Run hands work out and does none itself: its turns are listed as their own pieces
    const pieces = (states) => work.filter((w) => w && states.includes(w.state) && w.kind !== 'team-run');
    const named = (list) => `${list.slice(0, 3).map((w) => `${clip(w.title, 60)}, started by ${clip(w.startedBy, 50)}`).join('; ')}${list.length > 3 ? '; …' : ''}`;
    const allFlying = pieces(['running', 'draining', 'cancelling']), held = pieces(['held']);
    const isSurvivingHostedTurn = (w) => runtimeHostSurvives && w.kind === 'managed-turn' && typeof w.id === 'string' && survivingOperationIds.has(w.id);
    const preservedFlying = allFlying.filter(isSurvivingHostedTurn);
    const flying = allFlying.filter((w) => !isSurvivingHostedTurn(w));
    if (preservedFlying.length) notes.push(`${plural(preservedFlying.length, 'hosted managed turn')} will survive the same-build restart in the runtime host (${named(preservedFlying)}).`);
    if (flying.length) problems.push(`${plural(flying.length, 'piece')} of work ${flying.length === 1 ? 'is' : 'are'} in flight (${named(flying)}): closing the app would cut ${flying.length === 1 ? 'it' : 'them'} off. Let ${flying.length === 1 ? 'it' : 'them'} finish, or stop ${flying.length === 1 ? 'it' : 'them'} in Lattice Aspect.`);
    if (held.length) problems.push(`${plural(held.length, 'piece')} of work ${held.length === 1 ? 'is' : 'are'} waiting to go out (${named(held)}): a restart does not send what was waiting by itself. Let ${held.length === 1 ? 'it' : 'them'} go out and finish, or cancel ${held.length === 1 ? 'it' : 'them'}, first.`);
    if (p.level !== 'off') {
      const how = `Lattice Aspect is paused (${p.level}${p.by ? `, by ${clip(p.by, 60)}` : ''})`;
      // the pause holds the PC's heavy jobs through the lease folder, and an install is one of them
      if (p.leases?.held === false) notes.push(`${how}: it opens paused after the install.`);
      else problems.push(`${how}. While it is paused the heavy jobs on this PC are held, and this install is one: its lease would not be granted. Release the pause first.`);
    }
  } else if (pause.status !== 404) unread('what it is running', pause);

  // kept processes (2026-11-20): what agents left running that the app holds. Quit ends each with its whole job, so the
  // install names them before it closes the app; it is not a reason to refuse (refusing would wait on a dev server forever)
  if (kept.status === 200 && Array.isArray(kept.json?.processes)) {
    const list = kept.json.processes.filter((k) => k && typeof k === 'object');
    const name = (k) => clip(Array.isArray(k.commands) && typeof k.commands[0] === 'string' ? k.commands[0] : Array.isArray(k.processes) ? [...new Set(k.processes.map((p) => String(p?.executable ?? '').split(/[\\/]/).pop()))].join(', ') : 'its processes', 60);
    if (list.length) notes.push(`Closing the app for the install ends ${plural(list.length, 'process', 'processes')} agents left running, which it keeps: ${list.slice(0, 3).map((k) => `${name(k)} (${clip(k.agent ?? 'an agent', 40)}, in ${clip(k.cwd ?? '', 60)})`).join('; ')}${list.length > 3 ? '; …' : ''}. Start ${list.length === 1 ? 'it' : 'them'} again afterwards if you still need ${list.length === 1 ? 'it' : 'them'}.`);
    if (typeof kept.json.unavailable === 'string') notes.push(`The app cannot read its record of processes agents left running (${clip(kept.json.unavailable, 120)}); quitting ends what it holds.`);
  } else if (kept.status !== 404) unread('which processes agents left running it keeps', kept);

  // Shared projects (2026-11-22, package 2E): a project connected to other people's devices is cut off from them while the
  // app is closed, and commands not yet accepted wait in its store until it is back. Both are said before the app closes,
  // never refused for: the members reconnect by themselves afterwards and nothing waiting is lost, and a project shared
  // around the clock would otherwise hold every install back. The module off answers 404: nothing of that kind
  if (shared.status === 200 && Array.isArray(shared.json?.projects)) {
    const list = shared.json.projects.filter((p) => p && typeof p === 'object');
    const live = list.filter((p) => p.open && Number(p.connectedDevices) > 0);
    const waiting = list.filter((p) => Number(p.pending?.commands) > 0);
    const named = (ps) => `${ps.slice(0, 3).map((p) => clip(p.name || p.projectId || 'a shared project', 60)).join('; ')}${ps.length > 3 ? '; …' : ''}`;
    if (live.length) notes.push(`Closing the app for the install disconnects ${plural(live.length, 'shared project')} from the other devices in ${live.length === 1 ? 'it' : 'them'} (${named(live)}). They reconnect by themselves once the app is back; tell the people in ${live.length === 1 ? 'it' : 'them'} if they are working now.`);
    if (waiting.length) notes.push(`${plural(waiting.length, 'shared project has', 'shared projects have')} commands not yet accepted by ${waiting.length === 1 ? 'its host' : 'their hosts'} (${named(waiting)}). They are kept on this PC and sent again once the app is back.`);
  } else if (shared.status !== 404) unread('whether a shared project is connected', shared);

  return {
    problems,
    notes,
    ...(allowSurvive ? { survivingHosted: { sessionIds: [...survivingSessionIds], operationIds: [...survivingOperationIds] } } : {}),
  };
}

const powershell = () => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
/** The last line of a helper's output that is one JSON object: its own account of what it did. */
function lastJson(out) {
  for (const line of out.split(/\r?\n/).reverse()) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try { const v = JSON.parse(t); if (v && typeof v === 'object') return v; } catch { /* a line that only looks like one */ }
  }
  return undefined;
}

/**
 * Runs one of the app helpers and resolves with { code, out, result, timedOut }. A .ps1 runs in Windows PowerShell,
 * anything else in Node (a stand-in's closer or opener). named are its arguments by name; true is a switch, and
 * undefined or false is left out. It has a time limit: over it the helper is ended by the PID started here, and the
 * code is 124. tree: false ends only the helper's own process at the limit, never what it started (restart-gateway.ps1:
 * the gateway it just started must outlive it; second review of claude/upgrade-sec-reads, item 3). Its output is read
 * until it ends and half a second after, and the pipes are then let go, so nothing it started that holds them is waited on.
 */
export function runHelper(file, named, limitMs, env = process.env, { tree = true } = {}) {
  const ps = /\.ps1$/i.test(file);
  const args = ps ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file] : [file];
  for (const [name, value] of Object.entries(named)) {
    if (value === undefined || value === false) continue;
    args.push(`${ps ? '-' : '--'}${name}`);
    if (value !== true) args.push(String(value));
  }
  return new Promise((resolve) => {
    let out = '', timedOut = false, settled = false, child;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      for (const s of [child?.stdout, child?.stderr]) { try { s?.destroy(); } catch { /* already closed */ } }
      resolve({ code: timedOut ? 124 : code, out: out.trim(), result: lastJson(out), timedOut });
    };
    // only while Node has not seen it exit: once it has, the number may be another process's (open fault 2, 2026-11-23)
    const limit = setTimeout(() => { timedOut = true; if (child?.pid && child.exitCode === null && child.signalCode === null) { if (tree) endTree(child.pid); else { try { child.kill(); } catch { /* it left meanwhile */ } } } }, limitMs);
    try { child = spawn(ps ? powershell() : process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); }
    catch (error) { out = error.message; finish(127); return; }
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (error) => { out += error.message; finish(127); });
    // its output first: until the pipes close, or half a second after it ended when something it started still holds them
    child.on('exit', (code) => { const done = () => finish(code ?? 1); child.on('close', done); setTimeout(done, 500); });
  });
}

/** One of the app helpers as a command line a person can run, with the same arguments runHelper gives it. */
export function helperCommand(file, named = {}) {
  const ps = /\.ps1$/i.test(file), parts = ps ? ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', `"${file}"`] : ['node', `"${file}"`];
  for (const [name, value] of Object.entries(named)) {
    if (value === undefined || value === false) continue;
    parts.push(`${ps ? '-' : '--'}${name}`);
    if (value !== true) parts.push(/^[\w.:-]+$/.test(String(value)) ? String(value) : `"${value}"`);
  }
  return parts.join(' ');
}

/**
 * Runs one command line through the shell with a time limit, passing its output on and keeping a copy in logFile.
 * Returns { done, stop }: done resolves with { ok, code, why }; stop(reason) ends the command. Over the limit, or
 * stopped, its whole tree is ended by the PID started here.
 */
export function runLimited(line, { cwd, limitMs, logFile, env = process.env }) {
  let child, why = '';
  const stop = (reason) => { why ||= reason; if (child?.pid && child.exitCode === null && child.signalCode === null) endTree(child.pid); };
  const keep = (chunk) => { if (logFile) { try { fs.appendFileSync(logFile, chunk); } catch { /* the copy is a record, never a gate */ } } };
  const done = new Promise((resolve) => {
    let settled = false;
    const finish = (code) => { if (settled) return; settled = true; clearTimeout(limit); resolve({ ok: !why && code === 0, code, why: why || (code === 0 ? '' : `ended with code ${code}`) }); };
    const limit = setTimeout(() => stop(`ran over its time limit of ${ago(limitMs)}`), limitMs);
    keep(`\n$ ${line}\n`);
    try { child = spawn(line, { cwd, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); }
    catch (error) { why = `could not be started (${error.message})`; finish(127); return; }
    child.stdout.on('data', (d) => { process.stdout.write(d); keep(d); });
    child.stderr.on('data', (d) => { process.stderr.write(d); keep(d); });
    child.on('error', (error) => { why ||= `could not be started (${error.message})`; finish(127); });
    child.on('exit', (code, signal) => { const end = () => finish(code ?? (signal ? 137 : 1)); child.on('close', end); setTimeout(end, 500); });
  });
  return { done, stop };
}
