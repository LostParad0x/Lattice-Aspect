import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EntityChip, monogramOf } from '../EntityChip';
import { Meter } from '../Meter';
import { StepRing } from '../StepRing';
import { ValuePill } from '../ValuePill';
import { reducedMotion } from '../motion';

/**
 * Decisions and questions (2026-12-01, slice 2 of the agent-work experience; adapted from Beautiful UI, MIT): the four small
 * parts the decision cards write their sentence and foot with, and the motion rule their scripts follow.
 */
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe('EntityChip', () => {
  it('is a monogram disc, hidden from a screen reader, and the name', () => {
    expect(html(createElement(EntityChip, { name: 'Cone King' }))).toBe('<span class="ui-entity"><span class="ui-entity-disc" aria-hidden="true">C</span><span class="ui-entity-name">Cone King</span></span>');
  });
  it('takes the monogram from the name’s last part, skipping marks, or the one given', () => {
    expect(monogramOf('unsloth/Qwen3.8-9B-GGUF')).toBe('Q');
    expect(monogramOf('C:\\models\\gemma.gguf')).toBe('G');
    expect(monogramOf('“quoted” name')).toBe('Q');
    expect(monogramOf('---')).toBe('?');
    expect(html(createElement(EntityChip, { name: 'x', monogram: '7', className: 'mine', title: 'full name' }))).toContain('<span class="ui-entity mine" title="full name"><span class="ui-entity-disc" aria-hidden="true">7</span>');
  });
});

describe('ValuePill', () => {
  it('is a tinted pill, neutral unless a tone is given', () => {
    expect(html(createElement(ValuePill, { children: '7 days' }))).toBe('<span class="ui-value t-neutral">7 days</span>');
    expect(html(createElement(ValuePill, { tone: 'accent', children: '65,536 tokens' }))).toBe('<span class="ui-value t-accent">65,536 tokens</span>');
  });
});

describe('Meter', () => {
  it('lights as many of its three bars as the level, hides them from a screen reader and says the caller’s words', () => {
    const two = html(createElement(Meter, { level: 2, words: 'Should run here (estimate)', tone: 'info' }));
    expect(two).toBe('<span class="ui-meter t-info" data-level="2"><span class="ui-meter-bars" aria-hidden="true"><i class="on"></i><i class="on"></i><i></i></span><span class="ui-meter-words">Should run here (estimate)</span></span>');
  });
  it('clamps a level outside 0 to 3', () => {
    expect(html(createElement(Meter, { level: 9, words: 'x' }))).toContain('data-level="3"');
    expect(html(createElement(Meter, { level: -2, words: 'x' }))).toContain('data-level="0"');
    expect(html(createElement(Meter, { level: Number.NaN, words: 'x' }))).toContain('data-level="0"');
  });
});

describe('StepRing', () => {
  it('is the step’s number in a ring, its state a class, hidden from a screen reader', () => {
    expect(html(createElement(StepRing, { n: 3 }))).toBe('<span class="ui-step-ring s-todo" aria-hidden="true">3</span>');
    expect(html(createElement(StepRing, { n: 1, state: 'ok', className: 'pr-n' }))).toBe('<span class="ui-step-ring s-ok pr-n" aria-hidden="true">1</span>');
  });
});

describe('reducedMotion', () => {
  const doc = (attr: string | null, reduce: boolean) => ({ documentElement: { getAttribute: () => attr }, defaultView: { matchMedia: () => ({ matches: reduce }) } }) as unknown as Document;
  it('follows Settings’ Motion first, then the system', () => {
    expect(reducedMotion(doc('off', false))).toBe(true);
    expect(reducedMotion(doc('on', true))).toBe(false);
    expect(reducedMotion(doc(null, true))).toBe(true);
    expect(reducedMotion(doc(null, false))).toBe(false);
  });
  it('reports reduced with no document, so nothing is scheduled', () => {
    expect(reducedMotion(undefined)).toBe(true);
  });
});

describe('their rules', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '..', '..', 'styles', 'ide-refine.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  it('are in the refinement layer, and the meter and ring stop easing with reduced motion', () => {
    for (const s of ['.ui-entity', '.ui-entity-disc', '.ui-value.t-accent', '.ui-meter-bars > i.on', '.ui-step-ring.s-ok']) expect(css).toContain(s);
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/:root:not\(\[data-motion='on'\]\) :is\(\.ui-ring-arc, \.ui-meter-bars > i, \.ui-step-ring\) \{\s*transition: none;/);
    expect(css).toMatch(/:root\[data-motion='off'\] :is\(\.ui-ring-arc, \.ui-meter-bars > i, \.ui-step-ring\) \{\s*transition: none;/);
  });
});
