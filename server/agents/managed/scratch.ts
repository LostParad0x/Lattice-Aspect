import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { localManagedPath, protectedManagedSpelling } from './path-policy.js';
import { isInside } from '../../lib/paths.js';
import { SETUP_GIT_MISSING } from '../../../shared/setup.js';
import { gitExecutable } from '../../lib/git-safety.js';
import { repositoryRoot } from '../../lib/git.js';
import { sha256 } from '../../orchestration/dispatch.js';
import { writeDurable, renameWithRetry } from '../../orchestration/store.js';
import { coded } from '../../lib/http.js';

/** Whether this creation was begun under the system's temp folder, by a build before 2026-12-23. */
function begunInTemp(intentFile: string, leaf: string): boolean {
  try { return path.basename(path.dirname(String((JSON.parse(fs.readFileSync(intentFile, 'utf8')) as { cwd?: unknown }).cwd))) === leaf; } catch { return false; }
}

/** The durable intent and exact marker permit retry of this creation only. No unrelated leaf is adopted.
 * work (2026-12-23) is the app's own folder for this, UserPaths.work: until then every one of these folders was made under the
 * system's temp folder, which Windows may empty. Those made there stay where they are, and a creation begun there finishes there. */
export function managedScratch(dataDir: string, id: string, intentHash: string, protectedRoots: readonly string[], work?: string) {
  const owner = sha256(dataDir).slice(0, 16), begun = path.join(dataDir, 'managed-create-intents', `${id}.json`);
  const own = work && !begunInTemp(begun, `agentic-os-work-${owner}`) ? work : undefined;
  if (own) fs.mkdirSync(own, { recursive: true });
  const temp = localManagedPath(own ?? os.tmpdir(), false, 0, undefined, true);
  if (!temp) throw coded(own ? 'The folder for work without a project cannot be resolved to an ordinary local folder.' : 'The temporary directory cannot be resolved to an ordinary local folder.', 'UNAVAILABLE');
  const parent = path.join(temp, own ? owner : `agentic-os-work-${owner}`), cwd = path.join(parent, id);
  if (protectedManagedSpelling(temp) || protectedRoots.some(root => isInside(root, cwd) || isInside(cwd, root))) throw coded('The folder for work without a project overlaps protected configuration, application data, code or the vault. Choose a project for this agent instead.', 'FORBIDDEN');
  const git = gitExecutable();
  if (!git) throw coded(SETUP_GIT_MISSING, 'UNAVAILABLE');
  const intents = path.join(dataDir, 'managed-create-intents'), file = path.join(intents, `${id}.json`);
  // Git still encounters MAX_PATH on Windows. Reserve space for its internal object/lock names
  // before creating an intent or staging folder; long TEMP needs an explicit shorter location.
  if (process.platform === 'win32' && Math.max(cwd.length, path.join(parent, `.p-${sha256(id).slice(0, 16)}`).length) + 73 >= 260) throw coded('The effective scratch path exceeds the Windows Git path budget. Choose a project for this agent instead; no scratch intent or folder was created.', 'UNAVAILABLE');
  fs.mkdirSync(intents, { recursive: true });
  let intent: { version: number; id: string; intentHash: string; cwd: string; token: string };
  if (fs.existsSync(file)) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > 8192) throw coded('Scratch creation evidence is unreadable; preserve this data folder for recovery.', 'UNAVAILABLE');
    intent = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (intent.version !== 1 || intent.id !== id || intent.intentHash !== intentHash || intent.cwd !== cwd || !/^[a-f0-9-]{36}$/.test(intent.token)) throw coded('The creation key or TEMP location differs from its recorded intent. No existing folder was adopted.', 'CONFLICT');
  } else {
    if (fs.readdirSync(intents).length >= 1000) throw coded('Scratch creation intent capacity reached; preserve failed creation records for offline review.', 'UNAVAILABLE');
    intent = { version: 1, id, intentHash, cwd, token: randomUUID() };
    writeDurable(file, JSON.stringify(intent));
  }
  fs.mkdirSync(parent, { recursive: true });
  if (localManagedPath(parent) !== parent) throw coded('Scratch parent changed after validation. No work was adopted.', 'FORBIDDEN');
  const legacyStaging = `${cwd}.preparing-${intent.token}`;
  const staging = fs.existsSync(legacyStaging) ? legacyStaging : path.join(parent, `.p-${sha256(id).slice(0, 16)}`);
  if (process.platform === 'win32' && staging.length + 73 >= 260) throw coded('The existing scratch staging path exceeds the Windows Git path budget. Preserve this intent and folder for recovery; use a shorter trusted TEMP with a new creation intent.', 'UNAVAILABLE');
  const marker = (dir: string) => path.join(dir, '.agentic-os-creation.json');
  const matches = (dir: string) => {
    if (localManagedPath(dir) !== dir) return false;
    try { const stat = fs.lstatSync(marker(dir)); return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size < 8192 && fs.readFileSync(marker(dir), 'utf8') === JSON.stringify(intent); } catch { return false; }
  };
  if (fs.existsSync(cwd)) {
    if (!matches(cwd) || repositoryRoot(cwd)?.toLowerCase() !== cwd.toLowerCase()) throw coded('The scratch folder already exists without matching completed creation evidence. It was not adopted or changed. Preserve it and use a new creation intent.', 'CONFLICT');
    return cwd;
  }
  if (fs.existsSync(staging)) {
    if (!matches(staging)) throw coded('Incomplete scratch preparation lacks its exact ownership marker. Preserve it and use a new creation intent.', 'CONFLICT');
  } else {
    fs.mkdirSync(staging);
    const fd = fs.openSync(marker(staging), 'wx');
    try { fs.writeFileSync(fd, JSON.stringify(intent)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  if (repositoryRoot(staging)?.toLowerCase() !== staging.toLowerCase()) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
    const init = spawnSync(git, ['init', '--quiet', '--template=', '--', staging], { cwd: staging, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }, windowsHide: true, timeout: 5000 });
    if (init.status !== 0) throw coded('Git could not prepare a private work folder. Check that Git runs and that your temporary folder is writable, then try again.', 'UNAVAILABLE');
  }
  if (repositoryRoot(staging)?.toLowerCase() !== staging.toLowerCase()) throw coded('Scratch work must own its exact repository boundary.', 'FORBIDDEN');
  renameWithRetry(staging, cwd, () => {
    if (!matches(staging) || fs.existsSync(cwd)) throw coded('Scratch ownership or destination changed during rename. Nothing was replaced; preserve both locations for recovery.', 'CONFLICT');
  });
  return cwd;
}
