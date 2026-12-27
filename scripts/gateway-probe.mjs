/**
 * A bounded probe of the MCP gateway's restart under load (open fault 2, 2026-11-23). In one full check on 2026-11-22,
 * release-restart.test.ts "restarts the gateway only with --restart-gateway" failed: restart-gateway.ps1 had answered that a
 * new stand-in gateway listened, and release.mjs then could not connect to it within its 2 s (--gateway-wait 2). This
 * measures, beside a CPU load at the full check's below-normal priority, with the test's own stand-in gateway
 * (server/__tests__/release-gateway-standin.ts), its own start script and the real helper and waits:
 *   S, how long a fresh stand-in gateway takes to listen, started as startGatewayStandIn starts one;
 *   R, what becomes of a stand-in gateway while its backend file is read the way restart-gateway.ps1 reads it (Get-Content
 *      -Raw | ConvertFrom-Json every 250 ms, for 5 s), with its stderr kept: whether it stays up;
 *   H, the restart exactly as release.mjs drives it: runHelper(restart-gateway.ps1, -WaitSeconds <W>) on the gateway that
 *      listens, then waitForPort(port, W s); how long each took, what the helper said, whether the port answered, and
 *      whether the new gateway was still running afterwards (a crash leaves its alive file behind, unbeaten; a normal leave
 *      removes it).
 * Nothing here is the real gateway, its keys, its port or its start script: a folder of its own under TEMP and two free
 * loopback ports, never one of the app's (4870 to 4880).
 *
 *   node scripts/job.mjs run --class exclusive --label "<who>: gateway probe" --minutes 12 -- node scripts/gateway-probe.mjs --out <file.jsonl>
 *
 * Caps (scripts/probe-fences.ts: below-normal priority, a watchdog that ends it at --minutes, at most 10; a stop under 10 GiB
 * free; at most 400 starts counted before each start). At most 8 of its own processes alive at once, worked out before it
 * runs: the reading helper (a PowerShell and its console host, 2), and then one of: in S or R, one stand-in gateway and its
 * console host (2); in H, the helper (2), its start script's hidden host and PowerShell (2, gone once it has started the
 * gateway) and the new gateway with its console host (2), the old gateway ended before the start script runs. The tree is
 * sampled every 300 ms during each restart and recorded with the largest seen. Starts counted: 4 for the reading helper
 * (with Add-Type's compiler and its resource tool), 2 for a stand-in gateway, 6 for a restart. Every stand-in gateway
 * leaves within 100 ms of the stage's quit-all file, which is written at the end, and by itself after 90 s; one still
 * there 3 s later is ended by its number only after its heartbeat and its id say it is that stand-in (release-standin.ts
 * endStages). No GPU, no network beyond loopback, no data folder, no credential.
 *
 * Options: --out <file> (JSON lines); --minutes <1..10> (default 9); --load-threads <0..64> (default 32); --starts <n> (S,
 * default 20); --reads <n> (R, default 25); --restarts <n> (H, default 25); --wait-seconds <n> (the helper's -WaitSeconds and
 * the port wait, as --gateway-wait; default 2, the test's); --hold-ms <n> (R holds the file open that long, three times,
 * with Get-Content's sharing, in place of the helper's reads; default 0).
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { fences } from './probe-fences.ts';
import { runHelper, waitForPort } from './release-restart.mjs';
import { standInGateway } from '../server/__tests__/release-gateway-standin.ts';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const num = (name, fallback, min, max) => { const v = Number(opt(name)); return Number.isFinite(v) && opt(name) !== undefined ? Math.max(min, Math.min(max, v)) : fallback; };
const MINUTES = num('minutes', 9, 1, 10), THREADS = num('load-threads', 32, 0, 64), STARTS = num('starts', 20, 0, 100), READS = num('reads', 25, 0, 100), RESTARTS = num('restarts', 25, 0, 60), WAIT = num('wait-seconds', 2, 1, 60), HOLD = num('hold-ms', 0, 0, 3000);
const OUT = path.resolve(opt('out') ?? path.join(os.tmpdir(), `aos-gateway-probe-${Date.now()}.jsonl`));
const COST = { helper: 4, gateway: 2, restart: 6 };
const NODE = fs.realpathSync.native(process.execPath);
const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'restart-gateway.ps1');
const ENTRY = 'gateway/server/mcp-gateway/index.mjs';

if (process.platform !== 'win32') { console.error('Windows only.'); process.exit(2); }
const fence = fences({ minutes: MINUTES, threads: THREADS });
const out = fs.openSync(OUT, 'a');
const write = (x) => fs.writeSync(out, JSON.stringify(x) + '\n');
const ms = (t0) => Math.round((performance.now() - t0) * 10) / 10;
const sleep = (n) => new Promise((resolve) => setTimeout(resolve, n));

/** A loopback port nothing listens on now, never one of the app's. */
async function freePort() {
  for (;;) {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    if (port < 4870 || port > 4880) return port;
  }
}
const accepts = (port, limit = 300) => new Promise((resolve) => { const s = net.connect({ host: '127.0.0.1', port }); const t = setTimeout(() => { s.destroy(); resolve(false); }, limit); s.once('connect', () => { clearTimeout(t); s.destroy(); resolve(true); }); s.once('error', () => { clearTimeout(t); resolve(false); }); });

