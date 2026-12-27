import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import installer from '../shared/git-installer.json' with { type: 'json' };

/** Copy the pinned upstream installer into a new staging folder. Publish the file only after verification. */
export async function stageGitInstaller(source, stage) {
  const directory = path.join(stage, 'installers');
  await fs.promises.mkdir(directory, { recursive: true });
  const temporary = await fs.promises.mkdtemp(path.join(directory, '.verify-'));
  const candidate = path.join(temporary, installer.file);
  try {
    await fs.promises.copyFile(source, candidate, fs.constants.COPYFILE_EXCL);
    const stat = await fs.promises.stat(candidate);
    if (stat.size !== installer.bytes) throw new Error('Unexpected Git for Windows installer size.');
    const hash = createHash('sha256');
    await pipeline(fs.createReadStream(candidate), hash);
    if (hash.digest('hex') !== installer.sha256) throw new Error('Unexpected Git for Windows installer digest.');
    const destination = path.join(directory, installer.file);
    await fs.promises.copyFile(candidate, destination, fs.constants.COPYFILE_EXCL);
    return destination;
  } finally {
    await fs.promises.rm(candidate, { force: true });
    await fs.promises.rmdir(temporary);
  }
}
