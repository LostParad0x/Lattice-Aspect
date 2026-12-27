import { describe, expect, it, vi } from 'vitest';
vi.mock('../dock', async (original) => ({ ...(await original<object>()), dock: { open: vi.fn(), createFromTemplate: vi.fn() } }));
import { TOUR } from '../GettingStarted';
import { PANEL_TYPES } from '../../panels/registry';
import { TEMPLATES } from '../templates';

describe('Getting started tour (2026-10-27)', () => {
  it('has one step per feature, starts with the welcome and ends with the wrap-up', () => {
    expect(new Set(TOUR.map((s) => s.id)).size).toBe(TOUR.length);
    expect(TOUR[0]!.id).toBe('welcome');
    expect(TOUR.at(-1)!.id).toBe('done');
  });

  it('opens only tools that exist in the Panel Library, and starts from a template that exists', () => {
    const types = new Set(PANEL_TYPES.map((t) => t.type));
    for (const s of TOUR) for (const x of s.show ?? []) expect(types.has(x.type), `${s.id}: ${x.type}`).toBe(true);
    expect(TEMPLATES.some((t) => t.id === 'build-ide')).toBe(true);
  });
});
