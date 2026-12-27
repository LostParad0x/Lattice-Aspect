/**
 * A small progress ring (2026-11-30, UI package 1; adapted from Beautiful UI's ProgressRing, MIT, Copyright (c) 2026
 * Shane Levine, THIRD_PARTY_NOTICES.md): a track and an arc whose length is the progress, drawn in the colour of the text
 * around it (`currentColor`), with an optional figure in its centre in even digits. The arc eases to a new value on the
 * house curve and stops easing with reduced motion (styles/ide-refine.css, `.ui-ring`). It says only what the caller
 * measured: `value` is the share done, from 0 to 1, clamped.
 */
export function ProgressRing({ value, label, size = 28, stroke = 2, figure, className }: { value: number; label: string; size?: number; stroke?: number; figure?: string | number; className?: string }) {
  const share = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  const r = (size - stroke) / 2;
  const length = 2 * Math.PI * r;
  const percent = Math.round(share * 100);
  return (
    <span className={className ? `ui-ring ${className}` : 'ui-ring'} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" focusable="false">
        <circle className="ui-ring-track" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} />
        <circle className="ui-ring-arc" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} strokeDasharray={length} strokeDashoffset={length * (1 - share)} />
      </svg>
      {figure !== undefined ? <span className="ui-ring-num" aria-hidden="true">{figure}</span> : null}
    </span>
  );
}
