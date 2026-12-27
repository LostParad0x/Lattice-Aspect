import { z } from 'zod/v3';
import { EVIDENCE_LIMITS, ISSUE_LIMITS, type IssueStatus } from './issues.js';

/**
 * The Agentic OS issue bundle and its result file (2026-11-19; docs/issues/notes/F.md, assignment section 10). Our own
 * versioned format: it claims no compatibility with any other tool's task or resolution files.
 *
 * The bundle (export) is one zip file, stored without compression, written by server/issues/zip.ts. Its entries are
 * named only by this code, from fixed names, issue keys and evidence ids (every name matches ZIP_NAME_RE: no drive, no
 * leading slash, no "..", no backslash), so nothing in it can point outside the folder it is unpacked into:
 *
 *   <bundleId>/README.md             what the bundle is and how to return results (instructions)
 *   <bundleId>/BRIEF.md              the task brief: each selected issue, its acceptance criteria and evidence
 *   <bundleId>/bundle.json           the manifest: format, version, bundle id, project, issues (stable ids, keys, revisions)
 *   <bundleId>/result.schema.json    the result file's JSON Schema (documentation; the validator enforces the rules)
 *   <bundleId>/result.example.json   an example result (its resultId starts with "example", which an import refuses)
 *   <bundleId>/validate-result.mjs   a validator with no dependency but Node: `node validate-result.mjs result.json`
 *   <bundleId>/evidence/<KEY>/<evidenceId>.<ext>   only the evidence the owner selected
 *
 * Why a zip: one file the owner saves where he likes and hands over, which every agent's machine can unpack with tools it
 * already has (tar -xf, Expand-Archive, unzip), holding the validator as a real file to run. Stored, not compressed, so the
 * writer is small and exact (no dependency), and the import never reads an archive at all: a result comes back as one JSON
 * file, so no extraction runs on anything returned.
 *
 * Limits (BUNDLE_LIMITS): at most 50 issues and 60 pieces of evidence per bundle, 25 MB per evidence file, 64 MB per bundle;
 * a result file at most 2 MB with at most 100 results, each with at most 5 text attachments of 20 000 characters.
 *
 * A result can report a fix, or say it was not fixed, cannot be reproduced or needs information. It can never say an issue
 * is verified, built, included, installed, running or closed: those come only from Agentic OS's own records, and a field
 * that claims one makes the result invalid (FORBIDDEN_RESULT_CLAIMS). An imported fix is stored as an imported report.
 */

export const BUNDLE_FORMAT = 'agentic-os.issue-bundle' as const;
export const BUNDLE_VERSION = 1;
export const RESULT_FORMAT = 'agentic-os.issue-results' as const;
export const RESULT_VERSION = 1;
export const SUPPORTED_RESULT_VERSIONS: readonly number[] = [1];

export const BUNDLE_LIMITS = {
  issues: 50, evidence: 60,
  evidenceFileBytes: EVIDENCE_LIMITS.fileBytes,
  bundleBytes: 64 * 1024 * 1024,
  instructions: 4000,
  resultBytes: 2 * 1024 * 1024,
  results: 100, attachments: 5, attachmentChars: EVIDENCE_LIMITS.excerptChars, attachmentName: 120, evidenceRefs: 20,
  /** Export records kept (the newest), and import ledger lines kept (a pending one is never dropped). */
  exportsKept: 200, importsKept: 5000,
} as const;

/** Every name a bundle's zip holds: plain segments of letters, digits, dots, dashes and underscores, each starting with a letter or digit. */
export const ZIP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,5}$/;

export const RESULT_OUTCOMES = ['fixed', 'not-fixed', 'cannot-reproduce', 'needs-info'] as const;
export type ResultOutcome = (typeof RESULT_OUTCOMES)[number];
export const OUTCOME_LABEL: Record<ResultOutcome, string> = { fixed: 'Fixed (a fix report)', 'not-fixed': 'Not fixed', 'cannot-reproduce': 'Cannot reproduce', 'needs-info': 'Needs information' };

/** Fields a result may not carry: each would claim a fact only Agentic OS's own records establish. */
export const FORBIDDEN_RESULT_CLAIMS = ['verified', 'verification', 'verifications', 'installed', 'install', 'installation', 'running', 'runningOn', 'included', 'includedIn', 'inBuild', 'build', 'builds', 'buildId', 'status', 'state', 'closed', 'resolution', 'observed', 'provenance', 'released', 'deployed'] as const;

const DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;
/** Why a file path a result names is refused (undefined: a plain relative path inside the project). */
export function relativePathProblem(p: string): string | undefined {
  if (!p || p.length > 400) return 'a file path is empty or longer than 400 characters';
  if (/\p{Cc}/u.test(p)) return `"${p.slice(0, 60)}" has a control character`;
  if (p.includes('\\')) return `"${p.slice(0, 60)}" uses a backslash; use / between folders`;
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.startsWith('~')) return `"${p.slice(0, 60)}" is not relative to the project`;
  if (p.split('/').some((s) => s === '..' || s === '.')) return `"${p.slice(0, 60)}" climbs out of its folder`;
  if (p.split('/').some((s) => DEVICE.test(s))) return `"${p.slice(0, 60)}" names a device`;
  return undefined;
}
/** Why an attachment's name is refused (undefined: a plain file name, no folders). */
export function attachmentNameProblem(n: string): string | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,119}$/.test(n)) return `"${n.slice(0, 60)}" is not a plain file name (letters, digits, spaces, . _ ( ) -; no folders)`;
  if (n.includes('..')) return `"${n.slice(0, 60)}" has ".."`;
  if (DEVICE.test(n)) return `"${n.slice(0, 60)}" names a device`;
  return undefined;
}

const safeId = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/, 'not an id');
const hex = (min: number, max: number) => z.string().regex(new RegExp(`^[a-f0-9]{${min},${max}}$`), 'not a hexadecimal commit');
const text = (max: number) => z.string().max(max, `longer than ${max} characters`);
const needed = (max: number) => text(max).refine((s) => s.trim().length > 0, 'empty');

export const resultChangeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('commit'), sha: hex(7, 64), summary: text(300).optional() }).strict(),
  z.object({ kind: z.literal('file'), path: z.string().superRefine((p, ctx) => { const why = relativePathProblem(p); if (why) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `unsafe path: ${why}` }); }), summary: text(300).optional() }).strict(),
  z.object({ kind: z.literal('manual'), text: needed(1000) }).strict(),
]);

export const resultItemSchema = z.object({
  resultId: z.string().regex(/^[A-Za-z0-9:_.-]{1,80}$/, 'a resultId is 1 to 80 letters, digits or :_.-'),
  issueId: safeId,
  key: z.string().regex(/^[A-Z][A-Z0-9]{1,7}-\d{1,7}$/, 'not an issue key').optional(),
  baseRevision: z.number().int().min(1),
  outcome: z.enum(RESULT_OUTCOMES),
  summary: needed(ISSUE_LIMITS.summary),
  cause: text(ISSUE_LIMITS.technical).optional(),
  changes: z.array(resultChangeSchema).max(ISSUE_LIMITS.changes).default([]),
  source: z.object({ commit: hex(7, 64).optional(), dirty: z.boolean().optional(), fingerprint: z.string().regex(/^[A-Za-z0-9:_-]{8,160}$/, 'not a fingerprint').optional() }).strict().optional(),
  checks: z.array(z.object({ command: needed(ISSUE_LIMITS.command), result: needed(ISSUE_LIMITS.result), passed: z.boolean() }).strict()).max(ISSUE_LIMITS.checks).default([]),
  limitations: text(ISSUE_LIMITS.text).optional(),
  proposedVerification: text(ISSUE_LIMITS.text).optional(),
  releaseNote: text(ISSUE_LIMITS.releaseNote).optional(),
  technical: text(ISSUE_LIMITS.technical).optional(),
  evidenceRefs: z.array(safeId).max(BUNDLE_LIMITS.evidenceRefs).default([]),
  attachments: z.array(z.object({
    name: z.string().superRefine((n, ctx) => { const why = attachmentNameProblem(n); if (why) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `unsafe name: ${why}` }); }),
    kind: z.enum(['test-output', 'log-excerpt', 'message-excerpt']),
    text: needed(BUNDLE_LIMITS.attachmentChars),
  }).strict()).max(BUNDLE_LIMITS.attachments).default([]),
}).strict();
export type ResultItem = z.infer<typeof resultItemSchema>;

export interface ResultHead { format: typeof RESULT_FORMAT; version: number; bundleId: string; projectId: string; author: { label: string; id?: string } }
export interface ParsedResult { index: number; resultId?: string; issueId?: string; result?: ResultItem; problems: string[] }
export interface ParsedResultFile { head?: ResultHead; results: ParsedResult[]; problems: string[] }

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const HEAD_KEYS = ['format', 'version', 'bundleId', 'projectId', 'author', 'results'];

