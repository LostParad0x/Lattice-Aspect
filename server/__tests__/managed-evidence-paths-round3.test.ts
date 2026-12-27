import { vi, afterEach, describe, expect, it } from 'vitest';
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('Host process inspection forbidden'); } }));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { treeEvidence, handoffEvidence, projectEvidence, writerRootEvidence } from '../lib/evidence.js';
import { treeState, authorizedEvidenceRoot, writerRoot } from '../lib/git.js';
import { canonicalManagedPath, localManagedPath } from '../agents/managed/path-policy.js';
import { canonicalClaudeInput, claudeToolAllowed } from '../agents/managed/claude.js';
import { canonicalGrant } from '../agents/managed/codex.js';
import { managedScratch } from '../agents/managed/scratch.js';
import { redactSecrets } from '../agents/redact.js';
import { looksLikeSecretPath } from '../lib/paths.js';
import { pinRuntimeBinary } from '../agents/managed/binary-identity.js';
import { codexReportedVersion } from '../agents/managed/codex-contract.js';
import { resolveBinary, runCli } from '../providers/common.js';
import { runtimeEnvironment, contextBridgeEnvironment } from '../agents/managed/runtime-environment.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'round3-evidence-'));
const git = (cwd: string, args: string[]) => { if (!cwd.startsWith(os.tmpdir())) throw Error('Git outside isolated TEMP'); const r = spawnSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_OPTIONAL_LOCKS: '0', GIT_CEILING_DIRECTORIES: os.tmpdir() } }); expect(r.status, r.stderr).toBe(0); return r.stdout; };
const spec = (cwd: string) => ({ cwd, osId: 'fixture', actionId: 'fixture', text: '', config: { model: 'fixture', policy: 'workspace' as const, trustRuntime: true } });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('fresh bounded repository evidence', () => {
  it('batches 250 ordinary directories and keeps the service thread responsive for initial and fresh reads', async () => {
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1'); vi.stubEnv('GIT_CONFIG_GLOBAL', 'NUL');
    const root = temp(); git(root, ['init', '--quiet', '--template=']);
    for (let i = 0; i < 250; i++) { const dir = path.join(root, `dir-${i}`); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'file.txt'), 'first'); }
    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored/\n'); fs.mkdirSync(path.join(root, 'ignored')); fs.writeFileSync(path.join(root, 'ignored/private.txt'), 'omitted');
    let ticks = 0, maxGap = 0, last = performance.now(); const timer = setInterval(() => { const now = performance.now(); ticks++; maxGap = Math.max(maxGap, now - last); last = now; }, 5);
    try {
      const before = await treeEvidence(root); expect(before?.dirty).toBe(251); expect(before?.files?.some(f => f.path.includes('private'))).toBe(false);
      const writerTicks = ticks; expect((await writerRootEvidence(path.join(root, 'dir-0')))?.toLowerCase()).toBe(root.toLowerCase()); expect(ticks).toBeGreaterThan(writerTicks);
      fs.writeFileSync(path.join(root, 'dir-0/file.txt'), 'second'); const after = await treeEvidence(root); expect(after?.tree).not.toBe(before?.tree);
      expect(ticks).toBeGreaterThan(5); expect(maxGap).toBeLessThan(500); // Responsiveness guard, not a final performance acceptance budget.
    } finally { clearInterval(timer); }
  });
  it('a non-managed source with no project cannot enumerate its home repository; project subfolders have no enclosing facts', async () => {
    const root = temp(), sub = path.join(root, 'project'); fs.mkdirSync(sub); git(root, ['init', '--quiet', '--template=']); fs.writeFileSync(path.join(root, 'PRIVATE-HOME-FILE'), 'synthetic');
    const read = vi.spyOn(fs, 'opendirSync'); expect(authorizedEvidenceRoot(root, undefined)).toBeUndefined(); expect(read).not.toHaveBeenCalled();
    expect(await handoffEvidence({ cwd: root })).toEqual({ tree: undefined, outer: undefined, root: undefined, commits: [] });
    expect(await projectEvidence(sub, '2020-01-01T00:00:00Z')).toEqual({ git: undefined, commits: [] });
    expect((await handoffEvidence({ cwd: root, managedScratch: true })).tree?.files?.[0]?.path).toBe('PRIVATE-HOME-FILE');
  });
  it('a case-only tracked directory rename remains Git-clean on Windows', async () => {
    const root = temp(); git(root, ['init', '--quiet', '--template=']); fs.mkdirSync(path.join(root, 'MixedCase')); fs.writeFileSync(path.join(root, 'MixedCase/Tracked.txt'), 'fixture'); git(root, ['add', '.']); git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture']);
    fs.renameSync(path.join(root, 'MixedCase'), path.join(root, 'MIXEDCASE'));
    expect(treeState(root)?.dirty).toBe(0); expect((await treeEvidence(root))?.dirty).toBe(0);
  });
  // Review of 2026-11-11: a home folder kept in Git encloses every folder under it, so each folder there that is not a
  // repository of its own was keyed to the home folder for the writer lock, and all of them shared that one lock.
  it('the writer lock is keyed by the folder\'s own repository, never by a home folder kept in Git that encloses it', () => {
    const home = temp(), project = path.join(home, 'project'), notes = path.join(home, 'notes', 'sub'), other = path.join(home, 'other');
    for (const dir of [notes, other, path.join(project, 'src')]) fs.mkdirSync(dir, { recursive: true });
    git(home, ['init', '--quiet', '--template=']); git(project, ['init', '--quiet', '--template=']);
    const real = (p: string) => fs.realpathSync.native(p).toLowerCase();
    expect(writerRoot(notes, home)).toBe(notes); expect(writerRoot(other, home)).toBe(other); expect(real(writerRoot(home, home))).toBe(real(home));
    expect(real(writerRoot(path.join(project, 'src'), home))).toBe(real(project));
    // the same folder where that repository is not the home folder: the repository is its key, as for any repository
    expect(real(writerRoot(notes, temp()))).toBe(real(home));
    // second review of 2026-11-11: a folder whose files the home folder's repository does track is part of its working tree,
    // and keys on it as before; an untracked file beside them changes nothing
    const tracked = path.join(home, 'tracked', 'sub'); fs.mkdirSync(tracked, { recursive: true });
    fs.writeFileSync(path.join(home, 'tracked', 'kept.txt'), 'tracked'); fs.writeFileSync(path.join(other, 'loose.txt'), 'untracked');
    git(home, ['add', '--', 'tracked/kept.txt']);
    expect(real(writerRoot(path.join(home, 'tracked'), home))).toBe(real(home)); expect(real(writerRoot(tracked, home))).toBe(real(tracked));
    expect(writerRoot(other, home)).toBe(other);
  });
});

