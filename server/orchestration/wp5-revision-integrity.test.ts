import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { builtinTheme, compileTheme } from '../../shared/themes.js';
import { createContext, type AppContext } from '../app.js';
import { loadConfig } from '../config.js';
import { gitExecutable } from '../lib/git-safety.js';
import { pageCookieName, readPageKey } from '../lib/page-key.js';
import { startServer } from '../start.js';
import { canonicalRepositoryKey } from './worktrees.js';
import { partitionAnnotationsForTarget, isExactImmutableRevisionRef, isSymbolicOrMissingRef } from '../../client/src/panels/annotations/diff-lines.js';
import {
  attemptReanchorWithProvenanceGate,
  confirmProvenanceAndCompleteReanchor,
} from '../../client/src/panels/annotations/useAnnotations.js';
import { ApiError } from '../../client/src/api.js';
import { baseExtensions } from '../../client/src/panels/editor/cm.js';
import { setEditorAnnotations } from '../../client/src/panels/editor/annotations.js';
import type { DiffAnnotationRecord } from '../../client/src/panels/annotations/types.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* best-effort */ }
  }
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function sha256Text(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function runGit(cwd: string, args: string[]): string {
  const exe = gitExecutable();
  if (!exe) throw new Error('git executable not available for test fixture');
  const res = spawnSync(exe, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'WP5 Test',
      GIT_AUTHOR_EMAIL: 'wp5@example.com',
      GIT_COMMITTER_NAME: 'WP5 Test',
      GIT_COMMITTER_EMAIL: 'wp5@example.com',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

describe('WP-5 BB-5 & BB-7 disposable-git-repo revision integrity round-trip', () => {
  it('enforces canonical revision/snapshot identity, isolates concurrent worktrees on same HEAD, prevents auto-v7 escalation, verifies unchanged spans by content SHA, and enforces owner waiver & issue linkage', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp5-integrity-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

    const baseLines = [
      'export const VERSION = 1;',
      'export function alpha() {',
      '  return "alpha";',
      '}',
      'export function beta() {',
      '  return "beta";',
      '}',
      'export const FOOTER = "end";',
    ];
    fs.writeFileSync(path.join(repoDir, 'src/service.ts'), `${baseLines.join('\n')}\n`, 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src/old-name.ts'), 'export const legacy = 1;\n', 'utf8');

    runGit(repoDir, ['init', '-b', 'main']);
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'base commit']);
    const baseSha = runGit(repoDir, ['rev-parse', 'HEAD']);

    // Create a second branch in the same disposable repo to verify multi-branch identity.
    runGit(repoDir, ['branch', 'feature/alt']);

    const port = await freePort();
    let ctx!: AppContext;
    const service = await startServer({
      config: loadConfig({ port, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true, orchestration: true },
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const pageKey = readPageKey(dataDir);
    const cookie = `${pageCookieName(port)}=${pageKey}`;
    const readHeaders = { cookie };
    const approvedHeaders = {
      cookie,
      origin: `http://127.0.0.1:${port}`,
      'x-agentic-os-approval': ctx.orchestration.approvalToken,
      'content-type': 'application/json',
    };

    const projARes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ name: 'WP5 Repo A', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projARes.status).toBe(201);
    const projA = (await projARes.json()) as { id: string };

    const otherDir = path.join(baseDir, 'other-proj');
    fs.mkdirSync(otherDir, { recursive: true });
    const projBRes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ name: 'WP5 Repo B', kind: 'code', description: '', rootPath: otherDir, tags: [] }),
    });
    expect(projBRes.status).toBe(201);
    const projB = (await projBRes.json()) as { id: string };

    const canonicalKey = canonicalRepositoryKey(repoDir);

    // 1. Create two independent worktrees on the SAME repo HEAD with DIFFERENT working contents for src/service.ts.
    const wtA = await ctx.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-wp5', handle: 'worker-a' });
    const wtB = await ctx.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-wp5', handle: 'worker-b' });
    expect(wtA.base).toMatch(/^[a-f0-9]{40}$/);
    expect(wtB.base).toMatch(/^[a-f0-9]{40}$/);
    expect(wtA.id).toBeTruthy();
    expect(wtB.id).toBeTruthy();
    expect(wtA.id).not.toBe(wtB.id);

    const wtALines = [
      'export const VERSION = 1;',
      'export function alpha() {',
      '  return "alpha-from-wt-a";',
      '}',
      'export function beta() {',
      '  return "beta";',
      '}',
      'export const FOOTER = "end-a";',
    ];
    const wtBLines = [
      'export const VERSION = 1;',
      'export function alpha() {',
      '  return "alpha-from-wt-b";',
      '}',
      'export function beta() {',
      '  return "beta";',
      '}',
      'export const FOOTER = "end-b";',
    ];
    const wtAContent = `${wtALines.join('\n')}\n`;
    const wtBContent = `${wtBLines.join('\n')}\n`;
    fs.writeFileSync(path.join(wtA.path, 'src/service.ts'), wtAContent, 'utf8');
    fs.writeFileSync(path.join(wtB.path, 'src/service.ts'), wtBContent, 'utf8');

    const scanA = await ctx.worktrees!.scan(wtA);
    const scanB = await ctx.worktrees!.scan(wtB);
    const entryA = scanA.entries.find((e) => e.path === 'src/service.ts')!;
    const entryB = scanB.entries.find((e) => e.path === 'src/service.ts')!;
    const diffA = await ctx.worktrees!.fileDiff(wtA, entryA);
    const diffB = await ctx.worktrees!.fileDiff(wtB, entryB);

    // BB-7: WorktreeService.fileDiff NEVER labels blob OID as headRef; exposes exact baseRef, afterBlobSha, afterSnapshotSha, worktreeId, canonical repositoryKey.
    expect(diffA.headRef).toBeUndefined();
    expect(diffB.headRef).toBeUndefined();
    expect(diffA.baseRef).toBe(wtA.base);
    expect(diffB.baseRef).toBe(wtB.base);
    expect(diffA.afterBlobSha).toBe(entryA.after);
    expect(diffB.afterBlobSha).toBe(entryB.after);
    expect(diffA.repositoryKey).toBe(canonicalKey);
    expect(diffB.repositoryKey).toBe(canonicalKey);
    expect(diffA.worktreeId).toBe(wtA.id);
    expect(diffB.worktreeId).toBe(wtB.id);
    expect(diffA.afterSnapshotSha).toBe(sha256Text(wtAContent));
    expect(diffB.afterSnapshotSha).toBe(sha256Text(wtBContent));
    expect(diffA.afterSnapshotSha).not.toBe(diffB.afterSnapshotSha);

    // 2. Async GET /api/files/diff returns canonical repositoryKey, exact baseRef, NO headRef, and exact working/staged afterSnapshotSha.
    const unstagedWorking = `${baseLines.join('\n')}\nexport const WORKING_EDIT = true;\n`;
    fs.writeFileSync(path.join(repoDir, 'src/service.ts'), unstagedWorking, 'utf8');
    const spatialDiffRes = await fetch(
      `${service.url}/api/files/diff?root=${encodeURIComponent(`project:${projA.id}`)}&path=${encodeURIComponent('src/service.ts')}`,
      { headers: readHeaders },
    );
    expect(spatialDiffRes.status).toBe(200);
    const spatialDiff = (await spatialDiffRes.json()) as {
      statusOk: boolean;
      repositoryKey?: string;
      baseRef?: string;
      headRef?: string;
      afterSnapshotSha?: string;
      fileSnapshotShas?: Record<string, string>;
    };
    expect(spatialDiff.statusOk).toBe(true);
    expect(spatialDiff.repositoryKey).toBe(canonicalKey);
    expect(spatialDiff.baseRef).toBe(baseSha);
    expect(spatialDiff.headRef).toBeUndefined();
    expect(spatialDiff.afterSnapshotSha).toBe(sha256Text(unstagedWorking));
    expect(spatialDiff.fileSnapshotShas?.['src/service.ts']).toBe(sha256Text(unstagedWorking));

    // Restore clean working tree in repoDir before upstream commit.
    fs.writeFileSync(path.join(repoDir, 'src/service.ts'), `${baseLines.join('\n')}\n`, 'utf8');

    const reviews = ctx.nativeHosts!.revisionReviews!;
    const getUserVersion = () =>
      Number((ctx.nativeHosts!.persistence!.db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    expect(getUserVersion()).toBe(4);
    expect(reviews.hasProvenanceColumns()).toBe(false);

    // 3. Reject symbolic 'HEAD' and cross-project review/annotation mismatches.
    expect(isSymbolicOrMissingRef('HEAD')).toBe(true);
    expect(isSymbolicOrMissingRef('HEAD~1')).toBe(true);
    expect(isSymbolicOrMissingRef(baseSha)).toBe(false);
    expect(() =>
      reviews.createAnnotation({
        projectId: projA.id,
        repositoryKey: canonicalKey,
        revisionRef: 'HEAD',
        filePath: 'src/service.ts',
        side: 'after',
        startLine: 1,
        endLine: 1,
        body: 'Symbolic ref must be rejected',
        authorKind: 'human',
        authorId: 'owner',
      }),
    ).toThrow(/symbolic|exact/i);

    const revBRes = await fetch(`${service.url}/api/native-hosts/swarm/reviews`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ projectId: projB.id, reviewerAgentId: 'agent_owner', targetRef: baseSha }),
    });
    expect(revBRes.status).toBe(200);
    const { review: reviewProjB } = (await revBRes.json()) as { review: { id: string } };
    expect(() =>
      reviews.createAnnotation({
        projectId: projA.id,
        repositoryKey: canonicalKey,
        revisionRef: baseSha,
        filePath: 'src/service.ts',
        side: 'base',
        startLine: 1,
        endLine: 1,
        body: 'Cross-project review FK must be rejected',
        authorKind: 'human',
        authorId: 'owner',
        reviewId: reviewProjB.id,
      }),
    ).toThrow(/project/i);

    // 4. Create annotations on Worktree A (after), Worktree B (after, on the SAME revisionRef wtA.base to prove snapshotSha + worktreeId isolation!), and Base side.
    const annWtA = reviews.createAnnotation({
      projectId: projA.id,
      repositoryKey: canonicalKey,
      revisionRef: wtA.base,
      snapshotSha: diffA.afterSnapshotSha,
      worktreeId: wtA.id,
      filePath: 'src/service.ts',
      side: 'after',
      startLine: 8,
      endLine: 8,
      lineAnchorContent: ['export const FOOTER = "end-a";'],
      body: 'Worktree A footer check',
      authorKind: 'human',
      authorId: 'owner',
    });
    const annWtB = reviews.createAnnotation({
      projectId: projA.id,
      repositoryKey: canonicalKey,
      revisionRef: wtA.base,
      snapshotSha: diffB.afterSnapshotSha,
      worktreeId: wtB.id,
      filePath: 'src/service.ts',
      side: 'after',
      startLine: 8,
      endLine: 8,
      lineAnchorContent: ['export const FOOTER = "end-b";'],
      body: 'Worktree B footer check — must stay isolated from Worktree A',
      authorKind: 'human',
      authorId: 'owner',
    });
    const annTamperedBase = reviews.createAnnotation({
      projectId: projA.id,
      repositoryKey: canonicalKey,
      revisionRef: baseSha,
      filePath: 'src/service.ts',
      side: 'base',
      startLine: 5,
      endLine: 6,
      lineAnchorContent: baseLines.slice(4, 6),
      body: 'Base beta() review (tested against tampered unchanged span)',
      authorKind: 'human',
      authorId: 'owner',
    });

    // 5. BB-7 strict unchanged verification: hunk-only/no-content or tampered content on an 'unchanged' span MUST NOT silently advance revision!
    const unverifiedUnchanged = reviews.reconcileRevisionShift({
      projectId: projA.id,
      repositoryKey: canonicalKey,
      previousRevisionRef: baseSha,
      nextRevisionRef: 'a'.repeat(40),
      filePath: 'src/service.ts',
      side: 'base',
      unifiedDiff: '@@ -8,1 +8,1 @@\n-export const FOOTER = "end";\n+export const FOOTER = "end2";\n',
      newLines: [...baseLines.slice(0, 4), 'export function beta_tampered() {', '  return "changed";', baseLines[6]!, 'export const FOOTER = "end2";'],
      reanchor: true,
      allowV7Migration: false,
    });
    expect(unverifiedUnchanged.reanchoredCount).toBe(0);
    expect(unverifiedUnchanged.outdatedMovedCount).toBe(1);
    expect(reviews.getAnnotation(annTamperedBase.id)?.status).toBe('outdated_moved');

    // 6. BB-5: Advance main branch (insert 2 lines at top + rename old-name.ts -> new-name.ts) and refresh Worktree A BEFORE provenance activation.
    const upstreamV2 = ['// upstream banner 1', '// upstream banner 2', ...baseLines];
    fs.writeFileSync(path.join(repoDir, 'src/service.ts'), `${upstreamV2.join('\n')}\n`, 'utf8');
    runGit(repoDir, ['mv', 'src/old-name.ts', 'src/new-name.ts']);
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'upstream shift + rename']);

    const refreshedA1 = await ctx.worktrees!.refresh(wtA, 'worker-a');
    expect(refreshedA1.base).not.toBe(wtA.base);

    // BB-5 CRITICAL: user_version MUST STILL BE 4 — ZERO automatic v7 escalation on ordinary refresh!
    expect(getUserVersion()).toBe(4);
    expect(reviews.hasProvenanceColumns()).toBe(false);

    // Worktree A's shifted annotation is marked outdated_moved (not silently escalated to v7).
    expect(reviews.getAnnotation(annWtA.id)?.status).toBe('outdated_moved');
    // Worktree B's annotation is COMPLETELY UNTOUCHED (isolated by snapshotSha!).
    const wtBAfterRefreshA = reviews.getAnnotation(annWtB.id)!;
    expect(wtBAfterRefreshA.status).toBe('open');
    expect(wtBAfterRefreshA.revisionRef).toBe(wtA.base);
    expect(wtBAfterRefreshA.snapshotSha).toBe(diffB.afterSnapshotSha);

    // Manual re-anchor BEFORE activation without allowV7Migration MUST throw CONFLICT (409).
    expect(() =>
      reviews.reanchorAnnotation(annWtA.id, {
        revisionRef: refreshedA1.base,
        startLine: 10,
        endLine: 10,
        lineAnchorContent: ['export const FOOTER = "end-a";'],
      }),
    ).toThrow(/provenance|activate/i);
    expect(getUserVersion()).toBe(4);

    // 7. Explicit owner provenance activation (`activateProvenanceStorage`) upgrades cleanly to v7,
    //    and subsequent manual + automatic verified shifts re-anchor seamlessly!
    const actRes = reviews.activateProvenanceStorage();
    expect(actRes.activated).toBe(true);
    expect(reviews.hasProvenanceColumns()).toBe(true);
    expect(getUserVersion()).toBe(7);

    const wtAV2Content = fs.readFileSync(path.join(wtA.path, 'src/service.ts'), 'utf8');
    const wtAV2Sha = sha256Text(wtAV2Content);
    const manualReanchored = reviews.reanchorAnnotation(annWtA.id, {
      revisionRef: refreshedA1.base,
      snapshotSha: wtAV2Sha,
      startLine: 10,
      endLine: 10,
      lineAnchorContent: ['export const FOOTER = "end-a";'],
    });
    expect(manualReanchored.status).toBe('open');
    expect(manualReanchored.revisionRef).toBe(refreshedA1.base);
    expect(manualReanchored.snapshotSha).toBe(wtAV2Sha);
    expect(manualReanchored.provenance?.originRevisionRef).toBe(wtA.base);
    expect(manualReanchored.provenance?.originStartLine).toBe(8);

    // Second upstream commit shifting another +1 line: now that provenance is active, refresh re-anchors seamlessly!
    const upstreamV3 = ['// upstream banner 0', ...upstreamV2];
    fs.writeFileSync(path.join(repoDir, 'src/service.ts'), `${upstreamV3.join('\n')}\n`, 'utf8');
    runGit(repoDir, ['add', 'src/service.ts']);
    runGit(repoDir, ['commit', '-m', 'upstream shift 2']);

    const refreshedA2 = await ctx.worktrees!.refresh(refreshedA1.worktree, 'worker-a');
    const annWtAAfter2 = reviews.getAnnotation(annWtA.id)!;
    expect(annWtAAfter2.status).toBe('open');
    expect(annWtAAfter2.revisionRef).toBe(refreshedA2.base);
    expect(annWtAAfter2.startLine).toBe(11);
    expect(annWtAAfter2.endLine).toBe(11);
    expect(annWtAAfter2.provenance?.originRevisionRef).toBe(wtA.base);
    expect(annWtAAfter2.provenance?.originStartLine).toBe(8);
    expect(annWtAAfter2.provenance?.reanchoredFromRef).toBe(refreshedA1.base);
    // Worktree B is STILL completely untouched!
    expect(reviews.getAnnotation(annWtB.id)?.revisionRef).toBe(wtA.base);
    expect(reviews.getAnnotation(annWtB.id)?.status).toBe('open');

    // 8. Blocking defect + owner waiver + follow-up issue linkage round-trip.
    const revARes = await fetch(`${service.url}/api/native-hosts/swarm/reviews`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ projectId: projA.id, reviewerAgentId: 'agent_owner', targetRef: refreshedA2.base }),
    });
    expect(revARes.status).toBe(200);
    const { review: reviewA } = (await revARes.json()) as { review: { id: string } };
    const blockingFinding = reviews.createFinding({
      reviewId: reviewA.id,
      severity: 'blocking_defect',
      criterionRef: 'BB-7',
      summary: 'Verify snapshot isolation',
      evidence: 'Observed snapshot boundary check',
      fileRange: { path: 'src/service.ts', startLine: 11, endLine: 11 },
    });
    const blockingAnn = reviews.createAnnotation({
      projectId: projA.id,
      repositoryKey: canonicalKey,
      revisionRef: refreshedA2.base,
      filePath: 'src/service.ts',
      side: 'base',
      startLine: 11,
      endLine: 11,
      body: 'Blocking review finding on service.ts',
      authorKind: 'human',
      authorId: 'owner',
      reviewId: reviewA.id,
      findingId: blockingFinding.id,
    });
    // Cannot route unwaived blocking_defect directly to Issues (409 CONFLICT).
    const unwaivedRouteRes = await fetch(`${service.url}/api/native-hosts/swarm/findings/${blockingFinding.id}/route-issue`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ annotationId: blockingAnn.id, revisionRef: refreshedA2.base, title: 'Must be blocked before waiver' }),
    });
    expect(unwaivedRouteRes.status).toBe(409);

    // Record owner waiver via HTTP, then follow-up issue linkage succeeds on the real Issues board.
    const waiverRes = await fetch(`${service.url}/api/native-hosts/swarm/decisions`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({
        projectId: projA.id,
        scope: 'artifact',
        targetIds: [blockingFinding.id],
        revisionRef: refreshedA2.base,
        decisionText: 'Owner waives blocking defect for follow-up tracking.',
        waivedFindingIds: [blockingFinding.id],
      }),
    });
    expect(waiverRes.status).toBe(200);
    const { decision: waiver } = (await waiverRes.json()) as { decision: { waivedFindingIds: string[] } };
    expect(waiver.waivedFindingIds).toContain(blockingFinding.id);

    const routedRes = await fetch(`${service.url}/api/native-hosts/swarm/findings/${blockingFinding.id}/route-issue`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({
        annotationId: blockingAnn.id,
        revisionRef: refreshedA2.base,
        title: 'Follow-up after owner waiver',
      }),
    });
    expect(routedRes.status).toBe(200);
    const { routeResult: routed } = (await routedRes.json()) as { routeResult: { routed: boolean; targetRef: string } };
    expect(routed.routed).toBe(true);
    expect(routed.targetRef).toBeTruthy();

    // 9. Client strict revision/snapshot filtering + no line clamping in CodeMirror!
    const allRecs: DiffAnnotationRecord[] = [
      reviews.getAnnotation(annWtA.id)!,
      reviews.getAnnotation(annWtB.id)!,
      reviews.getAnnotation(blockingAnn.id)!,
    ];
    const partForWtB = partitionAnnotationsForTarget(allRecs, {
      repositoryKey: canonicalKey,
      filePath: 'src/service.ts',
      side: 'after',
      afterSnapshotSha: diffB.afterSnapshotSha,
      baseRef: wtA.base,
      worktreeId: wtB.id,
    });
    expect(partForWtB.live.map((a) => a.id)).toEqual([annWtB.id]);
    expect(partForWtB.otherRevisions.map((a) => a.id)).toContain(annWtA.id);
    // Same snapshotSha with a DIFFERENT baseRef MUST NOT match as live!
    const partWrongBase = partitionAnnotationsForTarget(allRecs, {
      repositoryKey: canonicalKey,
      filePath: 'src/service.ts',
      side: 'after',
      afterSnapshotSha: diffB.afterSnapshotSha,
      baseRef: baseSha,
      worktreeId: wtB.id,
    });
    expect(partWrongBase.live).toEqual([]);

    // Out-of-bounds line number (L500 on a 3-line doc) MUST produce ZERO decorations (NEVER clamped!).
    const signalColors = compileTheme(builtinTheme('signal')!.appearance).editor;
    let edState = EditorState.create({
      doc: 'line 1\nline 2\nline 3\n',
      extensions: baseExtensions({
        path: 'src/service.ts',
        readOnly: false,
        onSave: () => undefined,
        colors: signalColors,
        annotations: { onMarkerClick: () => undefined },
      }),
    });
    edState = edState.update({
      effects: setEditorAnnotations.of({
        annotations: [{ ...allRecs[0]!, startLine: 500, endLine: 505, status: 'open' }],
        selectedId: null,
      }),
    }).state;
    const classes: string[] = [];
    for (const src of edState.facet(EditorView.decorations)) {
      if (typeof src === 'function') continue;
      src.between(0, edState.doc.length, (_f, _t, d) => {
        const cls = (d.spec.attributes as { class?: string } | undefined)?.class;
        if (cls) classes.push(cls);
      });
    }
    expect(classes.filter((c) => c.includes('cm-ann-line'))).toEqual([]);

    await ctx.worktrees!.discard({ path: refreshedA2.worktree.path, branch: refreshedA2.worktree.branch });
    await ctx.worktrees!.discard({ path: wtB.path, branch: wtB.branch });
  }, 60_000);

  it('Seam 4 HTTP routes: validates projectRel, defaults allowV7Migration to false on reconcile & reanchor, and activates v7 provenance explicitly via POST /annotations/activate-provenance', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp5-seam4-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src/app.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8');
    runGit(repoDir, ['init']);
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    const port = await freePort();
    let ctx!: AppContext;
    const service = await startServer({
      config: loadConfig({ port, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true, worktreePool: true },
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const pageKey = readPageKey(dataDir);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      cookie: `${pageCookieName(port)}=${pageKey}`,
      origin: `http://127.0.0.1:${port}`,
      'x-agentic-os-approval': ctx.orchestration.approvalToken,
    };
    const projRes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Seam 4 Project', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projRes.status).toBe(201);
    const proj = (await projRes.json()) as { id: string };
    const repoKey = canonicalRepositoryKey(repoDir);
    const wtSeam4 = await ctx.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-seam4', handle: 'worker-a' });
    const rev1 = wtSeam4.base;
    const snap1 = sha256Text('const a = 1;\nconst b = 2;\nconst c = 3;\n');
    const snap2 = sha256Text('// inserted header\nconst a = 1;\nconst b = 2;\nconst c = 3;\n');

    // 1. projectRel validation rejects traversal, leading slash/backslash, and NUL with 400 INVALID_INPUT.
    for (const badRel of ['../escape', '/abs/path', '\\win\\abs', 'bad\0rel']) {
      const badCreate = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: proj.id,
          repositoryKey: repoKey,
          revisionRef: rev1,
          filePath: 'src/app.ts',
          projectRel: badRel,
          side: 'after',
          startLine: 2,
          endLine: 2,
          body: 'Should fail validation',
        }),
      });
      expect(badCreate.status).toBe(400);
      const badJson = (await badCreate.json()) as { code?: string };
      expect(badJson.code).toBe('INVALID_INPUT');
    }

    // 2. Create annotation on repo-root project (server resolves projectRel='' -> conflicting caller projectRel returns 403!).
    const conflictingRelRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.id,
        repositoryKey: repoKey,
        revisionRef: rev1,
        filePath: 'src/app.ts',
        worktreeId: wtSeam4.id,
        projectRel: 'packages/core',
        side: 'after',
        startLine: 2,
        endLine: 2,
        body: 'Conflicting caller projectRel must be forbidden',
      }),
    });
    expect(conflictingRelRes.status).toBe(403);

    const createRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.id,
        repositoryKey: repoKey,
        revisionRef: rev1,
        filePath: 'src/app.ts',
        worktreeId: wtSeam4.id,
        side: 'after',
        startLine: 2,
        endLine: 2,
        snapshotSha: snap1,
        lineAnchorContent: ['const b = 2;'],
        body: 'Track line b across shift',
      }),
    });
    expect(createRes.status).toBe(200);
    const { annotation: created } = (await createRes.json()) as { annotation: { id: string; worktreeId?: string } };
    expect(created.worktreeId).toBe(wtSeam4.id);

    // Advance upstream repo commit so rev2 is a real commit before exercising HTTP reconcile while `created` is still open.
    fs.writeFileSync(path.join(repoDir, 'src/app.ts'), '// inserted header\nconst a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'shift lines']);
    const upstreamRev2 = runGit(repoDir, ['rev-parse', 'HEAD']);

    // 3. Reconcile rejects bad projectRel with 400 INVALID_INPUT.
    const badRec = await fetch(`${service.url}/api/native-hosts/swarm/annotations/reconcile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.id,
        repositoryKey: repoKey,
        previousRevisionRef: rev1,
        nextRevisionRef: upstreamRev2,
        filePath: 'src/app.ts',
        projectRel: '../nope',
        newContent: '// inserted header\nconst a = 1;\nconst b = 2;\nconst c = 3;\n',
      }),
    });
    expect(badRec.status).toBe(400);
    expect(((await badRec.json()) as { code?: string }).code).toBe('INVALID_INPUT');

    // 4. Reconcile with reanchor=true and omitted allowV7Migration MUST NOT auto-migrate to v7!
    const db = ctx.nativeHosts!.persistence!.db;
    const preUserVersion = (db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    expect(preUserVersion).toBeLessThan(7);

    const recNoV7 = await fetch(`${service.url}/api/native-hosts/swarm/annotations/reconcile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.id,
        repositoryKey: repoKey,
        previousRevisionRef: rev1,
        nextRevisionRef: upstreamRev2,
        filePath: 'src/app.ts',
        side: 'after',
        worktreeId: wtSeam4.id,
        previousSnapshotSha: snap1,
        nextSnapshotSha: snap2,
        previousContent: 'const a = 1;\nconst b = 2;\nconst c = 3;\n',
        newContent: '// inserted header\nconst a = 1;\nconst b = 2;\nconst c = 3;\n',
        reanchor: true,
      }),
    });
    expect(recNoV7.status).toBe(200);
    const recNoV7Body = (await recNoV7.json()) as { result: { provenanceActivationRequired?: boolean; reanchoredCount?: number } };
    expect(recNoV7Body.result.provenanceActivationRequired).toBe(true);
    expect(recNoV7Body.result.reanchoredCount ?? 0).toBe(0);
    expect((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBeLessThan(7);

    // Refresh wtSeam4 so rev2 is its actual registered worktree base with updated file bytes on disk!
    const refreshedSeam4 = await ctx.worktrees!.refresh(wtSeam4, 'worker-a');
    const rev2 = refreshedSeam4.base;

    // 5. PATCH /annotations/:id/reanchor with omitted allowV7Migration returns 409 CONFLICT without escalating to v7!
    const reanchorBlocked = await fetch(`${service.url}/api/native-hosts/swarm/annotations/${created.id}/reanchor`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        revisionRef: rev2,
        startLine: 3,
        endLine: 3,
        snapshotSha: snap2,
        lineAnchorContent: ['const b = 2;'],
      }),
    });
    expect(reanchorBlocked.status).toBe(409);
    expect((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBeLessThan(7);

    // 6. Explicit owner opt-in POST /annotations/activate-provenance activates v7 cleanly.
    const activateRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations/activate-provenance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(activateRes.status).toBe(200);
    const activateBody = (await activateRes.json()) as { activated: boolean; alreadyActive: boolean; schemaVersion: number };
    expect(activateBody).toMatchObject({ activated: true, alreadyActive: false, schemaVersion: 7 });
    expect((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(7);

    // 7. After explicit activation, PATCH /reanchor succeeds with full origin provenance!
    const reanchorOk = await fetch(`${service.url}/api/native-hosts/swarm/annotations/${created.id}/reanchor`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        revisionRef: rev2,
        startLine: 3,
        endLine: 3,
        snapshotSha: snap2,
        lineAnchorContent: ['const b = 2;'],
      }),
    });
    expect(reanchorOk.status).toBe(200);
    const reanchored = ((await reanchorOk.json()) as {
      annotation: {
        status: string;
        revisionRef: string;
        startLine: number;
        snapshotSha?: string;
        provenance?: { originRevisionRef: string; originStartLine: number };
      };
    }).annotation;
    expect(reanchored.status).toBe('open');
    expect(reanchored.revisionRef).toBe(rev2);
    expect(reanchored.startLine).toBe(3);
    expect(reanchored.snapshotSha).toBe(snap2);
    expect(reanchored.provenance?.originRevisionRef).toBe(rev1);
    expect(reanchored.provenance?.originStartLine).toBe(2);
    await ctx.worktrees!.discard({ path: refreshedSeam4.worktree.path, branch: refreshedSeam4.worktree.branch });

    // 8. P1-2 Monorepo subdirectory boundary enforcement (server resolves projectRel even when caller omits it!).
    const monoDir = path.join(baseDir, 'monorepo');
    const appSubDir = path.join(monoDir, 'packages', 'app');
    const secretSubDir = path.join(monoDir, 'packages', 'secret');
    fs.mkdirSync(appSubDir, { recursive: true });
    fs.mkdirSync(secretSubDir, { recursive: true });
    fs.writeFileSync(path.join(appSubDir, 'index.ts'), 'export const app = 1;\n', 'utf8');
    fs.writeFileSync(path.join(secretSubDir, 'foo.ts'), 'export const secret = 2;\n', 'utf8');
    runGit(monoDir, ['init']);
    runGit(monoDir, ['add', '.']);
    runGit(monoDir, ['commit', '-m', 'monorepo init']);
    const monoRev1 = runGit(monoDir, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(appSubDir, 'index.ts'), '// shift\nexport const app = 1;\n', 'utf8');
    runGit(monoDir, ['add', '.']);
    runGit(monoDir, ['commit', '-m', 'monorepo shift']);
    const monoRev2 = runGit(monoDir, ['rev-parse', 'HEAD']);
    const monoRepoKey = canonicalRepositoryKey(monoDir);

    const monoProjRes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Monorepo App Subdir', kind: 'code', description: '', rootPath: appSubDir, tags: [] }),
    });
    expect(monoProjRes.status).toBe(201);
    const monoProj = (await monoProjRes.json()) as { id: string };

    // Omitted projectRel MUST STILL block sibling subproject packages/secret/foo.ts (403) on BOTH create and reconcile!
    const siblingCreate = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: monoProj.id,
        repositoryKey: monoRepoKey,
        revisionRef: monoRev1,
        filePath: 'packages/secret/foo.ts',
        side: 'after',
        startLine: 1,
        endLine: 1,
        body: 'Must be blocked across monorepo sibling boundary',
      }),
    });
    expect(siblingCreate.status).toBe(403);

    const siblingReconcile = await fetch(`${service.url}/api/native-hosts/swarm/annotations/reconcile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: monoProj.id,
        repositoryKey: monoRepoKey,
        previousRevisionRef: monoRev1,
        nextRevisionRef: monoRev2,
        filePath: 'packages/secret/foo.ts',
        newContent: 'export const secret = 2;\n',
      }),
    });
    expect(siblingReconcile.status).toBe(403);

    // Unrelated repositoryKey MUST be refused (403)!
    const unrelatedRepoRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: monoProj.id,
        repositoryKey: repoKey,
        revisionRef: monoRev1,
        filePath: 'packages/app/index.ts',
        side: 'after',
        startLine: 1,
        endLine: 1,
        body: 'Unrelated repository key must be rejected',
      }),
    });
    expect(unrelatedRepoRes.status).toBe(403);

    // Conflicting caller-supplied projectRel ('packages/secret' or '') MUST be refused (403)!
    for (const wrongRel of ['packages/secret', '']) {
      const wrongRelRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: monoProj.id,
          repositoryKey: monoRepoKey,
          revisionRef: monoRev1,
          filePath: 'packages/app/index.ts',
          projectRel: wrongRel,
          side: 'after',
          startLine: 1,
          endLine: 1,
          body: 'Conflicting projectRel must be rejected',
        }),
      });
      expect(wrongRelRes.status).toBe(403);
    }

    // Omitted projectRel ALLOWS packages/app/index.ts on BOTH create (base at monoRev1 + after at HEAD monoRev2) and reconcile!
    const validSubdirCreate = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: monoProj.id,
        repositoryKey: monoRepoKey,
        revisionRef: monoRev2,
        filePath: 'packages/app/index.ts',
        side: 'after',
        startLine: 2,
        endLine: 2,
        lineAnchorContent: ['export const app = 1;'],
        body: 'Valid monorepo app note',
      }),
    });
    expect(validSubdirCreate.status).toBe(200);

    const validSubdirReconcile = await fetch(`${service.url}/api/native-hosts/swarm/annotations/reconcile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: monoProj.id,
        repositoryKey: monoRepoKey,
        previousRevisionRef: monoRev1,
        nextRevisionRef: monoRev2,
        filePath: 'packages/app/index.ts',
        previousContent: 'export const app = 1;\n',
        newContent: '// shift\nexport const app = 1;\n',
        reanchor: true,
      }),
    });
    expect(validSubdirReconcile.status).toBe(200);
  }, 60_000);

  it('BB-5 + BB-7 r3 closure: isolates identical bytes + same baseRef across Worktree A & B, skips missing previousSnapshotSha & legacy snapshotless notes, rejects mutable branch refs over HTTP, and proves UI provenance activation modal cancel/confirm/second-reanchor route flow', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp5-r3-bb57-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

    const baseLines = ['export const A = 1;', 'export const TARGET = 2;', 'export const Z = 3;'];
    fs.writeFileSync(path.join(repoDir, 'src/identical.ts'), `${baseLines.join('\n')}\n`, 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src/untouched.ts'), 'export const untouched = true;\n', 'utf8');
    runGit(repoDir, ['init', '-b', 'main']);
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'base']);

    const port = await freePort();
    let ctx!: AppContext;
    const service = await startServer({
      config: loadConfig({ port, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true, orchestration: true },
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const pageKey = readPageKey(dataDir);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      cookie: `${pageCookieName(port)}=${pageKey}`,
      origin: `http://127.0.0.1:${port}`,
      'x-agentic-os-approval': ctx.orchestration.approvalToken,
    };

    const projRes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'BB57 R3 Repo', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projRes.status).toBe(201);
    const proj = (await projRes.json()) as { id: string };
    const canonicalKey = canonicalRepositoryKey(repoDir);
    const db = ctx.nativeHosts!.persistence!.db;
    const getUserVersion = () => Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    expect(getUserVersion()).toBe(4);

    // 1. Two independent worktrees pinned to the EXACT SAME baseRef with IDENTICAL modified file bytes in src/identical.ts.
    const wtA = await ctx.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-r3', handle: 'worker-a' });
    const wtBRaw = await ctx.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-r3', handle: 'worker-b' });
    const wtB = ctx.worktrees!.setBase(wtBRaw, wtA.base);
    expect(wtA.base).toBe(wtB.base);
    expect(wtA.id).toBeTruthy();
    expect(wtB.id).toBeTruthy();
    expect(wtA.id).not.toBe(wtB.id);

    const identicalEdited = `${baseLines.join('\n')}\nexport const SHARED_EDIT = "identical-in-both";\n`;
    fs.writeFileSync(path.join(wtA.path, 'src/identical.ts'), identicalEdited, 'utf8');
    fs.writeFileSync(path.join(wtB.path, 'src/identical.ts'), identicalEdited, 'utf8');
    const sharedSnap = sha256Text(identicalEdited);
    const untouchedSnap = sha256Text('export const untouched = true;\n');

    // 2. Mutable branch names and invalid refs MUST be refused (400 INVALID_INPUT) over HTTP on create & reconcile.
    for (const badRef of ['main', 'feature/foo', 'refs/heads/main', 'HEAD', 'HEAD~1']) {
      expect(isExactImmutableRevisionRef(badRef)).toBe(false);
      const badCreate = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: proj.id,
          repositoryKey: canonicalKey,
          revisionRef: badRef,
          filePath: 'src/identical.ts',
          side: 'after',
          startLine: 2,
          endLine: 2,
          body: 'Mutable ref must be rejected',
        }),
      });
      expect(badCreate.status).toBe(400);
      expect(((await badCreate.json()) as { code?: string }).code).toBe('INVALID_INPUT');

      const badRec = await fetch(`${service.url}/api/native-hosts/swarm/annotations/reconcile`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: proj.id,
          repositoryKey: canonicalKey,
          previousRevisionRef: badRef,
          nextRevisionRef: wtA.base,
          filePath: 'src/identical.ts',
          newContent: identicalEdited,
        }),
      });
      expect(badRec.status).toBe(400);
      expect(((await badRec.json()) as { code?: string }).code).toBe('INVALID_INPUT');
    }

    // 3. Create annotations via HTTP for Worktree A, Worktree B (IDENTICAL bytes & baseRef!), untouched file, and legacy snapshotless note.
    const createViaHttp = async (payload: Record<string, unknown>): Promise<DiffAnnotationRecord> => {
      const res = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { annotation: DiffAnnotationRecord }).annotation;
    };

    const annA = await createViaHttp({
      projectId: proj.id,
      repositoryKey: canonicalKey,
      revisionRef: wtA.base,
      snapshotSha: sharedSnap,
      worktreeId: wtA.id,
      filePath: 'src/identical.ts',
      side: 'after',
      startLine: 4,
      endLine: 4,
      lineAnchorContent: ['export const SHARED_EDIT = "identical-in-both";'],
      body: 'Worktree A note on identical bytes',
    });
    const annB = await createViaHttp({
      projectId: proj.id,
      repositoryKey: canonicalKey,
      revisionRef: wtB.base,
      snapshotSha: sharedSnap,
      worktreeId: wtB.id,
      filePath: 'src/identical.ts',
      side: 'after',
      startLine: 4,
      endLine: 4,
      lineAnchorContent: ['export const SHARED_EDIT = "identical-in-both";'],
      body: 'Worktree B note on identical bytes',
    });
    const annUntouched = await createViaHttp({
      projectId: proj.id,
      repositoryKey: canonicalKey,
      revisionRef: wtA.base,
      snapshotSha: untouchedSnap,
      worktreeId: wtA.id,
      filePath: 'src/untouched.ts',
      side: 'after',
      startLine: 1,
      endLine: 1,
      lineAnchorContent: ['export const untouched = true;'],
      body: 'Untouched file outside changed-files snapshot map',
    });
    // Seed a pre-existing legacy snapshotless row directly in SQLite (pre-R3-3 historical data, never auto-migrated).
    const annLegacy = ctx.nativeHosts!.revisionReviews!.createAnnotation({
      projectId: proj.id,
      repositoryKey: canonicalKey,
      revisionRef: wtA.base,
      filePath: 'src/identical.ts',
      side: 'after',
      startLine: 4,
      endLine: 4,
      lineAnchorContent: ['export const SHARED_EDIT = "identical-in-both";'],
      body: 'Legacy snapshotless note',
      authorKind: 'human',
      authorId: 'owner',
    });

    // Verify GET /annotations durably hydrates worktreeId with ZERO schema escalation (still v4!).
    expect(getUserVersion()).toBe(4);
    const listRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations?projectId=${encodeURIComponent(proj.id)}`, {
      headers: { cookie: headers.cookie! },
    });
    expect(listRes.status).toBe(200);
    const listed = ((await listRes.json()) as { annotations: DiffAnnotationRecord[] }).annotations;
    expect(listed.find((a) => a.id === annA.id)?.worktreeId).toBe(wtA.id);
    expect(listed.find((a) => a.id === annB.id)?.worktreeId).toBe(wtB.id);
    expect(listed.find((a) => a.id === annLegacy.id)?.worktreeId).toBeUndefined();

    // 4. UI live-anchor partitioning: Worktree A sees ONLY annA (never annB with identical bytes, never legacy snapshotless on dirty diff!).
    const fileNotes = listed.filter((a) => a.filePath === 'src/identical.ts');
    const partA = partitionAnnotationsForTarget(fileNotes, {
      repositoryKey: canonicalKey,
      filePath: 'src/identical.ts',
      side: 'after',
      baseRef: wtA.base,
      afterSnapshotSha: sharedSnap,
      worktreeId: wtA.id,
    });
    expect(partA.live.map((a) => a.id)).toEqual([annA.id]);
    expect(partA.otherRevisions.map((a) => a.id).sort()).toEqual([annB.id, annLegacy.id].sort());

    const partB = partitionAnnotationsForTarget(fileNotes, {
      repositoryKey: canonicalKey,
      filePath: 'src/identical.ts',
      side: 'after',
      baseRef: wtB.base,
      afterSnapshotSha: sharedSnap,
      worktreeId: wtB.id,
    });
    expect(partB.live.map((a) => a.id)).toEqual([annB.id]);
    expect(partB.otherRevisions.map((a) => a.id).sort()).toEqual([annA.id, annLegacy.id].sort());

    // 5. BB-5 UI modal + real HTTP route boundary: cancel leaves user_version < 7; confirm activates v7 once & completes re-anchor; second re-anchor needs no prompt!
    const httpReanchor = async (id: string, body: Record<string, unknown>) => {
      const r = await fetch(`${service.url}/api/native-hosts/swarm/annotations/${encodeURIComponent(id)}/reanchor`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(body),
      });
      const json = (await r.json()) as { annotation?: DiffAnnotationRecord; error?: string; code?: string };
      if (!r.ok) {
        throw new ApiError(json.error ?? `HTTP ${r.status}`, r.status, json.code, undefined, json);
      }
      return { annotation: json.annotation! };
    };
    let activateCalls = 0;
    const httpActivate = async () => {
      activateCalls++;
      const r = await fetch(`${service.url}/api/native-hosts/swarm/annotations/activate-provenance`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      const json = (await r.json()) as { activated: boolean; alreadyActive: boolean; schemaVersion: number; error?: string };
      if (!r.ok) {
        throw new ApiError(json.error ?? `HTTP ${r.status}`, r.status);
      }
      return json;
    };

    // Advance upstream by inserting 2 lines into src/identical.ts ONLY (src/untouched.ts stays absent from previousFileSnapshots).
    fs.writeFileSync(path.join(repoDir, 'src/identical.ts'), `// top 1\n// top 2\n${baseLines.join('\n')}\n`, 'utf8');
    runGit(repoDir, ['add', 'src/identical.ts']);
    runGit(repoDir, ['commit', '-m', 'upstream shift']);
    const refreshedA1 = await ctx.worktrees!.refresh(wtA, 'worker-a');

    // Refresh BEFORE activation left user_version === 4, marked ONLY annA outdated_moved, and left annB (identical bytes!), annUntouched, and annLegacy 100% untouched!
    expect(getUserVersion()).toBe(4);
    expect(ctx.nativeHosts!.revisionReviews!.getAnnotation(annA.id)?.status).toBe('outdated_moved');
    expect(ctx.nativeHosts!.revisionReviews!.getAnnotation(annB.id)).toMatchObject({
      status: 'open',
      revisionRef: wtB.base,
      startLine: 4,
      worktreeId: wtB.id,
    });
    expect(ctx.nativeHosts!.revisionReviews!.getAnnotation(annUntouched.id)).toMatchObject({
      status: 'open',
      revisionRef: wtA.base,
      startLine: 1,
      worktreeId: wtA.id,
    });
    expect(ctx.nativeHosts!.revisionReviews!.getAnnotation(annLegacy.id)).toMatchObject({
      status: 'open',
      revisionRef: wtA.base,
      startLine: 4,
    });

    const postRefreshAContent = fs.readFileSync(path.join(wtA.path, 'src/identical.ts'), 'utf8');
    const postRefreshASnap = sha256Text(postRefreshAContent);
    const pendingReanchorInput = {
      revisionRef: refreshedA1.base,
      startLine: 6,
      endLine: 6,
      snapshotSha: postRefreshASnap,
      lineAnchorContent: ['export const SHARED_EDIT = "identical-in-both";'],
    };

    // First re-anchor attempt detects provenance activation required -> modal opens, Cancel leaves schema < 7 & annotation intact!
    const gateAttempt1 = await attemptReanchorWithProvenanceGate(annA, pendingReanchorInput, {
      provenanceActive: undefined,
      reanchorFn: (id, body) => httpReanchor(id, body as unknown as Record<string, unknown>),
    });
    expect(gateAttempt1.status).toBe('activation_required');
    expect(activateCalls).toBe(0);
    expect(getUserVersion()).toBe(4);
    expect(ctx.nativeHosts!.revisionReviews!.getAnnotation(annA.id)?.status).toBe('outdated_moved');

    // Owner confirms modal -> calls POST /activate-provenance once -> upgrades to v7 -> completes pending PATCH /reanchor with full provenance & preserved worktreeId!
    const confirmOutcome = await confirmProvenanceAndCompleteReanchor(
      { annotation: annA, input: pendingReanchorInput },
      {
        activateFn: httpActivate,
        reanchorFn: (id, body) => httpReanchor(id, body as unknown as Record<string, unknown>),
      },
    );
    expect(confirmOutcome.activated).toBe(true);
    expect(confirmOutcome.schemaVersion).toBe(7);
    expect(activateCalls).toBe(1);
    expect(getUserVersion()).toBe(7);
    expect(confirmOutcome.annotation).toMatchObject({
      id: annA.id,
      status: 'open',
      revisionRef: refreshedA1.base,
      startLine: 6,
      endLine: 6,
      snapshotSha: postRefreshASnap,
      worktreeId: wtA.id,
      provenance: {
        originRevisionRef: wtA.base,
        originStartLine: 4,
        originEndLine: 4,
      },
    });

    // Second re-anchor succeeds immediately with ZERO modal prompt and ZERO extra /activate-provenance calls!
    const secondAttempt = await attemptReanchorWithProvenanceGate(
      confirmOutcome.annotation!,
      {
        revisionRef: refreshedA1.base,
        startLine: 6,
        endLine: 6,
        snapshotSha: postRefreshASnap,
        lineAnchorContent: ['export const SHARED_EDIT = "identical-in-both";'],
      },
      {
        provenanceActive: true,
        reanchorFn: (id, body) => httpReanchor(id, body as unknown as Record<string, unknown>),
      },
    );
    expect(secondAttempt.status).toBe('reanchored');
    expect(activateCalls).toBe(1);
    expect(secondAttempt.annotation?.worktreeId).toBe(wtA.id);

    // Also verify mutable branch name on PATCH /reanchor returns 400 INVALID_INPUT over HTTP.
    const badPatchRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations/${encodeURIComponent(annA.id)}/reanchor`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ revisionRef: 'main', startLine: 6, endLine: 6 }),
    });
    expect(badPatchRes.status).toBe(400);
    expect(((await badPatchRes.json()) as { code?: string }).code).toBe('INVALID_INPUT');

    await ctx.worktrees!.discard({ path: refreshedA1.worktree.path, branch: refreshedA1.worktree.branch });
    await ctx.worktrees!.discard({ path: wtB.path, branch: wtB.branch });
  }, 60_000);

  it('R3-3 RED/GREEN mounted-app boundary: verifies actual immutable commit OID, registered worktree, file snapshot digest, and line content on create & manual re-anchor with zero provenance rewrite on refusal', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-r3-3-anchor-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoA = path.join(baseDir, 'repo-a');
    const repoB = path.join(baseDir, 'repo-b');
    fs.mkdirSync(path.join(repoA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoB, 'src'), { recursive: true });

    const baseV1Lines = [
      'export const STEP = 1;',
      'export function compute(x: number) {',
      '  return x * 2;',
      '}',
    ];
    const baseV1Text = `${baseV1Lines.join('\n')}\n`;
    fs.writeFileSync(path.join(repoA, 'src/calc.ts'), baseV1Text, 'utf8');
    runGit(repoA, ['init', '-b', 'main']);
    runGit(repoA, ['add', '.']);
    runGit(repoA, ['commit', '-m', 'v1']);
    const revA1 = runGit(repoA, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(repoB, 'src/calc.ts'), 'export const OTHER_REPO = true;\n', 'utf8');
    runGit(repoB, ['init', '-b', 'main']);
    runGit(repoB, ['add', '.']);
    runGit(repoB, ['commit', '-m', 'other repo init']);

    const port = await freePort();
    let ctx!: AppContext;
    const service = await startServer({
      config: loadConfig({ port, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true, orchestration: true },
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const pageKey = readPageKey(dataDir);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      cookie: `${pageCookieName(port)}=${pageKey}`,
      origin: `http://127.0.0.1:${port}`,
      'x-agentic-os-approval': ctx.orchestration.approvalToken,
    };

    const projARes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'R3-3 Repo A', kind: 'code', description: '', rootPath: repoA, tags: [] }),
    });
    expect(projARes.status).toBe(201);
    const projA = (await projARes.json()) as { id: string };

    const projBRes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'R3-3 Repo B', kind: 'code', description: '', rootPath: repoB, tags: [] }),
    });
    expect(projBRes.status).toBe(201);

    const repoAKey = canonicalRepositoryKey(repoA);
    const reviews = ctx.nativeHosts!.revisionReviews!;

    // Create 2 registered worktrees in Repo A + 1 registered worktree in Repo B.
    const wtA1 = await ctx.worktrees!.ensure({ projectRoot: repoA, teamKey: 'team-r33', handle: 'worker-1' });
    const wtA2 = await ctx.worktrees!.ensure({ projectRoot: repoA, teamKey: 'team-r33', handle: 'worker-2' });
    const wtOtherRepo = await ctx.worktrees!.ensure({ projectRoot: repoB, teamKey: 'team-r33', handle: 'worker-b' });

    const wtA1Content = [
      'export const STEP = 1;',
      'export function compute(x: number) {',
      '  return x * 3; // wtA1',
      '}',
    ].join('\n') + '\n';
    const wtA2Content = [
      'export const STEP = 1;',
      'export function compute(x: number) {',
      '  return x * 4; // wtA2',
      '}',
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(wtA1.path, 'src/calc.ts'), wtA1Content, 'utf8');
    fs.writeFileSync(path.join(wtA2.path, 'src/calc.ts'), wtA2Content, 'utf8');
    const wtA1Snap = sha256Text(wtA1Content);
    const wtA2Snap = sha256Text(wtA2Content);

    const postCreate = (payload: Record<string, unknown>) =>
      fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

    const patchReanchor = (id: string, payload: Record<string, unknown>) =>
      fetch(`${service.url}/api/native-hosts/swarm/annotations/${encodeURIComponent(id)}/reanchor`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(payload),
      });

    const countAll = () => reviews.listAnnotations({ projectId: projA.id }).length;
    expect(countAll()).toBe(0);

    // 2. Nonexistent 40-char commit OID -> refused (409), zero persisted.
    const nonexistentOid = 'f'.repeat(40);
    const resNonexistent = await postCreate({
      projectId: projA.id,
      repositoryKey: repoAKey,
      revisionRef: nonexistentOid,
      worktreeId: wtA1.id,
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 3,
      endLine: 3,
      body: 'Nonexistent commit must fail',
    });
    expect(resNonexistent.status).toBe(409);
    expect(countAll()).toBe(0);

    // 3. Ambiguous / abbreviated 7-char and 17-char hex prefixes -> refused (400 INVALID_INPUT), zero persisted.
    for (const abbrev of [wtA1.base.slice(0, 7), wtA1.base.slice(0, 17)]) {
      const resAbbrev = await postCreate({
        projectId: projA.id,
        repositoryKey: repoAKey,
        revisionRef: abbrev,
        worktreeId: wtA1.id,
        filePath: 'src/calc.ts',
        side: 'after',
        startLine: 3,
        endLine: 3,
        body: 'Abbreviated hex must fail',
      });
      expect(resAbbrev.status).toBe(400);
      expect(((await resAbbrev.json()) as { code?: string }).code).toBe('INVALID_INPUT');
    }
    expect(countAll()).toBe(0);

    // 4. Wrong / unregistered / other-repo worktreeId -> refused (403 FORBIDDEN), zero persisted.
    for (const badWtId of ['wt_unregistered_fake', wtOtherRepo.id]) {
      const resBadWt = await postCreate({
        projectId: projA.id,
        repositoryKey: repoAKey,
        revisionRef: wtA1.base,
        worktreeId: badWtId,
        filePath: 'src/calc.ts',
        side: 'after',
        startLine: 3,
        endLine: 3,
        body: 'Wrong or unregistered worktree must fail',
      });
      expect(resBadWt.status).toBe(403);
    }
    expect(countAll()).toBe(0);

    // 5. Claimed snapshotSha mismatch vs actual file bytes (both after and base) -> refused (409), zero persisted.
    const resBadSnapAfter = await postCreate({
      projectId: projA.id,
      repositoryKey: repoAKey,
      revisionRef: wtA1.base,
      worktreeId: wtA1.id,
      snapshotSha: wtA2Snap, // wtA2's bytes claimed against wtA1!
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 3,
      endLine: 3,
      body: 'Mismatched after snapshotSha must fail',
    });
    expect(resBadSnapAfter.status).toBe(409);

    const resBadSnapBase = await postCreate({
      projectId: projA.id,
      repositoryKey: repoAKey,
      revisionRef: revA1,
      snapshotSha: 'e'.repeat(64),
      filePath: 'src/calc.ts',
      side: 'base',
      startLine: 3,
      endLine: 3,
      body: 'Mismatched base snapshotSha must fail',
    });
    expect(resBadSnapBase.status).toBe(409);
    expect(countAll()).toBe(0);

    // 6. Claimed lineAnchorContent / lineAnchorSha mismatch (409) and out-of-range lines (400) -> refused, zero persisted.
    const resBadLines = await postCreate({
      projectId: projA.id,
      repositoryKey: repoAKey,
      revisionRef: wtA1.base,
      worktreeId: wtA1.id,
      snapshotSha: wtA1Snap,
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 3,
      endLine: 3,
      lineAnchorContent: ['  return x * 999; // forged'],
      body: 'Mismatched line content must fail',
    });
    expect(resBadLines.status).toBe(409);

    const resBadAnchorSha = await postCreate({
      projectId: projA.id,
      repositoryKey: repoAKey,
      revisionRef: wtA1.base,
      worktreeId: wtA1.id,
      snapshotSha: wtA1Snap,
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 3,
      endLine: 3,
      lineAnchorSha: 'd'.repeat(64),
      body: 'Mismatched lineAnchorSha must fail',
    });
    expect(resBadAnchorSha.status).toBe(409);

    const resOobLines = await postCreate({
      projectId: projA.id,
      repositoryKey: repoAKey,
      revisionRef: wtA1.base,
      worktreeId: wtA1.id,
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 99,
      endLine: 100,
      body: 'Out-of-range lines must fail',
    });
    expect(resOobLines.status).toBe(400);
    expect(((await resOobLines.json()) as { code?: string }).code).toBe('INVALID_INPUT');
    expect(countAll()).toBe(0);

    // 1. Valid full 40-char commit OID + registered worktree + matching digest & lines -> succeeds (200) with canonical verified fields!
    const resValidWt1 = await postCreate({
      projectId: projA.id,
      repositoryKey: repoAKey,
      revisionRef: wtA1.base.toUpperCase(),
      worktreeId: wtA1.id,
      snapshotSha: wtA1Snap,
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 3,
      endLine: 3,
      lineAnchorContent: ['  return x * 3; // wtA1'],
      body: 'Verified wtA1 line 3 note',
    });
    expect(resValidWt1.status).toBe(200);
    const { annotation: annWt1 } = (await resValidWt1.json()) as { annotation: DiffAnnotationRecord };
    expect(annWt1.revisionRef).toBe(wtA1.base.toLowerCase());
    expect(annWt1.worktreeId).toBe(wtA1.id);
    expect(annWt1.snapshotSha).toBe(wtA1Snap);
    expect(annWt1.lineAnchorSha).toMatch(/^[0-9a-f]{64}$/);

    // Also verify valid base-side creation against revA1.
    const resValidBase = await postCreate({
      projectId: projA.id,
      repositoryKey: repoAKey,
      revisionRef: revA1,
      filePath: 'src/calc.ts',
      side: 'base',
      startLine: 3,
      endLine: 3,
      lineAnchorContent: ['  return x * 2;'],
      body: 'Verified base commit note',
    });
    expect(resValidBase.status).toBe(200);
    const { annotation: annBase } = (await resValidBase.json()) as { annotation: DiffAnnotationRecord };
    expect(annBase.revisionRef).toBe(revA1);
    expect(countAll()).toBe(2);

    // Advance Repo A main commit (v2 shifts lines by +2), refresh ONLY wtA1 (so wtA2 stays stale at old base!).
    const baseV2Lines = ['// banner 1', '// banner 2', ...baseV1Lines];
    fs.writeFileSync(path.join(repoA, 'src/calc.ts'), `${baseV2Lines.join('\n')}\n`, 'utf8');
    runGit(repoA, ['add', 'src/calc.ts']);
    runGit(repoA, ['commit', '-m', 'v2 shift']);
    const revA2 = runGit(repoA, ['rev-parse', 'HEAD']);

    // Stale project working-tree 'after' claim against old commit revA1 (when HEAD is now revA2) -> refused (409)!
    const resStaleWorking = await postCreate({
      projectId: projA.id,
      repositoryKey: repoAKey,
      revisionRef: revA1,
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 1,
      endLine: 1,
      body: 'Stale working-tree base claim must fail',
    });
    expect(resStaleWorking.status).toBe(409);

    const refreshedWt1 = await ctx.worktrees!.refresh(wtA1, 'worker-1');
    expect(refreshedWt1.base).not.toBe(wtA1.base);

    // Stale worktree claim on create: wtA1 now has base=refreshedWt1.base, so claiming old wtA1.base MUST fail (409)!
    const resStaleWtCreate = await postCreate({
      projectId: projA.id,
      repositoryKey: repoAKey,
      revisionRef: wtA1.base,
      worktreeId: wtA1.id,
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 5,
      endLine: 5,
      body: 'Stale worktree base on create must fail',
    });
    expect(resStaleWtCreate.status).toBe(409);
    expect(countAll()).toBe(2);

    // Activate v7 provenance so valid re-anchors can proceed, then prove EVERY invalid/stale PATCH /reanchor is refused with ZERO provenance rewrite!
    reviews.activateProvenanceStorage();
    const beforeStaleReanchor = reviews.getAnnotation(annWt1.id)!;
    const wt1V2Content = fs.readFileSync(path.join(wtA1.path, 'src/calc.ts'), 'utf8');
    const wt1V2Snap = sha256Text(wt1V2Content);

    // 7a. Nonexistent annotation ID -> 404.
    expect((await patchReanchor('ann_does_not_exist', { revisionRef: refreshedWt1.base, startLine: 5, endLine: 5 })).status).toBe(404);

    // 7b. Nonexistent 40-char commit OID -> 409.
    expect((await patchReanchor(annWt1.id, { revisionRef: nonexistentOid, startLine: 5, endLine: 5 })).status).toBe(409);

    // 7c. Abbreviated 7-char hex prefix -> 400.
    expect((await patchReanchor(annWt1.id, { revisionRef: refreshedWt1.base.slice(0, 7), startLine: 5, endLine: 5 })).status).toBe(400);

    // 7d. Wrong / unregistered / other-repo worktreeId -> 403.
    expect((await patchReanchor(annWt1.id, { revisionRef: refreshedWt1.base, worktreeId: 'wt_fake_nope', startLine: 5, endLine: 5 })).status).toBe(403);
    expect((await patchReanchor(annWt1.id, { revisionRef: refreshedWt1.base, worktreeId: wtOtherRepo.id, startLine: 5, endLine: 5 })).status).toBe(403);

    // 7e. Stale worktree base (wtA2 is still at old base, NOT refreshedWt1.base!) -> 409.
    expect((await patchReanchor(annWt1.id, { revisionRef: refreshedWt1.base, worktreeId: wtA2.id, startLine: 5, endLine: 5 })).status).toBe(409);

    // 7f. Mismatched snapshotSha -> 409.
    expect((await patchReanchor(annWt1.id, { revisionRef: refreshedWt1.base, snapshotSha: wtA2Snap, startLine: 5, endLine: 5 })).status).toBe(409);

    // 7g. Mismatched lineAnchorContent & lineAnchorSha -> 409; out-of-range lines -> 400.
    expect((await patchReanchor(annWt1.id, { revisionRef: refreshedWt1.base, snapshotSha: wt1V2Snap, startLine: 5, endLine: 5, lineAnchorContent: ['  return x * 999;'] })).status).toBe(409);
    expect((await patchReanchor(annWt1.id, { revisionRef: refreshedWt1.base, snapshotSha: wt1V2Snap, startLine: 5, endLine: 5, lineAnchorSha: 'c'.repeat(64) })).status).toBe(409);
    expect((await patchReanchor(annWt1.id, { revisionRef: refreshedWt1.base, snapshotSha: wt1V2Snap, startLine: 50, endLine: 50 })).status).toBe(400);

    // Assert ZERO provenance rewrite and ZERO false live marker after all refused re-anchor attempts!
    const afterRefused = reviews.getAnnotation(annWt1.id)!;
    expect(afterRefused).toEqual(beforeStaleReanchor);
    expect(afterRefused.provenance).toBeUndefined();
    const partBeforeValid = partitionAnnotationsForTarget([afterRefused], {
      repositoryKey: repoAKey,
      filePath: 'src/calc.ts',
      side: 'after',
      baseRef: refreshedWt1.base,
      afterSnapshotSha: wt1V2Snap,
      worktreeId: wtA1.id,
    });
    expect(partBeforeValid.live).toEqual([]);

    // 7h. Valid verified manual re-anchor on refreshed registered worktree wtA1 -> succeeds (200) with accurate provenance!
    const okReanchorWt1 = await patchReanchor(annWt1.id, {
      revisionRef: refreshedWt1.base,
      snapshotSha: wt1V2Snap,
      startLine: 5,
      endLine: 5,
      lineAnchorContent: ['  return x * 3; // wtA1'],
    });
    expect(okReanchorWt1.status).toBe(200);
    const reanchoredWt1 = ((await okReanchorWt1.json()) as { annotation: DiffAnnotationRecord }).annotation;
    expect(reanchoredWt1.status).toBe('open');
    expect(reanchoredWt1.revisionRef).toBe(refreshedWt1.base);
    expect(reanchoredWt1.startLine).toBe(5);
    expect(reanchoredWt1.endLine).toBe(5);
    expect(reanchoredWt1.snapshotSha).toBe(wt1V2Snap);
    expect(reanchoredWt1.worktreeId).toBe(wtA1.id);
    expect(reanchoredWt1.provenance).toMatchObject({
      originRevisionRef: wtA1.base,
      originStartLine: 3,
      originEndLine: 3,
      reanchoredFromRef: wtA1.base,
    });

    // Valid verified manual re-anchor on base-side annotation from revA1 -> revA2 (shifted from line 3 to line 5).
    const okReanchorBase = await patchReanchor(annBase.id, {
      revisionRef: revA2,
      startLine: 5,
      endLine: 5,
      lineAnchorContent: ['  return x * 2;'],
    });
    expect(okReanchorBase.status).toBe(200);
    const reanchoredBase = ((await okReanchorBase.json()) as { annotation: DiffAnnotationRecord }).annotation;
    expect(reanchoredBase.revisionRef).toBe(revA2);
    expect(reanchoredBase.startLine).toBe(5);
    expect(reanchoredBase.provenance?.originRevisionRef).toBe(revA1);

    await ctx.worktrees!.discard({ path: refreshedWt1.worktree.path, branch: refreshedWt1.worktree.branch });
    await ctx.worktrees!.discard({ path: wtA2.path, branch: wtA2.branch });
    await ctx.worktrees!.discard({ path: wtOtherRepo.path, branch: wtOtherRepo.branch });
  }, 120_000);

  it('R4-2 RED/GREEN mounted-app boundary: fails closed on unknown project, missing rootPath, non-git directory, and unavailable repo at re-anchor with zero provenance mutation or v7 migration', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-r4-2-failclosed-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const missingRepo = path.join(baseDir, 'missing-repo');
    const nonGitDir = path.join(baseDir, 'plain-non-git');
    const realRepo = path.join(baseDir, 'real-git-repo');

    fs.mkdirSync(path.join(missingRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(nonGitDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(realRepo, 'src'), { recursive: true });

    const sampleContent = [
      'export const STEP = 1;',
      'export function compute(x: number) {',
      '  return x * 2;',
      '}',
    ].join('\n') + '\n';
    const sampleSnap = sha256Text(sampleContent);
    const plausibleOid = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const plausibleNextOid = '9876543210fedcba0123456789abcdef01234567';

    fs.writeFileSync(path.join(nonGitDir, 'src/calc.ts'), sampleContent, 'utf8');
    fs.writeFileSync(path.join(realRepo, 'src/calc.ts'), sampleContent, 'utf8');
    runGit(realRepo, ['init', '-b', 'main']);
    runGit(realRepo, ['add', '.']);
    runGit(realRepo, ['commit', '-m', 'r4-2 initial']);
    const realHead = runGit(realRepo, ['rev-parse', 'HEAD']);

    const port = await freePort();
    let ctx!: AppContext;
    const service = await startServer({
      config: loadConfig({ port, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true, orchestration: true },
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const pageKey = readPageKey(dataDir);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      cookie: `${pageCookieName(port)}=${pageKey}`,
      origin: `http://127.0.0.1:${port}`,
      'x-agentic-os-approval': ctx.orchestration.approvalToken,
    };

    const registerProject = async (name: string, rootPath: string) => {
      const res = await fetch(`${service.url}/api/projects`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name, kind: 'code', description: '', rootPath, tags: [] }),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { id: string };
    };

    const projMissing = await registerProject('R4-2 Missing Root', missingRepo);
    const projNonGit = await registerProject('R4-2 Non-Git Dir', nonGitDir);
    const projReal = await registerProject('R4-2 Real Git Repo', realRepo);

    // Remove missingRepo on disk after registration to simulate unavailable/offline project root.
    fs.rmSync(missingRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

    const reviews = ctx.nativeHosts!.revisionReviews!;
    const rawDb = ctx.nativeHosts!.persistence!.db.rawDb;
    const countAll = () => Number((rawDb.prepare('SELECT COUNT(*) AS cnt FROM diff_annotations').get() as { cnt: number }).cnt);
    const userVersion = () => Number((rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);

    const postCreate = (payload: Record<string, unknown>) =>
      fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

    const patchReanchor = (id: string, payload: Record<string, unknown>) =>
      fetch(`${service.url}/api/native-hosts/swarm/annotations/${encodeURIComponent(id)}/reanchor`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(payload),
      });

    // 1. Unknown / unregistered projectId (even with plausible 40-char OID, digest, and line content) -> 403 FORBIDDEN, 0 created.
    const unknownProjRes = await postCreate({
      projectId: 'proj_unregistered_phantom',
      repositoryKey: 'repo:proj_unregistered_phantom',
      revisionRef: plausibleOid,
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 2,
      endLine: 3,
      body: 'Unregistered project must fail closed',
      snapshotSha: sampleSnap,
      lineAnchorContent: ['export function compute(x: number) {', '  return x * 2;'],
    });
    expect(unknownProjRes.status).toBe(403);
    expect(((await unknownProjRes.json()) as { code?: string }).code).toBe('FORBIDDEN');
    expect(countAll()).toBe(0);

    // 2. Registered project whose rootPath is missing/deleted on disk -> 503 UNAVAILABLE, 0 created.
    const missingRootRes = await postCreate({
      projectId: projMissing.id,
      repositoryKey: projMissing.id,
      revisionRef: plausibleOid,
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 2,
      endLine: 3,
      body: 'Missing rootPath must fail closed',
      snapshotSha: sampleSnap,
      lineAnchorContent: ['export function compute(x: number) {', '  return x * 2;'],
    });
    expect(missingRootRes.status).toBe(503);
    expect(((await missingRootRes.json()) as { code?: string }).code).toBe('UNAVAILABLE');
    expect(countAll()).toBe(0);

    // 3. Registered project pointing to a plain non-git directory -> 409 CONFLICT, 0 created.
    const nonGitRes = await postCreate({
      projectId: projNonGit.id,
      repositoryKey: projNonGit.id,
      revisionRef: plausibleOid,
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 2,
      endLine: 3,
      body: 'Plain non-git directory must fail closed',
      snapshotSha: sampleSnap,
      lineAnchorContent: ['export function compute(x: number) {', '  return x * 2;'],
    });
    expect(nonGitRes.status).toBe(409);
    expect(((await nonGitRes.json()) as { code?: string }).code).toBe('CONFLICT');
    expect(countAll()).toBe(0);

    // 4. Create a valid annotation on a real git repo (user_version stays < 7), then make the repo unavailable on disk.
    const validCreateRes = await postCreate({
      projectId: projReal.id,
      repositoryKey: canonicalRepositoryKey(realRepo),
      revisionRef: realHead,
      filePath: 'src/calc.ts',
      side: 'after',
      startLine: 3,
      endLine: 3,
      body: 'Verified anchor before repo removal',
      snapshotSha: sampleSnap,
      lineAnchorContent: ['  return x * 2;'],
    });
    expect(validCreateRes.status).toBe(200);
    const createdAnn = ((await validCreateRes.json()) as { annotation: DiffAnnotationRecord }).annotation;
    expect(countAll()).toBe(1);
    expect(userVersion()).toBeLessThan(7);
    expect(reviews.hasProvenanceColumns()).toBe(false);

    const beforeRemoval = reviews.getAnnotation(createdAnn.id)!;
    expect(beforeRemoval.provenance).toBeUndefined();

    // Remove the real git repository from disk, then verify PATCH /reanchor rejects allowV7Migration: true (400)
    // AND fails closed (503 UNAVAILABLE) without it, with zero mutation and zero v7 migration!
    fs.rmSync(realRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

    const reanchorDisallowV7 = await patchReanchor(createdAnn.id, {
      revisionRef: plausibleNextOid,
      startLine: 2,
      endLine: 2,
      snapshotSha: sampleSnap,
      lineAnchorContent: ['export function compute(x: number) {'],
      allowV7Migration: true,
    });
    expect(reanchorDisallowV7.status).toBe(400);
    expect(((await reanchorDisallowV7.json()) as { code?: string }).code).toBe('INVALID_INPUT');
    expect(reviews.getAnnotation(createdAnn.id)).toEqual(beforeRemoval);
    expect(userVersion()).toBeLessThan(7);

    const reanchorMissingRes = await patchReanchor(createdAnn.id, {
      revisionRef: plausibleNextOid,
      startLine: 2,
      endLine: 2,
      snapshotSha: sampleSnap,
      lineAnchorContent: ['export function compute(x: number) {'],
    });
    expect(reanchorMissingRes.status).toBe(503);
    expect(((await reanchorMissingRes.json()) as { code?: string }).code).toBe('UNAVAILABLE');
    expect(reviews.getAnnotation(createdAnn.id)).toEqual(beforeRemoval);
    expect(reviews.getAnnotation(createdAnn.id)?.provenance).toBeUndefined();
    expect(userVersion()).toBeLessThan(7);
    expect(reviews.hasProvenanceColumns()).toBe(false);

    // Recreate the path as a plain non-git directory (unresolvable git top-level) and retry PATCH /reanchor -> 409, zero mutation, zero v7 migration!
    fs.mkdirSync(path.join(realRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(realRepo, 'src/calc.ts'), sampleContent, 'utf8');

    const reanchorNonGitRes = await patchReanchor(createdAnn.id, {
      revisionRef: plausibleNextOid,
      startLine: 2,
      endLine: 2,
      snapshotSha: sampleSnap,
      lineAnchorContent: ['export function compute(x: number) {'],
    });
    expect(reanchorNonGitRes.status).toBe(409);
    expect(((await reanchorNonGitRes.json()) as { code?: string }).code).toBe('CONFLICT');
    expect(reviews.getAnnotation(createdAnn.id)).toEqual(beforeRemoval);
    expect(reviews.getAnnotation(createdAnn.id)?.provenance).toBeUndefined();
    expect(userVersion()).toBeLessThan(7);
    expect(reviews.hasProvenanceColumns()).toBe(false);
  }, 60_000);

  it('Section 62/66 staged-vs-dirty after-side annotation carry: verifies staged index blob V2 when staged=true, working-tree V3 when staged=false/omitted, fails closed on mismatch, and reanchors against staged index cleanly', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp5-staged-dirty-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

    const v1Content = [
      "export const STAGE = 'v1-committed';",
      "export const LINE2 = 'original';",
      "export const LINE3 = 'end';",
    ].join('\n') + '\n';
    const v2Content = [
      "export const STAGE = 'v2-staged-index';",
      "export const LINE2 = 'staged-target-line';",
      "export const LINE3 = 'end';",
    ].join('\n') + '\n';
    const v3Content = [
      "export const STAGE = 'v3-dirty-working-tree';",
      "export const LINE2 = 'dirty-working-line';",
      "export const LINE3 = 'end';",
    ].join('\n') + '\n';
    const v2bContent = [
      '// staged header inserted',
      "export const STAGE = 'v2-staged-index';",
      "export const LINE2 = 'staged-target-line';",
      "export const LINE3 = 'end';",
    ].join('\n') + '\n';

    const snapV2 = sha256Text(v2Content);
    const snapV3 = sha256Text(v3Content);
    const snapV2b = sha256Text(v2bContent);

    // Commit V1
    fs.writeFileSync(path.join(repoDir, 'src/staged.ts'), v1Content, 'utf8');
    runGit(repoDir, ['init', '-b', 'main']);
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'commit V1']);
    const headSha = runGit(repoDir, ['rev-parse', 'HEAD']);

    // Stage V2 into git index, then write dirty V3 to working tree disk (and an untracked file).
    fs.writeFileSync(path.join(repoDir, 'src/staged.ts'), v2Content, 'utf8');
    runGit(repoDir, ['add', 'src/staged.ts']);
    fs.writeFileSync(path.join(repoDir, 'src/staged.ts'), v3Content, 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src/untracked.ts'), 'export const UNTRACKED = true;\n', 'utf8');

    const port = await freePort();
    let ctx!: AppContext;
    const service = await startServer({
      config: loadConfig({ port, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true, orchestration: true },
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const pageKey = readPageKey(dataDir);
    const cookie = `${pageCookieName(port)}=${pageKey}`;
    const readHeaders = { cookie };
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      cookie,
      origin: `http://127.0.0.1:${port}`,
      'x-agentic-os-approval': ctx.orchestration.approvalToken,
    };

    const projRes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Staged Dirty Repo', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projRes.status).toBe(201);
    const proj = (await projRes.json()) as { id: string };
    const repoKey = canonicalRepositoryKey(repoDir);

    // Confirm GET /api/files/diff returns V2 snapshot for staged=1 and V3 snapshot for working tree.
    const stagedDiffRes = await fetch(
      `${service.url}/api/files/diff?root=${encodeURIComponent(`project:${proj.id}`)}&path=${encodeURIComponent('src/staged.ts')}&staged=1`,
      { headers: readHeaders },
    );
    expect(stagedDiffRes.status).toBe(200);
    const stagedDiff = (await stagedDiffRes.json()) as { baseRef?: string; afterSnapshotSha?: string };
    expect(stagedDiff.baseRef).toBe(headSha);
    expect(stagedDiff.afterSnapshotSha).toBe(snapV2);

    const workingDiffRes = await fetch(
      `${service.url}/api/files/diff?root=${encodeURIComponent(`project:${proj.id}`)}&path=${encodeURIComponent('src/staged.ts')}`,
      { headers: readHeaders },
    );
    expect(workingDiffRes.status).toBe(200);
    const workingDiff = (await workingDiffRes.json()) as { baseRef?: string; afterSnapshotSha?: string };
    expect(workingDiff.baseRef).toBe(headSha);
    expect(workingDiff.afterSnapshotSha).toBe(snapV3);

    const postCreate = (payload: Record<string, unknown>) =>
      fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

    const patchReanchor = (id: string, payload: Record<string, unknown>) =>
      fetch(`${service.url}/api/native-hosts/swarm/annotations/${encodeURIComponent(id)}/reanchor`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(payload),
      });

    // 1. staged: true + V2 SHA succeeds and stays live against staged diff (never falsely staleness-marked by dirty V3).
    const stagedCreateOk = await postCreate({
      projectId: proj.id,
      repositoryKey: repoKey,
      revisionRef: headSha,
      filePath: 'src/staged.ts',
      side: 'after',
      staged: true,
      startLine: 2,
      endLine: 2,
      snapshotSha: snapV2,
      lineAnchorContent: ["export const LINE2 = 'staged-target-line';"],
      body: 'Review staged index V2 line while working tree is dirty V3',
    });
    expect(stagedCreateOk.status).toBe(200);
    const { annotation: stagedAnn } = (await stagedCreateOk.json()) as { annotation: DiffAnnotationRecord };
    expect(stagedAnn.status).toBe('open');
    expect(stagedAnn.snapshotSha).toBe(snapV2);

    const partStaged = partitionAnnotationsForTarget([stagedAnn], {
      repositoryKey: repoKey,
      filePath: 'src/staged.ts',
      baseRef: headSha,
      afterSnapshotSha: stagedDiff.afterSnapshotSha,
    });
    expect(partStaged.live.map((a) => a.id)).toEqual([stagedAnn.id]);
    expect(partStaged.otherRevisions).toEqual([]);

    const partDirty = partitionAnnotationsForTarget([stagedAnn], {
      repositoryKey: repoKey,
      filePath: 'src/staged.ts',
      baseRef: headSha,
      afterSnapshotSha: workingDiff.afterSnapshotSha,
    });
    expect(partDirty.live).toEqual([]);

    // 2. staged: true + dirty V3 SHA MUST fail closed (409 CONFLICT).
    const stagedCreateDirtyMismatch = await postCreate({
      projectId: proj.id,
      repositoryKey: repoKey,
      revisionRef: headSha,
      filePath: 'src/staged.ts',
      side: 'after',
      staged: true,
      startLine: 2,
      endLine: 2,
      snapshotSha: snapV3,
      lineAnchorContent: ["export const LINE2 = 'dirty-working-line';"],
      body: 'Dirty V3 SHA must fail closed in staged mode',
    });
    expect(stagedCreateDirtyMismatch.status).toBe(409);

    // 2b. staged: true on untracked file absent from git index MUST fail closed (409 CONFLICT).
    const stagedMissingBlob = await postCreate({
      projectId: proj.id,
      repositoryKey: repoKey,
      revisionRef: headSha,
      filePath: 'src/untracked.ts',
      side: 'after',
      staged: true,
      startLine: 1,
      endLine: 1,
      snapshotSha: sha256Text('export const UNTRACKED = true;\n'),
      lineAnchorContent: ['export const UNTRACKED = true;'],
      body: 'Untracked file has no staged index blob',
    });
    expect(stagedMissingBlob.status).toBe(409);

    // 3. staged omitted / false + V3 SHA matches working tree V3, and rejects staged V2 SHA.
    const workingCreateOk = await postCreate({
      projectId: proj.id,
      repositoryKey: repoKey,
      revisionRef: headSha,
      filePath: 'src/staged.ts',
      side: 'after',
      startLine: 2,
      endLine: 2,
      snapshotSha: snapV3,
      lineAnchorContent: ["export const LINE2 = 'dirty-working-line';"],
      body: 'Working-tree annotation matches dirty V3',
    });
    expect(workingCreateOk.status).toBe(200);
    const { annotation: workingAnn } = (await workingCreateOk.json()) as { annotation: DiffAnnotationRecord };
    expect(workingAnn.snapshotSha).toBe(snapV3);

    const workingCreateStagedMismatch = await postCreate({
      projectId: proj.id,
      repositoryKey: repoKey,
      revisionRef: headSha,
      filePath: 'src/staged.ts',
      side: 'after',
      staged: false,
      startLine: 2,
      endLine: 2,
      snapshotSha: snapV2,
      lineAnchorContent: ["export const LINE2 = 'staged-target-line';"],
      body: 'Staged V2 SHA must fail closed when staged=false',
    });
    expect(workingCreateStagedMismatch.status).toBe(409);

    // 4. Reanchoring with staged: true verifies against updated staged index V2b cleanly while disk stays dirty V3.
    const actRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations/activate-provenance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(actRes.status).toBe(200);

    // Stage V2b into git index, then restore dirty V3 on working tree disk.
    fs.writeFileSync(path.join(repoDir, 'src/staged.ts'), v2bContent, 'utf8');
    runGit(repoDir, ['add', 'src/staged.ts']);
    fs.writeFileSync(path.join(repoDir, 'src/staged.ts'), v3Content, 'utf8');

    const reanchorMismatch = await patchReanchor(stagedAnn.id, {
      revisionRef: headSha,
      staged: true,
      startLine: 2,
      endLine: 2,
      snapshotSha: snapV3,
      lineAnchorContent: ["export const LINE2 = 'dirty-working-line';"],
    });
    expect(reanchorMismatch.status).toBe(409);

    const reanchorOk = await patchReanchor(stagedAnn.id, {
      revisionRef: headSha,
      staged: true,
      startLine: 3,
      endLine: 3,
      snapshotSha: snapV2b,
      lineAnchorContent: ["export const LINE2 = 'staged-target-line';"],
    });
    expect(reanchorOk.status).toBe(200);
    const { annotation: reanchored } = (await reanchorOk.json()) as { annotation: DiffAnnotationRecord };
    expect(reanchored.status).toBe('open');
    expect(reanchored.startLine).toBe(3);
    expect(reanchored.endLine).toBe(3);
    expect(reanchored.snapshotSha).toBe(snapV2b);
    expect(reanchored.provenance?.originStartLine).toBe(2);
  }, 60_000);

  it('BC-5 (Orion D-1) RED->GREEN: enforces git-verified reconcile, rejects forged commits/content/fileDeleted/worktreeId and allowV7Migration on reconcile & reanchor, and gates activate-provenance on verified pre-v7 SQLite backup', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-bc5-reconcile-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoMain = path.join(baseDir, 'repo-main');
    const repoOther = path.join(baseDir, 'repo-other');
    const offlineDir = path.join(baseDir, 'repo-offline');
    const nonGitDir = path.join(baseDir, 'plain-non-git');

    for (const dir of [repoMain, repoOther, offlineDir, nonGitDir]) {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    }

    const v1Text = [
      'export const HEADER = 1;',
      'export function run() {',
      '  return "stable-target";',
      '}',
    ].join('\n') + '\n';
    const v2Text = [
      '// added top banner 1',
      '// added top banner 2',
      'export const HEADER = 1;',
      'export function run() {',
      '  return "stable-target";',
      '}',
    ].join('\n') + '\n';
    const v1Snap = sha256Text(v1Text);
    const v2Snap = sha256Text(v2Text);

    fs.writeFileSync(path.join(repoMain, 'src/core.ts'), v1Text, 'utf8');
    runGit(repoMain, ['init', '-b', 'main']);
    runGit(repoMain, ['add', '.']);
    runGit(repoMain, ['commit', '-m', 'v1']);
    const rev1 = runGit(repoMain, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(repoMain, 'src/core.ts'), v2Text, 'utf8');
    runGit(repoMain, ['add', 'src/core.ts']);
    runGit(repoMain, ['commit', '-m', 'v2 shift']);
    const rev2 = runGit(repoMain, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(repoOther, 'src/core.ts'), 'export const OTHER = true;\n', 'utf8');
    runGit(repoOther, ['init', '-b', 'main']);
    runGit(repoOther, ['add', '.']);
    runGit(repoOther, ['commit', '-m', 'other init']);

    fs.writeFileSync(path.join(nonGitDir, 'src/core.ts'), v1Text, 'utf8');

    // Set up the blocked backup destination before the owner schedules a regular backup.
    // Git setup and route checks can run past that timer on a busy machine.
    const backupsPath = path.join(dataDir, 'lattice', 'backups');
    fs.mkdirSync(path.dirname(backupsPath), { recursive: true });
    fs.writeFileSync(backupsPath, 'blocker-file', { encoding: 'utf8', flag: 'wx' });

    const port = await freePort();
    let ctx!: AppContext;
    const service = await startServer({
      config: loadConfig({ port, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true, orchestration: true },
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const pageKey = readPageKey(dataDir);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      cookie: `${pageCookieName(port)}=${pageKey}`,
      origin: `http://127.0.0.1:${port}`,
      'x-agentic-os-approval': ctx.orchestration.approvalToken,
    };

    const registerProj = async (name: string, rootPath: string) => {
      const r = await fetch(`${service.url}/api/projects`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name, kind: 'code', description: '', rootPath, tags: [] }),
      });
      expect(r.status).toBe(201);
      return (await r.json()) as { id: string };
    };

    const projMain = await registerProj('BC5 Main', repoMain);
    await registerProj('BC5 Other', repoOther);
    const projOffline = await registerProj('BC5 Offline', offlineDir);
    const projNonGit = await registerProj('BC5 NonGit', nonGitDir);
    fs.rmSync(offlineDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

    const repoMainKey = canonicalRepositoryKey(repoMain);
    const wtMain = await ctx.worktrees!.ensure({ projectRoot: repoMain, teamKey: 'bc5', handle: 'wt-main' });
    const wtOther = await ctx.worktrees!.ensure({ projectRoot: repoOther, teamKey: 'bc5', handle: 'wt-other' });

    const reviews = ctx.nativeHosts!.revisionReviews!;
    const db = ctx.nativeHosts!.persistence!.db;
    const getUserVersion = () => Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    expect(getUserVersion()).toBe(4);
    expect(reviews.hasProvenanceColumns()).toBe(false);

    // Seed verified base-side annotation at rev1 on src/core.ts line 3.
    const createRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: projMain.id,
        repositoryKey: repoMainKey,
        revisionRef: rev1,
        filePath: 'src/core.ts',
        side: 'base',
        startLine: 3,
        endLine: 3,
        snapshotSha: v1Snap,
        lineAnchorContent: ['  return "stable-target";'],
        body: 'Verify BC-5 git-backed reconciliation',
      }),
    });
    expect(createRes.status).toBe(200);
    const { annotation: baseAnn } = (await createRes.json()) as { annotation: DiffAnnotationRecord };

    const postReconcile = (payload: Record<string, unknown>) =>
      fetch(`${service.url}/api/native-hosts/swarm/annotations/reconcile`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

    // 1. Unknown project -> 403 FORBIDDEN; offline root -> 503 UNAVAILABLE; non-git root -> 409 CONFLICT.
    const unknownRes = await postReconcile({
      projectId: 'proj_unknown_bc5',
      repositoryKey: 'repo:proj_unknown_bc5',
      previousRevisionRef: rev1,
      nextRevisionRef: rev2,
      filePath: 'src/core.ts',
    });
    expect(unknownRes.status).toBe(403);

    const offlineRes = await postReconcile({
      projectId: projOffline.id,
      repositoryKey: projOffline.id,
      previousRevisionRef: rev1,
      nextRevisionRef: rev2,
      filePath: 'src/core.ts',
    });
    expect(offlineRes.status).toBe(503);

    const nonGitRes = await postReconcile({
      projectId: projNonGit.id,
      repositoryKey: projNonGit.id,
      previousRevisionRef: rev1,
      nextRevisionRef: rev2,
      filePath: 'src/core.ts',
    });
    expect(nonGitRes.status).toBe(409);

    // 2. Forged nextRevisionRef (nonexistent 40-char commit OID) -> 409 CONFLICT, zero mutation.
    const forgedNextRes = await postReconcile({
      projectId: projMain.id,
      repositoryKey: repoMainKey,
      previousRevisionRef: rev1,
      nextRevisionRef: 'f'.repeat(40),
      filePath: 'src/core.ts',
      side: 'base',
    });
    expect(forgedNextRes.status).toBe(409);
    expect(reviews.getAnnotation(baseAnn.id)?.status).toBe('open');

    // 3. Forged previousContent, forged newContent, forged snapshotShas -> 409 CONFLICT, zero mutation.
    const forgedPrevContent = await postReconcile({
      projectId: projMain.id,
      repositoryKey: repoMainKey,
      previousRevisionRef: rev1,
      nextRevisionRef: rev2,
      filePath: 'src/core.ts',
      side: 'base',
      previousContent: 'export const FORGED = true;\n',
    });
    expect(forgedPrevContent.status).toBe(409);

    const forgedNewContent = await postReconcile({
      projectId: projMain.id,
      repositoryKey: repoMainKey,
      previousRevisionRef: rev1,
      nextRevisionRef: rev2,
      filePath: 'src/core.ts',
      side: 'base',
      newContent: 'export const FORGED_NEXT = true;\n',
    });
    expect(forgedNewContent.status).toBe(409);

    const forgedSnap = await postReconcile({
      projectId: projMain.id,
      repositoryKey: repoMainKey,
      previousRevisionRef: rev1,
      nextRevisionRef: rev2,
      filePath: 'src/core.ts',
      side: 'base',
      nextSnapshotSha: 'a'.repeat(64),
    });
    expect(forgedSnap.status).toBe(409);

    // 4. False fileDeleted: true when file still exists in nextRevisionRef -> 409 CONFLICT, zero mutation!
    const falseDeletedRes = await postReconcile({
      projectId: projMain.id,
      repositoryKey: repoMainKey,
      previousRevisionRef: rev1,
      nextRevisionRef: rev2,
      filePath: 'src/core.ts',
      side: 'base',
      fileDeleted: true,
    });
    expect(falseDeletedRes.status).toBe(409);
    expect(reviews.getAnnotation(baseAnn.id)?.status).toBe('open');

    // 5. Mismatched / unregistered / other-repo worktreeId -> 403 FORBIDDEN, zero mutation!
    for (const badWt of ['wt_unregistered_bc5', wtOther.id]) {
      const badWtRes = await postReconcile({
        projectId: projMain.id,
        repositoryKey: repoMainKey,
        previousRevisionRef: rev1,
        nextRevisionRef: rev2,
        filePath: 'src/core.ts',
        side: 'base',
        worktreeId: badWt,
      });
      expect(badWtRes.status).toBe(403);
    }
    expect(reviews.getAnnotation(baseAnn.id)?.status).toBe('open');

    // 6. allowV7Migration: true MUST be rejected (400 INVALID_INPUT) on BOTH reconcile AND reanchor, keeping schema < 7!
    const recWithV7Flag = await postReconcile({
      projectId: projMain.id,
      repositoryKey: repoMainKey,
      previousRevisionRef: rev1,
      nextRevisionRef: rev2,
      filePath: 'src/core.ts',
      side: 'base',
      reanchor: true,
      allowV7Migration: true,
    });
    expect(recWithV7Flag.status).toBe(400);
    expect(((await recWithV7Flag.json()) as { code?: string }).code).toBe('INVALID_INPUT');
    expect(getUserVersion()).toBe(4);
    expect(reviews.hasProvenanceColumns()).toBe(false);

    const reanchorWithV7Flag = await fetch(`${service.url}/api/native-hosts/swarm/annotations/${encodeURIComponent(baseAnn.id)}/reanchor`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        revisionRef: rev2,
        startLine: 5,
        endLine: 5,
        allowV7Migration: true,
      }),
    });
    expect(reanchorWithV7Flag.status).toBe(400);
    expect(((await reanchorWithV7Flag.json()) as { code?: string }).code).toBe('INVALID_INPUT');
    expect(getUserVersion()).toBe(4);
    expect(reviews.hasProvenanceColumns()).toBe(false);

    // 7. Verified pre-v7 backup gate on POST /activate-provenance:
    //    (a) Unwritable / blocked `<dbDir>/backups` (regular file blocking directory creation) MUST fail closed
    //        WITHOUT advancing schema version or adding v7 provenance columns!
    expect(backupsPath).toBe(path.join(path.dirname(db.dbPath), 'backups'));
    expect(fs.readFileSync(backupsPath, 'utf8')).toBe('blocker-file');
    const failedActivate = await fetch(`${service.url}/api/native-hosts/swarm/annotations/activate-provenance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(failedActivate.ok).toBe(false);
    expect([409, 500]).toContain(failedActivate.status);
    expect(getUserVersion()).toBe(4);
    expect(reviews.hasProvenanceColumns()).toBe(false);

    // Remove blocker file so backup directory can be created cleanly.
    fs.rmSync(backupsPath, { force: true });

    //    (b) Clean POST /activate-provenance creates + verifies real pre-v7 .sqlite backup and companion .sha256 receipt!
    const okActivate = await fetch(`${service.url}/api/native-hosts/swarm/annotations/activate-provenance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(okActivate.status).toBe(200);
    const actBody = (await okActivate.json()) as {
      activated: boolean;
      alreadyActive: boolean;
      schemaVersion: number;
      backup: {
        path: string;
        sha256: string;
        verified: boolean;
        preMigrationSchemaVersion: number;
      } | null;
    };
    expect(actBody.activated).toBe(true);
    expect(actBody.alreadyActive).toBe(false);
    expect(actBody.schemaVersion).toBe(7);
    expect(actBody.backup).not.toBeNull();
    expect(actBody.backup!.verified).toBe(true);
    expect(actBody.backup!.preMigrationSchemaVersion).toBe(4);
    expect(actBody.backup!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.existsSync(actBody.backup!.path)).toBe(true);
    expect(fs.existsSync(`${actBody.backup!.path}.sha256`)).toBe(true);

    const diskSha = createHash('sha256').update(fs.readFileSync(actBody.backup!.path)).digest('hex');
    expect(diskSha).toBe(actBody.backup!.sha256);
    const receiptLine = fs.readFileSync(`${actBody.backup!.path}.sha256`, 'utf8').trim();
    expect(receiptLine.startsWith(diskSha)).toBe(true);

    // Independently open the backup read-only via DatabaseSync and verify quick_check & pre-v7 user_version!
    const roBackup = new DatabaseSync(actBody.backup!.path, { readOnly: true });
    try {
      const qc = roBackup.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: string }>;
      expect(qc.length).toBeGreaterThan(0);
      expect(qc.every((r) => r.quick_check === 'ok')).toBe(true);
      const uv = roBackup.prepare('PRAGMA user_version').get() as { user_version: number };
      expect(uv.user_version).toBe(4);
    } finally {
      roBackup.close();
    }
    expect(getUserVersion()).toBe(7);

    // Second call to /activate-provenance reports alreadyActive: true and backup: null.
    const secondActivate = await fetch(`${service.url}/api/native-hosts/swarm/annotations/activate-provenance`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(secondActivate.status).toBe(200);
    expect(await secondActivate.json()).toEqual({
      activated: true,
      alreadyActive: true,
      schemaVersion: 7,
      backup: null,
    });

    // 8. Positive verified reconcile on real git commits (WITHOUT caller supplying content/diff — derived directly from git objects!).
    const verifiedRec = await postReconcile({
      projectId: projMain.id,
      repositoryKey: repoMainKey,
      previousRevisionRef: rev1,
      nextRevisionRef: rev2,
      filePath: 'src/core.ts',
      side: 'base',
      worktreeId: wtMain.id,
      previousSnapshotSha: v1Snap,
      nextSnapshotSha: v2Snap,
      reanchor: true,
    });
    expect(verifiedRec.status).toBe(200);
    const verifiedRecBody = (await verifiedRec.json()) as {
      result: {
        evaluatedCount: number;
        reanchoredCount?: number;
        items: Array<{ annotationId: string; outcome: string; suggestedStartLine?: number; suggestedEndLine?: number; reanchored?: boolean }>;
      };
    };
    expect(verifiedRecBody.result.evaluatedCount).toBe(1);
    expect(verifiedRecBody.result.reanchoredCount).toBe(1);
    expect(verifiedRecBody.result.items[0]).toMatchObject({
      annotationId: baseAnn.id,
      outcome: 'lines_shifted',
      suggestedStartLine: 5,
      suggestedEndLine: 5,
      reanchored: true,
    });

    const movedAnn = reviews.getAnnotation(baseAnn.id)!;
    expect(movedAnn.status).toBe('open');
    expect(movedAnn.revisionRef).toBe(rev2);
    expect(movedAnn.startLine).toBe(5);
    expect(movedAnn.endLine).toBe(5);
    expect(movedAnn.provenance).toMatchObject({
      originRevisionRef: rev1,
      originStartLine: 3,
      originEndLine: 3,
      reanchoredFromRef: rev1,
    });

    // 9. Real file deletion in commit rev3 -> verified reconcile detects file_deleted accurately and marks annotation outdated_moved.
    fs.rmSync(path.join(repoMain, 'src/core.ts'), { force: true });
    runGit(repoMain, ['add', '-A']);
    runGit(repoMain, ['commit', '-m', 'delete core.ts']);
    const rev3 = runGit(repoMain, ['rev-parse', 'HEAD']);

    const falseAliveRes = await postReconcile({
      projectId: projMain.id,
      repositoryKey: repoMainKey,
      previousRevisionRef: rev2,
      nextRevisionRef: rev3,
      filePath: 'src/core.ts',
      side: 'base',
      fileDeleted: false,
    });
    expect(falseAliveRes.status).toBe(409);

    const realDeletedRes = await postReconcile({
      projectId: projMain.id,
      repositoryKey: repoMainKey,
      previousRevisionRef: rev2,
      nextRevisionRef: rev3,
      filePath: 'src/core.ts',
      side: 'base',
    });
    expect(realDeletedRes.status).toBe(200);
    const delBody = (await realDeletedRes.json()) as {
      result: { outdatedMovedCount: number; items: Array<{ annotationId: string; outcome: string; nextStatus: string }> };
    };
    expect(delBody.result.outdatedMovedCount).toBe(1);
    expect(delBody.result.items[0]).toMatchObject({
      annotationId: baseAnn.id,
      outcome: 'file_deleted',
      nextStatus: 'outdated_moved',
    });

    await ctx.worktrees!.discard({ path: wtMain.path, branch: wtMain.branch });
    await ctx.worktrees!.discard({ path: wtOther.path, branch: wtOther.branch });
  }, 60_000);
});
