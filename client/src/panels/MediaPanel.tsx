import { moduleOn } from '../modules';
import { Fragment, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Columns2, ExternalLink, FileText, FolderOpen, Image as ImageIcon, Info, Maximize, Minus, Music, Plus, Scan, SplitSquareHorizontal, X } from 'lucide-react';
import type { PanelProps } from './types';
import { wsApi, type FileStat } from '../workspaces/api';
import { dock } from '../workspaces/dock';
import { openMenuAt, type MenuEntry } from '../workspaces/Menu';
import { desktop } from '../workspaces/desktop';
import { outsideEntries, useLauncherApps } from '../workspaces/openOutside';
import { shellNavigator, useApp } from '../store';
import { relTime } from '../components/ui';
import { AUDIO_RE, IMAGE_RE, MEDIA_RE, MODEL_RE, PDF_RE, VIDEO_RE, baseName, parentOf } from './fileKinds';
import { fmtBytes } from './util';
import type { PreviewFacts } from './preview/types';

/**
 * Media: images, screenshots, video and audio from the permitted folders, served by the service with a sandboxing
 * policy (an SVG cannot run script). Fit or actual size, zoom and pan (wheel, drag, keys), details, and comparing two
 * images side by side or with a slider. A file that cannot be shown says why. Previews (2026-10-27): STL and 3MF
 * models turn in a 3D view and PDFs read page by page (preview/), each loaded only when such a file is opened.
 */

interface View {
  scale: number;
  x: number;
  y: number;
}
type CompareMode = 'side' | 'slider';
const MAX_BYTES = 64 * 1024 * 1024;
/** Models and PDFs (server/files/service.ts FILE_LIMITS.previewBytes). */
const PREVIEW_MAX_BYTES = 256 * 1024 * 1024;
const ModelView = lazy(() => import('./preview/ModelView'));
const PdfView = lazy(() => import('./preview/PdfView'));

export default function MediaPanel({ params, setParams, setTitle, panelId, popout, visible }: PanelProps) {
  const root = typeof params.root === 'string' ? params.root : undefined;
  const path = typeof params.path === 'string' ? params.path : undefined;
  const cmp = params.compare && typeof params.compare === 'object' && !Array.isArray(params.compare) ? (params.compare as { root?: unknown; path?: unknown }) : undefined;
  const compare = cmp && typeof cmp.root === 'string' && typeof cmp.path === 'string' ? { root: cmp.root, path: cmp.path } : undefined;
  const fitMode = params.fit === 'actual' ? 'actual' : 'fit';
  useEffect(() => setTitle(path ? baseName(path) : 'Media'), [path, setTitle]);
  if (!root || !path)
    return (
      <div className="sw-fill">
        <div className="sw-panel-unavailable">
          <ImageIcon size={20} aria-hidden />
          <p>Open an image, a video, a sound, a 3D model (STL, 3MF) or a PDF from the Explorer, a change or a note to see it here.</p>
          <button className="btn sm" onClick={() => dock.open('explorer')}>
            <FolderOpen size={12} /> Open the Explorer
          </button>
        </div>
      </div>
    );
  return <MediaView key={`${root}:${path}`} panelId={panelId} root={root} path={path} compare={compare} fitMode={fitMode} setParams={setParams} popout={popout} visible={visible} />;
}

/**
 * Counts the panel's moves between windows (a popout to another popout too, which `popout` alone does not show), so a
 * preview tied to its window (the 3D view's frames, a PDF's fonts) starts again in the new one.
 */
