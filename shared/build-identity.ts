import { z } from 'zod/v3';

/**
 * Build identity (Issues and Releases, package A2, 2026-11-19; docs/issues/BUILD-RECORD.md, "Build identity";
 * docs/issues/notes/A2.md). The formats of the build manifest, the install receipts, the check receipts, the identity a
 * running service loaded, and a stored schema's state file. Core, not part of any module: the installer and the health
 * route use them with every module off. scripts/build-identity.mjs writes them (the release controller is plain Node and
 * cannot import this file); server/system/build-records.ts reads them. Every schema is versioned, and an object schema
 * keeps only the fields it knows, so a file from a newer controller with more fields still reads; a newer version number
 * is skipped by the reader, never guessed at.
 *
 * What a build is. `release.mjs install` freezes git's view of the checkout (the index for unchanged files, the working
 * tree for changed and new ones; nothing git ignores, no data/, qa/, node_modules, dist/ or file named like a credential)
 * into a staging folder of its own and builds there, so an edit to the checkout while it builds changes neither the build
 * nor what is recorded about it. Two builds of the same commit with different uncommitted changes have different source
 * fingerprints; two builds of the same bytes at different times have different stamps; either way, different build ids.
 *
 * Hashing without self-reference, in two stages:
 *   1. Before compiling, the `stamp` is fixed: the hash of the frozen source's fingerprint, the toolchain and the build
 *      time. It is compiled into the page bundle (the Vite define __AOS_BUILD_STAMP__, from AOS_BUILD_STAMP), written
 *      into the shell (app-dist/build-stamp.json) and recorded in the manifest, which the service reads at its start.
 *   2. After compiling, the component hashes (service, page, shell) and the artifact hashes cover every file of the
 *      build but `dist/build-manifest.json`, and `buildId` is the hash of the manifest's canonical JSON (canonicalJson
 *      below) without its `buildId` field. The manifest cannot hold a hash of a tree that holds itself, so the install
 *      receipt, written outside the build, holds the manifest file's hash and the whole build's (dist's fingerprint,
 *      the manifest included, as release.mjs has always made it).
 * Everything is hashed at build time. Nothing is hashed on a health request: the service reads the manifest once, at its
 * start, and keeps that identity with a random boot id for the life of the process. A manifest changed on disk later
 * changes nothing the running process reports; a service with no manifest (run from source, in tests) says so.
 *
 * Components. The service, the page bundle, the desktop shell and the MCP gateway can each be of another build: the page
 * a tab kept open across an install, the shell installed only with --shell, the gateway a separate process that runs
 * from the checkout's source. Each reports its own: the service its loaded identity, the page the stamp compiled into
 * it, the shell the stamp written into it. The gateway's code identity is recorded at build time (the same code stamp
 * server/mcp-gateway/status.ts computes for itself) but is not verified against the running gateway, so it is marked
 * `verified: false` and is never part of confirming a whole system. One part's healthy answer is never proof of another.
 *
 * Install confirmation. An install records the build it expects, then confirms it only when the service on the port
 * proves it holds this data folder's page key and reports exactly that build id and stamp. An HTTP 200 from an old
 * process is not a confirmation. Putting back a build from before identity reporting may bring health back while its
 * identity stays unknown: the receipts say the two apart and never infer an identity from a version label.
 *
 * Rollback compatibility is decided by the controller before anything changes: each store that keeps
 * `data/<store>/schema.json` (SchemaState) says the oldest reader it needs and whether an older build may simply leave it
 * alone; a target build names what it reads in its manifest's `dataSchemas` (from shared/data-schemas.json). A store the
 * target names must be read at least at `minReader`; one it does not name, or any store when the target has no manifest,
 * is compatible only when `ignoredByOlder`. An incompatible target is refused with nothing changed.
 */

