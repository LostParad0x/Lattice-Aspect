import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Axis3d, Box, Grid3x3, RotateCcw, Triangle } from 'lucide-react';
import { openMenuAt } from '../../workspaces/Menu';
import { centre, DEFAULT_COLOR, ModelError, parseModel, type ModelFile } from './model3d';
import { mm, type PreviewProps } from './types';
import type { CompiledTheme } from '@shared/themes';
import { themeHosts } from '../../themes/runtime';
import { onThemeFor } from '../../themes/useTheme';

/**
 * The Media panel's 3D preview (2026-10-27): an STL or a 3MF in a three.js view. The file is read in a worker
 * (model3d.ts) and drawn Z up as a slicer shows it, standing on a print-bed grid and lit from the viewer's side. Drag
 * to turn, right-drag to pan, the wheel zooms; 0 or Reset view frames it again. The Media panel shows this only while
 * the panel is visible: hiding or closing it gives back the graphics context, and the last two models read stay in
 * memory so switching back is instant.
 */

type ViewName = 'iso' | 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom';
/** Where the camera looks from, in the drawn scene (Y up; the file's front, its -Y, faces +Z here). */
const VIEWS: Array<[ViewName, string, [number, number, number]]> = [
  ['iso', 'Three-quarter', [1, 0.8, 1.25]],
  ['front', 'Front', [0, 0, 1]],
  ['back', 'Back', [0, 0, -1]],
  ['left', 'Left', [-1, 0, 0]],
  ['right', 'Right', [1, 0, 0]],
  ['top', 'Top', [0, 1, 0.0001]],
  ['bottom', 'Bottom', [0, -1, 0.0001]],
];
const FOV = 35;

/**
 * The viewport's colours from its window's theme (Theme Studio, 2026-11-20): the stage is the theme's recess (a code
 * well's colour), the bed's centre lines a quiet accent and its grid a faint ink, and the light from below a tone of the
 * stage. The model's own colour is the file's content and is never the theme's.
 */
