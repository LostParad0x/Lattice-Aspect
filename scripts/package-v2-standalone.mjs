// Offline, per-user Windows installer. The linked developer shell and shared update channel stay separate.
// Run under the exclusive job lease, after build:broker. The output directory must be new.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { CREDENTIAL, finishBuild, setupIn, sha256, sourceFingerprint, stageBuild, treeHash } from './build-identity.mjs';
import { copyServerData, SERVER_DATA } from './server-data.mjs';

const self = fileURLToPath(import.meta.url);
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const digest = (file) => sha256(fs.readFileSync(file));
const claudePlatform = /(?:^|\/)node_modules\/@anthropic-ai\/claude-agent-sdk-[a-z0-9]+-[a-z0-9-]+(?:\/|$)/i;

// A locked third-party archive can contain the publisher's local tooling metadata (lib0 shipped .claude/).
// Filter before copying or hashing, and still compare every other installed byte with the generated tree.
export function skipPackageMetadata(rel) {
  const parts = rel.split(/[\\/]/);
  // Keep the JavaScript SDK and other optional native dependencies. The SDK's platform
  // packages contain Claude Code itself. A managed turn must use the person's installation.
  if (claudePlatform.test(parts.join('/'))) return true;
  // This installer targets Windows x64. NSIS can omit other architectures' PE files on
  // installation, so omit those entire unused binary directories from both payload and receipt.
  if (parts[0] === 'node_modules' && parts[1] === 'node-pty') {
    if (parts[2] === 'prebuilds' && parts[3] && parts[3] !== 'win32-x64') return true;
    if (parts[2] === 'third_party' && parts[3] === 'conpty' && parts[5] === 'win10-arm64') return true;
  }
  return parts[0] === 'node_modules' && parts.some(name => ['.claude', '.codex', '.ssh', '.git', '.agentic-os'].includes(name.toLowerCase()));
}

// Inspect the final artifact independently of the copy filter. New Windows executables
// need an explicit home here, even if the program has been renamed by its publisher.
export function assertNoBundledAgent(rel) {
  const name = rel.replaceAll('\\', '/').replace(/^\/+/, '');
  const cliPackage = /(?:^|\/)node_modules\/(?:@anthropic-ai\/claude-code|@openai\/codex|@google\/gemini-cli|@xai-org\/grok|@opencode\/cli|opencode-ai|hermes-agent)(?:\/|$)/i;
  const command = /(?:^|\/)(?:claude|codex|gemini|agy|antigravity|grok|opencode|hermes)(?:\.(?:cmd|bat|ps1|com))?$/i;
  const shell = /^(?:Lattice Aspect|resources\/elevate|resources\/native-bin\/lattice-process-broker)\.exe$/;
  const terminal = /^resources\/runtime\/node_modules\/node-pty\/(?:prebuilds\/win32-x64\/(?:conpty\/OpenConsole|winpty-agent)|third_party\/conpty\/[\d.]+\/win10-x64\/OpenConsole)\.exe$/;
  if (claudePlatform.test(name) || cliPackage.test(name) || command.test(name) ||
      (/\.exe$/i.test(name) && !shell.test(name) && !terminal.test(name))) throw new Error('Unexpected program in desktop package: ' + name);
}

function checkPackagedPrograms(root) {
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assertNoBundledAgent(path.relative(root, path.join(entry.parentPath, entry.name)));
  }
  const archive = path.join(root, 'resources/app.asar');
  const asar = createRequire(import.meta.url)('@electron/asar');
  for (const file of asar.listPackage(archive)) {
    assertNoBundledAgent('resources/app.asar/' + file.replace(/^[\\/]+/, ''));
  }
}

// The installed service loads these from its own app root. No checkout, CLI
// maintenance commands or additional scripts belong in the installed runtime.
const runtimeHelpers = ['job-lease.mjs', 'release-prune.mjs', 'build-identity.mjs', 'claude-statusline.mjs']
  .map(name => path.join('scripts', name));

/** What a GPT-Live call runs with Hermes Agent's own Python, its licence beside it (2026-12-24: no Setup had carried it, so
 * an installed copy could not make the call). Its patches, tests and Desktop plugin stay in the source. */
export const VOICE_WORKER = ['LICENSE', 'NOTICE.md', 'language_directive.txt', 'dashboard/headless_stdio.py', 'dashboard/plugin_api.py',
  ...['__init__', 'talk_auth', 'talk_capabilities', 'talk_config', 'talk_host', 'talk_identity', 'talk_tools', 'talk_wire'].map(name => 'dashboard/talk_vendor/' + name + '.py')]
  .map(name => path.join('vendor', 'hermes-live-voice', name));
