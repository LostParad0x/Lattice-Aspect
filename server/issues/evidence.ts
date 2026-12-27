import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { writeJsonAtomic } from '../store.js';
import { coded } from '../lib/http.js';
import { isInside } from '../lib/paths.js';
import { sniffImageFile } from '../lib/image-sniff.js';
import { attachmentType } from '../attachments/store.js';
import { formatBytes } from '../../shared/attachments.js';
import { EVIDENCE_LIMITS } from '../../shared/issues.js';

/**
 * Evidence an issue owns (2026-11-19; docs/issues/notes/A1.md "Evidence"). Bytes live in a content-addressed store per
 * project, <attachments root>\issues\<projectId>\<sha256>, beside the conversation attachments but outside every
 * conversation's folder: the attachments' seven-day sweep reads only the managed and room folders, and archiving a
 * conversation touches none of this. Who holds each blob is kept in data/issues/evidence.json; a blob goes only when no
 * evidence record holds it (reference counting), so the same screenshot attached to two issues is stored once and
 * removing it from one leaves the other's.
 *
 * Copy-on-attach, chosen over a shared reference into the conversation's folder: a conversation's attachment can be
 * removed while unsent, swept after a week or archived with its conversation, and its folder is what an agent of that
 * conversation may read. Issue evidence must outlive all of that and be readable only through the issue, so its bytes are
 * copied once into the issue store and never point back. The cost is one copy of each attached file (bounded below).
 *
 * Limits are explicit and refuse, never evict: per file, per issue (count and bytes) and in total. A name is the
 * attachment code's safe name, and a blob's path is built only from the project id and a sha256, so no name reaches the
 * file system and nothing can escape the store.
 */
interface BlobEntry { bytes: number; type: string; image?: boolean; holders: string[]; at: string }
interface Index { version: 1; blobs: Record<string, BlobEntry> }
type Body = ReadableStream<Uint8Array> | Uint8Array | null | undefined;

const SHA = /^[a-f0-9]{64}$/;
const PROJECT = /^[A-Za-z0-9_-]{1,160}$/;

export class EvidenceStore {
  readonly root: string;
  private readonly indexFile: string;
  private cache?: Index;

  constructor(opts: { dataDir: string; attachmentsRoot: string }) {
    this.root = path.resolve(opts.attachmentsRoot, 'issues');
    this.indexFile = path.join(opts.dataDir, 'issues', 'evidence.json');
  }

  private index(): Index {
    if (!this.cache) {
      try { const raw = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')) as Index; this.cache = raw?.version === 1 && raw.blobs && typeof raw.blobs === 'object' ? raw : { version: 1, blobs: {} }; }
      catch { this.cache = { version: 1, blobs: {} }; }
    }
    return this.cache;
  }
  private save(index: Index) { writeJsonAtomic(this.indexFile, index); this.cache = index; }

  /** A blob's path, built only from a project id and a sha256 and checked to be inside the store. */
  pathOf(projectId: string, sha256: string): string {
    if (!PROJECT.test(projectId) || !SHA.test(sha256)) throw coded('Evidence not found.', 'NOT_FOUND');
    const file = path.join(this.root, projectId, sha256);
    if (!isInside(this.root, file)) throw coded('Evidence not found.', 'NOT_FOUND');
    return file;
  }
  totalBytes(): number { return Object.values(this.index().blobs).reduce((n, b) => n + b.bytes, 0); }
  /** Bytes the issue holds now: each blob once. */
  issueBytes(issueKey: string): number { return Object.values(this.index().blobs).filter((b) => b.holders.some((h) => h.startsWith(`${issueKey}:`))).reduce((n, b) => n + b.bytes, 0); }

  /**
   * Streams one file in, counting bytes as they arrive: past the file cap, the issue's room or the store's room the rest is
   * never read and nothing is kept. Returns the blob (an identical one already held is the same blob).
   */
  async put(projectId: string, issueKey: string, holder: string, name: string, body: Body, declared?: number): Promise<{ sha256: string; bytes: number; type: string; image?: boolean }> {
    if (!PROJECT.test(projectId)) throw coded('Not a project id.', 'BAD_REQUEST');
    if (declared !== undefined && declared > EVIDENCE_LIMITS.fileBytes) throw coded(`"${name}" is ${formatBytes(declared)}; one piece of evidence can be at most ${formatBytes(EVIDENCE_LIMITS.fileBytes)}. Nothing was kept.`, 'TOO_LARGE');
    const issueRoom = EVIDENCE_LIMITS.perIssueBytes - this.issueBytes(issueKey), totalRoom = EVIDENCE_LIMITS.totalBytes - this.totalBytes();
    if (issueRoom <= 0) throw coded(`This issue already keeps ${formatBytes(EVIDENCE_LIMITS.perIssueBytes)} of evidence. Remove some first; nothing was kept.`, 'TOO_LARGE');
    if (totalRoom <= 0) throw coded(`Issue evidence is at its limit of ${formatBytes(EVIDENCE_LIMITS.totalBytes)} on this PC. Remove evidence you no longer need first; nothing was kept.`, 'TOO_LARGE');
    const cap = Math.min(EVIDENCE_LIMITS.fileBytes, issueRoom, totalRoom);
    const incoming = path.join(this.root, '.incoming');
    fs.mkdirSync(incoming, { recursive: true });
    const temp = path.join(incoming, randomBytes(8).toString('hex'));
    const hash = createHash('sha256');
    let size = 0, kept = false;
    const tooBig = () => size > EVIDENCE_LIMITS.fileBytes
      ? coded(`"${name}" is larger than ${formatBytes(EVIDENCE_LIMITS.fileBytes)}, the most one piece of evidence can be. Nothing was kept.`, 'TOO_LARGE')
      : coded(`"${name}" does not fit in what this issue or this PC may still keep as evidence. Remove evidence you no longer need first; nothing was kept.`, 'TOO_LARGE');
    try {
      const fd = fs.openSync(temp, 'wx');
      try {
        const take = (chunk: Uint8Array) => { size += chunk.byteLength; if (size > cap) return false; hash.update(chunk); fs.writeSync(fd, chunk); return true; };
        if (body instanceof Uint8Array) { if (!take(body)) throw tooBig(); }
        else if (body) {
          const reader = body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && !take(value)) { await reader.cancel().catch(() => undefined); throw tooBig(); }
          }
        }
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      if (size === 0) throw coded(`"${name}" is empty. Nothing was kept.`, 'BAD_REQUEST');
      const sha256 = hash.digest('hex'), sniffed = sniffImageFile(temp);
      const type = sniffed ?? (/^image\/(png|jpeg|webp)$/.test(attachmentType(name)) ? 'application/octet-stream' : attachmentType(name));
      const final = this.pathOf(projectId, sha256);
      const index = this.index(), id = `${projectId}/${sha256}`, existing = index.blobs[id];
      // re-checked after the stream: another upload may have finished meanwhile
      if (!existing && this.totalBytes() + size > EVIDENCE_LIMITS.totalBytes) throw tooBig();
      fs.mkdirSync(path.dirname(final), { recursive: true });
      if (existing && fs.existsSync(final)) fs.rmSync(temp, { force: true });
      else { fs.rmSync(final, { force: true }); fs.renameSync(temp, final); }
      kept = true;
      const entry: BlobEntry = existing ? { ...existing, holders: [...new Set([...existing.holders, holder])] } : { bytes: size, type, ...(sniffed ? { image: true } : {}), holders: [holder], at: new Date().toISOString() };
      this.save({ ...index, blobs: { ...index.blobs, [id]: entry } });
      return { sha256, bytes: entry.bytes, type: entry.type, ...(entry.image ? { image: true } : {}) };
    } finally {
      if (!kept) fs.rmSync(temp, { force: true });
    }
  }

