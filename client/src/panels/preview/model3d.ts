import { unzipSync, type Unzipped } from 'three/examples/jsm/libs/fflate.module.js';

/**
 * Reading STL and 3MF files for the Media panel's 3D preview (2026-10-27). Pure functions with no DOM, so they run in
 * the preview's worker (modelWorker.ts) and in the tests: a file's triangles come back placed, in millimetres, Z up,
 * ready to draw.
 *
 * STL: binary or ASCII. 3MF: the core specification with the production extension (objects kept in other model files
 * and named by path, as Bambu Studio, Orca Slicer and PrusaSlicer write them), build items and component transforms,
 * the model's unit, and the colours of base materials and colour groups. Textures, painted colours, beams and slices
 * are not drawn, and a slicer's modifier volumes show as plain parts. A 3MF with no model in it (a sliced plate)
 * brings back its preview picture instead.
 */

export interface ModelPart {
  /** Three floats per triangle corner, in millimetres, Z up, already placed. */
  positions: Float32Array;
  /** Linear RGB per corner, when the file colours single triangles. */
  colors?: Float32Array;
  /** One sRGB colour (#rrggbb) for the whole part, when the file gives the object one. */
  color?: string;
}

export interface ModelFile {
  format: 'stl' | '3mf';
  parts: ModelPart[];
  triangles: number;
  /** The bounding box in millimetres; absent when there is nothing to draw. */
  box?: { min: [number, number, number]; max: [number, number, number] };
  /** 3MF: the unit the file is written in (what comes back is converted to millimetres). */
  unit?: string;
  /** 3MF: how many objects its build places. */
  items?: number;
  /** 3MF: the package's preview picture, given when it holds no model (a sliced plate). */
  thumbnail?: { bytes: Uint8Array; type: string };
  /** What the preview leaves out or had to skip, in words. */
  notes: string[];
}

/** A file the preview cannot read, with the reason in words. */
export class ModelError extends Error {}

/** The most triangles the preview draws: about 360 MB of corner positions. */
export const MAX_TRIANGLES = 10_000_000;
/** The largest model part of a 3MF the preview unpacks: its text is read whole. */
export const MAX_3MF_PART_BYTES = 256 * 1024 * 1024;
/** The most placements of objects a 3MF's build and components may make (a crafted file can multiply them). */
export const MAX_PLACEMENTS = 100_000;
/** The colour of a part the file does not colour (the viewer's material uses the same). */
export const DEFAULT_COLOR = '#b9bdc6';

export function parseModel(buf: ArrayBuffer, kind: 'stl' | '3mf'): ModelFile {
  return kind === 'stl' ? parseStl(buf) : parse3mf(buf);
}

const tooMany = (n: number) => new ModelError(`It has ${n.toLocaleString('en-US')} triangles or more, more than the preview draws (${MAX_TRIANGLES.toLocaleString('en-US')}).`);

// ---------------------------------------------------------------- STL

export function parseStl(buf: ArrayBuffer): ModelFile {
  const bytes = new Uint8Array(buf);
  if (bytes.length < 15) throw new ModelError('The file is too short to be an STL.');
  const positions = isBinaryStl(bytes) ? readBinaryStl(bytes) : readAsciiStl(bytes);
  if (!positions.length) throw new ModelError('The STL holds no triangles.');
  return finish('stl', [{ positions }], []);
}

/** Binary when the size matches the triangle count in its header; ASCII when it starts with "solid" and reads as text. */
function isBinaryStl(b: Uint8Array): boolean {
  if (b.length >= 84 && 84 + new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(80, true) * 50 === b.length) return true;
  const head = b.subarray(0, Math.min(b.length, 512));
  const text = String.fromCharCode(...head).replace(/^ï»¿/, '');
  return !(/^\s*solid/i.test(text) && !head.some((c) => c < 9 || (c > 13 && c < 32)));
}

function readBinaryStl(b: Uint8Array): Float32Array {
  if (b.length < 84) throw new ModelError('The file is too short to be a binary STL.');
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = dv.getUint32(80, true);
  if (n > MAX_TRIANGLES) throw tooMany(n);
  if (84 + n * 50 > b.length) throw new ModelError(`It says it holds ${n.toLocaleString('en-US')} triangles but is too short for them (damaged, or not an STL).`);
  const out = new Float32Array(n * 9);
  // each triangle: a normal (skipped; the viewer works its own out), three corners, two attribute bytes
  for (let i = 0, o = 96; i < n; i++, o += 50) for (let k = 0; k < 9; k++) out[i * 9 + k] = dv.getFloat32(o + k * 4, true);
  return out;
}

