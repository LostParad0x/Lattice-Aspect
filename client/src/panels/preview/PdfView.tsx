import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { ArrowLeftRight, ChevronDown, ChevronUp, FileText, Maximize, Minus, Plus } from 'lucide-react';
import { clampScale, CSS_PER_PT, currentPage, fitScale, openPdf, pageAt, pageTops, pagesIn, paperSize, pdfjs, PDF_PAD, wheelZoom, type Size } from './pdf';
import type { PreviewProps } from './types';

/**
 * The Media panel's PDF reader (2026-10-27): the pages in a scrolling column, drawn by pdf.js onto canvases as they
 * come into view and let go of (canvas and pdf.js's page data) when far away. Fit the width (the start), the whole page,
 * or zoom (buttons, + and -, Ctrl and the wheel); a zoom redraws once it settles. The page count follows the scroll.
 * The Media panel shows this only while the panel is visible; the page and zoom are kept for when it comes back. Text
 * cannot be selected here; open the file outside Agentic OS for that, for forms and for printing.
 */

type Zoom = { mode: 'width' | 'page' } | { mode: 'free'; scale: number };
type Place = { page: number; frac: number; across: number };
/** Pixels one page's canvas may hold: 64 MB of bitmap here; on an iPad, what Safari allows a canvas without failing. */
const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const MAX_CANVAS_PIXELS = IOS ? 5_242_880 : 16_000_000;
/** Where each PDF was left (by file), so a tab shown again opens at the same page and zoom. */
const left = new Map<string, { place: Place; zoom: Zoom }>();
const zoomOf = (el: Element) => (el as Element & { currentCSSZoom?: number }).currentCSSZoom || 1;

