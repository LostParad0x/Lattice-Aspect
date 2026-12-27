import type { ReactNode } from 'react';
import type { IssuePriority, IssueType } from '@shared/issues';

/** Small pieces the touch view's screens share (docs/issues/notes/E.md "Design"). Status is always said in words. */
export const TYPE_LABEL: Record<IssueType, string> = { bug: 'Bug', idea: 'Idea', improvement: 'Improvement', general: 'General' };
export const PRIORITY_LABEL: Record<IssuePriority, string> = { none: 'No priority', low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' };

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
export const day = (iso: string) => iso.slice(0, 10);

export type Tone = 'quiet' | 'busy' | 'ok' | 'warn' | 'bad';
/** A state said in a word and a sentence; the colour only repeats it (green, amber, red are signals). */
export function Banner({ tone, title, children, actions }: { tone: Tone; title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div className={`tv-banner tv-${tone}`} role={tone === 'bad' ? 'alert' : 'status'} aria-live="polite">
      <div className="tv-banner-text"><strong>{title}.</strong> {children}</div>
      {actions ? <div className="tv-banner-actions">{actions}</div> : null}
    </div>
  );
}

export function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="tv-section" aria-label={title}>
      <div className="tv-section-head"><h2>{title}</h2>{aside}</div>
      {children}
    </section>
  );
}

/** A choice among a few words, as large touch buttons (a radio group to assistive technology). */
export function Choice<T extends string>({ label, value, options, onChange, disabled }: { label: string; value: T; options: ReadonlyArray<{ value: T; label: string }>; onChange: (v: T) => void; disabled?: boolean }) {
  return (
    <div className="tv-choice" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} className={value === o.value ? 'on' : ''} disabled={disabled} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}

/** Saved on this device, not fresh from the PC: said with its time. */
export function SavedHere({ at }: { at: string }) {
  return <p className="tv-saved-here">Saved on this device at {at.slice(0, 16).replace('T', ' ')} UTC. The PC could not be reached, so this may be out of date.</p>;
}
