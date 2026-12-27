import path from 'node:path';
import { z } from 'zod/v4';
import { CONFIG_VERSION, type RawConfig } from './migrations.js';

/**
 * The shape of data/config.json (upgrade plan 1.10, 2026-11-10; docs/MODULES.md, "Configuration"): every setting the
 * service reads from the file, in one place. Until now the shape was implied by server/config.ts reading keys off an
 * untyped object, so a wrong value went wherever the reading code took it.
 *
 * A file is checked key by key. A key whose value is not what the setting takes is said once, by name and with what
 * was expected, and left out: the setting then reads as if it had not been written, exactly as a missing key always
 * has. Nothing is guessed and the service still starts. A message names the key and the expectation only, never the
 * value that was there, so nothing pasted into the wrong line is repeated in a log.
 *
 * Four sections keep their own checkers, which already say what is wrong entry by entry: "local.endpoints"
 * (local/endpoints.ts), "news" (home/news.ts), "modules" (shared/modules.ts) and the managed runtimes' routes and
 * profiles under "providers", which the runtime's own preflight reads and fails closed on. Here they are only
 * required to be the right kind of thing.
 */

const text = z.string();
const flag = z.boolean();
const section = z.record(z.string(), z.unknown());
/** A number, as a number or as digits in text: the port and the retention were always read with Number(), which takes both. */
const count = z.union([z.number(), z.string().regex(/^\d{1,9}(\.\d{1,6})?$/)]);
const positiveCount = z.union([
  z.number().finite().positive(),
  z.string().regex(/^\d{1,9}(\.\d{1,6})?$/).refine((v) => Number(v) > 0),
]);
const absolute = z.string().refine((v) => path.win32.isAbsolute(v) || path.posix.isAbsolute(v));