function readAsciiStl(b: Uint8Array): Float32Array {
  const text = new TextDecoder().decode(b);
  const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi;
  const cap = MAX_TRIANGLES * 9;
  let out = new Float32Array(1 << 16);
  let n = 0;
  for (let m: RegExpExecArray | null; (m = re.exec(text)); ) {
    if (n + 3 > out.length) {
      if (out.length >= cap) throw tooMany(MAX_TRIANGLES + 1);
      const grown = new Float32Array(Math.min(out.length * 2, cap));
      grown.set(out);
      out = grown;
    }
    out[n++] = Number(m[1]);
    out[n++] = Number(m[2]);
    out[n++] = Number(m[3]);
  }
  // whole triangles only
  return out.slice(0, n - (n % 9));
}

function zeroNonFinite(a: Float32Array): number {
  let bad = 0;
  for (let i = 0; i < a.length; i++)
    if (!Number.isFinite(a[i]!)) {
      a[i] = 0;
      bad++;
    }
  return bad;
}

/** Counts the triangles and measures the box; a coordinate that is not a number (or too large for a float) is drawn at
 * zero and noted, so one bad value cannot stretch the view or the bed grid to infinity. */
function finish(format: ModelFile['format'], parts: ModelPart[], notes: string[], extra: Partial<ModelFile> = {}): ModelFile {
  let triangles = 0;
  let bad = 0;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of parts) {
    const a = p.positions;
    bad += zeroNonFinite(a);
    triangles += a.length / 9;
    for (let i = 0; i < a.length; i += 3)
      for (let k = 0; k < 3; k++) {
        const v = a[i + k]!;
        if (v < min[k]!) min[k] = v;
        if (v > max[k]!) max[k] = v;
      }
  }
  if (bad) notes.push(`${bad.toLocaleString('en-US')} coordinates were not numbers and are drawn at zero.`);
  return { format, parts, triangles, ...(triangles ? { box: { min, max } } : {}), notes, ...extra };
}

/**
 * Moves a read model so it stands on the bed: centred over the origin, its lowest point at zero (in place, in the worker,
 * so the page never walks millions of corners). The box moves with it; the size is unchanged.
 */
export function centre(model: ModelFile): ModelFile {
  const box = model.box;
  if (!box) return model;
  const d = [(box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, box.min[2]] as const;
  for (const p of model.parts) {
    const a = p.positions;
    for (let i = 0; i < a.length; i += 3) {
      a[i] = a[i]! - d[0];
      a[i + 1] = a[i + 1]! - d[1];
      a[i + 2] = a[i + 2]! - d[2];
    }
  }
  model.box = { min: [box.min[0] - d[0], box.min[1] - d[1], 0], max: [box.max[0] - d[0], box.max[1] - d[1], box.max[2] - d[2]] };
  return model;
}

// ---------------------------------------------------------------- 3MF

const MODEL_REL = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel';
const THUMBNAIL_REL = 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail';
const UNIT_MM: Record<string, number> = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };
const KEEP_PART = /^(_rels\/\.rels|3d\/.+\.model|metadata\/[^/]+\.(png|jpe?g))$/i;

/** Row-vector affine transform, as 3MF writes it: m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32. */
type Mat = number[];

interface Mesh {
  /** x, y, z per vertex. */
  v: number[];
  /** v1, v2, v3 per triangle. */
  t: number[];
  /** The property group each triangle names, once any triangle names one. */
  pid?: Array<string | undefined>;
  /** p1, p2, p3 per triangle (-1 when absent), alongside pid. */
  p?: number[];
}
interface ModelObject {
  /** model (the default), support, solidsupport, surface or other: "other" is not printed (a slicer's negative part). */
  type?: string;
  pid?: string;
  pindex?: number;
  mesh?: Mesh;
  components?: Array<{ objectId: string; path?: string; transform?: Mat }>;
}
type PropertyGroup = { colors: string[] } | { other: string };
interface ModelDoc {
  unit: string;
  objects: Map<string, ModelObject>;
  groups: Map<string, PropertyGroup>;
  build: Array<{ objectId: string; path?: string; transform?: Mat }>;
  painted: boolean;
  unsupported: Set<string>;
}

