import { Worker } from 'node:worker_threads';

export function spawnDbWorker(task: 'lattice-worker' | 'backup-worker' | 'payload-worker', dataDir?: string): Worker {
  const fromSource = import.meta.url.endsWith('.ts');
  const entry = new URL('./' + task + (fromSource ? '.ts' : '.js'), import.meta.url).href;
  const hooks = "require('node:module').registerHooks({ resolve(s, c, next) { if (!/^\\.\\.?\\/.*\\.js$/.test(s)) return next(s, c); try { return next(s.slice(0, -3) + '.ts', c); } catch { return next(s, c); } } }); ";
  const bootstrap = `${fromSource ? hooks : ''}import(require('node:worker_threads').workerData.entry)`;
  return new Worker(bootstrap, {
    eval: true,
    workerData: { entry, dataDir },
    execArgv: fromSource ? ['--disable-warning=ExperimentalWarning'] : [],
  });
}

/** Checksums, SQLite reads and undo reconstruction must stay off the service event loop. */
export function protectedBackupPayloads(dataDir: string): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    const worker = spawnDbWorker('payload-worker', dataDir);
    let result: Set<string> | undefined;
    worker.once('message', refs => { result = refs; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code === 0 && result instanceof Set) resolve(result);
      else reject(new Error('Database backup reference scan failed.'));
    });
  });
}
