import { parentPort, workerData } from 'node:worker_threads';
import { copyPayloads } from './backup-payloads.js';
import { recoveryCopies } from './recovery-copies.js';

// Reclamation is all or nothing. A failed read must never publish a partial set.
const refs = new Set<string>();
for (const copy of recoveryCopies(workerData.dataDir, true)) {
  for (const id of copyPayloads(workerData.dataDir, copy)) refs.add(id);
}
parentPort!.postMessage(refs);