export function parse3mf(buf: ArrayBuffer): ModelFile {
  let zip: Unzipped;
  let oversized = '';
  try {
    zip = unzipSync(new Uint8Array(buf), {
      filter: (f) => {
        if (!KEEP_PART.test(f.name)) return false;
        if (f.originalSize > MAX_3MF_PART_BYTES) oversized ||= f.name;
        return f.originalSize <= MAX_3MF_PART_BYTES;
      },
    });
  } catch (err) {
    if (err instanceof RangeError) throw new ModelError('It is too large to unpack here.');
    throw new ModelError('It is not a 3MF package: it does not open as a zip archive.');
  }
  const files = new Map(Object.entries(zip).map(([name, bytes]) => [name.toLowerCase(), bytes]));
  if (oversized) throw new ModelError(`${oversized} unpacks to more than ${MAX_3MF_PART_BYTES / 1024 / 1024} MB, more than the preview reads.`);
  const rels = files.has('_rels/.rels') ? relationships(text(files.get('_rels/.rels')!)) : [];
  const relRoot = rels.find((r) => r.type === MODEL_REL)?.target;
  const rootName = relRoot ? partName(relRoot) : [...files.keys()].find((k) => /^3d\/[^/]+\.model$/.test(k));
  const notes = new Set<string>();

  const docs = new Map<string, ModelDoc | undefined>();
  const docOf = (name: string): ModelDoc | undefined => {
    if (!docs.has(name)) {
      const bytes = files.get(name);
      if (!bytes) notes.add(`The model part ${name} is missing from the package.`);
      let doc: ModelDoc | undefined;
      try {
        doc = bytes ? parseModelXml(text(bytes)) : undefined;
      } catch (err) {
        if (err instanceof ModelError) throw err;
        throw new ModelError(`${name} could not be read (${(err as Error).message}).`);
      }
      // the bytes are no longer needed once read (a large model's text and arrays are already in memory)
      files.delete(name);
      docs.set(name, doc);
    }
    return docs.get(name);
  };

  const root = rootName ? docOf(rootName) : undefined;
  const unit = root?.unit ?? 'millimeter';
  const scale = Object.hasOwn(UNIT_MM, unit) ? UNIT_MM[unit] : undefined;
  if (root && scale === undefined) notes.add(`Its unit "${root.unit}" is not one 3MF defines; it is read as millimetres.`);
  const parts: ModelPart[] = [];
  let total = 0;
  let placed = 0;
  let notPrinted = 0;
  const linear = new Map<string, [number, number, number]>();

  const bake = (o: ModelObject, doc: ModelDoc, m: Mat | undefined) => {
    const { v, t, pid, p } = o.mesh!;
    const n = t.length / 3;
    total += n;
    if (total > MAX_TRIANGLES) throw tooMany(total);
    const k = scale ?? 1;
    const vertices = v.length / 3;
    const corner = (x: number) => Number.isInteger(x) && x >= 0 && x < vertices;
    const positions = new Float32Array(n * 9);
    const own = o.pid !== undefined ? colorIn(doc, o.pid, o.pindex ?? 0) : undefined;
    const colors = pid ? new Float32Array(n * 9) : undefined;
    let w = 0;
    let skipped = 0;
    for (let i = 0; i < n; i++) {
      const c0 = t[i * 3]!;
      const c1 = t[i * 3 + 1]!;
      const c2 = t[i * 3 + 2]!;
      if (!corner(c0) || !corner(c1) || !corner(c2)) {
        skipped++;
        continue;
      }
      const group = pid?.[i] ?? o.pid;
      const first = p && p[i * 3]! >= 0 ? p[i * 3]! : (o.pindex ?? 0);
      for (let j = 0; j < 3; j++) {
        const at = w + j * 3;
        const vi = (j === 0 ? c0 : j === 1 ? c1 : c2) * 3;
        const x = v[vi]!;
        const y = v[vi + 1]!;
        const z = v[vi + 2]!;
        positions[at] = (m ? x * m[0]! + y * m[3]! + z * m[6]! + m[9]! : x) * k;
        positions[at + 1] = (m ? x * m[1]! + y * m[4]! + z * m[7]! + m[10]! : y) * k;
        positions[at + 2] = (m ? x * m[2]! + y * m[5]! + z * m[8]! + m[11]! : z) * k;
        if (colors) {
          const index = j > 0 && p![i * 3 + j]! >= 0 ? p![i * 3 + j]! : first;
          const rgb = toLinear((group !== undefined ? colorIn(doc, group, index) : undefined) ?? own ?? DEFAULT_COLOR, linear);
          colors[at] = rgb[0];
          colors[at + 1] = rgb[1];
          colors[at + 2] = rgb[2];
        }
      }
      w += 9;
    }
    if (skipped) notes.add('Some triangles name corners that do not exist; they are left out.');
    const part: ModelPart = { positions: skipped ? positions.slice(0, w) : positions };
    if (colors) part.colors = skipped ? colors.slice(0, w) : colors;
    else if (own) part.color = own;
    if (part.positions.length) parts.push(part);
  };

  const place = (docName: string, objectId: string, m: Mat | undefined, depth: number) => {
    if (depth > 32) return void notes.add('Its components nest more than 32 deep (a loop?); the rest is left out.');
    // a component used inside a component inside a component multiplies: past this many placements the rest is left out
    if (++placed > MAX_PLACEMENTS) return void notes.add(`It places more than ${MAX_PLACEMENTS.toLocaleString('en-US')} copies of its parts; the rest are left out.`);
    const doc = docOf(docName);
    const o = doc?.objects.get(objectId);
    if (!doc || !o) return void notes.add(`It refers to object ${objectId}${doc ? ` in ${docName}` : ''}, which is missing.`);
    if (o.type === 'other') return void notPrinted++;
    if (o.mesh) bake(o, doc, m);
    for (const c of o.components ?? []) place(c.path ? partName(c.path) : docName, c.objectId, compose(c.transform, m), depth + 1);
  };

  let items = 0;
  if (root && rootName) {
    const build = root.build.length ? root.build : unbuilt(root, notes);
    for (const item of build) {
      items++;
      place(item.path ? partName(item.path) : rootName, item.objectId, item.transform, 0);
    }
    if (notPrinted) notes.add(`${notPrinted.toLocaleString('en-US')} ${notPrinted === 1 ? 'part is' : 'parts are'} not printed (a slicer's negative parts or modifiers) and not drawn.`);
    for (const doc of docs.values()) {
      if (doc?.painted) notes.add('Painted colours (from a slicer) are not drawn.');
      for (const what of doc?.unsupported ?? []) notes.add(`It has ${what}, which the preview does not draw.`);
    }
  }
  const extra: Partial<ModelFile> = { unit: root?.unit ?? 'millimeter', items };
  if (!parts.length) {
    const thumbnail = thumbnailOf(files, rels);
    if (!thumbnail) throw new ModelError(root ? 'The 3MF holds no triangles to draw.' : 'The package has no 3D model part (3D/3dmodel.model).');
    extra.thumbnail = thumbnail;
    notes.add('It holds no 3D model, only its preview picture (a sliced plate for a printer, for example).');
  }
  return finish('3mf', parts, [...notes], extra);
}

