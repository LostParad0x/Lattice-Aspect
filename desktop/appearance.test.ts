import { describe, expect, it } from 'vitest';
import { parseAppearance } from './policy.js';

const ok = { background: '#07050A', titleBar: '#0d0b12', symbol: '#ddd9e6' };

describe("the page's colours for its own window's frame (Theme Studio, 2026-11-20)", () => {
  it('accepts exactly three opaque #rrggbb colours, and keeps them lower case', () => {
    expect(parseAppearance(ok)).toEqual({ background: '#07050a', titleBar: '#0d0b12', symbol: '#ddd9e6' });
    expect(parseAppearance(Object.assign(Object.create(null), ok))).toEqual({ background: '#07050a', titleBar: '#0d0b12', symbol: '#ddd9e6' });
  });

  it('refuses anything else whole', () => {
    const cases: Array<[string, unknown]> = [
      ['an extra key', { ...ok, extra: '#000000' }],
      ['a window name', { ...ok, window: 'main' }],
      ['a missing key', { background: ok.background, titleBar: ok.titleBar }],
      ['3-digit hex', { ...ok, symbol: '#fff' }],
      ['alpha hex', { ...ok, background: '#07050aff' }],
      ['rgba()', { ...ok, titleBar: 'rgba(0, 0, 0, 0.5)' }],
      ['a named colour', { ...ok, titleBar: 'black' }],
      ['no #', { ...ok, background: '07050a' }],
      ['trailing text', { ...ok, background: '#07050a;' }],
      ['a newline', { ...ok, background: '#07050a\n' }],
      ['a number', { ...ok, background: 0x07050a }],
      ['an object value', { ...ok, background: { toString: () => '#07050a' } }],
      ['null', null],
      ['undefined', undefined],
      ['a string', '#07050a'],
      ['an array', [ok.background, ok.titleBar, ok.symbol]],
      ['an array with the keys', Object.assign([], ok)],
      ['a class instance', Object.assign(new (class Colours {})(), ok)],
      ['inherited keys', Object.create(ok)],
      ['an own __proto__ key', JSON.parse(`{"background":"#07050a","titleBar":"#0d0b12","symbol":"#ddd9e6","__proto__":{"x":1}}`)],
      ['a symbol key', { ...ok, [Symbol('s')]: '#000000' }],
      ['a getter', Object.defineProperty({ titleBar: ok.titleBar, symbol: ok.symbol }, 'background', { get: () => '#07050a', enumerable: true })],
      ['a hidden extra key', Object.defineProperty({ ...ok }, 'hidden', { value: '#000000', enumerable: false })],
    ];
    for (const [why, raw] of cases) expect(parseAppearance(raw), why).toBeNull();
  });
});
