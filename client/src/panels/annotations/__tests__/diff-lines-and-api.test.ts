import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  activateAnnotationProvenance,
  createDiffAnnotation,
  finalizeReviewVerdict,
  listDiffAnnotations,
  reanchorDiffAnnotation,
  reconcileDiffAnnotations,
  recordSwarmDecision,
  reopenDiffAnnotation,
  resolveDiffAnnotation,
  routeAnnotationToIssue,
  updateFindingStatus,
} from '../../../api';
import {
  annotationsAnchoredAtLine,
  annotationsCoveringLine,
  badgeLabelForAnnotations,
  badgeToneForAnnotations,
  extractAnchorContent,
  extractDocumentLineContent,
  formatLineRange,
  isExactImmutableRevisionRef,
  isSymbolicOrMissingRef,
  isUnwaivedBlocking,
  matchesLiveAnchorTarget,
  parseIntegrationHunk,
  parseUnifiedDiffFile,
  partitionAnnotationsForTarget,
  shortRef,
} from '../diff-lines';
import {
  attemptReanchorWithProvenanceGate,
  confirmProvenanceAndCompleteReanchor,
  isProvenanceActivationRequiredError,
  sanitizeReanchorInput,
} from '../useAnnotations';
import type { DiffAnnotationRecord, LinkedFindingInfo, LinkedWaiverInfo } from '../types';

const FULL_SHA_1 = 'f64f4241234567890abcdef0123456789abcdef0';
const FULL_SHA_2 = 'def5678901234567890abcdef0123456789abcde';

const makeAnn = (overrides: Partial<DiffAnnotationRecord> = {}): DiffAnnotationRecord => ({
  id: 'ann_1',
  projectId: 'proj_1',
  repositoryKey: 'repo:main',
  revisionRef: FULL_SHA_1,
  filePath: 'server/orchestration/worktree-pool-coordinator.ts',
  side: 'after',
  startLine: 12,
  endLine: 14,
  body: 'Filter by repositoryKey before matching HEAD.',
  authorKind: 'human',
  authorId: 'owner',
  status: 'open',
  createdAt: '2026-12-07T12:00:00Z',
  updatedAt: '2026-12-07T12:00:00Z',
  ...overrides,
});

