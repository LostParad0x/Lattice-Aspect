import { parentPort, workerData } from 'node:worker_threads';
import { createListener, firstLine, int16ToFloat, now, type CreateEarsEngine, type EarsEngineOptions, type EarsNote, type Listener } from './ears-listener.js';

/**
 * The ears' own thread (package D, 2026-11-17): one per talk call, started by ears.ts when the call starts and ended
 * when it ends. sherpa-onnx decodes synchronously, so the models live here and the service's thread (the desktop app's
 * main process) only passes audio in and reads notes out.
 *
 * The protocol (EarsCommand in, EarsNote out):
 * - workerData: the engine module's URL, its options and the seal (a shared Int32, set by ears.ts when the call ends).
 * - The models load before this thread reads its first message, so audio sent meanwhile waits in the port and nothing
 *   is lost; `ready` says when they are loaded, or an `error` (fatal) says why not and the thread ends.
 * - `audio` carries 16-bit PCM at 16 kHz (its buffer transferred); `reset` forgets speech in progress; `stop` ends the
 *   thread. Once the seal is set no window is fed and nothing is decoded, whatever is still queued.
 *
 * It leaves by closing its port, never through process.exit; ears.ts terminates a thread still there after a grace.
 */
export interface EarsWorkerData { engine: string; options: EarsEngineOptions; sealed: Int32Array }
export type EarsCommand = { type: 'audio'; pcm: ArrayBuffer } | { type: 'reset' } | { type: 'stop' };

const port = parentPort!;
const data = workerData as EarsWorkerData;
const sealed = () => Atomics.load(data.sealed, 0) === 1;
const tell = (note: EarsNote) => { if (!sealed() || note.type === 'error') port.postMessage(note); };

let listener: Listener | undefined;
try {
  const t = now();
  const mod = (await import(data.engine)) as { createEarsEngine?: CreateEarsEngine };
  if (typeof mod.createEarsEngine !== 'function') throw new Error('the ears\' engine module has no createEarsEngine');
  listener = createListener(mod.createEarsEngine(data.options), tell, sealed);
  tell({ type: 'ready', loadMs: Math.round(now() - t) });
} catch (error) {
  tell({ type: 'error', message: firstLine(error), fatal: true });
}

if (!listener) port.close();
else {
  const ears = listener;
  port.on('message', (m: EarsCommand) => {
    if (m.type === 'stop') { port.close(); return; }
    if (sealed()) return;
    if (m.type === 'reset') ears.reset();
    else if (m.type === 'audio') ears.accept(int16ToFloat(new Int16Array(m.pcm)));
  });
}
