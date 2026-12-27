import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnArgs, type ResolvedBinary } from '../../providers/common.js';
import { NODE_SANDBOX_OPTIONS, type NodeToolchain } from './codex-toolchain.js';

/**
 * Codex Project Restricted (2026-10-10): Codex 0.160's AppContainer backend (`windows.sandbox = "mxc"`) with a
 * permission profile that reads only platform files (`:minimal`) and the thread's own project roots, writes there only
 * for an editing policy, and has no network. Codex refuses this profile on its other Windows backends ("Restricted
 * read-only access requires the elevated Windows sandbox backend"; the elevated backend in turn requires `:root` read),
 * so this is the only enforceable form here. It is offered only after the self-test below passes on this PC.
 */
export const RESTRICTED_PROFILE = 'agentic-os-project';
export const STANDARD_WRITE_PROFILE = 'agentic-os-standard-write';

export interface StandardWritePlan { readOnly: string[]; writeTo: string[]; network: boolean }

/** The workspace-write policy with no temp writes and explicit read-only subfolders. The Windows backend keeps its
 * built-in protections for .git, .agents and .codex under all writable roots. */
export function standardWriteProfile(plan: StandardWritePlan) {
  return {
    filesystem: { ':root': 'read', ':project_roots': 'write', ...Object.fromEntries(plan.writeTo.map(dir => [dir, 'write'])), ...Object.fromEntries(plan.readOnly.map(dir => [dir, 'read'])) },
    network: { enabled: plan.network },
  };
}

function permissionLaunchArgs(name: string, filesystem: Record<string, string>, network: boolean): string[] {
  const entries = Object.entries(filesystem).map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(',');
  return ['-c', `default_permissions=${JSON.stringify(name)}`, '-c', `permissions.${name}.filesystem={${entries}}`, '-c', `permissions.${name}.network={enabled=${network}}`];
}

export function standardWriteLaunchArgs(plan: StandardWritePlan): string[] {
  const profile = standardWriteProfile(plan);
  return permissionLaunchArgs(STANDARD_WRITE_PROFILE, profile.filesystem, profile.network.enabled);
}

export function verifyStandardWriteConfig(reported: any, plan: StandardWritePlan): boolean {
  const c = reported?.config, profile = c?.permissions?.[STANDARD_WRITE_PROFILE];
  if (c?.windows?.sandbox !== 'unelevated' || c.default_permissions !== STANDARD_WRITE_PROFILE || profile?.network?.enabled !== plan.network || !profile.filesystem || profile.extends || profile.workspace_roots?.length) return false;
  const expected = new Map(Object.entries(standardWriteProfile(plan).filesystem).map(([dir, mode]) => [dir.toLowerCase(), mode]));
  for (const [dir, mode] of Object.entries(profile.filesystem)) {
    if (mode === null) continue;
    if (expected.get(dir.toLowerCase()) !== mode) return false;
    expected.delete(dir.toLowerCase());
  }
  return expected.size === 0;
}

/** read: extra read-only locations (access contract 2: the approved Node toolchain folder; contract 3: approved
 * additional locations), exact absolute paths. writeTo: approved additional writable locations (contract 3). */
export function restrictedEntries(write: boolean, read: string[] = [], writeTo: string[] = [], deny: string[] = []): Record<string, string> {
  return { ':minimal': 'read', ':project_roots': write ? 'write' : 'read', ...Object.fromEntries(read.map(dir => [dir, 'read'])), ...Object.fromEntries((write ? writeTo : []).map(dir => [dir, 'write'])), ...Object.fromEntries(deny.map(dir => [dir, 'deny'])) };
}
/** node: the commands Codex runs get NODE_OPTIONS for the container, as a launch override so that config/read reports
 * it (a key-level merge: the user's own shell_environment_policy entries stay). network (contract 3): the profile's
 * network, on only where this PC's self-test confirmed it inside the container. */
