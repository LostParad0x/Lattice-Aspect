import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { HostFrames } from './host-frames';
import { calloutPlace, CLOUD_COLORS, frameAround, layout3D, layoutShells, rng, shellRadii, shortCommunity, shortLabel, sparseEdges, type CloudData, type Layout3D, type StageBox, type StageDisc, type StageFrame } from './cloud';
import type { ActivityTone } from '@shared/activity';
import { darkenFactor, graphPaletteOf, readableOn, samePalette, type GraphPalette } from './graphPalette';
import { onThemeFor } from '../themes/useTheme';

/**
 * Live Activity's marks for the core (built by activity/overlay.ts): restrained rings over nodes the map already draws.
 * They are a separate, small geometry: the graph's nodes, colours, layout, camera and selection are never changed by them.
 */
export interface ActivityLayer {
  marks: Array<{ nodeId: string; tone: ActivityTone; atMs: number; sel: -1 | 0 | 1; fresh: boolean }>;
  groups: Array<{ community: number; label: string; tone: ActivityTone; atMs: number; sel: -1 | 0 | 1; fresh: boolean }>;
  /** The trail's time window: marks fade over it. */
  windowSec: number;
  /** Node id → a line for the hover card. */
  tips: Map<string, string>;
  /** Changes only when something drawn changes, so polling with nothing new rebuilds nothing. */
  stamp: string;
}

const TONE_INDEX: Record<ActivityTone, number> = { read: 0, 'edit-pending': 1, 'edit-applied': 2, failed: 3, change: 4, search: 5 };

/**
 * The graph core: a WebGL scene of the selected project's real graph (sampled nodes, real edges, real
 * inter-community links). Drag to orbit, scroll to zoom, hover for details, click to focus a node and its
 * community, double-click to open it in the context map. Text from the graph is only ever set as textContent.
 */

export interface GraphCoreProps {
  data: CloudData;
  reducedMotion: boolean;
  /** Pixel radius the scene fills at rest (just inside the orbit ring); 0 fits the host. */
  fitPx: number;
  /** 'core' is the Command centrepiece; 'map' is the quieter analytic view inside the context map. */
  variant?: 'core' | 'map';
  /** Tooltip hint for the hovered point. */
  openHint?: string;
  /** Show a label on every node when the graph has at most this many nodes. */
  nodeLabelLimit?: number;
  /** Node ids in the focus task's packet, marked with rings. */
  highlight: Set<string>;
  selectedId?: string;
  focusCommunity?: number;
  autoRotate: boolean;
  /** Increment to fly the camera home. */
  resetKey: number;
  /** Live Activity's marks, when it is on. */
  activity?: ActivityLayer;
  /** A node to ring while its event is pointed at in the trail. */
  activityFocus?: string;
  /** Follow mode: fly to this node (only when Follow is switched on; a new seq flies again). */
  follow?: { nodeId: string; seq: number };
  /**
   * 'orbit': the first build's frame (a wireframe shell, a dial and orbits, community callouts around the cloud), drawn
   * inside Command's ring. 'open' (the 2026-10-07 concept): no frame; each large community is a faint bubble labelled
   * inside. Same graph, layout, focus and selection either way.
   */
  frame?: 'open' | 'orbit';
  /** The open view's width-to-height (the stage's): the constellation is laid out that wide. */
  layoutAspect?: number;
  /** Zoom buttons: a new seq zooms one step in (1) or out (-1). */
  zoom?: { dir: 1 | -1; seq: number };
  /** An element whose --az the core keeps at the camera's heading (a compass). */
  compass?: { readonly current: HTMLElement | null };
  /**
   * A card pinned beside one node (the concept's callout), on whichever side keeps it on the stage and clear of the
   * `avoid` elements (the map's own legend and title); hidden while neither side fits or the node is behind the camera.
   */
  callout?: { nodeId: string; content: React.ReactNode; avoid?: ReadonlyArray<{ readonly current: HTMLElement | null }> };
  /**
   * The open view's overlays (the map's title, legend and toolbar): its rings and hub are framed clear of them, as in
   * the concept, where they float over open sky (frameAround). One with a `data-frame-parts` selector counts as the
   * boxes of its matching parts (its words and buttons) rather than its whole width.
   */
  frameAvoid?: ReadonlyArray<{ readonly current: HTMLElement | null }>;
  /** Stops drawing while true (a panel that is not shown); the scene, camera and selection are kept. */
  paused?: boolean;
  label: string;
  onSelect: (id: string | undefined) => void;
  onOpen: (id: string) => void;
  onReset: () => void;
  onInteract: () => void;
  onFailure: (reason: string) => void;
}

const FOV = 36;
const FIT_RADIUS = 1.7;
const HOME_DIR = new THREE.Vector3(0, 0.17, 1).normalize();
const UP = new THREE.Vector3(0, 1, 0);
/** The open view's sway either way (its auto-rotate speed 0.33·cos(0.084 t) at 2π/60 rad/s each: about ±24°). */
const SWAY = (0.33 * ((2 * Math.PI) / 60)) / 0.084;

// ---------------------------------------------------------------- shaders

const NODE_VS = /* glsl */ `
uniform float uTime;
uniform float uReveal;
uniform float uFocus;
uniform float uHover;
uniform float uSelected;
uniform float uSizeK;
uniform float uSizeMul;
uniform float uDensity;
uniform float uTwinkle;
uniform float uCrisp;
uniform float uDepthRef;
attribute vec3 aOrigin;
attribute vec3 aColor;
attribute float aSize;
attribute float aPhase;
attribute float aComm;
attribute float aIdx;
attribute float aWeight;
varying vec3 vColor;
varying float vAlpha;
void main() {
  float delay = fract(aPhase * 0.1591) * 0.5;
  float t = clamp((uReveal - delay) / 0.5, 0.0, 1.0);
  float e = 1.0 - pow(1.0 - t, 3.0);
  vec3 p = mix(aOrigin, position, e);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  float tw = 1.0 + uTwinkle * 0.26 * sin(uTime * (0.6 + fract(aPhase * 7.31) * 1.5) + aPhase);
  float inFocus = uFocus < 0.0 ? 1.0 : (abs(aComm - uFocus) < 0.5 ? 1.0 : 0.0);
  float hov = 1.0 - step(0.5, abs(aIdx - uHover));
  float sel = 1.0 - step(0.5, abs(aIdx - uSelected));
  float lit = clamp(hov + sel, 0.0, 1.0);
  // the open view (uCrisp 1) measures depth against the camera's distance to the point it looks at, so its dome reads
  // in depth the same on any panel
  float depth = mix(clamp((-mv.z - 1.0) / 6.0, 0.0, 1.0), clamp((-mv.z / uDepthRef - 0.87) / 0.45, 0.0, 1.0), uCrisp);
  float wgt = max(aWeight, lit);
  // the open view: ring beads full size, field points a little smaller, the faint dust tiny
  float wo = wgt >= 0.95 ? 1.0 : wgt >= 0.5 ? 0.62 : 0.25;
  float wsize = mix(mix(0.5, 1.0, wgt), wo, uCrisp);
  // the open view keeps its beads near one size, as the concept does (a hub of a big graph would otherwise swell)
  float bsize = mix(aSize, 1.6 + (aSize - 1.0) * 0.45, uCrisp);
  gl_PointSize = bsize * uSizeK * uSizeMul * wsize * (1.0 + hov * 1.7 + sel * 2.3) * tw * mix(0.8, 1.0, inFocus) / max(0.25, -mv.z);
  gl_Position = projectionMatrix * mv;
  vColor = mix(mix(aColor, vec3(0.3, 0.45, 0.85), depth * 0.35 * uCrisp), vec3(0.93, 0.97, 1.0), lit * 0.6);
  vAlpha = e * mix(0.12, 1.0, inFocus) * uDensity * (0.62 + 0.38 * tw) * mix(1.0, 0.42, depth) * (1.0 + lit * 2.2) * wgt;
}
`;

const NODE_FS = /* glsl */ `
uniform float uCrisp;
varying vec3 vColor;
varying float vAlpha;
void main() {
  vec2 c = gl_PointCoord - vec2(0.5);
  float d = length(c) * 2.0;
  if (d > 1.0) discard;
  // the orbit view (uCrisp 0): a soft ball; the bloom pass adds its glow
  float halo0 = pow(1.0 - d, 2.9);
  float core0 = smoothstep(0.34, 0.0, d);
  vec3 rgb0 = (vColor * (0.72 + core0 * 0.55) + vec3(core0 * 0.22)) * (halo0 * 0.5 + core0 * 0.95);
  // the open view (uCrisp 1, no bloom pass, whose small blurs come out square): the concept's bead, drawn whole here
  // so its glow stays round: a saturated body with a white-hot centre, and a soft halo faded out by the sprite's edge
  float dot = smoothstep(0.085, 0.045, d);
  float inner = smoothstep(0.25, 0.19, d);
  float rim = exp(-pow((d - 0.215) / 0.038, 2.0));
  float glow = exp(-pow(d / 0.34, 2.0)) * (1.0 - smoothstep(0.62, 1.0, d));
  vec3 rgb1 = vColor * (inner * 0.42 + rim * 1.15 + glow * 0.62) + vec3(0.78, 1.0, 1.0) * dot + vec3(rim * 0.28);
  gl_FragColor = vec4(mix(rgb0, rgb1, uCrisp) * vAlpha, 1.0);
}
`;

const EDGE_VS = /* glsl */ `
uniform float uReveal;
uniform float uFocus;
uniform float uEdgeAlpha;
uniform float uCross;
uniform float uWhiten;
uniform float uLenFade;
uniform float uDepthRef;
attribute vec3 aOrigin;
attribute vec3 aColor;
attribute float aPhase;
attribute float aComm;
attribute float aCross;
attribute float aWeight;
attribute float aLen;
attribute float aT;
varying vec3 vColor;
varying float vAlpha;
varying float vT;
void main() {
  vT = aT;
  float delay = fract(aPhase * 0.1591) * 0.5;
  float t = clamp((uReveal - delay) / 0.5, 0.0, 1.0);
  float e = 1.0 - pow(1.0 - t, 3.0);
  vec4 mv = modelViewMatrix * vec4(mix(aOrigin, position, e), 1.0);
  gl_Position = projectionMatrix * mv;
  float inFocus = uFocus < 0.0 ? 1.0 : (abs(aComm - uFocus) < 0.5 ? 1.0 : 0.0);
  float depth = mix(clamp((-mv.z - 1.0) / 6.0, 0.0, 1.0), clamp((-mv.z / uDepthRef - 0.87) / 0.45, 0.0, 1.0), uLenFade);
  vColor = mix(aColor, vec3(0.8, 0.9, 1.0), uWhiten);
  float focusMul = uFocus < 0.0 ? 1.0 : mix(0.07, 1.6, inFocus);
  float lenMul = mix(1.0, mix(0.2, 1.0, smoothstep(0.85, 0.28, aLen)), uLenFade);
  vAlpha = uEdgeAlpha * e * e * mix(1.0, uCross, aCross) * focusMul * mix(1.0, 0.38, depth) * mix(0.3, 1.0, aWeight) * lenMul;
}
`;

const COLOR_FS = /* glsl */ `
varying vec3 vColor;
varying float vAlpha;
void main() {
  gl_FragColor = vec4(vColor, vAlpha);
}
`;

/** Edges: in the open view (uEnds 1) bright in their beads' colour near each end and a dim blue mid-span, as in the concept. */
const EDGE_FS = /* glsl */ `
uniform float uEnds;
varying vec3 vColor;
varying float vAlpha;
varying float vT;
void main() {
  float end = 1.0 - smoothstep(0.0, 0.32, min(vT, 1.0 - vT));
  vec3 col = mix(vColor, mix(vec3(0.18, 0.29, 0.5), vColor, end), uEnds);
  gl_FragColor = vec4(col, vAlpha * mix(1.0, mix(0.55, 1.15, end), uEnds));
}
`;

const ARC_VS = /* glsl */ `
uniform float uTime;
uniform float uArcReveal;
uniform float uFocus;
uniform float uPulse;
attribute float aT;
attribute float aArc;
attribute float aWeight;
attribute vec3 aColor;
attribute float aCommA;
attribute float aCommB;
varying vec3 vColor;
varying float vAlpha;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  float head = fract(uTime * (0.07 + aArc * 0.06) + aArc * 13.7);
  float behind = fract(head - aT);
  float pulse = exp(-behind * 16.0) * uPulse;
  float body = 0.2 + 0.8 * sin(3.14159 * aT);
  float inFocus = uFocus < 0.0 ? 1.0 : ((abs(aCommA - uFocus) < 0.5 || abs(aCommB - uFocus) < 0.5) ? 1.0 : 0.0);
  float depth = clamp((-mv.z - 1.0) / 6.0, 0.0, 1.0);
  float drawn = smoothstep(uArcReveal, uArcReveal - 0.06, aT);
  vColor = mix(aColor, vec3(0.86, 0.95, 1.0), pulse * 0.75);
  vAlpha = drawn * (aWeight * body * 0.15 + pulse * (0.3 + aWeight * 0.55)) * mix(0.08, 1.0, inFocus) * mix(1.0, 0.4, depth);
}
`;

const RING_VS = /* glsl */ `
uniform float uTime;
uniform float uSpeed;
uniform float uOffset;
attribute float aT;
varying float vHead;
varying float vDepth;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  float head = fract(uTime * uSpeed + uOffset);
  vHead = exp(-fract(head - aT) * 9.0);
  vDepth = clamp((-mv.z - 1.0) / 6.0, 0.0, 1.0);
}
`;

const RING_FS = /* glsl */ `
uniform vec3 uColor;
uniform float uBase;
uniform float uHeadK;
uniform float uOpacity;
varying float vHead;
varying float vDepth;
void main() {
  float a = (uBase + vHead * uHeadK) * mix(1.0, 0.3, vDepth) * uOpacity;
  gl_FragColor = vec4(mix(uColor, vec3(1.0), vHead * uHeadK * 0.6), a);
}
`;

const LINE_VS = /* glsl */ `
varying float vDepth;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  vDepth = clamp((-mv.z - 1.0) / 6.0, 0.0, 1.0);
}
`;

const LINE_FS = /* glsl */ `
uniform vec3 uColor;
uniform float uAlpha;
varying float vDepth;
void main() {
  gl_FragColor = vec4(uColor, uAlpha * mix(1.0, 0.25, vDepth));
}
`;

const STAR_VS = /* glsl */ `
uniform float uTime;
uniform float uPR;
attribute float aSize;
attribute float aPhase;
varying float vA;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  float tw = 0.62 + 0.38 * sin(uTime * (0.35 + fract(aPhase * 3.1) * 0.8) + aPhase);
  gl_PointSize = aSize * uPR * tw;
  vA = tw;
}
`;

const STAR_FS = /* glsl */ `
varying float vA;
void main() {
  float d = length(gl_PointCoord - vec2(0.5)) * 2.0;
  if (d > 1.0) discard;
  gl_FragColor = vec4(0.78, 0.88, 1.0, pow(1.0 - d, 2.0) * vA * 0.55);
}
`;

const MARK_VS = /* glsl */ `
uniform float uTime;
uniform float uPR;
uniform float uPx;
attribute float aPhase;
varying float vPhase;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = uPx * uPR * (1.0 + 0.08 * sin(uTime * 2.2 + aPhase));
  vPhase = aPhase;
}
`;

const MARK_FS = /* glsl */ `
uniform float uTime;
uniform float uOpacity;
uniform vec3 uColor;
uniform float uDashes;
varying float vPhase;
void main() {
  vec2 c = gl_PointCoord - vec2(0.5);
  float d = length(c) * 2.0;
  float ring = smoothstep(0.1, 0.0, abs(d - 0.8));
  float dash = 1.0;
  if (uDashes > 0.0) {
    float ang = atan(c.y, c.x) / 6.28318 + 0.5;
    dash = step(0.42, fract(ang * uDashes + uTime * 0.18));
  }
  float dot = smoothstep(0.16, 0.0, d) * 0.85;
  float a = (ring * dash + dot) * uOpacity;
  if (a < 0.01) discard;
  gl_FragColor = vec4(uColor, a);
}
`;

/*
 * Community rings ('open' frame): the concept's fine dotted circle just inside each ring of members, in that ring's own
 * tilted plane, so it turns with the ring as the view sways. Decoration only (no node, no edge); built once per graph.
 */
