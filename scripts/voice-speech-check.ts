/**
 * A check of audio.cpp as Voice talk's speech engine on the real program (2026-11-23; docs/voice/README.md, "audio.cpp, a
 * second speech engine"). It starts audiocpp_server.exe through the app's own host (server/voice/talk/speech/audiocpp-host.ts:
 * its config file, a free loopback port, the allow-listed environment, the log, the RAM check and the memory guard), speaks
 * two sentences through the app's own engine (speech/audiocpp.ts) into WAV files, prints the first sound's time and the pace
 * of each, and always ends the server: through the host's stop, then by its PID if it is somehow still there. It loads the
 * graphics card, so run it as an exclusive job:
 *
 *   node scripts/job.mjs run --class exclusive --label "<who>: audio.cpp speech check" --minutes 8 -- npx tsx scripts/voice-speech-check.ts --folder "<program folder>" --model "<package .gguf>" [--voice "<ref .wav>"]
 *
 * Options: --folder <the folder holding audiocpp_server.exe> and --model <audio.cpp's Drama 3 package> (both required);
 * --voice <a .wav with its .txt beside it> (optional: without it, the model's own voice); --out <folder for the WAV files>
 * (default: a new folder under the system's temp); --minutes <n> (the whole run's hard limit, 2 to 15, default 6);
 * --min-free-gb <n> (the PC's available RAM needed before it starts, default 21: the 17 GB it was measured to hold plus the
 * guard's 4 GB floor); --cache 24|48|96 and --context 1024|2048|4096 (the allow-listed memory options; default the measured
 * 48 and 2048). No data folder of the app is touched: the host's config, log and record go under the output folder.
 * --stand-in <script.mjs> runs this Node with that script in place of audiocpp_server.exe, to check this script itself
 * against server/__tests__/fixtures/fake-audiocpp.mjs (the folder must still hold a file named audiocpp_server.exe);
 * --stand-in-mode <modes> passes that stand-in its modes (default slow).
 *
 * The load step (2026-11-23, after the first real run): the host now loads Drama 3 before the lease resolves, as it does
 * for a call (one short word whose sound is dropped; speech/audiocpp.ts loadAudioCppModel, within AUDIOCPP_LOAD_LIMIT_MS).
 * The script prints the load's time on its own line, so sentence 1 measures speech alone: its first sound should come in
 * about a second, cold or warm. Run it once after a PC start (cold) and once again straight after (warm).
 * --try-load-route also asks the server's documented load route (POST /v1/models/load) first and prints its answer and
 * time. If it answers 2xx and sentence 1 still starts in about a second, that route waits for the model and could replace
 * the spoken word; if sentence 1 is slow after it, the route answers before the model is loaded and must not be used.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUDIOCPP_CONTEXT, AUDIOCPP_EXPERT_CACHE, AUDIOCPP_MEASURED_OPTIONS, type AudioCppContext, type AudioCppExpertCache, type AudioCppSettings } from '../shared/voice.js';
import { AudioCppHost, type AudioCppHostOptions } from '../server/voice/talk/speech/audiocpp-host.js';
import { AUDIOCPP_LOAD_LIMIT_MS, AudioCppEngine, audioCppProblem, loadAudioCppModel, readAudioCppVoice, type AudioCppLoad } from '../server/voice/talk/speech/audiocpp.js';

const SENTENCES = [
  'Okay, that makes sense, I will go with that and let you know when it finishes.',
  'The team has two open tasks right now, and nothing is waiting for your answer.',
];
const GIB = 1024 ** 3;

function args(argv: string[]) {
  const out: { folder?: string; model?: string; voice?: string; out?: string; standIn?: string; standInMode: string; tryRoute: boolean; minutes: number; minFreeGb: number; cache: number; context: number } = { standInMode: 'slow', tryRoute: false, minutes: 6, minFreeGb: 21, cache: AUDIOCPP_MEASURED_OPTIONS.expertCache, context: AUDIOCPP_MEASURED_OPTIONS.contextLength };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value.`); return v; };
    if (a === '--folder') out.folder = next();
    else if (a === '--model') out.model = next();
    else if (a === '--voice') out.voice = next();
    else if (a === '--out') out.out = next();
    else if (a === '--stand-in') out.standIn = next();
    else if (a === '--stand-in-mode') out.standInMode = next();
    else if (a === '--try-load-route') out.tryRoute = true;
    else if (a === '--minutes') out.minutes = Number(next());
    else if (a === '--min-free-gb') out.minFreeGb = Number(next());
    else if (a === '--cache') out.cache = Number(next());
    else if (a === '--context') out.context = Number(next());
    else throw new Error(`Unknown option ${a}.`);
  }
  if (!out.folder || !out.model) throw new Error('Name the program folder and the package: --folder "<folder>" --model "<file.gguf>"');
  if (!Number.isFinite(out.minutes) || out.minutes < 2 || out.minutes > 15) throw new Error('--minutes must be 2 to 15.');
  if (!Number.isFinite(out.minFreeGb) || out.minFreeGb < 8 || out.minFreeGb > 256) throw new Error('--min-free-gb must be 8 to 256.');
  if (!(AUDIOCPP_EXPERT_CACHE as readonly number[]).includes(out.cache)) throw new Error(`--cache must be one of ${AUDIOCPP_EXPERT_CACHE.join(', ')}.`);
  if (!(AUDIOCPP_CONTEXT as readonly number[]).includes(out.context)) throw new Error(`--context must be one of ${AUDIOCPP_CONTEXT.join(', ')}.`);
  return out;
}

/** A 16-bit mono WAV file of these samples. */
function wav(pcm: Buffer, rate: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8, 'latin1'); h.write('fmt ', 12, 'latin1');
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36, 'latin1'); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const o = args(process.argv.slice(2));
const settings: AudioCppSettings = { folder: path.resolve(o.folder!), model: path.resolve(o.model!), voiceRef: o.voice ? path.resolve(o.voice) : '', diskExperts: true, expertCache: o.cache as AudioCppExpertCache, contextLength: o.context as AudioCppContext };
const problem = audioCppProblem(settings);
if (problem) { console.error(problem); process.exit(2); }
const outDir = o.out ? path.resolve(o.out) : fs.mkdtempSync(path.join(os.tmpdir(), 'aos-voice-speech-check-'));
fs.mkdirSync(outDir, { recursive: true });
const voice = settings.voiceRef ? readAudioCppVoice(settings.voiceRef) : undefined;

