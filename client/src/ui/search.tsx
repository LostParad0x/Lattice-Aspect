import { Fragment } from 'react';

/**
 * Search lists that do not jump (2026-11-30, UI package 2; adapted from Beautiful UI's Search, MIT, Shane Levine,
 * THIRD_PARTY_NOTICES.md): "nothing found" is said only once the query is long enough to mean it, and the part of a result
 * the query matched reads in the main text colour at weight 600 inside a quieter label (`.ui-hit`, ide-refine.css). Used by
 * the command palette and the session pickers; docs/UI-STANDARD.md, "Search lists".
 */

/** The shortest query for which a list says it found nothing; shorter, it shows its default list or a quiet hint. */
export const NOTHING_FOUND_FROM = 3;

/** True once a query is long enough for "nothing matches" to mean something. */
export function saysNothingFound(query: string): boolean {
  return query.trim().length >= NOTHING_FOUND_FROM;
}

export interface MatchPart {
  text: string;
  hit: boolean;
}

/**
 * The parts of `text` the search words match exactly, ignoring case: each word's first occurrence, overlapping or touching
 * matches merged. Only a list that filters by exact words uses it; no fuzzy match is guessed at. No word, or no match,
 * gives the whole text as one part.
 */
export function matchParts(text: string, words: readonly string[]): MatchPart[] {
  const lower = text.toLowerCase();
  const spans: Array<[number, number]> = [];
  for (const w of words) {
    const word = w.trim().toLowerCase();
    if (!word) continue;
    const at = lower.indexOf(word);
    if (at >= 0) spans.push([at, at + word.length]);
  }
  if (!spans.length) return [{ text, hit: false }];
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else merged.push([s[0], s[1]]);
  }
  const out: MatchPart[] = [];
  let i = 0;
  for (const [a, b] of merged) {
    if (a > i) out.push({ text: text.slice(i, a), hit: false });
    out.push({ text: text.slice(a, b), hit: true });
    i = b;
  }
  if (i < text.length) out.push({ text: text.slice(i), hit: false });
  return out;
}

/** A label with the matched parts marked (`<mark class="ui-hit">`); the plain text when nothing matches. */
export function Highlight({ text, words }: { text: string; words: readonly string[] }) {
  const parts = matchParts(text, words);
  if (parts.length === 1 && !parts[0]!.hit) return <>{text}</>;
  return (
    <>
      {parts.map((p, i) => (p.hit ? <mark key={i} className="ui-hit">{p.text}</mark> : <Fragment key={i}>{p.text}</Fragment>))}
    </>
  );
}
