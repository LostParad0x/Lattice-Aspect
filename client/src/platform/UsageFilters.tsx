import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { CalendarDays, Check, ChevronDown, Plus, Search, Star, X } from 'lucide-react';
import { calendar, type UsageAnalytics } from '@shared/usage-analytics';
import { TOKEN_KEEP_DAYS } from '@shared/usage-tokens';
import { exact, fmt, labelOf, missing, nameOf, shortId, valueOf } from './usage-analysis';
import { allUsage, captions, fields, optionsFor, type Field, type Period, type Selection } from './usage-dashboard';

const favoritesKey = 'lattice.usage.favorite-models.v2';
function favorites() {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(favoritesKey) ?? '[]');
    if (Array.isArray(saved)) return saved.filter((s): s is string => typeof s === 'string').slice(0, 100);
  } catch { /* storage is optional */ }
  return [];
}

function activeName(key: Field, pick: Selection, data: UsageAnalytics) {
  const value = pick[key];
  if (key === 'model') return pick.model.length > 1 ? pick.model.length + ' models' : pick.model[0] === '' ? 'Unassigned model' : pick.model[0];
  if (typeof value !== 'string') return;
  if (value === '') return missing + ' ' + (key === 'session' ? 'conversation' : key);
  if (key === 'provider') return value;
  const f = data.facts.find(row => valueOf(row, key) === value);
  return f ? labelOf(f, key, data) : shortId(value);
}

interface FilterProps {
  data: UsageAnalytics;
  days: string[];
  selection: Selection;
  change: (s: Selection) => void;
}

/** Opening a selector never changes the selection. A regular click solos a model,
 * + adds it alongside the current lines. All selections are local to this view. */
