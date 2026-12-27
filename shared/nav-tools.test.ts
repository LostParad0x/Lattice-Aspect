import { describe, expect, it } from 'vitest';
import { NAV_PLACES, navItemOf, navKeep, navMove, navOrder, navSaved, navToolType, sanitizeNavTools } from './nav-tools.js';

const standard = NAV_PLACES.map((p) => p.id as string);

describe('the sidebar’s tools', () => {
  it('is the standard list until it is changed, and again once it is changed back', () => {
    expect(navOrder(undefined)).toEqual(standard);
    const changed = navKeep(navOrder(undefined), 'tool:canvas', true);
    expect(navSaved(changed)).toEqual({ order: [...standard, 'tool:canvas'], hidden: [] });
    expect(navSaved(navKeep(changed, 'tool:canvas', false))).toBeUndefined();
  });

  it('keeps a tool once, as its standard place when it has one', () => {
    expect(navItemOf('explorer')).toBe('files');
    expect(navItemOf('canvas')).toBe('tool:canvas');
    expect(navToolType('tool:canvas')).toBe('canvas');
    expect(navToolType('files')).toBeUndefined();
    const out = navKeep(navOrder(undefined), 'files', false);
    expect(navKeep(navKeep(out, 'files', true), 'files', true).filter((x) => x === 'files')).toEqual(['files']);
  });

  it('moves an entry to where another stands, both ways', () => {
    expect(navMove(['a', 'b', 'c', 'd'], 'a', 'c')).toEqual(['b', 'c', 'a', 'd']);
    expect(navMove(['a', 'b', 'c', 'd'], 'd', 'b')).toEqual(['a', 'd', 'b', 'c']);
    expect(navMove(['a', 'b'], 'x', 'b')).toEqual(['a', 'b']);
  });

  it('shows a place a later version adds, where it stands in the standard list, and never one taken out', () => {
    // a list saved before Issues existed, with Voice taken out
    const saved = { order: ['agents', 'tool:canvas', 'conversations', 'files'], hidden: standard.filter((id) => !['agents', 'conversations', 'files', 'issues'].includes(id)) };
    expect(navOrder(saved)).toEqual(['agents', 'tool:canvas', 'conversations', 'issues', 'files']);
  });

  it('may be emptied, and reads only what it understands from the file', () => {
    expect(navOrder(navSaved([]))).toEqual([]);
    expect(sanitizeNavTools(undefined)).toBeUndefined();
    expect(sanitizeNavTools({ hidden: ['agents'] })).toBeUndefined();
    expect(sanitizeNavTools({ order: ['agents', 'agents', 7, '../x', 'tool:', 'tool:canvas'], hidden: ['agents', 'voice', null] })).toEqual({ order: ['agents', 'tool:canvas'], hidden: ['voice'] });
  });
});
