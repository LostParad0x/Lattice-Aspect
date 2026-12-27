// Lattice Aspect's helper for another computer (2026-12-22, docs/LOCAL-MODELS.md "Other computers").
//
// Lattice Aspect puts this one file on a computer its owner connects, and starts it over SSH. It runs only while that
// connection is open, as the person who signed in, and listens on nothing. It answers a fixed list of questions, one JSON
// object a line on its input and output:
//   status  {units}     processor, memory and graphics card readings, with what the named services hold of each card
//   discover            the model servers set up here as the person's own services (systemd --user)
//   server  {unit}      one service's state, and whether it is the one that listens on its port
//   start   {unit, among: [units], stop: {unit: run}, recover?}   starts a model server after stopping the ones agreed to.
//                       When other services of `among` run than those, in those runs, it changes nothing and says which.
//   stop    {unit}
//   log     {unit}      the last lines of its log
//   engine              whether ComfyUI, which makes pictures and video, was set up here by Lattice Aspect, and with which models
//   engine-setup        sets it up in the person's own folder: only the files listed in ENGINE, each checked by its SHA-256
//   engine-models {files}   downloads model files from Hugging Face, each at one commit and with its SHA-256
//   engine-cancel       ends either of those; what was downloaded is kept, to go on from
//   engine-clean  {files, inputs}   deletes pictures and videos it made once they were delivered
//   engine-remove       takes ComfyUI, its models and its service away again
// A set-up or a download goes on without the connection, as a user service with a time limit (`node <this file> job`). It
// writes only below ~/.local/share/lattice-aspect/comfyui, and the one service file. Nothing else here writes a file.
// It never runs a command it was sent: `unit` must be a service that discover finds here. Linux only for now.
// Plain JavaScript with Node's own modules, so it needs nothing installed beside Node 20 or later.
/* global AbortController, clearTimeout, fetch, setTimeout */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const PROTOCOL = 1;
const LINE_MAX = 64 * 1024, UNIT = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,119}\.service$/;
const read = (file) => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return undefined; } };
const num = (file, by = 1) => { const t = read(file), n = t === undefined || t === '' ? NaN : Number(t); return Number.isFinite(n) ? Math.round(n / by) : undefined; };
const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
/** Every program this starts goes through here, so a test can stand in for systemd. */
export const system = { run: (file, args, timeout = 8000, env = {}) => new Promise((resolve) => execFile(file, args, { timeout, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C', ...env } }, (error, stdout, stderr) => resolve({ ok: !error, code: error ? error.code : 0, out: String(stdout), err: String(stderr) }))) };
const run = (...a) => system.run(...a);
const say = (message) => Object.assign(new Error(message), { said: true });
/** Leaves out what is not known, so the other side never shows a made-up zero. */
const known = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

// ---- model servers ----

/** The program and its arguments from `systemctl show -p ExecStart` ("{ path=… ; argv[]=… ; ignore_errors=… }"). */
export function execArgs(value) {
  const m = /argv\[\]=(.*?) ; ignore_errors=/.exec(value);
  return m ? m[1].split(/\s+/).filter(Boolean) : [];
}
const flag = (argv, name) => { const i = argv.indexOf(name); if (i >= 0) return argv[i + 1]; const j = argv.find((a) => a.startsWith(`${name}=`)); return j?.slice(name.length + 1); };
/** Whether a service's command is a model server this can reach: its kind, its port on 127.0.0.1 and its health path. With no --port it is that program's usual one (llama.cpp's was 8080 before its 2026 builds); `at` puts it right while the server runs. */
export function serverOf(argv) {
  const names = argv.slice(0, 3).map((a) => path.posix.basename(a)), has = (n) => names.includes(n);
  const kind = has('strata') && argv.includes('serve') ? 'strata' : has('llama-server') ? 'llama.cpp' : has('vllm') && argv.includes('serve') ? 'vllm' : has('ollama') && argv.includes('serve') ? 'ollama' : argv.some((a) => a.includes('sglang.launch_server')) ? 'sglang' : argv.slice(0, 3).some((a) => /comfyui[^/]*\/(?:.*\/)?main\.py$/i.test(a)) ? 'comfyui' : undefined;
  if (!kind) return undefined;
  const port = Number(flag(argv, '--port') ?? { strata: 8080, 'llama.cpp': 9931, vllm: 8000, ollama: 11434, sglang: 30000, comfyui: 8188 }[kind]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { kind, port, healthPath: kind === 'ollama' ? '/api/version' : kind === 'comfyui' ? '/system_stats' : '/health' };
}
/** What listens where 127.0.0.1 reaches it: /proc/net/tcp and tcp6, as ports with their sockets. */
export function listeners(table) {
  return table.split('\n').flatMap((l) => { const f = l.trim().split(/\s+/), [addr, port] = (f[1] ?? '').split(':'); return f[3] === '0A' && /^(0{8}|0{32}|0100007F|0{16}FFFF0000(0{8}|0100007F))$/.test(addr) ? [{ port: parseInt(port, 16), socket: f[9] }] : []; });
}
/**
 * A running server at the port it really listens on, whatever its command or settings say (several ports leave the one
 * its command names), and whether that port is its own: every program listening there is this service's. Two services can
 * name the same port, and a server that answers there says nothing about which one it is.
 */
export function placed(s, all, sockets) {
  const mine = [...new Set(all.filter((x) => sockets.has(x.socket)).map((x) => x.port))], port = mine.length === 1 ? mine[0] : s.port, on = all.filter((x) => x.port === port);
  return { ...s, port, owns: on.length > 0 && on.every((x) => sockets.has(x.socket)), taken: on.some((x) => !sockets.has(x.socket)) };
}
/** Every process of a service (its control group's), so a server behind a wrapper or with workers counts as one. */
function pidsOf(b) {
  const walk = (dir, deep) => [...(read(`${dir}/cgroup.procs`) ?? '').split('\n').filter(Boolean), ...(deep ? list(dir).filter((d) => { try { return fs.statSync(`${dir}/${d}`).isDirectory(); } catch { return false; } }).flatMap((d) => walk(`${dir}/${d}`, deep - 1)) : [])];
  const pids = b.ControlGroup ? walk(`/sys/fs/cgroup${b.ControlGroup}`, 3) : [];
  return pids.length ? pids : Number(b.MainPID) > 0 ? [b.MainPID] : [];
}
const socketsOf = (pids) => new Set(pids.flatMap((pid) => list(`/proc/${pid}/fd`).flatMap((f) => { try { return /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${f}`))?.[1] ?? []; } catch { return []; } })));
const table = () => listeners(`${read('/proc/net/tcp') ?? ''}\n${read('/proc/net/tcp6') ?? ''}`);
export function unitState(active, sub, load) {
  if (load === 'not-found') return 'missing';
  if (active === 'active') return 'running';
  if (active === 'activating' || active === 'reloading') return 'starting';
  if (active === 'deactivating') return 'stopping';
  return active === 'failed' || sub === 'failed' ? 'failed' : 'stopped';
}
/** "Key=value" blocks parted by an empty line, as `systemctl show` prints several units. */
export function blocks(text) {
  return text.split(/\n\s*\n/).map((b) => Object.fromEntries(b.split('\n').flatMap((l) => { const i = l.indexOf('='); return i > 0 ? [[l.slice(0, i), l.slice(i + 1)]] : []; }))).filter((b) => b.Id);
}
const show = async (units) => blocks((await run('systemctl', ['--user', 'show', ...units, '-p', 'Id,Description,ExecStart,ActiveState,SubState,LoadState,MainPID,ControlGroup,InvocationID,Result'])).out);
async function discover() {
  const files = await run('systemctl', ['--user', 'list-unit-files', '--type=service', '--no-legend', '--plain', '--no-pager']);
  if (!files.ok) throw say('This computer has no systemd user services to read, so its model servers can’t be listed.');
  const units = files.out.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((u) => UNIT.test(u) && !u.includes('@.')).slice(0, 400);
  if (!units.length) return [];
  const all = table();
  return (await show(units)).flatMap((b) => {
    const s = serverOf(execArgs(b.ExecStart ?? ''));
    return s ? [{ unit: b.Id, label: (b.Description || b.Id.replace(/\.service$/, '')).slice(0, 60), ...s, port: placed(s, all, socketsOf(pidsOf(b))).port, state: unitState(b.ActiveState, b.SubState, b.LoadState) }] : [];
  });
}
/** A service this may act on: one that is a model server here, looked up again each time. */
async function serverUnit(unit) {
  if (typeof unit !== 'string' || !UNIT.test(unit)) throw say('That is not a service’s name.');
  const b = (await show([unit]))[0];
  if (!b || b.LoadState === 'not-found') throw say(`There is no service named ${unit} here any more.`);
  const s = serverOf(execArgs(b.ExecStart ?? ''));
  if (!s) throw say(`${unit} is not a model server, so Lattice Aspect leaves it alone.`);
  // `run` is systemd's own name for this one start of it, so a yes to stopping it is a yes to this run
  return known({ unit: b.Id, ...placed(s, table(), socketsOf(pidsOf(b))), state: unitState(b.ActiveState, b.SubState, b.LoadState), run: b.InvocationID || undefined, result: b.Result || undefined });
}
const UP = ['running', 'starting', 'stopping'];
/** What a start may do, from what runs now and what was agreed to: the same services in the same runs, or nothing. */
export const agreed = (up, stop) => up.length === Object.keys(stop).length && up.every((x) => stop[x.unit] === (x.run ?? ''));
/** systemd counts a person's own starts against a crash loop's limit (3 in 5 minutes on one service here). Only a server that ended well has its count cleared, so one that keeps failing meets the limit; clearing that is the person's own choice (`recover`). */
export const clearsCount = (s, recover) => recover === true || (s.state === 'stopped' && s.result === 'success');
/** systemd already refused this server after repeated failures, so nothing that works is stopped for it until the person clears that. */
export const refusedBefore = (s, up, recover) => recover !== true && up.length > 0 && s.result === 'start-limit-hit';
let starting = false;
async function start(q) {
  if (starting) throw say('Another model server is being started here. Try again when that is done.');
  starting = true;
  try {
    const s = await serverUnit(q.unit), stop = q.stop && typeof q.stop === 'object' && !Array.isArray(q.stop) ? q.stop : {}, up = [];
    for (const u of unitsOf(q.among).filter((x) => x !== s.unit)) {
      const o = await serverUnit(u).catch((e) => { if (e?.said) return undefined; throw e; }); // no longer a model server: not ours to stop
      if (o && UP.includes(o.state)) up.push({ unit: o.unit, run: o.run ?? '' });
    }
    if (UP.includes(s.state) || !agreed(up, stop)) return { changed: true, running: up, state: s.state };
    if (refusedBefore(s, up, q.recover)) return { limit: true, stopped: [] };
    if (s.unit === OWN) { if (await working()) throw say('Pictures and video are still being set up here. Wait for that to finish.'); sweep(); }
    for (const x of up) await act('stop', x.unit);
    if (clearsCount(s, q.recover)) await run('systemctl', ['--user', 'reset-failed', s.unit]);
    try { await act('start', s.unit); } catch (e) { if ((await show([s.unit]))[0]?.Result === 'start-limit-hit') return { limit: true, stopped: up.map((x) => x.unit) }; throw e; }
    return await serverUnit(s.unit);
  } finally { starting = false; }
}
async function act(verb, unit) {
  const r = await run('systemctl', ['--user', verb, unit], 100_000);
  if (!r.ok) throw say(`${unit} did not ${verb}: ${(r.err || 'systemctl gave no reason').trim().split('\n')[0].slice(0, 240)}`);
}

// ---- readings ----

let cpuBefore;
function cpuBusy() {
  const line = read('/proc/stat')?.split('\n')[0]?.trim().split(/\s+/).slice(1).map(Number);
  if (!line || line.length < 5) return undefined;
  const now = { idle: line[3] + line[4], all: line.slice(0, 8).reduce((a, b) => a + b, 0) }, was = cpuBefore;
  cpuBefore = now;
  return was && now.all > was.all ? Math.max(0, Math.min(100, Math.round(100 * (1 - (now.idle - was.idle) / (now.all - was.all))))) : undefined;
}
function cpuTemperature() {
  const hot = list('/sys/class/hwmon').filter((h) => ['coretemp', 'k10temp', 'zenpower'].includes(read(`/sys/class/hwmon/${h}/name`) ?? '')).flatMap((h) => list(`/sys/class/hwmon/${h}`).filter((f) => /^temp\d+_input$/.test(f)).map((f) => num(`/sys/class/hwmon/${h}/${f}`, 1000))).filter((n) => n !== undefined);
  return hot.length ? Math.max(...hot) : undefined;
}
function memory() {
  const kb = Object.fromEntries((read('/proc/meminfo') ?? '').split('\n').map((l) => l.split(/:\s+/)).map(([k, v]) => [k, parseInt(v, 10)]));
  return { totalMib: Math.round(kb.MemTotal / 1024), usedMib: Math.round((kb.MemTotal - kb.MemAvailable) / 1024) };
}
/** A card's place on the PCI bus ("0000:17:00.0"), which every reading below names it by. */
const slotOf = (dev) => { try { return path.basename(fs.realpathSync(dev)); } catch { return ''; } };
let names;
/** A card's name from lspci, asked once: "Navi 48 [Radeon AI PRO R9700]" gives the part in brackets. */
async function cardName(dev) {
  if (!names) {
    const r = await run('lspci', ['-D', '-mm'], 4000);
    names = new Map(r.out.split('\n').flatMap((l) => { const m = /^(\S+) "[^"]*" "([^"]*)" "([^"]*)"/.exec(l); return m ? [[m[1], { vendor: m[2], device: m[3] }]] : []; }));
  }
  const n = names.get(slotOf(dev));
  const own = read(`${dev}/product_name`);
  return (own || (n ? /\[([^\]]+)\]\s*$/.exec(n.device)?.[1] ?? n.device : undefined) || 'Graphics card').slice(0, 80);
}
async function amdCards() {
  const cards = list('/sys/class/drm').filter((c) => /^card\d+$/.test(c)).map((c) => `/sys/class/drm/${c}/device`).filter((d) => fs.existsSync(`${d}/mem_info_vram_total`));
  return Promise.all(cards.map(async (d) => {
    const h = list(`${d}/hwmon`).map((x) => `${d}/hwmon/${x}`)[0], label = (f) => read(`${h}/${f.replace('_input', '_label')}`);
    const temps = h ? list(h).filter((f) => /^temp\d+_input$/.test(f)) : [], temp = temps.find((f) => label(f) === 'edge') ?? temps[0];
    return known({ id: slotOf(d), name: await cardName(d), busyPercent: num(`${d}/gpu_busy_percent`), memoryUsedMib: num(`${d}/mem_info_vram_used`, 1048576), memoryTotalMib: num(`${d}/mem_info_vram_total`, 1048576), temperatureC: temp ? num(`${h}/${temp}`, 1000) : undefined, powerW: h ? num(`${h}/power1_average`, 1e6) ?? num(`${h}/power1_input`, 1e6) : undefined });
  }));
}
let nvidia = true;
const smi = async (what) => { const r = await run('nvidia-smi', [what, '--format=csv,noheader,nounits'], 4000); if (r.code === 'ENOENT') nvidia = false; return r.ok ? r.out.trim().split('\n').filter(Boolean).map((l) => l.split(',').map((x) => x.trim())) : undefined; };
/** nvidia-smi writes the bus with eight digits, Linux with four. */
export const slot = (bus) => bus.toLowerCase().replace(/^0{4}(?=[0-9a-f]{4}:)/, '');
/** Undefined when the cards are there and could not be read, which is not the same as none. */
async function nvidiaCards() {
  if (!nvidia) return { cards: [], uses: [] };
  const [cards, uses] = await Promise.all([smi('--query-gpu=pci.bus_id,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw'), smi('--query-compute-apps=pid,gpu_bus_id,used_memory')]);
  if (!nvidia || (!cards && !list('/proc/driver/nvidia/gpus').length)) return { cards: [], uses: [] }; // the tool without a card
  if (!cards) return undefined;
  const n = (x) => (x !== undefined && x !== '' && Number.isFinite(Number(x)) ? Math.round(Number(x)) : undefined);
  return { cards: cards.map(([bus, name, busy, used, total, temp, power]) => known({ id: slot(bus), name, busyPercent: n(busy), memoryUsedMib: n(used), memoryTotalMib: n(total), temperatureC: n(temp), powerW: n(power) })), uses: (uses ?? []).flatMap(([pid, bus, mib]) => (n(mib) ? [{ pid, card: slot(bus), mib: n(mib) }] : [])) };
}
/** The memory a process holds on each graphics card, from its open card files (each client counted once). */
export function vramOf(texts) {
  const clients = new Map(), cards = new Map();
  for (const t of texts) {
    const mib = /^drm-(?:memory-vram|resident-vram|total-vram):\s+(\d+)\s*(KiB|MiB)?/m.exec(t), id = /^drm-client-id:\s+(\d+)/m.exec(t)?.[1] ?? '';
    if (!mib) continue;
    const card = /^drm-pdev:\s+(\S+)/m.exec(t)?.[1] ?? '', n = Number(mib[1]) / (mib[2] === 'KiB' ? 1024 : mib[2] === 'MiB' ? 1 : 1048576), was = clients.get(`${card}/${id}`);
    clients.set(`${card}/${id}`, { card, n: Math.max(n, was?.n ?? 0) });
  }
  for (const c of clients.values()) cards.set(c.card, (cards.get(c.card) ?? 0) + c.n);
  return new Map([...cards].map(([card, n]) => [card, Math.round(n)]));
}
/** Where on the bus a card is, from ROCm's own description of it. */
function kfdSlot(p) {
  const hex = (n, w) => n.toString(16).padStart(w, '0'), loc = Number(/^location_id (\d+)/m.exec(p)?.[1]), domain = Number(/^domain (\d+)/m.exec(p)?.[1] ?? 0);
  return loc ? `${hex(domain, 4)}:${hex(loc >> 8, 2)}:${hex((loc >> 3) & 31, 2)}.${loc & 7}` : undefined;
}
/** ROCm's own numbers for the cards, as places on the bus. */
function kfdCards() {
  const root = '/sys/class/kfd/kfd/topology/nodes';
  return new Map(list(root).flatMap((d) => { const id = read(`${root}/${d}/gpu_id`), where = kfdSlot(read(`${root}/${d}/properties`) ?? ''); return id && id !== '0' && where ? [[id, where]] : []; }));
}
/** Who holds graphics memory: the person's own programs, and the services named, each with its card. */
async function gpuUses(units, nv) {
  const services = units.length ? await show(units) : [], uid = process.getuid?.(), kfd = kfdCards(), programs = [], held = new Map();
  for (const pid of list('/proc').filter((p) => /^\d+$/.test(p))) {
    try { if (fs.statSync(`/proc/${pid}`).uid !== uid) continue; } catch { continue; }
    let compute = false;
    const files = list(`/proc/${pid}/fd`).filter((f) => { try { const to = fs.readlinkSync(`/proc/${pid}/fd/${f}`); if (to === '/dev/kfd') compute = true; return to.startsWith('/dev/dri/') || to === '/dev/kfd'; } catch { return false; } });
    const cards = files.length ? vramOf(files.map((f) => read(`/proc/${pid}/fdinfo/${f}`) ?? '')) : new Map(), add = (card, mib) => cards.set(card, Math.max(mib, cards.get(card) ?? 0));
    // a compute program's memory (ROCm), which its card files may not count
    if (compute) for (const f of list(`/sys/class/kfd/kfd/proc/${pid}`)) if (f.startsWith('vram_')) add(kfd.get(f.slice(5)) ?? '', num(`/sys/class/kfd/kfd/proc/${pid}/${f}`, 1048576) ?? 0);
    for (const u of nv) if (u.pid === pid) { compute = true; add(u.card, u.mib); }
    if (!cards.size && !compute) continue;
    const cgroup = read(`/proc/${pid}/cgroup`) ?? '', ours = services.find((b) => cgroup.includes(`/${b.Id}`))?.Id, name = (read(`/proc/${pid}/comm`) ?? 'A program').slice(0, 40);
    for (const [card, memoryMib] of cards.size ? cards : [['', 0]]) {
      if (ours) { const k = `${ours} ${card}`; held.set(k, { unit: ours, card, memoryMib: (held.get(k)?.memoryMib ?? 0) + memoryMib }); }
      else if (memoryMib >= 64 || compute) programs.push({ name, pid: Number(pid), memoryMib, card, ...(compute ? { compute: true } : {}) });
    }
  }
  return { gpuPrograms: programs.sort((a, b) => b.memoryMib - a.memoryMib).slice(0, 16), held: [...held.values()] };
}

async function status(units) {
  const [amd, nv] = await Promise.all([amdCards(), nvidiaCards()]), uses = await gpuUses(units, nv?.uses ?? []), gpus = [...amd, ...(nv?.cards ?? [])];
  // whole: every card here was read. A start that rests on half a reading would take a busy card for a free one
  return { at: new Date().toISOString(), cpu: known({ name: (os.cpus()[0]?.model ?? 'Processor').trim(), threads: os.cpus().length, busyPercent: cpuBusy(), temperatureC: cpuTemperature() }), memory: memory(), gpus, ...uses, whole: !!nv && gpus.every((g) => g.memoryUsedMib !== undefined && g.memoryTotalMib !== undefined) };
}

// ---- pictures and video: ComfyUI, set up here by Lattice Aspect ----

/** What a set-up downloads, each file with its address, size and SHA-256 (engine-lock.json): written in here when Lattice Aspect sends this file. */
const ENGINE = null;
const OWN = 'lattice-comfyui.service', JOB = 'lattice-comfyui-job.service', PORT = 8188, MIN_CARD_MIB = 6000, INPUTS = 'studio-inputs', DAY = 86_400_000;
export const FOLDERS = ['checkpoints', 'diffusion_models', 'text_encoders', 'vae', 'loras', 'clip_vision', 'upscale_models', 'latent_upscale_models', 'controlnet', 'style_models'];
/** Where it all goes. Tests point these somewhere else. */
export const place = { root: path.join(os.homedir(), '.local/share/lattice-aspect/comfyui'), units: path.join(os.homedir(), '.config/systemd/user'), list: ENGINE, fetch: (...a) => fetch(...a), waitMs: 2000 };
const at = (...p) => path.join(place.root, ...p), sum = (l) => l.reduce((n, p) => n + p.bytes, 0);
const json = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(`${file}.new`, text, { mode: 0o600 }); fs.renameSync(`${file}.new`, file); };
const sizeOf = (file) => { try { const s = fs.lstatSync(file); return s.isFile() ? s.size : -1; } catch { return -1; } };

/** ROCm's own number for a card's design (120001) as its packages are named (gfx1201). */
export const gfxOf = (n) => (n ? `gfx${Math.floor(n / 10000)}${(Math.floor(n / 100) % 100).toString(16)}${(n % 100).toString(16)}` : undefined);
/** Every card ComfyUI's build for it can use, the largest first. */
async function engineCards() {
  const root = '/sys/class/kfd/kfd/topology/nodes', amd = await amdCards(), has = new Set((place.list?.builds.amd ?? []).map((p) => p.name)), nodes = [];
  for (const d of list(root)) {
    const p = read(`${root}/${d}/properties`) ?? '', v = (k) => new RegExp(`^${k} (\\d+)`, 'm').exec(p)?.[1], gfx = gfxOf(Number(v('gfx_target_version') ?? 0)), card = amd.find((c) => c.id === kfdSlot(p));
    if (gfx && card && has.has(`rocm-sdk-device-${gfx}`)) nodes.push({ build: 'amd', gfx, name: card.name, memoryMib: card.memoryTotalMib ?? 0, ...(v('unique_id') && v('unique_id') !== '0' ? { use: `GPU-${BigInt(v('unique_id')).toString(16).padStart(16, '0')}` } : {}) });
  }
  const nv = nvidia ? await smi('--query-gpu=uuid,name,memory.total') : undefined;
  for (const [use, name, mib] of nv ?? []) nodes.push({ build: 'nvidia', name, memoryMib: Number(mib) || 0, use });
  return nodes.filter((c) => c.memoryMib >= MIN_CARD_MIB).sort((a, b) => b.memoryMib - a.memoryMib);
}
/** The packages one card needs: for AMD, the kernels of that card's design and of no other. */
export const packagesFor = (card, all = place.list) => all.builds[card.build].filter((p) => !p.name.startsWith('rocm-sdk-device-') || p.name === `rocm-sdk-device-${card.gfx}`);
/** What it takes on disk while it is being set up: the downloads, what they unpack to, and some air. */
const roomFor = (bytes) => bytes * 4 + 2e9;
const freeBytes = () => { let d = place.root; while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d); try { const s = fs.statfsSync(d); return s.bavail * s.bsize; } catch { return undefined; } };
const isUp = async (unit) => { const [b] = await show([unit]); return !!b && UP.includes(unitState(b.ActiveState, b.SubState, b.LoadState)); };
const working = () => isUp(JOB);
/** The set-up or download under way, or how the last one ended. One whose service is gone did not finish. */
async function jobNow() {
  const j = json(at('job.json'));
  return j?.state === 'working' && Date.now() - Date.parse(j.at) > 3000 && !(await working()) ? { ...j, state: 'failed', detail: 'It stopped before it finished. Start it again to go on from there.' } : j;
}
async function engine() {
  const [card] = await engineCards(), done = json(at('installed.json')), j = await jobNow(), need = card ? sum([place.list.uv, place.list.comfy, ...packagesFor(card)]) : undefined;
  const why = done ? undefined : process.arch !== 'x64' ? 'It needs an x86-64 computer.' : !card ? 'It needs an AMD or NVIDIA graphics card with at least 6 GB, and its driver.' : undefined;
  const models = FOLDERS.flatMap((folder) => list(at('files/models', folder)).flatMap((name) => { const bytes = sizeOf(at('files/models', folder, name)); return bytes >= 0 && !name.endsWith('.part') ? [{ folder, name, bytes }] : []; })).slice(0, 200);
  return known({ state: done ? 'ready' : 'none', version: done?.version, outdated: done && done.version !== place.list?.comfy.version ? true : undefined, card: card && { name: card.name, memoryMib: card.memoryMib }, why, downloadBytes: need, roomBytes: need && roomFor(need), freeBytes: freeBytes(), job: j, models });
}

const HEX = (n) => new RegExp(`^[0-9a-f]{${n}}$`), NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,199}$/;
/** Model files as this accepts them: a name in one of ComfyUI's own folders, from Hugging Face at one commit, with its SHA-256. */
export function wanted(files) {
  const ok = (f) => f && NAME.test(f.name) && !f.name.endsWith('.part') && FOLDERS.includes(f.folder) && /^[A-Za-z0-9][\w.-]{0,95}\/[A-Za-z0-9][\w.-]{0,95}$/.test(f.repo) && HEX(40).test(f.commit) && HEX(64).test(f.sha256) && Number.isSafeInteger(f.bytes) && f.bytes > 0 && f.bytes <= 200e9 && typeof f.path === 'string' && f.path.length <= 400 && f.path.split('/').every((x) => NAME.test(x)) && f.path.split('/').pop() === f.name;
  if (!Array.isArray(files) || !files.length || files.length > 16 || !files.every(ok)) throw say('Those are not model files this helper downloads.');
  return files.map(({ name, folder, bytes, sha256, repo, commit, path: p }) => ({ name, folder, bytes, sha256, url: `https://huggingface.co/${repo}/resolve/${commit}/${p.split('/').map(encodeURIComponent).join('/')}` }));
}
let beginning = false;
async function begin(kind, more) {
  if (beginning || await working()) throw say('Pictures and video are already being set up here, or a download is under way.');
  beginning = true;
  try {
    if (kind === 'setup') { if (await isUp(OWN)) throw say('Pictures and video are running here. Stop them first.'); }
    else if (!json(at('installed.json'))) throw say('Pictures and video are not set up here yet.');
    write(at('want.json'), JSON.stringify({ kind, ...more })); write(at('job.json'), JSON.stringify({ kind, state: 'working', step: 'start', received: 0, total: 0, at: new Date().toISOString() }));
    const r = await run('systemd-run', ['--user', `--unit=${JOB}`, '--collect', '-p', 'RuntimeMaxSec=6h', '-p', 'Nice=10', '-p', 'IOSchedulingClass=idle', '-p', 'NoNewPrivileges=yes', process.execPath, fileURLToPath(import.meta.url), 'job'], 15_000);
    if (!r.ok) { fs.rmSync(at('job.json'), { force: true }); throw say(`It could not be started here: ${(r.err || 'systemd-run gave no reason').trim().split('\n')[0].slice(0, 240)}`); }
    return engine();
  } finally { beginning = false; }
}
async function cancel() {
  if (await working()) { await run('systemctl', ['--user', 'stop', JOB], 30_000); const j = json(at('job.json')); if (j?.state === 'working') write(at('job.json'), JSON.stringify({ ...j, state: 'cancelled', at: new Date().toISOString() })); }
  return engine();
}
/** One file, gone on with from where it stopped, and kept only when its size and SHA-256 are the listed ones. */
export async function download(f, to, got = () => undefined) {
  if (sizeOf(to) === f.bytes) { got(f.bytes); return; } // only a checked file ever has this name
  const part = `${to}.part`, label = path.basename(to); fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  for (let tries = 0; ; tries++) {
    try { await pull(f, part, got); break; } catch (e) {
      if (e?.said || tries >= 5) throw e?.said ? e : say(`${label} could not be downloaded: ${String(e?.cause?.message ?? e?.message ?? e).slice(0, 160)}`);
      await new Promise((r) => setTimeout(r, place.waitMs * 2 ** tries));
    }
  }
  fs.renameSync(part, to);
}
async function pull(f, part, got) {
  let have = Math.max(0, sizeOf(part)), hash = createHash('sha256');
  if (have > f.bytes) { fs.rmSync(part); have = 0; }
  if (have) for await (const b of fs.createReadStream(part)) hash.update(b);
  got(have);
  if (have < f.bytes) {
    const stop = new AbortController(); let timer; const alive = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(Error('nothing arrived for a minute')), 60_000); };
    alive();
    const fd = fs.openSync(part, 'a', 0o600);
    try {
      const r = await place.fetch(f.url, { signal: stop.signal, redirect: 'follow', headers: { 'user-agent': 'lattice-aspect', ...(have ? { range: `bytes=${have}-` } : {}) } });
      if (r.url && !r.url.startsWith('https://')) throw say('A download was sent to an address that is not secure, so nothing was taken from it.');
      if (!r.ok || !r.body) throw r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429 ? say(`${path.basename(part, '.part')} is not there to download any more (HTTP ${r.status}).`) : Error(`HTTP ${r.status}`);
      if (have && r.status !== 206) { fs.truncateSync(part); have = 0; hash = createHash('sha256'); }
      for await (const b of r.body) { alive(); have += b.length; if (have > f.bytes) break; fs.writeSync(fd, b); hash.update(b); got(have); }
    } finally { clearTimeout(timer); fs.closeSync(fd); }
    if (have < f.bytes) throw Error('the connection ended early');
  }
  if (have !== f.bytes || hash.digest('hex') !== f.sha256) { fs.rmSync(part, { force: true }); throw say(`${path.basename(part, '.part')} is not the file Lattice Aspect expects, so it was deleted.`); }
}
/** Several files, four at a time, with what has arrived of all of them together. */
async function downloadAll(files, tell) {
  const got = files.map(() => 0), total = sum(files); let next = 0;
  const said = () => tell({ step: 'download', received: got.reduce((a, b) => a + b, 0), total, files: files.length <= 16 ? files.map((f, i) => ({ name: path.basename(f.to), bytes: f.bytes, received: got[i] })) : undefined });
  const one = async () => { while (next < files.length) { const i = next++; await download(files[i], files[i].to, (n) => { got[i] = n; said(); }); } };
  said();
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, one));
}
const must = async (what, file, args, timeout, env) => { const r = await run(file, args, timeout, env); if (!r.ok) throw say(`${what}: ${(r.err || r.out || 'it gave no reason').trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300)}`); return r.out; };
/**
 * Its packages, put in from the files already checked and from nowhere else. By Python's own installer, which is part of the
 * Python fetched: uv refuses AMD's rocm-sdk-core for a command it names "amdclang++" (seen on the first real set-up, 2026-12-22).
 */
export const installSteps = (wheels) => [['-m', 'ensurepip'], ['-m', 'pip', '--isolated', 'install', '--no-deps', '--no-index', '--no-cache-dir', '--no-compile', '--disable-pip-version-check', '--no-input', '-q', ...wheels]];

async function setUp(tell) {
  const [card] = await engineCards(), l = place.list, glibc = /^(\d+)\.(\d+)/.exec(process.report?.getReport?.().header?.glibcVersionRuntime ?? '');
  if (process.arch !== 'x64' || !card) throw say((await engine()).why ?? 'This computer can’t run it.');
  if (!glibc || Number(glibc[1]) !== 2 || Number(glibc[2]) < 28) throw say('This Linux is too old for it: it needs glibc 2.28 or later.');
  if (!(await run('tar', ['--version'])).ok) throw say('It needs the tar program. Install it here, then try again.');
  const wheels = packagesFor(card).map((p) => ({ ...p, to: at('downloads', decodeURIComponent(p.url.split('/').pop())) })), all = [{ ...l.uv, to: at('downloads/uv.tar.gz') }, { ...l.comfy, to: at('downloads/comfyui.tar.gz') }, ...wheels];
  const need = roomFor(sum(all)), free = freeBytes();
  if (free !== undefined && free < need) throw say(`It needs ${Math.ceil(need / 1e9)} GB free while it is set up, and ${Math.floor(free / 1e9)} GB is.`);
  fs.rmSync(at('installed.json'), { force: true });
  await downloadAll(all, tell);
  tell({ step: 'unpack', files: undefined }, true);
  for (const [dir, file] of [['bin', all[0].to], ['app', all[1].to]]) { fs.rmSync(at(dir), { recursive: true, force: true }); fs.mkdirSync(at(dir), { recursive: true, mode: 0o700 }); await must('A download could not be unpacked', 'tar', ['-xzf', file, '--strip-components=1', '-C', at(dir)], 120_000); }
  const env = { UV_CACHE_DIR: at('cache'), UV_PYTHON_INSTALL_DIR: at('python'), UV_NO_CONFIG: '1', UV_PYTHON_PREFERENCE: 'only-managed', UV_NO_PROGRESS: '1' }, uv = at('bin/uv'), py = at('venv/bin/python');
  await must('Its Python could not be set up', uv, ['python', 'install', l.python, '--no-bin'], 900_000, env);
  fs.rmSync(at('venv'), { recursive: true, force: true });
  await must('Its Python could not be set up', uv, ['venv', at('venv'), '--python', l.python], 120_000, env);
  tell({ step: 'install' }, true);
  for (const args of installSteps(wheels.map((w) => w.to))) await must('Its parts could not be installed', py, args, 1_800_000);
  tell({ step: 'test' }, true);
  const show1 = card.use ? { [card.build === 'amd' ? 'ROCR_VISIBLE_DEVICES' : 'CUDA_VISIBLE_DEVICES']: card.use } : {};
  const seen = (await must('ComfyUI’s graphics test failed', py, ['-c', 'import torch; print("CARD", torch.cuda.get_device_name(0) if torch.cuda.is_available() else "")'], 300_000, show1)).match(/^CARD (.*)$/m)?.[1]?.trim();
  if (!seen) throw say(`It is installed, but it can’t use ${card.name}. Your user may need to be in the render and video groups here.`);
  for (const d of ['models', 'input', 'output', 'temp', 'user', 'custom_nodes', ...FOLDERS.map((f) => `models/${f}`)]) fs.mkdirSync(at('files', d), { recursive: true, mode: 0o700 });
  write(path.join(place.units, OWN), unitFile(show1));
  await must('Its service could not be set up', 'systemctl', ['--user', 'daemon-reload'], 30_000);
  write(at('installed.json'), JSON.stringify({ version: l.comfy.version, card: seen, at: new Date().toISOString() }));
  for (const d of ['downloads', 'cache']) fs.rmSync(at(d), { recursive: true, force: true });
}
/** The service: on 127.0.0.1 only, never at sign-in, with a limit on memory, no add-ons, and no page that calls out. */
export function unitFile(env) {
  const q = (t) => t.replaceAll('%', '%%');
  return ['[Unit]', 'Description=Pictures and video (ComfyUI)', '', '[Service]', `ExecStart=${[at('venv/bin/python'), at('app/main.py'), '--listen', '127.0.0.1', '--port', String(PORT), '--base-directory', at('files'), '--disable-auto-launch', '--offline', '--disable-all-custom-nodes'].map(q).join(' ')}`,
    ...Object.entries(env).map(([k, v]) => `Environment=${k}=${q(v)}`), 'MemoryMax=85%', 'NoNewPrivileges=yes', 'PrivateTmp=yes', 'UMask=0077', 'Restart=no', 'TimeoutStopSec=20', ''].join('\n');
}
async function job() {
  const want = json(at('want.json')) ?? {}, j = { kind: want.kind, state: 'working', step: 'start', received: 0, total: 0 }; let last = 0;
  const tell = (more, now) => { Object.assign(j, more, { at: new Date().toISOString() }); if (now || Date.now() - last > 700) { last = Date.now(); write(at('job.json'), JSON.stringify(j)); } };
  try {
    if (want.kind === 'setup') await setUp(tell);
    else {
      const files = (want.files ?? []).map((f) => ({ ...f, to: at('files/models', f.folder, f.name) })), left = files.reduce((n, f) => n + Math.max(0, f.bytes - Math.max(sizeOf(f.to), sizeOf(`${f.to}.part`), 0)), 0), free = freeBytes();
      if (free !== undefined && free < left + 2e9) throw say(`These need ${Math.ceil((left + 2e9) / 1e9)} GB free, and ${Math.floor(free / 1e9)} GB is.`);
      await downloadAll(files, tell);
    }
    tell({ state: 'done', step: 'done' }, true);
  } catch (e) { tell({ state: 'failed', detail: e?.said ? e.message : `It failed: ${String(e?.message ?? e).slice(0, 240)}` }, true); process.exitCode = 1; }
}
const inside = (dir, parts) => { if (!parts.every((p) => NAME.test(p) && p !== '..')) return undefined; const f = path.join(dir, ...parts); try { return fs.lstatSync(f).isFile() && fs.realpathSync(f) === path.join(fs.realpathSync(dir), ...parts) ? f : undefined; } catch { return undefined; } };
/** What was made here and is delivered, and starting pictures: deleted by name, only in ComfyUI's own output, temp and input folders. */
export function clean(q) {
  let gone = 0;
  const drop = (dir, parts) => { const f = inside(at('files', dir), parts); if (f) { fs.rmSync(f); gone++; } };
  for (const f of Array.isArray(q.files) ? q.files.slice(0, 64) : []) if (f && ['output', 'temp'].includes(f.type) && typeof f.filename === 'string' && typeof f.subfolder === 'string') drop(f.type, [...f.subfolder.split('/').filter(Boolean), f.filename]);
  for (const n of Array.isArray(q.inputs) ? q.inputs.slice(0, 16) : []) if (typeof n === 'string' && /^[0-9a-f]{64}\.(png|jpg|webp)$/.test(n)) drop('input', [INPUTS, n]);
  return { gone };
}
/** What an earlier run left undelivered, a day later. */
export function sweep(now = Date.now()) {
  const walk = (dir, deep) => { for (const n of list(dir)) { const f = path.join(dir, n); let s; try { s = fs.lstatSync(f); } catch { continue; } if (s.isDirectory()) { if (deep) walk(f, deep - 1); } else if (now - s.mtimeMs > DAY) fs.rmSync(f, { force: true }); } };
  for (const d of ['output', 'temp', 'input']) walk(at('files', d), 4);
}
async function removeEngine() {
  await cancel();
  if (await isUp(OWN)) await act('stop', OWN);
  fs.rmSync(path.join(place.units, OWN), { force: true }); await run('systemctl', ['--user', 'daemon-reload'], 30_000);
  fs.rmSync(place.root, { recursive: true, force: true });
  return engine();
}

const unitsOf = (v) => (Array.isArray(v) ? v.filter((u) => typeof u === 'string' && UNIT.test(u)).slice(0, 8) : []);
export async function answer(q) {
  switch (q.do) {
    case 'status': return status(unitsOf(q.units));
    case 'discover': return discover();
    case 'server': return serverUnit(q.unit);
    case 'start': return start(q);
    case 'stop': { const s = await serverUnit(q.unit); await act('stop', s.unit); return serverUnit(s.unit); }
    case 'log': { const s = await serverUnit(q.unit); return (await run('journalctl', ['--user', '-u', s.unit, '-n', '20', '--no-pager', '-o', 'cat'])).out.split('\n').filter(Boolean).slice(-12).map((l) => l.slice(0, 400)); }
    case 'engine': return engine();
    case 'engine-setup': return begin('setup', {});
    case 'engine-models': return begin('models', { files: wanted(q.files) });
    case 'engine-cancel': return cancel();
    case 'engine-clean': return clean(q);
    case 'engine-remove': return removeEngine();
    default: throw say('This helper does not know that question. Update it from Lattice Aspect.');
  }
}

function serve() {
  const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  if (process.platform !== 'linux') { send({ hello: { protocol: PROTOCOL, problem: 'The helper works on Linux only for now.' } }); return; }
  cpuBusy();
  const os1 = /^PRETTY_NAME="?([^"\n]+)/m.exec(read('/etc/os-release') ?? '')?.[1];
  send({ hello: { protocol: PROTOCOL, version: process.argv[2] ?? '', os: os1 ?? `Linux ${os.release()}`, node: process.version } });
  const lines = readline.createInterface({ input: process.stdin });
  let open = 0;
  lines.on('line', (line) => {
    let q;
    try { q = line.length <= LINE_MAX ? JSON.parse(line) : undefined; } catch { /* not a question */ }
    if (!q || typeof q !== 'object' || !Number.isInteger(q.id)) return;
    if (open >= 32) return send({ id: q.id, error: 'The helper is busy. Try again in a moment.' });
    open++;
    answer(q).then((value) => send({ id: q.id, value }), (e) => send({ id: q.id, error: e?.said ? e.message : `The helper failed: ${String(e?.message ?? e).slice(0, 200)}` })).finally(() => { open--; });
  });
  // the connection is the helper's life: when it closes, so does this
  lines.on('close', () => process.exit(0));
  process.stdout.on('error', () => process.exit(0));
}
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) { if (process.argv[2] === 'job') void job(); else serve(); }
