import fs from 'node:fs';
import path from 'node:path';
import { writeConfigValues } from '../config/file.js';
import { GIT_BIN_ENV, resetGitExecutable } from '../lib/git-safety.js';

import { localManagedPath, supportedManagedPath } from '../agents/managed/path-policy.js';
import { coded } from '../lib/http.js';

const platforms = ['ucrt64', 'mingw64', 'mingw32', 'clangarm64'];
const samePath = (a: string, b: string) => path.relative(a, b) === '';
const invalid = () => coded('Choose git.exe from an installed Git for Windows folder in Program Files or LocalAppData Programs.', 'BAD_REQUEST');

export function gitInstallFolders(env: NodeJS.ProcessEnv = process.env): string[] {
  const bases = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')];
  return [...new Set(bases.filter((p): p is string => !!p && supportedManagedPath(p) && path.isAbsolute(p)).map(p => path.join(p, 'Git')))];
}

/** Match standard entry points and companion files. Never start the selected program to identify it. */
export function installedGit(picked: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!supportedManagedPath(picked) || !path.isAbsolute(picked)) throw invalid();
  const root = gitInstallFolders(env).find(base => ['cmd', 'bin', ...platforms.map(p => path.join(p, 'bin'))].some(dir => samePath(picked, path.join(base, dir, 'git.exe'))));
  if (!root) throw invalid();
  const regular = (file: string) => {
    const real = localManagedPath(file, false, 0, root);
    return !!real && samePath(file, real) && !!fs.statSync(real, { throwIfNoEntry: false })?.isFile();
  };
  const realRoot = localManagedPath(root, false, 0, root);
  if (!realRoot || !samePath(realRoot, root) || !regular(picked) || !regular(path.join(root, 'cmd', 'git.exe')) || !regular(path.join(root, 'usr', 'bin', 'sh.exe'))) throw invalid();
  const matches = platforms.some(p => {
    const bin = path.join(root, p, 'bin', 'git.exe');
    return (['cmd', 'bin'].some(dir => samePath(picked, path.join(root, dir, 'git.exe'))) || samePath(picked, bin))
      && regular(bin) && regular(path.join(root, p, 'libexec', 'git-core', 'git-remote-https.exe'));
  });
  if (!matches) throw invalid();
  return fs.realpathSync.native(picked);
}

/** Both owner pickers revalidate the installation just before persisting the approved path. */
export function savePickedGit(dataDir: string, picked: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = installedGit(picked, env);
  writeConfigValues(dataDir, [{ keys: ['providers', 'gitBinary'], value: file }]);
  env[GIT_BIN_ENV] = file;
  resetGitExecutable();
  return file;
}
