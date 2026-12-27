import { useId, type ReactNode } from 'react';

/**
 * The Image and video panel's form parts (LocalMedia.tsx and its Generate tab, LocalMediaGenerate.tsx): the launch profile
 * form's layout (styles/tools.css "lp-"), a section of six even columns with an optional title, and a labelled field.
 */

/** A persistent label stays distinct from the progress text as the live reading changes. */
export function CommitWarning({ message }: { message?: string }) {
  return message ? <p className="mv-commit-warning tiny" role="note"><strong>Low Windows commit space</strong><br />{message}</p> : null;
}

/** How many of the form's six columns a field takes. */
export type Span = 's1' | 's2' | 's3' | 's4' | 's5' | 's6';

export function Section({ title, children }: { title?: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className="lp-sec" {...(title ? { role: 'group', 'aria-labelledby': id } : {})}>
      {title ? (
        <h5 className="lp-h" id={id}>
          {title}
        </h5>
      ) : null}
      <div className="lp-grid">{children}</div>
    </div>
  );
}

export function Field({ label, span, why, title, children }: { label: string; span: Span; why?: string; title?: string; children: ReactNode }) {
  return (
    <label className={`lp-field ${span}`} title={title}>
      <span className="lp-cap">{label}</span>
      {children}
      {why ? <span className="lp-reason sy-warn tiny" role="note">{why}</span> : null}
    </label>
  );
}
