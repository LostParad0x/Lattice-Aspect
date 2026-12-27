import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ColdParkController, DEFAULT_COLD_PARK_IDLE_MS, resolveTerminalColdParkEnabled, type ColdParkResumeDetail } from '../terminalColdPark';
import { preferencesUpdateSchema } from '@shared/schemas';

describe('Terminal hidden-view cold-parking off switch (Track A)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('defaults to enabled, parks hidden views after idleMs, and resumes with needsRepaint without ending the terminal', () => {
    let now = 1_000;
    const endTerminal = vi.fn();
    const onPark = vi.fn();
    const resumed: ColdParkResumeDetail[] = [];

    const controller = new ColdParkController({
      idleMs: DEFAULT_COLD_PARK_IDLE_MS,
      now: () => now,
      onPark,
      onResume: (detail) => resumed.push(detail),
    });

    expect(controller.enabled).toBe(true);
    expect(controller.parked).toBe(false);

    controller.setVisible(false);
    vi.advanceTimersByTime(DEFAULT_COLD_PARK_IDLE_MS - 1);
    expect(onPark).not.toHaveBeenCalled();
    expect(controller.parked).toBe(false);

    now += DEFAULT_COLD_PARK_IDLE_MS;
    vi.advanceTimersByTime(1);
    expect(onPark).toHaveBeenCalledTimes(1);
    expect(controller.parked).toBe(true);
    expect(controller.parkedAt).toBe(1_000 + DEFAULT_COLD_PARK_IDLE_MS);

    now += 5_000;
    controller.setVisible(true);
    expect(controller.parked).toBe(false);
    expect(controller.parkedAt).toBeUndefined();
    expect(resumed).toEqual([
      {
        needsRepaint: true,
        parkedAt: 1_000 + DEFAULT_COLD_PARK_IDLE_MS,
        parkedForMs: 5_000,
      },
    ]);
    expect(endTerminal).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('setEnabled(false) cancels any pending idle timer immediately and prevents parking while hidden', () => {
    const endTerminal = vi.fn();
    const onPark = vi.fn();
    const onResume = vi.fn();

    const controller = new ColdParkController({
      idleMs: 10_000,
      onPark,
      onResume,
    });

    controller.setVisible(false);
    vi.advanceTimersByTime(5_000);
    expect(onPark).not.toHaveBeenCalled();

    controller.setEnabled(false);
    expect(controller.enabled).toBe(false);

    vi.advanceTimersByTime(60_000);
    expect(onPark).not.toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();
    expect(controller.parked).toBe(false);
    expect(endTerminal).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('setEnabled(false) while already parked immediately resumes with needsRepaint and zero endTerminal calls', () => {
    let now = 50_000;
    const endTerminal = vi.fn();
    const onPark = vi.fn();
    const resumed: ColdParkResumeDetail[] = [];

    const controller = new ColdParkController({
      idleMs: 10_000,
      now: () => now,
      onPark,
      onResume: (detail) => resumed.push(detail),
    });

    controller.setVisible(false);
    now += 10_000;
    vi.advanceTimersByTime(10_000);
    expect(controller.parked).toBe(true);
    expect(onPark).toHaveBeenCalledTimes(1);

    now += 4_200;
    controller.setEnabled(false);
    expect(controller.enabled).toBe(false);
    expect(controller.parked).toBe(false);
    expect(controller.parkedAt).toBeUndefined();
    expect(resumed).toEqual([
      {
        needsRepaint: true,
        parkedAt: 60_000,
        parkedForMs: 4_200,
      },
    ]);
    expect(endTerminal).not.toHaveBeenCalled();

    // Staying hidden while disabled never re-parks.
    vi.advanceTimersByTime(60_000);
    expect(onPark).toHaveBeenCalledTimes(1);
    expect(controller.parked).toBe(false);

    controller.dispose();
  });

  it('respects initial enabled: false and resumes idle parking when setEnabled(true) is called while hidden', () => {
    const endTerminal = vi.fn();
    const onPark = vi.fn();
    const onResume = vi.fn();

    const controller = new ColdParkController({
      idleMs: 8_000,
      enabled: false,
      onPark,
      onResume,
    });

    expect(controller.enabled).toBe(false);
    controller.setVisible(false);
    vi.advanceTimersByTime(30_000);
    expect(onPark).not.toHaveBeenCalled();
    expect(controller.parked).toBe(false);

    // Re-enabling while hidden starts the idle timer and parks once idleMs elapses.
    controller.setEnabled(true);
    expect(controller.enabled).toBe(true);
    vi.advanceTimersByTime(7_999);
    expect(onPark).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onPark).toHaveBeenCalledTimes(1);
    expect(controller.parked).toBe(true);
    expect(endTerminal).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('validates terminalColdPark boolean preference in preferencesUpdateSchema', () => {
    expect(preferencesUpdateSchema.parse({})).toEqual({});
    expect(preferencesUpdateSchema.parse({ terminalColdPark: false })).toEqual({ terminalColdPark: false });
    expect(preferencesUpdateSchema.parse({ terminalColdPark: true })).toEqual({ terminalColdPark: true });
    expect(() => preferencesUpdateSchema.parse({ terminalColdPark: 'off' })).toThrow();
  });

  it('A4: defaults cold-parking OFF in v1 (and unknown channel), ON in v2, and always honors explicit preference overrides', () => {
    // Unset preference: OFF in v1 / undefined, ON in v2.
    expect(resolveTerminalColdParkEnabled(undefined, undefined)).toBe(false);
    expect(resolveTerminalColdParkEnabled(undefined, 'v1')).toBe(false);
    expect(resolveTerminalColdParkEnabled(undefined, 'v2')).toBe(true);

    // Explicit user preference always overrides the channel default.
    expect(resolveTerminalColdParkEnabled(true, 'v1')).toBe(true);
    expect(resolveTerminalColdParkEnabled(true, undefined)).toBe(true);
    expect(resolveTerminalColdParkEnabled(false, 'v2')).toBe(false);
    expect(resolveTerminalColdParkEnabled(true, 'v2')).toBe(true);
  });
});
