import { useState, type ReactNode } from 'react';

/** A long message folds to its first lines (2026-10-11): briefs, reports and quoted evidence stay one click away.
 * short: an assignment (the task brief and the instructions the app sends with it) shows its first lines only. */
export function Folded({ text, children, short }: { text: string; children: ReactNode; short?: boolean }) {
  const lines = text.split('\n').length, long = short ? lines > 3 || text.length > 320 : lines > 12 || text.length > 1100;
  const [open, setOpen] = useState(false);
  if (!long) return <div className="managed-message-text">{children}</div>;
  return <>
    <div className={`managed-message-text${open ? '' : short ? ' folded short' : ' folded'}`}>{children}</div>
    <button className="room-fold" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Show less' : short ? 'Show the full assignment' : 'Show all'}</button>
  </>;
}
