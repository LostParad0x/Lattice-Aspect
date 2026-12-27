import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ReviewFindingRouteResult,
  ReviewFindingRouteToAgentRequest,
  ReviewFindingRouteToIssueRequest,
  ReviewFindingRoutingAdapter,
} from '../../shared/native-architecture-contracts.js';
import { readLatticeSchemaMarker } from '../db/data-schema.js';
import { LatticeDb } from '../db/lattice-db.js';
import { TransactionalOutbox } from '../db/outbox.js';
import {
  createAppHumanOwnerVerifier,
  DecisionLedger,
  DecisionLedgerError,
  OrchestrationV2Facade,
  OrchestrationV2FacadeError,
  ReviewService,
} from './v2/index.js';
import { computeLineAnchorSha, RevisionReviewStore } from './revision-reviews.js';

interface ReviewFixture {
  readonly baseDir: string;
  readonly dataDir: string;
  readonly db: LatticeDb;
}

const activeFixtures: ReviewFixture[] = [];

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function seedReviewerAgent(db: LatticeDb, agentId: string, handle: string): void {
  const ts = '2026-12-03T10:00:00.000Z';
  db.transaction((raw) => {
    raw.prepare(
      `INSERT INTO agents (
        id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
        preferred_provider, status, config_version, created_at, updated_at
      ) VALUES (?, ?, ?, 210, 'Reviewer persona', '{}', 'standard', 'codex', 'active', 1, ?, ?)`,
    ).run(agentId, handle, `Agent ${handle}`, ts, ts);
  });
}

