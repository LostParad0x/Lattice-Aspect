import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../store.js';
import type { VoiceCloseReason, VoiceLimits, VoiceUsagePeriod, VoiceUsageView } from '../../shared/voice.js';

/**
 * Voice minutes, kept by the application (2026-11-02). Calls run on the owner's ChatGPT subscription, so there is no bill
 * here; the plan's own allowance is not visible to Agentic OS, so the daily and per-call limits are what it enforces.
 * Each call is recorded when it starts and closed when it ends, with the larger of the service's clock and the audio
 * duration GPT-Live reported. No transcript or text is stored. The API-funded voice's ledger (data/voice/usage.json,
 * with its dollar figures) is left as it was and no longer read; this one is data/voice/minutes.json.
 */
export interface CallRecord {
  id: string;
  startedAt: string;
  endedAt?: string;
  day: string;
  /** Seconds GPT-Live reported (session.usage.updated audio_duration_ms). */
  reportedSeconds: number;
  /** The service's own wall-clock estimate. */
  estimatedSeconds: number;
  open: boolean;
  reason?: VoiceCloseReason;
  /** The worker process, so a call a crash left open can end exactly it on the next start. */
  worker?: { pid: number; createdAt: string; executable: string };
}

export const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export const callSeconds = (c: Pick<CallRecord, 'reportedSeconds' | 'estimatedSeconds'>) => Math.max(c.reportedSeconds, c.estimatedSeconds);

const KEEP_DAYS = 400;

export class VoiceMinutesLedger {
  private readonly file: string;
  private calls: CallRecord[];
  private dirty = false;

  constructor(dataDir: string, private readonly now: () => Date = () => new Date()) {
    this.file = path.join(dataDir, 'voice', 'minutes.json');
    this.calls = this.read();
  }

  open(id: string): CallRecord {
    const at = this.now();
    const rec: CallRecord = { id, startedAt: at.toISOString(), day: localDay(at), reportedSeconds: 0, estimatedSeconds: 0, open: true };
    this.calls.push(rec);
    this.save();
    return rec;
  }

  get(id: string): CallRecord | undefined {
    return this.calls.find((c) => c.id === id);
  }

  /** Running figures: saved on flush and always on close. */
  update(id: string, patch: Partial<Pick<CallRecord, 'reportedSeconds' | 'estimatedSeconds' | 'worker'>>): void {
    const c = this.get(id);
    if (!c) return;
    if (patch.worker) c.worker = patch.worker;
    if (patch.reportedSeconds !== undefined) c.reportedSeconds = Math.max(c.reportedSeconds, patch.reportedSeconds);
    if (patch.estimatedSeconds !== undefined) c.estimatedSeconds = Math.max(c.estimatedSeconds, patch.estimatedSeconds);
    this.dirty = true;
  }

  close(id: string, final: { reason: VoiceCloseReason; reportedSeconds?: number; estimatedSeconds?: number }): CallRecord | undefined {
    const c = this.get(id);
    if (!c) return undefined;
    this.update(id, final);
    c.open = false;
    c.reason ??= final.reason;
    c.endedAt ??= this.now().toISOString();
    this.save();
    return c;
  }

  /** Calls a previous run left open (the service stopped without closing them). */
  openCalls(): CallRecord[] {
    return this.calls.filter((c) => c.open);
  }

  flush(): void {
    if (this.dirty) this.save();
  }

  view(limits: VoiceLimits): VoiceUsageView {
    const day = localDay(this.now());
    const today: VoiceUsagePeriod = { seconds: 0, calls: 0 };
    for (const c of this.calls) if (c.day === day) { today.seconds += callSeconds(c); today.calls += 1; }
    return { day, today, remainingDailySeconds: Math.max(0, limits.dailyMinutes * 60 - today.seconds) };
  }

  private save(): void {
    const cutoff = this.now().getTime() - KEEP_DAYS * 86_400_000;
    this.calls = this.calls.filter((c) => c.open || Date.parse(c.startedAt) >= cutoff);
    writeJsonAtomic(this.file, { version: 1, calls: this.calls });
    this.dirty = false;
  }

  private read(): CallRecord[] {
    try {
      if (!fs.existsSync(this.file)) return [];
      const r = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: number; calls?: unknown };
      if (r.version !== 1 || !Array.isArray(r.calls)) return [];
      return r.calls.filter((c): c is CallRecord => !!c && typeof (c as CallRecord).id === 'string' && typeof (c as CallRecord).startedAt === 'string')
        .map((c) => ({ ...c, reportedSeconds: Number(c.reportedSeconds) || 0, estimatedSeconds: Number(c.estimatedSeconds) || 0, open: c.open === true }));
    } catch {
      return [];
    }
  }
}

/** When a call must end at the latest, from its start: the call limit or what is left of today's minutes. */
export function callBudgetSeconds(limits: VoiceLimits, usage: VoiceUsageView): { seconds: number; by: 'call_limit' | 'daily_limit' } {
  const call = limits.maxCallMinutes * 60;
  const daily = usage.remainingDailySeconds;
  return call <= daily ? { seconds: call, by: 'call_limit' } : { seconds: daily, by: 'daily_limit' };
}
