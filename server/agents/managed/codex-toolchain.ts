import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * The Node.js installation a Codex Project Restricted runtime may read (access contract 2, 2026-10-10). Measured on this
 * PC with `codex sandbox` (MXC AppContainer, project-only profile): Node itself starts, but a child Node process, npm
 * and PATH lookups need its installation folder to be readable, and Node's module loader needs --preserve-symlinks
 * because the container cannot read the drive root. So the one folder that holds the `node` found on the runtime's PATH
 * is granted read-only, and nothing else: never a drive root, the user folder, a credential store, Agentic OS's own
 * data or any folder that contains them. Detection reads names and the Node version only; no file content is opened.
 */
export interface NodeToolchain { dir: string; node: string; version?: string; npm: boolean; available: boolean; reason?: string }

const CREDENTIAL_NAMES = /^(\.npmrc|npmrc|\.yarnrc(\.yml)?|\.netrc|_netrc|\.git-credentials|auth\.json|credentials(\..+)?|.*\.(pem|key|pfx|p12)|id_(rsa|ed25519|ecdsa)(\.pub)?)$/i;
const cache = new Map<string, { at: number; value: Promise<NodeToolchain> }>();
const lower = (p: string) => path.win32.resolve(p).toLowerCase();
const within = (child: string, parent: string) => { const c = lower(child), p = lower(parent).replace(/\\+$/, ''); return c === p || c.startsWith(`${p}\\`); };

/** Locations a toolchain grant must never contain or sit inside. */
export function sensitiveLocations(extra: string[] = []): { never: string[]; notAbove: string[] } {
  const home = os.homedir();
  const appData = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), local = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
  const never = [path.join(home, '.codex'), path.join(home, '.claude'), path.join(home, '.ssh'), path.join(home, '.aws'), path.join(home, '.azure'), path.join(home, '.config'), path.join(home, '.docker'), path.join(home, '.kube'), path.join(appData, 'Microsoft', 'Credentials'), path.join(local, 'Microsoft', 'Credentials'), ...extra];
  return { never, notAbove: [home, appData, local, ...never] };
}

/** First `node.exe` on the runtime's PATH, checked against the rules above. Cached per PATH for ten minutes. */
export function detectNodeToolchain(env: NodeJS.ProcessEnv, protectedRoots: string[] = []): Promise<NodeToolchain> {
  const pathValue = env.PATH ?? env.Path ?? '';
  const key = `${pathValue}|${protectedRoots.join(';')}`.toLowerCase(), hit = cache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.value;
  const value = detect(pathValue, protectedRoots);
  cache.set(key, { at: Date.now(), value });
  return value;
}

async function detect(pathValue: string, protectedRoots: string[]): Promise<NodeToolchain> {
  const none = (reason: string, dir = '', node = ''): NodeToolchain => ({ dir, node, npm: false, available: false, reason });
  if (process.platform !== 'win32') return none('The Node toolchain grant is measured for Windows only.');
  const entry = pathValue.split(';').map(s => s.trim().replace(/^"|"$/g, '')).filter(s => s && path.win32.isAbsolute(s)).find(dir => { try { return fs.statSync(path.join(dir, 'node.exe')).isFile(); } catch { return false; } });
  if (!entry) return none('No node.exe was found on the PATH Codex receives.');
  const dir = path.win32.resolve(entry), node = path.join(dir, 'node.exe');
  let real: string;
  try { real = fs.realpathSync.native(dir); } catch { return none('The Node folder could not be resolved.', dir, node); }
  if (lower(real) !== lower(dir)) return none(`Node is reached through a link (${dir} → ${real}). Put the real folder on PATH to use it here.`, dir, node);
  if (lower(path.win32.dirname(dir)) === lower(dir)) return none('Node sits at a drive root; granting it would expose the drive.', dir, node);
  const { never, notAbove } = sensitiveLocations(protectedRoots);
  const inside = never.find(p => within(dir, p));
  if (inside) return none(`Node sits inside a protected location (${inside}).`, dir, node);
  const above = notAbove.find(p => within(p, dir));
  if (above) return none(`Granting ${dir} would also expose ${above}.`, dir, node);
  // Names only: credential-looking files where npm keeps global configuration make the folder ineligible.
  for (const sub of ['', 'etc']) {
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(dir, sub)); } catch { continue; }
    const found = names.find(n => CREDENTIAL_NAMES.test(n));
    if (found) return none(`${path.join(sub, found) || found} in the Node folder looks like credential material; it is not exposed. Move it or choose another Node installation.`, dir, node);
  }
  const npm = fs.existsSync(path.join(dir, 'npm.cmd')) && fs.existsSync(path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const version = await new Promise<string | undefined>(resolve => execFile(node, ['--version'], { windowsHide: true, timeout: 10_000, env: { SystemRoot: process.env.SystemRoot } }, (error, stdout) => resolve(error ? undefined : String(stdout).trim().slice(0, 40))));
  if (!version || !/^v\d+\.\d+\.\d+/.test(version)) return none('The Node executable did not report a version.', dir, node);
  return { dir, node, version, npm, available: true };
}

/** Environment for commands Codex runs in the container when Node is granted (shell_environment_policy.set). */
export const NODE_SANDBOX_OPTIONS = '--preserve-symlinks --preserve-symlinks-main';
