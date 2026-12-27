import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BoundaryRefusal, installAt, resolveSource } from '../install.js';

/**
 * The execution boundary for artifacts (package 3C; BRIEF 8.3): reading a file from this PC's folder for a project and
 * installing a verified version at its place there. Traversal, absolute, drive and share paths, reserved and short names,
 * Git internals, a junction or link leading out of the folder, and a second spelling of a name already there are all
 * refused before anything is read or written; local work is not replaced unasked; damaged bytes are never installed.
 *
 * Caps: no process, no network; temporary folders only (removed by the operating system's temporary cleanup).
 */

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const temp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `collab-3c-${name}-`));
async function refusal(p: Promise<unknown>): Promise<string> {
  try { await p; return 'none'; } catch (error) { return error instanceof BoundaryRefusal ? error.code : `threw ${(error as Error).message}`; }
}

describe('the artifact path boundary', () => {
  it('refuses unsafe paths, links out of the folder and second spellings before reading anything', { timeout: 20_000 }, async () => {
    const root = temp('root'), outside = temp('outside');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'not yours');
    fs.mkdirSync(path.join(root, 'Docs'));
    fs.writeFileSync(path.join(root, 'Docs', 'plan.pdf'), 'plan');
    // a junction (Windows) or a directory link elsewhere, inside the folder, leading out of it
    fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    for (const bad of ['../outside/secret.txt', 'C:/Windows/win.ini', '/etc/passwd', '\\\\server\\share\\x', 'Docs\\plan.pdf', 'con.txt', 'Docs/aux.pdf', 'GIT~1/config', '.git/config', 'escape/secret.txt', 'Docs/plan.pdf.']) {
      expect([bad, await refusal(resolveSource(root, bad))]).toEqual([bad, 'path']);
    }
    // the same folder spelled another way
    expect(await refusal(resolveSource(root, 'docs/plan.pdf'))).toBe(process.platform === 'win32' || process.platform === 'darwin' ? 'path' : 'not-found');
    await expect(resolveSource(root, 'Docs/plan.pdf')).resolves.toMatchObject({ size: 4 });
    expect(await refusal(resolveSource(path.join(root, 'nowhere'), 'Docs/plan.pdf'))).toBe('not-found');
  });

  it('installs verified bytes at the path, makes its folders, and never writes through a link out of the folder', { timeout: 20_000 }, async () => {
    const root = temp('install'), outside = temp('outside2'), store = temp('store');
    const bytes = Buffer.from('version two of the model');
    const source = path.join(store, 'blob');
    fs.writeFileSync(source, bytes);
    const base = { root, source, hash: sha(bytes), length: bytes.length, known: new Set<string>([sha('version one')]), replace: false, keepFree: 0 };
    expect(await installAt({ ...base, rel: 'models/hull.glb' })).toEqual({ path: 'models/hull.glb', replaced: false });
    expect(fs.readFileSync(path.join(root, 'models', 'hull.glb'))).toEqual(bytes);
    // no temporary file is left beside it
    expect(fs.readdirSync(path.join(root, 'models'))).toEqual(['hull.glb']);
    // a file that is an earlier version is replaced; one that is local work is not, unless asked
    fs.writeFileSync(path.join(root, 'models', 'hull.glb'), 'version one');
    expect(await installAt({ ...base, rel: 'models/hull.glb' })).toEqual({ path: 'models/hull.glb', replaced: true });
    fs.writeFileSync(path.join(root, 'models', 'hull.glb'), 'my own edits');
    expect(await refusal(installAt({ ...base, rel: 'models/hull.glb' }))).toBe('local-changes');
    expect(fs.readFileSync(path.join(root, 'models', 'hull.glb'), 'utf8')).toBe('my own edits');
    expect(await installAt({ ...base, rel: 'models/hull.glb', replace: true })).toEqual({ path: 'models/hull.glb', replaced: true });
    // damaged store bytes are never installed
    fs.writeFileSync(path.join(root, 'models', 'hull.glb'), 'version one');
    fs.writeFileSync(source, Buffer.from('version two of the modeL'));
    expect(await refusal(installAt({ ...base, rel: 'models/hull.glb' }))).toBe('corrupt');
    expect(fs.readFileSync(path.join(root, 'models', 'hull.glb'), 'utf8')).toBe('version one');
    fs.writeFileSync(source, bytes);
    // through a junction leading out of the folder: refused, nothing written outside
    fs.symlinkSync(outside, path.join(root, 'out'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(await refusal(installAt({ ...base, rel: 'out/hull.glb' }))).toBe('path');
    expect(fs.readdirSync(outside)).toEqual([]);
    // a second spelling of an existing folder, and unsafe names
    if (process.platform === 'win32') expect(await refusal(installAt({ ...base, rel: 'Models/other.glb' }))).toBe('path');
    for (const bad of ['../hull.glb', 'models/nul', 'C:/hull.glb']) expect([bad, await refusal(installAt({ ...base, rel: bad }))]).toEqual([bad, 'path']);
  });
});