/**
 * Reads a result file strictly: the file's own problems stop it (not JSON, too large, another format, an unsupported
 * version, a missing bundle or project id); each result is then read on its own, so a batch that is partly invalid still
 * gives its valid results, with every invalid one listed with its reasons.
 */
export function parseResultFile(raw: string): ParsedResultFile {
  const bytes = new TextEncoder().encode(raw).length;
  if (bytes > BUNDLE_LIMITS.resultBytes) return { results: [], problems: [`The result file is ${bytes} bytes; at most ${BUNDLE_LIMITS.resultBytes} are read.`] };
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return { results: [], problems: ['The result file is not JSON.'] }; }
  if (!isObject(data)) return { results: [], problems: ['The result file is not a JSON object.'] };
  if (data.format !== RESULT_FORMAT) return { results: [], problems: [`This is not a Lattice Aspect result file (its "format" is not "${RESULT_FORMAT}").`] };
  if (typeof data.version !== 'number' || !SUPPORTED_RESULT_VERSIONS.includes(data.version)) return { results: [], problems: [`Unsupported result schema version ${JSON.stringify(data.version)}; this Lattice Aspect reads version ${SUPPORTED_RESULT_VERSIONS.join(', ')}. Nothing was read.`] };
  const problems: string[] = [];
  for (const k of Object.keys(data)) if (!HEAD_KEYS.includes(k)) problems.push(`The file has a field "${k.slice(0, 40)}" this version does not read.`);
  if (typeof data.bundleId !== 'string' || !/^bnd_[A-Za-z0-9_-]{6,80}$/.test(data.bundleId)) problems.push('The file does not name the bundle it answers ("bundleId").');
  if (typeof data.projectId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(data.projectId)) problems.push('The file does not name its project ("projectId").');
  const author = data.author;
  if (!isObject(author) || typeof author.label !== 'string' || !author.label.trim() || author.label.length > 120 || (author.id !== undefined && (typeof author.id !== 'string' || author.id.length > 120)) || Object.keys(author).some((k) => k !== 'label' && k !== 'id')) problems.push('The file does not say who wrote it ("author": { "label" }, at most 120 characters).');
  if (!Array.isArray(data.results)) problems.push('The file has no "results" list.');
  else if (data.results.length > BUNDLE_LIMITS.results) problems.push(`The file has ${data.results.length} results; at most ${BUNDLE_LIMITS.results} are read.`);
  else if (!data.results.length) problems.push('The file has no results.');
  if (problems.length) return { results: [], problems };
  const head: ResultHead = { format: RESULT_FORMAT, version: data.version, bundleId: data.bundleId as string, projectId: data.projectId as string, author: { label: (author as { label: string }).label.trim(), ...((author as { id?: string }).id ? { id: (author as { id: string }).id } : {}) } };
  const seen = new Map<string, number>();
  const results = (data.results as unknown[]).map((raw, index): ParsedResult => {
    const out: ParsedResult = { index, problems: [] };
    if (!isObject(raw)) { out.problems.push('This result is not an object.'); return out; }
    if (typeof raw.resultId === 'string') out.resultId = raw.resultId.slice(0, 80);
    if (typeof raw.issueId === 'string') out.issueId = raw.issueId.slice(0, 160);
    const claims = Object.keys(raw).filter((k) => (FORBIDDEN_RESULT_CLAIMS as readonly string[]).includes(k));
    if (claims.length) out.problems.push(`A result cannot claim ${claims.map((c) => `"${c}"`).join(', ')}: verification, build inclusion, installation, running state and status come only from Lattice Aspect's own records.`);
    const parsed = resultItemSchema.safeParse(raw);
    if (!parsed.success) for (const i of parsed.error.issues.slice(0, 12)) { if (i.code === 'unrecognized_keys' && claims.length && i.keys.every((k) => claims.includes(k))) continue; out.problems.push(`${i.path.join('.') || 'result'}: ${i.message}`); }
    else out.result = parsed.data;
    if (out.resultId && /^example/i.test(out.resultId)) out.problems.push('This is the example result from the bundle; write a result of your own with its own resultId.');
    if (out.resultId) { const first = seen.get(out.resultId); if (first !== undefined) out.problems.push(`The resultId "${out.resultId}" is used twice in this file (results ${first + 1} and ${index + 1}).`); else seen.set(out.resultId, index); }
    if (out.problems.length) delete out.result;
    return out;
  });
  return { head, results, problems: [] };
}

// ---------------------------------------------------------------- export selection and the manifest