const besideTheApp = [...runtimeHelpers, ...VOICE_WORKER];
/** One of those files, or a folder on the way to one. */
const carried = rel => besideTheApp.some(name => name === rel || name.startsWith(rel + path.sep));

/** A pack hook copies the exact locked production tree. Electron's normal app filters omit some runtime files. */
export function copyInstalledRuntime(from, to) {
  if (fs.existsSync(to)) throw new Error('Refusing to reuse a runtime directory.');
  for (const name of ['package.json', 'CHANGELOG.md', ...besideTheApp, 'dist/build-manifest.json', 'dist/client/index.html', 'dist/server/server/config.js',
    'dist/server/server/start.js', ...SERVER_DATA.map(file => 'dist/server/' + file), 'node_modules/node-pty/prebuilds/win32-x64/conpty.node',
    'node_modules/node-pty/prebuilds/win32-x64/conpty/conpty.dll', 'node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe']) {
    if (!fs.statSync(path.join(from, name), { throwIfNoEntry: false })?.isFile()) throw new Error('Missing runtime component ' + name);
  }
  const entries = new Set(['dist', 'node_modules', 'package.json', 'CHANGELOG.md']);
  fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false, filter: (file) => {
    const rel = path.relative(from, file);
    if (skipPackageMetadata(rel)) return false;
    const entry = fs.lstatSync(file);
    // The locked SDK ships credentials.js and declarations. Only the code files qualify for this exception.
    const sdkCode = rel.startsWith('node_modules' + path.sep) && /^credentials(?:\.d)?\.[cm]?[jt]s(?:\.map)?$/.test(path.basename(file));
    if ((rel && !carried(rel) && !entries.has(rel.split(path.sep)[0])) || entry.isSymbolicLink() || (!entry.isDirectory() && !sdkCode && CREDENTIAL.test(path.basename(file)))) {
      throw new Error('Unexpected runtime entry ' + rel);
    }
    return true;
  } });
}

export default async function afterPack({ appOutDir }) {
  const runtime = path.resolve(path.dirname(self), '../release/runtime');
  copyInstalledRuntime(runtime, path.join(appOutDir, 'resources', 'runtime'));
}

