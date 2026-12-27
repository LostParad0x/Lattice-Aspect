import { createHash } from 'node:crypto';
import {
  EXPORT_SECTIONS, LATTICE_EXPORT_FORMAT, LATTICE_EXPORT_VERSION, exportFileSchema,
  type ExportFile, type ExportSection,
} from '../../../shared/collab/lifecycle.js';
import { PERSON_ID_RE } from '../../../shared/collab/ids.js';
import { canonicalJson, parseBoundedJson } from '../core/bytes.js';
import { publicKeyOfDevice, publicKeyOfPerson } from '../core/identity.js';

/**
 * The portable export of a shared project (Shared projects package 7B; BRIEF.md 14), and the checks an import makes.
 *
 * An export is one JSON file (format `lattice-project-export`, version 1, documented in docs/collab/progress/7B.md) holding
 * what the exporting person may see and nothing else: the members, the room's conversations, messages, tasks and
 * decisions as this device holds them (already projected for this person), the documents of the scopes they hold with
 * their text, the artifacts as names and content hashes, and the history as a list of who did what to which target and
 * when (never the payloads). Its manifest states its scope (the person's role and the scopes they held), how far it
 * reaches (the host's log head, or a member's place in its copy), what it leaves out, and each section's count and
 * SHA-256. It is not encrypted: it is the copy the person chose to take out. Identity keys, recovery secrets, device keys
 * and provider sign-ins are never in it.
 *
 * An import reads the file as data and executes nothing: no script, no command, no file written from a path in it. It
 * checks the format and version, every field against the strict schema (bounded size and nesting before parsing), each
 * section's hash, each document's text against its hash, every path as a safe relative name, and the identity lineage
 * (every person and device id is a real public key, the exporter is among the members, the project is the one named).
 * What passes is kept as an inert record, and its checks are historical: they show the file is the export it claims to
 * be, not that anything in it was proved again on this device.
 */

export class ImportError extends Error {
  readonly code: 'not-an-export' | 'unsupported' | 'bad-hash' | 'bad-path' | 'bad-lineage' | 'too-large';
  constructor(code: ImportError['code'], message: string) { super(message); this.code = code; }
}

export const sectionHash = (items: readonly unknown[]): string => createHash('sha256').update(canonicalJson(items)).digest('hex');
export const textHash = (text: string): string => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

/** Control characters, and the format characters that make a name read other than it is (zero-width, direction marks). */
const hidden = (c: number): boolean => c <= 0x1f || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff;

/** Windows' reserved device names, refused as any path part (`con.txt` included). */
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Whether a document path is a plain relative name inside the project: forward slashes only, no empty, `.` or `..` part,
 * no drive or root, no control or format character, no part that Windows reserves or ends with a dot or space, at most
 * 1024 characters and 64 parts. Nothing is ever written to it; a path that fails is refused rather than cleaned.
 */
