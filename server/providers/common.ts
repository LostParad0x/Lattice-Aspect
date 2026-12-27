import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertProcessScopeOpen, trackProcess } from '../lib/process-scope.js';
import { withoutServiceSecrets } from '../lib/service-secrets.js';
import { systemTool } from '../lib/git-safety.js';

/**
 * How a CLI is found on Windows (security review 6.3, L2, 2026-11-11): where.exe by its absolute path, since a bare name
 * is searched for in the service's own working folder first, and asked for `$PATH:<name>`, which searches the PATH folders
 * only: asked for a bare name, where.exe lists a match in its working folder first (both measured with Node 26.12.1).
 */
export function whereArgs(name: string): { file: string; args: string[] } {
  return { file: systemTool('where.exe'), args: [`$PATH:${name}`] };
}

/**
 * Explicit child environment for provider CLIs: a copy of the service environment with the nested-session
 * markers removed (Claude Code refuses to start inside another Claude Code session; the managed child is
 * intentional and user-initiated).
 */
export function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = withoutServiceSecrets(process.env);
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_CODE_SSE_PORT;
  // npm shims use process.execPath. In the desktop app that is Electron; its Node mode runs the CLI normally.
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

export interface ResolvedBinary {
  path: string;
  /** .cmd/.bat shims on Windows must run through cmd.exe. */
  needsShell: boolean;
  /** Arguments that always come first (an npm shim unwrapped to `node <entry.js>`). */
  prefixArgs?: string[];
  /** Name to show in commands and logs. */
  display?: string;
  /** Additional launcher files whose identities are part of the selected runtime chain. */
  identityFiles?: string[];
  unavailableReason?: string;
}

/**
 * A user-initiated runtime scan must not be limited to the environment the desktop app inherited when it opened.
 * `readWindowsPath` is deliberately injectable: tests supply a stand-in registry reader, and production never writes
 * the registry or PATH.  The reader returns the two raw registry values (machine and user), before expansion.
 */
export interface BinaryLookupOptions {
  /** Background startup warming only uses already known folders and the inherited PATH. A warm-up miss never replaces discovery. */
  warmUp?: boolean;
  fresh?: boolean;
  /** Raw machine/user registry PATH values, prepared once by RuntimeDetector for a complete scan. */
  windowsPath?: readonly string[];
  readWindowsPath?: () => readonly string[] | Promise<readonly string[]>;
  /** Extra absolute folders for a bounded, stand-in lookup. Production uses only documented runtime folders below. */
  extraWindowsFolders?: readonly string[];
  /** Test seam for proving registry-only discovery without consulting this process's inherited PATH. */
  skipPathSearch?: boolean;
}

const binaryName = (name: string) => /^[A-Za-z0-9._-]+$/.test(name);
const localWindowsFolder = (folder: string): string | undefined => {
  const value = folder.trim().replace(/^"|"$/g, '');
  // Do not let a current directory, a relative entry, or a network share become executable search input.
  if (!value || value.includes('\0') || value.includes('%') || /^[\\/]{2}/.test(value) || !/^[A-Za-z]:[\\/]/.test(value)) return undefined;
  return path.resolve(value);
};
const isFile = (file: string) => { try { return fs.statSync(file).isFile(); } catch { return false; } };

/** Expand only Windows-style environment references in a registry PATH value; unknown references stay unusable. */
function expandWindowsPath(value: string, env: NodeJS.ProcessEnv = process.env): string {
  // Windows' process environment lookup is case-insensitive. Do not enumerate unrelated environment values here.
  const lookup = (key: string) => env[key] ?? env[key.toUpperCase()] ?? env[key.toLowerCase()];
  let expanded = value;
  for (let i = 0; i < 4; i++) {
    const next = expanded.replace(/%([^%\r\n]{1,128})%/g, (whole, key: string) => lookup(key) ?? whole);
    if (next === expanded) break;
    expanded = next;
  }
  return expanded;
}

