import type * as PdfJs from 'pdfjs-dist';

/**
 * pdf.js (Mozilla, Apache-2.0) for the Media panel's PDFs (2026-10-27), loaded only when a PDF is opened: the modern
 * build where this browser has the newer built-ins it relies on (the desktop app does), the legacy build with its
 * polyfills where it does not (an older Safari on the iPad, for one). Its data files come from /pdfjs/
 * (client/vite.config.ts). Nothing in a PDF runs: no scripts, no form fields, no links, no XFA; pages are drawn onto
 * canvases and nothing else.
 */
type Lib = typeof PdfJs;
export interface Size {
  w: number;
  h: number;
}

/** Page sizes and gaps in CSS pixels; pdf.js measures pages in points, and 100 % is 96 pixels to the inch. */
export const PDF_PAD = 16;
export const PDF_GAP = 12;
export const CSS_PER_PT = 96 / 72;

let loading: Promise<Lib> | undefined;

/** Whether this browser has what pdf.js's modern build uses without polyfills. */
export function modernPdfjs(g: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): boolean {
  const has = (o: unknown, k: string) => typeof (o as Record<string, unknown> | undefined)?.[k] === 'function';
  const map = g.Map as { prototype?: unknown } | undefined;
  return has(map?.prototype, 'getOrInsertComputed') && has(g.Math, 'sumPrecise') && has(g.Uint8Array, 'fromBase64') && has(g.Promise, 'try') && typeof g.Float16Array === 'function';
}

export function pdfjs(): Promise<Lib> {
  loading ??= (async () => {
    const [lib, worker] = modernPdfjs()
      ? await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')])
      : await Promise.all([import('pdfjs-dist/legacy/build/pdf.mjs'), import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')]);
    lib.GlobalWorkerOptions.workerSrc = worker.default;
    return lib as Lib;
  })().catch((err: unknown) => {
    loading = undefined;
    throw err;
  });
  return loading;
}

/**
 * Opens a PDF by its URL, with its fonts loaded into `doc`. pdf.js asks only for the byte ranges it needs (no stream of
 * the whole file beside them, no fetching ahead): over the remote door a large PDF is not sent twice.
 */
export function openPdf(lib: Lib, url: string, doc: Document) {
  const data = new URL('/pdfjs/', location.href).href;
  return lib.getDocument({
    url,
    cMapUrl: `${data}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${data}standard_fonts/`,
    wasmUrl: `${data}wasm/`,
    iccUrl: `${data}iccs/`,
    ownerDocument: doc,
    enableXfa: false,
    disableStream: true,
    disableAutoFetch: true,
    verbosity: lib.VerbosityLevel.ERRORS,
  });
}

/** The scale that fits a page into the panel: its width, or the whole page. */
export function fitScale(mode: 'width' | 'page', page: Size, box: Size): number {
  const w = Math.max(40, box.w - PDF_PAD * 2) / page.w;
  const s = mode === 'width' ? w : Math.min(w, Math.max(40, box.h - PDF_PAD * 2) / page.h);
  return clampScale(s);
}

export const clampScale = (s: number) => Math.min(8, Math.max(0.1, s));

/** Each page's top in the column, at this scale. */
export function pageTops(pages: Size[], scale: number): number[] {
  const tops: number[] = [];
  let y = PDF_PAD;
  for (const p of pages) {
    tops.push(y);
    y += p.h * scale + PDF_GAP;
  }
  return tops;
}

/** The first and last page (indexes) that reach into [from, to], found by halving. */
export function pagesIn(tops: number[], pages: Size[], scale: number, from: number, to: number): [number, number] {
  if (!tops.length) return [0, -1];
  const first = Math.max(0, lastAtOrBefore(tops, from));
  // the page starting before `from` may end before it
  const start = tops[first]! + pages[first]!.h * scale < from && first < tops.length - 1 ? first + 1 : first;
  const end = Math.max(start, lastAtOrBefore(tops, to));
  return [start, end];
}

/** The page that holds the line `y` (the one starting at or before it). */
export const pageAt = (tops: number[], y: number) => Math.max(0, lastAtOrBefore(tops, y));

/**
 * The page being read: the one that fills most of the view [from, to] (the first of equals, so short pages at the top
 * count from the first), and the last page once the column is scrolled to its end.
 */
export function currentPage(tops: number[], pages: Size[], scale: number, from: number, to: number, end: number): number {
  if (!tops.length) return 0;
  if (from > 0 && to >= end - 1) return tops.length - 1;
  const [first, last] = pagesIn(tops, pages, scale, from, to);
  let best = first;
  let most = -1;
  for (let i = first; i <= last; i++) {
    const shown = Math.min(to, tops[i]! + pages[i]!.h * scale) - Math.max(from, tops[i]!);
    if (shown > most + 0.5) {
      best = i;
      most = shown;
    }
  }
  return best;
}

/** A Ctrl+wheel or pinch step as a zoom factor, in proportion to how far the wheel turned (lines and pages too). */
export function wheelZoom(deltaY: number, deltaMode: number, pageHeight: number): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * pageHeight : deltaY;
  return Math.min(2, Math.max(0.5, Math.exp(-px * 0.002)));
}

function lastAtOrBefore(tops: number[], y: number): number {
  let lo = 0;
  let hi = tops.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tops[mid]! <= y) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

const PAPER: Array<[string, number, number]> = [
  ['A5', 148, 210],
  ['A4', 210, 297],
  ['A3', 297, 420],
  ['A2', 420, 594],
  ['A1', 594, 841],
  ['A0', 841, 1189],
  ['Letter', 215.9, 279.4],
  ['Legal', 215.9, 355.6],
  ['Tabloid', 279.4, 431.8],
];

/** A page size in millimetres (points in), with its paper name when it is a standard one, either way up. */
export function paperSize(wPt: number, hPt: number): string {
  const w = (wPt * 25.4) / 72;
  const h = (hPt * 25.4) / 72;
  const near = (a: number, b: number) => Math.abs(a - b) <= 1.5;
  const named = PAPER.find(([, pw, ph]) => (near(w, pw) && near(h, ph)) || (near(w, ph) && near(h, pw)));
  return `${Math.round(w)} × ${Math.round(h)} mm${named ? ` (${named[0]}${w > h ? ', landscape' : ''})` : ''}`;
}
