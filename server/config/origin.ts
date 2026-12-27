import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../store.js';

/**
 * Whether this data folder is the first owner's pre-versioning install (2026-11-26, outside-tester readiness, blocker 2).
 *
 * Two readings were kept for his own install when settings got versions (upgrade plan 1.10) and new-install modules (5.2):
 * a config.json with no "configVersion" brings the two local model servers it was written against (legacy-v0.ts), and a
 * config.json that does not name a module has it on, the Remote door and the MCP gateway included. Until this date both
 * were keyed on the file alone, so a newcomer who wrote `{ "ownerName": "Sam" }` by hand, as the setup notes then told
 * them to, was offered his two servers with Start buttons and had the Remote door switched on.
 *
 * Now they are keyed on the data folder: those readings apply only to an install whose data folder already held the
 * app's own state beside a config.json when a build that keeps this record first started on it. That is recorded once,
 * in data/config-origin.json, and never changes afterwards, so a later hand-written file cannot turn a new install into
 * the owner's. A data folder with no config.json at that first start, or one that holds nothing but a config.json (a
 * file written by hand before the first start), is a new install, and the same start writes it a versioned config.json
 * (loadConfig). The owner's own folder, which holds months of state, is recorded as legacy on his next start and reads
 * exactly as before.
 *
 * Who is recorded as what (review F2, 2026-11-26): an install that ran an earlier build of the app, the owner's or anyone
 * else's (a share packet or installer from before this date), is recorded as an earlier install if its folder holds the
 * app's state beside a config.json at that start, and so keeps the reading it had before, as it does today. Nothing tells
 * the two apart, and nothing guesses. The one supported correction (docs/MODULES.md, "Correcting the record"): with the
 * app closed, set "legacy" in this file to false (or to true for the reverse); the next start reads it as written and
 * never re-judges. Deleting the file is not a correction: the next start judges the folder again, the same way.
 */

export const ORIGIN_FILE = 'config-origin.json';

export interface ConfigOrigin {
  /** The data folder held the app's state beside a config.json before this record was kept: its old readings apply. */
  legacy: boolean;
  recordedAt: string;
  /** In words, what the folder held when the record was made. */
  why: string;
}

/**
 * Names the app itself writes into its data folder as it runs (review F3): only these count as its state, so a stray file
 * beside a hand-written config.json (an editor's config.json~, desktop.ini, a README, a .vscode folder) does not. Every
 * install that has started once holds page.key, so the owner's folder passes on that alone; the rest are the files and
 * folders its services keep.
 */
export const APP_STATE_NAMES: readonly string[] = [
  'page.key', '.service.lock', 'instance.json', 'workspace.json', 'remote.json', 'events.jsonl', 'runtime-versions.json', 'provider-verifications.json',
  'agents', 'activity', 'attachments', 'canvas', 'checkpoints', 'collab', 'connections', 'drafts', 'graphs', 'guide', 'health', 'home', 'issues',
  'mcp', 'news', 'notes', 'notifications', 'orchestration', 'pause', 'permissions', 'rooms', 'scratch-vault', 'terminals', 'themes', 'trust',
  'usage', 'vault-changes', 'vault-history', 'voice', 'watchers', 'workspaces',
];
const APP_STATE_PREFIXES = ['managed', 'local-'];
const isAppState = (name: string): boolean => APP_STATE_NAMES.includes(name) || APP_STATE_PREFIXES.some((p) => name.startsWith(p));

/** Whether the data folder holds anything the app itself writes as it runs (its key, workspace, records…). */
export function heldAppState(dataDir: string): boolean {
  try { return fs.readdirSync(dataDir).some(isAppState); } catch { return false; }
}

export function readOrigin(dataDir: string): ConfigOrigin | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, ORIGIN_FILE), 'utf8')) as Partial<ConfigOrigin>;
    if (typeof raw?.legacy !== 'boolean') return undefined;
    return { legacy: raw.legacy, recordedAt: String(raw.recordedAt ?? ''), why: String(raw.why ?? '') };
  } catch { return undefined; }
}

/** What the record would say about this folder now, without writing it. */
export function judgeOrigin(dataDir: string, configExists: boolean, now: Date = new Date()): ConfigOrigin {
  const legacy = configExists && heldAppState(dataDir);
  const why = !configExists ? 'No config.json at the first start: a new install.'
    : legacy ? 'A config.json beside the app\'s own state from earlier runs: an install from before this record.'
      : 'A config.json and nothing else at the first start (written by hand before it): a new install.';
  return { legacy, recordedAt: now.toISOString(), why };
}

/** The legacy reading for this folder: the record when there is one, else what it would say now. */
export function isLegacyInstall(dataDir: string, configExists: boolean): boolean {
  return (readOrigin(dataDir) ?? judgeOrigin(dataDir, configExists)).legacy;
}

/** Made once, on a real start (loadConfig ownerOnlyData), before anything else is written into the folder. */
export function recordOrigin(dataDir: string, configExists: boolean, now: Date = new Date()): ConfigOrigin {
  const known = readOrigin(dataDir);
  if (known) return known;
  const origin = judgeOrigin(dataDir, configExists, now);
  try { writeJsonAtomic(path.join(dataDir, ORIGIN_FILE), origin); } catch (error) { console.warn(`[config] ${ORIGIN_FILE} could not be written (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}); this start reads the folder as ${origin.legacy ? 'an earlier install' : 'a new install'}.`); }
  return origin;
}
