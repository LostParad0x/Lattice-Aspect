import path from 'node:path';
import type { OwnedProcessIdentity } from '../../../shared/unified.js';
import { runtimeJobs } from './runtime-job.js';
import { windowsSelf } from '../../process/windows-self.js';
import { inspectOnce, type ProcessObservation } from './windows-process-inspect.js';

export { inspectOnce, type ProcessObservation } from './windows-process-inspect.js';

/** Herdr H1 (2026-11-06): answered by the service's warm job broker (runtime-job.ts Inspect), which holds the same kind
 * of handle and reads the same creation time and image, instead of compiling C# in a fresh PowerShell for every managed
 * turn. The one-shot script below stays only for when the broker cannot answer. */
export async function inspectWindowsProcess(pid: number, expected?: OwnedProcessIdentity, end = false): Promise<ProcessObservation> {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0 || end && (!expected || expected.pid !== pid || !/^\d{1,20}$/.test(expected.createdAt) || !path.win32.isAbsolute(expected.executable))) return { state: 'inaccessible', detail: 'Exact Windows process identity is unavailable; no termination was attempted.' };
  const self = !end && !expected && pid === process.pid ? windowsSelf() : undefined;
  if (self) return { state: 'same', identity: { ...self.identity } };
  return await runtimeJobs.inspect(pid, expected, end) ?? inspectOnce(pid, expected, end);
}