export const BUILD_MANIFEST_VERSION = 1;
export const BUILD_RECEIPT_VERSION = 1;
export const LOADED_IDENTITY_VERSION = 1;
/** In a build: dist/build-manifest.json. */
export const BUILD_MANIFEST_FILE = 'build-manifest.json';
/** The release controller's records, in its backups folder: builds/, receipts/ (installs), checks/. Never pruned. */
export const BUILD_RECORDS_DIR = 'records';
/** The label a data folder's instance gets unless it is named. */
export const DEFAULT_INSTANCE_LABEL = 'desktop-local';
export const MAX_MANIFEST_COMMITS = 200;

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const commitSha = z.string().regex(/^[0-9a-f]{40,64}$/);
const count = z.number().int().nonnegative().safe();
const iso = z.string().max(40).refine((s) => Number.isFinite(Date.parse(s)), 'a time');
const words = (max: number) => z.string().max(max);

/** One part of a build: the hash of its files (paths and contents), how many and how big. */
export const buildPartSchema = z.object({ hash: hex64, files: count, bytes: count });
/** The gateway's code as recorded at build time; never verified against the running gateway. */
export const gatewayPartSchema = z.object({ codeStamp: z.string().regex(/^[0-9a-f]{16}$/).optional(), verified: z.boolean() });
export const buildComponentsSchema = z.object({ service: buildPartSchema, page: buildPartSchema, shell: buildPartSchema.optional(), gateway: gatewayPartSchema });
export const commitRefSchema = z.object({
  sha: commitSha,
  /** The commit this one reverts, when its message says so ("This reverts commit <sha>."). */
  reverts: z.string().regex(/^[0-9a-f]{7,64}$/).optional(),
  /** Issue keys its message names (AOS-142): candidates only; the issues store decides which are its own. */
  issues: z.array(z.string().regex(/^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,6}$/)).max(20),
});
/** The stores a build reads, by name, with the reader version it implements: `{ issues: { reads: 1 } }`. */
export const dataSchemasSchema = z.record(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), z.object({ reads: z.number().int().min(1) }));

export const buildManifestSchema = z.object({
  manifestVersion: z.literal(BUILD_MANIFEST_VERSION),
  buildId: hex64,
  project: words(80),
  /** host/owner/name from the checkout's origin, with no user name or token. */
  repository: words(200).optional(),
  stamp: hex64,
  builtAt: iso,
  source: z.object({
    /** HEAD when the source was frozen; absent in a checkout with no commit. */
    commit: commitSha.optional(),
    /** HEAD exactly: nothing changed or new that the source would take. */
    clean: z.boolean(),
    /** The frozen tree's fingerprint (scripts/build-identity.mjs fingerprintOf over git's view). */
    fingerprint: hex64,
    files: count,
    untracked: count,
    capture: z.enum(['git', 'tree']),
  }),
  toolchain: z.object({ node: words(40), npm: words(40).optional(), lockfile: hex64.optional(), platform: words(20), arch: words(20) }),
  components: buildComponentsSchema,
  /** What was delivered: dist (every file but the manifest) and, with the shell, its installer. */
  artifacts: z.array(z.object({ name: words(200), sha256: hex64, bytes: count })).max(50),
  /** The commits in the source's ancestry since the previous build's commit, newest first, bounded. */
  commits: z.object({ from: commitSha.optional(), fromMissing: z.boolean().optional(), to: commitSha.optional(), list: z.array(commitRefSchema).max(MAX_MANIFEST_COMMITS), truncated: z.boolean(), unreadable: z.boolean().optional() }),
  previousBuild: z.object({ buildId: hex64.optional(), commit: commitSha.optional() }).optional(),
  dataSchemas: dataSchemasSchema,
});
export type BuildManifest = z.infer<typeof buildManifestSchema>;
export type BuildPart = z.infer<typeof buildPartSchema>;
export type BuildComponents = z.infer<typeof buildComponentsSchema>;
export type CommitRef = z.infer<typeof commitRefSchema>;

