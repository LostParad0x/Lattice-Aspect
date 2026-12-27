// The theme audit (Theme Studio, 2026-11-20; docs/THEMES.md "Colouring a stylesheet"). Two read-only checks over the
// client's stylesheets, for whoever changes styling:
//
//   node scripts/theme-audit.mjs literals [file ...]      the colour literals each sheet still holds, by sheet
//   node scripts/theme-audit.mjs equiv <git ref> [file ...] what a change did to Signal: every declaration that differs
//                                                         from <git ref> is resolved with Signal's values on both
//                                                         sides and the colours compared, so a sweep that swaps
//                                                         literals for theme names can show it left Signal as it was
//
// It reads files and `git show`, writes nothing and starts nothing else.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'client', 'src');
const COLOR = /#[0-9a-fA-F]{3,8}\b|rgba?\(\s*[\d.]+\s*,[^()]*\)|hsla?\([^()]*\)/g;
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));

export function sheets() {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      if (statSync(file).isDirectory()) { if (name !== '__tests__') walk(file); } else if (name.endsWith('.css')) out.push(file);
    }
  };
  walk(src);
  return out.sort();
}
const rel = (file) => path.relative(src, file).replace(/\\/g, '/');

/** Every declaration of a sheet in order: its selector (with any at-rule or nesting parent), property and value. */
export function declarations(css) {
  const text = strip(css);
  const out = [];
  const stack = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && ch === '{') { stack.push(buf.trim().replace(/\s+/g, ' ')); buf = ''; continue; }
    if (depth === 0 && (ch === ';' || ch === '}')) {
      const m = /^\s*([-\w]+)\s*:([\s\S]*)$/.exec(buf);
      if (m && stack.length) out.push({ selector: stack.join(' { '), prop: m[1], value: m[2].trim().replace(/\s+/g, ' ') });
      buf = '';
      if (ch === '}') stack.pop();
      continue;
    }
    buf += ch;
  }
  return out;
}

/** The colour literals a sheet holds: in ordinary declarations, and in custom properties it defines. */
export function literalCount(css) {
  let rules = 0, defs = 0;
  for (const d of declarations(css)) {
    const n = (d.value.match(COLOR) ?? []).length;
    if (d.prop.startsWith('--')) defs += n;
    else rules += n;
  }
  return { rules, defs, total: rules + defs };
}

/* ------------------------------------------------------------------ equivalence under Signal */

const hexRgba = (h) => {
  let s = h.slice(1);
  if (s.length <= 4) s = [...s].map((c) => c + c).join('');
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16), s.length === 8 ? parseInt(s.slice(6, 8), 16) / 255 : 1];
};

export function signalValues() {
  const vars = new Map();
  const read = (file, only) => {
    for (const d of declarations(readFileSync(path.join(src, 'styles', file), 'utf8'))) if (d.prop.startsWith('--') && (!only || d.selector.split(',').some((part) => only.test(part.trim())))) vars.set(d.prop, d.value);
  };
  // the cascade for the workspace as it ships, later sheets and the bridge winning (main.tsx's import order)
  read('theme-tokens.css');
  for (const f of ['tokens.css', 'spatial.css', 'spatial-theme.css', 'ide.css', 'ide-horizon.css']) read(f, /^(:root|html\[data-shell='spatial'\])$/);
  read('ide-identity.css', /^html\[data-shell='spatial'\]\[data-identity\]$/);
  read('ide-frame.css', /^html\[data-shell='spatial'\]\[data-frame\]$/);
  read('ide-depth.css', /^html\[data-shell='spatial'\]\[data-frame\]\[data-identity\]$/);
  return vars;
}

export function resolve(value, vars, seen = 0) {
  if (seen > 12) return value;
  let out = '';
  for (let i = 0; i < value.length;) {
    if (value.startsWith('var(', i)) {
      let depth = 1, j = i + 4;
      while (j < value.length && depth) { if (value[j] === '(') depth++; else if (value[j] === ')') depth--; j++; }
      const inner = value.slice(i + 4, j - 1);
      const comma = (() => { let d = 0; for (let n = 0; n < inner.length; n++) { if (inner[n] === '(') d++; else if (inner[n] === ')') d--; else if (inner[n] === ',' && !d) return n; } return -1; })();
      const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
      const fallback = comma < 0 ? undefined : inner.slice(comma + 1).trim();
      const v = vars.get(name) ?? fallback;
      out += v === undefined ? `var(${name})` : resolve(v, vars, seen + 1);
      i = j;
    } else out += value[i++];
  }
  return out;
}

