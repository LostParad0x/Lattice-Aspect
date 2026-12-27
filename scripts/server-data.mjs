// The files the built service reads from beside its own code that tsc does not write. One list for every way the service is
// built (npm run build:server, the isolated check and the installer): beta.11's first package lacked helper.mjs because
// each kept its own (2026-12-22). `node scripts/server-data.mjs` copies them into dist/server.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';

export const SERVER_DATA = ['server/voice/talk/speech/kokoro-cmudict-en.txt', 'server/machines/helper.mjs', 'server/machines/engine-lock.json'];

/** Copies them from a checkout into its compiled service. `mode` as fs.copyFileSync takes it. */
export function copyServerData(root, mode = 0) {
  for (const file of SERVER_DATA) {
    const to = path.join(root, 'dist/server', file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(root, file), to, mode);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) copyServerData(fileURLToPath(new URL('../', import.meta.url)));
