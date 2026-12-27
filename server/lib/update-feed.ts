import fs from 'node:fs';
import { ReleaseChecker, type ReleaseOptions } from './release-check.js';
import type { UpdateStatus } from '../../shared/release-update.js';
export type { UpdateStatus } from '../../shared/release-update.js';
import { isBuildVersion, newerVersion } from '../../shared/release-version.js';
import path from 'node:path';
import { createPublicKey, verify } from 'node:crypto';

/**
 * Updates for shared copies (2026-10-27). A share packet carries share-version.json (its version and, once hosting is
 * chosen, the feed URL) and update-key.pem (the public half of the owner's signing key). The feed is latest.json:
 * the newest version, its zip's URL and SHA-256, and an Ed25519 signature over those, made by scripts/share.mjs with a
 * private key kept outside the repository. This service only checks and reports; scripts/update.mjs installs.
 */
export interface ShareVersion { version: string; feedUrl?: string }
export interface UpdateFeed { version: string; url: string; sha256: string; size: number; notes: string; publishedAt: string; signature: string }

/** What the share packet signature covers, one field per line, so no field can be moved into another. */
export const signedText = (f: Pick<UpdateFeed, 'version' | 'url' | 'sha256' | 'size' | 'notes' | 'publishedAt'>) =>
  ['agentic-os-update/1', f.version, f.url, f.sha256.toLowerCase(), String(f.size), f.publishedAt, f.notes].join('\n');

export function verifyFeed(feed: UpdateFeed, publicKeyPem: string): boolean {
  try {
    return verify(null, Buffer.from(signedText(feed)), createPublicKey(publicKeyPem), Buffer.from(feed.signature, 'base64'));
  } catch {
    return false;
  }
}

export const newer = newerVersion;

export function parseFeed(raw: unknown): UpdateFeed {
  const f = raw as Partial<UpdateFeed>;
  if (!f || typeof f !== 'object' || !isBuildVersion(f.version) || typeof f.url !== 'string' || !/^https:\/\//.test(f.url) || !/^[a-f0-9]{64}$/i.test(String(f.sha256)) || typeof f.size !== 'number' || typeof f.notes !== 'string' || typeof f.publishedAt !== 'string' || typeof f.signature !== 'string') throw new Error('The update feed is not in the expected shape.');
  return f as UpdateFeed;
}

export function readShareVersion(appRoot: string): ShareVersion | null {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(appRoot, 'share-version.json'), 'utf8')) as ShareVersion;
    return isBuildVersion(v.version) ? v : null;
  } catch {
    return null;
  }
}

const DAY = 24 * 60 * 60 * 1000;

/** Keep the private share format separate from release notifications. Neither route installs anything. */
export class UpdateChecker {
  private last: UpdateStatus | null = null;
  private readonly release?: ReleaseChecker;
  constructor(private appRoot: string, private fetcher: typeof fetch = fetch, private now: () => number = Date.now, release?: ReleaseOptions) {
    if (release) this.release = new ReleaseChecker(release, fetcher, now);
  }

  setReleaseEnabled(on: boolean) { this.release?.setEnabled(on); }

  async status(force = false): Promise<UpdateStatus> {
    if (this.release) return this.release.status(force);
    const mine = readShareVersion(this.appRoot);
    if (!mine) return { shared: false, available: false };
    const base: UpdateStatus = { shared: true, current: mine.version, available: false };
    if (!mine.feedUrl) return base;
    if (!force && this.last?.checkedAt && this.now() - Date.parse(this.last.checkedAt) < DAY) return this.last;
    const checkedAt = new Date(this.now()).toISOString();
    try {
      const key = fs.readFileSync(path.join(this.appRoot, 'update-key.pem'), 'utf8');
      const res = await this.fetcher(mine.feedUrl, { signal: AbortSignal.timeout(10_000), redirect: 'follow' });
      if (!res.ok) throw new Error(`The update feed answered ${res.status}.`);
      const feed = parseFeed(await res.json());
      if (!verifyFeed(feed, key)) throw new Error('The update feed is not signed by the key this copy trusts.');
      this.last = { ...base, latest: feed.version, available: newer(feed.version, mine.version), notes: feed.notes, checkedAt };
    } catch (err) {
      this.last = { ...base, checkedAt, error: (err as Error).message };
    }
    return this.last;
  }
}