function createFixture(): ReviewFixture {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp5-reviews-'));
  const dataDir = path.join(baseDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const db = LatticeDb.open(dataDir);
  seedReviewerAgent(db, 'agent_reviewer1', 'reviewer1');
  seedReviewerAgent(db, 'agent_builder1', 'builder1');
  const fixture: ReviewFixture = { baseDir, dataDir, db };
  activeFixtures.push(fixture);
  return fixture;
}

function createStandInRoutingAdapter(opts: { readonly shouldRoute?: boolean } = {}): {
  readonly adapter: ReviewFindingRoutingAdapter;
  readonly agentRoutes: ReviewFindingRouteToAgentRequest[];
  readonly issueRoutes: ReviewFindingRouteToIssueRequest[];
} {
  const shouldRoute = opts.shouldRoute ?? true;
  const agentRoutes: ReviewFindingRouteToAgentRequest[] = [];
  const issueRoutes: ReviewFindingRouteToIssueRequest[] = [];
  const adapter: ReviewFindingRoutingAdapter = {
    async routeToAgent(request): Promise<ReviewFindingRouteResult> {
      agentRoutes.push(request);
      return {
        routed: shouldRoute,
        targetKind: 'agent_mailbox',
        targetRef: `@${request.recipientAgentId}:mail_${agentRoutes.length}`,
        standIn: true,
      };
    },
    async routeToIssue(request): Promise<ReviewFindingRouteResult> {
      issueRoutes.push(request);
      return {
        routed: shouldRoute,
        targetKind: 'backlog_issue',
        targetRef: `ISS-${100 + issueRoutes.length}`,
        standIn: true,
      };
    },
  };
  return { adapter, agentRoutes, issueRoutes };
}

afterEach(() => {
  while (activeFixtures.length) {
    const f = activeFixtures.pop()!;
    try { f.db.close(); } catch {}
    try { fs.rmSync(f.baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

describe('RevisionReviewStore (WP-5)', () => {
  it('creates, lists, and resolves revision-bound inline diff annotations across base and after sides', () => {
    const f = createFixture();
    let nowMs = Date.parse('2026-12-03T10:00:00.000Z');
    const store = new RevisionReviewStore(f.db, { now: () => new Date(nowMs) });

    const snapSha = sha256('snapshot-v1');
    const lines = [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
    ];

    const annAfter = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: '1111111111111111111111111111111111111111',
      snapshotSha: snapSha,
      filePath: 'src/math.ts',
      side: 'after',
      startLine: 1,
      endLine: 3,
      lineAnchorContent: lines,
      body: 'Add overflow note for large integers.',
      authorKind: 'human',
      authorId: 'owner',
    });

    expect(annAfter.id).toMatch(/^ann_/);
    expect(annAfter.status).toBe('open');
    expect(annAfter.side).toBe('after');
    expect(annAfter.snapshotSha).toBe(snapSha);
    expect(annAfter.lineAnchorSha).toBe(computeLineAnchorSha(lines));

    nowMs += 1_000;
    const annBase = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: '1111111111111111111111111111111111111111',
      filePath: 'src/math.ts',
      side: 'base',
      startLine: 2,
      endLine: 2,
      body: 'Old implementation missed validation.',
      authorKind: 'agent',
      authorId: 'agent_reviewer1',
    });

    const all = store.listAnnotations({ projectId: 'proj_alpha', revisionRef: '1111111111111111111111111111111111111111', filePath: 'src/math.ts' });
    expect(all.map((a) => a.id)).toEqual([annAfter.id, annBase.id]);

    const afterOnly = store.listAnnotations({ projectId: 'proj_alpha', side: 'after' });
    expect(afterOnly).toHaveLength(1);
    expect(afterOnly[0]!.id).toBe(annAfter.id);

    nowMs += 2_000;
    const resolved = store.resolveAnnotation(annAfter.id);
    expect(resolved.status).toBe('resolved');
    expect(resolved.updatedAt).toBe('2026-12-03T10:00:03.000Z');
    expect(store.listAnnotations({ projectId: 'proj_alpha', status: 'open' }).map((a) => a.id)).toEqual([annBase.id]);
  });

  it('rejects traversal, protected metadata, device names, and secret paths via unsafePath before persisting', () => {
    const f = createFixture();
    const store = new RevisionReviewStore(f.db);
    const review = store.createReview({
      projectId: 'proj_alpha',
      reviewerAgentId: 'agent_reviewer1',
      targetRef: 'commit-1',
    });

    const badPaths = [
      '../outside.ts',
      'src/../../etc/passwd',
      '/etc/passwd',
      'C:/Windows/win.ini',
      'src\\windows\\sep.ts',
      '.git/config',
      '.ssh/id_rsa',
      '.env',
      'config/.env.local',
      'data/page.key',
      'data/voice/hermes-key.json',
      'secrets/auth.json',
      'src/CON.txt',
    ];

    for (const badPath of badPaths) {
      expect(() => store.createAnnotation({
        projectId: 'proj_alpha',
        repositoryKey: 'repo-alpha',
        revisionRef: '1000000111111111111111111111111111111111',
        filePath: badPath,
        side: 'after',
        startLine: 1,
        endLine: 1,
        body: 'Should never persist.',
        authorKind: 'human',
        authorId: 'owner',
      })).toThrow(/Unsafe file path/);

      expect(() => store.createFinding({
        reviewId: review.id,
        severity: 'blocking_defect',
        criterionRef: 'security',
        summary: 'Unsafe finding path check',
        evidence: 'evidence',
        fileRange: { path: badPath, startLine: 1, endLine: 1 },
      })).toThrow(/Unsafe file path/);

      expect(() => store.reconcileRevisionShift({
        projectId: 'proj_alpha',
        repositoryKey: 'repo-alpha',
        previousRevisionRef: '1000000111111111111111111111111111111111',
        nextRevisionRef: '2000000222222222222222222222222222222222',
        filePath: badPath,
        newContent: 'line 1\n',
      })).toThrow(/Unsafe file path/);
    }

    // Also enforce startLine <= endLine and positive line numbers.
    expect(() => store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: '1000000111111111111111111111111111111111',
      filePath: 'src/ok.ts',
      side: 'after',
      startLine: 5,
      endLine: 2,
      body: 'Inverted range.',
      authorKind: 'human',
      authorId: 'owner',
    })).toThrow(/Invalid line range/);

    // Verify nothing was written to SQLite.
    expect(store.listAnnotations({ projectId: 'proj_alpha' })).toEqual([]);
    expect(store.listFindings({ reviewId: review.id })).toEqual([]);
  });

  it('detects line-shift and range modification from hunks without deleting review history', () => {
    const f = createFixture();
    const store = new RevisionReviewStore(f.db);
    const rev1 = 'a100000111111111111111111111111111111111';
    const rev2 = 'a200000222222222222222222222222222222222';
    const snap1 = sha256('service-v1');

    const annAbove = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: rev1,
      snapshotSha: snap1,
      filePath: 'src/service.ts',
      side: 'after',
      startLine: 1,
      endLine: 2,
      body: 'Header comment stays anchored.',
      authorKind: 'human',
      authorId: 'owner',
    });

    const annModified = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: rev1,
      snapshotSha: snap1,
      filePath: 'src/service.ts',
      side: 'after',
      startLine: 4,
      endLine: 6,
      body: 'Body was modified by revision 2.',
      authorKind: 'human',
      authorId: 'owner',
    });

    const annBelow = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: rev1,
      snapshotSha: snap1,
      filePath: 'src/service.ts',
      side: 'after',
      startLine: 10,
      endLine: 12,
      body: 'Footer shifted down by +3 lines.',
      authorKind: 'agent',
      authorId: 'agent_reviewer1',
    });

    const annResolved = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: rev1,
      snapshotSha: snap1,
      filePath: 'src/service.ts',
      side: 'after',
      startLine: 11,
      endLine: 11,
      body: 'Already resolved before shift.',
      authorKind: 'human',
      authorId: 'owner',
    });
    store.resolveAnnotation(annResolved.id);

    // Unified diff (-U0): replaces lines 5..6 (2 lines) with 5 lines (+3 net shift for lines >= 7).
    const unifiedDiff = [
      '@@ -5,2 +5,5 @@',
      '-old line 5',
      '-old line 6',
      '+new line 5a',
      '+new line 5b',
      '+new line 5c',
      '+new line 5d',
      '+new line 5e',
      '',
    ].join('\n');

    const result = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: rev1,
      nextRevisionRef: rev2,
      filePath: 'src/service.ts',
      previousSnapshotSha: snap1,
      unifiedDiff,
    });

    expect(result.evaluatedCount).toBe(3);
    expect(result.unchangedCount).toBe(1);
    expect(result.outdatedMovedCount).toBe(2);

    const byId = new Map(result.items.map((item) => [item.annotationId, item]));
    expect(byId.get(annAbove.id)).toMatchObject({ outcome: 'unchanged', nextStatus: 'open' });
    expect(byId.get(annModified.id)).toMatchObject({ outcome: 'range_modified', nextStatus: 'outdated_moved' });
    expect(byId.get(annBelow.id)).toMatchObject({
      outcome: 'lines_shifted',
      nextStatus: 'outdated_moved',
      suggestedStartLine: 13,
      suggestedEndLine: 15,
    });

    // Historical rows remain intact in SQLite (zero deletions) and resolved stays resolved.
    const persisted = store.listAnnotations({ projectId: 'proj_alpha', revisionRef: rev1, filePath: 'src/service.ts' });
    expect(persisted).toHaveLength(4);
    expect(store.getAnnotation(annAbove.id)!.status).toBe('open');
    expect(store.getAnnotation(annModified.id)!.status).toBe('outdated_moved');
    expect(store.getAnnotation(annBelow.id)!.status).toBe('outdated_moved');
    expect(store.getAnnotation(annBelow.id)!.startLine).toBe(10);
    expect(store.getAnnotation(annResolved.id)!.status).toBe('resolved');
  });

  it('detects unchanged anchors, shifted blocks, modified anchors, and deleted files using lineAnchorSha and content', () => {
    const f = createFixture();
    const store = new RevisionReviewStore(f.db);
    const revV1 = 'b100000111111111111111111111111111111111';
    const revV2 = 'b200000222222222222222222222222222222222';
    const revV3 = 'b300000333333333333333333333333333333333';

    const v1 = [
      'const header = true;',
      'const alpha = 1;',
      'const beta = 2;',
      'const footer = 99;',
    ];
    const snapV1 = sha256(`${v1.join('\n')}\n`);

    const annHeader = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revV1,
      snapshotSha: snapV1,
      filePath: 'src/anchor.ts',
      side: 'after',
      startLine: 1,
      endLine: 1,
      lineAnchorSha: computeLineAnchorSha(v1, 1, 1),
      body: 'Header stays put.',
      authorKind: 'human',
      authorId: 'owner',
    });
    const annChanged = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revV1,
      snapshotSha: snapV1,
      filePath: 'src/anchor.ts',
      side: 'after',
      startLine: 2,
      endLine: 2,
      lineAnchorSha: computeLineAnchorSha(v1, 2, 2),
      body: 'Alpha line gets rewritten.',
      authorKind: 'human',
      authorId: 'owner',
    });
    const annShifted = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revV1,
      snapshotSha: snapV1,
      filePath: 'src/anchor.ts',
      side: 'after',
      startLine: 4,
      endLine: 4,
      lineAnchorSha: computeLineAnchorSha(v1, 4, 4),
      body: 'Footer moves down by 2 lines.',
      authorKind: 'human',
      authorId: 'owner',
    });

    const v2Content = [
      'const header = true;',
      'const alpha = 42;',
      'const inserted1 = 10;',
      'const inserted2 = 20;',
      'const beta = 2;',
      'const footer = 99;',
      '',
    ].join('\n');

    const res = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revV1,
      nextRevisionRef: revV2,
      filePath: 'src/anchor.ts',
      previousSnapshotSha: snapV1,
      newContent: v2Content,
    });

    const byId = new Map(res.items.map((item) => [item.annotationId, item]));
    expect(byId.get(annHeader.id)).toMatchObject({ outcome: 'unchanged', nextStatus: 'open' });
    expect(byId.get(annChanged.id)).toMatchObject({ outcome: 'anchor_changed', nextStatus: 'outdated_moved' });
    expect(byId.get(annShifted.id)).toMatchObject({
      outcome: 'lines_shifted',
      nextStatus: 'outdated_moved',
      suggestedStartLine: 6,
      suggestedEndLine: 6,
    });

    // Now delete the file on v3 -> remaining open annotation (annHeader) flips to outdated_moved (file_deleted).
    const resDel = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revV1,
      nextRevisionRef: revV3,
      filePath: 'src/anchor.ts',
      previousSnapshotSha: snapV1,
      fileDeleted: true,
    });
    expect(resDel.outdatedMovedCount).toBe(1);
    expect(resDel.items[0]).toMatchObject({ annotationId: annHeader.id, outcome: 'file_deleted', nextStatus: 'outdated_moved' });
    expect(store.getAnnotation(annHeader.id)!.status).toBe('outdated_moved');
  });

  it('routes review findings and linked annotations to @Agent and backlog issues via injected stand-in ReviewFindingRoutingAdapter', async () => {
    const f = createFixture();
    const standIn = createStandInRoutingAdapter();
    const store = new RevisionReviewStore(f.db, { routingAdapter: standIn.adapter });

    const review = store.createReview({
      projectId: 'proj_alpha',
      reviewerAgentId: 'agent_reviewer1',
      targetRef: 'sha-rev-42',
      snapshotSha: sha256('snap-42'),
      acceptanceCriteriaSnapshot: ['Zero unsafe path writes'],
      verdict: 'changes_requested',
    });

    const blockingFinding = store.createFinding({
      reviewId: review.id,
      severity: 'blocking_defect',
      criterionRef: 'Zero unsafe path writes',
      summary: 'Missing bounds guard on line 18',
      evidence: 'Observed write path without normalization',
      fileRange: { path: 'src/writer.ts', startLine: 18, endLine: 20 },
    });

    const followUpFinding = store.createFinding({
      reviewId: review.id,
      severity: 'follow_up_task',
      criterionRef: 'Observability',
      summary: 'Emit structured metric on retry',
      evidence: 'Retry loop lacks counter',
      fileRange: { path: 'src/writer.ts', startLine: 40, endLine: 45 },
    });

    const annBlocking = store.createAnnotation({
      reviewId: review.id,
      findingId: blockingFinding.id,
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: '4200000420000042000004200000420000042000',
      filePath: 'src/writer.ts',
      side: 'after',
      startLine: 18,
      endLine: 20,
      body: '@builder1 please add the bounds check here.',
      authorKind: 'agent',
      authorId: 'agent_reviewer1',
    });

    const annFollowUp = store.createAnnotation({
      reviewId: review.id,
      findingId: followUpFinding.id,
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: '4200000420000042000004200000420000042000',
      filePath: 'src/writer.ts',
      side: 'after',
      startLine: 40,
      endLine: 45,
      body: 'Track retry metric as follow-up backlog issue.',
      authorKind: 'human',
      authorId: 'owner',
    });

    // 1. Route blocking defect + inline annotation to @Agent via stand-in adapter.
    const toAgent = await store.routeAnnotationToAgent(annBlocking.id, 'agent_builder1');
    expect(toAgent.routeResult).toMatchObject({
      routed: true,
      targetKind: 'agent_mailbox',
      targetRef: '@agent_builder1:mail_1',
      standIn: true,
    });
    expect(toAgent.annotation!.status).toBe('routed_agent');
    expect(toAgent.annotation!.routedTarget).toBe('@agent_builder1:mail_1');
    expect(standIn.agentRoutes).toHaveLength(1);
    expect(standIn.agentRoutes[0]!.recipientAgentId).toBe('agent_builder1');
    expect(standIn.agentRoutes[0]!.finding.id).toBe(blockingFinding.id);

    // 2. Route follow-up finding + inline annotation to backlog issue via stand-in adapter.
    const toIssue = await store.routeAnnotationToIssue(annFollowUp.id, { title: 'Add retry counter metric' });
    expect(toIssue.routeResult).toMatchObject({
      routed: true,
      targetKind: 'backlog_issue',
      targetRef: 'ISS-101',
      standIn: true,
    });
    expect(toIssue.finding.status).toBe('spawned_issue');
    expect(toIssue.annotation!.status).toBe('routed_issue');
    expect(toIssue.annotation!.routedTarget).toBe('ISS-101');
    expect(standIn.issueRoutes).toHaveLength(1);
    expect(standIn.issueRoutes[0]!.title).toBe('Add retry counter metric');

    // 3. When stand-in adapter returns routed: false, DB status must remain unchanged.
    const declinedStandIn = createStandInRoutingAdapter({ shouldRoute: false });
    const thirdFinding = store.createFinding({
      reviewId: review.id,
      severity: 'advisory',
      criterionRef: 'Style',
      summary: 'Optional cleanup',
      evidence: 'Minor duplication',
    });
    const thirdAnn = store.createAnnotation({
      reviewId: review.id,
      findingId: thirdFinding.id,
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: '4200000420000042000004200000420000042000',
      filePath: 'src/writer.ts',
      side: 'after',
      startLine: 5,
      endLine: 5,
      body: 'Optional note.',
      authorKind: 'human',
      authorId: 'owner',
    });
    const declined = await store.routeFindingToIssue({
      findingId: thirdFinding.id,
      annotationId: thirdAnn.id,
      routingAdapter: declinedStandIn.adapter,
    });
    expect(declined.routeResult.routed).toBe(false);
    expect(store.getFinding(thirdFinding.id)!.status).toBe('open');
    expect(store.getAnnotation(thirdAnn.id)!.status).toBe('open');

    // 4. Without any configured adapter, routing fails cleanly with UNAVAILABLE.
    const noAdapterStore = new RevisionReviewStore(f.db);
    await expect(noAdapterStore.routeFindingToAgent({
      findingId: blockingFinding.id,
      recipientAgentId: 'agent_builder1',
    })).rejects.toThrow(/No ReviewFindingRoutingAdapter/);

    // 5. Governance enforcement (D-1): cannot approve while blocking_defect is open; fixing it enables approval.
    expect(() => store.updateReviewVerdict(review.id, 'approved')).toThrow(DecisionLedgerError);
    const fixed = store.updateFindingStatus(blockingFinding.id, 'fixed');
    expect(fixed.status).toBe('fixed');
    const approved = store.updateReviewVerdict(review.id, 'approved');
    expect(approved.verdict).toBe('approved');
    expect(store.listReviews({ projectId: 'proj_alpha', verdict: 'approved' }).map((r) => r.id)).toEqual([review.id]);
  });

  it('D-1: enforces Track C ReviewService governance rules across createReview, updateReviewVerdict, updateFindingStatus, and routeFindingToIssue', async () => {
    const f = createFixture();
    const standIn = createStandInRoutingAdapter();
    const outbox = new TransactionalOutbox(f.db);
    const ledger = new DecisionLedger(f.db, outbox, {
      verifyHumanOwner: (caller) => caller.actorId === 'owner_primary' && caller.ownerCredential === 'cred-owner',
    });
    const reviewService = new ReviewService(f.db, ledger);
    const store = new RevisionReviewStore(f.db, { routingAdapter: standIn.adapter, reviewService });

    // 1. createReview({ verdict: 'approved' }) is refused.
    expect(() =>
      store.createReview({
        projectId: 'proj_alpha',
        reviewerAgentId: 'agent_reviewer1',
        targetRef: 'sha-d1-1',
        verdict: 'approved',
      }),
    ).toThrow(DecisionLedgerError);

    const review = store.createReview({
      projectId: 'proj_alpha',
      reviewerAgentId: 'agent_reviewer1',
      targetRef: 'sha-d1-1',
    });
    const blocker = store.createFinding({
      reviewId: review.id,
      severity: 'blocking_defect',
      criterionRef: 'AC-D1',
      summary: 'Blocker cannot bypass Track C rules',
      evidence: 'Observed unguarded write',
    });
    // Filing a blocking_defect flips verdict to 'blocked' through ReviewService.
    expect(store.getReview(review.id)?.verdict).toBe('blocked');

    // 2. updateReviewVerdict('approved') refused while blocking_defect is open.
    expect(() => store.updateReviewVerdict(review.id, 'approved')).toThrow(DecisionLedgerError);

    // 3. updateFindingStatus(..., 'waived') refused (no owner bypass).
    expect(() => store.updateFindingStatus(blocker.id, 'waived')).toThrow(DecisionLedgerError);

    // 4. updateFindingStatus(..., 'spawned_issue') and routeFindingToIssue refused on blocking_defect (adapter never called).
    expect(() => store.updateFindingStatus(blocker.id, 'spawned_issue')).toThrow(DecisionLedgerError);
    await expect(store.routeFindingToIssue({ findingId: blocker.id })).rejects.toThrow(DecisionLedgerError);
    expect(standIn.issueRoutes).toHaveLength(0);
    expect(store.getFinding(blocker.id)?.status).toBe('open');

    // 5. Verified human_owner waiver through ReviewService approves, and superseding it restores 'open' + 'blocked'.
    const waived = store.waiveFinding(blocker.id, {
      decisionText: 'Owner approves with mitigation',
      caller: { kind: 'human_owner', actorId: 'owner_primary', ownerCredential: 'cred-owner' },
      authority: 'human_owner',
    });
    expect(store.getFinding(blocker.id)?.status).toBe('waived');
    expect(store.getReview(review.id)?.verdict).toBe('approved');

    ledger.recordDecision({
      projectId: 'proj_alpha',
      scope: 'artifact',
      targetIds: [review.id],
      revisionRef: 'sha-d1-1',
      decisionText: 'Owner revokes waiver',
      supersedesId: waived.decision.id,
      caller: { kind: 'human_owner', actorId: 'owner_primary', ownerCredential: 'cred-owner' },
      authority: 'human_owner',
    });
    expect(store.getFinding(blocker.id)?.status).toBe('open');
    expect(store.getReview(review.id)?.verdict).toBe('blocked');
  });

  it('handles top-of-file pure insertion hunks shifting line 1 annotations cleanly', () => {
    const f = createFixture();
    const store = new RevisionReviewStore(f.db);
    const revTop1 = 'c100000111111111111111111111111111111111';
    const revTop2 = 'c200000222222222222222222222222222222222';
    const snapTop = sha256('top-v1');

    const annTop = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revTop1,
      snapshotSha: snapTop,
      filePath: 'src/top.ts',
      side: 'after',
      startLine: 1,
      endLine: 2,
      body: 'Top-of-file annotation.',
      authorKind: 'human',
      authorId: 'owner',
    });

    const res = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revTop1,
      nextRevisionRef: revTop2,
      filePath: 'src/top.ts',
      previousSnapshotSha: snapTop,
      unifiedDiff: '@@ -0,0 +1,2 @@\n+// banner 1\n+// banner 2\n',
    });

    expect(res.outdatedMovedCount).toBe(1);
    expect(res.items[0]).toMatchObject({
      annotationId: annTop.id,
      outcome: 'lines_shifted',
      nextStatus: 'outdated_moved',
      suggestedStartLine: 3,
      suggestedEndLine: 4,
    });
  });

  it('wires RevisionReviewStore directly to Track C OrchestrationV2Facade mailbox routing and createAppHumanOwnerVerifier', async () => {
    const f = createFixture();
    let nowMs = Date.parse('2026-12-04T09:00:00.000Z');
    const bootApprovalToken = 'wp5-d-test-boot-owner-approval-token-01';
    const verifyHumanOwner = createAppHumanOwnerVerifier({
      expectedApprovalToken: () => bootApprovalToken,
      expectedOwnerId: 'owner_primary',
    });

    // Omit createBacklogIssue intentionally to verify UNAVAILABLE fail-closed behavior.
    const facade = new OrchestrationV2Facade({
      db: f.db,
      verifyHumanOwner,
      now: () => new Date(nowMs),
    });

    const store = new RevisionReviewStore(f.db, {
      routingAdapter: facade.createReviewFindingRoutingAdapter(),
      reviewService: facade.reviews,
      now: () => new Date(nowMs),
    });

    const review = store.createReview({
      projectId: 'proj_alpha',
      reviewerAgentId: 'agent_reviewer1',
      targetRef: 'sha-live-1',
      acceptanceCriteriaSnapshot: ['All secrets redacted', 'Zero bypass'],
    });

    const blockingFinding = store.createFinding({
      reviewId: review.id,
      severity: 'blocking_defect',
      criterionRef: 'All secrets redacted',
      summary: 'Unredacted token found in log path',
      evidence: 'Observed Authorization: Bearer tok_1234567890abcdefghijklmno in handler',
      fileRange: { path: 'src/logger.ts', startLine: 14, endLine: 16 },
    });

    const advisoryFinding = store.createFinding({
      reviewId: review.id,
      severity: 'advisory',
      criterionRef: 'Cleanliness',
      summary: 'Simplify helper branch',
      evidence: 'Redundant ternary at line 30',
      fileRange: { path: 'src/logger.ts', startLine: 30, endLine: 31 },
    });

    const annBlocking = store.createAnnotation({
      reviewId: review.id,
      findingId: blockingFinding.id,
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: 'd100000111111111111111111111111111111111',
      filePath: 'src/logger.ts',
      side: 'after',
      startLine: 14,
      endLine: 16,
      body: '@builder1 please redact the bearer token before logging.',
      authorKind: 'human',
      authorId: 'owner_primary',
    });

    // 1. Real durable mailbox routing of blocking finding + inline annotation via OrchestrationV2Facade.
    const routedAnn = await store.routeAnnotationToAgent(annBlocking.id, 'agent_builder1');
    expect(routedAnn.routeResult.routed).toBe(true);
    expect(routedAnn.routeResult.targetKind).toBe('agent_mailbox');
    expect(routedAnn.routeResult.standIn).toBeUndefined();
    expect(routedAnn.routeResult.targetRef).toMatch(/^mail_/);
    expect(routedAnn.annotation?.status).toBe('routed_agent');
    expect(routedAnn.annotation?.routedTarget).toBe(routedAnn.routeResult.targetRef);

    // 2. Real durable mailbox routing of standalone advisory finding -> kind: 'peer_note'.
    nowMs += 1_000;
    const routedFinding = await store.routeFindingToAgent({
      findingId: advisoryFinding.id,
      recipientAgentId: 'agent_builder1',
    });
    expect(routedFinding.routeResult.routed).toBe(true);
    expect(routedFinding.routeResult.targetKind).toBe('agent_mailbox');
    expect(routedFinding.routeResult.standIn).toBeUndefined();
    expect(routedFinding.routeResult.targetRef).toMatch(/^mail_/);

    // Verify durable agent_mailbox rows + conservative mailbox_wake outbox entries exist and secrets were redacted.
    const updates = facade.mailbox.checkUpdates('agent_builder1');
    expect(updates.messages).toHaveLength(2);
    const blockingMail = updates.messages.find((m) => m.id === routedAnn.routeResult.targetRef)!;
    const advisoryMail = updates.messages.find((m) => m.id === routedFinding.routeResult.targetRef)!;
    expect(blockingMail.kind).toBe('question');
    expect(blockingMail.senderKind).toBe('human');
    expect(blockingMail.senderId).toBe('owner_primary');
    const blockingPayload = JSON.parse(blockingMail.payloadJson) as Record<string, unknown>;
    expect(blockingPayload).toMatchObject({
      projectId: 'proj_alpha',
      revisionRef: 'd100000111111111111111111111111111111111',
      findingId: blockingFinding.id,
      annotationId: annBlocking.id,
      filePath: 'src/logger.ts',
      startLine: 14,
      endLine: 16,
    });
    expect(blockingMail.payloadJson).not.toContain('tok_1234567890abcdefghijklmno');
    expect(blockingMail.payloadJson).toContain('[redacted]');
    expect(advisoryMail.kind).toBe('peer_note');

    const wakeOutboxCount = (f.db.rawDb
      .prepare("SELECT COUNT(*) AS cnt FROM outbox WHERE kind = 'mailbox_wake' AND requires_conservative_reconciliation = 1")
      .get() as { cnt: number }).cnt;
    expect(Number(wakeOutboxCount)).toBe(2);

    // 3. Fail-closed UNAVAILABLE when createBacklogIssue callback is omitted on OrchestrationV2Facade.
    let backlogErr: unknown;
    try {
      await store.routeFindingToIssue({ findingId: advisoryFinding.id });
    } catch (err) {
      backlogErr = err;
    }
    expect(backlogErr).toBeInstanceOf(OrchestrationV2FacadeError);
    expect((backlogErr as OrchestrationV2FacadeError).code).toBe('UNAVAILABLE');
    expect(store.getFinding(advisoryFinding.id)?.status).toBe('open');

    // 4. Human-owner waiver refuses wrong token, missing token, agent actor spoofing, and omitted verifier.
    expect(() => store.waiveFinding(blockingFinding.id, {
      decisionText: 'Wrong token attempt',
      caller: { kind: 'human_owner', actorId: 'owner_primary', ownerCredential: 'wrong-token' },
      authority: 'human_owner',
    })).toThrow(DecisionLedgerError);

    expect(() => store.waiveFinding(blockingFinding.id, {
      decisionText: 'Missing token attempt',
      caller: { kind: 'human_owner', actorId: 'owner_primary' },
      authority: 'human_owner',
    })).toThrow(DecisionLedgerError);

    expect(() => store.waiveFinding(blockingFinding.id, {
      decisionText: 'Agent spoofing owner attempt',
      caller: { kind: 'human_owner', actorId: 'agent_reviewer1', ownerCredential: bootApprovalToken },
      authority: 'human_owner',
    })).toThrow(DecisionLedgerError);

    // Default RevisionReviewStore without verifyHumanOwner still fails closed even with a valid boot token.
    const defaultFailClosedStore = new RevisionReviewStore(f.db);
    expect(() => defaultFailClosedStore.waiveFinding(blockingFinding.id, {
      decisionText: 'Omitted verifier must fail closed',
      caller: { kind: 'human_owner', actorId: 'owner_primary', ownerCredential: bootApprovalToken },
      authority: 'human_owner',
    })).toThrow(DecisionLedgerError);
    expect(store.getFinding(blockingFinding.id)?.status).toBe('open');
    expect(store.getReview(review.id)?.verdict).toBe('blocked');

    // 5. Verified human-owner waiver via createAppHumanOwnerVerifier is accepted.
    const waived = store.waiveFinding(blockingFinding.id, {
      decisionText: 'Verified human owner approves waiver with follow-up guardrail',
      caller: { kind: 'human_owner', actorId: 'owner_primary', ownerCredential: bootApprovalToken },
      authority: 'human_owner',
    });
    expect(waived.decision.authority).toBe('human_owner');
    expect(store.getFinding(blockingFinding.id)?.status).toBe('waived');
    expect(store.getReview(review.id)?.verdict).toBe('approved');

    // 6. Forwarding optional verifyHumanOwner directly into RevisionReviewStore (without custom reviewService) works cleanly.
    const directVerifierStore = new RevisionReviewStore(f.db, { verifyHumanOwner, now: () => new Date(nowMs) });
    const rev2 = directVerifierStore.createReview({
      projectId: 'proj_alpha',
      reviewerAgentId: 'agent_reviewer1',
      targetRef: 'sha-live-2',
    });
    const finding2 = directVerifierStore.createFinding({
      reviewId: rev2.id,
      severity: 'blocking_defect',
      criterionRef: 'AC-2',
      summary: 'Direct verifier check',
      evidence: 'Evidence 2',
    });
    expect(() => directVerifierStore.waiveFinding(finding2.id, {
      decisionText: 'Bad cred on direct store',
      caller: { kind: 'human_owner', actorId: 'owner_primary', ownerCredential: 'bad-cred' },
      authority: 'human_owner',
    })).toThrow(DecisionLedgerError);
    const waived2 = directVerifierStore.waiveFinding(finding2.id, {
      decisionText: 'Direct store verified waiver',
      caller: { kind: 'human_owner', actorId: 'owner_primary', ownerCredential: bootApprovalToken },
      authority: 'human_owner',
    });
    expect(waived2.decision.waivedFindingIds).toEqual([finding2.id]);
    expect(directVerifierStore.getFinding(finding2.id)?.status).toBe('waived');

    // A2 downgrade marker: SQLite-only review/decision writes flip ignoredByOlder to false before commit.
    expect(readLatticeSchemaMarker(f.dataDir)?.ignoredByOlder).toBe(false);
  });

  it('tracks multi-file line-shift and file-deletion drift independently without deleting review history', () => {
    const f = createFixture();
    const store = new RevisionReviewStore(f.db);
    const revMulti1 = 'e100000111111111111111111111111111111111';
    const revMulti2 = 'e200000222222222222222222222222222222222';
    const snapA = sha256('file-a-v1');
    const snapB = sha256('file-b-v1');
    const snapC = sha256('file-c-v1');

    const annFileA = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revMulti1,
      snapshotSha: snapA,
      filePath: 'src/file-a.ts',
      side: 'after',
      startLine: 5,
      endLine: 7,
      body: 'File A line-shift target.',
      authorKind: 'human',
      authorId: 'owner',
    });
    const annFileB = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revMulti1,
      snapshotSha: snapB,
      filePath: 'src/file-b.ts',
      side: 'after',
      startLine: 2,
      endLine: 4,
      body: 'File B will be deleted.',
      authorKind: 'agent',
      authorId: 'agent_reviewer1',
    });
    const annFileC = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revMulti1,
      snapshotSha: snapC,
      filePath: 'src/file-c.ts',
      side: 'after',
      startLine: 1,
      endLine: 3,
      body: 'File C remains untouched.',
      authorKind: 'human',
      authorId: 'owner',
    });

    // Shift file-a down by +4 lines (pure insertion above line 5).
    const resA = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revMulti1,
      nextRevisionRef: revMulti2,
      filePath: 'src/file-a.ts',
      previousSnapshotSha: snapA,
      unifiedDiff: '@@ -2,0 +3,4 @@\n+a\n+b\n+c\n+d\n',
    });
    expect(resA.outdatedMovedCount).toBe(1);
    expect(resA.items[0]).toMatchObject({
      annotationId: annFileA.id,
      outcome: 'lines_shifted',
      suggestedStartLine: 9,
      suggestedEndLine: 11,
    });
    expect(store.getAnnotation(annFileB.id)?.status).toBe('open');
    expect(store.getAnnotation(annFileC.id)?.status).toBe('open');

    // Delete file-b -> marks only file-b outdated_moved (file_deleted); file-c remains open.
    const resB = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revMulti1,
      nextRevisionRef: revMulti2,
      filePath: 'src/file-b.ts',
      previousSnapshotSha: snapB,
      fileDeleted: true,
    });
    expect(resB.outdatedMovedCount).toBe(1);
    expect(resB.items[0]).toMatchObject({
      annotationId: annFileB.id,
      outcome: 'file_deleted',
      nextStatus: 'outdated_moved',
    });
    expect(store.getAnnotation(annFileC.id)?.status).toBe('open');
    expect(store.listAnnotations({ projectId: 'proj_alpha', revisionRef: revMulti1 })).toHaveLength(3);
  });

  it('exposes strictly sanitized getOverviewSummary with redacted <= 200 char bodyPreview and keeps ignoredByOlder === true', async () => {
    const f = createFixture();
    let nowMs = Date.parse('2026-12-04T09:30:00.000Z');
    const standIn = createStandInRoutingAdapter();
    const store = new RevisionReviewStore(f.db, {
      routingAdapter: standIn.adapter,
      now: () => new Date(nowMs),
    });

    const review = store.createReview({
      projectId: 'proj_alpha',
      reviewerAgentId: 'agent_reviewer1',
      targetRef: 'sha-ov-1',
    });
    const finding = store.createFinding({
      reviewId: review.id,
      severity: 'advisory',
      criterionRef: 'Overview',
      summary: 'Test finding',
      evidence: 'Test evidence',
    });

    const revOv1 = 'f100000111111111111111111111111111111111';
    const revOv2 = 'f200000222222222222222222222222222222222';
    const snapDel = sha256('deleted-file-v1');
    const secretAndLongBody = `Check credential handling API_KEY=super-secret-value-12345 and sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456 ${'x'.repeat(260)}`;
    const annOpen = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revOv1,
      filePath: 'src/overview.ts',
      side: 'after',
      startLine: 10,
      endLine: 12,
      body: secretAndLongBody,
      authorKind: 'human',
      authorId: 'owner',
    });

    nowMs += 1_000;
    const annOutdated = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revOv1,
      snapshotSha: snapDel,
      filePath: 'src/deleted.ts',
      side: 'after',
      startLine: 1,
      endLine: 2,
      body: 'This file was removed in the next revision.',
      authorKind: 'agent',
      authorId: 'agent_reviewer1',
    });
    store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revOv1,
      nextRevisionRef: revOv2,
      filePath: 'src/deleted.ts',
      previousSnapshotSha: snapDel,
      fileDeleted: true,
    });

    nowMs += 1_000;
    const annRouted = store.createAnnotation({
      reviewId: review.id,
      findingId: finding.id,
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revOv1,
      filePath: 'src/routed.ts',
      side: 'after',
      startLine: 4,
      endLine: 5,
      body: 'Routed to agent mailbox.',
      authorKind: 'human',
      authorId: 'owner',
    });
    await store.routeAnnotationToAgent(annRouted.id, 'agent_builder1');

    const summary = store.getOverviewSummary(25);
    expect(summary.openAnnotations).toBe(1);
    expect(summary.outdatedAnnotations).toBe(1);
    expect(summary.annotations).toHaveLength(3);

    const openItem = summary.annotations.find((a) => a.id === annOpen.id)!;
    expect(openItem.bodyPreview.length).toBeLessThanOrEqual(200);
    expect(openItem.bodyPreview).not.toContain('super-secret-value-12345');
    expect(openItem.bodyPreview).not.toContain('sk-ant-');
    expect(openItem.bodyPreview).toContain('[redacted]');
    expect(openItem.bodyPreview).toContain('[redacted api key]');
    expect(Object.keys(openItem).sort()).toEqual([
      'bodyPreview',
      'endLine',
      'filePath',
      'id',
      'revisionRef',
      'startLine',
      'status',
    ]);

    const outdatedItem = summary.annotations.find((a) => a.id === annOutdated.id)!;
    expect(outdatedItem.status).toBe('outdated_moved');

    const routedItem = summary.annotations.find((a) => a.id === annRouted.id)!;
    expect(routedItem.status).toBe('routed_agent');
    expect(routedItem.routedTarget).toBe('@agent_builder1:mail_1');
    expect(Object.keys(routedItem).sort()).toEqual([
      'bodyPreview',
      'endLine',
      'filePath',
      'id',
      'revisionRef',
      'routedTarget',
      'startLine',
      'status',
    ]);

    // Limit cap preserves accurate aggregate counts.
    const limited = store.getOverviewSummary(1);
    expect(limited.openAnnotations).toBe(1);
    expect(limited.outdatedAnnotations).toBe(1);
    expect(limited.annotations).toHaveLength(1);
    expect(limited.annotations[0]!.id).toBe(annOpen.id);

    // A2 downgrade marker: SQLite-only review/decision writes flip ignoredByOlder to false before commit.
    expect(readLatticeSchemaMarker(f.dataDir)?.ignoredByOlder).toBe(false);
  });

  it('A2 downgrade marker: calls markSqliteOnlyFeature(revision_annotations) BEFORE INSERT into diff_annotations', () => {
    const f = createFixture();
    expect(readLatticeSchemaMarker(f.dataDir)?.ignoredByOlder).toBe(true);

    let markerIgnoredDuringInsert: boolean | undefined;
    let markerFeaturesDuringInsert: string[] | undefined;
    f.db.rawDb.function('check_ann_marker_before_insert', () => {
      const m = readLatticeSchemaMarker(f.dataDir);
      markerIgnoredDuringInsert = m?.ignoredByOlder;
      markerFeaturesDuringInsert = m?.sqliteOnlyFeatures ? [...m.sqliteOnlyFeatures] : undefined;
      return 1;
    });
    f.db.rawDb.exec(
      `CREATE TRIGGER trg_check_ann_marker_before_insert
       BEFORE INSERT ON diff_annotations
       BEGIN
         SELECT check_ann_marker_before_insert();
       END;`,
    );

    const store = new RevisionReviewStore(f.db);
    const ann = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: 'a200000111111111111111111111111111111111',
      filePath: 'src/index.ts',
      side: 'after',
      startLine: 1,
      endLine: 1,
      body: 'Annotation triggers downgrade marker before insert.',
      authorKind: 'human',
      authorId: 'owner',
    });

    expect(ann.id).toMatch(/^ann_/);
    expect(markerIgnoredDuringInsert).toBe(false);
    expect(markerFeaturesDuringInsert).toContain('revision_annotations');
    const after = readLatticeSchemaMarker(f.dataDir);
    expect(after?.ignoredByOlder).toBe(false);
    expect(after?.sqliteOnlyFeatures).toContain('revision_annotations');
  });

  it('G4 + G9 + lazy 007: preserves origin provenance across repeated re-anchors, keeps reads zero-write pre-007, and refuses unverified hunk-only auto-reanchor', () => {
    const f = createFixture();
    let nowMs = Date.parse('2026-12-07T12:00:00.000Z');
    const store = new RevisionReviewStore(f.db, { now: () => new Date(nowMs) });

    const revProv1 = '7100000111111111111111111111111111111111';
    const revProv2 = '7200000222222222222222222222222222222222';
    const revProv3 = '7300000333333333333333333333333333333333';
    const v1Lines = [
      'const a = 1;',
      'const b = 2;',
      'const target1 = 10;',
      'const target2 = 20;',
    ];
    const snapV1 = sha256(`${v1Lines.join('\n')}\n`);
    const snapUnverified = sha256('unverified-v1');
    const annVerified = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revProv1,
      snapshotSha: snapV1,
      filePath: 'src/prov.ts',
      side: 'after',
      startLine: 3,
      endLine: 4,
      lineAnchorContent: v1Lines.slice(2, 4),
      body: 'Verified anchor moves across revisions.',
      authorKind: 'human',
      authorId: 'owner',
    });

    const annUnverified = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revProv1,
      snapshotSha: snapUnverified,
      filePath: 'src/unverified.ts',
      side: 'after',
      startLine: 5,
      endLine: 6,
      body: 'No lineAnchorSha and no newLines.',
      authorKind: 'human',
      authorId: 'owner',
    });

    // Before any provenance-persisting write: user_version remains 4 and reads do ZERO writes.
    expect(Number((f.db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(readLatticeSchemaMarker(f.dataDir)?.minReader).toBe(5);
    expect(store.getAnnotation(annVerified.id)?.provenance).toBeUndefined();
    expect(store.listAnnotations({ projectId: 'proj_alpha' })).toHaveLength(2);
    expect(Number((f.db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);

    // G9: hunk-only shift with neither newLines nor lineAnchorSha MUST NOT auto-reanchor silently;
    // it marks outdated_moved with suggestedStartLine/suggestedEndLine and keeps user_version at 4!
    nowMs += 1_000;
    const unverifiedShift = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revProv1,
      nextRevisionRef: revProv2,
      filePath: 'src/unverified.ts',
      previousSnapshotSha: snapUnverified,
      unifiedDiff: '@@ -1,0 +2,3 @@\n+x\n+y\n+z\n',
      reanchor: true,
    });
    expect(unverifiedShift.reanchoredCount).toBe(0);
    expect(unverifiedShift.outdatedMovedCount).toBe(1);
    expect(unverifiedShift.items[0]).toMatchObject({
      annotationId: annUnverified.id,
      outcome: 'lines_shifted',
      nextStatus: 'outdated_moved',
      suggestedStartLine: 8,
      suggestedEndLine: 9,
      reanchored: false,
    });
    expect(store.getAnnotation(annUnverified.id)?.status).toBe('outdated_moved');
    expect(Number((f.db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);

    // BB-5 + G4: content-verified shift with reanchor: true BEFORE explicit provenance activation
    // MUST NOT escalate user_version to 7! Marks shifted note outdated_moved with suggested lines and sets provenanceActivationRequired.
    nowMs += 1_000;
    const annPreActivate = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revProv1,
      snapshotSha: snapV1,
      filePath: 'src/prov-pre.ts',
      side: 'after',
      startLine: 3,
      endLine: 4,
      lineAnchorContent: v1Lines.slice(2, 4),
      body: 'Must not trigger v7 before owner activation',
      authorKind: 'human',
      authorId: 'owner',
    });
    const v2Lines = ['// inserted 1', '// inserted 2', ...v1Lines];
    const snapV2 = sha256(`${v2Lines.join('\n')}\n`);
    const preActivationShift = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revProv1,
      nextRevisionRef: revProv2,
      filePath: 'src/prov-pre.ts',
      previousSnapshotSha: snapV1,
      nextSnapshotSha: snapV2,
      unifiedDiff: '@@ -0,0 +1,2 @@\n+// inserted 1\n+// inserted 2\n',
      newLines: v2Lines,
      reanchor: true,
    });
    expect(preActivationShift.reanchoredCount).toBe(0);
    expect(preActivationShift.outdatedMovedCount).toBe(1);
    expect(preActivationShift.provenanceActivationRequired).toBe(true);
    expect(preActivationShift.items[0]).toMatchObject({
      annotationId: annPreActivate.id,
      outcome: 'lines_shifted',
      nextStatus: 'outdated_moved',
      suggestedStartLine: 5,
      suggestedEndLine: 6,
      reanchored: false,
    });
    expect(Number((f.db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(store.hasProvenanceColumns()).toBe(false);

    // Explicitly activate provenance storage (owner consent), then run verified shift on annVerified -> v7 provenance populated!
    const activated = store.activateProvenanceStorage();
    expect(activated.activated).toBe(true);
    expect(store.hasProvenanceColumns()).toBe(true);
    expect(Number((f.db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(7);
    expect(readLatticeSchemaMarker(f.dataDir)?.minReader).toBe(7);
    expect(readLatticeSchemaMarker(f.dataDir)?.sqliteOnlyFeatures).toContain('revision_annotation_provenance');

    const verifiedShift1 = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revProv1,
      nextRevisionRef: revProv2,
      filePath: 'src/prov.ts',
      previousSnapshotSha: snapV1,
      nextSnapshotSha: snapV2,
      unifiedDiff: '@@ -0,0 +1,2 @@\n+// inserted 1\n+// inserted 2\n',
      newLines: v2Lines,
      reanchor: true,
    });
    expect(verifiedShift1.reanchoredCount).toBe(1);
    const afterFirst = store.getAnnotation(annVerified.id)!;
    expect(afterFirst.status).toBe('open');
    expect(afterFirst.revisionRef).toBe(revProv2);
    expect(afterFirst.startLine).toBe(5);
    expect(afterFirst.endLine).toBe(6);
    expect(afterFirst.provenance).toEqual({
      originRevisionRef: revProv1,
      originStartLine: 3,
      originEndLine: 4,
      reanchoredFromRef: revProv1,
      reanchoredAt: '2026-12-07T12:00:02.000Z',
    });

    // Second re-anchor MUST preserve original originRevisionRef/originStartLine/originEndLine while updating reanchoredFromRef/reanchoredAt.
    nowMs += 2_000;
    const v3Lines = ['// inserted 0', ...v2Lines];
    const snapV3 = sha256(`${v3Lines.join('\n')}\n`);
    const verifiedShift2 = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revProv2,
      nextRevisionRef: revProv3,
      filePath: 'src/prov.ts',
      previousSnapshotSha: snapV2,
      nextSnapshotSha: snapV3,
      unifiedDiff: '@@ -0,0 +1,1 @@\n+// inserted 0\n',
      newLines: v3Lines,
      reanchor: true,
    });
    expect(verifiedShift2.reanchoredCount).toBe(1);
    const afterSecond = store.getAnnotation(annVerified.id)!;
    expect(afterSecond.revisionRef).toBe(revProv3);
    expect(afterSecond.startLine).toBe(6);
    expect(afterSecond.endLine).toBe(7);
    expect(afterSecond.provenance).toEqual({
      originRevisionRef: revProv1,
      originStartLine: 3,
      originEndLine: 4,
      reanchoredFromRef: revProv2,
      reanchoredAt: '2026-12-07T12:00:04.000Z',
    });
  });

  it('G2 + G7 + G8: validates reviewId/findingId FKs, enforces resolve/reopen/reanchor guards, promotes standalone annotations, and allows follow-up issue on waived blocking_defect', async () => {
    const f = createFixture();
    const nowMs = Date.parse('2026-12-07T13:00:00.000Z');
    const standIn = createStandInRoutingAdapter();
    const store = new RevisionReviewStore(f.db, {
      routingAdapter: standIn.adapter,
      verifyHumanOwner: (caller) => caller.actorId === 'owner' && caller.ownerCredential === 'valid-token',
      now: () => new Date(nowMs),
    });

    // G7: missing reviewId -> 404 NOT_FOUND; missing findingId -> 404 NOT_FOUND; mismatched reviewId/findingId -> 409 CONFLICT.
    const fkRev1 = '8100000111111111111111111111111111111111';
    const fkRev2 = '8200000222222222222222222222222222222222';
    expect(() => store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: fkRev1,
      filePath: 'src/fk.ts',
      side: 'after',
      startLine: 1,
      endLine: 1,
      body: 'Bad review FK',
      authorKind: 'human',
      authorId: 'owner',
      reviewId: 'rev_does_not_exist',
    })).toThrow(/not found/i);

    const rev1 = store.createReview({ projectId: 'proj_alpha', reviewerAgentId: 'agent_reviewer1', targetRef: fkRev1 });
    const rev2 = store.createReview({ projectId: 'proj_alpha', reviewerAgentId: 'agent_reviewer1', targetRef: fkRev2 });
    const f1 = store.createFinding({
      reviewId: rev1.id,
      severity: 'blocking_defect',
      criterionRef: 'AC-1',
      summary: 'Blocker on rev1',
      evidence: 'Evidence',
    });

    expect(() => store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: fkRev1,
      filePath: 'src/fk.ts',
      side: 'after',
      startLine: 1,
      endLine: 1,
      body: 'Bad finding FK',
      authorKind: 'human',
      authorId: 'owner',
      findingId: 'find_does_not_exist',
    })).toThrow(/not found/i);

    let mismatchErr: unknown;
    try {
      store.createAnnotation({
        projectId: 'proj_alpha',
        repositoryKey: 'repo-alpha',
        revisionRef: fkRev2,
        filePath: 'src/fk.ts',
        side: 'after',
        startLine: 1,
        endLine: 1,
        body: 'Mismatched reviewId and findingId',
        authorKind: 'human',
        authorId: 'owner',
        reviewId: rev2.id,
        findingId: f1.id,
      });
    } catch (err) {
      mismatchErr = err;
    }
    expect((mismatchErr as { code?: string })?.code).toBe('CONFLICT');

    // G8: unwaived blocking_defect stays blocked (409 INVALID_TRANSITION); after human_owner waiver,
    // routing a follow-up issue succeeds WITHOUT changing finding.status from 'waived'.
    await expect(store.routeFindingToIssue({ findingId: f1.id })).rejects.toThrow(DecisionLedgerError);
    store.waiveFinding(f1.id, {
      decisionText: 'Waived with tracked follow-up',
      caller: { kind: 'human_owner', actorId: 'owner', ownerCredential: 'valid-token' },
      authority: 'human_owner',
    });
    expect(store.getFinding(f1.id)?.status).toBe('waived');

    const waivedIssue = await store.routeFindingToIssue({ findingId: f1.id, title: 'Follow up waived blocker' });
    expect(waivedIssue.routeResult.routed).toBe(true);
    expect(waivedIssue.finding.status).toBe('waived');
    expect(store.getFinding(f1.id)?.status).toBe('waived');

    // G8: standalone annotation promotion creates review + finding and routes to issue atomically.
    const standalone = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: fkRev1,
      filePath: 'src/standalone.ts',
      side: 'after',
      startLine: 4,
      endLine: 5,
      body: 'Standalone comment should promote to follow-up issue.',
      authorKind: 'human',
      authorId: 'owner',
    });
    const promoted = await store.routeAnnotationToIssue(standalone.id, { title: 'Track standalone note' });
    expect(promoted.routeResult.routed).toBe(true);
    expect(promoted.finding.severity).toBe('follow_up_task');
    expect(promoted.finding.status).toBe('spawned_issue');
    expect(promoted.annotation?.status).toBe('routed_issue');
    expect(promoted.annotation?.findingId).toBe(promoted.finding.id);

    // G2: resolve refuses overwriting terminal routed_issue without explicit flag.
    let resolveRoutedErr: unknown;
    try {
      store.resolveAnnotation(standalone.id);
    } catch (err) {
      resolveRoutedErr = err;
    }
    expect((resolveRoutedErr as { code?: string })?.code).toBe('INVALID_TRANSITION');
  });

  it('P2-2: reconcileRevisionShift({ reanchor: true }) without diff/content/fileDeleted marks outdated_moved without advancing revisionRef or triggering migration 007', () => {
    const f = createFixture();
    const store = new RevisionReviewStore(f.db);
    const revEmpty1 = '9100000111111111111111111111111111111111';
    const revEmpty2 = '9200000222222222222222222222222222222222';
    const snapEmpty = sha256('unverified-empty-v1');
    const ann = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revEmpty1,
      snapshotSha: snapEmpty,
      filePath: 'src/unverified-empty.ts',
      side: 'after',
      startLine: 2,
      endLine: 3,
      body: 'Must not silently re-anchor without verification input.',
      authorKind: 'human',
      authorId: 'owner',
    });

    const readUserVersion = () => Number((f.db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    expect(readUserVersion()).toBe(4);
    const res = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revEmpty1,
      nextRevisionRef: revEmpty2,
      filePath: 'src/unverified-empty.ts',
      previousSnapshotSha: snapEmpty,
      reanchor: true,
    });
    expect(res.reanchoredCount ?? 0).toBe(0);
    expect(res.outdatedMovedCount).toBe(1);
    expect(res.items[0]?.nextStatus).toBe('outdated_moved');

    const stored = store.getAnnotation(ann.id)!;
    expect(stored.status).toBe('outdated_moved');
    expect(stored.revisionRef).toBe(revEmpty1);
    expect(readUserVersion()).toBe(4);
  });

  it('BB-7 residual: persists canonical worktreeId in metadata (zero DDL escalation), isolates identical bytes across two worktrees, skips missing previousSnapshotSha & legacy snapshotless notes, and refuses mutable branch refs', async () => {
    const f = createFixture();
    const standIn = createStandInRoutingAdapter();
    const store = new RevisionReviewStore(f.db, { routingAdapter: standIn.adapter });
    const readUserVersion = () => Number((f.db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);

    const revBase1 = 'aa11111111111111111111111111111111111111';
    const revBase2 = 'bb22222222222222222222222222222222222222';
    const sharedLines = ['const a = 1;', 'const target = 2;', 'const tail = 3;'];
    const sharedSnap = sha256(`${sharedLines.join('\n')}\n`);

    // 1. Mutable branch names, symbolic refs, and abbreviated hex SHAs (<40 chars) are refused with INVALID_INPUT on create, reanchor, and reconcile.
    for (const badRef of ['main', 'master', 'develop', 'feature/foo', 'refs/heads/main', 'HEAD', 'HEAD~1', 'rev-1', 'abc1234', 'deadbeef1234', 'a'.repeat(39), 'a'.repeat(41)]) {
      let createErr: unknown;
      try {
        store.createAnnotation({
          projectId: 'proj_alpha',
          repositoryKey: 'repo-alpha',
          revisionRef: badRef,
          filePath: 'src/shared.ts',
          side: 'after',
          startLine: 2,
          endLine: 2,
          body: 'Bad ref',
          authorKind: 'human',
          authorId: 'owner',
        });
      } catch (err) {
        createErr = err;
      }
      expect((createErr as { code?: string })?.code).toBe('INVALID_INPUT');

      let recErr: unknown;
      try {
        store.reconcileRevisionShift({
          projectId: 'proj_alpha',
          repositoryKey: 'repo-alpha',
          previousRevisionRef: badRef,
          nextRevisionRef: revBase2,
          filePath: 'src/shared.ts',
          newContent: 'const a = 1;\n',
        });
      } catch (err) {
        recErr = err;
      }
      expect((recErr as { code?: string })?.code).toBe('INVALID_INPUT');

      let recNextErr: unknown;
      try {
        store.reconcileRevisionShift({
          projectId: 'proj_alpha',
          repositoryKey: 'repo-alpha',
          previousRevisionRef: revBase1,
          nextRevisionRef: badRef,
          filePath: 'src/shared.ts',
          newContent: 'const a = 1;\n',
        });
      } catch (err) {
        recNextErr = err;
      }
      expect((recNextErr as { code?: string })?.code).toBe('INVALID_INPUT');
    }

    // 2. Identical bytes + same baseRef in Worktree A and Worktree B + legacy snapshotless note -> persisted worktreeId without raising user_version!
    const annWtA = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revBase1,
      snapshotSha: sharedSnap,
      worktreeId: 'wt_aaaa1111aaaa1111',
      filePath: 'src/shared.ts',
      side: 'after',
      startLine: 2,
      endLine: 2,
      lineAnchorContent: ['const target = 2;'],
      body: 'Worktree A note on identical bytes',
      authorKind: 'human',
      authorId: 'owner',
    });
    const annWtB = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revBase1,
      snapshotSha: sharedSnap,
      worktreeId: 'wt_bbbb2222bbbb2222',
      filePath: 'src/shared.ts',
      side: 'after',
      startLine: 2,
      endLine: 2,
      lineAnchorContent: ['const target = 2;'],
      body: 'Worktree B note on identical bytes',
      authorKind: 'human',
      authorId: 'owner',
    });
    const annLegacySnapshotless = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: revBase1,
      filePath: 'src/shared.ts',
      side: 'after',
      startLine: 2,
      endLine: 2,
      lineAnchorContent: ['const target = 2;'],
      body: 'Legacy note without snapshotSha',
      authorKind: 'human',
      authorId: 'owner',
    });

    // Zero DDL escalation: user_version stays 4 and worktreeId hydrates across get/list/resolve/reopen!
    expect(readUserVersion()).toBe(4);
    expect(store.getAnnotation(annWtA.id)?.worktreeId).toBe('wt_aaaa1111aaaa1111');
    expect(store.getAnnotation(annWtB.id)?.worktreeId).toBe('wt_bbbb2222bbbb2222');
    expect(store.getAnnotation(annLegacySnapshotless.id)?.worktreeId).toBeUndefined();
    const listedAll = store.listAnnotations({ projectId: 'proj_alpha', filePath: 'src/shared.ts' });
    expect(listedAll.find((a) => a.id === annWtA.id)?.worktreeId).toBe('wt_aaaa1111aaaa1111');
    expect(listedAll.find((a) => a.id === annWtB.id)?.worktreeId).toBe('wt_bbbb2222bbbb2222');

    // Resolve + reopen preserve persisted worktreeId.
    expect(store.resolveAnnotation(annWtA.id).worktreeId).toBe('wt_aaaa1111aaaa1111');
    expect(store.reopenAnnotation(annWtA.id).worktreeId).toBe('wt_aaaa1111aaaa1111');

    // 3. Missing previousSnapshotSha skips ALL after-side annotations (zero mutation).
    const shiftedContent = ['// top 1', '// top 2', ...sharedLines].join('\n') + '\n';
    const missingSnapRes = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revBase1,
      nextRevisionRef: revBase2,
      filePath: 'src/shared.ts',
      side: 'after',
      worktreeId: 'wt_aaaa1111aaaa1111',
      newContent: shiftedContent,
      reanchor: false,
    });
    expect(missingSnapRes.evaluatedCount).toBe(0);
    expect(missingSnapRes.outdatedMovedCount).toBe(0);
    expect(store.getAnnotation(annWtA.id)?.status).toBe('open');
    expect(store.getAnnotation(annWtB.id)?.status).toBe('open');
    expect(store.getAnnotation(annLegacySnapshotless.id)?.status).toBe('open');

    // 4. Omitted worktreeId on after-side reconcile refuses to mutate worktree-bound annotations (A and B stay untouched) AND skips legacy snapshotless!
    const omittedWtRes = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revBase1,
      nextRevisionRef: revBase2,
      filePath: 'src/shared.ts',
      side: 'after',
      previousSnapshotSha: sharedSnap,
      newContent: shiftedContent,
      reanchor: false,
    });
    expect(omittedWtRes.evaluatedCount).toBe(0);
    expect(store.getAnnotation(annWtA.id)?.status).toBe('open');
    expect(store.getAnnotation(annWtB.id)?.status).toBe('open');
    expect(store.getAnnotation(annLegacySnapshotless.id)?.status).toBe('open');

    // 5. Reconcile scoped to Worktree A mutates ONLY Worktree A; Worktree B (identical bytes + baseRef!) and legacy snapshotless remain 100% untouched!
    store.activateProvenanceStorage();
    const shiftedSnap = sha256(shiftedContent);
    const wtAMoveRes = store.reconcileRevisionShift({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      previousRevisionRef: revBase1,
      nextRevisionRef: revBase2,
      filePath: 'src/shared.ts',
      side: 'after',
      worktreeId: 'wt_aaaa1111aaaa1111',
      previousSnapshotSha: sharedSnap,
      nextSnapshotSha: shiftedSnap,
      newContent: shiftedContent,
      reanchor: true,
    });
    expect(wtAMoveRes.evaluatedCount).toBe(1);
    expect(wtAMoveRes.reanchoredCount).toBe(1);
    expect(wtAMoveRes.items.map((i) => i.annotationId)).toEqual([annWtA.id]);

    const afterA = store.getAnnotation(annWtA.id)!;
    expect(afterA.revisionRef).toBe(revBase2);
    expect(afterA.startLine).toBe(4);
    expect(afterA.snapshotSha).toBe(shiftedSnap);
    expect(afterA.worktreeId).toBe('wt_aaaa1111aaaa1111');

    const afterB = store.getAnnotation(annWtB.id)!;
    expect(afterB.status).toBe('open');
    expect(afterB.revisionRef).toBe(revBase1);
    expect(afterB.startLine).toBe(2);
    expect(afterB.snapshotSha).toBe(sharedSnap);
    expect(afterB.worktreeId).toBe('wt_bbbb2222bbbb2222');
    expect(afterB.provenance).toBeUndefined();

    const afterLegacy = store.getAnnotation(annLegacySnapshotless.id)!;
    expect(afterLegacy.status).toBe('open');
    expect(afterLegacy.revisionRef).toBe(revBase1);
    expect(afterLegacy.startLine).toBe(2);
    expect(afterLegacy.provenance).toBeUndefined();

    // 6. Reanchor refuses mutable branch refs and abbreviated SHAs, canonicalizes 40/64-char hex OIDs, and updates persisted worktreeId when supplied; route preserves worktreeId!
    for (const badReanchorRef of ['refs/heads/main', 'abc1234', 'a'.repeat(39)]) {
      expect(() =>
        store.reanchorAnnotation(annWtA.id, { revisionRef: badReanchorRef, startLine: 4, endLine: 4 }),
      ).toThrow(/immutable/i);
    }

    const sha256Rev = 'F'.repeat(64);
    const sha256Ann = store.createAnnotation({
      projectId: 'proj_alpha',
      repositoryKey: 'repo-alpha',
      revisionRef: sha256Rev,
      filePath: 'src/shared.ts',
      side: 'base',
      startLine: 1,
      endLine: 1,
      body: '64-char SHA-256 commit OID is canonicalized to lowercase',
      authorKind: 'human',
      authorId: 'owner',
    });
    expect(sha256Ann.revisionRef).toBe('f'.repeat(64));

    const updatedWtA = store.reanchorAnnotation(annWtA.id, {
      revisionRef: revBase2,
      startLine: 5,
      endLine: 5,
      snapshotSha: shiftedSnap,
      worktreeId: 'wt_cccc3333cccc3333',
    });
    expect(updatedWtA.worktreeId).toBe('wt_cccc3333cccc3333');
    expect(store.getAnnotation(annWtA.id)?.worktreeId).toBe('wt_cccc3333cccc3333');

    const routed = await store.routeAnnotationToIssue(annWtA.id, { title: 'Track worktree-scoped note' });
    expect(routed.annotation?.worktreeId).toBe('wt_cccc3333cccc3333');
  });
});