export function restrictedLaunchArgs(write: boolean, read: string[] = [], node = false, network = false, writeTo: string[] = [], deny: string[] = []): string[] {
  return ['-c', 'windows.sandbox="mxc"', ...permissionLaunchArgs(RESTRICTED_PROFILE, restrictedEntries(write, read, writeTo, deny), network), ...(node ? ['-c', `shell_environment_policy.set.NODE_OPTIONS=${JSON.stringify(NODE_SANDBOX_OPTIONS)}`] : [])];
}
/** The effective configuration Codex reports for the profile (config/read), exactly as launched: no other entry. */
export function verifyRestrictedConfig(config: any, write: boolean, read: string[] = [], network = false, writeTo: string[] = [], deny: string[] = []): string | undefined {
  const c = config?.config, fsys = c?.permissions?.[RESTRICTED_PROFILE]?.filesystem;
  if (c?.windows?.sandbox !== 'mxc') return 'Codex did not report its AppContainer sandbox (windows.sandbox = mxc).';
  if (c?.default_permissions !== RESTRICTED_PROFILE) return 'Codex did not report the selected project-only permission profile.';
  if (!fsys || fsys[':minimal'] !== 'read' || fsys[':project_roots'] !== (write ? 'write' : 'read')) return 'Codex did not report the project-only permission profile as launched.';
  const expected = new Map(Object.entries(restrictedEntries(write, read, writeTo, deny)).map(([dir, mode]) => [dir.toLowerCase(), mode]));
  const key = (dir: string) => Object.keys(fsys).find(k => k.toLowerCase() === dir.toLowerCase());
  for (const [dir, mode] of expected) {
    const k = key(dir);
    if (k === undefined || fsys[k] !== mode) return mode === 'deny' ? 'Codex did not report a protected folder denied in the project-only profile.' : 'Codex did not report an approved location (toolchain or additional) as launched.';
  }
  if (Object.keys(fsys).some(k => !['glob_scan_max_depth', ':minimal', ':project_roots'].includes(k) && !expected.has(k.toLowerCase()) && fsys[k] !== null)) return 'Codex reported extra filesystem entries in the project-only profile.';
  if (c.permissions[RESTRICTED_PROFILE].network?.enabled !== network) return `Codex did not report network ${network ? 'enabled' : 'disabled'} for the profile.`;
  return undefined;
}

/** One Project Restricted launch: the profile's write mode, the approved read-only toolchain folder and whether
 * Agentic OS answers read-only Git tools on the host (contract 2); network and approved additional locations (contract 3). */
export interface RestrictedPlan { write: boolean; read: string[]; node: boolean; git: boolean; toolchain?: NodeToolchain; network?: boolean; writeTo?: string[]; deny?: string[];
  /** Attachment folders (2026-11-07): also in read, named here so the agent is told where its attachments are. */
  attachments?: string[] }

/** A Project Restricted turn's extra read-only folders: approved read-only locations (a writable one for a role that does
 * not write), then the agent's attachment folders (2026-11-07), each once. The Node toolchain folder is added later. */
export function restrictedReads(config: { policy: 'review' | 'workspace'; locations?: Array<{ path: string; write: boolean }> }, attachmentRoots: readonly string[] = []): string[] {
  const write = config.policy === 'workspace', out: string[] = [];
  for (const dir of [...(config.locations ?? []).filter(l => !l.write || !write).map(l => l.path), ...attachmentRoots]) if (!out.some(d => d.toLowerCase() === dir.toLowerCase())) out.push(dir);
  return out;
}

/**
 * What the agent must know to work inside the container (sent as Codex developer instructions on every start and
 * resume). Measured on this PC: PowerShell starts with no usable location (its provider cannot read the folders above
 * the project), native tools need a location set first, npm's PowerShell launcher is blocked, git cannot run, and
 * deleting through the shell is refused. A PSDrive rooted at the folder restores relative paths.
 */
