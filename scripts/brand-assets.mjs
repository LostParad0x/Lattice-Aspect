#!/usr/bin/env node
/* global requestAnimationFrame -- used only inside page.evaluate, which runs in the browser that draws */
// The Lattice Aspect brand assets, made again from their vector sources (2026-11-21; the ribbon mark since 2026-11-23;
// brand/README.md).
//
//   node scripts/brand-assets.mjs            make everything again (needs Edge or Chrome for the PNG and ICO files)
//   node scripts/brand-assets.mjs --check    say whether the text outputs are current; draws nothing, needs no browser
//
// Sources, never written here: brand/lattice-aspect-mark.svg (the ribbons with their light, for 64 px and over),
// brand/lattice-aspect-mark-small.svg (fuller ribbons, plain light, for 48 px and under) and
// brand/lattice-aspect-orbit.svg (the ring, nodes and glow that may sit behind the large mark). From them:
//   - brand/*.svg       one-colour marks (currentColor, light, dark) and the lockups with the name beside the mark
//   - brand/png/        transparent PNGs of the mark, the mark in its orbit and the lockups
//   - desktop/assets/   icon.ico and icon.png (the app, its windows, the installer), tray-on-dark.ico, tray-on-light.ico
//   - client/public/    icon-192.png, icon-512.png, apple-touch-icon.png (opaque tiles: a Home Screen has no alpha)
//   - client/index.html, client/touch.html   the favicon, inline in each page
//   - client/src/brand/mark-art.ts   the same drawings for the page's <LatticeMark> component
//   - brand/manifest.json            every file above with its role, size and SHA-256
// Raster files are drawn by a headless Edge or Chrome through playwright-core (a dev dependency): BRAND_BROWSER names
// another executable. The same sources on the same browser give the same bytes.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = process.argv.includes('--check');
const NAME = 'Lattice Aspect';
const rel = (...p) => path.join(ROOT, ...p);

/** The one-colour marks' fixed colours (Starlight and Void), and the dark surface the opaque tiles sit on (Obsidian). */
const LIGHT = '#F4EEFF', DARK = '#141022', TILE = '#0B0912';
/** The star on a light surface, where its own near-white would not show: centre and tips. */
const STAR_ON_LIGHT = ['#3A1D9E', '#241068'];
/** The gap one ribbon cuts into the ribbon under it in the one-colour marks, in the sources' 512 units. */
const GAP = { full: 13, small: 22 };
/** The name's colours in the lockups: LATTICE, then ASPECT, for a dark and for a light surface. */
const WORD = { dark: ['#F4EEFF', '#A98BFF'], light: ['#141022', '#6A3CE0'] };

/**
 * Reads one source: its box, the ribbons' own bounds, its markup, and the woven shapes in their order. A source holds
 * shapes and gradients only, every id carries the file's prefix, and every reference names an id in the same file.
 */
