import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';

/**
 * This PC's default IPv4 gateway: the router PCP and NAT-PMP talk to (Shared projects package Z2). Node has no call for it,
 * so it is read from the system: on Windows `route print -4 0.0.0.0` (one process, five seconds at most, its output cut
 * at 64 KiB), on Linux /proc/net/route. Null when none is found. Only the real path calls this: tests name a stand-in.
 */
export async function defaultGateway(): Promise<string | null> {
  if (process.platform === 'linux') {
    try {
      for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f[1] === '00000000' && f[2] && f[2] !== '00000000') {
          const n = parseInt(f[2], 16);
          return `${n & 0xff}.${(n >> 8) & 0xff}.${(n >> 16) & 0xff}.${(n >>> 24) & 0xff}`;
        }
      }
    } catch { /* none */ }
    return null;
  }
  if (process.platform !== 'win32') return null;
  const out = await new Promise<string>((resolve) => {
    execFile('route', ['print', '-4', '0.0.0.0'], { timeout: 5_000, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => resolve(error ? '' : String(stdout)));
  });
  return parseRoutePrint(out);
}

/** The gateway of the default route with the lowest metric in `route print` output. */
export function parseRoutePrint(text: string): string | null {
  let best: { gw: string; metric: number } | null = null;
  for (const line of text.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (f.length >= 5 && f[0] === '0.0.0.0' && f[1] === '0.0.0.0' && net.isIPv4(f[2]!) && /^\d+$/.test(f[4]!)) {
      const metric = Number(f[4]);
      if (!best || metric < best.metric) best = { gw: f[2]!, metric };
    }
  }
  return best?.gw ?? null;
}
