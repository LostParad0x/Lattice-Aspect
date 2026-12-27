import type { ReactNode } from 'react';

/**
 * Decisions and questions (2026-12-01, slice 2; adapted from Beautiful UI's ValuePill, MIT, Copyright (c) 2026 Shane
 * Levine, THIRD_PARTY_NOTICES.md): one value set off in a sentence (a window, a size, a count) as a tinted pill with a
 * hairline ring of its own tint. Neutral by default; the accent for the figure a card leads with; a signal only when the
 * value is one (styles/ide-refine.css, `.ui-value`).
 */
export type ValueTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger';

export function ValuePill({ children, tone = 'neutral', className }: { children: ReactNode; tone?: ValueTone; className?: string }) {
  return <span className={`ui-value t-${tone}${className ? ` ${className}` : ''}`}>{children}</span>;
}
