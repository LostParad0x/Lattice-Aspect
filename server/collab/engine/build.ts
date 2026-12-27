import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COLLAB_BUILD_PATTERN } from '../../../shared/collab/ipc.js';

/**
 * Which build the engine's own files are (package 1B), for the hello check: the service compares it with the build it
 * loaded itself, and an engine started from files that changed under a running service (a rebuild of dist/) is refused
 * instead of trusted. Read from the engine's side of the disk at its own start, never handed to it by the service.
 *
 * - Run from dist/server/server/collab/engine: the build manifest's id (dist/build-manifest.json), or `unknown` when that
 *   build has no readable manifest (a plain `npm run build`).
 * - Run from the checkout's source (tests, `npm run dev`): `source`.
 *
 * The service names its own build the same way from its loaded identity (server/collab/supervisor.ts, collabBuildOf).
 */
export function engineBuild(dir: string = path.dirname(fileURLToPath(import.meta.url))): string {
  const engine = path.resolve(dir), collab = path.dirname(engine), inner = path.dirname(collab), outer = path.dirname(inner), dist = path.dirname(outer);
  const fromDist = path.basename(engine) === 'engine' && path.basename(collab) === 'collab' && path.basename(inner) === 'server' && path.basename(outer) === 'server' && path.basename(dist) === 'dist';
  if (!fromDist) return 'source';
  try {
    const file = path.join(dist, 'build-manifest.json');
    // a manifest is a few kilobytes; anything far larger is not one
    if (fs.statSync(file).size > 2 * 1024 * 1024) return 'unknown';
    const text = fs.readFileSync(file, 'utf8');
    // a byte-order mark some editors add is not part of the JSON
    const m = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as { manifestVersion?: unknown; buildId?: unknown };
    return m && m.manifestVersion === 1 && typeof m.buildId === 'string' && COLLAB_BUILD_PATTERN.test(m.buildId) ? m.buildId : 'unknown';
  } catch {
    return 'unknown';
  }
}
