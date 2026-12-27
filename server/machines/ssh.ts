import { execFile, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MACHINE_SSH } from '../../shared/machines.js';
import { buildSanitizedSshEnv, resolveSshBinary } from '../headless-host/ssh-transport.js';
import { coded } from '../lib/http.js';

/**
 * The SSH side of "Other computers" (2026-12-22, docs/LOCAL-MODELS.md). The person's own OpenSSH signs in, with the key
 * their SSH settings name; this app never opens a key. `ssh -G` says what a name in those settings stands for, and the
 * connection is then made without the settings file, so nothing else in it (another forward, a command) comes along.
 * The computer must already be known to this PC (StrictHostKeyChecking=yes), and no prompt can appear (BatchMode).
 */
export interface SshTarget { host: string; user?: string; port: number; identities: string[]; knownHosts: string[] }
export interface Forward { local: number; remote: number }

/** The helper as this build ships it, with the list of what a ComfyUI set-up downloads, and the short hash that names its file there. */
export function helperFile(): { source: string; hash: string } {
  const own = (file: URL) => fs.readFileSync(fileURLToPath(file), 'utf8').replace(/\r\n/g, '\n');
  const source = own(new URL('./helper.mjs', import.meta.url)).replace(/^const ENGINE = null;$/m, () => `const ENGINE = ${JSON.stringify(JSON.parse(own(new URL('./engine-lock.json', import.meta.url))))};`);
  return { source, hash: createHash('sha256').update(source).digest('hex').slice(0, 12) };
}

const sshEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...buildSanitizedSshEnv(env), ...(process.platform !== 'win32' && env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: env.SSH_AUTH_SOCK } : {}) });