export interface StagePalette { stage: string; center: string; grid: string; sky: string; ground: string }
const hex = (v: string | undefined, fallback: string) => (v && /^#[0-9a-f]{6}$/i.test(v) ? v : fallback);
export function stagePalette(theme: Pick<CompiledTheme, 'kind' | 'vars'> | undefined): StagePalette {
  const v = theme?.vars ?? {};
  const dark = theme?.kind !== 'light';
  const stage = new THREE.Color(hex(v['--th-solid-well'], dark ? '#0c0d10' : '#eeedea'));
  const ink = new THREE.Color(hex(v['--th-text-primary'], dark ? '#f7f5fb' : '#1c1a22'));
  const accent = new THREE.Color(hex(v['--th-accent-base'], dark ? '#a970ff' : '#6535c9'));
  const mixed = (a: THREE.Color, b: THREE.Color, t: number) => `#${a.clone().lerp(b, t).getHexString()}`;
  return {
    stage: `#${stage.getHexString()}`,
    center: mixed(stage, accent, dark ? 0.45 : 0.6),
    grid: mixed(stage, ink, dark ? 0.12 : 0.16),
    // the sky light is light, whatever the theme; the ground's bounce is the stage's own tone
    sky: '#eef1f6',
    ground: dark ? mixed(stage, new THREE.Color('#ffffff'), 0.06) : mixed(stage, new THREE.Color('#000000'), 0.3),
  };
}
/** Past this, wireframe is off: three.js builds its edge list on this thread, gigabytes for a large scan. */
const WIRE_MAX = 2_000_000;

/** The last models read, by file (its URL carries its modification time), so a tab shown again is not read again. */
const recent = new Map<string, ModelFile>();
const remember = (key: string, m: ModelFile) => {
  recent.delete(key);
  recent.set(key, m);
  while (recent.size > 2) recent.delete(recent.keys().next().value!);
};

export default function ModelView({ url, name, kind, tools, onFacts }: PreviewProps & { kind: 'stl' | '3mf' }) {
  const key = `${kind}:${url}`;
  const [model, setModel] = useState<ModelFile | undefined>(() => recent.get(key));
  const [phase, setPhase] = useState<'fetching' | 'reading'>('fetching');
  const [error, setError] = useState<string>();
  const [wire, setWire] = useState(false);
  const [grid, setGrid] = useState(true);
  const [touched, setTouched] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  const stage = useRef<Stage>(undefined);

  useEffect(() => {
    if (recent.has(key)) return;
    const ac = new AbortController();
    let worker: Worker | undefined;
    (async () => {
      const res = await fetch(url, { signal: ac.signal });
      if (!res.ok) throw new ModelError(await reason(res));
      const buffer = await res.arrayBuffer();
      if (ac.signal.aborted) return;
      setPhase('reading');
      const m = await read(buffer, kind, (w) => (worker = w));
      if (ac.signal.aborted) return;
      remember(key, m);
      setModel(m);
    })().catch((err: unknown) => {
      if (!ac.signal.aborted) setError(err instanceof ModelError ? err.message : `It could not be opened (${(err as Error).message}).`);
    });
    return () => {
      ac.abort();
      worker?.terminate();
    };
  }, [key, url, kind]);

  useEffect(() => {
    if (!model) return;
    const box = model.box;
    const size = box ? [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]] : undefined;
    const dims = size ? `${mm(size[0]!)} × ${mm(size[1]!)} × ${mm(size[2]!)} mm` : undefined;
    const details: Array<[string, string]> = [];
    if (dims) details.push(['Dimensions', `${dims} (width × depth × height)`]);
    details.push(['Triangles', model.triangles.toLocaleString()]);
    if (model.format === '3mf') {
      details.push(['Objects', String(model.items ?? 0)]);
      if (model.unit && model.unit !== 'millimeter') details.push(['Unit', `${model.unit} (shown in millimetres)`]);
    }
    if (model.notes.length) details.push(['Not shown', model.notes.join(' ')]);
    onFacts({ meta: dims ? [dims, `${model.triangles.toLocaleString()} triangles`] : ['preview picture only'], details });
  }, [model, onFacts]);

  // Built and taken down with the layout: the cleanup runs while the canvas is still in the page, so the orbit
  // controls can remove the key listener they put on the document (after the page has dropped the canvas they could not).
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !model?.parts.length || error) return;
    let s: Stage;
    try {
      s = new Stage(host, model, () => setError('The 3D view lost its graphics context. Close the file and open it again to see it.'), () => setTouched(true));
    } catch (err) {
      setError(err instanceof ModelError ? err.message : 'The 3D preview needs WebGL, which this window cannot give it.');
      return;
    }
    stage.current = s;
    // the theme of the window it is in, now and as it changes: set on the running view, nothing is made again
    const offTheme = onThemeFor(() => host, (v) => s.setPalette(stagePalette(v.compiled)));
    return () => {
      offTheme();
      s.dispose();
      stage.current = undefined;
    };
  }, [model, error]);
  useEffect(() => {
    stage.current?.setWireframe(wire);
  }, [wire, model]);
  useEffect(() => {
    stage.current?.setGrid(grid);
  }, [grid, model]);

  const drawn = !!model?.parts.length && !error;
  const heavy = (model?.triangles ?? 0) > WIRE_MAX;
  const toolbar = drawn ? (
    <>
      <button className="sw-icon-btn" onClick={() => stage.current?.view('iso')} title="Reset the view (0)" aria-label="Reset the view">
        <RotateCcw size={13} />
      </button>
      <button className="sw-icon-btn" onClick={(e) => openMenuAt(e.currentTarget, [{ heading: 'Look from' }, ...VIEWS.map(([id, label]) => ({ id, label, onSelect: () => stage.current?.view(id) }))], 'Views')} title="Look from the front, the top, a side…" aria-label="Views">
        <Axis3d size={13} />
      </button>
      <button className={`sw-icon-btn${wire ? ' on' : ''}`} onClick={() => setWire((w) => !w)} disabled={heavy} aria-pressed={wire} title={heavy ? `Wireframe is off for models over ${WIRE_MAX.toLocaleString()} triangles` : 'Wireframe'} aria-label="Wireframe">
        <Triangle size={13} />
      </button>
      <button className={`sw-icon-btn${grid ? ' on' : ''}`} onClick={() => setGrid((g) => !g)} aria-pressed={grid} title="Print bed grid" aria-label="Print bed grid">
        <Grid3x3 size={13} />
      </button>
    </>
  ) : null;

  // each state its own element (keyed), so the view's canvas never lingers inside a message that replaced it
  let body: React.ReactNode;
  if (error)
    body = (
      <div key="error" className="sw-panel-unavailable md-fill" role="alert">
        <Box size={20} aria-hidden />
        <p>
          <b>{name}</b> could not be shown. {error}
        </p>
      </div>
    );
  else if (!model) body = <div key="loading" className="sw-panel-loading pulse md-fill">{phase === 'fetching' ? `Opening ${name}…` : 'Reading the model…'}</div>;
  else if (!model.parts.length) body = <Picture key="picture" model={model} name={name} />;
  else
    body = (
      <div
        key="stage"
        className="md-stage md-model"
        ref={hostRef}
        tabIndex={0}
        aria-label={`3D view of ${name}. Drag to turn, right-drag to pan, the wheel zooms, 0 resets the view.`}
        onKeyDown={(e) => {
          if (e.key !== '0' || e.ctrlKey || e.altKey || e.metaKey) return;
          e.preventDefault();
          stage.current?.view('iso');
        }}
      >
        {touched ? null : <span className="md-hint">Drag to turn · right-drag to pan · wheel to zoom</span>}
      </div>
    );
  return (
    <>
      {body}
      {tools && toolbar ? createPortal(toolbar, tools) : null}
    </>
  );
}