export const configFileSchema = z.looseObject({
  configVersion: z.number().int().min(0).optional(),
  vaultPath: text.optional(),
  ownerName: text.optional(),
  remoteAgents: flag.optional(),
  roots: z.array(text).optional(),
  port: count.optional(),
  memory: z.looseObject({ scratchVaultDir: text.optional(), canonicalWritesEnabled: flag.optional() }).optional(),
  providers: z.looseObject({
    claudeBinary: text.optional(), codexBinary: text.optional(), opencodeBinary: text.optional(), antigravityBinary: text.optional(), grokBinary: text.optional(), cursorBinary: text.optional(), hermesBinary: text.optional(), gitBinary: text.optional(),
    allowManagedSessions: flag.optional(),
    claudeManagedAuth: z.enum(['blocked', 'api-key-approved', 'provider-approved']).optional(),
    claudeManagedRoute: section.optional(), claudeManagedRouteChoice: section.optional(), claudeProfile: section.optional(), codexManagedRoute: section.optional(), codexTrial: section.optional(),
    codexAccountUsage: flag.optional(),
  }).optional(),
  graphify: z.looseObject({ binary: text.optional() }).optional(),
  orchestration: z.looseObject({ enabled: flag.optional() }).optional(),
  activity: z.looseObject({ enabled: flag.optional(), retentionHours: count.optional() }).optional(),
  teams: z.looseObject({ worktreeRoot: text.optional() }).optional(),
  attachments: z.looseObject({ root: text.optional() }).optional(),
  local: z.looseObject({ strataUrl: text.optional(), keyEnv: text.optional(), hermesModelUrl: text.optional(), endpoints: z.unknown().optional() }).optional(),
  jobs: z.looseObject({ summaries: z.enum(['claude', 'local']).optional() }).optional(),
  news: z.unknown().optional(),
  // which vault folders are essentials and which hold project notes (upgrade plan 1.0; checked in shared/vault-areas.ts)
  vaultLayout: z.unknown().optional(),
  modules: z.unknown().optional(),
  paths: z.looseObject({ backups: absolute.optional(), temp: absolute.optional() }).optional(),
  // live usage through each tool's own sign-in (upgrade plan, 2026-11-10; server/platform/signin/): off unless true. An
  // optional section, so it needs no new version: a file without it reads every switch as off, as it always meant.
  usage: z.looseObject({ storedSignIn: z.looseObject({ claude: flag.optional(), codex: flag.optional(), grok: flag.optional(), cursor: flag.optional(), antigravity: flag.optional() }).optional() }).optional(),
  // Issues and Releases' own settings (2026-11-20): the issues drop folder's switch, on unless false (server/issues/drop-folder.ts).
  // An optional section, so it needs no new version: a file without it reads the switch as on, the default the owner chose.
  issues: z.looseObject({ dropFolder: flag.optional() }).optional(),
  releaseUpdateChecks: flag.optional(),
  // Ephemeral compute driver settings (WP-7 / R14, behind default-OFF LATTICE_NATIVE_COMPUTE): optional owner-configured
  // Docker / GCP Compute Engine parameters. An optional section, so it needs no new version: a file without it leaves both
  // drivers truthfully unavailable with zero launches or outbound calls.
  compute: z.looseObject({
    docker: z.looseObject({
      enabled: flag.optional(),
      binaryPath: text.optional(),
      localDaemonEndpoint: text.optional(),
      dockerContext: text.optional(),
      defaultImageDigest: text.optional(),
      cpuLimit: text.regex(/^[0-9]+(?:\.[0-9]+)?$/).refine(s => Number.isFinite(Number(s)) && Number(s) > 0).optional(),
      memoryLimit: text.regex(/^[1-9][0-9]{0,5}[kmgKMG]?$/).optional(),
      allowedImages: z.array(text).optional(),
      maxTtlSeconds: count.optional(),
    }).optional(),
    gcp: z.looseObject({
      enabled: flag.optional(),
      projectId: text.optional(),
      zone: text.optional(),
      defaultMachineType: text.optional(),
      allowedMachineTypes: z.array(text).optional(),
      accessTokenEnv: text.optional(),
      acknowledgeNoGcpHardDollarCap: flag.optional(),
      maxValidationBudgetUsd: positiveCount.optional(),
      workloadChannel: z.looseObject({
        loopbackPort: count.optional(),
        bearerTokenEnv: text.optional(),
      }).optional(),
      maxTtlSeconds: count.optional(),
    }).optional(),
  }).optional(),
  vault: z.looseObject({
    history: z.looseObject({ maxVersions: count.optional(), maxBytes: count.optional() }).optional(),
    layout: z.looseObject({ projects: text.nullable().optional(), decisions: text.nullable().optional(), timeline: text.nullable().optional(), essentials: z.array(text).optional() }).optional(),
    // both on unless set to false: the context pack a new agent is given (2.2) and the vault tools for its turns (2.3)
    contextPack: flag.optional(),
    tools: flag.optional(),
  }).optional(),
});

export type ConfigFile = z.infer<typeof configFileSchema>;

