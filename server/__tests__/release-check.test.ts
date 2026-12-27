import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { UpdateChecker } from '../lib/update-feed.js';
import { releaseSignedText, type ReleaseEntry } from '../lib/release-check.js';
import { tmpDir } from './helpers.js';

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};
const active = pair(), next = pair();
const address = 'https://releases.test/updates/latest.json';
function entry(version = '1.0.0-beta.2', key = active.privateKey): ReleaseEntry {
  const fields: Omit<ReleaseEntry, 'signature'> = {
    version, channel: version.includes('-beta.') ? 'beta' : 'stable',
    url: 'https://releases.test/download', setupUrl: 'https://releases.test/files/Setup.exe',
    sha256: '2'.repeat(64), size: 154, notes: 'Line one\nLine two', published: '2026-12-14T16:00:00Z',
  };
  return { ...fields, signature: sign(null, Buffer.from(releaseSignedText(fields)), key).toString('base64') };
}
function fixture(current = '1.0.0-beta.1', keys = [active.publicKey, next.publicKey]) {
  const dataDir = tmpDir();
  let now = Date.parse('2026-12-14T17:00:00Z');
  let response = () => Response.json(entry());
  const fetcher = vi.fn(async () => response());
  const make = () => new UpdateChecker(dataDir, fetcher as unknown as typeof fetch, () => now,
    { version: current, dataDir, enabled: true, source: { address, keys } });
  return { checker: make(), make, dataDir, fetcher, adjust: (ms: number) => { now += ms; },
    serve: (f: () => Response) => { response = f; } };
}

describe('signed desktop update notifications', () => {
  it('coalesces simultaneous checks and re-verifies a daily cache across restarts', async () => {
    const f = fixture();
    const [one, two] = await Promise.all([f.checker.status(), f.checker.status(true)]);
    expect(one).toEqual(two);
    expect(one).toMatchObject({ release: true, sourceConfigured: true, available: true, latest: '1.0.0-beta.2', downloadPage: entry().url });
    expect(one).not.toHaveProperty('setupUrl');
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    expect(f.fetcher).toHaveBeenCalledWith(address, expect.objectContaining({ redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' }));
    f.adjust(86_399_999);
    expect(await f.make().status()).toEqual(one);
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    f.adjust(1);
    await f.checker.status();
    await f.checker.status(true);
    expect(f.fetcher).toHaveBeenCalledTimes(3);
    const file = path.join(f.dataDir, 'release-check.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.entry.url = 'https://other.test/download';
    fs.writeFileSync(file, JSON.stringify(saved));
    f.serve(() => Response.error());
    expect(await f.make().status()).toMatchObject({ available: false, error: expect.any(String) });
    expect(f.fetcher).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['1.0.0-beta.1', '1.0.0-beta.10', true], ['1.0.0-beta.10', '1.0.0', true],
    ['1.0.0', '1.1.0-beta.2', false], ['1.0.0', '1.0.0', false],
    ['1.0.0', '0.9.9', false], ['1.0.0', '1.0.1', true],
  ] as const)('compares %s with %s on the correct channel with the next key', async (mine, version, available) => {
    const f = fixture(mine);
    f.serve(() => Response.json(entry(version, next.privateKey)));
    const value = await f.checker.status();
    expect(value.available).toBe(available);
    if (!available) { expect(value.message).toBeTruthy(); expect(value.downloadPage).toBeUndefined(); }
  });

  it.each([
    ['version', '1.1.0-beta.1'], ['channel', 'stable'], ['sha256', '3'.repeat(64)], ['size', 500],
    ['notes', 'Other text'], ['published', '2026-12-14T02:30:00Z'], ['url', 'https://other.test/'],
    ['setupUrl', 'https://other.test/Setup.exe'], ['signature', '!'], ['url', 'http://releases.test/'],
    ['version', '1.0.0-beta.03'], ['url', 'https://person@releases.test/'],
  ])('hides the notice on a malformed or modified %s', async (key, value) => {
    const f = fixture();
    f.serve(() => Response.json({ ...entry(), [key]: value }));
    const result = await f.checker.status();
    expect(result).toMatchObject({ available: false, error: expect.any(String) });
    expect(result.downloadPage).toBeUndefined();
    expect(result.notes).toBeUndefined();
  });

  it('fails quietly on network, response, size and signature errors and never retains a stale offer', async () => {
    const f = fixture();
    expect((await f.checker.status()).available).toBe(true);
    for (const reply of [
      () => { throw Error('private diagnostic text'); }, () => new Response('', { status: 503 }),
      () => new Response('bad json'), () => new Response('a'.repeat(65_537)),
      () => new Response('{}', { headers: { 'content-length': '2097152' } }),
      () => Response.json(entry('1.1.0', pair().privateKey)),
    ]) {
      f.serve(reply);
      const value = await f.checker.status(true);
      expect(value.available).toBe(false);
      expect(value.error).toBeTruthy();
      expect(JSON.stringify(value)).not.toContain('private diagnostic text');
      expect(value.downloadPage).toBeUndefined();
    }
    f.serve(() => Response.json(entry()));
    expect((await f.checker.status(true)).available).toBe(true);
  });

  it('has no live request without a key or when off, even with an old share file', async () => {
    const f = fixture('1.0.0-beta.1', []);
    fs.writeFileSync(path.join(f.dataDir, 'share-version.json'), JSON.stringify({ version: '0.1.2', feedUrl: address }));
    expect((await f.checker.status(true)).message).toMatch(/not configured/);
    expect(await f.checker.status()).toMatchObject({ sourceConfigured: false, enabled: false });
    f.checker.setReleaseEnabled(false);
    expect(await f.checker.status(true)).toMatchObject({ sourceConfigured: false, enabled: false, available: false });
    expect(f.fetcher).not.toHaveBeenCalled();
    const ready = fixture();
    ready.checker.setReleaseEnabled(false);
    expect(await ready.checker.status(true)).toMatchObject({ enabled: false, sourceConfigured: true, available: false });
    expect(ready.fetcher).not.toHaveBeenCalled();
    ready.checker.setReleaseEnabled(true);
    expect((await ready.checker.status()).available).toBe(true);
  });

  it('hides an in-flight response when disabled and never commits it to disk', async () => {
    const f = fixture();
    const request = f.checker.status();
    f.checker.setReleaseEnabled(false);
    expect(await request).toMatchObject({ enabled: false, available: false });
    expect(fs.existsSync(path.join(f.dataDir, 'release-check.json'))).toBe(false);
  });
});