const DUST_VS = /* glsl */ `
uniform float uPR;
uniform float uReveal;
uniform float uFocus;
uniform float uRank;
uniform float uDepthRef;
attribute float aSize;
attribute float aPhase;
varying float vA;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize * uPR;
  float far = clamp((-mv.z / uDepthRef - 0.87) / 0.45, 0.0, 1.0);
  float inFocus = uFocus < 0.0 ? 1.0 : (abs(uRank - uFocus) < 0.5 ? 1.0 : 0.2);
  vA = clamp(uReveal * 1.4 - 0.4, 0.0, 1.0) * inFocus * mix(1.0, 0.45, far) * (0.5 + 0.5 * fract(aPhase * 7.13));
}
`;

const DUST_FS = /* glsl */ `
uniform vec3 uColor;
varying float vA;
void main() {
  float d = length(gl_PointCoord - vec2(0.5)) * 2.0;
  if (d > 1.0) discard;
  gl_FragColor = vec4((uColor * 0.85 + vec3(0.15)) * exp(-d * d * 4.0) * vA * 0.7, 1.0);
}
`;

/*
 * The open view's sky (the concept's deep field): a nebula drawn once into a texture from 3D noise on the sphere of
 * directions (so it has no seam), mapped inside a far dome; a dense field of faint stars and a few bright ones with a
 * glow and glints. It turns with the view, which is what makes the map read in depth. Decoration only.
 */
const NEB_VS = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const NEB_FS = /* glsl */ `
varying vec2 vUv;
float h3(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float n3(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h3(i), h3(i + vec3(1.0, 0.0, 0.0)), f.x), mix(h3(i + vec3(0.0, 1.0, 0.0)), h3(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(h3(i + vec3(0.0, 0.0, 1.0)), h3(i + vec3(1.0, 0.0, 1.0)), f.x), mix(h3(i + vec3(0.0, 1.0, 1.0)), h3(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
float fbm(vec3 p) {
  float a = 0.5;
  float s = 0.0;
  for (int o = 0; o < 6; o++) {
    s += a * n3(p);
    p = p * 2.03 + vec3(1.7, 9.2, 3.1);
    a *= 0.5;
  }
  return s;
}
void main() {
  float ph = vUv.x * 6.2831853;
  float th = (1.0 - vUv.y) * 3.1415926;
  vec3 d = vec3(-cos(ph) * sin(th), cos(th), sin(ph) * sin(th));
  // linear light, added over the stage: broad deep-blue cloud over most of the sky, brighter cores, violet wisps and a
  // fine dust (measured on the concept's map: median about rgb 2, 14, 34; the brightest clouds about 18, 33, 78)
  float n = fbm(d * 1.7 + 4.0);
  float m = fbm(d * 4.3 + 11.0);
  float cloud = smoothstep(0.4, 0.8, n) * (0.35 + 1.1 * m);
  float core = smoothstep(0.55, 0.85, n) * smoothstep(0.45, 0.8, m);
  float wisp = smoothstep(0.56, 0.86, m) * smoothstep(0.38, 0.66, n);
  float dust = smoothstep(0.62, 0.92, fbm(d * 11.0 + 3.0));
  vec3 col = vec3(0.011, 0.026, 0.115) * cloud + vec3(0.034, 0.05, 0.13) * core + vec3(0.03, 0.01, 0.062) * wisp + vec3(0.004, 0.006, 0.014) * dust;
  gl_FragColor = vec4(col, 1.0);
}
`;

/** The sky's dome: the nebula, gathered behind the map's centre, and a fine starfield of about a hundred specks per 100 px square. */
const DOME_VS = /* glsl */ `
varying vec2 vUv;
varying vec3 vDir;
void main() {
  vUv = uv;
  vDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const DOME_FS = /* glsl */ `
