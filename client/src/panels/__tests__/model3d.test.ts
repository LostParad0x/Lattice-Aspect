import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { centre, DEFAULT_COLOR, MAX_PLACEMENTS, MAX_TRIANGLES, ModelError, parse3mf, parseModel, parseStl } from '../preview/model3d';

/** The Media panel's 3D preview reads STL and 3MF files (2026-10-27): placed, in millimetres, Z up. */

const buf = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
const corners = (a: Float32Array) => Array.from(a, (v) => Math.round(v * 1000) / 1000);

function binaryStl(triangles: number[][], header = 'binary stl from a test'): ArrayBuffer {
  const b = new ArrayBuffer(84 + triangles.length * 50);
  const dv = new DataView(b);
  for (let i = 0; i < Math.min(80, header.length); i++) dv.setUint8(i, header.charCodeAt(i));
  dv.setUint32(80, triangles.length, true);
  triangles.forEach((t, i) => t.forEach((v, k) => dv.setFloat32(84 + i * 50 + 12 + k * 4, v, true)));
  return b;
}

const RELS = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>';
const MODEL_NS = 'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02"';
const triangleMesh = (pts: number[][], extra = '') => `<mesh><vertices>${pts.map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join('')}</vertices><triangles><triangle v1="0" v2="1" v3="2"${extra}/></triangles></mesh>`;
const package3mf = (files: Record<string, string | Uint8Array>) => buf(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === 'string' ? strToU8(v) : v]))));

describe('STL', () => {
  it('reads a binary STL, even one whose header starts with "solid"', () => {
    const tri = [0, 0, 0, 20, 0, 0, 0, 10, 5];
    for (const header of ['binary stl from a test', 'solid exported by a CAD program']) {
      const m = parseStl(binaryStl([tri, tri.map((v) => v + 1)], header));
      expect(m.triangles).toBe(2);
      expect(corners(m.parts[0]!.positions).slice(0, 9)).toEqual(tri);
      expect(m.box).toEqual({ min: [0, 0, 0], max: [21, 11, 6] });
    }
  });

  it('reads an ASCII STL (with or without a byte order mark), whole triangles only', () => {
    const text = 'solid cube\n facet normal 0 0 1\n  outer loop\n   vertex 0 0 0\n   vertex 1e1 0 0\n   vertex 0 10 2.5\n  endloop\n endfacet\n facet normal 0 0 1\n  outer loop\n   vertex 9 9 9\n';
    for (const prefix of ['', '﻿']) {
      const m = parseStl(buf(new TextEncoder().encode(prefix + text)));
      expect(m.triangles).toBe(1);
      expect(corners(m.parts[0]!.positions)).toEqual([0, 0, 0, 10, 0, 0, 0, 10, 2.5]);
    }
  });

  it('says why a file cannot be read', () => {
    expect(() => parseStl(new ArrayBuffer(10))).toThrow(ModelError);
    const short = binaryStl([[0, 0, 0, 1, 0, 0, 0, 1, 0]]);
    new DataView(short).setUint32(80, 1000, true);
    expect(() => parseStl(short)).toThrow(/too short/);
    const huge = new ArrayBuffer(84);
    new DataView(huge).setUint32(80, MAX_TRIANGLES + 1, true);
    expect(() => parseStl(huge)).toThrow(/more than the preview draws/);
    expect(() => parseStl(buf(new TextEncoder().encode('solid empty\nendsolid empty\n')))).toThrow(/no triangles/);
  });

  it('draws coordinates that are not numbers at zero, and says so', () => {
    const m = parseStl(binaryStl([[0, 0, 0, NaN, 0, 0, 0, 1, Infinity]]));
    expect(corners(m.parts[0]!.positions)).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 0]);
    expect(m.notes.join(' ')).toMatch(/2 coordinates were not numbers/);
  });
});

