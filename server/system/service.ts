import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The System panel's readings: this machine's CPU, memory and the data drive, and this service's own process. Health
 * (is the service, a provider, the vault reachable?) is reported apart from these measurements. Readings that cannot
 * be taken portably here (GPU load, per-app GPU memory) are reported as not measured, never estimated.
 */
export interface ResourceReading {
  at: string;
  cpu: { percent: number | null; cores: number; model: string };
  memory: { totalBytes: number; freeBytes: number; usedPercent: number };
  disk: { path: string; totalBytes: number; freeBytes: number; usedPercent: number } | null;
  process: { pid: number; rssBytes: number; heapUsedBytes: number; uptimeSec: number };
  unavailable: Array<{ metric: string; reason: string }>;
}

type CpuTimes = { idle: number; total: number };

function cpuTimes(): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

export class SystemService {
  private last: { at: number; times: CpuTimes } = { at: Date.now(), times: cpuTimes() };
  private percent: number | null = null;
  private cached?: { at: number; reading: ResourceReading };

  constructor(private readonly dataDir: string) {}

  reading(): ResourceReading {
    const now = Date.now();
    if (this.cached && now - this.cached.at < 900) return this.cached.reading;
    const times = cpuTimes();
    const dTotal = times.total - this.last.times.total;
    const dIdle = times.idle - this.last.times.idle;
    // a CPU percentage needs two samples some time apart; until then it is not measured yet
    if (now - this.last.at >= 400 && dTotal > 0) {
      this.percent = Math.max(0, Math.min(100, Math.round((1000 * (dTotal - dIdle)) / dTotal) / 10));
      this.last = { at: now, times };
    }
    const cpus = os.cpus();
    const total = os.totalmem();
    const free = os.freemem();
    let disk: ResourceReading['disk'] = null;
    const unavailable: ResourceReading['unavailable'] = [{ metric: 'GPU', reason: 'Windows can’t report how busy the graphics card is without extra tools, so it isn’t shown.' }];
    try {
      const root = path.parse(path.resolve(this.dataDir)).root;
      const st = fs.statfsSync(root);
      const totalBytes = st.blocks * st.bsize;
      const freeBytes = st.bavail * st.bsize;
      disk = { path: root, totalBytes, freeBytes, usedPercent: totalBytes ? Math.round((1000 * (totalBytes - freeBytes)) / totalBytes) / 10 : 0 };
    } catch (err) {
      unavailable.push({ metric: 'Disk', reason: `The data drive could not be measured (${(err as Error).message}).` });
    }
    const mem = process.memoryUsage();
    const reading: ResourceReading = {
      at: new Date(now).toISOString(),
      cpu: { percent: this.percent, cores: cpus.length, model: cpus[0]?.model.trim() ?? 'unknown' },
      memory: { totalBytes: total, freeBytes: free, usedPercent: total ? Math.round((1000 * (total - free)) / total) / 10 : 0 },
      disk,
      process: { pid: process.pid, rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, uptimeSec: Math.round(process.uptime()) },
      unavailable,
    };
    this.cached = { at: now, reading };
    return reading;
  }
}
