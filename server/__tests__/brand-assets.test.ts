import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The mark is drawn once, in brand/*.svg, and written from there into the page's component (client/src/brand/mark-art.ts),
 * the one-colour marks, the lockups and the pages' favicon by scripts/brand-assets.mjs. This holds them together: a
 * source changed without the command run again, or an output edited by hand, fails here. It reads and compares text
 * only; it starts no browser and draws nothing.
 */
const root = path.resolve(__dirname, '..', '..');

describe('the brand assets', () => {
  it('are current with their vector sources', () => {
    const env = { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', TEMP: process.env.TEMP ?? '', TMP: process.env.TMP ?? '' };
    const out = execFileSync(process.execPath, [path.join(root, 'scripts', 'brand-assets.mjs'), '--check'], { cwd: root, env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
    expect(out).toMatch(/text outputs are current/);
  });
});
