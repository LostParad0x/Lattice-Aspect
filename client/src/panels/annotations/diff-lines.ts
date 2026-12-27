import type { IntegrationFileDiff } from '@shared/teams';
import type { DiffAnnotationRecord, DiffAnnotationSide, LinkedFindingInfo, LinkedWaiverInfo } from './types';

/**
 * Pure dual-column (base, after) diff line mapping and annotation anchoring helpers.
 * Never mutates anything; used by Changes Inspector (IntegrationPanel), Diff Review, and Editor.
 */

export interface DualDiffLine {
  kind: 'add' | 'del' | 'ctx' | 'more';
  text: string;
  baseLine: number | null;
  afterLine: number | null;
  /** Which side an annotation on this row binds to ('base' for removed lines, 'after' for added/context lines). */
  side: DiffAnnotationSide | null;
  /** Exact 1-based line number for `side`. */
  anchorLine: number | null;
}

export interface UnifiedDiffHunk {
  id: string;
  header: string;
  lines: DualDiffLine[];
}

export interface ParsedUnifiedFile {
  meta: string[];
  hunks: UnifiedDiffHunk[];
  adds: number;
  dels: number;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Parse an IntegrationFileDiff hunk into dual-column (baseLine, afterLine) rows. */
export function parseIntegrationHunk(hunk: IntegrationFileDiff['hunks'][number], context = 2): DualDiffLine[] {
  const m = HUNK_HEADER_RE.exec(hunk.header);
  let baseNum = m ? Number(m[1]) : NaN;
  let afterNum = m ? Number(m[2]) : NaN;
  const out: DualDiffLine[] = [];

  const shownBefore = hunk.before.slice(-context);
  const hiddenBefore = hunk.before.length - shownBefore.length;
  if (hiddenBefore > 0) {
    out.push({
      kind: 'more',
      text: `${hiddenBefore} unchanged line${hiddenBefore === 1 ? '' : 's'}`,
      baseLine: null,
      afterLine: null,
      side: null,
      anchorLine: null,
    });
  }
  shownBefore.forEach((text, idx) => {
    const back = shownBefore.length - idx;
    const b = Number.isFinite(baseNum) && baseNum - back >= 1 ? baseNum - back : null;
    const a = Number.isFinite(afterNum) && afterNum - back >= 1 ? afterNum - back : null;
    out.push({ kind: 'ctx', text, baseLine: b, afterLine: a, side: a !== null ? 'after' : b !== null ? 'base' : null, anchorLine: a ?? b });
  });

  for (const line of hunk.lines) {
    if (line.t === '-') {
      const b = Number.isFinite(baseNum) ? baseNum++ : null;
      out.push({ kind: 'del', text: line.s, baseLine: b, afterLine: null, side: b !== null ? 'base' : null, anchorLine: b });
    } else if (line.t === '+') {
      const a = Number.isFinite(afterNum) ? afterNum++ : null;
      out.push({ kind: 'add', text: line.s, baseLine: null, afterLine: a, side: a !== null ? 'after' : null, anchorLine: a });
    } else {
      const b = Number.isFinite(baseNum) ? baseNum++ : null;
      const a = Number.isFinite(afterNum) ? afterNum++ : null;
      out.push({ kind: 'ctx', text: line.s, baseLine: b, afterLine: a, side: a !== null ? 'after' : b !== null ? 'base' : null, anchorLine: a ?? b });
    }
  }

  const shownAfter = hunk.after.slice(0, context);
  for (const text of shownAfter) {
    const b = Number.isFinite(baseNum) ? baseNum++ : null;
    const a = Number.isFinite(afterNum) ? afterNum++ : null;
    out.push({ kind: 'ctx', text, baseLine: b, afterLine: a, side: a !== null ? 'after' : b !== null ? 'base' : null, anchorLine: a ?? b });
  }
  if (hunk.after.length > shownAfter.length) {
    const rem = hunk.after.length - shownAfter.length;
    out.push({
      kind: 'more',
      text: `${rem} unchanged line${rem === 1 ? '' : 's'}`,
      baseLine: null,
      afterLine: null,
      side: null,
      anchorLine: null,
    });
  }

  return out;
}

/** Parse a unified diff file's lines (from git diff) into structured hunks with dual-column line numbers. */
export function parseUnifiedDiffFile(rawLines: readonly string[]): ParsedUnifiedFile {
  const meta: string[] = [];
  const hunks: UnifiedDiffHunk[] = [];
  let current: UnifiedDiffHunk | null = null;
  let baseNum = 0;
  let afterNum = 0;
  let adds = 0;
  let dels = 0;

  for (const raw of rawLines) {
    const hunkMatch = HUNK_HEADER_RE.exec(raw);
    if (hunkMatch) {
      baseNum = Number(hunkMatch[1]);
      afterNum = Number(hunkMatch[2]);
      current = { id: `hunk-${hunks.length + 1}`, header: raw, lines: [] };
      hunks.push(current);
      continue;
    }
    if (!current) {
      if (raw.length > 0) meta.push(raw);
      continue;
    }
    if (raw.startsWith('\\ No newline at end of file')) {
      current.lines.push({ kind: 'more', text: raw, baseLine: null, afterLine: null, side: null, anchorLine: null });
      continue;
    }
    if (raw.startsWith('+')) {
      const a = afterNum++;
      adds++;
      current.lines.push({ kind: 'add', text: raw.slice(1), baseLine: null, afterLine: a, side: 'after', anchorLine: a });
    } else if (raw.startsWith('-')) {
      const b = baseNum++;
      dels++;
      current.lines.push({ kind: 'del', text: raw.slice(1), baseLine: b, afterLine: null, side: 'base', anchorLine: b });
    } else if (raw.startsWith(' ')) {
      const b = baseNum++;
      const a = afterNum++;
      current.lines.push({ kind: 'ctx', text: raw.slice(1), baseLine: b, afterLine: a, side: 'after', anchorLine: a });
    } else if (raw.length === 0) {
      // Trailing blank line at end of unified diff text: skip rather than emitting phantom context.
      continue;
    } else {
      const b = baseNum++;
      const a = afterNum++;
      current.lines.push({ kind: 'ctx', text: raw, baseLine: b, afterLine: a, side: 'after', anchorLine: a });
    }
  }

  return { meta, hunks, adds, dels };
}

/** Extract exact anchored line content from parsed dual-column diff lines for `lineAnchorContent`. */
export function extractAnchorContent(lines: readonly DualDiffLine[], side: DiffAnnotationSide, startLine: number, endLine: number): string | undefined {
  const matched: string[] = [];
  for (const row of lines) {
    const lineNum = side === 'base' ? row.baseLine : row.afterLine;
    if (lineNum !== null && lineNum >= startLine && lineNum <= endLine) {
      matched.push(row.text);
    }
  }
  return matched.length ? matched.join('\n') : undefined;
}

/** Extract exact anchored line content from full document text (1-based inclusive range). */
export function extractDocumentLineContent(docText: string, startLine: number, endLine: number): string | undefined {
  if (!docText && startLine > 1) return undefined;
  const split = docText.split(/\r?\n/);
  const from = Math.max(1, startLine);
  const to = Math.min(split.length, Math.max(from, endLine));
  if (from > split.length) return undefined;
  return split.slice(from - 1, to).join('\n');
}

/** Annotations covering a given (side, lineNumber). */
export function annotationsCoveringLine(annotations: readonly DiffAnnotationRecord[], side: DiffAnnotationSide, lineNum: number): DiffAnnotationRecord[] {
  return annotations.filter((a) => a.side === side && lineNum >= a.startLine && lineNum <= a.endLine);
}

/** Annotations whose gutter badge renders on this (side, lineNumber) — anchored at endLine (or startLine). */
export function annotationsAnchoredAtLine(annotations: readonly DiffAnnotationRecord[], side: DiffAnnotationSide, lineNum: number, anchorAt: 'start' | 'end' = 'end'): DiffAnnotationRecord[] {
  return annotations.filter((a) => a.side === side && (anchorAt === 'start' ? a.startLine === lineNum : a.endLine === lineNum));
}

export type LineBadgeTone = 'blocking' | 'outdated' | 'open' | 'routed' | 'resolved';

export function isUnwaivedBlocking(
  ann: DiffAnnotationRecord,
  findingsById?: ReadonlyMap<string, LinkedFindingInfo>,
  waiversByFindingId?: ReadonlyMap<string, LinkedWaiverInfo>,
): boolean {
  if (!ann.findingId) return false;
  const f = findingsById?.get(ann.findingId);
  if (!f || f.severity !== 'blocking_defect') return false;
  if (f.status === 'waived' || f.status === 'fixed') return false;
  if (waiversByFindingId?.has(ann.findingId)) return false;
  return ann.status === 'open' || ann.status === 'outdated_moved';
}

export function badgeToneForAnnotations(
  list: readonly DiffAnnotationRecord[],
  findingsById?: ReadonlyMap<string, LinkedFindingInfo>,
  waiversByFindingId?: ReadonlyMap<string, LinkedWaiverInfo>,
): LineBadgeTone {
  if (list.some((a) => isUnwaivedBlocking(a, findingsById, waiversByFindingId))) return 'blocking';
  if (list.some((a) => a.status === 'outdated_moved')) return 'outdated';
  if (list.some((a) => a.status === 'open')) return 'open';
  if (list.some((a) => a.status === 'routed_issue' || a.status === 'routed_agent')) return 'routed';
  return 'resolved';
}

export function badgeLabelForAnnotations(list: readonly DiffAnnotationRecord[], tone: LineBadgeTone): string {
  if (!list.length) return '';
  if (list.length === 1) {
    const only = list[0]!;
    if (tone === 'blocking') return '1 blocking';
    if (tone === 'outdated') return '1 outdated';
    if (only.provenance) return '1 re-anchored';
    if (only.status === 'routed_issue') return only.routedTarget ? `Issue ${only.routedTarget}` : '1 filed';
    if (only.status === 'resolved') return '1 resolved';
    return '1 open';
  }
  const suffix = tone === 'blocking' ? 'blocking' : tone === 'outdated' ? 'outdated' : tone === 'resolved' ? 'resolved' : 'notes';
  return `${list.length} ${suffix}`;
}

/** Format a 40-char commit SHA cleanly while preserving concrete refs. Never fabricates a symbolic HEAD fallback. */
export function shortRef(ref: string | undefined): string {
  if (!ref) return '—';
  const trimmed = ref.trim();
  if (!trimmed) return '—';
  if (/^[0-9a-f]{12,64}$/i.test(trimmed)) return trimmed.slice(0, 7);
  return trimmed;
}

const SYMBOLIC_GIT_REF_RE = /^(?:HEAD(?:[~^].*)?|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD)$/i;
const IMMUTABLE_HEX_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/** Returns true only when `ref` is a full canonical immutable hex commit OID (40-char SHA-1 or 64-char SHA-256), rejecting abbreviated SHAs, HEAD, and mutable branch names. */
export function isExactImmutableRevisionRef(ref: string | undefined): boolean {
  if (!ref) return false;
  const trimmed = ref.trim();
  if (!trimmed || SYMBOLIC_GIT_REF_RE.test(trimmed)) return false;
  return IMMUTABLE_HEX_SHA_RE.test(trimmed);
}

/** Returns true if a ref is missing, a mutable symbolic git pointer (HEAD/FETCH_HEAD/...), or a mutable branch name rather than an immutable hex SHA. */
export function isSymbolicOrMissingRef(ref: string | undefined): boolean {
  return !isExactImmutableRevisionRef(ref);
}

/** Canonicalizes filesystem-like repository keys identically across Changes, Diff Review, and Editor. */
export function normalizeRepositoryKeyClient(key: string | undefined): string {
  if (!key) return '';
  let normalized = key.trim().replace(/\\/g, '/');
  if (!normalized) return '';
  if (normalized.length > 1 && !/^[a-z]:\/$/i.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  if (/^[a-z]:\//i.test(normalized)) {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

export interface LiveAnchorTarget {
  repositoryKey?: string;
  filePath?: string;
  baseRef?: string;
  afterSnapshotSha?: string;
  /** Optional exact immutable commit/revision ref for the after side. */
  afterRevisionRef?: string;
  /** Optional canonical worktree identifier scoping after-side live anchors. */
  worktreeId?: string;
  /** Optional side restriction (e.g. Editor only anchors 'after' notes as live gutter markers). */
  side?: DiffAnnotationSide;
}

/**
 * Strict BB-7 revision, worktree, & snapshot identity matcher for live gutter badges and CodeMirror markers.
 * Outdated notes, non-immutable / branch-name / symbolic refs, other repositories, other files,
 * other worktrees, other base revisions, and legacy snapshotless notes on a dirty diff NEVER match
 * as live anchors (they remain accessible in the separated "Other revisions / Outdated" section).
 */
export function matchesLiveAnchorTarget(ann: DiffAnnotationRecord, target: LiveAnchorTarget): boolean {
  if (ann.status === 'outdated_moved') return false;
  if (!isExactImmutableRevisionRef(ann.revisionRef)) return false;

  if (target.repositoryKey) {
    const annRepo = normalizeRepositoryKeyClient(ann.repositoryKey);
    const targetRepo = normalizeRepositoryKeyClient(target.repositoryKey);
    if (!annRepo || annRepo !== targetRepo) return false;
  }

  if (target.filePath) {
    if (normalizeAnnotationPath(ann.filePath) !== normalizeAnnotationPath(target.filePath)) return false;
  }

  if (target.side && ann.side !== target.side) return false;

  const annRev = ann.revisionRef.trim().toLowerCase();

  if (ann.side === 'base') {
    if (!isExactImmutableRevisionRef(target.baseRef)) return false;
    return annRev === target.baseRef!.trim().toLowerCase();
  }

  // side === 'after'
  // Strict canonical worktree identity: when either side specifies worktreeId, both MUST match identically.
  const annWt = ann.worktreeId?.trim() || undefined;
  const targetWt = target.worktreeId?.trim() || undefined;
  if (annWt !== undefined || targetWt !== undefined) {
    if (annWt !== targetWt) return false;
  }

  // Require exact immutable baseRef/afterRevisionRef match so after-side notes from another base commit
  // with identical file bytes never falsely match as live anchors.
  const expectedAfterRev = isExactImmutableRevisionRef(target.afterRevisionRef)
    ? target.afterRevisionRef!.trim().toLowerCase()
    : isExactImmutableRevisionRef(target.baseRef)
      ? target.baseRef!.trim().toLowerCase()
      : undefined;
  if (!expectedAfterRev || annRev !== expectedAfterRev) return false;

  if (ann.snapshotSha) {
    if (!target.afterSnapshotSha) return false;
    return ann.snapshotSha.toLowerCase() === target.afterSnapshotSha.toLowerCase();
  }

  // Legacy snapshotless after-side annotation (!ann.snapshotSha):
  // Whenever target.afterSnapshotSha is present (dirty or snapshot-identified diff), NEVER fall back to baseRef.
  if (target.afterSnapshotSha) return false;

  return true;
}

/** Splits file annotations into strictly matching live anchors vs historical / other-revision / outdated notes. */
export function partitionAnnotationsForTarget(
  annotations: readonly DiffAnnotationRecord[],
  target: LiveAnchorTarget,
): { live: DiffAnnotationRecord[]; otherRevisions: DiffAnnotationRecord[] } {
  const live: DiffAnnotationRecord[] = [];
  const otherRevisions: DiffAnnotationRecord[] = [];
  for (const ann of annotations) {
    if (matchesLiveAnchorTarget(ann, target)) {
      live.push(ann);
    } else {
      otherRevisions.push(ann);
    }
  }
  return { live, otherRevisions };
}

/** Format a line range cleanly ("L42" or "L42–45"). */
export function formatLineRange(startLine: number, endLine: number): string {
  return endLine > startLine ? `L${startLine}–${endLine}` : `L${startLine}`;
}

/** Normalize a file path for cross-surface matching (POSIX slashes, no leading "./"). */
export function normalizeAnnotationPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}