describe('path policy decisions after valid tool schemas', () => {
  it.each(['Q:\\must-not-contact\\outside', '\\\\must-not-contact.invalid\\share'])('rejects link target %s before target access', target => {
    const root = temp(), link = path.join(root, 'link'); fs.mkdirSync(link); const lstat = fs.lstatSync.bind(fs); let targets = 0, links = 0;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((file: any, ...args: any[]) => { if (String(file).startsWith(target)) { targets++; throw Error('TARGET ACCESS SENTINEL'); } if (String(file) === link) return { isSymbolicLink: () => true }; return (lstat as any)(file, ...args); }) as any);
    vi.spyOn(fs, 'readlinkSync').mockImplementation(() => { links++; return target; });
    for (const [tool, input] of [['Read', { file_path: 'link/a.txt' }], ['Write', { file_path: 'link/a.txt', content: 'fixture' }], ['Edit', { file_path: 'link/a.txt', old_string: 'a', new_string: 'b' }], ['Grep', { path: 'link/a.txt', pattern: 'needle' }]] as const) expect(claudeToolAllowed(spec(root), tool, input)).toMatch(/outside.*protected/);
    expect(links).toBe(4); expect(targets).toBe(0);
  });
  it('canonical spelling survives Read and Codex grant echo while identity is case insensitive', () => {
    const root = temp(), dir = path.join(root, 'MixedCase'); fs.mkdirSync(dir); const file = path.join(dir, 'FileName.txt'); fs.writeFileSync(file, 'fixture');
    expect(localManagedPath(dir.toUpperCase())).toBe(dir); expect(canonicalManagedPath(root.toUpperCase(), 'mixedcase/filename.txt')).toBe(file);
    expect(canonicalClaudeInput(spec(root), 'Read', { file_path: 'mixedcase/filename.txt' }).file_path).toBe(file);
    expect(canonicalGrant(spec(root), { fileSystem: { read: [file.toUpperCase()], write: null } })).toEqual({ read: [file], write: null });
  });
  it.each(['.terraformrc', 'terraform.rc', 'terraform.tfstate', 'service-account.json', 'gcp-sa-key.json', 'firebase-adminsdk.json', 'wp-config.php', '.vault-token', '.yarnrc.yml', 'AuthKey_fixture.p8', 'secring.gpg', 'fixture.ovpn', 'kubeconfig', 'appsettings.Production.json', 'local.settings.json', 'token.json'])('protects %s at the actual Read policy boundary', name => {
    const root = temp(); expect(looksLikeSecretPath(name)).toBe(true); expect(claudeToolAllowed(spec(root), 'Read', { file_path: name })).toMatch(/protected/);
  });
  it('separates schema failure from a real path refusal', () => { const root = temp(), stat = vi.spyOn(fs, 'lstatSync'); expect(claudeToolAllowed(spec(root), 'Write', { file_path: 'safe.txt' })).toMatch(/Required/); expect(stat).not.toHaveBeenCalled(); expect(claudeToolAllowed(spec(root), 'Write', { file_path: 'safe.txt', content: 'fixture' })).toBeUndefined(); expect(stat).toHaveBeenCalled(); });
});