describe('dual-column diff line mapping & annotation anchoring', () => {
  it('maps IntegrationFileDiff hunks to exact (base, after) line numbers', () => {
    const rows = parseIntegrationHunk({
      id: 'h1',
      header: '@@ -10,3 +10,4 @@',
      before: ['line 7', 'line 8', 'line 9'],
      lines: [
        { t: ' ', s: 'const a = 1;' },
        { t: '-', s: 'const oldVal = true;' },
        { t: '+', s: 'const newVal = true;' },
        { t: '+', s: 'const extra = 2;' },
        { t: ' ', s: 'return a;' },
      ],
      after: ['// tail 1', '// tail 2', '// tail 3'],
    });

    expect(rows[0]).toMatchObject({ kind: 'more', text: '1 unchanged line' });
    expect(rows[1]).toMatchObject({ kind: 'ctx', baseLine: 8, afterLine: 8, side: 'after', anchorLine: 8 });
    expect(rows[2]).toMatchObject({ kind: 'ctx', baseLine: 9, afterLine: 9, side: 'after', anchorLine: 9 });
    expect(rows[3]).toMatchObject({ kind: 'ctx', baseLine: 10, afterLine: 10, side: 'after', anchorLine: 10 });
    expect(rows[4]).toMatchObject({ kind: 'del', baseLine: 11, afterLine: null, side: 'base', anchorLine: 11 });
    expect(rows[5]).toMatchObject({ kind: 'add', baseLine: null, afterLine: 11, side: 'after', anchorLine: 11 });
    expect(rows[6]).toMatchObject({ kind: 'add', baseLine: null, afterLine: 12, side: 'after', anchorLine: 12 });
    expect(rows[7]).toMatchObject({ kind: 'ctx', baseLine: 12, afterLine: 13, side: 'after', anchorLine: 13 });
    expect(rows[8]).toMatchObject({ kind: 'ctx', baseLine: 13, afterLine: 14, side: 'after', anchorLine: 14 });
    expect(rows[9]).toMatchObject({ kind: 'ctx', baseLine: 14, afterLine: 15, side: 'after', anchorLine: 15 });
    expect(rows[10]).toMatchObject({ kind: 'more', text: '1 unchanged line' });

    expect(extractAnchorContent(rows, 'base', 11, 11)).toBe('const oldVal = true;');
    expect(extractAnchorContent(rows, 'after', 11, 12)).toBe('const newVal = true;\nconst extra = 2;');
  });

  it('parses unified git diff into dual-column hunks with add/del counts', () => {
    const parsed = parseUnifiedDiffFile([
      'diff --git a/src/a.ts b/src/a.ts',
      'index 111..222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -4,3 +4,3 @@',
      ' const keep = 1;',
      '-const oldLine = 2;',
      '+const newLine = 3;',
      ' export { keep };',
    ]);
    expect(parsed.meta).toHaveLength(4);
    expect(parsed.adds).toBe(1);
    expect(parsed.dels).toBe(1);
    expect(parsed.hunks).toHaveLength(1);
    const lines = parsed.hunks[0]!.lines;
    expect(lines.map((l) => [l.kind, l.baseLine, l.afterLine, l.side])).toEqual([
      ['ctx', 4, 4, 'after'],
      ['del', 5, null, 'base'],
      ['add', null, 5, 'after'],
      ['ctx', 6, 6, 'after'],
    ]);
  });

  it('extracts document lines and computes badge tones and blocking governance truthfully', () => {
    expect(extractDocumentLineContent('a\nb\nc\nd', 2, 3)).toBe('b\nc');
    expect(shortRef('f64f4241234567890abcdef')).toBe('f64f424');
    expect(shortRef('HEAD')).toBe('HEAD');
    expect(formatLineRange(5, 5)).toBe('L5');
    expect(formatLineRange(5, 9)).toBe('L5–9');

    const blockingAnn = makeAnn({ id: 'ann_b', findingId: 'find_1', startLine: 10, endLine: 12 });
    const outdatedAnn = makeAnn({ id: 'ann_o', status: 'outdated_moved', startLine: 12, endLine: 12 });
    const findingMap = new Map<string, LinkedFindingInfo>([
      [
        'find_1',
        {
          id: 'find_1',
          reviewId: 'rev_1',
          severity: 'blocking_defect',
          criterionRef: 'G6',
          summary: 'Missing repo filter',
          evidence: 'Line 10',
          status: 'open',
        },
      ],
    ]);

    expect(annotationsCoveringLine([blockingAnn, outdatedAnn], 'after', 11)).toHaveLength(1);
    expect(annotationsAnchoredAtLine([blockingAnn, outdatedAnn], 'after', 12, 'end')).toHaveLength(2);
    expect(isUnwaivedBlocking(blockingAnn, findingMap)).toBe(true);
    expect(badgeToneForAnnotations([blockingAnn, outdatedAnn], findingMap)).toBe('blocking');
    expect(badgeLabelForAnnotations([blockingAnn, outdatedAnn], 'blocking')).toBe('2 blocking');

    const waiverMap = new Map<string, LinkedWaiverInfo>([
      [
        'find_1',
        {
          decisionId: 'dec_1',
          decisionText: 'Explicit owner waiver',
          revisionRef: 'f64f424',
          authority: 'human_owner',
          createdAt: '2026-12-07T12:05:00Z',
        },
      ],
    ]);
    expect(isUnwaivedBlocking(blockingAnn, findingMap, waiverMap)).toBe(false);
    expect(badgeToneForAnnotations([blockingAnn, outdatedAnn], findingMap, waiverMap)).toBe('outdated');

    // BB-7 + R3-3: strict full immutable commit OID validation (rejects HEAD, mutable branch names, abbreviated SHAs, and synthetic strings)
    expect(shortRef(undefined)).toBe('—');
    expect(isSymbolicOrMissingRef(undefined)).toBe(true);
    expect(isSymbolicOrMissingRef('HEAD')).toBe(true);
    expect(isSymbolicOrMissingRef('HEAD~2')).toBe(true);
    expect(isSymbolicOrMissingRef('main')).toBe(true);
    expect(isSymbolicOrMissingRef('master')).toBe(true);
    expect(isSymbolicOrMissingRef('feature/foo')).toBe(true);
    expect(isSymbolicOrMissingRef('refs/heads/main')).toBe(true);
    expect(isExactImmutableRevisionRef('main')).toBe(false);
    expect(isExactImmutableRevisionRef('feature/foo')).toBe(false);
    expect(isExactImmutableRevisionRef('f64f424')).toBe(false);
    expect(isExactImmutableRevisionRef('f64f4241234567890')).toBe(false);
    expect(isSymbolicOrMissingRef('f64f424')).toBe(true);
    expect(isExactImmutableRevisionRef(FULL_SHA_1)).toBe(true);
    expect(isSymbolicOrMissingRef(FULL_SHA_1)).toBe(false);
    expect(isExactImmutableRevisionRef('a'.repeat(64))).toBe(true);

    const rev1 = '1111111111111111111111111111111111111111';
    const rev2 = '2222222222222222222222222222222222222222';
    const snapA = 'a'.repeat(64);
    const snapB = 'b'.repeat(64);
    const annWtA = makeAnn({ id: 'ann_wt_a', repositoryKey: 'C:\\Repo\\Demo', revisionRef: rev1, snapshotSha: snapA, worktreeId: 'wt_aaaa', side: 'after' });
    const annWtB = makeAnn({ id: 'ann_wt_b', repositoryKey: 'c:/repo/demo', revisionRef: rev1, snapshotSha: snapB, worktreeId: 'wt_bbbb', side: 'after' });
    const annWtBIdenticalBytes = makeAnn({ id: 'ann_wt_b_same_bytes', repositoryKey: 'c:/repo/demo', revisionRef: rev1, snapshotSha: snapA, worktreeId: 'wt_bbbb', side: 'after' });
    const annDifferentBaseSameBytes = makeAnn({ id: 'ann_diff_base', repositoryKey: 'c:/repo/demo', revisionRef: rev2, snapshotSha: snapA, worktreeId: 'wt_aaaa', side: 'after' });
    const annLegacySnapshotless = makeAnn({ id: 'ann_legacy_nosnap', repositoryKey: 'c:/repo/demo', revisionRef: rev1, snapshotSha: undefined, side: 'after' });
    const annBranchRef = makeAnn({ id: 'ann_branch_ref', repositoryKey: 'c:/repo/demo', revisionRef: 'main', snapshotSha: snapA, worktreeId: 'wt_aaaa', side: 'after' });
    const annBase = makeAnn({ id: 'ann_base', repositoryKey: 'c:/repo/demo', revisionRef: rev1, side: 'base' });

    const targetA = { repositoryKey: 'c:/repo/demo', filePath: annWtA.filePath, side: 'after' as const, afterSnapshotSha: snapA, baseRef: rev1, worktreeId: 'wt_aaaa' };
    expect(matchesLiveAnchorTarget(annWtA, targetA)).toBe(true);
    expect(matchesLiveAnchorTarget(annWtB, targetA)).toBe(false);
    // Identical bytes + identical baseRef in another worktree MUST NOT match as live!
    expect(matchesLiveAnchorTarget(annWtBIdenticalBytes, targetA)).toBe(false);
    // Identical bytes on a different base commit MUST NOT match as live!
    expect(matchesLiveAnchorTarget(annDifferentBaseSameBytes, targetA)).toBe(false);
    // Legacy snapshotless note on a dirty/snapshot-identified diff MUST NOT fall back to baseRef!
    expect(matchesLiveAnchorTarget(annLegacySnapshotless, { repositoryKey: 'c:/repo/demo', filePath: annWtA.filePath, side: 'after', afterSnapshotSha: snapA, baseRef: rev1 })).toBe(false);
    // Worktree-bound note MUST NOT match unscoped target (and vice versa)!
    expect(matchesLiveAnchorTarget(annWtA, { repositoryKey: 'c:/repo/demo', filePath: annWtA.filePath, side: 'after', afterSnapshotSha: snapA, baseRef: rev1 })).toBe(false);
    // Non-immutable branch ref MUST NEVER match as live!
    expect(matchesLiveAnchorTarget(annBranchRef, targetA)).toBe(false);

    const partitioned = partitionAnnotationsForTarget(
      [annWtA, annWtB, annWtBIdenticalBytes, annDifferentBaseSameBytes, annLegacySnapshotless, annBranchRef, annBase, outdatedAnn],
      {
        repositoryKey: 'c:/repo/demo',
        filePath: annWtA.filePath,
        afterSnapshotSha: snapA,
        baseRef: rev1,
        worktreeId: 'wt_aaaa',
      },
    );
    expect(partitioned.live.map((a) => a.id)).toEqual(['ann_wt_a', 'ann_base']);
    expect(partitioned.otherRevisions.map((a) => a.id)).toEqual([
      'ann_wt_b',
      'ann_wt_b_same_bytes',
      'ann_diff_base',
      'ann_legacy_nosnap',
      'ann_branch_ref',
      'ann_o',
    ]);
  });
});

