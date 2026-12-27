import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** Windows named pipes are exclusive kernel handles: a crash releases ownership without stale-PID races. */
export async function lockDataFolder(dataDir: string, onLost: (error: Error) => void = (error) => { throw error; }): Promise<() => Promise<void>> {
  fs.mkdirSync(dataDir, { recursive: true });
  const real = fs.realpathSync.native(dataDir);
  if (process.platform === 'win32') {
    const key = createHash('sha256').update(real.replace(/^\\\\\?\\/, '').toLowerCase()).digest('hex');
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      const failed = () => reject(new Error(`Another Lattice Aspect service owns ${real}. Quit that service before starting another, even on a different port.`));
      server.once('error', failed);
      server.listen(`\\\\.\\pipe\\agentic-os-data-${key}`, () => { server.removeListener('error', failed); resolve(); });
    });
    // Never let an already-settled startup promise swallow a later ownership failure.
    let releasing = false;
    server.on('error', (err) => { if (!releasing) onLost(err); });
    server.on('close', () => { if (!releasing) onLost(new Error('Lattice Aspect lost its data-folder lock.')); });
    return () => new Promise<void>((resolve, reject) => {
      releasing = true;
      server.close((err) => err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(err) : resolve());
    });
  }
  // CLI portability: fail closed on stale locks rather than risk deleting another writer's lock.
  const file = path.join(real, '.service.lock');
  let fd: number;
  try { fd = fs.openSync(file, 'wx'); }
  catch { throw new Error(`Another service may own ${real}. If it crashed, verify it has stopped before removing ${file}.`); }
  fs.writeFileSync(fd, String(process.pid));
  return async () => { fs.closeSync(fd); fs.unlinkSync(file); };
}
