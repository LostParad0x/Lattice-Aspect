import { vi } from 'vitest';
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
vi.mock('node:child_process', async original => { const actual = await original<object>(), forbidden = () => { throw Error('Processes forbidden in history fixture'); }; return { ...actual, spawn: forbidden, spawnSync: forbidden, exec: forbidden, execSync: forbidden, execFile: forbidden, execFileSync: forbidden, fork: forbidden }; });
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { OrchestrationStore } from '../orchestration/store.js';
import type { PendingRequest } from '../../shared/unified.js';

const request = (i: number): PendingRequest => ({ id: `r${i}`, sessionId: 's', actionId: 'a', nativeId: `n${i}`, nativeTurnId: 't', itemId: 'i', generation: 'g', argsDigest: 'd', policyVersion: 1, binding: 'b', expiresAt: 'x', kind: 'approval', title: `許可 ${i} ` + '漢'.repeat(7990), detail: '資'.repeat(8000), scope: '範'.repeat(8000), questions: [], decisions: ['deny'], state: 'resolved', createdAt: 'fixture' });
it('all 200 reviewer-sized request records remain reachable through byte-aware pages and restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stab-history-')), store = new OrchestrationStore(dir); store.save();
  const requests = Array.from({ length: 200 }, (_, i) => request(i)); store.managedHistory.archiveRequests(requests);
  const ids: string[] = []; let cursor: number | undefined;
  for (;;) { const page = store.managedHistory.requestHistory('s', cursor); expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(2_000_000); ids.unshift(...page.requests.map(r => r.id)); if (!page.hasEarlier) break; expect(page.before).toBeLessThan(cursor ?? Infinity); cursor = page.before; }
  expect(ids).toEqual(requests.map(r => r.id)); expect(store.readOnly).toBe(false); await store.managedHistory.stopMaintenance();
  const reopened = new OrchestrationStore(dir); expect(reopened.readOnly).toBe(false); expect(reopened.managedHistory.requestHistory('s').requests.at(-1)?.id).toBe('r199'); await reopened.managedHistory.stopMaintenance();
});
it('an indivisible large valid request has an explicit bounded display projection without modifying its archive', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stab-projection-')), store = new OrchestrationStore(dir); store.save();
  const large = { ...request(0), detail: '資'.repeat(640_000) }; store.managedHistory.archiveRequests([large]);
  const archiveFile = path.join(store.managedHistory.dir, 'requests.jsonl'), archive = fs.readFileSync(archiveFile, 'utf8'), row = JSON.parse(archive.trim());
  const page = store.managedHistory.requestHistory('s'); expect(page.requests[0]?.historyProjection?.originalBytes).toBeGreaterThan(1_900_000); expect(page.requests[0]?.detail).toHaveLength(8000); expect(page.hasEarlier).toBe(false); expect(store.readOnly).toBe(false);
  expect(store.managedHistory.readBlob(row.payloadRef).requests[0].detail).toBe(large.detail); expect(fs.readFileSync(archiveFile, 'utf8')).toBe(archive); await store.managedHistory.stopMaintenance();
});
