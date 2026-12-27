import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';

const notice = new URL('../client/src/workspaces/settings/beta-notice.txt', import.meta.url);

/** Keep the test-only terms beside this exact installer for both v2 packaging paths. */
export function afterAllArtifactBuild({ artifactPaths }) {
  const notes = [];
  for (const setup of artifactPaths) {
    if (!/^Lattice-Aspect-Setup-1\.0\.0-beta\.[1-9]\d*\.exe$/.test(path.basename(setup))) continue;
    const file = setup.slice(0, -4) + '.txt';
    const bytes = fs.readFileSync(notice);
    if (!fs.existsSync(file)) fs.writeFileSync(file, bytes, { flag: 'wx' });
    if (!fs.readFileSync(file).equals(bytes)) throw new Error('A different beta notice already exists beside Setup.');
    notes.push(file);
  }
  return notes;
}
