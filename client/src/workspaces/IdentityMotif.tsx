import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { identity as identityOf } from '@shared/identity';
import { dock } from './dock';
import { useWorkspaces } from './store';
import { useCrew, type CrewMember as Member } from './crew';
import { gapGraph, heatOf, useIdentity, type Box, type Crew, type CrewMember, type Identity } from './identity';
import type { CompiledTheme } from '@shared/themes';
import { themeHosts } from '../themes/runtime';
import { onThemeFor } from '../themes/useTheme';

/**
 * The identity motifs (2026-10-28, identity.ts): what each candidate look draws from real state.
 * - every identity: <html data-crew="busy|waits|idle"> and --crew-busy from the same readings the navigation and the top
 *   bar show (managed agents, or the workspace's team), and data-heat on the panel group that holds a working agent;
 * - constellation: the network through the dock's gaps, with a pulse in an agent's own colour travelling it while that
 *   agent works (circling its panel when it has one) and a ring where one waits for the owner;
 * - signal: the crew's running trace across the top bar (SignalTrace).
 * Motion follows data-fx (response-layer.ts): without it the network and the trace stand still and show the state as
 * it is. Hidden in forced colours. Decoration only: it never sends, starts, opens or changes anything.
 */

const EMPTY: Crew = { members: [], busy: 0, waits: 0 };
let crewNow: Crew = EMPTY;
const crewListeners = new Set<() => void>();
function publishCrew(c: Crew) {
  crewNow = c;
  for (const l of crewListeners) l();
}
const onCrew = (l: () => void) => {
  crewListeners.add(l);
  return () => void crewListeners.delete(l);
};

const html = () => document.documentElement;
const moving = () => html().hasAttribute('data-fx');
const forced = () => typeof window.matchMedia === 'function' && window.matchMedia('(forced-colors: active)').matches;
/** The accent's channels from the identity layer (ide-identity.css --id-rgb), so the CSS stays the one source. */
function accentRgb(fallback: string): string {
  const v = getComputedStyle(html()).getPropertyValue('--id-rgb').trim();
  return v ? v.split(/[\s,]+/).join(', ') : fallback;
}
const rgbOf = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
};

/**
 * The motif's own tones from its window's theme (Theme Studio, 2026-11-20), as "r, g, b": the stars and links (the
 * accent's light tone, which is the deeper one on a light theme, so they show on a light stage), the ring of an agent
 * waiting (the theme's warning) and the bright point at a pulse's or the trace's head (the ink lifted toward white on a
 * dark theme, the accent's tone on a light one). An agent's own colour is its identity and never comes from here.
 */
interface MotifTones { star: string; wait: string; spark: string }
const channels = (v: string | undefined, fallback: string) => {
  const parts = (v ?? '').trim().split(/[\s,]+/).map(Number);
  return parts.length === 3 && parts.every((n) => Number.isFinite(n)) ? parts.join(', ') : fallback;
};
function motifTones(theme: CompiledTheme | undefined): MotifTones {
  const v = theme?.vars ?? {};
  const star = channels(v['--th-accent-hi-rgb'], '239, 230, 210');
  const ink = channels(v['--th-text-primary-rgb'], '247, 245, 251').split(', ').map(Number);
  const lifted = ink.map((c) => Math.round(c + (255 - c) * 0.5)).join(', ');
  return { star, wait: channels(v['--th-status-warn-rgb'], '224, 165, 76'), spark: theme?.kind === 'light' ? star : lifted };
}

export function IdentityMotif() {
  const identity = useIdentity();
  return identity ? <Motif identity={identity} /> : null;
}

/**
 * The crew the strip shows (crew.ts, 2026-11-03), as the glow reads it: each member by every conversation key a panel may
 * name it by, so a conversation panel showing a working session the owner runs in the Claude or Codex app glows too.
 */
export function glowCrew(members: readonly Member[]): Crew {
  const list: CrewMember[] = members.map((m) => ({
    keys: [m.sessionKey, ...(m.session?.binding?.nativeId ? [`${m.provider}:${m.session.binding.nativeId}`] : [])],
    slot: m.slot,
    tone: m.tone === 'busy' || m.tone === 'tools' ? 'busy' : m.tone === 'waits' ? 'waits' : m.tone === 'bad' ? 'bad' : m.tone === 'off' ? 'off' : 'ok',
  }));
  return { members: list, busy: list.filter((m) => m.tone === 'busy').length, waits: list.filter((m) => m.tone === 'waits').length };
}

