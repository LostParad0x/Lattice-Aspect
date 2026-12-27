import zlib from 'node:zlib';
import { coded } from '../lib/http.js';
import { ZIP_NAME_RE } from '../../shared/issue-bundle.js';

/**
 * A small, strict zip writer and reader for the issue bundle (2026-11-19; docs/issues/notes/F.md; shared/issue-bundle.ts
 * has the layout). Stored entries only (method 0, no compression), no zip64, no extra fields, no comments, UTF-8 names.
 *
 * Safe by construction: every entry name must match ZIP_NAME_RE (plain segments starting with a letter or digit, joined by
 * "/"; so no drive, no leading slash, no backslash and no ".."), names are unique, and the total size and entry count
 * are bounded by the caller's limits and by what a plain zip can hold. The reader, used by the tests and by anything that
 * reads a bundle back, refuses any other name, method, flag or a size that does not add up, and never touches the disk.
 */
export interface ZipEntry { name: string; data: Buffer }

const MAX_ENTRIES = 1000;
const MAX_BYTES = 0xffff_fff0;

function dos(at: Date): { time: number; date: number } {
  const y = Math.min(Math.max(at.getUTCFullYear(), 1980), 2107);
  return { time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2), date: ((y - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate() };
}
export function zipNameProblem(name: string): string | undefined {
  if (!ZIP_NAME_RE.test(name)) return `"${name.slice(0, 80)}" is not a plain relative name`;
  return undefined;
}

/** Writes the entries as one stored zip, in the order given. Refuses an unsafe or repeated name before writing anything. */
export function writeZip(entries: readonly ZipEntry[], at: Date = new Date()): Buffer {
  if (entries.length > MAX_ENTRIES) throw coded(`A bundle holds at most ${MAX_ENTRIES} files.`, 'TOO_LARGE');
  const seen = new Set<string>();
  let total = 0;
  for (const e of entries) {
    const why = zipNameProblem(e.name);
    if (why) throw coded(`Refused a bundle entry: ${why}.`, 'BAD_REQUEST');
    if (seen.has(e.name.toLowerCase())) throw coded(`Refused a bundle entry: "${e.name}" twice.`, 'BAD_REQUEST');
    seen.add(e.name.toLowerCase());
    total += e.data.length + 76 + 2 * Buffer.byteLength(e.name);
    if (total > MAX_BYTES) throw coded('The bundle would be larger than a plain zip holds.', 'TOO_LARGE');
  }
  const { time, date } = dos(at);
  const locals: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8'), crc = zlib.crc32(e.data) >>> 0, size = e.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(size, 18); local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, name, e.data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(time, 12); cd.writeUInt16LE(date, 14); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(size, 20); cd.writeUInt32LE(size, 24);
    cd.writeUInt16LE(name.length, 28); cd.writeUInt16LE(0, 30); cd.writeUInt16LE(0, 32); cd.writeUInt16LE(0, 34); cd.writeUInt16LE(0, 36); cd.writeUInt32LE(0, 38); cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + size;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...central, end]);
}

/**
 * Reads a stored zip this writer made, strictly: one end record with no comment, a central directory that adds up, each
 * local header agreeing with it, stored entries only, safe names only, each entry's CRC checked. Anything else is refused.
 */
export function readZip(buf: Buffer, limits: { maxEntries?: number; maxBytes?: number } = {}): ZipEntry[] {
  const bad = (why: string) => coded(`Not a bundle this Lattice Aspect can read: ${why}.`, 'BAD_REQUEST');
  if (buf.length > (limits.maxBytes ?? MAX_BYTES)) throw coded('The bundle is larger than allowed.', 'TOO_LARGE');
  if (buf.length < 22 || buf.readUInt32LE(buf.length - 22) !== 0x06054b50) throw bad('no end record (or it has a comment)');
  const endAt = buf.length - 22, count = buf.readUInt16LE(endAt + 10), cdSize = buf.readUInt32LE(endAt + 12), cdAt = buf.readUInt32LE(endAt + 16);
  if (buf.readUInt16LE(endAt + 4) || buf.readUInt16LE(endAt + 6) || buf.readUInt16LE(endAt + 8) !== count) throw bad('a split archive');
  if (count > (limits.maxEntries ?? MAX_ENTRIES)) throw coded('The bundle has too many files.', 'TOO_LARGE');
  if (cdAt + cdSize !== endAt) throw bad('the directory does not add up');
  const out: ZipEntry[] = [], seen = new Set<string>();
  let p = cdAt;
  for (let i = 0; i < count; i++) {
    if (p + 46 > endAt || buf.readUInt32LE(p) !== 0x02014b50) throw bad('a damaged directory');
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    if (method !== 0 || csize !== usize || (flags & ~0x0800) !== 0) throw bad('an entry that is compressed, encrypted or streamed');
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const why = zipNameProblem(name);
    if (why) throw bad(why);
    if (seen.has(name.toLowerCase())) throw bad(`"${name}" twice`);
    seen.add(name.toLowerCase());
    if (local + 30 > cdAt || buf.readUInt32LE(local) !== 0x04034b50 || buf.readUInt16LE(local + 26) !== nlen || buf.subarray(local + 30, local + 30 + nlen).toString('utf8') !== name) throw bad(`the entry "${name}" does not match its header`);
    const start = local + 30 + nlen + buf.readUInt16LE(local + 28), data = buf.subarray(start, start + usize);
    if (start + usize > cdAt || data.length !== usize) throw bad(`the entry "${name}" runs past the data`);
    if ((zlib.crc32(data) >>> 0) !== crc) throw bad(`the entry "${name}" is damaged`);
    out.push({ name, data: Buffer.from(data) });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}
