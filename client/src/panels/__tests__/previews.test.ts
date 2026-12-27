import { describe, expect, it } from 'vitest';
import { fileKind, MEDIA_RE, openerFor } from '../fileKinds';
import { currentPage, fitScale, modernPdfjs, pageAt, pageTops, pagesIn, paperSize, PDF_GAP, PDF_PAD, wheelZoom } from '../preview/pdf';

/** Previews in the Media panel (2026-10-27): which files open there, and the PDF reader's layout. */

describe('which files the Media panel previews', () => {
  it('opens STL, 3MF and PDF files in Media, whatever their case', () => {
    for (const name of ['part.stl', 'PLATE.3MF', 'Benchy.gcode.3mf', 'manual.PDF']) expect(openerFor(name)).toBe('media');
    expect(fileKind('part.stl')).toBe('model');
    expect(fileKind('plate.3mf')).toBe('model');
    expect(fileKind('manual.pdf')).toBe('pdf');
    // what it does not preview still opens in the Editor
    for (const name of ['part.step', 'part.obj', 'notes.md']) expect(openerFor(name)).toBe('editor');
    expect(MEDIA_RE.test('photo.png')).toBe(true);
  });
});

describe('the PDF reader', () => {
  const a4 = { w: 595.28, h: 841.89 };
  it('fits the width or the whole page into the panel', () => {
    expect(fitScale('width', a4, { w: 595.28 + PDF_PAD * 2, h: 300 })).toBeCloseTo(1);
    expect(fitScale('page', a4, { w: 2000, h: 841.89 + PDF_PAD * 2 })).toBeCloseTo(1);
    // never below 10 % or above 800 %, however small or large the panel
    expect(fitScale('width', a4, { w: 0, h: 0 })).toBeGreaterThanOrEqual(0.1);
    expect(fitScale('width', { w: 10, h: 10 }, { w: 100_000, h: 100 })).toBe(8);
  });

  it('lays the pages out in a column and finds the ones in view', () => {
    const pages = [a4, a4, { w: 841.89, h: 595.28 }, a4];
    const tops = pageTops(pages, 1);
    expect(tops).toEqual([PDF_PAD, PDF_PAD + 841.89 + PDF_GAP, PDF_PAD + 2 * (841.89 + PDF_GAP), PDF_PAD + 2 * (841.89 + PDF_GAP) + 595.28 + PDF_GAP]);
    expect(pagesIn(tops, pages, 1, 0, 100)).toEqual([0, 0]);
    // a view that starts in the gap after page 1 begins with page 2
    expect(pagesIn(tops, pages, 1, PDF_PAD + 841.89 + 2, PDF_PAD + 841.89 + 400)).toEqual([1, 1]);
    expect(pagesIn(tops, pages, 1, 900, 2000)).toEqual([1, 2]);
    expect(pagesIn(tops, pages, 1, -5000, 100_000)).toEqual([0, 3]);
    expect(pagesIn([], [], 1, 0, 100)).toEqual([0, -1]);
    expect(pageAt(tops, 0)).toBe(0);
    expect(pageAt(tops, tops[3]! + 1)).toBe(3);
  });

  it('counts the page being read: the one filling most of the view, from the first, and the last at the end', () => {
    // 30 slides (16:9) at fit width in a 520 × 1000 panel: several pages show at once
    const slides = Array.from({ length: 30 }, () => ({ w: 960, h: 540 }));
    const scale = (520 - PDF_PAD * 2) / 960;
    const tops = pageTops(slides, scale);
    const end = tops[29]! + 540 * scale + PDF_PAD;
    expect(currentPage(tops, slides, scale, 0, 1000, end)).toBe(0);
    // Next scrolls page 2's top to the view's top: page 2 is then the page being read
    expect(currentPage(tops, slides, scale, tops[1]! - PDF_PAD / 2, tops[1]! - PDF_PAD / 2 + 1000, end)).toBe(1);
    expect(currentPage(tops, slides, scale, end - 1000, end, end)).toBe(29);
    // a short document that fits whole is on its first page
    const two = [{ w: 612, h: 300 }, { w: 612, h: 300 }];
    const tops2 = pageTops(two, 1);
    expect(currentPage(tops2, two, 1, 0, 1000, tops2[1]! + 300 + PDF_PAD)).toBe(0);
    // tall pages: the one that fills more of the view
    const a4 = [{ w: 595, h: 842 }, { w: 595, h: 842 }];
    const tops3 = pageTops(a4, 1);
    expect(currentPage(tops3, a4, 1, 600, 1100, 2000)).toBe(0);
    expect(currentPage(tops3, a4, 1, 700, 1200, 2000)).toBe(1);
  });

  it('zooms with the wheel by how far it turned, within limits', () => {
    expect(wheelZoom(100, 0, 800)).toBeLessThan(1);
    expect(wheelZoom(-100, 0, 800)).toBeGreaterThan(1);
    expect(wheelZoom(-500, 0, 800)).toBeGreaterThan(wheelZoom(-100, 0, 800));
    expect(wheelZoom(-3, 1, 800)).toBeCloseTo(wheelZoom(-48, 0, 800));
    expect(wheelZoom(-100_000, 0, 800)).toBe(2);
    expect(wheelZoom(100_000, 0, 800)).toBe(0.5);
  });

  it('names the paper of a page, either way up', () => {
    expect(paperSize(595.28, 841.89)).toBe('210 × 297 mm (A4)');
    expect(paperSize(792, 612)).toBe('279 × 216 mm (Letter, landscape)');
    expect(paperSize(1000, 1000)).toBe('353 × 353 mm');
  });

  it('uses the modern pdf.js only where the browser has what it needs', () => {
    const fn = () => undefined;
    const full = { Map: { prototype: { getOrInsertComputed: fn } }, Math: { sumPrecise: fn }, Uint8Array: { fromBase64: fn }, Promise: { try: fn }, Float16Array: fn };
    expect(modernPdfjs(full)).toBe(true);
    expect(modernPdfjs({ ...full, Math: {} })).toBe(false);
    expect(modernPdfjs({ ...full, Float16Array: undefined })).toBe(false);
  });
});
