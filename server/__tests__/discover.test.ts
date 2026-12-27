import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ensureVaultProjects, noteDescription, projectFolderFrom, vaultProjectFacts } from '../projects/discover.js';
import { testApp, tmpDir, call } from './helpers.js';

const note = (fm: string, body: string) => `---\n${fm}\n---\n${body}`;

describe('reading a project note', () => {
  const exists = (p: string) => ['C:\\Dev\\Thing', 'F:\\Work\\game', 'C:\\Repo', 'C:\\Repo\\.git'].includes(p);

  it('finds the folder from a labelled line, a "Working path" section or a backticked git folder', () => {
    expect(projectFolderFrom('Repository: `C:\\Dev\\Thing`\nProduction: x', exists)).toBe('C:\\Dev\\Thing');
    expect(projectFolderFrom('Path: `F:\\Work\\game` (local git; commit on `main`, never push).', exists)).toBe('F:\\Work\\game');
    expect(projectFolderFrom('# T\n## Working path\n`F:\\Work\\game`\n## Next', exists)).toBe('F:\\Work\\game');
    expect(projectFolderFrom('Lives in `C:\\Repo` with docs in `C:\\Dev\\Thing`.', exists)).toBe('C:\\Repo');
  });

  it('OR-27 refuses a shorter folder when a missing Windows path continues after punctuation', () => {
    const parent = 'C:\\Users\\me\\OneDrive';
    const found = (p: string) => p === parent || exists(p);
    for (const tail of [' - Personal\\Proj', ' (Team)\\Work', ', Inc\\Code', ' - Personal/Proj', ' (Team)\\Missing (see D:\\Notes)']) {
      expect(projectFolderFrom('Path: ' + parent + tail + '\nSee `C:\\Repo`', found), tail).toBeUndefined();
    }
    expect(projectFolderFrom('Path: ' + parent + ' (main checkout, see D:\\Other\\Repo)', found)).toBe(parent);
    expect(projectFolderFrom('Repository: ' + parent + ' - Personal\\Proj', p => found(p) || p.endsWith('\\Proj'))).toBe(parent + ' - Personal\\Proj');
  });

  it('never maps a missing numbered copy onto the original folder', () => {
    const folder = 'C:\\Projects\\My App';
    const copy = folder + ' (2)';
    expect(projectFolderFrom('Path: ' + copy, p => p === folder)).toBeUndefined();
    expect(projectFolderFrom('Path: ' + copy + ' (local copy)', p => p === folder)).toBeUndefined();
    expect(projectFolderFrom('Path: ' + copy, p => p === folder || p === copy)).toBe(copy);
  });

  it('OR-7 chooses the longest existing labelled project and never substitutes a Git link for a missing one', () => {
    const folder = 'C:\\Dev\\Thing Project (East)';
    const other = 'Related example: `C:\\Repo`';
    const found = (p: string) => p === folder || exists(p);
    for (const tail of [' (main checkout; see the guide)', ' — main checkout', ', the project directory', '  # work']) {
      expect(projectFolderFrom(`- **Repository:** ${folder}${tail}\n${other}`, found)).toBe(folder);
    }
    expect(projectFolderFrom(`- **Repository:** C:\\Dev\\Thing (main checkout; see README)\n${other}`, found)).toBe('C:\\Dev\\Thing');
    expect(projectFolderFrom(`## Working path\n${folder} (local copy)\n${other}`, found)).toBe(folder);
    for (const line of ['Path: C:\\Dev\\Thing Missing', 'Repository: `C:\\Gone`', '## Working path\nC:\\Dev\\Absent']) {
      expect(projectFolderFrom(`${line}\n${other}`, found)).toBeUndefined();
    }
    expect(projectFolderFrom(`Folder: "${folder}" (note)\n${other}`, found)).toBe(folder);
  });

  it('keeps a whole Windows project path even when its first word is another folder', () => {
    const shorter = 'C:\\Dev\\Pier', folder = shorter + ' Project (East)';
    const found = (p: string) => p === folder || p === shorter;
    for (const value of [folder, `"${folder}"`, `\`${folder}\` (working copy)`, `'${folder}'`]) {
      expect(projectFolderFrom(`Path: ${value}`, found)).toBe(folder);
      expect(projectFolderFrom(`## Working path\n${value}\n## Status`, found)).toBe(folder);
    }
    expect(projectFolderFrom(`Path: ${folder} Missing`, found)).toBeUndefined();
    expect(projectFolderFrom(`Path: ${shorter} New`, found)).toBeUndefined();
  });

  it('ignores folders that do not exist on this machine and paths that are not the project folder', () => {
    expect(projectFolderFrom('Path: `D:\\Gone\\x`', exists)).toBeUndefined();
    expect(projectFolderFrom('Docs mention `C:\\Dev\\Thing` in passing.', exists)).toBeUndefined();
  });

  it('describes the project with its first plain line, skipping provenance and keeping underscores', () => {
    expect(noteDescription('# Lodestone\nSource context: Claude Code auto-memory.\nAn original fan game built by **Claude**.\n')).toBe('An original fan game built by Claude.');
    expect(noteDescription('# HE\nThe user is `some_user` on [[03 - Projects/Harbor Echo|the platform]].')).toBe('The user is some_user on the platform.');
    expect(noteDescription('# Empty\n## Only headings\n- a list item\n')).toBe('');
  });

  it('takes the name from the title and the status from the frontmatter', () => {
    const f = vaultProjectFacts('Solway', '# Solway\nA 3D fan game, paused for now.\n', { status: 'Paused' }, exists);
    expect(f).toEqual({ name: 'Solway', description: 'A 3D fan game, paused for now.', status: 'paused' });
  });
});

