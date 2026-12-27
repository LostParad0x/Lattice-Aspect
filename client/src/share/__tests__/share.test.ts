import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { RUNTIME_KEYS } from '@shared/runtimes';
import { backendOf, type ShapeRole } from '@shared/starters';
import { SHARE_SCHEMA, allowedGrants, fitShared, withinShared, type ShareFile } from '@shared/share';
import { useApp } from '../../store';
import { configFrom } from '../../teams/permissions';
import { sharedDraftFor } from '../../workspaces/StarterProject';
import { ShareContents } from '../ShareDialogs';

/**
 * Share a setup on the page (upgrade plan, addition D): the import dialog's teammate for a shared role starts at the
 * narrower of New team's own draft (the owner's starting point) and the file, on every runtime alike: never wider than
 * either, never Trusted, no tool group ticked (the file's are listed for the owner to tick); and what a file holds is said
 * in the words the rest of the app uses.
 */

const narrow: ShapeRole = { key: 'builder', title: 'Builder', handle: 'builder', role: 'edit', does: '', permissions: { access: 'restricted', network: 'off', approvals: 'ask' } };
const open: ShapeRole = { ...narrow, permissions: { access: 'standard', network: 'on', approvals: 'scoped' } };
const config = (key: (typeof RUNTIME_KEYS)[number], role: ShapeRole) => { const { backend } = backendOf(key); return { backend, config: configFrom(backend, { model: 'm' }, sharedDraftFor(key, role)) }; };

afterEach(() => useApp.setState({ ws: undefined }));

describe('a shared role\'s teammate', () => {
  it('starts every runtime within an open ceiling, and within a narrow one every runtime that can be kept to its folder; the others say why', () => {
    for (const key of RUNTIME_KEYS) {
      const o = config(key, open);
      expect(withinShared(o.backend, o.config, open), key).toEqual([]);
      const n = config(key, narrow), why = withinShared(n.backend, n.config, narrow);
      if (key === 'grok' || key === 'cursor') expect(why.join(' '), key).toMatch(/sandbox is not enforced on Windows, so it always reads beyond its folder/);
      else if (key === 'opencode') expect(why.join(' '), key).toMatch(/would run in Standard Local.*allows Project Restricted only/);
      else if (key === 'local-hermes') expect(why.join(' '), key).toMatch(/Local · Hermes runs as you/);
      else expect(why, key).toEqual([]);
    }
  });

  it('never starts Trusted, nor wider than the file, when the owner\'s own starting point is Standard Local, network on and Trusted', () => {
    useApp.setState({ ws: { preferences: { agentDefaults: { access: 'standard', network: 'on', approvals: 'trusted' } } } } as never);
    for (const key of RUNTIME_KEYS) {
      for (const role of [narrow, open, { ...open, permissions: { access: 'standard' as const, network: 'ask' as const, approvals: 'scoped' as const } }]) {
        const d = sharedDraftFor(key, role);
        expect(d.approvals, key).not.toBe('trusted');
        expect(d.mcp).toEqual([]);
        expect(d.locations).toEqual([]);
        const c = config(key, role), why = withinShared(c.backend, c.config, role);
        // A runtime that only offers Network On must reject a setup file with a narrower ceiling.
        if (['cursor', 'local-hermes', 'opencode'].includes(key) && role.permissions!.network !== 'on') expect(why.join(' '), key).toMatch(/its network would be On, and this file allows (?:Ask when needed|Off)/);
        else if (!['grok', 'cursor', 'local-hermes', 'opencode'].includes(key) || role !== narrow) expect(why, `${key} ${role.permissions!.network}`).toEqual([]);
      }
    }
  });

  it('keeps OpenCode at its private Standard Local, Network On floor under a shared setup file, and refuses a narrower file', () => {
    const { backend } = backendOf('opencode');
    const openDraft = sharedDraftFor('opencode', open);
    expect(openDraft).toMatchObject({ access: 'standard', network: 'on' });
    const openFit = fitShared(backend, openDraft, open);
    expect(openFit).toMatchObject({ access: 'standard', network: 'on' });
    expect(withinShared(backend, configFrom(backend, { model: 'm' }, openFit), open)).toEqual([]);

    const narrowFit = fitShared(backend, openDraft, narrow);
    expect(narrowFit).toMatchObject({ access: 'standard', network: 'on' });
    expect(withinShared(backend, configFrom(backend, { model: 'm' }, narrowFit), narrow).join(' ')).toMatch(/would run in Standard Local.*allows Project Restricted only.*network would be On.*allows Off/);
  });
});