function Motif({ identity }: { identity: Identity }) {
  const ws = useWorkspaces((s) => s.workspaces.find((w) => w.id === s.activeId));
  const teamBound = !!ws?.teamId;
  const { members } = useCrew();
  const crew = useMemo(() => glowCrew(members), [members]);
  const heat = useMemo(() => heatOf(ws?.panels ?? {}, crew, teamBound), [ws?.panels, crew, teamBound]);

  // the crew's state on <html>, for the CSS
  useEffect(() => {
    publishCrew(crew);
    const el = html();
    el.setAttribute('data-crew', crew.busy ? 'busy' : crew.waits ? 'waits' : 'idle');
    el.style.setProperty('--crew-busy', String(crew.busy));
  }, [crew]);
  useEffect(
    () => () => {
      publishCrew(EMPTY);
      html().removeAttribute('data-crew');
      html().style.removeProperty('--crew-busy');
    },
    [],
  );

  // the panel group holding a working agent: data-heat, its colour and slot (groups move, so this follows the layout)
  useEffect(() => {
    const paint = () => {
      const api = dock.api;
      const lit = new Map<HTMLElement, CrewMember>();
      for (const [id, m] of heat) {
        const el = api?.getPanel(id)?.group?.element;
        if (el && !lit.has(el)) lit.set(el, m);
      }
      for (const el of document.querySelectorAll<HTMLElement>('.dv-groupview[data-heat]')) if (!lit.has(el)) clearHeat(el);
      // set only what changed: the network re-measures when a panel's heat moves
      for (const [el, m] of lit) {
        if (el.getAttribute('data-heat') !== m.tone) el.setAttribute('data-heat', m.tone);
        if (el.getAttribute('data-heat-slot') !== String(m.slot)) el.setAttribute('data-heat-slot', String(m.slot));
        el.style.setProperty('--heat-ident', identityOf(m.slot).color);
      }
    };
    paint();
    const sub = dock.api?.onDidLayoutChange(() => requestAnimationFrame(paint));
    const t = heat.size ? window.setInterval(paint, 2000) : 0;
    return () => {
      sub?.dispose();
      window.clearInterval(t);
    };
  }, [heat]);
  useEffect(() => () => document.querySelectorAll<HTMLElement>('.dv-groupview[data-heat]').forEach(clearHeat), []);

  return identity === 'constellation' ? <ConstellationField /> : null;
}

function clearHeat(el: HTMLElement) {
  el.removeAttribute('data-heat');
  el.removeAttribute('data-heat-slot');
  el.style.removeProperty('--heat-ident');
}

/* ------------------------------------------------------------------ constellation: the network through the gaps */

interface Pulse {
  slot: number;
  rgb: string;
  edge: number;
  from: number;
  t: number;
  trail: Array<{ x: number; y: number }>;
}

