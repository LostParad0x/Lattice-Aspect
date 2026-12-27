import fs from 'node:fs';
import path from 'node:path';
import { isInside } from '../lib/paths.js';
import { isBackupPath } from '../../shared/local-media-find.js';
import { AUDIOCPP_PACKAGE, type FoundPath, type VoiceSetupScan } from '../../shared/voice-setup.js';
import type { VoiceTalkSettings } from '../../shared/voice.js';
import { defaultReadSystem, type ReadSystem } from '../local-media/find.js';
import { ASR_FILES, VAD_FILES } from './talk/ears.js';
import { KOKORO_FILES } from './talk/speech/kokoro.js';

/**
 * Looking for a talk call's pieces on this PC (2026-11-23; the one-press voice setup, shared/voice-setup.ts). Reading only,
 * bounded, the way Image and video looks for ComfyUI (local-media/find.ts, whose one powershell.exe gives the fixed drives):
 *   a. the folders the voice settings name, and the folders around them (a voices folder beside the program);
 *   b. folders by name, on each fixed local drive (down to SCAN_LIMITS.driveDepth) and in Documents, Desktop, Downloads and
 *      <home>\Lattice Aspect (down to userDepth): a folder whose name holds voice, speech, audio.cpp, drama, sherpa, silero,
 *      parakeet, hearing or tts, or the name of a folder the settings name, is looked into down to three levels.
 * What it recognises, by name and nothing else (no file is opened but the folder listings): speech.exe; audiocpp_server.exe
 * (its folder); silero_vad.onnx (its folder); the four Parakeet files together (their folder); audio.cpp's Drama 3 package by
 * its published file name (with its size); speech.cpp's Drama 3 as any other .gguf named like Drama (never audio.cpp's
 * package, never a .voice.gguf); .voice.gguf voices; and voice recordings, a .wav with a .txt of the same name beside it.
 * A path inside a folder named like a backup is listed last and never picked (isBackupPath, Image and video's own rule:
 * local-media/find.ts judges a ComfyUI copy by it and nothing else, checked 2026-11-23). It is a rule by name only: a backup
 * drive whose folders are not named like backups (such as D:\Dev on a drive kept whole as a backup) is not caught. Catching it needs the owner to name
 * his backup places in a setting both finders would read; nothing guesses a drive by its letter.
 * Never followed: a link or junction. Never entered: a name starting with "." or "$", node_modules, a recycle bin, a drive's
 * Windows, Program Files and ProgramData, the data folder and the checkout. Limits: SCAN_LIMITS; what was found by the limit is
 * listed, and a note says the look stopped.
 */

export const SCAN_LIMITS = Object.freeze({ timeMs: 6_000, systemMs: 4_000, maxDirs: 8_000, driveDepth: 3, userDepth: 3, hitDepth: 3, parallel: 8 });
const NAME = /voice|speech|audio[._ -]?cpp|drama|kokoro|sherpa|silero|parakeet|hearing|\btts\b|local[ _-]?ai/i;
const SKIP = new Set(['node_modules', 'system volume information', 'recycler', 'recycled', 'windowsapps']);
const SKIP_TOP = new Set(['windows', 'windows.old', 'program files', 'program files (x86)', 'programdata', 'perflogs', 'recovery', 'msocache', 'config.msi']);
const USER_FOLDERS = ['Documents', 'Desktop', 'Downloads', 'Lattice Aspect'];

export interface SetupScanOptions {
  dataDir: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  talk: VoiceTalkSettings;
  /** The fixed drives (one powershell.exe, find.ts); tests give their own or none. */
  system?: ReadSystem;
  /** Folders to look through in place of the drives and the user's folders (tests: fixture trees). */
  roots?: Array<{ path: string; depth: number }>;
  limits?: Partial<typeof SCAN_LIMITS>;
  now?: () => number;
}

interface Item { dir: string; depth: number; max: number; hit: boolean; top?: boolean }