export function safeRelativePath(p: string): boolean {
  if (typeof p !== 'string' || p.length < 1 || p.length > 1024) return false;
  for (let i = 0; i < p.length; i++) if (hidden(p.charCodeAt(i))) return false;
  if (p.includes('\\') || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes(':')) return false;
  const parts = p.split('/');
  if (parts.length > 64) return false;
  return parts.every((part) => part !== '' && part !== '.' && part !== '..' && !/[<>"|?*]/.test(part) && !/[. ]$/.test(part) && !RESERVED.test(part));
}

export interface ExportInput {
  manifest: Omit<ExportFile['manifest'], 'sections' | 'exclusions'>;
  exclusions: string[];
  members: ExportFile['members'];
  conversations: ExportFile['conversations'];
  messages: ExportFile['messages'];
  tasks: ExportFile['tasks'];
  decisions: ExportFile['decisions'];
  documents: ExportFile['documents'];
  artifacts: ExportFile['artifacts'];
  history: ExportFile['history'];
}

/** The export file of what the caller collected, with each section's count and hash in the manifest; checked against the schema. */
export function buildExportFile(input: ExportInput): ExportFile {
  const sections = Object.fromEntries(EXPORT_SECTIONS.map((s) => [s, { count: input[s].length, sha256: sectionHash(input[s]) }])) as ExportFile['manifest']['sections'];
  const file: ExportFile = {
    format: LATTICE_EXPORT_FORMAT, v: LATTICE_EXPORT_VERSION,
    manifest: { ...input.manifest, exclusions: input.exclusions.slice(0, 32), sections },
    members: input.members, conversations: input.conversations, messages: input.messages, tasks: input.tasks, decisions: input.decisions,
    documents: input.documents, artifacts: input.artifacts, history: input.history,
  };
  return exportFileSchema.parse(file);
}

/** Reads and checks an export file. Nothing is run and nothing is written; the caller keeps what passes as a record. */
export function checkImport(bytes: Uint8Array, expect: { projectId: string }, maxBytes: number): { file: ExportFile; checks: string[] } {
  if (bytes.byteLength > maxBytes) throw new ImportError('too-large', 'The file is larger than an import may be.');
  const parsed = parseBoundedJson(bytes, maxBytes, 24);
  if (!parsed.ok) throw new ImportError('not-an-export', 'The file is not JSON this version reads.');
  const raw = parsed.value as { format?: unknown; v?: unknown };
  if (!raw || typeof raw !== 'object' || raw.format !== LATTICE_EXPORT_FORMAT) throw new ImportError('not-an-export', 'This is not a project export from Lattice Aspect.');
  if (raw.v !== LATTICE_EXPORT_VERSION) throw new ImportError('unsupported', `This export was made by a newer version (format ${String(raw.v)}).`);
  const checked = exportFileSchema.safeParse(raw);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    throw new ImportError('not-an-export', `The export does not have the documented shape${issue ? ` (${issue.path.slice(0, 4).join('.')})` : ''}.`);
  }
  const file = checked.data;
  const checks: string[] = ['format lattice-project-export version 1, every field in its bounds'];
  for (const s of EXPORT_SECTIONS as readonly ExportSection[]) {
    const declared = file.manifest.sections[s];
    if (declared.count !== file[s].length || declared.sha256 !== sectionHash(file[s])) throw new ImportError('bad-hash', `The ${s} section does not match the hash its manifest names.`);
  }
  checks.push('each section matches its count and SHA-256');
  for (const d of file.documents) {
    if (!safeRelativePath(d.path)) throw new ImportError('bad-path', 'A document names a path outside the project or one this device could not hold safely; nothing was imported.');
    if (d.text !== null && (d.textHash === null || textHash(d.text) !== d.textHash)) throw new ImportError('bad-hash', 'A document\'s text does not match its hash.');
  }
  checks.push('every document path is a plain relative name, every text matches its hash');
  // lineage: ids are public keys, not names; the exporter is a member; it is the project the person said it is
  if (file.manifest.projectId !== expect.projectId) throw new ImportError('bad-lineage', 'This export is of another shared project.');
  const people = new Set(file.members.map((m) => m.personId));
  const realPerson = (p: string) => PERSON_ID_RE.test(p) && publicKeyOfPerson(p) !== null;
  if (!file.members.every((m) => realPerson(m.personId))) throw new ImportError('bad-lineage', 'A member in the export is not a real person id.');
  if (!realPerson(file.manifest.exportedBy.personId) || !people.has(file.manifest.exportedBy.personId) || publicKeyOfDevice(file.manifest.exportedBy.deviceId) === null) throw new ImportError('bad-lineage', 'The export\'s maker is not one of its members, or not a real identity.');
  const role = file.members.find((m) => m.personId === file.manifest.exportedBy.personId)?.role ?? null;
  if (file.manifest.scope.role !== null && file.manifest.scope.role !== role) throw new ImportError('bad-lineage', 'The export\'s stated role is not its maker\'s role among its members.');
  // every actor in the history is one of the project's people (members keep those who left or were removed)
  for (const h of file.history) {
    if (!realPerson(h.actor.personId) || publicKeyOfDevice(h.actor.deviceId) === null || !people.has(h.actor.personId)) throw new ImportError('bad-lineage', 'The history names someone who is not one of the project\'s people, or not a real identity.');
  }
  checks.push('every person and device id is a public key; the exporter and every actor are among the members; the project is the one named');
  checks.push('nothing in the file was run, unpacked or written to a path it names');
  return { file, checks };
}
