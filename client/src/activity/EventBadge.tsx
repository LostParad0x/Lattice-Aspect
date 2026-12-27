import { Check, FilePen, Search, SquareTerminal, X } from 'lucide-react';
import type { ActivityEvent } from '@shared/activity';
import { feedTone, opIcon } from './ActivityTrail';

/**
 * The concept's small square badges beside an operation: a file's type (TS, TSX, MD, JSON…) for a read, a green check
 * for a change the provider recorded as applied, a red cross for one that failed, an amber pen for one still open, a
 * magnifier for a search and a terminal for a command. Decoration on the record's own facts, never a new claim.
 */

const EXT_KIND: Record<string, string> = {
  ts: 'ts',
  tsx: 'ts',
  mts: 'ts',
  cts: 'ts',
  js: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  md: 'md',
  mdx: 'md',
  json: 'json',
  css: 'css',
  scss: 'css',
  html: 'css',
  py: 'py',
  rs: 'rs',
  go: 'go',
  cs: 'cs',
};

/** "src/api/routes.ts" → "ts"; "" when the name has no extension. */
export function extOf(path: string | undefined): string {
  const name = (path ?? '').split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** A file-type badge: its extension, in the colour of its kind. */
export function FileBadge({ path, size = 'md' }: { path?: string; size?: 'sm' | 'md' }) {
  const ext = extOf(path);
  const kind = EXT_KIND[ext] ?? 'other';
  const label = ext ? (ext.length > 4 ? ext.slice(0, 3) : ext).toUpperCase() : '··';
  return (
    <span className={`fbadge k-${kind} s-${size}`} aria-hidden>
      {label}
    </span>
  );
}

/** The badge for one operation, by what it did and how it ended. */
export function EventBadge({ e, size = 'md' }: { e: ActivityEvent; size?: 'sm' | 'md' }) {
  const tone = feedTone(e);
  const px = size === 'sm' ? 11 : 13;
  if (e.category === 'edit') {
    const glyph = tone === 'applied' ? <Check size={px} strokeWidth={3} /> : tone === 'failed' ? <X size={px} strokeWidth={3} /> : <FilePen size={px} />;
    return (
      <span className={`ebadge t-${tone} s-${size}`} aria-hidden>
        {glyph}
      </span>
    );
  }
  if (e.category === 'read') return <FileBadge path={e.target.path ?? e.target.rel} size={size} />;
  if (e.category === 'search')
    return (
      <span className={`ebadge t-search s-${size}`} aria-hidden>
        <Search size={px} strokeWidth={2.5} />
      </span>
    );
  if (e.category === 'command')
    return (
      <span className={`ebadge t-command ${tone === 'failed' ? 't-failed' : ''} s-${size}`} aria-hidden>
        <SquareTerminal size={px} />
      </span>
    );
  return (
    <span className={`ebadge t-quiet s-${size}`} aria-hidden>
      {opIcon(e, px)}
    </span>
  );
}
