import { describe, expect, it } from 'vitest';
import { canCreateIn, type FileRoot } from '../api';

describe('where the Explorer offers New file (2026-10-22)', () => {
  const vault = (writable?: string[]): FileRoot => ({ id: 'vault', label: 'Vault', path: 'C:\\v', readOnly: !writable?.length, kind: 'vault', ...(writable ? { writable } : {}) });
  it('anywhere in a writable project, nowhere in a read-only root', () => {
    expect(canCreateIn({ id: 'project:p', label: 'P', path: 'C:\\p', readOnly: false, kind: 'project' }, '')).toBe(true);
    expect(canCreateIn(vault(), '03 - Projects')).toBe(false);
    expect(canCreateIn(undefined, '')).toBe(false);
  });
  it('in the vault only inside a chosen folder, never at its top or under a dot-folder', () => {
    const v = vault(['03 - Projects']);
    expect(canCreateIn(v, '03 - Projects')).toBe(true);
    expect(canCreateIn(v, '03 - projects/Sub')).toBe(true);
    expect(canCreateIn(v, '')).toBe(false);
    expect(canCreateIn(v, '05 - Timeline')).toBe(false);
    expect(canCreateIn(v, '03 - Projects Old')).toBe(false);
    expect(canCreateIn(v, '03 - Projects/.obsidian')).toBe(false);
  });
});
