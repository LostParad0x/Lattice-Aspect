import fs from 'node:fs';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { describe, expect, it } from 'vitest';
import { COLLAB_OPS, type CollabOp } from '../../../../shared/collab/ipc.js';
import type { OpHandler } from '../../engine/host.js';
import { DOCUMENT_OPS, documentsService } from '../entry.js';

/**
 * How the documents service loads (package 4C): the engine run from source by package 1B's supervisor strips types with
 * Node alone, which refuses TypeScript parameter properties. The document layer (package 4A) and the disk bridge
 * (package 4B, and server/files/service.ts it reuses) use them, and neither is this package's to change, so the service
 * is loaded late (entry.ts) and an engine run from source runs on without it. The first test marks that gap: it fails
 * while those files are not erasable (`it.fails` passes then) and will be reported by vitest the day they are, so the
 * late loading can go. The others prove the fallback: every op is claimed and answered with a coded refusal.
 *
 * No process, network or file write.
 */

const REPO = path.resolve(__dirname, '../../../..');

describe('the documents service from source', () => {
  it('the document layer and the disk bridge are erasable TypeScript, which an engine run from source needs to load them (fixed by package 4E)', () => {
    const files = ['server/collab/docs/session.ts', 'server/collab/docs/held.ts', 'server/collab/docs/attribution.ts', 'server/collab/bridge/bridge.ts', 'server/collab/bridge/store.ts', 'server/collab/bridge/lock.ts', 'server/files/service.ts'];
    const refused: string[] = [];
    for (const f of files) {
      try { stripTypeScriptTypes(fs.readFileSync(path.join(REPO, f), 'utf8')); } catch { refused.push(f); }
    }
    expect(refused).toEqual([]);
  });

  it('the service\'s own files strip as Node strips them, and the entry names the service module by a value, not a literal', () => {
    const dir = path.join(REPO, 'server', 'collab', 'documents');
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ts'))) expect(() => stripTypeScriptTypes(fs.readFileSync(path.join(dir, f), 'utf8'))).not.toThrow();
    const entry = stripTypeScriptTypes(fs.readFileSync(path.join(dir, 'entry.ts'), 'utf8'));
    expect(entry).not.toMatch(/import\s*\(\s*['"]/);
    expect(entry).not.toMatch(/from\s*['"]\.\/(service|host-docs|replica-docs|project-docs|bridge-port)\.js['"]/);
  });

  it('claims every document op at boot, and when the service cannot load, answers each with a coded refusal and says why', async () => {
    const handlers = new Map<CollabOp, OpHandler<CollabOp>>();
    const svc = documentsService({}, async () => { throw new Error('TypeScript parameter property is not supported in strip-only mode'); });
    svc.register!({ handle: (op, fn) => { handlers.set(op, fn as unknown as OpHandler<CollabOp>); }, emit: () => undefined });
    expect([...handlers.keys()].sort()).toEqual([...DOCUMENT_OPS].sort());
    for (const op of DOCUMENT_OPS) expect(Object.prototype.hasOwnProperty.call(COLLAB_OPS, op)).toBe(true);
    // started with no binding beside it, it fails, and says so
    await expect(svc.start!(new AbortController().signal)).rejects.toThrow(/could not load/);
    const call = { signal: new AbortController().signal, deadline: Date.now() + 1000 };
    expect(await handlers.get('doc.list')!({ projectId: `sp_${'1'.repeat(32)}` } as never, call)).toMatchObject({ ok: false, code: 'failed' });
  });
});