/** Read one Windows Environment\Path value with the registry executable by its System32 path, no shell and a short bound. */
function registryPathOutput(output: string): string | undefined {
  const line = output.split(/\r?\n/).find((entry) => /^\s*Path\s+REG_(?:SZ|EXPAND_SZ)\s+/i.test(entry));
  const value = line?.replace(/^\s*Path\s+REG_(?:SZ|EXPAND_SZ)\s+/i, '').trim();
  return value && value.length <= 32_767 ? value : undefined;
}

/** The same two registry reads off the service thread. A full runtime scan calls this once and shares its values. */
export async function readWindowsPathNowAsync(): Promise<string[]> {
  // A launcher may deliberately provide a smaller environment than the Windows account.
  // A runtime refresh must keep that boundary, even when another tool is installed in HKCU.
  if (process.platform !== 'win32' || process.env.AGENTIC_OS_WINDOWS_PATH === 'process-only') return [];
  const read = async (key: string) => {
    const result = await runCli({ path: systemTool('reg.exe'), needsShell: false }, ['query', key, '/v', 'Path'], { timeoutMs: 2_000 });
    return result.ok ? registryPathOutput(result.stdout) : undefined;
  };
  const values = await Promise.all([
    read('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
    read('HKCU\\Environment'),
  ]);
  return values.filter((value): value is string => !!value);
}

function windowsPathFolders(values: readonly string[]): string[] {
  const seen = new Set<string>(), out: string[] = [];
  for (const value of values) for (const part of expandWindowsPath(value).split(';')) {
    const folder = localWindowsFolder(part);
    if (!folder) continue;
    const key = folder.toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push(folder); }
  }
  return out;
}

/**
 * Folders confirmed by a runtime's own Windows installation instructions. Do not add npm's configurable global prefix
 * (Codex and OpenCode), Cursor's undocumented launcher layout, or Grok's undocumented installer layout here.
 * Windows installer sources are recorded in docs/research/runtime-sign-in-probes.md.
 */
function knownWindowsRuntimeFolders(name: string): string[] {
  const home = process.env.USERPROFILE || os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  if (name === 'claude') return [path.join(home, '.local', 'bin')];
  if (name === 'agy') return [path.join(local, 'agy', 'bin')];
  return [];
}

function fromAbsoluteBinary(file: string): ResolvedBinary | undefined {
  if (!isFile(file)) return undefined;
  if (/\.cmd$/i.test(file)) return unwrapNpmShim(file) ?? { path: file, needsShell: true };
  const verified = /\.exe$/i.test(file) ? canonicalOpenCodeNpmBinary(file) : undefined;
  if (verified) return { path: verified, needsShell: false, display: 'opencode', identityFiles: [file, verified] };
  return { path: file, needsShell: /\.bat$/i.test(file) };
}

/** `where.exe` is constrained to PATH, but keep its text from widening that contract to a relative or network path. */
function fromLocalWindowsBinary(file: string): ResolvedBinary | undefined {
  if (!localWindowsFolder(path.dirname(file))) return undefined;
  return fromAbsoluteBinary(file);
}

/** A direct, read-only folder search. `.exe` wins, then recognized npm shims; no program is started here. */
function findInWindowsFolders(name: string, folders: readonly string[]): ResolvedBinary | undefined {
  for (const folder of folders) for (const ext of ['.exe', '.cmd', '.bat']) {
    const found = fromAbsoluteBinary(path.join(folder, `${name}${ext}`));
    if (found) return found;
  }
  return undefined;
}

function currentWindowsFolders(name: string, options: BinaryLookupOptions, values: readonly string[] = options.windowsPath ?? []): string[] {
  return [...windowsPathFolders(values), ...(options.extraWindowsFolders ?? []), ...knownWindowsRuntimeFolders(name)].map(localWindowsFolder).filter((folder): folder is string => !!folder);
}

/**
 * npm installs CLIs on Windows as .cmd shims that run node on a JavaScript entry. Calling that entry directly
 * means arguments (for example a message to an agent) never pass through cmd.exe parsing.
 */
