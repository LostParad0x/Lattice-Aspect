import fs from 'node:fs';
import path from 'node:path';
import { isInside } from '../../lib/paths.js';
import type { WindowsProbeFolders } from './opencode-probe-access.js';
import { isProbeSid } from './opencode-probe-evidence.js';

interface ProbeSandbox { root: string; fixtures: Set<string>; folders?: WindowsProbeFolders; nativeStandIn?: string; commonCleanup?: boolean }
export let openCodeProbeSandbox: ProbeSandbox | undefined;
let fileSandboxRoot: string | undefined;
let checkedProtectedCreation = false;

function syntheticFolder(root: string, dir: string): boolean {
  if (!path.isAbsolute(dir) || path.resolve(dir) !== dir || !isInside(root, dir)) return false;
  let current = root;
  try {
    const rootStat = fs.lstatSync(current);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
    for (const part of path.relative(root, dir).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    }
    return fs.realpathSync.native(dir) === dir;
  } catch { return false; }
}

function syntheticDestination(root: string, target: string): boolean {
  if (!path.isAbsolute(target) || path.resolve(target) !== target || !isInside(root, target)) return false;
  let current = root;
  try {
    for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
      const next = path.join(current, part);
      const stat = fs.lstatSync(next, { throwIfNoEntry: false });
      if (!stat) return true;
      if (stat.isSymbolicLink()) return false;
      current = next;
    }
    return true;
  } catch { return false; }
}

// Vitest registers a directory in memory before any managed service loads. Environment variables cannot grant
// this exception. The allocator still requires an explicitly registered Node stand-in.
export function setOpenCodeProbeSandbox(root: string, fixtures: string[], folders?: WindowsProbeFolders, commonCleanup?: boolean) {
  const canonical = fs.realpathSync.native(root);
  if (!fs.statSync(canonical).isDirectory()) throw new Error('The probe test sandbox must be a directory');
  if (!fileSandboxRoot || !syntheticFolder(fileSandboxRoot, canonical)) throw new Error('Synthetic probe storage must be registered from this test file’s sandbox');
  if (folders?.common && !commonCleanup) throw new Error('Synthetic Common Application Data requires explicit test cleanup');
  if (folders && (!isProbeSid(folders.sid) || ![folders.user, folders.windows, ...(folders.common ? [folders.common] : [])]
    .every(dir => syntheticFolder(canonical, dir)))) throw new Error('Synthetic known folders must be inside the probe test sandbox');
  const previous = openCodeProbeSandbox;
  openCodeProbeSandbox = { root: canonical, fixtures: new Set(fixtures), folders, commonCleanup };
  return () => { openCodeProbeSandbox = previous; };
}

/** Called once by the per-file Vitest initializer; later registrations can only name descendants. */
export function initializeOpenCodeProbeFileSandbox(root: string, fixtures: string[]) {
  if (fileSandboxRoot) throw new Error('The probe test file sandbox is already initialized');
  const canonical = fs.realpathSync.native(root);
  if (!fs.statSync(canonical).isDirectory() || fs.lstatSync(canonical).isSymbolicLink()) throw new Error('The probe test file sandbox must be an unredirected directory');
  fileSandboxRoot = canonical;
  const reset = setOpenCodeProbeSandbox(canonical, fixtures);
  return () => { reset(); fileSandboxRoot = undefined; checkedProtectedCreation = false; };
}

/** After the file's cleanup, even an unreadable or renamed protected child must not leave the file root behind. */
export function assertOpenCodeProbeFileRemoved() {
  if (checkedProtectedCreation && fileSandboxRoot && fs.lstatSync(fileSandboxRoot, { throwIfNoEntry: false })) {
    throw new Error(`The test file still has an OpenCode protected-storage sandbox at “${fileSandboxRoot}”.`);
  }
}

/** Refuse a forged or later-redirected fixture before the Windows helper can apply an ACL. */
export function assertOpenCodeProbeSandboxStorage(root: string | undefined, folders?: WindowsProbeFolders, common?: { root: string; sid: string }, destinations: readonly (string | undefined)[] = [], create = false) {
  if (!root) {
    if (openCodeProbeSandbox || process.env.AOS_TEST_NO_REAL_OPENCODE_PROBES) throw new Error('Synthetic probe storage must name this test file’s sandbox');
    return;
  }
  const current = openCodeProbeSandbox;
  if (!current || current.root !== root || (folders && current.folders !== folders)
    || (common && (!folders?.common || common.root !== folders.common || common.sid !== folders.sid))
    || !syntheticFolder(current.root, current.root)
    || !destinations.every(destination => destination === undefined || syntheticDestination(current.root, destination))
    || (folders && (!isProbeSid(folders.sid) || ![folders.user, folders.windows, ...(folders.common ? [folders.common] : [])]
      .every(dir => syntheticFolder(current.root, dir))))) {
    throw new Error('Synthetic probe storage must remain inside the file sandbox without links');
  }
  if (create) checkedProtectedCreation = true;
}

export function addOpenCodeProbeSandboxFixture(file: string) {
  if (!openCodeProbeSandbox || !path.isAbsolute(file) || !isInside(openCodeProbeSandbox.root, file)) throw new Error('The copied stand-in must be inside the probe test sandbox');
  openCodeProbeSandbox.fixtures.add(file);
}

/** The production-factory fixture supplies Node as a native binary and injects its script at the starter seam. */
export function allowOpenCodeProbeNativeStandIn(fixture: string): () => void {
  const current = openCodeProbeSandbox;
  if (!current?.fixtures.has(fixture)) throw new Error('The native probe stand-in needs a registered fixture');
  current.nativeStandIn = fs.realpathSync.native(process.execPath);
  return () => { current.nativeStandIn = undefined; };
}
