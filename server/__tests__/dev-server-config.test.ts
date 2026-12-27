import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UserConfig } from 'vite';
import { describe, expect, it } from 'vitest';
import config, { devDenied, devServedFolders } from '../../client/vite.config.js';

// The Vite dev server on 4870 (npm run dev, app:dev) holds no key and proves nothing (review of claude/upgrade-sec-reads,
// finding 1, 2026-11-10). With Vite's defaults it served any file under the repository, data\page.key and
// data\mcp\delivery.key included, to any local program at /@fs/<path>, and its default CORS let a page on another loopback
// port read them through the owner's browser. What it serves now was measured once against a stand-in data folder
// (scratchpad probe, not committed: it starts Vite and esbuild); this keeps the configuration that probe measured.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const slashes = (p: string) => p.replace(/\\/g, '/');

describe('the dev server serves only what the page loads (client/vite.config.ts)', () => {
  it('answers no other origin, and serves the client, the shared code and the packages, never the repository root', () => {
    const server = (config as UserConfig).server!;
    expect(server.cors).toBe(false);
    expect(server.fs).toMatchObject({ strict: true, allow: devServedFolders(), deny: devDenied() });
    const allowed = devServedFolders().map((folder) => path.resolve(folder));
    expect(allowed).toEqual(expect.arrayContaining([path.join(repo, 'client'), path.join(repo, 'shared'), path.join(repo, 'node_modules')]));
    // no allowed folder holds the repository root, its data folder or its scripts
    for (const inside of [path.join(repo, 'AGENTS.md'), path.join(repo, 'data', 'page.key'), path.join(repo, 'data', 'mcp', 'delivery.key'), path.join(repo, 'scripts', 'release.mjs')]) {
      // the packages can be on another drive (a checkout elsewhere links to them), and then the way there is a whole path
      for (const folder of allowed) { const way = path.relative(folder, inside); expect(way.startsWith('..') || path.isAbsolute(way), `${folder} holds ${inside}`).toBe(true); }
    }
  });

  it('refuses any key file and the data folder, the repository\'s and the one AGENTIC_OS_DATA names, beside Vite\'s own list', () => {
    const elsewhere = path.join(os.tmpdir(), 'aos-data-elsewhere');
    const denied = devDenied({ AGENTIC_OS_DATA: elsewhere });
    expect(denied).toEqual(expect.arrayContaining(['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/*.key', `${slashes(path.join(repo, 'data'))}/**`, `${slashes(path.resolve(elsewhere))}/**`]));
    expect(devDenied({})).not.toContain(`${slashes(path.resolve(elsewhere))}/**`);
    // by its own path, never "**/data/**", which would refuse every file of a checkout that sits under a folder named data
    expect(denied.some((pattern) => pattern.includes('**/data'))).toBe(false);
  });
});
