import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_VAULT_LAYOUT as DEFAULT_AREAS } from '@shared/vault-areas';
import { APPLIES_NEXT_START, guessVaultLayout, type ReadingLayout, type VaultSetupStatus } from '@shared/vault-setup';
import { draftOf, layoutsOf, NoVaultOffer, VaultSettingsBody, type VaultSettingsViewProps } from '../VaultSettings';
import { vaultSetupApi } from '../api';

/**
 * Vault settings as drawn (upgrade plan 2.6, 2026-11-10): with no vault, with a vault laid out the default way, and with
 * a vault of other folder names, its guess and what an agent would read by default under the layout being edited.
 */

const DEFAULT_READING: ReadingLayout = { projects: '03 - Projects', decisions: '04 - Decisions', timeline: '05 - Timeline', essentials: ['00 - Start Here/Home.md', '00 - Start Here/Current Context.md', '01 - Personal/Working Style.md'] };
const STARTER = { reading: { projects: 'Projects', decisions: 'Decisions', timeline: 'Timeline', essentials: ['Start Here.md'] }, areas: { essentials: [{ path: 'Start Here.md', part: 'shared' as const }], projects: [{ folder: 'Projects' }, { folder: 'Decisions', suffix: ' Decisions' }] } };
const OWNER_TOP = ['00 - Start Here', '01 - Personal', '02 - AI and Agents', '03 - Projects', '04 - Decisions', '05 - Timeline', '90 - Archive'];
const OTHER_TOP = ['Decision Log', 'Journal', 'Me', 'Recipes', 'Work'];

const status = (over: { path: string | null; folders?: string[]; notes?: string[]; warnings?: string[]; saved?: string } = { path: null }): VaultSetupStatus => {
  const exists = !!(over.saved ?? over.path);
  const folders = over.folders ?? [];
  return {
    vault: { path: over.path, available: !!over.path, ...(over.saved ? { saved: over.saved, savedExists: true } : {}) },
    inForce: { reading: DEFAULT_READING, areas: DEFAULT_AREAS, problems: { reading: [], areas: [] } },
    target: { path: over.saved ?? over.path, exists, folders, notes: over.notes ?? [], truncated: false, warnings: over.warnings ?? [] },
    ...(exists ? { guess: guessVaultLayout({ folders, notes: over.notes }) } : {}),
    starter: STARTER,
    applies: APPLIES_NEXT_START,
  };
};
const view = (s: VaultSetupStatus, over: Partial<VaultSettingsViewProps> = {}) => renderToStaticMarkup(createElement(VaultSettingsBody, { status: s, folder: { kind: 'existing', folder: '' }, draft: draftOf(s.next ?? s.inForce), ...over }));

