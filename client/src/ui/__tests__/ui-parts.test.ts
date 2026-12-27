import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProgressRing } from '../ProgressRing';
import { Skeleton } from '../Skeleton';

/** The shared parts of UI package 1 (2026-11-30; adapted from Beautiful UI, MIT): a progress ring and a skeleton. */
const ring = (props: Parameters<typeof ProgressRing>[0]) => renderToStaticMarkup(createElement(ProgressRing, props));
const offset = (html: string) => Number(/class="ui-ring-arc"[^>]*stroke-dashoffset="([\d.]+)"/.exec(html)?.[1]);
const dash = (html: string) => Number(/class="ui-ring-arc"[^>]*stroke-dasharray="([\d.]+)"/.exec(html)?.[1]);

describe('ProgressRing', () => {
  it('is a progressbar that says its share as a percentage, with its label', () => {
    const html = ring({ value: 0.42, label: 'Downloaded' });
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-label="Downloaded"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="100"');
    expect(html).toContain('aria-valuenow="42"');
  });
  it('draws the arc as long as the share, and clamps what is out of range', () => {
    const half = ring({ value: 0.5, label: 'x' });
    expect(offset(half)).toBeCloseTo(dash(half) / 2, 5);
    expect(offset(ring({ value: 0, label: 'x' }))).toBeCloseTo(dash(ring({ value: 0, label: 'x' })), 5);
    expect(offset(ring({ value: 1.7, label: 'x' }))).toBe(0);
    expect(ring({ value: -1, label: 'x' })).toContain('aria-valuenow="0"');
    expect(ring({ value: Number.NaN, label: 'x' })).toContain('aria-valuenow="0"');
  });
  it('is sized by its prop, coloured by the text around it, and shows a centred figure only when given one', () => {
    const html = ring({ value: 0.3, label: 'x', size: 40, figure: 3 });
    expect(html).toContain('width:40px;height:40px');
    expect(html).toContain('viewBox="0 0 40 40"');
    expect(html).toMatch(/<span class="ui-ring-num" aria-hidden="true">3<\/span>/);
    expect(html).not.toMatch(/fill="#|stroke="#/);
    expect(ring({ value: 0.3, label: 'x' })).not.toContain('ui-ring-num');
    expect(ring({ value: 0.3, label: 'x', className: 'mine' })).toContain('class="ui-ring mine"');
  });
});

describe('Skeleton', () => {
  it('is a hidden placeholder block, or a text line', () => {
    expect(renderToStaticMarkup(createElement(Skeleton, {}))).toBe('<span class="ui-skeleton" aria-hidden="true"></span>');
    expect(renderToStaticMarkup(createElement(Skeleton, { text: true }))).toContain('class="ui-skeleton text"');
  });
  it('takes its size from props or a class', () => {
    expect(renderToStaticMarkup(createElement(Skeleton, { width: 120, height: '2em' }))).toContain('style="width:120px;height:2em"');
    expect(renderToStaticMarkup(createElement(Skeleton, { className: 'wide' }))).toContain('class="ui-skeleton wide"');
  });
});