function unwrapNpmShim(cmdPath: string): ResolvedBinary | undefined {
  try {
    const text = fs.readFileSync(cmdPath, 'utf8');
    // OpenCode 2.3.0's Windows shim invokes this native package file directly, rather than a JavaScript entry.
    // Resolve the exact executable without executing cmd.exe or the wrapper.
    const isOpenCodeShim = /^(opencode|opencode2)\.cmd$/i.test(path.basename(cmdPath));
    const openCodeNative = isOpenCodeShim ? /^\s*"%dp0%\\(node_modules\\@opencode\\cli\\bin\\opencode\.exe)"\s+%\*\s*$/im.exec(text) : undefined;
    if (openCodeNative && process.platform === 'win32') {
      const native = path.join(path.dirname(cmdPath), openCodeNative[1]!.replace(/\\/g, path.sep));
      const verified = fs.existsSync(native) ? canonicalOpenCodeNpmBinary(native) : undefined;
      return verified
        ? { path: verified, needsShell: false, display: 'opencode', identityFiles: [cmdPath, native, verified] }
        : { path: native, needsShell: false, unavailableReason: 'The OpenCode npm launcher has no supported exact native executable. Select its installed opencode.exe directly; no wrapper was started.' };
    }
    // Do not let a changed OpenCode npm shim silently degrade into Node + a JavaScript entry. The managed adapter must
    // start the packaged native executable directly so the whole ACP/server process tree has a known image and custody.
    if (isOpenCodeShim) return { path: cmdPath, needsShell: true, unavailableReason: 'The OpenCode npm launcher is not the supported exact native-executable format. Select its installed opencode.exe directly; no wrapper was started.' };
    const m = /"%_prog%"\s+"%dp0%\\([^"]+?\.[cm]?js)"\s+%\*/i.exec(text);
    if (!m) return undefined;
    const dir = path.dirname(cmdPath);
    const entry = path.join(dir, m[1]!);
    if (!fs.existsSync(entry)) return undefined;
    const localNode = path.join(dir, 'node.exe');
    const node = fs.existsSync(localNode) ? localNode : process.execPath;
    // Bypass the known Codex npm native launcher; execute its exact platform binary instead.
    if (/[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(entry) && process.platform === 'win32') {
      const packageRoot = path.dirname(path.dirname(entry)), triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : process.arch === 'x64' ? 'x86_64-pc-windows-msvc' : undefined;
      const platformPackage = `codex-win32-${process.arch}`;
      // 0.160 ships the binary in vendor/<triple>/bin beside its companions; older packages used vendor/<triple>/codex.
      const roots = triple ? [path.join(packageRoot, 'vendor', triple), path.join(packageRoot, 'node_modules', '@openai', platformPackage, 'vendor', triple), path.join(path.dirname(packageRoot), platformPackage, 'vendor', triple)] : [];
      const candidates = roots.flatMap(root => [path.join(root, 'bin', 'codex.exe'), path.join(root, 'codex', 'codex.exe')]);
      const native = candidates.find(file => fs.existsSync(file));
      return native ? { path: native, needsShell: false, display: 'codex', identityFiles: [cmdPath, entry] } : { path: node, prefixArgs: [entry], needsShell: false, unavailableReason: 'The Codex npm launcher has no supported exact native executable. Select its installed codex.exe directly; no wrapper was started.' };
    }
    return { path: node, needsShell: false, prefixArgs: [entry], identityFiles: [cmdPath], display: path.basename(cmdPath).replace(/\.cmd$/i, '') };
  } catch {
    return undefined;
  }
}