export function UsageFilters({ data, days, selection, change }: FilterProps) {
  const [field, setField] = useState<Field>();
  const [search, setSearch] = useState('');
  const [stars, setStars] = useState(favorites);
  const host = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const id = useId();
  const close = () => { setField(undefined); trigger.current?.focus({ preventScroll: true }); };
  useEffect(() => {
    if (!field) return;
    const doc = host.current!.ownerDocument;
    const outside = (e: Event) => { if (!host.current?.contains(e.target as Node)) setField(undefined); };
    doc.addEventListener('pointerdown', outside);
    doc.addEventListener('focusin', outside);
    return () => { doc.removeEventListener('pointerdown', outside); doc.removeEventListener('focusin', outside); };
  }, [field]);
  const items = useMemo(() => field ? optionsFor(data, days, selection, field) : [], [data, days, selection, field]);
  const filtered = items.filter(b => (b.name + ' ' + b.value + ' ' + nameOf(b.rows[0]!)).toLowerCase().includes(search.toLowerCase().trim()));
  const sections = new Map<string, typeof filtered>();
  for (const b of filtered) {
    const section = field === 'model' ? stars.includes(b.value) ? 'Favorites' : b.value ? nameOf(b.rows[0]!) : 'Other' : '';
    if (!sections.has(section)) sections.set(section, []);
    sections.get(section)!.push(b);
  }
  const [limit, setLimit] = useState(60);
  const toggleStar = (id: string) => {
    const next = stars.includes(id) ? stars.filter(x => x !== id) : [id, ...stars].slice(0, 100);
    setStars(next);
    try { localStorage.setItem(favoritesKey, JSON.stringify(next)); } catch { /* in memory */ }
  };
  const reset = (key: Field) => change({ ...selection, [key]: key === 'model' ? [] : undefined });
  const names = useMemo(() => fields.map(k => activeName(k, selection, data)), [selection, data]);
  let rendered = 0;
  return <div className="uv-filters" ref={host} onKeyDown={e => {
    if (field && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  }}>
    {fields.map((k, i) => {
      const label = names[i] ?? 'All ' + captions[k].toLowerCase();
      return <div className="uv-pick" key={k} data-active={!!names[i]}>
        <button type="button" aria-label={captions[k] + ' · ' + label} aria-expanded={field === k} aria-controls={field === k ? id : undefined}
          title={label} onClick={e => {
            trigger.current = e.currentTarget;
            setField(field === k ? undefined : k); setSearch(''); setLimit(60);
          }}><span>{label}</span><ChevronDown size={13} /></button>
        {names[i] && <button type="button" aria-label={'Clear ' + captions[k]} onClick={() => { reset(k); setField(undefined); }}><X size={13} /></button>}
      </div>;
    })}
    {names.some(Boolean) && <button type="button" className="btn sm ghost" onClick={() => { change(allUsage); setField(undefined); }}>Clear all</button>}
    {field && <section key={field} id={id} className="uv-menu" aria-label={captions[field] + ' filter'}>
      <label className="uv-find"><Search size={15} />
        <input autoFocus aria-label={'Find ' + captions[field].toLowerCase()} placeholder={'Search ' + captions[field].toLowerCase()} value={search}
          onChange={e => { setSearch(e.target.value); setLimit(60); }}
          onKeyDown={e => {
            if (e.key === 'ArrowDown' || e.key === 'Enter') {
              const first = host.current?.querySelector<HTMLButtonElement>('.uv-option');
              if (first) { e.preventDefault(); if (e.key === 'Enter') first.click(); else first.focus(); }
            }
          }} />
        <button type="button" onClick={close} aria-label="Close filter"><X size={15} /></button>
      </label>
      <div className="ua-between">
        <button type="button" onClick={() => { reset(field); close(); }}>All {captions[field].toLowerCase()}</button>
        <small>{field === 'model' ? 'Select one or use + to compare up to four' : filtered.length + ' matches'}</small>
      </div>
      <div className="uv-options">
        {!filtered.length && <p role="status">No matches in this period and selection.</p>}
        {[...sections].sort(([a], [b]) => a === 'Favorites' ? -1 : b === 'Favorites' ? 1 : 0).map(([section, list]) => {
          const shown = list.slice(0, Math.max(0, limit - rendered));
          rendered += shown.length;
          if (!shown.length) return null;
          return <div key={section}>
            {section && <small>{section}</small>}
            {shown.map(b => {
              const chosen = field === 'model' ? selection.model.includes(b.value) : selection[field] === b.value;
              const name = section === 'Favorites' ? b.value : b.name;
              return <div className="uv-choice" key={b.value}>
                <button type="button" className="uv-option" title={(b.value || b.name) + ' · ' + exact(b.totals.total) + ' tokens'}
                  aria-pressed={chosen} onClick={() => { change({ ...selection, [field]: field === 'model' ? [b.value] : b.value }); close(); }}>
                  <span>{name}</span><b>{fmt(b.totals.total)}</b>
                </button>
                {field === 'model' && <>
                  <button type="button" aria-label={(chosen ? 'Remove ' : 'Compare ') + name} aria-pressed={chosen} disabled={!chosen && selection.model.length >= 4}
                    onClick={() => change({ ...selection, model: chosen ? selection.model.filter(v => v !== b.value) : [...selection.model, b.value] })}>
                    {chosen ? <Check size={15} /> : <Plus size={15} />}</button>
                  {b.value && <button type="button" aria-label={'Favorite ' + name} aria-pressed={stars.includes(b.value)} onClick={() => toggleStar(b.value)}>
                    <Star size={14} fill={stars.includes(b.value) ? 'currentColor' : 'none'} /></button>}
                </>}
              </div>;
            })}
          </div>;
        })}
        {filtered.length > limit && <button type="button" onClick={() => setLimit(n => n + 60)}>More results</button>}
      </div>
    </section>}
  </div>;
}

const presets = [['today', 'Today'], [7, '7d'], [30, '30d'], ['month', 'Month'], [90, '90d']] as const;
export function UsagePeriod({ period, days, today, change }: { period: Period; days: string[]; today: string; change: (p: Period) => void }) {
  const [draft, set] = useState<[string, string]>();
  const min = calendar(today, TOKEN_KEEP_DAYS)[0]!;
  const valid = draft && draft[0] >= min && draft[0] <= draft[1] && draft[1] <= today;
  return <div className="uv-dates">
    <div className="up-range" role="group" aria-label="Usage period">
      {presets.map(([id, text]) => <button type="button" key={id} aria-pressed={period === id}
        className={'up-range-key' + (period === id ? ' on' : '')} onClick={() => { change(id); set(undefined); }}>{text}</button>)}
      <button type="button" aria-expanded={!!draft} className={'up-range-key' + (Array.isArray(period) ? ' on' : '')}
        onClick={() => set(draft ? undefined : [days[0] ?? min, days.at(-1) ?? today])}><CalendarDays size={13} /> Custom</button>
    </div>
    {draft && <form className="ua-field" onSubmit={e => { e.preventDefault(); if (valid) { change(draft); set(undefined); } }}>
      <input aria-label="From" type="date" required min={min} max={today} value={draft[0]} onChange={e => set([e.target.value, draft[1]])} />
      <input aria-label="Through" type="date" required min={min} max={today} value={draft[1]} onChange={e => set([draft[0], e.target.value])} />
      <button className="btn sm" disabled={!valid} type="submit">Apply</button>
      <small>{valid ? 'Last 90 days available' : 'Choose an ordered range within the last 90 days.'}</small>
    </form>}
  </div>;
}