/** Without a build section (not allowed, but seen), every object no other object uses is placed where it stands. */
function unbuilt(doc: ModelDoc, notes: Set<string>): ModelDoc['build'] {
  const used = new Set<string>();
  for (const o of doc.objects.values()) for (const c of o.components ?? []) if (!c.path) used.add(c.objectId);
  const out = [...doc.objects.keys()].filter((id) => !used.has(id)).map((objectId) => ({ objectId }));
  if (out.length) notes.add('It has no build section; every object is shown where it is defined.');
  return out;
}

function compose(inner: Mat | undefined, outer: Mat | undefined): Mat | undefined {
  if (!inner) return outer;
  if (!outer) return inner;
  const r: Mat = [];
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 3; j++) {
      let s = i === 3 ? outer[9 + j]! : 0;
      for (let k = 0; k < 3; k++) s += inner[i * 3 + k]! * outer[k * 3 + j]!;
      r.push(s);
    }
  return r;
}

/** A colour group's colour (#rrggbb, checked when read); textures and other kinds of group are noted, not drawn. */
function colorIn(doc: ModelDoc, group: string, index: number): string | undefined {
  const g = doc.groups.get(group);
  if (!g) return undefined;
  if ('other' in g) return void doc.unsupported.add(g.other);
  return g.colors[index] || undefined;
}