/** A 3MF with no model (a sliced plate): its own preview picture. */
function Picture({ model, name }: { model: ModelFile; name: string }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const t = model.thumbnail;
    if (!t) return;
    const u = URL.createObjectURL(new Blob([t.bytes.slice()], { type: t.type }));
    setSrc(u);
    return () => URL.revokeObjectURL(u);
  }, [model]);
  return (
    <div className="md-stage md-av md-picture">
      {src ? <img src={src} alt={`The preview picture inside ${name}`} draggable={false} /> : null}
      <p className="sw-quiet">{name} holds no 3D model, only this preview picture (a plate sliced for a printer, for example).</p>
    </div>
  );
}

async function reason(res: Response): Promise<string> {
  try {
    const j = (await res.json()) as { error?: string };
    if (j.error) return j.error;
  } catch {
    // not the service's JSON
  }
  return `The service answered ${res.status}.`;
}

/** Reads the model in the worker; where no worker can be made, here. */
function read(buffer: ArrayBuffer, kind: 'stl' | '3mf', own: (w: Worker) => void): Promise<ModelFile> {
  let worker: Worker;
  try {
    worker = new Worker(new URL('./modelWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return Promise.resolve().then(() => centre(parseModel(buffer, kind)));
  }
  own(worker);
  return new Promise<ModelFile>((resolve, reject) => {
    worker.onmessage = (e: MessageEvent<{ ok: true; model: ModelFile } | { ok: false; error: string }>) => {
      worker.terminate();
      if (e.data.ok) resolve(e.data.model);
      else reject(new ModelError(e.data.error));
    };
    // its script did not load (this page is older than the build it asks for, after an update)
    worker.onerror = (e) => {
      e.preventDefault();
      worker.terminate();
      reject(new ModelError('The preview’s reader did not start. Reload the page (Ctrl+R) and open the file again.'));
    };
    worker.postMessage({ buffer, kind }, [buffer]);
  });
}

/** The CSS zoom the interface applies to the panel's window (uiScale.ts): canvases draw that many more pixels. */
const zoomOf = (el: Element) => (el as Element & { currentCSSZoom?: number }).currentCSSZoom || 1;

/** The app's Motion setting (App.tsx sets data-motion on the main page), else the system's. */
function reducedMotion(): boolean {
  const m = document.documentElement.getAttribute('data-motion');
  if (m === 'off') return true;
  if (m === 'on') return false;
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/** A tidy grid step (1, 2 or 5 times a power of ten) giving at most about 30 cells across the footprint. */
function gridStep(footprint: number): number {
  const raw = footprint / 30;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((k) => k * p).find((s) => s >= raw) ?? 10 * p;
}

/** The three.js side: a scene drawn only when something changed, in the window the panel is in (a popout too). */
class Stage {
  private readonly win: Window & typeof globalThis;
  private readonly host: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly grid?: THREE.GridHelper;
  private readonly hemi: THREE.HemisphereLight;
  private shown?: StagePalette;
  private readonly materials: THREE.MeshStandardMaterial[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly ro: ResizeObserver;
  private readonly target: THREE.Vector3;
  private readonly radius: number;
  private frame = 0;
  /** Until the model is turned by hand, a resize (the details opening, a window moved) frames it again. */
  private framed: ViewName | undefined = 'iso';

  constructor(host: HTMLElement, model: ModelFile, private readonly onLost: () => void, private readonly onTouch: () => void) {
    this.host = host;
    this.win = (host.ownerDocument.defaultView ?? window) as Window & typeof globalThis;
    const { min, max } = model.box!;
    const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]] as const;
    if (!size.every((v) => Number.isFinite(v) && v < 1e9)) throw new ModelError('Its coordinates are too large to draw (over a thousand kilometres).');
    // a canvas of its own: a graphics context is never reused after it was released
    this.canvas = host.ownerDocument.createElement('canvas');
    this.canvas.className = 'md-gl';
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, powerPreference: 'high-performance' });
    host.prepend(this.canvas);
    const pal = stagePalette(themeHosts.viewFor(host.ownerDocument)?.compiled);
    this.renderer.setClearColor(pal.stage, 1);

    // the reader centred the model on the bed already; the box it measured stands in for three.js's own pass over
    // every corner (frustum culling only needs something that holds each part)
    const bbox = new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max));
    const sphere = bbox.getBoundingSphere(new THREE.Sphere());
    const plain = this.material({ color: DEFAULT_COLOR });
    const painted = model.parts.some((p) => p.colors) ? this.material({ vertexColors: true }) : undefined;
    const byColor = new Map<string, THREE.MeshStandardMaterial>();
    const object = new THREE.Group();
    for (const part of model.parts) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(part.positions, 3));
      if (part.colors) g.setAttribute('color', new THREE.BufferAttribute(part.colors, 3));
      g.boundingBox = bbox.clone();
      g.boundingSphere = sphere.clone();
      this.geometries.push(g);
      let mat = plain;
      if (part.colors) mat = painted!;
      else if (part.color) {
        if (!byColor.has(part.color)) byColor.set(part.color, this.material({ color: part.color }));
        mat = byColor.get(part.color)!;
      }
      object.add(new THREE.Mesh(g, mat));
    }
    // the file is Z up, as a slicer shows it; the scene is Y up
    object.rotation.x = -Math.PI / 2;
    this.scene.add(object);

    this.radius = Math.max(Math.hypot(size[0], size[1], size[2]) / 2, 0.5);
    this.target = new THREE.Vector3(0, size[2] / 2, 0);
    const footprint = Math.max(size[0], size[1], 1) * 1.6;
    const cell = gridStep(footprint);
    const cells = 2 * Math.max(1, Math.ceil(footprint / cell / 2));
    this.grid = new THREE.GridHelper(cell * cells, cells, pal.center, pal.grid);
    this.grid.position.y = -this.radius * 0.002;
    this.scene.add(this.grid);

    this.camera = new THREE.PerspectiveCamera(FOV, 1, this.radius / 100, this.radius * 80);
    this.hemi = new THREE.HemisphereLight(pal.sky, pal.ground, 1.3);
    this.scene.add(this.hemi);
    this.shown = pal;
    // a key light that moves with the viewer, up and to the left of the line of sight
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(-this.radius * 2, this.radius * 3, this.radius);
    key.target.position.copy(this.target);
    this.camera.add(key);
    this.scene.add(this.camera, key.target);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = !reducedMotion();
    this.controls.dampingFactor = 0.14;
    this.controls.screenSpacePanning = true;
    this.controls.minDistance = this.radius * 0.05;
    this.controls.maxDistance = this.radius * 30;
    this.controls.addEventListener('change', this.request);
    this.controls.addEventListener('start', this.touched);
    this.canvas.addEventListener('webglcontextlost', this.lost);

    this.ro = new (this.win.ResizeObserver ?? ResizeObserver)(this.resize);
    this.ro.observe(host);
    this.resize();
  }

  private material(p: THREE.MeshStandardMaterialParameters): THREE.MeshStandardMaterial {
    // flat shading works the faces out on the GPU, so no normals are kept for a file's millions of triangles
    const m = new THREE.MeshStandardMaterial({ roughness: 0.62, metalness: 0.04, flatShading: true, side: THREE.DoubleSide, ...p });
    this.materials.push(m);
    return m;
  }

  private readonly request = () => {
    if (!this.frame) this.frame = this.win.requestAnimationFrame(this.tick);
  };

  private readonly tick = () => {
    this.frame = 0;
    // while the damping settles, the controls report a change and the next frame is asked for
    if (this.controls.update()) this.request();
    this.renderer.render(this.scene, this.camera);
  };

  private readonly resize = () => {
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    if (!w || !h) return;
    // the interface's CSS zoom shows the canvas larger than its layout size: draw that many more pixels, and slow the
    // controls by the same amount (they measure the pointer in shown pixels against the layout height)
    const zoom = zoomOf(this.host);
    this.renderer.setPixelRatio(Math.min((this.win.devicePixelRatio || 1) * zoom, 2.5));
    this.controls.rotateSpeed = 1 / zoom;
    this.controls.panSpeed = 1 / zoom;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.framed) this.view(this.framed);
    this.request();
  };

  private readonly lost = (e: Event) => {
    e.preventDefault();
    this.onLost();
  };

  private readonly touched = () => {
    this.framed = undefined;
    this.onTouch();
  };

  /** Frames the whole model from one side (the three-quarter view is the reset). */
  view(name: ViewName) {
    this.framed = name;
    const dir = new THREE.Vector3(...VIEWS.find((v) => v[0] === name)![2]).normalize();
    const vfov = THREE.MathUtils.degToRad(FOV);
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * this.camera.aspect);
    const distance = (this.radius / Math.sin(Math.min(vfov, hfov) / 2)) * 1.06;
    this.controls.target.copy(this.target);
    this.camera.position.copy(this.target).addScaledVector(dir, distance);
    this.controls.update();
    this.request();
  }

  setWireframe(on: boolean) {
    for (const m of this.materials) m.wireframe = on;
    this.request();
  }

  setGrid(on: boolean) {
    if (this.grid) this.grid.visible = on;
    this.request();
  }

  /** A new theme: the stage, the bed's lines and the light from below, set in place (the model and the camera stay). */
  setPalette(p: StagePalette) {
    const was = this.shown;
    if (was && was.stage === p.stage && was.center === p.center && was.grid === p.grid && was.sky === p.sky && was.ground === p.ground) return;
    this.shown = p;
    this.renderer.setClearColor(p.stage, 1);
    this.hemi.color.set(p.sky);
    this.hemi.groundColor.set(p.ground);
    // the grid's colours are its vertices' (GridHelper: four per line pair, the middle pair in the centre colour)
    const colors = this.grid?.geometry.getAttribute('color') as THREE.BufferAttribute | undefined;
    if (colors) {
      const center = new THREE.Color(p.center), line = new THREE.Color(p.grid);
      const pairs = colors.count / 4, middle = (pairs - 1) / 2;
      for (let i = 0; i < pairs; i++) {
        const c = i === middle ? center : line;
        for (let k = 0; k < 4; k++) colors.setXYZ(i * 4 + k, c.r, c.g, c.b);
      }
      colors.needsUpdate = true;
    }
    this.request();
  }

  dispose() {
    if (this.frame) this.win.cancelAnimationFrame(this.frame);
    this.ro.disconnect();
    this.canvas.removeEventListener('webglcontextlost', this.lost);
    this.controls.removeEventListener('change', this.request);
    this.controls.removeEventListener('start', this.touched);
    this.controls.dispose();
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    this.grid?.geometry.dispose();
    (this.grid?.material as THREE.Material | undefined)?.dispose();
    this.renderer.dispose();
    // the browser keeps only a few graphics contexts: give this one back now, not when it is collected
    this.renderer.forceContextLoss();
    this.canvas.remove();
  }
}