describe('privacy and scratch recovery', () => {
  it('JSON-quoted and pretty-printed netrc values redact credentials without masking ordinary Default/Machine prose', () => {
    for (const text of [JSON.stringify({ netrc: 'machine fixture.invalid\nlogin user\npassword SYNTHETICSECRET' }), JSON.stringify({ netrc: 'machine fixture.invalid login user password SYNTHETICSECRET' }, null, 2)]) expect(redactSecrets(text)).not.toContain('SYNTHETICSECRET');
    expect(redactSecrets(JSON.stringify({ note: 'Default password reset is available.' }))).toContain('Default password reset');
  });
  it('Electron Node mode belongs only to an explicit helper; provider-home overrides are not silently selected', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'electron'); Object.defineProperty(process.versions, 'electron', { value: 'fixture', configurable: true });
    try { const env = { ELECTRON_RUN_AS_NODE: '1', CODEX_HOME: 'synthetic-codex', CLAUDE_CONFIG_DIR: 'synthetic-claude', PATH: 'fixture' }; expect(runtimeEnvironment(env)).toEqual({ PATH: 'fixture' }); expect(contextBridgeEnvironment(env).ELECTRON_RUN_AS_NODE).toBe('1'); expect(contextBridgeEnvironment(env).CODEX_HOME).toBeUndefined(); }
    finally { if (descriptor) Object.defineProperty(process.versions, 'electron', descriptor); else delete process.versions.electron; }
  });
  it.each(['Default password reset is available.', 'Machine learning improves password reset.', 'if (password === confirm) return true;'])('preserves prose/code: %s', text => { expect(redactSecrets(text)).toBe(text); });
  it.each(['+machine fixture.invalid login user password SYNTHETICSECRET', '> machine fixture.invalid login user password SYNTHETICSECRET', '"machine fixture.invalid login user password SYNTHETICSECRET"', 'machine fixture.invalid\\nlogin user\\npassword SYNTHETICSECRET', 'AWS_SECRET_ACCESS_KEY=SYNTHETICSECRET', 'SECRET_KEY=SYNTHETICSECRET', 'GITHUB_TOKEN=SYNTHETICSECRET', '{"token":"SYNTHETICSECRET"}', 'postgresql://user:SYNTHETICSECRET@fixture.invalid/db'])('redacts the synthetic secret in %s', text => { expect(redactSecrets(text)).not.toContain('SYNTHETICSECRET'); });
  it('protected TEMP refuses before any creation or Git initialization', () => { const root = temp(), protectedTemp = path.join(root, '.claude'); fs.mkdirSync(protectedTemp); vi.stubEnv('TEMP', protectedTemp); vi.stubEnv('TMP', protectedTemp); const mkdir = vi.spyOn(fs, 'mkdirSync'); expect(() => managedScratch(path.join(root, 'data'), 'a'.repeat(32), 'intent', [])).toThrow(/protected/); expect(mkdir).not.toHaveBeenCalled(); });
  it('same-intent EEXIST recovers after an unrecorded session; an unrelated exact leaf stays untouched', () => {
    const data = temp(), id = 'b'.repeat(32), root = managedScratch(data, id, 'intent', []); expect(managedScratch(data, id, 'intent', [])).toBe(root);
    expect(() => managedScratch(data, id, 'different', [])).toThrow(/differs/);
    fs.writeFileSync(path.join(root, '.agentic-os-creation.json'), 'unrelated'); expect(() => managedScratch(data, id, 'intent', [])).toThrow(/not adopted/); expect(fs.readFileSync(path.join(root, '.agentic-os-creation.json'), 'utf8')).toBe('unrelated');
  });
});

