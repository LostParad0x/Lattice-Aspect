import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { gitExecutable } from '../lib/git-safety.js';
import { hostGit, runGitTool } from '../agents/managed/git-broker.js';
import { testConfig, tmpDir } from '../__tests__/helpers.js';
import { savePickedGit } from './picked-git.js';
import { pickerListing, pickedGit } from './picker.js';

function file(dir: string, relative: string) {
  const target = path.join(dir, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'inert layout fixture');
  return target;
}
describe('Git for Windows installation pickers', () => {
  it('keeps host tools on the Git selected in Setup, including when it disappears', async () => {
    const root = tmpDir(), named = file(root, 'chosen/git.exe'), other = file(root, 'earlier/git.exe');
    const env = { PATH: '', AGENTIC_OS_GIT_BIN: named };
    expect(hostGit(env)).toBe(named);
    env.PATH = path.dirname(other);
    expect(hostGit(env)).toBe(named);
    fs.renameSync(named, named + '.moved');
    expect(hostGit(env)).toBeUndefined();
    const result = await runGitTool(root, 'agentic_git_status', {}, env);
    expect(result.success).toBe(false);
    expect(result.text).toMatch(/chosen|selected/i);
    expect(hostGit({ ...env, AGENTIC_OS_GIT_BIN: 'git.exe' })).toBeUndefined();
    expect(hostGit({ ...env, AGENTIC_OS_GIT_BIN: '//host/share/git.exe' })).toBeUndefined();
    if (process.platform === 'win32') {
      expect(hostGit({ PATH: env.PATH })).toBe(other);
      const standard = file(root, 'Git/cmd/git.exe');
      expect(hostGit({ PATH: '', ProgramFiles: root })).toBe(standard);
    }
  });

  it('rejects network, relative and non-Git paths before saving', () => {
    const data = tmpDir();
    for (const p of ['git.exe', '//server/share/git.exe', 'C:/project/test.exe']) expect(() => savePickedGit(data, p, {})).toThrow('Choose git.exe');
    expect(fs.readdirSync(data)).toEqual([]);
  });
  it('offers only installation roots and validates the layout again at save in both pickers', async () => {
    const { config } = testConfig(), base = tmpDir(), data = tmpDir(), home = path.join(base, 'home');
    const programs = path.join(base, 'Program Files'), x86 = path.join(base, 'Program Files (x86)'), local = path.join(home, 'AppData', 'Local');
    const roots = [path.join(programs, 'Git'), path.join(x86, 'Git'), path.join(local, 'Programs', 'Git')];
    const other = [path.join(base, 'project'), path.join(home, 'Documents'), path.join(home, 'Downloads')];
    config.roots = [other[0]!]; config.paths!.home = home;
    const env = { ProgramFiles: programs, 'ProgramFiles(x86)': x86, LOCALAPPDATA: local, PATH: '' };
    vi.stubEnv('ProgramW6432', programs);
    for (const [k, v] of Object.entries(env)) if (k !== 'PATH') vi.stubEnv(k, v);
    try {
      for (const root of [...roots, ...other]) file(root, 'cmd/git.exe');
      const top = await pickerListing(config, 'git');
      expect(new Set(top.entries.map(e => e.path))).toEqual(new Set(roots));
      for (const root of other) {
        await expect(pickerListing(config, 'git', root)).rejects.toThrow();
        expect(() => savePickedGit(data, path.join(root, 'cmd/git.exe'), env)).toThrow();
      }
      const root = roots[0]!, picked = path.join(root, 'cmd/git.exe');
      expect(() => savePickedGit(data, picked, env)).toThrow();
      expect((await pickerListing(config, 'git', path.dirname(picked))).entries).toEqual([]);
      for (const entry of ['usr/bin/sh.exe', 'ucrt64/bin/git.exe', 'ucrt64/libexec/git-core/git-remote-https.exe']) file(root, entry);
      const otherFile = file(root, 'extras/git.exe');
      expect(() => pickedGit(config, otherFile)).toThrow();
      expect(pickedGit(config, picked)).toBe(picked);
      expect((await pickerListing(config, 'git', path.dirname(picked))).entries).toEqual([{ name: 'git.exe', path: picked, file: true }]);
      expect(savePickedGit(data, picked, env)).toBe(picked);
      expect(JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).providers.gitBinary).toBe(picked);
      if (process.platform === 'win32') expect(gitExecutable(env)).toBe(picked);
      fs.renameSync(path.join(root, 'usr/bin/sh.exe'), path.join(root, 'usr/bin/withdrawn'));
      expect(() => savePickedGit(data, picked, env)).toThrow();
    } finally { vi.unstubAllEnvs(); }
  });
});
