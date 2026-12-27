// The tests of the process and terminal hosts need the native program that `npm run build:broker` makes. Without it dozens of
// them fail for that reason alone, after a quarter of an hour (2026-12-22, the first full check with an empty Rust folder on
// another drive). Both checks ask here first, and stop before they take the lease.
import fs from 'node:fs';
import path from 'node:path';

const NAME = 'lattice-process-broker.exe';
const there = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };

/**
 * What is missing, in words, or undefined. The places are those server/process/rust-broker-client.ts looks in; `root` is the
 * checkout the tests run in, left out when that is a fresh copy, which has no built program of its own.
 */
export function nativeProblem({ cargoTarget, root, named = process.env.LATTICE_PROCESS_BROKER_PATH, platform = process.platform }) {
  if (platform !== 'win32') return undefined;
  const at = [named, path.join(cargoTarget, 'release', NAME), ...(root ? [path.join(root, 'app-stage-v2', 'native-bin', NAME), path.join(root, 'app-stage', 'native-bin', NAME), path.join(root, 'native', 'lattice-process-broker', 'target', 'release', NAME)] : [])];
  if (at.some((f) => f && there(f))) return undefined;
  return `The native program the tests need is not built: ${path.join(cargoTarget, 'release', NAME)} is not there. Run "npm run build:broker" with the same CARGO_TARGET_DIR (${cargoTarget}), then run this check again. Nothing was started.`;
}