function ConstellationField() {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => setHost(document.querySelector<HTMLElement>('.sw-shell > .hz-deep')), []);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || forced()) return;
    const still = document.createElement('canvas');
    const sctx = still.getContext('2d');
    if (!sctx) return;
    // the theme's tones, kept until its window's theme changes (then the still layer is drawn again, once)
    let tones = motifTones(themeHosts.viewFor(canvas.ownerDocument)?.compiled);
    let w = 0, h = 0, dpr = 1, ox = 0, oy = 0;
    let graph = gapGraph([], 5);
    let adj: number[][] = [];
    let homes = new Map<number, Box>();
    let perimeter = new Map<number, Set<number>>();
    let pulses: Pulse[] = [];
    const flash = new Map<number, number>();
    let raf = 0, last = 0, settle = 0, measureQueued = 0;

    const len = (e: number) => {
      const [a, b] = graph.edges[e]!;
      return Math.hypot(graph.nodes[b]!.x - graph.nodes[a]!.x, graph.nodes[b]!.y - graph.nodes[a]!.y) || 1;
    };
    // whether a node lies on a panel's pushed-out outline
    const onFrame = (f: { l: number; t: number; r: number; b: number }, n: { x: number; y: number }) =>
      ((Math.abs(n.x - f.l) <= 6 || Math.abs(n.x - f.r) <= 6) && n.y >= f.t - 6 && n.y <= f.b + 6) || ((Math.abs(n.y - f.t) <= 6 || Math.abs(n.y - f.b) <= 6) && n.x >= f.l - 6 && n.x <= f.r + 6);

    function measure() {
      measureQueued = 0;
      const box = host!.getBoundingClientRect();
      ox = box.left;
      oy = box.top;
      const nw = Math.round(box.width), nh = Math.round(box.height), nd = Math.min(2, window.devicePixelRatio || 1);
      if (nw !== w || nh !== h || nd !== dpr) {
        w = nw;
        h = nh;
        dpr = nd;
        for (const c of [canvas!, still]) {
          c.width = Math.max(1, Math.round(w * dpr));
          c.height = Math.max(1, Math.round(h * dpr));
        }
      }
      const groups = [...document.querySelectorAll<HTMLElement>('.sw-dock .dv-groupview')].filter((g) => !g.closest('.dv-resize-container'));
      // a sash drag resizes panels without resizing the dock: watch each panel too (once each)
      for (const g of groups) {
        if (watched.has(g)) continue;
        watched.add(g);
        ro?.observe(g);
      }
      const boxes = groups.map((g) => {
        const r = g.getBoundingClientRect();
        return { x: r.left - ox, y: r.top - oy, w: r.width, h: r.height };
      });
      graph = gapGraph(boxes, 5);
      adj = graph.nodes.map(() => []);
      graph.edges.forEach(([a, b], i) => {
        adj[a]!.push(i);
        adj[b]!.push(i);
      });
      homes = new Map();
      perimeter = new Map();
      groups.forEach((g, i) => {
        const slot = g.getAttribute('data-heat-slot');
        if (slot === null) return;
        const b = boxes[i]!, f = { l: b.x - 5, t: b.y - 5, r: b.x + b.w + 5, b: b.y + b.h + 5 };
        homes.set(Number(slot), b);
        perimeter.set(Number(slot), new Set(graph.edges.map((e, k) => (onFrame(f, graph.nodes[e[0]]!) && onFrame(f, graph.nodes[e[1]]!) ? k : -1)).filter((k) => k >= 0)));
      });
      pulses = pulses.filter((p) => p.edge < graph.edges.length);
      drawStill();
      reconcile();
      cancelAnimationFrame(raf);
      last = 0;
      frame(performance.now());
    }
    const queueMeasure = () => {
      if (!measureQueued) measureQueued = requestAnimationFrame(measure);
      window.clearTimeout(settle);
      // the dock rises into place when a workspace opens (ide-horizon.css hz-dock-in): measure again once it has
      settle = window.setTimeout(measure, 720);
    };

    function drawStill() {
      sctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      sctx!.clearRect(0, 0, w, h);
      if (!graph.edges.length) return;
      // a soft glow along each link, wide enough to reach under the panels' smoked glass, then the line itself
      sctx!.lineCap = 'round';
      for (const [width, alpha] of [[10, 0.03], [3, 0.07], [1, 0.26]] as const) {
        sctx!.beginPath();
        for (const [a, b] of graph.edges) {
          sctx!.moveTo(graph.nodes[a]!.x, graph.nodes[a]!.y);
          sctx!.lineTo(graph.nodes[b]!.x, graph.nodes[b]!.y);
        }
        sctx!.strokeStyle = `rgba(${tones.star}, ${alpha})`;
        sctx!.lineWidth = width;
        sctx!.stroke();
      }
      // a working agent's panel: its outline carries the agent's own colour
      for (const [slot, edges] of perimeter) {
        const rgb = rgbOf(identityOf(slot).color);
        sctx!.beginPath();
        for (const e of edges) {
          const [a, b] = graph.edges[e]!;
          sctx!.moveTo(graph.nodes[a]!.x, graph.nodes[a]!.y);
          sctx!.lineTo(graph.nodes[b]!.x, graph.nodes[b]!.y);
        }
        sctx!.strokeStyle = `rgba(${rgb}, 0.5)`;
        sctx!.lineWidth = 1.2;
        sctx!.stroke();
      }
      for (const n of graph.nodes) star(sctx!, n.x, n.y, n.degree, 1);
    }
    function star(c: CanvasRenderingContext2D, x: number, y: number, degree: number, k: number, rgb = tones.star) {
      const r = degree >= 3 ? 1.8 : 1.25;
      const g = c.createRadialGradient(x, y, 0, x, y, r * 6);
      g.addColorStop(0, `rgba(${rgb}, ${0.4 * k})`);
      g.addColorStop(1, `rgba(${rgb}, 0)`);
      c.fillStyle = g;
      c.fillRect(x - r * 6, y - r * 6, r * 12, r * 12);
      if (degree >= 3) {
        c.strokeStyle = `rgba(${rgb}, ${0.42 * k})`;
        c.lineWidth = 0.8;
        c.beginPath();
        c.moveTo(x - 7, y);
        c.lineTo(x + 7, y);
        c.moveTo(x, y - 7);
        c.lineTo(x, y + 7);
        c.stroke();
      }
      c.fillStyle = `rgba(${rgb}, ${Math.min(1, 0.85 * k)})`;
      c.beginPath();
      c.arc(x, y, r, 0, Math.PI * 2);
      c.fill();
    }

    // one pulse per working agent, in its own colour, starting from its panel when it has one
    function reconcile() {
      const busy = crewNow.members.filter((m) => m.tone === 'busy');
      pulses = pulses.filter((p) => busy.some((m) => m.slot === p.slot));
      if (!graph.edges.length) return;
      for (const m of busy) {
        if (pulses.some((p) => p.slot === m.slot)) continue;
        const own = [...(perimeter.get(m.slot) ?? [])];
        const edge = own.length ? own[Math.floor(Math.random() * own.length)]! : Math.floor(Math.random() * graph.edges.length);
        pulses.push({ slot: m.slot, rgb: rgbOf(identityOf(m.slot).color), edge, from: graph.edges[edge]![0], t: Math.random(), trail: [] });
      }
    }
    function advance(p: Pulse, distance: number) {
      let left = distance;
      for (let guard = 0; left > 0 && guard < 8; guard++) {
        const l = len(p.edge), room = (1 - p.t) * l;
        if (left < room) {
          p.t += left / l;
          return;
        }
        left -= room;
        const [a, b] = graph.edges[p.edge]!;
        const at = p.from === a ? b : a;
        flash.set(at, 1);
        const own = perimeter.get(p.slot);
        const next = adj[at]!.filter((e) => e !== p.edge);
        const homeward = own ? next.filter((e) => own.has(e)) : [];
        const pool = homeward.length && Math.random() < 0.82 ? homeward : next.length ? next : [p.edge];
        p.edge = pool[Math.floor(Math.random() * pool.length)]!;
        p.from = at;
        p.t = 0;
      }
    }
    const posOf = (p: Pulse) => {
      const [a, b] = graph.edges[p.edge]!;
      const s = graph.nodes[p.from]!, e = graph.nodes[p.from === a ? b : a]!;
      return { x: s.x + (e.x - s.x) * p.t, y: s.y + (e.y - s.y) * p.t };
    };

    function frame(now: number) {
      raf = 0;
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
      last = now;
      ctx!.setTransform(1, 0, 0, 1, 0, 0);
      ctx!.clearRect(0, 0, canvas!.width, canvas!.height);
      ctx!.drawImage(still, 0, 0);
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      const live = moving() && document.visibilityState !== 'hidden';
      const waiting = crewNow.members.filter((m) => m.tone === 'waits' && homes.has(m.slot));
      if (graph.edges.length) {
        for (const p of pulses) {
          if (live) advance(p, 118 * dt);
          const at = posOf(p);
          p.trail.push(at);
          if (p.trail.length > 26) p.trail.shift();
          const trail = live ? p.trail : [at];
          for (let i = 1; i < trail.length; i++) {
            ctx!.strokeStyle = `rgba(${p.rgb}, ${(i / trail.length) * 0.9})`;
            ctx!.lineWidth = 2;
            ctx!.beginPath();
            ctx!.moveTo(trail[i - 1]!.x, trail[i - 1]!.y);
            ctx!.lineTo(trail[i]!.x, trail[i]!.y);
            ctx!.stroke();
          }
          const g = ctx!.createRadialGradient(at.x, at.y, 0, at.x, at.y, 15);
          g.addColorStop(0, `rgba(${p.rgb}, 0.85)`);
          g.addColorStop(0.35, `rgba(${p.rgb}, 0.3)`);
          g.addColorStop(1, `rgba(${p.rgb}, 0)`);
          ctx!.fillStyle = g;
          ctx!.fillRect(at.x - 15, at.y - 15, 30, 30);
          ctx!.fillStyle = `rgba(${tones.spark}, 1)`;
          ctx!.beginPath();
          ctx!.arc(at.x, at.y, 2, 0, Math.PI * 2);
          ctx!.fill();
        }
        // the nodes a pulse just reached flare and fade
        for (const [i, k] of flash) {
          const n = graph.nodes[i];
          if (!n || k <= 0.02) {
            flash.delete(i);
            continue;
          }
          star(ctx!, n.x, n.y, Math.max(3, n.degree), 1 + 1.6 * k);
          flash.set(i, k - dt * 1.4);
        }
        // an agent waiting for the owner: a slow ring at its panel's corner, in the theme's warning colour
        for (const m of waiting) {
          const b = homes.get(m.slot)!;
          const phase = live ? ((now / 2200) % 1) : 0.35;
          ctx!.strokeStyle = `rgba(${tones.wait}, ${0.7 * (1 - phase)})`;
          ctx!.lineWidth = 1.2;
          ctx!.beginPath();
          ctx!.arc(b.x - 5, b.y - 5, 3 + phase * 14, 0, Math.PI * 2);
          ctx!.stroke();
          star(ctx!, b.x - 5, b.y - 5, 3, 1.6, tones.wait);
        }
      }
      if (live && (pulses.length || waiting.length || flash.size)) raf = requestAnimationFrame(frame);
      else last = 0;
    }
    const wake = () => {
      reconcile();
      if (!raf) {
        last = 0;
        raf = requestAnimationFrame(frame);
      }
    };

    const dockEl = document.querySelector('.sw-dock');
    const watched = new WeakSet<Element>();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(queueMeasure) : null;
    if (dockEl) ro?.observe(dockEl);
    const sub = dock.api?.onDidLayoutChange(queueMeasure);
    // heat moving between panels, and the Motion setting
    const heatWatch = new MutationObserver(queueMeasure);
    if (dockEl) heatWatch.observe(dockEl, { subtree: true, attributes: true, attributeFilter: ['data-heat-slot'] });
    const fxWatch = new MutationObserver(wake);
    fxWatch.observe(html(), { attributes: true, attributeFilter: ['data-fx'] });
    const offCrew = onCrew(wake);
    // the theme changed: the still layer once more in the new tones; a running loop shows it on its next frame, a still
    // network is drawn once (no loop is started or restarted for it)
    const offTheme = onThemeFor(() => canvas, (v) => {
      const next = motifTones(v.compiled);
      if (next.star === tones.star && next.wait === tones.wait && next.spark === tones.spark) return;
      tones = next;
      drawStill();
      if (!raf) frame(performance.now());
    });
    window.addEventListener('resize', queueMeasure);
    document.addEventListener('visibilitychange', wake);
    queueMeasure();
    return () => {
      cancelAnimationFrame(raf);
      cancelAnimationFrame(measureQueued);
      window.clearTimeout(settle);
      ro?.disconnect();
      sub?.dispose();
      heatWatch.disconnect();
      fxWatch.disconnect();
      offCrew();
      offTheme();
      window.removeEventListener('resize', queueMeasure);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [host]);

  return host ? createPortal(<canvas ref={ref} className="id-network" aria-hidden />, host) : null;
}

