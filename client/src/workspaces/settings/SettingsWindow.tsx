import { Fragment, useEffect, useRef, type ReactNode } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import type { CategoryId, SearchGroup, SettingEntry, SettingsCategory } from './catalog';
import { useGlide } from '../../ui/glide';

/**
 * The Settings window's frame (2026-11-12, the two-pane mock the owner approved): on the left a search box and the categories,
 * on the right the chosen category's page under its title and one lead sentence. The two panes scroll on their own.
 * Typing in the search box lists the settings it finds, under their categories; choosing one opens its page with the row
 * brought into view, and clearing the box (or Escape in it) returns to the page. Below about 760 px wide the categories
 * are one choice list above the page (settings.css). It holds no setting itself and changes nothing.
 */
export interface SettingsWindowProps {
  categories: readonly SettingsCategory[];
  current: CategoryId;
  onPick: (id: CategoryId) => void;
  query: string;
  onQuery: (query: string) => void;
  results: readonly SearchGroup[];
  onOpen: (hit: SettingEntry) => void;
  /** A setting row to bring into view once its page shows (a search hit's), then forgotten through onRevealed. */
  reveal?: string;
  onRevealed?: () => void;
  /** Shown over every page and the search results (the workspaces file is read-only, for one). */
  banner?: ReactNode;
  /** The current category's page. */
  children: ReactNode;
}

export function SettingsWindow({ categories, current, onPick, query, onQuery, results, onOpen, reveal, onRevealed, banner, children }: SettingsWindowProps) {
  const pane = useRef<HTMLDivElement>(null);
  // one hover highlight glides between the categories (UI package 2, ui/glide.ts); the open page keeps its own look
  const cats = useRef<HTMLDivElement>(null);
  useGlide(cats, { rows: '.set-cat', className: 'g-set' });
  const searching = !!query.trim();
  const cat = categories.find((c) => c.id === current) ?? categories[0];
  const pick = (id: CategoryId) => {
    onQuery('');
    onPick(id);
  };

  // a new page starts at its top, unless a search hit is about to bring one of its rows into view
  useEffect(() => {
    if (!reveal && pane.current) pane.current.scrollTop = 0;
  }, [current]); // eslint-disable-line react-hooks/exhaustive-deps

  // a hit's row: a section that reads the service first draws its rows a moment later, so look for up to two seconds
  useEffect(() => {
    if (!reveal || searching) return;
    const win = pane.current?.ownerDocument.defaultView ?? window;
    let frame = 0, tries = 0, flash: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      const row = pane.current?.querySelector<HTMLElement>(`[data-setting="${reveal}"]`);
      if (!row) {
        if (++tries < 120) frame = win.requestAnimationFrame(look);
        else onRevealed?.();
        return;
      }
      row.scrollIntoView({ block: 'center' });
      row.classList.add('set-flash');
      if (!row.hasAttribute('tabindex')) row.setAttribute('tabindex', '-1');
      row.focus({ preventScroll: true });
      flash = setTimeout(() => row.classList.remove('set-flash'), 1600);
      onRevealed?.();
    };
    frame = win.requestAnimationFrame(look);
    return () => {
      win.cancelAnimationFrame(frame);
      if (flash) clearTimeout(flash);
    };
  }, [reveal, searching, current]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="set-frame">
      <nav className="set-nav" aria-label="Settings sections">
        <div className="set-search">
          <Search size={13} aria-hidden />
          <input
            type="search"
            className="set-search-input"
            placeholder="Search settings"
            aria-label="Search settings"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            onKeyDown={(e) => {
              // Escape clears a search first; with the box empty it closes the window as anywhere else
              if (e.key === 'Escape' && query) {
                e.stopPropagation();
                onQuery('');
              }
            }}
          />
        </div>
        <div className="set-cats" ref={cats}>
          {categories.map((c, i) => (
            <Fragment key={c.id}>
              {i > 0 && categories[i - 1]!.block !== c.block ? <div className="set-gap" aria-hidden="true" /> : null}
              <button type="button" className="set-cat" aria-current={!searching && c.id === current ? 'page' : undefined} onClick={() => pick(c.id)}>
                {c.title}
              </button>
            </Fragment>
          ))}
        </div>
        <select className="set-cat-select" aria-label="Settings section" value={current} onChange={(e) => pick(e.target.value as CategoryId)}>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
      </nav>
      <div className="set-pane" ref={pane}>
        {banner}
        {searching ? <SearchResults query={query.trim()} results={results} onOpen={onOpen} /> : null}
        {/* the page stays mounted while searching, so what it read and what is typed in it are kept */}
        <div className="set-page" hidden={searching}>
          {cat ? (
            <>
              <h3>{cat.title}</h3>
              <p className="lead">{cat.lead}</p>
            </>
          ) : null}
          {children}
        </div>
      </div>
    </div>
  );
}

/** What a search found, as rows under their category names; each opens its page at the row. */
export function SearchResults({ query, results, onOpen }: { query: string; results: readonly SearchGroup[]; onOpen: (hit: SettingEntry) => void }) {
  const count = results.reduce((n, g) => n + g.hits.length, 0);
  return (
    <div className="set-results">
      <h3>Search</h3>
      <p className="lead" role="status">
        {count ? `${count} setting${count === 1 ? '' : 's'} match “${query}”.` : `No setting matches “${query}”. Try another word, or clear the search to see every category.`}
      </p>
      {results.map((g) => (
        <section key={g.category.id} aria-label={g.category.title}>
          <h4 className="set-label">{g.category.title}</h4>
          <div className="set-group">
            {g.hits.map((s) => (
              <button key={s.id} type="button" className="set-row set-hit" onClick={() => onOpen(s)}>
                <span className="what">
                  <b>{s.name}</b>
                  <small>{s.hint}</small>
                </span>
                <span className="ctl">
                  <ChevronRight size={14} aria-hidden />
                </span>
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
