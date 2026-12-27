import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../store.js';
import { coded } from '../lib/http.js';
import { CONFIG_MIGRATIONS, CONFIG_VERSION, ConfigVersionError, configVersionOf, migrateConfig, type ConfigMigration, type MigrationResult, type MigrationStep, type RawConfig } from './migrations.js';
import { checkConfig, type ConfigFile } from './schema.js';
import { isV0, withV0Defaults } from './legacy-v0.js';
import { isLegacyInstall } from './origin.js';
import { newInstallFileModules } from '../../shared/modules.js';

/**
 * Reading and upgrading data/config.json (upgrade plan 1.10, 2026-11-10; docs/MODULES.md, "Configuration").
 *
 * readConfigFile never writes. It brings the file to this build's version in memory and checks it, so a file of any
 * earlier version loads; a file with no "configVersion" (version 0) loads as it always did.
 *
 * upgradeConfigFile is the one place the file is rewritten for a new version, and only when a migration step changed
 * something in it: a file whose steps only add the version is left exactly as it is. The file it replaces is copied
 * beside it first (config.json.v<its version>-<time>.bak), and the new one is written whole and moved into place.
 */

export interface ConfigRead {
  file: string;
  exists: boolean;
  /** The version the file declares: 0 when it declares none, this build's when there is no file. */
  version: number;
  /** The file carries no "configVersion" (version 0). Alone it implies nothing: see `legacy`. */
  v0: boolean;
  /**
   * This data folder is the first owner's install from before versions (config/origin.ts): only then is a version 0 file
   * read with what version 0 implied (config/legacy-v0.ts), and a module the file does not name read as on. Any other
   * folder, whatever its file says or leaves out, reads as a new install.
   */
  legacy: boolean;
  /** The file's settings at this build's version, checked: what the service reads. */
  config: ConfigFile;
  /** What was wrong, one line per key, in words; never a value from the file. */
  problems: string[];
  /** The in-memory upgrade, when the file was older than this build. */
  migration?: MigrationResult;
}

export const configFilePath = (dataDir: string): string => path.join(dataDir, 'config.json');

/**
 * The first config.json the app writes on an install that has none (upgrade plan 5.2): this build's version and the
 * modules a new install has off, so the install reads the same once it has a file (shared/modules.ts). With
 * AGENTIC_OS_MODULE_DEFAULTS=all (a stand-in, the test suite) a new install has every module on, and so does its file.
 */
export function freshConfig(target: number = CONFIG_VERSION, env: NodeJS.ProcessEnv = process.env): RawConfig {
  const off = (env.AGENTIC_OS_MODULE_DEFAULTS ?? '').trim().toLowerCase() === 'all' ? {} : newInstallFileModules();
  return { configVersion: target, ...(Object.keys(off).length ? { modules: off } : {}) };
}

/**
 * Whether the module switches start from a new install's (the Remote door and the MCP gateway off) rather than every
 * module on: with no file, and since 2026-11-26 with any file outside the owner's earlier data folder (config/origin.ts),
 * so a hand-written file that leaves "modules" out switches nothing on. A stand-in or the test suite
 * (AGENTIC_OS_MODULE_DEFAULTS=all) keeps the reading by file it was written against.
 */
export function readsAsNewInstall(read: Pick<ConfigRead, 'exists' | 'legacy'>, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!read.exists) return true;
  if (read.legacy) return false;
  return (env.AGENTIC_OS_MODULE_DEFAULTS ?? '').trim().toLowerCase() !== 'all';
}

/** Where a JSON error is, without the text around it: a parser's message quotes the file, and the file may hold anything. */
function where(error: unknown): string {
  const message = String((error as Error)?.message ?? '');
  const at = /line (\d+) column (\d+)/.exec(message), position = /position (\d+)/.exec(message);
  return at ? ` (line ${at[1]}, column ${at[2]})` : position ? ` (character ${position[1]})` : '';
}

function parse(file: string): { raw?: RawConfig; problem?: string } {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { return { problem: `data/config.json could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}), so every setting reads as not set.` }; }
  let value: unknown;
  try { value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text); } catch (error) { return { problem: `data/config.json is not valid JSON${where(error)}, so every setting reads as not set. Fix the file, or remove it.` }; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { problem: 'data/config.json must hold one JSON object ({ ... }) of settings; it was read as empty.' };
  return { raw: value as RawConfig };
}