/* ------------------------------------------------------------------ signal: the crew's running trace in the top bar */

/** The top bar's live trace (signal only): a sweep that writes the crew's activity between the bar's controls. */
export function SignalTrace() {
  return useIdentity() === 'signal' ? <SignalCanvas /> : null;
}

const hash = (n: number) => {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
};
/**
 * The crew's activity at time t (seconds), in -1..1: a quiet line with a slow beat; while agents work, each one adds its
 * own run of sharp spikes and a fine carrier; while one waits for the owner, a double ping.
 */
function crewSignal(t: number, crew: Crew): number {
  const spike = (d: number, w: number) => Math.exp(-(d * d) / (2 * w * w));
  let v = (Math.sin(t * 61.3) * 0.5 + Math.sin(t * 97.1 + 1.3) * 0.5) * 0.028;
  const beat = ((t % 3.2) + 3.2) % 3.2;
  v += 0.3 * spike(beat - 0.1, 0.011) - 0.13 * spike(beat - 0.134, 0.015);
  for (const m of crew.members) {
    if (m.tone !== 'busy') continue;
    const slot = 0.12 + (m.slot % 3) * 0.025, k = Math.floor(t / slot), d = t - (k + 0.5) * slot, r = hash(k * 13 + m.slot * 101);
    if (r < 0.6) v += (r < 0.32 ? 1 : -0.72) * (0.35 + hash(k + m.slot * 7) * 0.6) * spike(d, 0.0065);
    v += 0.045 * Math.sin(t * (38 + m.slot * 7));
  }
  if (crew.waits) {
    const ping = ((t % 2.4) + 2.4) % 2.4;
    v += 0.85 * spike(ping - 0.1, 0.01) - 0.5 * spike(ping - 0.13, 0.01) + 0.7 * spike(ping - 0.22, 0.01);
  }
  return Math.tanh(v * 1.3);
}

function SignalCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  const crew = useSyncExternalStore(onCrew, () => crewNow, () => EMPTY);
  const crewRef = useRef(crew);
  useEffect(() => {
    crewRef.current = crew;
  }, [crew]);

  useEffect(() => {
    const canvas = ref.current, bar = canvas?.parentElement;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !bar || !ctx || forced()) return;
    let w = 0, h = 0, dpr = 1, raf = 0, last = 0, head = 0, drawnAt = 0;
    let ys = new Float32Array(0), ages = new Float64Array(0);
    let gaps: Array<[number, number]> = [];
    // the accent as the stylesheet resolves it, read once and kept until the theme changes (never once a frame)
    let rgb: string | undefined;
    const accent = () => (rgb ??= accentRgb('169, 112, 255'));
    let tones = motifTones(themeHosts.viewFor(canvas.ownerDocument)?.compiled);

    function measure() {
      const r = bar!.getBoundingClientRect();
      const nw = Math.round(r.width), nh = Math.round(r.height), nd = Math.min(2, window.devicePixelRatio || 1);
      if (nw !== w || nh !== h || nd !== dpr) {
        w = nw;
        h = nh;
        dpr = nd;
        canvas!.width = Math.max(1, Math.round(w * dpr));
        canvas!.height = Math.max(1, Math.round(h * dpr));
        ys = new Float32Array(w);
        ages = new Float64Array(w).fill(-1e9);
        head = 0;
      }
      // the trace runs between the controls, never under their text
      const holes = [...bar!.querySelectorAll<HTMLElement>('.ide-brand, .ide-context, .ide-chip, .ide-search, .ide-top-end > *')]
        .map((el) => el.getBoundingClientRect())
        .filter((b) => b.width > 0)
        .map((b) => [b.left - r.left - 14, b.right - r.left + 14] as [number, number])
        .sort((a, b) => a[0] - b[0]);
      const merged: Array<[number, number]> = [];
      for (const hole of holes) {
        const prev = merged[merged.length - 1];
        if (prev && hole[0] <= prev[1]) prev[1] = Math.max(prev[1], hole[1]);
        else merged.push([...hole]);
      }
      gaps = [];
      let x = 0;
      for (const [a, b] of merged) {
        if (a - x > 24) gaps.push([x, a]);
        x = Math.max(x, b);
      }
      if (w - x > 24) gaps.push([x, w]);
      if (!moving()) still();
    }
    // without motion: the state as it stands, one even trace
    function still() {
      for (let x = 0; x < w; x++) {
        ys[x] = crewSignal(x / 340, crewRef.current);
        ages[x] = 0;
      }
      draw(Infinity);
    }
    function draw(now: number) {
      const rgb = accent();
      ctx!.setTransform(1, 0, 0, 1, 0, 0);
      ctx!.clearRect(0, 0, canvas!.width, canvas!.height);
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      const mid = h / 2, amp = Math.min(16, h * 0.34);
      ctx!.save();
      ctx!.beginPath();
      for (const [a, b] of gaps) ctx!.rect(a, 0, b - a, h);
      ctx!.clip();
      ctx!.lineJoin = 'round';
      // phosphor: the newest writing brightest, older fading to a faint persistence
      const BUCKETS = 6;
      for (let k = 0; k < BUCKETS; k++) {
        const lo = k / BUCKETS, hi = (k + 1) / BUCKETS;
        const level = now === Infinity ? 0.5 : 0.14 + 0.86 * hi;
        for (const [width, alpha] of [[4, 0.13], [1.3, 1]] as const) {
          ctx!.beginPath();
          let pen = false;
          for (let x = 0; x < w; x++) {
            const fresh = now === Infinity ? 0.5 : Math.max(0, 1 - (now - ages[x]!) / 3600);
            const inside = now === Infinity ? k === 2 : fresh >= lo && (fresh < hi || (k === BUCKETS - 1 && fresh >= hi));
            if (!inside || Math.abs(x - head) < 2) {
              pen = false;
              continue;
            }
            const y = mid - ys[x]! * amp;
            if (pen) ctx!.lineTo(x, y);
            else ctx!.moveTo(x, y);
            pen = true;
          }
          ctx!.strokeStyle = `rgba(${rgb}, ${alpha * level})`;
          ctx!.lineWidth = width;
          ctx!.stroke();
        }
      }
      if (now !== Infinity) {
        const y = mid - ys[Math.max(0, Math.floor(head) - 1)]! * amp;
        const g = ctx!.createRadialGradient(head, y, 0, head, y, 10);
        g.addColorStop(0, `rgba(${rgb}, 0.75)`);
        g.addColorStop(1, `rgba(${rgb}, 0)`);
        ctx!.fillStyle = g;
        ctx!.fillRect(head - 10, y - 10, 20, 20);
        ctx!.fillStyle = `rgba(${tones.spark}, 0.95)`;
        ctx!.beginPath();
        ctx!.arc(head, y, 1.6, 0, Math.PI * 2);
        ctx!.fill();
      }
      ctx!.restore();
    }
    function frame(now: number) {
      raf = 0;
      if (!moving() || document.visibilityState === 'hidden') {
        last = 0;
        still();
        return;
      }
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
      last = now;
      // the sweep writes as it goes (340 px/s), repainted about 30 times a second
      const from = Math.floor(head);
      head += 340 * dt;
      for (let x = from; x < Math.floor(head); x++) {
        const at = ((x % w) + w) % w;
        ys[at] = crewSignal(now / 1000 - (head - x) / 340, crewRef.current);
        ages[at] = now;
      }
      if (head >= w) head -= w;
      if (now - drawnAt > 30) {
        drawnAt = now;
        draw(now);
      }
      raf = requestAnimationFrame(frame);
    }
    const wake = () => {
      if (!raf) raf = requestAnimationFrame(frame);
    };
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    // Project and branch chips can appear after the first frame without
    // changing the width of their flex container. Track their own bounds.
    const observeControls = () => {
      ro?.disconnect();
      ro?.observe(bar);
      for (const el of bar.querySelectorAll('.ide-top-start, .ide-top-mid, .ide-top-end, .ide-context, .ide-chip, .ide-search')) ro?.observe(el);
      measure();
    };
    const controls = new MutationObserver(observeControls);
    controls.observe(bar, { childList: true, subtree: true });
    observeControls();
    const fxWatch = new MutationObserver(wake);
    fxWatch.observe(html(), { attributes: true, attributeFilter: ['data-fx'] });
    const offCrew = onCrew(() => (moving() ? wake() : still()));
    // the theme changed: the accent is read again on the next draw; a running sweep picks it up on its next frame, a
    // still trace is drawn once (no loop is started for it)
    const offTheme = onThemeFor(() => canvas, (v) => {
      rgb = undefined;
      tones = motifTones(v.compiled);
      if (!raf) still();
    });
    document.addEventListener('visibilitychange', wake);
    measure();
    wake();
    return () => {
      cancelAnimationFrame(raf);
      controls.disconnect();
      ro?.disconnect();
      fxWatch.disconnect();
      offCrew();
      offTheme();
      document.removeEventListener('visibilitychange', wake);
    };
  }, []);

  return <canvas ref={ref} className="id-trace" aria-hidden />;
}