/** Resolve a CLI binary on PATH and documented runtime folders. A synchronous normal lookup never reads the registry. */
export function resolveBinary(name: string, options: BinaryLookupOptions = {}): ResolvedBinary | undefined {
  if (path.isAbsolute(name)) {
    return fromAbsoluteBinary(name);
  }
  if (!binaryName(name)) return undefined;
  if (process.platform === 'win32') {
    if (!options.fresh) {
      const selected = selectedBinary(name);
      if (selected.known) return selected.bin;
    }
    // A person explicitly refreshing after an installer ran must see Windows' current PATH before a stale inherited
    // PATH. This also keeps a removed older install from winning over the newly registered program.
    const folders = currentWindowsFolders(name, options);
    if (options.fresh) {
      const fresh = findInWindowsFolders(name, folders);
      if (fresh) return fresh;
    }
    if (!options.skipPathSearch) {
      const where = whereArgs(name);
      const r = spawnSync(where.file, where.args, { encoding: 'utf8', windowsHide: true, timeout: 8000, shell: false });
      const candidates = r.stdout?.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) ?? [];
      const exe = candidates.find((c) => /\.exe$/i.test(c));
      if (exe) return fromLocalWindowsBinary(exe);
      const shim = candidates.find((c) => /\.(cmd|bat)$/i.test(c));
      if (shim) return fromLocalWindowsBinary(shim);
    }
    return findInWindowsFolders(name, folders);
  }
  const r = spawnSync('which', [name], { encoding: 'utf8', timeout: 8000 });
  if (r.status !== 0 || !r.stdout.trim()) return undefined;
  return { path: r.stdout.trim(), needsShell: false };
}

/** PATH lookups by name, kept for a minute; callers at the same moment share one lookup. */
const resolvedByName = new Map<string, { at: number; promise: Promise<ResolvedBinary | undefined> }>();
/** The latest detector-backed selection, including a miss. It is replaced only by a later detector lookup, not by the
 * one-minute generic resolver cache: a first-run turn can begin long after the person pressed Check again. Every binary
 * remains identity-pinned immediately before a turn starts. */
const selectedByName = new Map<string, { revision: number; bin?: ResolvedBinary }>();
const lookupRevisionByName = new Map<string, number>();
const RESOLVE_TTL_MS = 60_000;

/** The latest detector selection. `undefined` is a known current miss, while no map entry means no detector result. */
export function selectedBinary(name: string): { known: boolean; bin?: ResolvedBinary } {
  const hit = selectedByName.get(name);
  return hit ? { known: true, ...(hit.bin ? { bin: hit.bin } : {}) } : { known: false };
}

/** Forget one name (or every name) after an explicit machine-environment refresh. */
export function clearResolvedBinaryCache(name?: string): void {
  if (name === undefined) { resolvedByName.clear(); selectedByName.clear(); lookupRevisionByName.clear(); }
  else { resolvedByName.delete(name); selectedByName.delete(name); lookupRevisionByName.delete(name); }
}

/**
 * resolveBinary without blocking the event loop, for hot paths such as the agent list: `where.exe` (or `which`) runs
 * through `runCli` (spawn, bounded, owned by the process scope) instead of spawnSync, and a name's answer is cached for
 * a minute. An absolute path is only a file check, so it is answered afresh each time, exactly as resolveBinary does.
 */
