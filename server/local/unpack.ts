import fs from 'node:fs';
import path from 'node:path';
import { isInside } from '../lib/paths.js';
import type { CommandResult } from './hardware.js';
import type { DriveSpace } from './models.js';

/**
 * The installer's unpack path (cockpit plan C4, 2026-11-22; docs/LOCAL-MODELS.md §17, step 3 and 4), shared since 2026-11-23
 * by the engine install (engines.ts) and ComfyUI's install (local-media/comfy-install.ts): an archive listed with Windows'
 * own tar.exe, unpacked into a fresh folder while the drive is watched, and what was unpacked walked entry by entry. Each
 * caller keeps its own limits, its own rules for the listing's names and its own steps; the messages are the engine
 * install's, with the install named.
 */

/** A command run with a time limit and a cancel, off the service's thread (engines.ts defaultUnpackRun). */
export type UnpackRun = (file: string, args: string[], timeoutMs: number, signal?: AbortSignal) => Promise<CommandResult>;

/** How long past its own limit the runner waits for tar to exit once asked to end; past it, the exit is not confirmed and
 * the unpack folder is left alone (review of C4). */
export const EXIT_GRACE_MS = 30_000;
export const DISK_POLL_MS = 1_000;
export const LIST_OUTPUT_CAP = 4 * 1024 * 1024;
const GIB = 1024 ** 3;
export const sizeText = (n: number) => (n >= GIB / 10 ? `${(n / GIB).toFixed(2)} GiB` : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MiB` : `${n.toLocaleString('en-US')} bytes`);
export const tarWords = (r: CommandResult) => (r.stderr || r.stdout || `exit code ${r.code}`).replace(/\s+/g, ' ').trim().slice(0, 240);

/** What a step needs from its install: its signal, and a check that throws when the install was stopped. */
export interface UnpackJob { signal: AbortSignal; stopped(): void }

/** One listing of an archive (`tar -t -f`, or `-t -v -f`): its lines. tar writes nothing here, so its ordinary limit is
 * kept; a listing too long to read refuses the archive (onTooLong deletes it first). */
export async function listArchive(run: UnpackRun, tar: string, args: string[], name: string, ms: number, job: UnpackJob, onTooLong: () => void, cap = LIST_OUTPUT_CAP): Promise<string[]> {
  const listed = await run(tar, args, ms, job.signal);
  job.stopped();
  if (listed.timedOut) throw new Error(`Listing ${name} did not finish within ${Math.round(ms / 1000)} seconds and was ended.`);
  if (!listed.ok) throw new Error(`tar could not list ${name}: ${tarWords(listed)}`);
  if (listed.stdout.length > cap) { onTooLong(); throw new Error(`${name} lists more than Lattice Aspect reads. It was deleted.`); }
  return listed.stdout.split(/\r?\n/).filter(l => l.length > 0);
}

export interface UnpackWatch {
  run: UnpackRun;
  tar: string;
  archive: string;
  /** The fresh folder it unpacks into. */
  dir: string;
  /** The folder whose drive is watched. */
  folder: string;
  ms: number;
  job: UnpackJob;
  drive: (dir: string) => Promise<DriveSpace | null>;
  reserve: number;
  /** More than this much of the drive used while it unpacks ends it. */
  maxBytes: number;
  pollMs?: number;
  /** tar's exit could not be confirmed: the caller leaves the unpack folder alone. */
  onUnconfirmed: () => void;
}

/**
 * `tar -x -f <archive> -C <dir>`, watched (review of C4). Its own time limit, a cancel, the pause, a quit, and the drive
 * (read about once a second: below the reserve, or more than maxBytes gone since the unpack began) all end it through the
 * runner's signal, and the answer then comes from tar's exit. The runner's own limit is set past that by EXIT_GRACE_MS: if
 * it is the one that answers, tar's exit is not confirmed, so the unpack folder is left in place and the error says so.
 */
export async function unpackWatched(w: UnpackWatch): Promise<void> {
  const name = path.basename(w.archive);
  const ctl = new AbortController(), onStop = () => ctl.abort();
  w.job.signal.addEventListener('abort', onStop, { once: true });
  if (w.job.signal.aborted) ctl.abort();
  let why: string | undefined;
  const end = (words: string) => { why ??= words; ctl.abort(); };
  const startFree = (await w.drive(w.folder).catch(() => null))?.freeBytes ?? null;
  const limit = setTimeout(() => end(`it did not finish within ${Math.round(w.ms / 1000)} seconds and was ended`), w.ms);
  let reading = false;
  const poll = setInterval(() => {
    if (reading) return;
    reading = true;
    void w.drive(w.folder).catch(() => null).then((d) => {
      if (!d) return;
      if (d.freeBytes < w.reserve) end(`the drive fell below the ${sizeText(w.reserve)} kept spare while it unpacked`);
      else if (startFree !== null && startFree - d.freeBytes > w.maxBytes) end(`more than ${sizeText(w.maxBytes)} of the drive was used while it unpacked`);
    }).finally(() => { reading = false; });
  }, w.pollMs ?? DISK_POLL_MS);
  let r: CommandResult;
  try { r = await w.run(w.tar, ['-x', '-f', w.archive, '-C', w.dir], w.ms + EXIT_GRACE_MS, ctl.signal); }
  finally { clearTimeout(limit); clearInterval(poll); w.job.signal.removeEventListener('abort', onStop); }
  if (r.timedOut) {
    w.onUnconfirmed();
    throw new Error(`Unpacking ${name} was asked to end and its exit could not be confirmed, so the unpack folder ${w.dir} is left as it is: delete it yourself once tar has ended (the next Install also deletes it).`);
  }
  if (why) throw new Error(`Unpacking ${name} was stopped: ${why}. tar has ended, and the unpack folder is removed.`);
  w.job.stopped();
  if (!r.ok) throw new Error(`tar could not unpack ${name}: ${tarWords(r)}`);
}

const keyOf = (p: string) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };

/** Every entry under the unpacked folder, by lstat: no link or reparse point, no second hard link, nothing resolving
 * outside, at most maxEntries entries and maxBytes. Files come back relative to the folder. `what` names the install in
 * the refusals ("an engine install"). */
export async function walkPlain(root: string, o: { maxEntries: number; maxBytes: number; job: UnpackJob; what: string }): Promise<{ files: string[]; bytes: number }> {
  const realRoot = fs.realpathSync.native(root), files: string[] = [];
  let bytes = 0, entries = 0;
  const queue = [root];
  while (queue.length) {
    o.job.stopped();
    const dir = queue.shift()!;
    for (const name of await fs.promises.readdir(dir)) {
      const full = path.join(dir, name), rel = path.relative(root, full);
      entries += 1;
      if (entries > o.maxEntries) throw new Error(`What was unpacked has more than ${o.maxEntries.toLocaleString('en-US')} entries.`);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) throw new Error(`${rel} is a link or a reparse point; ${o.what} holds plain files only.`);
      const real = fs.realpathSync.native(full);
      if (!isInside(realRoot, real) || keyOf(real) === keyOf(realRoot)) throw new Error(`${rel} resolves outside the folder it was unpacked into.`);
      if (st.isDirectory()) { queue.push(full); continue; }
      if (!st.isFile()) throw new Error(`${rel} is neither a file nor a folder.`);
      if (st.nlink > 1) throw new Error(`${rel} is a hard link to another file; ${o.what} holds plain files only.`);
      bytes += st.size;
      if (bytes > o.maxBytes) throw new Error(`What was unpacked is larger than ${sizeText(o.maxBytes)}.`);
      files.push(rel);
    }
  }
  return { files, bytes };
}