/** What each setting takes, in words: the second half of every message. A key not listed is described by its kind. */
const EXPECTED: Record<string, string> = {
  configVersion: `a whole number from 0 up (this build writes ${CONFIG_VERSION})`,
  vaultPath: 'the path of your vault folder, as text',
  ownerName: 'your name, as text',
  remoteAgents: 'true or false',
  roots: 'a list of folder paths, each as text',
  port: 'a port number, such as 4871',
  memory: 'a section, such as { "scratchVaultDir": "..." }',
  'memory.scratchVaultDir': 'a folder path, as text',
  'memory.canonicalWritesEnabled': 'true or false',
  providers: 'a section of provider settings, such as { "claudeBinary": "claude" }',
  'providers.allowManagedSessions': 'true or false',
  'providers.claudeManagedAuth': 'one of "blocked", "api-key-approved" or "provider-approved"',
  'providers.claudeManagedRoute': 'a section describing the route, not text or a list',
  'providers.claudeManagedRouteChoice': 'a section describing the app-selected route, not text or a list',
  'providers.claudeProfile': 'a section describing the profile, not text or a list',
  'providers.codexManagedRoute': 'a section describing the route, not text or a list',
  'providers.codexTrial': 'a section describing the profile, not text or a list',
  'providers.codexAccountUsage': 'true or false',
  graphify: 'a section, such as { "binary": "graphify" }',
  orchestration: 'a section, such as { "enabled": false }',
  'orchestration.enabled': 'true or false',
  activity: 'a section, such as { "enabled": true, "retentionHours": 24 }',
  'activity.enabled': 'true or false',
  'activity.retentionHours': 'a number of hours, 1 to 168',
  teams: 'a section, such as { "worktreeRoot": "..." }',
  'teams.worktreeRoot': 'a folder path, as text',
  attachments: 'a section, such as { "root": "..." }',
  'attachments.root': 'a folder path, as text',
  local: 'a section, such as { "endpoints": [...] }',
  'local.strataUrl': 'the address of a model server on this PC, such as "http://127.0.0.1:8081"',
  'local.keyEnv': 'the name of an environment variable, as text',
  'local.hermesModelUrl': 'an address, as text',
  jobs: 'a section, such as { "summaries": "claude" }',
  'jobs.summaries': 'either "claude" or "local"',
  paths: 'a section, such as { "backups": "D:\\\\Backups\\\\Lattice Aspect" }',
  'paths.backups': 'the full path of a folder (starting at a drive or at /)',
  'paths.temp': 'the full path of a folder (starting at a drive or at /)',
  usage: 'a section, such as { "storedSignIn": { "claude": false } }',
  'usage.storedSignIn': 'a section, such as { "claude": false, "codex": false, "grok": false, "cursor": false, "antigravity": false }',
  'usage.storedSignIn.claude': 'true or false',
  'usage.storedSignIn.codex': 'true or false',
  'usage.storedSignIn.grok': 'true or false',
  'usage.storedSignIn.cursor': 'true or false',
  'usage.storedSignIn.antigravity': 'true or false',
  issues: 'a section, such as { "dropFolder": true }',
  'issues.dropFolder': 'true or false',
  releaseUpdateChecks: 'true or false',
  compute: 'a section of optional ephemeral compute driver settings, such as { "docker": { "enabled": false } }',
  'compute.docker': 'a section of local Docker compute settings',
  'compute.docker.enabled': 'true or false',
  'compute.docker.binaryPath': 'the full path to the docker executable, as text',
  'compute.docker.localDaemonEndpoint': 'a local Docker daemon pipe or Unix socket endpoint, as text',
  'compute.docker.dockerContext': 'a local Docker context name, as text',
  'compute.docker.defaultImageDigest': 'an immutable digest-pinned image reference (<repo>@sha256:<64-hex>), as text',
  'compute.docker.cpuLimit': 'a positive CPU limit as text, for example "1"',
  'compute.docker.memoryLimit': 'a Docker memory limit as text, for example "512m"',
  'compute.docker.allowedImages': 'a list of immutable digest-pinned image references (<repo>@sha256:<64-hex>), each as text',
  'compute.docker.maxTtlSeconds': 'a whole number of seconds, 1 to 86400',
  'compute.gcp': 'a section of Google Cloud Compute Engine settings',
  'compute.gcp.enabled': 'true or false',
  'compute.gcp.projectId': 'a Google Cloud project ID, as text',
  'compute.gcp.zone': 'a Google Cloud zone, such as "us-central1-a"',
  'compute.gcp.defaultMachineType': 'a Google Cloud machine type, such as "e2-micro"',
  'compute.gcp.allowedMachineTypes': 'a list of Google Cloud machine types, such as ["e2-micro", "e2-small"]',
  'compute.gcp.accessTokenEnv': 'the name of an environment variable holding a short-lived GCP access token, as text',
  'compute.gcp.acknowledgeNoGcpHardDollarCap': 'true or false',
  'compute.gcp.maxValidationBudgetUsd': 'a positive USD budget ceiling, such as 1.0',
  'compute.gcp.workloadChannel': 'a section with loopbackPort and bearerTokenEnv',
  'compute.gcp.workloadChannel.loopbackPort': 'a loopback port number, 1 to 65535',
  'compute.gcp.workloadChannel.bearerTokenEnv': 'the name of an environment variable holding the scoped channel bearer token, as text',
  'compute.gcp.maxTtlSeconds': 'a whole number of seconds, 30 to 7200',
  vault: 'a section, such as { "history": { "maxVersions": 50 } }',
  'vault.history': 'a section, such as { "maxVersions": 50, "maxBytes": 268435456 }',
  'vault.history.maxVersions': 'a number of versions kept per note, 1 to 1000',
  'vault.history.maxBytes': 'a number of bytes kept in all, 1048576 (1 MiB) up',
  'vault.layout': 'a section, such as { "projects": "Projects", "decisions": "Decisions", "timeline": null }',
  'vault.layout.projects': 'a folder inside the vault, as text, or null for none',
  'vault.layout.decisions': 'a folder inside the vault, as text, or null for none',
  'vault.layout.timeline': 'a folder inside the vault, as text, or null for none',
  'vault.layout.essentials': 'a list of notes inside the vault, such as ["Start Here.md"]',
};
const expected = (key: string): string => EXPECTED[key] ?? (/Binary$/.test(key) || key === 'graphify.binary' ? 'a program name or its full path, as text' : /^roots\.\d+$/.test(key) ? 'a folder path, as text' : /^vault\.layout\.essentials\.\d+$/.test(key) ? 'a note inside the vault, as text' : /^compute\.docker\.allowedImages\.\d+$/.test(key) ? 'an immutable digest-pinned image reference (<repo>@sha256:<64-hex>), as text' : /^compute\.gcp\.allowedMachineTypes\.\d+$/.test(key) ? 'a Google Cloud machine type, such as "e2-micro"' : 'a value of the kind this setting takes');