// the host owns the process through a stand-in job record (no job broker in a script): it is stopped through the handle Node
// holds, and the finally below ends it by its PID if anything is left
let pid: number | undefined;
let loaded: AudioCppLoad | undefined;
const jobs: NonNullable<AudioCppHostOptions['jobs']> = {
  own: async (_key, p, executable) => { pid = p; return { pid: p, createdAt: '0', executable }; },
  members: async () => ({ attached: false, members: [] }),
  end: async () => 'gone' as const,
  detach: () => undefined,
};
const host = new AudioCppHost({
  dataDir: path.join(outDir, 'host'),
  health: async (url) => (await new AudioCppEngine({ url }).health()) === null,
  // the load step, as a call's host runs it (with --try-load-route, the documented route is asked first)
  load: async (url, signal) => { loaded = await loadAudioCppModel(url, signal, { route: o.tryRoute }); return loaded; },
  jobs,
  inspect: async () => ({ state: 'gone' }),
  startBytes: o.minFreeGb * GIB,
  ...(o.standIn ? { program: process.execPath, prefixArgs: [path.resolve(o.standIn), path.join(outDir, 'stand-in.jsonl'), o.standInMode] } : {}),
  onEvent: (e) => console.log(`[host] ${e.state}${e.detail ? `: ${e.detail}` : ''}`),
});

const endAll = async () => {
  await host.shutdown().catch(() => undefined);
  if (pid) { try { process.kill(pid, 0); process.kill(pid); console.log(`[check] ended PID ${pid} directly.`); } catch { /* gone */ } }
};
// the hard limit for the whole run: the server is ended, whatever is in flight
const deadline = setTimeout(() => { console.error(`\nStopped: the run's ${o.minutes}-minute limit passed.`); void endAll().finally(() => process.exit(3)); }, o.minutes * 60_000);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { void endAll().finally(() => process.exit(130)); });

let code = 0;
try {
  console.log(`[check] the PC has ${(os.freemem() / GIB).toFixed(1)} GiB of RAM available; at least ${o.minFreeGb} GiB is needed to start.`);
  const t0 = Date.now();
  const lease = await host.acquire({ audiocpp: settings, keepWarmMinutes: 0 });
  console.log(`[check] the server answered and Drama 3 was loaded at ${lease.url} after ${((Date.now() - t0) / 1000).toFixed(1)} s in all (PID ${pid}). Its log is under ${path.join(outDir, 'host', 'voice', 'audiocpp', 'logs')}.`);
  if (loaded) console.log(`[check] the load step: ${(loaded.ms / 1000).toFixed(1)} s ${loaded.via === 'route' ? `through the load route (${loaded.route})` : `through one spoken word, its sound dropped${loaded.route ? `; the load route answered ${loaded.route}` : ''}`} (its limit: ${AUDIOCPP_LOAD_LIMIT_MS / 1000} s).`);
  const engine = new AudioCppEngine({ url: lease.url, ...(voice ? { voice } : {}) });
  for (const [n, text] of SENTENCES.entries()) {
    const chunks: Buffer[] = [];
    let first: number | undefined, rate = 0;
    const start = Date.now();
    const r = await engine.speak({ text, voice: '' }, (pcm, at) => { first ??= Date.now() - start; rate = at; chunks.push(Buffer.from(pcm)); }, AbortSignal.timeout(120_000));
    const took = (Date.now() - start) / 1000, audio = r.samples / (r.rate || rate || 44100);
    const file = path.join(outDir, `sentence-${n + 1}.wav`);
    fs.writeFileSync(file, wav(Buffer.concat(chunks), r.rate || rate || 44100));
    console.log(`[check] sentence ${n + 1}${n === 0 ? ' (the model already loaded)' : ''}: first sound after ${first !== undefined ? (first / 1000).toFixed(2) : '—'} s; ${audio.toFixed(2)} s of audio at ${r.rate} Hz made in ${took.toFixed(2)} s, ${audio ? (took / audio).toFixed(2) : '—'} of real time; ${file}`);
  }
  lease.release();
} catch (error) {
  console.error(`[check] failed: ${(error as Error).message}`);
  code = 1;
} finally {
  clearTimeout(deadline);
  await endAll();
}
process.exit(code);
