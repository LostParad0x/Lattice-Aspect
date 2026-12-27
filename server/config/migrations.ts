/**
 * data/config.json's version and its migrations (upgrade plan 1.10, 2026-11-10; docs/MODULES.md, "Configuration").
 *
 * Version 0 is every config.json written before versions existed: it has no "configVersion". Version 1 is the same
 * shape with the stamp, plus the optional "modules" and "paths" sections. From here on, a change to the shape of the
 * file is one step in CONFIG_MIGRATIONS, from one version to the next, and CONFIG_VERSION moves with it.
 *
 * Every read runs the chain in memory, so a file of any earlier version is understood as it is. The file on disk is
 * rewritten only when a step changed something in it (config/file.ts, upgradeConfigFile), and then the file it
 * replaces is kept beside it. A step never mutates what it is given and never needs the environment or the disk.
 */

export const CONFIG_VERSION = 1;

export type RawConfig = Record<string, unknown>;

export interface ConfigMigration {
  from: number;
  /** Always from + 1: a file moves one version at a time. */
  to: number;
  /** What the step does, in a few words; it names the backup and is said when a file is upgraded. */
  name: string;
  migrate(config: RawConfig): RawConfig;
}

/**
 * 0 to 1 adds the version and nothing else: both versions hold the same keys. What differs is one reading. Version 0
 * meant the first owner's two model servers when it named none; later versions mean none. A step cannot make that
 * explicit (whether a file relied on it depends on the environment of the run), so it is handled where a version 0 file
 * is read and where one is rewritten (config/legacy-v0.ts).
 */
export const CONFIG_MIGRATIONS: readonly ConfigMigration[] = [
  { from: 0, to: 1, name: 'version stamp', migrate: (config) => ({ ...config }) },
];

export interface MigrationStep { from: number; to: number; name: string; /** The step changed something besides the version. */ changed: boolean }
export interface MigrationResult {
  config: RawConfig;
  from: number;
  to: number;
  steps: MigrationStep[];
  /** Some step changed something besides the version: the file on disk no longer says what this build reads. */
  changed: boolean;
}

export class ConfigVersionError extends Error {
  constructor(message: string, readonly code: 'BAD_VERSION' | 'NEWER' | 'NO_STEP') { super(message); }
}

/** The version a config.json declares: 0 when it declares none. Anything but a whole number from 0 up is refused. */
export function configVersionOf(raw: RawConfig): number {
  const v = raw.configVersion;
  if (v === undefined) return 0;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new ConfigVersionError(`"configVersion" must be a whole number from 0 up (this build writes ${CONFIG_VERSION}).`, 'BAD_VERSION');
  return v;
}

const sameBesidesVersion = (a: RawConfig, b: RawConfig): boolean => {
  const strip = (c: RawConfig) => { const { configVersion: _v, ...rest } = c; void _v; return JSON.stringify(rest); };
  return strip(a) === strip(b);
};

/**
 * Brings a config of any earlier version to `target`, one step at a time and in order. A config already at `target`
 * comes back as it is with no steps, so running it twice changes nothing. A config from a newer build is refused
 * (NEWER): what it holds is not this build's to rewrite.
 */
export function migrateConfig(raw: RawConfig, chain: readonly ConfigMigration[] = CONFIG_MIGRATIONS, target: number = CONFIG_VERSION): MigrationResult {
  const from = configVersionOf(raw);
  if (from > target) throw new ConfigVersionError(`This config.json was written by a newer Lattice Aspect ("configVersion": ${from}; this build reads up to ${target}).`, 'NEWER');
  let config: RawConfig = { ...raw };
  const steps: MigrationStep[] = [];
  for (let version = from; version < target; version++) {
    const step = chain.find((m) => m.from === version);
    if (!step || step.to !== version + 1) throw new ConfigVersionError(`There is no migration from config version ${version} to ${version + 1}.`, 'NO_STEP');
    const before = config;
    config = { ...step.migrate(structuredClone(before)), configVersion: step.to };
    steps.push({ from: step.from, to: step.to, name: step.name, changed: !sameBesidesVersion(before, config) });
  }
  return { config, from, to: target, steps, changed: steps.some((s) => s.changed) };
}