// ---- the stage: the test's stand-in gateway and start script, in a folder of this run's own ----
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-gateway-probe-'));
const ctl = path.join(root, 'ctl'), data = path.join(root, 'data'), entry = path.join(root, ...ENTRY.split('/')), backend = path.join(root, 'gateway-backend.json'), startScript = path.join(root, 'gateway-start.ps1');
for (const d of [ctl, data, path.dirname(entry)]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(entry, standInGateway(ctl));
// H's port and backend file, and S and R's own (H leaves its new gateway listening there between rounds)
const gatewayPort = await freePort(), servicePort = await freePort(), directPort = await freePort(), directBackend = path.join(root, 'direct-backend.json');
const args = (kind, port = gatewayPort, file = backend) => [entry, '--port', String(port), '--service', String(servicePort), '--data', data, '--file', file, '--kind', kind];
// exactly as release-standin.ts makeStage writes it: hidden, not a child of the script
const quoted = (s) => `'${s.replace(/'/g, "''")}'`;
fs.writeFileSync(startScript, `Start-Process -FilePath ${quoted(process.execPath)} -ArgumentList ${quoted(args('new').map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' '))} -WindowStyle Hidden\r\n`);
/** The stand-in gateways of this stage that are still running: the heartbeat on their alive file fresh, and their id. */
function gateways() {
  let lines = [];
  try { lines = fs.readFileSync(path.join(ctl, 'gateway-pids.log'), 'utf8').split('\n').filter(Boolean); } catch { /* none yet */ }
  return lines.map((l) => { const [pid, id] = l.trim().split(' '); return { pid: Number(pid), id }; }).filter((g) => {
    try { const file = path.join(ctl, `gateway-alive-${g.pid}`); return Date.now() - fs.statSync(file).mtimeMs < 1500 && JSON.parse(fs.readFileSync(file, 'utf8')).id === g.id; } catch { return false; }
  });
}
/** A gateway that left normally removed its alive file; one that crashed or was ended left it, unbeaten. */
const fate = (pid) => { const file = path.join(ctl, `gateway-alive-${pid}`); try { const age = Date.now() - fs.statSync(file).mtimeMs; return age < 1500 ? 'running' : 'stopped, its alive file left behind'; } catch { return 'gone, its alive file removed'; } };

// ---- the reading helper: reads the backend file as restart-gateway.ps1 does, and counts this probe's processes ----
const SOURCE = String.raw`
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class AOSGatewayProbe {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct PE { public uint dwSize; public uint cntUsage; public uint pid; public IntPtr heap; public uint module; public uint threads; public uint parent; public int pri; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string exe; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, EntryPoint="Process32FirstW")] static extern bool First(IntPtr s, ref PE e);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, EntryPoint="Process32NextW")] static extern bool Next(IntPtr s, ref PE e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  // the probe's descendants, and the stand-in gateways it names (started through Start-Process, so no longer its descendants
  // once their start script has ended) with theirs; an upper bound (a parent number Windows gave out again counts too)
  public static string Tree(string roots) {
    var all = new List<PE>(); IntPtr s = CreateToolhelp32Snapshot(2, 0);
    if (s != IntPtr.Zero && s != new IntPtr(-1)) { try { var e = new PE(); e.dwSize = (uint)Marshal.SizeOf(typeof(PE)); if (First(s, ref e)) do { all.Add(e); } while (Next(s, ref e)); } finally { CloseHandle(s); } }
    var set = new HashSet<uint>(); var names = new List<string>(); string[] parts = roots.Split(','); uint self = uint.Parse(parts[0]); set.Add(self);
    for (int i = 1; i < parts.Length; i++) { uint g = uint.Parse(parts[i]); foreach (var p in all) if (p.pid == g && set.Add(g)) names.Add("\"" + p.exe + "\""); }
    bool grew = true;
    for (int pass = 0; grew && pass < 16; pass++) { grew = false; foreach (var p in all) if (p.pid != 0 && !set.Contains(p.pid) && set.Contains(p.parent)) { set.Add(p.pid); names.Add("\"" + p.exe + "\""); grew = true; } }
    return "{\"count\":" + names.Count + ",\"names\":[" + string.Join(",", names.ToArray()) + "]}";
  }
}`;
const LOOP = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition $env:AOS_PROBE_SOURCE
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $op, $rest = $line.Split(' ', 2)
  try {
    if ($op -eq 'tree') { [Console]::Out.WriteLine([AOSGatewayProbe]::Tree($rest)) }
    elseif ($op -eq 'reads') {
      # as restart-gateway.ps1 reads -BackendFile (its WaitFor: the condition, then 250 ms), for the time asked
      $file, $for = $rest.Split('|'); $until = (Get-Date).AddMilliseconds([int]$for); $n = 0; $bad = 0
      do { try { $null = Get-Content -LiteralPath $file -Raw -ErrorAction Stop | ConvertFrom-Json; $n++ } catch { $bad++ }; Start-Sleep -Milliseconds 250 } while ((Get-Date) -lt $until)
      [Console]::Out.WriteLine((@{ reads = $n; failed = $bad } | ConvertTo-Json -Compress))
    } elseif ($op -eq 'hold') {
      # the file held open as Get-Content opens it (read, sharing read and write, not delete), for the time asked
      $file, $for = $rest.Split('|'); $held = $false
      try { $s = [IO.File]::Open($file, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite); $held = $true; Start-Sleep -Milliseconds ([int]$for); $s.Dispose() } catch { }
      [Console]::Out.WriteLine((@{ held = $held } | ConvertTo-Json -Compress))
    } else { [Console]::Out.WriteLine('{"error":"op"}') }
  } catch { [Console]::Out.WriteLine((@{ error = $_.Exception.Message } | ConvertTo-Json -Compress)) }
  [Console]::Out.Flush()
}`;
let reader;
const waiting = [];
async function ask(line, limit = 20_000) {
  if (!reader) return { error: 'no helper' };
  const answer = new Promise((resolve) => { waiting.push(resolve); });
  reader.stdin.write(line + '\n');
  const text = await Promise.race([answer, sleep(limit).then(() => '{"error":"the helper did not answer in time"}')]);
  try { return JSON.parse(text); } catch { return { error: 'unreadable', text: String(text).slice(0, 200) }; }
}
async function startReader() {
  const t = performance.now(), env = { AOS_PROBE_SOURCE: SOURCE };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'PSModulePath']) if (process.env[key]) env[key] = process.env[key];
  reader = spawn(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(LOOP, 'utf16le').toString('base64')], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  reader.once('close', () => { reader = undefined; });
  reader.stderr.resume(); reader.stdout.setEncoding('utf8');
  let buffer = '';
  reader.stdout.on('data', (chunk) => { buffer += chunk; for (let i; (i = buffer.indexOf('\n')) >= 0;) { const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1); if (line) waiting.shift()?.(line); } });
  const first = await ask(`tree ${process.pid}`, 60_000);
  if (first?.error) throw new Error(`The reading helper did not start: ${first.error}`);
  return ms(t);
}
const tree = async () => (await ask(`tree ${[process.pid, ...gateways().map((g) => g.pid)].join(',')}`))?.count ?? -1;

/** A stand-in gateway started as startGatewayStandIn starts one (its stderr kept), and when it first accepted a connection. */
async function startDirect(kind, port = directPort, file = directBackend) {
  const t0 = performance.now(), child = spawn(NODE, args(kind, port, file), { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = ''; child.stderr.setEncoding('utf8'); child.stderr.on('data', (d) => { if (stderr.length < 4000) stderr += d; });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  let listenMs;
  while (performance.now() - t0 < 15_000) { if (await accepts(port, 200)) { listenMs = ms(t0); break; } if (child.exitCode !== null) break; await sleep(10); }
  return { child, listenMs, exited, stderr: () => stderr };
}
const endDirect = async (g) => { if (g.child.exitCode === null && g.child.signalCode === null) g.child.kill(); await Promise.race([g.exited, sleep(5000)]); };

async function scenarioS(round) {
  if (!fence.need(COST.gateway)) return;
  const g = await startDirect('new');
  write({ scenario: 'S', round, listenMs: g.listenMs ?? null, lagMs: fence.lag() });
  await endDirect(g);
}
async function scenarioR(round) {
  if (!fence.need(COST.gateway)) return;
  const g = await startDirect('new');
  await sleep(300);
  const before = fs.existsSync(directBackend);
  // --hold-ms: the file held open that long, three times, in place of the helper's own reads (the mechanism by itself)
  const reads = HOLD ? [await ask(`hold ${directBackend}|${HOLD}`), await ask(`hold ${directBackend}|${HOLD}`), await ask(`hold ${directBackend}|${HOLD}`)] : await ask(`reads ${directBackend}|5000`);
  await sleep(300);
  const died = g.child.exitCode !== null || g.child.signalCode !== null;
  const ev = { scenario: 'R', round, listenMs: g.listenMs ?? null, fileThere: before, reads, died, ...(died ? { exit: await g.exited, stderr: g.stderr().split(/\r?\n/).filter((l) => /Error|EPERM|EBUSY|EACCES|code:|syscall/.test(l)).slice(0, 4).join(' | ').slice(0, 400) } : {}), lagMs: fence.lag() };
  write(ev);
  await endDirect(g);
}
let old;
async function scenarioH(round) {
  if (!fence.need(COST.restart)) return;
  const before = gateways().map((g) => g.pid);
  let peak = 0, sampling = true;
  const sampler = (async () => { while (sampling) { peak = Math.max(peak, await tree()); await sleep(300); } })();
  const t0 = performance.now();
  const r = await runHelper(HELPER, { port: gatewayPort, start: startScript, entry: ENTRY, waitSeconds: WAIT, backendFile: backend }, (WAIT + 90) * 1000, process.env, { tree: false });
  const helperMs = ms(t0), t1 = performance.now();
  // what release.mjs does next (gatewayAfter): the port, within --gateway-wait
  const answered = await waitForPort(gatewayPort, WAIT * 1000);
  const portMs = ms(t1);
  sampling = false; await sampler;
  const newPid = r.result?.newPid;
  const ev = { scenario: 'H', round, helperMs, code: r.code, result: r.result?.result, oldPid: r.result?.pid, newPid, reads: r.result?.reads, answeredWithinWait: answered, portMs, fateAtOnce: newPid ? fate(newPid) : undefined, before, peakTree: peak };
  if (!answered) ev.message = String(r.result?.message ?? r.out).slice(0, 400);
  await sleep(3000);
  if (newPid) ev.fateAfter3s = fate(newPid);
  ev.lagMs = fence.lag();
  write(ev);
  return ev;
}

async function main() {
  write({ probe: 'gateway', at: new Date().toISOString(), pid: process.pid, minutes: MINUTES, loadThreads: THREADS, starts: STARTS, reads: READS, restarts: RESTARTS, waitSeconds: WAIT, cpus: os.cpus().length, freeGiB: Math.round(os.freemem() / 2 ** 30 * 10) / 10, priority: fence.priority, gatewayPort, servicePort });
  if (!fence.need(COST.helper)) return;
  write({ step: 'reading helper', ms: await startReader() });
  fence.startLoad();
  await sleep(1000);
  fence.cpuBusy(); fence.lag();
  // the gateway the first restart ends: an old one, as the test starts it
  if (RESTARTS && fence.need(COST.gateway)) { old = await startDirect('old', gatewayPort, backend); write({ step: 'old gateway', listenMs: old.listenMs ?? null }); }
  let maxTree = 0;
  for (let round = 0; round < Math.max(STARTS, READS, RESTARTS) && !fence.stop; round++) {
    if (round < STARTS) await scenarioS(round);
    if (round < READS && !fence.stop) await scenarioR(round);
    if (round < RESTARTS && !fence.stop) { const h = await scenarioH(round); maxTree = Math.max(maxTree, h?.peakTree ?? 0); }
    write({ step: 'round', round, cpuBusyPct: fence.cpuBusy(), starts: fence.starts, freeGiB: Math.round(os.freemem() / 2 ** 30 * 10) / 10 });
  }
  write({ step: 'end', stop: fence.stop || 'rounds done', starts: fence.starts, maxTree, seconds: Math.round((Date.now() - fence.began) / 1000) });
}

void main().catch((error) => { write({ step: 'error', message: error.message }); }).finally(async () => {
  await fence.end();
  // every stand-in gateway leaves on quit-all; one still there is ended by its number only when its heartbeat and id say it is it
  try { fs.writeFileSync(path.join(ctl, 'quit-all'), ''); } catch { /* the folder is gone */ }
  if (old) await endDirect(old);
  for (let i = 0; i < 30 && gateways().length; i++) await sleep(100);
  const left = gateways();
  for (const g of left) { try { process.kill(g.pid); } catch { /* it left meanwhile */ } }
  reader?.stdin.end();
  write({ step: 'cleanup', leftAfterQuit: left.map((g) => g.pid) });
  fs.closeSync(out);
  console.log(`gateway probe: ${fence.stop || 'rounds done'}; ${fence.starts} starts counted; results in ${OUT}`);
  setTimeout(() => process.exit(0), 2000).unref();
});