export function resolveBinaryAsync(name: string, options: BinaryLookupOptions = {}): Promise<ResolvedBinary | undefined> {
  if (path.isAbsolute(name) || !binaryName(name)) return Promise.resolve(resolveBinary(name, options));
  const hit = resolvedByName.get(name);
  if (!options.fresh && options.windowsPath === undefined) {
    // A managed launch can happen long after a scan. Keep its positive choice, but let a later passive scan
    // reconsider a miss after the short name cache expires. A newly supplied registry snapshot is always examined.
    const selected = selectedBinary(name);
    if (selected.bin && isFile(selected.bin.path) && (selected.bin.identityFiles ?? []).every(isFile)) return Promise.resolve(selected.bin);
    if (hit && Date.now() - hit.at < RESOLVE_TTL_MS) return hit.promise;
  }
  // RuntimeDetector passes a registry snapshot for every full or one-runtime scan. Other hot paths remain short-lived
  // name lookups and cannot overwrite that selection after a person has explicitly refreshed it.
  const keepsSelection = options.windowsPath !== undefined || options.readWindowsPath !== undefined;
  // Only authoritative, snapshot-backed scans participate in this generation. A routine inventory lookup must not
  // make an earlier detector scan unable to publish its result when it completes.
  const revision = keepsSelection ? (lookupRevisionByName.get(name) ?? 0) + 1 : undefined;
  if (revision !== undefined) lookupRevisionByName.set(name, revision);
  const promise = (async (): Promise<ResolvedBinary | undefined> => {
    const win = process.platform === 'win32';
    const where = whereArgs(name);
    if (!win) {
      const r = await runCli({ path: 'which', needsShell: false }, [name], { timeoutMs: 8000 });
      return r.ok && r.stdout.trim() ? { path: r.stdout.trim(), needsShell: false } : undefined;
    }
    const prepared = options.windowsPath ?? options.readWindowsPath?.();
    const values = prepared === undefined ? (options.warmUp ? [] : await readWindowsPathNowAsync()) : await prepared;
    const folders = currentWindowsFolders(name, options, values);
    if (options.fresh || options.windowsPath !== undefined) {
      const fresh = findInWindowsFolders(name, folders);
      if (fresh) return fresh;
    }
    if (!options.skipPathSearch) {
      const r = await runCli({ path: where.file, needsShell: false }, where.args, { timeoutMs: 8000 });
      const candidates = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const exe = candidates.find((c) => /\.exe$/i.test(c));
      if (exe) return fromLocalWindowsBinary(exe);
      const shim = candidates.find((c) => /\.(cmd|bat)$/i.test(c));
      if (shim) return fromLocalWindowsBinary(shim);
    }
    return findInWindowsFolders(name, folders);
  })().catch(() => undefined);
  if (!options.warmUp) resolvedByName.set(name, { at: Date.now(), promise });
  void promise.then((bin) => { if (revision !== undefined && lookupRevisionByName.get(name) === revision) selectedByName.set(name, { revision, ...(bin ? { bin } : {}) }); });
  return promise;
}

/**
 * cmd.exe argument quoting for .cmd shims. Every argument is double-quoted; characters that cmd.exe would
 * still interpret inside quotes (or that could close the quote) are refused rather than escaped.
 */
const CMD_UNSAFE = /["%!^\r\n\0]/;
export function quoteForCmd(arg: string): string {
  if (CMD_UNSAFE.test(arg)) throw Object.assign(new Error(`Refusing to pass an argument containing shell metacharacters to a .cmd shim: ${JSON.stringify(arg.slice(0, 60))}`), { code: 'BAD_REQUEST' });
  return `"${arg}"`;
}

export function displayName(bin: ResolvedBinary): string {
  return bin.display ?? path.basename(bin.path);
}

/**
 * Resolve an installed npm OpenCode binary without running its command wrapper. The official executable's
 * PE product metadata identifies Bun, so provenance is the package manifest's declared canonical bin path.
 * This has no version pin; its final OpenCode identity is confirmed by ACP negotiation.
 */
function canonicalOpenCodeNpmBinary(file: string): string | undefined {
  if (process.platform !== 'win32' || !/\.exe$/i.test(file)) return undefined;
  const normalized = path.resolve(file);
  const marker = `${path.sep}node_modules${path.sep}@opencode${path.sep}cli${path.sep}`;
  const at = normalized.toLowerCase().lastIndexOf(marker.toLowerCase());
  if (at < 0) return undefined;
  const packageRoot = normalized.slice(0, at + marker.length - 1);
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as { name?: unknown; bin?: unknown };
    if (manifest.name !== '@opencode/cli' || !manifest.bin || typeof manifest.bin !== 'object') return undefined;
    const bins = Object.values(manifest.bin as Record<string, unknown>).filter((value): value is string => typeof value === 'string');
    const canonical = bins.map(bin => path.resolve(packageRoot, bin)).find(bin => path.basename(bin).toLowerCase() === 'opencode.exe');
    const real = fs.realpathSync.native(normalized);
    return canonical && fs.realpathSync.native(canonical).toLowerCase() === real.toLowerCase() && isNativeWindowsExecutable(real, true) ? real : undefined;
  } catch {
    return undefined;
  }
}