const num = (s) => {
  const t = s.trim();
  if (/^calc\(/.test(t)) {
    const body = t.slice(5, -1);
    if (!/^[\d.\s*+\-/()]+$/.test(body)) return NaN;
    try { return Function(`"use strict"; return (${body});`)(); } catch { return NaN; }
  }
  if (t.endsWith('%')) return parseFloat(t) / 100;
  return parseFloat(t);
};

/** The colours in a resolved value, as [r, g, b, a], or null where one cannot be worked out here (color-mix, a var left). */
export function colours(value) {
  const out = [];
  const re = /#[0-9a-fA-F]{3,8}\b|rgba?\(((?:[^()]|\([^()]*\))*)\)|color-mix\(|var\(/g;
  let m;
  while ((m = re.exec(value))) {
    if (m[0] === 'color-mix(' || m[0] === 'var(') { out.push(null); continue; }
    if (m[0][0] === '#') { out.push(hexRgba(m[0])); continue; }
    const [rgbPart, alphaPart] = m[1].includes('/') ? m[1].split('/') : [m[1], undefined];
    const parts = rgbPart.split(/[\s,]+/).filter(Boolean);
    const a = alphaPart !== undefined ? num(alphaPart) : parts.length > 3 ? num(parts[3]) : 1;
    const rgb = parts.slice(0, 3).map(num);
    out.push(rgb.some(Number.isNaN) || Number.isNaN(a) ? null : [...rgb, a]);
  }
  return out;
}

function compare(before, after, vars) {
  const a = colours(resolve(before, vars)), b = colours(resolve(after, vars));
  if (a.length !== b.length) return { state: 'unverified', note: `${a.length} colours became ${b.length}` };
  let worst = 0;
  for (let i = 0; i < a.length; i++) {
    if (!a[i] || !b[i]) return { state: 'unverified', note: 'a colour here is mixed or left as a name; check it by eye' };
    // what the eye gets on black and on white, whichever differs more
    for (const bg of [0, 255]) for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs((a[i][c] * a[i][3] + bg * (1 - a[i][3])) - (b[i][c] * b[i][3] + bg * (1 - b[i][3]))));
  }
  return { state: worst < 1.5 ? 'same' : worst <= 12 ? 'near' : 'shift', delta: Math.round(worst * 10) / 10 };
}

function equiv(ref, files) {
  const vars = signalValues();
  const totals = { same: 0, near: 0, shift: 0, unverified: 0 };
  for (const file of files) {
    const now = declarations(readFileSync(file, 'utf8'));
    let then;
    try {
      then = declarations(execFileSync('git', ['show', `${ref}:${path.relative(root, file).replace(/\\/g, '/')}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
    } catch {
      console.log(`${rel(file)}: not in ${ref} (a new sheet)`);
      continue;
    }
    // a declaration is paired with the one of the same selector and property before the change (the nth of each), so
    // added and removed lines elsewhere in the sheet do not shift the pairs
    const keyed = (list) => {
      const seen = new Map(), out = new Map();
      for (const d of list) {
        const k = `${d.selector}|${d.prop}`;
        const n = seen.get(k) ?? 0;
        seen.set(k, n + 1);
        out.set(`${k}|${n}`, d);
      }
      return out;
    };
    const before = keyed(then);
    const rows = [];
    let added = 0;
    for (const [k, b] of keyed(now)) {
      const a = before.get(k);
      if (!a) { added++; continue; }
      if (a.value === b.value) continue;
      const r = compare(a.value, b.value, vars);
      totals[r.state]++;
      if (r.state !== 'same') rows.push(`  ${r.state === 'near' ? '~' : r.state === 'shift' ? '!' : '?'} ${b.selector.slice(-70)} { ${b.prop} }${r.delta !== undefined ? ` Δ${r.delta}` : ''}${r.note ? ` (${r.note})` : ''}
      was ${a.value.slice(0, 150)}
      now ${b.value.slice(0, 150)}`);
    }
    if (added) rows.push(`  + ${added} declarations are new (nothing to compare them with)`);
    if (rows.length) console.log(`${rel(file)}\n${rows.join('\n')}`);
  }
  console.log(`\nUnder Signal: ${totals.same} declarations the same, ${totals.near} within 12 of 255 (~), ${totals.shift} shifted more (!), ${totals.unverified} to check by eye (?).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  const pick = (names) => (names.length ? names.map((n) => path.resolve(n)) : sheets());
  if (mode === 'literals') {
    let total = 0;
    for (const file of pick(rest)) {
      const n = literalCount(readFileSync(file, 'utf8'));
      total += n.total;
      if (n.total) console.log(`${String(n.rules).padStart(5)} in rules ${String(n.defs).padStart(4)} in definitions  ${rel(file)}`);
    }
    console.log(`${total} colour literals`);
  } else if (mode === 'equiv' && rest[0]) equiv(rest[0], pick(rest.slice(1)));
  else {
    console.log('Usage: node scripts/theme-audit.mjs literals [file ...]\n       node scripts/theme-audit.mjs equiv <git ref> [file ...]');
    process.exitCode = 1;
  }
}
