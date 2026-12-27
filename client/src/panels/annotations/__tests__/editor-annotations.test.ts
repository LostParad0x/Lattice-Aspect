import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { builtinTheme, compileTheme } from '@shared/themes';
import { baseExtensions, editorTheme, themeCompartment } from '../../editor/cm';
import { editorAnnotationsField, setEditorAnnotations } from '../../editor/annotations';
import type { DiffAnnotationRecord, LinkedFindingInfo } from '../types';

const signal = compileTheme(builtinTheme('signal')!.appearance).editor;
const paper = compileTheme(builtinTheme('paper')!.appearance).editor;

const FULL_BASE_SHA = 'f64f4240123456789abcdef0123456789abcdef0';

const sampleAnn = (overrides: Partial<DiffAnnotationRecord> = {}): DiffAnnotationRecord => ({
  id: 'ann_ed_1',
  projectId: 'proj_1',
  repositoryKey: 'repo:main',
  revisionRef: FULL_BASE_SHA,
  filePath: 'src/app.ts',
  side: 'after',
  startLine: 2,
  endLine: 3,
  body: 'Guard null state here.',
  authorKind: 'human',
  authorId: 'owner',
  status: 'open',
  createdAt: '2026-12-07T12:00:00Z',
  updatedAt: '2026-12-07T12:00:00Z',
  ...overrides,
});

describe('CodeMirror 6 annotations extension', () => {
  it('tracks revision-bound annotations in state and preserves them across Signal <-> Paper theme switches', () => {
    const doc = 'line 1\nline 2\nline 3\nline 4\n';
    let state = EditorState.create({
      doc,
      extensions: baseExtensions({
        path: 'src/app.ts',
        readOnly: false,
        onSave: () => undefined,
        colors: signal,
        annotations: { onMarkerClick: () => undefined },
      }),
    });

    expect(state.field(editorAnnotationsField).annotations).toEqual([]);

    const blocking = sampleAnn({ id: 'ann_block', findingId: 'find_1', startLine: 2, endLine: 2 });
    const outdated = sampleAnn({ id: 'ann_old', status: 'outdated_moved', startLine: 4, endLine: 4 });
    const findings = new Map<string, LinkedFindingInfo>([
      [
        'find_1',
        {
          id: 'find_1',
          reviewId: 'rev_1',
          severity: 'blocking_defect',
          criterionRef: 'C1',
          summary: 'Blocker',
          evidence: 'Line 2',
          status: 'open',
        },
      ],
    ]);

    state = state.update({
      effects: setEditorAnnotations.of({
        annotations: [blocking, outdated],
        selectedId: 'ann_block',
        findingsById: findings,
      }),
    }).state;

    expect(state.field(editorAnnotationsField).annotations).toHaveLength(2);
    expect(state.field(editorAnnotationsField).selectedId).toBe('ann_block');

    // Verify computed line decorations include blocker + selected + outdated classes
    const decoFacets = state.facet(EditorView.decorations);
    const collectedClasses: string[] = [];
    for (const source of decoFacets) {
      if (typeof source === 'function') continue;
      source.between(0, state.doc.length, (_from, _to, deco) => {
        const cls = (deco.spec.attributes as { class?: string } | undefined)?.class;
        if (cls) collectedClasses.push(cls);
      });
    }
    expect(collectedClasses.some((c) => c.includes('cm-ann-line-blocker') && c.includes('cm-ann-line-selected'))).toBe(true);
    expect(collectedClasses.some((c) => c.includes('cm-ann-line-outdated'))).toBe(true);

    // Switching Signal -> Paper preserves annotations and document text
    const light = state.update({ effects: themeCompartment.reconfigure(editorTheme(paper)) }).state;
    expect(light.facet(EditorView.darkTheme)).toBe(false);
    expect(light.doc.toString()).toBe(doc);
    expect(light.field(editorAnnotationsField).annotations).toHaveLength(2);
  });

  it('BB-7: never clamps out-of-bounds line numbers onto live document lines and filters strictly by anchorTarget snapshot/revision', () => {
    const doc = 'line 1\nline 2\nline 3\n';
    let state = EditorState.create({
      doc,
      extensions: baseExtensions({
        path: 'src/app.ts',
        readOnly: false,
        onSave: () => undefined,
        colors: signal,
        annotations: { onMarkerClick: () => undefined },
      }),
    });

    const outOfBounds = sampleAnn({ id: 'ann_oob', startLine: 99, endLine: 102, snapshotSha: 'a'.repeat(64), worktreeId: 'wt_ed_a' });
    const wrongSnap = sampleAnn({ id: 'ann_wrong_snap', startLine: 2, endLine: 2, snapshotSha: 'b'.repeat(64), worktreeId: 'wt_ed_a' });
    const wrongWtSameBytes = sampleAnn({ id: 'ann_wrong_wt', startLine: 2, endLine: 2, snapshotSha: 'a'.repeat(64), worktreeId: 'wt_ed_b' });
    const legacySnapshotless = sampleAnn({ id: 'ann_legacy', startLine: 3, endLine: 3, snapshotSha: undefined });
    const branchRefNote = sampleAnn({ id: 'ann_branch', startLine: 3, endLine: 3, revisionRef: 'main', snapshotSha: 'a'.repeat(64), worktreeId: 'wt_ed_a' });
    const abbrevShaNote = sampleAnn({ id: 'ann_abbrev', startLine: 3, endLine: 3, revisionRef: 'f64f424', snapshotSha: 'a'.repeat(64), worktreeId: 'wt_ed_a' });
    const rightSnap = sampleAnn({ id: 'ann_right_snap', startLine: 1, endLine: 1, snapshotSha: 'a'.repeat(64), worktreeId: 'wt_ed_a' });

    state = state.update({
      effects: setEditorAnnotations.of({
        annotations: [outOfBounds, wrongSnap, wrongWtSameBytes, legacySnapshotless, branchRefNote, abbrevShaNote, rightSnap],
        selectedId: null,
        anchorTarget: {
          repositoryKey: 'repo:main',
          filePath: 'src/app.ts',
          side: 'after',
          afterSnapshotSha: 'a'.repeat(64),
          baseRef: FULL_BASE_SHA,
          worktreeId: 'wt_ed_a',
        },
      }),
    }).state;

    const lineNums: number[] = [];
    for (const source of state.facet(EditorView.decorations)) {
      if (typeof source === 'function') continue;
      source.between(0, state.doc.length, (from, _to, deco) => {
        const cls = (deco.spec.attributes as { class?: string } | undefined)?.class;
        if (cls?.includes('cm-ann-line')) lineNums.push(state.doc.lineAt(from).number);
      });
    }
    // Only line 1 matches rightSnap; wrongSnap, wrongWtSameBytes, legacySnapshotless, branchRefNote, and outOfBounds are omitted!
    expect(lineNums).toEqual([1]);
  });
});