uniform sampler2D uNeb;
varying vec2 vUv;
varying vec3 vDir;
float h2(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
void main() {
  // behind the hub (the camera looks along -z): the nebula is brightest there and thins toward the sides
  float behind = max(0.0, dot(vDir, normalize(vec3(0.0, -0.12, -1.0))));
  vec3 neb = texture2D(uNeb, vUv).rgb * (0.35 + 1.15 * pow(behind, 3.0));
  // fine stars: one possible speck per cell of a 6144 x 3072 grid over the sky (about a pixel each at this view)
  vec2 g = vUv * vec2(6144.0, 3072.0);
  vec2 cell = floor(g);
  float h = h2(cell);
  vec2 at = vec2(h2(cell + 7.3), h2(cell + 3.1)) * 0.6 + 0.2;
  float d = length(fract(g) - at);
  float star = step(0.986, h) * smoothstep(0.55, 0.0, d) * (0.18 + 0.6 * h2(cell + 1.7) * h2(cell + 9.2));
  gl_FragColor = vec4(neb + vec3(0.72, 0.82, 1.0) * star, 1.0);
}
`;

const SKY_VS = /* glsl */ `
uniform float uTime;
uniform float uPR;
uniform float uMotion;
attribute float aSize;
attribute float aPhase;
attribute vec3 aColor;
varying float vA;
varying vec3 vC;
varying float vBig;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  vBig = step(2.0, aSize);
  gl_PointSize = aSize * uPR * mix(1.8, 6.0, vBig);
  vA = 1.0 - uMotion * 0.3 * (0.5 + 0.5 * sin(uTime * (0.3 + fract(aPhase * 3.1) * 0.7) + aPhase));
  vC = aColor;
}
`;

const SKY_FS = /* glsl */ `
varying float vA;
varying vec3 vC;
varying float vBig;
void main() {
  vec2 c = gl_PointCoord - vec2(0.5);
  float d = length(c) * 2.0;
  if (d > 1.0) discard;
  float core = exp(-d * d * mix(10.0, 70.0, vBig));
  vec2 q = abs(c) * 2.0;
  float extra = vBig * (exp(-d * d * 7.0) * 0.28 + (exp(-q.x * 34.0) * exp(-q.y * 3.0) + exp(-q.y * 34.0) * exp(-q.x * 3.0)) * 0.45);
  gl_FragColor = vec4(vC * (core + extra) * vA, 1.0);
}
`;

/*
 * The open view's hub (the concept's "src"): a gold outer ring with its glow (gold is for marks), an ice-blue inner ring
 * round a blue fill, and a white four-point star at the centre. One point sprite; it breathes slowly unless motion is reduced.
 */
const HUB_VS = /* glsl */ `
uniform float uPR;
uniform float uPx;
void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = uPx * uPR;
}
`;

/** The hub's solid middle, drawn over the lines and nodes beneath it (normal blending), under its glow. */
const HUB_BASE_FS = /* glsl */ `
uniform float uReveal;
void main() {
  float d = length(gl_PointCoord - vec2(0.5)) * 2.0;
  float a = smoothstep(0.66, 0.6, d) * clamp(uReveal * 1.6 - 0.6, 0.0, 1.0);
  if (a < 0.01) discard;
  gl_FragColor = vec4(0.004, 0.016, 0.055, a);
}
`;

const HUB_FS = /* glsl */ `
uniform float uTime;
uniform float uReveal;
uniform float uMotion;
void main() {
  vec2 c = gl_PointCoord - vec2(0.5);
  float d = length(c) * 2.0;
  if (d > 1.0) discard;
  float r = 0.5 * (1.0 + 0.015 * sin(uTime * 1.5) * uMotion);
  float core = exp(-d * d * 700.0) * 1.3 + exp(-d * d * 90.0) * 0.45;
  float disc = smoothstep(0.235, 0.205, d);
  float cyan = exp(-pow((d - 0.262) / 0.016, 2.0));
  float violet = smoothstep(0.27, 0.31, d) * smoothstep(0.45, 0.39, d);
  float gold = exp(-pow((d - r) / 0.024, 2.0));
  float halo = exp(-pow((d - r) / 0.17, 2.0)) * 0.42 + exp(-d * d * 3.2) * 0.1;
  vec2 q = abs(c) * 2.0;
  float rays = (exp(-q.x * 60.0) * exp(-q.y * 3.2) + exp(-q.y * 60.0) * exp(-q.x * 3.2)) * (1.0 - smoothstep(0.55, 0.95, d)) * 0.5;
  vec3 col = vec3(1.0, 0.97, 0.9) * core + vec3(0.3, 0.51, 0.98) * disc * 0.8 + vec3(0.46, 0.83, 1.0) * cyan * 1.25 + vec3(0.39, 0.33, 0.82) * violet * 0.5 + vec3(1.0, 0.82, 0.45) * gold * 1.4 + vec3(0.95, 0.6, 0.28) * halo * 1.25 + vec3(1.0, 0.92, 0.8) * rays;
  gl_FragColor = vec4(col * clamp(uReveal * 1.6 - 0.6, 0.0, 1.0), 1.0);
}
`;

/** "client/src/command · GraphCore" → "command": the folder a path-derived community is named after. */
/*
 * Live Activity marks. One point per marked node, drawn as a ring whose style says what was observed:
 * Colours follow the 2026-10-07 concept's legend; the shapes differ too, so colour is never the only signal:
 *   0 read: a thin violet ring                   1 edit proposed: an amber dashed ring (turning only with motion)
 *   2 edit applied: a green double ring          3 failed: a red ring broken in two places
 *   4 changed (unattributed): a faint dotted slate ring
 *   5 searched: a sky-blue ring of eight dashes
 * The selected agent's marks get an outer halo; another agent's, while one is selected, are drawn faint. Marks fade
 * over the trail's window. A new mark pulses once, never with reduced motion. Group aggregates use a larger, thinner ring.
 */
const ACT_VS = /* glsl */ `
uniform float uTime;
uniform float uPR;
uniform float uPx;
attribute float aTone;
attribute float aT0;
attribute float aSel;
attribute float aFresh;
attribute float aScale;
varying float vTone;
varying float vAge;
varying float vSel;
varying float vFresh;
varying float vScale;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  vTone = aTone;
  vAge = max(0.0, uTime - aT0);
  vSel = aSel;
  vFresh = aFresh < 0.0 ? -1.0 : uTime - aFresh;
  vScale = aScale;
  gl_PointSize = uPx * uPR * aScale * (aSel > 0.5 ? 1.16 : 1.0);
}
`;

const ACT_FS = /* glsl */ `
uniform float uTime;
uniform float uWindow;
uniform float uMotion;
uniform float uOpacity;
varying float vTone;
varying float vAge;
varying float vSel;
varying float vFresh;
varying float vScale;
float ring(float d, float r, float w) { return smoothstep(w, 0.0, abs(d - r)); }
void main() {
  vec2 c = gl_PointCoord - vec2(0.5);
  float d = length(c) * 2.0;
  if (d > 1.0) discard;
  float k = 1.0 / max(vScale, 1.0);
  float ang = atan(c.y, c.x) / 6.28318 + 0.5;
  vec3 col;
  float a;
  if (vTone < 0.5) {
    col = vec3(0.70, 0.60, 1.0);
    a = ring(d, 0.62, 0.075 * k) * 0.85;
  } else if (vTone < 1.5) {
    col = vec3(1.0, 0.74, 0.32);
    a = ring(d, 0.66, 0.085 * k) * step(0.45, fract(ang * 10.0 + uTime * 0.22 * uMotion));
  } else if (vTone < 2.5) {
    col = vec3(0.33, 0.90, 0.55);
    a = max(ring(d, 0.6, 0.08 * k), ring(d, 0.8, 0.045 * k) * 0.6);
  } else if (vTone < 3.5) {
    col = vec3(1.0, 0.33, 0.43);
    a = ring(d, 0.64, 0.085 * k) * step(0.09, abs(fract(ang * 2.0) - 0.5));
  } else if (vTone < 4.5) {
    col = vec3(0.56, 0.64, 0.75);
    a = ring(d, 0.5, 0.06 * k) * step(0.55, fract(ang * 16.0)) * 0.6;
  } else {
    col = vec3(0.30, 0.76, 1.0);
    a = ring(d, 0.62, 0.075 * k) * step(0.3, fract(ang * 8.0)) * 0.9;
  }
  a *= mix(1.0, 0.32, clamp(vAge / max(uWindow, 1.0), 0.0, 1.0));
  if (vSel < -0.5) a *= 0.28;
  float halo = vSel > 0.5 ? ring(d, 0.93, 0.05 * k) * 0.95 : 0.0;
  if (vFresh >= 0.0 && uMotion > 0.5) {
    float p = vFresh / 1.6;
    if (p < 1.0) a = max(a, ring(d, mix(0.3, 0.98, p), 0.07) * (1.0 - p));
  }
  vec3 outc = mix(col, vec3(0.93, 0.96, 1.0), halo / max(a + halo, 0.001));
  float alpha = max(a, halo) * uOpacity;
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(outc, alpha);
}
`;

// ---------------------------------------------------------------- helpers

function circleGeometry(radius: number, segments = 256): THREE.BufferGeometry {
  const pos = new Float32Array((segments + 1) * 3);
  const t = new Float32Array(segments + 1);
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    pos[i * 3] = Math.cos(a) * radius;
    pos[i * 3 + 2] = Math.sin(a) * radius;
    t[i] = i / segments;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aT', new THREE.BufferAttribute(t, 1));
  return g;
}

function ringMaterial(time: { value: number }, color: number, base: number, headK: number, speed: number, offset: number): THREE.ShaderMaterial {
  const m = new THREE.ShaderMaterial({
    uniforms: { uTime: time, uSpeed: { value: speed }, uOffset: { value: offset }, uColor: { value: new THREE.Color(color) }, uBase: { value: base }, uHeadK: { value: headK }, uOpacity: { value: 1 } },
    vertexShader: RING_VS,
    fragmentShader: RING_FS,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    blending: THREE.AdditiveBlending,
  });
  m.userData = { speed, headK };
  return m;
}

function lineMaterial(color: number, alpha: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(color) }, uAlpha: { value: alpha } },
    vertexShader: LINE_VS,
    fragmentShader: LINE_FS,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    blending: THREE.AdditiveBlending,
  });
}

function glowTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.25, 'rgba(255,255,255,0.45)');
  grd.addColorStop(0.6, 'rgba(255,255,255,0.08)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * The frame's cool neutrals and what each becomes on a light theme (by the colour it was made with): the shell and its
 * beads faint, the dial a mid tone, the two orbits the accent, the hover's lines and the rings around marked nodes the
 * ink. Any other colour (the selection's gold, the owner’s choice for marks) keeps its own hue, made readable.
 */
const FRAME_ROLES: Record<string, 'ink' | 'accent' | 'muted' | 'line'> = {
  '7ab8ff': 'muted', a8d2ff: 'muted', '8fc6ff': 'line', '9fd6ff': 'accent', bfaeff: 'accent', cfe6ff: 'ink', dff0ff: 'ink', edf3fc: 'ink',
};

const easeInOut = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

interface EngineOptions {
  reduced: boolean;
  variant: 'core' | 'map';
  openHint: string;
  nodeLabelLimit: number;
}

interface Callbacks {
  onSelect: (id: string | undefined) => void;
  onOpen: (id: string) => void;
  onReset: () => void;
  onInteract: () => void;
  onFailure: (reason: string) => void;
}

interface Label {
  el: HTMLDivElement;
  p: THREE.Vector3;
  kind: 'community' | 'node';
  key: number;
  line?: SVGLineElement;
  dot?: SVGCircleElement;
  w?: number;
  h?: number;
  /** Communities: size rank, and the text for each frame (the full label around the ring, its folder inside a bubble). */
  rank?: number;
  span?: HTMLSpanElement;
  full?: string;
  short?: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// ---------------------------------------------------------------- engine

class CoreEngine {
  private readonly host: HTMLElement;
  private readonly cb: Callbacks;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly composer: EffectComposer;
  private readonly bloom: UnrealBloomPass;
  private readonly output: OutputPass;
  /** Frames and visibility from the host's own window: a panel window's while the Graph is in one (host-frames.ts). */
  private readonly frames: HostFrames;
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private readonly tmp = new THREE.Vector3();
  private readonly timer = new THREE.Timer();
  private readonly overlay: HTMLDivElement;
  private readonly tip: HTMLDivElement;
  private readonly ro: ResizeObserver;
  private readonly deco = new THREE.Group();
  private readonly graph = new THREE.Group();
  private readonly spinners: Array<{ obj: THREE.Object3D; spin: THREE.Vector3 }> = [];
  private glow?: THREE.Sprite;
  private readonly u = {
    uTime: { value: 0 },
    uReveal: { value: 0 },
    uArcReveal: { value: 0 },
    uMarkers: { value: 0 },
    uFocus: { value: -1 },
    uHover: { value: -1 },
    uSelected: { value: -1 },
    uSizeK: { value: 10 },
    /** The open view draws larger, crisper nodes (the concept's). */
    uSizeMul: { value: 1 },
    uCrisp: { value: 0 },
    uWhiten: { value: 0 },
    uDensity: { value: 1 },
    uTwinkle: { value: 1 },
    uPulse: { value: 1 },
    uPR: { value: 1 },
    uEdgeAlpha: { value: 0.12 },
    /** How much of an edge between two communities shows (the open frame keeps them faint, so clusters read). */
    uCross: { value: 0.45 },
    /** The open view fades its long lines (1), the orbit view does not (0). */
    uLenFade: { value: 0 },
    /** How far the camera is from the point it looks at: the open view's depth is measured from there. */
    uDepthRef: { value: 6 },
  };
  private ringMats: THREE.ShaderMaterial[] = [];
  private nodes?: THREE.Points;
  private markers?: THREE.Points;
  private selMarker?: THREE.Points;
  private nbr?: THREE.LineSegments;
  /** Live Activity: its marks, the ring for a trail row pointed at, labels for group aggregates. */
  private act?: THREE.Points;
  private actFocus?: THREE.Points;
  private actLayer?: ActivityLayer;
  private actFocusId?: string;
  private actTips = new Map<string, string>();
  private actLabels: Array<{ el: HTMLDivElement; p: THREE.Vector3 }> = [];
  private readonly actMotion = { value: 1 };
  private indexById = new Map<string, number>();
  /** The CSS zoom the host was last measured at. */
  private zoom = 1;
  private layoutAspect = 1;
  private hubMarker?: THREE.Points;
  private calloutEl: HTMLElement | null = null;
  private calloutIndex = -1;
  private calloutAvoid: ReadonlyArray<{ readonly current: HTMLElement | null }> = [];
  private calloutBoxes: StageBox[] = [];
  /** The rings, their names and the hub, which the pinned card keeps clear of where it can. */
  private calloutSoft: StageBox[] = [];
  /** The open view's rings: each large community's radius (for the pinned card to keep clear of). */
  private ringRadii = new Map<number, number>();
  private calloutSize: [number, number] = [0, 0];
  private calloutMeasured = -1;
  /** The open view's framing clear of the map's title, legend and toolbar (frameAround), and what it was worked out for. */
  private frameFit: StageFrame = { s: 1, dx: 0, dy: 0 };
  private frameAvoid: ReadonlyArray<{ readonly current: HTMLElement | null }> = [];
  private frameSig = '';
  private frameMeasured = -1;
  private layout?: Layout3D;
  private data?: CloudData;
  private labels: Label[] = [];
  private highlightIds = new Set<string>();
  private running = false;
  private disposed = false;
  private w = 0;
  private h = 0;
  private fitProp = 0;
  private fitPx = 300;
  private readonly variant: 'core' | 'map';
  private readonly openHint: string;
  private readonly nodeLabelLimit: number;
  private baseDistance = 6;
  private reduced: boolean;
  private autoRotate = true;
  private resumeTimer = 0;
  private dirty = true;
  private frame = 0;
  private hoverIndex = -1;
  private selectedIndex = -1;
  private focusRank = -1;
  private focusCid?: number;
  private revealT0 = 0;
  private interacted = false;
  private lastClickT = 0;
  private lastClickIndex = -1;
  private pointer = { inside: false, x: 0, y: 0, down: false, downX: 0, downY: 0, downT: 0, moved: false };
  private camAnim?: { fromPos: THREE.Vector3; fromTarget: THREE.Vector3; toPos: THREE.Vector3; toTarget: THREE.Vector3; t0: number; dur: number };
  private frameMode: 'open' | 'orbit' = 'orbit';
  /** The first build's frame (the shell, the dial, the orbits and the core glow), hidden in the open frame. */
  private readonly framing: THREE.Object3D[] = [];
  /** The open view's nebula (hidden in the orbit view, which keeps the first build's stage). */
  private readonly nebula: THREE.Object3D[] = [];
  private bubbles?: THREE.Group;
  private arcs?: THREE.LineSegments;
  private labelFrame?: 'open' | 'orbit';
  private edgeAlphaBase = 0.12;
  /** How much the open view fades its long lines: fully on a large map's budgeted web, a little when every edge shows. */
  private lenFadeOpen = 1;
  /** The open view's bright nodes (ring members and field points), which set its sizes and brightness. */
  private litCount = 0;
  /**
   * The open view's stage, as a scene background. The render pass clears with a value three.js last converted for the
   * screen, which the output pass then converts again, so a clear colour shows much lighter than set (the first build's
   * teal haze, kept for the orbit view). A scene background is converted once: the concept's near-black navy.
   */
  private readonly stage = new THREE.Color(0x01081a);
  /** The theme's palette (setPalette): on a light theme, its stage and tones replace the space above. */
  private palette?: GraphPalette;
  private light = false;
  private palVersion = 0;
  private readonly lightStage = new THREE.Color();
  private readonly stageSrgb = { r: 0, g: 0, b: 0 };
  private readonly roleColor = { ink: new THREE.Color(), accent: new THREE.Color(), muted: new THREE.Color(), line: new THREE.Color() };
  private skyTarget?: THREE.WebGLRenderTarget;
  private compassEl: HTMLElement | null = null;
  private lastAz = Number.NaN;

  constructor(host: HTMLElement, cb: Callbacks, opts: EngineOptions) {
    this.host = host;
    this.cb = cb;
    this.reduced = opts.reduced;
    this.variant = opts.variant;
    this.openHint = opts.openHint;
    this.nodeLabelLimit = opts.nodeLabelLimit;
    const reduced = opts.reduced;
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: true, stencil: false, powerPreference: 'high-performance', preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL 2 is not available in this browser');
    this.renderer = new THREE.WebGLRenderer({ canvas, context: gl });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setClearColor(0x03060b, 1);
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    canvas.className = 'core-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    host.appendChild(canvas);

    this.camera = new THREE.PerspectiveCamera(FOV, 1, 0.05, 90);
    this.camera.position.copy(HOME_DIR).multiplyScalar(6);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = !reduced;
    this.controls.dampingFactor = 0.07;
    this.controls.enablePan = false;
    this.controls.rotateSpeed = 0.55;
    this.controls.zoomSpeed = 0.65;
    this.controls.minPolarAngle = 0.18;
    this.controls.maxPolarAngle = Math.PI - 0.18;
    this.controls.autoRotateSpeed = 0.32;
    this.controls.addEventListener('start', this.onControlStart);
    this.controls.addEventListener('end', this.onControlEnd);
    this.controls.addEventListener('change', this.onControlChange);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.72, 0.5, 0.1);
    this.composer.addPass(this.bloom);
    this.output = new OutputPass();
    this.composer.addPass(this.output);

    this.scene.add(this.deco, this.graph);
    this.buildDecor();

    this.overlay = document.createElement('div');
    this.overlay.className = 'core-overlay';
    this.overlay.setAttribute('aria-hidden', 'true');
    host.appendChild(this.overlay);
    this.tip = document.createElement('div');
    this.tip.className = 'core-tip';
    this.tip.hidden = true;
    host.appendChild(this.tip);

    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerleave', this.onPointerLeave);
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('dblclick', this.onDblClick);
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    host.addEventListener('keydown', this.onKeyDown);
    this.frames = new HostFrames(host, this.onVisibility);
    // a resize also comes when Dockview moves the panel into or out of a panel window: the frames follow it there
    this.ro = new ResizeObserver(() => {
      this.frames.bind();
      this.resize();
    });
    this.ro.observe(host);
    this.resize();
    this.applyMotion();
    this.start();
  }

  // ------------------------------------------------------------ decor

  private buildDecor() {
    // starfield: scene-level, so orbiting the camera gives parallax depth
    const N = 3200;
    const sp = new Float32Array(N * 3);
    const ss = new Float32Array(N);
    const sph = new Float32Array(N);
    const r = rng(4242);
    for (let i = 0; i < N; i++) {
      const x = r() * 2 - 1;
      const y = r() * 2 - 1;
      const z = r() * 2 - 1;
      const l = Math.hypot(x, y, z) || 1;
      const rad = 11 + r() * 18;
      sp[i * 3] = (x / l) * rad;
      sp[i * 3 + 1] = (y / l) * rad;
      sp[i * 3 + 2] = (z / l) * rad;
      ss[i] = 0.5 + r() * r() * 2.2;
      sph[i] = r() * Math.PI * 2;
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
    sg.setAttribute('aSize', new THREE.BufferAttribute(ss, 1));
    sg.setAttribute('aPhase', new THREE.BufferAttribute(sph, 1));
    const stars = new THREE.Points(
      sg,
      new THREE.ShaderMaterial({ uniforms: { uTime: this.u.uTime, uPR: this.u.uPR }, vertexShader: STAR_VS, fragmentShader: STAR_FS, transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending }),
    );
    this.scene.add(stars);

    // the open view's sky: the nebula, a dense field of faint stars and a few bright ones (shown in the open view only)
    if (this.variant !== 'map') {
      const sky = this.buildSky();
      this.nebula.push(sky);
      this.scene.add(sky);
    }


    // geodesic shell: faint wireframe plus vertex beads, slowly counter-rotating
    const ico = new THREE.IcosahedronGeometry(1.34, 1);
    const wire = new THREE.WireframeGeometry(ico);
    const shell = new THREE.Group();
    shell.add(new THREE.LineSegments(wire, lineMaterial(0x7ab8ff, this.variant === 'map' ? 0.05 : 0.085)));
    const seen = new Set<string>();
    const beads: number[] = [];
    const ip = ico.getAttribute('position');
    for (let i = 0; i < ip.count; i++) {
      const k = `${ip.getX(i).toFixed(3)}:${ip.getY(i).toFixed(3)}:${ip.getZ(i).toFixed(3)}`;
      if (seen.has(k)) continue;
      seen.add(k);
      beads.push(ip.getX(i), ip.getY(i), ip.getZ(i));
    }
    ico.dispose();
    const bg = new THREE.BufferGeometry();
    bg.setAttribute('position', new THREE.Float32BufferAttribute(beads, 3));
    bg.setAttribute('aPhase', new THREE.Float32BufferAttribute(beads.map((_, i) => i * 0.37).filter((_, i) => i % 3 === 0), 1));
    const beadMat = new THREE.ShaderMaterial({
      uniforms: { uTime: this.u.uTime, uPR: this.u.uPR, uPx: { value: 4.5 }, uOpacity: { value: 0.55 }, uColor: { value: new THREE.Color(0xa8d2ff) }, uDashes: { value: 0 } },
      vertexShader: MARK_VS,
      fragmentShader: MARK_FS,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
    });
    shell.add(new THREE.Points(bg, beadMat));
    this.deco.add(shell);
    this.framing.push(shell);
    this.spinners.push({ obj: shell, spin: new THREE.Vector3(0, -0.02, 0) });
    if (this.variant === 'map') return;

    // equatorial dial: a hairline ring with fine ticks
    const dial = new THREE.Group();
    const dialRing = new THREE.Line(circleGeometry(1.6, 320), ringMaterial(this.u.uTime, 0x8fc6ff, 0.16, 0, 0, 0));
    this.ringMats.push(dialRing.material as THREE.ShaderMaterial);
    dial.add(dialRing);
    const ticks: number[] = [];
    for (let i = 0; i < 180; i++) {
      const a = (i / 180) * Math.PI * 2;
      const major = i % 15 === 0;
      const r0 = 1.6 - (major ? 0.075 : i % 5 === 0 ? 0.04 : 0.02);
      ticks.push(Math.cos(a) * r0, 0, Math.sin(a) * r0, Math.cos(a) * 1.6, 0, Math.sin(a) * 1.6);
    }
    const tg = new THREE.BufferGeometry();
    tg.setAttribute('position', new THREE.Float32BufferAttribute(ticks, 3));
    dial.add(new THREE.LineSegments(tg, lineMaterial(0x8fc6ff, 0.22)));
    this.deco.add(dial);
    this.framing.push(dial);
    this.spinners.push({ obj: dial, spin: new THREE.Vector3(0, 0.011, 0) });

    // two inclined orbits, each carrying a comet
    const orbits: Array<{ r: number; rx: number; rz: number; speed: number; offset: number; color: number }> = [
      { r: 1.46, rx: 1.08, rz: 0.32, speed: 0.045, offset: 0.1, color: 0x9fd6ff },
      { r: 1.53, rx: -0.78, rz: -0.52, speed: -0.032, offset: 0.6, color: 0xbfaeff },
    ];
    for (const o of orbits) {
      const g = new THREE.Group();
      const mat = ringMaterial(this.u.uTime, o.color, 0.05, 0.95, o.speed, o.offset);
      this.ringMats.push(mat);
      g.add(new THREE.Line(circleGeometry(o.r, 360), mat));
      g.rotation.set(o.rx, 0, o.rz);
      const holder = new THREE.Group();
      holder.add(g);
      this.deco.add(holder);
      this.framing.push(holder);
      this.spinners.push({ obj: holder, spin: new THREE.Vector3(0, o.speed > 0 ? 0.006 : -0.005, 0) });
    }

    // soft core glow, breathing
    const tex = glowTexture();
    this.glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, color: 0x4f8fff, transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending, opacity: 0.15 }));
    this.glow.scale.set(1.9, 1.9, 1);
    this.deco.add(this.glow);
    this.framing.push(this.glow);
  }

  /** The open view's sky (see NEB_FS and SKY_FS): its nebula is rendered once into a texture, here, on the GPU. */
  private buildSky(): THREE.Group {
    const g = new THREE.Group();
    // half-float: the nebula is a few hundredths of linear light, which an 8-bit target would round away
    const rt = new THREE.WebGLRenderTarget(1024, 512, { depthBuffer: false, type: THREE.HalfFloatType });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({ vertexShader: NEB_VS, fragmentShader: NEB_FS, depthTest: false, depthWrite: false }));
    const once = new THREE.Scene();
    once.add(quad);
    const prev = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(rt);
    this.renderer.render(once, new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1));
    this.renderer.setRenderTarget(prev);
    quad.geometry.dispose();
    (quad.material as THREE.Material).dispose();
    this.skyTarget = rt;
    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(40, 64, 32),
      new THREE.ShaderMaterial({ uniforms: { uNeb: { value: rt.texture } }, vertexShader: DOME_VS, fragmentShader: DOME_FS, side: THREE.BackSide, transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending }),
    );
    dome.renderOrder = -3;
    g.add(dome);
    // stars on a sphere well inside the dome: many faint, cool white; a few bright, warm or cool
    const r = rng(9091);
    const N = 12000;
    const B = 90;
    const pos = new Float32Array((N + B) * 3);
    const size = new Float32Array(N + B);
    const phase = new Float32Array(N + B);
    const col = new Float32Array((N + B) * 3);
    for (let i = 0; i < N + B; i++) {
      const y = r() * 2 - 1;
      const a = r() * Math.PI * 2;
      const s = Math.sqrt(1 - y * y);
      const rad = 22 + r() * 12;
      pos[i * 3] = Math.cos(a) * s * rad;
      pos[i * 3 + 1] = y * rad;
      pos[i * 3 + 2] = Math.sin(a) * s * rad;
      phase[i] = r() * Math.PI * 2;
      const big = i >= N;
      size[i] = big ? 2.2 + r() * 1.6 : 0.45 + r() * r() * 1.2;
      const warm = big ? r() < 0.45 : r() < 0.08;
      const lum = big ? 1 : 0.35 + r() * 0.65;
      col[i * 3] = (warm ? 1 : 0.72) * lum;
      col[i * 3 + 1] = (warm ? 0.82 : 0.84) * lum;
      col[i * 3 + 2] = (warm ? 0.62 : 1) * lum;
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    sg.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    sg.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
    sg.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    const stars = new THREE.Points(
      sg,
      new THREE.ShaderMaterial({ uniforms: { uTime: this.u.uTime, uPR: this.u.uPR, uMotion: this.actMotion }, vertexShader: SKY_VS, fragmentShader: SKY_FS, transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending }),
    );
    stars.renderOrder = -2;
    g.add(stars);
    return g;
  }

  /** The first build's frame, or the concept's open stage with community bubbles. Nothing about the graph changes. */
  /** A wider or narrower stage re-lays the open view out (rarely: a window resize), keeping what was selected. */
  setLayoutAspect(a: number | undefined) {
    const next = Math.max(1, Math.min(2.6, a ?? 1));
    if (Math.abs(next - this.layoutAspect) < 0.15) return;
    this.layoutAspect = next;
    if (this.frameMode === 'open' && this.data && this.variant !== 'map') this.rebuildKeeping();
  }

  private rebuildKeeping() {
    const data = this.data;
    if (!data) return;
    const sel = this.selectedIndex >= 0 ? data.nodes[this.selectedIndex]?.[0] : undefined;
    const cid = this.focusCid;
    this.setData(data);
    if (sel) this.selectById(sel);
    else if (cid !== undefined) this.focusCommunity(cid);
  }

  setFrame(frame: 'open' | 'orbit') {
    if (frame === this.frameMode) return;
    this.frameMode = frame;
    const data = this.data;
    if (data && this.variant !== 'map') {
      // a different layout: the graph is rebuilt once, for this explicit choice, and keeps what was selected
      const sel = this.selectedIndex >= 0 ? data.nodes[this.selectedIndex]?.[0] : undefined;
      const cid = this.focusCid;
      this.setData(data);
      if (sel) this.selectById(sel);
      else if (cid !== undefined) this.focusCommunity(cid);
    } else this.applyFrame();
  }

  private applyFrame() {
    const open = this.frameMode === 'open' && this.variant !== 'map';
    for (const o of this.framing) o.visible = !open;
    for (const o of this.nebula) o.visible = open;
    if (this.bubbles) this.bubbles.visible = open;
    if (this.arcs) this.arcs.visible = !open;
    // the open view (the concept): larger crisp nodes, a sparse web of whitened lines, a tighter glow. The concept's
    // look is a few hundred nodes; a 5,000-node sample gets smaller, fainter points and less glow, or it fogs over
    const many = clamp(Math.sqrt(1200 / Math.max(1, this.litCount || this.layout?.n || 1)), 0.45, 1);
    this.u.uSizeMul.value = open ? 10.8 * many : 1;
    this.u.uCrisp.value = open ? 1 : 0;
    this.u.uWhiten.value = open ? 0.45 : 0;
    this.u.uEdgeAlpha.value = this.edgeAlphaBase * (open ? 1.7 : 1);
    this.u.uCross.value = open ? 0.75 : 0.45;
    this.u.uLenFade.value = open ? this.lenFadeOpen : 0;
    // a light theme's stage in either frame (as a background: converted for the screen once, so it shows as set)
    this.scene.background = this.light ? this.lightStage : open ? this.stage : null;
    // the open view draws its glows itself (round, as in the concept): the bloom pass blurs small points into squares; on
    // a light stage there is no glow to bloom, and the pass would wash the stage out
    this.bloom.enabled = !open && !this.light;
    this.bloom.strength = 0.72;
    this.bloom.radius = 0.5;
    this.bloom.threshold = 0.1;
    this.dirty = true;
  }

  // ------------------------------------------------------------ theme

  /**
   * The theme of the window the graph is in (Theme Studio, 2026-11-20; graphPalette.ts). Applied in place: no geometry is
   * made again, the loop is not restarted, the camera and the selection stay. A dark theme keeps the graph's own space;
   * a light one puts it on the theme's stage (see syncPalette).
   */
  setPalette(p: GraphPalette) {
    if (samePalette(this.palette, p)) return;
    this.palette = p;
    this.light = p.kind === 'light';
    this.palVersion++;
    this.lightStage.set(p.stage);
    for (const k of ['ink', 'accent', 'muted', 'line'] as const) this.roleColor[k].set(p[k]);
    this.lightStage.getRGB(this.stageSrgb, THREE.SRGBColorSpace);
    this.renderer.setClearColor(this.light ? this.lightStage : 0x03060b, 1);
    // the stage shows as the theme set it (the tone mapping would lift a light one)
    this.renderer.toneMapping = this.light ? THREE.NoToneMapping : THREE.NeutralToneMapping;
    this.applyFrame();
    this.syncPalette();
    this.dirty = true;
  }

  /**
   * Brings every material in the scene to the current palette, once per palette (each is marked with the version it was
   * given). On a light stage: the night sky, the stars and the hub's sun are hidden (additive light would vanish on it);
   * what glows additively with no alpha of its own (the nodes, the rings' dust) darkens the stage instead
   * (dst × (1 − src)), its colour chosen so it lands on the readable colour; lines, rings and marks with an alpha of their
   * own blend normally, in the theme's tones or their own colour made readable. Back on a dark theme, everything a light
   * one changed is put back as it was made. No shader changes, so nothing is compiled again.
   */
  private syncPalette() {
    const v = this.palVersion;
    this.scene.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!m || Array.isArray(m) || m.userData.pal === v) return;
      m.userData.pal = v;
      this.paintMaterial(o, m);
    });
  }

  private paintMaterial(o: THREE.Object3D, m: THREE.Material) {
    const light = this.light;
    const frag = (m as THREE.ShaderMaterial).fragmentShader;
    const base = (m.userData.base ??= { blending: m.blending }) as { blending: THREE.Blending; color?: THREE.Color };
    // the sky, its stars and the hub's sun are light added to a dark stage: on a light one they are put away
    if (frag === STAR_FS || frag === DOME_FS || frag === SKY_FS || frag === HUB_FS || frag === HUB_BASE_FS) {
      if (light) {
        if (o.visible) o.userData.palHidden = true;
        o.visible = false;
      } else if (o.userData.palHidden) {
        o.visible = true;
        delete o.userData.palHidden;
      }
      return;
    }
    if (m instanceof THREE.SpriteMaterial) {
      base.color ??= m.color.clone();
      m.color.copy(light ? this.roleColor.accent : base.color);
      m.blending = light ? THREE.NormalBlending : base.blending;
      return;
    }
    const sm = m as THREE.ShaderMaterial;
    const uColor = sm.uniforms?.uColor as { value: THREE.Color } | undefined;
    if (frag === NODE_FS || frag === DUST_FS) {
      if (light) {
        sm.blending = THREE.CustomBlending;
        sm.blendEquation = THREE.AddEquation;
        sm.blendSrc = THREE.ZeroFactor;
        sm.blendDst = THREE.OneMinusSrcColorFactor;
        sm.blendSrcAlpha = THREE.ZeroFactor;
        sm.blendDstAlpha = THREE.OneFactor;
      } else sm.blending = base.blending;
      if (frag === NODE_FS) this.paintColors(o, 'darken');
      else if (uColor) {
        base.color ??= uColor.value.clone();
        // a new colour object: the rings' dust may share one palette colour between materials
        uColor.value = light ? this.displayColor(base.color, 'darken') : base.color.clone();
      }
      return;
    }
    if (frag === LINE_FS || frag === RING_FS || frag === MARK_FS || frag === EDGE_FS || frag === COLOR_FS || frag === ACT_FS) {
      sm.blending = light ? THREE.NormalBlending : base.blending;
      if (frag === EDGE_FS || frag === COLOR_FS) this.paintColors(o, 'normal');
      else if (uColor) {
        base.color ??= uColor.value.clone();
        const role = FRAME_ROLES[base.color.getHexString()];
        uColor.value = !light ? base.color.clone() : role ? this.roleColor[role].clone() : this.displayColor(base.color, 'normal');
      }
    }
  }

  /** A colour as it shows on the light stage: readable there; for darken blending, the factor that lands on it. */
  private displayColor(c: THREE.Color, mode: 'darken' | 'normal'): THREE.Color {
    const srgb = { r: 0, g: 0, b: 0 };
    c.getRGB(srgb, THREE.SRGBColorSpace);
    const s = this.stageSrgb;
    const [r, g, b] = readableOn([s.r, s.g, s.b], [srgb.r, srgb.g, srgb.b]);
    const out = new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
    if (mode === 'normal') return out;
    const [kr, kg, kb] = darkenFactor([this.lightStage.r, this.lightStage.g, this.lightStage.b], [out.r, out.g, out.b]);
    return out.setRGB(kr, kg, kb);
  }

  /** The per-vertex colours of a geometry (nodes, edges, arcs) for the palette, from the copy kept of the ones it was made with. */
  private paintColors(o: THREE.Object3D, mode: 'darken' | 'normal') {
    const geo = (o as THREE.Points).geometry as THREE.BufferGeometry | undefined;
    const attr = geo?.getAttribute('aColor') as THREE.BufferAttribute | undefined;
    if (!geo || !attr) return;
    const arr = attr.array as Float32Array;
    const made = geo.userData.madeColors as Float32Array | undefined;
    if (!this.light) {
      if (made) {
        arr.set(made);
        attr.needsUpdate = true;
        delete geo.userData.madeColors;
      }
      return;
    }
    const from = made ?? (geo.userData.madeColors = arr.slice());
    const seen = new Map<string, THREE.Color>();
    const tmp = new THREE.Color();
    for (let i = 0; i + 2 < from.length; i += 3) {
      const key = `${from[i]!.toFixed(4)},${from[i + 1]!.toFixed(4)},${from[i + 2]!.toFixed(4)}`;
      let c = seen.get(key);
      if (!c) {
        c = this.displayColor(tmp.setRGB(Math.min(1, from[i]!), Math.min(1, from[i + 1]!), Math.min(1, from[i + 2]!)), mode);
        seen.set(key, c);
      }
      arr[i] = c.r;
      arr[i + 1] = c.g;
      arr[i + 2] = c.b;
    }
    attr.needsUpdate = true;
  }

  /** The open view's centre (the concept's "src" hub): the sample's best-connected node, drawn as the concept's sun. */
  private buildHub() {
    const L = this.layout;
    if (!L || L.hub === undefined || this.frameMode !== 'open' || this.variant === 'map') return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(Array.from(this.nodePos(L.hub).toArray()), 3));
    const px = { value: 118 };
    const base = new THREE.Points(
      g,
      new THREE.ShaderMaterial({ uniforms: { uPR: this.u.uPR, uPx: px, uReveal: this.u.uReveal }, vertexShader: HUB_VS, fragmentShader: HUB_BASE_FS, transparent: true, depthWrite: false, depthTest: false }),
    );
    // over the nodes (4) and lines, under the marks (5 and up)
    base.renderOrder = 4.5;
    this.graph.add(base);
    this.hubMarker = new THREE.Points(
      g,
      new THREE.ShaderMaterial({
        uniforms: { uTime: this.u.uTime, uPR: this.u.uPR, uPx: px, uReveal: this.u.uReveal, uMotion: this.actMotion },
        vertexShader: HUB_VS,
        fragmentShader: HUB_FS,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    this.hubMarker.renderOrder = 4.6;
    this.graph.add(this.hubMarker);
  }

  /** One sparkling band per large community, on its ring (through its beads), in the ring's plane; its centre stays dark. */
  private buildBubbles() {
    const L = this.layout;
    const data = this.data;
    if (!L || !data || this.variant === 'map' || this.frameMode !== 'open') return;
    const top = Array.from(L.rankOf.entries())
      .sort((a, b) => a[1] - b[1])
      .slice(0, 8);
    const radii = shellRadii(L, data);
    this.ringRadii = radii;
    const group = new THREE.Group();
    const palette = CLOUD_COLORS.map((c) => new THREE.Color(c));
    for (const [cid, rank] of top) {
      const c = L.centroids.get(cid);
      const r = radii.get(cid) ?? 0;
      if (!c || r < 0.03) continue;
      const basis = L.ringBasis?.get(cid) ?? { u: [1, 0, 0] as [number, number, number], v: [0, 1, 0] as [number, number, number] };
      const N = 220;
      const p = new Float32Array(N * 3);
      const sz = new Float32Array(N);
      const ph = new Float32Array(N);
      const rnd = rng(cid * 977 + 13);
      for (let k = 0; k < N; k++) {
        const a = (k / N) * Math.PI * 2 + rnd() * 0.02;
        const rr = r * (0.97 + (rnd() - 0.5) * 0.12);
        const ca = Math.cos(a) * rr;
        const sa = Math.sin(a) * rr;
        p[k * 3] = c[0] + ca * basis.u[0] + sa * basis.v[0];
        p[k * 3 + 1] = c[1] + ca * basis.u[1] + sa * basis.v[1];
        p[k * 3 + 2] = c[2] + ca * basis.u[2] + sa * basis.v[2];
        sz[k] = rnd() < 0.12 ? 2.6 : 1.2 + rnd() * 0.9;
        ph[k] = rnd() * 10;
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(p, 3));
      g.setAttribute('aSize', new THREE.BufferAttribute(sz, 1));
      g.setAttribute('aPhase', new THREE.BufferAttribute(ph, 1));
      const dust = new THREE.Points(
        g,
        new THREE.ShaderMaterial({
          uniforms: { uColor: { value: palette[L.colorOf.get(cid) ?? 0]! }, uPR: this.u.uPR, uReveal: this.u.uReveal, uFocus: this.u.uFocus, uRank: { value: rank }, uDepthRef: this.u.uDepthRef },
          vertexShader: DUST_VS,
          fragmentShader: DUST_FS,
          transparent: true,
          depthWrite: false,
          depthTest: false,
          blending: THREE.AdditiveBlending,
        }),
      );
      dust.renderOrder = 1;
      group.add(dust);
    }
    // fine dust through the map's own volume (the concept's specks between the clusters); it turns with the map, so it
    // shows the depth too. Decoration only: no node, no edge.
    {
      const r = rng(7777 + (this.data?.nodes.length ?? 0));
      const ax = Math.max(1, this.layoutAspect);
      const N = 4200;
      const p = new Float32Array(N * 3);
      const sz = new Float32Array(N);
      const ph = new Float32Array(N);
      const cl = new Float32Array(N * 3);
      for (let k = 0; k < N; k++) {
        p[k * 3] = (r() * 2 - 1) * 1.08;
        p[k * 3 + 1] = ((r() * 2 - 1) * 1.08) / ax;
        p[k * 3 + 2] = ((r() - 0.5) * 1.6) / ax;
        sz[k] = 0.35 + r() * r() * 1.1;
        ph[k] = r() * Math.PI * 2;
        const v = r() < 0.25;
        const lum = 0.4 + r() * 0.6;
        cl[k * 3] = (v ? 0.62 : 0.45) * lum;
        cl[k * 3 + 1] = (v ? 0.5 : 0.65) * lum;
        cl[k * 3 + 2] = lum;
      }
      const dg = new THREE.BufferGeometry();
      dg.setAttribute('position', new THREE.BufferAttribute(p, 3));
      dg.setAttribute('aSize', new THREE.BufferAttribute(sz, 1));
      dg.setAttribute('aPhase', new THREE.BufferAttribute(ph, 1));
      dg.setAttribute('aColor', new THREE.BufferAttribute(cl, 3));
      const dust = new THREE.Points(
        dg,
        new THREE.ShaderMaterial({ uniforms: { uTime: this.u.uTime, uPR: this.u.uPR, uMotion: this.actMotion }, vertexShader: SKY_VS, fragmentShader: SKY_FS, transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending }),
      );
      dust.renderOrder = 0;
      group.add(dust);
    }
    this.bubbles = group;
    this.graph.add(group);
  }

  /** The heading the camera looks from, for a compass (only when it changed). */
  setCompass(el: HTMLElement | null) {
    this.compassEl = el;
    this.lastAz = Number.NaN;
  }

  /** Zoom buttons: one step in or out, eased (the same step as the + and − keys). */
  zoomBy(dir: 1 | -1) {
    this.nudge(0, 0, dir > 0 ? 0.84 : 1.19);
  }

  private nudge(dTheta: number, dPhi: number, zoom: number) {
    this.onControlStart();
    const off = this.camera.position.clone().sub(this.controls.target);
    const s = new THREE.Spherical().setFromVector3(off);
    s.theta += dTheta;
    s.phi = clamp(s.phi + dPhi, 0.18, Math.PI - 0.18);
    s.radius = clamp(s.radius * zoom, this.controls.minDistance, this.controls.maxDistance);
    const to = new THREE.Vector3().setFromSpherical(s).add(this.controls.target);
    this.camAnim = { fromPos: this.camera.position.clone(), fromTarget: this.controls.target.clone(), toPos: to, toTarget: this.controls.target.clone(), t0: this.timer.getElapsed(), dur: this.reduced ? 0.0001 : 0.35 };
    this.onControlEnd();
  }

  // ------------------------------------------------------------ data

  setData(data: CloudData) {
    this.clearGraph();
    this.data = data;
    this.layout = undefined;
    this.hoverIndex = -1;
    this.selectedIndex = -1;
    this.focusRank = -1;
    this.focusCid = undefined;
    this.u.uHover.value = -1;
    this.u.uSelected.value = -1;
    this.u.uFocus.value = -1;
    this.tip.hidden = true;
    if (!data.nodes.length) {
      this.dirty = true;
      return;
    }
    // the open view (the concept) puts each community on its own sphere; the orbit view keeps the first build's layout
    const open = this.frameMode === 'open' && this.variant !== 'map';
    const L = open ? layoutShells(data, this.layoutAspect) : layout3D(data);
    this.layout = L;
    this.indexById = new Map(data.nodes.map((nd, i) => [nd[0], i]));
    const n = L.n;
    const palette = CLOUD_COLORS.map((c) => new THREE.Color(c));
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const c = palette[L.colorIdx[i]!]!;
      col[i * 3] = c.r;
      col[i * 3 + 1] = c.g;
      col[i * 3 + 2] = c.b;
    }
    // the open view's field points are pale blue-white with a hint of their group's colour: the rings carry the colour
    if (open && L.weight) {
      const pale = new THREE.Color(0xa8c8ff);
      for (let i = 0; i < n; i++) {
        const w = L.weight[i]!;
        if (w >= 0.95 || w < 0.5) continue;
        col[i * 3] = col[i * 3]! + (pale.r - col[i * 3]!) * 0.6;
        col[i * 3 + 1] = col[i * 3 + 1]! + (pale.g - col[i * 3 + 1]!) * 0.6;
        col[i * 3 + 2] = col[i * 3 + 2]! + (pale.b - col[i * 3 + 2]!) * 0.6;
      }
    }
    // the hub's spokes carry its gold, and its satellites are gold beads (they are its real neighbours)
    const gold = new THREE.Color(0xffc85a);
    for (const i of open ? (L.satellites ?? []) : []) {
      col[i * 3] = gold.r;
      col[i * 3 + 1] = gold.g;
      col[i * 3 + 2] = gold.b;
    }
    const idx = new Float32Array(n);
    for (let i = 0; i < n; i++) idx[i] = i;
    const ng = new THREE.BufferGeometry();
    ng.setAttribute('position', new THREE.BufferAttribute(L.pos, 3));
    ng.setAttribute('aOrigin', new THREE.BufferAttribute(L.origin, 3));
    ng.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    // small graphs get larger points: each node has to read on its own, not as part of a cloud
    const boost = clamp(Math.pow(400 / n, 0.33), 1, 2.8);
    const sizes = boost === 1 ? L.size : L.size.map((v) => v * boost);
    ng.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    ng.setAttribute('aWeight', new THREE.BufferAttribute(L.weight ?? new Float32Array(n).fill(1), 1));
    ng.setAttribute('aPhase', new THREE.BufferAttribute(L.phase, 1));
    ng.setAttribute('aComm', new THREE.BufferAttribute(L.rank, 1));
    ng.setAttribute('aIdx', new THREE.BufferAttribute(idx, 1));
    ng.computeBoundingSphere();
    const u = this.u;
    this.nodes = new THREE.Points(
      ng,
      new THREE.ShaderMaterial({
        uniforms: { uTime: u.uTime, uReveal: u.uReveal, uFocus: u.uFocus, uHover: u.uHover, uSelected: u.uSelected, uSizeK: u.uSizeK, uSizeMul: u.uSizeMul, uCrisp: u.uCrisp, uDensity: u.uDensity, uTwinkle: u.uTwinkle, uDepthRef: u.uDepthRef },
        vertexShader: NODE_VS,
        fragmentShader: NODE_FS,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    this.nodes.renderOrder = 4;
    // the open view's brightness follows its bright nodes (the faint dust is drawn tiny and dim on its own)
    this.litCount = open && L.weight ? L.weight.reduce((s, w) => s + (w >= 0.5 ? 1 : 0), 0) : n;
    u.uDensity.value = open ? clamp(1400 / this.litCount, 0.22, 1) : clamp(1500 / n, 0.3, 1);

    // real sampled edges
    // the open view draws a sparse web of real edges; hover still shows every neighbour
    const edges = open ? sparseEdges(data, L.pos, L.weight) : (data.edges ?? []).filter(([a, b]) => a < n && b < n);
    if (edges.length) {
      const E = edges.length;
      const ep = new Float32Array(E * 6);
      const eo = new Float32Array(E * 6);
      const ec = new Float32Array(E * 6);
      const eph = new Float32Array(E * 2);
      const ecm = new Float32Array(E * 2);
      const ecr = new Float32Array(E * 2);
      const ew = new Float32Array(E * 2);
      const el = new Float32Array(E * 2);
      const et = new Float32Array(E * 2);
      edges.forEach(([a, b], k) => {
        ew[k * 2] = ew[k * 2 + 1] = L.weight ? Math.min(L.weight[a]!, L.weight[b]!) : 1;
        el[k * 2] = el[k * 2 + 1] = a === L.hub || b === L.hub ? 0 : Math.hypot(L.pos[a * 3]! - L.pos[b * 3]!, L.pos[a * 3 + 1]! - L.pos[b * 3 + 1]!, L.pos[a * 3 + 2]! - L.pos[b * 3 + 2]!);
        et[k * 2] = 0;
        et[k * 2 + 1] = 1;
        for (let s = 0; s < 2; s++) {
          const i = s === 0 ? a : b;
          const spoke = open && (a === L.hub || b === L.hub);
          for (let d = 0; d < 3; d++) {
            ep[k * 6 + s * 3 + d] = L.pos[i * 3 + d]!;
            eo[k * 6 + s * 3 + d] = L.origin[i * 3 + d]!;
            // a spoke is gold at the hub, fading to the far node's colour
            ec[k * 6 + s * 3 + d] = spoke && i === L.hub ? [gold.r, gold.g, gold.b][d]! * 1.4 : col[i * 3 + d]!;
          }
          eph[k * 2 + s] = L.phase[i]!;
          ecm[k * 2 + s] = L.rank[i]!;
          ecr[k * 2 + s] = L.rank[a] === L.rank[b] ? 0 : 1;
        }
      });
      const eg = new THREE.BufferGeometry();
      eg.setAttribute('position', new THREE.BufferAttribute(ep, 3));
      eg.setAttribute('aOrigin', new THREE.BufferAttribute(eo, 3));
      eg.setAttribute('aColor', new THREE.BufferAttribute(ec, 3));
      eg.setAttribute('aPhase', new THREE.BufferAttribute(eph, 1));
      eg.setAttribute('aComm', new THREE.BufferAttribute(ecm, 1));
      eg.setAttribute('aCross', new THREE.BufferAttribute(ecr, 1));
      eg.setAttribute('aWeight', new THREE.BufferAttribute(ew, 1));
      eg.setAttribute('aLen', new THREE.BufferAttribute(el, 1));
      eg.setAttribute('aT', new THREE.BufferAttribute(et, 1));
      const lines = new THREE.LineSegments(
        eg,
        new THREE.ShaderMaterial({ uniforms: { uReveal: u.uReveal, uFocus: u.uFocus, uEdgeAlpha: u.uEdgeAlpha, uCross: u.uCross, uWhiten: u.uWhiten, uLenFade: u.uLenFade, uDepthRef: u.uDepthRef, uEnds: { value: open ? 1 : 0 } }, vertexShader: EDGE_VS, fragmentShader: EDGE_FS, transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending }),
      );
      lines.renderOrder = 2;
      this.graph.add(lines);
      this.edgeAlphaBase = open ? clamp(8 / Math.sqrt(E + 1), 0.16, 0.34) : clamp(7 / Math.sqrt(E + 1), 0.07, 0.24);
      // the open view's web is short already: its long lines (the hub's spokes) fade only a little
      this.lenFadeOpen = 0.3;
    }

    // inter-community arcs with travelling pulses (real cross-community edge counts)
    const ce = (data.communityEdges ?? []).filter((e) => L.centroids.has(e.a) && L.centroids.has(e.b)).slice(0, 72);
    if (ce.length) {
      const S = 36;
      const maxC = ce[0]!.count || 1;
      const ap: number[] = [];
      const at: number[] = [];
      const aa: number[] = [];
      const aw: number[] = [];
      const ac: number[] = [];
      const ca: number[] = [];
      const cbk: number[] = [];
      const r = rng(ce.length * 97 + n);
      const p0 = new THREE.Vector3();
      const p1 = new THREE.Vector3();
      const p2 = new THREE.Vector3();
      const q = new THREE.Vector3();
      for (const e of ce) {
        p0.fromArray(L.centroids.get(e.a)!);
        p2.fromArray(L.centroids.get(e.b)!);
        const mid = q.copy(p0).add(p2).multiplyScalar(0.5);
        const span = p0.distanceTo(p2);
        const lift = mid.length() > 0.05 ? mid.clone().normalize() : new THREE.Vector3(0, 1, 0);
        p1.copy(mid).addScaledVector(lift, 0.22 + span * 0.38);
        const arc = r();
        const wgt = Math.sqrt(e.count / maxC);
        const colA = palette[L.colorOf.get(e.a) ?? 0]!;
        const colB = palette[L.colorOf.get(e.b) ?? 0]!;
        const rankA = L.rankOf.get(e.a) ?? 0;
        const rankB = L.rankOf.get(e.b) ?? 0;
        const point = (t: number) => {
          const it = 1 - t;
          ap.push(it * it * p0.x + 2 * it * t * p1.x + t * t * p2.x, it * it * p0.y + 2 * it * t * p1.y + t * t * p2.y, it * it * p0.z + 2 * it * t * p1.z + t * t * p2.z);
          at.push(t);
          aa.push(arc);
          aw.push(wgt);
          ac.push(colA.r + (colB.r - colA.r) * t, colA.g + (colB.g - colA.g) * t, colA.b + (colB.b - colA.b) * t);
          ca.push(rankA);
          cbk.push(rankB);
        };
        for (let s = 0; s < S; s++) {
          point(s / S);
          point((s + 1) / S);
        }
      }
      const ag = new THREE.BufferGeometry();
      ag.setAttribute('position', new THREE.Float32BufferAttribute(ap, 3));
      ag.setAttribute('aT', new THREE.Float32BufferAttribute(at, 1));
      ag.setAttribute('aArc', new THREE.Float32BufferAttribute(aa, 1));
      ag.setAttribute('aWeight', new THREE.Float32BufferAttribute(aw, 1));
      ag.setAttribute('aColor', new THREE.Float32BufferAttribute(ac, 3));
      ag.setAttribute('aCommA', new THREE.Float32BufferAttribute(ca, 1));
      ag.setAttribute('aCommB', new THREE.Float32BufferAttribute(cbk, 1));
      const arcs = new THREE.LineSegments(
        ag,
        new THREE.ShaderMaterial({ uniforms: { uTime: u.uTime, uArcReveal: u.uArcReveal, uFocus: u.uFocus, uPulse: u.uPulse }, vertexShader: ARC_VS, fragmentShader: COLOR_FS, transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending }),
      );
      arcs.renderOrder = 3;
      this.arcs = arcs;
      this.graph.add(arcs);
    }

    this.graph.add(this.nodes);
    this.rebuildMarkers();
    this.buildLabels();
    this.buildBubbles();
    this.buildHub();
    this.applyFrame();
    this.rebuildActivity();
    this.rebuildActivityFocus();
    // framed clear of the map's own title, legend and toolbar before the camera settles in
    this.reframe(true);

    // reveal: clusters unfold from the core while the camera settles in
    this.revealT0 = this.timer.getElapsed();
    if (this.reduced) {
      u.uReveal.value = 1;
      u.uArcReveal.value = 1.06;
      u.uMarkers.value = 1;
      this.camAnim = undefined;
      this.controls.target.set(0, 0, 0);
      this.camera.position.copy(HOME_DIR).multiplyScalar(this.baseDistance);
    } else {
      u.uReveal.value = 0;
      u.uArcReveal.value = 0;
      u.uMarkers.value = 0;
      this.controls.target.set(0, 0, 0);
      this.camera.position.copy(HOME_DIR).multiplyScalar(this.baseDistance * 1.5);
      this.flyTo(new THREE.Vector3(), this.baseDistance, 2.6, HOME_DIR);
    }
    this.dirty = true;
  }

  private clearGraph() {
    for (const o of [...this.graph.children]) {
      this.graph.remove(o);
      disposeObject(o);
    }
    this.nodes = undefined;
    this.markers = undefined;
    this.selMarker = undefined;
    this.nbr = undefined;
    this.act = undefined;
    this.actFocus = undefined;
    this.bubbles = undefined;
    this.arcs = undefined;
    this.hubMarker = undefined;
    this.ringRadii = new Map();
    this.overlay.replaceChildren();
    this.labels = [];
    this.actLabels = [];
    this.indexById = new Map();
  }

  // ------------------------------------------------------------ Live Activity

  setActivity(layer: ActivityLayer | undefined) {
    this.actLayer = layer;
    this.actTips = layer?.tips ?? new Map();
    this.rebuildActivity();
    if (this.hoverIndex >= 0) this.renderTip();
  }

  /** Only the hover lines changed (their "2 min ago"): nothing is rebuilt. */
  setActivityTips(tips: Map<string, string> | undefined) {
    this.actTips = tips ?? new Map();
    if (this.hoverIndex >= 0) this.renderTip();
  }

  /** The activity layer: one small geometry over the drawn nodes, rebuilt only when what it shows changes. */
  private rebuildActivity() {
    if (this.act) {
      this.graph.remove(this.act);
      disposeObject(this.act);
      this.act = undefined;
    }
    for (const l of this.actLabels) l.el.remove();
    this.actLabels = [];
    this.dirty = true;
    const L = this.layout;
    const layer = this.actLayer;
    if (!L || !layer || (!layer.marks.length && !layer.groups.length)) return;
    const now = this.timer.getElapsed();
    const wall = Date.now();
    const pos: number[] = [];
    const tone: number[] = [];
    const t0: number[] = [];
    const sel: number[] = [];
    const fresh: number[] = [];
    const scale: number[] = [];
    const push = (x: number, y: number, z: number, m: { tone: ActivityTone; atMs: number; sel: number; fresh: boolean }, s: number) => {
      pos.push(x, y, z);
      tone.push(TONE_INDEX[m.tone]);
      t0.push(now - Math.max(0, (wall - m.atMs) / 1000));
      sel.push(m.sel);
      fresh.push(m.fresh && !this.reduced ? now : -1);
      scale.push(s);
    };
    for (const m of layer.marks) {
      const i = this.indexById.get(m.nodeId);
      if (i !== undefined) push(L.pos[i * 3]!, L.pos[i * 3 + 1]!, L.pos[i * 3 + 2]!, m, 1);
    }
    for (const g of layer.groups) {
      const c = L.centroids.get(g.community);
      if (!c) continue;
      push(c[0], c[1], c[2], g, 3.2);
      // a group ring is an aggregate, so it is labelled as one
      const el = document.createElement('div');
      el.className = `core-label act-group t-${g.tone}`;
      const span = document.createElement('span');
      span.textContent = shortLabel(`${g.label} · area, not one note`, 40);
      el.appendChild(span);
      this.overlay.appendChild(el);
      this.actLabels.push({ el, p: new THREE.Vector3(c[0], c[1], c[2]) });
    }
    if (!pos.length) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('aTone', new THREE.Float32BufferAttribute(tone, 1));
    geo.setAttribute('aT0', new THREE.Float32BufferAttribute(t0, 1));
    geo.setAttribute('aSel', new THREE.Float32BufferAttribute(sel, 1));
    geo.setAttribute('aFresh', new THREE.Float32BufferAttribute(fresh, 1));
    geo.setAttribute('aScale', new THREE.Float32BufferAttribute(scale, 1));
    this.act = new THREE.Points(
      geo,
      new THREE.ShaderMaterial({
        uniforms: { uTime: this.u.uTime, uPR: this.u.uPR, uPx: { value: 26 }, uWindow: { value: layer.windowSec }, uMotion: this.actMotion, uOpacity: this.u.uMarkers },
        vertexShader: ACT_VS,
        fragmentShader: ACT_FS,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    this.act.renderOrder = 5;
    this.graph.add(this.act);
  }

  setActivityFocus(id: string | undefined) {
    this.actFocusId = id;
    this.rebuildActivityFocus();
  }

  private rebuildActivityFocus() {
    if (this.actFocus) {
      this.graph.remove(this.actFocus);
      disposeObject(this.actFocus);
      this.actFocus = undefined;
    }
    this.dirty = true;
    const L = this.layout;
    const i = this.actFocusId ? this.indexById.get(this.actFocusId) : undefined;
    if (!L || i === undefined) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(Array.from(this.nodePos(i).toArray()), 3));
    g.setAttribute('aPhase', new THREE.Float32BufferAttribute([0], 1));
    this.actFocus = new THREE.Points(
      g,
      new THREE.ShaderMaterial({
        uniforms: { uTime: this.u.uTime, uPR: this.u.uPR, uPx: { value: 38 }, uOpacity: { value: 0.9 }, uColor: { value: new THREE.Color(0xedf3fc) }, uDashes: { value: this.reduced ? 0 : 6 } },
        vertexShader: MARK_VS,
        fragmentShader: MARK_FS,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    this.actFocus.renderOrder = 6;
    this.graph.add(this.actFocus);
  }

  /** Follow mode: move the camera to a node without selecting it. Never while the user is dragging. */
  lookAt(id: string) {
    const i = this.indexById.get(id);
    if (i === undefined || this.pointer.down) return;
    this.flyTo(this.nodePos(i), this.baseDistance * 0.62, this.reduced ? 0 : 1.1);
  }

  private updateActivityLabels() {
    if (!this.actLabels.length) return;
    const reveal = clamp((this.u.uReveal.value - 0.55) / 0.45, 0, 1);
    for (const l of this.actLabels) {
      const v = this.tmp.copy(l.p).project(this.camera);
      const behind = v.z > 1 || v.z < -1;
      const x = (v.x * 0.5 + 0.5) * this.w;
      const y = (-v.y * 0.5 + 0.5) * this.h;
      l.el.style.transform = `translate3d(${x.toFixed(1)}px, ${(y + 20).toFixed(1)}px, 0) translate(-50%, 0)`;
      l.el.style.opacity = behind ? '0' : (0.9 * reveal).toFixed(3);
    }
  }

  setHighlight(ids: Set<string>) {
    this.highlightIds = ids;
    this.rebuildMarkers();
  }

  private rebuildMarkers() {
    if (this.markers) {
      this.graph.remove(this.markers);
      disposeObject(this.markers);
      this.markers = undefined;
    }
    const L = this.layout;
    const data = this.data;
    if (!L || !data || !this.highlightIds.size) return;
    const pos: number[] = [];
    const ph: number[] = [];
    data.nodes.forEach((nd, i) => {
      if (!this.highlightIds.has(nd[0])) return;
      pos.push(L.pos[i * 3]!, L.pos[i * 3 + 1]!, L.pos[i * 3 + 2]!);
      ph.push(L.phase[i]!);
    });
    if (!pos.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('aPhase', new THREE.Float32BufferAttribute(ph, 1));
    this.markers = new THREE.Points(
      g,
      new THREE.ShaderMaterial({
        uniforms: { uTime: this.u.uTime, uPR: this.u.uPR, uPx: { value: 17 }, uOpacity: this.u.uMarkers, uColor: { value: new THREE.Color(0xdff0ff) }, uDashes: { value: 0 } },
        vertexShader: MARK_VS,
        fragmentShader: MARK_FS,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    this.markers.renderOrder = 5;
    this.graph.add(this.markers);
    this.dirty = true;
  }

  private buildLabels() {
    this.overlay.replaceChildren();
    this.labels = [];
    const L = this.layout;
    const data = this.data;
    if (!L || !data) return;
    const make = (cls: string, text: string, color?: string) => {
      const el = document.createElement('div');
      el.className = `core-label ${cls}`;
      if (color) {
        const dot = document.createElement('i');
        dot.style.background = color;
        el.appendChild(dot);
      }
      const span = document.createElement('span');
      span.textContent = text;
      el.appendChild(span);
      this.overlay.appendChild(el);
      return { el, span };
    };
    this.labelFrame = undefined;
    if (L.n <= this.nodeLabelLimit) {
      data.nodes.forEach((nd, i) => {
        this.labels.push({ el: make('node', shortLabel(nd[1], 26)).el, p: new THREE.Vector3(L.pos[i * 3], L.pos[i * 3 + 1], L.pos[i * 3 + 2]), kind: 'node', key: i });
      });
      return;
    }
    // the orbit frame calls out the four largest communities; the open frame labels each of its eight rings
    const top = Array.from(L.rankOf.entries())
      .sort((a, b) => a[1] - b[1])
      .slice(0, 8);
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'core-leaders');
    this.overlay.appendChild(svg);
    // folder names repeat across communities ("server" twice): those add the community's hub, as its full label does
    const labelOf = (cid: number) => data.communities.find((x) => x.id === cid)?.label ?? `Community ${cid}`;
    const shortCount = new Map<string, number>();
    for (const [cid] of top) shortCount.set(shortCommunity(labelOf(cid)), (shortCount.get(shortCommunity(labelOf(cid))) ?? 0) + 1);
    for (const [cid, rank] of top) {
      const c = L.centroids.get(cid);
      if (!c) continue;
      const label = data.communities.find((x) => x.id === cid)?.label ?? `Community ${cid}`;
      const color = CLOUD_COLORS[L.colorOf.get(cid) ?? 0]!;
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('class', 'core-leader');
      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('class', 'core-anchor');
      dot.setAttribute('r', '2.5');
      dot.setAttribute('fill', color);
      svg.append(line, dot);
      const full = shortLabel(label, 24);
      const { el, span } = make('community', full, color);
      el.title = label;
      const brief = shortCommunity(label);
      const hub = label.split(' · ')[1]?.trim().split('/').pop()?.replace(/\.[a-z0-9]+$/i, '');
      const short = (shortCount.get(brief) ?? 0) > 1 && hub ? shortLabel(hub, 22) : brief;
      this.labels.push({ el, span, p: new THREE.Vector3(c[0], c[1], c[2]), kind: 'community', key: cid, rank, line, dot, full, short });
    }
    // the open view's hub carries its own name beneath it (the concept's "src")
    if (this.frameMode === 'open' && L.hub !== undefined) {
      const row = data.nodes[L.hub];
      if (row) {
        const name = row[1].split(/[\\/]/).filter(Boolean).pop() ?? row[1];
        const { el } = make('node hub-label', shortLabel(name.replace(/\.[a-z0-9]+$/i, ''), 18));
        this.labels.push({ el, p: this.nodePos(L.hub), kind: 'node', key: L.hub });
      }
    }
  }

  // ------------------------------------------------------------ selection + focus

  private nodePos(i: number): THREE.Vector3 {
    const L = this.layout!;
    return new THREE.Vector3(L.pos[i * 3], L.pos[i * 3 + 1], L.pos[i * 3 + 2]);
  }

  private select(i: number, emit: boolean) {
    const L = this.layout;
    if (!L || !this.data) return;
    this.selectedIndex = i;
    this.u.uSelected.value = i;
    if (this.selMarker) {
      this.graph.remove(this.selMarker);
      disposeObject(this.selMarker);
      this.selMarker = undefined;
    }
    if (i >= 0) {
      this.focusRank = L.rank[i]!;
      this.focusCid = this.data.nodes[i]![2];
      this.u.uFocus.value = this.focusRank;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(Array.from(this.nodePos(i).toArray()), 3));
      g.setAttribute('aPhase', new THREE.Float32BufferAttribute([0], 1));
      this.selMarker = new THREE.Points(
        g,
        new THREE.ShaderMaterial({
          // the selected node is ringed in gold (the owner’s choice for marks, 2026-10-07)
          uniforms: { uTime: this.u.uTime, uPR: this.u.uPR, uPx: { value: 34 }, uOpacity: { value: 0.95 }, uColor: { value: new THREE.Color(0xf0b44c) }, uDashes: { value: 10 } },
          vertexShader: MARK_VS,
          fragmentShader: MARK_FS,
          transparent: true,
          depthWrite: false,
          depthTest: false,
          blending: THREE.AdditiveBlending,
        }),
      );
      this.selMarker.renderOrder = 6;
      this.graph.add(this.selMarker);
      this.flyTo(this.nodePos(i), this.baseDistance * 0.6, 1.25);
    } else {
      this.focusRank = -1;
      this.focusCid = undefined;
      this.u.uFocus.value = -1;
      this.flyTo(new THREE.Vector3(), this.baseDistance, 1.25);
    }
    this.updateNeighbors();
    this.dirty = true;
    if (emit) this.cb.onSelect(i >= 0 ? this.data.nodes[i]![0] : undefined);
  }

  selectById(id: string | undefined) {
    if (!this.data) return;
    const i = id ? this.data.nodes.findIndex((n) => n[0] === id) : -1;
    if (i !== this.selectedIndex) this.select(i, false);
  }

  focusCommunity(cid: number | undefined) {
    const L = this.layout;
    if (!L) return;
    if (cid === undefined) {
      if (this.selectedIndex < 0 && this.focusCid !== undefined) {
        this.focusRank = -1;
        this.focusCid = undefined;
        this.u.uFocus.value = -1;
        this.flyTo(new THREE.Vector3(), this.baseDistance, 1.2);
      }
      return;
    }
    const rank = L.rankOf.get(cid);
    const c = L.centroids.get(cid);
    if (rank === undefined || !c) return;
    this.focusRank = rank;
    this.focusCid = cid;
    this.u.uFocus.value = rank;
    this.flyTo(new THREE.Vector3(c[0], c[1], c[2]), this.baseDistance * 0.72, 1.3);
    this.dirty = true;
  }

  resetView() {
    this.flyTo(new THREE.Vector3(), this.baseDistance, this.reduced ? 0 : 1.3, HOME_DIR);
  }

  private updateNeighbors() {
    if (this.nbr) {
      this.graph.remove(this.nbr);
      disposeObject(this.nbr);
      this.nbr = undefined;
    }
    const L = this.layout;
    const i = this.hoverIndex >= 0 ? this.hoverIndex : this.selectedIndex;
    if (!L || i < 0) return;
    const nb = L.neighbors[i]!.slice(0, 96);
    if (!nb.length) return;
    const pos: number[] = [];
    for (const j of nb) pos.push(L.pos[i * 3]!, L.pos[i * 3 + 1]!, L.pos[i * 3 + 2]!, L.pos[j * 3]!, L.pos[j * 3 + 1]!, L.pos[j * 3 + 2]!);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    this.nbr = new THREE.LineSegments(g, lineMaterial(0xcfe6ff, 0.62));
    this.nbr.renderOrder = 5;
    this.graph.add(this.nbr);
  }

  private flyTo(target: THREE.Vector3, distance: number, dur: number, dir?: THREE.Vector3) {
    const fromPos = this.camera.position.clone();
    const fromTarget = this.controls.target.clone();
    const d = (dir ? dir.clone() : fromPos.clone().sub(fromTarget)).normalize();
    if (!Number.isFinite(d.x) || d.lengthSq() < 0.5) d.copy(HOME_DIR);
    const toPos = target.clone().addScaledVector(d, distance);
    if (dur <= 0 || this.reduced) {
      this.camAnim = undefined;
      this.controls.target.copy(target);
      this.camera.position.copy(toPos);
      this.dirty = true;
      return;
    }
    this.camAnim = { fromPos, fromTarget, toPos, toTarget: target.clone(), t0: this.timer.getElapsed(), dur };
  }

  // ------------------------------------------------------------ settings

  setFit(px: number) {
    this.fitProp = px;
    this.updateFit();
  }

  setReducedMotion(r: boolean) {
    this.reduced = r;
    this.applyMotion();
  }

  setAutoRotate(on: boolean) {
    this.autoRotate = on;
    this.applyMotion();
  }

  private applyMotion() {
    this.controls.enableDamping = !this.reduced;
    this.controls.autoRotate = this.autoRotate && !this.reduced;
    this.u.uTwinkle.value = this.reduced ? 0 : 1;
    this.u.uPulse.value = this.reduced ? 0 : 1;
    this.actMotion.value = this.reduced ? 0 : 1;
    for (const m of this.ringMats) {
      m.uniforms.uSpeed!.value = this.reduced ? 0 : (m.userData.speed as number);
      m.uniforms.uHeadK!.value = this.reduced ? 0 : (m.userData.headK as number);
    }
    if (this.reduced) {
      this.u.uReveal.value = 1;
      this.u.uArcReveal.value = 1.06;
      this.u.uMarkers.value = 1;
    }
    this.dirty = true;
  }

  /** The interface's CSS zoom at the host (uiScale.ts): sizes here are the host's own pixels, rects are on-screen. */
  private cssZoom(): number {
    const z = (this.host as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom;
    return typeof z === 'number' && z > 0 ? z : 1;
  }

  private resize() {
    const r = this.host.getBoundingClientRect();
    const z = this.cssZoom();
    const w = Math.max(40, Math.round(r.width / z));
    const h = Math.max(40, Math.round(r.height / z));
    const pr = Math.min((window.devicePixelRatio || 1) * z, 3);
    if (w === this.w && h === this.h && pr === this.renderer.getPixelRatio()) return;
    this.zoom = z;
    this.w = w;
    this.h = h;
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(w, h, false);
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.applyViewOffset();
    this.u.uPR.value = this.renderer.getPixelRatio();
    this.updateFit();
    this.reframe(true);
    this.dirty = true;
  }

  /** The pixel radius the scene fills at rest, before the open view's framing. */
  private baseFitPx(): number {
    return this.fitProp > 0 ? this.fitProp : Math.min(this.w, this.h) * 0.47;
  }

  private updateFit() {
    if (!this.h) return;
    this.fitPx = this.baseFitPx() * this.frameFit.s;
    const tanH = Math.tan((FOV * Math.PI) / 360);
    const prev = this.baseDistance;
    const D = (FIT_RADIUS * (this.h / 2)) / (Math.max(80, this.fitPx) * tanH);
    this.baseDistance = D;
    this.controls.minDistance = D * 0.3;
    this.controls.maxDistance = D * 1.9;
    if (!this.camAnim && prev > 0) {
      const off = this.camera.position.clone().sub(this.controls.target);
      off.setLength(off.length() * (D / prev));
      this.camera.position.copy(this.controls.target).add(off);
    } else if (this.camAnim && prev > 0) {
      // a flight under way lands at the new distance
      const a = this.camAnim;
      a.toPos.sub(a.toTarget).multiplyScalar(D / prev).add(a.toTarget);
    }
    // a size-1 node at rest is ~2.3 css px; scales gently with the stage
    this.u.uSizeK.value = 2.3 * clamp(this.h / 900, 0.75, 1.35) * D * this.renderer.getPixelRatio();
    this.dirty = true;
  }

  // ------------------------------------------------------------ loop

  private start() {
    if (this.running || this.disposed || this.hostPaused) return;
    this.running = true;
    this.frames.request(this.loop);
  }

  private stop() {
    this.running = false;
    this.frames.cancel();
  }

  private loop = (ts: number) => {
    if (!this.running) return;
    this.frames.request(this.loop);
    this.timer.update(ts);
    const dt = Math.min(0.05, this.timer.getDelta());
    const t = this.timer.getElapsed();
    this.u.uTime.value = t;
    this.frame++;

    if (!this.reduced && this.layout) {
      const k = t - this.revealT0;
      this.u.uReveal.value = Math.min(1, k / 2.4);
      this.u.uArcReveal.value = clamp((k - 1.3) / 1.9, 0, 1.06);
      this.u.uMarkers.value = clamp((k - 1.8) / 0.9, 0, 1);
      if (k < 3.4) this.dirty = true;
    }
    if (this.camAnim) {
      const a = this.camAnim;
      const k = clamp((t - a.t0) / a.dur, 0, 1);
      const e = easeInOut(k);
      this.camera.position.lerpVectors(a.fromPos, a.toPos, e);
      this.controls.target.lerpVectors(a.fromTarget, a.toTarget, e);
      if (k >= 1) this.camAnim = undefined;
      this.dirty = true;
    }
    // the open view sways (about ±24° over 75 s) instead of turning round: enough to show its depth, never edge-on
    this.controls.autoRotateSpeed = this.frameMode === 'open' && this.variant !== 'map' ? 0.33 * Math.cos(t * 0.084) : 0.32;
    const moved = this.controls.update(dt);
    this.u.uDepthRef.value = this.camera.position.distanceTo(this.controls.target);
    if (this.compassEl) {
      const az = this.controls.getAzimuthalAngle();
      if (!(Math.abs(az - this.lastAz) < 0.004)) {
        this.lastAz = az;
        this.compassEl.style.setProperty('--az', `${(-az).toFixed(3)}rad`);
      }
    }
    if (!this.reduced) {
      for (const s of this.spinners) {
        s.obj.rotation.x += s.spin.x * dt;
        s.obj.rotation.y += s.spin.y * dt;
        s.obj.rotation.z += s.spin.z * dt;
      }
      if (this.glow) (this.glow.material as THREE.SpriteMaterial).opacity = 0.13 + 0.04 * Math.sin(t * 0.55);
      this.dirty = true;
    }

    // hover follows the scene while it turns under a still pointer
    if (this.pointer.inside && !this.pointer.down && (this.frame % 2 === 0 || moved)) {
      const i = this.pick();
      if (i !== this.hoverIndex) {
        this.hoverIndex = i;
        this.u.uHover.value = i;
        this.updateNeighbors();
        this.renderTip();
        this.renderer.domElement.style.cursor = i >= 0 ? 'pointer' : 'grab';
        this.dirty = true;
      }
    }
    this.placeTip();
    // the open view's framing follows its overlays (the legend comes and goes with Live Activity), twice a second
    const nowMs = performance.now();
    if (nowMs - this.frameMeasured > 500) {
      this.frameMeasured = nowMs;
      this.reframe(false);
    }
    this.placeCallout();
    this.updateLabels();
    this.updateActivityLabels();
    if (!this.dirty && !moved) return;
    // on a light theme, anything made since the palette was set (a hover's lines, a new mark) takes it before it shows
    if (this.light) this.syncPalette();
    this.composer.render(dt);
    this.dirty = false;
  };

  private pick(): number {
    if (!this.nodes || !this.layout || this.u.uReveal.value < 0.85) return -1;
    this.ndc.set((this.pointer.x / this.w) * 2 - 1, -(this.pointer.y / this.h) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    const dist = this.camera.position.distanceTo(this.controls.target);
    const worldPerPx = (2 * dist * Math.tan((FOV * Math.PI) / 360)) / this.h;
    this.raycaster.params.Points = { threshold: worldPerPx * 7 };
    const hits = this.raycaster.intersectObject(this.nodes, false);
    let best = -1;
    let bestScore = Infinity;
    for (const h of hits) {
      const i = h.index ?? -1;
      if (i < 0) continue;
      const inFocus = this.focusRank < 0 || this.layout.rank[i] === this.focusRank;
      const score = (h.distanceToRay ?? 0) * (inFocus ? 1 : 5) + h.distance * 0.0004;
      if (score < bestScore) {
        bestScore = score;
        best = i;
      }
    }
    return best;
  }

  private renderTip() {
    const i = this.hoverIndex;
    if (i < 0 || !this.data) {
      this.tip.hidden = true;
      return;
    }
    const nd = this.data.nodes[i]!;
    const com = this.data.communities.find((c) => c.id === nd[2]);
    const b = document.createElement('b');
    b.textContent = nd[1];
    const s = document.createElement('span');
    s.textContent = `${nd[4] || 'node'} · degree ${nd[3]}${com ? ` · ${com.label}` : ''}`;
    const hint = document.createElement('i');
    hint.textContent = i === this.selectedIndex ? this.openHint.replace(/^Click to focus · d/, 'D') : this.openHint;
    // Live Activity: who did what to this node's file, and when (text only)
    const act = this.actTips.get(nd[0]);
    if (act) {
      const a = document.createElement('em');
      a.className = 'core-tip-act';
      a.textContent = act;
      this.tip.replaceChildren(b, s, a, hint);
    } else this.tip.replaceChildren(b, s, hint);
    this.tip.hidden = false;
  }

  /** The pinned card follows its node every frame (the same projection as the hover card). */
  setCallout(el: HTMLElement | null, nodeId?: string, avoid: ReadonlyArray<{ readonly current: HTMLElement | null }> = []) {
    this.calloutEl = el;
    this.calloutIndex = el && nodeId ? (this.indexById.get(nodeId) ?? -1) : -1;
    this.calloutAvoid = avoid;
    this.calloutMeasured = -1;
    if (el) {
      el.hidden = this.calloutIndex < 0;
      el.style.visibility = 'hidden';
    }
    this.placeCallout();
  }

  private placeCallout() {
    const el = this.calloutEl;
    if (!el || this.calloutIndex < 0 || !this.layout || this.calloutIndex >= this.layout.n) return;
    // its size and the boxes it must stay clear of, read twice a second rather than every frame
    const now = performance.now();
    if (now - this.calloutMeasured > 500) {
      this.calloutMeasured = now;
      const hb = this.host.getBoundingClientRect();
      const z = this.zoom;
      this.calloutBoxes = [];
      for (const r of this.calloutAvoid) {
        const b = r.current?.getBoundingClientRect();
        if (b && b.width && b.height) this.calloutBoxes.push([(b.left - hb.left) / z, (b.top - hb.top) / z, (b.right - hb.left) / z, (b.bottom - hb.top) / z]);
      }
      this.calloutSize = [el.offsetWidth, el.offsetHeight];
      this.calloutSoft = [];
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion);
      for (const lb of this.labels) {
        // a ring's disc, as drawn now
        const r = lb.kind === 'community' ? this.ringRadii.get(lb.key) : undefined;
        if (r) {
          const c = lb.p.clone().project(this.camera);
          const e = lb.p.clone().addScaledVector(right, r).project(this.camera);
          const cx = (c.x * 0.5 + 0.5) * this.w;
          const cy = (-c.y * 0.5 + 0.5) * this.h;
          const rp = Math.hypot((e.x - c.x) * 0.5 * this.w, (e.y - c.y) * 0.5 * this.h);
          if (c.z < 1) this.calloutSoft.push([cx - rp, cy - rp, cx + rp, cy + rp]);
        }
        if (lb.kind !== 'community' && !lb.el.classList.contains('hub-label')) continue;
        const b = (lb.span ?? lb.el).getBoundingClientRect();
        // names count twice: hiding one is worse than covering a ring's edge
        const nb: StageBox = [(b.left - hb.left) / z - 6, (b.top - hb.top) / z - 4, (b.right - hb.left) / z + 6, (b.bottom - hb.top) / z + 4];
        if (b.width && b.height) this.calloutSoft.push(nb, nb);
      }
      const L = this.layout;
      if (L.hub !== undefined && this.hubMarker) {
        const hv = this.nodePos(L.hub).project(this.camera);
        const hx = (hv.x * 0.5 + 0.5) * this.w;
        const hy = (-hv.y * 0.5 + 0.5) * this.h;
        // the hub is the picture's centre: covering it counts four times over
        const hbx: StageBox = [hx - 40, hy - 40, hx + 40, hy + 40];
        this.calloutSoft.push(hbx, hbx, hbx, hbx);
      }
    }
    const v = this.nodePos(this.calloutIndex).project(this.camera);
    const x = (v.x * 0.5 + 0.5) * this.w;
    const y = (-v.y * 0.5 + 0.5) * this.h;
    const [w, h] = this.calloutSize;
    const place = v.z > 1 ? undefined : calloutPlace(x, y, w, h, this.w, this.h, this.calloutBoxes, this.calloutSoft);
    const vis = place ? 'visible' : 'hidden';
    if (el.style.visibility !== vis) el.style.visibility = vis;
    if (!place) return;
    const left = place.side === 'left';
    const g = place.gap ?? 22;
    el.classList.toggle('flip', left);
    el.classList.toggle('up', place.side === 'up');
    el.classList.toggle('down', place.side === 'down');
    el.style.setProperty('--cdy', `${place.dy.toFixed(1)}px`);
    el.style.setProperty('--cgap', `${g}px`);
    if (place.side === 'up' || place.side === 'down') {
      const up = place.side === 'up';
      el.style.transform = `translate3d(${x.toFixed(1)}px, ${(y + (up ? -g : g)).toFixed(1)}px, 0) translate(-50%, ${up ? '-100%' : '0'})`;
      return;
    }
    el.style.transform = `translate3d(${(x + (left ? -g : g)).toFixed(1)}px, ${(y + place.dy).toFixed(1)}px, 0) translate(${left ? '-100%' : '0'}, -50%)`;
  }

  /** The open view's overlays, which its rings and hub are framed clear of (GraphCoreProps.frameAvoid). */
  setFrameAvoid(avoid: ReadonlyArray<{ readonly current: HTMLElement | null }>) {
    this.frameAvoid = avoid;
    this.reframe(true);
  }

  /** Elements' boxes on the stage (css px); with `parts`, one marked data-frame-parts gives its matching parts' boxes. */
  private stageBoxes(refs: ReadonlyArray<{ readonly current: HTMLElement | null }>, parts: boolean): StageBox[] {
    const hb = this.host.getBoundingClientRect();
    const z = this.zoom;
    const out: StageBox[] = [];
    for (const r of refs) {
      const el = r.current;
      if (!el) continue;
      const sel = parts ? el.dataset.frameParts : undefined;
      for (const e of sel ? Array.from(el.querySelectorAll<HTMLElement>(sel)) : [el]) {
        const b = e.getBoundingClientRect();
        if (b.width && b.height) out.push([(b.left - hb.left) / z, (b.top - hb.top) / z, (b.right - hb.left) / z, (b.bottom - hb.top) / z]);
      }
    }
    return out;
  }

  /**
   * The open view's framing (frameAround): the largest scale and smallest shift that keep its rings, their names and
   * the hub with its satellites clear of the map's title, legend and toolbar through the whole sway. Worked out again
   * only when the stage, the map or those overlays change size; nothing about the graph or its layout changes.
   */
  private reframe(force: boolean) {
    const L = this.layout;
    const open = this.frameMode === 'open' && this.variant !== 'map';
    let next: StageFrame = { s: 1, dx: 0, dy: 0 };
    if (open && L && this.h && this.frameAvoid.length) {
      const items: Array<{ p: THREE.Vector3; r: number; hw: number; hh: number }> = [];
      for (const lb of this.labels) {
        const r = lb.kind === 'community' ? this.ringRadii.get(lb.key) : undefined;
        if (!r) continue;
        const t = lb.span ?? lb.el;
        items.push({ p: lb.p, r, hw: t.offsetWidth / 2, hh: t.offsetHeight / 2 });
      }
      if (L.hub !== undefined) {
        const hp = this.nodePos(L.hub);
        let r = 0.07;
        for (const i of L.satellites ?? []) r = Math.max(r, this.nodePos(i).distanceTo(hp) + 0.03);
        // the sun drawn over it and its name beneath
        items.push({ p: hp, r, hw: 50, hh: 50 });
      }
      const boxes = this.stageBoxes(this.frameAvoid, true);
      const sig = `${this.w}x${this.h}:${L.n}:${Math.round(this.baseFitPx())}:${items.map((it) => Math.round(it.hw)).join(',')}:${boxes.map((b) => b.map((v) => Math.round(v / 3)).join(',')).join(';')}`;
      if (!force && sig === this.frameSig) return;
      this.frameSig = sig;
      const cam = new THREE.PerspectiveCamera(FOV, this.w / this.h, this.camera.near, this.camera.far);
      const right = new THREE.Vector3();
      const c = new THREE.Vector3();
      const e = new THREE.Vector3();
      const tanH = Math.tan((FOV * Math.PI) / 360);
      const base = this.baseFitPx();
      const discsAt = (s: number): StageDisc[] => {
        const D = (FIT_RADIUS * (this.h / 2)) / (Math.max(80, base * s) * tanH);
        const out: StageDisc[] = [];
        for (const az of [-SWAY, 0, SWAY]) {
          cam.position.copy(HOME_DIR).applyAxisAngle(UP, az).multiplyScalar(D);
          cam.lookAt(0, 0, 0);
          cam.updateMatrixWorld();
          right.set(1, 0, 0).applyQuaternion(cam.quaternion);
          for (const it of items) {
            c.copy(it.p).project(cam);
            if (c.z > 1) continue;
            e.copy(it.p).addScaledVector(right, it.r).project(cam);
            out.push([(c.x * 0.5 + 0.5) * this.w, (-c.y * 0.5 + 0.5) * this.h, Math.hypot((e.x - c.x) * 0.5 * this.w, (e.y - c.y) * 0.5 * this.h), it.hw, it.hh]);
          }
        }
        return out;
      };
      next = frameAround(discsAt, this.w, this.h, boxes);
    } else this.frameSig = '';
    const f = this.frameFit;
    if (Math.abs(next.s - f.s) < 0.004 && Math.abs(next.dx - f.dx) < 0.5 && Math.abs(next.dy - f.dy) < 0.5) return;
    this.frameFit = next;
    this.updateFit();
    this.applyViewOffset();
  }

  /** The open view's shift (frameAround): the picture moves by dx, dy; nothing turns or rescales with it. */
  private applyViewOffset() {
    const { dx, dy } = this.frameFit;
    if ((dx || dy) && this.w && this.h) this.camera.setViewOffset(this.w, this.h, -dx, -dy, this.w, this.h);
    else this.camera.clearViewOffset();
    this.dirty = true;
  }

  private placeTip() {
    if (this.tip.hidden || this.hoverIndex < 0 || !this.layout) return;
    const v = this.nodePos(this.hoverIndex).project(this.camera);
    const x = (v.x * 0.5 + 0.5) * this.w;
    const y = (-v.y * 0.5 + 0.5) * this.h;
    const flip = x > this.w * 0.62;
    this.tip.style.transform = `translate3d(${(x + (flip ? -18 : 18)).toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(${flip ? '-100%' : '0'}, -50%)`;
  }

  private updateLabels() {
    if (!this.labels.length) return;
    if (this.labelFrame !== this.frameMode) {
      this.labelFrame = this.frameMode;
      for (const l of this.labels) {
        if (l.kind !== 'community' || !l.span) continue;
        l.span.textContent = (this.frameMode === 'open' ? l.short : l.full) ?? l.span.textContent;
        // measured again in the new frame's type
        l.w = undefined;
        l.h = undefined;
      }
    }
    const camDist = this.camera.position.distanceTo(this.controls.target);
    const reveal = clamp((this.u.uReveal.value - 0.55) / 0.45, 0, 1);
    const focused = this.focusCid !== undefined;
    const callouts: Array<{ l: Label; x: number; y: number; a: number; o: number }> = [];
    const nodeLabels: Array<{ l: Label; x: number; y: number; o: number; prio: number }> = [];
    const o0 = this.tmp.set(0, 0, 0).project(this.camera);
    const cx = (o0.x * 0.5 + 0.5) * this.w;
    const cy = (-o0.y * 0.5 + 0.5) * this.h;
    for (const l of this.labels) {
      const v = this.tmp.copy(l.p).project(this.camera);
      const behind = v.z > 1 || v.z < -1;
      const x = (v.x * 0.5 + 0.5) * this.w;
      const y = (-v.y * 0.5 + 0.5) * this.h;
      const dist = l.p.distanceTo(this.camera.position);
      let o = behind ? 0 : this.frameMode === 'open' ? clamp(1.6 - 0.6 * (dist / Math.max(0.01, camDist)), 0.55, 1) : clamp(1.2 - (dist - (camDist - 1)) * 0.45, 0.25, 1);
      if (l.kind === 'node') {
        if (focused) o = this.layout && this.layout.rank[l.key] === this.focusRank ? 1 : 0.1;
        if (l.key === this.hoverIndex) o = 0;
        const row = this.data?.nodes[l.key];
        const prio = (l.key === this.selectedIndex ? 1e6 : 0) + (row && this.highlightIds.has(row[0]) ? 1e5 : 0) + (row?.[3] ?? 0) - (behind ? 1e7 : 0);
        nodeLabels.push({ l, x, y, o, prio });
        continue;
      }
      if (focused) o = l.key === this.focusCid ? 1 : 0;
      callouts.push({ l, x, y, a: Math.atan2(y - cy, x - cx), o });
    }
    if (nodeLabels.length) {
      // declutter: the most important labels claim their space first; any label that would overlap is hidden
      nodeLabels.sort((p, q) => q.prio - p.prio);
      const placed: Array<[number, number, number, number]> = [];
      for (const n of nodeLabels) {
        if (n.l.w === undefined) {
          n.l.w = n.l.el.offsetWidth || 80;
          n.l.h = n.l.el.offsetHeight || 14;
        }
        const bx = n.x + 8;
        const by = n.y - 7;
        const bw = n.l.w;
        const bh = n.l.h ?? 14;
        let o = n.o;
        if (o > 0.05) {
          const hit = placed.some(([px, py, pw, ph]) => bx < px + pw + 4 && bx + bw + 4 > px && by < py + ph && by + bh > py);
          if (hit) o = 0;
          else placed.push([bx, by, bw, bh]);
        }
        n.l.el.style.transform = `translate3d(${n.x.toFixed(1)}px, ${n.y.toFixed(1)}px, 0)`;
        n.l.el.style.opacity = (o * reveal).toFixed(3);
      }
    }
    if (!callouts.length) return;
    if (this.frameMode === 'open') {
      // the concept: each community's name sits inside its bubble; where two would overlap, the larger keeps its name
      callouts.sort((p, q) => (p.l.rank ?? 0) - (q.l.rank ?? 0));
      const placed: Array<[number, number, number, number]> = [];
      for (const c of callouts) {
        c.l.el.style.maxWidth = '';
        c.l.el.classList.remove('left');
        c.l.el.classList.add('inside');
        if (c.l.h === undefined || c.l.w === undefined || c.l.w < 2) {
          c.l.w = c.l.el.offsetWidth || 80;
          c.l.h = c.l.el.offsetHeight || 16;
        }
        const bx = c.x - c.l.w / 2;
        const by = c.y - c.l.h / 2;
        let o = (c.l.rank ?? 0) < 8 ? c.o * reveal : 0;
        if (o > 0.05) {
          const hit = placed.some(([px, py, pw, ph]) => bx < px + pw + 6 && bx + c.l.w! + 6 > px && by < py + ph + 2 && by + c.l.h! + 2 > py);
          if (hit && c.l.key !== this.focusCid) o = 0;
          else placed.push([bx, by, c.l.w, c.l.h]);
        }
        c.l.el.style.transform = `translate3d(${c.x.toFixed(1)}px, ${c.y.toFixed(1)}px, 0) translate(-50%, -50%)`;
        c.l.el.style.opacity = o.toFixed(3);
        c.l.el.classList.toggle('focused', c.l.key === this.focusCid);
        c.l.line?.setAttribute('opacity', '0');
        c.l.dot?.setAttribute('opacity', '0');
      }
      return;
    }
    // the orbit frame calls out the four largest, around the cloud
    for (const c of callouts) {
      c.l.el.classList.remove('inside');
      if ((c.l.rank ?? 0) < 4) continue;
      c.l.el.style.opacity = '0';
      c.l.line?.setAttribute('opacity', '0');
      c.l.dot?.setAttribute('opacity', '0');
    }
    const shown = callouts.filter((c) => (c.l.rank ?? 0) < 4);
    if (!shown.length) return;
    // spread the callouts so no two share an angle
    const minSep = 0.42;
    shown.sort((p, q) => p.a - q.a);
    for (let pass = 0; pass < 8; pass++) {
      for (let i = 0; i < shown.length; i++) {
        const p = shown[i]!;
        const q = shown[(i + 1) % shown.length]!;
        if (p === q) break;
        let d = q.a - p.a;
        if (i === shown.length - 1) d += Math.PI * 2;
        if (d < minSep) {
          const push = (minSep - d) / 2;
          p.a -= push;
          q.a += push;
        }
      }
    }
    // the screen radius of the cloud (world radius 1) at the current zoom, plus a margin
    const R = Math.min(this.fitPx * 0.64, (this.fitPx / FIT_RADIUS) * 1.06 * (this.baseDistance / Math.max(0.01, camDist)));
    const band = 0.44; // keep labels out of +/-25 degrees around the horizontal
    for (const c of shown) {
      let a = c.a;
      const s0 = Math.sin(a);
      if (Math.abs(s0) < Math.sin(band)) a = Math.atan2((s0 < 0 ? -1 : 1) * Math.sin(band), Math.cos(a));
      const lx = cx + Math.cos(a) * R;
      const ly = cy + Math.sin(a) * R;
      const right = Math.cos(a) >= 0;
      const op = (c.o * reveal).toFixed(3);
      // never run into the orbit ring: the label may only use the chord left inside it at this height
      const rLimit = this.fitPx;
      const half = Math.sqrt(Math.max(0, rLimit * rLimit - (ly - cy) * (ly - cy)));
      c.l.el.style.maxWidth = `${Math.max(56, half - Math.abs(lx - cx) - 12).toFixed(0)}px`;
      c.l.el.style.transform = `translate3d(${lx.toFixed(1)}px, ${ly.toFixed(1)}px, 0) translate(${right ? '10px' : 'calc(-100% - 10px)'}, -50%)`;
      c.l.el.style.opacity = op;
      c.l.el.classList.toggle('left', !right);
      c.l.el.classList.toggle('focused', c.l.key === this.focusCid);
      c.l.line?.setAttribute('x1', c.x.toFixed(1));
      c.l.line?.setAttribute('y1', c.y.toFixed(1));
      c.l.line?.setAttribute('x2', lx.toFixed(1));
      c.l.line?.setAttribute('y2', ly.toFixed(1));
      c.l.line?.setAttribute('opacity', op);
      c.l.dot?.setAttribute('cx', c.x.toFixed(1));
      c.l.dot?.setAttribute('cy', c.y.toFixed(1));
      c.l.dot?.setAttribute('opacity', op);
    }
  }

  // ------------------------------------------------------------ events

  private onControlStart = () => {
    this.camAnim = undefined;
    this.controls.autoRotate = false;
    window.clearTimeout(this.resumeTimer);
    if (!this.interacted) {
      this.interacted = true;
      this.cb.onInteract();
    }
  };

  private onControlEnd = () => {
    window.clearTimeout(this.resumeTimer);
    if (this.autoRotate && !this.reduced) this.resumeTimer = window.setTimeout(() => (this.controls.autoRotate = this.autoRotate && !this.reduced), 7000);
  };

  private onControlChange = () => {
    this.dirty = true;
  };

  private onPointerMove = (e: PointerEvent) => {
    const r = this.renderer.domElement.getBoundingClientRect();
    this.pointer.inside = true;
    this.pointer.x = (e.clientX - r.left) / this.zoom;
    this.pointer.y = (e.clientY - r.top) / this.zoom;
    if (this.pointer.down && Math.hypot(e.clientX - this.pointer.downX, e.clientY - this.pointer.downY) > 4) this.pointer.moved = true;
    if (this.reduced) {
      const i = this.pick();
      if (i !== this.hoverIndex) {
        this.hoverIndex = i;
        this.u.uHover.value = i;
        this.updateNeighbors();
        this.renderTip();
        this.renderer.domElement.style.cursor = i >= 0 ? 'pointer' : 'grab';
      }
      this.dirty = true;
    }
  };

  private onPointerLeave = () => {
    this.pointer.inside = false;
    if (this.hoverIndex >= 0) {
      this.hoverIndex = -1;
      this.u.uHover.value = -1;
      this.updateNeighbors();
      this.tip.hidden = true;
      this.dirty = true;
    }
  };

  private onPointerDown = (e: PointerEvent) => {
    this.pointer.down = true;
    this.pointer.moved = false;
    this.pointer.downX = e.clientX;
    this.pointer.downY = e.clientY;
    this.pointer.downT = performance.now();
    this.tip.hidden = true;
  };

  private onPointerUp = (e: PointerEvent) => {
    const wasClick = this.pointer.down && !this.pointer.moved && Math.hypot(e.clientX - this.pointer.downX, e.clientY - this.pointer.downY) <= 4 && performance.now() - this.pointer.downT < 450;
    this.pointer.down = false;
    if (!wasClick || e.button !== 0) return;
    const now = performance.now();
    const quick = now - this.lastClickT < 420;
    this.lastClickT = now;
    const i = this.pick();
    if (i >= 0) {
      this.lastClickIndex = i;
      if (i !== this.selectedIndex) this.select(i, true);
    } else if (quick && this.lastClickIndex >= 0) {
      // second press of a double-click on a node that is gliding to the centre: keep the selection
    } else {
      this.lastClickIndex = -1;
      if (this.selectedIndex >= 0) this.select(-1, true);
    }
    if (this.hoverIndex >= 0) this.renderTip();
  };

  private onDblClick = () => {
    const i = this.pick();
    const target = i >= 0 ? i : performance.now() - this.lastClickT < 650 ? this.lastClickIndex : -1;
    if (target >= 0 && this.data) this.cb.onOpen(this.data.nodes[target]![0]);
  };

  private onKeyDown = (e: KeyboardEvent) => {
    const k = e.key;
    if (k === 'Escape') {
      if (this.selectedIndex >= 0) {
        this.select(-1, true);
        e.preventDefault();
      }
      return;
    }
    if (k === 'r' || k === 'R') {
      e.preventDefault();
      this.cb.onReset();
      return;
    }
    const turn = (dTheta: number, dPhi: number, zoom: number) => {
      e.preventDefault();
      this.nudge(dTheta, dPhi, zoom);
    };
    if (k === 'ArrowLeft') turn(-0.18, 0, 1);
    else if (k === 'ArrowRight') turn(0.18, 0, 1);
    else if (k === 'ArrowUp') turn(0, -0.14, 1);
    else if (k === 'ArrowDown') turn(0, 0.14, 1);
    else if (k === '+' || k === '=') turn(0, 0, 0.84);
    else if (k === '-' || k === '_') turn(0, 0, 1.19);
  };

  // the host's own document (a panel window's while the Graph is in one), not the main window's
  private onVisibility = () => {
    if (this.frames.hidden() || this.hostPaused) this.stop();
    else this.start();
  };

  /** The host's pause (a hidden panel): no frames are drawn, nothing is torn down. */
  private hostPaused = false;
  setPaused(paused: boolean) {
    this.hostPaused = paused;
    if (paused) this.stop();
    else if (!this.frames.hidden()) {
      this.dirty = true;
      this.start();
    }
  }

  private onContextLost = (e: Event) => {
    e.preventDefault();
    this.stop();
    this.cb.onFailure('The graphics context was lost');
  };

  dispose() {
    this.disposed = true;
    this.stop();
    this.ro.disconnect();
    window.clearTimeout(this.resumeTimer);
    this.frames.dispose();
    this.host.removeEventListener('keydown', this.onKeyDown);
    const c = this.renderer.domElement;
    c.removeEventListener('pointermove', this.onPointerMove);
    c.removeEventListener('pointerleave', this.onPointerLeave);
    c.removeEventListener('pointerdown', this.onPointerDown);
    c.removeEventListener('pointerup', this.onPointerUp);
    c.removeEventListener('dblclick', this.onDblClick);
    c.removeEventListener('webglcontextlost', this.onContextLost);
    this.controls.removeEventListener('start', this.onControlStart);
    this.controls.removeEventListener('end', this.onControlEnd);
    this.controls.removeEventListener('change', this.onControlChange);
    this.controls.dispose();
    this.clearGraph();
    disposeObject(this.scene);
    this.bloom.dispose();
    this.output.dispose();
    this.skyTarget?.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    // release the GPU context now (views mount and unmount often; browsers cap live WebGL contexts)
    this.renderer.forceContextLoss();
    c.remove();
    this.overlay.remove();
    this.tip.remove();
  }
}

function disposeObject(root: THREE.Object3D) {
  root.traverse((o) => {
    if (o instanceof THREE.Points || o instanceof THREE.Line || o instanceof THREE.Sprite || o instanceof THREE.Mesh) {
      o.geometry.dispose();
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (m instanceof THREE.SpriteMaterial) m.map?.dispose();
        m.dispose();
      }
    }
  });
}

// ---------------------------------------------------------------- component

export default function GraphCore(props: GraphCoreProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<CoreEngine | null>(null);
  const calloutRef = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  useEffect(() => {
    latest.current = props;
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let engine: CoreEngine;
    try {
      engine = new CoreEngine(
        host,
        {
          onSelect: (id) => latest.current.onSelect(id),
          onOpen: (id) => latest.current.onOpen(id),
          onReset: () => latest.current.onReset(),
          onInteract: () => latest.current.onInteract(),
          onFailure: (r) => latest.current.onFailure(r),
        },
        {
          reduced: latest.current.reducedMotion,
          variant: latest.current.variant ?? 'core',
          openHint: latest.current.openHint ?? 'Click to focus · double-click to open in the context map',
          nodeLabelLimit: latest.current.nodeLabelLimit ?? 40,
        },
      );
    } catch (e) {
      latest.current.onFailure((e as Error).message || 'WebGL is not available');
      return;
    }
    engineRef.current = engine;
    // the theme of the window the graph is drawn in, now and as it changes (a panel window can show its own)
    const offTheme = onThemeFor(() => hostRef.current, (v) => engine.setPalette(graphPaletteOf(v.compiled)));
    return () => {
      offTheme();
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => engineRef.current?.setFit(props.fitPx), [props.fitPx]);
  useEffect(() => engineRef.current?.setLayoutAspect(props.layoutAspect), [props.layoutAspect]);
  useEffect(() => engineRef.current?.setFrame(props.frame ?? 'orbit'), [props.frame]);
  useEffect(() => engineRef.current?.setCompass(props.compass?.current ?? null), [props.compass]);
  useEffect(() => {
    const z = latest.current.zoom;
    if (z?.seq) engineRef.current?.zoomBy(z.dir);
  }, [props.zoom?.seq]);
  useEffect(() => engineRef.current?.setReducedMotion(props.reducedMotion), [props.reducedMotion]);
  useEffect(() => engineRef.current?.setData(props.data), [props.data]);
  const calloutId = props.callout?.nodeId;
  useEffect(() => engineRef.current?.setCallout(calloutId ? calloutRef.current : null, calloutId, latest.current.callout?.avoid), [calloutId, props.data]);
  useEffect(() => engineRef.current?.setFrameAvoid(props.frameAvoid ?? []), [props.frameAvoid]);
  useEffect(() => engineRef.current?.setPaused(!!props.paused), [props.paused]);
  useEffect(() => engineRef.current?.setHighlight(props.highlight), [props.highlight, props.data]);
  useEffect(() => engineRef.current?.setAutoRotate(props.autoRotate), [props.autoRotate]);
  useEffect(() => engineRef.current?.selectById(props.selectedId), [props.selectedId, props.data]);
  useEffect(() => engineRef.current?.focusCommunity(props.focusCommunity), [props.focusCommunity, props.data]);
  useEffect(() => {
    if (props.resetKey) engineRef.current?.resetView();
  }, [props.resetKey]);
  // Live Activity: the marks only when what they show changes; their hover lines whenever they are refreshed
  useEffect(() => engineRef.current?.setActivity(latest.current.activity), [props.activity?.stamp, props.activity?.windowSec, props.data]);
  useEffect(() => engineRef.current?.setActivityTips(latest.current.activity?.tips), [props.activity]);
  useEffect(() => engineRef.current?.setActivityFocus(latest.current.activityFocus), [props.activityFocus, props.data]);
  useEffect(() => {
    const f = latest.current.follow;
    if (f) engineRef.current?.lookAt(f.nodeId);
  }, [props.follow?.seq]);

  return (
    <>
      <div
        ref={hostRef}
        className={`core-host ${props.variant ?? 'core'}`}
        tabIndex={0}
        role="region"
        aria-roledescription="3D graph"
        aria-label={`${props.label}. Drag or use the arrow keys to orbit, plus and minus to zoom, R to reset, Escape to clear the selection.`}
      />
      {props.callout ? (
        <div ref={calloutRef} className="core-callout" hidden>
          {props.callout.content}
        </div>
      ) : null}
    </>
  );
}
