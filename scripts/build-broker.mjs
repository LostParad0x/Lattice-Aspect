// The release build and its stamp are one operation. Trust cargo's reported artifact path,
// including a custom target directory, rather than an older binary discovered on the machine.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkBrokerPlatformCompatibility, computeBrokerSourceProvenance, detectGitHead, detectRustcVersion,
  writeBrokerProvenanceStamp,
} from '../desktop/package.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = path.join(root, 'native', 'lattice-process-broker', 'Cargo.toml');
const options = { cwd: root, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] };
const gitHead = detectGitHead(root);
const rustcVersion = detectRustcVersion();
const before = computeBrokerSourceProvenance(root);
// Link the C runtime into the program (2026-12-23): without this it needs VCRUNTIME140.dll, which Windows does not come with
// and the installer does not carry. checkBrokerPlatformCompatibility refuses a build that still asks for it.
// Leave this PC's folders out of it as well: Rust writes the full path of each package's source, user name included, into
// the program for its error messages. An environment RUSTFLAGS would replace this whole list, so both belong here.
const cargoHome = path.resolve(process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'));
const rustflags = ['-C', 'target-feature=+crt-static', `--remap-path-prefix=${cargoHome}=cargo`, `--remap-path-prefix=${root}=lattice-aspect`];
const staticRuntime = ['--config', `target.'cfg(all(windows, target_env = "msvc"))'.rustflags = ${JSON.stringify(rustflags)}`];
const output = execFileSync('cargo', [...staticRuntime, 'build', '--manifest-path', manifest, '--release', '--locked', '--message-format=json-render-diagnostics', ...process.argv.slice(2)], options);
const artifact = output.trim().split(/\r?\n/).map(line => JSON.parse(line)).find(entry =>
  entry.reason === 'compiler-artifact' && entry.target?.name === 'lattice-process-broker' && entry.executable
    && path.resolve(entry.manifest_path) === manifest && entry.target.kind.includes('bin'));
if (!artifact) throw new Error('Cargo did not report the broker executable.');
if (process.platform === 'win32') {
  const binary = artifact.executable;
  const check = checkBrokerPlatformCompatibility(binary, fs.readFileSync(binary));
  if (!check.ok) throw new Error(check.reasons.join('. '));
  if (fs.readFileSync(binary).includes(os.homedir())) throw new Error('The broker holds a path in your user folder. Build it again from a clean Cargo target folder.');
  if (before.brokerSourcesSha256 !== computeBrokerSourceProvenance(root).brokerSourcesSha256 || gitHead !== detectGitHead(root)) {
    throw new Error('Broker sources changed during the build. Build again before packaging.');
  }
  if (!gitHead || !rustcVersion) {
    console.warn('Development build only. Strict packaging needs a Git revision and Rust toolchain.');
  } else {
    const status = execFileSync('git', ['status', '--porcelain', '--', 'native/lattice-process-broker'], options);
    if (status.trim()) {
      console.warn('Development build only. Broker sources differ from the recorded revision. No release stamp was written.');
    } else {
      const { stampPath } = writeBrokerProvenanceStamp(root, binary, { gitHead, rustcVersion });
      console.log('Broker provenance written to ' + stampPath);
    }
  }
}