/** What `ssh -G` printed, as the connection uses it. */
export function parseTarget(text: string, home: string, exists: (file: string) => boolean = fs.existsSync): SshTarget {
  const all = new Map<string, string[]>();
  for (const line of text.split(/\r?\n/)) { const i = line.indexOf(' '); if (i > 0) { const k = line.slice(0, i).toLowerCase(); all.set(k, [...(all.get(k) ?? []), line.slice(i + 1).trim()]); } }
  const one = (k: string) => all.get(k)?.[0];
  const via = [one('proxyjump'), one('proxycommand')].find((v) => v && v !== 'none');
  if (via) throw coded('Your SSH settings reach this computer through another one (ProxyJump or ProxyCommand). Lattice Aspect can’t connect that way yet.', 'UNSUPPORTED');
  const full = (p: string) => p.replace(/^"|"$/g, '').replace(/^~(?=[\\/])/, home).replace(/^__PROGRAMDATA__/i, process.env.ProgramData ?? 'C:/ProgramData');
  const host = one('hostname'), port = Number(one('port') ?? 22);
  if (!host || !MACHINE_SSH.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw coded('Your SSH settings give no usable address for this computer.', 'BAD_REQUEST');
  const user = one('user');
  // a list of files on one line is parted by spaces, unless the one file's own name has them
  const files = (all.get('userknownhostsfile') ?? []).flatMap((l) => (exists(full(l)) ? [l] : l.split(/\s+/))).map(full).filter((f) => exists(f));
  return { host, ...(user && /^[A-Za-z0-9._-]{1,64}$/.test(user) ? { user } : {}), port, identities: (all.get('identityfile') ?? []).map(full).filter((f) => exists(f)).slice(0, 6), knownHosts: files };
}

export async function resolveTarget(ssh: string, home: string, env: NodeJS.ProcessEnv = process.env): Promise<SshTarget> {
  if (!MACHINE_SSH.test(ssh)) throw coded('Enter a name from your SSH settings, or name@address.', 'BAD_REQUEST');
  const out = await new Promise<string>((resolve, reject) => execFile(program(env)[0], [...program(env)[1], '-G', '--', ssh], { env: sshEnv(env), timeout: 8_000, windowsHide: true, maxBuffer: 256 * 1024 }, (error, stdout) => (error ? reject(coded(`This PC’s SSH couldn’t read its settings for ${ssh}.`, 'UNAVAILABLE')) : resolve(stdout))));
  return parseTarget(out, home);
}

const quoted = (file: string) => `"${file.replace(/\\/g, '/')}"`;
/** One connection: the forwards, each from 127.0.0.1 here to 127.0.0.1 there, and one command. */
export function sshArgs(t: SshTarget, forwards: readonly Forward[], command: string): string[] {
  if (!t.knownHosts.length) throw coded('This PC doesn’t know this computer yet. Connect to it once with ssh in a terminal and confirm its key, then try again.', 'UNAVAILABLE');
  return ['-F', 'none', '-T', '-p', String(t.port), ...forwards.flatMap((f) => ['-L', `127.0.0.1:${f.local}:127.0.0.1:${f.remote}`]),
    ...['ExitOnForwardFailure=yes', 'BatchMode=yes', 'StrictHostKeyChecking=yes', `UserKnownHostsFile=${t.knownHosts.map(quoted).join(' ')}`, ...(t.identities.length ? ['IdentitiesOnly=yes'] : []),
      'ForwardAgent=no', 'ForwardX11=no', 'GatewayPorts=no', 'PermitLocalCommand=no', 'ConnectTimeout=10', 'ServerAliveInterval=15', 'ServerAliveCountMax=3'].flatMap((o) => ['-o', o]),
    ...t.identities.flatMap((f) => ['-i', f]), '--', t.user ? `${t.user}@${t.host}` : t.host, command];
}

/** What ssh said, as a person would want it. The rest of its words are left out: they name files and versions. */
export function sshProblem(stderr: string, label: string): string {
  const has = (re: RegExp) => re.test(stderr);
  if (has(/REMOTE HOST IDENTIFICATION HAS CHANGED/i)) return `${label} no longer has the identity this PC knows. If it was reinstalled, confirm its new key once with ssh in a terminal. If not, don’t connect to it.`;
  if (has(/Host key verification failed|host key is known|authenticity of host/i)) return `This PC doesn’t know ${label} yet. Connect to it once with ssh in a terminal and confirm its key, then try again.`;
  if (has(/Permission denied|Too many authentication failures/i)) return `${label} didn’t accept this PC’s SSH key. If the key has a passphrase, unlock it in your SSH agent first.`;
  if (has(/Could not resolve hostname/i)) return `This PC can’t find ${label} by that name.`;
  if (has(/Connection timed out|No route to host|Network is unreachable|Operation timed out/i)) return `${label} didn’t answer. Check that it is on and on the same network.`;
  if (has(/Connection refused/i)) return `${label} is on, but it isn’t accepting SSH connections.`;
  if (has(/cannot listen to port|Address already in use/i)) return `This PC couldn’t open its end of the connection to ${label}. Try again.`;
  return `The SSH connection to ${label} ended before it was ready.`;
}

/** The names in the person's SSH settings, to pick from. Patterns are left out, and only the names are read. */
export function knownHosts(home: string): string[] {
  try {
    const text = fs.readFileSync(path.join(home, '.ssh', 'config'), 'utf8');
    return [...new Set(text.split(/\r?\n/).flatMap((l) => /^\s*Host\s+(.+?)\s*$/i.exec(l)?.[1]?.split(/\s+/) ?? []).filter((n) => !/[*?!]/.test(n) && MACHINE_SSH.test(n)))].slice(0, 40);
  } catch { return []; }
}

// The commands sent, in words every login shell passes on unchanged to sh (fish and csh included): one pair of single
// quotes, and no single quote or backslash inside.
const DIR = 'd="$HOME/.local/share/lattice-aspect"';
const NODE = 'n=$(command -v node || true); for p in /usr/local/bin/node /usr/bin/node "$HOME"/.local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do [ -n "$n" ] || { [ -x "$p" ] && n="$p"; }; done';
export const runCommand = (hash: string) => `sh -c '${DIR}; f="$d/helper-${hash}.mjs"; ${NODE}; if [ -z "$n" ]; then echo LATTICE-NO-NODE; exit 4; fi; if [ -f "$f" ]; then exec "$n" "$f" ${hash}; fi; for o in "$d"/helper-*.mjs; do if [ -f "$o" ]; then echo LATTICE-OLD-HELPER; exit 3; fi; done; echo LATTICE-NO-HELPER; exit 3'`;
export const installCommand = (hash: string, bytes: number) => `sh -c 'umask 077; ${DIR}; f="$d/helper-${hash}.mjs"; mkdir -p "$d" && cat > "$d/new.part" && [ "$(wc -c < "$d/new.part")" -eq ${bytes} ] && mv "$d/new.part" "$f" || { rm -f "$d/new.part"; echo LATTICE-NOT-INSTALLED; exit 5; }; for o in "$d"/helper-*.mjs; do [ "$o" = "$f" ] || rm -f "$o"; done; echo LATTICE-INSTALLED'`;
export const removeCommand = () => `sh -c '${DIR}; rm -f "$d"/helper-*.mjs "$d/new.part"; rmdir "$d" 2>/dev/null; echo LATTICE-REMOVED'`;

export type SshSpawn = (args: string[]) => ChildProcess;
/** The ssh program: this PC's own, or a stand-in script for tests and QA (AGENTIC_OS_SSH_STANDIN, run with this Node). */
const program = (env: NodeJS.ProcessEnv): [string, string[]] => (env.AGENTIC_OS_SSH_STANDIN ? [process.execPath, [env.AGENTIC_OS_SSH_STANDIN]] : [resolveSshBinary(undefined, env), []]);
export const spawnSsh = (env: NodeJS.ProcessEnv = process.env): SshSpawn => (args) => nodeSpawn(program(env)[0], [...program(env)[1], ...args], { env: sshEnv(env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });

/** One short command to its end, with a time limit that ends it. */
export async function once(spawn: SshSpawn, target: SshTarget, command: string, input = '', timeoutMs = 25_000): Promise<{ out: string; err: string }> {
  const child = spawn(sshArgs(target, [], command));
  let out = '', err = '';
  child.stdout?.on('data', (d: Buffer) => { if (out.length < 65_536) out += d.toString('utf8'); });
  child.stderr?.on('data', (d: Buffer) => { if (err.length < 8_192) err += d.toString('utf8'); });
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(input);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(); }, timeoutMs);
    const done = () => { clearTimeout(timer); resolve(); };
    child.once('close', done); child.once('error', (e) => { err += e.message; done(); });
  });
  return { out, err };
}

/** Free ports on 127.0.0.1, all held at once while they are looked for so no two are the same. */
export async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise<net.Server>((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => resolve(s)); })));
  const ports = servers.map((s) => (s.address() as net.AddressInfo).port);
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  return ports;
}
