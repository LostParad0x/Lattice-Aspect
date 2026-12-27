import { useId, useState, type ReactNode } from 'react';

/**
 * The Settings window's pieces (2026-11-12, the two-pane layout the owner approved from the mock): a small label over a group
 * of rows, and a row that says the setting's name, one line on what it does and its control on the right. What a row
 * needs more words for is behind "What this does", a real button that opens it in place; the words are in the page
 * either way (hidden until asked for), so nothing a setting promises is lost by folding it. Settings.css draws them.
 */

/** The small capitals over a group. */
export function SetLabel({ children, id, setting }: { children: ReactNode; id?: string; setting?: string }) {
  return (
    <h4 className="set-label" id={id} data-setting={setting}>
      {children}
    </h4>
  );
}

/** One rounded block of rows. */
export function SetGroup({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div className="set-group" role={label ? 'group' : undefined} aria-label={label}>
      {children}
    </div>
  );
}

/** A line under a label or in a group that is not a setting: a note, a list's empty state, a reading in progress. */
export function SetNote({ children, tone }: { children: ReactNode; tone?: 'err' | 'warn' }) {
  return <p className={`set-note${tone ? ` ${tone}` : ''}`}>{children}</p>;
}

export interface SetRowProps {
  /** The catalog's id (catalog.ts), so a search hit can bring the row into view. */
  id?: string;
  name: ReactNode;
  /** One line: what it does, or how it stands now. */
  hint?: ReactNode;
  /** The longer explanation, behind "What this does". */
  detail?: ReactNode;
  /** The control, on the right. */
  children?: ReactNode;
  /** Under the row, the whole width and always shown: a list, a field too wide for the right, a warning. */
  extra?: ReactNode;
  className?: string;
  'data-module'?: string;
}

/** A sentence ends with its own stop, so the button follows a space; a phrase ("Read 2m ago · Anthropic") takes a dot. */
const joiner = (hint: ReactNode): string => (typeof hint === 'string' && /[.!?…:]$/.test(hint.trim()) ? ' ' : ' · ');

export function SetRow({ id, name, hint, detail, children, extra, className, 'data-module': module }: SetRowProps) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  return (
    <div className={`set-row${className ? ` ${className}` : ''}`} data-setting={id} data-module={module}>
      <div className="what">
        <b>{name}</b>
        {hint || detail ? (
          <small>
            {hint}
            {detail ? (
              <>
                {hint ? joiner(hint) : null}
                <button type="button" className="set-more" aria-expanded={open} aria-controls={detailId} onClick={() => setOpen((o) => !o)}>
                  {open ? 'Hide' : 'What this does'}
                  <span aria-hidden="true">{open ? ' ‹' : ' ›'}</span>
                </button>
              </>
            ) : null}
          </small>
        ) : null}
      </div>
      {children !== undefined && children !== null ? <div className="ctl">{children}</div> : null}
      {extra ? <div className="set-extra">{extra}</div> : null}
      {detail ? (
        <div className="set-detail" id={detailId} hidden={!open}>
          {detail}
        </div>
      ) : null}
    </div>
  );
}

/**
 * An on/off setting: a checkbox drawn as a switch, so Space toggles it, a screen reader says "switch, on" and the focus
 * ring shows. The name it is read with is the row's name.
 */
export function Toggle({ label, checked, disabled, title, onChange }: { label: string; checked: boolean; disabled?: boolean; title?: string; onChange: (on: boolean) => void }) {
  return <input type="checkbox" role="switch" className="set-switch" aria-label={label} checked={checked} disabled={disabled} title={title} onChange={(e) => onChange(e.target.checked)} />;
}