export const instanceSchema = z.object({ id: z.string().regex(/^[A-Za-z0-9-]{8,64}$/), label: z.string().min(1).max(60) });
export type InstanceIdentity = z.infer<typeof instanceSchema>;

export const INSTALL_STAGES = ['artifact-produced', 'install-delivered', 'restart-attempted', 'health-observed', 'identity-confirmed', 'failed', 'rolled-back'] as const;
export type InstallStage = (typeof INSTALL_STAGES)[number];

/** The build an attempt expects: its identity, or explicitly unknown (a build from before manifests) with why. */
export const expectedIdentitySchema = z.union([
  z.object({ buildId: hex64, stamp: hex64, manifestSha256: hex64.optional(), artifactSha256: hex64.optional(), sourceCommit: commitSha.optional(), dirty: z.boolean().optional(), sourceFingerprint: hex64.optional() }),
  z.object({ unknown: z.literal(true), reason: words(400) }),
]);
/** What a service reported about the build it loaded, as an installer saw it. */
export const observedBuildSchema = z.object({ known: z.boolean(), buildId: hex64.optional(), stamp: hex64.optional(), bootId: words(64).optional(), startedAt: iso.optional(), reason: words(60).optional() });
export const buildReceiptSchema = z.object({
  receiptVersion: z.literal(BUILD_RECEIPT_VERSION),
  kind: z.literal('install'),
  /** Stable: ir-<attempt>-<nn>-<stage>. Recording it twice is recording it once. */
  id: z.string().regex(/^ir-\d{8}-\d{6}-[0-9a-f]{6}-\d{2,4}-[a-z-]{3,40}$/),
  attemptId: z.string().regex(/^\d{8}-\d{6}-[0-9a-f]{6}$/),
  seq: z.number().int().min(1).max(9999),
  stage: z.enum(INSTALL_STAGES),
  /** What made it: a plain install, install --restart, a rollback by hand, a restore. */
  via: z.enum(['install', 'install-restart', 'rollback', 'restore']),
  /** In install --restart: the new build's part of the attempt, or the way back to the last good one. */
  phase: z.enum(['install', 'rollback']).optional(),
  at: iso,
  instance: instanceSchema.optional(),
  expected: expectedIdentitySchema.optional(),
  observed: z.object({
    health: z.enum(['answered', 'no-answer']).optional(),
    ms: count.optional(),
    /** The service proved it holds this data folder's page key before anything it said was believed. */
    proven: z.boolean().optional(),
    version: words(80).optional(),
    build: observedBuildSchema.optional(),
    identity: z.enum(['matched', 'mismatched', 'unknown']).optional(),
    artifactSha256: hex64.optional(),
  }).optional(),
  reason: words(800).optional(),
  /** Folder names in the backups folder, never paths. */
  snapshot: words(120).optional(),
  restorePoint: words(120).optional(),
  shell: z.boolean().optional(),
});
export type BuildReceipt = z.infer<typeof buildReceiptSchema>;
export type ExpectedIdentity = z.infer<typeof expectedIdentitySchema>;
export type ObservedBuild = z.infer<typeof observedBuildSchema>;

export const CHECK_COLLECTORS = ['check-fast', 'check-isolated'] as const;
export const checkReceiptSchema = z.object({
  receiptVersion: z.literal(BUILD_RECEIPT_VERSION),
  kind: z.literal('check'),
  id: z.string().regex(/^cr-[a-z-]{1,40}-\d{8}-\d{6}-[0-9a-f]{6}$/),
  /** The script that ran the check and wrote this: the service's trusted collectors. */
  collector: z.enum(CHECK_COLLECTORS),
  command: words(400),
  label: words(200).optional(),
  startedAt: iso,
  endedAt: iso,
  exitCode: z.number().int(),
  result: z.enum(['passed', 'failed']),
  /** Exactly the tree the check ran on: the commit, whether it was clean, and its fingerprint (as a build's source). */
  source: z.object({ commit: commitSha.optional(), clean: z.boolean(), fingerprint: hex64.optional(), files: count.optional(), capture: z.enum(['git', 'tree']).optional(), problem: words(300).optional() }),
  tests: z.object({ files: count, tests: count, passed: count, failed: count, skipped: count }).optional(),
  /** Test files that failed in the initial check-isolated pass and passed on the single 4-worker rerun. */
  passedOnRerun: z.array(words(300)).max(200).optional(),
  /** The last lines of its output, each cut short. */
  summary: z.array(words(300)).max(40),
});
export type CheckReceipt = z.infer<typeof checkReceiptSchema>;