export function readConfigFile(dataDir: string, chain: readonly ConfigMigration[] = CONFIG_MIGRATIONS, target: number = CONFIG_VERSION): ConfigRead {
  const file = configFilePath(dataDir);
  if (!fs.existsSync(file)) return { file, exists: false, version: target, v0: false, legacy: isLegacyInstall(dataDir, false), config: {}, problems: [] };
  const legacy = isLegacyInstall(dataDir, true);
  const { raw, problem } = parse(file);
  if (!raw) return { file, exists: true, version: target, v0: false, legacy, config: {}, problems: [problem!] };
  let migration: MigrationResult | undefined, version = target;
  const problems: string[] = [];
  try {
    version = configVersionOf(raw);
    if (version < target) migration = migrateConfig(raw, chain, target);
    else if (version > target) problems.push(`This config.json was written by a newer Lattice Aspect ("configVersion": ${version}; this build reads up to ${target}). It is read as it is: settings this build does not know are ignored, and this build never rewrites it.`);
  } catch (error) {
    // a version that is not a number is said by the check below, by its key; a chain with a gap is this build's fault and is said as it is
    if (!(error instanceof ConfigVersionError) || error.code !== 'BAD_VERSION') problems.push(`data/config.json could not be brought to this version: ${(error as Error).message} It is read as it is.`);
  }
  const checked = checkConfig(migration?.config ?? raw);
  return { file, exists: true, version, v0: isV0(raw), legacy, config: checked.config, problems: [...problems, ...checked.problems], ...(migration ? { migration } : {}) };
}

export interface ConfigUpgrade {
  upgraded: boolean;
  from?: number;
  to?: number;
  steps?: MigrationStep[];
  /** The copy of the file that was replaced. */
  backup?: string;
  /** Why nothing was written, in words. */
  reason?: string;
}

/**
 * Sets one switch in data/config.json for a change the owner made in Settings, leaving every other key as it is: the
 * file is read, the one key set, and the whole written to a temporary file and moved into place. A file that cannot be
 * read as one JSON object is never overwritten: the change is refused with the reason. No file yet: one is made with
 * this build's version and the one key. `keys` is a fixed path chosen by the caller, never one from a request.
 */
export function writeConfigSwitch(dataDir: string, keys: readonly string[], value: boolean): void {
  if (!keys.length || keys.some((k) => !/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(k))) throw new Error('Not a setting this build writes.');
  const file = configFilePath(dataDir);
  let raw: RawConfig;
  if (fs.existsSync(file)) {
    const read = parse(file);
    if (!read.raw) throw new Error(`${read.problem} The switch was not changed.`);
    raw = read.raw;
  } else raw = freshConfig();
  let parent = raw as Record<string, unknown>;
  for (const k of keys.slice(0, -1)) {
    const next = parent[k];
    if (next !== undefined && (next === null || typeof next !== 'object' || Array.isArray(next))) throw new Error(`"${keys.slice(0, keys.indexOf(k) + 1).join('.')}" in data/config.json is not a section, so the switch was not changed. Fix the file, or remove that key.`);
    parent = (parent[k] ??= {}) as Record<string, unknown>;
  }
  parent[keys[keys.length - 1]!] = value;
  fs.mkdirSync(dataDir, { recursive: true });
  writeJsonAtomic(file, raw);
}

const stamp = (at: Date): string => at.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');

/** Copies the file beside itself as config.json.<label>-<time>.bak (a second one the same second gets -2, -3, ...). */
function backupOf(file: string, label: string, at: Date): string {
  const base = `${file}.${label}-${stamp(at)}`;
  let backup = `${base}.bak`;
  for (let n = 2; fs.existsSync(backup); n++) backup = `${base}-${n}.bak`;
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  return backup;
}

/**
 * One change to data/config.json made by the app itself (upgrade plan 4b.4: a feed added, turned off or removed in
 * Connections). The file as it is on disk is changed by `change`, which edits its parsed settings in place and leaves
 * every other key exactly as it was (its version too). The file it replaces is copied beside it first, then the new one
 * is written whole and moved into place. A file that cannot be read, is not JSON, or was written by a newer Agentic OS is
 * never rewritten: the change is refused and says why. With no file yet, one is written holding this version and the change.
 */