/** The scan. Never throws: what could not be read is a note. */
export async function scanVoiceSetup(o: SetupScanOptions): Promise<VoiceSetupScan> {
  const limits = { ...SCAN_LIMITS, ...o.limits }, now = o.now ?? Date.now, env = o.env ?? process.env, started = now(), deadline = started + limits.timeMs;
  const found: Record<'vad' | 'asr' | 'speechcppPrograms' | 'speechcppModels' | 'speechcppVoices' | 'audiocppFolders' | 'audiocppPackages' | 'audiocppVoices' | 'kokoroFolders', Map<string, FoundPath>> = {
    vad: new Map(), asr: new Map(), speechcppPrograms: new Map(), speechcppModels: new Map(), speechcppVoices: new Map(), audiocppFolders: new Map(), audiocppPackages: new Map(), audiocppVoices: new Map(), kokoroFolders: new Map(),
  };
  const notes: string[] = [];
  const key = (p: string) => path.resolve(p).toLowerCase();
  const add = (list: keyof typeof found, p: string, bytes?: number) => { const k = key(p); if (!found[list].has(k)) found[list].set(k, { path: path.resolve(p), backup: isBackupPath(p), ...(bytes !== undefined ? { bytes } : {}) }); };
  const system = ['SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData'].map((k) => env[k]).filter((x): x is string => !!x);
  const refused = (dir: string) => system.some((s) => isInside(s, dir)) || isInside(o.dataDir, dir) || (!!o.repoRoot && isInside(o.repoRoot, dir));
  // the folders the settings name, and their names (a folder named like one of them is looked into too)
  const t = o.talk, sp = t.speech;
  const named = [sp.speechcpp.program, sp.speechcpp.model, sp.speechcpp.voiceFile, sp.audiocpp.model, sp.audiocpp.voiceRef].map((p) => p.trim()).filter(Boolean).map((p) => path.dirname(p));
  const folders = [sp.audiocpp.folder, sp.kokoro.folder, t.ears.vadFolder, t.ears.asrFolder].map((p) => p.trim()).filter(Boolean);
  const own = [...new Set([...named, ...folders].filter((p) => path.isAbsolute(p)).map((p) => path.resolve(p)))];
  const ownNames = new Set(own.map((p) => path.basename(p).toLowerCase()).filter((n) => n.length >= 4));
  const looksLike = (name: string) => NAME.test(name) || ownNames.has(name.toLowerCase());

  let listed = 0, stopped: VoiceSetupScan['stopped'];
  const seen = new Set<string>();
  const queue: Item[] = [];
  const push = (it: Item, front = false) => { const k = `${it.hit ? 'h' : 'l'}:${key(it.dir)}`; if (seen.has(k)) return; seen.add(k); if (front) queue.unshift(it); else queue.push(it); };
  const list = async (dir: string): Promise<fs.Dirent[] | undefined> => {
    if (listed >= limits.maxDirs) { stopped ??= 'count'; return undefined; }
    listed++;
    try { return await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return undefined; }
  };
  const size = async (file: string) => { try { const s = await fs.promises.lstat(file); return s.isFile() ? s.size : undefined; } catch { return undefined; } };

  /** What a folder holds, by its files' names. */
  const look = async (dir: string, names: fs.Dirent[]) => {
    const files = names.filter((d) => d.isFile() && !d.isSymbolicLink()).map((d) => d.name), lower = new Set(files.map((n) => n.toLowerCase()));
    if (lower.has('speech.exe')) add('speechcppPrograms', path.join(dir, files.find((n) => n.toLowerCase() === 'speech.exe')!));
    if (lower.has('audiocpp_server.exe')) add('audiocppFolders', dir);
    if (VAD_FILES.every((f) => lower.has(f))) add('vad', dir);
    if (ASR_FILES.every((f) => lower.has(f))) add('asr', dir);
    if (KOKORO_FILES.every((f) => lower.has(f))) add('kokoroFolders', dir);
    for (const n of files) {
      const l = n.toLowerCase(), full = path.join(dir, n);
      if (l === AUDIOCPP_PACKAGE.file.toLowerCase()) add('audiocppPackages', full, await size(full));
      else if (l.endsWith('.voice.gguf')) add('speechcppVoices', full);
      else if (l.endsWith('.gguf') && /drama/.test(l) && !/backbone/.test(l)) add('speechcppModels', full, await size(full));
      else if (l.endsWith('.wav') && lower.has(l.replace(/\.wav$/, '.txt'))) add('audiocppVoices', full);
    }
  };

  const work = async (it: Item): Promise<void> => {
    if (now() >= deadline) { stopped ??= 'time'; return; }
    if (refused(it.dir)) return;
    const names = await list(it.dir);
    if (!names) return;
    if (it.hit) await look(it.dir, names);
    for (const d of names) {
      if (!d.isDirectory() || d.isSymbolicLink()) continue;
      const lower = d.name.toLowerCase();
      if (d.name.startsWith('.') || d.name.startsWith('$') || SKIP.has(lower) || (it.top && SKIP_TOP.has(lower))) continue;
      const full = path.join(it.dir, d.name);
      // inside a voice folder, a folder named like one starts its own count (Local AI\Voice\audio.cpp\models\Drama-3-GGUF)
      if (it.hit) { const d2 = looksLike(d.name) ? 0 : it.depth + 1; if (d2 <= it.max) push({ dir: full, depth: d2, max: it.max, hit: true }, true); continue; }
      if (looksLike(d.name)) { push({ dir: full, depth: 0, max: limits.hitDepth, hit: true }, true); continue; }
      if (it.depth + 1 < it.max) push({ dir: full, depth: it.depth + 1, max: it.max, hit: false });
    }
  };

  // a. the settings' own folders (and the folder above each, for a voices folder beside a program), first
  for (const p of own) { push({ dir: p, depth: 0, max: limits.hitDepth, hit: true }); push({ dir: path.dirname(p), depth: 1, max: 2, hit: true }); }
  // b. the user's folders and the fixed drives
  if (o.roots) for (const r of o.roots) push({ dir: path.resolve(r.path), depth: 0, max: r.depth, hit: false, top: true });
  else {
    if (o.home) for (const n of USER_FOLDERS) push({ dir: path.resolve(path.join(o.home, n)), depth: 0, max: limits.userDepth, hit: false });
    const s = await (o.system ?? defaultReadSystem(env))(Math.min(limits.systemMs, Math.max(0, deadline - now()))).catch(() => null);
    const letters = (s?.drives ?? []).filter((d) => d.type === 'Fixed').map((d) => /^([A-Za-z]):/.exec(d.name)?.[1]?.toUpperCase()).filter((x): x is string => !!x);
    if (!letters.length) { const sys = /^([A-Za-z]):/.exec(env.SystemDrive ?? 'C:')?.[1]?.toUpperCase() ?? 'C'; letters.push(sys); notes.push(`Which drives are fixed could not be read, so only ${sys}: and your own folders were looked through.`); }
    for (const l of [...new Set(letters)].sort()) push({ dir: `${l}:\\`, depth: 0, max: limits.driveDepth, hit: false, top: true });
  }

  await new Promise<void>((resolve) => {
    let active = 0, done = false;
    const end = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
    const timer = setTimeout(() => { stopped ??= 'time'; end(); }, Math.max(0, deadline - now()));
    const pump = () => {
      if (done) return;
      if (stopped && !active) { end(); return; }
      while (!stopped && active < limits.parallel && queue.length) {
        const it = queue.shift()!;
        active++;
        void work(it).catch(() => undefined).finally(() => { active--; pump(); });
      }
      if (!active && (!queue.length || stopped)) end();
    };
    pump();
  });
  if (stopped === 'time') notes.push(`The look stopped at its ${Math.round(limits.timeMs / 1000)}-second limit; what was found by then is listed.`);
  if (stopped === 'count') notes.push(`The look stopped after listing ${limits.maxDirs.toLocaleString('en-US')} folders; what was found by then is listed.`);
  const order = (m: Map<string, FoundPath>) => [...m.values()].sort((a, b) => Number(a.backup) - Number(b.backup) || a.path.localeCompare(b.path));
  return {
    at: new Date(started).toISOString(), tookMs: Math.max(0, now() - started), ...(stopped ? { stopped } : {}),
    vad: order(found.vad), asr: order(found.asr), speechcppPrograms: order(found.speechcppPrograms), speechcppModels: order(found.speechcppModels), speechcppVoices: order(found.speechcppVoices),
    audiocppFolders: order(found.audiocppFolders), audiocppPackages: order(found.audiocppPackages), audiocppVoices: order(found.audiocppVoices), kokoroFolders: order(found.kokoroFolders), notes,
  };
}
