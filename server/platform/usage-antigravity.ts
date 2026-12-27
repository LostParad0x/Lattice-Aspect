import fs from 'node:fs';
import path from 'node:path';
import { accumulate, localDay, type UsageAnalytics, type UsageFact } from '../../shared/usage-analytics.js';
import { TOKEN_KEEP_DAYS, dayOf } from '../../shared/usage-tokens.js';
import { NATIVE_ID_RE } from '../agents/native-worktree.js';
import { LoopSlice } from '../lib/loop-yield.js';
import { modelId, nativeKey } from './usage-evidence.js';

type History = NonNullable<UsageAnalytics['antigravityHistory']> & { facts: UsageFact[] };
type Cached = { stamp: string; facts: UsageFact[]; skipped: number };
const valid = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 1e12;

async function plain(dir: string) {
  const st = await fs.promises.lstat(dir).catch(() => undefined);
  return st?.isDirectory() && !st.isSymbolicLink() && !path.relative(dir, await fs.promises.realpath(dir));
}

// Keep hourly counts only. Read bounded chunks so even a very long tool result
// can't force the service to buffer the entire transcript or an unbounded line.
async function scan(handle: fs.promises.FileHandle, id: string, first: string, now: number, paused: () => boolean) {
  const hours = new Map<string, UsageFact>(), seen = new Set<number>(), slice = new LoopSlice();
  const sessionId = nativeKey('antigravity', id);
  let skipped = 0, tail = '', discard = false;
  function line(text: string) {
    if (!text.includes('PLANNER_RESPONSE')) return;
    let r;
    try { r = JSON.parse(text); } catch { skipped++; return; }
    if (r?.type !== 'PLANNER_RESPONSE') return;
    const at = typeof r.created_at === 'string' ? Date.parse(r.created_at) : NaN;
    if (!Number.isFinite(at)) { skipped++; return; }
    const day = dayOf(at);
    if (day < first || at > now) return;
    const { input_tokens: input, cache_read_tokens: cacheRead, output_tokens: output } = r;
    if (![input, cacheRead, output].some(valid) || ![input, cacheRead, output].every(v => v === undefined || valid(v))) { skipped++; return; }
    if (valid(r.step_index)) {
      if (seen.has(r.step_index)) return;
      seen.add(r.step_index);
    }
    const model = modelId(r.model), hour = new Date(at).getHours();
    const key = [day, hour, model, input !== undefined, cacheRead !== undefined, output !== undefined].join('|');
    const row: UsageFact = { day, hour, sessionId, model, origin: 'external', runtime: 'antigravity', turns: 0, counted: 1,
      input, output, cacheRead, total: (input ?? 0) + (cacheRead ?? 0) + (output ?? 0) };
    const prior = hours.get(key);
    if (prior) accumulate(prior, row);
    else hours.set(key, row);
  }
  for await (const chunk of handle.createReadStream({ encoding: 'utf8', autoClose: false })) {
    if (paused()) throw Error('paused');
    const parts = (tail + chunk).split('\n');
    tail = parts.pop()!;
    for (const part of parts) {
      if (!discard) line(part);
      discard = false;
    }
    if (discard || tail.length > 16 * 1024 * 1024) { if (!discard) skipped++; discard = true; tail = ''; }
    await slice.pauseIfDue();
  }
  if (tail) line(tail);
  return { facts: [...hours.values()], skipped };
}

export class AntigravityHistory {
  private cache = new Map<string, Cached>();

  async read(roots: string | string[] | undefined, now: number, paused: () => boolean): Promise<History> {
    const result: History = { status: 'missing', facts: [], missing: 0, skipped: 0 };
    const ids = new Set<string>(), read = new Set<string>(), next = new Map<string, Cached>();
    const first = localDay(now, 1 - TOKEN_KEEP_DAYS), zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const unavailable = (): History => ({ status: 'unavailable', facts: [], missing: 0, skipped: 0 });
    for (const root of typeof roots === 'string' ? [roots] : roots ?? []) {
      if (paused()) return unavailable();
      if (!path.isAbsolute(root) || !await plain(root).catch(() => false)) continue;
      if (result.status === 'missing') result.status = 'ready';
      const brain = path.join(root, 'brain'), names = path.join(root, 'conversations');
      try {
        // Directory entries only. Never open a conversation database.
        if (await plain(names)) for (const f of await fs.promises.readdir(names, { withFileTypes: true })) {
          if (f.isFile() && f.name.endsWith('.db') && NATIVE_ID_RE.test(f.name.slice(0, -3))) ids.add(f.name.slice(0, -3).toLowerCase());
        }
        if (!await plain(brain)) continue;
        for (const d of await fs.promises.readdir(brain, { withFileTypes: true })) {
          if (paused()) return unavailable();
          const id = d.name.toLowerCase();
          if (!NATIVE_ID_RE.test(id) || read.has(id)) continue;
          ids.add(id);
          if (!d.isDirectory()) continue;
          const dir = path.join(brain, d.name), generated = path.join(dir, '.system_generated'), logs = path.join(generated, 'logs');
          const file = path.join(logs, 'transcript.jsonl');
          try {
            if (!await plain(dir) || !await plain(generated) || !await plain(logs)) continue;
            const st = await fs.promises.lstat(file);
            if (!st.isFile() || st.nlink !== 1 || path.relative(file, await fs.promises.realpath(file))) continue;
            const stamp = [first, zone, st.ino, st.ctimeMs, st.mtimeMs, st.size].join('|');
            let found = this.cache.get(file);
            if (!found || found.stamp !== stamp) {
              const handle = await fs.promises.open(file, 'r');
              try {
                const check = await handle.stat();
                if (check.ino !== st.ino || check.dev !== st.dev || check.nlink !== 1 || !check.isFile()) continue;
                found = { stamp, ...await scan(handle, id, first, now, paused) };
              } finally { await handle.close(); }
            }
            next.set(file, found);
            read.add(id);
            result.skipped += found.skipped;
            for (const row of found.facts) result.facts.push(row);
          } catch { result.status = 'partial'; }
        }
      } catch { result.status = 'partial'; }
    }
    if (paused()) return unavailable();
    this.cache = next;
    result.missing = ids.size - read.size;
    if (result.missing || result.skipped) result.status = 'partial';
    return result;
  }
}