describe('a shared role starts at the narrower of the owner’s start and the file', () => {
  const groups: ShapeRole = { ...open, permissions: { access: 'standard', network: 'on', approvals: 'scoped', grants: ['subagents', 'shell', 'plugins', 'web'] } };
  it('keeps New team’s own start where it is narrower than the file (the review’s probe: Claude stays Project Restricted, offline, asking)', () => {
    const d = sharedDraftFor('claude', groups);
    expect(d).toMatchObject({ role: 'edit', access: 'restricted', network: 'off', approvals: 'ask', grants: [] });
  });
  it('ticks no tool group a file names, the ones that act as you included; they are listed as allowed, for the owner to tick', () => {
    for (const key of ['claude', 'codex', 'antigravity'] as const) {
      const d = sharedDraftFor(key, groups);
      expect(d.grants, key).toEqual([]);
      expect(allowedGrants(backendOf(key).backend, d.access, groups, d.grants).length, key).toBeGreaterThan(0);
    }
    // with Gemini in Standard Local, the file's shell is listed, never ticked (agy runs ticked groups without asking)
    useApp.setState({ ws: { preferences: { agentDefaults: { access: 'standard', network: 'on', approvals: 'trusted' } } } } as never);
    const gemini = sharedDraftFor('antigravity', groups);
    expect(gemini).toMatchObject({ access: 'standard', network: 'on', approvals: 'scoped', grants: [] });
    expect(allowedGrants('antigravity', gemini.access, groups, gemini.grants)).toContain('shell');
  });
  it('with the owner’s own start wider than the file, the file is the limit: Standard Local, network on and Trusted become what the file allows', () => {
    useApp.setState({ ws: { preferences: { agentDefaults: { access: 'standard', network: 'on', approvals: 'trusted' } } } } as never);
    expect(sharedDraftFor('claude', narrow)).toMatchObject({ access: 'restricted', network: 'off', approvals: 'ask' });
    expect(sharedDraftFor('claude', open)).toMatchObject({ access: 'standard', network: 'on', approvals: 'scoped' });
  });
});

describe('what a file holds', () => {
  it('says each role with what it may do at most, each panel by its name, each skill with its files', () => {
    const team: ShareFile = { schema: SHARE_SCHEMA, version: 1, kind: 'team', name: 'Pair', team: { name: 'Pair', what: '', folder: 'new', folderName: 'pair', projectName: 'Pair', objective: 'Do it.', firstMessage: '', roles: [{ ...open, prefer: { runtime: 'codex', model: 'gpt-x' } }] } };
    const t = renderToStaticMarkup(createElement(ShareContents, { file: team }));
    expect(t).toContain('Builder');
    expect(t).toContain('on Codex (gpt-x)');
    expect(t).toContain('At most: Edit · Standard Local (reads beyond its folder) · network on · Within scope');
    const ws: ShareFile = { schema: SHARE_SCHEMA, version: 1, kind: 'workspace', name: 'Desk', workspace: { name: 'Desk', panels: [{ key: 'a', type: 'team', context: 'follow' }, { key: 'b', type: 'a-newer-panel', context: 'follow' }], layout: null } };
    const w = renderToStaticMarkup(createElement(ShareContents, { file: ws }));
    expect(w).toMatch(/<li[^>]*>Team<\/li>/);
    expect(w).toContain('a-newer-panel (this version doesn’t have this panel, so it shows as unavailable)');
    const skills: ShareFile = { schema: SHARE_SCHEMA, version: 1, kind: 'skills', name: 'S', skills: [{ name: 'writer', description: 'Drafts.', files: [{ path: 'SKILL.md', text: 'x' }, { path: 'scripts/a.py', text: 'y' }] }] };
    expect(renderToStaticMarkup(createElement(ShareContents, { file: skills }))).toContain('SKILL.md, scripts/a.py');
  });
});