function useWindowMoves(el: React.RefObject<HTMLElement | null>): number {
  const [moves, setMoves] = useState(0);
  useEffect(() => {
    let doc = el.current?.ownerDocument;
    const timer = window.setInterval(() => {
      const now = el.current?.ownerDocument;
      if (now && now !== doc) {
        doc = now;
        setMoves((n) => n + 1);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [el]);
  return moves;
}

function useStat(root: string, path: string) {
  const [stat, setStat] = useState<FileStat & { error?: string }>();
  useEffect(() => {
    let live = true;
    void wsApi
      .stat(root, path)
      .then((s) => live && setStat(s))
      .catch((err) => live && setStat({ exists: false, error: (err as Error).message }));
    return () => {
      live = false;
    };
  }, [root, path]);
  return stat;
}

function MediaView({ panelId, root, path, compare, fitMode, setParams, popout, visible }: { panelId: string; root: string; path: string; compare?: { root: string; path: string }; fitMode: 'fit' | 'actual'; setParams: PanelProps['setParams']; popout: boolean; visible: boolean }) {
  const stat = useStat(root, path);
  const ask = useApp((s) => s.ask);
  const toast = useApp((s) => s.toast);
  const apps = useLauncherApps();
  const [dims, setDims] = useState<{ w: number; h: number; duration?: number }>();
  const [failed, setFailed] = useState(false);
  const [info, setInfo] = useState(false);
  const [mode, setMode] = useState<CompareMode>('side');
  const [checker, setChecker] = useState(true);
  const rootEl = useRef<HTMLDivElement>(null);
  // a preview's own controls go into the header; its facts into the header and the details
  const [toolsEl, setToolsEl] = useState<HTMLSpanElement | null>(null);
  const [facts, setFacts] = useState<PreviewFacts>();
  const name = baseName(path);
  const isImage = IMAGE_RE.test(path);
  const isVideo = VIDEO_RE.test(path);
  const isAudio = AUDIO_RE.test(path);
  const isModel = MODEL_RE.test(path);
  const isPdf = PDF_RE.test(path);
  const limit = isModel || isPdf ? PREVIEW_MAX_BYTES : MAX_BYTES;
  const KindIcon = isModel ? Box : isPdf ? FileText : ImageIcon;
  const moves = useWindowMoves(rootEl);
  const url = useMemo(() => `${wsApi.mediaUrl(root, path)}${stat?.mtimeMs ? `&v=${stat.mtimeMs}` : ''}`, [root, path, stat?.mtimeMs]);
  const zp = useZoomPan(fitMode, dims, (f) => setParams({ fit: f }), popout);

  // the keyboard: + and - zoom, 0 fits, 1 shows actual size, arrows pan
  const onKey = (e: React.KeyboardEvent) => {
    if (!isImage || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === '+' || e.key === '=') zp.zoomBy(1.25);
    else if (e.key === '-') zp.zoomBy(0.8);
    else if (e.key === '0') zp.setFit('fit');
    else if (e.key === '1') zp.setFit('actual');
    else if (e.key.startsWith('Arrow')) zp.pan(e.key === 'ArrowLeft' ? 60 : e.key === 'ArrowRight' ? -60 : 0, e.key === 'ArrowUp' ? 60 : e.key === 'ArrowDown' ? -60 : 0);
    else return;
    e.preventDefault();
  };

  const pickCompare = (el: HTMLElement) => {
    const ws = dock.workspaceOf(panelId);
    const others = ws ? Object.values(ws.panels).filter((p) => p.id !== panelId && p.type === 'media' && typeof p.params.root === 'string' && typeof p.params.path === 'string' && IMAGE_RE.test(String(p.params.path))) : [];
    const entries: MenuEntry[] = [
      { heading: 'Compare with' },
      ...others.map((p) => ({ id: p.id, label: baseName(String(p.params.path)), hint: 'open in Media', onSelect: () => setParams({ compare: { root: String(p.params.root), path: String(p.params.path) } }) })),
      {
        id: 'other',
        label: 'Another image in this folder tree…',
        onSelect: async () => {
          const r = await ask({ title: 'Compare with another image', message: 'A path in the same folder tree, relative to its top.', input: { label: 'Path', initial: parentOf(path) ? `${parentOf(path)}/` : '', required: true }, confirmLabel: 'Compare', doc: rootEl.current?.ownerDocument });
          if (!r.ok || !r.value) return;
          const p = r.value.trim().replace(/\\/g, '/').replace(/^\/+/, '');
          if (!IMAGE_RE.test(p)) return toast('Compare works with images (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG).', 'warn');
          setParams({ compare: { root, path: p } });
        },
      },
    ];
    openMenuAt(el, entries, 'Compare');
  };

  let body: React.ReactNode;
  if (!stat) body = <div className="sw-panel-loading pulse">Opening {name}…</div>;
  else if (stat.error || !stat.exists)
    body = (
      <div className="sw-panel-unavailable" role="note">
        <ImageIcon size={20} aria-hidden />
        <p>{stat.error ?? `${name} is not in its folder any more.`}</p>
      </div>
    );
  else if (!MEDIA_RE.test(path))
    body = (
      <div className="sw-panel-unavailable" role="note">
        <FileText size={20} aria-hidden />
        <p>{name} is not a kind of file the Media panel shows.</p>
        <button className="btn sm" onClick={() => dock.open('editor', { root, path }, { from: panelId })}>
          Open as text
        </button>
      </div>
    );
  // the Previews module draws models and PDFs here (upgrade plan 5.2): off, the file is opened outside, and neither
  // viewer (three.js, pdf.js) is loaded
  else if ((isModel || isPdf) && !moduleOn('previews'))
    body = (
      <div className="sw-panel-unavailable" role="note">
        <KindIcon size={20} aria-hidden />
        <p>{name} is a {isPdf ? 'PDF' : '3D model'}. Previews, which draws these here, is switched off on this install: open it outside with the button above, or turn Previews on.</p>
        <button className="btn sm" onClick={() => shellNavigator()?.openSettings('modules')}>Turn it on in Settings</button>
      </div>
    );
  else if ((stat.size ?? 0) > limit) body = <div className="sw-panel-unavailable">{`${name} is ${fmtBytes(stat.size ?? 0)}: larger than the Media panel opens (${limit / 1024 / 1024} MB).`}</div>;
  // A model or a PDF is shown only while the panel is: a tab in the background holds no graphics context, no pdf.js
  // worker and no drawn pages (both remember where they were). It starts again when the panel moves to another window.
  else if ((isModel || isPdf) && !visible) body = <div className="md-fill" />;
  else if (isModel || isPdf)
    body = (
      <Suspense fallback={<div className="sw-panel-loading pulse md-fill">Opening {name}…</div>}>
        {isModel ? (
          <ModelView key={`${popout ? 'popout' : 'main'}:${moves}`} url={url} name={name} kind={/\.stl$/i.test(path) ? 'stl' : '3mf'} tools={toolsEl} onFacts={setFacts} />
        ) : (
          <PdfView key={`${popout ? 'popout' : 'main'}:${moves}`} url={url} name={name} tools={toolsEl} onFacts={setFacts} />
        )}
      </Suspense>
    );
  else if (failed)
    body = (
      <div className="sw-panel-unavailable" role="alert">
        <ImageIcon size={20} aria-hidden />
        <p>{name} could not be shown. It may be damaged, or in a variant this app cannot decode.</p>
      </div>
    );
  else if (isVideo)
    body = (
      <div className="md-stage md-av">
        <video src={url} controls preload="metadata" onLoadedMetadata={(e) => setDims({ w: e.currentTarget.videoWidth, h: e.currentTarget.videoHeight, duration: e.currentTarget.duration })} onError={() => setFailed(true)} />
      </div>
    );
  else if (isAudio)
    body = (
      <div className="md-stage md-av audio">
        <Music size={28} aria-hidden className="faint" />
        <audio src={url} controls preload="metadata" onLoadedMetadata={(e) => setDims({ w: 0, h: 0, duration: e.currentTarget.duration })} onError={() => setFailed(true)} />
      </div>
    );
  else if (compare) body = <Compare a={{ url, name, dims }} b={compare} mode={mode} zp={zp} checker={checker} onDims={setDims} onFail={() => setFailed(true)} />;
  else
    body = (
      <div className={`md-stage${checker ? ' checker' : ''}`} ref={zp.stageRef} {...zp.handlers}>
        <img src={url} alt={name} draggable={false} style={zp.style} onLoad={(e) => setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} onError={() => setFailed(true)} />
      </div>
    );

  return (
    <div className="sw-fill sw-media" ref={rootEl} tabIndex={-1} onKeyDown={onKey}>
      <div className="sw-ph md-head">
        <KindIcon size={14} aria-hidden />
        <span className="sw-ph-title md-name" title={path}>
          {name}
        </span>
        <span className="sw-ph-meta">
          {dims && dims.w ? (
            <span>
              {dims.w} × {dims.h}
            </span>
          ) : null}
          {dims?.duration && Number.isFinite(dims.duration) ? <span>{fmtDuration(dims.duration)}</span> : null}
          {facts?.meta.map((m) => <span key={m}>{m}</span>)}
          {stat?.size !== undefined ? <span>{fmtBytes(stat.size)}</span> : null}
        </span>
        <span className="grow" />
        {isModel || isPdf ? <span className="md-tools" ref={setToolsEl} /> : null}
        {isImage && !failed ? (
          <>
            <div className="ed-views" role="radiogroup" aria-label="Size">
              <button role="radio" aria-checked={zp.fit === 'fit'} className={`sw-icon-btn${zp.fit === 'fit' ? ' on' : ''}`} onClick={() => zp.setFit('fit')} title="Fit (0)" aria-label="Fit to the panel">
                <Maximize size={13} />
              </button>
              <button role="radio" aria-checked={zp.fit === 'actual'} className={`sw-icon-btn${zp.fit === 'actual' ? ' on' : ''}`} onClick={() => zp.setFit('actual')} title="Actual size (1)" aria-label="Actual size">
                <Scan size={13} />
              </button>
            </div>
            <button className="sw-icon-btn" onClick={() => zp.zoomBy(0.8)} aria-label="Zoom out" title="Zoom out (-)">
              <Minus size={13} />
            </button>
            <span className="md-zoom" aria-live="polite">
              {Math.round(zp.view.scale * 100)}%
            </span>
            <button className="sw-icon-btn" onClick={() => zp.zoomBy(1.25)} aria-label="Zoom in" title="Zoom in (+)">
              <Plus size={13} />
            </button>
            {compare ? (
              <>
                <div className="ed-views" role="radiogroup" aria-label="Compare view">
                  <button role="radio" aria-checked={mode === 'side'} className={`sw-icon-btn${mode === 'side' ? ' on' : ''}`} onClick={() => setMode('side')} title="Side by side" aria-label="Side by side">
                    <Columns2 size={13} />
                  </button>
                  <button role="radio" aria-checked={mode === 'slider'} className={`sw-icon-btn${mode === 'slider' ? ' on' : ''}`} onClick={() => setMode('slider')} title="Slider" aria-label="Slider">
                    <SplitSquareHorizontal size={13} />
                  </button>
                </div>
                <button className="sw-icon-btn" onClick={() => setParams({ compare: undefined })} aria-label="Stop comparing" title="Stop comparing">
                  <X size={13} />
                </button>
              </>
            ) : (
              <button className="btn sm ghost" onClick={(e) => pickCompare(e.currentTarget)} title="Compare with another image">
                <Columns2 size={12} /> Compare
              </button>
            )}
            <button className={`sw-icon-btn${checker ? ' on' : ''}`} onClick={() => setChecker((c) => !c)} aria-pressed={checker} title="Transparency grid" aria-label="Transparency grid">
              <span className="md-checker-ico" aria-hidden />
            </button>
          </>
        ) : null}
        <button className={`sw-icon-btn${info ? ' on' : ''}`} onClick={() => setInfo((v) => !v)} aria-pressed={info} aria-label="Details" title="Details">
          <Info size={13} />
        </button>
        {desktop.canOpenOutside ? (
          <button className="sw-icon-btn" onClick={(e) => openMenuAt(e.currentTarget, outsideEntries(root, path, 'file', apps, toast), 'Open outside Lattice Aspect')} aria-label="Open outside Lattice Aspect" title="Show in File Explorer or open in another app">
            <ExternalLink size={13} />
          </button>
        ) : null}
      </div>
      <div className="md-body">
        {body}
        {info && stat ? (
          <aside className="md-info" aria-label="Details">
            <dl>
              <dt>Name</dt>
              <dd>{name}</dd>
              <dt>Folder</dt>
              <dd>{parentOf(path) || '(top)'}</dd>
              <dt>Size</dt>
              <dd>{stat.size !== undefined ? `${fmtBytes(stat.size)} (${stat.size.toLocaleString()} bytes)` : '—'}</dd>
              <dt>Modified</dt>
              <dd>{stat.mtimeMs ? `${new Date(stat.mtimeMs).toLocaleString()} (${relTime(new Date(stat.mtimeMs).toISOString())})` : '—'}</dd>
              {dims?.w ? (
                <>
                  <dt>Pixels</dt>
                  <dd>
                    {dims.w} × {dims.h}
                  </dd>
                </>
              ) : null}
              {dims?.duration && Number.isFinite(dims.duration) ? (
                <>
                  <dt>Length</dt>
                  <dd>{fmtDuration(dims.duration)}</dd>
                </>
              ) : null}
              {facts?.details.map(([label, value]) => (
                <Fragment key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </Fragment>
              ))}
            </dl>
            <div className="tl-row">
              <button className="btn sm ghost" onClick={() => dock.open('explorer', { root, path }, { from: panelId })}>
                <FolderOpen size={12} /> Show in Explorer
              </button>
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}

function fmtDuration(s: number): string {
  const m = Math.floor(s / 60);
  const sec = Math.round(s % 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

/** Zoom and pan for an image stage: fit or actual size, wheel zoom around the pointer, drag to pan. */
function useZoomPan(fitMode: 'fit' | 'actual', dims: { w: number; h: number } | undefined, onFit: (f: 'fit' | 'actual' | undefined) => void, popout: boolean) {
  // a callback ref: the stage element changes when the compare view does
  const [stageEl, stageRef] = useState<HTMLDivElement | null>(null);
  const [fit, setFitState] = useState<'fit' | 'actual' | 'free'>(fitMode);
  const [view, setView] = useState<View>({ scale: 1, x: 0, y: 0 });
  const [size, setSize] = useState({ w: 0, h: 0 });
  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | undefined>(undefined);

  useLayoutEffect(() => {
    const el = stageEl;
    if (!el) return;
    const RO = el.ownerDocument.defaultView?.ResizeObserver ?? ResizeObserver;
    const ro = new RO(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
    // observed again from the window the panel moved to
  }, [stageEl, popout]);

  const fitted = useCallback((mode: 'fit' | 'actual'): View => {
    if (!dims || !size.w || !size.h) return { scale: 1, x: 0, y: 0 };
    const scale = mode === 'actual' ? 1 : Math.min(1, size.w / dims.w, size.h / dims.h);
    return { scale, x: (size.w - dims.w * scale) / 2, y: (size.h - dims.h * scale) / 2 };
  }, [dims, size.w, size.h]);

  // fit and actual size follow the panel's size; a free zoom stays where the user put it
  useEffect(() => {
    if (fit !== 'free') setView(fitted(fit));
  }, [fit, fitted]);

  const setFit = (f: 'fit' | 'actual') => {
    setFitState(f);
    setView(fitted(f));
    onFit(f === 'fit' ? undefined : 'actual');
  };
  const zoomAt = (factor: number, cx: number, cy: number) => {
    setFitState('free');
    setView((v) => {
      const scale = Math.min(32, Math.max(0.02, v.scale * factor));
      const k = scale / v.scale;
      return { scale, x: cx - (cx - v.x) * k, y: cy - (cy - v.y) * k };
    });
  };
  const zoomBy = (factor: number) => zoomAt(factor, size.w / 2, size.h / 2);
  const pan = (dx: number, dy: number) => {
    setFitState('free');
    setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
  };

  const handlers = {
    onWheel: (e: React.WheelEvent) => {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - r.left, e.clientY - r.top);
    },
    onPointerDown: (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
    },
    onPointerMove: (e: React.PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      setFitState('free');
      setView((v) => ({ ...v, x: d.vx + e.clientX - d.x, y: d.vy + e.clientY - d.y }));
    },
    onPointerUp: () => {
      drag.current = undefined;
    },
    onDoubleClick: () => setFit(fit === 'fit' ? 'actual' : 'fit'),
  };
  const style: React.CSSProperties = { transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, transformOrigin: '0 0', imageRendering: view.scale >= 2 ? 'pixelated' : 'auto' };
  return { stageRef, view, fit, setFit, zoomBy, pan, handlers, style };
}

/** Two images: side by side with one shared zoom, or one over the other with a slider between them. */
function Compare({ a, b, mode, zp, checker, onDims, onFail }: { a: { url: string; name: string; dims?: { w: number; h: number } }; b: { root: string; path: string }; mode: CompareMode; zp: ReturnType<typeof useZoomPan>; checker: boolean; onDims: (d: { w: number; h: number }) => void; onFail: () => void }) {
  const bUrl = wsApi.mediaUrl(b.root, b.path);
  const [bFailed, setBFailed] = useState(false);
  const [split, setSplit] = useState(50);
  const bName = baseName(b.path);
  if (mode === 'slider')
    return (
      <div className={`md-stage md-slider${checker ? ' checker' : ''}`} ref={zp.stageRef} {...zp.handlers}>
        <img src={a.url} alt={a.name} draggable={false} style={zp.style} onLoad={(e) => onDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} onError={onFail} />
        <div className="md-over" style={{ clipPath: `inset(0 0 0 ${split}%)` }}>
          <img src={bUrl} alt={bName} draggable={false} style={zp.style} onError={() => setBFailed(true)} />
        </div>
        <div className="md-divider" style={{ left: `${split}%` }} aria-hidden />
        <input className="md-range" type="range" min={0} max={100} value={split} onChange={(e) => setSplit(Number(e.target.value))} onPointerDown={(e) => e.stopPropagation()} aria-label={`Slider between ${a.name} (left) and ${bName} (right)`} />
        <span className="md-tag l">{a.name}</span>
        <span className="md-tag r">{bFailed ? `${bName} could not be shown` : bName}</span>
      </div>
    );
  return (
    <div className="md-sides">
      <div className={`md-stage${checker ? ' checker' : ''}`} ref={zp.stageRef} {...zp.handlers}>
        <img src={a.url} alt={a.name} draggable={false} style={zp.style} onLoad={(e) => onDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} onError={onFail} />
        <span className="md-tag l">{a.name}</span>
      </div>
      <div className={`md-stage${checker ? ' checker' : ''}`} {...zp.handlers}>
        {bFailed ? <p className="sw-quiet err md-fail">{bName} could not be shown.</p> : <img src={bUrl} alt={bName} draggable={false} style={zp.style} onError={() => setBFailed(true)} />}
        <span className="md-tag l">{bName}</span>
      </div>
    </div>
  );
}