function hasReparseAncestor(file: string): boolean {
  try {
    for (let current = path.resolve(file); ; current = path.dirname(current)) {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
      const parent = path.dirname(current); if (parent === current) return false;
    }
  } catch { return true; }
}

/**
 * Classifies a direct Windows image without running it. This checks the PE container's bounded headers and
 * section table rather than trusting the filename. ACP negotiation establishes the program identity after
 * this safe native-image admission, allowing future standalone layouts without version pins.
 */
function isNativeWindowsExecutable(file: string, canonical = false): boolean {
  try {
    if (process.platform !== 'win32' || (!canonical && hasReparseAncestor(file))) return false;
    const stem = path.parse(file).name.toLowerCase(), entries = fs.readdirSync(path.dirname(file)).map(entry => entry.toLowerCase());
    if (entries.includes(`${path.basename(file).toLowerCase()}.shim`) || entries.includes(`${path.basename(file).toLowerCase()}.bunx`) || entries.includes(`${stem}.shim`) || entries.includes(`${stem}.bunx`)) return false; // Scoop/Bun launcher, never start it as a native runtime.
    const stat = fs.statSync(file); if (!stat.isFile() || stat.size < 512) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(Math.min(4096, stat.size)); fs.readSync(fd, head, 0, head.length, 0);
      if (head.toString('ascii', 0, 2) !== 'MZ') return false;
      const pe = head.readUInt32LE(0x3c); if (pe < 0x40 || pe + 24 > stat.size || pe + 24 > head.length) return false;
      if (head.toString('ascii', pe, pe + 4) !== 'PE\0\0') return false;
      const machine = head.readUInt16LE(pe + 4), sections = head.readUInt16LE(pe + 6), optional = head.readUInt16LE(pe + 20);
      if (![0x14c, 0x8664, 0xaa64].includes(machine) || sections < 1 || sections > 96 || optional < 96) return false;
      const optionalEnd = pe + 24 + optional, sectionEnd = optionalEnd + sections * 40;
      if (sectionEnd > stat.size) return false;
      const needed = Math.min(sectionEnd, 65536); if (needed > head.length) { const more = Buffer.alloc(needed); fs.readSync(fd, more, 0, more.length, 0); return isValidPeSections(more, pe, optional, sections, stat.size); }
      return isValidPeSections(head, pe, optional, sections, stat.size);
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

function isValidPeSections(bytes: Buffer, pe: number, optional: number, sections: number, size: number): boolean {
  const magic = bytes.readUInt16LE(pe + 24); if (magic !== 0x10b && magic !== 0x20b) return false;
  for (let i = 0, at = pe + 24 + optional; i < sections; i++, at += 40) {
    const rawSize = bytes.readUInt32LE(at + 16), rawOffset = bytes.readUInt32LE(at + 20);
    if (rawSize && (rawOffset < 512 || rawOffset + rawSize > size)) return false;
  }
  return true;
}

/**
 * A managed runtime that owns a long-lived native process cannot start through a shell or a JavaScript launcher: its
 * actual image and descendants would no longer be the selected executable.  Keep this separate from `spawnArgs`, which
 * intentionally still supports recognized launchers for older providers.
 */
export function directNativeBinaryProblem(bin: ResolvedBinary, label: string): string | undefined {
  if (bin.unavailableReason) return bin.unavailableReason;
  if (bin.needsShell) return `${label} must use a direct native executable; command wrappers are not started.`;
  if (bin.prefixArgs?.length) return `${label} must use a direct native executable; JavaScript launchers are not started.`;
  if (!path.isAbsolute(bin.path)) return `${label} must use an absolute native executable path.`;
  if (process.platform === 'win32' && !/\.exe$/i.test(bin.path)) return `${label} requires a native Windows executable. Select its installed .exe directly.`;
  if (label === 'OpenCode' && process.platform === 'win32' && !isNativeWindowsExecutable(bin.path)) return 'OpenCode must use a direct native Windows executable or the exact executable declared by its installed @opencode/cli package. An .exe name or suffix is not enough; Scoop/Bun command shims are not started.';
  return undefined;
}

export function spawnArgs(bin: ResolvedBinary, rawArgs: string[]): { file: string; argv: string[]; shell: boolean } {
  if (bin.unavailableReason) throw Object.assign(new Error(bin.unavailableReason), { code: 'UNSUPPORTED' });
  const args = [...(bin.prefixArgs ?? []), ...rawArgs];
  if (!bin.needsShell) return { file: bin.path, argv: args, shell: false };
  // One pre-quoted command line (no argv) so nothing is concatenated unescaped by Node's shell mode.
  return { file: [quoteForCmd(bin.path), ...args.map(quoteForCmd)].join(' '), argv: [], shell: true };
}

export interface CliResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  command: string;
}

/** Run a CLI to completion without blocking the event loop. Always bounded by a timeout. */
export function runCli(bin: ResolvedBinary, args: string[], opts: { cwd?: string; timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv } = {}): Promise<CliResult> {
  const timeoutMs = opts.timeoutMs ?? 20000;
  const command = `${displayName(bin)} ${args.join(' ')}`;
  if (bin.needsShell) return Promise.resolve({ ok: false, code: null, stdout: '', stderr: 'This command wrapper cannot provide bounded owned-process cleanup. Select a direct executable or a recognized npm entry; the wrapper was not started.', timedOut: false, command });
  return new Promise((resolve) => {
    assertProcessScopeOpen();
    let spec: ReturnType<typeof spawnArgs>;
    try {
      spec = spawnArgs(bin, args);
    } catch (err) {
      resolve({ ok: false, code: null, stdout: '', stderr: (err as Error).message, timedOut: false, command });
      return;
    }
    const child = spawn(spec.file, spec.argv, { cwd: opts.cwd, env: opts.env ?? childEnv(), windowsHide: true, shell: spec.shell, stdio: ['pipe', 'pipe', 'pipe'] });
    trackProcess(child, () => endOwnedChild(child));
    child.stdin.on('error', () => undefined);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = 16 * 1024 * 1024;
    const timer = setTimeout(() => {
      timedOut = true;
      let cleanup = 'Direct-child cleanup was requested; descendant cleanup is not confirmed.';
      try { endOwnedChild(child); } catch (error) { cleanup = `Owned cleanup could not be requested: ${(error as Error).message}`; }
      // Descendants can retain stdout handles after the launcher exits. Return the deadline outcome
      // without treating pipe closure as proof of cleanup; ProcessScope still retains the owned handle.
      resolve({ ok: false, code: null, stdout, stderr: `${stderr}\nCLI timed out. ${cleanup}`.trim(), timedOut: true, command });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (stdout = (stdout + d).slice(-cap)));
    child.stderr.on('data', (d: string) => (stderr = (stderr + d).slice(-cap)));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: null, stdout, stderr: `${stderr}\n${err.message}`.trim(), timedOut, command });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: !timedOut && code === 0, code, stdout, stderr, timedOut, command });
    });
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

const endedChildren = new WeakSet<ChildProcess>();
/** End only a retained live child handle. No tree command and no persisted/numeric PID authority.
 * Descendant cleanup is not claimed. Managed custody has separate explicit recovery controls. */
export function endOwnedChild(child: ChildProcess): void {
  if (endedChildren.has(child) || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== 'win32') throw new Error('Owned-handle ending is validated for Windows only.');
  endedChildren.add(child);
  child.kill('SIGTERM'); // libuv uses the retained Windows process handle, never reopens child.pid.
}

export interface ManagedProcess {
  pid: number;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  stdout: string;
  stderr: string;
  command: string;
  kill: () => void;
}

/** True when `cwd` is `root` or inside it (case-insensitive on Windows). */
export function isWithinRoot(cwd: string | undefined, root: string): boolean {
  if (!cwd) return false;
  const norm = (p: string) => {
    const r = path.resolve(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const c = norm(cwd);
  const r = norm(root);
  return c === r || c.startsWith(r + path.sep);
}

export function homeDir(): string {
  return process.env.USERPROFILE || process.env.HOME || '';
}