describe('Stage 5 typed annotation & governance HTTP client (Section 3.3)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function mockFetchJson(payload: unknown) {
    const spy = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = spy as unknown as typeof fetch;
    return spy;
  }

  it('calls all annotation, reconciliation, routing, verdict, finding, and decision endpoints with exact paths and headers', async () => {
    const ann = makeAnn();
    const fetchSpy = mockFetchJson({ annotations: [ann], total: 1 });

    await listDiffAnnotations({ projectId: 'p1', repositoryKey: 'r1', filePath: 'a.ts', status: ['open', 'outdated_moved'], limit: 50 });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      '/api/native-hosts/swarm/annotations?projectId=p1&repositoryKey=r1&filePath=a.ts&status=open%2Coutdated_moved&limit=50',
      expect.objectContaining({ method: 'GET' }),
    );

    const createSpy = mockFetchJson({ annotation: ann });
    await createDiffAnnotation(
      {
        projectId: 'p1',
        repositoryKey: 'r1',
        revisionRef: FULL_SHA_1,
        filePath: 'a.ts',
        side: 'after',
        staged: true,
        startLine: 10,
        endLine: 12,
        body: 'Check lock',
        snapshotSha: 'a'.repeat(64),
        lineAnchorSha: 'b'.repeat(64),
        lineAnchorContent: 'const x = 1;',
      },
      'tok_owner_1',
    );
    expect(createSpy).toHaveBeenLastCalledWith(
      '/api/native-hosts/swarm/annotations',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-agentic-os-approval': 'tok_owner_1' }),
      }),
    );
    expect(JSON.parse(String((createSpy.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toMatchObject({
      side: 'after',
      staged: true,
    });

    const resolveSpy = mockFetchJson({ annotation: { ...ann, status: 'resolved' } });
    await resolveDiffAnnotation('ann_1', 'tok_owner_2');
    expect(resolveSpy).toHaveBeenLastCalledWith(
      '/api/native-hosts/swarm/annotations/ann_1/resolve',
      expect.objectContaining({ method: 'PATCH', headers: expect.objectContaining({ 'x-agentic-os-approval': 'tok_owner_2' }) }),
    );

    const reopenSpy = mockFetchJson({ annotation: ann });
    await reopenDiffAnnotation('ann_1', 'tok_owner_2');
    expect(reopenSpy).toHaveBeenLastCalledWith(
      '/api/native-hosts/swarm/annotations/ann_1/reopen',
      expect.objectContaining({ method: 'PATCH' }),
    );

    const reanchorSpy = mockFetchJson({ annotation: ann });
    await reanchorDiffAnnotation('ann_1', { revisionRef: FULL_SHA_2, startLine: 15, endLine: 17, staged: true, lineAnchorContent: 'const x = 1;' }, 'tok_owner_3');
    expect(reanchorSpy).toHaveBeenLastCalledWith(
      '/api/native-hosts/swarm/annotations/ann_1/reanchor',
      expect.objectContaining({ method: 'PATCH' }),
    );
    expect(JSON.parse(String((reanchorSpy.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toMatchObject({
      revisionRef: FULL_SHA_2,
      staged: true,
    });

    const reconcileSpy = mockFetchJson({
      result: {
        projectId: 'proj_p1',
        repositoryKey: 'r1',
        previousRevisionRef: 'a',
        nextRevisionRef: 'b',
        filePath: 'a.ts',
        evaluatedCount: 1,
        unchangedCount: 0,
        outdatedMovedCount: 0,
        reanchoredCount: 1,
        items: [],
      },
    });
    const reconcileRes = await reconcileDiffAnnotations({ projectId: 'p1', repositoryKey: 'r1', previousRevisionRef: 'a', nextRevisionRef: 'b', filePath: 'a.ts', reanchor: true }, 'tok_owner_3');
    expect(reconcileSpy).toHaveBeenLastCalledWith(
      '/api/native-hosts/swarm/annotations/reconcile',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(reconcileRes.result.evaluatedCount).toBe(1);
    expect(reconcileRes.result.reanchoredCount).toBe(1);

    const routeSpy = mockFetchJson({
      routeResult: { routed: true, targetKind: 'backlog_issue', targetRef: 'AOS-142', standIn: false },
      finding: {},
      annotation: { ...ann, status: 'routed_issue', routedTarget: 'AOS-142' },
    });
    const routeRes = await routeAnnotationToIssue('ann_1', { title: 'Track follow-up', severity: 'follow_up_task' }, 'tok_owner_3');
    expect(routeSpy).toHaveBeenLastCalledWith(
      '/api/native-hosts/swarm/annotations/ann_1/route-issue',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(routeRes.routeResult.targetRef).toBe('AOS-142');

    const verdictSpy = mockFetchJson({ review: { id: 'rev_1', verdict: 'approved' } });
    await finalizeReviewVerdict('rev_1', 'approved', 'tok_owner_4');
    expect(verdictSpy).toHaveBeenLastCalledWith(
      '/api/native-hosts/swarm/reviews/rev_1/verdict',
      expect.objectContaining({ method: 'PATCH' }),
    );

    const findingSpy = mockFetchJson({ finding: { id: 'find_1', status: 'fixed' } });
    await updateFindingStatus('find_1', { status: 'fixed' }, 'tok_owner_4');
    expect(findingSpy).toHaveBeenLastCalledWith(
      '/api/native-hosts/swarm/findings/find_1/status',
      expect.objectContaining({ method: 'PATCH' }),
    );

    const decisionSpy = mockFetchJson({ decision: { id: 'dec_1' }, updatedFindingIds: ['find_1'] });
    await recordSwarmDecision(
      {
        projectId: 'p1',
        scope: 'artifact',
        targetIds: ['find_1'],
        revisionRef: FULL_SHA_1,
        decisionText: 'Explicit owner waiver',
        waivedFindingIds: ['find_1'],
      },
      'tok_owner_5',
    );
    expect(decisionSpy).toHaveBeenLastCalledWith(
      '/api/native-hosts/swarm/decisions',
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'x-agentic-os-approval': 'tok_owner_5' }) }),
    );

    const activateSpy = mockFetchJson({ activated: true, alreadyActive: false, schemaVersion: 7 });
    const activated = await activateAnnotationProvenance('tok_owner_6');
    expect(activateSpy).toHaveBeenLastCalledWith(
      '/api/native-hosts/swarm/annotations/activate-provenance',
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'x-agentic-os-approval': 'tok_owner_6' }) }),
    );
    expect(activated).toEqual({ activated: true, alreadyActive: false, schemaVersion: 7 });
  });

  it('BB-5 provenance activation UI gate holds before first v7 upgrade, activates once on confirm, surfaces activation errors inline, and skips prompts thereafter', async () => {
    const ann = makeAnn({ id: 'ann_bb5_1', status: 'outdated_moved', worktreeId: 'wt_bb5_a' });
    const reanchorInput = {
      revisionRef: FULL_SHA_2,
      startLine: 18,
      endLine: 19,
      snapshotSha: 'c'.repeat(64),
      worktreeId: 'wt_bb5_a',
    };

    // 1. Known provenanceActive === false holds immediately without calling PATCH /reanchor.
    const untouchedReanchor = vi.fn();
    const preHeld = await attemptReanchorWithProvenanceGate(ann, reanchorInput, {
      provenanceActive: false,
      reanchorFn: untouchedReanchor,
    });
    expect(preHeld.status).toBe('activation_required');
    expect(untouchedReanchor).not.toHaveBeenCalled();

    // 2. Unknown provenanceActive triggers activation_required when server replies 409 CONFLICT.
    const conflictErr = new ApiError(
      'Re-anchoring annotations requires activating provenance storage first (one-way schema upgrade to v7).',
      409,
      'CONFLICT',
    );
    expect(isProvenanceActivationRequiredError(conflictErr)).toBe(true);
    const conflictGate = await attemptReanchorWithProvenanceGate(ann, reanchorInput, {
      provenanceActive: undefined,
      reanchorFn: async () => { throw conflictErr; },
    });
    expect(conflictGate.status).toBe('activation_required');

    // 3. Activation failure surfaces inline error and does NOT attempt re-anchor.
    const reanchorAfterFail = vi.fn();
    const failedConfirm = await confirmProvenanceAndCompleteReanchor(
      { annotation: ann, input: reanchorInput },
      {
        activateFn: async () => { throw new ApiError('Disk is read-only.', 500); },
        reanchorFn: reanchorAfterFail,
      },
    );
    expect(failedConfirm.activated).toBe(false);
    expect(failedConfirm.error).toContain('Disk is read-only.');
    expect(reanchorAfterFail).not.toHaveBeenCalled();

    // 4. Confirm activates once -> immediately completes pending re-anchor!
    const activateOk = vi.fn(async () => ({ activated: true, alreadyActive: false, schemaVersion: 7 }));
    const reanchoredRecord: DiffAnnotationRecord = {
      ...ann,
      status: 'open',
      revisionRef: reanchorInput.revisionRef,
      startLine: reanchorInput.startLine,
      endLine: reanchorInput.endLine,
      snapshotSha: reanchorInput.snapshotSha,
      provenance: {
        originRevisionRef: ann.revisionRef,
        originStartLine: ann.startLine,
        originEndLine: ann.endLine,
        reanchoredFromRef: ann.revisionRef,
        reanchoredAt: '2026-12-08T12:00:00Z',
      },
    };
    const reanchorOk = vi.fn(async () => ({ annotation: reanchoredRecord }));
    const confirmed = await confirmProvenanceAndCompleteReanchor(
      { annotation: ann, input: reanchorInput },
      { activateFn: activateOk, reanchorFn: reanchorOk },
    );
    expect(confirmed.activated).toBe(true);
    expect(confirmed.schemaVersion).toBe(7);
    expect(confirmed.annotation?.provenance?.originRevisionRef).toBe(ann.revisionRef);
    expect(activateOk).toHaveBeenCalledTimes(1);
    expect(reanchorOk).toHaveBeenCalledWith(ann.id, reanchorInput);

    // 5. Second re-anchor with provenanceActive === true succeeds immediately with ZERO prompt!
    const secondRes = await attemptReanchorWithProvenanceGate(reanchoredRecord, reanchorInput, {
      provenanceActive: true,
      reanchorFn: reanchorOk,
    });
    expect(secondRes.status).toBe('reanchored');
    expect(activateOk).toHaveBeenCalledTimes(1);

    // 6. Manual re-anchor payload sanitizer strips any stray allowV7Migration key (activation uses activate-provenance exclusively).
    const stripped = sanitizeReanchorInput({
      ...reanchorInput,
      ...({ allowV7Migration: true } as Record<string, unknown>),
    });
    expect('allowV7Migration' in (stripped as unknown as Record<string, unknown>)).toBe(false);
    expect(stripped).toEqual(reanchorInput);
  });
});
