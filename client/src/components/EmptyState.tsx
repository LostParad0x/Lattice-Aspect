import type { LucideIcon } from 'lucide-react';

/**
 * A quiet state that reads as part of the design (2026-11-09: a panel with nothing to show was one grey sentence in the
 * corner of an empty box). It says what is not here, optionally why, and offers the next step when there is one. It
 * states only what the panel already knew: the words are the caller's own.
 */
export function EmptyState({ icon: Icon, title, note, hint, children }: { icon: LucideIcon; title: string; note?: string; hint?: string; children?: React.ReactNode }) {
  return (
    <div className="dp-empty" role="note" title={hint}>
      <span className="dp-empty-mark" aria-hidden>
        <Icon size={22} />
      </span>
      <b>{title}</b>
      {note ? <p>{note}</p> : null}
      {children ? <div className="dp-empty-actions">{children}</div> : null}
    </div>
  );
}
