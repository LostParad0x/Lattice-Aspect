import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { writeJsonAtomic } from '../store.js';
import { defaultAttachmentsRoot as attachmentsRoot } from '../lib/user-paths.js';
import { coded } from '../lib/http.js';
import { looksLikeSecretPath } from '../lib/paths.js';
import { sniffImageFile } from '../lib/image-sniff.js';
import { ATTACHMENT_ID_RE, ATTACHMENT_KINDS, ATTACHMENT_LIMITS, formatBytes, type AttachmentInfo, type AttachmentKind, type AttachmentRecord } from '../../shared/attachments.js';

/** The default folder: beside the agent worktrees, outside every project, the app's data and its code (lib/user-paths.ts). */
export const defaultAttachmentsRoot = (env: NodeJS.ProcessEnv = process.env) => attachmentsRoot(env);
const CONVERSATION_RE = /^[a-f0-9]{32}$/;
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const INCOMING = /^\.incoming-[a-f0-9]{16}$/;
const DAY = 86_400_000;

/** Types by extension for files that are not sniffed images. A name never makes a file an image: only its bytes do. */
const TYPES: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', log: 'text/plain', csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', jsonl: 'application/jsonl', xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml', toml: 'application/toml', ini: 'text/plain',
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript', ts: 'text/x-typescript', tsx: 'text/x-typescript', jsx: 'text/javascript', py: 'text/x-python', rs: 'text/x-rust', go: 'text/x-go', java: 'text/x-java', kt: 'text/x-kotlin', c: 'text/x-c', h: 'text/x-c', cpp: 'text/x-c++', hpp: 'text/x-c++', cs: 'text/x-csharp', sh: 'text/x-shellscript', ps1: 'text/x-powershell', bat: 'text/plain', sql: 'application/sql', lua: 'text/x-lua', rb: 'text/x-ruby', php: 'text/x-php', swift: 'text/x-swift',
  pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', rtf: 'application/rtf', odt: 'application/vnd.oasis.opendocument.text',
  stl: 'model/stl', '3mf': 'model/3mf', obj: 'model/obj', gltf: 'model/gltf+json', glb: 'model/gltf-binary', step: 'model/step', stp: 'model/step', fbx: 'application/octet-stream', blend: 'application/octet-stream',
  svg: 'image/svg+xml', gif: 'image/gif', bmp: 'image/bmp', ico: 'image/x-icon', tif: 'image/tiff', tiff: 'image/tiff', heic: 'image/heic', avif: 'image/avif',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
};
const typeOf = (name: string) => TYPES[path.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';
/** The type a file's name gives it (never an image: only sniffed bytes are); issue evidence types its files the same way. */
export const attachmentType = typeOf;

/**
 * A file name as one safe path segment (2026-11-07): the last segment only, no control characters or reserved characters,
 * no Windows device name, no trailing dots or spaces, no "~1"-style short-name spelling (the managed path policy refuses
 * those), at most ATTACHMENT_LIMITS.nameChars characters with the extension kept. A name that looks like a credentials
 * file is refused, never renamed past the check.
 */
export function safeAttachmentName(raw: string): string {
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { /* the header was not percent-encoded */ }
  const last = decoded.split(/[\\/]/).pop() ?? '';
  if (looksLikeSecretPath(last) || looksLikeSecretPath(decoded)) throw coded(`"${last.slice(0, 80)}" looks like a credentials file. To protect your sign-in details, Lattice Aspect blocked the attachment.`, 'FORBIDDEN');
  let name = [...last.normalize('NFC').replace(/[\t\r\n]/g, ' ')].filter(ch => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127).join('').replace(/[<>:"|?*]/g, '_').replace(/\s+/g, ' ').replace(/~(?=\d)/g, '-').trim().replace(/[. ]+$/, '');
  if (DEVICE.test(name)) name = `_${name}`;
  if (name.length > ATTACHMENT_LIMITS.nameChars) {
    const ext = path.extname(name).slice(0, 16);
    name = `${name.slice(0, ATTACHMENT_LIMITS.nameChars - ext.length).replace(/[. ]+$/, '')}${ext}`;
  }
  if (!name || /^\.+$/.test(name)) name = 'file';
  if (looksLikeSecretPath(name)) throw coded(`"${name.slice(0, 80)}" looks like a credentials file. To protect your sign-in details, Lattice Aspect blocked the attachment.`, 'FORBIDDEN');
  return name;
}

type Body = ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array | null | undefined;
interface MetaFile { version: 1; files: AttachmentRecord[] }

/**
 * Attachments (2026-11-07; docs/INTEGRATIONS.md "Attachments"). Files live at <root>\<kind>\<conversation>\<sha256 first
 * 12>-<safe name>; their records in data/attachments/<kind>/<conversation>.json, written atomically with the previous good
 * file kept as .bak. Bounded per file, per conversation (count and bytes) and per message; identical bytes attached
 * again while unsent are the same attachment. A record is unsent until a message names it (sentIn: the managed action or
 * the room message), and a managed send that failed or was cancelled before it reached the runtime releases its
 * attachments back to the composer (released). Unsent attachments older than a week are removed on start (sweep).
 */
export class AttachmentStore {
  readonly root: string;
  readonly metaDir: string;
  /** Whether a send that claimed attachments ended without reaching its runtime (failed or cancelled): they are free again. */
  released?: (kind: AttachmentKind, conversationId: string, sentIn: string | number) => boolean;

  constructor(opts: { dataDir: string; root?: string }) {
    this.root = path.resolve(opts.root ?? defaultAttachmentsRoot());
    this.metaDir = path.join(opts.dataDir, 'attachments');
  }

  private check(kind: string, id: string): asserts kind is AttachmentKind {
    if (!ATTACHMENT_KINDS.includes(kind as AttachmentKind)) throw coded('This type of conversation doesn’t support attachments.', 'BAD_REQUEST');
    if (!CONVERSATION_RE.test(id)) throw coded('Not found.', 'NOT_FOUND');
  }
  /** The conversation's folder: what an agent that received its attachments may read. */
  folder(kind: AttachmentKind, id: string): string { this.check(kind, id); return path.join(this.root, kind, id); }
  private metaFile(kind: AttachmentKind, id: string) { return path.join(this.metaDir, kind, `${id}.json`); }

  private read(kind: AttachmentKind, id: string): AttachmentRecord[] {
    const file = this.metaFile(kind, id);
    const parse = (f: string): AttachmentRecord[] | undefined => {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8')) as MetaFile;
      if (raw?.version !== 1 || !Array.isArray(raw.files)) throw new Error('not an attachments record');
      return raw.files.filter(r => ATTACHMENT_ID_RE.test(r?.id) && typeof r.file === 'string' && /^[a-f0-9]{12,16}-/.test(r.file) && !/[\\/]/.test(r.file));
    };
    if (!fs.existsSync(file)) return [];
    try { return parse(file)!; }
    catch {
      // a damaged record is kept aside under a new name, never overwritten; the last good copy is used
      try { fs.renameSync(file, `${file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`); } catch { /* left where it is */ }
      try { return fs.existsSync(`${file}.bak`) ? parse(`${file}.bak`)! : []; } catch { return []; }
    }
  }
  private write(kind: AttachmentKind, id: string, files: AttachmentRecord[]) {
    const file = this.metaFile(kind, id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) { try { fs.copyFileSync(file, `${file}.bak`); } catch { /* the backup is best effort; the write is still atomic */ } }
    writeJsonAtomic(file, { version: 1, files } satisfies MetaFile);
  }
  private free(kind: AttachmentKind, id: string, r: AttachmentRecord) {
    if (r.sentIn === undefined) return true;
    try { return !!this.released?.(kind, id, r.sentIn); } catch { return false; }
  }
  /** Bytes the conversation keeps on disk: each file once, however many records name it. */
  private bytes(files: AttachmentRecord[]) { return [...new Map(files.map(r => [r.file, r.size])).values()].reduce((a, b) => a + b, 0); }

  /** Every attachment of a conversation, newest last; a released one shows as unsent. */
  list(kind: string, id: string): AttachmentRecord[] {
    this.check(kind, id);
    return this.read(kind, id).map(r => this.free(kind, id, r) && r.sentIn !== undefined ? (({ sentIn: _s, sentAt: _a, ...rest }) => rest)(r) : r);
  }
  /** The attachments waiting in the composer (the conversation draft's attachments). */
  pending(kind: string, id: string): AttachmentInfo[] { return this.list(kind, id).filter(r => r.sentIn === undefined).map(info); }
  get(kind: string, id: string, fileId: string): AttachmentRecord {
    this.check(kind, id);
    const r = ATTACHMENT_ID_RE.test(fileId) ? this.list(kind, id).find(x => x.id === fileId) : undefined;
    if (!r) throw coded('We couldn’t find this attachment. Check the file list and try again.', 'NOT_FOUND');
    return r;
  }
  /** The file's absolute path, which is what an agent is given. */
  pathOf(kind: AttachmentKind, id: string, record: Pick<AttachmentRecord, 'file'>): string { return path.join(this.folder(kind, id), record.file); }

  /**
   * Stores one upload, counting bytes as they arrive: past the per-file cap, or past what the conversation may still
   * keep, the rest of the body is never read and nothing is kept. Identical bytes already waiting unsent come back as
   * that attachment.
   */
  async add(kind: string, id: string, rawName: string, body: Body, declared?: number): Promise<AttachmentRecord> {
    this.check(kind, id);
    const name = safeAttachmentName(rawName);
    const before = this.read(kind, id);
    if (declared !== undefined && declared > ATTACHMENT_LIMITS.fileBytes) throw coded(`"${name}" is ${formatBytes(declared)}. Choose a file no larger than ${formatBytes(ATTACHMENT_LIMITS.fileBytes)}.`, 'TOO_LARGE');
    if (before.length >= ATTACHMENT_LIMITS.files) throw coded(`This conversation has reached its limit of ${ATTACHMENT_LIMITS.files} attachments. Remove an unsent file to make room.`, 'TOO_LARGE');
    const room = ATTACHMENT_LIMITS.conversationBytes - this.bytes(before);
    const cap = Math.min(ATTACHMENT_LIMITS.fileBytes, room);
    const dir = this.folder(kind, id);
    fs.mkdirSync(dir, { recursive: true });
    const temp = path.join(dir, `.incoming-${randomBytes(8).toString('hex')}`);
    const hash = createHash('sha256');
    let size = 0, kept = false;
    try {
      const fd = fs.openSync(temp, 'wx');
      try {
        const tooBig = () => size > ATTACHMENT_LIMITS.fileBytes ? coded(`"${name}" is larger than ${formatBytes(ATTACHMENT_LIMITS.fileBytes)}, the most one file can be. Nothing was attached.`, 'TOO_LARGE') : coded(`The attachment limit for this conversation is ${formatBytes(ATTACHMENT_LIMITS.conversationBytes)}. There isn’t enough room for "${name}". Nothing was attached.`, 'TOO_LARGE');
        const take = (chunk: Uint8Array) => {
          size += chunk.byteLength;
          if (size > cap) return false;
          hash.update(chunk); fs.writeSync(fd, chunk);
          return true;
        };
        if (body instanceof Uint8Array) { if (!take(body)) throw tooBig(); }
        else if (body && typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
          const reader = (body as ReadableStream<Uint8Array>).getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            // past the cap the rest of the body is never read: the stream is cancelled and nothing is kept
            if (value && !take(value)) { await reader.cancel().catch(() => undefined); throw tooBig(); }
          }
        } else if (body) {
          for await (const chunk of body as AsyncIterable<Uint8Array>) if (!take(chunk)) throw tooBig();
        }
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      if (size === 0) throw coded(`"${name}" is empty. Nothing was attached.`, 'BAD_REQUEST');
      const digest = hash.digest('hex'), sniffed = sniffImageFile(temp);
      // re-read: another upload may have finished while this one streamed
      const files = this.read(kind, id);
      const same = files.find(r => r.hash === digest && this.free(kind, id, r));
      if (same) return (({ sentIn: _s, sentAt: _a, ...rest }) => rest)(same);
      if (files.length >= ATTACHMENT_LIMITS.files) throw coded(`This conversation has reached its limit of ${ATTACHMENT_LIMITS.files} attachments. Remove an unsent file to make room.`, 'TOO_LARGE');
      let file = `${digest.slice(0, 12)}-${name}`;
      const onDisk = files.find(r => r.file === file);
      if (onDisk && onDisk.hash !== digest) file = `${digest.slice(0, 16)}-${name}`;
      const reuse = files.some(r => r.file === file);
      if (!reuse && this.bytes(files) + size > ATTACHMENT_LIMITS.conversationBytes) throw coded(`The attachment limit for this conversation is ${formatBytes(ATTACHMENT_LIMITS.conversationBytes)}. There isn’t enough room for "${name}". Nothing was attached.`, 'TOO_LARGE');
      const final = path.join(dir, file);
      if (reuse && fs.existsSync(final)) fs.rmSync(temp, { force: true });
      else { fs.rmSync(final, { force: true }); fs.renameSync(temp, final); }
      kept = true;
      const record: AttachmentRecord = { id: `a${randomBytes(8).toString('hex')}`, name, file, size, type: sniffed ?? (/^image\/(png|jpeg|webp)$/.test(typeOf(name)) ? 'application/octet-stream' : typeOf(name)), hash: digest, addedAt: new Date().toISOString(), ...(sniffed ? { image: true } : {}) };
      this.write(kind, id, [...files, record]);
      return record;
    } finally {
      if (!kept) fs.rmSync(temp, { force: true });
    }
  }

  /** The named unsent attachments of this conversation, checked (unknown, repeated or already sent ids are refused). */
  resolve(kind: string, id: string, ids: readonly string[], sentIn?: string | number): AttachmentRecord[] {
    this.check(kind, id);
    if (ids.length > ATTACHMENT_LIMITS.perMessage) throw coded(`You can attach up to ${ATTACHMENT_LIMITS.perMessage} files per message.`, 'TOO_LARGE');
    if (new Set(ids).size !== ids.length) throw coded('You selected the same attachment twice. Remove the duplicate and try again.', 'BAD_REQUEST');
    const files = this.read(kind, id);
    return ids.map(fileId => {
      const r = ATTACHMENT_ID_RE.test(fileId) ? files.find(x => x.id === fileId) : undefined;
      if (!r) throw coded('An attachment is no longer in this conversation. Attach it again. Nothing was sent.', 'BAD_REQUEST');
      if (!this.free(kind, id, r) && r.sentIn !== sentIn) throw coded(`"${r.name}" was already sent. Attach it again to send it once more. Nothing was sent.`, 'CONFLICT');
      return r;
    });
  }
  /** The named attachments as they are, sent or not: a room delivery's files, which its message already claimed. */
  records(kind: string, id: string, ids: readonly string[]): AttachmentRecord[] {
    this.check(kind, id);
    const files = this.read(kind, id);
    return ids.map(fileId => {
      const r = ATTACHMENT_ID_RE.test(fileId) ? files.find(x => x.id === fileId) : undefined;
      if (!r) throw coded('A file attached to this message is no longer available. Attach it again and retry. Nothing was sent.', 'BAD_REQUEST');
      return r;
    });
  }
  /** Marks the named attachments as sent in a message (idempotent for the same message). */
  claim(kind: string, id: string, ids: readonly string[], sentIn: string | number): AttachmentInfo[] {
    const chosen = this.resolve(kind, id, ids, sentIn);
    if (!chosen.length) return [];
    const at = new Date().toISOString(), wanted = new Set(chosen.map(r => r.id));
    this.write(kind as AttachmentKind, id, this.read(kind as AttachmentKind, id).map(r => wanted.has(r.id) ? { ...r, sentIn, sentAt: at } : r));
    return chosen.map(info);
  }
  /** Removes an attachment that was not sent; its file goes when no other record names it. */
  remove(kind: string, id: string, fileId: string): AttachmentInfo[] {
    this.check(kind, id);
    const files = this.read(kind, id), r = ATTACHMENT_ID_RE.test(fileId) ? files.find(x => x.id === fileId) : undefined;
    if (!r) throw coded('We couldn’t find this attachment. Check the file list and try again.', 'NOT_FOUND');
    if (!this.free(kind, id, r)) throw coded(`"${r.name}" was already sent, so it stays with its message.`, 'CONFLICT');
    const rest = files.filter(x => x.id !== r.id);
    this.write(kind, id, rest);
    if (!rest.some(x => x.file === r.file)) fs.rmSync(path.join(this.folder(kind, id), r.file), { force: true });
    return this.pending(kind, id);
  }

  /**
   * On start: unsent attachments older than ATTACHMENT_LIMITS.unsentDays, and uploads interrupted more than a day ago,
   * are removed. Bounded: at most maxRecords record files read and maxRemovals attachments removed per start.
   */
  sweep(opts: { now?: number; maxRecords?: number; maxRemovals?: number } = {}): { removed: number; records: number } {
    const at = opts.now ?? Date.now(), cutoff = at - ATTACHMENT_LIMITS.unsentDays * DAY, maxRecords = opts.maxRecords ?? 2000;
    let budget = opts.maxRemovals ?? 500, removed = 0, records = 0;
    for (const kind of ATTACHMENT_KINDS) {
      let names: string[] = [];
      try { names = fs.readdirSync(path.join(this.metaDir, kind)).filter(n => /^[a-f0-9]{32}\.json$/.test(n)); } catch { continue; }
      for (const n of names) {
        if (records >= maxRecords || budget <= 0) return { removed, records };
        records++;
        const id = n.slice(0, 32);
        try {
          const files = this.read(kind, id);
          const old = files.filter(r => this.free(kind, id, r) && Date.parse(r.addedAt) < cutoff).slice(0, budget);
          if (old.length) {
            const gone = new Set(old.map(r => r.id)), rest = files.filter(r => !gone.has(r.id));
            this.write(kind, id, rest);
            for (const r of old) if (!rest.some(x => x.file === r.file)) fs.rmSync(path.join(this.folder(kind, id), r.file), { force: true });
            removed += old.length; budget -= old.length;
          }
          const dir = this.folder(kind, id);
          if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir).filter(x => INCOMING.test(x)).slice(0, 50)) { const p = path.join(dir, f); try { if (fs.statSync(p).mtimeMs < at - DAY) fs.rmSync(p, { force: true }); } catch { /* still being written */ } }
        } catch { /* that conversation is retried on the next start */ }
      }
    }
    return { removed, records };
  }
}

export const info = (r: AttachmentRecord): AttachmentInfo => ({ id: r.id, name: r.name, size: r.size, type: r.type });