describe('vault project discovery', () => {
  function vaultApp(extra: Record<string, string> = {}) {
    const folder = tmpDir('aos-proj-');
    const files = {
      '03 - Projects/Alpha.md': note('type: project\nstatus: active', `# Alpha\nThe first project, with its own folder.\nPath: \`${folder}\`\n`),
      '03 - Projects/Alpha/Deep context.md': note('type: note', '# Deep\nNot a project of its own.\n'),
      '03 - Projects/Beta.md': note('type: project\nstatus: paused', '# Beta\nA paused project with no folder.\n'),
      '03 - Projects/Gamma.md': note('type: reference', '# Gamma\nNot a project note.\n'),
      '04 - Decisions/Delta.md': note('type: project', '# Delta\nOutside the projects folder.\n'),
      ...extra,
    };
    return { ...testApp({ vault: true, vaultFiles: files }), folder };
  }

  it('registers each top-level project note once, with its folder, description and status', () => {
    const { ctx, folder } = vaultApp();
    const added = ensureVaultProjects(ctx.store, ctx.vault);
    expect(added.map((p) => p.name)).toEqual(['Alpha', 'Beta']);
    const alpha = ctx.store.state.projects.find((p) => p.name === 'Alpha')!;
    expect(alpha).toMatchObject({ id: 'proj_alpha', kind: 'non-code', rootPath: folder, vaultNotePath: '03 - Projects/Alpha.md', description: 'The first project, with its own folder.', tags: [], archived: false });
    expect(ctx.store.state.projects.find((p) => p.name === 'Beta')).toMatchObject({ tags: ['paused'], vaultNotePath: '03 - Projects/Beta.md' });
    expect(ctx.store.readEvents({ projectId: alpha.id }).map((e) => e.type)).toContain('project.created');
    expect(ensureVaultProjects(ctx.store, ctx.vault)).toEqual([]);
    expect(ctx.store.state.projects).toHaveLength(2);
  });

  it('keeps an archived project archived and never duplicates a project that already exists', async () => {
    const { ctx, app } = vaultApp({ '03 - Projects/Existing.md': note('type: project', '# Existing\nAlready registered by hand.\n') });
    const made = await call(app, 'POST', '/api/projects', { name: 'Existing', kind: 'non-code' });
    expect(made.status).toBe(201);
    ensureVaultProjects(ctx.store, ctx.vault);
    expect(ctx.store.state.projects.filter((p) => p.name === 'Existing')).toHaveLength(1);
    const alpha = ctx.store.state.projects.find((p) => p.name === 'Alpha')!;
    expect((await call(app, 'PATCH', `/api/projects/${alpha.id}`, { archived: true })).status).toBe(200);
    ensureVaultProjects(ctx.store, ctx.vault);
    expect(ctx.store.state.projects.filter((p) => p.name === 'Alpha')).toHaveLength(1);
    expect(ctx.store.state.projects.find((p) => p.name === 'Alpha')!.archived).toBe(true);
  });

  it('runs at start when turned on, lists the projects in the workspace and counts 28 days in the overview', async () => {
    const folder = tmpDir('aos-proj-');
    const { app, ctx } = testApp({ vault: true, discoverVault: true, vaultFiles: { '03 - Projects/Alpha.md': note('type: project', `# Alpha\nFound at start.\nPath: \`${folder}\`\n`) } });
    const ws = await call(app, 'GET', '/api/workspace');
    expect(ws.json.projects.map((p: { name: string }) => p.name)).toEqual(['Alpha']);
    expect(ctx.config.roots).toContain(folder);
    const ov = await call(app, 'GET', '/api/overview');
    expect(ov.status).toBe(200);
    expect(ov.json.days).toHaveLength(28);
    expect(ov.json.days[27].events).toBeGreaterThanOrEqual(1);
    expect(ov.json.activity.some((a: { text: string }) => /found in the vault/.test(a.text))).toBe(true);
  });

  it('leaves the vault alone: nothing is written there', () => {
    const { ctx, config } = vaultApp();
    const before = fs.readdirSync(path.join(config.vaultPath!, '03 - Projects')).sort();
    ensureVaultProjects(ctx.store, ctx.vault);
    expect(fs.readdirSync(path.join(config.vaultPath!, '03 - Projects')).sort()).toEqual(before);
  });
});
