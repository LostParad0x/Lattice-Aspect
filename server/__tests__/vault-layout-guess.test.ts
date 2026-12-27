import { describe, expect, it } from 'vitest';
import { bareName, defaultReadPreview, guessVaultLayout, vaultFolderRole, vaultSetupSaveSchema } from '../../shared/vault-setup.js';
import { DEFAULT_VAULT_LAYOUT as DEFAULT_AREAS, classifyVaultPath } from '../../shared/vault-areas.js';
import { DEFAULT_VAULT_LAYOUT as DEFAULT_READING } from '../vault/layout.js';
import { STARTER_LAYOUT, starterAreas } from '../vault/starter.js';

/**
 * Vault settings' pure parts (upgrade plan 2.6, 2026-11-10): the layout guessed from a vault's top-level folder names
 * (offered, never applied by itself), and what an agent reads by default under a layout, shown before it is saved.
 */

const OWNER_TOP = ['00 - Start Here', '01 - Personal', '02 - AI and Agents', '03 - Projects', '04 - Decisions', '05 - Timeline', '80 - Agent Intake', '90 - Archive'];

describe('the names the guess compares', () => {
  it('drops number prefixes, symbols, case and "-" or "_", and knows each role by its usual names', () => {
    expect(bareName('03 - Projects')).toBe('projects');
    expect(bareName('10_Projects')).toBe('projects');
    expect(bareName('1. Daily Notes')).toBe('daily notes');
    expect(bareName('📁 Start-Here')).toBe('start here');
    expect(bareName('Start Here.md', { note: true })).toBe('start here');
    expect(bareName('2026')).toBe('2026');
    expect(vaultFolderRole('02 - AI and Agents')).toEqual({ role: 'agents', rank: 0 });
    expect(vaultFolderRole('Journal')?.role).toBe('timeline');
    expect(vaultFolderRole('ADRs')?.role).toBe('decisions');
    expect(vaultFolderRole('80 - Agent Intake')).toBeUndefined();
    expect(vaultFolderRole('Resources')).toBeUndefined();
  });
});