  /** Copies a file Agentic OS chose (a conversation's attachment) into the store, through the same limits. */
  async copy(projectId: string, issueKey: string, holder: string, name: string, file: string): Promise<{ sha256: string; bytes: number; type: string; image?: boolean }> {
    const stat = fs.statSync(file);
    const stream = fs.createReadStream(file);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream.on('data', (chunk) => controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk)));
        stream.on('end', () => controller.close());
        stream.on('error', (error) => controller.error(error));
      },
      cancel() { stream.destroy(); },
    });
    return this.put(projectId, issueKey, holder, name, body, stat.size);
  }

  /** Lets a holder go; the blob's bytes go when nobody holds it any more. Returns whether the bytes were removed. */
  release(projectId: string, sha256: string, holder: string): boolean {
    const index = this.index(), id = `${projectId}/${sha256}`, entry = index.blobs[id];
    if (!entry) return false;
    const holders = entry.holders.filter((h) => h !== holder);
    const blobs = { ...index.blobs };
    if (holders.length) blobs[id] = { ...entry, holders }; else delete blobs[id];
    this.save({ ...index, blobs });
    if (!holders.length) { fs.rmSync(this.pathOf(projectId, sha256), { force: true }); return true; }
    return false;
  }

  /**
   * On start: holders whose evidence record does not exist (a crash between the blob and the issue write) let go, blobs
   * nobody holds removed, uploads interrupted more than a day ago removed. Bounded by the index's size.
   */
  reconcile(holds: (holder: string) => boolean): { released: number } {
    const index = this.index();
    let released = 0;
    const blobs: Record<string, BlobEntry> = {};
    for (const [id, entry] of Object.entries(index.blobs)) {
      const holders = entry.holders.filter((h) => { try { return holds(h); } catch { return true; } });
      released += entry.holders.length - holders.length;
      if (holders.length) blobs[id] = { ...entry, holders };
      else { const [project, sha] = id.split('/'); try { fs.rmSync(this.pathOf(project!, sha!), { force: true }); } catch { /* already gone */ } }
    }
    if (released) this.save({ version: 1, blobs });
    const incoming = path.join(this.root, '.incoming');
    try { for (const f of fs.readdirSync(incoming).slice(0, 200)) { const p = path.join(incoming, f); try { if (fs.statSync(p).mtimeMs < Date.now() - 86_400_000) fs.rmSync(p, { force: true }); } catch { /* still being written */ } } } catch { /* none yet */ }
    return { released };
  }
}
