import type { CSSProperties } from 'react';

/**
 * A placeholder for something that is on its way (2026-11-30, UI package 1; the sweep is adapted from Beautiful UI's
 * shimmer, MIT, Copyright (c) 2026 Shane Levine, THIRD_PARTY_NOTICES.md): a block, or a line of text when `text` is set,
 * with light sweeping across it that stops with reduced motion (styles/ide-refine.css, `.ui-skeleton`). It is hidden
 * from assistive technology: whatever is loading says so in words of its own (a status line), never through this.
 */
export function Skeleton({ width, height, text = false, className, style }: { width?: number | string; height?: number | string; text?: boolean; className?: string; style?: CSSProperties }) {
  const classes = ['ui-skeleton', text ? 'text' : '', className ?? ''].filter(Boolean).join(' ');
  const size: CSSProperties = { ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}), ...style };
  return <span className={classes} aria-hidden="true" style={Object.keys(size).length ? size : undefined} />;
}
