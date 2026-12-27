import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ResolvedBinary } from '../../providers/common.js';
import { coded } from '../../lib/http.js';
import { localManagedPath } from './path-policy.js';

export type RuntimePin = (() => void) & { readonly identity: string; verify(): Promise<void> };
function identity(file: string) {
  const real = localManagedPath(file, false, 0, undefined, true);
  if (!real) throw coded('The selected runtime executable is missing, inaccessible or has an unsupported link target. Select an installed direct executable and retry.', 'UNAVAILABLE');
  const stat = fs.statSync(real, { bigint: true }), link = fs.lstatSync(file, { bigint: true });
  // no size limit (second review of 2026-11-11): a runtime grows with its releases (Claude Code 243.8 MB to 346.5 MB in about
  // six weeks, Codex 0.167.0 369 MB), and its updates keep working; it is hashed as a stream, a megabyte at a time
  if (!stat.isFile()) throw coded('The selected runtime file has an unsupported identity.', 'UNAVAILABLE');
  // Windows OpenCode creates and drops hard links for its private service. This comparison is only
  // usable after a full SHA-256 match. All digest cache keys and synchronous gates still include ctime.
  const executable = link.isFile() && link.dev === stat.dev && link.ino === stat.ino && stat.ino !== 0n
    ? [real, stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.birthtimeNs, link.mode, link.mtimeNs, link.birthtimeNs].join(':') : undefined;
  return { real, executable, fileStamp: fileStamp(stat), stamp: [real, fileStamp(stat), link.dev, link.ino, link.mtimeNs, link.ctimeNs].join(':') };
}
function fileStamp(stat: fs.BigIntStats) { return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':'); }
/** Hashes already taken, by the file's whole identity (its real path, device, inode, size, and nanosecond write, change and
 * birth times, and its link's): a binary is read once per identity, not on every turn (about 700 MB a Claude turn before),
 * and again only when one of those changes. Bounded; the oldest goes first. */
const HASHED = new Map<string, string>(), HASHED_MAX = 64;
/** Hashes in progress, by the same identity: a turn that asks while one is being taken (the start's warm-up, or another
 * turn of the same runtime) joins it instead of reading the file a second time (package G, 2026-11-13). */
const HASHING = new Map<string, Promise<string>>();
async function fingerprint(file: string) {
  const before = identity(file), known = HASHED.get(before.stamp);
  if (known) return { ...before, hash: known };
  let hashing = HASHING.get(before.stamp);
  if (!hashing) {
    hashing = digest(file, before);
    HASHING.set(before.stamp, hashing);
    const taken = hashing;
    void taken.catch(() => undefined).finally(() => { if (HASHING.get(before.stamp) === taken) HASHING.delete(before.stamp); });
  }
  return { ...before, hash: await hashing };
}
/** Reads and hashes one file whose identity was just taken, and keeps the digest by that identity. */
async function digest(file: string, before: ReturnType<typeof identity>): Promise<string> {
  const hash = createHash('sha256'), handle = await fs.promises.open(before.real, 'r');
  try {
    const opened = await handle.stat({ bigint: true }), buffer = Buffer.alloc(1024 * 1024); let offset = 0;
    if (fileStamp(opened) !== before.fileStamp) throw coded('Runtime file was replaced before inspection.', 'STALE');
    while (offset < Number(opened.size)) { const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, Number(opened.size) - offset), offset); if (!bytesRead) throw coded('Runtime file changed during inspection.', 'STALE'); hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead; }
    if (fileStamp(await handle.stat({ bigint: true })) !== before.fileStamp || identity(file).stamp !== before.stamp) throw coded('Runtime file changed during inspection.', 'STALE');
    const value = hash.digest('hex');
    HASHED.set(before.stamp, value); if (HASHED.size > HASHED_MAX) HASHED.delete(HASHED.keys().next().value!);
    return value;
  } finally { await handle.close(); }
}

/** Async content checks before preflight and input (the content hashed once per file identity, then the identity compared);
 * the synchronous launch gate checks file IDs, nanosecond change/write times and resolved links, never a TTL. Arbitrary
 * tools are not binary-pinned. */
export async function pinRuntimeBinary(binary: ResolvedBinary, expectedSha256?: string, provider?: 'opencode'): Promise<RuntimePin> {
  if (binary.needsShell || binary.unavailableReason || !path.isAbsolute(binary.path)) throw coded(binary.unavailableReason ?? 'Managed execution requires a direct executable or recognized unwrapped npm entry.', 'UNSUPPORTED');
  const files = [...new Set([binary.path, ...(binary.prefixArgs ?? []).filter(p => path.isAbsolute(p)), ...(binary.identityFiles ?? [])])];
  const expected = await Promise.all(files.map(fingerprint));
  if (expectedSha256 && expected[0]?.hash !== expectedSha256) throw coded('The runtime does not match the explicitly approved executable hash.', 'STALE');
  const changed = () => coded('Selected runtime identity changed between preflight and launch. No input was submitted; inspect that exact executable.', 'STALE');
  const assert = (() => { files.forEach((file, i) => { if (identity(file).stamp !== expected[i]!.stamp) throw changed(); }); }) as RuntimePin;
  const openCode = provider === 'opencode' && process.platform === 'win32' && !binary.prefixArgs?.length && path.extname(binary.path).toLowerCase() === '.exe';
  // The npm resolver retains both the selected path through a directory junction and the canonical path.
  // Only entries with the same canonical path AND full executable identity are the selected program.
  const selected = expected.map(value => openCode && !!value.executable && value.executable === expected[0]!.executable);
  const proof = (value: typeof expected[number], i: number) => selected[i] ? value.executable : value.stamp;
  Object.defineProperty(assert, 'identity', { value: JSON.stringify(expected.map((value, i) => [proof(value, i), value.hash])) });
  assert.verify = async () => {
    const current = await Promise.all(files.map(fingerprint));
    current.forEach((value, i) => {
      const prior = expected[i]!;
      if (value.hash !== prior.hash || proof(value, i) !== proof(prior, i)) throw changed();
    });
    // Refresh the stamps together after all checks, including each path and every companion.
    selected.forEach((same, i) => { if (same) expected[i] = current[i]!; });
    assert();
  };
  return assert;
}
