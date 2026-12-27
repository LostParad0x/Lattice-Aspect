import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dialog, type BrowserWindow } from 'electron';

/**
 * The installed app for other people (2026-10-27). A build made by scripts/share-release.mjs carries bundle.json beside
 * its package.json: the app's own ID, and where its updates come from (a private GitHub repository holding only
 * installers, read with a token that can read nothing else). Every installer is also signed with the owner's Ed25519
 * key; the public half is in bundle.json and an installer whose signature does not match is never run. Without
 * bundle.json this is the owner's own app, run from his repository, and nothing here applies.
 */
export interface Bundle {
  appId: string;
  updates?: { owner: string; repo: string; token: string; publicKey: string };
}

export function readBundle(appRoot: string): Bundle | null {
  try {
    const b = JSON.parse(fs.readFileSync(path.join(appRoot, 'bundle.json'), 'utf8')) as Bundle;
    return typeof b.appId === 'string' && b.appId ? b : null;
  } catch {
    return null;
  }
}

/** What the owner's key signs for an installer: scripts/share-release.mjs makes the same text. */
export const installerSignedText = (version: string, sha256: string) => `agentic-os-installer/1\n${version}\n${sha256.toLowerCase()}`;

export function verifyInstaller(version: string, sha256: string, signatureBase64: string, publicKeyPem: string): boolean {
  try {
    return crypto.verify(null, Buffer.from(installerSignedText(version, sha256)), crypto.createPublicKey(publicKeyPem), Buffer.from(signatureBase64, 'base64'));
  } catch {
    return false;
  }
}

const SIX_HOURS = 6 * 60 * 60 * 1000;

/** The installer name scripts/share-release.mjs publishes; its signature is that name plus .sig, nothing looser. */
export const installerName = (version: string) => `Agentic-OS-Setup-${version}.exe`;

/**
 * The owner's Ed25519 signature for this version, read from the same private release, must match the downloaded
 * installer. Returns null when it does, otherwise why the installer was refused.
 */
export async function installerCheck(u: NonNullable<Bundle['updates']>, version: string, file: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    if (!/^\d+\.\d+\.\d+(?:-beta\.[1-9]\d*)?$/.test(version)) return 'The update has no version to check, so it was not installed.';
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const headers = { Authorization: `Bearer ${u.token}`, 'User-Agent': 'agentic-os-updater', 'X-GitHub-Api-Version': '2022-11-28' };
    const release = await fetcher(`https://api.github.com/repos/${u.owner}/${u.repo}/releases/tags/v${version}`, { headers: { ...headers, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(20_000) });
    if (!release.ok) return `The update's release could not be read (${release.status}).`;
    const asset = ((await release.json()) as { assets?: { name: string; url: string }[] }).assets?.find((a) => a.name === `${installerName(version)}.sig`);
    if (!asset) return 'The update has no signature, so it was not installed.';
    // the token goes only to GitHub's own API: a signature address anywhere else in the answer is never asked (S8, 2026-11-20)
    if (typeof asset.url !== 'string' || !asset.url.startsWith('https://api.github.com/')) return 'The update\'s signature is not on GitHub\'s API, so it was not read and the update was not installed.';
    const sig = await fetcher(asset.url, { headers: { ...headers, Accept: 'application/octet-stream' }, signal: AbortSignal.timeout(20_000) });
    if (!sig.ok) return `The update's signature could not be read (${sig.status}).`;
    return verifyInstaller(version, sha256, (await sig.text()).trim(), u.publicKey) ? null : 'The update is not signed by the key this app trusts, so it was not installed.';
  } catch (err) {
    return `The update could not be checked: ${(err as Error).message}`;
  }
}

export async function startUpdates(bundle: Bundle, window: () => BrowserWindow | undefined): Promise<void> {
  const u = bundle.updates;
  if (!u) return;
  // loaded here, not at the top: only a Share build carries this package. The owner's shell is packaged with no
  // dependencies, and a static import stopped it from starting (2026-10-30; desktop/packaging.test.ts guards this).
  const { default: electronUpdater } = await import('electron-updater');
  const autoUpdater = new electronUpdater.NsisUpdater({ provider: 'github', owner: u.owner, repo: u.repo, private: true, token: u.token });
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  let pending = '';
  autoUpdater.on('update-available', (info) => { pending = info.version; });
  // NsisUpdater.verifySignature skips verifyUpdateCodeSignature when app-update.yml has no publisherName, which an
  // installer without a code-signing certificate never has (Orion, PR #11). So the owner's check replaces
  // verifySignature itself, on this instance: a downloaded installer runs only when it returns null.
  (autoUpdater as unknown as { verifySignature: (file: string) => Promise<string | null> }).verifySignature = (file) => installerCheck(u, pending, file);
  autoUpdater.on('update-downloaded', async (info) => {
    const notes = typeof info.releaseNotes === 'string' ? info.releaseNotes.replace(/<[^>]+>/g, '').trim() : '';
    const w = window();
    const options = { type: 'info' as const, message: `Lattice Aspect ${info.version} is ready`, detail: `${notes ? `${notes}\n\n` : ''}Restart now to update, or it installs the next time you quit. Your data is kept.`, buttons: ['Restart to update', 'Later'], defaultId: 0, cancelId: 1 };
    const choice = w ? await dialog.showMessageBox(w, options) : await dialog.showMessageBox(options);
    if (choice.response === 0) autoUpdater.quitAndInstall();
  });
  autoUpdater.on('error', (err) => console.warn(`[updates] ${err.message}`));
  const check = () => void autoUpdater.checkForUpdates().catch((err: Error) => console.warn(`[updates] ${err.message}`));
  const first = setTimeout(check, 30_000);
  first.unref?.();
  const periodic = setInterval(check, SIX_HOURS);
  periodic.unref?.();
}