describe('3MF', () => {
  it('follows components into other model files by path, as Bambu Studio writes them (the same id in two files)', () => {
    const sub = (z: number) => `<?xml version="1.0"?><model unit="millimeter" ${MODEL_NS}><resources><object id="1" type="model">${triangleMesh([[0, 0, z], [10, 0, z], [0, 10, z]])}</object></resources><build/></model>`;
    const root = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" ${MODEL_NS}>
  <!-- <object id="9"> inside a comment is not an object -->
  <resources>
    <object id="2" p:UUID="00000001" type="model">
      <components>
        <component p:path="/3D/Objects/object_1.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>
        <component p:path="/3D/Objects/object_2.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 100 0 0"/>
      </components>
    </object>
  </resources>
  <build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 50 60 0" printable="1"/></build>
</model>`;
    const m = parse3mf(package3mf({ '[Content_Types].xml': '<Types/>', '_rels/.rels': RELS, '3D/3dmodel.model': root, '3D/Objects/object_1.model': sub(0), '3D/Objects/object_2.model': sub(4) }));
    expect(m.items).toBe(1);
    expect(m.triangles).toBe(2);
    // each component kept its own file's object 1, then the component's and the item's moves
    expect(corners(m.parts[0]!.positions)).toEqual([50, 60, 0, 60, 60, 0, 50, 70, 0]);
    expect(corners(m.parts[1]!.positions)).toEqual([150, 60, 4, 160, 60, 4, 150, 70, 4]);
    expect(m.box).toEqual({ min: [50, 60, 0], max: [160, 70, 4] });
    expect(m.notes).toEqual([]);
  });

  it('turns and scales with transforms and converts the unit to millimetres', () => {
    const doc = `<model unit="inch" ${MODEL_NS}><resources><object id="1">${triangleMesh([[1, 0, 0], [0, 1, 0], [0, 0, 1]])}</object></resources><build><item objectid="1" transform="0 1 0 -1 0 0 0 0 2 1 0 0"/></build></model>`;
    const m = parse3mf(package3mf({ '_rels/.rels': RELS, '3D/3dmodel.model': doc }));
    expect(m.unit).toBe('inch');
    // x' = -y + 1, y' = x, z' = 2z, then inches to millimetres
    expect(corners(m.parts[0]!.positions)).toEqual([25.4, 25.4, 0, 0, 0, 0, 25.4, 0, 50.8]);
  });

  it('draws the colours of base materials and colour groups, and an object-wide colour', () => {
    const doc = `<model ${MODEL_NS}><resources>
      <basematerials id="5"><base name="Red PLA" displaycolor="#FF0000FF"/><base name="White" displaycolor="#FFFFFF"/></basematerials>
      <m:colorgroup id="6"><m:color color="#0000FF"/></m:colorgroup>
      <object id="1" pid="5" pindex="1"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
        <triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="2" pid="5" p1="0"/><triangle v1="0" v2="1" v3="2" pid="6" p1="0"/></triangles></mesh></object>
      <object id="2" pid="5" pindex="0">${triangleMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]])}</object>
    </resources><build><item objectid="1"/><item objectid="2"/></build></model>`;
    const m = parse3mf(package3mf({ '_rels/.rels': RELS, '3D/3dmodel.model': doc }));
    const colors = corners(m.parts[0]!.colors!);
    expect(colors.slice(0, 3)).toEqual([1, 1, 1]); // no pid: the object's own (white)
    expect(colors.slice(9, 12)).toEqual([1, 0, 0]); // red
    expect(colors.slice(18, 21)).toEqual([0, 0, 1]); // the colour group's blue
    expect(m.parts[1]!.color).toBe('#ff0000');
    expect(m.parts[1]!.colors).toBeUndefined();
  });

  it('notes what it leaves out: textures, painted colours, corners that do not exist, a loop of components', () => {
    const doc = `<model ${MODEL_NS}><resources>
      <m:texture2dgroup id="7" texid="1"><m:tex2coord u="0" v="0"/></m:texture2dgroup>
      <object id="1" pid="7" pindex="0"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
        <triangles><triangle v1="0" v2="1" v3="2" paint_color="4"/><triangle v1="0" v2="1" v3="7"/></triangles></mesh></object>
      <object id="3"><components><component objectid="3"/></components></object>
    </resources><build><item objectid="1"/><item objectid="3"/></build></model>`;
    const m = parse3mf(package3mf({ '_rels/.rels': RELS, '3D/3dmodel.model': doc }));
    expect(m.triangles).toBe(1);
    expect(m.parts[0]!.color).toBeUndefined();
    const notes = m.notes.join(' ');
    expect(notes).toMatch(/textures/);
    expect(notes).toMatch(/Painted colours/);
    expect(notes).toMatch(/corners that do not exist/);
    expect(notes).toMatch(/nest more than 32 deep/);
  });

  it('gives a sliced plate (no model, only its picture) its preview picture', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const m = parse3mf(package3mf({ '_rels/.rels': '<Relationships/>', 'Metadata/plate_1.png': png, 'Metadata/plate_1.gcode': 'G28\n' }));
    expect(m.parts).toEqual([]);
    expect(m.thumbnail?.type).toBe('image/png');
    expect(Array.from(m.thumbnail!.bytes)).toEqual(Array.from(png));
    expect(m.notes.join(' ')).toMatch(/only its preview picture/);
  });

  it('leaves out parts that are not printed (Bambu Studio writes negative parts as type="other") and says so', () => {
    const sub = `<model ${MODEL_NS}><resources>
      <object id="1" type="model">${triangleMesh([[0, 0, 0], [10, 0, 0], [0, 10, 0]])}</object>
      <object id="2" type="other">${triangleMesh([[0, 0, 0], [50, 0, 0], [0, 50, 0]])}</object>
      <object id="3" type="OTHER">${triangleMesh([[0, 0, 0], [60, 0, 0], [0, 60, 0]])}</object>
    </resources><build/></model>`;
    const root = `<model ${MODEL_NS}><resources><object id="9"><components>
      <component p:path="/3D/Objects/object_1.model" objectid="1"/><component p:path="/3D/Objects/object_1.model" objectid="2"/><component p:path="/3D/Objects/object_1.model" objectid="3"/>
    </components></object></resources><build><item objectid="9"/></build></model>`;
    const m = parse3mf(package3mf({ '_rels/.rels': RELS, '3D/3dmodel.model': root, '3D/Objects/object_1.model': sub }));
    expect(m.triangles).toBe(1);
    expect(m.box).toEqual({ min: [0, 0, 0], max: [10, 10, 0] });
    expect(m.notes.join(' ')).toMatch(/2 parts are not printed/);
  });

  it('stops a crafted file whose components multiply, and never lets a name reach an object’s built-ins', () => {
    // each level uses the next ten times: 10^6 placements if nothing stopped it
    const levels = Array.from({ length: 6 }, (_, i) => `<object id="${i + 1}"><components>${`<component objectid="${i + 2}"/>`.repeat(10)}</components></object>`).join('');
    const doc = `<model unit="constructor" ${MODEL_NS}><resources>${levels}<object id="7">${triangleMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]])}</object></resources><build><item objectid="1"/></build></model>`;
    const t0 = performance.now();
    const m = parse3mf(package3mf({ '_rels/.rels': RELS, '3D/3dmodel.model': doc }));
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(m.notes.join(' ')).toMatch(new RegExp(`more than ${MAX_PLACEMENTS.toLocaleString('en-US')} copies`));
    // "constructor" is not a unit: read as millimetres, with a note
    expect(m.notes.join(' ')).toMatch(/unit "constructor" is not one 3MF defines/);
    expect(corners(m.parts[0]!.positions)).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  });

  it('zeroes a coordinate a transform pushed past what a float holds, and centres the model on the bed', () => {
    const doc = `<model ${MODEL_NS}><resources><object id="1">${triangleMesh([[1e30, 0, 0], [10, 0, 2], [0, 10, 4]])}</object></resources><build><item objectid="1" transform="1e10 0 0 0 1 0 0 0 1 0 0 0"/></build></model>`;
    const m = parse3mf(package3mf({ '_rels/.rels': RELS, '3D/3dmodel.model': doc }));
    expect(m.notes.join(' ')).toMatch(/1 coordinates were not numbers/);
    expect(Number.isFinite(m.box!.max[0])).toBe(true);
    const placed = centre(parseStl(binaryStl([[10, 20, 5, 30, 20, 5, 10, 40, 15]])));
    expect(placed.box).toEqual({ min: [-10, -10, 0], max: [10, 10, 10] });
    expect(corners(placed.parts[0]!.positions)).toEqual([-10, -10, 0, 10, -10, 0, -10, 10, 10]);
  });

  it('shows a sliced plate’s plate picture, not a slicer’s working images', () => {
    const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);
    const m = parse3mf(package3mf({ '_rels/.rels': '<Relationships/>', 'Metadata/pick_1.png': png(1), 'Metadata/plate_1_small.png': png(2), 'Metadata/plate_2.png': png(3), 'Metadata/top_2.png': png(4) }));
    expect(Array.from(m.thumbnail!.bytes)).toEqual(Array.from(png(3)));
    expect(() => parse3mf(package3mf({ '_rels/.rels': '<Relationships/>', 'Metadata/pick_1.png': png(1) }))).toThrow(/no 3D model part/);
  });

  it('reads past many tags that never close in one pass each', () => {
    const doc = `${'<a '.repeat(30_000)}<model ${MODEL_NS}><resources><object id="1">${triangleMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]])}</object></resources><build><item objectid="1"/></build></model>`;
    const t0 = performance.now();
    expect(parse3mf(package3mf({ '_rels/.rels': RELS, '3D/3dmodel.model': doc })).triangles).toBe(1);
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it('reads a damaged part in one pass: a tag that never closes costs no backtracking storm', () => {
    const doc = `<model ${MODEL_NS}><resources><object id="1">${triangleMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]])}</object></resources><build><item objectid="1"/></build></model><vertex x="1" ${'a'.repeat(200_000)}`;
    const t0 = performance.now();
    expect(parse3mf(package3mf({ '_rels/.rels': RELS, '3D/3dmodel.model': doc })).triangles).toBe(1);
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it('says why a package cannot be read', () => {
    expect(() => parse3mf(buf(new TextEncoder().encode('not a zip')))).toThrow(/does not open as a zip/);
    expect(() => parse3mf(package3mf({ 'readme.txt': 'hello' }))).toThrow(/no 3D model part/);
    const empty = `<model ${MODEL_NS}><resources/><build/></model>`;
    expect(() => parse3mf(package3mf({ '_rels/.rels': RELS, '3D/3dmodel.model': empty }))).toThrow(/no triangles/);
  });

  it('chooses the reader by kind', () => {
    expect(parseModel(binaryStl([[0, 0, 0, 1, 0, 0, 0, 1, 0]]), 'stl').format).toBe('stl');
    expect(DEFAULT_COLOR).toMatch(/^#[\da-f]{6}$/);
  });
});
