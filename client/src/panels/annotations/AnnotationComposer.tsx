import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { ComposerTarget, CreateDiffAnnotationInput, DiffAnnotationSide } from './types';
import { formatLineRange, isSymbolicOrMissingRef, shortRef } from './diff-lines';

export interface AnnotationComposerProps {
  projectId: string;
  repositoryKey: string;
  revisionRef: string;
  snapshotSha?: string;
  worktreeId?: string;
  staged?: boolean;
  target: ComposerTarget;
  busy?: boolean;
  error?: string | null;
  /** Optional resolver for updated lineAnchorContent when user edits side or endLine. */
  resolveAnchorContent?: (side: DiffAnnotationSide, startLine: number, endLine: number) => string | undefined;
  onSubmit: (input: CreateDiffAnnotationInput) => Promise<void> | void;
  onCancel: () => void;
}

/**
 * Line-bound annotation composer. Binds strictly to (projectId, repositoryKey, revisionRef, filePath, side,
 * startLine, endLine) plus extracted `lineAnchorContent`. Never submits automatically; Escape closes.
 */
export function AnnotationComposer({
  projectId,
  repositoryKey,
  revisionRef,
  snapshotSha,
  worktreeId,
  staged = false,
  target,
  busy = false,
  error,
  resolveAnchorContent,
  onSubmit,
  onCancel,
}: AnnotationComposerProps) {
  const [side, setSide] = useState<DiffAnnotationSide>(target.side);
  const [startLine, setStartLine] = useState<number>(Math.max(1, target.startLine));
  const [endLine, setEndLine] = useState<number>(Math.max(target.startLine, target.endLine));
  const [body, setBody] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const missingExactRef = isSymbolicOrMissingRef(revisionRef) || !repositoryKey.trim();

  useEffect(() => {
    setSide(target.side);
    setStartLine(Math.max(1, target.startLine));
    setEndLine(Math.max(target.startLine, target.endLine));
  }, [target.filePath, target.side, target.startLine, target.endLine]);

  useEffect(() => {
    textareaRef.current?.focus();
  }, [target.filePath, target.startLine, target.side]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = body.trim();
    if (!trimmed || busy || missingExactRef) return;
    const safeStart = Math.max(1, Math.floor(startLine) || 1);
    const safeEnd = Math.max(safeStart, Math.floor(endLine) || safeStart);
    const anchorContent = resolveAnchorContent ? resolveAnchorContent(side, safeStart, safeEnd) : target.lineAnchorContent;
    void onSubmit({
      projectId,
      repositoryKey,
      revisionRef: revisionRef.trim(),
      filePath: target.filePath,
      side,
      startLine: safeStart,
      endLine: safeEnd,
      body: trimmed,
      ...(side === 'after' && snapshotSha ? { snapshotSha } : {}),
      ...(side === 'after' && worktreeId ? { worktreeId } : {}),
      ...(side === 'after' && !worktreeId && staged ? { staged: true } : {}),
      ...(anchorContent ? { lineAnchorContent: anchorContent } : {}),
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && body.trim() && !busy) {
      e.preventDefault();
      handleSubmit(e);
    }
  };

  return (
    <form className="ann-composer" onSubmit={handleSubmit} onKeyDown={handleKeyDown} aria-label="New diff annotation">
      <div className="ann-composer-head">
        <span>
          Annotate <code>{formatLineRange(startLine, Math.max(startLine, endLine))}</code> · {side} · <code>{shortRef(revisionRef)}</code>
        </span>
        <button type="button" className="btn ghost sm" onClick={onCancel} aria-label="Close annotation composer">
          <X size={12} aria-hidden />
        </button>
      </div>

      <div className="ann-field-row">
        <div className="ann-field">
          <label htmlFor="ann-cmp-side">Side</label>
          <select
            id="ann-cmp-side"
            className="ann-select"
            value={side}
            disabled={busy || target.source === 'editor'}
            onChange={(e) => setSide(e.target.value as DiffAnnotationSide)}
          >
            <option value="after">{staged ? 'after (staged)' : 'after (working)'}</option>
            <option value="base">base (before)</option>
          </select>
        </div>
        <div className="ann-field">
          <label htmlFor="ann-cmp-start">Start line</label>
          <input
            id="ann-cmp-start"
            className="ann-input"
            type="number"
            min={1}
            value={startLine}
            disabled={busy}
            onChange={(e) => {
              const v = Math.max(1, Number(e.target.value) || 1);
              setStartLine(v);
              setEndLine((cur) => Math.max(v, cur));
            }}
          />
        </div>
        <div className="ann-field">
          <label htmlFor="ann-cmp-end">End line</label>
          <input
            id="ann-cmp-end"
            className="ann-input"
            type="number"
            min={startLine}
            value={endLine}
            disabled={busy}
            onChange={(e) => setEndLine(Math.max(startLine, Number(e.target.value) || startLine))}
          />
        </div>
      </div>

      <div className="ann-field">
        <label htmlFor="ann-cmp-body">Annotation note</label>
        <textarea
          ref={textareaRef}
          id="ann-cmp-body"
          className="ann-textarea"
          value={body}
          disabled={busy || missingExactRef}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Write review feedback…"
        />
      </div>

      {missingExactRef ? (
        <div className="ann-identity-hint" role="note">
          Exact revision identity is unavailable for this file; cannot save a new annotation.
        </div>
      ) : null}

      {error ? (
        <div className="ann-error-banner" role="alert">
          {error}
        </div>
      ) : null}

      <div className="ann-composer-foot">
        <span className="ann-meta">Esc cancels · Ctrl+Enter submits</span>
        <div className="ann-rail-head-actions">
          <button type="button" className="btn ghost sm" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn primary sm" disabled={busy || missingExactRef || !body.trim()}>
            {busy ? 'Saving…' : 'Add annotation'}
          </button>
        </div>
      </div>
    </form>
  );
}
