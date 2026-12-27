// The signed file an installed Lattice Aspect reads to learn that a newer version is out (server/lib/release-check.ts).
//
//   node scripts/release-feed.mjs keygen [--key <file>]
//   node scripts/release-feed.mjs sign --setup <Setup.exe> --version <v> --page <https page> --download <https file>
//                                      --notes <text file> --out <latest.json> [--key <file>] [--published <time>]
//
// `keygen` makes the signing key once and prints its public half, which goes in RELEASE_SOURCE.keys. The private half
// stays outside the repository and is never printed: whoever has it can tell every installed copy that a version is out,
// and without it no installed copy can be told. `sign` reads the Setup itself for its size and SHA-256 and writes the
// file the website serves at RELEASE_SOURCE.address. The app refuses the file unless the signature matches its keys.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const defaultKeyFile = () => process.env.LATTICE_RELEASE_KEY ?? path.join(os.homedir(), '.lattice-release', 'update-key.private.pem');

export function makeKey(keyFile) {
  if (fs.existsSync(keyFile)) throw new Error(`A signing key already exists at ${keyFile}. It was not replaced: installed copies trust that key.`);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  return publicKey.export({ type: 'spki', format: 'pem' });
}

/** The same words in the same order as the app checks them (releaseSignedText); a test holds the two together. */
export const feedText = (f) => JSON.stringify(['lattice-aspect-update/1', f.version, f.channel, f.sha256, f.url, f.setupUrl, f.size, f.published, f.notes]);

export function signFeed({ setup, version, page, download, notes, published }, privateKeyPem) {
  const bytes = fs.readFileSync(setup);
  const fields = {
    version, channel: version.includes('-beta.') ? 'beta' : 'stable', url: page, setupUrl: download,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length, notes: notes.trim(), published,
  };
  return { ...fields, signature: crypto.sign(null, Buffer.from(feedText(fields)), crypto.createPrivateKey(privateKeyPem)).toString('base64') };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function main() {
  const keyFile = path.resolve(arg('--key') ?? defaultKeyFile());
  if (process.argv[2] === 'keygen') {
    const publicKey = makeKey(keyFile);
    console.log(`Signing key made. Private half, to back up and never share: ${keyFile}\nPublic half, for RELEASE_SOURCE.keys:\n${publicKey}`);
    return;
  }
  if (process.argv[2] !== 'sign') throw new Error('Say keygen or sign. The lines at the top of this file show how.');
  const need = Object.fromEntries(['setup', 'version', 'page', 'download', 'notes', 'out'].map((n) => {
    const value = arg(`--${n}`);
    if (!value) throw new Error(`--${n} is missing.`);
    return [n, value];
  }));
  const published = arg('--published') ?? new Date().toISOString();
  const feed = signFeed({ ...need, notes: fs.readFileSync(need.notes, 'utf8'), published }, fs.readFileSync(keyFile, 'utf8'));
  fs.mkdirSync(path.dirname(path.resolve(need.out)), { recursive: true });
  fs.writeFileSync(need.out, JSON.stringify(feed, null, 2) + '\n');
  console.log(`${feed.version}, ${feed.size} bytes, ${feed.sha256}\nwritten to ${path.resolve(need.out)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (err) { console.error(err.message); process.exit(1); }
}
