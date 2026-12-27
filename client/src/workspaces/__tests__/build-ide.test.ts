import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../dock', () => ({ dock: { switchTo: vi.fn(), createFromTemplate: vi.fn(), openTeamLayout: vi.fn() } }));
import type { WorkspaceRecord } from '@shared/workspaces';
import { MODES, modeOf, pickWorkspace } from '../modes';
import { BUILD_IDE_COMPACT, BUILD_IDE_TEAM, BUILD_IDE_TEAM_COMPACT, TEAM_COMPACT, TEMPLATES, template } from '../templates';
import { knownPanelType, panelType } from '../../panels/registry';
import { autoUiScale, effectiveScale, noteApplied, scaleMode, stepScale, textScaleOf } from '../scale';
import { verdictOf } from '../../teams/test-verdict';

/** The Build workspace redesign (2026-10-11): its compositions, the modes' choice of workspace, the automatic scale. */
const ws = (id: string, templateId: string, extra: Partial<WorkspaceRecord> = {}): WorkspaceRecord => ({ id, name: id, templateId, projectId: null, layout: null, panels: {}, createdAt: '2026-10-11T00:00:00Z', updatedAt: '2026-10-11T00:00:00Z', revision: 0, ...extra });
const mode = (id: string) => MODES.find((m) => m.id === id)!;

describe('workspace templates', () => {
  it('only name tools this build has, with a placement for every panel but the first', () => {
    for (const t of [...TEMPLATES, BUILD_IDE_TEAM, TEAM_COMPACT, BUILD_IDE_COMPACT, BUILD_IDE_TEAM_COMPACT]) {
      t.panels.forEach((p, i) => {
        expect(knownPanelType(p.type), `${t.id}: ${p.type}`).toBe(true);
        if (i) expect(p.at, `${t.id}: ${p.key}`).toBeDefined();
        if (p.at && p.at.ref !== '*') expect(t.panels.slice(0, i).some((q) => q.key === p.at!.ref), `${t.id}: ${p.key} refers to an earlier panel`).toBe(true);
      });
    }
  });
  it('Build keeps the reference: conversation, a wide editor with the terminal below, the inspector at right', () => {
    const t = template('build-ide-team')!;
    expect(t.panels.map((p) => p.type)).toEqual(['shared-conversation', 'editor', 'integration', 'team', 'tests', 'managed-requests', 'managed-activity', 'terminal']);
    const share = (k: string) => t.panels.find((p) => p.key === k)!.share!;
    // conversation .228, editor .454, inspector .318 of the docked area (the reference's own proportions)
    expect(1 - share('editor')).toBeCloseTo(0.228, 2);
    expect(share('editor') - share('changes')).toBeCloseTo(0.454, 2);
    expect(t.panels.find((p) => p.key === 'terminal')!.at).toEqual({ ref: 'editor', direction: 'below' });
    expect(t.panels.filter((p) => p.at?.ref === 'changes' && p.at.direction === 'within').map((p) => p.key)).toEqual(['tasks', 'tests', 'requests', 'runtime']);
    expect(template('build-ide')!.panels[0]!.type).toBe('conversation');
  });
  it('gives the inspector short tab titles and a Tasks view of the team board', () => {
    expect(panelType('managed-requests')!.titleFor!({})).toBe('Requests');
    expect(panelType('managed-activity')!.titleFor!({})).toBe('Runtime');
    expect(panelType('team')!.titleFor!({ view: 'tasks' })).toBe('Tasks');
    expect(panelType('team')!.parse({ teamId: 'a'.repeat(32), view: 'tasks' })).toEqual({ teamId: 'a'.repeat(32), view: 'tasks' });
    expect(panelType('team')!.resourceKey!({ teamId: 'a'.repeat(32), view: 'tasks' })).toBe(`team:${'a'.repeat(32)}:tasks`);
    expect(panelType('tests')!.parse({ teamId: 'x', taskId: 't0123abcd', extra: 1 })).toEqual({ taskId: 't0123abcd' });
  });
});

