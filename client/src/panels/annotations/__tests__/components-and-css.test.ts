import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { builtinTheme, compileTheme } from '@shared/themes';
import { AnnotationCard } from '../AnnotationCard';
import { AnnotationComposer } from '../AnnotationComposer';
import { AnnotationRail } from '../AnnotationRail';
import { DiffGutterTable } from '../DiffGutterTable';
import { FileToIssueModal } from '../FileToIssueModal';
import { OwnerWaiverModal } from '../OwnerWaiverModal';
import { ProvenanceActivationModal } from '../ProvenanceActivationModal';
import { parseIntegrationHunk } from '../diff-lines';
import type { DiffAnnotationRecord, LinkedFindingInfo } from '../types';

const REV_OPEN = 'f64f4241234567890abcdef0123456789abcdef0';
const REV_OUTDATED = 'a1b2c3d1234567890abcdef0123456789abcdef0';
const REV_ORIGIN = '9001aaa1234567890abcdef0123456789abcdef0';
const REV_CURRENT = 'b2c3d4e1234567890abcdef0123456789abcdef0';

const annOpen: DiffAnnotationRecord = {
  id: 'ann_open_1',
  reviewId: 'rev_1',
  findingId: 'find_block_1',
  projectId: 'proj_1',
  repositoryKey: 'repo:main',
  revisionRef: REV_OPEN,
  filePath: 'server/orchestration/worktree-pool-coordinator.ts',
  side: 'after',
  startLine: 11,
  endLine: 12,
  body: 'Scope listAnnotations by repositoryKey.',
  authorKind: 'agent',
  authorId: 'orion',
  status: 'open',
  createdAt: '2026-12-07T12:00:00Z',
  updatedAt: '2026-12-07T12:00:00Z',
};

const annOutdated: DiffAnnotationRecord = {
  id: 'ann_outdated_1',
  projectId: 'proj_1',
  repositoryKey: 'repo:main',
  revisionRef: REV_OUTDATED,
  filePath: 'server/orchestration/worktree-pool-coordinator.ts',
  side: 'base',
  startLine: 11,
  endLine: 11,
  provenance: {
    originRevisionRef: REV_ORIGIN,
    originStartLine: 9,
    originEndLine: 9,
    reanchoredFromRef: REV_ORIGIN,
    reanchoredAt: '2026-12-07T11:30:00Z',
  },
  body: 'Old branch removed during refactor.',
  authorKind: 'human',
  authorId: 'owner',
  status: 'outdated_moved',
  createdAt: '2026-12-07T11:00:00Z',
  updatedAt: '2026-12-07T11:30:00Z',
};

const blockingFinding: LinkedFindingInfo = {
  id: 'find_block_1',
  reviewId: 'rev_1',
  severity: 'blocking_defect',
  criterionRef: 'G6 repo isolation',
  summary: 'Cross-repo HEAD collision',
  evidence: 'Missing repositoryKey filter',
  status: 'open',
};

const findingsMap = new Map<string, LinkedFindingInfo>([[blockingFinding.id, blockingFinding]]);
const emptyWaivers = new Map();

