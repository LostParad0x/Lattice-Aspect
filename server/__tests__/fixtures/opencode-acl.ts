import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { systemTool } from '../../lib/git-safety.js';
import { isInside } from '../../lib/paths.js';

// Captured after the per-file initializer. A test changing TEMP later cannot expand this boundary.
const fileRoot = fs.realpathSync.native(os.tmpdir());

export function fixtureIcacls(target: string, ...args: string[]) {
  if (!path.relative(fileRoot, target) || path.resolve(target) !== target || !isInside(fileRoot, target) || /[*?]/.test(target)) {
    throw new Error('The OpenCode ACL fixture requires a target inside this test file’s sandbox.');
  }
  let current = fileRoot;
  for (const part of path.relative(fileRoot, target).split(path.sep)) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('The OpenCode ACL fixture refuses a link in the target path.');
  }
  return execFileSync(systemTool('icacls.exe'), [target, ...args, '/L'], { windowsHide: true, timeout: 4000, encoding: 'utf8' });
}