/** Make the service manifest first. The setup hash belongs in the external receipt, never inside its own bytes. */
export function packageStandalone(stage, { repo, electronDist, npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') }) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Requires Windows x64.');
  const { dir, frozen } = stage;
  const at = (...names) => path.join(dir, ...names);
  if (fs.existsSync(at('dist')) || fs.existsSync(at('release')) || fs.existsSync(at('app-stage-v2')) ||
      !frozen.commit || sourceFingerprint(dir).fingerprint !== frozen.fingerprint) throw new Error('Expected a fresh frozen checkout.');
  const env = { ...stage.env, LATTICE_INSTALL_CHANNEL: 'v2', AOS_REQUIRE_BROKER: '1', AOS_V2_DEFAULT_REPO: '',
    CSC_IDENTITY_AUTO_DISCOVERY: 'false', npm_config_offline: 'true' };
  const run = (args, cwd = dir) => execFileSync(process.execPath, args, { cwd, env, windowsHide: true, stdio: 'inherit', timeout: 1_200_000 });
  run(['scripts/licences.mjs', '--notices', '--strict-notices', '--require-cargo']);
  run(['node_modules/vite/bin/vite.js', 'build', '--config', 'client/vite.config.ts']);
  run(['node_modules/typescript/bin/tsc', '-p', 'tsconfig.server.json', '--sourceMap', 'false', '--removeComments']);
  copyServerData(dir, fs.constants.COPYFILE_EXCL);
  // Exclude fixture helpers before identity is calculated. Only files in this fresh compiler output are eligible.
  for (const name of fs.readdirSync(at('dist/server'), { recursive: true })) {
    const file = at('dist/server', name);
    if (name.split(path.sep).includes('__tests__') && fs.lstatSync(file).isFile()) fs.unlinkSync(file);
  }
  // The installed server's chunks and entry points must be present before finishBuild stamps the tree.
  run(['scripts/bundle-desktop-service.mjs']);
  run(['node_modules/typescript/bin/tsc', '-p', 'tsconfig.desktop.json', '--removeComments']);
  run(['desktop/package.mjs', '--channel', 'v2', '--standalone', '--require-broker']);
  const result = finishBuild(stage, { repo, shell: true, channel: 'v2' });
  const runtime = at('release/runtime');
  fs.mkdirSync(runtime, { recursive: true });
  const { name, version, type, engines, dependencies } = json(at('package.json'));
  save(path.join(runtime, 'package.json'), { name, version, type, private: true, engines, dependencies });
  const lock = path.join(runtime, 'package-lock.json');
  fs.copyFileSync(at('package-lock.json'), lock, fs.constants.COPYFILE_EXCL);
  run([npmCli, 'ci', '--omit=dev', '--offline', '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund'], runtime);
  if (digest(lock) !== stage.toolchain.lockfile) throw new Error('Production lockfile drift.');
  fs.unlinkSync(lock);
  fs.cpSync(at('dist'), path.join(runtime, 'dist'), { recursive: true });
  fs.copyFileSync(at('CHANGELOG.md'), path.join(runtime, 'CHANGELOG.md'), fs.constants.COPYFILE_EXCL);
  for (const file of besideTheApp) {
    fs.mkdirSync(path.dirname(path.join(runtime, file)), { recursive: true });
    fs.copyFileSync(at(file), path.join(runtime, file), fs.constants.COPYFILE_EXCL);
  }
  const config = json(at('electron-builder.v2.json'));
  const release = /^(\d+\.\d+\.\d+)(?:-beta\.([1-9]\d*))?$/.exec(version);
  if (!release || Number(release[2] ?? 0) > 65535) throw new Error('Invalid Windows release version.');
  config.buildNumber = release[2] ?? '0';
  config.buildVersion = release[1] + '.' + config.buildNumber;
  save(at('release/standalone.json'), { ...config, afterPack: at('scripts/package-v2-standalone.mjs'), ...(electronDist ? { electronDist } : {}) });
  run(['node_modules/electron-builder/out/cli/cli.js', '--config', 'release/standalone.json', '--win', '--publish', 'never']);
  const setup = setupIn(at('release/v2'), 'v2');
  if (!setup) throw new Error('No v2 setup produced.');
  const nameOnDisk = 'release/v2/' + setup;
  const packed = at('release/v2/win-unpacked/resources');
  checkPackagedPrograms(path.dirname(packed));
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    if (digest(path.join(packed, file)) !== digest(at(file))) throw new Error('Packaged notice mismatch: ' + file);
  }
  if (release[1] === '1.0.0' && release[2]) {
    if (digest(at('client/src/workspaces/settings/beta-notice.txt')) !== digest(at('release/v2', setup.replace(/\.exe$/, '.txt')))) {
      throw new Error('Private beta download notice mismatch.');
    }
  }
  const production = treeHash(path.join(packed, 'runtime'));
  if (!production.files || production.hash !== treeHash(runtime, skipPackageMetadata).hash || digest(path.join(packed, 'runtime/dist/build-manifest.json')) !== result.manifestSha256 ||
      digest(path.join(packed, 'native-bin/lattice-process-broker.exe')) !== json(at('app-stage-v2/native-bin/manifest.json')).brokerBinarySha256 ||
      sourceFingerprint(dir).fingerprint !== frozen.fingerprint) throw new Error('Standalone package verification failed.');
  const receipt = { buildId: result.manifest.buildId, source: frozen.fingerprint, manifestSha256: result.manifestSha256,
    shell: digest(path.join(packed, 'app.asar')), production, installer: { name: nameOnDisk, sha256: digest(at(nameOnDisk)), bytes: fs.statSync(at(nameOnDisk)).size } };
  save(at('release/v2/standalone-receipt.json'), receipt);
  return { result, receipt };
}

if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  const repo = path.resolve(path.dirname(self), '..');
  const [flag, destination, extra] = process.argv.slice(2);
  if (flag !== '--out-dir' || !destination || extra || !path.isAbsolute(destination)) throw new Error('Use --out-dir with an absolute path outside the repository.');
  const backups = path.join(fs.realpathSync.native(path.dirname(destination)), path.basename(destination));
  const relative = path.relative(fs.realpathSync.native(repo), backups);
  if (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) throw new Error('Choose an output folder outside the checkout.');
  fs.mkdirSync(backups);
  const stage = stageBuild({ repo, backups, attemptId: 'standalone' });
  const { receipt } = packageStandalone(stage, { repo });
  console.log(path.join(stage.dir, receipt.installer.name), receipt.installer.sha256);
}
