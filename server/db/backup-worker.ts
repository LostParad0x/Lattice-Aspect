import { parentPort, workerData } from 'node:worker_threads';
import { BACKUP_INTERVAL, backupIfDue, listLatticeBackups } from './lattice-backups.js';

// Keep the SQLite read transaction, verification and hashing off the service and UI event loop.
const now = Date.now();
backupIfDue(workerData.dataDir, now);
const latest = listLatticeBackups(workerData.dataDir).find(b => !b.migration && b.created <= now);
if (!latest) throw new Error('No regular SQLite backup was published.');
parentPort!.postMessage(latest.created + BACKUP_INTERVAL);