describe('workspace modes', () => {
  it('map templates to modes, leaving other workspaces outside every mode', () => {
    expect(modeOf(ws('a', 'build-ide'))?.id).toBe('build');
    expect(modeOf(ws('a', 'build'))?.id).toBe('build');
    expect(modeOf(ws('a', 'build-ide-team-compact'))?.id).toBe('build');
    expect(modeOf(ws('a', 'team-compact'))?.id).toBe('coordinate');
    expect(modeOf(ws('a', 'monitor'))?.id).toBe('monitor');
    expect(modeOf(ws('a', 'empty'))).toBeUndefined();
    expect(modeOf(undefined)).toBeUndefined();
  });
  it('open the same team’s workspace, never another team’s', () => {
    const cur = ws('t', 'team', { teamId: 'A' });
    const list = [ws('b1', 'build-ide-team', { teamId: 'B' }), ws('b2', 'build-ide-team', { teamId: 'A' }), cur];
    expect(pickWorkspace(mode('build'), list, cur, {})?.id).toBe('b2');
    expect(pickWorkspace(mode('build'), [list[0]!, cur], cur, {})).toBeUndefined();
  });
  it('prefer the current composition over an older arrangement, then the most recently shown', () => {
    const cur = ws('c', 'empty', { projectId: 'p' });
    const old = ws('old', 'build', { projectId: 'p' }), a = ws('a', 'build-ide', { projectId: 'p' }), b = ws('b', 'build-ide', { projectId: 'p' });
    expect(pickWorkspace(mode('build'), [old, a, b, cur], cur, { old: 9, a: 1, b: 2 })?.id).toBe('b');
    expect(pickWorkspace(mode('build'), [old, cur], cur, { old: 9 })?.id).toBe('old');
    expect(pickWorkspace(mode('build'), [ws('x', 'build-ide', { projectId: 'q' }), cur], cur, {})).toBeUndefined();
    // a team's Build workspace serves its project too when no team is shown
    expect(pickWorkspace(mode('build'), [ws('t', 'build-ide-team', { projectId: 'p', teamId: 'A' }), cur], cur, {})?.id).toBe('t');
  });
  it('with no team or project shown, take any workspace of the mode', () => {
    const cur = ws('c', 'empty');
    expect(pickWorkspace(mode('research'), [ws('r', 'research', { projectId: 'p' }), cur], cur, {})?.id).toBe('r');
    expect(pickWorkspace(mode('monitor'), [cur], cur, {})).toBeUndefined();
  });
});

describe('automatic interface scale', () => {
  const screen = (availWidth: number, availHeight: number) => ((globalThis as unknown as { window: unknown }).window = { screen: { availWidth, availHeight } });
  afterEach(() => { delete (globalThis as unknown as { window?: unknown }).window; });
  it('grows with the screen’s height: 1080p 100 %, 3440 x 1440 125 % (retuned from 150 %), at most 160 %', () => {
    screen(1920, 1040); expect(autoUiScale({ width: 1920, height: 1040 })).toBe(1);
    screen(3440, 1400); expect(autoUiScale({ width: 3440, height: 1400 })).toBe(1.25);
    screen(2560, 1400); expect(autoUiScale({ width: 2560, height: 1400 })).toBe(1.25);
    screen(3840, 2120); expect(autoUiScale({ width: 3840, height: 2120 })).toBe(1.6);
    // a tall, narrow screen keeps at least 1600 px of width
    screen(1920, 2400); expect(autoUiScale({ width: 1920, height: 2400 })).toBe(1.2);
  });
  it('keeps a smaller window at least 1600 x 900 of layout room, and never below 100 %', () => {
    screen(3440, 1400);
    expect(autoUiScale({ width: 1920, height: 1080 })).toBe(1.2);
    expect(autoUiScale({ width: 1280, height: 800 })).toBe(1);
  });
  it('keeps the applied scale while the window measures collapsed (minimized, hidden or covered)', () => {
    screen(3440, 1400);
    noteApplied(1.25);
    expect(autoUiScale({ width: 0, height: 0 })).toBe(1.25);
    expect(autoUiScale({ width: 160, height: 28 })).toBe(1.25);
    expect(autoUiScale({ width: 3440, height: 1400 })).toBe(1.25);
    noteApplied(1);
  });
  it('applies only until a scale is chosen', () => {
    screen(3440, 1400);
    expect(scaleMode({ uiScale: 1 })).toBe('auto');
    expect(scaleMode({ uiScale: 1.25 })).toBe('fixed');
    expect(scaleMode({ uiScale: 1, uiScaleMode: 'fixed' })).toBe('fixed');
    const max = { width: 3440, height: 1400 };
    expect(effectiveScale({ uiScale: 1 }, max)).toBe(1.25);
    expect(effectiveScale({ uiScale: 1.1, uiScaleMode: 'fixed' }, max)).toBe(1.1);
    expect(effectiveScale({ uiScale: 1.1, uiScaleMode: 'auto' }, max)).toBe(1.25);
    // a chosen 100 % stays 100 % (it never falls back to automatic because it equals the default)
    expect(effectiveScale({ uiScale: 1, uiScaleMode: 'fixed' }, max)).toBe(1);
  });
  it('steps through the presets and keeps the text size in range', () => {
    expect(stepScale(1, 1)).toBe(1.1);
    expect(stepScale(1.1, 1)).toBe(1.25);
    expect(stepScale(1.2, 1)).toBe(1.25);
    expect(stepScale(1.5, 1)).toBe(1.5);
    expect(stepScale(1.25, -1)).toBe(1.1);
    expect(stepScale(1, -1)).toBe(1);
    expect(textScaleOf({})).toBe(1);
    expect(textScaleOf({ textScale: 1.2 })).toBe(1.2);
    expect(textScaleOf({ textScale: 3 })).toBe(1);
  });
});

describe('reported test results', () => {
  it('read pass and fail from the agent’s words, and say when they do not tell', () => {
    expect(verdictOf('12/12 passed in 18.4s')).toBe('pass');
    expect(verdictOf('12 passed, 0 failed')).toBe('pass');
    expect(verdictOf('3 failed, 9 passed')).toBe('fail');
    expect(verdictOf('TypeError: x is not a function')).toBe('unknown');
    expect(verdictOf('error: cannot find module')).toBe('fail');
    expect(verdictOf('ran it')).toBe('unknown');
    expect(verdictOf(undefined)).toBe('unknown');
  });
});
