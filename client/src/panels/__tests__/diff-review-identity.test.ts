import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DiffRequestCoordinator,
  diffResponseMatchesTarget,
  diffTargetKey,
  splitDiff,
} from '../DiffReviewPanel';
import { annotationTargetKey } from '../annotations/useAnnotations';
import { partitionAnnotationsForTarget } from '../annotations/diff-lines';
import { wsApi } from '../../workspaces/api';
import type { DiffAnnotationRecord } from '../annotations/types';

type DiffPayload = Awaited<ReturnType<typeof wsApi.diff>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDiff(opts: {
  root: string;
  staged: boolean;
  file: string;
  marker: string;
  repoKey?: string;
  baseRef?: string;
  snapshotSha?: string;
  statusOk?: boolean;
}): DiffPayload {
  return {
    root: opts.root,
    staged: opts.staged,
    status: `## main\n M ${opts.file}`,
    statusOk: opts.statusOk ?? true,
    diffOk: true,
    diff: [
      `diff --git a/${opts.file} b/${opts.file}`,
      'index 1111111..2222222 100644',
      `--- a/${opts.file}`,
      `+++ b/${opts.file}`,
      '@@ -1 +1,2 @@',
      ' line 1',
      `+${opts.marker}`,
    ].join('\n'),
    repositoryKey: opts.repoKey ?? `repo:${opts.root}`,
    baseRef: opts.baseRef ?? '1111111111111111111111111111111111111111',
    afterSnapshotSha: opts.snapshotSha ?? 'a'.repeat(64),
    fileSnapshotShas: { [opts.file]: opts.snapshotSha ?? 'a'.repeat(64) },
  };
}