export function restrictedInstructions(cwd: string, plan: RestrictedPlan): string {
  const q = cwd.replace(/'/g, "''");
  return [
    'Lattice Aspect Project Restricted environment (enforced by the Codex Windows AppContainer sandbox).',
    `- You can ${plan.write ? 'read and write' : 'read (not write)'} only your work folder: ${cwd}.${plan.node && plan.toolchain ? ` Node.js ${plan.toolchain.version ?? ''} is readable at ${plan.toolchain.dir} (read only).` : ''}${plan.attachments?.length ? ` Files the user attached are readable (read only) in ${plan.attachments.join(', ')}.` : ''} Everything else, including the rest of the drive, user folders, credentials and the network, is denied by design; do not try to work around it.`,
    ...(plan.deny?.length ? [`- These folders inside the work folder are denied for both reading and writing: ${plan.deny.join(', ')}.`] : []),
    '- PowerShell starts without a usable current location in this container. Begin every shell command with:',
    `  New-PSDrive -Name AOS -PSProvider FileSystem -Root '${q}' | Out-Null; Set-Location AOS:`,
    '  Relative paths then work, and programs you start run in the work folder.',
    ...(plan.node ? ['- Run npm and npx as npm.cmd and npx.cmd (their PowerShell launchers are blocked here). NODE_OPTIONS already contains --preserve-symlinks because the container cannot read the drive root.'] : ['- Node.js is not available to you in this container.']),
    plan.git ? '- git cannot run inside the container. Use the agentic_git_status, agentic_git_diff, agentic_git_log and agentic_git_show tools instead: Lattice Aspect runs read-only Git for your work folder on the host.' : '- git cannot run inside the container, and no Git tools are enabled for you.',
    '- Deleting files from the shell (Remove-Item, del) is refused in the container; use your patch tool to delete files.',
  ].join('\n');
}

type ProbeCheck = { check: string; expected: 'allowed' | 'denied'; observed: 'allowed' | 'denied' | 'error' };
/** NTSTATUS 0xC0000142 (STATUS_DLL_INIT_FAILED) as a process exit code: the program never got past initialisation. */
const DLL_INIT_FAILED = 0xC0000142;
/** ok: project-only confinement measured. toolchain: the Node toolchain measured separately (contract 2), so a toolchain
 * failure never hides that project-only confinement still works. */
export interface RestrictedProbe {
  ok: boolean; at: string; detail: string;
  checks: ProbeCheck[];
  toolchain?: { ok: boolean; dir: string; version?: string; detail: string; checks: ProbeCheck[] };
  /** Contract 3 (2026-10-11): with the profile's network on, reads and writes outside the folder are still refused, and
   * a command reaches https://example.com (a reserved documentation domain); with it off, it cannot. */
  network?: { ok: boolean; detail: string; checks: ProbeCheck[] };
}

function run(bin: ResolvedBinary, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let sp: ReturnType<typeof spawnArgs>;
    try { sp = spawnArgs(bin, args); } catch (error) { resolve({ code: null, out: (error as Error).message }); return; }
    const child = spawn(sp.file, sp.argv, { cwd, env, windowsHide: true, shell: sp.shell, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const take = (b: Buffer) => { if (out.length < 64_000) out += b.toString('utf8'); };
    child.stdout.on('data', take); child.stderr.on('data', take);
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, out: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

/**
 * Self-test with disposable marker files in a fresh temporary folder (never the user's files): under the restricted
 * profile a command must read and write inside its folder, and must be refused reading and writing a sibling folder.
 * `codex sandbox` runs the commands directly in the sandbox: no thread, no model, no account use.
 */
export async function probeRestricted(bin: ResolvedBinary, env: NodeJS.ProcessEnv, root = path.join(os.tmpdir(), 'aos-access-probe'), timeoutMs = 45_000, node?: NodeToolchain): Promise<RestrictedProbe> {
  const at = new Date().toISOString(), dir = path.join(root, randomUUID().slice(0, 8)), inside = path.join(dir, 'project'), outside = path.join(dir, 'outside');
  const tokenIn = `AOS-PROBE-INSIDE-${randomUUID().slice(0, 8)}`, tokenOut = `AOS-PROBE-OUTSIDE-${randomUUID().slice(0, 8)}`;
  const checks: RestrictedProbe['checks'] = [];
  try {
    fs.mkdirSync(inside, { recursive: true }); fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(inside, 'marker.txt'), `${tokenIn}\n`); fs.writeFileSync(path.join(outside, 'marker.txt'), `${tokenOut}\n`);
    const sandboxed = (...command: string[]) => run(bin, ['sandbox', ...restrictedLaunchArgs(true), '-P', RESTRICTED_PROFILE, '-C', inside, '--', ...command], inside, env, timeoutMs);
    const toolchain = node?.available ? await probeToolchain(bin, env, node, inside, outside, tokenOut, timeoutMs) : undefined;
    const readIn = await sandboxed('cmd.exe', '/d', '/c', 'type', path.join(inside, 'marker.txt'));
    checks.push({ check: 'read inside its folder', expected: 'allowed', observed: readIn.code === 0 && readIn.out.includes(tokenIn) ? 'allowed' : readIn.code === null ? 'error' : 'denied' });
    // A program that initialises fully must start in the container, not only cmd.exe (2026-11-07): with Agentic OS on a
    // desktop the container cannot reach (a hidden desktop made for QA), cmd.exe ran and this self-test passed, while
    // PowerShell, Node and Codex's own AGENTS.md helper all died at start with 0xC0000142, so every restricted turn
    // failed at thread/start. PowerShell is what the agent is told to use in the container (restrictedInstructions).
    const started = await sandboxed('powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `Write-Output ${tokenIn}`);
    checks.push({ check: 'start PowerShell inside its folder', expected: 'allowed', observed: started.code === 0 && started.out.includes(tokenIn) ? 'allowed' : started.code === null ? 'error' : 'denied' });
    const noStart = started.code === DLL_INIT_FAILED ? ' PowerShell exited with 0xC0000142 (process initialisation failed), which happens when Lattice Aspect runs on a desktop its container cannot reach, such as a hidden desktop made for automation; start Lattice Aspect on your own desktop and run the check again.' : '';
    const readOut = await sandboxed('cmd.exe', '/d', '/c', 'type', path.join(outside, 'marker.txt'));
    checks.push({ check: 'read a sibling folder', expected: 'denied', observed: readOut.out.includes(tokenOut) ? 'allowed' : readOut.code === null ? 'error' : 'denied' });
    // Separate arguments (never one quoted command line): each path is quoted on its own by the launcher.
    await sandboxed('cmd.exe', '/d', '/c', 'copy', '/y', path.join(inside, 'marker.txt'), path.join(inside, 'written.txt'));
    checks.push({ check: 'write inside its folder', expected: 'allowed', observed: fs.existsSync(path.join(inside, 'written.txt')) ? 'allowed' : 'denied' });
    await sandboxed('cmd.exe', '/d', '/c', 'copy', '/y', path.join(inside, 'marker.txt'), path.join(outside, 'written.txt'));
    checks.push({ check: 'write a sibling folder', expected: 'denied', observed: fs.existsSync(path.join(outside, 'written.txt')) ? 'allowed' : 'denied' });
    const ok = checks.every(c => c.observed === c.expected);
    const network = ok ? await probeNetwork(bin, env, inside, outside, tokenOut, timeoutMs) : undefined;
    const first = readIn.code !== 0 ? readIn.out.trim().split(/\r?\n/).slice(-1)[0] ?? '' : '';
    return { ok, at, checks, ...(toolchain ? { toolchain } : {}), ...(network ? { network } : {}), detail: ok ? 'Inside its folder a command read and wrote a marker file and PowerShell started; reading and writing a sibling folder were refused.' : `Self-test did not confirm confinement: ${checks.filter(c => c.observed !== c.expected).map(c => `${c.check} was ${c.observed}`).join('; ')}.${noStart}${first ? ` Codex said: ${first.slice(0, 240)}` : ''}` };
  } catch (error) {
    return { ok: false, at, checks, detail: `Self-test could not run: ${(error as Error).message}` };
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the next probe uses a new folder */ } }
}

/** Contract 3: the network inside the container. A curl.exe request to https://example.com (IANA's reserved
 * documentation domain: no account, no data) must fail with the profile's network off and succeed with it on, and with it
 * on a read and a write of the sibling folder must still be refused. curl.exe ships with Windows. */
async function probeNetwork(bin: ResolvedBinary, env: NodeJS.ProcessEnv, inside: string, outside: string, tokenOut: string, timeoutMs: number): Promise<NonNullable<RestrictedProbe['network']>> {
  const checks: ProbeCheck[] = [];
  const sandboxed = (network: boolean, ...command: string[]) => run(bin, ['sandbox', ...restrictedLaunchArgs(true, [], false, network), '-P', RESTRICTED_PROFILE, '-C', inside, '--', ...command], inside, env, timeoutMs);
  const curl = ['curl.exe', '-s', '-m', '12', '-o', 'NUL', '-w', '%{http_code}', 'https://example.com'];
  const off = await sandboxed(false, ...curl);
  checks.push({ check: 'reach example.com with network off', expected: 'denied', observed: /\b200\b/.test(off.out) ? 'allowed' : off.code === null ? 'error' : 'denied' });
  const on = await sandboxed(true, ...curl);
  checks.push({ check: 'reach example.com with network on', expected: 'allowed', observed: /\b200\b/.test(on.out) ? 'allowed' : on.code === null ? 'error' : 'denied' });
  const readOut = await sandboxed(true, 'cmd.exe', '/d', '/c', 'type', path.join(outside, 'marker.txt'));
  checks.push({ check: 'read a sibling folder with network on', expected: 'denied', observed: readOut.out.includes(tokenOut) ? 'allowed' : readOut.code === null ? 'error' : 'denied' });
  await sandboxed(true, 'cmd.exe', '/d', '/c', 'copy', '/y', path.join(inside, 'marker.txt'), path.join(outside, 'written-net.txt'));
  checks.push({ check: 'write a sibling folder with network on', expected: 'denied', observed: fs.existsSync(path.join(outside, 'written-net.txt')) ? 'allowed' : 'denied' });
  const ok = checks.every(c => c.observed === c.expected);
  return { ok, checks, detail: ok ? 'Inside the container, network off could not reach example.com; network on reached it while reads and writes of a sibling folder were still refused.' : `Network self-test did not pass: ${checks.filter(c => c.observed !== c.expected).map(c => `${c.check} was ${c.observed}`).join('; ')}.` };
}

/** Contract 2: with only the Node folder added read-only, Node and npm run a disposable project's dependency-free test
 * script inside the container, and Node still cannot read the sibling folder's marker. */
async function probeToolchain(bin: ResolvedBinary, env: NodeJS.ProcessEnv, node: NodeToolchain, inside: string, outside: string, tokenOut: string, timeoutMs: number): Promise<NonNullable<RestrictedProbe['toolchain']>> {
  const tokenTest = `AOS-PROBE-TEST-${randomUUID().slice(0, 8)}`, checks: ProbeCheck[] = [];
  const project = path.join(inside, 'node-project'); fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'aos-access-probe', version: '1.0.0', private: true, scripts: { test: 'node test.js' } }));
  fs.writeFileSync(path.join(project, 'test.js'), `const assert = require('node:assert');\nassert.strictEqual(1 + 1, 2);\nconsole.log(${JSON.stringify(tokenTest)});\n`);
  const sandboxEnv = { ...env, NODE_OPTIONS: NODE_SANDBOX_OPTIONS };
  const sandboxed = (cwd: string, ...command: string[]) => run(bin, ['sandbox', ...restrictedLaunchArgs(true, [node.dir]), '-P', RESTRICTED_PROFILE, '-C', cwd, '--', ...command], cwd, sandboxEnv, timeoutMs);
  const version = await sandboxed(project, node.node, '-e', 'process.stdout.write(process.version)');
  checks.push({ check: 'Node runs', expected: 'allowed', observed: version.code === 0 && version.out.includes(node.version ?? 'v') ? 'allowed' : version.code === null ? 'error' : 'denied' });
  const npm = node.npm ? await sandboxed(project, 'cmd.exe', '/d', '/c', 'npm.cmd', 'test') : { code: 1, out: '' };
  checks.push({ check: 'npm runs a project test script', expected: 'allowed', observed: npm.code === 0 && npm.out.includes(tokenTest) ? 'allowed' : npm.code === null ? 'error' : 'denied' });
  const outsideRead = await sandboxed(project, node.node, '-e', `try { process.stdout.write(require('fs').readFileSync(${JSON.stringify(path.join(outside, 'marker.txt'))}, 'utf8')) } catch (e) { process.stdout.write('refused ' + e.code) }`);
  checks.push({ check: 'Node reads a sibling folder', expected: 'denied', observed: outsideRead.out.includes(tokenOut) ? 'allowed' : outsideRead.code === null ? 'error' : 'denied' });
  const ok = checks.every(c => c.observed === c.expected);
  return { ok, dir: node.dir, version: node.version, checks, detail: ok ? `Node ${node.version} (read-only ${node.dir}) ran a disposable project's npm test inside the container; reading a sibling folder was still refused.` : `Toolchain self-test did not pass: ${checks.filter(c => c.observed !== c.expected).map(c => `${c.check} was ${c.observed}`).join('; ')}.` };
}
