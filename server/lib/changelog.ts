import fs from 'node:fs';
import path from 'node:path';
import { readShareVersion } from './update-feed.js';

/**
 * CHANGELOG.md (2026-10-27): one "## <version> (<date>)" section per release, newest first, in plain words for the
 * people using the installed app. scripts/share-release.mjs publishes a section as the release notes; the client shows
 * the sections newer than the last version a person saw ("What's new").
 */
export interface ChangelogEntry { version: string; date?: string; items: string[] }

const HEADING = /^##\s+v?(\d+\.\d+\.\d+(?:-beta\.[1-9]\d*)?)(?:\s+\(([^)]+)\))?\s*$/;

export function parseChangelog(text: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  for (const line of text.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)) {
    const h = HEADING.exec(line);
    const last = entries[entries.length - 1];
    if (h?.[1]) entries.push({ version: h[1], ...(h[2] ? { date: h[2] } : {}), items: [] });
    else if (last && /^\s*[-*]\s+\S/.test(line)) last.items.push(line.replace(/^\s*[-*]\s+/, '').trim());
  }
  return entries;
}

export function readChangelog(appRoot: string): ChangelogEntry[] {
  try {
    return parseChangelog(fs.readFileSync(path.join(appRoot, 'CHANGELOG.md'), 'utf8'));
  } catch {
    return [];
  }
}

/** The installed build for other people carries bundle.json (desktop/updates.ts); only it shows "What's new" by itself. */
export const isSharedBuild = (appRoot: string) => fs.existsSync(path.join(appRoot, 'bundle.json'));

/** Share packets carry a separate stamp. Every desktop build reports its runtime package version. */
export function appVersion(appRoot: string): string {
  const packet = readShareVersion(appRoot)?.version;
  if (packet) return packet;
  try {
    // Read the packaged runtime, never the version of a different installation.
    const version = (JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')) as { version?: unknown }).version;
    return typeof version === 'string' && version ? version : 'unknown';
  } catch {
    return 'unknown';
  }
}