/** The settings this version reads, by top-level key: anything else in the file is said and ignored. */
export const KNOWN_KEYS: readonly string[] = Object.keys(configFileSchema.shape);

export interface CheckedConfig {
  /** The file's settings with every bad key left out. */
  config: ConfigFile;
  /** One line per key that was left out or ignored: the key and what was expected. Never a value. */
  problems: string[];
}

const dropAt = (root: RawConfig, at: ReadonlyArray<PropertyKey>): void => {
  let parent: unknown = root;
  for (const key of at.slice(0, -1)) parent = parent && typeof parent === 'object' ? (parent as Record<PropertyKey, unknown>)[key] : undefined;
  const last = at[at.length - 1];
  if (!parent || typeof parent !== 'object' || last === undefined) return;
  if (Array.isArray(parent) && typeof last === 'number') parent.splice(last, 1); else delete (parent as Record<PropertyKey, unknown>)[last];
};

/**
 * Checks what data/config.json holds. `raw` is the parsed file (migrated to this version by the caller); anything but
 * an object is one problem and an empty configuration.
 */
export function checkConfig(raw: unknown): CheckedConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { config: {}, problems: ['data/config.json must hold one JSON object ({ ... }) of settings; it was read as empty.'] };
  const work = structuredClone(raw) as RawConfig, problems: string[] = [];
  for (const key of Object.keys(work)) if (!KNOWN_KEYS.includes(key)) problems.push(`"${key.slice(0, 60)}" is not a setting this version reads; it is ignored.`);
  // each pass leaves out the keys the schema refused; a list loses its bad entries one pass at a time, so the passes are bounded
  for (let pass = 0; pass < 40; pass++) {
    const parsed = configFileSchema.safeParse(work);
    if (parsed.success) return { config: parsed.data, problems };
    const seen = new Set<string>();
    // deepest first, and a list's later entries before its earlier ones, so removing one never moves another
    const index = (at: ReadonlyArray<PropertyKey>) => { const last = at[at.length - 1]; return typeof last === 'number' ? last : 0; };
    const issues = [...parsed.error.issues].sort((a, b) => b.path.length - a.path.length || index(b.path) - index(a.path));
    for (const issue of issues) {
      const key = issue.path.map(String).join('.');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      problems.push(`"${key}" must be ${expected(key)}; it was left out.`);
      // Dropping an invalid cap alone would silently provision with the driver's larger defaults.
      if (key === 'compute.docker.cpuLimit' || key === 'compute.docker.memoryLimit') {
        dropAt(work, ['compute', 'docker', 'enabled']);
        problems.push('Local Docker compute is off until its resource limits are valid.');
      }
      dropAt(work, issue.path);
    }
    if (!seen.size) break;
  }
  return { config: {}, problems: [...problems, 'data/config.json could not be checked; it was read as empty.'] };
}
