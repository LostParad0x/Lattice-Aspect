// The stand-in dry run of scripts/measure-estimator.mts (2026-11-24): every cap and abort path made to fire against fake
// servers, a fake counter sampler, a fake nvidia-smi and a fake event log, with no GPU and no network. Run before any real
// session; it must say "all passed". Each scenario has its own time limit and leaves no process of its own behind.
//
//   node scripts/measure-estimator-dry-run.mjs [scenario ...]
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, 'measure-estimator.mts'), STAND_IN = path.join(HERE, 'measure-estimator-stand-in.mjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-estimator-dry-'));
const DISPLAY = { source: 'display-config', error: null, activePaths: [], adapters: [{ luid: '0000000000005a17', counterLuid: 'luid_0x00000000_0x00005a17', desc: 'Stand-in Card', vendorId: '1002', deviceId: '7551', activeOutputs: 0, drivesDisplay: false }] };
const run = (id, standIn = {}, extra = {}) => ({ id, model: 'C:\\stand-in\\model.gguf', ctx: 32768, standIn, ...extra });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

const SCENARIOS = {
  normal: { plan: { runs: [run('a'), run('b', {}, { ctx: 4096 })] }, expect: { code: 0, records: (r) => r.filter((x) => x.kind === 'run' && x.outcome === 'loaded').length === 2 && r.every((x) => x.kind !== 'run' || x.memoryReturned), says: 'session done' } },
  'ignores-polite-stop': { plan: { runs: [run('a')] }, expect: { code: 0, records: (r) => r.some((x) => x.kind === 'run' && x.ended?.method === 'forced after 5 s'), says: 'forced after 5 s' } },
  'never-ready': { plan: { limits: { readySec: 4 }, runs: [run('a', { neverReady: true }), run('b', { neverReady: true }), run('c')] }, expect: { code: 5, says: '2 runs in a row failed', records: (r) => r.filter((x) => x.kind === 'run' && x.outcome === 'timeout').length === 2 && !r.some((x) => x.id === 'c') } },
  'hangs-on-prompt': { plan: { limits: { promptSec: 4 }, runs: [run('a', { hangPrompt: true })] }, expect: { code: 0, records: (r) => r.some((x) => x.kind === 'run' && x.outcome === 'timeout' && x.memoryReturned) } },
  'run-cap': { plan: { limits: { runSec: 6 }, runs: [run('a', { readyAfterMs: 60000 })] }, expect: { code: 0, says: 'run limit passed', records: (r) => r.some((x) => x.kind === 'run' && x.outcome === 'error' && x.seconds < 40) } },
  'memory-not-back': { plan: { limits: { baselineWaitSec: 5 }, runs: [run('a', { leakMiB: 1024 }), run('b')] }, expect: { code: 5, says: 'from its baseline', records: (r) => !r.some((x) => x.id === 'b') } },
  'low-ram-at-start': { state: { freeRamGiB: 4 }, plan: { runs: [run('a')] }, expect: { code: 5, says: 'free system RAM fell', records: (r) => !r.some((x) => x.kind === 'run') } },
  'low-ram-mid-run': { plan: { runs: [run('a', { setState: { freeRamGiB: 4 } }), run('b')] }, expect: { code: 5, says: 'free system RAM fell', records: (r) => r.some((x) => x.id === 'a' && x.memoryReturned) && !r.some((x) => x.id === 'b') } },
  'shared-over-4gib': { plan: { runs: [run('a', { shrMiB: 5000 }), run('b')] }, expect: { code: 5, says: 'shared GPU memory reached', records: (r) => !r.some((x) => x.id === 'b') } },
  'late-sample': { state: { stallSamplerAfter: 6, stallSamplerMs: 6000 }, plan: { runs: [run('a', { readyAfterMs: 8000 })] }, expect: { code: 5, says: 's late' } },
  'nvidia-smi-silent': { state: { nvSilentAfterMs: 6000 }, plan: { requireNvidiaSmi: true, runs: [run('a', { readyAfterMs: 15000 })] }, expect: { code: 5, says: 'nvidia-smi stopped answering' } },
  'device-lost': { plan: { requireNvidiaSmi: true, runs: [run('a', { neverReady: true, deviceLost: true }), run('b')] }, expect: { code: 5, says: 'device or driver error', records: (r) => !r.some((x) => x.id === 'b') } },
  'display-driver-event': { events: true, plan: { haltOnDisplayEvent: true, runs: [run('a'), run('b')] }, expect: { code: 5, says: 'display-driver event', records: (r) => !r.some((x) => x.id === 'b') } },
  'foreign-server': { foreign: true, plan: { runs: [run('a')] }, expect: { code: 4, says: 'foreign llama-server', records: (r) => !r.some((x) => x.kind === 'run') } },
  'ladder-stops-at-spill': { plan: { stopLadderOnSpill: true, runs: [run('a', { shrMiB: 400 }, { ladder: 'm' }), run('b', {}, { ladder: 'm', ctx: 65536 }), run('c', {}, { ladder: 'other' })] }, expect: { code: 0, records: (r) => r.find((x) => x.id === 'a')?.spilled === true && r.find((x) => x.id === 'b')?.outcome === 'skipped' && r.find((x) => x.id === 'c')?.outcome === 'loaded' } },
  'window-scaled-shared-not-spill': { plan: { stopLadderOnSpill: true, runs: [run('a', { shrMiB: 300 }, { ladder: 'm', ctx: 196608 }), run('b', { shrMiB: 1200 }, { ladder: 'm', ctx: 229376 }), run('c', {}, { ladder: 'm', ctx: 262144 })] }, expect: { code: 0, records: (r) => r.find((x) => x.id === 'a')?.spilled === false && r.find((x) => x.id === 'a')?.spillBasis?.slopeScope === 'windows-vulkan' && r.find((x) => x.id === 'b')?.spilled === true && r.find((x) => x.id === 'c')?.outcome === 'skipped' } },
  'layers-off-card-is-spill': { plan: { stopLadderOnSpill: true, runs: [run('a', { layersOff: true }, { ladder: 'm' }), run('b', {}, { ladder: 'm' })] }, expect: { code: 0, records: (r) => r.find((x) => x.id === 'a')?.spilled === true && r.find((x) => x.id === 'b')?.outcome === 'skipped' } },
  'session-cap': { minutes: 0.3, plan: { runs: [run('a', { readyAfterMs: 120000 })] }, expect: { code: [3, 5], says: 'minute limit passed' } },
  'occupant-dies': { plan: { occupant: { model: 'C:\\stand-in\\occupant.gguf', ctx: 65536, standIn: { dedMiB: 15000, dieAfterMs: 9000 } }, runs: [run('a', { readyAfterMs: 20000 })] }, expect: { code: 5, says: 'ended by itself' } },
  'occupant-two-servers': { plan: { occupant: { model: 'C:\\stand-in\\occupant.gguf', ctx: 65536, standIn: { dedMiB: 15000 } }, runs: [run('a'), run('b')] }, expect: { code: 0, says: 'occupant PID', records: (r) => r.filter((x) => x.kind === 'run' && x.outcome === 'loaded').length === 2 && r.find((x) => x.kind === 'session')?.occupant?.ready === true } },
  'loosening-refused': { real: true, plan: { limits: { runSec: 600 }, runs: [run('a')] }, expect: { code: 2, says: 'never loosen' } },
};

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SCENARIOS);
const results = [];
for (const name of wanted) {
  const sc = SCENARIOS[name];
  if (!sc) { console.error(`no scenario ${name}`); process.exit(2); }
  const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'display.json'), JSON.stringify(DISPLAY));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(sc.state ?? {}));
  let sleeper = null;
  if (sc.foreign) { sleeper = spawn(process.execPath, [STAND_IN, 'sleeper', dir, '60000'], { stdio: 'ignore', windowsHide: true }); fs.writeFileSync(path.join(dir, 'foreign.json'), JSON.stringify([sleeper.pid])); }
  if (sc.events) fs.writeFileSync(path.join(dir, 'events.json'), JSON.stringify([{ at: new Date(Date.now() + 2000).toISOString(), provider: 'Display', id: 4101, message: 'Display driver stand-in stopped responding and has successfully recovered.' }]));
  const plan = { session: `dry-${name}`, group: 'dry', card: { match: 'Stand-in Card' }, backend: 'vulkan', ...sc.plan };
  const planFile = path.join(dir, 'plan.json'); fs.writeFileSync(planFile, JSON.stringify(plan, null, 1));
  const args = ['--import', 'tsx', RUNNER, '--plan', planFile, '--minutes', String(sc.minutes ?? 3), '--out', path.join(dir, 'out'), ...(sc.real ? [] : ['--stand-in', dir])];
  const t0 = Date.now();
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 150_000, windowsHide: true, cwd: path.resolve(HERE, '..') });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (sleeper && alive(sleeper.pid)) spawnSync('taskkill', ['/PID', String(sleeper.pid), '/T', '/F'], { stdio: 'ignore' });
  const recFile = path.join(dir, 'out', 'stand-in-runs.jsonl');
  const records = fs.existsSync(recFile) ? fs.readFileSync(recFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  // every fake server this scenario started must be gone
  const sdir = path.join(dir, 'servers'), left = (fs.existsSync(sdir) ? fs.readdirSync(sdir) : []).map((f) => Number(f.replace('.json', ''))).filter(alive);
  for (const pid of left) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  const codes = [].concat(sc.expect.code);
  const fails = [];
  if (!codes.includes(r.status)) fails.push(`exit ${r.status}, wanted ${codes.join(' or ')}`);
  if (sc.expect.says && !out.includes(sc.expect.says)) fails.push(`output lacks "${sc.expect.says}"`);
  if (sc.expect.records && !sc.expect.records(records)) fails.push('records not as expected');
  if (left.length) fails.push(`stand-in servers left alive: ${left.join(', ')}`);
  const halt = (out.match(/HALT: (.*)/) ?? [])[1] ?? null;
  results.push({ name, ok: !fails.length, seconds: +((Date.now() - t0) / 1000).toFixed(1), halt, fails });
  console.log(`${fails.length ? 'FAIL' : 'pass'}  ${name.padEnd(26)} ${((Date.now() - t0) / 1000).toFixed(1).padStart(5)} s  ${halt ? `halt: ${halt}` : ''}${fails.length ? `\n      ${fails.join('; ')}\n${out.split('\n').slice(-15).map((l) => `      | ${l}`).join('\n')}` : ''}`);
}
fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify(results, null, 1));
const bad = results.filter((x) => !x.ok);
console.log(bad.length ? `${bad.length} of ${results.length} failed` : `all passed (${results.length} scenarios)`);
console.log(`results: ${path.join(root, 'results.json')}`);
process.exit(bad.length ? 1 : 0);