describe('runtime identity and Codex compatibility', () => {
  // No release is compared since 2026-11-10 (the owner: "Pinning to one version is not a solution"): the release Codex reports is read,
  // a fork or prerelease too, and it runs once its own schema offers what the adapter uses (codex-contract.test.ts).
  it.each([['10.160.0', '10.160.0'], ['0.160.0-alpha.3', '0.160.0-alpha.3'], ['0.160.0+fork', '0.160.0+fork'], ['codex/10.160.0', '10.160.0'], ['codex/0.160.0+fork', '0.160.0+fork'], ['codex_cli_rs/0.160.0 (Windows 11; x64)', '0.160.0'], ['agentic_os/0.167.0 (Windows 10.0.26300; x86_64) unknown (agentic_os; 0.2.0)', '0.167.0']])('reads the release in %s and compares it with none', (agent, release) => { expect(codexReportedVersion(agent)).toBe(release); });
  it.each(['fixture', '', 'codex/ (Windows)'])('finds no release in %j', agent => { expect(codexReportedVersion(agent)).toBeUndefined(); });
  it('async pin catches same-sized mtime-restored mutation and supports a local executable junction', async () => {
    const root = temp(), real = path.join(root, 'real'); fs.mkdirSync(real); const file = path.join(real, 'runtime.exe'); fs.writeFileSync(file, 'first'); fs.symlinkSync(real, path.join(root, 'linked'), 'junction'); const alias = path.join(root, 'linked/runtime.exe');
    const pin = await pinRuntimeBinary({ path: alias, needsShell: false }); pin(); await pin.verify(); const stamp = fs.statSync(file); fs.writeFileSync(file, 'other'); fs.utimesSync(file, stamp.atime, stamp.mtime); expect(pin).toThrow(/changed/); await expect(pin.verify()).rejects.toThrow(/changed/);
  });
  it.runIf(process.platform === 'win32')('rechecks an installed OpenCode executable reached through both the npm junction and its canonical path', async () => {
    const root = temp(), tools = path.join(root, 'tools'), other = path.join(root, 'other'), link = path.join(root, 'nodejs');
    fs.mkdirSync(tools); fs.mkdirSync(other); fs.symlinkSync(tools, link, 'junction');
    const file = path.join(tools, 'opencode.exe'), viaNpm = path.join(link, 'opencode.exe'), service = path.join(root, 'service.exe');
    fs.writeFileSync(file, 'installed code');
    const selection = { path: file, needsShell: false, identityFiles: [viaNpm, file] };
    const pin = await pinRuntimeBinary(selection, undefined, 'opencode');
    fs.linkSync(file, service);
    expect(pin).toThrow(/changed/);
    await pin.verify();
    pin();
    expect((await pinRuntimeBinary(selection, undefined, 'opencode')).identity).toEqual(pin.identity);
    fs.unlinkSync(service);
    await pin.verify();
    pin();
    fs.linkSync(file, path.join(other, 'opencode.exe'));
    fs.unlinkSync(link); fs.symlinkSync(other, link, 'junction');
    expect(pin).toThrow(/changed/);
    await expect(pin.verify()).rejects.toThrow(/changed/);
  });
  it.runIf(process.platform === 'win32')('OpenCode service hard links require a new digest before the launch gate accepts the same file', async () => {
    const root = temp(), file = path.join(root, 'opencode.exe'), service = path.join(root, 'opencode-service-1-abcd.exe');
    fs.writeFileSync(file, 'same executable');
    const binary = { path: file, needsShell: false };
    const strict = await pinRuntimeBinary(binary), pin = await pinRuntimeBinary(binary, undefined, 'opencode');
    const proof = pin.identity;
    fs.linkSync(file, service);
    expect(strict).toThrow(/changed/);
    await expect(strict.verify()).rejects.toThrow(/changed/);
    expect(pin).toThrow(/changed/);
    await pin.verify();
    pin();
    expect((await pinRuntimeBinary(binary, undefined, 'opencode')).identity).toBe(proof);
    const open = vi.spyOn(fs.promises, 'open');
    try {
      fs.unlinkSync(service);
      expect(pin).toThrow(/changed/);
      await pin.verify();
      expect(open).toHaveBeenCalledTimes(1);
      pin();
    } finally { open.mockRestore(); }
  });
  it('OpenCode refuses changed bytes, an identical replacement or drift in a companion even after rechecking', async () => {
    const root = temp(), file = path.join(root, 'opencode.exe'), companion = path.join(root, 'launcher.cmd');
    fs.writeFileSync(file, 'before'); fs.writeFileSync(companion, 'approved');
    const binary = { path: file, needsShell: false, identityFiles: [companion] };
    const pin = await pinRuntimeBinary(binary, undefined, 'opencode'), original = fs.statSync(file);
    fs.writeFileSync(file, 'mutate'); fs.utimesSync(file, original.atime, original.mtime);
    await expect(pin.verify()).rejects.toThrow(/changed/);
    const same = await pinRuntimeBinary(binary, undefined, 'opencode');
    fs.renameSync(file, path.join(root, 'old.exe')); fs.writeFileSync(file, 'mutate');
    await expect(same.verify()).rejects.toThrow(/changed/);
    const launcher = await pinRuntimeBinary(binary, undefined, 'opencode');
    fs.linkSync(companion, path.join(root, 'other.cmd'));
    await expect(launcher.verify()).rejects.toThrow(/changed/);
  });
  it('a binary is hashed once per identity, not on every pin, and again only when its file changes (second version review, 2026-11-11)', async () => {
    const file = path.join(temp(), 'runtime-once.exe'); fs.writeFileSync(file, 'first build');
    const open = vi.spyOn(fs.promises, 'open');
    try {
      const pin = await pinRuntimeBinary({ path: file, needsShell: false }); await pin.verify();
      const hashed = open.mock.calls.length;
      expect(hashed).toBe(1);
      const again = await pinRuntimeBinary({ path: file, needsShell: false }); again(); await again.verify();
      expect(open.mock.calls.length).toBe(hashed);
      // a changed file is read again, and the earlier pin no longer holds
      fs.writeFileSync(file, 'second build, longer');
      await expect(pin.verify()).rejects.toThrow(/changed/);
      expect(open.mock.calls.length).toBe(hashed + 1);
    } finally { open.mockRestore(); }
  });
  it('missing executable is actionable, and unsupported cmd has zero launch effects', async () => { await expect(pinRuntimeBinary({ path: path.join(temp(), 'missing.exe'), needsShell: false })).rejects.toThrow(/missing.*Select/); expect(await runCli({ path: path.join(temp(), 'must-not-execute.cmd'), needsShell: true }, ['--version'])).toMatchObject({ ok: false, timedOut: false, stderr: expect.stringMatching(/not started/) }); });
  it('recognized native npm launcher selects the native child itself or refuses before launch', () => {
    const root = temp(), entry = path.join(root, 'node_modules/@openai/codex/bin/codex.js'), native = path.join(root, `node_modules/@openai/codex-win32-${process.arch}/vendor/${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc/codex/codex.exe`), shim = path.join(root, 'codex.cmd'); fs.mkdirSync(path.dirname(entry), { recursive: true }); fs.writeFileSync(entry, 'synthetic launcher'); fs.writeFileSync(shim, '"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*');
    expect(resolveBinary(shim)?.unavailableReason).toMatch(/exact native/); fs.mkdirSync(path.dirname(native), { recursive: true }); fs.writeFileSync(native, 'synthetic binary'); const selected = resolveBinary(shim); expect(selected).toMatchObject({ path: native, identityFiles: [shim, entry] }); expect(selected?.prefixArgs).toBeUndefined();
  });
});