describe('the guess', () => {
  it('reads the first owner’s layout back from its folder names, with the start folder’s notes as essentials', () => {
    const g = guessVaultLayout({ folders: OWNER_TOP, inside: { '00 - Start Here': ['Home.md', 'Current Context.md', 'notes.txt'] } });
    expect(g.layouts.reading).toEqual({ projects: DEFAULT_READING.projects, decisions: DEFAULT_READING.decisions, timeline: DEFAULT_READING.timeline, essentials: ['00 - Start Here/Home.md', '00 - Start Here/Current Context.md'] });
    // the areas: the default's folders exactly (the one note, Global Decisions.md, cannot be guessed from names)
    expect(g.layouts.areas.projects).toEqual(DEFAULT_AREAS.projects);
    expect(g.layouts.areas.essentials).toEqual(DEFAULT_AREAS.essentials.filter((e) => !e.path.endsWith('.md')));
    expect(g.matched.map((m) => [m.role, m.name])).toEqual([['start', '00 - Start Here'], ['personal', '01 - Personal'], ['agents', '02 - AI and Agents'], ['projects', '03 - Projects'], ['decisions', '04 - Decisions'], ['timeline', '05 - Timeline']]);
    expect(g.unmatched).toEqual([]);
    expect(g.summary).toContain('“03 - Projects” as projects');
  });

  it('reads a starter vault back as the layouts it was saved with', () => {
    const g = guessVaultLayout({ folders: ['Timeline', 'Projects', 'Decisions'], notes: ['Start Here.md'] });
    expect(g.layouts.reading).toEqual(STARTER_LAYOUT);
    expect(g.layouts.areas).toEqual(starterAreas());
    expect(g.matched.find((m) => m.role === 'start')).toEqual({ role: 'start', name: 'Start Here.md' });
    expect(g.unmatched).toEqual(['personal', 'agents']);
  });

  it('guesses a journal-style vault with other names and says what nothing matched', () => {
    const g = guessVaultLayout({ folders: ['Areas', 'Resources', '10 Projects', 'Journal', 'Daily Notes', 'Archive', 'Decision Log'], notes: ['Home.md', 'Ideas.md'] });
    expect(g.layouts.reading).toEqual({ projects: '10 Projects', decisions: 'Decision Log', timeline: 'Journal', essentials: ['Home.md'] });
    expect(g.layouts.areas).toEqual({ essentials: [{ path: 'Home.md', part: 'shared' }], projects: [{ folder: '10 Projects' }, { folder: 'Decision Log', suffix: ' Decisions' }] });
    // "Journal" is a better name for the timeline than "Daily Notes"; one folder per role
    expect(g.matched.filter((m) => m.role === 'timeline')).toEqual([{ role: 'timeline', name: 'Journal' }]);
    expect(g.summary).toMatch(/Nothing matched personal, agents\./);
  });

  it('an empty vault: nothing to guess from, every folder none and no essentials', () => {
    const g = guessVaultLayout({ folders: [] });
    expect(g.layouts).toEqual({ reading: { projects: null, decisions: null, timeline: null, essentials: [] }, areas: { essentials: [], projects: [] } });
    expect(g.matched).toEqual([]);
    expect(g.summary).toMatch(/no folders at its top level yet/);
  });

  it('a vault whose names match no role says so, and offers nothing an agent could read', () => {
    const g = guessVaultLayout({ folders: ['Recipes', 'Travel', '2026'] });
    expect(g.layouts.areas).toEqual({ essentials: [], projects: [] });
    expect(g.summary).toMatch(/^No folder name matched a role/);
  });

  it('is pure: the same names in any order give the same guess, and a name with a slash is never a folder', () => {
    const a = guessVaultLayout({ folders: ['Projects', 'Journal', 'a/b'] }), b = guessVaultLayout({ folders: ['Journal', 'a/b', 'Projects'] });
    expect(a).toEqual(b);
    expect(a.layouts.reading.projects).toBe('Projects');
  });
});

describe('what an agent reads by default', () => {
  it('lists the essentials by part, one line per projects folder, and the top-level folders no rule names', () => {
    const p = defaultReadPreview(DEFAULT_AREAS, OWNER_TOP);
    expect(p.everyAgent).toEqual([{ path: '00 - Start Here/', part: 'shared' }, { path: '01 - Personal/', part: 'personal' }, { path: '02 - AI and Agents/', part: 'shared' }, { path: '04 - Decisions/Global Decisions.md', part: 'shared' }]);
    expect(p.ownProject).toEqual(['03 - Projects/<project>.md and everything under 03 - Projects/<project>/', '04 - Decisions/<project> Decisions.md']);
    expect(p.notByDefault).toEqual(['05 - Timeline', '80 - Agent Intake', '90 - Archive']);
    // it agrees with the classifier the trust model decides by
    for (const f of p.notByDefault) expect(classifyVaultPath(`${f}/note.md`, DEFAULT_AREAS)).toEqual({ kind: 'other' });
  });

  it('a layout with nothing in it leaves every folder to a grant', () => {
    expect(defaultReadPreview({ essentials: [], projects: [] }, ['Projects', 'Journal'])).toEqual({ everyAgent: [], ownProject: [], notByDefault: ['Journal', 'Projects'] });
  });
});

describe('what a save may carry', () => {
  it('takes a vault, a reading layout, the areas or any of them, and refuses a key it does not know', () => {
    expect(vaultSetupSaveSchema.safeParse({ reading: { projects: 'P', decisions: null, timeline: null, essentials: [] } }).success).toBe(true);
    expect(vaultSetupSaveSchema.safeParse({ vault: { kind: 'existing', folder: 'C:\\Notes' } }).success).toBe(true);
    expect(vaultSetupSaveSchema.safeParse({ reading: { projects: 'P', decisions: null, timeline: null, essentials: [], extra: 1 } }).success).toBe(false);
    expect(vaultSetupSaveSchema.safeParse({ layout: {} }).success).toBe(false);
  });
});
