/**
 * Decisions and questions (2026-12-01, slice 2; adapted from Beautiful UI's RecommendationCard meter, MIT, Copyright (c)
 * 2026 Shane Levine, THIRD_PARTY_NOTICES.md): three short bars, as many lit as the level, and the level's words beside
 * them. It only draws a judgement the caller already holds: the words are the caller's own, the bars are hidden from a
 * screen reader (the words say it), and a level outside 0 to 3 is clamped. The lit bars take the signal's colour, ease to
 * a new level, and stop easing with reduced motion (styles/ide-refine.css, `.ui-meter`).
 */
export type MeterTone = 'ok' | 'info' | 'warn' | 'danger' | 'neutral';

export function Meter({ level, words, tone = 'neutral', className }: { level: number; words: string; tone?: MeterTone; className?: string }) {
  const lit = Number.isFinite(level) ? Math.min(3, Math.max(0, Math.round(level))) : 0;
  return <span className={`ui-meter t-${tone}${className ? ` ${className}` : ''}`} data-level={lit}>
    <span className="ui-meter-bars" aria-hidden="true">{[1, 2, 3].map((b) => <i key={b} className={b <= lit ? 'on' : undefined} />)}</span>
    <span className="ui-meter-words">{words}</span>
  </span>;
}
