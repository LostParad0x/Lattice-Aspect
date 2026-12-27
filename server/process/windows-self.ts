import fs from 'node:fs';
import path from 'node:path';
import type { OwnedProcessIdentity } from '../../shared/unified.js';
import type { ProcessObservation } from './contract.js';

const FILETIME_EPOCH = 116_444_736_000_000_000n;
interface WindowsSelf {
  readonly identity: Readonly<OwnedProcessIdentity>;
  readonly startTime: string;
}

// A Windows process cannot change its own creation time. Never cache another PID,
// an expected-identity comparison, or a termination check.
let self: WindowsSelf | undefined;

export function windowsSelf(): WindowsSelf | undefined {
  return self?.identity.pid === process.pid ? self : undefined;
}

/** The writer lock uses .NET UTC "o" with seven fractional digits. The host journal
 * uses the original FILETIME ticks. Both come from the same GetProcessTimes reading. */
export function decodeWindowsSelf(observation: ProcessObservation, pid: number, executable: string): WindowsSelf | undefined {
  const id = observation.identity;
  if (observation.state !== 'same' || !id || id.pid !== pid || !path.win32.isAbsolute(id.executablePath)
    || path.win32.normalize(id.executablePath).toLowerCase() !== path.win32.normalize(executable).toLowerCase()
    || !/^[1-9]\d{18,19}$/.test(id.createdAtNs)) return undefined;
  const ns = BigInt(id.createdAtNs);
  if (ns % 100n !== 0n) return undefined;
  const ticks = ns / 100n;
  const iso = new Date(Number(ns / 1_000_000n)).toISOString();
  const startTime = iso.slice(0, -1) + (ticks % 10_000n).toString().padStart(4, '0') + 'Z';
  const identity = Object.freeze({ pid, executable: id.executablePath, createdAt: (ticks + FILETIME_EPOCH).toString() });
  return { identity, startTime };
}

/** Called only for a ready, owner-verified native broker. If inspection fails the
 * existing OS queries still run, including their normal lock and error handling. */
export async function primeWindowsSelf(broker: { inspectPid(pid: number): Promise<ProcessObservation> }): Promise<void> {
  if (process.platform !== 'win32' || windowsSelf()) return;
  try {
    const observed = await broker.inspectPid(process.pid);
    // QueryFullProcessImageName resolves directory junctions, including Node
    // version-manager installs. Compare it with our actual image on disk.
    self = decodeWindowsSelf(observed, process.pid, fs.realpathSync.native(process.execPath));
  } catch { /* No usable reading. Keep the independent lookups. */ }
}