describe('Stage 5 Layout C components', () => {
  it('renders dual-column diff gutter badges and responsive inline fallback cards', () => {
    const lines = parseIntegrationHunk({
      id: 'h1',
      header: '@@ -10,2 +10,3 @@',
      before: [],
      lines: [
        { t: ' ', s: 'const repo = lookup();' },
        { t: '-', s: 'listAnnotations({ revisionRef });' },
        { t: '+', s: 'listAnnotations({ repositoryKey, revisionRef });' },
        { t: '+', s: 'return result;' },
      ],
      after: [],
    });

    const html = renderToStaticMarkup(
      createElement(DiffGutterTable, {
        filePath: annOpen.filePath,
        lines,
        annotations: [annOpen, annOutdated],
        findingsById: findingsMap,
        waiversByFindingId: emptyWaivers,
        selectedId: annOpen.id,
        expandedInlineIds: new Set([annOpen.id]),
        inlineFallbackActive: true,
        canAnnotate: true,
        projectId: 'proj_1',
        repositoryKey: 'repo:main',
        revisionRef: REV_OPEN,
        onAddLine: () => undefined,
        onClickBadge: () => undefined,
        onCancelComposer: () => undefined,
        onCreateAnnotation: async () => undefined,
        onResolve: () => undefined,
        onReanchor: async () => undefined,
        onOpenFileToIssue: () => undefined,
        onOpenWaiver: () => undefined,
      }),
    );

    expect(html).toContain('ann-gutter-badge t-blocking');
    expect(html).toContain('1 blocking');
    expect(html).toContain('ann-gutter-badge t-outdated');
    expect(html).toContain('1 outdated');
    // Inline fallback slot renders expanded annotation card with explicit owner waiver button
    expect(html).toContain('ann-inline-slot');
    expect(html).toContain('Record owner waiver');
  });

  it('renders AnnotationCard provenance chip, outdated re-anchor trigger, and disables direct issue downgrade on unwaived blocking_defect', () => {
    const blockingHtml = renderToStaticMarkup(
      createElement(AnnotationCard, {
        annotation: annOpen,
        finding: blockingFinding,
        onResolve: () => undefined,
        onOpenFileToIssue: () => undefined,
        onOpenWaiver: () => undefined,
      }),
    );
    expect(blockingHtml).toContain('Blocking defect');
    expect(blockingHtml).toContain('Record owner waiver');
    expect(blockingHtml).toContain('ann-author-orb');
    expect(blockingHtml).toContain('orion');
    expect(blockingHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*File to Issues/);

    const waivedHtml = renderToStaticMarkup(
      createElement(AnnotationCard, {
        annotation: annOpen,
        finding: blockingFinding,
        waiver: {
          decisionId: 'dec_waive_1',
          decisionText: 'Accepted for follow-up hardening sprint.',
          revisionRef: annOpen.revisionRef,
          authority: 'human_owner',
          createdAt: '2026-12-07T12:15:00Z',
        },
        onRevokeWaiver: async () => undefined,
        onResolve: () => undefined,
      }),
    );
    expect(waivedHtml).toContain('ann-waiver-box');
    expect(waivedHtml).toContain('Accepted for follow-up hardening sprint.');
    expect(waivedHtml).toContain('Revoke waiver');

    const outdatedHtml = renderToStaticMarkup(
      createElement(AnnotationCard, {
        annotation: annOutdated,
        currentRevisionRef: REV_CURRENT,
        suggestedRange: { startLine: 14, endLine: 14 },
        onReanchor: async () => undefined,
        onResolve: () => undefined,
      }),
    );
    expect(outdatedHtml).toContain('Outdated (moved)');
    expect(outdatedHtml).toContain('Re-anchored from 9001aaa (L9)');
    expect(outdatedHtml).toContain('Re-anchor to L14');
    expect(outdatedHtml).toContain('Edit lines…');
  });

  it('renders AnnotationRail, AnnotationComposer, FileToIssueModal, and OwnerWaiverModal with accessible dialog roles, separated other-revisions section, clean human copy, and inline modal errors', () => {
    const railHtml = renderToStaticMarkup(
      createElement(AnnotationRail, {
        annotations: [annOpen],
        otherAnnotations: [annOutdated],
        findingsById: findingsMap,
        waiversByFindingId: emptyWaivers,
        selectedId: annOpen.id,
        error: 'Could not save annotation.',
        onCollapse: () => undefined,
      }),
    );
    expect(railHtml).toContain('Review annotations');
    expect(railHtml).toContain('Collapse annotations rail');
    expect(railHtml).toContain('Other revisions / Outdated');
    expect(railHtml).toContain('Could not save annotation.');

    const composerHtml = renderToStaticMarkup(
      createElement(AnnotationComposer, {
        projectId: 'proj_1',
        repositoryKey: 'repo:main',
        revisionRef: REV_OPEN,
        target: { filePath: annOpen.filePath, side: 'after', startLine: 11, endLine: 11, source: 'diff' },
        onSubmit: () => undefined,
        onCancel: () => undefined,
      }),
    );
    expect(composerHtml).toContain('New diff annotation');
    expect(composerHtml).toContain('f64f424');
    expect(composerHtml).toContain('after (working)');

    const stagedComposerHtml = renderToStaticMarkup(
      createElement(AnnotationComposer, {
        projectId: 'proj_1',
        repositoryKey: 'repo:main',
        revisionRef: REV_OPEN,
        staged: true,
        target: { filePath: annOpen.filePath, side: 'after', startLine: 11, endLine: 11, source: 'diff' },
        onSubmit: () => undefined,
        onCancel: () => undefined,
      }),
    );
    expect(stagedComposerHtml).toContain('after (staged)');

    const issueHtml = renderToStaticMarkup(
      createElement(FileToIssueModal, {
        annotation: annOutdated,
        error: 'Issues board temporarily unavailable.',
        onConfirm: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(issueHtml).toContain('role="dialog"');
    expect(issueHtml).toContain('aria-modal="true"');
    expect(issueHtml).toContain('ic-s-inbox');
    expect(issueHtml).toContain('Status: Inbox');
    expect(issueHtml).toContain('Issues board temporarily unavailable.');
    expect(issueHtml).not.toContain('Idempotency:');

    const waiverHtml = renderToStaticMarkup(
      createElement(OwnerWaiverModal, {
        annotation: annOpen,
        finding: blockingFinding,
        error: 'Owner approval header expired.',
        onConfirm: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(waiverHtml).toContain('role="dialog"');
    expect(waiverHtml).toContain('Owner confirmation required');
    expect(waiverHtml).not.toContain('human_owner (verified)');
    expect(waiverHtml).toContain('Owner approval header expired.');
    expect(waiverHtml).toContain('never auto-waived');

    const provModalHtml = renderToStaticMarkup(
      createElement(ProvenanceActivationModal, {
        annotation: annOutdated,
        pendingInput: {
          revisionRef: REV_CURRENT,
          startLine: 14,
          endLine: 14,
        },
        error: 'SQLite database is temporarily busy.',
        onConfirm: () => undefined,
        onCancel: () => undefined,
      }),
    );
    expect(provModalHtml).toContain('role="dialog"');
    expect(provModalHtml).toContain('aria-modal="true"');
    expect(provModalHtml).toContain('You can&#x27;t undo this upgrade.');
    expect(provModalHtml).toContain('It keeps the comment&#x27;s original place and every move after that');
    expect(provModalHtml).toContain('the app makes a backup and checks it');
    expect(provModalHtml).toContain('If that check fails, nothing is upgraded.');
    expect(provModalHtml).toContain('Older versions:');
    expect(provModalHtml).toContain('an older Lattice Aspect can still open this data, but can&#x27;t change it.');
    expect(provModalHtml).not.toContain('cannot open a v7 database');
    for (const rawColumn of ['origin_revision_ref', 'origin_start_line', 'origin_end_line', 'reanchored_from_ref', 'reanchored_at']) {
      expect(provModalHtml).not.toContain(rawColumn);
    }
    expect(provModalHtml).toContain('Cancel');
    expect(provModalHtml).toContain('Upgrade and move comment');
    expect(provModalHtml).toContain('role="alert"');
    expect(provModalHtml).toContain('SQLite database is temporarily busy.');

    const heldRailHtml = renderToStaticMarkup(
      createElement(AnnotationRail, {
        annotations: [annOpen],
        otherAnnotations: [annOutdated],
        findingsById: findingsMap,
        waiversByFindingId: emptyWaivers,
        provenanceHeldNotice: 'Re-anchor held: provenance storage was not activated and the database schema was left untouched.',
        onDismissProvenanceHeld: () => undefined,
      }),
    );
    expect(heldRailHtml).toContain('ann-held-banner');
    expect(heldRailHtml).toContain('database schema was left untouched');

    // Mutable branch name or abbreviated 7-char SHA as currentRevisionRef MUST disable quick re-anchor button on AnnotationCard.
    for (const badCurRef of ['main', 'f64f424']) {
      const badRefCardHtml = renderToStaticMarkup(
        createElement(AnnotationCard, {
          annotation: annOutdated,
          currentRevisionRef: badCurRef,
          onReanchor: async () => undefined,
        }),
      );
      expect(badRefCardHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*Re-anchor to/);
    }
  });
});

describe('Stage 5 CSS theme-token hygiene (Signal & Paper)', () => {
  const cssFiles = [
    path.resolve(__dirname, '../annotations.css'),
    path.resolve(__dirname, '../../diff-review.css'),
  ];
  const knownThVars = new Set(Object.keys(compileTheme(builtinTheme('signal')!.appearance).vars));

  for (const file of cssFiles) {
    const name = path.basename(file);
    const raw = fs.readFileSync(file, 'utf8');
    const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');

    it(`${name} holds zero literal colours and zero !important`, () => {
      expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(css).not.toMatch(/\brgba?\(\s*\d/i);
      expect(css).not.toMatch(/\bhsla?\(\s*\d/i);
      expect(css).not.toMatch(/\b(?:oklch|oklab|lab|lch|hwb)\(\s*\d/i);
      expect(css).not.toMatch(/:\s*(?:white|black)\b|[\s,(](?:white|black)\s*[),\d]/i);
      expect(css).not.toMatch(/!\s*important/i);
    });

    it(`${name} defines no --th-* properties, references only valid --th-* tokens, and uses no literal 9-17px font sizes`, () => {
      expect([...css.matchAll(/(?:^|[;{\s])(--th-[a-z0-9-]+)\s*:/g)]).toEqual([]);
      const unknown = [...css.matchAll(/var\(\s*(--th-[a-z0-9-]+)/g)]
        .map((m) => m[1]!)
        .filter((v) => !knownThVars.has(v));
      expect(unknown).toEqual([]);

      const badSizes: string[] = [];
      for (const m of css.matchAll(/(^|[;{\s])(font-size|font)\s*:\s*([^;{}]+)/g)) {
        const sizes = [...m[3]!.matchAll(/(?<![\w./-])(\d+(?:\.\d+)?)px\b/g)].map((s) => Number(s[1]));
        const set = m[2] === 'font' ? sizes.slice(0, 1) : sizes;
        if (set.some((px) => px >= 9 && px <= 17)) badSizes.push(`${m[2]}: ${m[3]!.trim()}`);
      }
      expect(badSizes).toEqual([]);
    });
  }
});