export default function PdfView({ url, name, tools, onFacts }: PreviewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [error, setError] = useState<string>();
  const [loaded, setLoaded] = useState<number>();
  const [sizes, setSizes] = useState<Size[]>([]);
  const [zoom, setZoom] = useState<Zoom>(() => left.get(url)?.zoom ?? { mode: 'width' });
  const [box, setBox] = useState<Size>({ w: 0, h: 0 });
  const [top, setTop] = useState(0);
  /** Where the middle of the view was (a page, how far down it, how far across the column) before a zoom, a resize or
   * new page sizes, so the view stays on it; first, where this PDF was left. */
  const anchor = useRef<Place | undefined>(left.get(url)?.place);
  const keepRef = useRef<() => void>(undefined);

  useEffect(() => {
    let alive = true;
    let task: PDFDocumentLoadingTask | undefined;
    const doc = scrollRef.current?.ownerDocument ?? document;
    pdfjs()
      .then((lib) => {
        if (!alive) return undefined;
        task = openPdf(lib, url, doc);
        task.onProgress = ({ loaded: got, total }: { loaded: number; total: number }) => {
          if (alive && total) setLoaded(Math.min(100, Math.round((got / total) * 100)));
        };
        return task.promise;
      })
      .then(async (p) => {
        if (!p || !alive) return;
        const first = (await p.getPage(1)).getViewport({ scale: 1 });
        if (!alive) return;
        setSizes(Array.from({ length: p.numPages }, () => ({ w: first.width, h: first.height })));
        setPdf(p);
      })
      .catch((err: unknown) => {
        if (alive) setError(describe(err));
      });
    return () => {
      alive = false;
      void task?.destroy();
    };
  }, [url]);

  // every page's own size, read in the background (a set of drawings mixes A3 and A4); the view stays where it is
  useEffect(() => {
    if (!pdf) return;
    let alive = true;
    void (async () => {
      const got: Size[] = [];
      const n = Math.min(pdf.numPages, 3000);
      for (let i = 1; i <= n && alive; i++) {
        const v = (await pdf.getPage(i)).getViewport({ scale: 1 });
        got.push({ w: v.width, h: v.height });
        if (alive && (i % 40 === 0 || i === n)) {
          const known = got.slice();
          keepRef.current?.();
          setSizes((s) => known.concat(s.slice(known.length)));
        }
      }
    })().catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pdf]);

  // the facts: pages, the paper (the first page's, and whether others differ), and what the document says about itself
  const firstW = sizes[0]?.w;
  const firstH = sizes[0]?.h;
  const mixed = sizes.some((s) => Math.abs(s.w - (firstW ?? 0)) > 1 || Math.abs(s.h - (firstH ?? 0)) > 1);
  useEffect(() => {
    if (!pdf) return;
    let alive = true;
    const pages = `${pdf.numPages} ${pdf.numPages === 1 ? 'page' : 'pages'}`;
    const first = firstW && firstH ? paperSize(firstW, firstH) : undefined;
    const paper = first && mixed ? `${first} on page 1; other pages differ` : first;
    void pdf
      .getMetadata()
      .catch(() => undefined)
      .then((m) => {
        if (!alive) return;
        const info = (m?.info ?? {}) as Record<string, unknown>;
        const say = (k: string) => (typeof info[k] === 'string' && info[k] ? (info[k] as string) : undefined);
        const made = [say('Creator'), say('Producer')].filter((x, i, all): x is string => !!x && all.indexOf(x) === i).join(' · ');
        const details: Array<[string, string]> = [['Pages', String(pdf.numPages)]];
        if (paper) details.push(['Page size', paper]);
        for (const [label, key] of [['Title', 'Title'], ['Author', 'Author'], ['Subject', 'Subject']] as const) if (say(key)) details.push([label, say(key)!]);
        if (made) details.push(['Made with', made]);
        if (say('PDFFormatVersion')) details.push(['PDF version', say('PDFFormatVersion')!]);
        onFacts({ meta: [pages, ...(first ? [mixed ? 'mixed page sizes' : first.replace(/ \(.*/, '')] : [])], details });
      });
    return () => {
      alive = false;
    };
  }, [pdf, firstW, firstH, mixed, onFacts]);

  // the panel's size, measured in the window it is in; a resize keeps the middle of the view where it was
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const RO = el.ownerDocument.defaultView?.ResizeObserver ?? ResizeObserver;
    const ro = new RO(() => {
      keepRef.current?.();
      setBox({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setBox({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  // fitting measures the widest and the tallest page, so a landscape page among portrait ones fits too
  const largest = sizes.reduce((m, s) => ({ w: Math.max(m.w, s.w), h: Math.max(m.h, s.h) }), { w: 0, h: 0 });
  const scale = zoom.mode === 'free' ? zoom.scale : box.w && largest.w ? fitScale(zoom.mode, largest, box) : 1;
  const tops = useMemo(() => pageTops(sizes, scale), [sizes, scale]);
  const content = { w: Math.max(box.w, largest.w * scale + PDF_PAD * 2), h: tops.length ? tops[tops.length - 1]! + sizes[sizes.length - 1]!.h * scale + PDF_PAD : 0 };
  const current = currentPage(tops, sizes, scale, top, top + box.h, content.h);
  // drawn: a screen above and below; kept (not drawn again): two screens
  const [drawFrom, drawTo] = pagesIn(tops, sizes, scale, top - box.h, top + box.h * 2);
  const [keepFrom, keepTo] = pagesIn(tops, sizes, scale, top - box.h * 2, top + box.h * 3);

  // A zoom or a drag of the panel's edge changes the scale on every step: pages are drawn again once it settles
  // (stretched until then), not cancelled and restarted on every frame.
  const [drawScale, setDrawScale] = useState(scale);
  const settled = useRef(false);
  useEffect(() => {
    if (drawScale === scale || !box.w || !sizes.length) return;
    if (!settled.current) {
      settled.current = true;
      setDrawScale(scale);
      return;
    }
    const t = window.setTimeout(() => setDrawScale(scale), 250);
    return () => window.clearTimeout(t);
  }, [scale, drawScale, box.w, sizes.length]);

  // after a zoom, a resize or new page sizes, the page that was in the middle stays in the middle
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const a = anchor.current;
    if (!el || !a || !sizes.length) return;
    anchor.current = undefined;
    if (!sizes[a.page]) return;
    el.scrollTop = Math.max(0, tops[a.page]! + a.frac * sizes[a.page]!.h * scale - el.clientHeight / 2);
    el.scrollLeft = Math.max(0, a.across * content.w - el.clientWidth / 2);
    setTop(el.scrollTop);
  }, [zoom, box, scale, tops, sizes, content.w]);

  const placeNow = useCallback((): Place | undefined => {
    const el = scrollRef.current;
    if (!el || !sizes.length) return undefined;
    const mid = el.scrollTop + el.clientHeight / 2;
    const page = pageAt(tops, mid);
    return { page, frac: (mid - tops[page]!) / (sizes[page]!.h * scale), across: content.w ? (el.scrollLeft + el.clientWidth / 2) / content.w : 0.5 };
  }, [tops, sizes, scale, content.w]);
  const keepMiddle = useCallback(() => {
    anchor.current = placeNow() ?? anchor.current;
  }, [placeNow]);
  useLayoutEffect(() => {
    keepRef.current = keepMiddle;
  }, [keepMiddle]);

  // where it was left, for when the panel is shown again (read as it closes, while the column is still in the page)
  const latest = useRef({ placeNow, zoom });
  useLayoutEffect(() => {
    latest.current = { placeNow, zoom };
  }, [placeNow, zoom]);
  useLayoutEffect(
    () => () => {
      const place = latest.current.placeNow();
      if (place) left.set(url, { place, zoom: latest.current.zoom });
      while (left.size > 50) left.delete(left.keys().next().value!);
    },
    [url],
  );

  // successive steps (two wheel notches before a redraw) build on each other, not on the last drawn scale
  const scaleRef = useRef(scale);
  useLayoutEffect(() => {
    scaleRef.current = scale;
  }, [scale]);
  const zoomTo = useCallback(
    (z: Zoom) => {
      keepMiddle();
      setZoom(z);
    },
    [keepMiddle],
  );
  const zoomBy = useCallback(
    (f: number) => {
      scaleRef.current = clampScale(scaleRef.current * f);
      zoomTo({ mode: 'free', scale: scaleRef.current });
    },
    [zoomTo],
  );
  const go = (page: number) => {
    const el = scrollRef.current;
    if (!el || !tops.length) return;
    const i = Math.min(tops.length - 1, Math.max(0, page));
    el.scrollTo({ top: tops[i]! - PDF_PAD / 2 });
  };

  // Ctrl and the wheel (or a pinch) zoom by how far it turned (a passive React listener could not stop the scroll)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      zoomBy(wheelZoom(e.deltaY, e.deltaMode, el.clientHeight));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomBy]);

  const frame = useRef(0);
  const onScroll = () => {
    const el = scrollRef.current;
    const win = el?.ownerDocument.defaultView;
    if (!el || !win || frame.current) return;
    frame.current = win.requestAnimationFrame(() => {
      frame.current = 0;
      setTop(el.scrollTop);
    });
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === '+' || e.key === '=') zoomBy(1.25);
    else if (e.key === '-') zoomBy(0.8);
    else if (e.key === '0') zoomTo({ mode: 'width' });
    else return;
    e.preventDefault();
  };

  const toolbar = pdf ? (
    <>
      <button className="sw-icon-btn" onClick={() => go(current - 1)} disabled={current <= 0} aria-label="Previous page" title="Previous page">
        <ChevronUp size={13} />
      </button>
      <span className="md-zoom pdf-at" aria-live="polite" title="This page and how many there are">
        {current + 1} / {pdf.numPages}
      </span>
      <button className="sw-icon-btn" onClick={() => go(current + 1)} disabled={current >= pdf.numPages - 1} aria-label="Next page" title="Next page">
        <ChevronDown size={13} />
      </button>
      <div className="ed-views" role="radiogroup" aria-label="Fit">
        <button role="radio" aria-checked={zoom.mode === 'width'} className={`sw-icon-btn${zoom.mode === 'width' ? ' on' : ''}`} onClick={() => zoomTo({ mode: 'width' })} title="Fit the width (0)" aria-label="Fit the width">
          <ArrowLeftRight size={13} />
        </button>
        <button role="radio" aria-checked={zoom.mode === 'page'} className={`sw-icon-btn${zoom.mode === 'page' ? ' on' : ''}`} onClick={() => zoomTo({ mode: 'page' })} title="The whole page" aria-label="Fit the whole page">
          <Maximize size={13} />
        </button>
      </div>
      <button className="sw-icon-btn" onClick={() => zoomBy(0.8)} aria-label="Zoom out" title="Zoom out (-)">
        <Minus size={13} />
      </button>
      <span className="md-zoom" aria-live="polite">
        {Math.round((scale / CSS_PER_PT) * 100)}%
      </span>
      <button className="sw-icon-btn" onClick={() => zoomBy(1.25)} aria-label="Zoom in" title="Zoom in (+)">
        <Plus size={13} />
      </button>
    </>
  ) : null;

  let inner: React.ReactNode;
  if (error)
    inner = (
      <div className="sw-panel-unavailable" role="alert">
        <FileText size={20} aria-hidden />
        <p>
          <b>{name}</b> could not be shown. {error}
        </p>
      </div>
    );
  else if (!pdf) inner = <div className="sw-panel-loading pulse">{loaded !== undefined && loaded < 100 ? `Opening ${name}… ${loaded}%` : `Opening ${name}…`}</div>;
  else
    inner = (
      <div className="pdf-pages" style={{ width: content.w, height: content.h }}>
        {sizes.slice(keepFrom, keepTo + 1).map((s, k) => {
          const i = keepFrom + k;
          return <PdfPage key={i} pdf={pdf} n={i + 1} drawScale={drawScale} draw={i >= drawFrom && i <= drawTo} style={{ top: tops[i], left: (content.w - s.w * scale) / 2, width: s.w * scale, height: s.h * scale }} />;
        })}
      </div>
    );

  return (
    <>
      <div className="pdf-scroll" ref={scrollRef} tabIndex={0} onScroll={onScroll} onKeyDown={onKey} aria-label={pdf ? `${name}, page ${current + 1} of ${pdf.numPages}` : name}>
        {inner}
      </div>
      {tools && toolbar ? createPortal(toolbar, tools) : null}
    </>
  );
}

/**
 * One page: drawn when near the view, onto a fresh canvas that replaces the old one when done (no blank flash). When it
 * leaves the kept pages, its canvas is emptied and pdf.js lets go of the page's drawing data (operator list, images).
 */
function PdfPage({ pdf, n, drawScale, draw, style }: { pdf: PDFDocumentProxy; n: number; drawScale: number; draw: boolean; style: React.CSSProperties }) {
  const paintRef = useRef<HTMLDivElement>(null);
  const [drawnAt, setDrawnAt] = useState<number>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const paint = paintRef.current;
    if (!draw || !paint || drawnAt === drawScale) return;
    let alive = true;
    let task: RenderTask | undefined;
    void pdf
      .getPage(n)
      .then(async (page) => {
        if (!alive) return;
        const viewport = page.getViewport({ scale: drawScale });
        const win = paint.ownerDocument.defaultView ?? window;
        // the screen's pixels, times the interface's CSS zoom, within the canvas budget
        const ratio = Math.min((win.devicePixelRatio || 1) * zoomOf(paint), 3, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)));
        const canvas = paint.ownerDocument.createElement('canvas');
        canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
        canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
        task = page.render({ canvas, viewport, ...(ratio !== 1 ? { transform: [ratio, 0, 0, ratio, 0, 0] } : {}) });
        try {
          await task.promise;
        } catch (err) {
          canvas.width = canvas.height = 0;
          throw err;
        }
        if (!alive) {
          canvas.width = canvas.height = 0;
          return;
        }
        const old = paint.firstElementChild as HTMLCanvasElement | null;
        paint.replaceChildren(canvas);
        if (old) old.width = old.height = 0;
        setDrawnAt(drawScale);
        setFailed(false);
      })
      .catch((err: unknown) => {
        if (alive && (err as { name?: string })?.name !== 'RenderingCancelledException') setFailed(true);
      });
    return () => {
      alive = false;
      task?.cancel();
    };
  }, [pdf, n, drawScale, draw, drawnAt]);
  useEffect(() => {
    const paint = paintRef.current;
    return () => {
      const canvas = paint?.firstElementChild as HTMLCanvasElement | null;
      if (canvas) canvas.width = canvas.height = 0;
      void pdf
        .getPage(n)
        .then((page) => page.cleanup())
        .catch(() => undefined);
    };
  }, [pdf, n]);
  return (
    <div className="pdf-page" style={style} aria-label={`Page ${n}`}>
      <div className="pdf-paint" ref={paintRef} />
      {failed ? <span className="pdf-note err">Page {n} could not be drawn.</span> : drawnAt === undefined ? <span className="pdf-note">{n}</span> : null}
    </div>
  );
}

function describe(err: unknown): string {
  const e = err as { name?: string; message?: string; status?: number } | undefined;
  if (e?.name === 'PasswordException') return 'It is protected with a password: open it outside Lattice Aspect to enter it.';
  if (e?.name === 'InvalidPDFException') return 'It is not a readable PDF (damaged, or not a PDF at all).';
  if (e?.name === 'ResponseException') return `The service would not send it${e.status ? ` (${e.status})` : ''}.`;
  return `It could not be read (${e?.message ?? String(err)}).`;
}
