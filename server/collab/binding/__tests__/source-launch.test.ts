import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { COLLAB_OPS } from '../../../../shared/collab/ipc.js';
import { bindingService } from '../../engine/binding-service.js';
import { CollabEngineSupervisor } from '../../supervisor.js';
import { waitFor } from './harness.js';

/**
 * The engine run from source the way package 1B's supervisor runs it: Node's type stripping alone, which refuses any
 * TypeScript that is not erasable (parameter properties, enums, namespaces). Every file the engine loads must be erasable,
 * or the engine dies at load (package 2D's fix pass removed the parameter properties from package 1A's `core/log.ts` and
 * package 2C's session files). The first test walks the whole graph from the engine's entry with the same stripping
 * Node does and fails on the first file it refuses, so nothing non-erasable can come back; the second starts the engine
 * through the real supervisor and asks the binding something.
 *
 * Caps: at most 3 engine processes in this file (it starts 1, through the real supervisor with no Windows job, stopped in
 * afterEach even on failure); no libp2p node in this process; each test limited by its timeout.
 */

const REPO = path.resolve(__dirname, '../../../..');
const dirs: string[] = [];
const sups: CollabEngineSupervisor[] = [];
let processes = 0;
afterEach(async () => {
  await Promise.allSettled(sups.splice(0).map((s) => s.stop('test over')));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}, 30_000);

/** Every file Node loads from the engine's entry when it strips types: what is left of each file's imports once stripped. */
function engineGraph(): { files: string[]; refused: Array<{ file: string; error: string }> } {
  const seen = new Set<string>(), refused: Array<{ file: string; error: string }> = [];
  // documents/entry.ts loads documents/service.ts by a value the walk cannot follow, so it is a root of its own (package T2:
  // a parameter property left in docs/references.ts made the engine run from source refuse every document)
  const queue = [path.join(REPO, 'server', 'collab', 'engine', 'main.ts'), path.join(REPO, 'server', 'collab', 'documents', 'service.ts')];
  while (queue.length) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    let js: string;
    try { js = stripTypeScriptTypes(fs.readFileSync(file, 'utf8')); }
    catch (error) { refused.push({ file: path.relative(REPO, file).replace(/\\/g, '/'), error: (error as Error).message }); continue; }
    // only imports that survive stripping are loaded at run time (a type-only import is erased)
    for (const m of js.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)\.js['"]/g)) {
      const next = path.resolve(path.dirname(file), `${m[1]}.ts`);
      if (fs.existsSync(next)) queue.push(next);
    }
  }
  return { files: [...seen].map((f) => path.relative(REPO, f).replace(/\\/g, '/')), refused };
}

describe('the engine run from source by package 1B\'s supervisor', () => {
  it('loads only erasable TypeScript: every file in the engine\'s graph strips the way Node strips it', () => {
    const { files, refused } = engineGraph();
    // the graph reaches the binding, the sessions, the core's log, the peer node and the store
    for (const f of ['server/collab/engine/binding-service.ts', 'server/collab/session/host.ts', 'server/collab/session/replica.ts', 'server/collab/core/log.ts', 'server/collab/net/peer-node.ts', 'server/collab/store/project-store.ts', 'server/collab/documents/service.ts', 'server/collab/docs/session.ts', 'server/collab/docs/references.ts']) expect(files).toContain(f);
    expect(refused).toEqual([]);
  });

  it('every op the binding answers is an op of the IPC', () => {
    const claimed: string[] = [];
    bindingService({ root: null }).register?.({ handle: (op) => { claimed.push(op); }, emit: () => undefined });
    expect(claimed.length).toBeGreaterThan(15);
    for (const op of claimed) expect(Object.prototype.hasOwnProperty.call(COLLAB_OPS, op)).toBe(true);
  });

  it('starts the binding in an engine run from source through the real supervisor, and the binding answers', { timeout: 40_000 }, async () => {
    if (++processes > 3) throw new Error('test cap: at most 3 engine processes in this file');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-2d-src-'));
    dirs.push(dataDir);
    const sup = new CollabEngineSupervisor({ dataDir, build: 'source', requireJob: false, inspect: async () => ({ state: 'gone' }) as never, readyMs: 15_000, helloMs: 10_000, log: () => undefined });
    sups.push(sup);
    sup.start();
    await waitFor(() => sup.status().state === 'ready', 25_000, 'the engine ready');
    expect(sup.status().engine!.services).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'store', state: 'started' }), expect.objectContaining({ name: 'binding', state: 'started' }), expect.objectContaining({ name: 'documents', state: 'started' })]));
    expect(await sup.request('project.list', {})).toEqual({ ok: true, projects: [] });
    expect(await sup.request('net.status', {})).toMatchObject({ ok: true, mode: 'off', identity: false, listen: [] });
  });
});