/**
 * The content id of each file of a build's frozen source (Issues and Releases A3, 2026-11-19): written once beside the
 * build's record, records/sources/<buildId>.json, by scripts/build-identity.mjs from the staging tree right after it was
 * frozen (never from the checkout). `files` maps each path of the frozen tree to the SHA-256 of its bytes, the same
 * content id a team's integration record keeps for each file it wrote (server/orchestration/worktrees.ts), so an
 * integration can be checked file by file against what was built. It needs no hash of its own: the fingerprint of
 * `files` (fingerprintOf: sorted `path=hash` lines) is the manifest's `source.fingerprint`, which the build id covers,
 * and a reader refuses a file whose fingerprint differs. `eol`: for a text file, the SHA-256 of the same text with every
 * bare LF as CRLF, which is what a checkout with core.autocrlf holds once the file is committed (git stores it with LF,
 * the integration wrote it with CRLF). It is derived from the frozen bytes too, and only listed where it differs.
 */
export const BUILD_SOURCES_VERSION = 1;
export const buildSourcesSchema = z.object({
  sourcesVersion: z.literal(BUILD_SOURCES_VERSION),
  buildId: hex64,
  fingerprint: hex64,
  files: z.record(z.string().min(1).max(400), hex64),
  eol: z.record(z.string().min(1).max(400), hex64).optional(),
});
export type BuildSources = z.infer<typeof buildSourcesSchema>;

/** The identity the running service loaded at its start (never re-read): known when a valid manifest was there. */
export const loadedIdentitySchema = z.object({
  identityVersion: z.literal(LOADED_IDENTITY_VERSION),
  known: z.boolean(),
  /** Why it is not known: run from source, no manifest, an unreadable or invalid one, one of a newer format. */
  reason: z.enum(['source', 'missing', 'unreadable', 'invalid', 'newer']).optional(),
  buildId: hex64.optional(),
  stamp: hex64.optional(),
  builtAt: iso.optional(),
  source: z.object({ commit: commitSha.optional(), clean: z.boolean(), fingerprint: hex64 }).optional(),
  components: buildComponentsSchema.optional(),
  /** New for every start of the service: two answers with different boot ids are two processes. */
  bootId: words(64),
  startedAt: iso,
  instance: instanceSchema.optional(),
});
export type LoadedIdentity = z.infer<typeof loadedIdentitySchema>;

/** A stored schema's state file, data/<store>/schema.json, kept by the store that owns it. */
export const schemaStateSchema = z.object({ store: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), version: z.number().int().min(1), minReader: z.number().int().min(1), ignoredByOlder: z.boolean() });
export type SchemaState = z.infer<typeof schemaStateSchema>;

/**
 * JSON with every object's keys in code-unit order and no white space; undefined members are left out as JSON.stringify
 * leaves them. A build id is the SHA-256 of this text of the manifest without its buildId. The same function is in
 * scripts/build-identity.mjs, and a test holds the two to one answer.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('canonical JSON has no value for a number that is not finite');
    return JSON.stringify(value) as string;
  }
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined || typeof v === 'function' ? 'null' : canonicalJson(v))).join(',')}]`;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined && typeof o[k] !== 'function').sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}

/** A build id or stamp as people read it: its first twelve characters. */
export const shortId = (id: string | undefined): string => (id ? id.slice(0, 12) : 'unknown');