function parse(file, prefix, { woven = true } = {}) {
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), fail = (why) => { throw new Error(`${path.relative(ROOT, file)}: ${why}`); };
  const viewBox = /<svg[^>]*viewBox="([^"]+)"/.exec(text)?.[1] ?? fail('no viewBox');
  const bounds = /data-bounds="([^"]+)"/.exec(text)?.[1].split(' ').map(Number) ?? fail('no data-bounds');
  if (/<image|data:|<filter|href=|<text|<script|style=|'/.test(text.replace(/<!--[\s\S]*?-->/g, ''))) fail('a source holds only shapes and gradients: no image, filter, link, text, style or single quote');
  const inner = text.slice(text.indexOf('-->') + 3, text.lastIndexOf('</svg>')).split('\n').map((l) => l.trim()).filter(Boolean).join('');
  const ids = [...inner.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  for (const id of ids) if (!id.startsWith(`${prefix}-`)) fail(`id ${id} does not start with ${prefix}-`);
  for (const [, ref] of inner.matchAll(/url\(#([^)]+)\)/g)) if (!ids.includes(ref)) fail(`${ref} is referenced and is no id here`);
  const weave = [...inner.matchAll(/<path data-weave="[^"]+"(?: data-star="1")? d="([^"]+)"/g)].map((m) => m[1]);
  if (woven && weave.length < 4) fail('fewer than four woven shapes (data-weave)');
  return { viewBox, bounds, inner, prefix, weave };
}

/** A source's markup with its ids under another prefix, so several drawings can share one document. */
const reid = (art, prefix) => art.inner.split(`id="${art.prefix}-`).join(`id="${prefix}-`).split(`url(#${art.prefix}-`).join(`url(#${prefix}-`);
/** The star's own gradient replaced by two stops, for a light surface. */
const starOn = (markup, [a, b]) => {
  const re = /(<(linear|radial)Gradient id="[^"]*-star"[^>]*>)[\s\S]*?(<\/\2Gradient>)/;
  if (!re.test(markup)) throw new Error('no gradient named …-star to recolour');
  return markup.replace(re, `$1<stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/>$3`);
};

/**
 * A standalone SVG of one mark. viewBox reframes it; behind is another source drawn under it (the orbit); onLight gives
 * the star its light-surface colours; tile paints an opaque square behind everything; inner returns the markup alone.
 */
function compose(art, { prefix = art.prefix, viewBox = art.viewBox, behind, onLight = false, tile, titled = true, inner = false } = {}) {
  const [x, y, w, h] = viewBox.split(' ').map(Number);
  const mark = onLight ? starOn(reid(art, prefix), STAR_ON_LIGHT) : reid(art, prefix);
  const body = `${tile ? `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${tile}"/>` : ''}${behind ? reid(behind, `${prefix}o`) : ''}${mark}`;
  return inner ? body : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${titled ? `<title>${NAME}</title>` : ''}${body}</svg>`;
}

const pretty = (svg) => svg.replace(/></g, '>\n<').replace(/\n<(?!\/?svg)/g, '\n  <') + '\n';

/** A square frame round the ribbons with `margin` of the side left clear on the tighter axis. */
function frame(art, margin) {
  const [l, t, r, b] = art.bounds, side = Math.max(r - l, b - t) / (1 - 2 * margin), cx = (l + r) / 2, cy = (t + b) / 2;
  return [cx - side / 2, cy - side / 2, side, side].map((v) => +v.toFixed(1)).join(' ');
}

/** The one-colour mark: every woven shape in the weave's order, each cutting a gap into what lies under it. */
const weaveMask = (art, id, gap) => `<mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">${art.weave.map((d) => `<path d="${d}" fill="white" stroke="black" stroke-width="${gap}" stroke-linejoin="round" paint-order="stroke"/>`).join('')}</mask>`;
const flat = (art, fill, gap) => pretty(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${frame(art, 0.04)}"><title>${NAME}</title><defs>${weaveMask(art, 'weave', gap)}</defs><rect x="0" y="0" width="512" height="512" fill="${fill}" mask="url(#weave)"/></svg>`);

// ---- the name, drawn ---------------------------------------------------------------------------------------------------

/**
 * The lockups' letters, after the board's wide capitals with their open A: one stroke of even weight on a 100-unit cap
 * height, each letter [advance, centre line]. Drawn here as paths, so a lockup needs no font. In the interface the name
 * is always real text in the display face.
 */
const STROKE = 11;
const GLYPH = {
  L: [78, 'M 5.5 0 V 94.5 H 78'],
  A: [100, 'M 0 106 L 50 9 L 100 106'],
  T: [92, 'M 0 5.5 H 92 M 46 5.5 V 100'],
  I: [11, 'M 5.5 0 V 100'],
  C: [92, 'M 92 5.5 H 36 C 16 5.5 5.5 16 5.5 36 V 64 C 5.5 84 16 94.5 36 94.5 H 92'],
  E: [88, 'M 88 5.5 H 5.5 V 94.5 H 88 M 5.5 50 H 76'],
  S: [91, 'M 88 5.5 H 31 C 15 5.5 5.5 14 5.5 27.75 C 5.5 41.5 15 50 31 50 H 60 C 76 50 85.5 58.5 85.5 72.25 C 85.5 86 76 94.5 60 94.5 H 2'],
  P: [92, 'M 5.5 100 V 5.5 H 58 C 76 5.5 86.5 16 86.5 31.5 C 86.5 47 76 57.5 58 57.5 H 5.5'],
};
/** One letter's centre line moved to x, y and scaled by k. */
const place = (d, x, y, k) => d.replace(/([MLHVC])([^MLHVC]*)/g, (_, c, args) => {
  const n = args.trim().split(/\s+/).map(Number), out = c === 'H' ? n.map((v) => x + v * k) : c === 'V' ? n.map((v) => y + v * k) : n.map((v, i) => (i % 2 ? y : x) + v * k);
  return `${c} ${out.map((v) => +v.toFixed(1)).join(' ')} `;
}).trim();
/** A word set from x, y (the top of its capitals) at `cap` high, `gap` units between letters: its markup and its width. */
function word(text, x, y, cap, gap, colour, id) {
  const k = cap / 100, d = [];
  let at = x;
  for (const ch of text) { const [advance, line] = GLYPH[ch]; d.push(place(line, at, y, k)); at += (advance + gap) * k; }
  const width = +(at - gap * k - x).toFixed(1);
  return { width, markup: `<clipPath id="${id}"><rect x="${x - cap}" y="${y}" width="${width + 2 * cap}" height="${cap}"/></clipPath><path clip-path="url(#${id})" d="${d.join(' ')}" fill="none" stroke="${colour}" stroke-width="${+(STROKE * k).toFixed(1)}"/>` };
}

/** The mark with the name on one line beside it. */
function lockup(art, colours, onLight) {
  const a = word('LATTICE', 566, 198, 116, 34, colours[0], 'w1'), b = word('ASPECT', 566 + a.width + 104, 198, 116, 34, colours[1], 'w2');
  const width = Math.round(566 + a.width + 104 + b.width + 44);
  return pretty(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 512"><title>${NAME}</title><svg x="0" y="0" width="512" height="512" viewBox="${frame(art, 0.04)}">${compose(art, { prefix: 'la', onLight, inner: true })}</svg>${a.markup}${b.markup}</svg>`);
}
/** The mark with LATTICE over ASPECT, a rule either side of the second word. On a dark surface the mark sits in its orbit. */
function stacked(art, behind, colours, onLight) {
  const a = word('LATTICE', 580, 140, 150, 30, colours[0], 'w1'), b = word('ASPECT', 0, 0, 62, 78, colours[1], 'w2');
  const bx = +(580 + (a.width - b.width) / 2).toFixed(1), set = word('ASPECT', bx, 344, 62, 78, colours[1], 'w2'), width = Math.round(580 + a.width + 48);
  const rule = (x1, x2) => `<path d="M ${x1} 375 H ${x2}" fill="none" stroke="${colours[1]}" stroke-width="5" stroke-opacity="0.8"/>`;
  const mark = behind ? compose(art, { prefix: 'la', behind, inner: true }) : `<svg x="0" y="0" width="512" height="512" viewBox="${frame(art, 0.06)}">${compose(art, { prefix: 'la', onLight, inner: true })}</svg>`;
  return pretty(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 512"><title>${NAME}</title>${mark}${a.markup}${set.markup}${rule(580, bx - 36)}${rule(+(bx + b.width + 36).toFixed(1), +(580 + a.width).toFixed(1))}</svg>`);
}

const dataUri = (svg) => 'data:image/svg+xml,' + svg.replace(/"/g, "'").replace(/[<>#]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function artModule(full, small) {
  const obj = (a, margin, gap) => `{\n  viewBox: '${frame(a, margin)}',\n  markup: '${reid(a, '__ID__')}',\n  gap: ${gap},\n  weave: [\n${a.weave.map((d) => `    '${d}',`).join('\n')}\n  ],\n}`;
  return `// GENERATED by scripts/brand-assets.mjs from brand/lattice-aspect-mark.svg and brand/lattice-aspect-mark-small.svg.\n// Do not edit: change the SVG, then run \`node scripts/brand-assets.mjs\`.\n\n/**\n * One drawing of the mark. \`markup\` is its gradients and shapes as the source has them, every id starting __ID__ (the\n * component puts its own in). \`weave\` is the ribbons and the star, back to front, for the one-colour mark, where each\n * cuts a gap \`gap\` wide into what lies under it. Coordinates are the sources' 512 units.\n */\nexport interface MarkArt {\n  viewBox: string;\n  markup: string;\n  gap: number;\n  weave: string[];\n}\n\n/** The ribbons with their light, for 64 px and over. */\nexport const MARK_FULL: MarkArt = ${obj(full, 0.04, GAP.full)};\n\n/** Fuller ribbons, plain light and a larger star, for 48 px and under. */\nexport const MARK_SMALL: MarkArt = ${obj(small, 0.03, GAP.small)};\n\n/** The one-colour marks' fixed colours: light for a dark surface, dark for a light one. */\nexport const MARK_LIGHT = '${LIGHT}';\nexport const MARK_DARK = '${DARK}';\n`;
}

// ---- raster ----------------------------------------------------------------------------------------------------------

function browserPath() {
  const named = process.env.BRAND_BROWSER, pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const found = [named, ...pf.map((d) => path.join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe')), ...pf.map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'))].find((f) => f && fs.existsSync(f));
  if (!found) throw new Error('No Edge or Chrome found to draw the PNG files with. Name one in BRAND_BROWSER.');
  return found;
}

/**
 * A minimal PNG reader for what the browser's screenshots are: 8 bits a channel, not interlaced, RGBA (or RGB when the
 * picture has no transparent pixel, as an opaque tile). Returns RGBA, for the ICO's bitmap entries and the look every
 * picture gets before it is kept.
 */
function readPng(buf) {
  let o = 8, w = 0, h = 0, n = 4; const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString('latin1', o + 4, o + 8), data = buf.subarray(o + 8, o + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); n = data[9] === 6 ? 4 : data[9] === 2 ? 3 : 0; if (data[8] !== 8 || !n || data[12] !== 0) throw new Error('the screenshot is not 8-bit RGB or RGBA'); }
    if (type === 'IDAT') idat.push(data);
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * n, lines = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = lines.subarray(y * stride, (y + 1) * stride), prev = y ? lines.subarray((y - 1) * stride, y * stride) : undefined;
    raw.copy(line, 0, y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= n ? line[x - n] : 0, b = prev ? prev[x] : 0, c = prev && x >= n ? prev[x - n] : 0;
      if (f === 1) line[x] = (line[x] + a) & 255;
      else if (f === 2) line[x] = (line[x] + b) & 255;
      else if (f === 3) line[x] = (line[x] + ((a + b) >> 1)) & 255;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); line[x] = (line[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255; }
    }
  }
  if (n === 4) return { w, h, data: lines };
  const out = Buffer.alloc(w * h * 4, 255);
  for (let i = 0; i < w * h; i++) lines.copy(out, i * 4, i * 3, i * 3 + 3);
  return { w, h, data: out };
}

/** A Windows .ico: 256 px as PNG, smaller sizes as 32-bit bitmaps with their mask, the layout every reader takes. */
function ico(entries) {
  const images = entries.map(({ size, png }) => {
    if (size >= 256) return png;
    const { data } = readPng(png), head = Buffer.alloc(40), maskStride = Math.ceil(size / 32) * 4, xor = Buffer.alloc(size * size * 4), and = Buffer.alloc(maskStride * size);
    head.writeUInt32LE(40, 0); head.writeInt32LE(size, 4); head.writeInt32LE(size * 2, 8); head.writeUInt16LE(1, 12); head.writeUInt16LE(32, 14); head.writeUInt32LE(xor.length + and.length, 20);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const s = (y * size + x) * 4, row = size - 1 - y, d = (row * size + x) * 4;
      xor[d] = data[s + 2]; xor[d + 1] = data[s + 1]; xor[d + 2] = data[s]; xor[d + 3] = data[s + 3];
      if (data[s + 3] === 0) and[row * maskStride + (x >> 3)] |= 0x80 >> (x & 7);
    }
    return Buffer.concat([head, xor, and]);
  });
  const dir = Buffer.alloc(6 + 16 * entries.length); dir.writeUInt16LE(1, 2); dir.writeUInt16LE(entries.length, 4);
  let offset = dir.length;
  entries.forEach(({ size }, i) => {
    const e = 6 + 16 * i; dir[e] = size >= 256 ? 0 : size; dir[e + 1] = size >= 256 ? 0 : size; dir.writeUInt16LE(1, e + 4); dir.writeUInt16LE(32, e + 6); dir.writeUInt32LE(images[i].length, e + 8); dir.writeUInt32LE(offset, e + 12);
    offset += images[i].length;
  });
  return Buffer.concat([dir, ...images]);
}

// ---- outputs ---------------------------------------------------------------------------------------------------------

const SOURCES = ['brand/lattice-aspect-mark.svg', 'brand/lattice-aspect-mark-small.svg', 'brand/lattice-aspect-orbit.svg'];
const full = parse(rel(SOURCES[0]), 'la'), small = parse(rel(SOURCES[1]), 'las'), orbit = parse(rel(SOURCES[2]), 'lao', { woven: false });
const outputs = []; // { file, role, kind, data }
const add = (file, role, data, kind = 'derived') => outputs.push({ file, role, kind, text: !Buffer.isBuffer(data), data: Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8') });
/**
 * Whether the file on disk already holds this output. A text file is compared, and hashed in the manifest, with LF line
 * ends: a Windows checkout may hold the same text with CRLF (core.autocrlf), which is no difference.
 */
const lf = (buf) => Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
const current = (o) => { const file = rel(o.file); if (!fs.existsSync(file)) return false; const disk = fs.readFileSync(file); return (o.text ? lf(disk) : disk).equals(o.text ? lf(o.data) : o.data); };

const LOCKUPS = [
  ['lattice-aspect-lockup', 'mark and name on one line, for a dark surface', lockup(full, WORD.dark, false)],
  ['lattice-aspect-lockup-on-light', 'mark and name on one line, for a light surface', lockup(full, WORD.light, true)],
  ['lattice-aspect-lockup-stacked', 'mark in its orbit, LATTICE over ASPECT, for a dark surface', stacked(full, orbit, WORD.dark, false)],
  ['lattice-aspect-lockup-stacked-on-light', 'mark, LATTICE over ASPECT, for a light surface', stacked(full, undefined, WORD.light, true)],
];
add('brand/lattice-aspect-mark-mono.svg', 'one-colour mark, currentColor (inline in a page, or coloured by its host)', flat(full, 'currentColor', GAP.full));
add('brand/lattice-aspect-mark-light.svg', 'one-colour mark, light, for a dark surface', flat(full, LIGHT, GAP.full));
add('brand/lattice-aspect-mark-dark.svg', 'one-colour mark, dark, for a light surface', flat(full, DARK, GAP.full));
for (const [name, role, svg] of LOCKUPS) add(`brand/${name}.svg`, `${role} (the name drawn as paths)`, svg);
add('client/src/brand/mark-art.ts', 'the drawings the page makes the mark from', artModule(full, small));

/** The favicon, inline in each page: the small mark, which a browser tab shows at 16 px. */
const smallBox = frame(small, 0.03);
const favicon = dataUri(compose(small, { prefix: 'f', viewBox: smallBox, titled: false }));
const PAGES = ['client/index.html', 'client/touch.html'];
const ICON_LINK = /(<link\s+rel="icon"\s+href=")data:image\/svg\+xml,[^"]*(")/;
for (const page of PAGES) {
  const text = fs.readFileSync(rel(page), 'utf8');
  if (!ICON_LINK.test(text)) throw new Error(`${page}: no <link rel="icon" href="data:image/svg+xml,…"> to keep current`);
  add(page, 'the page, with the favicon inline', text.replace(ICON_LINK, (_, a, b) => `${a}${favicon}${b}`), 'page');
}

if (CHECK) {
  const stale = outputs.filter((o) => !current(o)).map((o) => o.file);
  if (stale.length) { console.error(`Not current: ${stale.join(', ')}. Run: node scripts/brand-assets.mjs`); process.exit(1); }
  console.log(`The brand's ${outputs.length} text outputs are current.`);
  process.exit(0);
}

const { chromium } = await import('playwright-core');
const browser = await chromium.launch({ executablePath: browserPath(), headless: true, args: ['--force-color-profile=srgb', '--disable-gpu'] });
const limit = setTimeout(() => { console.error('The drawing took over four minutes: stopped.'); browser.close().finally(() => process.exit(1)); }, 240_000);
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const draw = async (svg, w, h = w) => {
    await page.setViewportSize({ width: w, height: h });
    await page.setContent(`<!doctype html><style>html,body{margin:0;background:transparent}body>svg{display:block;width:${w}px;height:${h}px}</style>${svg}`);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    return page;
  };
  /**
   * One picture. There is one page, so pictures are drawn one after another, never at once: on 2026-11-21 the icon's
   * sizes were drawn together, each call resizing the page under the others, and came out cropped or empty while the
   * file was still a well-formed .ico. So every picture is also looked at before it is kept: the artwork must be there
   * and must span most of its canvas.
   */
  const shot = async (svg, w, h = w) => {
    const png = await (await draw(svg, w, h)).screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: w, height: h } });
    const { data } = readPng(png);
    let painted = 0, left = w, right = -1, top = h, bottom = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[(y * w + x) * 4 + 3] > 40) { painted++; if (x < left) left = x; if (x > right) right = x; if (y < top) top = y; if (y > bottom) bottom = y; }
    const across = (right - left + 1) / w, down = (bottom - top + 1) / h;
    if (painted < w * h * 0.06 || across < 0.55 || down < 0.55) throw new Error(`a ${w}x${h} picture came out wrong: ${painted} px painted, spanning ${Math.round(across * 100)}% across and ${Math.round(down * 100)}% down. Nothing was written.`);
    return png;
  };

  const fullSvg = compose(full, { viewBox: frame(full, 0.04) }), smallSvg = compose(small, { viewBox: smallBox });
  const inOrbit = compose(full, { behind: orbit }), onLight = compose(small, { viewBox: smallBox, onLight: true });
  for (const px of [1024, 512, 256, 128, 64]) add(`brand/png/lattice-aspect-mark-${px}.png`, `the mark, ${px} px, transparent`, await shot(fullSvg, px));
  // no 1024 px picture of the orbit: its bytes happened to hold what scripts/check-personal.mjs reads as an address
  for (const px of [512, 256]) add(`brand/png/lattice-aspect-mark-orbit-${px}.png`, `the mark in its orbit, ${px} px, transparent, for a dark surface`, await shot(inOrbit, px));
  for (const px of [48, 40, 32, 24, 20, 16]) add(`brand/png/lattice-aspect-mark-small-${px}.png`, `the small mark, ${px} px, transparent`, await shot(smallSvg, px));
  for (const [name, role, svg] of LOCKUPS) {
    const box = Number(/viewBox="0 0 (\d+) 512"/.exec(svg)[1]);
    for (const h of [512, 256]) add(`brand/png/${name}-${h}h.png`, `${role}, ${h} px high, transparent`, await shot(svg, Math.round((box * h) / 512), h));
  }

  // Windows: the app's icon (small mark to 48 px, the large one above), and the tray's on a dark and on a light taskbar
  const SMALL = [16, 20, 24, 32, 40, 48], LARGE = [64, 128, 256];
  const entries = async (svg, sizes) => { const out = []; for (const size of sizes) out.push({ size, png: await shot(svg, size) }); return out; };
  const appIcon = [...(await entries(smallSvg, SMALL)), ...(await entries(fullSvg, LARGE))];
  add('desktop/assets/icon.ico', 'the app, its installer and its shortcuts (16 to 256 px)', ico(appIcon));
  add('desktop/assets/icon.png', 'the app windows and its notifications (256 px)', appIcon.at(-1).png);
  add('desktop/assets/tray-on-dark.ico', 'the tray, on a dark taskbar (16 to 48 px)', ico(await entries(smallSvg, SMALL)));
  add('desktop/assets/tray-on-light.ico', 'the tray, on a light taskbar (16 to 48 px)', ico(await entries(onLight, SMALL)));

  // the Home Screen app through the remote door: opaque tiles (iOS paints alpha black), the mark in its orbit with room for a rounded mask
  const tile = compose(full, { behind: orbit, viewBox: '-40 -40 592 592', tile: TILE });
  add('client/public/icon-192.png', 'Home Screen tile, 192 px, opaque', await shot(tile, 192));
  add('client/public/icon-512.png', 'Home Screen tile, 512 px, opaque', await shot(tile, 512));
  add('client/public/apple-touch-icon.png', 'Home Screen tile, 180 px, opaque', await shot(tile, 180));
} finally {
  clearTimeout(limit);
  await browser.close();
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sources = SOURCES.map((file) => ({ file, role: 'source, drawn by hand', kind: 'source', text: true, data: fs.readFileSync(rel(file)) }));
const manifest = {
  name: NAME,
  made_by: 'node scripts/brand-assets.mjs',
  note: 'Sources are drawn by hand; every derived file is written by the command above and is never edited. A text file is hashed with LF line ends. Pages are listed without a hash: only their favicon link is kept current.',
  wordmark: 'the name in the lockups is drawn as paths by the command (GLYPH in scripts/brand-assets.mjs); no font is needed',
  colours: { light: LIGHT, dark: DARK, tile: TILE, 'the star on a light surface': STAR_ON_LIGHT, 'the name on a dark surface': WORD.dark, 'the name on a light surface': WORD.light },
  files: [...sources, ...outputs].filter((o) => o.kind !== 'page').map((o) => { const data = o.text ? lf(o.data) : o.data; return { path: o.file, kind: o.kind, role: o.role, bytes: data.length, sha256: sha(data) }; }),
  pages: PAGES,
};
add('brand/manifest.json', 'this list', JSON.stringify(manifest, null, 2) + '\n');
const written = [];
for (const o of outputs) {
  const file = rel(o.file);
  if (current(o)) continue;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, o.data);
  written.push(o.file);
}
console.log([`${outputs.length} brand files, ${written.length} written, ${outputs.length - written.length} already current.`, ...written.map((f) => `  ${f}`)].join('\n'));
