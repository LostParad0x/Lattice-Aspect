import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

// Only the usage index crosses this channel, never session files or text.
// Request one batch at a time so cloning a long history can't block the service.
const port = parentPort!;
const files: Record<string, { samples?: unknown[][] }> = Object.create(null);
const responses: Record<string, string> = Object.create(null);
const fields: string[] = workerData.fields;
port.on('message', batch => {
  if (batch.end) {
    fs.writeFileSync(workerData.tmp, JSON.stringify({ ...batch.end, fullHistory: true, files, responses }), { flag: 'wx', flush: true });
    port.postMessage('saved');
    port.close();
    return;
  }
  if (batch.files) Object.assign(files, batch.files);
  if (batch.responses) Object.assign(responses, batch.responses);
  if (batch.rows) {
    const rows = files[batch.key]!.samples!;
    for (const row of batch.rows) rows.push(fields.map(field => row[field]));
  }
  port.postMessage('next');
});
port.postMessage('next');
