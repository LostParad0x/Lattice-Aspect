import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NO_PROJECT, TeamProjectField } from '../TeamProjectField';

const other = { id: 'other', name: 'Harbor', rootPath: '/work/harbor' };
const target = { id: 'current', name: 'Guide' };
const field = (value: string, allowUnbound = true, rootPath?: string) => renderToStaticMarkup(createElement(TeamProjectField, {
  projects: [other, { ...target, rootPath }], value, allowUnbound, onChange: () => undefined,
}));

describe('team location, including a project that has no folder yet', () => {
  it.each([true, false])('keeps the selected project through folder setup (new team: %s)', allowUnbound => {
    const before = field('current', allowUnbound);
    expect(before).toMatch(/<option[^>]*selected=""[^>]*>Guide · No folder yet/);
    expect(before).toContain('Choose project folder');
    const after = field('current', allowUnbound, '/work/guide');
    expect(after).toMatch(/<option[^>]*selected=""[^>]*>Guide · \/work\/guide/);
    expect(after).not.toContain('Choose project folder');
    expect(after.includes('No project yet')).toBe(allowUnbound);
  });

  it('never displays the first folder as chosen when the target is missing or unassigned', () => {
    expect(field('missing')).toMatch(/<option[^>]*selected=""[^>]*>Project unavailable/);
    expect(field('')).toMatch(/<option[^>]*selected=""[^>]*>Choose a project/);
    expect(field(NO_PROJECT)).toMatch(/<option[^>]*selected=""[^>]*>No project yet/);
  });
});
