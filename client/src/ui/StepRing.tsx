/**
 * Decisions and questions (2026-12-01, slice 2; adapted from Beautiful UI's TaskRows status ring, MIT, Copyright (c) 2026
 * Shane Levine, THIRD_PARTY_NOTICES.md): a step's number in a small ring. Its state only changes the ring's colour: a
 * step not yet decided keeps the hairline, the current one the accent, a decided one the signal its decision carries
 * (ok, warn) or the strong line. The number stays, so a step is still named by it. Hidden from a screen reader: the row
 * it sits in names the step in words (styles/ide-refine.css, `.ui-step-ring`).
 */
export type StepRingState = 'todo' | 'current' | 'ok' | 'warn' | 'done';

export function StepRing({ n, state = 'todo', className }: { n: number; state?: StepRingState; className?: string }) {
  return <span className={`ui-step-ring s-${state}${className ? ` ${className}` : ''}`} aria-hidden="true">{n}</span>;
}