describe('LA-14: DiffReviewPanel request generation, abort, and target identity', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('forwards optional AbortSignal in wsApi.diff(root, staged, signal)', async () => {
    const spy = vi.fn(async () => new Response(JSON.stringify(makeDiff({ root: 'project:garden', staged: false, file: 'calendar.txt', marker: 'WEEKLY-WORKING' })), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    globalThis.fetch = spy as unknown as typeof fetch;

    const ac = new AbortController();
    await wsApi.diff('project:garden', false, ac.signal);
    expect(spy).toHaveBeenCalledWith(
      '/api/files/diff?root=project%3Agarden',
      expect.objectContaining({ method: 'GET', signal: ac.signal }),
    );

    await wsApi.diff('project:garden', true, 'calendar.txt', ac.signal);
    expect(spy).toHaveBeenLastCalledWith(
      '/api/files/diff?root=project%3Agarden&staged=1&path=calendar.txt',
      expect.objectContaining({ method: 'GET', signal: ac.signal }),
    );
  });

  it('project switch with delayed resolve: late Garden response cannot overwrite Museum desk', async () => {
    const coord = new DiffRequestCoordinator();
    const gardenDiff = makeDiff({ root: 'project:garden', staged: false, file: 'calendar.txt', marker: 'WEEKLY-WORKING' });
    const museumDiff = makeDiff({ root: 'project:museum', staged: false, file: 'exhibits.txt', marker: 'MUSEUM-ONLY' });

    const dGarden = deferred<DiffPayload>();
    const dMuseum = deferred<DiffPayload>();
    const signals: AbortSignal[] = [];

    coord.setTarget('project:garden', false);
    const pGarden = coord.load((_r, _s, sig) => {
      signals.push(sig);
      return dGarden.promise;
    });
    expect(coord.view().loading).toBe(true);
    expect(coord.view().actionsDisabled).toBe(true);

    // Switch to Museum while Garden is still in flight
    coord.setTarget('project:museum', false);
    expect(signals[0]!.aborted).toBe(true);
    expect(coord.view().data).toBeUndefined();
    expect(coord.view().identityMatches).toBe(false);
    expect(coord.view().actionsDisabled).toBe(true);

    const pMuseum = coord.load((_r, _s, sig) => {
      signals.push(sig);
      return dMuseum.promise;
    });

    // Museum resolves first
    dMuseum.resolve(museumDiff);
    await pMuseum;
    expect(coord.view().identityMatches).toBe(true);
    expect(coord.view().actionsDisabled).toBe(false);
    expect(coord.view().data?.root).toBe('project:museum');
    expect(coord.view().data?.diff).toContain('MUSEUM-ONLY');
    expect(coord.view().data?.diff).not.toContain('WEEKLY-WORKING');

    // Late Garden response arrives afterward — MUST be ignored
    dGarden.resolve(gardenDiff);
    await pGarden;
    expect(coord.view().identityMatches).toBe(true);
    expect(coord.view().data?.root).toBe('project:museum');
    expect(coord.view().data?.diff).toContain('MUSEUM-ONLY');
    expect(coord.view().data?.diff).not.toContain('WEEKLY-WORKING');
    expect(coord.view().error).toBe('');
  });

  it('project switch with delayed error and late finally: superseded failure cannot clobber active load or display', async () => {
    const coord = new DiffRequestCoordinator();
    const museumDiff = makeDiff({ root: 'project:museum', staged: false, file: 'exhibits.txt', marker: 'MUSEUM-ONLY' });
    const dGarden = deferred<DiffPayload>();
    const dMuseum = deferred<DiffPayload>();

    coord.setTarget('project:garden', false);
    const pGarden = coord.load(() => dGarden.promise);

    // Switch to Museum while Garden is still pending
    coord.setTarget('project:museum', false);
    const pMuseum = coord.load(() => dMuseum.promise);
    expect(coord.view().busy).toBe(true);
    expect(coord.view().actionsDisabled).toBe(true);

    // Delayed Garden error arrives while Museum is STILL loading — must not clear Museum's busy flag or show Garden's error!
    dGarden.reject(new Error('Garden git timed out'));
    await pGarden;
    expect(coord.view().busy).toBe(true);
    expect(coord.view().loading).toBe(true);
    expect(coord.view().actionsDisabled).toBe(true);
    expect(coord.view().error).toBe('');

    // Museum finishes cleanly
    dMuseum.resolve(museumDiff);
    await pMuseum;
    expect(coord.view().busy).toBe(false);
    expect(coord.view().identityMatches).toBe(true);
    expect(coord.view().data?.diff).toContain('MUSEUM-ONLY');
    expect(coord.view().error).toBe('');
  });

  it('Working tree <-> Staged race in both directions never swaps content under the wrong selector', async () => {
    const coord = new DiffRequestCoordinator();
    const workingDiff = makeDiff({ root: 'project:garden', staged: false, file: 'calendar.txt', marker: 'WEEKLY-WORKING' });
    const stagedDiff = makeDiff({ root: 'project:garden', staged: true, file: 'calendar.txt', marker: 'MONTHLY-STAGED' });

    // Direction 1: Working tree held -> switch to Staged -> Staged resolves -> delayed Working arrives
    const dWork1 = deferred<DiffPayload>();
    const dStage1 = deferred<DiffPayload>();
    coord.setTarget('project:garden', false);
    const pWork1 = coord.load(() => dWork1.promise);
    coord.setTarget('project:garden', true);
    const pStage1 = coord.load(() => dStage1.promise);
    dStage1.resolve(stagedDiff);
    await pStage1;
    expect(coord.view().data?.staged).toBe(true);
    expect(coord.view().data?.diff).toContain('MONTHLY-STAGED');

    dWork1.resolve(workingDiff);
    await pWork1;
    expect(coord.view().data?.staged).toBe(true);
    expect(coord.view().data?.diff).toContain('MONTHLY-STAGED');
    expect(coord.view().data?.diff).not.toContain('WEEKLY-WORKING');

    // Direction 2: Staged held -> switch to Working tree -> Working resolves -> delayed Staged arrives
    const dStage2 = deferred<DiffPayload>();
    const dWork2 = deferred<DiffPayload>();
    const pStage2 = coord.load(() => dStage2.promise);
    coord.setTarget('project:garden', false);
    const pWork2 = coord.load(() => dWork2.promise);
    dWork2.resolve(workingDiff);
    await pWork2;
    expect(coord.view().data?.staged).toBe(false);
    expect(coord.view().data?.diff).toContain('WEEKLY-WORKING');

    dStage2.resolve(stagedDiff);
    await pStage2;
    expect(coord.view().data?.staged).toBe(false);
    expect(coord.view().data?.diff).toContain('WEEKLY-WORKING');
    expect(coord.view().data?.diff).not.toContain('MONTHLY-STAGED');
  });

  it('repeated manual refresh on same root/mode keeps only the newest generation and discards older resolves/errors', async () => {
    const coord = new DiffRequestCoordinator();
    coord.setTarget('project:garden', false);
    const d1 = deferred<DiffPayload>();
    const d2 = deferred<DiffPayload>();
    const sigs: AbortSignal[] = [];

    const p1 = coord.load((_r, _s, sig) => { sigs.push(sig); return d1.promise; });
    const p2 = coord.load((_r, _s, sig) => { sigs.push(sig); return d2.promise; });
    expect(sigs[0]!.aborted).toBe(true);
    expect(sigs[1]!.aborted).toBe(false);

    d2.resolve(makeDiff({ root: 'project:garden', staged: false, file: 'calendar.txt', marker: 'FRESH-V2' }));
    await p2;
    expect(coord.view().data?.diff).toContain('FRESH-V2');

    d1.resolve(makeDiff({ root: 'project:garden', staged: false, file: 'calendar.txt', marker: 'STALE-V1' }));
    await p1;
    expect(coord.view().data?.diff).toContain('FRESH-V2');
    expect(coord.view().data?.diff).not.toContain('STALE-V1');
  });

  it('rejects a server response whose root or staged metadata mismatches the active target', async () => {
    const coord = new DiffRequestCoordinator();
    coord.setTarget('project:museum', true);
    await coord.load(async () => makeDiff({ root: 'project:garden', staged: false, file: 'calendar.txt', marker: 'WRONG' }));
    expect(coord.view().identityMatches).toBe(false);
    expect(coord.view().data).toBeUndefined();
    expect(coord.view().actionsDisabled).toBe(true);
    expect(coord.view().error).toMatch(/did not match/i);
    expect(diffResponseMatchesTarget({ root: 'project:museum', staged: true }, 'project:museum', true)).toBe(true);
    expect(diffResponseMatchesTarget({ root: 'project:museum', staged: false }, 'project:museum', true)).toBe(false);
    expect(diffResponseMatchesTarget({ root: 'project:garden', staged: true }, 'project:museum', true)).toBe(false);
  });

  it('handles rapid file selection, linked-project changes, close/remount, and identical filenames across two repositories', async () => {
    const coord = new DiffRequestCoordinator();
    const revA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const revB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const snapA = '1'.repeat(64);
    const snapB = '2'.repeat(64);

    // Two distinct repositories with identical filename `src/shared.ts`
    const diffA = makeDiff({ root: 'project:alpha', staged: false, file: 'src/shared.ts', marker: 'ALPHA-CHANGE', repoKey: 'C:/Repos/Alpha', baseRef: revA, snapshotSha: snapA });
    const diffB = makeDiff({ root: 'project:beta', staged: false, file: 'src/shared.ts', marker: 'BETA-CHANGE', repoKey: 'C:/Repos/Beta', baseRef: revB, snapshotSha: snapB });

    // Linked project starts on Alpha
    coord.setTarget('project:alpha', false);
    await coord.load(async () => diffA);
    expect(splitDiff(coord.view().data!.diff).map((p) => p.file)).toEqual(['src/shared.ts']);
    expect(coord.view().data?.baseRef).toBe(revA);

    // Linked project switches to Beta; Alpha's annotations MUST NOT match Beta's identical filename
    const dBeta = deferred<DiffPayload>();
    coord.setTarget('project:beta', false);
    expect(coord.view().data).toBeUndefined();
    expect(coord.view().actionsDisabled).toBe(true);
    const pBeta = coord.load(() => dBeta.promise);
    dBeta.resolve(diffB);
    await pBeta;
    expect(coord.view().data?.baseRef).toBe(revB);
    expect(coord.view().data?.diff).toContain('BETA-CHANGE');

    const annAlpha: DiffAnnotationRecord = {
      id: 'ann_alpha',
      projectId: 'alpha',
      repositoryKey: 'c:/repos/alpha',
      revisionRef: revA,
      filePath: 'src/shared.ts',
      side: 'after',
      startLine: 2,
      endLine: 2,
      snapshotSha: snapA,
      body: 'Alpha review note',
      authorKind: 'human',
      authorId: 'owner',
      status: 'open',
      createdAt: '2026-12-11T00:00:00Z',
      updatedAt: '2026-12-11T00:00:00Z',
    };
    const partitioned = partitionAnnotationsForTarget([annAlpha], {
      repositoryKey: 'c:/repos/beta',
      filePath: 'src/shared.ts',
      baseRef: revB,
      afterSnapshotSha: snapB,
    });
    expect(partitioned.live).toEqual([]);
    expect(annotationTargetKey({ projectId: 'alpha', repositoryKey: 'c:/repos/alpha', revisionRef: revA, filePath: 'src/shared.ts' }))
      .not.toBe(annotationTargetKey({ projectId: 'beta', repositoryKey: 'c:/repos/beta', revisionRef: revB, filePath: 'src/shared.ts' }));
    expect(diffTargetKey('project:alpha', false)).not.toBe(diffTargetKey('project:beta', false));

    // Close / unmount while a refresh is in flight -> cancels request and ignores late resolution
    const dClosing = deferred<DiffPayload>();
    let closingSig!: AbortSignal;
    const pClosing = coord.load((_r, _s, sig) => {
      closingSig = sig;
      return dClosing.promise;
    });
    coord.cancelInFlight();
    expect(closingSig.aborted).toBe(true);
    expect(coord.view().busy).toBe(false);
    dClosing.resolve(diffA);
    await pClosing;
    expect(coord.view().data?.diff).toContain('BETA-CHANGE');

    // Fresh remount creates a new coordinator and loads cleanly
    const remounted = new DiffRequestCoordinator();
    remounted.setTarget('project:beta', false);
    await remounted.load(async () => diffB);
    expect(remounted.view().identityMatches).toBe(true);
    expect(remounted.view().data?.diff).toContain('BETA-CHANGE');
  });
});
