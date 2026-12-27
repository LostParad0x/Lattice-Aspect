import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, GripVertical, Plus, RotateCcw, Search, X, type LucideIcon } from 'lucide-react';
import { useWorkspaces } from './store';
import { keepNavItem, moveNavItem, resetNav } from './nav-tools';

/**
 * The sidebar's editor (2026-12-21, the owner: "Users need to be able to set the tools they use all the time"): the tools in
 * the sidebar in their order, and every other tool to add. Each change shows in the sidebar at once and is saved as it is made.
 * Moving works by dragging, with the arrows, and with the arrow keys on a row's handle.
 */
export interface NavEntry { id: string; label: string; icon: LucideIcon; about?: string }

export function NavToolsEditor({ entries, others }: { entries: NavEntry[]; others: NavEntry[] }) {
  const changed = useWorkspaces((s) => !!s.prefs.nav);
  const [q, setQ] = useState('');
  const [drag, setDrag] = useState<string>();
  const [over, setOver] = useState<string>();
  const needle = q.trim().toLowerCase();
  const found = useMemo(() => (needle ? others.filter((o) => o.label.toLowerCase().includes(needle) || (o.about ?? '').toLowerCase().includes(needle)) : others), [others, needle]);
  const end = () => { setDrag(undefined); setOver(undefined); };
  const at = (id: string | undefined) => entries.findIndex((e) => e.id === id);
  const step = (i: number, by: -1 | 1, from: HTMLElement) => {
    const row = entries[i], to = entries[i + by];
    if (!row || !to) return;
    const list = from.closest('ul'), part = from.dataset.part;
    moveNavItem(row.id, to.id);
    // a moved row's button loses the focus with its place in the page: it gets it back, so the next press moves it again
    requestAnimationFrame(() => {
      const li = [...(list?.children ?? [])].find((x) => (x as HTMLElement).dataset.id === row.id);
      const same = li?.querySelector<HTMLButtonElement>(`[data-part="${part}"]`);
      (same && !same.disabled ? same : li?.querySelector<HTMLButtonElement>('[data-part="grip"]'))?.focus();
    });
  };
  return (
    <div className="nte">
      <h3 className="nte-head">In the sidebar</h3>
      <ul className="nte-list" role="list" aria-label="Tools in the sidebar">
        {entries.map((e, i) => {
          const Icon = e.icon;
          const mark = over === e.id && drag && drag !== e.id ? (at(drag) < i ? ' after' : ' before') : '';
          return (
            <li
              key={e.id}
              data-id={e.id}
              className={`nte-row${drag === e.id ? ' dragged' : ''}${mark}`}
              draggable
              onDragStart={(ev) => { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', e.label); setDrag(e.id); }}
              onDragOver={(ev) => { if (!drag) return; ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; if (over !== e.id) setOver(e.id); }}
              onDrop={(ev) => { if (!drag) return; ev.preventDefault(); if (drag !== e.id) moveNavItem(drag, e.id); end(); }}
              onDragEnd={end}
            >
              <button
                type="button"
                className="nte-grip"
                data-part="grip"
                title="Drag to move, or use the up and down arrow keys"
                aria-label={`Move ${e.label}, ${i + 1} of ${entries.length}. Use the up and down arrow keys.`}
                onKeyDown={(ev) => { if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return; ev.preventDefault(); step(i, ev.key === 'ArrowUp' ? -1 : 1, ev.currentTarget); }}
              >
                <GripVertical size={14} aria-hidden />
              </button>
              <Icon size={15} aria-hidden />
              <span className="nte-name">{e.label}</span>
              <button type="button" className="sw-icon-btn nte-step" data-part="up" disabled={i === 0} title="Move up" aria-label={`Move ${e.label} up`} onClick={(ev) => step(i, -1, ev.currentTarget)}><ArrowUp size={13} /></button>
              <button type="button" className="sw-icon-btn nte-step" data-part="down" disabled={i === entries.length - 1} title="Move down" aria-label={`Move ${e.label} down`} onClick={(ev) => step(i, 1, ev.currentTarget)}><ArrowDown size={13} /></button>
              <button type="button" className="sw-icon-btn" title="Take out of the sidebar" aria-label={`Take ${e.label} out of the sidebar`} onClick={() => keepNavItem(e.id, false)}><X size={13} /></button>
            </li>
          );
        })}
      </ul>
      {entries.length ? null : <p className="nte-none">No tools in the sidebar. Add the ones you use most below.</p>}
      <button type="button" className="nte-reset" disabled={!changed} onClick={resetNav}><RotateCcw size={12} aria-hidden /> Go back to the standard list</button>
      <h3 className="nte-head">Other tools</h3>
      <label className="sw-lib-search">
        <Search size={13} aria-hidden />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a tool" aria-label="Find a tool to add to the sidebar" />
      </label>
      <ul className="nte-list" role="list" aria-label="Other tools">
        {found.map((o) => {
          const Icon = o.icon;
          return (
            <li key={o.id}>
              <button type="button" className="nte-row nte-add" title={o.about ? `${o.about}\nClick to add it to the sidebar.` : 'Click to add it to the sidebar.'} aria-label={`Add ${o.label} to the sidebar`} onClick={() => keepNavItem(o.id, true)}>
                <Icon size={15} aria-hidden />
                <span className="nte-name">{o.label}</span>
                <Plus size={14} aria-hidden />
              </button>
            </li>
          );
        })}
      </ul>
      {found.length ? null : <p className="nte-none">{needle ? `No other tool matches “${q.trim()}”.` : 'Every tool is in the sidebar.'}</p>}
    </div>
  );
}
