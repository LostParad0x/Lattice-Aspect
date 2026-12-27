import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { PATH_REFUSAL_LABEL, type PathRefusal } from '../../../shared/collab/bridge.js';
import { renameWithRetry } from '../../lib/durable-write.js';
import { checkProjectPath, detectCaseInsensitive, ensureFolders, resolveInRoot, verifyWritten, type ResolveContext } from '../bridge/paths.js';
import { nodeFs } from '../bridge/ports.js';

/**
 * Artifacts at the execution boundary (package 3C; BRIEF 8.3): reading a file from this device's folder for a shared
 * project, and installing a verified version at its place there. It runs in the service (server/collab/work/routes.ts),
 * as the disk bridge does (ARCHITECTURE.md decision 14): the engine runs on Node's type stripping and loads nothing of the
 * service, and it only ever receives a file this checked. The folder is this device's own, chosen by its service
 * from its own records; the path is the artifact's canonical project-relative path, checked as text with the disk
 * bridge's rules (traversal, absolute and drive paths, reserved and invalid names, short names, Git internals and
 * credential-like files) and then walked component by component on disk (links and junctions must stay inside the
 * folder, no other spelling of a name may exist, the end must be a file). A remote absolute path is never used: nothing
 * here takes a path from a peer except the canonical relative one the log carries.
 *
 * Installing copies the store's verified bytes to a temporary file beside the destination, hashing them as they are
 * written; only a copy whose length and SHA-256 are the version's is renamed into place, after the path is walked again,
 * and the written file's real path is checked to be inside the folder afterwards. A file already there that is none of
 * the artifact's versions is someone's local work: it is not replaced unless the person says so.
 */

export class BoundaryRefusal extends Error {
  readonly code: 'path' | 'changed' | 'local-changes' | 'corrupt' | 'disk-space' | 'not-found';
  constructor(code: BoundaryRefusal['code'], message: string) { super(message); this.code = code; }
}

const refused = (reason: PathRefusal, detail?: string | null) => new BoundaryRefusal('path', `${PATH_REFUSAL_LABEL[reason] ?? 'That path is not used here.'}${detail ? ` (${detail})` : ''}`);

async function context(root: string): Promise<ResolveContext> {
  let rootReal: string;
  try {
    rootReal = await fs.promises.realpath(root);
    if (!(await fs.promises.stat(rootReal)).isDirectory()) throw new Error('not a folder');
  } catch { throw new BoundaryRefusal('not-found', 'This shared project\'s folder on this PC is not there.'); }
  return { fsp: nodeFs, rootReal, caseInsensitive: await detectCaseInsensitive(nodeFs, rootReal), excluded: [] };
}

/** The file at a project-relative path in the folder: checked as text, then walked on disk; it must exist and be a file. */
export async function resolveSource(root: string, rel: string): Promise<{ abs: string; size: number }> {
  const checked = checkProjectPath(rel);
  if (!checked.ok) throw refused(checked.reason);
  const ctx = await context(root);
  const r = await resolveInRoot(ctx, checked.segments);
  if (!r.ok) throw refused(r.reason, r.detail);
  if (!r.exists) throw new BoundaryRefusal('not-found', 'There is no file at that path in this project\'s folder.');
  const st = await fs.promises.stat(r.real);
  return { abs: r.real, size: st.size };
}

async function hashOf(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const piece of fs.createReadStream(file)) h.update(piece as Buffer);
  return h.digest('hex');
}

/** Free bytes on the disk holding `dir`, or null where the platform does not say. */
function freeBytes(dir: string): number | null {
  try { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

export interface InstallInput {
  root: string;
  rel: string;
  /** The store's verified file for the version. */
  source: string;
  hash: string;
  length: number;
  /** Every version's hash of this artifact: a file at the path with one of these is not local work. */
  known: ReadonlySet<string>;
  replace: boolean;
  /** Free space kept on the disk after the copy (256 MiB, as the store keeps). */
  keepFree?: number;
}

export async function installAt(o: InstallInput): Promise<{ path: string; replaced: boolean }> {
  const checked = checkProjectPath(o.rel);
  if (!checked.ok) throw refused(checked.reason);
  const ctx = await context(o.root);
  const first = await resolveInRoot(ctx, checked.segments);
  if (!first.ok) throw refused(first.reason, first.detail);
  let replaced = false;
  if (first.exists) {
    const there = await hashOf(first.real);
    if (there === o.hash) return { path: checked.path, replaced: false };
    if (!o.known.has(there) && !o.replace) throw new BoundaryRefusal('local-changes', 'The file at that path has changes that are in none of this artifact\'s versions. Nothing was replaced; replace it only if that work is not needed.');
    replaced = true;
  }
  const dir = path.dirname(first.abs);
  const made = await ensureFolders(ctx, dir);
  if (made && !made.ok) throw refused(made.reason, made.detail);
  const free = freeBytes(dir);
  if (free !== null && free < o.length + (o.keepFree ?? 256 * 1024 ** 2)) throw new BoundaryRefusal('disk-space', 'There is not enough free space on that disk for this file.');
  const temp = path.join(dir, `.${path.basename(first.abs).slice(0, 80)}.lattice-${randomBytes(8).toString('hex')}.part`);
  try {
    const h = createHash('sha256');
    let written = 0;
    const out = await fs.promises.open(temp, 'wx');
    try {
      for await (const piece of fs.createReadStream(o.source)) {
        const b = piece as Buffer;
        written += b.length;
        if (written > o.length) break;
        h.update(b);
        await out.write(b);
      }
      await out.sync();
    } finally { await out.close(); }
    // the bytes written are the bytes checked: a store file that changed under the copy is never installed
    if (written !== o.length || h.digest('hex') !== o.hash) throw new BoundaryRefusal('corrupt', 'The stored bytes did not match the version while they were copied; nothing was installed.');
    // walked again just before the rename: a folder swapped for a link meanwhile is refused
    const again = await resolveInRoot(ctx, checked.segments);
    if (!again.ok) throw refused(again.reason, again.detail);
    if (again.exists && !first.exists) throw new BoundaryRefusal('changed', 'A file appeared at that path while this was being installed; nothing was replaced.');
    renameWithRetry(temp, again.abs);
    if (!(await verifyWritten(ctx, again.abs))) {
      try { fs.rmSync(again.abs, { force: true }); } catch { /* left for the person to see */ }
      throw refused('escapes-root');
    }
    return { path: checked.path, replaced };
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch { /* the next install's name differs */ }
  }
}