export function writeConfigChange(dataDir: string, label: string, change: (raw: RawConfig) => void, opts: { now?: () => Date; target?: number } = {}): { file: string; backup?: string } {
  const file = configFilePath(dataDir), at = (opts.now ?? (() => new Date()))();
  // a new file says this build's version: one with none would be read as version 0, with what that implied
  let raw: RawConfig = freshConfig(opts.target ?? CONFIG_VERSION);
  const exists = fs.existsSync(file);
  if (exists) {
    const parsed = parse(file);
    if (!parsed.raw) throw coded(`Nothing was changed: ${parsed.problem}`, 'CONFLICT');
    raw = parsed.raw;
    let version: number;
    try { version = configVersionOf(raw); } catch { throw coded('Nothing was changed: "configVersion" in data/config.json is not a number this build reads.', 'CONFLICT'); }
    if (version > (opts.target ?? CONFIG_VERSION)) throw coded('Nothing was changed: data/config.json was written by a newer Lattice Aspect, and this build never rewrites it.', 'CONFLICT');
  }
  change(raw);
  const backup = exists ? backupOf(file, label, at) : undefined;
  writeJsonAtomic(file, raw);
  return { file, ...(backup ? { backup } : {}) };
}

/**
 * Sets the settings the first-run setup saves (upgrade plan 5.3): the vault's folder and the layout that reads it. Each
 * key path is fixed by the caller, never taken from a request; every other key is left as it is. The file it replaces is
 * copied beside it first (config.json.<time>.bak), then the whole is written to a temporary file and moved into place.
 * A file that cannot be read as one JSON object is never overwritten: the change is refused with the reason. No file
 * yet: one is made with this build's version and these settings, and there is nothing to back up.
 */
export function writeConfigValues(dataDir: string, entries: ReadonlyArray<{ keys: readonly string[]; value: unknown }>, now: Date = new Date()): { backup?: string } {
  if (!entries.length || entries.some((e) => !e.keys.length || e.keys.some((k) => !/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(k)))) throw new Error('Not a setting this build writes.');
  const file = configFilePath(dataDir);
  let raw: RawConfig, exists = false;
  if (fs.existsSync(file)) {
    const read = parse(file);
    if (!read.raw) throw new Error(`${read.problem} Nothing was changed.`);
    raw = read.raw;
    exists = true;
  } else raw = freshConfig();
  for (const { keys, value } of entries) {
    let parent = raw as Record<string, unknown>;
    for (const k of keys.slice(0, -1)) {
      const next = parent[k];
      if (next !== undefined && (next === null || typeof next !== 'object' || Array.isArray(next))) throw new Error(`"${keys.slice(0, keys.indexOf(k) + 1).join('.')}" in data/config.json is not a section, so nothing was changed. Fix the file, or remove that key.`);
      parent = (parent[k] ??= {}) as Record<string, unknown>;
    }
    parent[keys[keys.length - 1]!] = value;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  let backup: string | undefined;
  if (exists) {
    const base = `${file}.${stamp(now)}`;
    backup = `${base}.bak`;
    for (let n = 2; fs.existsSync(backup); n++) backup = `${base}-${n}.bak`;
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  }
  writeJsonAtomic(file, raw);
  return backup ? { backup } : {};
}

/**
 * Upgrades data/config.json on disk when it is older than this build and a step changes something in it. Running it
 * again finds the file at this version and does nothing, so it never makes a second backup.
 */
export function upgradeConfigFile(dataDir: string, opts: { chain?: readonly ConfigMigration[]; target?: number; now?: () => Date; env?: NodeJS.ProcessEnv } = {}): ConfigUpgrade {
  const file = configFilePath(dataDir), chain = opts.chain ?? CONFIG_MIGRATIONS, target = opts.target ?? CONFIG_VERSION;
  if (!fs.existsSync(file)) return { upgraded: false, reason: 'There is no data/config.json.' };
  const { raw, problem } = parse(file);
  if (!raw) return { upgraded: false, reason: problem };
  let result: MigrationResult;
  try { result = migrateConfig(raw, chain, target); } catch (error) { return { upgraded: false, reason: (error as Error).message }; }
  if (!result.steps.length) return { upgraded: false, from: result.from, to: result.to, steps: [], reason: 'It is already at this version.' };
  if (!result.changed) return { upgraded: false, from: result.from, to: result.to, steps: result.steps, reason: 'No step changes anything in it, so the file is left as it is and read at this version in memory.' };
  // a version 0 file of the owner's earlier install that is about to be rewritten first says what version 0 implied, so
  // the new file means the same; anyone else's version 0 file never implied anything (config/origin.ts)
  if (isV0(raw) && isLegacyInstall(dataDir, true)) result = migrateConfig(withV0Defaults(raw, opts.env ?? process.env), chain, target);
  const base = `${file}.v${result.from}-${stamp((opts.now ?? (() => new Date()))())}`;
  let backup = `${base}.bak`;
  for (let n = 2; fs.existsSync(backup); n++) backup = `${base}-${n}.bak`;
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  writeJsonAtomic(file, result.config);
  return { upgraded: true, from: result.from, to: result.to, steps: result.steps, backup };
}
