import fs from 'node:fs';
import path from 'node:path';

/** The running app's repository, when this build sits in a source checkout. A packaged app has no source or Git entry. */
export function sourceCheckoutRoot(appRoot: string): string | undefined {
  try {
    const root = fs.realpathSync.native(appRoot);
    const git = fs.lstatSync(path.join(root, '.git'));
    if (!git.isDirectory() && !git.isFile()) return undefined;
    return ['package.json', 'server/start.ts', 'client/src/main.tsx'].every(name => fs.lstatSync(path.join(root, name)).isFile()) ? root : undefined;
  } catch { return undefined; }
}
