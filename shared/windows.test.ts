import { describe, expect, it } from 'vitest';
import { parsePlacement, popoutZoom, windowForm } from './windows.js';

describe('window form', () => {
  it('follows the window, not the monitor', () => {
    expect(windowForm(1920, 1080)).toBe('landscape');
    expect(windowForm(2560, 1440)).toBe('landscape');
    expect(windowForm(3840, 2160)).toBe('landscape');
    expect(windowForm(3440, 1440)).toBe('landscape');
    expect(windowForm(1080, 1920)).toBe('portrait');
    // a portrait monitor at 150 %: 1440 x 2560 device pixels are 960 x 1707 here
    expect(windowForm(960, 1707)).toBe('portrait');
    // a narrow split strip on any monitor
    expect(windowForm(600, 1300)).toBe('narrow');
    expect(windowForm(700, 400)).toBe('narrow');
    // nearly square stays landscape (no flapping while a window is dragged through square)
    expect(windowForm(1000, 1050)).toBe('landscape');
    expect(windowForm(0, 0)).toBe('landscape');
  });
});

describe('popout zoom', () => {
  it('is the window’s own scale over the zoom every same-origin window shares', () => {
    expect(popoutZoom(1.25, 1.25)).toBe(1);
    expect(popoutZoom(1, 1.25)).toBe(0.8);
    expect(popoutZoom(1.6, 1)).toBe(1.6);
    expect(popoutZoom(1.5, 0)).toBe(1.5);
    expect(popoutZoom(Number.NaN, 1)).toBe(1);
    expect(popoutZoom(9, 1)).toBe(3);
  });
});

describe('stored placement', () => {
  it('keeps a sane box, an integer display and a flag, and drops the rest', () => {
    expect(parsePlacement({ bounds: { x: -1080.4, y: 10, width: 1080, height: 1900 }, displayId: 2779098405, maximized: true, extra: 1 })).toEqual({ bounds: { x: -1080, y: 10, width: 1080, height: 1900 }, displayId: 2779098405, maximized: true });
    expect(parsePlacement({ bounds: { x: 0, y: 0, width: 800, height: 600 }, displayId: 1.5, maximized: 'yes' })).toEqual({ bounds: { x: 0, y: 0, width: 800, height: 600 } });
    for (const bad of [null, [], 'x', { bounds: null }, { bounds: { x: 0, y: 0, width: 10, height: 600 } }, { bounds: { x: 1e9, y: 0, width: 800, height: 600 } }, { bounds: { x: 0, y: 0, width: Infinity, height: 600 } }]) expect(parsePlacement(bad)).toBeUndefined();
  });
});