describe('the dialog', () => {
  it('with no vault: what a vault is, both ways to get one, no layout yet, and that changes apply from the next start', () => {
    const html = view(status());
    expect(html).toContain('Changes apply from the next start of the app');
    expect(html).toContain('No notes folder yet. It&#x27;s a folder of plain Markdown notes');
    expect(html).toContain('Obsidian is optional');
    expect(html).toMatch(/aria-pressed="true"[^>]*>Use a folder I have/);
    expect(html).toContain('Make a starter folder');
    expect(html).toMatch(/<button class="btn sm" disabled="">Save this folder/);
    expect(html).toContain('Once your notes folder is saved, set its layout here');
    expect(html).not.toContain('Where things are in');
    const starter = view(status(), { folder: { kind: 'starter', folder: 'C:\\New vault' } });
    expect(starter).toContain('The folder must be empty');
    expect(starter).toMatch(/<button class="btn sm">Make the starter folder/);
  });

  it('the Memory panel offers it first when there is no vault', () => {
    const html = renderToStaticMarkup(createElement(NoVaultOffer, { onOpen: () => undefined }));
    expect(html).toContain('No notes folder yet');
    expect(html).toContain('Choose a notes folder');
    expect(html).toContain('let it make a starter one in an empty folder');
  });

  it('with a vault laid out the default way: its folders, the layout in force, and what an agent reads by default', () => {
    const html = view(status({ path: 'D:\\Vault', folders: OWNER_TOP }));
    expect(html).toContain('In use: <span class="mono">D:\\Vault</span>');
    expect(html).toContain('Where things are in this folder');
    expect(html).toContain('At its top level: 00 - Start Here, 01 - Personal, 02 - AI and Agents, 03 - Projects, 04 - Decisions, 05 - Timeline, 90 - Archive.');
    expect(html).toMatch(/Projects folder<\/span><input[^>]*value="03 - Projects"/);
    expect(html).toMatch(/Timeline folder<\/span><input[^>]*value="05 - Timeline"/);
    expect(html).toContain('00 - Start Here/Home.md\n00 - Start Here/Current Context.md\n01 - Personal/Working Style.md');
    expect(html).toContain('Every agent: 00 - Start Here/ (shared), 01 - Personal/ (personal), 02 - AI and Agents/ (shared), 04 - Decisions/Global Decisions.md (shared).');
    expect(html).toContain('Its own active project only: 03 - Projects/&lt;project&gt;.md and everything under 03 - Projects/&lt;project&gt;/; 04 - Decisions/&lt;project&gt; Decisions.md.');
    expect(html).toContain('Not without a grant you give: 05 - Timeline, 90 - Archive.');
    expect(html).toContain('Suggested from the folder names.');
    expect(html).toContain('Save the layout');
    expect(html).not.toContain('does not have');
  });

  it('with a vault of other folder names: what the layout names that it lacks, and the guess offered with "Use this"', () => {
    const s = status({ path: 'D:\\Notes', folders: OTHER_TOP, notes: ['Home.md'], warnings: ['The projects folder “03 - Projects” is not in this vault yet; it reads as missing until it is there.'] });
    const html = view(s);
    expect(html).toContain('What the saved layout names that this notes folder doesn&#x27;t have');
    expect(html).toContain('<li class="sy-warn">The projects folder “03 - Projects” is not in this vault yet');
    expect(html).toContain('Matched “Home.md” as start here, “Me” as personal, “Decision Log” as decisions, “Journal” as timeline.');
    expect(html).toMatch(/<button class="btn sm">Use this<\/button>/);
    // the current layout reads none of this vault's folders: everything stays out by default
    expect(html).toContain('Not without a grant you give: Decision Log, Journal, Me, Recipes, Work.');

    // "Use this" fills the fields, saves nothing; the effect shows before saving
    const used = view(s, { draft: draftOf(s.guess!.layouts) });
    expect(used).toMatch(/<button class="btn sm" disabled="">In the fields below<\/button>/);
    expect(used).toMatch(/Timeline folder<\/span><input[^>]*value="Journal"/);
    expect(used).toMatch(/Projects folder<\/span><input[^>]*value=""/);
    expect(used).toContain('Every agent: Me/ (personal), Home.md (shared).');
    expect(used).toContain('Its own active project only: Decision Log/&lt;project&gt; Decisions.md.');
    expect(used).toContain('Not without a grant you give: Journal, Recipes, Work.');
  });

  it('a folder saved for the next start is named, and the layout is edited for it', () => {
    const html = view(status({ path: 'D:\\Vault', saved: 'E:\\New', folders: OTHER_TOP }));
    expect(html).toContain('<b>Saved for the next start:</b> <span class="mono">E:\\New</span>');
    expect(html).toContain('Where things are in the saved folder');
  });

  it('a refusal is shown as the service said it, and a save’s warnings under its message', () => {
    expect(view(status({ path: 'D:\\Vault', folders: OWNER_TOP }), { error: 'The projects folder “C:\\X” is outside the vault. Nothing was saved.' })).toContain('<p class="sy-bad su-error" role="alert">Not saved: The projects folder “C:\\X” is outside the vault. Nothing was saved.</p>');
    const saved = view(status({ path: 'D:\\Vault', folders: OWNER_TOP }), { result: { message: 'Saved the vault layout. Changes apply from the next start.', warnings: ['The decisions folder “Decisions” is not in this vault yet; it reads as missing until it is there.'] } });
    expect(saved).toContain('Saved the vault layout.');
    expect(saved).toContain('<li class="sy-warn">The decisions folder “Decisions”');
  });
});

describe('the draft', () => {
  it('round-trips a layout, leaves blank rows out, reads an empty field as none and keeps an ending’s leading space', () => {
    expect(layoutsOf(draftOf({ reading: DEFAULT_READING, areas: DEFAULT_AREAS }))).toEqual({ reading: DEFAULT_READING, areas: DEFAULT_AREAS });
    const d = { ...draftOf(STARTER), timeline: '  ', essentials: 'Start Here.md\n\n  Home.md ', areaEssentials: [...STARTER.areas.essentials, { path: ' ', part: 'personal' as const }], areaProjects: [{ folder: 'Decisions', suffix: ' Decisions' }, { folder: '', suffix: 'x' }, { folder: 'Projects', suffix: '  ' }] };
    expect(layoutsOf(d)).toEqual({ reading: { projects: 'Projects', decisions: 'Decisions', timeline: null, essentials: ['Start Here.md', 'Home.md'] }, areas: { essentials: [{ path: 'Start Here.md', part: 'shared' }], projects: [{ folder: 'Decisions', suffix: ' Decisions' }, { folder: 'Projects' }] } });
  });
});

describe('the save', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it('posts to /api/vault/setup with this start’s approval token; a refusal comes back as its own words', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined });
      if (url === '/api/page/approval') return new Response(JSON.stringify({ token: 'tok-vs' }), { status: 200 });
      return new Response(JSON.stringify({ error: 'The projects folder “../x” leads outside the vault. Nothing was saved.', code: 'BAD_REQUEST' }), { status: 400 });
    }));
    await expect(vaultSetupApi.save({ reading: { projects: '../x', decisions: null, timeline: null, essentials: [] } })).rejects.toThrow('leads outside the vault');
    const post = calls.find((c) => c.method === 'POST');
    expect(post).toMatchObject({ url: '/api/vault/setup', headers: { 'x-agentic-os-approval': 'tok-vs' }, body: { reading: { projects: '../x' } } });
  });
});