const hexColor = (s: string | undefined) => (s && /^#[\da-f]{6}([\da-f]{2})?$/i.test(s.trim()) ? s.trim().slice(0, 7).toLowerCase() : '');

function toLinear(hex: string, cache: Map<string, [number, number, number]>): [number, number, number] {
  let rgb = cache.get(hex);
  if (!rgb) {
    const ch = (i: number) => {
      const s = parseInt(hex.slice(i, i + 2), 16) / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    rgb = [ch(1), ch(3), ch(5)];
    cache.set(hex, rgb);
  }
  return rgb;
}

/** The package's own thumbnail, else a plate picture (Bambu Studio's plate_N.png, then its small copy), else another
 * picture, never one of a slicer's working images (the object-picking map, the top view, the unlit render). */
function thumbnailOf(files: Map<string, Uint8Array>, rels: Array<{ target: string; type: string }>): ModelFile['thumbnail'] {
  const named = rels.find((r) => r.type === THUMBNAIL_REL)?.target;
  const pictures = [...files.keys()].filter((k) => k.startsWith('metadata/')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const rank = (k: string) => (/\/plate_\d+\.png$/.test(k) ? 0 : /\/plate_\d+_small\.png$/.test(k) ? 1 : /\/thumbnail\.(png|jpe?g)$/.test(k) ? 2 : /\/(pick|top|plate_no_light)_/.test(k) ? 9 : 3);
  const names = [...(named ? [partName(named)] : []), ...pictures.filter((k) => rank(k) < 9).sort((a, b) => rank(a) - rank(b))];
  for (const name of names) {
    const bytes = files.get(name);
    if (bytes?.length) return { bytes: bytes.slice(), type: /\.png$/.test(name) ? 'image/png' : 'image/jpeg' };
  }
  return undefined;
}

// ---------------------------------------------------------------- the XML the preview needs

/** A tag (prefix dropped), or a comment, declaration or CDATA section to skip. The attribute text is matched one
 * character or one quoted value at a time and never runs past a "<" (which XML does not allow there), so a tag that
 * never closes costs a pass to the next tag, not a backtracking storm or a scan to the end of the file. */
const TAG = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<![^<>]*>|<(\/?)(?:[\w.-]+:)?([\w.-]+)((?:[^<>"']|"[^"<]*"|'[^'<]*')*)>/g;
const ATTR = /(?:[\w.-]+:)?([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITIES = new Map(Object.entries({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }));

const text = (bytes: Uint8Array) => {
  try {
    return new TextDecoder().decode(bytes);
  } catch {
    throw new ModelError('A model part is too large to read as text.');
  }
};

function unescapeXml(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, e: string) => {
    if (e[0] !== '#') return ENTITIES.get(e) ?? all;
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

function attrs(s: string): Record<string, string> {
  // no prototype: an attribute named __proto__ or constructor is only ever an attribute
  const out: Record<string, string> = Object.create(null);
  ATTR.lastIndex = 0;
  for (let a: RegExpExecArray | null; (a = ATTR.exec(s)); ) out[a[1]!] = unescapeXml(a[2] ?? a[3] ?? '');
  return out;
}

/** An OPC part name as the package map keys it: no leading slash, percent-decoded, lower case. */
function partName(p: string): string {
  let s = p.replace(/\\/g, '/').replace(/^\/+/, '');
  try {
    s = decodeURIComponent(s);
  } catch {
    // kept as written
  }
  return s.toLowerCase();
}

function relationships(xml: string): Array<{ target: string; type: string }> {
  const out: Array<{ target: string; type: string }> = [];
  TAG.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = TAG.exec(xml)); ) {
    if (m[2] !== 'Relationship' || m[1]) continue;
    const a = attrs(m[3] ?? '');
    if (a.Target) out.push({ target: a.Target, type: a.Type ?? '' });
  }
  return out;
}

const transformOf = (s: string | undefined): Mat | undefined => {
  const n = s?.trim().split(/\s+/).map(Number);
  return n && n.length === 12 && n.every(Number.isFinite) ? n : undefined;
};

/** One model part: its unit, objects (meshes and components), colour groups and build. Vertices and triangles, which are
 * almost all of a large file, are read without building an object per element. */
export function parseModelXml(xml: string): ModelDoc {
  const doc: ModelDoc = { unit: 'millimeter', objects: new Map(), groups: new Map(), build: [], painted: false, unsupported: new Set() };
  let object: ModelObject | undefined;
  let mesh: Mesh | undefined;
  let group: string[] | undefined;
  let inBuild = false;
  TAG.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = TAG.exec(xml)); ) {
    const name = m[2];
    if (!name) continue;
    if (m[1]) {
      if (name === 'object') object = mesh = undefined;
      else if (name === 'mesh') mesh = undefined;
      else if (name === 'basematerials' || name === 'colorgroup') group = undefined;
      else if (name === 'build') inBuild = false;
      continue;
    }
    const raw = m[3] ?? '';
    if (name === 'vertex') {
      if (!mesh) continue;
      let x = NaN;
      let y = NaN;
      let z = NaN;
      ATTR.lastIndex = 0;
      for (let a: RegExpExecArray | null; (a = ATTR.exec(raw)); ) {
        const value = Number(a[2] ?? a[3]);
        if (a[1] === 'x') x = value;
        else if (a[1] === 'y') y = value;
        else if (a[1] === 'z') z = value;
      }
      mesh.v.push(Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0, Number.isFinite(z) ? z : 0);
      continue;
    }
    if (name === 'triangle') {
      if (!mesh) continue;
      let v1 = -1;
      let v2 = -1;
      let v3 = -1;
      let pid: string | undefined;
      let p1 = -1;
      let p2 = -1;
      let p3 = -1;
      ATTR.lastIndex = 0;
      for (let a: RegExpExecArray | null; (a = ATTR.exec(raw)); ) {
        const value = a[2] ?? a[3] ?? '';
        switch (a[1]) {
          case 'v1': v1 = Number(value); break;
          case 'v2': v2 = Number(value); break;
          case 'v3': v3 = Number(value); break;
          case 'pid': pid = value; break;
          case 'p1': p1 = Number(value); break;
          case 'p2': p2 = Number(value); break;
          case 'p3': p3 = Number(value); break;
          case 'paint_color': doc.painted = true; break;
        }
      }
      if (!mesh.pid && (pid !== undefined || p1 >= 0)) {
        const before = mesh.t.length / 3;
        mesh.pid = new Array<string | undefined>(before).fill(undefined);
        mesh.p = new Array<number>(before * 3).fill(-1);
      }
      mesh.t.push(v1, v2, v3);
      if (mesh.pid) {
        mesh.pid.push(pid);
        mesh.p!.push(Number.isInteger(p1) ? p1 : -1, Number.isInteger(p2) ? p2 : -1, Number.isInteger(p3) ? p3 : -1);
      }
      continue;
    }
    const a = attrs(raw);
    const closed = /\/\s*$/.test(raw);
    switch (name) {
      case 'model':
        doc.unit = (a.unit ?? 'millimeter').toLowerCase();
        break;
      case 'object': {
        const pindex = a.pindex !== undefined ? Number(a.pindex) : undefined;
        object = { ...(a.type ? { type: a.type.toLowerCase() } : {}), ...(a.pid !== undefined ? { pid: a.pid } : {}), ...(pindex !== undefined && Number.isInteger(pindex) ? { pindex } : {}) };
        if (a.id !== undefined) doc.objects.set(a.id, object);
        if (closed) object = undefined;
        break;
      }
      case 'mesh':
        if (object && !closed) mesh = object.mesh = { v: [], t: [] };
        break;
      case 'component':
        if (object && a.objectid !== undefined) (object.components ??= []).push({ objectId: a.objectid, ...(a.path ? { path: a.path } : {}), ...(transformOf(a.transform) ? { transform: transformOf(a.transform) } : {}) });
        break;
      case 'build':
        inBuild = !closed;
        break;
      case 'item':
        if (inBuild && a.objectid !== undefined) doc.build.push({ objectId: a.objectid, ...(a.path ? { path: a.path } : {}), ...(transformOf(a.transform) ? { transform: transformOf(a.transform) } : {}) });
        break;
      case 'basematerials':
      case 'colorgroup':
        group = [];
        if (a.id !== undefined) doc.groups.set(a.id, { colors: group });
        if (closed) group = undefined;
        break;
      case 'base':
        group?.push(hexColor(a.displaycolor));
        break;
      case 'color':
        group?.push(hexColor(a.color));
        break;
      case 'texture2dgroup':
        if (a.id !== undefined) doc.groups.set(a.id, { other: 'textures' });
        break;
      case 'compositematerials':
        if (a.id !== undefined) doc.groups.set(a.id, { other: 'mixed materials' });
        break;
      case 'multiproperties':
        if (a.id !== undefined) doc.groups.set(a.id, { other: 'layered materials' });
        break;
      case 'beamlattice':
        doc.unsupported.add('beam lattices');
        break;
      case 'slicestack':
        doc.unsupported.add('slices');
        break;
    }
  }
  return doc;
}
