import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RELEASE_SOURCE, ReleaseChecker, releaseSignedText, type ReleaseEntry } from '../lib/release-check.js';
// @ts-expect-error a plain script
import { feedText, makeKey, signFeed } from '../../scripts/release-feed.mjs';

const dirs: string[] = [];
const folder = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'release-feed-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const release = { version: '1.0.0-beta.19', page: 'https://github.com/LostParad0x/Lattice-Aspect/releases/tag/v1.0.0-beta.19', download: 'https://github.com/LostParad0x/Lattice-Aspect/releases/download/v1.0.0-beta.19/Setup.exe', notes: 'Fixes.\n', published: '2026-12-28T00:00:00Z' };

describe('the file that tells an installed copy a newer version is out', () => {
  it('is signed so that the installed app accepts it, from the Setup\'s own bytes', async () => {
    const dir = folder(), key = path.join(dir, 'keys', 'private.pem'), setup = path.join(dir, 'Setup.exe');
    const publicKey = makeKey(key) as string;
    fs.writeFileSync(setup, 'the setup');
    const feed = signFeed({ ...release, setup }, fs.readFileSync(key, 'utf8')) as ReleaseEntry;
    expect(feed).toMatchObject({ channel: 'beta', size: 9, sha256: crypto.createHash('sha256').update('the setup').digest('hex'), notes: 'Fixes.' });
    expect(feedText(feed)).toBe(releaseSignedText(feed));
    const check = async (current: string, body: unknown, keys = [publicKey]) => new ReleaseChecker(
      { version: current, dataDir: folder(), enabled: true, source: { address: RELEASE_SOURCE.address, keys } }, vi.fn(async () => Response.json(body)) as unknown as typeof fetch).status(true);
    expect(await check('1.0.0-beta.18', feed)).toMatchObject({ available: true, latest: '1.0.0-beta.19', downloadPage: release.page });
    expect(await check('1.0.0-beta.19', feed)).toMatchObject({ available: false, message: 'You have the latest version.' });
    // changed after signing, or signed by anyone else: refused
    expect(await check('1.0.0-beta.18', { ...feed, url: 'https://example.invalid/' })).toMatchObject({ available: false, error: 'The update signature could not be verified.' });
    expect(await check('1.0.0-beta.18', feed, [...RELEASE_SOURCE.keys])).toMatchObject({ available: false, error: 'The update signature could not be verified.' });
  });

  it('never replaces a key that installed copies already trust', () => {
    const key = path.join(folder(), 'private.pem');
    makeKey(key);
    const before = fs.readFileSync(key, 'utf8');
    expect(() => makeKey(key)).toThrow(/already exists/);
    expect(fs.readFileSync(key, 'utf8')).toBe(before);
  });

  it('the app ships one good public key and no private one', () => {
    expect(RELEASE_SOURCE.keys).toHaveLength(1);
    expect(crypto.createPublicKey(RELEASE_SOURCE.keys[0]!).asymmetricKeyType).toBe('ed25519');
    expect(RELEASE_SOURCE.keys[0]).not.toContain('PRIVATE');
    expect(RELEASE_SOURCE.address).toBe('https://latticeaspect.com/updates/latest.json');
  });
});