export const bundleSelectionSchema = z.object({
  issues: z.array(z.object({ issueId: safeId, evidenceIds: z.array(safeId).max(BUNDLE_LIMITS.evidence).default([]) }).strict()).min(1, 'Select at least one issue.').max(BUNDLE_LIMITS.issues, `Select at most ${BUNDLE_LIMITS.issues} issues.`),
  /** Words for the agent, from the owner (shown in the brief). */
  instructions: z.string().max(BUNDLE_LIMITS.instructions).optional(),
}).strict();
export type BundleSelection = z.infer<typeof bundleSelectionSchema>;

export interface BundleManifestIssue {
  issueId: string; key: string; revision: number; title: string; type: string; priority: string; status: IssueStatus;
  description: string; expected?: string; actual?: string; repro?: string; acceptance: string[]; releaseNote?: string;
  currentAttempt?: { id: string; number: number; state: string };
  evidence: Array<{ evidenceId: string; kind: string; name: string; file?: string; bytes?: number; sha256?: string; type?: string; available: boolean; note?: string }>;
}
export interface BundleManifest {
  format: typeof BUNDLE_FORMAT; version: number; bundleId: string; exportedAt: string;
  project: { id: string; name: string; prefix: string };
  result: { format: typeof RESULT_FORMAT; version: number; schema: 'result.schema.json'; example: 'result.example.json'; validator: 'validate-result.mjs' };
  limits: { resultBytes: number; results: number; attachments: number; attachmentChars: number; evidenceRefs: number };
  instructions?: string;
  issues: BundleManifestIssue[];
}

/** What an export would hold, before anything is written: shown in the export dialog. */
export interface BundleSizeSummary {
  issues: number; evidence: number; evidenceBytes: number; estimatedBytes: number;
  limits: { issues: number; evidence: number; evidenceFileBytes: number; bundleBytes: number };
  rows: Array<{ issueId: string; key: string; title: string; revision: number; evidence: Array<{ evidenceId: string; name: string; kind: string; bytes: number; available: boolean; selected: boolean }> }>;
  problems: string[];
}

// ---------------------------------------------------------------- import preview and outcome

export type ImportRowStatus = 'ready' | 'stale' | 'applied' | 'blocked' | 'invalid';
export interface ImportPreviewRow {
  index: number; resultId?: string; issueId?: string; key?: string; title?: string; outcome?: ResultOutcome; summary?: string;
  status: ImportRowStatus;
  /** Why it cannot be applied (invalid or blocked). */
  problems: string[];
  /** What to know that does not stop it (evidence removed since the export, several results for one issue). */
  warnings: string[];
  /** Each change applying it would make, in plain words. */
  changes: string[];
  baseRevision?: number; currentRevision?: number;
  /** The revision an apply checks against (the bundle's, or the latest when reconciled). */
  against?: number; reconciled?: boolean;
  /** What changed on the issue since the export (a stale result). */
  changedSince?: string[];
  /** Other results in this file for the same issue (at most one is applied per issue in one apply). */
  sameIssue?: string[];
  /** An earlier apply of this result was interrupted: applying finishes the same effect. */
  resume?: boolean;
}
export interface ImportPreview {
  bundleId: string; projectId: string; projectName: string;
  /** Who submits the import (the principal) and who the file says wrote it (claimed): kept apart. */
  principal: { id: string; label: string }; author: { label: string; id?: string };
  provenance: string;
  rows: ImportPreviewRow[];
  /** Issues of the bundle no result mentions: left untouched. */
  untouched: Array<{ issueId: string; key: string }>;
  counts: Record<ImportRowStatus, number>;
}
export const importDecisionSchema = z.object({ resultId: z.string().max(80), accept: z.boolean(), against: z.number().int().min(1).optional() }).strict();
export const importPreviewSchema = z.object({ text: z.string().max(BUNDLE_LIMITS.resultBytes + 1024), reconcile: z.array(z.string().max(80)).max(BUNDLE_LIMITS.results).default([]) }).strict();
export const importApplySchema = z.object({ text: z.string().max(BUNDLE_LIMITS.resultBytes + 1024), decisions: z.array(importDecisionSchema).max(BUNDLE_LIMITS.results) }).strict();
export interface ImportOutcome {
  applied: Array<{ resultId: string; issueId: string; key: string; revision: number; resumed?: boolean }>;
  skipped: Array<{ resultId?: string; key?: string; reason: string }>;
  failed: Array<{ resultId: string; key?: string; reason: string }>;
  untouched: Array<{ issueId: string; key: string }>;
}
