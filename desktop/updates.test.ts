import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

/** Stands in for electron-updater's NsisUpdater: like the real one without publisherName, it calls every file valid. */
const made: FakeUpdater[] = [];
class FakeUpdater {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  constructor() { made.push(this); }
  on() { return this; }
  checkForUpdates() { return Promise.resolve(); }
  async verifySignature(_file: string): Promise<string | null> { return null; }
}
vi.mock('electron', () => ({ dialog: {} }));
vi.mock('electron-updater', () => ({ default: { NsisUpdater: FakeUpdater } }));
const { installerCheck, installerName, installerSignedText, readBundle, startUpdates, verifyInstaller } = await import('./updates.js');

const keys = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { priv: privateKey, pub: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};
const sign = (priv: crypto.KeyObject, version: string, sha: string) => crypto.sign(null, Buffer.from(installerSignedText(version, sha)), priv).toString('base64');

/** A downloaded installer and a stand-in GitHub release holding the given assets, each at `base` and its name (GitHub's
 * own form by default); every address asked is recorded with the token it carried. */
function setup(assets: Record<string, string>, base = 'https://api.github.com/repos/o/r/releases/assets/') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-upd-'));
  const file = path.join(dir, 'installer.exe');
  fs.writeFileSync(file, 'installer bytes');
  const sha = crypto.createHash('sha256').update('installer bytes').digest('hex');
  const asked: Array<{ url: string; auth?: string }> = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    asked.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
    if (url.includes('/releases/tags/')) return new Response(JSON.stringify({ assets: Object.keys(assets).map((name) => ({ name, url: `${base}${name}` })) }));
    const name = url.startsWith(base) ? decodeURIComponent(url.slice(base.length)) : '';
    return name in assets ? new Response(assets[name]) : new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  return { dir, file, sha, fetcher, asked };
}

/** The installed app for other people (2026-10-27): only installers signed with the owner's key are run. */
describe('installer signatures', () => {
  it('accepts the owner key for that version and file only', () => {
    const mine = keys(), other = keys();
    const sha = 'b'.repeat(64);
    const sig = sign(mine.priv, '0.2.0', sha);
    expect(verifyInstaller('0.2.0', sha, sig, mine.pub)).toBe(true);
    expect(verifyInstaller('0.2.0', sha, sig, other.pub)).toBe(false);
    expect(verifyInstaller('0.3.0', sha, sig, mine.pub)).toBe(false);
    expect(verifyInstaller('0.2.0', 'c'.repeat(64), sig, mine.pub)).toBe(false);
    expect(verifyInstaller('0.2.0', sha, 'garbage', mine.pub)).toBe(false);
  });

  it('checks the downloaded installer against its exact .sig in the release', async () => {
    const mine = keys(), other = keys();
    const u = { owner: 'o', repo: 'r', token: 't', publicKey: mine.pub };
    let s = setup({});
    const good = sign(mine.priv, '0.2.1', s.sha);
    s = setup({ [`${installerName('0.2.1')}.sig`]: good });
    expect(await installerCheck(u, '0.2.1', s.file, s.fetcher)).toBeNull();
    s = setup({});
    expect(await installerCheck(u, '0.2.1', s.file, s.fetcher)).toMatch(/no signature/);
    s = setup({ 'Something-else.exe.sig': good });
    expect(await installerCheck(u, '0.2.1', s.file, s.fetcher)).toMatch(/no signature/);
    s = setup({ [`${installerName('0.2.1')}.sig`]: sign(other.priv, '0.2.1', s.sha) });
    expect(await installerCheck(u, '0.2.1', s.file, s.fetcher)).toMatch(/not signed by the key/);
    expect(await installerCheck(u, '', s.file, s.fetcher)).toMatch(/no version/);
  });

  it('sends its token for the signature only to GitHub\'s own API, whatever address the release names (S8, 2026-11-20)', async () => {
    const mine = keys(), u = { owner: 'o', repo: 'r', token: 't', publicKey: mine.pub };
    const good = sign(mine.priv, '0.2.1', setup({}).sha);
    const ok = setup({ [`${installerName('0.2.1')}.sig`]: good });
    expect(await installerCheck(u, '0.2.1', ok.file, ok.fetcher)).toBeNull();
    expect(ok.asked.map((a) => [a.url.replace(/^https:\/\/api\.github\.com\//, ''), a.auth])).toEqual([['repos/o/r/releases/tags/v0.2.1', 'Bearer t'], [`repos/o/r/releases/assets/${installerName('0.2.1')}.sig`, 'Bearer t']]);
    for (const base of ['https://api.test/asset/', 'http://api.github.com/repos/o/r/releases/assets/', 'https://api.github.com.example.com/x/', 'https://uploads.github.com/x/']) {
      const s = setup({ [`${installerName('0.2.1')}.sig`]: good }, base);
      expect(await installerCheck(u, '0.2.1', s.file, s.fetcher), base).toMatch(/not on GitHub's API, so it was not read/);
      expect(s.asked.map((a) => a.url), base).toEqual(['https://api.github.com/repos/o/r/releases/tags/v0.2.1']);
    }
  });

  it('replaces the updater\'s own verifySignature, so an unsigned installer is refused even without a publisher name', async () => {
    vi.useFakeTimers();
    try {
      await startUpdates({ appId: 'x', updates: { owner: 'o', repo: 'r', token: 't', publicKey: keys().pub } }, () => undefined);
      const updater = made.at(-1)!;
      const { file } = setup({});
      // the stand-in's prototype method would call this valid; the instance's replacement refuses it
      expect(await FakeUpdater.prototype.verifySignature.call(updater, file)).toBeNull();
      expect(await updater.verifySignature(file)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads bundle.json only when it names the app', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-bundle-'));
    try {
      expect(readBundle(dir)).toBeNull();
      fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ appId: '' }));
      expect(readBundle(dir)).toBeNull();
      fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ appId: 'app.agentic-os.shared' }));
      expect(readBundle(dir)).toEqual({ appId: 'app.agentic-os.shared' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
